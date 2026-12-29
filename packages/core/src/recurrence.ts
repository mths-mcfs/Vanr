import type { RecurrenceRule, Weekday } from "@vanr/contract";

export const WEEKDAYS: readonly Weekday[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const DAY_MS = 86_400_000;
/** Cap on days walked in one expansion to prevent unbounded loops on sparse rules. */
const MAX_DAYS = 366 * 12;
const MAX_STEPS = 200_000;
/** Budget cost per timezone conversion (~10 simple steps). */
const ZONE_STEPS = 10;

interface LocalDate {
  y: number;
  m: number;
  d: number;
}

interface LocalParts extends LocalDate {
  hh: number;
  mm: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      era: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isTimezone(tz: string): boolean {
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Like `Date.UTC` without the 1900 shift for years 0..99. */
function utcMs(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): number {
  const at = new Date(0);
  at.setUTCFullYear(y, m, d);
  at.setUTCHours(hh, mm, ss, 0);
  return at.getTime();
}

function wallParts(at: Date, tz: string): LocalParts & { ss: number } {
  const parts: Record<string, number> = {};
  let bc = false;
  for (const p of formatter(tz).formatToParts(at)) {
    if (p.type === "era") bc = p.value === "BC";
    else if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  const year = parts.year ?? 1970;
  return {
    y: bc ? 1 - year : year,
    m: parts.month ?? 1,
    d: parts.day ?? 1,
    hh: (parts.hour ?? 0) % 24,
    mm: parts.minute ?? 0,
    ss: parts.second ?? 0,
  };
}

export function localParts(at: Date, tz: string): LocalParts {
  const { y, m, d, hh, mm } = wallParts(at, tz);
  return { y, m, d, hh, mm };
}

function isCalendarDay(y: number, m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

/** Rejects invalid dates (`Date.parse` rolls `2026-02-31` into March). */
function parseInstant(text: string): number | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text.trim());
  if (iso && !isCalendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

function offsetAt(at: Date, tz: string): number {
  const p = wallParts(at, tz);
  return utcMs(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(at.getTime() / 1000) * 1000;
}

/** Repeated DST hour picks first occurrence; gap moves forward to the transition. */
export function zonedTime(date: LocalDate, hh: number, mm: number, tz: string): Date {
  const wall = utcMs(date.y, date.m - 1, date.d, hh, mm);
  const before = offsetAt(new Date(wall - DAY_MS), tz);
  const after = offsetAt(new Date(wall + DAY_MS), tz);
  const shows = (at: number) => at + offsetAt(new Date(at), tz) === wall;
  const valid = [wall - before, wall - after].filter(shows).sort((x, y) => x - y);
  if (valid[0] !== undefined) return new Date(valid[0]);
  // Bisect the DST gap transition minute.
  let lo = Math.min(wall - before, wall - after);
  let hi = Math.max(wall - before, wall - after);
  const offsetLo = offsetAt(new Date(lo), tz);
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (offsetAt(new Date(mid), tz) === offsetLo) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

const dayNumber = (d: LocalDate) => Math.floor(utcMs(d.y, d.m - 1, d.d) / DAY_MS);
const fromDayNumber = (n: number): LocalDate => {
  const dt = new Date(n * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
};
const weekdayIndex = (n: number) => (((n + 3) % 7) + 7) % 7;
function daysInMonth(y: number, m: number): number {
  return new Date(utcMs(y, m, 0)).getUTCDate();
}

function parseTime(s: string): { hh: number; mm: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return hh < 24 && mm < 60 ? { hh, mm } : null;
}

function anchorOf(rule: RecurrenceRule, fallback: Date): Date {
  const start = rule.start ? parseInstant(rule.start) : null;
  return start === null ? fallback : new Date(start);
}

function timesOf(rule: RecurrenceRule, anchor: Date): { hh: number; mm: number }[] {
  const parsed = (rule.times ?? []).map(parseTime).filter((t): t is { hh: number; mm: number } => !!t);
  // "9:00" and "09:00" are one time: each counts once.
  const minutes = [...new Set(parsed.map((t) => t.hh * 60 + t.mm))].sort((a, b) => a - b);
  if (minutes.length) return minutes.map((m) => ({ hh: Math.floor(m / 60), mm: m % 60 }));
  if (rule.start) {
    const p = localParts(anchor, rule.timezone);
    return [{ hh: p.hh, mm: p.mm }];
  }
  return [{ hh: 9, mm: 0 }];
}

function dayMatches(rule: RecurrenceRule, day: number, anchorDay: number): boolean {
  const date = fromDayNumber(day);
  const anchor = fromDayNumber(anchorDay);
  const interval = Math.max(1, rule.interval ?? 1);
  const wd = WEEKDAYS[weekdayIndex(day)] as Weekday;
  const weekdays = rule.weekdays?.length ? rule.weekdays : null;
  const byMonthDay = rule.byMonthDay?.length ? rule.byMonthDay : null;
  const byMonth = rule.byMonth?.length ? rule.byMonth : null;
  if (byMonth && !byMonth.includes(date.m)) return false;
  const dim = daysInMonth(date.y, date.m);
  const monthDayMatches = (d: number) =>
    !byMonthDay || byMonthDay.some((md) => (md > 0 ? md === d : dim + md + 1 === d));
  if (!monthDayMatches(date.d)) return false;
  switch (rule.freq) {
    case "daily":
      if ((day - anchorDay) % interval !== 0) return false;
      return !weekdays || weekdays.includes(wd);
    case "weekly": {
      const week = (n: number) => Math.floor((n - weekdayIndex(n)) / 7);
      if ((week(day) - week(anchorDay)) % interval !== 0) return false;
      const days = weekdays ?? [WEEKDAYS[weekdayIndex(anchorDay)] as Weekday];
      return days.includes(wd);
    }
    case "monthly":
    case "yearly": {
      const months = (date.y - anchor.y) * 12 + (date.m - anchor.m);
      if (rule.freq === "monthly" && months % interval !== 0) return false;
      if (rule.freq === "yearly") {
        if ((date.y - anchor.y) % interval !== 0) return false;
        if (!byMonth && date.m !== anchor.m) return false;
      }
      const matches = (d: number) =>
        monthDayMatches(d) &&
        (weekdays
          ? weekdays.includes(WEEKDAYS[weekdayIndex(dayNumber({ ...date, d }))] as Weekday)
          : !!byMonthDay || d === anchor.d);
      if (!matches(date.d)) return false;
      if (!rule.bySetPos?.length) return true;
      const same: number[] = [];
      for (let d = 1; d <= dim; d++) {
        if (matches(d)) same.push(d);
      }
      const pos = same.indexOf(date.d);
      return rule.bySetPos.some((p) => (p > 0 ? pos === p - 1 : pos === same.length + p));
    }
    default:
      return false;
  }
}

export interface ExpandOptions {
  /** Inclusive lower bound. */
  from: Date;
  /** Exclusive upper bound. */
  to?: Date;
  /** Maximum occurrences returned (default 500). */
  limit?: number;
  /** Fallback start instant when the rule has no `start`. */
  anchor?: Date;
  /** Shared mutable step budget across calls; throws `RecurrenceBudgetError` when exhausted. */
  budget?: { steps: number };
  /** When true, hitting the walk cap before `to` throws `RecurrenceTruncatedError` instead of truncating. */
  strict?: boolean;
}

/** Thrown in `strict` mode when the walk cap is reached before `to`. */
export class RecurrenceTruncatedError extends Error {
  constructor() {
    super("recurrence expansion stopped at its walk cap");
  }
}

/** Thrown when expansion exhausts `ExpandOptions.budget`. */
export class RecurrenceBudgetError extends Error {
  constructor() {
    super("recurrence expansion is over its step budget");
  }
}

export function occurrences(rule: RecurrenceRule, opts: ExpandOptions): Date[] {
  const out: Date[] = [];
  const limit = opts.limit ?? 500;
  const anchor = anchorOf(rule, opts.anchor ?? opts.from);
  const untilMs = rule.until ? parseInstant(rule.until) : null;
  const until = untilMs === null ? null : new Date(untilMs);
  const end = opts.to ?? null;
  const tz = rule.timezone;
  let produced = 0;
  const spend = (n: number) => {
    if (!opts.budget) return;
    opts.budget.steps -= n;
    if (opts.budget.steps < 0) throw new RecurrenceBudgetError();
  };
  if (until && until < opts.from) return out;
  const push = (at: Date): boolean => {
    if (at < anchor) return true;
    if (until && at > until) return false;
    if (end && at >= end) return false;
    produced++;
    if (rule.count && produced > rule.count) return false;
    if (at >= opts.from) out.push(at);
    return out.length < limit;
  };

  if (rule.freq === "minutely" || rule.freq === "hourly") {
    const step = Math.max(1, rule.interval ?? 1) * (rule.freq === "minutely" ? 60_000 : 3_600_000);
    // Fixed step jumps straight near `from`, counting skipped steps for `count`.
    let t = anchor.getTime();
    if (opts.from.getTime() > t) {
      const k = Math.floor((opts.from.getTime() - t) / step);
      if (rule.count && k >= rule.count) return out;
      t += k * step;
      produced = k;
    }
    for (let i = 0; i < MAX_STEPS; i++, t += step) {
      spend(1);
      if (!push(new Date(t))) return out;
    }
    if (opts.strict) throw new RecurrenceTruncatedError();
    return out;
  }

  const times = timesOf(rule, anchor);
  const anchorDay = dayNumber(localParts(anchor, tz));
  const fromDay = dayNumber(localParts(opts.from, tz)) - 1;
  const first = rule.count ? anchorDay : Math.max(anchorDay, fromDay);
  // Dedupe times folded onto the same instant across a DST gap.
  let last = Number.NEGATIVE_INFINITY;
  // A day after the local day of `to` can still hold a time before it (time zone); `push` cuts the rest.
  const spanEnd = end ? dayNumber(localParts(end, tz)) + 2 : Number.POSITIVE_INFINITY;
  const lastDay = Math.min(first + MAX_DAYS, spanEnd);
  let stopped = false;
  for (let day = first; day < lastDay; day++) {
    spend(1);
    if (!dayMatches(rule, day, anchorDay)) continue;
    const date = fromDayNumber(day);
    // Skip pre-`from` days without conversion unless multiple times hit a DST offset change.
    if (day > anchorDay && day < fromDay && (times.length === 1 || !offsetChanges(date, tz, spend))) {
      produced += times.length;
      if (rule.count && produced >= rule.count) {
        stopped = true;
        break;
      }
      continue;
    }
    let go = true;
    for (const t of times) {
      spend(ZONE_STEPS);
      const at = zonedTime(date, t.hh, t.mm, tz);
      if (at.getTime() <= last) continue;
      last = at.getTime();
      go = push(at);
      if (!go) break;
    }
    if (!go) {
      stopped = true;
      break;
    }
  }
  // The cap came before the span's end and the series hadn't ended: what lies past it is unknown.
  if (
    opts.strict &&
    !stopped &&
    lastDay < spanEnd &&
    !(until && zonedTime(fromDayNumber(lastDay), 0, 0, tz) > until)
  )
    throw new RecurrenceTruncatedError();
  return out;
}

function offsetChanges(date: LocalDate, tz: string, spend: (n: number) => void): boolean {
  spend(ZONE_STEPS);
  const start = zonedTime(date, 0, 0, tz).getTime();
  spend(ZONE_STEPS);
  return zonedTime(fromDayNumber(dayNumber(date) + 1), 0, 0, tz).getTime() - start !== DAY_MS;
}

/** Next `n` occurrences strictly after `after`. */
export function nextRuns(rule: RecurrenceRule, after: Date, n = 1): Date[] {
  return occurrences(rule, { from: new Date(after.getTime() + 1), limit: n, anchor: after });
}

/** Returns a translatable validation error code, or `null` if valid. */
export function validateRule(rule: RecurrenceRule): string | null {
  if (!isTimezone(rule.timezone)) return "rule.timezone";
  if (rule.interval !== undefined && (!Number.isInteger(rule.interval) || rule.interval < 1)) {
    return "rule.interval";
  }
  if (rule.freq === "minutely" && (rule.interval ?? 1) < 5) return "rule.too_often";
  if (rule.times?.some((t) => !parseTime(t))) return "rule.time";
  if (rule.byMonthDay?.some((d) => d === 0 || d > 31 || d < -31)) return "rule.month_day";
  if (rule.byMonth?.some((m) => m < 1 || m > 12)) return "rule.month";
  if (rule.start && parseInstant(rule.start) === null) return "rule.start";
  if (rule.until && parseInstant(rule.until) === null) return "rule.until";
  return null;
}
