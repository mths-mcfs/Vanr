// What each day of the calendar holds, split in two: what people have (events, busy time from their other
// calendars, due issues nobody delegated) and what the agents will do (routine runs, open sessions, the due
// issues an agent carries, the events an agent made). The views, the month's cells, where a dragged event lands
// and the next dates of a repeating event are worked out here, without a screen.
import type {
  ActorRef,
  CalendarEvent,
  CalendarRange,
  CalendarRoutineRun,
  RecurrenceRule,
} from "@vanr/contract";
import { occurrences } from "@vanr/engine/recurrence";
import { addDays, dayKey, startOfDay, startOfWeek } from "../time.ts";

export const VIEWS = ["day", "week", "month", "agenda"] as const;
export type View = (typeof VIEWS)[number];

/** Whose things show: everything, only people's, or only what the agents will do. */
export const WHO = ["all", "people", "agents"] as const;
export type Who = (typeof WHO)[number];

/** How many days the agenda lists from the day it starts. */
export const AGENDA_DAYS = 14;

type Due = CalendarRange["dueItems"][number];
type Session = CalendarRange["sessions"][number];

export type Entry =
  | { kind: "event"; key: string; at: number; allDay: boolean; event: CalendarEvent }
  | { kind: "busy"; key: string; at: number; end: number }
  | { kind: "due"; key: string; due: Due }
  | { kind: "run"; key: string; at: number; run: CalendarRoutineRun }
  | { kind: "session"; key: string; at: number; session: Session };

export interface Day {
  people: Entry[];
  agents: Entry[];
}

const agentMade = (event: CalendarEvent) => event.createdBy.type === "agent";

/** An entry belongs to the agents when an agent does it or made it. */
export function isAgents(entry: Entry): boolean {
  switch (entry.kind) {
    case "run":
    case "session":
      return true;
    case "due":
      return entry.due.delegate !== null;
    case "event":
      return agentMade(entry.event);
    case "busy":
      return false;
  }
}

/** Who does an agents' entry: the agent that runs it, carries it or made it. */
export function doerOf(entry: Entry): ActorRef | null {
  switch (entry.kind) {
    case "run":
      return entry.run.agentId === null ? null : { type: "agent", id: entry.run.agentId };
    case "session":
      return { type: "agent", id: entry.session.agentId };
    case "due":
      return entry.due.delegate;
    case "event":
      return agentMade(entry.event) ? entry.event.createdBy : null;
    case "busy":
      return null;
  }
}

export interface Lane {
  key: string;
  doer: ActorRef | null;
  entries: Entry[];
}

/** The agents' part, one lane per agent in the order each first comes in the day; each lane keeps the day's order. */
export function lanesOf(entries: Entry[]): Lane[] {
  const lanes = new Map<string, Lane>();
  for (const entry of entries) {
    const doer = doerOf(entry);
    const key = doer === null ? "" : `${doer.type}:${doer.id}`;
    const lane = lanes.get(key) ?? { key, doer, entries: [] };
    lane.entries.push(entry);
    lanes.set(key, lane);
  }
  return [...lanes.values()];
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
 * starts (one that began the day before sits at midnight). People's things come before the agents' in each hour.
 */
export function hoursOf(day: Day): { whole: Entry[]; hours: Map<number, Entry[]> } {
  const whole: Entry[] = [];
  const hours = new Map<number, Entry[]>();
  for (const entry of [...day.people, ...day.agents]) {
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

/** What each local day holds, people's part and the agents' part, each all-day first and then by the hour. */
export function dayParts(range: CalendarRange, days: Date[], who: Who = "all"): Map<string, Day> {
  const out = new Map(days.map((day) => [dayKey(day), { people: [] as Entry[], agents: [] as Entry[] }]));
  const put = (day: string, entry: Entry) => {
    const agents = isAgents(entry);
    if ((who === "people" && agents) || (who === "agents" && !agents)) return;
    const slot = out.get(day);
    if (slot) (agents ? slot.agents : slot.people).push(entry);
  };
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
  for (const due of range.dueItems) put(due.date, { kind: "due", key: `due:${due.issueId}`, due });
  for (const day of out.values()) {
    day.people.sort(order);
    day.agents.sort(order);
  }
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
