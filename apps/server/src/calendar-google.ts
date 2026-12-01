// Google Calendar both ways. A person links their primary calendar through OAuth (offline access). From Google to
// here: an incremental read with `syncToken`, as occurrences; a 410 (stale token) makes a full read and removes here
// what didn't come. An event from there becomes an event here of that person only (they are its participant, so
// the visibility rule doesn't open it to the workspace). From here to there: a reconciliation of what the person sees
// on the calendar (the ICS feed's window), inserting, changing and deleting until Google matches; the copy carries
// `origin` (a mark of the workspace and the person, the same after reconnecting) and the read doesn't bring it back.
// The copy is born with an id derived from workspace, person and occurrence: sending it again (a repeated round, a
// crash between the insert and the pair, a reconnection) gives 409 and adopts the one already there instead of
// duplicating it. Each side's pair lives in `google_calendar_pairs`, with the hash of the content from the last time
// they matched.
// Google's push (the `watch` channel) only wakes the read: it expires in days and is renewed a day before; with no
// delivery guarantee, the sweep reads again every 15 minutes.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { CalendarEvent, GoogleCalendarStatus } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { isTimezone, zonedTime } from "@vanr/engine/recurrence";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, asc, count, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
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
import type { AppDeps, WorkspaceMember } from "./context";
import { HttpError } from "./http";
import {
  type GoogleCalendarApi,
  GoogleError,
  type GoogleEvent,
  type GoogleEventInput,
  GoogleGone,
  GoogleReconnect,
} from "./integrations/google-calendar";
import { log } from "./logger";

const { googleCalendarConnections, googleCalendarPairs, calendarEntries, members } = schema;

/** The connection's person is still in its workspace: one who left stops syncing, in or out. */
const stillMember = sql`exists (select 1 from ${members} where ${members.workspaceId} = ${googleCalendarConnections.workspaceId} and ${members.userId} = ${googleCalendarConnections.userId})`;
type Conn = typeof googleCalendarConnections.$inferSelect;
type Pair = typeof googleCalendarPairs.$inferSelect;

const DAY = 86_400_000;
/** From here to there, the ICS feed's window. */
const BACK = 30 * DAY;
const AHEAD = 180 * DAY;
/** From there to here, a year ahead (an endless series comes as occurrences). */
const IMPORT_AHEAD = 365 * DAY;
/** The sweep: Google's push isn't guaranteed. */
export const GOOGLE_SWEEP_MS = 15 * 60_000;
const RENEW_BEFORE_MS = DAY;
const LEASE_MS = 2 * 60_000;
/**
 * Writes to Google and pages read per round: the rest goes in the next one, without blowing the quota. A variable
 * so the tests reach the caps with a few events.
 */
export const GOOGLE_LIMITS = { writes: 200, pages: 200 };
const STATE_TTL_MS = 10 * 60_000;
/** Google refused the refresh: only connecting again fixes it. */
export const RECONNECT = "reconnect";
/** The link is being removed: a round still running drops what it sends. */
const UNLINKING = "unlinking";
export const GOOGLE_HOOK_PATH = "/api/v1/hooks/google-calendar";
/** A browser navigation: Google's return comes with the session cookie, and the session says who came back. */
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

/** Mark of the copies sent from here: of the workspace and the person, not of the link (which changes on reconnect). */
const markerOf = (conn: Conn) =>
  sha(`google-calendar-origin|${conn.workspaceId}|${conn.userId}`).slice(0, 32);

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";
/** The copy's id on Google (base32hex, 40 characters = 200 bits): the same for the same occurrence. */
function copyIdOf(conn: Conn, entryId: string, occurrence: string): string {
  const bytes = createHash("sha256")
    .update(`${conn.workspaceId}|${conn.userId}|${entryId}|${occurrence}`)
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

/** Another round took the lease (ours ran past its time): this one stops without touching anything. */
class LeaseLost extends Error {}

function apiOf(deps: AppDeps): GoogleCalendarApi {
  if (!deps.google)
    throw new HttpError(404, "calendar.google_unconfigured", "Google Calendar is not set up on this server");
  return deps.google;
}

const redirectUri = (deps: AppDeps) => `${deps.config.publicUrl}${GOOGLE_CALLBACK_PATH}`;

/** The push's https base; without one (a server on http), only the sweep. */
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

/** The address of Google's consent screen. The `state` goes sealed and says who asked, in which workspace and until when. */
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

/**
 * Back from Google. It only counts for whoever asked (the session is the same person as the `state`), in time and
 * still in the workspace: a consent link sent to someone else doesn't link their calendar to the sender's account.
 * Returns the screen path the person goes back to.
 */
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
  // Too long on the consent screen, or Google refused the code: the person comes back and tries again.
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
  const old = await connOf(deps, st.w, st.u);
  // Another Google account: what came from the old one leaves here and the read starts over.
  if (old && old.email !== t.email) await dropConnection(deps, old);
  const values = {
    email: t.email,
    accessToken: box.seal(t.accessToken),
    refreshToken: box.seal(t.refreshToken),
    tokenExpiresAt: t.expiresAt,
    error: null,
  };
  const [conn] = await deps.db
    .insert(googleCalendarConnections)
    .values({ id: newId("gcon"), workspaceId: st.w, userId: st.u, createdAt: deps.now(), ...values })
    .onConflictDoUpdate({
      target: [googleCalendarConnections.workspaceId, googleCalendarConnections.userId],
      set: values,
    })
    .returning({ id: googleCalendarConnections.id });
  if (conn) deps.runtime.track(syncGoogle(deps, conn.id), "google_calendar.connect");
  return `${back}?google=connected`;
}

/**
 * Unlinking: the rounds stop, what came from Google leaves here and the copies sent from here leave the person's
 * Google Calendar (while the token still works; with Google refusing it, they stay there).
 */
export async function googleDisconnect(deps: AppDeps, me: WorkspaceMember) {
  const conn = await connOf(deps, me.workspaceId, me.userId);
  if (conn) await dropConnection(deps, conn);
}

/** The membership ended: the calendar unlinks as if the person had disconnected it. */
export async function googleForget(deps: AppDeps, workspaceId: string, userId: string) {
  const conn = await connOf(deps, workspaceId, userId);
  if (conn) await dropConnection(deps, conn);
}

async function dropConnection(deps: AppDeps, conn: Conn) {
  const { db } = deps;
  // A round under way loses its lease at its next step, and no new one starts meanwhile.
  await db
    .update(googleCalendarConnections)
    .set({ syncingUntil: new Date(deps.now().getTime() + 10 * LEASE_MS), error: UNLINKING })
    .where(eq(googleCalendarConnections.id, conn.id));
  let token: string | null = null;
  if (deps.google)
    token = await accessFor(deps, conn).catch((err) => {
      log.warn("google_calendar.unlink_token_failed", { err });
      return null;
    });
  if (token && conn.channelId && conn.channelResourceId)
    await apiOf(deps)
      .stop(token, { id: conn.channelId, resourceId: conn.channelResourceId })
      .catch((err) => log.warn("google_calendar.stop_failed", { err }));
  // The imported events, the copies' links and the link leave together, under the link's lock: an import or a
  // copy's link can't land in between (a round that sent a copy meanwhile removes it itself, see `push`).
  const { gone, sent } = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: googleCalendarConnections.id })
      .from(googleCalendarConnections)
      .where(eq(googleCalendarConnections.id, conn.id))
      .for("update");
    if (!locked) return { gone: [], sent: [] };
    const sent = await tx
      .select({ googleId: googleCalendarPairs.googleId })
      .from(googleCalendarPairs)
      .where(and(eq(googleCalendarPairs.connectionId, conn.id), eq(googleCalendarPairs.origin, "here")));
    const imported = tx
      .select({ entryId: googleCalendarPairs.entryId })
      .from(googleCalendarPairs)
      .where(and(eq(googleCalendarPairs.connectionId, conn.id), eq(googleCalendarPairs.origin, "google")));
    const rows = await tx
      .delete(calendarEntries)
      .where(and(eq(calendarEntries.workspaceId, conn.workspaceId), inArray(calendarEntries.id, imported)))
      .returning();
    await tx.delete(googleCalendarConnections).where(eq(googleCalendarConnections.id, conn.id));
    return { gone: rows, sent };
  });
  for (const row of gone) publishDeleted(deps, row, "all", null);
  if (token && sent.length > 0) {
    const api = apiOf(deps);
    const removing = (async () => {
      for (const { googleId } of sent)
        await api.remove(token, googleId).catch((err) => log.warn("google_calendar.remove_failed", { err }));
    })();
    deps.runtime.track(removing, "google_calendar.unlink");
  }
}

/** A valid access token; close to expiring, it refreshes and saves. */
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

/** The push channel: opens when missing and renews a day before it expires; the old one stops after the new. */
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
    // Without push the sweep covers it; the next round tries again.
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

/**
 * A notice from Google. It counts only with the channel's id and the token only the channel's owner knows; the
 * read runs in the background. The first notice (`sync`) only confirms the new channel.
 */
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

/**
 * One round: reads from there and reconciles from here. One at a time per calendar (a lease in `syncingUntil`);
 * whoever arrives midway marks `dirty` and the running round runs again at its end. An error stays in `error` (the
 * screen shows it) and the sweep tries again, except `reconnect`, which waits for the person to connect again.
 */
export async function syncGoogle(deps: AppDeps, id: string): Promise<void> {
  const { db } = deps;
  const now = deps.now();
  // The stored deadline is the lease's identity: only whoever sees the previous one expired takes it, and the new
  // deadline comes after it. Renewing and releasing only count with a deadline equal to ours.
  let lease = new Date(now.getTime() + LEASE_MS);
  const [conn] = await db
    .update(googleCalendarConnections)
    .set({ syncingUntil: lease, dirty: false, attemptedAt: now })
    .where(
      and(
        eq(googleCalendarConnections.id, id),
        or(isNull(googleCalendarConnections.syncingUntil), lt(googleCalendarConnections.syncingUntil, now)),
        or(isNull(googleCalendarConnections.error), ne(googleCalendarConnections.error, RECONNECT)),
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
  /**
   * Before each page and each write: the lease is still this round's, the link still exists and the person is still
   * in the workspace (an unlinking or a removal takes effect at the next step), and the term starts again.
   */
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
  let error: string | null = null;
  let capped = false;
  try {
    const token = await accessFor(deps, conn);
    await ensureChannel(deps, conn, token);
    for (let round = 0; round < 3; round++) {
      const read = await pull(deps, conn, token, keep);
      await push(deps, conn, token, keep);
      // Stopped at the page cap: the next round goes on from there soon, and this one isn't a complete read.
      if (!read) {
        capped = true;
        await db
          .update(googleCalendarConnections)
          .set({ dirty: true })
          .where(eq(googleCalendarConnections.id, id));
        break;
      }
      // The last pass leaves a request that came meanwhile marked: the sweep picks it up first.
      if (round === 2) break;
      const [again] = await db
        .update(googleCalendarConnections)
        .set({ dirty: false })
        .where(and(eq(googleCalendarConnections.id, id), eq(googleCalendarConnections.dirty, true)))
        .returning({ id: googleCalendarConnections.id });
      if (!again) break;
    }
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

/**
 * The tick's sweep: a calendar with a pending notice, tried over 15 minutes ago, or with a channel to renew. The
 * longest waiting go first, so calendars that keep failing can't hold every turn.
 */
export async function googleSweep(deps: AppDeps, limit = 5): Promise<number> {
  if (!deps.google) return 0;
  const now = deps.now();
  const due = await deps.db
    .select({ id: googleCalendarConnections.id })
    .from(googleCalendarConnections)
    .where(
      and(
        or(isNull(googleCalendarConnections.error), ne(googleCalendarConnections.error, RECONNECT)),
        or(isNull(googleCalendarConnections.syncingUntil), lt(googleCalendarConnections.syncingUntil, now)),
        stillMember,
        or(
          eq(googleCalendarConnections.dirty, true),
          isNull(googleCalendarConnections.attemptedAt),
          lt(googleCalendarConnections.attemptedAt, new Date(now.getTime() - GOOGLE_SWEEP_MS)),
          lt(googleCalendarConnections.channelExpiresAt, new Date(now.getTime() + RENEW_BEFORE_MS)),
        ),
      ),
    )
    .orderBy(
      desc(googleCalendarConnections.dirty),
      sql`${googleCalendarConnections.attemptedAt} asc nulls first`,
      asc(googleCalendarConnections.id),
    )
    .limit(limit);
  for (const r of due) deps.runtime.track(syncGoogle(deps, r.id), "google_calendar.sweep");
  return due.length;
}

/**
 * An event changed here: the calendars of whoever sees it now and those that already hold a copy of it sync (whoever
 * stopped seeing it loses the copy). The reconciliation finds what changed.
 */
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

// ---- content on both sides ----

/** What is compared on both sides. All day: dates, with an exclusive end (as Google has it). */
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

/** The limits of the routes here: what comes from Google fits an event here. */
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

/** An event of the person alone: they created it, nobody else takes part and it isn't a series. Deleting or editing the copy on Google counts here. */
/** The person's own event: theirs, single, and with them as its only person (one with nobody is the workspace's). */
const ownedBy = (row: EventRow, userId: string) => {
  const people = row.participants.filter((p) => p.type === "person");
  return (
    row.createdBy.type === "person" &&
    row.createdBy.id === userId &&
    !row.rule &&
    people.length > 0 &&
    people.every((p) => p.id === userId)
  );
};

// ---- from Google to here ----

/**
 * Reads from Google: incremental with the `syncToken`, full without one (the first time, or after a 410). A read
 * that reaches the page cap keeps its cursor and the next round goes on from there; only a full read that reached
 * its end removes what it didn't see. Then the days the import window gained since the last time are read too.
 * Whether the read reached its end.
 */
async function pull(deps: AppDeps, conn: Conn, token: string, keep: () => Promise<void>): Promise<boolean> {
  const { db } = deps;
  const api = apiOf(deps);
  const save = async (set: Partial<Conn>) => {
    Object.assign(conn, set);
    await db.update(googleCalendarConnections).set(set).where(eq(googleCalendarConnections.id, conn.id));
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
        for (const item of r.items) await applyItem(deps, conn, item, scan);
        next = r.nextSyncToken ?? next;
        if (r.nextPageToken) {
          await save({ pageToken: r.nextPageToken });
          continue;
        }
        if (scan) await dropUnseen(deps, conn, scan);
        await save({
          syncToken: next ?? conn.syncToken,
          pageToken: null,
          fullScanAt: null,
          ...(scan ? { importedUntil: new Date(scan.getTime() + IMPORT_AHEAD) } : {}),
        });
        return await backfill(deps, conn, token, keep, save);
      }
      return false;
    } catch (err) {
      // The token (or a resumed page) expired: one full read from the start.
      if (err instanceof GoogleGone && !restarted) {
        restarted = true;
        await save({ syncToken: null, pageToken: null, fullScanAt: deps.now() });
        continue;
      }
      throw err;
    }
  }
}

/**
 * The window moves a day at a time: an event already on Google that only now falls inside it never comes in an
 * incremental read (it didn't change), so the days added since the last time are read on their own.
 */
async function backfill(
  deps: AppDeps,
  conn: Conn,
  token: string,
  keep: () => Promise<void>,
  save: (set: Partial<Conn>) => Promise<void>,
): Promise<boolean> {
  const until = new Date(deps.now().getTime() + IMPORT_AHEAD);
  const from = conn.importedUntil;
  if (!from || until.getTime() - from.getTime() < DAY) return true;
  let pageToken: string | undefined;
  for (let page = 0; page < GOOGLE_LIMITS.pages; page++) {
    await keep();
    const r = await apiOf(deps).list(token, { timeMin: from, timeMax: until, pageToken });
    for (const item of r.items) await applyItem(deps, conn, item, null);
    pageToken = r.nextPageToken;
    if (!pageToken) {
      await save({ importedUntil: until });
      return true;
    }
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

async function eventRow(deps: AppDeps, conn: Conn, id: string): Promise<EventRow | null> {
  const [row] = await deps.db
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, conn.workspaceId)));
  return row ?? null;
}

/** The event and its link to Google leave together: a failure in between leaves neither behind. */
async function deleteHere(deps: AppDeps, conn: Conn, row: EventRow, link: Pair) {
  const gone = await deps.db.transaction(async (tx) => {
    await tx.delete(googleCalendarPairs).where(pairWhere(link));
    const [deleted] = await tx.delete(calendarEntries).where(eq(calendarEntries.id, row.id)).returning();
    if (!deleted) return false;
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
    return true;
  });
  if (gone) publishDeleted(deps, row, "all", null);
}

/**
 * Gone from Google (cancelled, or missing from a full read): an event that came from there leaves here, and so does
 * the person's own event whose copy they deleted. A workspace event or one with other people stays: only its link
 * goes, and the reconciliation sends the copy again.
 */
async function goneThere(deps: AppDeps, conn: Conn, link: Pair) {
  const row = await eventRow(deps, conn, link.entryId);
  if (row && (link.origin === "google" || (link.occurrence === "" && ownedBy(row, conn.userId))))
    await deleteHere(deps, conn, row, link);
  else await deps.db.delete(googleCalendarPairs).where(pairWhere(link));
}

/** What a copy sent from here says it is a copy of: entry and occurrence. */
const entryMark = (entryId: string, occurrence: string) => `${entryId}|${occurrence}`;

/**
 * A copy of ours with no link (the link went with a disconnection, or the copy was sent with an id Google gave):
 * the link comes back from the copy's mark, so the reconciliation changes it instead of sending another one.
 */
async function adopt(deps: AppDeps, conn: Conn, item: GoogleEvent, scan: Date | null): Promise<void> {
  const [entryId, occurrence] = (item.extendedProperties?.private?.entry ?? "").split("|");
  if (!entryId || occurrence === undefined || item.status === "cancelled") return;
  const row = await eventRow(deps, conn, entryId);
  const content = contentOfGoogle(item);
  if (!row || !content) return;
  await deps.db
    .insert(googleCalendarPairs)
    .values({
      connectionId: conn.id,
      entryId,
      occurrence,
      googleId: item.id,
      origin: "here",
      hash: hashOf(content),
      start: new Date(occurrence || row.start),
      seenAt: scan,
    })
    .onConflictDoNothing();
}

/**
 * An event read from Google. One that came from there enters, changes or leaves here. A copy sent from here
 * (`origin`): editing or deleting it there counts here only for an event of the person alone; for a workspace event
 * or one with other people, the one here rules and the copy comes back in the reconciliation. `scan`: the full read
 * under way, which marks what it sees.
 */
async function applyItem(deps: AppDeps, conn: Conn, item: GoogleEvent, scan: Date | null) {
  const { db } = deps;
  const ours = item.extendedProperties?.private?.origin === markerOf(conn);
  const link = await pairByGoogleId(deps, conn.id, item.id);
  if (ours && !link) return adopt(deps, conn, item, scan);
  if (item.status === "cancelled") {
    if (link) await goneThere(deps, conn, link);
    return;
  }
  if (link && scan) await db.update(googleCalendarPairs).set({ seenAt: scan }).where(pairWhere(link));
  const content = contentOfGoogle(item);
  if (!content) return;
  const hash = hashOf(content);
  if (link) {
    if (link.hash === hash) return;
    const row = await eventRow(deps, conn, link.entryId);
    // Deleted here: the reconciliation deletes it there.
    if (!row) return;
    if (row.rule || (link.origin === "here" && !(link.occurrence === "" && ownedBy(row, conn.userId)))) {
      // The one here rules: the pair keeps the content from there, and the reconciliation sees the difference and
      // redoes the copy.
      await db.update(googleCalendarPairs).set({ hash }).where(pairWhere(link));
      return;
    }
    const [updated] = await db
      .update(calendarEntries)
      .set({ ...rowFields(content, row.timezone), updatedAt: deps.now() })
      .where(eq(calendarEntries.id, row.id))
      .returning();
    await db.update(googleCalendarPairs).set({ hash }).where(pairWhere(link));
    if (updated) {
      await recordChange(deps, {
        workspaceId: conn.workspaceId,
        entryId: row.id,
        actor: { type: "person", id: conn.userId },
        kind: "updated",
        before: row,
        after: updated,
      });
      publishEvent(deps, updated);
    }
    return;
  }
  const now = deps.now().getTime();
  const end = content.allDay ? Date.parse(`${content.end}T00:00:00Z`) : Date.parse(content.end);
  const start = content.allDay ? Date.parse(`${content.start}T00:00:00Z`) : Date.parse(content.start);
  if (end < now - BACK || start > now + IMPORT_AHEAD) return;
  const tz =
    item.start?.timeZone && isTimezone(item.start.timeZone)
      ? item.start.timeZone
      : await timezoneOf(db, conn.workspaceId, conn.userId);
  const at = deps.now();
  const me = { type: "person" as const, id: conn.userId };
  // Event and pair together: with the calendar unlinked midway, no event is left without an owner.
  const row = await db.transaction(async (tx) => {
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
    });
    return created;
  });
  await recordChange(deps, {
    workspaceId: conn.workspaceId,
    entryId: row.id,
    actor: me,
    kind: "created",
    after: row,
  });
  publishEvent(deps, row);
}

/** After a full read to its end: what it didn't see is gone from Google. */
async function dropUnseen(deps: AppDeps, conn: Conn, scan: Date) {
  const links = await deps.db
    .select()
    .from(googleCalendarPairs)
    .where(
      and(
        eq(googleCalendarPairs.connectionId, conn.id),
        or(isNull(googleCalendarPairs.seenAt), lt(googleCalendarPairs.seenAt, scan)),
      ),
    );
  for (const l of links) await goneThere(deps, conn, l);
}

// ---- from here to there ----

/** The link still exists, isn't being removed, and its person is still in the workspace. */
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

/**
 * Sends the copy with its id. 409: it is already there (another round, a crash before the pair, a reconnection) and
 * is adopted with the content from here. If Google won't let it be changed (deleted for good), a new one goes with an
 * id Google gives.
 */
async function sendCopy(
  api: GoogleCalendarApi,
  token: string,
  id: string,
  e: GoogleEventInput,
  keep: () => Promise<void>,
) {
  try {
    return (await api.insert(token, e, id)).id;
  } catch (err) {
    if (!(err instanceof GoogleError && err.status === 409)) throw err;
  }
  // A round that lost the lease while inserting must not overwrite the copy another round already sent.
  await keep();
  try {
    await api.patch(token, id, e);
    return id;
  } catch (err) {
    if (!notThere(err)) throw err;
  }
  return (await api.insert(token, e)).id;
}

/**
 * The reconciliation: each occurrence the person sees in the window has its copy on Google with the same content;
 * what changed here changes there; what left here (deleted, no longer seen, a shortened series) leaves there. An
 * event already linked stays in step wherever it moves, inside the window or not (one moved past it, or one from
 * Google further ahead than the window). What passed behind the window and was deleted here stays there as it was.
 * An event that came from Google and was edited here goes back without the copy mark.
 */
async function push(deps: AppDeps, conn: Conn, token: string, keep: () => Promise<void>) {
  const { db } = deps;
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
  const byKey = new Map(links.map((l) => [entryMark(l.entryId, l.occurrence), l]));
  const wanted = new Set<string>();
  let writes = 0;
  /** One occurrence in step: false once the round's writes ran out. */
  const reconcile = async (row: EventRow, e: CalendarEvent): Promise<boolean> => {
    const occurrence = e.instanceStart ?? "";
    const link = byKey.get(entryMark(row.id, occurrence));
    const content = contentHere(e);
    const hash = hashOf(content);
    if (link?.hash === hash) return true;
    if (writes >= GOOGLE_LIMITS.writes) return false;
    writes++;
    await keep();
    // A copy sent while a full read is under way exists on Google: that read counts it as seen.
    const seenAt = conn.fullScanAt;
    if (link) {
      try {
        await api.patch(
          token,
          link.googleId,
          toGoogle(content, link.origin === "here" ? markerOf(conn) : null, entryMark(row.id, occurrence)),
        );
        await db
          .update(googleCalendarPairs)
          .set({ hash, start: new Date(e.start), ...(seenAt ? { seenAt } : {}) })
          .where(pairWhere(link));
      } catch (err) {
        // Deleted there midway: the pair leaves and the next round sends it again.
        if (!notThere(err)) throw err;
        await db.delete(googleCalendarPairs).where(pairWhere(link));
      }
      return true;
    }
    const id = await sendCopy(
      api,
      token,
      copyIdOf(conn, row.id, occurrence),
      toGoogle(content, markerOf(conn), entryMark(row.id, occurrence)),
      keep,
    );
    try {
      await keep();
      await db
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
    } catch (err) {
      // Unlinked (or the person removed) while the copy was on its way: nothing would ever remove it, so it goes now.
      if (!(await linkAlive(deps, conn)))
        await api.remove(token, id).catch((e) => log.warn("google_calendar.remove_failed", { err: e }));
      throw err;
    }
    return true;
  };
  for (const row of await eventsInRange(db, me, from, to))
    for (const e of expand(row, from, to)) {
      wanted.add(entryMark(row.id, e.instanceStart ?? ""));
      if (!(await reconcile(row, e))) return;
    }
  for (const l of links) {
    if (wanted.has(entryMark(l.entryId, l.occurrence))) continue;
    const row = await eventRow(deps, conn, l.entryId);
    // A single event still linked and still seen, now outside the window: it stays in step there.
    if (row && l.occurrence === "" && !row.rule && canSeeEvent(row, me)) {
      if (!(await reconcile(row, toEvent(row)))) return;
      continue;
    }
    if (l.origin === "here" && l.start < from) continue;
    // It came from there and still exists here: it stays.
    if (l.origin === "google" && row) continue;
    if (writes >= GOOGLE_LIMITS.writes) return;
    writes++;
    await keep();
    await api.remove(token, l.googleId);
    await db.delete(googleCalendarPairs).where(pairWhere(l));
  }
}
