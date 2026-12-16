// What each day of the calendar holds: events, busy time from the person's other calendars, issues due, routine
// runs and the agent's open sessions, in one list per day. Who does an entry (the Principal Agent, a sector's
// process) is told by its marker, not by a lane of its own. The views, the month's cells, where a dragged event
// lands and the next dates of a repeating event are worked out here, without a screen.
import type { CalendarEvent, CalendarRange, CalendarRoutineRun, RecurrenceRule } from "@vanr/contract";
import { occurrences } from "@vanr/engine/recurrence";
import { addDays, dayKey, startOfDay, startOfWeek } from "../time.ts";

export const VIEWS = ["day", "week", "month", "agenda"] as const;
export type View = (typeof VIEWS)[number];

/** How many days the agenda lists from the day it starts. */
export const AGENDA_DAYS = 14;

type Due = CalendarRange["dueItems"][number];
type Session = CalendarRange["sessions"][number];

export type DueSpanPosition = "start" | "middle" | "end";

export type Entry =
  | { kind: "event"; key: string; at: number; allDay: boolean; event: CalendarEvent }
  | { kind: "busy"; key: string; at: number; end: number }
  | { kind: "due"; key: string; due: Due; span?: DueSpanPosition }
  | { kind: "run"; key: string; at: number; run: CalendarRoutineRun }
  | { kind: "session"; key: string; at: number; session: Session };

/** What a day holds: all-day events first, then the issues due, then the rest by the hour. */
export type Day = Entry[];

/** The agent that does an entry: runs it, carries it or made it. None for people's things and sectors' runs. */
export function agentOf(entry: Entry): string | null {
  switch (entry.kind) {
    case "run":
      return entry.run.agentId;
    case "session":
      return entry.session.agentId;
    case "due":
      return entry.due.delegate?.type === "agent" ? entry.due.delegate.id : null;
    case "event":
      return entry.event.createdBy.type === "agent" ? entry.event.createdBy.id : null;
    case "busy":
      return null;
  }
}

/** The first and the last instant (exclusive) a view shows around `anchor`. */
export function rangeOf(view: View, anchor: Date): { from: Date; to: Date; days: Date[] } {
  if (view === "month") {
    const days = monthCells(anchor);
    const first = days[0] ?? startOfWeek(anchor);
    return { from: first, to: addDays(first, days.length), days };
  }
  const from = view === "week" ? startOfWeek(anchor) : startOfDay(anchor);
  const count = view === "day" ? 1 : view === "week" ? 7 : AGENDA_DAYS;
  const days = Array.from({ length: count }, (_, i) => addDays(from, i));
  return { from, to: addDays(from, count), days };
}

/** The anchor a step back or forward lands on: a day, a week, a month or the agenda's span. */
export function stepOf(view: View, anchor: Date, by: -1 | 1): Date {
  if (view === "month") return new Date(anchor.getFullYear(), anchor.getMonth() + by, 1);
  return addDays(anchor, by * (view === "day" ? 1 : view === "week" ? 7 : AGENDA_DAYS));
}

/**
 * A day by the hour: whole-day events and due issues apart, the rest under the local hour its part of the day
 * starts (one that began the day before sits at midnight), each hour in the day's order.
 */
export function hoursOf(day: Day): { whole: Entry[]; hours: Map<number, Entry[]> } {
  const whole: Entry[] = [];
  const hours = new Map<number, Entry[]>();
  for (const entry of day) {
    if (entry.kind === "due" || (entry.kind === "event" && entry.allDay)) {
      whole.push(entry);
      continue;
    }
    const hour = new Date(entry.at).getHours();
    hours.set(hour, [...(hours.get(hour) ?? []), entry]);
  }
  return { whole, hours };
}

/** The month's 42 cells: six weeks from the Monday of the week the first day falls in. */
export function monthCells(anchor: Date): Date[] {
  const first = startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

/** What each local day holds, all-day first and then by the hour. */
export function dayParts(range: CalendarRange, days: Date[]): Map<string, Day> {
  const out = new Map(days.map((day) => [dayKey(day), [] as Entry[]]));
  const put = (day: string, entry: Entry) => out.get(day)?.push(entry);
  const keys = days.map(dayKey);
  /** Every shown day [start, end) touches; an end on midnight doesn't reach the next day. */
  const touched = (start: number, end: number) =>
    days.filter((day) => start < addDays(day, 1).getTime() && Math.max(end, start + 1) > day.getTime());
  for (const event of range.events) {
    const key = `event:${event.id}:${event.start}`;
    if (event.allDay && event.startDate !== null) {
      // Only the shown days are walked, however long the event: a year-long one still shows this week.
      const last = event.endDate ?? event.startDate;
      for (const day of keys)
        if (day >= event.startDate && day <= last)
          put(day, { kind: "event", key, at: 0, allDay: true, event });
    } else {
      const start = Date.parse(event.start);
      for (const day of touched(start, Date.parse(event.end)))
        put(dayKey(day), {
          kind: "event",
          key,
          at: Math.max(start, day.getTime()),
          allDay: false,
          event,
        });
    }
  }
  for (const busy of range.busy) {
    const start = Date.parse(busy.start);
    const end = Date.parse(busy.end);
    for (const day of touched(start, end))
      put(dayKey(day), { kind: "busy", key: `busy:${busy.start}`, at: Math.max(start, day.getTime()), end });
  }
  for (const run of range.routines) {
    const at = new Date(run.at);
    put(dayKey(at), { kind: "run", key: `run:${run.routineId}:${run.at}`, at: at.getTime(), run });
  }
  for (const session of range.sessions) {
    const at = new Date(session.at);
    put(dayKey(at), { kind: "session", key: `session:${session.sessionId}`, at: at.getTime(), session });
  }
  for (const due of range.dueItems) {
    const dueDay = due.date.slice(0, 10);
    const startDay = due.startDate ? due.startDate.slice(0, 10) : null;
    if (startDay !== null && startDay < dueDay) {
      // Only the shown days are walked, however long the span: a multi-week task still shows in this window.
      for (const day of keys) {
        if (day >= startDay && day <= dueDay) {
          const span: DueSpanPosition = day === startDay ? "start" : day === dueDay ? "end" : "middle";
          put(day, { kind: "due", key: `due:${due.issueId}`, due, span });
        }
      }
    } else {
      put(dueDay, { kind: "due", key: `due:${due.issueId}`, due });
    }
  }
  for (const day of out.values()) day.sort(order);
  return out;
}

/** All-day events, then the issues due, then the rest by the hour. */
function order(a: Entry, b: Entry): number {
  const rank = (entry: Entry) => (entry.kind === "event" && entry.allDay ? 0 : entry.kind === "due" ? 1 : 2);
  const at = (entry: Entry) => ("at" in entry ? entry.at : 0);
  return rank(a) - rank(b) || at(a) - at(b);
}

/**
 * The same occurrence on another day with the same length: at the same local time (a drag to a day), or on the
 * hour it was dropped on (a drag in the day's hours).
 */
export function movedTo(
  event: Pick<CalendarEvent, "start" | "end">,
  day: Date,
  hour?: number,
): { start: string; end: string } {
  const start = new Date(event.start);
  const to = new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    hour ?? start.getHours(),
    hour === undefined ? start.getMinutes() : 0,
  );
  const length = Date.parse(event.end) - start.getTime();
  return { start: to.toISOString(), end: new Date(to.getTime() + length).toISOString() };
}

/** Whether a drag may move this occurrence: a timed one, not a whole day, and not part of a series. */
export function draggable(event: CalendarEvent): boolean {
  return !event.allDay && event.rule === null;
}

/**
 * The first starts of a series that begins at `start`, to show before it is saved. The time of day is the
 * start's: an event's rule takes it from the event, never from the words.
 */
export function nextStarts(rule: RecurrenceRule, start: Date, count = 3): Date[] {
  const { times: _times, ...rest } = rule;
  return occurrences({ ...rest, start: start.toISOString() }, { from: start, limit: count });
}
