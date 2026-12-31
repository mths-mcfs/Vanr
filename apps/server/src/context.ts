import type { ActiveRun, ExecutionPurpose, Message, MessageMeta, Role } from "@vanr/contract";
import type { BudgetScope, UsageLedger, UsageSource } from "@vanr/core/usage";
import type { BlobStore } from "@vanr/engine/blobs";
import type { Db } from "@vanr/engine/db";
import type {
  ImageMediaType,
  ModelContent,
  ModelMessage,
  ModelProvider,
  StopReason,
  ToolSpec,
  Usage,
} from "@vanr/engine/models/types";
import type { Sealer } from "@vanr/engine/seal";
import type { PgSearchIndex } from "@vanr/engine/search-pg";
import type { Context } from "hono";
import type { AgentRow } from "./agents";
import type { AssignmentEngine } from "./assignments/motor";
import type { Verifier } from "./assignments/verify";
import type { Auth } from "./auth";
import type { ChannelRow } from "./channels";
import type { Config } from "./config";
import type { QuestionRow } from "./control";
import { unauthorized } from "./http";
import type { GoogleCalendarApi } from "./integrations/google-calendar";
import type { GuardedConnector } from "./integrations/sql-identity";
import type { Mailer } from "./mailer";
import type { MessageRow } from "./messages";
import type { PushSender } from "./notify/push";
import type { SectorBrowserRuntimePort } from "./processes/browser-runner-port";
import type { ProcessMotor } from "./processes/motor";
import type { AsyncRateLimitStore } from "./rate-limit";
import type { Hub } from "./realtime/hub";
import type { ComputerProvider } from "./runners/cloud-provider";
import type { RunnerHub } from "./runners/hub";
import type { RunEnd, RunFence, RunLimits } from "./runtime/runtime";
import type { ApprovalOutcome, RevisedApproval } from "./runtime/tools";
import type { WikiLive } from "./wiki/collab";
import type { WhiteboardLive } from "./wiki/whiteboard-collab";

export interface AppDeps {
  config: Config;
  db: Db;
  auth: Auth;
  mailer: Mailer;
  blobs: BlobStore;
  localBlobs: BlobStore;
  now: () => Date;
  hub: Hub;
  /** `unindex` must run inside the same transaction that hides or deletes the source. */
  search: PgSearchIndex;
  /** Every model call reserves before executing and settles after. */
  ledger: UsageLedger;
  sealer: Sealer;
  evictCredential?: (credentialId: string) => void;
  fetchExternal: typeof fetch;
  google: GoogleCalendarApi | null;
  sql: GuardedConnector;
  runners: RunnerHub;
  cloud: ComputerProvider | null;
  push: PushSender;
  runtime: RuntimePort;
  wikiLive: WikiLive;
  whiteboardLive?: WhiteboardLive;
  testModelFor: (
    workspaceId: string,
  ) => Promise<(agent: Pick<AgentRow, "credentialId" | "harnessKind">) => boolean>;
  assignmentEngine: AssignmentEngine;
  assignmentVerifier?: Verifier;
  /** Unset in hand-built test deps (process routes return 503). */
  processes?: ProcessMotor;
  sectorBrowser?: SectorBrowserRuntimePort;
  rateLimitStore?: AsyncRateLimitStore;
}

export interface CompleteInput {
  agent: AgentRow;
  initiatedBy: string | null;
  system: string;
  prompt: string;
  images?: { mediaType: ImageMediaType; data: string }[];
  what: string;
  maxTokens?: number;
  source: UsageSource;
  scopes?: readonly BudgetScope[];
  assignmentId?: string;
  debateId?: string;
  sourceChannelId?: string | null;
  timeoutMs?: number;
  model?: string;
  channelId?: string | null;
  processRunId?: string;
  sectorId?: string;
  purpose?: ExecutionPurpose;
}

export interface SectorCompleteInput {
  workspaceId: string;
  sectorId: string;
  initiatedBy: string | null;
  system: string;
  prompt: string;
  images?: { mediaType: ImageMediaType; data: string }[];
  what: string;
  model?: string | null;
  maxTokens?: number;
  source: UsageSource;
  purpose?: ExecutionPurpose;
  scopes?: readonly BudgetScope[];
  processRunId?: string;
  debateId?: string | null;
  sourceChannelId?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type CompleteResult =
  | { ok: true; text: string; runId: string; costUsd?: number }
  | {
      ok: false;
      code: "budget" | "routine_budget" | "failed" | "personal_plan";
      error: string;
      scope?: BudgetScope["kind"];
      costUsd?: number;
    };

export type ModelToolUse = Extract<ModelContent, { type: "tool_use" }>;

interface ModelTurnBase {
  initiatedBy: string | null;
  system: string;
  messages: ModelMessage[];
  tools?: ToolSpec[];
  what: string;
  maxTokens?: number;
  source: UsageSource;
  purpose?: ExecutionPurpose;
  scopes?: readonly BudgetScope[];
  sourceChannelId?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  model?: string | null;
  processRunId?: string;
  invokeTool?: (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>;
}

export interface AgentModelTurnInput extends ModelTurnBase {
  agent: AgentRow;
  assignmentId?: string;
  debateId?: string;
  channelId?: string | null;
  sectorId?: string;
}

export interface SectorModelTurnInput extends ModelTurnBase {
  agent?: null;
  workspaceId: string;
  sectorId: string;
  debateId?: string | null;
}

export type ModelTurnInput = AgentModelTurnInput | SectorModelTurnInput;

export type ModelTurnResult =
  | {
      ok: true;
      runId: string;
      content: ModelContent[];
      raw: unknown;
      text: string;
      toolUses: ModelToolUse[];
      stop: StopReason;
      usage: Usage;
      costUsd: number;
    }
  | {
      ok: false;
      code: "budget" | "routine_budget" | "failed" | "personal_plan" | "canceled";
      error: string;
      scope?: BudgetScope["kind"];
      costUsd: number;
      usage?: Usage;
      runId?: string;
    };

export interface RuntimePort {
  /** Registers background work awaited by `settle`; errors are logged. */
  track(work: Promise<unknown>, what: string): void;
  settle(): Promise<void>;
  /** Runs a text completion outside a conversation, reserving against caps first. */
  complete(input: CompleteInput): Promise<CompleteResult>;
  modelTurn(input: ModelTurnInput): Promise<ModelTurnResult>;
  completeForSector(input: SectorCompleteInput): Promise<CompleteResult>;
  /** Runs an agent message; joins any live run in the same conversation unless `limits` is set. */
  runFor(input: {
    agent: AgentRow;
    channel: ChannelRow;
    trigger: MessageRow;
    replyMeta?: MessageMeta;
    /** Hard caps; disables joining an already-live run (`busy`). */
    limits?: RunLimits;
    /** Fencing token rejecting stale attempts (`fenced`). */
    fence?: RunFence;
    /** Re-checked once admitted; false aborts as `fenced`. */
    admit?: () => Promise<boolean>;
  }): Promise<
    | { ok: true; runId: string; done: Promise<void> }
    | { ok: false; code: "budget" | "personal_plan" | "busy" | "fenced" | "archived" }
  >;
  activeRun(agentId: string, channelId: string, threadId: string | null): string | null;
  activeRunCount?(): number;
  activeRuns(filter: { workspaceId: string; channelId?: string }): ActiveRun[];
  liveRun(runId: string): { workspaceId: string; channelId: string } | null;
  liveInfo(runId: string): { initiatedBy: string | null; ownerUserId: string } | null;
  draftRuns(workspaceId: string, agentId: string): { runId: string; draftFor: string; ownerUserId: string }[];
  cancel(runId: string, actorUserId: string | null, fence?: RunFence): boolean;
  dropFences(match: { key: string } | { prefix: string }): void;
  onRunEnd(listener: (end: RunEnd) => void): void;
  /** Dispatches after a person posts; `delivery: "now"` joins a live run, `"queue"` waits. */
  onPersonMessage(input: {
    workspaceId: string;
    channel: ChannelRow;
    message: Message;
    delivery?: "now" | "queue";
  }): Promise<void>;
  messageChanged(row: MessageRow): void;
  steerNow(messageId: string): Promise<boolean>;
  providerForWorkspace(workspaceId: string): Promise<ModelProvider | { error: string }>;
  providerForSector(
    workspaceId: string,
    sectorId: string,
    model: string | null,
    credentialIdOverride?: string | null,
    expectedWorkspacePrimaryId?: string | null,
  ): Promise<ModelProvider | { error: string }>;
  isBusy(agentId: string): boolean;
  busyAgents(): Set<string>;
  awaitsApproval(approvalId: string): boolean;
  resolveApproval(approvalId: string, outcome: ApprovalOutcome): boolean;
  reviseApproval(
    approvalId: string,
    edits: Record<string, unknown>,
  ): Promise<RevisedApproval | { error: string; code?: string } | null>;
  /** Answers an open question and wakes the run; returns `not_asked` if unauthorized. */
  answerQuestion(
    questionId: string,
    answer: string,
    actorUserId: string,
  ): Promise<QuestionRow | "not_asked" | null>;
  wakeAt(at: Date): void;
}

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export interface WorkspaceMember {
  workspaceId: string;
  userId: string;
  role: Role;
  handle: string;
}

export type AppEnv = {
  Bindings: {
    remoteAddress?: string | null;
  };
  Variables: {
    deps: AppDeps;
    user: SessionUser | null;
    sessionId: string | null;
    member: WorkspaceMember | null;
  };
};

export type Ctx = Context<AppEnv>;

export function requireUser(c: Ctx): SessionUser {
  const user = c.get("user");
  if (!user) throw unauthorized();
  return user;
}
