import { describe, expect, test } from "bun:test";

// Local days are read in UTC here, wherever the tests run.
process.env.TZ = "UTC";

import type { CalendarEvent, CalendarRange, CalendarRoutineRun, RecurrenceRule } from "@vanr/contract";
import { browserTimezone, dayKey, weekDays } from "../time.ts";
import {
  agentOf,
  dayParts,
  draggable,
  type Entry,
  hoursOf,
  monthCells,
  movedTo,
  nextStarts,
  rangeOf,
  stepOf,
} from "./layout.ts";

const event = (over: Partial<CalendarEvent>): CalendarEvent => ({
  id: `evt_${over.title ?? "x"}`,
  allDay: false,
  createdBy: { type: "person", id: "usr_ana" },
  description: null,
  end: "",
  endDate: null,
  instanceStart: null,
  location: null,
  participants: [],
  recurrence: null,
  rule: null,
  seriesId: null,
  start: "",
  startDate: null,
  timezone: "UTC",
  title: "",
  ...over,
});
const run = (over: Partial<CalendarRoutineRun>): CalendarRoutineRun => ({
  agentId: "agt_scout",
  at: "",
  canSkip: true,
  estimate: { calls: null, recent: null, upToUsd: null },
  name: "Digest",
  routineId: "rtn_digest",
  target: { kind: "dm" },
  ...over,
});
const range = (over: Partial<CalendarRange>): CalendarRange => ({
  busy: [],
  dueItems: [],
  eventRoutines: [],
  events: [],
  proposals: [],
  routines: [],
  sessions: [],
  ...over,
});
const week = weekDays(new Date(2026, 10, 9));
const label = (entry: Entry) => {
  switch (entry.kind) {
    case "event":
      return entry.event.title;
    case "run":
      return `run ${entry.run.name}`;
    case "session":
      return `session #${entry.session.number}`;
    case "due":
      return `due #${entry.due.number}`;
    case "busy":
      return "busy";
  }
};
const on = (map: Map<string, Entry[]>, day: Date | undefined) =>
  (map.get(dayKey(day ?? new Date(0))) ?? []).map(label);

describe("what a day holds", () => {
  test("a year-long all-day event shows on every day of the week", () => {
    const map = dayParts(
      range({
        events: [
          event({ title: "Fiscal year", allDay: true, startDate: "2026-01-01", endDate: "2026-12-31" }),
        ],
      }),
      week,
    );
    for (const day of week) expect(on(map, day)).toEqual(["Fiscal year"]);
  });

  test("an event across midnight shows on both days, and not on the day its end touches", () => {
    const map = dayParts(
      range({
        events: [
          event({
            title: "Night run",
            start: new Date(2026, 10, 8, 23).toISOString(),
            end: new Date(2026, 10, 9, 1).toISOString(),
          }),
          event({
            title: "Late shift",
            start: new Date(2026, 10, 9, 22).toISOString(),
            end: new Date(2026, 10, 10, 0).toISOString(),
          }),
        ],
      }),
      week,
    );
    expect(on(map, week[0])).toEqual(["Night run", "Late shift"]);
    expect(on(map, week[1])).toEqual([]);
  });

  test("one list a day, by the hour; the agent's runs, sessions, delegated issues and events say it does them", () => {
    const at = (h: number) => new Date(2026, 10, 10, h).toISOString();
    const r = range({
      events: [
        event({ title: "Standup", start: at(9), end: at(10) }),
        event({
          title: "Supplier call",
          start: at(15),
          end: at(16),
          createdBy: { type: "agent", id: "agt_scout" },
        }),
      ],
      busy: [{ start: at(11), end: at(12) }],
      routines: [run({ at: at(8) })],
      sessions: [
        {
          sessionId: "ses_1",
          issueId: "iss_1",
          number: 4,
          title: "Proofs",
          agentId: "agt_scout",
          state: "active",
          at: at(13),
        },
      ],
      dueItems: [
        { issueId: "iss_2", number: 7, title: "Mine", date: "2026-11-10", assignee: null, delegate: null },
        {
          issueId: "iss_3",
          number: 8,
          title: "Scout's",
          date: "2026-11-10",
          assignee: { type: "person", id: "usr_ana" },
          delegate: { type: "agent", id: "agt_scout" },
        },
      ],
    });
    const day = dayParts(r, week).get(dayKey(week[1] ?? new Date(0))) ?? [];
    expect(day.map(label)).toEqual([
      "due #7",
      "due #8",
      "run Digest",
      "Standup",
      "busy",
      "session #4",
      "Supplier call",
    ]);
    expect(day.map(agentOf)).toEqual([null, "agt_scout", "agt_scout", null, null, "agt_scout", "agt_scout"]);
  });

  test("a due item with startDate..date spans every visible day and clips cleanly at window edges", () => {
    const map = dayParts(
      range({
        dueItems: [
          {
            issueId: "iss_inside",
            number: 11,
            title: "Press proof",
            startDate: "2026-11-10",
            date: "2026-11-12",
            assignee: null,
            delegate: null,
          },
          {
            issueId: "iss_left",
            number: 12,
            title: "Paper delivery",
            startDate: "2026-11-05",
            date: "2026-11-10",
            assignee: null,
            delegate: null,
          },
          {
            issueId: "iss_right",
            number: 13,
            title: "Binding run",
            startDate: "2026-11-14",
            date: "2026-11-20",
            assignee: null,
            delegate: null,
          },
          {
            issueId: "iss_same",
            number: 14,
            title: "One day",
            startDate: "2026-11-13",
            date: "2026-11-13",
            assignee: null,
            delegate: null,
          },
        ],
      }),
      week,
    );

    const spansOf = (day: Date | undefined) =>
      (map.get(dayKey(day ?? new Date(0))) ?? [])
        .filter((entry): entry is Extract<Entry, { kind: "due" }> => entry.kind === "due")
        .map((entry) => [entry.due.number, entry.span ?? "single"]);

    expect(spansOf(week[0])).toEqual([[12, "middle"]]);
    expect(spansOf(week[1])).toEqual([
      [11, "start"],
      [12, "end"],
    ]);
    expect(spansOf(week[2])).toEqual([[11, "middle"]]);
    expect(spansOf(week[3])).toEqual([[11, "end"]]);
    expect(spansOf(week[4])).toEqual([[14, "single"]]);
    expect(spansOf(week[5])).toEqual([[13, "start"]]);
    expect(spansOf(week[6])).toEqual([[13, "middle"]]);
  });
});

describe("views and moves", () => {
  test("the month shows six weeks from the Monday before the first; a step goes to the next month", () => {
    const cells = monthCells(new Date(2026, 10, 18));
    expect([cells.length, dayKey(cells[0] ?? new Date(0)), dayKey(cells[41] ?? new Date(0))]).toEqual([
      42,
      "2026-10-26",
      "2026-12-06",
    ]);
    expect(dayKey(stepOf("month", new Date(2026, 10, 18), 1))).toBe("2026-12-01");
    const agenda = rangeOf("agenda", new Date(2026, 10, 18, 15));
    expect([dayKey(agenda.from), agenda.days.length]).toEqual(["2026-11-18", 14]);
    expect(dayKey(rangeOf("week", new Date(2026, 10, 18)).from)).toBe("2026-11-16");
  });

  test("a dragged event keeps its time of day and its length on the day it lands", () => {
    const moved = movedTo(
      { start: new Date(2026, 10, 10, 14, 30).toISOString(), end: new Date(2026, 10, 10, 16).toISOString() },
      new Date(2026, 10, 13),
    );
    expect(moved).toEqual({
      start: new Date(2026, 10, 13, 14, 30).toISOString(),
      end: new Date(2026, 10, 13, 16).toISOString(),
    });
    expect(draggable(event({ title: "One" }))).toBe(true);
    expect(draggable(event({ title: "All", allDay: true }))).toBe(false);
    expect(draggable(event({ title: "Series", rule: { freq: "daily", timezone: "UTC" } }))).toBe(false);
  });

  test("a day by the hour: one day long, steps a day, and drops start on the hour", () => {
    const friday = new Date(2026, 10, 13, 15, 40);
    const { from, to, days } = rangeOf("day", friday);
    expect([dayKey(from), dayKey(to), days.length]).toEqual(["2026-11-13", "2026-11-14", 1]);
    expect(dayKey(stepOf("day", friday, 1))).toBe("2026-11-14");
    expect(dayKey(stepOf("day", friday, -1))).toBe("2026-11-12");
    const span = {
      start: new Date(2026, 10, 13, 14, 30).toISOString(),
      end: new Date(2026, 10, 13, 16).toISOString(),
    };
    expect(movedTo(span, friday, 9)).toEqual({
      start: new Date(2026, 10, 13, 9).toISOString(),
      end: new Date(2026, 10, 13, 10, 30).toISOString(),
    });
    const day = range({
      events: [
        event({ title: "Late", start: span.start, end: span.end }),
        event({
          title: "Off",
          allDay: true,
          startDate: "2026-11-13",
          start: from.toISOString(),
          end: to.toISOString(),
        }),
        event({
          title: "Overnight",
          start: new Date(2026, 10, 12, 22).toISOString(),
          end: new Date(2026, 10, 13, 2).toISOString(),
        }),
      ],
    });
    const { whole, hours } = hoursOf(dayParts(day, days).get("2026-11-13") ?? []);
    const titles = (entries: Entry[] | undefined) =>
      (entries ?? []).map((entry) => (entry.kind === "event" ? entry.event.title : entry.kind));
    expect(titles(whole)).toEqual(["Off"]);
    expect(titles(hours.get(14))).toEqual(["Late"]);
    // An event from the night before sits at midnight.
    expect(titles(hours.get(0))).toEqual(["Overnight"]);
  });

  test("the next dates of a repeating event, before it is saved", () => {
    const friday = new Date(2026, 10, 13, 10);
    const timezone = browserTimezone();
    const next = (rule: Omit<RecurrenceRule, "timezone">) =>
      nextStarts({ ...rule, timezone }, friday).map(dayKey);
    expect(next({ freq: "daily" })).toEqual(["2026-11-13", "2026-11-14", "2026-11-15"]);
    expect(next({ freq: "weekly", weekdays: ["MO", "TU", "WE", "TH", "FR"] })).toEqual([
      "2026-11-13",
      "2026-11-16",
      "2026-11-17",
    ]);
    expect(next({ freq: "weekly", weekdays: ["FR"] })).toEqual(["2026-11-13", "2026-11-20", "2026-11-27"]);
    // "Every other Monday" counts weeks from the start's week, as the saved series will: not the 16th.
    expect(next({ freq: "weekly", interval: 2, weekdays: ["MO"] })).toEqual([
      "2026-11-23",
      "2026-12-07",
      "2026-12-21",
    ]);
  });
});
