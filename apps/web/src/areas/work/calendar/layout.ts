import type { CalendarEvent, CalendarRange, CalendarRoutineRun, RecurrenceRule } from "@vanr/contract";
import { occurrences } from "@vanr/engine/recurrence";
import { addDays, dayKey, startOfDay, startOfWeek } from "../time.ts";

export const VIEWS = ["day", "week", "month", "agenda"] as const;
export type View = (typeof VIEWS)[number];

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

export type Day = Entry[];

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

export function stepOf(view: View, anchor: Date, by: -1 | 1): Date {
  if (view === "month") return new Date(anchor.getFullYear(), anchor.getMonth() + by, 1);
  return addDays(anchor, by * (view === "day" ? 1 : view === "week" ? 7 : AGENDA_DAYS));
}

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

export function monthCells(anchor: Date): Date[] {
  const first = startOfWeek(new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

export function dayParts(range: CalendarRange, days: Date[]): Map<string, Day> {
  const out = new Map(days.map((day) => [dayKey(day), [] as Entry[]]));
  const put = (day: string, entry: Entry) => out.get(day)?.push(entry);
  const keys = days.map(dayKey);
  const touched = (start: number, end: number) =>
    days.filter((day) => start < addDays(day, 1).getTime() && Math.max(end, start + 1) > day.getTime());
  for (const event of range.events) {
    const key = `event:${event.id}:${event.start}`;
    if (event.allDay && event.startDate !== null) {
      // Walk only visible days regardless of event span.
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

function order(a: Entry, b: Entry): number {
  const rank = (entry: Entry) => (entry.kind === "event" && entry.allDay ? 0 : entry.kind === "due" ? 1 : 2);
  const at = (entry: Entry) => ("at" in entry ? entry.at : 0);
  return rank(a) - rank(b) || at(a) - at(b);
}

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

export function draggable(event: CalendarEvent): boolean {
  return !event.allDay && event.rule === null;
}

export function nextStarts(rule: RecurrenceRule, start: Date, count = 3): Date[] {
  const { times: _times, ...rest } = rule;
  return occurrences({ ...rest, start: start.toISOString() }, { from: start, limit: count });
}
