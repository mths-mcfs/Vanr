import { describe, expect, test } from "bun:test";
import {
  busyFromIcs,
  ICS_EXPAND_STEPS,
  IcsIncompleteError,
  icsText,
  mergeIntervals,
  readBusyFromIcs,
  ruleFromRrule,
  toIcs,
} from "./ics";
import { RecurrenceBudgetError } from "./recurrence";

const cal = (...events: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...events.flatMap((e) => ["BEGIN:VEVENT", e, "END:VEVENT"]),
    "END:VCALENDAR",
  ].join("\r\n");
const range = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T00:00:00Z") };
const iso = (list: { start: Date; end: Date }[]) =>
  list.map((x) => [x.start.toISOString(), x.end.toISOString()]);

describe("incoming ICS: busy time only", () => {
  test("UTC, a zone (TZID), all day and DURATION", () => {
    const text = cal(
      "UID:a\r\nDTSTART:20261103T130000Z\r\nDTEND:20261103T140000Z\r\nSUMMARY:Secret",
      "UID:b\r\nDTSTART;TZID=America/Sao_Paulo:20261104T090000\r\nDTEND;TZID=America/Sao_Paulo:20261104T093000",
      "UID:c\r\nDTSTART;VALUE=DATE:20261105\r\nDTEND;VALUE=DATE:20261106",
      "UID:d\r\nDTSTART:20261106T100000Z\r\nDURATION:PT1H30M",
    );
    expect(iso(busyFromIcs(text, range))).toEqual([
      ["2026-11-03T13:00:00.000Z", "2026-11-03T14:00:00.000Z"],
      ["2026-11-04T12:00:00.000Z", "2026-11-04T12:30:00.000Z"],
      ["2026-11-05T00:00:00.000Z", "2026-11-06T00:00:00.000Z"],
      ["2026-11-06T10:00:00.000Z", "2026-11-06T11:30:00.000Z"],
    ]);
  });

  test("a weekly RRULE with EXDATE and an occurrence replaced by RECURRENCE-ID", () => {
    const text = cal(
      [
        "UID:s",
        "DTSTART;TZID=America/Sao_Paulo:20261102T100000",
        "DTEND;TZID=America/Sao_Paulo:20261102T110000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4",
        "EXDATE;TZID=America/Sao_Paulo:20261109T100000",
      ].join("\r\n"),
      [
        "UID:s",
        "RECURRENCE-ID;TZID=America/Sao_Paulo:20261116T100000",
        "DTSTART;TZID=America/Sao_Paulo:20261116T150000",
        "DTEND;TZID=America/Sao_Paulo:20261116T160000",
      ].join("\r\n"),
    );
    expect(iso(busyFromIcs(text, range))).toEqual([
      ["2026-11-02T13:00:00.000Z", "2026-11-02T14:00:00.000Z"],
      ["2026-11-16T18:00:00.000Z", "2026-11-16T19:00:00.000Z"],
      ["2026-11-23T13:00:00.000Z", "2026-11-23T14:00:00.000Z"],
    ]);
  });

  test("free and cancelled stay out; folded lines and VALARM don't break it", () => {
    const text = cal(
      "UID:t\r\nDTSTART:20261110T100000Z\r\nDTEND:20261110T110000Z\r\nTRANSP:TRANSPARENT",
      "UID:x\r\nDTSTART:20261111T100000Z\r\nDTEND:20261111T110000Z\r\nSTATUS:CANCELLED",
      "UID:f\r\nDTSTART:2026111\r\n 2T100000Z\r\nDTEND:20261112T110000Z\r\nBEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM",
    );
    expect(iso(busyFromIcs(text, range))).toEqual([["2026-11-12T10:00:00.000Z", "2026-11-12T11:00:00.000Z"]]);
  });

  test("an RRULE the engine can't repeat throws in strict mode and is skipped in resilient mode; garbage doesn't break it; interval cap", () => {
    expect(ruleFromRrule("FREQ=WEEKLY;BYWEEKNO=45", new Date(), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=DAILY;BYSECOND=30", new Date(), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=HOURLY;BYMINUTE=30", new Date(), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=MONTHLY;BYDAY=1MO,2TU", new Date(), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=MONTHLY;BYDAY=-1FR", new Date("2026-11-27T10:00:00Z"), "UTC")).toMatchObject({
      freq: "monthly",
      weekdays: ["FR"],
      bySetPos: [-1],
    });
    const odd = cal(
      "UID:good\r\nDTSTART:20261102T140000Z\r\nDTEND:20261102T150000Z",
      "UID:o\r\nDTSTART:20261103T090000Z\r\nDTEND:20261103T100000Z\r\nRRULE:FREQ=WEEKLY;BYWEEKNO=45",
      "UID:good2\r\nDTSTART:20261104T140000Z\r\nDTEND:20261104T150000Z",
    );
    // Strict mode (default) rejects the whole file so busy times aren't shown as free.
    expect(() => busyFromIcs(odd, range)).toThrow(IcsIncompleteError);
    expect(() => readBusyFromIcs(odd, range, { strict: true })).toThrow(IcsIncompleteError);
    // Resilient mode keeps valid events and reports the skipped one.
    const resilient = readBusyFromIcs(odd, range);
    expect(iso(resilient.intervals)).toEqual([
      ["2026-11-02T14:00:00.000Z", "2026-11-02T15:00:00.000Z"],
      ["2026-11-04T14:00:00.000Z", "2026-11-04T15:00:00.000Z"],
    ]);
    expect(resilient.skipped).toEqual([{ uid: "o", reason: "unsupported_rrule" }]);
    expect(iso(busyFromIcs(odd, range, { strict: false }))).toEqual(iso(resilient.intervals));
    expect(busyFromIcs("this is not ics\r\nBEGIN:VEVENT\r\nDTSTART:quebrado\r\nEND:VEVENT", range)).toEqual(
      [],
    );
    const daily = cal("UID:d\r\nDTSTART:20261101T090000Z\r\nDTEND:20261101T100000Z\r\nRRULE:FREQ=DAILY");
    expect(busyFromIcs(daily, range, { limit: 5 }).length).toBe(5);
  });

  test("resilient mode skips truncated series and invalid RDATE while keeping other events, and still throws on budget", () => {
    const text = cal(
      "UID:keep\r\nDTSTART:20261105T100000Z\r\nDTEND:20261105T110000Z",
      "UID:long\r\nDTSTART:20100104T090000Z\r\nDTEND:20100104T100000Z\r\nRRULE:FREQ=DAILY;COUNT=7300",
      "UID:bad-rdate\r\nDTSTART:20261102T090000Z\r\nRDATE;VALUE=PERIOD:20261105T090000Z/soon",
    );
    const res = readBusyFromIcs(text, range);
    expect(iso(res.intervals)).toEqual([["2026-11-05T10:00:00.000Z", "2026-11-05T11:00:00.000Z"]]);
    expect(res.skipped.map((s) => s.uid)).toEqual(["long", "bad-rdate"]);
    expect(res.skipped[1]?.reason).toBe("invalid_rdate");
    const endless = cal("UID:e\r\nDTSTART:20261001T090000Z\r\nRRULE:FREQ=DAILY");
    expect(() => readBusyFromIcs(endless, range, { steps: 5 })).toThrow(RecurrenceBudgetError);
  });

  test("BYHOUR, BYMINUTE, multi-positional BYDAY and DTSTART with non-zero seconds", () => {
    // BYHOUR and BYMINUTE expand into local times and skip times before DTSTART on the first day.
    const hm = cal(
      "UID:hm\r\nDTSTART:20261102T093000Z\r\nDTEND:20261102T100000Z\r\nRRULE:FREQ=DAILY;BYHOUR=9,14;BYMINUTE=15,45;COUNT=4",
    );
    expect(iso(busyFromIcs(hm, range)).map(([s]) => s)).toEqual([
      "2026-11-02T09:45:00.000Z",
      "2026-11-02T14:15:00.000Z",
      "2026-11-02T14:45:00.000Z",
      "2026-11-03T09:15:00.000Z",
    ]);
    // BYHOUR alone inherits DTSTART's minute; BYMINUTE alone inherits DTSTART's hour; invalid values stay null.
    expect(ruleFromRrule("FREQ=DAILY;BYHOUR=0,9", new Date("2026-11-02T09:20:00Z"), "UTC")).toMatchObject({
      freq: "daily",
      times: ["00:20", "09:20"],
    });
    expect(ruleFromRrule("FREQ=DAILY;BYMINUTE=0,30", new Date("2026-11-02T09:20:00Z"), "UTC")).toMatchObject({
      freq: "daily",
      times: ["09:00", "09:30"],
    });
    expect(ruleFromRrule("FREQ=DAILY;BYHOUR=24", new Date("2026-11-02T09:00:00Z"), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=DAILY;BYMINUTE=-1", new Date("2026-11-02T09:00:00Z"), "UTC")).toBeNull();
    expect(ruleFromRrule("FREQ=DAILY;BYHOUR=", new Date("2026-11-02T09:00:00Z"), "UTC")).toBeNull();
    // Multi-positional BYDAY across distinct weekdays (1MO, 2TU) and COUNT across the merged stream.
    // Nov 2026: 1st MO = Nov 2, 2nd TU = Nov 10. Dec 2026: 1st MO = Dec 7, 2nd TU = Dec 8.
    const multi = cal(
      "UID:mp\r\nDTSTART:20261102T100000Z\r\nDTEND:20261102T110000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=1MO,2TU;COUNT=3",
    );
    const wide = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2027-01-01T00:00:00Z") };
    expect(iso(busyFromIcs(multi, wide)).map(([s]) => s)).toEqual([
      "2026-11-02T10:00:00.000Z",
      "2026-11-10T10:00:00.000Z",
      "2026-12-07T10:00:00.000Z",
    ]);
    // Same-weekday multi-positional BYDAY (1MO,3MO) works in both ruleFromRrule and busyFromIcs.
    const sameWd = cal(
      "UID:sw\r\nDTSTART:20261102T100000Z\r\nDTEND:20261102T110000Z\r\nRRULE:FREQ=MONTHLY;BYDAY=1MO,3MO",
    );
    expect(iso(busyFromIcs(sameWd, range)).map(([s]) => s)).toEqual([
      "2026-11-02T10:00:00.000Z",
      "2026-11-16T10:00:00.000Z",
    ]);
    // Yearly without BYMONTH stays unsupported for positional BYDAY (single and multi-day), as do weekly/daily.
    for (const [uid, rule] of [
      ["yp", "FREQ=YEARLY;BYDAY=1MO,2TU"],
      ["ys", "FREQ=YEARLY;BYDAY=1MO"],
      ["yms", "FREQ=YEARLY;BYDAY=1MO,3MO"],
      ["ws", "FREQ=WEEKLY;BYDAY=1MO"],
      ["ds", "FREQ=DAILY;BYDAY=1MO"],
      ["bsp-pos", "FREQ=MONTHLY;BYDAY=2MO;BYSETPOS=1"],
    ] as const) {
      expect(ruleFromRrule(rule, new Date("2026-11-02T10:00:00Z"), "UTC")).toBeNull();
      const ev = cal(`UID:${uid}\r\nDTSTART:20261102T100000Z\r\nRRULE:${rule}`);
      expect(() => busyFromIcs(ev, wide)).toThrow(IcsIncompleteError);
      expect(readBusyFromIcs(ev, wide).skipped).toEqual([{ uid, reason: "unsupported_rrule" }]);
    }
    // Yearly WITH BYMONTH and positional BYDAY is accepted (Nov 2026: 1st Monday = Nov 2).
    const yearlyWithMonth = "FREQ=YEARLY;BYMONTH=11;BYDAY=1MO";
    expect(ruleFromRrule(yearlyWithMonth, new Date("2026-11-02T10:00:00Z"), "UTC")).toMatchObject({
      freq: "yearly",
      byMonth: [11],
      weekdays: ["MO"],
      bySetPos: [1],
    });
    expect(
      iso(
        busyFromIcs(
          cal(`UID:ym\r\nDTSTART:20261102T100000Z\r\nDTEND:20261102T110000Z\r\nRRULE:${yearlyWithMonth}`),
          wide,
        ),
      ).map(([s]) => s),
    ).toEqual(["2026-11-02T10:00:00.000Z"]);
    // BYSETPOS combined with BYHOUR/BYMINUTE or daily/weekly is rejected in strict mode and skipped when resilient.
    for (const [uid, rule] of [
      ["bsp-h", "FREQ=MONTHLY;BYDAY=MO;BYHOUR=9;BYSETPOS=1"],
      ["bsp-m", "FREQ=MONTHLY;BYDAY=MO;BYMINUTE=30;BYSETPOS=1"],
      ["bsp-d", "FREQ=DAILY;BYSETPOS=1"],
      ["bsp-w", "FREQ=WEEKLY;BYDAY=MO,WE;BYSETPOS=1"],
      ["cnt-0", "FREQ=DAILY;COUNT=0"],
    ] as const) {
      expect(ruleFromRrule(rule, new Date("2026-11-02T10:00:00Z"), "UTC")).toBeNull();
      const ev = cal(`UID:${uid}\r\nDTSTART:20261102T100000Z\r\nRRULE:${rule}`);
      expect(() => busyFromIcs(ev, wide)).toThrow(IcsIncompleteError);
      expect(readBusyFromIcs(ev, wide).skipped).toEqual([{ uid, reason: "unsupported_rrule" }]);
    }
    // DTSTART with non-zero seconds preserves the exact second offset and respects UNTIL.
    const secs = cal(
      "UID:s\r\nDTSTART:20261102T090030Z\r\nDTEND:20261102T090050Z\r\nRRULE:FREQ=DAILY;UNTIL=20261104T090029Z",
    );
    expect(iso(busyFromIcs(secs, range))).toEqual([
      ["2026-11-02T09:00:30.000Z", "2026-11-02T09:00:50.000Z"],
      ["2026-11-03T09:00:30.000Z", "2026-11-03T09:00:50.000Z"],
    ]);
  });

  test("attack: 2 MB of series with COUNT since 1990 stop at the budget or don't walk at all", () => {
    const now = new Date("2026-10-22T00:00:00Z");
    const window = { from: new Date(now.getTime() - 7 * 864e5), to: new Date(now.getTime() + 90 * 864e5) };
    const fill = (ev: string) => {
      const n = Math.floor(2_000_000 / ev.length);
      return { n, text: `BEGIN:VCALENDAR\r\n${ev.repeat(n)}END:VCALENDAR\r\n` };
    };
    // Work is measured in budget steps (each occurrence, each skip and each zone conversion pays), not on the
    // clock: on a loaded machine time misleads, steps don't.
    const run = (ev: string) => {
      const { n, text } = fill(ev);
      const budget = { steps: ICS_EXPAND_STEPS };
      let threw = false;
      let incomplete = false;
      try {
        busyFromIcs(text, window, { timezone: "America/Sao_Paulo", budget });
      } catch (err) {
        if (err instanceof IcsIncompleteError) incomplete = true;
        else if (!(err instanceof RecurrenceBudgetError)) throw err;
        else threw = true;
      }
      return { n, threw, incomplete, spent: ICS_EXPAND_STEPS - budget.steps };
    };
    // The review's series: 999,999 minutes since 1990 end in 1991. Before, each one walked 200,000 steps
    // (21,000 series would pass 4 billion); now each one leaves in a few steps, without touching the cap.
    const ended = run(
      "BEGIN:VEVENT\r\nUID:x\r\nDTSTART:19900101T000000Z\r\nRRULE:FREQ=MINUTELY;COUNT=999999\r\nEND:VEVENT\r\n",
    );
    expect(ended.threw).toBe(false);
    expect(ended.n).toBeGreaterThan(20_000);
    expect(ended.spent).toBeLessThanOrEqual(ended.n * 10);
    // A daily one with COUNT since 1990 can't be counted to today within the walk: the first one makes the file
    // incomplete, after one walk.
    const old = run(
      "BEGIN:VEVENT\r\nUID:x\r\nDTSTART:19900101T090000Z\r\nRRULE:FREQ=DAILY;COUNT=99999\r\nEND:VEVENT\r\n",
    );
    expect([old.threw, old.incomplete]).toEqual([false, true]);
    expect(old.spent).toBeLessThan(10_000);
    // A large COUNT that reaches today and an endless daily one inside the window: both stop at the file's cap.
    // They spend the whole budget and barely a step more.
    for (const ev of [
      "BEGIN:VEVENT\r\nUID:x\r\nDTSTART:19900101T000000Z\r\nRRULE:FREQ=MINUTELY;COUNT=99999999\r\nEND:VEVENT\r\n",
      "BEGIN:VEVENT\r\nUID:x\r\nDTSTART:20261001T090000Z\r\nRRULE:FREQ=DAILY\r\nEND:VEVENT\r\n",
    ]) {
      const r = run(ev);
      expect(r.threw).toBe(true);
      expect(r.spent).toBeGreaterThan(ICS_EXPAND_STEPS);
      expect(r.spent).toBeLessThanOrEqual(ICS_EXPAND_STEPS + 10);
    }
  }, 30_000);

  test("a series with COUNT from years ago still shows in the window, with the right count", () => {
    // Every Monday at 10:00 since 2025-01-06, 98 times: the last one is on 2026-11-16 (6 + 97 weeks).
    const text = cal(
      "UID:w\r\nDTSTART:20250106T100000Z\r\nDTEND:20250106T110000Z\r\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=98",
    );
    expect(iso(busyFromIcs(text, range)).map(([s]) => s)).toEqual([
      "2026-11-02T10:00:00.000Z",
      "2026-11-09T10:00:00.000Z",
      "2026-11-16T10:00:00.000Z",
    ]);
  });

  test("a UTC series stays at its UTC time across the reader's DST change", () => {
    const text = cal(
      "UID:u\r\nDTSTART:20260307T140000Z\r\nDTEND:20260307T150000Z\r\nRRULE:FREQ=DAILY;COUNT=3",
    );
    const got = busyFromIcs(
      text,
      { from: new Date("2026-03-07T00:00:00Z"), to: new Date("2026-03-10T00:00:00Z") },
      { timezone: "America/New_York" },
    );
    expect(got.map((x) => x.start.toISOString())).toEqual([
      "2026-03-07T14:00:00.000Z",
      "2026-03-08T14:00:00.000Z",
      "2026-03-09T14:00:00.000Z",
    ]);
  });

  test("a series starting at a second with non-zero offset preserves its seconds", () => {
    const text = cal(
      "UID:s\r\nDTSTART:20261102T090030Z\r\nDTEND:20261102T090050Z\r\nRRULE:FREQ=DAILY;COUNT=2",
    );
    expect(iso(busyFromIcs(text, range))).toEqual([
      ["2026-11-02T09:00:30.000Z", "2026-11-02T09:00:50.000Z"],
      ["2026-11-03T09:00:30.000Z", "2026-11-03T09:00:50.000Z"],
    ]);
    expect(ruleFromRrule("FREQ=DAILY", new Date("2026-11-02T09:00:30Z"), "UTC")).toBeNull();
  });

  test("a daily whole-day event lasts its local day across New York's spring clock change", () => {
    const text = cal(
      "UID:a\r\nDTSTART;VALUE=DATE:20260306\r\nDTEND;VALUE=DATE:20260307\r\nRRULE:FREQ=DAILY;COUNT=4",
    );
    expect(
      iso(
        busyFromIcs(
          text,
          { from: new Date("2026-03-06T00:00:00Z"), to: new Date("2026-03-12T00:00:00Z") },
          { timezone: "America/New_York" },
        ),
      ),
    ).toEqual([
      ["2026-03-06T05:00:00.000Z", "2026-03-07T05:00:00.000Z"],
      ["2026-03-07T05:00:00.000Z", "2026-03-08T05:00:00.000Z"],
      // 8 March has 23 hours: it ends at 04:00Z, as the next day starts.
      ["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
      ["2026-03-09T04:00:00.000Z", "2026-03-10T04:00:00.000Z"],
    ]);
  });

  test("a 20-year COUNT series too long to count to today makes the file incomplete instead of free", () => {
    const text = cal(
      "UID:c\r\nDTSTART:20100104T090000Z\r\nDTEND:20100104T100000Z\r\nRRULE:FREQ=DAILY;COUNT=7300",
    );
    expect(() => busyFromIcs(text, range)).toThrow(IcsIncompleteError);
    // One that ended within the walk is fine: nothing in the window, and nothing missing.
    const ended = cal(
      "UID:e\r\nDTSTART:20100104T090000Z\r\nDTEND:20100104T100000Z\r\nRRULE:FREQ=DAILY;COUNT=30",
    );
    expect(busyFromIcs(ended, range)).toEqual([]);
  });

  test("RDATE repeats an event on the dates listed, also without an RRULE", () => {
    const text = cal(
      "UID:r\r\nDTSTART:20261102T090000Z\r\nDTEND:20261102T100000Z\r\nRDATE:20261105T090000Z,20261110T090000Z\r\nEXDATE:20261110T090000Z",
      "UID:p\r\nDTSTART:20261103T140000Z\r\nDURATION:PT30M\r\nRDATE;VALUE=PERIOD:20261104T140000Z/PT30M",
    );
    expect(iso(busyFromIcs(text, range))).toEqual([
      ["2026-11-02T09:00:00.000Z", "2026-11-02T10:00:00.000Z"],
      ["2026-11-03T14:00:00.000Z", "2026-11-03T14:30:00.000Z"],
      ["2026-11-04T14:00:00.000Z", "2026-11-04T14:30:00.000Z"],
      ["2026-11-05T09:00:00.000Z", "2026-11-05T10:00:00.000Z"],
    ]);
  });

  test("an RDATE period lasts its own length; a start reached twice counts once; EXDATE takes out the start", () => {
    const text = cal(
      "UID:p\r\nDTSTART:20261102T090000Z\r\nDTEND:20261102T100000Z\r\nRDATE;VALUE=PERIOD:20261105T090000Z/PT3H,20261106T090000Z/20261106T093000Z",
      "UID:d\r\nDTSTART:20261102T120000Z\r\nDTEND:20261102T130000Z\r\nRRULE:FREQ=DAILY;COUNT=3\r\nRDATE:20261102T120000Z",
      "UID:x\r\nDTSTART:20261103T150000Z\r\nDTEND:20261103T160000Z\r\nRDATE:20261107T150000Z\r\nEXDATE:20261103T150000Z",
    );
    expect(iso(busyFromIcs(text, range))).toEqual([
      ["2026-11-02T09:00:00.000Z", "2026-11-02T10:00:00.000Z"],
      ["2026-11-02T12:00:00.000Z", "2026-11-02T13:00:00.000Z"],
      ["2026-11-03T12:00:00.000Z", "2026-11-03T13:00:00.000Z"],
      ["2026-11-04T12:00:00.000Z", "2026-11-04T13:00:00.000Z"],
      ["2026-11-05T09:00:00.000Z", "2026-11-05T12:00:00.000Z"],
      ["2026-11-06T09:00:00.000Z", "2026-11-06T09:30:00.000Z"],
      ["2026-11-07T15:00:00.000Z", "2026-11-07T16:00:00.000Z"],
    ]);
    expect(() =>
      busyFromIcs(
        cal("UID:b\r\nDTSTART:20261102T090000Z\r\nRDATE;VALUE=PERIOD:20261105T090000Z/soon"),
        range,
      ),
    ).toThrow(IcsIncompleteError);
  });

  test("an RDATE period of whole days ends at the same local time across a clock change", () => {
    const text = cal(
      "UID:n\r\nDTSTART;TZID=America/New_York:20261020T120000\r\nDURATION:PT1H\r\nRDATE;TZID=America/New_York;VALUE=PERIOD:20261031T120000/P1D,20261102T120000/PT24H",
    );
    expect(iso(busyFromIcs(text, range)).slice(-2)).toEqual([
      // Noon to noon local: 25 hours, as New York leaves daylight saving time on November 1.
      ["2026-10-31T16:00:00.000Z", "2026-11-01T17:00:00.000Z"],
      // Exact hours stay exact.
      ["2026-11-02T17:00:00.000Z", "2026-11-03T17:00:00.000Z"],
    ]);
  });

  test("an occurrence taken out doesn't use up the limit of the ones left", () => {
    const text = cal(
      "UID:x\r\nDTSTART:20261102T090000Z\r\nDTEND:20261102T100000Z\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEXDATE:20261102T090000Z",
    );
    expect(iso(busyFromIcs(text, range, { limit: 1 }))).toEqual([
      ["2026-11-03T09:00:00.000Z", "2026-11-03T10:00:00.000Z"],
    ]);
  });

  test("the occurrence that ends as the range starts doesn't use up the limit", () => {
    const text = cal("UID:d\r\nDTSTART:20261031T000000Z\r\nDTEND:20261101T000000Z\r\nRRULE:FREQ=DAILY");
    expect(iso(busyFromIcs(text, range, { limit: 2 }))).toEqual([
      ["2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"],
      ["2026-11-02T00:00:00.000Z", "2026-11-03T00:00:00.000Z"],
    ]);
  });

  test("an every-other-week series whose weeks start on Sunday stays one event", () => {
    expect(
      ruleFromRrule("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;WKST=SU", new Date("2026-11-01T09:00:00Z"), "UTC"),
    ).toBe(null);
    expect(
      ruleFromRrule("FREQ=WEEKLY;BYDAY=SU,MO;WKST=SU", new Date("2026-11-01T09:00:00Z"), "UTC"),
    ).not.toBe(null);
  });

  test("intervals that touch become one", () => {
    const d = (h: number) => new Date(Date.UTC(2026, 10, 3, h));
    expect(
      iso(
        mergeIntervals([
          { start: d(9), end: d(10) },
          { start: d(10), end: d(11) },
          { start: d(13), end: d(14) },
        ]),
      ),
    ).toEqual([
      [d(9).toISOString(), d(11).toISOString()],
      [d(13).toISOString(), d(14).toISOString()],
    ]);
  });
});

describe("outgoing ICS", () => {
  test("escapes text, folds a long line and reads back", () => {
    const out = toIcs({
      name: "Ana; calendar",
      now: new Date("2026-10-22T00:00:00Z"),
      events: [
        {
          uid: "evt_1@vanr",
          start: new Date("2026-11-03T13:00:00Z"),
          end: new Date("2026-11-03T14:00:00Z"),
          title: `Meeting, with; slash \\ and break\nline ${"é".repeat(60)}`,
        },
        {
          uid: "issue_1@vanr",
          start: new Date("2026-11-05T00:00:00Z"),
          end: new Date("2026-11-06T00:00:00Z"),
          allDay: { startDate: "2026-11-05", endDate: "2026-11-05" },
          title: "Due #1",
        },
      ],
    });
    expect(out).toContain("X-WR-CALNAME:Ana\\; calendar");
    expect(out).toContain("SUMMARY:Meeting\\, with\\; slash \\\\ and break\\nline");
    expect(out).toContain("DTSTART;VALUE=DATE:20261105\r\nDTEND;VALUE=DATE:20261106");
    for (const line of out.split("\r\n"))
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(iso(busyFromIcs(out, range))).toEqual([
      ["2026-11-03T13:00:00.000Z", "2026-11-03T14:00:00.000Z"],
      ["2026-11-05T00:00:00.000Z", "2026-11-06T00:00:00.000Z"],
    ]);
    expect(icsText("a\u0007b")).toBe("ab");
  });

  test("serializes optional RRULE cleanly, omits invalid or injected RRULE values, and round-trips through busyFromIcs", () => {
    const out = toIcs({
      name: "Recurring",
      now: new Date("2026-10-22T00:00:00Z"),
      events: [
        {
          uid: "rec_1@vanr",
          start: new Date("2026-11-02T10:00:00Z"),
          end: new Date("2026-11-02T11:00:00Z"),
          rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3\r\nSUMMARY:Injected",
          title: "Standup",
        },
        {
          uid: "dup_1@vanr",
          start: new Date("2026-11-03T10:00:00Z"),
          end: new Date("2026-11-03T11:00:00Z"),
          rrule: "RRULE:RRULE:FREQ=WEEKLY;COUNT=2",
          title: "Double prefix",
        },
        {
          uid: "space_1@vanr",
          start: new Date("2026-11-04T10:00:00Z"),
          end: new Date("2026-11-04T11:00:00Z"),
          rrule: "FREQ=WEEKLY; BYDAY=MO",
          title: "Malformed space",
        },
        {
          uid: "plain_1@vanr",
          start: new Date("2026-11-05T15:00:00Z"),
          end: new Date("2026-11-05T16:00:00Z"),
          title: "One-off",
        },
      ],
    });
    expect(out).not.toContain("RRULE:");
    expect(out).not.toContain("SUMMARY:Injected");
    const clean = toIcs({
      name: "Clean",
      now: new Date("2026-10-22T00:00:00Z"),
      events: [
        {
          uid: "rec_2@vanr",
          start: new Date("2026-11-02T10:00:00Z"),
          end: new Date("2026-11-02T11:00:00Z"),
          rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3",
          title: "Standup",
        },
      ],
    });
    expect(clean).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3\r\n");
    expect(iso(busyFromIcs(clean, range)).map(([s]) => s)).toEqual([
      "2026-11-02T10:00:00.000Z",
      "2026-11-04T10:00:00.000Z",
      "2026-11-09T10:00:00.000Z",
    ]);
  });
});
