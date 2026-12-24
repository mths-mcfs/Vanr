// The workspace calendar: events (single or in a series), time proposals the agents make and the
// expansion of the series over the requested range. A split series ("this and the following") becomes two
// rows; an occurrence changed on its own becomes a separate event and leaves the series through `exdates`.
import type {
  ActorRef,
  CalendarEvent,
  CalendarEventChange,
  CalendarProposal,
  RecurrenceRule,
} from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { localParts, occurrences, zonedTime } from "@vanr/engine/recurrence";
import { and, desc, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
import { nudgeGoogle } from "./calendar-google";
import type { AppDeps, WorkspaceMember } from "./context";
import { notFound } from "./http";

const {
  calendarEntries,
  calendarProposals,
  calendarEntryChanges,
  outsideBusyTimes,
  reversibleActions,
  members,
  workspaces,
} = schema;
export type EventRow = typeof calendarEntries.$inferSelect;
export type ProposalRow = typeof calendarProposals.$inferSelect;

const pad = (n: number) => String(n).padStart(2, "0");
export const localDate = (at: Date, tz: string) => {
  const p = localParts(at, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
};

export const ruleOf = (row: EventRow) => (row.rule as RecurrenceRule | null) ?? null;

/**
 * The series rule anchored at the event's start. The time of day comes from the event itself, unless the rule
 * keeps one: only the server writes `times`, on a part split off a series, to keep the series' local time when
 * the part's first occurrence fell in a daylight saving gap.
 */
export function seriesRule(row: EventRow): RecurrenceRule | null {
  const rule = ruleOf(row);
  if (!rule) return null;
  return { ...rule, timezone: rule.timezone || row.timezone, start: row.start.toISOString() };
}

/** The local clock time of an instant, as `times` holds it ("HH:MM"). */
export function clockTime(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${String(p.hh).padStart(2, "0")}:${String(p.mm).padStart(2, "0")}`;
}

/** A rule that repeats within a day: its occurrences step from the start, and `times` doesn't apply. */
export const isSubDaily = (rule: RecurrenceRule) => rule.freq === "minutely" || rule.freq === "hourly";

/**
 * Do kept `times` still describe a rule that starts at `start`? Only for a daily or longer rule, and only when
 * one of them laid on the start's local day lands on the start itself (the case of a daylight saving gap,
 * where 02:30 moves to 03:00): otherwise the start's own clock time is the series' time.
 */
export function timesFit(rule: RecurrenceRule, times: string[], start: Date, tz: string): boolean {
  if (isSubDaily(rule)) return false;
  const day = localParts(start, tz);
  return times.some((t) => {
    const [hh, mm] = t.split(":").map(Number);
    return zonedTime(day, hh ?? 0, mm ?? 0, tz).getTime() === start.getTime();
  });
}

/** The local time of day of the series' occurrences. */
export function wallTimes(row: EventRow): string[] {
  const rule = seriesRule(row);
  return rule?.times?.length ? rule.times : [clockTime(row.start, rule?.timezone ?? row.timezone)];
}

const daySpan = (row: EventRow) =>
  (Date.parse(localDate(row.end, row.timezone)) - Date.parse(localDate(row.start, row.timezone))) /
  86_400_000;

/**
 * The end of an event that starts at `start` and keeps the length of `base`: the same whole local days for an
 * all-day one (a day is 23 or 25 hours across a daylight saving change), the same duration otherwise. The days
 * of `base` are counted in `spanTz` (the zone it was in), the end is laid out in `tz`.
 */
export function endAfterMove(
  base: { start: Date; end: Date },
  start: Date,
  allDay: boolean,
  tz: string,
  spanTz = tz,
): Date {
  if (!allDay) return new Date(start.getTime() + base.end.getTime() - base.start.getTime());
  const days =
    (Date.parse(localDate(base.end, spanTz)) - Date.parse(localDate(base.start, spanTz))) / 86_400_000;
  return shiftDays(start, days, tz);
}
/** `days` after the local day of `at` in `fromTz`, at midnight in `tz`. */
export const shiftDays = (at: Date, days: number, tz: string, fromTz = tz) => {
  const p = localParts(at, fromTz);
  return zonedTime({ y: p.y, m: p.m, d: p.d + days }, 0, 0, tz);
};
export const eventEnd = (row: EventRow, start: Date) => endAfterMove(row, start, row.allDay, row.timezone);

export function toEvent(row: EventRow, occurrence?: Date): CalendarEvent {
  const start = occurrence ?? row.start;
  const end = eventEnd(row, start);
  const rule = ruleOf(row);
  return {
    id: row.id,
    title: row.title,
    start: start.toISOString(),
    end: end.toISOString(),
    allDay: row.allDay,
    startDate: row.allDay ? localDate(start, row.timezone) : null,
    // All day: the end is inclusive (the event's last day).
    endDate: row.allDay ? localDate(new Date(end.getTime() - 1), row.timezone) : null,
    timezone: row.timezone,
    rule,
    recurrence: rule ? rule.freq : null,
    seriesId: rule ? row.id : row.seriesId,
    instanceStart: rule ? start.toISOString() : null,
    participants: row.participants,
    createdBy: row.createdBy,
    location: row.location,
    description: row.description,
  };
}

/** Occurrences of the event that touch the range [from, to). */
export function expand(row: EventRow, from: Date, to: Date): CalendarEvent[] {
  const duration = row.end.getTime() - row.start.getTime();
  const rule = seriesRule(row);
  if (!rule) return row.end > from && row.start < to ? [toEvent(row)] : [];
  const skip = new Set(row.exdates);
  const since = row.allDay
    ? shiftDays(from, -daySpan(row), row.timezone)
    : new Date(from.getTime() - duration);
  return occurrences(rule, { from: since, to, limit: 500 })
    .filter((at) => !skip.has(at.toISOString()) && eventEnd(row, at) > from)
    .map((at) => toEvent(row, at));
}

/** Who sees it: the creator and the participants; an event without participants belongs to the whole workspace. */
export function canSeeEvent(
  row: Pick<EventRow, "createdBy" | "participants">,
  me: Pick<WorkspaceMember, "userId">,
): boolean {
  if (row.createdBy.type === "person" && row.createdBy.id === me.userId) return true;
  const people = row.participants.filter((p) => p.type === "person");
  return people.length === 0 || people.some((p) => p.id === me.userId);
}

function visibleEventsSql(me: WorkspaceMember) {
  const mine = JSON.stringify([{ type: "person", id: me.userId }]);
  return or(
    sql`${calendarEntries.createdBy} @> ${JSON.stringify({ type: "person", id: me.userId })}::jsonb`,
    sql`${calendarEntries.participants} @> ${mine}::jsonb`,
    sql`not (${calendarEntries.participants} @> '[{"type":"person"}]'::jsonb)`,
  );
}

/** Events that may fall in the range: the single ones that touch it and every series already started. */
export async function eventsInRange(db: Db, me: WorkspaceMember, from: Date, to: Date): Promise<EventRow[]> {
  return db
    .select()
    .from(calendarEntries)
    .where(
      and(
        eq(calendarEntries.workspaceId, me.workspaceId),
        visibleEventsSql(me),
        lt(calendarEntries.start, to),
        or(sql`${calendarEntries.rule} is not null`, gte(calendarEntries.end, from)),
      ),
    );
}

export async function eventFor(db: Db, me: WorkspaceMember, id: string): Promise<EventRow> {
  const [row] = await db
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, me.workspaceId)));
  if (!row || !canSeeEvent(row, me)) throw notFound("Event not found");
  return row;
}

/** The proposal's times; an older one, with a single time, has its own interval. */
export const optionsOf = (row: ProposalRow) =>
  row.options.length ? row.options : [{ start: row.start.toISOString(), end: row.end.toISOString() }];

export function toProposal(row: ProposalRow): CalendarProposal {
  return {
    id: row.id,
    agentId: row.agentId,
    title: row.title,
    start: row.start.toISOString(),
    end: row.end.toISOString(),
    options: optionsOf(row),
    status: row.status,
    chosen: row.chosen,
    decidedBy: row.decidedBy,
    eventId: row.eventId,
    participants: row.participants,
    note: row.note,
  };
}

/** Who the event changes for: creator and participants (people); without participants, the whole workspace. */
function audience(row: EventRow): string[] | null {
  const people = row.participants.filter((p) => p.type === "person").map((p) => p.id);
  if (people.length === 0) return null;
  if (row.createdBy.type === "person") people.push(row.createdBy.id);
  return [...new Set(people)];
}

/** Whoever sees the event gets the change live, and the Google Calendar of whoever linked one syncs. */
export function publishEvent(deps: AppDeps, row: EventRow) {
  const event = { type: "calendar_event.saved", eventId: row.id, event: toEvent(row) };
  const users = audience(row);
  if (!users) deps.hub.toWorkspace(row.workspaceId, event);
  else for (const u of users) deps.hub.toUser(row.workspaceId, u, event);
  nudgeGoogle(deps, row.workspaceId, row.id, users);
}

/** The removal goes to everyone who saw `row` or one of the other parts it took with it (`gone`). */
export function publishDeleted(
  deps: AppDeps,
  row: EventRow,
  scope: string,
  instanceStart: string | null,
  gone: EventRow[] = [],
) {
  const event = { type: "calendar_event.removed", eventId: row.id, scope, instanceStart };
  const lists = [row, ...gone].map(audience);
  const everyone = lists.some((l) => l === null);
  const users = [...new Set(lists.flatMap((l) => l ?? []))];
  if (everyone) deps.hub.toWorkspace(row.workspaceId, event);
  else for (const u of users) deps.hub.toUser(row.workspaceId, u, event);
  for (const part of [row, ...gone]) nudgeGoogle(deps, row.workspaceId, part.id, everyone ? null : users);
}

export const isPersonIn = (list: ActorRef[], userId: string) =>
  list.some((p) => p.type === "person" && p.id === userId);

// ---- who changed what ----

/** What a change swaps on the event: the fields the person sees. */
export function eventSnapshot(row: EventRow): Partial<CalendarEvent> {
  return {
    title: row.title,
    start: row.start.toISOString(),
    end: row.end.toISOString(),
    allDay: row.allDay,
    timezone: row.timezone,
    rule: ruleOf(row),
    participants: row.participants,
    location: row.location,
    description: row.description,
  };
}

/** The domain event of each kind of change (`calendar.event_created`...). */
const CHANGE_EVENT = {
  created: "calendar.event_created",
  updated: "calendar.event_updated",
  deleted: "calendar.event_deleted",
  undone: "calendar.event_undone",
} as const satisfies Record<CalendarEventChange["kind"], string>;

/**
 * Records a change in the event's history; with `emit`, also its domain event. Every write of an event calls it
 * with `deps.db` set to the write's transaction, so both commit (or roll back) with the change. Only a change
 * made in Vanr (a person in the calendar, an agent's tool, an undo) emits: a Google Calendar sync records its
 * history without one, since what it brings came from outside and the event stream would take it as the
 * workspace's own. The domain event carries ids and the kind only: whoever handles it reads the event again,
 * as its reader may see it. The calendar belongs to no sector.
 */
export async function recordChange(
  deps: AppDeps,
  input: {
    workspaceId: string;
    entryId: string;
    actor: ActorRef;
    kind: CalendarEventChange["kind"];
    before?: EventRow | null;
    after?: EventRow | null;
    actionId?: string | null;
    processRunId?: string;
  },
  opts: { emit?: boolean } = {},
) {
  const id = newId("ech");
  await deps.db.insert(calendarEntryChanges).values({
    id,
    workspaceId: input.workspaceId,
    entryId: input.entryId,
    actor: input.actor,
    kind: input.kind,
    before: input.before ? eventSnapshot(input.before) : null,
    after: input.after ? eventSnapshot(input.after) : null,
    actionId: input.actionId ?? null,
    at: deps.now(),
  });
  if (!opts.emit) return;
  const row = input.after ?? input.before;
  await insertDomainEvent(deps.db, {
    workspaceId: input.workspaceId,
    type: CHANGE_EVENT[input.kind],
    subjectKind: "calendar_event",
    subjectId: input.entryId,
    actor: input.actor,
    payload: {
      changeId: id,
      seriesId: row ? (ruleOf(row) ? row.id : row.seriesId) : null,
      actionId: input.actionId ?? null,
      ...(input.processRunId ? { processRunId: input.processRunId } : {}),
    },
    dedupeKey: `calendar.change:${id}`,
  });
}

/**
 * What the history shows of each side: when and what it was called, and only to a reader who saw that version (its
 * creator, one of its people, or anyone when it had no people). Notes, place and people stay out.
 */
function shown(
  side: unknown,
  createdBy: ActorRef,
  reader: Pick<WorkspaceMember, "userId">,
): Partial<CalendarEvent> | null {
  if (!side) return null;
  const { title, start, end, allDay, participants } = side as Partial<CalendarEvent>;
  if (!canSeeEvent({ createdBy, participants: participants ?? [] }, reader)) return null;
  return { title, start, end, allDay };
}

/** The event's history as `reader` may see it, newest first; `undone` comes from the agent's action. */
export async function changesOf(
  db: Db,
  event: Pick<EventRow, "id" | "createdBy">,
  reader: Pick<WorkspaceMember, "userId">,
): Promise<CalendarEventChange[]> {
  const entryId = event.id;
  const rows = await db
    .select({ c: calendarEntryChanges, undoneAt: reversibleActions.revertedAt })
    .from(calendarEntryChanges)
    .leftJoin(reversibleActions, eq(reversibleActions.id, calendarEntryChanges.actionId))
    .where(eq(calendarEntryChanges.entryId, entryId))
    .orderBy(desc(calendarEntryChanges.at), desc(calendarEntryChanges.id))
    .limit(100);
  return rows.map(({ c, undoneAt }) => ({
    id: c.id,
    eventId: c.entryId,
    actor: c.actor,
    kind: c.kind,
    before: shown(c.before, event.createdBy, reader),
    after: shown(c.after, event.createdBy, reader),
    actionId: c.actionId,
    undone: !!undoneAt,
    at: c.at.toISOString(),
  }));
}

// ---- time zone and busy time ----

/** The person's time zone, else the workspace's, else UTC. */
export async function timezoneOf(db: Db, workspaceId: string, userId: string): Promise<string> {
  const [m] = await db
    .select({ tz: members.timezone, workspaceTz: workspaces.timezone })
    .from(members)
    .innerJoin(workspaces, eq(workspaces.id, members.workspaceId))
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return m?.tz ?? m?.workspaceTz ?? "UTC";
}

/** The people's busy times from their outside calendars (incoming ICS), in the range. */
/** How many outside busy times one read returns at most. */
export const BUSY_LIMIT = 2000;

export async function busyOf(
  db: Db,
  workspaceId: string,
  userIds: readonly string[],
  from: Date,
  to: Date,
  limit = BUSY_LIMIT,
): Promise<{ userId: string; start: Date; end: Date }[]> {
  if (userIds.length === 0) return [];
  return db
    .select({ userId: outsideBusyTimes.userId, start: outsideBusyTimes.start, end: outsideBusyTimes.end })
    .from(outsideBusyTimes)
    .where(
      and(
        eq(outsideBusyTimes.workspaceId, workspaceId),
        inArray(outsideBusyTimes.userId, [...userIds]),
        lt(outsideBusyTimes.start, to),
        gt(outsideBusyTimes.end, from),
      ),
    )
    .limit(limit);
}
