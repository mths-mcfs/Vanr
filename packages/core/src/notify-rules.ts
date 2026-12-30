import type {
  NotificationKind,
  NotificationPriority,
  NotificationReason,
  NotificationRule,
  NotificationSettings,
  NotificationTab,
  WorkStateName,
} from "@vanr/contract";

export const REASON_OF_KIND: Record<NotificationKind, NotificationReason> = {
  mention: "mentioned",
  thread_followup: "thread_followup",
  dm: "dm",
  question_for_you: "question_raised",
  issue_ownership: "assigned",
  issue_discussion: "commented",
  issue_progress: "status_changed",
  debate_turn: "turn_requested",
  debate_synthesis: "synthesis_ready",
  approval: "approval_requested",
  assignment_finished: "assignment_finished",
  assignment_stopped: "assignment_stopped",
  routine_report: "routine_report",
  routine_alert: "routine_alert",
  runner_connected: "runner_connected",
  browser_intervention: "browser_intervention",
  reaction: "reacted",
  calendar_proposal: "event_proposed",
  calendar_change: "event_changed",
  desk_handoff: "desk_handoff",
  desk_gap: "desk_gap",
  desk_delivery_failed: "desk_delivery_failed",
  desk_provider_incident: "desk_provider_incident",
  desk_provider_recovered: "desk_provider_recovered",
};

const CRITICAL_REASONS: ReadonlySet<NotificationReason> = new Set([
  "approval_requested",
  "question_raised",
  "agent_failed",
  "desk_delivery_failed",
  "desk_provider_incident",
]);

const NEEDS_YOU_KINDS: ReadonlySet<NotificationKind> = new Set([
  "dm",
  "mention",
  "desk_handoff",
  "desk_gap",
  "desk_delivery_failed",
  "desk_provider_incident",
]);

interface ClassifyInput {
  kind: NotificationKind;
  reason?: NotificationReason;
  priority?: NotificationPriority;
  waiting: boolean;
  channelId?: string | null;
  agentId?: string | null;
}

interface Classified {
  tab: NotificationTab;
  critical: boolean;
  reason: NotificationReason;
  ruleId: string | null;
}

export function ruleMatches(rule: NotificationRule, input: ClassifyInput): boolean {
  if (rule.kind && rule.kind !== input.kind) return false;
  if (rule.channelId && rule.channelId !== input.channelId) return false;
  if (rule.agentId && rule.agentId !== input.agentId) return false;
  return true;
}

export function classify(input: ClassifyInput, rules: readonly NotificationRule[]): Classified {
  const reason = input.reason ?? REASON_OF_KIND[input.kind];
  const critical = input.priority === "critical" || (input.waiting && CRITICAL_REASONS.has(reason));
  if (input.waiting) return { tab: "action_needed", critical, reason, ruleId: null };
  const rule = rules.find((r) => ruleMatches(r, input));
  if (rule) return { tab: rule.tab, critical, reason, ruleId: rule.id };
  const tab: NotificationTab =
    input.priority === "critical" || input.priority === "action_needed"
      ? "action_needed"
      : input.priority === "fyi"
        ? "fyi"
        : NEEDS_YOU_KINDS.has(input.kind)
          ? "action_needed"
          : "fyi";
  return { tab, critical, reason, ruleId: null };
}

export const DEFAULT_SETTINGS: NotificationSettings = {
  push: true,
  email: true,
  emailDelayMinutes: 15,
  kinds: {},
  channels: {},
  quietHours: { enabled: false, start: "22:00", end: "08:00" },
  dndUntil: null,
  rules: [],
  locale: "pt-BR",
};

export const MAX_RULES = 50;

/** Only `action_needed` leaves the app (email only for open requests); `fyi` goes to digest. */
export function wantsChannel(
  channel: "push" | "email",
  n: { tab: NotificationTab; waiting: boolean; kind: NotificationKind; channelId?: string | null },
  s: NotificationSettings,
): boolean {
  if (n.tab !== "action_needed") return false;
  if (!s[channel]) return false;
  const byChannel = n.channelId ? s.channels[n.channelId]?.[channel] : undefined;
  if (byChannel === false) return false;
  const byKind = s.kinds[n.kind]?.[channel];
  if (byKind !== undefined) return byKind;
  if (byChannel === true) return true;
  return channel === "push" ? true : n.waiting;
}

function parseClock(v: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const MINUTE = 60_000;
const DAY_MINUTES = 1440;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock formatter of the time zone; an invalid zone falls back to UTC. */
function wallFormatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    const options: Intl.DateTimeFormatOptions = {
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    };
    try {
      f = new Intl.DateTimeFormat("en-US", { ...options, timeZone: tz });
    } catch {
      f = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
    }
    formatters.set(tz, f);
  }
  return f;
}

function wallMinutes(t: number, tz: string): number {
  const parts = wallFormatter(tz).formatToParts(new Date(t * MINUTE));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) / MINUTE;
}

const offsetAt = (t: number, tz: string) => wallMinutes(t, tz) - t;
const minuteOfDay = (wall: number) => ((wall % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;

/** Bisects DST transitions to find the first local minute outside the quiet window. */
function quietExit(from: number, tz: string, inside: (minute: number) => boolean, end: number): number {
  let t = from;
  for (let hop = 0; hop < 8; hop++) {
    const wall = wallMinutes(t, tz);
    if (!inside(minuteOfDay(wall))) return t;
    const next = t + ((end - minuteOfDay(wall) + DAY_MINUTES) % DAY_MINUTES);
    const offset = offsetAt(t, tz);
    if (offsetAt(next, tz) === offset) return next;
    let lo = t;
    let hi = next;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsetAt(mid, tz) === offset) lo = mid;
      else hi = mid;
    }
    t = hi;
  }
  return t;
}

/** DST-aware quiet end, or null; `start === end` disables quiet hours. */
export function silenceUntil(s: NotificationSettings, tz: string, now: Date): Date | null {
  let until: Date | null = null;
  if (s.dndUntil) {
    const d = new Date(s.dndUntil);
    if (!Number.isNaN(d.getTime()) && d > now) until = d;
  }
  const q = s.quietHours;
  const start = parseClock(q.start);
  const end = parseClock(q.end);
  if (q.enabled && start !== null && end !== null && start !== end) {
    const inside = (m: number) => (start < end ? m >= start && m < end : m >= start || m < end);
    const from = Math.floor((until ?? now).getTime() / MINUTE);
    if (inside(minuteOfDay(wallMinutes(from, tz)))) {
      const quietEnd = new Date(quietExit(from, tz, inside, end) * MINUTE);
      if (!until || quietEnd > until) until = quietEnd;
    }
  }
  return until;
}

export function dueAt(
  channel: "push" | "email",
  n: { critical: boolean },
  s: NotificationSettings,
  tz: string,
  now: Date,
): Date {
  const base =
    channel === "email" ? new Date(now.getTime() + s.emailDelayMinutes * 60_000) : new Date(now.getTime());
  if (n.critical) return base;
  const quiet = silenceUntil(s, tz, base);
  return quiet && quiet > base ? quiet : base;
}

/** Server re-checks open state from `groupKey` on create and tick. */
export type RequestRef =
  | { type: "approval"; id: string }
  | { type: "question"; id: string }
  | { type: "secret"; id: string }
  | { type: "intervention"; id: string }
  | { type: "debate_turn"; debateId: string }
  | { type: "assignment_command"; assignmentId: string; messageId: string }
  | { type: "assignment"; assignmentId: string };

export function requestOf(groupKey: string): RequestRef | null {
  const [head, a, b, c] = groupKey.split(":");
  if (!a) return null;
  switch (head) {
    case "approval":
      return { type: "approval", id: a };
    case "question":
      return { type: "question", id: a };
    case "secret":
      return { type: "secret", id: a };
    case "intervention":
      return { type: "intervention", id: a };
    case "debate_turn":
      return { type: "debate_turn", debateId: a };
    case "assignment":
      if (b === "approval" && c) return { type: "assignment_command", assignmentId: a, messageId: c };
      return { type: "assignment", assignmentId: a };
    default:
      return null;
  }
}

export function notificationWorkState(n: { kind: NotificationKind; waiting: boolean }): WorkStateName | null {
  if (n.waiting) return "blocked_on_you";
  switch (n.kind) {
    case "routine_alert":
    case "desk_delivery_failed":
    case "desk_provider_incident":
      return "failed";
    case "assignment_stopped":
      return "stopped";
    case "assignment_finished":
    case "routine_report":
    case "desk_provider_recovered":
      return "done";
    default:
      return null;
  }
}
