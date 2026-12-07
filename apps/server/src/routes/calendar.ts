// Calendar: a range (the series expanded, what the agents will do, due dates, outside busy time and proposals),
// create, edit and delete with a series scope and a record of who changed what, pick or dismiss an agent's
// proposal, the person's ICS feed, outside calendars (busy only) and Google Calendar.
import type {
  ActorRef,
  CalendarEventChange,
  CalendarEventInput,
  CalendarEventPatch,
  CalendarRange,
  RecurrenceRule,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { isTimezone, occurrences } from "@vanr/engine/recurrence";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, type SQL, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import {
  busyOf,
  canSeeEvent,
  changesOf,
  clockTime,
  type EventRow,
  endAfterMove,
  eventEnd,
  eventFor,
  seriesRule as eventRule,
  eventsInRange,
  expand,
  isPersonIn,
  isSubDaily,
  localDate,
  optionsOf,
  type ProposalRow,
  publishDeleted,
  publishEvent,
  recordChange,
  ruleOf,
  shiftDays,
  timesFit,
  timezoneOf,
  toEvent,
  toProposal,
  wallTimes,
} from "../calendar";
import { dueSlots, routineSlots, sessionSlots } from "../calendar-agenda";
import {
  GOOGLE_CALLBACK_PATH,
  GOOGLE_HOOK_PATH,
  googleCallback,
  googleConnectUrl,
  googleDisconnect,
  googleHook,
  googleStatus,
  ruleHereIfShared,
  syncGoogle,
} from "../calendar-google";
import {
  addOutsideCalendar,
  createFeed,
  FEED_PATH,
  feedIcs,
  feedOf,
  OUTSIDE_BUSY_PER_PERSON,
  outsideCalendarOf,
  outsideCalendarsOf,
  refreshOutsideCalendar,
  revokeFeed,
} from "../calendar-ics";
import { canReadChannel } from "../channels";
import type { AppDeps, AppEnv, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { checkRule, ruleSchema } from "../routines";
import { requireMember, WORKSPACE } from "../workspace-scope";

const {
  calendarEntries,
  calendarProposals,
  outsideCalendars,
  googleCalendarConnections,
  agents,
  members,
  messages,
} = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Longest range one request expands. */
export const MAX_RANGE_DAYS = 400;

/**
 * The time of day and the anchor come from the event: a rule from the client never carries `times` or `start`
 * (see `seriesRule`), so the rule an event returns is the one its occurrences follow.
 */
const clientRule = ruleSchema.transform(({ times: _t, start: _s, ...rule }): RecurrenceRule => rule);
const actor = z.object({ type: z.enum(["person", "agent"]), id: z.string().min(1).max(64) }).strict();
const eventFields = {
  title: z.string().trim().min(1).max(200),
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  allDay: z.boolean().optional(),
  timezone: z.string().max(64).optional(),
  rule: clientRule.nullable().optional(),
  participants: z.array(actor).max(50).optional(),
  location: z.string().trim().max(300).nullable().optional(),
  description: z.string().max(10_000).nullable().optional(),
};
const scopeFields = {
  scope: z.enum(["this", "following", "all"]).optional(),
  instanceStart: z.iso.datetime({ offset: true }).optional(),
};
export const createEventBody = z.object(eventFields).strict() satisfies z.ZodType<CalendarEventInput>;
export const updateEventBody = z
  .object({
    ...eventFields,
    ...scopeFields,
    ifStart: z.iso.datetime({ offset: true }),
    ifEnd: z.iso.datetime({ offset: true }),
    ifSingle: z.literal(true),
  })
  .partial()
  .strict() satisfies z.ZodType<CalendarEventPatch>;

async function checkParticipants(deps: AppDeps, workspaceId: string, list: ActorRef[]) {
  const people = [...new Set(list.filter((p) => p.type === "person").map((p) => p.id))];
  const bots = [...new Set(list.filter((p) => p.type === "agent").map((p) => p.id))];
  if (people.length) {
    const rows = await deps.db
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, people)));
    if (rows.length !== people.length) throw notFound("Member not found");
  }
  if (bots.length) {
    const rows = await deps.db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, bots), isNull(agents.archivedAt)));
    if (rows.length !== bots.length) throw notFound("Agent not found");
  }
}

function checkTimes(start: Date, end: Date) {
  if (end <= start)
    throw new HttpError(400, "calendar.end_before_start", "The event must end after it starts");
}

/** An all-day event ends on a later local day than it starts (midnight to midnight in its time zone). */
export function checkAllDay(allDay: boolean, start: Date, end: Date, timezone: string) {
  if (allDay && localDate(end, timezone) <= localDate(start, timezone))
    throw new HttpError(400, "calendar.all_day_span", "An all-day event ends on a later day than it starts");
}

function checkSeriesRule(rule: RecurrenceRule | null | undefined, timezone: string) {
  if (rule) checkRule({ ...rule, timezone: rule.timezone || timezone });
}

/** The default time zone: the person's, otherwise the workspace's. */
const defaultTimezone = (deps: AppDeps, me: WorkspaceMember) =>
  timezoneOf(deps.db, me.workspaceId, me.userId);

export function requireEditor(row: EventRow, me: WorkspaceMember) {
  const mine = row.createdBy.type === "person" && row.createdBy.id === me.userId;
  if (mine || isPersonIn(row.participants, me.userId) || can(me.role, "configure")) return;
  throw forbidden("Only who created the event, its participants or an admin can change it");
}

/**
 * Locks the other parts of the family that `where` selects and requires the right on each: a participant of one
 * part is not an editor of the parts they are not in, and an admin doesn't reach a part they can't see.
 */
async function requireEditorOfParts(
  tx: Tx,
  where: SQL | undefined,
  me: WorkspaceMember,
): Promise<EventRow[]> {
  const parts = await tx.select().from(calendarEntries).where(where).for("update");
  for (const part of parts) {
    requireEditor(part, me);
    if (!canSeeEvent(part, me)) throw forbidden("A part of this series is private to someone else");
  }
  return parts;
}

const withoutTimes = ({ times: _t, ...rule }: RecurrenceRule): RecurrenceRule => rule;

/** Is the occurrence in the series (and not taken out of it)? */
function checkOccurrence(row: EventRow, instanceStart: string | undefined): Date {
  if (!instanceStart) throw new HttpError(400, "calendar.occurrence_required", "Say which occurrence");
  const at = new Date(instanceStart);
  const found = expand(row, at, new Date(at.getTime() + 1)).some((e) => e.start === at.toISOString());
  if (!found) throw notFound("Occurrence not found");
  return at;
}

/**
 * Locks every part of the event's family (the root and the rows pointing to it) in id order, before any other
 * lock of the write. Every write to a series takes it first and in that one order, so two writes from different
 * parts never hold one part each and wait for the other, and a split and an edit or delete of the whole family
 * run one after the other.
 */
async function lockFamily(tx: Tx, row: EventRow) {
  const root = row.seriesId ?? row.id;
  await tx
    .select({ id: calendarEntries.id })
    .from(calendarEntries)
    .where(
      and(
        eq(calendarEntries.workspaceId, row.workspaceId),
        or(eq(calendarEntries.id, root), eq(calendarEntries.seriesId, root)),
      ),
    )
    .orderBy(asc(calendarEntries.id))
    .for("update");
}

/**
 * The event read again under its row lock, in the transaction that changes it: two changes of one series at
 * once (two occurrences taken out, a split and an edit) each start from what the other left.
 */
async function lockedEvent(tx: Tx, row: EventRow): Promise<EventRow> {
  const [locked] = await tx
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, row.id), eq(calendarEntries.workspaceId, row.workspaceId)))
    .for("update");
  if (!locked) throw notFound("Event not found");
  return locked;
}

/** One row a write changed, for the event's history (recorded in the same transaction). */
interface Change {
  kind: CalendarEventChange["kind"];
  before: EventRow | null;
  after: EventRow | null;
}

const personRef = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });

async function recordChanges(deps: AppDeps, actor: ActorRef, changes: Change[]) {
  for (const c of changes) {
    const row = c.after ?? c.before;
    if (row)
      await recordChange(
        deps,
        {
          workspaceId: row.workspaceId,
          entryId: row.id,
          actor,
          kind: c.kind,
          before: c.before,
          after: c.after,
        },
        { emit: true },
      );
  }
}

/** A write and the history of what it changed, in one transaction: a stop in between leaves neither. */
function historied<T extends { changes: Change[]; saved?: EventRow[] }>(
  deps: AppDeps,
  me: WorkspaceMember,
  body: (tx: Tx) => Promise<T>,
) {
  return deps.db.transaction(async (tx) => {
    const out = await body(tx);
    await recordChanges({ ...deps, db: tx }, personRef(me), out.changes);
    // An event from Google that is now shared or repeats stays ruled from here, even if that is undone later.
    for (const row of out.saved ?? []) await ruleHereIfShared(tx, row);
    return out;
  });
}

/**
 * Changes an event or the part of its series `scope` names, in one transaction that takes the family's lock
 * first. `visible` is the event as the person sees it, already checked as theirs to edit.
 */
export async function editEvent(
  deps: AppDeps,
  me: WorkspaceMember,
  visible: EventRow,
  input: z.infer<typeof updateEventBody>,
): Promise<{ saved: EventRow[]; reply: EventRow; changes: Change[] }> {
  const { scope = "all", instanceStart, ifStart, ifEnd, ifSingle, ...patch } = input;
  if (patch.timezone !== undefined && !isTimezone(patch.timezone))
    throw new HttpError(400, "rule.timezone", "Unknown time zone");
  if (patch.participants) await checkParticipants(deps, me.workspaceId, patch.participants);
  const at = deps.now();
  return historied(deps, me, async (tx) => {
    await lockFamily(tx, visible);
    const row = await lockedEvent(tx, visible);
    if (
      (ifStart && row.start.getTime() !== Date.parse(ifStart)) ||
      (ifEnd && row.end.getTime() !== Date.parse(ifEnd))
    )
      throw new HttpError(409, "calendar.changed_since", "Someone moved the event after you");
    // A screen that saw a single event doesn't move or rewrite the series it became meanwhile.
    if (ifSingle && row.rule)
      throw new HttpError(409, "calendar.became_series", "The event became a series after you opened it");
    // The right is checked again on the locked row: a participant removed meanwhile no longer edits, and an admin
    // doesn't reach an event made private to others meanwhile.
    if (!canSeeEvent(row, me)) throw notFound("Event not found");
    requireEditor(row, me);
    const timezone = patch.timezone ?? row.timezone;
    if (patch.rule) checkSeriesRule(patch.rule, timezone);
    const allDay = patch.allDay ?? row.allDay;
    const fields = (base: { start: Date; end: Date }) => {
      const start = patch.start ? new Date(patch.start) : base.start;
      const end = patch.end
        ? new Date(patch.end)
        : patch.start
          ? endAfterMove(base, start, allDay, timezone, row.timezone)
          : base.end;
      checkTimes(start, end);
      checkAllDay(allDay, start, end, timezone);
      return {
        title: patch.title ?? row.title,
        start,
        end,
        allDay,
        timezone,
        participants: patch.participants ?? row.participants,
        location: patch.location !== undefined ? patch.location : row.location,
        description: patch.description !== undefined ? patch.description : row.description,
        updatedAt: at,
      };
    };
    const series = ruleOf(row);
    // A new start or time zone gives the series its time of day again: a kept local time no longer applies. A new
    // time zone is the rule's too (the occurrences follow the rule's zone).
    const retimed = patch.start !== undefined || patch.timezone !== undefined;
    const retime = (rule: RecurrenceRule): RecurrenceRule => ({
      ...withoutTimes(rule),
      ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
    });
    // A rule from the client never carries the local time the server keeps (`clientRule` drops it). While the
    // start and the time zone stay (the event's and the rule's), a new rule keeps that time: only the server sets it.
    const keepTimes = (rule: RecurrenceRule | null | undefined, times: string[] | undefined, start: Date) =>
      rule &&
      times?.length &&
      !retimed &&
      rule.timezone === (series?.timezone || row.timezone) &&
      timesFit(rule, times, start, rule.timezone)
        ? { ...rule, times }
        : rule;
    const resent = keepTimes(patch.rule, series?.times, row.start);
    const ruleChange =
      resent !== undefined
        ? { rule: resent }
        : series && (patch.timezone !== undefined || (series.times && retimed))
          ? { rule: retime(series) }
          : {};
    // What is the same across the family follows an edit of "all" or "this and the following" to the other
    // parts it reaches; the times stay with each part.
    const shared = {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.participants !== undefined ? { participants: patch.participants } : {}),
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
    };
    const root = row.seriesId ?? row.id;
    const changes: Change[] = [];
    const shareWith = async (parts: SQL | undefined) => {
      if (Object.keys(shared).length === 0) return [];
      const before = new Map((await requireEditorOfParts(tx, parts, me)).map((p) => [p.id, p]));
      const updated = await tx
        .update(calendarEntries)
        .set({ ...shared, updatedAt: at })
        .where(parts)
        .returning();
      for (const u of updated) changes.push({ kind: "updated", before: before.get(u.id) ?? null, after: u });
      return updated;
    };
    const whole = async () => {
      const [updated] = await tx
        .update(calendarEntries)
        .set({ ...fields(row), ...ruleChange })
        .where(eq(calendarEntries.id, row.id))
        .returning();
      if (!updated) throw notFound("Event not found");
      changes.push({ kind: "updated", before: row, after: updated });
      return { saved: [updated], reply: updated, changes };
    };
    if (!series) return whole();
    if (scope === "all") {
      // "All" moved from one occurrence: its new time is that occurrence's, so the whole series moves by the same
      // difference (without this, the series' start jumped to the occurrence's date and the earlier ones vanished).
      if (instanceStart && patch.start) {
        const occ = checkOccurrence(row, instanceStart);
        const moved = new Date(patch.start);
        if (patch.allDay ?? row.allDay) {
          // Whole days move by local days: a day across a daylight saving change is 23 or 25 hours. The days the
          // series had are read in its own zone; the new ones in the zone it moves to.
          const tz = patch.timezone ?? row.timezone;
          const days =
            (Date.parse(localDate(moved, tz)) - Date.parse(localDate(occ, row.timezone))) / 86_400_000;
          const start = shiftDays(row.start, days, tz, row.timezone);
          const span = patch.end ? { start: moved, end: new Date(patch.end) } : row;
          patch.start = start.toISOString();
          patch.end = endAfterMove(span, start, true, tz, patch.end ? tz : row.timezone).toISOString();
        } else {
          const length = patch.end
            ? new Date(patch.end).getTime() - moved.getTime()
            : row.end.getTime() - row.start.getTime();
          const start = new Date(row.start.getTime() + (moved.getTime() - occ.getTime()));
          patch.start = start.toISOString();
          patch.end = new Date(start.getTime() + length).toISOString();
        }
      }
      // "All" is the whole family: the parts "this and the following" made and the occurrences edited on their
      // own point to the root.
      const others = await shareWith(
        and(
          eq(calendarEntries.workspaceId, row.workspaceId),
          or(eq(calendarEntries.seriesId, root), eq(calendarEntries.id, root)),
          ne(calendarEntries.id, row.id),
        ),
      );
      const edited = await whole();
      return { saved: [...edited.saved, ...others], reply: edited.reply, changes };
    }

    const occ = checkOccurrence(row, instanceStart);
    const base = { start: occ, end: eventEnd(row, occ) };
    if (scope === "this") {
      // The occurrence becomes an event of its own and leaves the series. It points to the family's root (not
      // to the part it left), like the parts: so "all" and "this and the following" reach it too.
      const [single] = await tx
        .insert(calendarEntries)
        .values({
          id: newId("evt"),
          workspaceId: row.workspaceId,
          ...fields(base),
          rule: null,
          seriesId: row.seriesId ?? row.id,
          createdBy: row.createdBy,
          createdAt: at,
        })
        .returning();
      const [trimmed] = await tx
        .update(calendarEntries)
        .set({ exdates: [...row.exdates, occ.toISOString()], updatedAt: at })
        .where(eq(calendarEntries.id, row.id))
        .returning();
      if (!single || !trimmed) throw notFound("Event not found");
      changes.push(
        { kind: "updated", before: row, after: trimmed },
        { kind: "created", before: null, after: single },
      );
      return { saved: [trimmed, single], reply: single, changes };
    }

    // "This and the following": the old series ends before the occurrence and another starts from it. The
    // parts already split off after it are in the following too.
    const later = await shareWith(
      and(
        eq(calendarEntries.workspaceId, row.workspaceId),
        or(eq(calendarEntries.seriesId, root), eq(calendarEntries.id, root)),
        gte(calendarEntries.start, occ),
        ne(calendarEntries.id, row.id),
      ),
    );
    if (occ.getTime() === row.start.getTime()) {
      const edited = await whole();
      return { saved: [...edited.saved, ...later], reply: edited.reply, changes };
    }
    const [ended] = await tx
      .update(calendarEntries)
      .set({
        rule: { ...series, until: new Date(occ.getTime() - 1).toISOString() },
        exdates: row.exdates.filter((x) => x < occ.toISOString()),
        updatedAt: at,
      })
      .where(eq(calendarEntries.id, row.id))
      .returning();
    // A series with a count keeps its total: the continuation gets only the occurrences left after the ones
    // before the split (the ones taken out count too, as they did in the series). A new rule is the person's.
    const before = series.count
      ? occurrences(eventRule(row) ?? series, { from: row.start, to: occ, limit: series.count }).length
      : 0;
    // The continuation starts at the occurrence; when that one fell in a daylight saving gap (its clock time
    // differs from the series'), the rule keeps the series' local time so the later ones don't move.
    const times = wallTimes(row);
    const kept = retimed
      ? retime(series)
      : isSubDaily(series) ||
          (times.length === 1 && times[0] === clockTime(occ, series.timezone || row.timezone))
        ? series
        : { ...series, times };
    const nextRule =
      patch.rule !== undefined
        ? keepTimes(patch.rule, kept.times, occ)
        : series.count
          ? { ...kept, count: series.count - before }
          : kept;
    const [following] = await tx
      .insert(calendarEntries)
      .values({
        id: newId("evt"),
        workspaceId: row.workspaceId,
        ...fields(base),
        rule: nextRule,
        exdates: row.exdates.filter((x) => x >= occ.toISOString()),
        seriesId: row.seriesId ?? row.id,
        createdBy: row.createdBy,
        createdAt: at,
      })
      .returning();
    if (!ended || !following) throw notFound("Event not found");
    changes.push(
      { kind: "updated", before: row, after: ended },
      { kind: "created", before: null, after: following },
    );
    return { saved: [ended, following, ...later], reply: following, changes };
  });
}

/** Deletes an event or the part of its series `scope` names, under the family's lock like `editEvent`. */
export async function deleteEvent(
  deps: AppDeps,
  me: WorkspaceMember,
  visible: EventRow,
  { scope = "all", instanceStart }: { scope?: "this" | "following" | "all"; instanceStart?: string },
): Promise<{ row: EventRow; scope: string; occurrence: string | null; gone: EventRow[]; changes: Change[] }> {
  const at = deps.now();
  const deleted = (rows: EventRow[]): Change[] =>
    rows.map((before) => ({ kind: "deleted", before, after: null }));
  return historied(deps, me, async (tx) => {
    await lockFamily(tx, visible);
    const row = await lockedEvent(tx, visible);
    // The right is checked again on the locked row: a participant removed meanwhile no longer edits, and an admin
    // doesn't reach an event made private to others meanwhile.
    if (!canSeeEvent(row, me)) throw notFound("Event not found");
    requireEditor(row, me);
    const series = ruleOf(row);
    // The parts "this and the following" made point to the original in seriesId: the family is the root and
    // everything pointing to it, from whichever part is asked.
    const root = row.seriesId ?? row.id;
    // Without a rule it is a single event or an occurrence edited on its own: only it goes.
    if (!series) {
      await tx.delete(calendarEntries).where(eq(calendarEntries.id, row.id));
      return { row, scope: "all", occurrence: null, gone: [], changes: deleted([row]) };
    }
    if (scope === "all") {
      const family = and(
        eq(calendarEntries.workspaceId, row.workspaceId),
        or(eq(calendarEntries.seriesId, root), eq(calendarEntries.id, root)),
      );
      await requireEditorOfParts(tx, family, me);
      const gone = await tx.delete(calendarEntries).where(family).returning();
      return { row, scope: "all", occurrence: null, gone, changes: deleted(gone) };
    }
    const occ = checkOccurrence(row, instanceStart);
    // The rest of the family from the occurrence on, by time: the root too, when a part moved before it.
    const later = and(
      eq(calendarEntries.workspaceId, row.workspaceId),
      or(eq(calendarEntries.seriesId, root), eq(calendarEntries.id, root)),
      gte(calendarEntries.start, occ),
      ne(calendarEntries.id, row.id),
    );
    if (scope === "following") await requireEditorOfParts(tx, later, me);
    // What stays of the series is "updated" in its history; only the rows that go are "deleted".
    const kept = async (set: Partial<EventRow>): Promise<Change> => {
      const [after] = await tx
        .update(calendarEntries)
        .set(set)
        .where(eq(calendarEntries.id, row.id))
        .returning();
      return { kind: "updated", before: row, after: after ?? null };
    };
    let gone: EventRow[] = [];
    const changes: Change[] = [];
    if (scope === "this") {
      changes.push(await kept({ exdates: [...row.exdates, occ.toISOString()], updatedAt: at }));
    } else if (occ.getTime() === row.start.getTime()) {
      await tx.delete(calendarEntries).where(eq(calendarEntries.id, row.id));
      gone = await tx.delete(calendarEntries).where(later).returning();
      changes.push(...deleted([row]));
    } else {
      changes.push(
        await kept({ rule: { ...series, until: new Date(occ.getTime() - 1).toISOString() }, updatedAt: at }),
      );
      gone = await tx.delete(calendarEntries).where(later).returning();
    }
    changes.push(...deleted(gone));
    return { row, scope, occurrence: occ.toISOString(), gone, changes };
  });
}

export function registerCalendar(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/calendar`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const q = readQuery(
      c,
      z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }),
    );
    const from = new Date(q.from);
    const to = new Date(q.to);
    if (to <= from || to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000)
      throw new HttpError(400, "calendar.range", `Ask for up to ${MAX_RANGE_DAYS} days`);

    const events = (await eventsInRange(deps.db, me, from, to)).flatMap((row) => expand(row, from, to));
    events.sort((a, b) => a.start.localeCompare(b.start));
    const { routines, eventRoutines } = await routineSlots(deps, me, from, to);
    const proposals = await deps.db
      .select()
      .from(calendarProposals)
      .where(
        and(
          eq(calendarProposals.workspaceId, me.workspaceId),
          eq(calendarProposals.status, "pending"),
          // One made in a conversation shows once its card is there (an older one has neither). The card itself says
          // so, by its client id: a link to it that failed to save doesn't hide the proposal.
          or(
            isNull(calendarProposals.channelId),
            isNotNull(calendarProposals.messageId),
            sql`exists (select 1 from ${messages} where ${messages.channelId} = ${calendarProposals.channelId} and ${messages.clientId} = 'calendar-proposal:' || ${calendarProposals.id})`,
          ),
          gte(calendarProposals.end, from),
          lt(calendarProposals.start, to),
          // A proposal whose times have all passed no longer counts: it doesn't show week after week.
          gte(calendarProposals.end, deps.now()),
        ),
      )
      .then((rows) => {
        // The span covers every option; each option is read on its own: one of them in the range, and one that
        // can still be picked (a time that already began can't).
        const now = deps.now().getTime();
        return rows.filter((row) => {
          const options = optionsOf(row);
          return (
            options.some((o) => Date.parse(o.end) > from.getTime() && Date.parse(o.start) < to.getTime()) &&
            options.some((o) => Date.parse(o.start) >= now)
          );
        });
      });
    const body: CalendarRange = {
      events,
      routines,
      eventRoutines,
      dueItems: await dueSlots(deps, me, q.from.slice(0, 10), q.to.slice(0, 10)),
      sessions: await sessionSlots(deps, me, from, to),
      busy: (await busyOf(deps.db, me.workspaceId, [me.userId], from, to, OUTSIDE_BUSY_PER_PERSON)).map(
        (b) => ({
          start: b.start.toISOString(),
          end: b.end.toISOString(),
        }),
      ),
      proposals: proposals.filter((p) => isPersonIn(p.participants, me.userId)).map(toProposal),
    };
    return c.json(body, 200, { "cache-control": "private, no-store" });
  });

  app.get(`${WORKSPACE}/calendar/events/:eventId/changes`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await eventFor(deps.db, me, param(c, "eventId"));
    return c.json({ changes: await changesOf(deps.db, row, me) });
  });

  app.post(`${WORKSPACE}/calendar/events`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(c, createEventBody);
    const timezone = input.timezone ?? (await defaultTimezone(deps, me));
    if (!isTimezone(timezone)) throw new HttpError(400, "rule.timezone", "Unknown time zone");
    const start = new Date(input.start);
    const end = new Date(input.end);
    checkTimes(start, end);
    checkAllDay(input.allDay ?? false, start, end, timezone);
    checkSeriesRule(input.rule, timezone);
    await checkParticipants(deps, me.workspaceId, input.participants ?? []);
    const at = deps.now();
    const row = await deps.db.transaction(async (tx) => {
      const [made] = await tx
        .insert(calendarEntries)
        .values({
          id: newId("evt"),
          workspaceId: me.workspaceId,
          title: input.title,
          start,
          end,
          allDay: input.allDay ?? false,
          timezone,
          rule: input.rule ? { ...input.rule, timezone: input.rule.timezone || timezone } : null,
          participants: input.participants ?? [],
          createdBy: { type: "person", id: me.userId },
          location: input.location ?? null,
          description: input.description ?? null,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      if (!made) throw new Error("event insert returned nothing");
      await recordChanges({ ...deps, db: tx }, personRef(me), [
        { kind: "created", before: null, after: made },
      ]);
      return made;
    });
    publishEvent(deps, row);
    return c.json(toEvent(row), 201);
  });

  app.patch(`${WORKSPACE}/calendar/events/:eventId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const visible = await eventFor(deps.db, me, param(c, "eventId"));
    requireEditor(visible, me);
    const { saved, reply } = await editEvent(deps, me, visible, await readJson(c, updateEventBody));
    for (const row of saved) publishEvent(deps, row);
    return c.json(toEvent(reply));
  });

  app.delete(`${WORKSPACE}/calendar/events/:eventId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const visible = await eventFor(deps.db, me, param(c, "eventId"));
    requireEditor(visible, me);
    const removed = await deleteEvent(deps, me, visible, readQuery(c, z.object(scopeFields)));
    publishDeleted(deps, removed.row, removed.scope, removed.occurrence, removed.gone);
    return c.body(null, 204);
  });

  // A proposal: a participant or whoever reads the card's conversation sees it; a participant (or an admin who
  // reads it) decides.
  app.get(`${WORKSPACE}/calendar/proposals/:proposalId`, async (c) => {
    const me = requireMember(c);
    const row = await proposalFor(c.get("deps"), me, param(c, "proposalId"), "read");
    return c.json(toProposal(row));
  });

  // Picking one of the times: it becomes the event. Two clicks at once, one wins.
  app.post(`${WORKSPACE}/calendar/proposals/:proposalId/confirm`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const proposal = await proposalFor(deps, me, param(c, "proposalId"), "decide");
    const { option } = await readJson(
      c,
      z.object({ option: z.number().int().min(0).max(2).default(0) }).strict(),
    );
    const slot = optionsOf(proposal)[option];
    if (!slot) throw new HttpError(400, "calendar.proposal_option", "That time isn't one of the options");
    const at = deps.now();
    if (new Date(slot.start) < at)
      throw new HttpError(400, "calendar.past", "That time already passed: pick another one");
    const timezone = await defaultTimezone(deps, me);
    // Claiming the proposal and creating its event are one transaction: two confirmations at once make one event.
    const { event, claimed } = await deps.db.transaction(async (tx) => {
      const id = newId("evt");
      const [claimed] = await tx
        .update(calendarProposals)
        .set({ status: "confirmed", eventId: id, chosen: option, decidedBy: me.userId })
        .where(and(eq(calendarProposals.id, proposal.id), eq(calendarProposals.status, "pending")))
        .returning();
      if (!claimed) throw proposalClosed();
      // The time may have begun while the claim waited for its lock: the claim goes back.
      if (new Date(slot.start) < deps.now())
        throw new HttpError(400, "calendar.past", "That time already passed: pick another one");
      const [row] = await tx
        .insert(calendarEntries)
        .values({
          id,
          workspaceId: me.workspaceId,
          title: claimed.title,
          start: new Date(slot.start),
          end: new Date(slot.end),
          timezone,
          participants: claimed.participants,
          createdBy: { type: "agent", id: claimed.agentId },
          description: claimed.note,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      if (!row) throw new Error("event insert returned nothing");
      // Who changed it: the agent proposed, the person confirmed.
      await recordChanges({ ...deps, db: tx }, { type: "agent", id: claimed.agentId }, [
        { kind: "created", before: null, after: row },
      ]);
      return { event: row, claimed };
    });
    publishEvent(deps, event);
    publishProposal(deps, claimed);
    return c.json(toEvent(event), 201);
  });

  app.post(`${WORKSPACE}/calendar/proposals/:proposalId/dismiss`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const proposal = await proposalFor(deps, me, param(c, "proposalId"), "decide");
    // Only one that still waits: dismissing a confirmed one doesn't undo the event or change its state.
    const [dismissed] = await deps.db
      .update(calendarProposals)
      .set({ status: "dismissed", decidedBy: me.userId })
      .where(and(eq(calendarProposals.id, proposal.id), eq(calendarProposals.status, "pending")))
      .returning();
    if (!dismissed) throw proposalClosed();
    publishProposal(deps, dismissed);
    return c.body(null, 204);
  });

  // ---- the person's ICS feed ----

  app.get(`${WORKSPACE}/calendar/feed`, async (c) => {
    const me = requireMember(c);
    return c.json(await feedOf(c.get("deps"), me));
  });

  app.post(`${WORKSPACE}/calendar/feed`, async (c) => {
    const me = requireMember(c);
    c.header("cache-control", "no-store");
    return c.json(await createFeed(c.get("deps"), me), 201);
  });

  app.delete(`${WORKSPACE}/calendar/feed`, async (c) => {
    const me = requireMember(c);
    await revokeFeed(c.get("deps"), me);
    return c.body(null, 204);
  });

  // Public: whoever has the token reads the feed (that is how Apple, Google and Outlook subscribe).
  app.get(`${FEED_PATH}/:token`, async (c) => {
    const token = param(c, "token").replace(/\.ics$/, "");
    const ics = await feedIcs(c.get("deps"), token);
    if (ics === null) throw notFound("Feed not found");
    c.header("content-type", "text/calendar; charset=utf-8");
    c.header("cache-control", "no-store");
    c.header("x-robots-tag", "noindex");
    return c.body(ics);
  });

  // ---- outside calendars, busy only ----

  app.get(`${WORKSPACE}/calendar/outside-calendars`, async (c) => {
    const me = requireMember(c);
    return c.json({ calendars: await outsideCalendarsOf(c.get("deps"), me) });
  });

  app.post(`${WORKSPACE}/calendar/outside-calendars`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(80),
          url: z.string().trim().min(1).max(2000),
          kind: z.enum(["ics", "caldav"]).optional(),
          username: z.string().max(320).optional(),
          password: z.string().max(500).optional(),
        })
        .strict()
        .superRefine((val, ctx) => {
          const hasCreds = val.username !== undefined || val.password !== undefined;
          if (hasCreds && val.kind !== "caldav") {
            ctx.addIssue({
              code: "custom",
              path: ["kind"],
              message: "Credentials are only supported for CalDAV calendars",
            });
          }
          if (val.password !== undefined && !val.username) {
            ctx.addIssue({
              code: "custom",
              path: ["username"],
              message: "Username is required when password is provided",
            });
          }
          if (val.username !== undefined && (val.username.includes(":") || /[\r\n\0]/.test(val.username))) {
            ctx.addIssue({
              code: "custom",
              path: ["username"],
              message: "Invalid username",
            });
          }
          if (val.password !== undefined && /[\r\n\0]/.test(val.password)) {
            ctx.addIssue({
              code: "custom",
              path: ["password"],
              message: "Invalid password",
            });
          }
        }),
    );
    return c.json(await addOutsideCalendar(c.get("deps"), me, input), 201);
  });

  app.post(`${WORKSPACE}/calendar/outside-calendars/:calendarId/refresh`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    return c.json(
      await refreshOutsideCalendar(deps, await outsideCalendarOf(deps, me, param(c, "calendarId"))),
    );
  });

  app.delete(`${WORKSPACE}/calendar/outside-calendars/:calendarId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await outsideCalendarOf(deps, me, param(c, "calendarId"));
    await deps.db.delete(outsideCalendars).where(eq(outsideCalendars.id, row.id));
    return c.body(null, 204);
  });

  // ---- Google Calendar both ways ----

  app.get(`${WORKSPACE}/calendar/google`, async (c) => {
    const me = requireMember(c);
    return c.json(await googleStatus(c.get("deps"), me));
  });

  app.post(`${WORKSPACE}/calendar/google/connect`, async (c) => {
    const me = requireMember(c);
    c.header("cache-control", "no-store");
    return c.json({ url: googleConnectUrl(c.get("deps"), me) });
  });

  app.post(`${WORKSPACE}/calendar/google/sync`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const [conn] = await deps.db
      .select({ id: googleCalendarConnections.id })
      .from(googleCalendarConnections)
      .where(
        and(
          eq(googleCalendarConnections.workspaceId, me.workspaceId),
          eq(googleCalendarConnections.userId, me.userId),
        ),
      );
    if (!conn) throw notFound("Google Calendar is not connected");
    await syncGoogle(deps, conn.id);
    return c.json(await googleStatus(deps, me));
  });

  app.delete(`${WORKSPACE}/calendar/google`, async (c) => {
    const me = requireMember(c);
    await googleDisconnect(c.get("deps"), me);
    return c.body(null, 204);
  });

  // Back from the consent screen: a top-level navigation, with the session cookie.
  app.get(GOOGLE_CALLBACK_PATH, async (c) => {
    const deps = c.get("deps");
    const back = await googleCallback(deps, c.get("user")?.id ?? null, {
      code: c.req.query("code"),
      state: c.req.query("state"),
      error: c.req.query("error"),
    });
    return new Response(null, {
      status: 302,
      headers: { location: `${deps.config.publicUrl}${back}`, "cache-control": "no-store" },
    });
  });

  // Google's notice: no body; the channel and its token come in the headers.
  app.post(GOOGLE_HOOK_PATH, async (c) => {
    const ok = await googleHook(c.get("deps"), {
      channelId: c.req.header("x-goog-channel-id") ?? null,
      token: c.req.header("x-goog-channel-token") ?? null,
      state: c.req.header("x-goog-resource-state") ?? null,
    });
    return ok ? c.body(null, 204) : c.body(null, 404);
  });
}

const proposalClosed = () =>
  new HttpError(409, "calendar.proposal_closed", "This proposal was already answered");

/** The pending proposals changed: the calendar of whoever takes part asks again. */
export function publishProposals(deps: AppDeps, workspaceId: string, participants: ActorRef[]) {
  for (const p of participants)
    if (p.type === "person") deps.hub.toUser(workspaceId, p.id, { type: "calendar_proposal.list_updated" });
}

/**
 * A proposal was decided: its participants hear it, and the card in its conversation asks again (each reader through
 * what they may see).
 */
function publishProposal(deps: AppDeps, row: ProposalRow) {
  publishProposals(deps, row.workspaceId, row.participants);
  if (row.channelId)
    deps.hub.toChannel(row.channelId, { type: "calendar_proposal.updated", proposalId: row.id });
}

/**
 * `read`: a participant or whoever reads the card's conversation (an admin, for a proposal without one). `decide`: a
 * participant or such an admin, and only while it waits. Anyone else gets 404.
 */
async function proposalFor(deps: AppDeps, me: WorkspaceMember, id: string, mode: "read" | "decide") {
  const [row] = await deps.db
    .select()
    .from(calendarProposals)
    .where(and(eq(calendarProposals.id, id), eq(calendarProposals.workspaceId, me.workspaceId)));
  if (!row) throw notFound("Proposal not found");
  const participant = isPersonIn(row.participants, me.userId);
  const admin = can(me.role, "configure");
  // Configuring the workspace doesn't open a private conversation: with a card, an admin needs to read it.
  const readsCard = row.channelId
    ? await canReadChannel(deps.db, {
        workspaceId: me.workspaceId,
        userId: me.userId,
        channelId: row.channelId,
      })
    : admin;
  if (!participant && !readsCard) throw notFound("Proposal not found");
  if (mode === "read") return row;
  if (!participant && !admin) throw forbidden("Only a participant decides");
  if (row.status !== "pending") throw proposalClosed();
  return row;
}
