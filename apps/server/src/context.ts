import type { ActiveRun, Message, MessageMeta, Role } from "@vanr/contract";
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
import type { BudgetScope, UsageLedger, UsageSource } from "@vanr/engine/usage";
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
import type { ProcessMotor } from "./processes/motor";
import type { PushSender } from "./push";
import type { Hub } from "./realtime/hub";
import type { ComputerProvider } from "./runners/cloud-provider";
import type { RunnerHub } from "./runners/hub";
import type { RunEnd, RunFence, RunLimits } from "./runtime/runtime";
import type { ApprovalOutcome, RevisedApproval } from "./runtime/tools";
import type { WhiteboardLive } from "./whiteboard-collab";
import type { WikiLive } from "./wiki-collab";

/** Everything the routes need. */
export interface AppDeps {
  config: Config;
  db: Db;
  auth: Auth;
  mailer: Mailer;
  /** Files; the Drive's go to the workspace's S3 once it configured one. */
  blobs: BlobStore;
  /** The server's own storage (the source of a migration to S3). */
  localBlobs: BlobStore;
  now: () => Date;
  /** Real time: who is connected and where each event goes. */
  hub: Hub;
  /**
   * The search index (Postgres). Whoever saves a source calls `reindex`, which reads the source back from the
   * database (search-index.ts); whoever hides it calls `unindex` in the same transaction.
   */
  search: PgSearchIndex;
  /**
   * Usage ledger and cap: every model call reserves before and records after. Routines, assignments,
   * debates and teams use it through here, with their own scopes.
   */
  ledger: UsageLedger;
  /** Cipher of the API keys kept in the database. */
  sealer: Sealer;
  /** Drops a credential's cached decrypted provider client after rotation, revocation or purge. */
  evictCredential?: (credentialId: string) => void;
  /** Outgoing requests (GitHub). Tests replace it with a fake one. */
  fetchExternal: typeof fetch;
  /** Google Calendar, with the OAuth client of the Google sign-in; null without one (the sync stays off). */
  google: GoogleCalendarApi | null;
  /** Connection to the databases workspaces connect (a real Postgres; PGlite in the tests), in guarded sessions. */
  sql: GuardedConnector;
  /** Paired runners connected now and the RPC with them. */
  runners: RunnerHub;
  /** The cloud machine (locked off until #180; a fake one in tests); null = only paired runners. */
  cloud: ComputerProvider | null;
  /** Web Push (VAPID): public key and encrypted sending. */
  push: PushSender;
  /** Agents: routing, runs and reminders, as the modules outside runtime/ see them. */
  runtime: RuntimePort;
  /** The wiki's live sessions (wiki-collab): every saved version reaches the open editors. */
  wikiLive: WikiLive;
  /** Collaborative Excalidraw whiteboard rooms: broadcasts live scene updates and version bumps. */
  whiteboardLive?: WhiteboardLive;
  /** For each agent of the workspace, whether the test model answers it now (no key). */
  testModelFor: (
    workspaceId: string,
  ) => Promise<(agent: Pick<AgentRow, "credentialId" | "harnessKind">) => boolean>;
  /** The loop of each open assignment (assignments/motor): on Postgres a DBOS workflow, on PGlite in memory. */
  assignmentEngine: AssignmentEngine;
  /** Tests: the verifier in place of the model's (a clean-context agent through `runtime.complete`). */
  assignmentVerifier?: Verifier;
  /**
   * The process motor (processes/motor): launches and wakes process runs. Unset in deps a test builds by hand;
   * the process routes then answer 503 and a sector's resume wakes no run.
   */
  processes?: ProcessMotor;
}

/** What `RuntimePort.complete` asks for: a text from an agent outside a conversation. */
export interface CompleteInput {
  agent: AgentRow;
  /** Who asked (a routine, a debate). A personal-plan agent only serves whoever paired its runner. */
  initiatedBy: string | null;
  system: string;
  prompt: string;
  /** Images before the request's text (evidence screenshots). They count in the reservation by their size. */
  images?: { mediaType: ImageMediaType; data: string }[];
  what: string;
  maxTokens?: number;
  /** The feature that pays for the call in the ledger (required: without it the line has no owner). */
  source: UsageSource;
  /** Caps beyond the agent's month (e.g. `routine_run`, `debate`, `assignment`). */
  scopes?: readonly BudgetScope[];
  /** The assignment that pays for the call (it goes into the ledger line). */
  assignmentId?: string;
  /** A debate's turn or synthesis: the run follows the debate's visibility (and hides while it is anonymous). */
  debateId?: string;
  /** The channel the request came from: whoever doesn't read it sees the run without the `what`. */
  sourceChannelId?: string | null;
  /** The call's time limit (default 15 min). */
  timeoutMs?: number;
  /** Claude model of a product call, in place of the agent's; another provider answers it with its utility model. */
  model?: string;
  /** The channel the spend belongs to: it goes into the ledger and into the channel's cap. */
  channelId?: string | null;
  /** A process step's call: the run row carries the process run and its sector (the step links it by them). */
  processRunId?: string;
  sectorId?: string;
}

/**
 * What `RuntimePort.completeForSector` asks for: a text from a sector itself, with no agent (a process step, a sector
 * seated at a debate). It runs on the sector's execution profile and pays from the workspace's month and the sector's.
 */
export interface SectorCompleteInput {
  workspaceId: string;
  sectorId: string;
  /** Who asked (the person who started the process, or null for a schedule). */
  initiatedBy: string | null;
  system: string;
  prompt: string;
  images?: { mediaType: ImageMediaType; data: string }[];
  what: string;
  /** The step's own model; without it, the sector's profile model, then the fast model of the provider that answers. */
  model?: string | null;
  /** Without it, the sector's profile cap, then 4000. */
  maxTokens?: number;
  /** The feature that pays for the call in the ledger. */
  source: UsageSource;
  /** Caps beyond the workspace's and the sector's month (e.g. `routine_run`). */
  scopes?: readonly BudgetScope[];
  /** A process step's call: the run row carries the process run. */
  processRunId?: string;
  /** A debate turn's call: the run row carries the debate, so its cost counts in the debate's metrics. */
  debateId?: string | null;
  /** The channel the call answers in: a run from a private channel stays hidden from people outside it. */
  sourceChannelId?: string | null;
  /** The call's time limit (default 15 min). */
  timeoutMs?: number;
  /** Caller cancellation signal (combined with `timeoutMs`). */
  signal?: AbortSignal;
}

export type CompleteResult =
  | { ok: true; text: string; runId: string; costUsd?: number }
  | {
      ok: false;
      code: "budget" | "routine_budget" | "failed" | "personal_plan";
      error: string;
      /** Which cap rejected it (only on `budget` and `routine_budget`). */
      scope?: BudgetScope["kind"];
      /** Settled cost when the provider billed before failing (0 when unbilled or refused before calling). */
      costUsd?: number;
    };

export type ModelToolUse = Extract<ModelContent, { type: "tool_use" }>;

interface ModelTurnBase {
  /** Who asked (a subagent, routine, process step, etc.). A personal-plan agent only serves whoever paired its runner. */
  initiatedBy: string | null;
  system: string;
  messages: ModelMessage[];
  tools?: ToolSpec[];
  what: string;
  maxTokens?: number;
  /** The feature that pays for the call in the ledger (required: without it the line has no owner). */
  source: UsageSource;
  /** Caps beyond the payer's own month (e.g. `workspaceBudgetScope`, `routine_run`, `debate`, `assignment`). */
  scopes?: readonly BudgetScope[];
  sourceChannelId?: string | null;
  /** The call's time limit (default 15 min). */
  timeoutMs?: number;
  /** Caller cancellation signal (combined with `timeoutMs`). */
  signal?: AbortSignal;
  /** Model override (for an agent, utility model on its provider; for a sector, step model over profile model). */
  model?: string | null;
  processRunId?: string;
}

/** One bounded, budget-reserved model turn for an agent. */
export interface AgentModelTurnInput extends ModelTurnBase {
  agent: AgentRow;
  assignmentId?: string;
  debateId?: string;
  channelId?: string | null;
  sectorId?: string;
}

/** One bounded, budget-reserved model turn for a sector itself (no agent), billed to workspace + sector caps. */
export interface SectorModelTurnInput extends ModelTurnBase {
  agent?: null;
  workspaceId: string;
  sectorId: string;
  debateId?: string | null;
}

/** What `RuntimePort.modelTurn` asks for: one bounded, budget-reserved model turn with optional tools (agent or sector). */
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
      /** Which cap rejected it (only on `budget` and `routine_budget`). */
      scope?: BudgetScope["kind"];
      /** Settled cost when the provider billed before failing (0 when unbilled or refused before calling). */
      costUsd: number;
      /** Usage reported by the provider when it billed before failing. */
      usage?: Usage;
      runId?: string;
    };

/** The agent runtime (runtime/runtime) as the modules outside runtime/ call it. Each method says who calls it. */
export interface RuntimePort {
  /**
   * Background work that `settle` also waits for; its error is logged and breaks nothing. Callers:
   * the notification queue, agent-lab, debates, routines and memory-consolidation, mail-trigger
   * and routes/routines, the assignment engine.
   */
  track(work: Promise<unknown>, what: string): void;
  /** Waits until every run and every background work ended (tests and shutdown). Caller: the debate harness. */
  settle(): Promise<void>;
  /**
   * Asks an agent for a text outside a conversation (a debate turn, a synthesis, a routine that writes a
   * file), reserving on the caps first. Callers: agent-lab, debates, routines, memory-consolidation and
   * the assignment verifier, agent-builder and skill-drafts.
   */
  complete(input: CompleteInput): Promise<CompleteResult>;
  /**
   * Runs one bounded, budget-reserved model turn with explicit messages, tools, signal and budget scopes,
   * returning content blocks, tool calls, usage, and settled cost even on billed failures.
   */
  modelTurn(input: ModelTurnInput): Promise<ModelTurnResult>;
  /**
   * Asks a sector itself for a text, with no agent: its execution profile picks the model and the credential (which
   * must still be granted to the sector), and the call reserves on the workspace's month and the sector's cap first.
   * Callers: the process executors and sector debates.
   */
  completeForSector(input: SectorCompleteInput): Promise<CompleteResult>;
  /**
   * Runs the agent for one message without a mention (a scheduled routine); a message for a conversation
   * the agent is already running in goes into that run. Callers: routines, the assignment engine.
   */
  runFor(input: {
    agent: AgentRow;
    channel: ChannelRow;
    trigger: MessageRow;
    replyMeta?: MessageMeta;
    /** The run's hard caps. With them, the message doesn't go into a run already live in the conversation (`busy`). */
    limits?: RunLimits;
    /** The attempt's fencing token: a late attempt older than one already seen is turned away (`fenced`). */
    fence?: RunFence;
    /** Read once the run took the message: false (the work is no longer this attempt's) stops it, `fenced`. */
    admit?: () => Promise<boolean>;
  }): Promise<
    | { ok: true; runId: string; done: Promise<void> }
    | { ok: false; code: "budget" | "personal_plan" | "busy" | "fenced" | "archived" }
  >;
  /** The agent's active run in that conversation. Callers: assignments/engine and the assignment engine. */
  activeRun(agentId: string, channelId: string, threadId: string | null): string | null;
  /** Live runs of the workspace (or of one channel). Caller: routes/agents. */
  activeRuns(filter: { workspaceId: string; channelId?: string }): ActiveRun[];
  /** Where a live run is. Caller: the assignment engine. */
  liveRun(runId: string): { workspaceId: string; channelId: string } | null;
  /** What `mayStopRun` reads of a live run: its initiator and the agent's owner. Caller: routes/agents. */
  liveInfo(runId: string): { initiatedBy: string | null; ownerUserId: string } | null;
  /** The agent's live private draft runs: whose draft and the agent's owner. Caller: routes/agents. */
  draftRuns(workspaceId: string, agentId: string): { runId: string; draftFor: string; ownerUserId: string }[];
  /** Stops the run; false when it had already ended. Callers: assignments/engine, the assignment engine and routes/agents. */
  cancel(runId: string, actorUserId: string | null, fence?: RunFence): boolean;
  /** Forgets the fences of finished work: the key itself, or every key under `prefix`. Caller: the assignment engine. */
  dropFences(match: { key: string } | { prefix: string }): void;
  /** Tells the end of every run (after its status is saved). Caller: the assignment engine. */
  onRunEnd(listener: (end: RunEnd) => void): void;
  /**
   * Called after a person posts; doesn't wait for the runs. With a live run in the conversation, `delivery` `now`
   * (the default) joins it and `queue` waits for its end. Callers: assignments/core and routes/chat.
   */
  onPersonMessage(input: {
    workspaceId: string;
    channel: ChannelRow;
    message: Message;
    delivery?: "now" | "queue";
  }): Promise<void>;
  /** A message was edited or deleted: a run that hasn't read it yet reads the new text or drops it. Caller: messages. */
  messageChanged(row: MessageRow): void;
  /** A queued message joins its live runs now; false when it no longer waits. Caller: routes/chat. */
  steerNow(messageId: string): Promise<boolean>;
  /** The workspace's provider (its default credential or the platform's), before the agent exists. Caller: agent-builder. */
  providerForWorkspace(workspaceId: string): Promise<ModelProvider | { error: string }>;
  /**
   * The provider a sector's own calls run on (its profile's granted credential, else the workspace's), checked against
   * `model` when one is named; none for an archived sector or a credential no longer granted. Caller: the desk runtime.
   */
  providerForSector(
    workspaceId: string,
    sectorId: string,
    model: string | null,
  ): Promise<ModelProvider | { error: string }>;
  /** Whether the agent is in a run now. Caller: routes/agents. */
  isBusy(agentId: string): boolean;
  /** The agents in a run now. Caller: routes/agents. */
  busyAgents(): Set<string>;
  /** Whether a run waits on this approval. Caller: routes/control. */
  awaitsApproval(approvalId: string): boolean;
  /** The route decided: wakes the waiting run; false when no run waits. Caller: routes/control. */
  resolveApproval(approvalId: string, outcome: ApprovalOutcome): boolean;
  /**
   * The person edited the approval before deciding: the run validates and returns the new effect, or the
   * error the route answers as 400; null when no run waits. Caller: routes/control.
   */
  reviseApproval(
    approvalId: string,
    edits: Record<string, unknown>,
  ): Promise<RevisedApproval | { error: string; code?: string } | null>;
  /**
   * Answers an open question and wakes the run; null when it was no longer open, `not_asked` when the actor may
   * not answer it now (rule A3). Caller: routes/control.
   */
  answerQuestion(
    questionId: string,
    answer: string,
    actorUserId: string,
  ): Promise<QuestionRow | "not_asked" | null>;
  /** Delivers the send queue at `at` without waiting for the next sweep. Caller: outbox. */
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
    /** Set by the middleware of /api/v1/workspaces/:workspaceId. */
    member: WorkspaceMember | null;
  };
};

export type Ctx = Context<AppEnv>;

export function requireUser(c: Ctx): SessionUser {
  const user = c.get("user");
  if (!user) throw unauthorized();
  return user;
}
