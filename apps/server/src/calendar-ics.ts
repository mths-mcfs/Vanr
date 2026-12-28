// Outgoing token-hashed ICS feeds and incoming SSRF-guarded ICS/CalDAV busy-time sync.
import { createHash, randomBytes } from "node:crypto";
import type { CalendarFeed, OutsideCalendar, OutsideCalendarInput } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { busyFromIcs, type IcsEvent, IcsIncompleteError, toIcs } from "@vanr/engine/ics";
import { newId } from "@vanr/engine/ids";
import { occurrences, RecurrenceBudgetError } from "@vanr/engine/recurrence";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { agentNames } from "./agents";
import { eventsInRange, expand, timezoneOf } from "./calendar";
import { skippedRuns } from "./calendar-agenda";
import { decodeOutsideSource, encodeOutsideSource, fetchCalDavBusy } from "./calendar-caldav";
import type { AppDeps, WorkspaceMember } from "./context";
import { isUniqueViolation } from "./db-errors";
import { conflict, HttpError, notFound } from "./http";
import { parseServerUrl, resolveHost } from "./integrations/net";
import { readCapped } from "./routes/routines";
import { anchorOf, canSeeRoutine, seriesRule, triggersOf } from "./routines";
import { openIssueStageSql, visibleIssuesSql } from "./work-access";

const {
  calendarIcsFeeds,
  outsideCalendars,
  outsideBusyTimes,
  googleCalendarConnections,
  members,
  issues,
  routines,
  workspaces,
} = schema;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const DAY = 86_400_000;
const TOKEN = /^ics_[A-Za-z0-9_-]{43}$/;
export const FEED_PATH = "/api/v1/calendar-feeds";

export async function feedOf(deps: AppDeps, me: WorkspaceMember): Promise<CalendarFeed> {
  const [row] = await deps.db
    .select()
    .from(calendarIcsFeeds)
    .where(
      and(
        eq(calendarIcsFeeds.workspaceId, me.workspaceId),
        eq(calendarIcsFeeds.userId, me.userId),
        isNull(calendarIcsFeeds.revokedAt),
      ),
    );
  return { active: !!row, createdAt: row?.createdAt.toISOString() ?? null };
}

export async function revokeFeed(deps: Pick<AppDeps, "db" | "now">, me: WorkspaceMember) {
  await deps.db
    .update(calendarIcsFeeds)
    .set({ revokedAt: deps.now() })
    .where(
      and(
        eq(calendarIcsFeeds.workspaceId, me.workspaceId),
        eq(calendarIcsFeeds.userId, me.userId),
        isNull(calendarIcsFeeds.revokedAt),
      ),
    );
}

/** Rotates feed token in one transaction; retries once on concurrent unique-index collision. */
export async function createFeed(deps: AppDeps, me: WorkspaceMember, retried = false): Promise<CalendarFeed> {
  const token = `ics_${randomBytes(32).toString("base64url")}`;
  const at = deps.now();
  try {
    await deps.db.transaction(async (tx) => {
      await revokeFeed({ db: tx, now: deps.now }, me);
      await tx.insert(calendarIcsFeeds).values({
        id: newId("icsf"),
        workspaceId: me.workspaceId,
        userId: me.userId,
        tokenHash: hash(token),
        createdAt: at,
      });
    });
  } catch (err) {
    if (retried || !isUniqueViolation(err)) throw err;
    return createFeed(deps, me, true);
  }
  return {
    active: true,
    createdAt: at.toISOString(),
    url: `${deps.config.publicUrl}${FEED_PATH}/${token}.ics`,
  };
}

export async function feedIcs(deps: AppDeps, token: string): Promise<string | null> {
  const { db } = deps;
  if (!TOKEN.test(token)) return null;
  const [feed] = await db
    .select()
    .from(calendarIcsFeeds)
    .where(and(eq(calendarIcsFeeds.tokenHash, hash(token)), isNull(calendarIcsFeeds.revokedAt)));
  if (!feed) return null;
  const [m] = await db
    .select()
    .from(members)
    .where(and(eq(members.workspaceId, feed.workspaceId), eq(members.userId, feed.userId)));
  if (!m) return null;
  const me: WorkspaceMember = {
    workspaceId: m.workspaceId,
    userId: m.userId,
    role: m.role,
    handle: m.handle,
  };
  const now = deps.now();
  const from = new Date(now.getTime() - 30 * DAY);
  const to = new Date(now.getTime() + 180 * DAY);
  const base = `${deps.config.publicUrl}/workspace/${me.workspaceId}`;
  const out: IcsEvent[] = [];

  for (const row of await eventsInRange(db, me, from, to))
    for (const e of expand(row, from, to))
      out.push({
        uid: `${e.id}${e.instanceStart ? `-${e.instanceStart}` : ""}@vanr`,
        start: new Date(e.start),
        end: new Date(e.end),
        ...(e.allDay && e.startDate && e.endDate
          ? { allDay: { startDate: e.startDate, endDate: e.endDate } }
          : {}),
        title: e.title,
        description: e.description,
        location: e.location,
      });

  const active = await db
    .select()
    .from(routines)
    .where(and(eq(routines.workspaceId, me.workspaceId), eq(routines.active, true)));
  const visible = [];
  for (const r of active) if (await canSeeRoutine(deps, me, r)) visible.push(r);
  const names = await agentNames(db, [...new Set(visible.flatMap((r) => (r.agentId ? [r.agentId] : [])))]);
  const skipped = await skippedRuns(
    deps,
    me,
    visible.map((r) => r.id),
    now,
    to,
  );
  for (const r of visible) {
    const anchor = anchorOf(r);
    const agent = (r.agentId && names.get(r.agentId)?.name) || "";
    const times = new Set<number>();
    for (const trigger of triggersOf(r)) {
      if (trigger.kind === "schedule")
        for (const at of occurrences(seriesRule(trigger.rule, anchor), { from: now, to, limit: 100, anchor }))
          times.add(at.getTime());
      else if (trigger.kind === "once" && new Date(trigger.at) >= now && new Date(trigger.at) < to)
        times.add(new Date(trigger.at).getTime());
    }
    for (const t of [...times].sort((a, b) => a - b)) {
      const at = new Date(t);
      if (skipped.has(`${r.id}|${at.toISOString()}`)) continue;
      out.push({
        uid: `routine-${r.id}-${at.toISOString()}@vanr`,
        start: at,
        end: new Date(t + 15 * 60_000),
        title: agent ? `${r.name} · ${agent}` : r.name,
        url: `${base}/routines`,
      });
    }
  }

  const person = JSON.stringify({ type: "person", id: me.userId });
  const due = await db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.workspaceId, me.workspaceId),
        visibleIssuesSql(me),
        isNull(issues.archivedAt),
        openIssueStageSql(me.workspaceId),
        sql`${issues.dueDate} is not null`,
        or(sql`${issues.assignee} @> ${person}::jsonb`, sql`${issues.createdBy} @> ${person}::jsonb`),
      ),
    )
    .orderBy(desc(issues.dueDate))
    .limit(500);
  for (const i of due) {
    if (!i.dueDate) continue;
    out.push({
      uid: `issue-${i.id}@vanr`,
      start: new Date(`${i.dueDate}T00:00:00Z`),
      end: new Date(`${i.dueDate}T00:00:00Z`),
      allDay: { startDate: i.dueDate, endDate: i.dueDate },
      title: `#${i.number} ${i.title}`,
      url: `${base}/issues/${i.number}`,
    });
  }
  const [ws] = await db
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, me.workspaceId));
  return toIcs({ name: ws?.name ?? "Vanr", now, events: out });
}

const MAX_CALENDARS = 5;
const MAX_BYTES = 2_000_000;
const FETCH_TIMEOUT_MS = 15_000;
const OUTSIDE_BUSY_MAX = 2000;
export const OUTSIDE_BUSY_PER_PERSON = MAX_CALENDARS * OUTSIDE_BUSY_MAX;
export const OUTSIDE_REFRESH_MS = 30 * 60_000;
const sealers = new Map<string, Sealer>();
function calendarSealer(deps: AppDeps): Sealer {
  const key = deps.config.authSecret;
  let s = sealers.get(key);
  if (!s) {
    s = createSealer(key, "outside-calendar");
    sealers.set(key, s);
  }
  return s;
}

type CalendarRow = typeof outsideCalendars.$inferSelect;

function kindOfRow(deps: AppDeps, row: CalendarRow): "caldav" | "ics" {
  try {
    return decodeOutsideSource(calendarSealer(deps).open(row.url)).kind;
  } catch {
    return "ics";
  }
}

async function toOutside(deps: AppDeps, row: CalendarRow): Promise<OutsideCalendar> {
  const [c] = await deps.db
    .select({ n: count() })
    .from(outsideBusyTimes)
    .where(eq(outsideBusyTimes.calendarId, row.id));
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    kind: kindOfRow(deps, row),
    fetchedAt: row.fetchedAt?.toISOString() ?? null,
    error: row.error,
    busyCount: c?.n ?? 0,
  };
}

export async function outsideCalendarsOf(deps: AppDeps, me: WorkspaceMember): Promise<OutsideCalendar[]> {
  const rows = await deps.db
    .select()
    .from(outsideCalendars)
    .where(and(eq(outsideCalendars.workspaceId, me.workspaceId), eq(outsideCalendars.userId, me.userId)))
    .orderBy(asc(outsideCalendars.createdAt));
  return Promise.all(rows.map((r) => toOutside(deps, r)));
}

export async function outsideCalendarOf(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
): Promise<CalendarRow> {
  const [row] = await deps.db
    .select()
    .from(outsideCalendars)
    .where(
      and(
        eq(outsideCalendars.id, id),
        eq(outsideCalendars.workspaceId, me.workspaceId),
        eq(outsideCalendars.userId, me.userId),
      ),
    );
  if (!row) throw notFound("Calendar not found");
  return row;
}

async function checkUrl(deps: AppDeps, raw: string, kind: "ics" | "caldav" = "ics"): Promise<URL> {
  const allowPrivate = deps.config.integrations.allowPrivateNetworks;
  const normalized = kind === "ics" ? raw.trim().replace(/^webcals?:\/\//i, "https://") : raw.trim();
  const url = parseServerUrl(normalized, allowPrivate);
  await resolveHost(url.hostname, allowPrivate);
  return url;
}

export async function addOutsideCalendar(
  deps: AppDeps,
  me: WorkspaceMember,
  input: OutsideCalendarInput,
): Promise<OutsideCalendar> {
  const kind = input.kind ?? "ics";
  const url = await checkUrl(deps, input.url, kind);
  const [c] = await deps.db
    .select({ n: count() })
    .from(outsideCalendars)
    .where(and(eq(outsideCalendars.workspaceId, me.workspaceId), eq(outsideCalendars.userId, me.userId)));
  if ((c?.n ?? 0) >= MAX_CALENDARS)
    throw conflict("calendar.outside_limit", `Up to ${MAX_CALENDARS} calendars`, { max: MAX_CALENDARS });
  const sealed = calendarSealer(deps).seal(
    encodeOutsideSource(
      kind === "caldav"
        ? {
            v: 1,
            kind: "caldav",
            url: url.toString(),
            ...(input.username !== undefined ? { username: input.username } : {}),
            ...(input.password !== undefined ? { password: input.password } : {}),
          }
        : { v: 1, kind: "ics", url: url.toString() },
    ),
  );
  const [row] = await deps.db
    .insert(outsideCalendars)
    .values({
      id: newId("ocal"),
      workspaceId: me.workspaceId,
      userId: me.userId,
      name: input.name,
      url: sealed,
      host: url.host,
      createdAt: deps.now(),
    })
    .returning();
  if (!row) throw new Error("outside calendar insert failed");
  return refreshOutsideCalendar(deps, row);
}

const OUTSIDE_AHEAD_MS = 90 * DAY;

const missed = (error: string) =>
  error === "calendar.outside_incomplete" || error === "calendar.outside_too_complex";

/** Users whose outside calendars have incomplete or truncated reads covering `to`. */
export async function unreadOutside(
  deps: AppDeps,
  workspaceId: string,
  userIds: readonly string[],
  to: Date,
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const ics = await deps.db
    .selectDistinct({ userId: outsideCalendars.userId })
    .from(outsideCalendars)
    .where(
      and(
        eq(outsideCalendars.workspaceId, workspaceId),
        inArray(outsideCalendars.userId, [...userIds]),
        or(
          isNull(outsideCalendars.readAt),
          lt(outsideCalendars.readAt, new Date(to.getTime() - OUTSIDE_AHEAD_MS)),
        ),
      ),
    );
  const google = await deps.db
    .select({ userId: googleCalendarConnections.userId })
    .from(googleCalendarConnections)
    .where(
      and(
        eq(googleCalendarConnections.workspaceId, workspaceId),
        inArray(googleCalendarConnections.userId, [...userIds]),
        or(
          isNotNull(googleCalendarConnections.fullScanAt),
          isNotNull(googleCalendarConnections.pageToken),
          isNull(googleCalendarConnections.importedUntil),
          lt(googleCalendarConnections.importedUntil, to),
        ),
      ),
    );
  return [...new Set([...ics, ...google].map((r) => r.userId))];
}

export async function refreshOutsideCalendar(deps: AppDeps, row: CalendarRow): Promise<OutsideCalendar> {
  const at = deps.now();
  // Stamp monotonic fetchedAt before fetch so slower older reads cannot overwrite newer results.
  const [stamp] = await deps.db
    .update(outsideCalendars)
    .set({
      fetchedAt: sql`greatest(${at.toISOString()}::timestamptz, ${outsideCalendars.fetchedAt} + interval '1 millisecond')`,
    })
    .where(eq(outsideCalendars.id, row.id))
    .returning({ at: outsideCalendars.fetchedAt });
  let error: string | null = null;
  let busy: { start: Date; end: Date }[] = [];
  try {
    const source = decodeOutsideSource(calendarSealer(deps).open(row.url));
    const tz = await timezoneOf(deps.db, row.workspaceId, row.userId);
    const range = { from: new Date(at.getTime() - 7 * DAY), to: new Date(at.getTime() + OUTSIDE_AHEAD_MS) };
    if (source.kind === "caldav") {
      busy = await fetchCalDavBusy(deps, source, {
        range,
        timezone: tz,
        maxBytes: MAX_BYTES,
        timeoutMs: FETCH_TIMEOUT_MS,
        busyMax: OUTSIDE_BUSY_MAX,
      });
    } else {
      const url = await checkUrl(deps, source.url, "ics");
      const res = await deps.fetchExternal(url.toString(), {
        headers: { accept: "text/calendar, text/plain;q=0.5" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new HttpError(502, "calendar.outside_status", `The calendar answered ${res.status}`);
      const text = await readCapped(res.body, MAX_BYTES);
      if (text === null) throw new HttpError(413, "calendar.outside_too_large", "The calendar is too large");
      if (!/BEGIN:VCALENDAR/i.test(text) || !/END:VCALENDAR\s*$/i.test(text))
        throw new HttpError(422, "calendar.outside_not_ics", "Not an iCalendar file");
      busy = busyFromIcs(text, range, { timezone: tz, limit: OUTSIDE_BUSY_MAX + 1 });
      if (busy.length > OUTSIDE_BUSY_MAX)
        throw new HttpError(422, "calendar.outside_too_complex", "The calendar has too many busy times");
    }
  } catch (err) {
    error =
      err instanceof HttpError
        ? err.code
        : err instanceof RecurrenceBudgetError
          ? "calendar.outside_too_complex"
          : err instanceof IcsIncompleteError
            ? "calendar.outside_incomplete"
            : "calendar.outside_failed";
  }
  await deps.db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ id: outsideCalendars.id })
      .from(outsideCalendars)
      .where(
        and(
          eq(outsideCalendars.id, row.id),
          stamp?.at ? eq(outsideCalendars.fetchedAt, stamp.at) : sql`false`,
        ),
      )
      .for("update");
    if (!latest) return;
    if (!error) {
      await tx.delete(outsideBusyTimes).where(eq(outsideBusyTimes.calendarId, row.id));
      if (busy.length)
        await tx.insert(outsideBusyTimes).values(
          busy.map((b) => ({
            calendarId: row.id,
            workspaceId: row.workspaceId,
            userId: row.userId,
            start: b.start,
            end: b.end,
          })),
        );
    }
    await tx
      .update(outsideCalendars)
      // Incomplete reads clear readAt until the next complete sync; other errors preserve it.
      .set({ error, ...(error ? (missed(error) ? { readAt: null } : {}) : { readAt: at }) })
      .where(eq(outsideCalendars.id, row.id));
  });
  const [fresh] = await deps.db.select().from(outsideCalendars).where(eq(outsideCalendars.id, row.id));
  return toOutside(deps, fresh ?? row);
}

/** Claims due calendars via compare-and-swap on `fetchedAt`. */
export async function refreshDueOutsideCalendars(deps: AppDeps, limit = 5): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - OUTSIDE_REFRESH_MS);
  const due = await deps.db
    .select()
    .from(outsideCalendars)
    .where(
      and(
        or(isNull(outsideCalendars.fetchedAt), lt(outsideCalendars.fetchedAt, cutoff)),
        // Whoever left the workspace: their address is no longer read.
        sql`exists (select 1 from ${members} where ${members.workspaceId} = ${outsideCalendars.workspaceId} and ${members.userId} = ${outsideCalendars.userId})`,
      ),
    )
    .orderBy(sql`${outsideCalendars.fetchedAt} asc nulls first`)
    .limit(limit);
  let done = 0;
  for (const row of due) {
    const [claimed] = await deps.db
      .update(outsideCalendars)
      .set({ fetchedAt: deps.now() })
      .where(
        and(
          eq(outsideCalendars.id, row.id),
          row.fetchedAt ? eq(outsideCalendars.fetchedAt, row.fetchedAt) : isNull(outsideCalendars.fetchedAt),
        ),
      )
      .returning();
    if (!claimed) continue;
    await refreshOutsideCalendar(deps, claimed);
    done++;
  }
  return done;
}
