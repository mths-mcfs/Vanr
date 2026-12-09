// Routines: schedules, triggers, policies, versions and runs.

import type { ActorRef } from "./common.ts";

export type Weekday = "FR" | "MO" | "SA" | "SU" | "TH" | "TU" | "WE";

export interface RecurrenceRule {
  byMonth?: number[];
  byMonthDay?: number[];
  bySetPos?: number[];
  count?: number;
  freq: "daily" | "hourly" | "minutely" | "monthly" | "weekly" | "yearly";
  interval?: number;
  start?: string;
  times?: string[];
  timezone: string;
  until?: string;
  weekdays?: Weekday[];
}

/** Email trigger filter: every condition present must match. */
export interface RoutineEmailFilter {
  /** Addresses or @domains. */
  from?: string[];
  subject?: string;
  text?: string;
}

/**
 * Event trigger filter: every condition present must match, and an event that doesn't pass doesn't even wake the
 * agent.
 */
export interface RoutineEventFilter {
  /** Who did it: `person:<id>` or `agent:<id>`; any one of the list. */
  authors?: string[];
  /** The event has one of these labels (an issue's). */
  labels?: string[];
  /** A regular expression over the title and the text, case-insensitive. */
  match?: string;
}

export type RoutineTrigger =
  | { kind: "schedule"; rule: RecurrenceRule }
  | { at: string; kind: "once"; timezone: string }
  | { event: string; filter?: RoutineEventFilter; kind: "event" }
  | {
      accountId: string;
      filter?: RoutineEmailFilter;
      folder: string;
      kind: "email";
      /** Response only: the mailbox went down or was disconnected. */
      status?: "active" | "disconnected" | "reauth_required";
    }
  | { kind: "webhook" };

export type RoutineTarget =
  | { channelId: string; kind: "channel" }
  | { kind: "dm" }
  | { kind: "file" }
  | {
      /** The agents at the table of a debate routine made before sectors sat at debates; empty with `sectorIds`. */
      agentIds: string[];
      kind: "debate";
      roundLimit: number;
      /** Sectors seated at the debate, each arguing from its own official policies. */
      sectorIds?: string[];
    }
  | { kind: "conversation" }
  | ProcessRoutineTarget;

/** A routine that starts a process run of the routine's sector, with an input mapped from the fire. */
export type ProcessRoutineTarget = {
  /** Run input built from the fire: input field to a path in the fire's payload (`event.payload.rowId`). */
  inputMapping: Record<string, string>;
  kind: "process";
  processId: string;
};

/**
 * `pending`: registered, waiting its turn; `queued`: waiting for the previous one to finish or for the
 * retry time; `running`: running. The rest are final.
 */
export type RoutineRunStatus = "failed" | "ok" | "pending" | "queued" | "running" | "silent" | "skipped";

/**
 * What triggered the run. `test`: a test run, where writes don't run and become "would do"; `replay`: again, with
 * an earlier run's payload.
 */
export type RoutineRunTrigger =
  | "email"
  | "event"
  | "manual"
  | "once"
  | "replay"
  | "retry"
  | "schedule"
  | "test"
  | "webhook";

/**
 * Routine rules. `missed`: a slot missed beyond the window (server down) is skipped or runs once;
 * `overlap`: a trigger while the previous run is still going is skipped or waits (at most one queued).
 * Hard limits per run: spend (USD), model turns and minutes. A failure runs again up to `retries` times,
 * with growing backoff; after `pauseAfterFailures` consecutive failed runs the routine pauses itself
 * (0 turns this off). `alert`: where the agent says a run failed (the owner's DM, the routine's channel, or only
 * the notification). `review`: every write of a run waits for a person to approve it in the control center.
 */
export interface RoutinePolicy {
  alert: "channel" | "dm" | "off";
  maxCostUsd: number;
  maxMinutes: number;
  maxSteps: number;
  missed: "once" | "skip";
  missedWindowMin: number;
  overlap: "queue" | "skip";
  pauseAfterFailures: number;
  retries: number;
  review: boolean;
}

/** What a version of the routine holds (and its draft). */
export interface RoutineContent {
  /** Null only for a sector's process routine. */
  agentId: string | null;
  name: string;
  policy: RoutinePolicy;
  prompt: string;
  target: RoutineTarget;
  triggers: RoutineTrigger[];
}

/** An edit not published yet: a test run can run it. */
export interface RoutineDraft extends RoutineContent {
  /** The published version the draft was edited over: publishing it after another version answers 409. */
  baseVersion: number;
  /** Changes on every save: an editor saves or publishes over the draft it opened, or gets 409. */
  revision: string;
  updatedAt: string;
  updatedBy: string;
}

export interface RoutineVersion {
  author: ActorRef;
  /** Null for a viewer who may not read it (only editors who read where it answers do). */
  content: RoutineContent | null;
  createdAt: string;
  n: number;
  /** Restoring publishes a new version with this one's content. */
  restoredFrom: number | null;
}

export interface Routine {
  id: string;
  active: boolean;
  /** Null only for a sector's process routine. */
  agentId: string | null;
  createdAt: string;
  createdBy: string;
  /** The unpublished edit, only for whoever may change the routine. */
  draft: RoutineDraft | null;
  lastRun: { at: string; status: RoutineRunStatus } | null;
  name: string;
  nextFireAt: string | null;
  /** Why it turned itself off (`failures`: N failures in a row). */
  pausedReason: "failures" | null;
  policy: RoutinePolicy;
  prompt: string;
  recentFires: { at: string; status: RoutineRunStatus }[];
  running: boolean;
  /** Sector the routine runs for: its pause stops the routine. */
  sectorId?: string | null;
  target: RoutineTarget;
  /** The first trigger (the same as `triggers[0]`). */
  trigger: RoutineTrigger;
  triggers: RoutineTrigger[];
  /** The published version (the one that runs). */
  version: number;
  /** The webhook already has a secret (the secret itself is shown only once, in `webhookSecret`). */
  webhookHasSecret: boolean;
  /** Webhook address. Not a credential: the request must be signed with the secret. */
  webhookUrl: string | null;
}

/** What a routine is made of, as the screen sends it. */
export interface RoutineFields {
  /** Null only for a sector's process routine. */
  agentId: string | null;
  name?: string;
  policy?: Partial<RoutinePolicy>;
  prompt: string;
  target: RoutineTarget;
  /** One trigger: the same as `triggers: [trigger]`. */
  trigger?: RoutineTrigger;
  /** Up to 8: at most one schedule, one email and one webhook; events, any number. */
  triggers?: RoutineTrigger[];
}

export interface RoutineInput extends RoutineFields {
  /** Creating it enabled is an explicit choice; without it the routine starts paused. */
  active?: boolean;
}

/**
 * An edit. `version`: the one the screen edited; if another edit published first, 409 `routine.changed`.
 * `draftRevision`: the draft the screen opened, published and cleared in the same request (another draft: 409).
 */
export type RoutinePatch = Partial<RoutineInput> & { version?: number; draftRevision?: string };

/**
 * A draft: the fields that change, over the current draft (or the published content). `version` and
 * `draftRevision` are what the screen opened (`null`: no draft); a newer version or another draft answers 409.
 */
export type RoutineDraftBody = Partial<RoutineFields> & { version?: number; draftRevision?: string | null };

export interface RoutineRun {
  id: string;
  at: string;
  attempt: number;
  /** The session: channel and thread where the agent worked, the message and the run. */
  channelId: string | null;
  finishedAt: string | null;
  messageId: string | null;
  /** When the retry or the queued run happens. */
  notBefore: string | null;
  /** Reason for the skip or failure: missed, overlap, paused, budget, routine_budget, step_limit, time_limit, interrupted, busy... */
  reason: string | null;
  runId: string | null;
  /** Scheduled time (schedule and "once"). */
  scheduledFor: string | null;
  startedAt: string | null;
  status: RoutineRunStatus;
  summary: string | null;
  summaryKey: string | null;
  summaryVars: Record<string, string | number> | null;
  threadId: string | null;
  trigger: RoutineRunTrigger | null;
  /** The routine's version it ran with. */
  version: number | null;
  /** A replay: the run the payload came from. */
  replayOf: string | null;
  /** A test run: what the run would do (none of it ran). */
  wouldDo: RoutineWouldDo[] | null;
}

export interface RoutineWouldDo {
  decision: "allow" | "ask" | "deny";
  effect: "K0" | "K1" | "K2" | "K3";
  title: string;
  tool: string;
}

/** A test run: an example of what the trigger would bring (a webhook's body, an email, an event). */
export interface RoutineTestBody {
  /** Test the draft (default: the draft when there is one, otherwise the published version). */
  draft?: boolean;
  /** The client's key: the same click repeated runs once. */
  key?: string;
  sample?: string;
}

/** What a test run or a replay answers: the routine, and the run it recorded. */
export type RoutineStarted = Routine & { runId: string | null };

export interface RuleInfo {
  code: string | null;
  description: string | null;
  error: string | null;
  ok: boolean;
  rule: RecurrenceRule | null;
  upcomingFireTimes: string[];
}

export interface ScheduleParse {
  description: string | null;
  error: string | null;
  ok: boolean;
  trigger: RoutineTrigger | null;
  upcomingFireTimes: string[];
}

/**
 * Cost of running the routine. `upToUsd`: the cap when there is one (document: one call; debate: the
 * debate's cap); a conversation in a channel has no fixed cap. `recent`: what the latest runs actually
 * cost, from the ledger, counting only the runs the person sees; null without view_usage.
 */
export interface RoutineEstimate {
  calls: number | null;
  recent: { avgUsd: number; maxUsd: number; runs: number } | null;
  upToUsd: number | null;
}

/** The webhook's address and secret; the secret is shown only in this answer. */
export interface RoutineWebhookSecret {
  secret: string;
  url: string;
}

/** What the webhook answers: the execution it recorded, or the same message seen before. */
export type RoutineWebhookResult = { ok: true; runId: string } | { duplicate: true; ok: true };

/** "Run now". With the client's key, the same request repeated (a double click, a resend) runs once. */
export interface RoutineRunBody {
  key?: string;
}

export interface RoutineVersions {
  versions: RoutineVersion[];
}

export interface RoutineDuplicateBody {
  name?: string;
}

export interface ParseScheduleBody {
  phrase: string;
  timezone: string;
}

export interface ParseRuleBody {
  phrase: string;
  timezone?: string;
}

export interface DescribeRuleBody {
  rule: RecurrenceRule;
}
