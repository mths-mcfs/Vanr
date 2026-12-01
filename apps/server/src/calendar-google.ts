// Google Calendar both ways. A person links their primary calendar through OAuth (offline access). From Google to
// here: an incremental read with `syncToken`, as occurrences; a 410 (stale token) makes a full read and removes here
// what didn't come. An event from there becomes an event here of that person only (they are its participant, so
// the visibility rule doesn't open it to the workspace). From here to there: a reconciliation of what the person sees
// on the calendar (the ICS feed's window), inserting, changing and deleting until Google matches; the copy carries
// `origin` (a mark of the workspace and the person) and the read doesn't bring it back.
// The copy is born with an id only this server can derive (an HMAC of the link, entry and occurrence, keyed by its
// secret): sending it again (a repeated round, a crash between the insert and the pair) gives 409, and the event at
// that id is taken only when it carries this link's mark for that entry and occurrence. Each side's pair lives in
// `google_calendar_pairs`, with the hash of the content from the last time they matched. Unlinking keeps the copies
// it has to remove in `google_calendar_cleanups` until Google confirms; a later link of the same account finishes it.
// Google's push (the `watch` channel) only wakes the read: it expires in days and is renewed a day before; with no
// delivery guarantee, the sweep reads again every 15 minutes.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ActorRef, CalendarEvent, GoogleCalendarStatus } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { isTimezone, zonedTime } from "@vanr/engine/recurrence";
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
import {
  canSeeEvent,
  type EventRow,
  eventsInRange,
  expand,
  localDate,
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
  type GoogleEventFields,
  type GoogleEventInput,
  GoogleGone,
  GoogleReconnect,
  vanrMark,
} from "./integrations/google-calendar";
import { log } from "./logger";

const {
  googleCalendarConnections,
  googleCalendarPairs,
  googleCalendarBusyTimes,
  googleCalendarCleanups,
  calendarEntries,
  calendarEntryChanges,
  members,
  reversibleActions,
} = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The connection's person is still in its workspace: one who left stops syncing, in or out. */
const stillMember = sql`exists (select 1 from ${members} where ${members.workspaceId} = ${googleCalendarConnections.workspaceId} and ${members.userId} = ${googleCalendarConnections.userId})`;
type Conn = typeof googleCalendarConnections.$inferSelect;
type Pair = typeof googleCalendarPairs.$inferSelect;
type GooglePending = NonNullable<Pair["pending"]>;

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

/** Mark of the copies sent from here: of the workspace and the person. The read never brings one back here. */
const markerOf = (conn: Conn) =>
  sha(`google-calendar-origin|${conn.workspaceId}|${conn.userId}`).slice(0, 32);

/** What a copy sent from here says it is a copy of: entry, occurrence and the link that sent it. */
const copyMark = (conn: Conn, entryId: string, occurrence: string) => `${entryId}|${occurrence}|${conn.id}`;

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";
/**
 * The copy's id on Google (base32hex, 40 characters = 200 bits): the same for the same link and occurrence, and keyed
 * by the server's secret, so nobody else can put an event at that id before the copy goes.
 */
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

/** One consent, unlinking or account swap at a time per person and workspace. */
const lockPerson = (tx: Tx, workspaceId: string, userId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`google-calendar|${workspaceId}|${userId}`}))`);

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
  const values = {
    email: t.email,
    accessToken: box.seal(t.accessToken),
    refreshToken: box.seal(t.refreshToken),
    tokenExpiresAt: t.expiresAt,
    error: null,
  };
  // Two consents of the same person at once go one after the other: each compares the account with the link it finds.
  const done = await deps.db.transaction(async (tx) => {
    await lockPerson(tx, st.w, st.u);
    // Still in the workspace when the link is written: a removal that came during the consent left nothing to undo.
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
    // Another Google account: what came from the old one leaves here, and the new link starts with its own pairs,
    // cursor and channel.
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

/**
 * Unlinking: the rounds stop, what came from Google leaves here and the copies sent from here leave the person's
 * Google Calendar (while the token still works; otherwise when the person links that account again).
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
  // A round under way loses its lease at its next step, and no new one starts meanwhile.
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

/**
 * The link leaves here, in the caller's transaction and under the link's lock (an import or a copy's pair can't land
 * in between): its copies are kept for removal, the person's own imports leave, and the link goes with its pairs.
 * An import shared in Vanr stays, as a Vanr event.
 */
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

/** After the link left here: the screens drop its imports, and Google's side (channel, copies) goes in the background. */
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

/** The copies kept for removal from this link's account; each record goes once Google confirms. */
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

/** Neither waiting for a new consent nor being unlinked (one stopped midway also waits for a new consent). */
const waiting = or(
  isNull(googleCalendarConnections.error),
  notInArray(googleCalendarConnections.error, [RECONNECT, UNLINKING]),
);

/** A round's hold on the link. */
interface Round {
  conn: Conn;
  /** Before each page and each write: the lease is still this round's, the link and the membership still exist. */
  keep: () => Promise<void>;
  /** The same check inside the transaction that writes, with the link locked until it ends. */
  fence: (tx: Db) => Promise<void>;
  /** The link's row while the lease is this round's. */
  mine: () => SQL | undefined;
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
    // What this round found nothing tracks goes now.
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

/**
 * The tick's sweep: a calendar with a pending notice, tried over 15 minutes ago, or with a channel to renew. The
 * calendars already overdue go first, the longest waiting first, so calendars that keep failing can't hold every
 * turn; then those with a pending notice.
 */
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
      // Among the overdue, the longest waiting; among the rest, a pending notice first.
      sql`case when ${overdue} then coalesce(${googleCalendarConnections.attemptedAt}, 'epoch'::timestamptz) end asc nulls last`,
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

/** The Google fields of what a person changed here, with the values of their change. */
function fieldsOf(p: GooglePending): GoogleEventFields {
  const at = (t: { at: string }, back = 0) => new Date(Date.parse(t.at) - back);
  return {
    ...(p.title !== undefined && { summary: clean(p.title).title }),
    ...(p.location !== undefined && { location: p.location ?? "" }),
    ...(p.description !== undefined && { description: p.description ?? "" }),
    ...(p.start && {
      start: p.start.allDay
        ? { date: localDate(at(p.start), p.start.timezone) }
        : { dateTime: at(p.start).toISOString() },
    }),
    // All day: Google's end is the day after the last one.
    ...(p.end && {
      end: p.end.allDay
        ? { date: nextDate(localDate(at(p.end, 1), p.end.timezone)) }
        : { dateTime: at(p.end).toISOString() },
    }),
  };
}

/**
 * A36, in the transaction of a change here: the fields the person changed (in person, or through an agent they
 * asked) wait on the pairs of their imports, with the values of this change, to go to their own Google event.
 * Someone else's change queues nothing, so it never rides along with a later change of the person's.
 */
export async function queueOwnChange(
  db: Db,
  c: {
    entryId: string;
    actor: ActorRef;
    actionId?: string | null;
    before?: EventRow | null;
    after?: EventRow | null;
  },
) {
  const { before: b, after: a } = c;
  if (!b || !a) return;
  const [asked] =
    c.actor.type === "agent" && c.actionId
      ? await db
          .select({ by: reversibleActions.requesterUserId })
          .from(reversibleActions)
          .where(eq(reversibleActions.id, c.actionId))
      : [];
  const by = c.actor.type === "person" ? c.actor.id : asked?.by;
  if (!by) return;
  // Whole days or the zone changed: both ends change form.
  const reshaped = a.allDay !== b.allDay || a.timezone !== b.timezone;
  const side = (d: Date) => ({ at: d.toISOString(), allDay: a.allDay, timezone: a.timezone });
  const pending: GooglePending = {
    ...(a.title !== b.title && { title: a.title }),
    ...((reshaped || a.start.getTime() !== b.start.getTime()) && { start: side(a.start) }),
    ...((reshaped || a.end.getTime() !== b.end.getTime()) && { end: side(a.end) }),
    ...(a.location !== b.location && { location: a.location }),
    ...(a.description !== b.description && { description: a.description }),
  };
  if (Object.keys(pending).length === 0) return;
  const theirs = db
    .select({ id: googleCalendarConnections.id })
    .from(googleCalendarConnections)
    .where(eq(googleCalendarConnections.userId, by));
  await db
    .update(googleCalendarPairs)
    .set({
      pending: sql`coalesce(${googleCalendarPairs.pending}, '{}'::jsonb) || ${JSON.stringify(pending)}::jsonb`,
    })
    .where(
      and(
        eq(googleCalendarPairs.entryId, c.entryId),
        eq(googleCalendarPairs.origin, "google"),
        inArray(googleCalendarPairs.connectionId, theirs),
      ),
    );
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

/**
 * The person's own event: theirs, single, and with them as its only participant (an invited agent shares it; one with
 * nobody is the workspace's).
 */
const ownedBy = (row: EventRow, userId: string) =>
  row.createdBy.type === "person" &&
  row.createdBy.id === userId &&
  !row.rule &&
  row.participants.length > 0 &&
  row.participants.every((p) => p.type === "person" && p.id === userId);

// ---- from Google to here ----

/**
 * Reads from Google: incremental with the `syncToken`, full without one (the first time, or after a 410). A read
 * that reaches the page cap keeps its cursor and the next round goes on from there; only a full read that reached
 * its end removes what it didn't see. Then the days the import window gained since the last time are read too.
 * Whether the read reached its end.
 */
async function pull(deps: AppDeps, round: Round, token: string): Promise<boolean> {
  const { db } = deps;
  const { conn, keep } = round;
  const api = apiOf(deps);
  // The cursor moves only while the lease is this round's: a round that lost it doesn't rewind the newer one's.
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
          // A full read covers the whole window: a backfill under way has nothing left to add.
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
      // The token (or a resumed page) expired: one full read from the start.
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

/**
 * The window moves a day at a time: an event already on Google that only now falls inside it never comes in an
 * incremental read (it didn't change), so the days added since the last time are read on their own. The span and the
 * page reached are saved: a read stopped at the cap goes on from there in the next round.
 */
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

/** The event as it is now, locked until the transaction ends: an edit here can't land between the check and the write. */
async function lockedRow(tx: Db, conn: Conn, id: string): Promise<EventRow | null> {
  const [row] = await tx
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, conn.workspaceId)))
    .for("update");
  return row ?? null;
}

/**
 * Google's edits and deletion count here only for the person's own single event (E28), whichever side it came from.
 * An import shared in Vanr (a teammate added, made a series) is a Vanr event from then on, even unshared later: the
 * one here rules, and its event on Google follows it.
 */
const followsGoogle = (row: EventRow, link: Pair, userId: string) =>
  link.occurrence === "" && !row.ruledHere && ownedBy(row, userId);

/**
 * In the transaction of a change here: an import that stopped being its person's own single event stays a Vanr one.
 * The mark is on the event, so a replacement copy (its Google original cancelled) doesn't hand it back to Google.
 */
export async function ruleHereIfShared(db: Db, row: EventRow) {
  if (row.ruledHere || (row.createdBy.type === "person" && ownedBy(row, row.createdBy.id))) return;
  await db
    .update(calendarEntries)
    .set({ ruledHere: true })
    .where(
      and(
        eq(calendarEntries.id, row.id),
        sql`exists (select 1 from ${googleCalendarPairs} where ${googleCalendarPairs.entryId} = ${calendarEntries.id} and ${googleCalendarPairs.origin} = 'google')`,
      ),
    );
}

/**
 * A36: what changed here goes back to a person's own Google event only when the last change was theirs, in person or
 * through an agent they asked. A teammate's or an admin's change stays here.
 */
async function lastChangeBy(db: Db, entryId: string, userId: string): Promise<boolean> {
  const [c] = await db
    .select({ actor: calendarEntryChanges.actor, requester: reversibleActions.requesterUserId })
    .from(calendarEntryChanges)
    .leftJoin(reversibleActions, eq(reversibleActions.id, calendarEntryChanges.actionId))
    .where(eq(calendarEntryChanges.entryId, entryId))
    .orderBy(desc(calendarEntryChanges.at), desc(calendarEntryChanges.id))
    .limit(1);
  return !!c && (c.actor.type === "person" ? c.actor.id === userId : c.requester === userId);
}

/**
 * The event, then its pair, both locked and read now: the order a change here takes them in (no deadlock), and the
 * pair's `ruledHere` as that change left it. The pair is null when it went meanwhile.
 */
async function lockedPairOf(
  tx: Db,
  conn: Conn,
  seen: Pair,
): Promise<{ row: EventRow | null; link: Pair | null }> {
  const row = await lockedRow(tx, conn, seen.entryId);
  const [link] = await tx.select().from(googleCalendarPairs).where(pairWhere(seen)).for("update");
  return { row, link: link ?? null };
}

/** What a write under the lease announces once its transaction commits. */
type Announce = ((deps: AppDeps) => void) | undefined;

/**
 * Gone from Google (cancelled, or missing from a full read): the person's own event leaves here. Any other stays: only
 * its link goes, and the reconciliation sends the copy again.
 */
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

/** A copy sent from here that nothing tracks: it joins the removals, which go once Google confirms. */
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

/**
 * A copy of this link with no pair (its pair lost before it was saved): the pair comes back from the copy's mark, so
 * the reconciliation changes it instead of sending another one. Any other copy with this person's mark is one nothing
 * tracks (an earlier link's, one of an event gone from here, or a second copy of an occurrence already paired, sent
 * by a round that outlived its lease): it joins the removals, and once removed it doesn't count as the person
 * deleting the event.
 */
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

/**
 * The person's busy time on Google as last read, kept apart from the events here for the time search only (E31): a
 * copy from another workspace shows no details here, and an import a teammate deleted here stays on Google.
 */
async function keepBusy(deps: AppDeps, tx: Db, conn: Conn, item: GoogleEvent, scan: Date | null) {
  const where = and(
    eq(googleCalendarBusyTimes.connectionId, conn.id),
    eq(googleCalendarBusyTimes.googleId, item.id),
  );
  const content = item.status === "cancelled" ? null : contentOfGoogle(item);
  const at = content
    ? rowFields(content, content.allDay ? await timezoneOf(tx, conn.workspaceId, conn.userId) : "UTC")
    : null;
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

/** The busy times read from these people's Google Calendars in [from, to), up to `limit`. */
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

/**
 * An event read from Google, applied in one transaction under the round's lease. One that came from there enters,
 * changes or leaves here; editing or deleting an event there counts here only for an event of the person alone (see
 * `followsGoogle`); otherwise the one here rules and comes back in the reconciliation. `scan`: the full read under
 * way, which marks what it sees.
 */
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
  // A copy Vanr placed for another workspace or person (the same Google account linked there) is never an event
  // here: its time only counts as busy in the time search.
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
  if (link && scan) await tx.update(googleCalendarPairs).set({ seenAt: scan }).where(pairWhere(link));
  const content = contentOfGoogle(item);
  if (!content) return;
  const hash = hashOf(content);
  if (link) {
    if (link.hash === hash) return;
    const follows = !!row && followsGoogle(row, link, conn.userId);
    // Deleted here: the reconciliation deletes it there. The one here rules: the pair keeps the content from there,
    // and the reconciliation sees the difference and redoes it.
    await tx.update(googleCalendarPairs).set({ hash }).where(pairWhere(link));
    // Its own change coming back (what went from here): nothing changes here.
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
        fromGoogle: true,
      },
    );
    return (d) => publishEvent(d, updated);
  }
  const now = deps.now().getTime();
  const end = content.allDay ? Date.parse(`${content.end}T00:00:00Z`) : Date.parse(content.end);
  const start = content.allDay ? Date.parse(`${content.start}T00:00:00Z`) : Date.parse(content.start);
  if (end < now - BACK || start > now + IMPORT_AHEAD) return;
  const tz =
    item.start?.timeZone && isTimezone(item.start.timeZone)
      ? item.start.timeZone
      : await timezoneOf(tx, conn.workspaceId, conn.userId);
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
  });
  await recordChange(
    { ...deps, db: tx },
    { workspaceId: conn.workspaceId, entryId: created.id, actor: me, kind: "created", after: created },
  );
  return (d) => publishEvent(d, created);
}

/** After a full read to its end: what it didn't see is gone from Google, each under the round's lease. */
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
 * Sends the copy with its id. 409: an event already has it (another round, a crash before the pair). It is taken,
 * with the content from here, only when it carries this link's mark for this occurrence and isn't on its way out;
 * otherwise, or when Google won't let it be changed (deleted for good), a new one goes with an id Google gives.
 */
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
  // Checked again before each write: another round may have taken over while Google answered.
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

/**
 * The reconciliation: each occurrence the person sees in the window has its copy on Google with the same content;
 * what changed here changes there; what left here (deleted, no longer seen, a shortened series) leaves there. An
 * event already linked stays in step wherever it moves, inside the window or not (one moved past it, or one from
 * Google further ahead than the window). What passed behind the window and was deleted here stays there as it was.
 * An event that came from Google and was edited or deleted here goes back without the copy mark, only when the last
 * change was its person's own.
 */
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
  /**
   * A copy changed while the link was being removed: the patch may have brought it back after the removal deleted
   * it, so it is kept for removal again and removed now.
   */
  const whenUnlinked = async (googleId: string) => {
    if (await linkAlive(deps, conn)) return;
    await reserve(db, deps, conn, googleId);
    await removeReserved(deps, conn, token);
  };
  /**
   * The person's own Google event (an import): only the fields they changed here go, with the values of their
   * change, read in one statement (A36). A change made meanwhile changes `pending`, so clearing it fails and the next
   * round sends it.
   */
  const sendOwn = async (link: Pair): Promise<boolean> => {
    const [p] = await db
      .select({ pending: googleCalendarPairs.pending })
      .from(googleCalendarPairs)
      .where(pairWhere(link));
    if (!p?.pending) return true;
    if (writes >= GOOGLE_LIMITS.writes) return false;
    writes++;
    await keep();
    try {
      const fields = fieldsOf(p.pending);
      const sent = fields.start && fields.end ? fields : await fitting(link.googleId, fields);
      if (Object.keys(sent).length > 0) await api.update(token, link.googleId, sent);
    } catch (err) {
      if (!notThere(err)) throw err;
      await db.delete(googleCalendarPairs).where(pairWhere(link));
      return true;
    }
    await db
      .update(googleCalendarPairs)
      .set({ pending: null })
      .where(and(pairWhere(link), sql`${googleCalendarPairs.pending} = ${JSON.stringify(p.pending)}::jsonb`));
    return true;
  };
  /**
   * One end of the time alone has to fit the other end Google holds (the same form, and the start first). One that
   * doesn't stays here: the other end isn't taken from here, where it can be a teammate's change (A36), and a write
   * Google refuses would be tried again every round.
   */
  const fitting = async (googleId: string, fields: GoogleEventFields): Promise<GoogleEventFields> => {
    const mine = fields.start ?? fields.end;
    if (!mine) return fields;
    const there = await api.get(token, googleId);
    const other = fields.start ? there?.end : there?.start;
    const at = (w: { date?: string; dateTime?: string }) =>
      Date.parse(w.date ? `${w.date}T00:00:00Z` : (w.dateTime ?? ""));
    const [first, last] = fields.start ? [mine, other] : [other, mine];
    const fits = !!first && !!last && "date" in mine === !!other?.date && at(first) < at(last);
    const { start: _start, end: _end, ...rest } = fields;
    return fits ? fields : rest;
  };
  /** One occurrence in step: false once the round's writes ran out. */
  const reconcile = async (row: EventRow, e: CalendarEvent): Promise<boolean> => {
    const occurrence = e.instanceStart ?? "";
    const link = byKey.get(keyOf(row.id, occurrence));
    const content = contentHere(e);
    const hash = hashOf(content);
    if (link?.origin === "google") return sendOwn(link);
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
          toGoogle(content, markerOf(conn), copyMark(conn, row.id, occurrence)),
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
      await whenUnlinked(link.googleId);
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
      // Unlinked (or the person removed) while the copy was on its way: nothing would ever remove it, so it goes now.
      if (!(await linkAlive(deps, conn)))
        await api.remove(token, id).catch((e) => log.warn("google_calendar.remove_failed", { err: e }));
      // Lost the lease with a copy under an id Google chose: no later round finds it by its id, so unless a round
      // already took it (under the event's lock, as `adopt` does), it joins the removals.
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
    // A single event still linked and still seen, now outside the window: it stays in step there.
    if (row && l.occurrence === "" && !row.rule && canSeeEvent(row, me)) {
      if (!(await reconcile(row, toEvent(row)))) return;
      continue;
    }
    if (l.origin === "here" && l.start < from) continue;
    // It came from there and still exists here: it stays. Deleted here by someone else: it stays there too, and its
    // pair stays, so a full read doesn't bring the original back as a new event.
    if (l.origin === "google" && (row || !(await lastChangeBy(db, l.entryId, conn.userId)))) continue;
    if (writes >= GOOGLE_LIMITS.writes) return;
    writes++;
    await keep();
    await api.remove(token, l.googleId);
    await db.delete(googleCalendarPairs).where(pairWhere(l));
  }
}
