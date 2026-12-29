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

/** running · blocked_on_you · stopped (stale/paused) · due · failed · done. */
export const WORK_STATES = [
  "running",
  "blocked_on_you",
  "stopped",
  "due",
  "failed",
  "done",
] as const satisfies readonly WorkStateName[];

type WorkTone = "agent" | "waiting" | "neutral" | "done" | "danger";

interface WorkStateVisual {
  tone: WorkTone;
  icon: "sparkle" | "question" | "pause" | "clock" | "warning" | "check";
  labelKey: `workState.${WorkStateName}`;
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

/** `stale` is computed on read, never stored. */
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

const ACTIVITY_KINDS = ["thought", "action", "elicitation", "response", "error"] as const;
type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface Activity {
  kind: ActivityKind;
  runId: string;
  seq: number;
  at: string;
  text?: string;
  tool?: string;
  toolUseId?: string;
  detail?: string;
  ok?: boolean;
  output?: string;
  terminal?: string;
  terminalCut?: boolean;
  approvalId?: string;
  questionId?: string;
}

export interface StoredStep {
  seq: number;
  kind: "text" | "tool_call" | "tool_result";
  at: string;
  data: {
    text?: string;
    name?: string;
    isError?: boolean;
    toolUseId?: string;
    commentary?: string;
    input?: unknown;
    content?: string;
    terminal?: string;
    terminalCut?: boolean;
  };
}

export const PLAN_TOOL = "update_plan";
export const PLAN_STEP_STATUSES = ["pending", "in_progress", "done", "canceled"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];
export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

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

export function planFromSteps(steps: readonly StoredStep[]): PlanStep[] | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s?.kind === "tool_call" && s.data.name === PLAN_TOOL) return planOf(s.data.input);
  }
  return null;
}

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

/** Commentary becomes thought, tool results join actions, and `update_plan` is excluded. */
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
