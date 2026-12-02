// Work states and activities. One work state enum for chat, team, assignment, inbox, issue, routine and
// debate; the activity kinds of a run; and the table of tone, icon and text.
//
// The state comes from the server's event (the stored status), never from guessing in the web app. Each
// screen converts its status with the functions below and draws it with WORK_STATE_VISUAL.
//
// No database or Bun dependency: the web app imports this file. The status types are the contract's.
import type {
  AssignmentStatus,
  DebateStatus,
  IssueSessionState,
  JobStatus,
  PlanItemStatus,
  RoutineRunStatus,
  RunStatus,
  WorkStateName,
} from "@vanr/contract";

/**
 * running: an agent working · blocked_on_you: stopped, waiting on a person · stopped: stopped without news
 * (stale) or paused · due: scheduled, with a time · failed: failed · done: done or closed.
 */
export const WORK_STATES = [
  "running",
  "blocked_on_you",
  "stopped",
  "due",
  "failed",
  "done",
] as const satisfies readonly WorkStateName[];

/** Tone of the UI Chip (blue agent, amber waiting on you, green done, red failed). */
type WorkTone = "agent" | "waiting" | "neutral" | "done" | "danger";

interface WorkStateVisual {
  tone: WorkTone;
  /** Icon name from the UI kit (IconName). */
  icon: "sparkle" | "question" | "pause" | "clock" | "warning" | "check";
  /** i18n key of the short label. */
  labelKey: `workState.${WorkStateName}`;
  /** Announce in a polite region when entering this state. */
  announce: boolean;
}

export const WORK_STATE_VISUAL: Record<WorkStateName, WorkStateVisual> = {
  running: { tone: "agent", icon: "sparkle", labelKey: "workState.running", announce: true },
  blocked_on_you: { tone: "waiting", icon: "question", labelKey: "workState.blocked_on_you", announce: true },
  stopped: { tone: "neutral", icon: "pause", labelKey: "workState.stopped", announce: false },
  due: { tone: "neutral", icon: "clock", labelKey: "workState.due", announce: false },
  failed: { tone: "danger", icon: "warning", labelKey: "workState.failed", announce: true },
  done: { tone: "done", icon: "check", labelKey: "workState.done", announce: true },
};

// ---- stored statuses → work state ----

export function runWorkState(status: RunStatus): WorkStateName {
  switch (status) {
    case "queued":
    case "running":
      return "running";
    case "paused_for_input":
    case "paused_for_approval":
      return "blocked_on_you";
    case "failed":
      return "failed";
    case "canceled":
      return "stopped";
    case "done":
      return "done";
  }
}

/** `waitingOnPerson`: a pending decision, review, command or submission (the threads' action-needed rule). */
export function assignmentWorkState(
  status: AssignmentStatus,
  o: { waitingOnPerson: boolean; stale?: boolean },
): WorkStateName {
  if (status === "done") return "done";
  if (status === "canceled") return "stopped";
  if (o.waitingOnPerson || status === "proposed" || status === "wrapping_up") return "blocked_on_you";
  if (status === "paused" || o.stale) return "stopped";
  return "running";
}

export function planItemWorkState(status: PlanItemStatus): WorkStateName {
  switch (status) {
    case "todo":
      return "due";
    case "doing":
      return "running";
    case "blocked_on_you":
      return "blocked_on_you";
    case "done":
      return "done";
    case "dropped":
      return "stopped";
  }
}

export function jobWorkState(status: JobStatus): WorkStateName {
  switch (status) {
    case "queued":
    case "running":
      return "running";
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "interrupted":
    case "canceled":
      return "stopped";
  }
}

/** A skipped routine is just a skip (not "blocked on you"): neutral. Pending or queued has a time to run. */
export function routineRunWorkState(status: RoutineRunStatus): WorkStateName {
  if (status === "failed") return "failed";
  if (status === "skipped") return "stopped";
  if (status === "running") return "running";
  if (status === "pending" || status === "queued") return "due";
  return "done";
}

/**
 * The agent's session tied to an issue (`issue_sessions`). `stale` isn't stored: it is an open session with
 * no news for too long, worked out when read.
 */
export const ISSUE_SESSION_STATES = [
  "pending",
  "active",
  "awaiting_input",
  "complete",
  "error",
  "canceled",
  "stale",
] as const satisfies readonly IssueSessionState[];

export function issueSessionWorkState(state: IssueSessionState): WorkStateName {
  switch (state) {
    case "pending":
    case "active":
      return "running";
    case "awaiting_input":
      return "blocked_on_you";
    case "complete":
      return "done";
    case "error":
      return "failed";
    case "canceled":
    case "stale":
      return "stopped";
  }
}

export function debateWorkState(status: DebateStatus, o: { waitingPerson: boolean }): WorkStateName {
  if (status === "done") return "done";
  if (status === "canceled" || status === "stalled") return "stopped";
  return o.waitingPerson ? "blocked_on_you" : "running";
}

// ---- activities of a run ----

const ACTIVITY_KINDS = ["thought", "action", "elicitation", "response", "error"] as const;
/**
 * thought: the agent's intermediate speech · action: a tool call (with its result) · elicitation: a question or
 * approval for a person · response: the final answer · error: a failure.
 */
type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface Activity {
  kind: ActivityKind;
  runId: string;
  /** Order within the run (the run event's seq). */
  seq: number;
  at: string;
  text?: string;
  /** action: the tool's name, a summary of its input and its result (no result: still running). */
  tool?: string;
  /** action: the call's id, the same as the live `run.tool_call` events'. */
  toolUseId?: string;
  detail?: string;
  ok?: boolean;
  /** action: the start of the result (up to 2,000 characters). */
  output?: string;
  /** action: the command's raw terminal (only its end, past the cap), and whether its start was dropped. */
  terminal?: string;
  terminalCut?: boolean;
  /** elicitation: the linked approval or question. */
  approvalId?: string;
  questionId?: string;
}

/** A stored step (run events). */
export interface StoredStep {
  seq: number;
  kind: "text" | "tool_call" | "tool_result";
  at: string;
  data: {
    text?: string;
    name?: string;
    isError?: boolean;
    toolUseId?: string;
    /** tool_call: what the agent said before calling (it becomes a thought) and the input. */
    commentary?: string;
    input?: unknown;
    /** tool_result: what the tool returned, and the command's raw terminal (only its end, past the cap). */
    content?: string;
    terminal?: string;
    terminalCut?: boolean;
  };
}

/** The tool the agent shows the short plan of its work with. */
export const PLAN_TOOL = "update_plan";
export const PLAN_STEP_STATUSES = ["pending", "in_progress", "done", "canceled"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];
export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

/** The plan in an `update_plan` input (the whole input replaces the plan); null when it isn't one. */
export function planOf(input: unknown): PlanStep[] | null {
  const steps = (input as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return null;
  const out: PlanStep[] = [];
  for (const s of steps) {
    const text = typeof s?.text === "string" ? s.text.trim().slice(0, 200) : "";
    const status = (PLAN_STEP_STATUSES as readonly string[]).includes(s?.status) ? s.status : "pending";
    if (text) out.push({ text, status });
  }
  return out;
}

/** The run's latest plan (its last `update_plan`), or null when the agent made none. */
export function planFromSteps(steps: readonly StoredStep[]): PlanStep[] | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s?.kind === "tool_call" && s.data.name === PLAN_TOOL) return planOf(s.data.input);
  }
  return null;
}

/** A short summary of the input for the tool's line: the first text it has. */
export function toolDetail(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  for (const value of Object.values(input)) {
    if (typeof value === "string" && value.trim()) {
      const v = value.trim().replace(/\s+/g, " ");
      return v.length > 80 ? `${v.slice(0, 79)}…` : v;
    }
  }
  return null;
}

const OUTPUT_PREVIEW = 2000;

/**
 * Activities of a run from its stored steps (the runtime stores them so: what the agent said before a tool goes in
 * that tool_call, and every text step was posted as a message). The commentary becomes a thought; a text, a
 * response; each tool's result joins its action; `ask_user` and `request_approval` become elicitation. The
 * `update_plan` stays out (it is the plan, `planFromSteps`).
 */
export function activitiesFromSteps(runId: string, steps: readonly StoredStep[], failed = false): Activity[] {
  const out: Activity[] = [];
  const byUse = new Map<string, Activity>();
  for (const s of steps) {
    if (s.kind === "text") {
      out.push({ kind: "response", runId, seq: s.seq, at: s.at, text: s.data.text });
    } else if (s.kind === "tool_call") {
      const name = s.data.name ?? "";
      if (s.data.commentary)
        out.push({ kind: "thought", runId, seq: s.seq, at: s.at, text: s.data.commentary });
      if (name === PLAN_TOOL) continue;
      const kind: ActivityKind =
        name === "ask_user" || name === "request_approval" ? "elicitation" : "action";
      const detail = toolDetail(s.data.input);
      const a: Activity = {
        kind,
        runId,
        seq: s.seq,
        at: s.at,
        tool: name,
        ...(s.data.toolUseId ? { toolUseId: s.data.toolUseId } : {}),
        ...(detail ? { detail } : {}),
      };
      if (s.data.toolUseId) byUse.set(s.data.toolUseId, a);
      out.push(a);
    } else {
      const a = s.data.toolUseId ? byUse.get(s.data.toolUseId) : undefined;
      if (a) {
        a.ok = s.data.isError !== true;
        if (s.data.content) a.output = s.data.content.slice(0, OUTPUT_PREVIEW);
        if (s.data.terminal !== undefined) {
          a.terminal = s.data.terminal;
          a.terminalCut = s.data.terminalCut === true;
        }
      }
    }
  }
  if (failed)
    out.push({ kind: "error", runId, seq: (steps.at(-1)?.seq ?? 0) + 1, at: steps.at(-1)?.at ?? "" });
  return out;
}
