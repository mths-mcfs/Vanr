// Agent runs and their steps.

export type RunStatus =
  | "canceled"
  | "done"
  | "failed"
  | "paused_for_approval"
  | "paused_for_input"
  | "queued"
  | "running";

export interface Run {
  id: string;
  /** Null for a sector's own run (no agent). */
  agentId: string | null;
  blockedRepo: string | null;
  /** Spend: null without view_usage (also the tokens). */
  cachedTokens: number | null;
  channelId: string | null;
  costUsd: number | null;
  createdAt: string;
  error: string | null;
  errorCode: string | null;
  errorVars: Record<string, string | number> | null;
  finishedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  repo: string | null;
  sourceMessageId: string | null;
  status: RunStatus;
  threadId: string | null;
  what: string;
}

export type RunStepKind = "text" | "tool_call" | "tool_result";

export interface RunStep {
  createdAt: string;
  data: {
    commentary?: string;
    content?: string;
    input?: unknown;
    isError?: boolean;
    name?: string;
    /** The command's raw terminal transcript (only its end, when it passed the cap). */
    terminal?: string;
    /** The terminal's start was dropped for the cap. */
    terminalCut?: boolean;
    text?: string;
    toolUseId?: string;
    turn?: number;
  };
  kind: RunStepKind;
  seq: number;
}

/** What a run did, from its stored steps: what the conversation shows to whoever joins mid-run. */
export interface RunActivity {
  approvalId?: string;
  at: string;
  detail?: string;
  kind: "action" | "elicitation" | "error" | "response" | "thought";
  ok?: boolean;
  /** action: the start of the tool's result (up to 2,000 characters). */
  output?: string;
  questionId?: string;
  runId: string;
  seq: number;
  /** action: the command's raw terminal transcript (only its end, when it passed the cap). */
  terminal?: string;
  /** The terminal's start was dropped for the cap. */
  terminalCut?: boolean;
  text?: string;
  tool?: string;
  toolUseId?: string;
}

/** A step of the agent's short plan (`update_plan`). */
export interface RunPlanStep {
  status: "canceled" | "done" | "in_progress" | "pending";
  text: string;
}

export interface ActiveRun {
  /**
   * What the run already did, for whoever joins mid-run: only in a channel's list, for whoever may see the run.
   */
  activities?: RunActivity[];
  agentId: string;
  /** The agent used the browser in this run and did not close it. */
  browser: boolean;
  channelId: string;
  /** Person who asked for this work; null when it came from a routine (schedule, event, email). */
  initiatedBy: string | null;
  lastPingAt: string;
  /** The agent's latest `update_plan` (null without a plan); with `activities` only. */
  plan?: RunPlanStep[] | null;
  runId: string;
  sourceMessageId: string | null;
  startedAt: string;
  status: RunStatus;
  threadId: string | null;
}
