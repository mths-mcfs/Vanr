// Bidirectional Google Calendar sync (OAuth + syncToken pull, HMAC-derived copy IDs, watch push + 15m sweep).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { CalendarEvent, GoogleCalendarStatus } from "@vanr/contract";
import { isTimezone, zonedTime } from "@vanr/core/recurrence";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "../context";
import { HttpError } from "../http";
import {
  type GoogleCalendarApi,
  GoogleError,
  type GoogleEvent,
  type GoogleEventInput,
  GoogleGone,
  GoogleReconnect,
  vanrMark,
} from "../integrations/google-calendar";
import { log } from "../logger";
import {
  canSeeEvent,
  type EventRow,
  eventsInRange,
  expand,
  publishDeleted,
  publishEvent,
  recordChange,
  timezoneOf,
  toEvent,
} from "./calendar";

const {
  googleCalendarConnections,
  googleCalendarPairs,
  googleCalendarBusyTimes,
  googleCalendarCleanups,
  calendarEntries,
  members,
} = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const stillMember = sql`exists (select 1 from ${members} where ${members.workspaceId} = ${googleCalendarConnections.workspaceId} and ${members.userId} = ${googleCalendarConnections.userId})`;
type Conn = typeof googleCalendarConnections.$inferSelect;
type Pair = typeof googleCalendarPairs.$inferSelect;

const DAY = 86_400_000;
const BACK = 30 * DAY;
const AHEAD = 180 * DAY;
const IMPORT_AHEAD = 365 * DAY;
export const GOOGLE_SWEEP_MS = 15 * 60_000;
const RENEW_BEFORE_MS = DAY;
const LEASE_MS = 2 * 60_000;
/** Per-round write/page caps; mutable for tests. */
export const GOOGLE_LIMITS = { writes: 200, pages: 200 };
const STATE_TTL_MS = 10 * 60_000;
export const RECONNECT = "reconnect";
const UNLINKING = "unlinking";
export const GOOGLE_HOOK_PATH = "/api/v1/hooks/google-calendar";
export const GOOGLE_CALLBACK_PATH = "/api/v1/calendar/google/callback";

const sealers = new Map<string, Sealer>();
function sealer(deps: AppDeps, purpose: string): Sealer {
  const key = `${deps.config.authSecret}\n${purpose}`;
  let s = sealers.get(key);
  if (!s) {
    s = createSealer(deps.config.authSecret, purpose);
    sealers.set(key, s);
  }
  return s;
}
const tokenBox = (deps: AppDeps) => sealer(deps, "google-calendar");
const stateBox = (deps: AppDeps) => sealer(deps, "google-calendar-state");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const markerOf = (conn: Conn) =>
  sha(`google-calendar-origin|${conn.workspaceId}|${conn.userId}`).slice(0, 32);

const copyMark = (conn: Conn, entryId: string, occurrence: string) => `${entryId}|${occurrence}|${conn.id}`;

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";
/** Deterministic HMAC-keyed Google event ID (40 base32hex chars) so retries collide safely on 409. */
export function copyIdOf(secret: string, connId: string, entryId: string, occurrence: string): string {
  const bytes = createHmac("sha256", secret)
    .update(`google-calendar-copy|${connId}|${entryId}|${occurrence}`)
    .digest();
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 40) {
      bits -= 5;
      out += BASE32HEX[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

const lockPerson = (tx: Tx, workspaceId: string, userId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`google-calendar|${workspaceId}|${userId}`}))`);

class LeaseLost extends Error {}

function apiOf(deps: AppDeps): GoogleCalendarApi {
  if (!deps.google)
    throw new HttpError(404, "calendar.google_unconfigured", "Google Calendar is not set up on this server");
  return deps.google;
}

const redirectUri = (deps: AppDeps) => `${deps.config.publicUrl}${GOOGLE_CALLBACK_PATH}`;

function pushAddress(deps: AppDeps): string | null {
  const base =
    deps.config.googlePushUrl ??
    (deps.config.publicUrl.startsWith("https://") ? deps.config.publicUrl : null);
  return base ? `${base.replace(/\/$/, "")}${GOOGLE_HOOK_PATH}` : null;
}

async function connOf(deps: AppDeps, workspaceId: string, userId: string): Promise<Conn | null> {
  const [row] = await deps.db
    .select()
    .from(googleCalendarConnections)
    .where(
      and(
        eq(googleCalendarConnections.workspaceId, workspaceId),
        eq(googleCalendarConnections.userId, userId),
      ),
    );
  return row ?? null;
}

export async function googleStatus(deps: AppDeps, me: WorkspaceMember): Promise<GoogleCalendarStatus> {
  const conn = await connOf(deps, me.workspaceId, me.userId);
  const counts = conn
    ? await deps.db
        .select({ origin: googleCalendarPairs.origin, n: count() })
        .from(googleCalendarPairs)
        .where(eq(googleCalendarPairs.connectionId, conn.id))
        .groupBy(googleCalendarPairs.origin)
    : [];
  return {
    configured: !!deps.google,
    email: conn?.email ?? null,
    syncedAt: conn?.syncedAt?.toISOString() ?? null,
    push: !!conn?.channelExpiresAt && conn.channelExpiresAt > deps.now(),
    error: conn?.error ?? null,
    imported: counts.find((c) => c.origin === "google")?.n ?? 0,
    sent: counts.find((c) => c.origin === "here")?.n ?? 0,
  };
}

export function googleConnectUrl(deps: AppDeps, me: WorkspaceMember): string {
  const api = apiOf(deps);
  const state = stateBox(deps).seal(
    JSON.stringify({
      w: me.workspaceId,
      u: me.userId,
      n: randomBytes(8).toString("hex"),
      e: deps.now().getTime() + STATE_TTL_MS,
    }),
  );
  return api.authUrl({ state, redirectUri: redirectUri(deps) });
}

const stateSchema = z.object({ w: z.string(), u: z.string(), e: z.number() });

/** Completes OAuth only if session matches signed `state`, is unexpired, and user remains a member. */
export async function googleCallback(
  deps: AppDeps,
  userId: string | null,
  q: { code?: string; state?: string; error?: string },
): Promise<string> {
  let st: z.infer<typeof stateSchema>;
  try {
    st = stateSchema.parse(JSON.parse(stateBox(deps).open(q.state ?? "")));
  } catch {
    throw new HttpError(400, "calendar.google_state", "This link is invalid or expired");
  }
  if (st.u !== userId) throw new HttpError(400, "calendar.google_state", "This link is invalid or expired");
  const [m] = await deps.db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, st.w), eq(members.userId, st.u)));
  if (!m) throw new HttpError(400, "calendar.google_state", "This link is invalid or expired");
  const back = `/workspace/${st.w}/calendar`;
  if (st.e < deps.now().getTime()) return `${back}?google=failed`;
  if (q.error || !q.code) return `${back}?google=denied`;
  let t: Awaited<ReturnType<GoogleCalendarApi["exchange"]>>;
  try {
    t = await apiOf(deps).exchange({ code: q.code, redirectUri: redirectUri(deps) });
  } catch (err) {
    log.warn("google_calendar.exchange_failed", { err });
    return `${back}?google=failed`;
  }
  const box = tokenBox(deps);
  const values = {
    email: t.email,
    accessToken: box.seal(t.accessToken),
    refreshToken: box.seal(t.refreshToken),
    tokenExpiresAt: t.expiresAt,
    error: null,
  };
  const done = await deps.db.transaction(async (tx) => {
    await lockPerson(tx, st.w, st.u);
    const [still] = await tx
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, st.w), eq(members.userId, st.u)));
    if (!still) return null;
    const [current] = await tx
      .select()
      .from(googleCalendarConnections)
      .where(and(eq(googleCalendarConnections.workspaceId, st.w), eq(googleCalendarConnections.userId, st.u)))
      .for("update");
    const fresh = { id: newId("gcon"), workspaceId: st.w, userId: st.u, createdAt: deps.now(), ...values };
    if (current && current.email !== t.email) {
      const gone = await unlinkHere({ ...deps, db: tx }, current);
      await tx.insert(googleCalendarConnections).values(fresh);
      return { id: fresh.id, old: { conn: current, gone } };
    }
    const [row] = await tx
      .insert(googleCalendarConnections)
      .values(fresh)
      .onConflictDoUpdate({
        target: [googleCalendarConnections.workspaceId, googleCalendarConnections.userId],
        set: values,
      })
      .returning({ id: googleCalendarConnections.id });
    return { id: row?.id ?? fresh.id, old: null };
  });
  if (!done) return `${back}?google=failed`;
  if (done.old) finishUnlink(deps, done.old.conn, done.old.gone);
  deps.runtime.track(syncGoogle(deps, done.id), "google_calendar.connect");
  return `${back}?google=connected`;
}

export async function googleDisconnect(deps: AppDeps, me: WorkspaceMember) {
  const conn = await connOf(deps, me.workspaceId, me.userId);
  if (conn) await dropConnection(deps, conn);
}

export async function googleForget(deps: AppDeps, workspaceId: string, userId: string) {
  const conn = await connOf(deps, workspaceId, userId);
  if (conn) await dropConnection(deps, conn);
}

async function dropConnection(deps: AppDeps, conn: Conn) {
  await deps.db
    .update(googleCalendarConnections)
    .set({ syncingUntil: new Date(deps.now().getTime() + 10 * LEASE_MS), error: UNLINKING })
    .where(eq(googleCalendarConnections.id, conn.id));
  const gone = await deps.db.transaction(async (tx) => {
    await lockPerson(tx, conn.workspaceId, conn.userId);
    const [locked] = await tx
      .select()
      .from(googleCalendarConnections)
      .where(eq(googleCalendarConnections.id, conn.id))
      .for("update");
    return locked ? unlinkHere({ ...deps, db: tx }, locked) : null;
  });
  if (gone) finishUnlink(deps, conn, gone);
}

/** Removes link and pairs under link lock, queuing copies for deletion; shared imports stay as local events. */
async function unlinkHere(deps: AppDeps, conn: Conn): Promise<EventRow[]> {
  const { db } = deps;
  const sent = await db
    .select({ googleId: googleCalendarPairs.googleId })
    .from(googleCalendarPairs)
    .where(and(eq(googleCalendarPairs.connectionId, conn.id), eq(googleCalendarPairs.origin, "here")));
  if (sent.length > 0)
    await db
      .insert(googleCalendarCleanups)
      .values(
        sent.map((c) => ({
          workspaceId: conn.workspaceId,
          userId: conn.userId,
          email: conn.email,
          googleId: c.googleId,
          createdAt: deps.now(),
        })),
      )
      .onConflictDoNothing();
  const imported = db
    .select({ entryId: googleCalendarPairs.entryId })
    .from(googleCalendarPairs)
    .where(and(eq(googleCalendarPairs.connectionId, conn.id), eq(googleCalendarPairs.origin, "google")));
  const rows = await db
    .select()
    .from(calendarEntries)
    .where(
      and(
        eq(calendarEntries.workspaceId, conn.workspaceId),
        inArray(calendarEntries.id, imported),
        eq(calendarEntries.ruledHere, false),
      ),
    )
    .for("update");
  const own = rows.filter((r) => ownedBy(r, conn.userId));
  if (own.length > 0)
    await db.delete(calendarEntries).where(
      inArray(
        calendarEntries.id,
        own.map((r) => r.id),
      ),
    );
  await db.delete(googleCalendarConnections).where(eq(googleCalendarConnections.id, conn.id));
  return own;
}

function finishUnlink(deps: AppDeps, conn: Conn, gone: EventRow[]) {
  for (const row of gone) publishDeleted(deps, row, "all", null);
  if (!deps.google) return;
  const there = async () => {
    const token = await accessFor(deps, conn).catch((err) => {
      log.warn("google_calendar.unlink_token_failed", { err });
      return null;
    });
    if (!token) return;
    if (conn.channelId && conn.channelResourceId)
      await apiOf(deps)
        .stop(token, { id: conn.channelId, resourceId: conn.channelResourceId })
        .catch((err) => log.warn("google_calendar.stop_failed", { err }));
    await removeReserved(deps, conn, token);
  };
  deps.runtime.track(there(), "google_calendar.unlink");
}

async function removeReserved(deps: AppDeps, conn: Conn, token: string) {
  const mine = and(
    eq(googleCalendarCleanups.workspaceId, conn.workspaceId),
    eq(googleCalendarCleanups.userId, conn.userId),
    eq(googleCalendarCleanups.email, conn.email),
  );
  const rows = await deps.db
    .select({ googleId: googleCalendarCleanups.googleId })
    .from(googleCalendarCleanups)
    .where(mine)
    .limit(GOOGLE_LIMITS.writes);
  for (const { googleId } of rows) {
    try {
      await apiOf(deps).remove(token, googleId);
    } catch (err) {
      log.warn("google_calendar.remove_failed", { err });
      continue;
    }
    await deps.db
      .delete(googleCalendarCleanups)
      .where(and(mine, eq(googleCalendarCleanups.googleId, googleId)));
  }
}

async function accessFor(deps: AppDeps, conn: Conn): Promise<string> {
  const box = tokenBox(deps);
  if (conn.tokenExpiresAt.getTime() - 60_000 > deps.now().getTime()) return box.open(conn.accessToken);
  const t = await apiOf(deps).refresh(box.open(conn.refreshToken));
  const set = {
    accessToken: box.seal(t.accessToken),
    tokenExpiresAt: t.expiresAt,
    ...(t.refreshToken ? { refreshToken: box.seal(t.refreshToken) } : {}),
  };
  await deps.db.update(googleCalendarConnections).set(set).where(eq(googleCalendarConnections.id, conn.id));
  Object.assign(conn, set);
  return t.accessToken;
}

async function ensureChannel(deps: AppDeps, conn: Conn, token: string) {
  const address = pushAddress(deps);
  if (!address) return;
  if (conn.channelExpiresAt && conn.channelExpiresAt.getTime() - RENEW_BEFORE_MS > deps.now().getTime())
    return;
  const id = newId("gch");
  const secret = randomBytes(24).toString("base64url");
  let watched: { resourceId: string; expiration: Date };
  try {
    watched = await apiOf(deps).watch(token, { id, token: secret, address });
  } catch (err) {
    log.warn("google_calendar.watch_failed", { err });
    return;
  }
  const set = {
    channelId: id,
    channelResourceId: watched.resourceId,
    channelTokenHash: sha(secret),
    channelExpiresAt: watched.expiration,
  };
  const old =
    conn.channelId && conn.channelResourceId
      ? { id: conn.channelId, resourceId: conn.channelResourceId }
      : null;
  await deps.db.update(googleCalendarConnections).set(set).where(eq(googleCalendarConnections.id, conn.id));
  Object.assign(conn, set);
  if (old)
    await apiOf(deps)
      .stop(token, old)
      .catch((err) => log.warn("google_calendar.stop_failed", { err }));
}

export async function googleHook(
  deps: AppDeps,
  h: { channelId: string | null; token: string | null; state: string | null },
): Promise<boolean> {
  if (!h.channelId || !h.token) return false;
  const [conn] = await deps.db
    .select({ id: googleCalendarConnections.id, tokenHash: googleCalendarConnections.channelTokenHash })
    .from(googleCalendarConnections)
    .where(eq(googleCalendarConnections.channelId, h.channelId));
  if (!conn?.tokenHash) return false;
  const a = Buffer.from(conn.tokenHash);
  const b = Buffer.from(sha(h.token));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  if (h.state === "sync") return true;
  await deps.db
    .update(googleCalendarConnections)
    .set({ dirty: true })
    .where(eq(googleCalendarConnections.id, conn.id));
  deps.runtime.track(syncGoogle(deps, conn.id), "google_calendar.push");
  return true;
}

const waiting = or(
  isNull(googleCalendarConnections.error),
  notInArray(googleCalendarConnections.error, [RECONNECT, UNLINKING]),
);

interface Round {
  conn: Conn;
  keep: () => Promise<void>;
  fence: (tx: Db) => Promise<void>;
  mine: () => SQL | undefined;
}

/** One sync round per calendar using `syncingUntil` lease; marks `dirty` on concurrent triggers. */
export async function syncGoogle(deps: AppDeps, id: string): Promise<void> {
  const { db } = deps;
  const now = deps.now();
  // Lease identity is its stored deadline; renew/release match it strictly.
  let lease = new Date(now.getTime() + LEASE_MS);
  const [conn] = await db
    .update(googleCalendarConnections)
    .set({ syncingUntil: lease, dirty: false, attemptedAt: now })
    .where(
      and(
        eq(googleCalendarConnections.id, id),
        or(isNull(googleCalendarConnections.syncingUntil), lt(googleCalendarConnections.syncingUntil, now)),
        waiting,
        stillMember,
      ),
    )
    .returning();
  if (!conn) {
    await db
      .update(googleCalendarConnections)
      .set({ dirty: true })
      .where(eq(googleCalendarConnections.id, id));
    return;
  }
  const mine = () =>
    and(eq(googleCalendarConnections.id, id), eq(googleCalendarConnections.syncingUntil, lease));
  /** Verifies lease ownership, link existence, and workspace membership before extending the lease. */
  const keep = async () => {
    const next = new Date(deps.now().getTime() + LEASE_MS);
    const [ok] = await db
      .update(googleCalendarConnections)
      .set({ syncingUntil: next })
      .where(and(mine(), stillMember))
      .returning({ id: googleCalendarConnections.id });
    if (!ok) throw new LeaseLost();
    lease = next;
  };
  const fence = async (tx: Db) => {
    const [ok] = await tx
      .select({ id: googleCalendarConnections.id })
      .from(googleCalendarConnections)
      .where(and(mine(), stillMember))
      .for("update");
    if (!ok) throw new LeaseLost();
  };
  const hold: Round = { conn, keep, fence, mine };
  let error: string | null = null;
  let capped = false;
  try {
    const token = await accessFor(deps, conn);
    await ensureChannel(deps, conn, token);
    await removeReserved(deps, conn, token);
    for (let round = 0; round < 3; round++) {
      const read = await pull(deps, hold, token);
      await push(deps, hold, token);
      if (!read) {
        capped = true;
        await db
          .update(googleCalendarConnections)
          .set({ dirty: true })
          .where(eq(googleCalendarConnections.id, id));
        break;
      }
      if (round === 2) break;
      const [again] = await db
        .update(googleCalendarConnections)
        .set({ dirty: false })
        .where(and(eq(googleCalendarConnections.id, id), eq(googleCalendarConnections.dirty, true)))
        .returning({ id: googleCalendarConnections.id });
      if (!again) break;
    }
    await removeReserved(deps, conn, token);
  } catch (err) {
    if (err instanceof LeaseLost) {
      log.warn("google_calendar.lease_lost", { id });
      return;
    }
    error = err instanceof GoogleReconnect ? RECONNECT : String((err as Error).message ?? err).slice(0, 300);
    log.warn("google_calendar.sync_failed", { id, err });
  }
  await db
    .update(googleCalendarConnections)
    .set({ syncingUntil: null, error, ...(error || capped ? {} : { syncedAt: deps.now() }) })
    .where(mine());
}

/** Overdue calendars run first (oldest attempt first) so failing links cannot starve the sweep. */
export async function googleSweep(deps: AppDeps, limit = 5): Promise<number> {
  if (!deps.google) return 0;
  const now = deps.now();
  const overdue = or(
    isNull(googleCalendarConnections.attemptedAt),
    lt(googleCalendarConnections.attemptedAt, new Date(now.getTime() - GOOGLE_SWEEP_MS)),
  );
  const due = await deps.db
    .select({ id: googleCalendarConnections.id })
    .from(googleCalendarConnections)
    .where(
      and(
        waiting,
        or(isNull(googleCalendarConnections.syncingUntil), lt(googleCalendarConnections.syncingUntil, now)),
        stillMember,
        or(
          eq(googleCalendarConnections.dirty, true),
          overdue,
          lt(googleCalendarConnections.channelExpiresAt, new Date(now.getTime() + RENEW_BEFORE_MS)),
        ),
      ),
    )
    .orderBy(
      sql`${overdue} desc`,
      sql`case when ${overdue} then coalesce(${googleCalendarConnections.attemptedAt}, 'epoch'::timestamptz) end asc nulls last`,
      desc(googleCalendarConnections.dirty),
      sql`${googleCalendarConnections.attemptedAt} asc nulls first`,
      asc(googleCalendarConnections.id),
    )
    .limit(limit);
  for (const r of due) deps.runtime.track(syncGoogle(deps, r.id), "google_calendar.sweep");
  return due.length;
}

export function nudgeGoogle(deps: AppDeps, workspaceId: string, entryId: string, users: string[] | null) {
  if (!deps.google) return;
  deps.runtime.track(
    (async () => {
      const copies = deps.db
        .select({ id: googleCalendarPairs.connectionId })
        .from(googleCalendarPairs)
        .where(eq(googleCalendarPairs.entryId, entryId));
      const rows = await deps.db
        .select({ id: googleCalendarConnections.id })
        .from(googleCalendarConnections)
        .where(
          and(
            eq(googleCalendarConnections.workspaceId, workspaceId),
            users
              ? or(
                  inArray(googleCalendarConnections.userId, users),
                  inArray(googleCalendarConnections.id, copies),
                )
              : undefined,
          ),
        );
      for (const r of rows) await syncGoogle(deps, r.id);
    })(),
    "google_calendar.nudge",
  );
}

interface Content {
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  location: string | null;
  description: string | null;
}

const hashOf = (c: Content) =>
  sha(JSON.stringify([c.title, c.allDay, c.start, c.end, c.location, c.description]));

const clean = (title: string, location?: string, description?: string) => ({
  title: title.trim().slice(0, 200) || "—",
  location: location?.trim().slice(0, 300) || null,
  description: description?.slice(0, 10_000) || null,
});

function contentOfGoogle(item: GoogleEvent): Content | null {
  const base = clean(item.summary ?? "", item.location, item.description);
  if (item.start?.date && item.end?.date)
    return { ...base, allDay: true, start: item.start.date, end: item.end.date };
  if (!item.start?.dateTime || !item.end?.dateTime) return null;
  const start = new Date(item.start.dateTime);
  const end = new Date(item.end.dateTime);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;
  return { ...base, allDay: false, start: start.toISOString(), end: end.toISOString() };
}

const nextDate = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

function contentHere(e: CalendarEvent): Content {
  const base = clean(e.title, e.location ?? undefined, e.description ?? undefined);
  if (e.allDay && e.startDate && e.endDate)
    return { ...base, allDay: true, start: e.startDate, end: nextDate(e.endDate) };
  return { ...base, allDay: false, start: e.start, end: e.end };
}

function toGoogle(c: Content, origin: string | null, entry: string | null = null): GoogleEventInput {
  return {
    summary: c.title,
    description: c.description,
    location: c.location,
    start: c.allDay ? { date: c.start } : { dateTime: c.start },
    end: c.allDay ? { date: c.end } : { dateTime: c.end },
    origin,
    entry: origin ? entry : null,
  };
}

const localDay = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return { y: y ?? 1970, m: m ?? 1, d: d ?? 1 };
};

function rowFields(c: Content, timezone: string) {
  return {
    title: c.title,
    allDay: c.allDay,
    start: c.allDay ? zonedTime(localDay(c.start), 0, 0, timezone) : new Date(c.start),
    end: c.allDay ? zonedTime(localDay(c.end), 0, 0, timezone) : new Date(c.end),
    timezone,
    location: c.location,
    description: c.description,
  };
}

const ownedBy = (row: EventRow, userId: string) =>
  row.createdBy.type === "person" &&
  row.createdBy.id === userId &&
  !row.rule &&
  row.participants.length > 0 &&
  row.participants.every((p) => p.type === "person" && p.id === userId);

/** Pulls incrementally via `syncToken` or fully after 410; only a completed full scan deletes unseen rows. */
async function pull(deps: AppDeps, round: Round, token: string): Promise<boolean> {
  const { db } = deps;
  const { conn, keep } = round;
  const api = apiOf(deps);
  // Advance cursor only while this round still owns the lease.
  const save = async (set: Partial<Conn>) => {
    const [ok] = await db
      .update(googleCalendarConnections)
      .set(set)
      .where(and(round.mine(), stillMember))
      .returning({ id: googleCalendarConnections.id });
    if (!ok) throw new LeaseLost();
    Object.assign(conn, set);
  };
  let restarted = false;
  for (;;) {
    if (!conn.syncToken && !conn.fullScanAt) await save({ fullScanAt: deps.now(), pageToken: null });
    const scan = conn.fullScanAt;
    try {
      let next: string | undefined;
      for (let page = 0; page < GOOGLE_LIMITS.pages; page++) {
        await keep();
        const r = await api.list(token, {
          syncToken: scan ? null : conn.syncToken,
          pageToken: conn.pageToken ?? undefined,
        });
        for (const item of r.items) await applyItem(deps, round, item, scan);
        next = r.nextSyncToken ?? next;
        if (r.nextPageToken) {
          await save({ pageToken: r.nextPageToken });
          continue;
        }
        if (scan) await dropUnseen(deps, round, scan);
        await save({
          syncToken: next ?? conn.syncToken,
          pageToken: null,
          fullScanAt: null,
          ...(scan
            ? {
                importedUntil: new Date(scan.getTime() + IMPORT_AHEAD),
                backfillTo: null,
                backfillToken: null,
              }
            : {}),
        });
        return await backfill(deps, round, token, save);
      }
      return false;
    } catch (err) {
      if (err instanceof GoogleGone && !restarted) {
        restarted = true;
        await save({
          syncToken: null,
          pageToken: null,
          fullScanAt: deps.now(),
          backfillTo: null,
          backfillToken: null,
        });
        continue;
      }
      throw err;
    }
  }
}

/** Fetches newly entered days at the edge of the moving import window. */
async function backfill(
  deps: AppDeps,
  round: Round,
  token: string,
  save: (set: Partial<Conn>) => Promise<void>,
): Promise<boolean> {
  const { conn } = round;
  const from = conn.importedUntil;
  if (!from) return true;
  if (!conn.backfillTo) {
    const until = new Date(deps.now().getTime() + IMPORT_AHEAD);
    if (until.getTime() - from.getTime() < DAY) return true;
    await save({ backfillTo: until, backfillToken: null });
  }
  const to = conn.backfillTo ?? from;
  for (let page = 0; page < GOOGLE_LIMITS.pages; page++) {
    await round.keep();
    const r = await apiOf(deps).list(token, {
      timeMin: from,
      timeMax: to,
      pageToken: conn.backfillToken ?? undefined,
    });
    for (const item of r.items) await applyItem(deps, round, item, null);
    if (r.nextPageToken) {
      await save({ backfillToken: r.nextPageToken });
      continue;
    }
    await save({ importedUntil: to, backfillTo: null, backfillToken: null });
    return true;
  }
  return false;
}

async function pairByGoogleId(deps: AppDeps, connId: string, googleId: string): Promise<Pair | null> {
  const [l] = await deps.db
    .select()
    .from(googleCalendarPairs)
    .where(and(eq(googleCalendarPairs.connectionId, connId), eq(googleCalendarPairs.googleId, googleId)));
  return l ?? null;
}

const pairWhere = (l: Pair) =>
  and(
    eq(googleCalendarPairs.connectionId, l.connectionId),
    eq(googleCalendarPairs.entryId, l.entryId),
    eq(googleCalendarPairs.occurrence, l.occurrence),
  );

async function lockedRow(tx: Db, conn: Conn, id: string): Promise<EventRow | null> {
  const [row] = await tx
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, conn.workspaceId)))
    .for("update");
  return row ?? null;
}

/** Google updates apply only to a user's unshared single event; shared or recurring imports stay local. */
const followsGoogle = (row: EventRow, link: Pair, userId: string) =>
  link.occurrence === "" && !row.ruledHere && ownedBy(row, userId);

/** Marks an import (on its series root and pair) as local once shared or made recurring so Google is never overwritten. */
export async function ruleHereIfShared(db: Db, row: EventRow) {
  if (row.ruledHere || (row.createdBy.type === "person" && ownedBy(row, row.createdBy.id))) return;
  const root = row.seriesId ?? row.id;
  const frozen = await db
    .update(googleCalendarPairs)
    .set({ frozen: true })
    .where(and(eq(googleCalendarPairs.entryId, root), eq(googleCalendarPairs.origin, "google")))
    .returning({ entryId: googleCalendarPairs.entryId });
  if (frozen.length > 0)
    await db.update(calendarEntries).set({ ruledHere: true }).where(eq(calendarEntries.id, root));
}

/** Lock order: event row, then pair row (prevents deadlocks with local edits). */
async function lockedPairOf(
  tx: Db,
  conn: Conn,
  seen: Pair,
): Promise<{ row: EventRow | null; link: Pair | null }> {
  const row = await lockedRow(tx, conn, seen.entryId);
  const [link] = await tx.select().from(googleCalendarPairs).where(pairWhere(seen)).for("update");
  return { row, link: link ?? null };
}

type Announce = ((deps: AppDeps) => void) | undefined;

async function goneThere(
  deps: AppDeps,
  tx: Db,
  conn: Conn,
  link: Pair,
  row: EventRow | null,
): Promise<Announce> {
  await tx.delete(googleCalendarPairs).where(pairWhere(link));
  if (!row || !followsGoogle(row, link, conn.userId)) return;
  await tx.delete(calendarEntries).where(eq(calendarEntries.id, row.id));
  await recordChange(
    { ...deps, db: tx },
    {
      workspaceId: conn.workspaceId,
      entryId: row.id,
      actor: { type: "person", id: conn.userId },
      kind: "deleted",
      before: row,
    },
  );
  return (d) => publishDeleted(d, row, "all", null);
}

const reserve = (tx: Db, deps: AppDeps, conn: Conn, googleId: string) =>
  tx
    .insert(googleCalendarCleanups)
    .values({
      workspaceId: conn.workspaceId,
      userId: conn.userId,
      email: conn.email,
      googleId,
      createdAt: deps.now(),
    })
    .onConflictDoNothing();

async function reserved(db: Db, conn: Conn, googleId: string): Promise<boolean> {
  const [r] = await db
    .select({ id: googleCalendarCleanups.googleId })
    .from(googleCalendarCleanups)
    .where(
      and(
        eq(googleCalendarCleanups.workspaceId, conn.workspaceId),
        eq(googleCalendarCleanups.userId, conn.userId),
        eq(googleCalendarCleanups.email, conn.email),
        eq(googleCalendarCleanups.googleId, googleId),
      ),
    );
  return !!r;
}

/** Re-adopts orphaned copies matching this link's mark, or queues untracked copies with this user's mark for removal. */
async function adopt(
  deps: AppDeps,
  tx: Db,
  conn: Conn,
  item: GoogleEvent,
  scan: Date | null,
): Promise<Announce> {
  if (item.status === "cancelled") return;
  const [entryId, occurrence, connId] = (vanrMark(item).entry ?? "").split("|");
  const row = entryId && connId === conn.id ? await lockedRow(tx, conn, entryId) : null;
  const content = contentOfGoogle(item);
  const [paired] =
    row && content && occurrence !== undefined && !(await reserved(tx, conn, item.id))
      ? await tx
          .insert(googleCalendarPairs)
          .values({
            connectionId: conn.id,
            entryId: row.id,
            occurrence,
            googleId: item.id,
            origin: "here",
            hash: hashOf(content),
            start: new Date(occurrence || row.start),
            seenAt: scan,
          })
          .onConflictDoNothing()
          .returning({ id: googleCalendarPairs.googleId })
      : [];
  if (!paired) await reserve(tx, deps, conn, item.id);
}

const zoneOf = async (tx: Db, conn: Conn, item: GoogleEvent) =>
  item.start?.timeZone && isTimezone(item.start.timeZone)
    ? item.start.timeZone
    : await timezoneOf(tx, conn.workspaceId, conn.userId);

/** Stores Google busy intervals separately for free/busy lookup without exposing cross-workspace details. */
async function keepBusy(deps: AppDeps, tx: Db, conn: Conn, item: GoogleEvent, scan: Date | null) {
  const where = and(
    eq(googleCalendarBusyTimes.connectionId, conn.id),
    eq(googleCalendarBusyTimes.googleId, item.id),
  );
  const content =
    item.status === "cancelled" || item.transparency === "transparent" ? null : contentOfGoogle(item);
  const at = content ? rowFields(content, content.allDay ? await zoneOf(tx, conn, item) : "UTC") : null;
  const now = deps.now().getTime();
  if (!at || at.end.getTime() < now - BACK || at.start.getTime() > now + IMPORT_AHEAD) {
    await tx.delete(googleCalendarBusyTimes).where(where);
    return;
  }
  await tx
    .insert(googleCalendarBusyTimes)
    .values({
      connectionId: conn.id,
      workspaceId: conn.workspaceId,
      userId: conn.userId,
      googleId: item.id,
      start: at.start,
      end: at.end,
      seenAt: scan,
    })
    .onConflictDoUpdate({
      target: [googleCalendarBusyTimes.connectionId, googleCalendarBusyTimes.googleId],
      set: { start: at.start, end: at.end, seenAt: scan },
    });
}

/** Single user-only imports marked Free (transparent) in Google; excluded from busy time. */
export async function freeImports(db: Db, rows: readonly EventRow[]): Promise<Set<string>> {
  const ids = rows.filter((r) => !r.ruledHere && !r.rule).map((r) => r.id);
  if (ids.length === 0) return new Set();
  const free = await db
    .select({ entryId: googleCalendarPairs.entryId })
    .from(googleCalendarPairs)
    .where(
      and(
        inArray(googleCalendarPairs.entryId, ids),
        eq(googleCalendarPairs.origin, "google"),
        eq(googleCalendarPairs.free, true),
      ),
    );
  return new Set(free.map((f) => f.entryId));
}

export function googleBusyOf(
  db: Db,
  workspaceId: string,
  userIds: readonly string[],
  from: Date,
  to: Date,
  limit: number,
) {
  return db
    .select({ start: googleCalendarBusyTimes.start, end: googleCalendarBusyTimes.end })
    .from(googleCalendarBusyTimes)
    .where(
      and(
        eq(googleCalendarBusyTimes.workspaceId, workspaceId),
        inArray(googleCalendarBusyTimes.userId, [...userIds]),
        lt(googleCalendarBusyTimes.start, to),
        gt(googleCalendarBusyTimes.end, from),
      ),
    )
    .limit(limit);
}

/** Applies one pulled event under the round lease; ignores foreign-workspace Vanr copies except as busy time. */
async function applyItem(deps: AppDeps, round: Round, item: GoogleEvent, scan: Date | null) {
  const announce = await deps.db.transaction(async (tx) => {
    await round.fence(tx);
    return applyLocked(deps, tx, round.conn, item, scan);
  });
  announce?.(deps);
}

async function applyLocked(
  deps: AppDeps,
  tx: Db,
  conn: Conn,
  item: GoogleEvent,
  scan: Date | null,
): Promise<Announce> {
  const { origin } = vanrMark(item);
  const ours = origin === markerOf(conn);
  // Copies from another workspace/user are stored only as busy time.
  if (origin !== undefined && !ours) {
    await keepBusy(deps, tx, conn, item, scan);
    return;
  }
  const seen = await pairByGoogleId({ ...deps, db: tx }, conn.id, item.id);
  const { row, link } = seen ? await lockedPairOf(tx, conn, seen) : { row: null, link: null };
  // Its pair went while the event's lock was awaited: the next read sees the item again.
  if (seen && !link) return;
  if (ours && !link) return adopt(deps, tx, conn, item, scan);
  if (!ours) await keepBusy(deps, tx, conn, item, scan);
  if (item.status === "cancelled") return link ? goneThere(deps, tx, conn, link, row) : undefined;
  const free = link?.origin === "google" ? item.transparency === "transparent" : undefined;
  if (link && (scan || (free !== undefined && free !== link.free)))
    await tx
      .update(googleCalendarPairs)
      .set({ ...(scan ? { seenAt: scan } : {}), ...(free !== undefined ? { free } : {}) })
      .where(pairWhere(link));
  const content = contentOfGoogle(item);
  if (!content) return;
  const hash = hashOf(content);
  if (link) {
    if (link.hash === hash) return;
    const follows = !!row && followsGoogle(row, link, conn.userId);
    // Locally-ruled import: refresh pair hash and leave the Google original untouched.
    await tx.update(googleCalendarPairs).set({ hash }).where(pairWhere(link));
    if (!row || !follows || hashOf(contentHere(toEvent(row))) === hash) return;
    const [updated] = await tx
      .update(calendarEntries)
      .set({ ...rowFields(content, row.timezone), updatedAt: deps.now() })
      .where(eq(calendarEntries.id, row.id))
      .returning();
    if (!updated) return;
    await recordChange(
      { ...deps, db: tx },
      {
        workspaceId: conn.workspaceId,
        entryId: row.id,
        actor: { type: "person", id: conn.userId },
        kind: "updated",
        before: row,
        after: updated,
      },
    );
    return (d) => publishEvent(d, updated);
  }
  const now = deps.now().getTime();
  const end = content.allDay ? Date.parse(`${content.end}T00:00:00Z`) : Date.parse(content.end);
  const start = content.allDay ? Date.parse(`${content.start}T00:00:00Z`) : Date.parse(content.start);
  if (end < now - BACK || start > now + IMPORT_AHEAD) return;
  const tz = await zoneOf(tx, conn, item);
  const at = deps.now();
  const me = { type: "person" as const, id: conn.userId };
  const [created] = await tx
    .insert(calendarEntries)
    .values({
      id: newId("evt"),
      workspaceId: conn.workspaceId,
      ...rowFields(content, tz),
      participants: [me],
      createdBy: me,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!created) throw new Error("event insert failed");
  await tx.insert(googleCalendarPairs).values({
    connectionId: conn.id,
    entryId: created.id,
    occurrence: "",
    googleId: item.id,
    origin: "google",
    hash,
    start: created.start,
    seenAt: scan,
    free: item.transparency === "transparent",
  });
  await recordChange(
    { ...deps, db: tx },
    { workspaceId: conn.workspaceId, entryId: created.id, actor: me, kind: "created", after: created },
  );
  return (d) => publishEvent(d, created);
}

async function dropUnseen(deps: AppDeps, round: Round, scan: Date) {
  const unseen = (connId: string) =>
    and(
      eq(googleCalendarPairs.connectionId, connId),
      or(isNull(googleCalendarPairs.seenAt), lt(googleCalendarPairs.seenAt, scan)),
    );
  await deps.db.transaction(async (tx) => {
    await round.fence(tx);
    await tx
      .delete(googleCalendarBusyTimes)
      .where(
        and(
          eq(googleCalendarBusyTimes.connectionId, round.conn.id),
          or(isNull(googleCalendarBusyTimes.seenAt), lt(googleCalendarBusyTimes.seenAt, scan)),
        ),
      );
  });
  const links = await deps.db.select().from(googleCalendarPairs).where(unseen(round.conn.id));
  for (const l of links) {
    const announce = await deps.db.transaction(async (tx) => {
      await round.fence(tx);
      const { row, link } = await lockedPairOf(tx, round.conn, l);
      if (!link || (link.seenAt && link.seenAt >= scan)) return undefined;
      return goneThere(deps, tx, round.conn, link, row);
    });
    announce?.(deps);
  }
}

async function linkAlive(deps: AppDeps, conn: Conn): Promise<boolean> {
  const [row] = await deps.db
    .select({ error: googleCalendarConnections.error })
    .from(googleCalendarConnections)
    .where(and(eq(googleCalendarConnections.id, conn.id), stillMember));
  return !!row && row.error !== UNLINKING && row.error !== RECONNECT;
}

async function memberOf(deps: AppDeps, conn: Conn): Promise<WorkspaceMember | null> {
  const [m] = await deps.db
    .select()
    .from(members)
    .where(and(eq(members.workspaceId, conn.workspaceId), eq(members.userId, conn.userId)));
  return m ? { workspaceId: m.workspaceId, userId: m.userId, role: m.role, handle: m.handle } : null;
}

const notThere = (err: unknown) => err instanceof GoogleError && (err.status === 404 || err.status === 410);

/** Inserts copy with deterministic ID; on 409 adopts only if the mark matches, else retries with a Google ID. */
async function sendCopy(
  api: GoogleCalendarApi,
  token: string,
  id: string,
  e: GoogleEventInput,
  keep: () => Promise<void>,
  leaving: () => Promise<boolean>,
) {
  try {
    return (await api.insert(token, e, id)).id;
  } catch (err) {
    if (!(err instanceof GoogleError && err.status === 409)) throw err;
  }
  // A round that lost the lease while inserting must not overwrite the copy another round already sent.
  await keep();
  const there = await api.get(token, id);
  const mark = vanrMark(there);
  await keep();
  if (
    there &&
    there.status !== "cancelled" &&
    mark?.origin === e.origin &&
    mark?.entry === e.entry &&
    !(await leaving())
  ) {
    try {
      await api.patch(token, id, e);
      return id;
    } catch (err) {
      if (!notThere(err)) throw err;
    }
    await keep();
  }
  return (await api.insert(token, e)).id;
}

/** Reconciles local occurrences to Google; never writes to locally-ruled shared/recurring imports. */
async function push(deps: AppDeps, round: Round, token: string) {
  const { db } = deps;
  const { conn, keep } = round;
  const api = apiOf(deps);
  const me = await memberOf(deps, conn);
  if (!me) return;
  const now = deps.now().getTime();
  const from = new Date(now - BACK);
  const to = new Date(now + AHEAD);
  const links = await db
    .select()
    .from(googleCalendarPairs)
    .where(eq(googleCalendarPairs.connectionId, conn.id));
  const keyOf = (entryId: string, occurrence: string) => `${entryId}|${occurrence}`;
  const byKey = new Map(links.map((l) => [keyOf(l.entryId, l.occurrence), l]));
  const wanted = new Set<string>();
  let writes = 0;
  const whenUnlinked = async (googleId: string) => {
    if (await linkAlive(deps, conn)) return;
    await reserve(db, deps, conn, googleId);
    await removeReserved(deps, conn, token);
  };
  const frozenNow = async (l: Pair) => {
    const [now] = await db
      .select({ frozen: googleCalendarPairs.frozen })
      .from(googleCalendarPairs)
      .where(pairWhere(l));
    return now?.frozen ?? true;
  };
  /** Persists pair hash/Free mark and busy time under the round lease. */
  const savedImport = (link: Pair, set: { hash: string; start: Date; seenAt?: Date }, saved: GoogleEvent) =>
    db.transaction(async (tx) => {
      await round.fence(tx);
      await tx
        .update(googleCalendarPairs)
        .set({ ...set, free: saved.transparency === "transparent" })
        .where(pairWhere(link));
      await keepBusy(deps, tx, conn, saved, conn.fullScanAt);
    });
  const reconcile = async (row: EventRow, e: CalendarEvent): Promise<boolean> => {
    const occurrence = e.instanceStart ?? "";
    const link = byKey.get(keyOf(row.id, occurrence));
    const content = contentHere(e);
    const hash = hashOf(content);
    if (link?.hash === hash) return true;
    // Never write back to locally-ruled imports.
    if (link?.origin === "google" && !followsGoogle(row, link, conn.userId)) return true;
    if (writes >= GOOGLE_LIMITS.writes) return false;
    writes++;
    await keep();
    const seenAt = conn.fullScanAt;
    if (link) {
      const copy = link.origin === "here";
      // Re-read event then pair right before writing in case a share, repeat, or delete committed.
      if (!copy) {
        const [now] = await db
          .select()
          .from(calendarEntries)
          .where(and(eq(calendarEntries.id, row.id), eq(calendarEntries.workspaceId, conn.workspaceId)));
        if (!now || !followsGoogle(now, link, conn.userId) || (await frozenNow(link))) return true;
      }
      try {
        const saved = await api.patch(
          token,
          link.googleId,
          copy
            ? toGoogle(content, markerOf(conn), copyMark(conn, row.id, occurrence))
            : toGoogle(content, null),
        );
        const set = { hash, start: new Date(e.start), ...(seenAt ? { seenAt } : {}) };
        if (copy) await db.update(googleCalendarPairs).set(set).where(pairWhere(link));
        else await savedImport(link, set, saved);
      } catch (err) {
        if (!notThere(err)) throw err;
        await db.delete(googleCalendarPairs).where(pairWhere(link));
      }
      if (copy) await whenUnlinked(link.googleId);
      return true;
    }
    const own = copyIdOf(deps.config.authSecret, conn.id, row.id, occurrence);
    const id = await sendCopy(
      api,
      token,
      own,
      toGoogle(content, markerOf(conn), copyMark(conn, row.id, occurrence)),
      keep,
      () => reserved(db, conn, own),
    );
    try {
      await keep();
      await db.transaction(async (tx) => {
        await round.fence(tx);
        await tx
          .insert(googleCalendarPairs)
          .values({
            connectionId: conn.id,
            entryId: row.id,
            occurrence,
            googleId: id,
            origin: "here",
            hash,
            start: new Date(e.start),
            seenAt,
          })
          .onConflictDoNothing();
      });
    } catch (err) {
      if (!(await linkAlive(deps, conn)))
        await api.remove(token, id).catch((e) => log.warn("google_calendar.remove_failed", { err: e }));
      // Lost lease after inserting a Google-assigned ID: queue for removal unless already adopted.
      else if (id !== own)
        await db.transaction(async (tx) => {
          await lockedRow(tx, conn, row.id);
          if (!(await pairByGoogleId({ ...deps, db: tx }, conn.id, id))) await reserve(tx, deps, conn, id);
        });
      throw err;
    }
    return true;
  };
  for (const row of await eventsInRange(db, me, from, to))
    for (const e of expand(row, from, to)) {
      wanted.add(keyOf(row.id, e.instanceStart ?? ""));
      if (!(await reconcile(row, e))) return;
    }
  for (const l of links) {
    if (wanted.has(keyOf(l.entryId, l.occurrence))) continue;
    const [row] = await db
      .select()
      .from(calendarEntries)
      .where(and(eq(calendarEntries.id, l.entryId), eq(calendarEntries.workspaceId, conn.workspaceId)));
    if (row && l.occurrence === "" && !row.rule && canSeeEvent(row, me)) {
      if (!(await reconcile(row, toEvent(row)))) return;
      continue;
    }
    if (l.origin === "here" && l.start < from) continue;
    // Keep pair for deleted locally-ruled imports so a full scan does not re-import them. Re-read pair after event.
    if (l.origin === "google" && (row || (await frozenNow(l)))) continue;
    if (writes >= GOOGLE_LIMITS.writes) return;
    writes++;
    await keep();
    await api.remove(token, l.googleId);
    await db.delete(googleCalendarPairs).where(pairWhere(l));
    if (l.origin === "google")
      await db
        .delete(googleCalendarBusyTimes)
        .where(
          and(
            eq(googleCalendarBusyTimes.connectionId, conn.id),
            eq(googleCalendarBusyTimes.googleId, l.googleId),
          ),
        );
  }
}
