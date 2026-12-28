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

/** Uses stored `times` only when a split part's first occurrence fell into a DST gap. */
export function seriesRule(row: EventRow): RecurrenceRule | null {
  const rule = ruleOf(row);
  if (!rule) return null;
  return { ...rule, timezone: rule.timezone || row.timezone, start: row.start.toISOString() };
}

export function clockTime(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${String(p.hh).padStart(2, "0")}:${String(p.mm).padStart(2, "0")}`;
}

export const isSubDaily = (rule: RecurrenceRule) => rule.freq === "minutely" || rule.freq === "hourly";

/** Checks whether kept `times` still match `start` (DST gap fallback). */
export function timesFit(rule: RecurrenceRule, times: string[], start: Date, tz: string): boolean {
  if (isSubDaily(rule)) return false;
  const day = localParts(start, tz);
  return times.some((t) => {
    const [hh, mm] = t.split(":").map(Number);
    return zonedTime(day, hh ?? 0, mm ?? 0, tz).getTime() === start.getTime();
  });
}

export function wallTimes(row: EventRow): string[] {
  const rule = seriesRule(row);
  return rule?.times?.length ? rule.times : [clockTime(row.start, rule?.timezone ?? row.timezone)];
}

const daySpan = (row: EventRow) =>
  (Date.parse(localDate(row.end, row.timezone)) - Date.parse(localDate(row.start, row.timezone))) /
  86_400_000;

/** Preserves whole local days for all-day events across DST shifts; duration otherwise. */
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

function audience(row: EventRow): string[] | null {
  const people = row.participants.filter((p) => p.type === "person").map((p) => p.id);
  if (people.length === 0) return null;
  if (row.createdBy.type === "person") people.push(row.createdBy.id);
  return [...new Set(people)];
}

export function publishEvent(deps: AppDeps, row: EventRow) {
  const event = { type: "calendar_event.saved", eventId: row.id, event: toEvent(row) };
  const users = audience(row);
  if (!users) deps.hub.toWorkspace(row.workspaceId, event);
  else for (const u of users) deps.hub.toUser(row.workspaceId, u, event);
  nudgeGoogle(deps, row.workspaceId, row.id, users);
}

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

const CHANGE_EVENT = {
  created: "calendar.event_created",
  updated: "calendar.event_updated",
  deleted: "calendar.event_deleted",
  undone: "calendar.event_undone",
} as const satisfies Record<CalendarEventChange["kind"], string>;

/** Records change history; emits domain events only for local Vanr writes (not Google sync). */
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

/** Redacts notes/place/people in history; hides timestamp/title from readers who lacked access to that version. */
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

export async function timezoneOf(db: Db, workspaceId: string, userId: string): Promise<string> {
  const [m] = await db
    .select({ tz: members.timezone, workspaceTz: workspaces.timezone })
    .from(members)
    .innerJoin(workspaces, eq(workspaces.id, members.workspaceId))
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return m?.tz ?? m?.workspaceTz ?? "UTC";
}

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
