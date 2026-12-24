// iCalendar (RFC 5545) at both ends of the calendar: each person's outgoing feed (writing) and the outside
// calendar that comes in as busy time only (reading). All pure: text goes in, text or intervals come out.
//
// Reading: VEVENT with DTSTART/DTEND/DURATION (UTC, TZID or date), RRULE in the subset our engine knows
// (`recurrence.ts`), RDATE, EXDATE, RECURRENCE-ID (the changed occurrence replaces the series' one), and
// TRANSP:TRANSPARENT and STATUS:CANCELLED left out. Title, location and description never leave the parser:
// only the time matters. A whole-day event lasts whole local days in its zone, across clock changes. A repeat the
// engine can't follow (BYWEEKNO, BYYEARDAY, BYSECOND..., or a series longer than its walk) throws
// `IcsIncompleteError` in strict mode (`busyFromIcs` default) or is reported in `skipped` while the rest of the
// calendar still imports (`readBusyFromIcs` or `busyFromIcs` with `strict: false`).
import type { RecurrenceRule, Weekday } from "@vanr/contract";
import { isTimezone, localParts, occurrences, RecurrenceTruncatedError, zonedTime } from "./recurrence";

/** The file has a repeat the reader can't follow to the end: its busy times would be partly missing. */
export class IcsIncompleteError extends Error {}

export interface Interval {
  start: Date;
  end: Date;
}

export interface IcsSkippedEvent {
  uid: string;
  reason: string;
}

export interface IcsBusyResult {
  intervals: Interval[];
  skipped: IcsSkippedEvent[];
}

export interface BusyFromIcsOptions {
  timezone?: string;
  limit?: number;
  steps?: number;
  /** The caller's budget (a test reads what is left); without it, `steps` or the default. */
  budget?: { steps: number };
  /**
   * When `true`, an event whose repeat can't be followed (or hits the walk cap) throws `IcsIncompleteError`.
   * When `false`, that event is recorded in `skipped` and the rest of the file still imports.
   */
  strict?: boolean;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Joins folded lines (CRLF + space) and splits name, parameters and value. */
function props(text: string): Prop[] {
  const lines = text.replace(/\r\n[ \t]|\n[ \t]/g, "").split(/\r?\n/);
  const out: Prop[] = [];
  for (const line of lines) {
    if (!line) continue;
    // The value starts at the first ":" outside quotes.
    let quoted = false;
    let colon = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === ":" && !quoted) {
        colon = i;
        break;
      }
    }
    if (colon < 0) continue;
    const [name = "", ...rawParams] = line.slice(0, colon).split(";");
    const params: Record<string, string> = {};
    for (const p of rawParams) {
      const eq = p.indexOf("=");
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
    }
    out.push({ name: name.toUpperCase(), params, value: line.slice(colon + 1) });
  }
  return out;
}

interface When {
  at: Date;
  allDay: boolean;
}

/** An iCalendar date or date-time. Without `Z` or a known zone, the fallback zone applies. */
function parseWhen(p: Prop, fallbackTz: string): When | null {
  const v = p.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date || p.params.VALUE === "DATE") {
    const d = date ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!d) return null;
    const [, y = "", m = "", day = ""] = d;
    return { at: zonedTime({ y: +y, m: +m, d: +day }, 0, 0, tzOf(p, fallbackTz)), allDay: true };
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v);
  if (!dt) return null;
  const [, y = "", m = "", d = "", hh = "", mm = "", ss = "0", z] = dt;
  if (z) return { at: new Date(Date.UTC(+y, +m - 1, +d, +hh, +mm, +ss)), allDay: false };
  const at = zonedTime({ y: +y, m: +m, d: +d }, +hh, +mm, tzOf(p, fallbackTz));
  return { at: new Date(at.getTime() + +ss * 1000), allDay: false };
}

const tzOf = (p: Prop, fallback: string) => {
  const tz = p.params.TZID;
  return tz && isTimezone(tz) ? tz : fallback;
};

/** DURATION (P1D, PT1H30M, P1W...) in milliseconds. */
function parseDuration(v: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return null;
  const [, sign, w = "0", d = "0", h = "0", mi = "0", s = "0"] = m;
  const ms = ((+w * 7 + +d) * 24 * 3600 + +h * 3600 + +mi * 60 + +s) * 1000;
  return sign === "-" ? -ms : ms;
}

/**
 * Where a DURATION from `start` ends: its weeks and days are local days in `tz` (23 or 25 hours across a clock
 * change), its hours, minutes and seconds exact time. Null for one that can't be read or goes backwards.
 */
function durationEnd(start: number, v: string, tz: string): number | null {
  const m = /^(\+)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return null;
  const [, , w = "0", d = "0", h = "0", mi = "0", sec = "0"] = m;
  const days = +w * 7 + +d;
  let at = start;
  if (days > 0) {
    const p = localParts(new Date(start), tz);
    at = zonedTime({ y: p.y, m: p.m, d: p.d + days }, p.hh, p.mm, tz).getTime() + (start % 60_000);
  }
  return at + (+h * 3600 + +mi * 60 + +sec) * 1000;
}

const FREQS: Record<string, RecurrenceRule["freq"]> = {
  MINUTELY: "minutely",
  HOURLY: "hourly",
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
  YEARLY: "yearly",
};
const WEEKDAYS = new Set(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const SUPPORTED = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
  "BYHOUR",
  "BYMINUTE",
  "BYSETPOS",
  "WKST",
]);

interface ParsedRrule {
  rules: RecurrenceRule[];
  /** Sub-minute offset of DTSTART (0..59999 ms), preserved when re-shifting expanded occurrences. */
  secOffsetMs: number;
  /** Total COUNT across all sub-rules when a rule expands into multiple sub-rules (e.g. `1MO,2TU`). */
  count?: number;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function parseRrule(value: string, start: Date, tz: string): ParsedRrule | null {
  const parts = new Map<string, string>();
  for (const kv of value.split(";")) {
    const eq = kv.indexOf("=");
    if (eq > 0) parts.set(kv.slice(0, eq).toUpperCase(), kv.slice(eq + 1).toUpperCase());
  }
  for (const k of parts.keys()) if (!SUPPORTED.has(k)) return null;
  const freq = FREQS[parts.get("FREQ") ?? ""];
  if (!freq) return null;
  const startMs = start.getTime();
  const secOffsetMs = ((startMs % 60_000) + 60_000) % 60_000;
  const baseStart = new Date(startMs - secOffsetMs);
  const base: RecurrenceRule = { freq, timezone: tz, start: baseStart.toISOString() };
  const interval = Number(parts.get("INTERVAL") ?? 1);
  if (!Number.isInteger(interval) || interval < 1) return null;
  if (interval > 1) base.interval = interval;
  let totalCount: number | undefined;
  const count = parts.get("COUNT");
  if (count !== undefined) {
    if (!/^[1-9]\d*$/.test(count)) return null;
    totalCount = Number(count);
    base.count = totalCount;
  }
  const until = parts.get("UNTIL");
  if (until) {
    const u = parseWhen({ name: "UNTIL", params: {}, value: until }, tz);
    if (!u) return null;
    // A date UNTIL includes the whole day; shifting by `-secOffsetMs` keeps `occurrence + secOffsetMs <= until`.
    const untilMs = u.at.getTime() + (u.allDay ? 86_400_000 - 1 : 0) - secOffsetMs;
    base.until = new Date(untilMs).toISOString();
  }
  const nums = (key: string, min: number, max: number, allowZero = false) => {
    const raw = parts.get(key);
    if (raw === undefined) return undefined;
    const tokens = raw.split(",");
    if (!tokens.every((s) => (allowZero ? /^\d+$/.test(s) : /^[+-]?\d+$/.test(s)))) return null;
    const list = tokens.map(Number);
    return list.every(
      (x) =>
        Number.isInteger(x) &&
        (allowZero ? x >= min && x <= max : x !== 0 && Math.abs(x) >= min && Math.abs(x) <= max),
    )
      ? list
      : null;
  };
  const byMonthDay = nums("BYMONTHDAY", 1, 31);
  const byMonth = nums("BYMONTH", 1, 12);
  const bySetPos = nums("BYSETPOS", 1, 366);
  const byHour = nums("BYHOUR", 0, 23, true);
  const byMinute = nums("BYMINUTE", 0, 59, true);
  if (byMonthDay === null || byMonth === null || bySetPos === null || byHour === null || byMinute === null)
    return null;
  if (byMonthDay) base.byMonthDay = byMonthDay;
  if (byMonth) base.byMonth = byMonth;
  if (bySetPos) {
    // `recurrence.ts` applies `bySetPos` only at day granularity on monthly/yearly rules.
    if (byHour || byMinute || freq === "daily" || freq === "weekly") return null;
    base.bySetPos = bySetPos;
  }
  if (byHour || byMinute) {
    // `RecurrenceRule.times` only applies to daily and coarser frequencies.
    if (freq === "minutely" || freq === "hourly") return null;
    const startLocal = localParts(baseStart, tz);
    const hours = [...new Set(byHour ?? [startLocal.hh])].sort((a, b) => a - b);
    const minutes = [...new Set(byMinute ?? [startLocal.mm])].sort((a, b) => a - b);
    base.times = hours.flatMap((h) => minutes.map((m) => `${pad2(h)}:${pad2(m)}`));
  }
  const byday = parts.get("BYDAY");
  if (!byday) return { rules: [base], secOffsetMs };
  const days: Weekday[] = [];
  const byDayPos = new Map<Weekday, Set<number>>();
  const unpositioned = new Set<Weekday>();
  let hasPos = false;
  for (const item of byday.split(",")) {
    const m = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(item);
    if (!m || !WEEKDAYS.has(m[2] ?? "")) return null;
    const wd = m[2] as Weekday;
    if (!days.includes(wd)) days.push(wd);
    if (m[1]) {
      const pos = Number(m[1]);
      if (!Number.isInteger(pos) || pos === 0 || Math.abs(pos) > 53) return null;
      hasPos = true;
      const set = byDayPos.get(wd) ?? new Set<number>();
      set.add(pos);
      byDayPos.set(wd, set);
    } else {
      unpositioned.add(wd);
    }
  }
  // The engine's weeks start on Monday; another WKST changes which days fall in an every-other week.
  const wkst = parts.get("WKST");
  if (wkst && wkst !== "MO" && freq === "weekly" && interval > 1 && days.length > 1) return null;
  if (!hasPos) {
    base.weekdays = days;
    return { rules: [base], secOffsetMs };
  }
  // Reject positional BYDAY when combined with BYSETPOS (avoid silently overwriting it) or outside monthly
  // and yearly-with-BYMONTH (`recurrence.ts` restricts yearly without BYMONTH to the anchor month and ignores
  // `bySetPos` on daily/weekly rules).
  if (bySetPos || (freq !== "monthly" && !(freq === "yearly" && Boolean(byMonth?.length)))) return null;
  // Single weekday with all items positioned (e.g. "2MO,4MO") fits directly in one RecurrenceRule.
  if (days.length === 1 && unpositioned.size === 0) {
    const wd = days[0] as Weekday;
    base.weekdays = [wd];
    base.bySetPos = [...(byDayPos.get(wd) ?? [])];
    return { rules: [base], secOffsetMs };
  }
  // Multiple weekdays with positional items (e.g. "1MO,2TU" or "1MO,-1FR") split into one sub-rule per
  // weekday/group.
  const rules: RecurrenceRule[] = [];
  const { count: _c, ...withoutCount } = base;
  for (const wd of days) {
    const pos = byDayPos.get(wd);
    if (pos?.size) rules.push({ ...withoutCount, weekdays: [wd], bySetPos: [...pos] });
    if (unpositioned.has(wd)) rules.push({ ...withoutCount, weekdays: [wd] });
  }
  return { rules, secOffsetMs, count: totalCount };
}

/** An RRULE in our engine; `null` when it doesn't fit in a single `RecurrenceRule` or uses unsupported parts. */
export function ruleFromRrule(value: string, start: Date, tz: string): RecurrenceRule | null {
  const parsed = parseRrule(value, start, tz);
  if (parsed?.rules.length !== 1 || parsed.secOffsetMs !== 0) return null;
  return parsed.rules[0] ?? null;
}

interface VEvent {
  uid: string;
  start: When;
  durationMs: number;
  /** A whole-day event: how many local days it lasts, in `tz`. */
  days: number | null;
  tz: string;
  parsedRule: ParsedRrule | null;
  /** An RRULE or RDATE the engine can't follow. */
  unsupported: string | null;
  /** RDATE: more starts of the same event; a PERIOD one carries its own length. */
  rdates: { at: number; ms: number | null }[];
  exdates: Set<number>;
  recurrenceId: number | null;
  free: boolean;
}

function events(text: string, fallbackTz: string): VEvent[] {
  const out: VEvent[] = [];
  let cur: Prop[] | null = null;
  let depth = 0;
  for (const p of props(text)) {
    if (p.name === "BEGIN" && p.value.toUpperCase() === "VEVENT") {
      cur = [];
      depth = 0;
      continue;
    }
    if (!cur) continue;
    // VALARM and other blocks inside the event are left out.
    if (p.name === "BEGIN") depth++;
    else if (p.name === "END" && p.value.toUpperCase() !== "VEVENT") depth--;
    else if (p.name === "END") {
      const ev = toVEvent(cur, fallbackTz);
      if (ev) out.push(ev);
      cur = null;
    } else if (depth === 0) cur.push(p);
  }
  return out;
}

function toVEvent(list: Prop[], fallbackTz: string): VEvent | null {
  const get = (name: string) => list.find((p) => p.name === name);
  const dtstart = get("DTSTART");
  const start = dtstart ? parseWhen(dtstart, fallbackTz) : null;
  if (!start || !dtstart) return null;
  const dtend = get("DTEND");
  const end = dtend ? parseWhen(dtend, fallbackTz) : null;
  const duration = get("DURATION");
  let durationMs = end
    ? end.at.getTime() - start.at.getTime()
    : duration
      ? (parseDuration(duration.value) ?? 0)
      : start.allDay
        ? 86_400_000
        : 0;
  if (!Number.isFinite(durationMs) || durationMs < 0) durationMs = 0;
  // A UTC start ("...Z") repeats in UTC; a TZID one in its zone; a floating one in the reader's.
  const tz = /Z$/i.test(dtstart.value.trim()) ? "UTC" : tzOf(dtstart, fallbackTz);
  const rrule = get("RRULE");
  const exdates = new Set<number>();
  for (const p of list.filter((x) => x.name === "EXDATE"))
    for (const v of p.value.split(",")) {
      const w = parseWhen({ ...p, value: v }, fallbackTz);
      if (w) exdates.add(w.at.getTime());
    }
  // RDATE: dates or date-times, or a PERIOD ("start/end" or "start/duration") that lasts its own length.
  let unsupported: string | null = null;
  const rdates: { at: number; ms: number | null }[] = [];
  for (const p of list.filter((x) => x.name === "RDATE"))
    for (const v of p.value.split(",")) {
      const [from = "", until] = v.split("/");
      const w = parseWhen({ ...p, value: from }, fallbackTz);
      let ms: number | null = null;
      if (w && until !== undefined) {
        const zone = /Z$/i.test(from.trim()) ? "UTC" : tzOf(p, fallbackTz);
        const to = /^[+-]?P/i.test(until) ? null : parseWhen({ ...p, value: until }, fallbackTz);
        const end = to ? to.at.getTime() : durationEnd(w.at.getTime(), until, zone);
        ms = end === null ? null : end - w.at.getTime();
      }
      if (w && (until === undefined || (ms !== null && Number.isFinite(ms) && ms >= 0)))
        rdates.push({ at: w.at.getTime(), ms });
      else unsupported = "invalid_rdate";
    }
  const parsedRule = rrule ? parseRrule(rrule.value.trim(), start.at, tz) : null;
  if (rrule && !parsedRule && !unsupported) unsupported = "unsupported_rrule";
  // Whole days: DTEND's date minus DTSTART's (or the DURATION's days), whatever the hours of a clock change.
  const days = start.allDay ? Math.max(0, Math.round(durationMs / 86_400_000)) : null;
  const rid = get("RECURRENCE-ID");
  const ridWhen = rid ? parseWhen(rid, fallbackTz) : null;
  const status = get("STATUS")?.value.trim().toUpperCase();
  const transp = get("TRANSP")?.value.trim().toUpperCase();
  return {
    uid: get("UID")?.value.trim() ?? "",
    start,
    durationMs,
    days,
    tz,
    parsedRule,
    unsupported,
    rdates,
    exdates,
    recurrenceId: ridWhen ? ridWhen.at.getTime() : null,
    free: status === "CANCELLED" || transp === "TRANSPARENT",
  };
}

/** Expansion steps per file, adding up every series (see `ExpandOptions.budget`). */
export const ICS_EXPAND_STEPS = 1_000_000;

/**
 * Busy times of an ICS file in the range [from, to) along with any events skipped because their repeats
 * couldn't be followed. Resilient by default (`strict: false`); pass `strict: true` to throw
 * `IcsIncompleteError` on the first unsupported or truncated series. Always throws `RecurrenceBudgetError`
 * when the file's series together exceed `steps`.
 */
export function readBusyFromIcs(
  text: string,
  range: { from: Date; to: Date },
  opts: BusyFromIcsOptions = {},
): IcsBusyResult {
  const fallback = opts.timezone && isTimezone(opts.timezone) ? opts.timezone : "UTC";
  const limit = opts.limit ?? 2000;
  const strict = opts.strict ?? false;
  const budget = opts.budget ?? { steps: opts.steps ?? ICS_EXPAND_STEPS };
  const all = events(text, fallback);
  const overridden = new Map<string, Set<number>>();
  for (const e of all)
    if (e.recurrenceId !== null) {
      const set = overridden.get(e.uid) ?? new Set<number>();
      set.add(e.recurrenceId);
      overridden.set(e.uid, set);
    }
  const out: Interval[] = [];
  const skipped: IcsSkippedEvent[] = [];
  const skipEvent = (uid: string, reason: string, errMsg?: string) => {
    if (strict) throw new IcsIncompleteError(errMsg ?? `a repeat of ${uid || "an event"} can't be followed`);
    skipped.push({ uid, reason });
  };
  const push = (e: VEvent, start: number, ms: number | null = null) => {
    // A whole day ends at the local midnight `days` later: 23 or 25 hours on a clock change.
    let end = start + Math.max(ms ?? e.durationMs, 0);
    if (ms === null && e.days !== null) {
      const p = localParts(new Date(start), e.tz);
      end = zonedTime({ y: p.y, m: p.m, d: p.d + e.days }, 0, 0, e.tz).getTime();
    }
    if (end > range.from.getTime() && start < range.to.getTime())
      out.push({ start: new Date(start), end: new Date(end) });
  };
  for (const e of all) {
    if (e.free) continue;
    if (e.unsupported) {
      skipEvent(e.uid, e.unsupported);
      continue;
    }
    const skip = overridden.get(e.uid);
    // A start the series reaches twice (DTSTART, RRULE and RDATE alike) is one occurrence.
    const seen = new Set<number>();
    const taken = (t: number) => seen.has(t) || e.exdates.has(t) || !!skip?.has(t);
    const once = (t: number, ms: number | null = null) => {
      if (taken(t)) return;
      seen.add(t);
      push(e, t, ms);
    };
    if (e.recurrenceId !== null) {
      push(e, e.start.at.getTime());
      continue;
    }
    const parsed = e.parsedRule;
    if (!parsed) {
      for (const r of e.rdates) once(r.at, r.ms);
      // EXDATE can take out the start itself.
      once(e.start.at.getTime());
      continue;
    }
    // A whole day can last 25 hours: the occurrence that starts a day before `from` may still reach it.
    const windowFromMs = range.from.getTime() - e.durationMs - (e.days !== null ? 3_600_000 : 0);
    const offset = parsed.secOffsetMs;
    const baseAnchor = new Date(e.start.at.getTime() - offset);
    const to = new Date(range.to.getTime() - offset);
    // Occurrences taken out don't use up the limit of the ones that stay, nor does the one that ends exactly at
    // `range.from` (read from `from`, then left out by the overlap test in `push`).
    const multiCount = parsed.rules.length > 1 && parsed.count !== undefined;
    const expandFrom = multiCount ? baseAnchor : new Date(windowFromMs - offset);
    const expandLimit = multiCount ? (parsed.count ?? 0) : limit + e.exdates.size + (skip?.size ?? 0) + 1;
    const collected: number[] = [];
    try {
      for (const r of parsed.rules)
        for (const at of occurrences(r, {
          from: expandFrom,
          to,
          limit: expandLimit,
          anchor: baseAnchor,
          budget,
          strict: true,
        }))
          collected.push(at.getTime() + offset);
    } catch (err) {
      if (err instanceof RecurrenceTruncatedError) {
        skipEvent(e.uid, err.message, err.message);
        continue;
      }
      throw err;
    }
    const starts = multiCount
      ? [...new Set(collected)].sort((a, b) => a - b).slice(0, parsed.count)
      : collected;
    for (const r of e.rdates) once(r.at, r.ms);
    for (const t of starts) once(t);
  }
  return {
    intervals: out.sort((a, b) => a.start.getTime() - b.start.getTime()).slice(0, limit),
    skipped,
  };
}

/**
 * Busy times of an ICS file in the range [from, to). Up to `limit` intervals (the first ones in order).
 * An occurrence replaced by RECURRENCE-ID leaves the series; the new one (unless free) takes its place.
 * Throws `RecurrenceBudgetError` when the file's series, together, go over `steps` steps, and (unless
 * `strict: false`) `IcsIncompleteError` when a series can't be followed.
 */
export function busyFromIcs(
  text: string,
  range: { from: Date; to: Date },
  opts: BusyFromIcsOptions = {},
): Interval[] {
  return readBusyFromIcs(text, range, { ...opts, strict: opts.strict ?? true }).intervals;
}

/** Merges intervals that touch or overlap. */
export function mergeIntervals(list: readonly Interval[]): Interval[] {
  const sorted = [...list].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: Interval[] = [];
  for (const x of sorted) {
    const last = out.at(-1);
    if (last && x.start.getTime() <= last.end.getTime()) {
      if (x.end > last.end) last.end = x.end;
    } else out.push({ start: x.start, end: x.end });
  }
  return out;
}

// ---- writing (outgoing feed) ----

export interface IcsEvent {
  uid: string;
  start: Date;
  end: Date;
  /** All day: `startDate` and `endDate` (inclusive) as YYYY-MM-DD. */
  allDay?: { startDate: string; endDate: string };
  /** Optional RFC 5545 recurrence rule value (with or without leading `RRULE:`). */
  rrule?: string | null;
  title: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
}

/** iCalendar text: backslash, semicolon, comma and line break escaped. */
export function icsText(s: string): string {
  return (
    s
      .replace(/\\/g, "\\\\")
      .replace(/;/g, "\\;")
      .replace(/,/g, "\\,")
      .replace(/\r?\n/g, "\\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: dropping control bytes is the point
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  );
}

const stamp = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
const dateOnly = (iso: string) => iso.replace(/-/g, "");
const nextDay = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** Folds the line at 75 bytes (RFC 5545 §3.1), without splitting a UTF-8 character. */
function fold(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > (parts.length ? 74 : 75)) {
      parts.push(cur);
      cur = "";
      size = 0;
    }
    cur += ch;
    size += n;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

const RRULE_RE = /^[A-Za-z]+=[A-Za-z0-9+,-]+(?:;[A-Za-z]+=[A-Za-z0-9+,-]+)*$/;

export function toIcs(input: { name: string; now: Date; events: readonly IcsEvent[] }): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Vanr//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(input.name)}`,
  ];
  for (const e of input.events) {
    lines.push("BEGIN:VEVENT", `UID:${icsText(e.uid)}`, `DTSTAMP:${stamp(input.now)}`);
    if (e.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dateOnly(e.allDay.startDate)}`);
      lines.push(`DTEND;VALUE=DATE:${dateOnly(nextDay(e.allDay.endDate))}`);
    } else lines.push(`DTSTART:${stamp(e.start)}`, `DTEND:${stamp(e.end)}`);
    if (e.rrule) {
      const rule = e.rrule.trim().replace(/^RRULE:/i, "");
      if (RRULE_RE.test(rule)) lines.push(`RRULE:${rule}`);
    }
    lines.push(`SUMMARY:${icsText(e.title)}`);
    if (e.description) lines.push(`DESCRIPTION:${icsText(e.description)}`);
    if (e.location) lines.push(`LOCATION:${icsText(e.location)}`);
    if (e.url) lines.push(`URL:${icsText(e.url)}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
