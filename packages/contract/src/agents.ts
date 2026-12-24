// Agents: profile, harness, models, credentials, teams, actions, inbox and reminders.

import type { AgentBody, AgentExtra, AgentInk, AgentMouth } from "./agent-appearance.ts";
import type { ReplyMode } from "./chat.ts";
import type { ActorRef } from "./common.ts";
import type { RunStatus } from "./runs.ts";

export type AgentRole =
  | "assistant"
  | "content"
  | "custom"
  | "data"
  | "dev"
  | "finance"
  | "marketing"
  | "ops"
  | "people"
  | "pm"
  | "qa"
  | "research"
  | "sales"
  | "support";

export interface AgentAppearance {
  adornment: string;
  /** Optional: an agent saved before bodies existed has none. */
  body?: AgentBody;
  color: string;
  extra?: AgentExtra;
  eyes: string;
  /** Optional: an agent saved before inks existed has none, and is drawn dark. */
  ink?: AgentInk;
  mouth?: AgentMouth;
}

export interface AgentAudience {
  mode: "everyone" | "owner" | "people";
  userIds: string[];
}

export type HarnessExecutor =
  | "claude_code"
  | "codex"
  | "antigravity"
  | "acp"
  | "opencode"
  | "cursor"
  | "cline"
  | "copilot"
  | "hermes";

export const HARNESS_EXECUTORS = [
  "claude_code",
  "codex",
  "antigravity",
  "acp",
  "opencode",
  "cursor",
  "cline",
  "copilot",
  "hermes",
] as const satisfies readonly HarnessExecutor[];

export type HarnessKind = "model" | HarnessExecutor;

export interface AgentHarnessRef {
  environment: string | null;
  kind: HarnessKind;
  /** The model of this harness; empty when Claude Code or Codex picks its own. */
  model: string;
  /** The model's name, whoever is looking; null when the harness picks it or it has no known name. */
  modelLabel: string | null;
}

/** Advisor: the agent's model asks a more capable one in the middle of an answer. */
export interface AgentAdvisor {
  /** Advisor calls per model call (1 to 5). */
  maxUses: number;
  model: string;
}

export interface Agent {
  id: string;
  advisor: AgentAdvisor | null;
  appearance: AgentAppearance;
  archivedAt: string | null;
  audience: AgentAudience;
  busy: boolean;
  createdAt: string;
  handle: string;
  harness: AgentHarnessRef;
  instructions: string;
  /** The workspace's Principal Agent: its one active agent. */
  isPrimary?: boolean;
  model: string;
  name: string;
  ownerUserId: string;
  reachable: boolean;
  role: AgentRole;
  /** No Anthropic key (workspace or platform): the test model is answering for the agent right now. */
  testModel: boolean;
}

export interface AgentChannel {
  id: string;
  /** Public channel: the answer becomes a draft only the person who asked sees. */
  draftFirst: boolean;
  replyMode: ReplyMode;
}

export interface AgentDetail extends Agent {
  budgetInherited: boolean;
  /** Spend and budget: null for whoever can't `view_usage`. */
  budgetPerMonthUsd: number | null;
  budgetSpentPct: number | null;
  channels: AgentChannel[];
  costThisMonthUsd: number | null;
  credentialId: string | null;
  inheritedBudgetUsd: number | null;
  monthRuns: number | null;
  monthTokens: number | null;
  queuedApprovals: number;
}

export type HarnessUnavailableReason =
  | "exec_off"
  | "no_environment"
  | "not_installed"
  | "not_logged_in"
  | "outdated"
  | "personal_plan"
  | "runner_old"
  | "tool_off";

export interface HarnessOption {
  available: boolean;
  defaultModel: string;
  kind: HarnessKind;
  models: { label: string; recommended?: boolean; value: string }[];
  reason: HarnessUnavailableReason | null;
}

export interface AgentHarness {
  environment: string | null;
  fallback: boolean;
  harness: HarnessKind;
  options: HarnessOption[];
  resolvedModel: string;
  runners: { name: string; online: boolean; options: HarnessOption[]; runnerId: string }[];
}

/** Whose API a credential opens, and whose models it runs. */
export type CredentialProvider =
  | "anthropic"
  | "openai"
  | "google"
  | "openrouter"
  | "xai"
  | "deepseek"
  | "mistral"
  | "kimi"
  | "inception"
  | "muse"
  | "custom";
export const CREDENTIAL_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "xai",
  "deepseek",
  "mistral",
  "kimi",
  "inception",
  "muse",
  "custom",
] as const satisfies readonly CredentialProvider[];

/** One model declared on a custom OpenAI-compatible credential. */
export interface CustomModelSpec {
  id: string;
  contextWindow?: number;
  inputPricePerMillion?: number;
  label?: string;
  outputPricePerMillion?: number;
  reasoning?: boolean;
  utility?: boolean;
  vision?: boolean;
}

export interface Model {
  id: string;
  /** Advisors this model accepts (empty: no advisor). */
  advisors: string[];
  available: boolean;
  inputPricePerMillion: number;
  label: string;
  outputPricePerMillion: number;
  provider: CredentialProvider | "fake";
}

export interface TeamAgent {
  id: string;
  appearance: AgentAppearance;
  busy: boolean;
  capabilities: string[];
  handle: string;
  name: string;
  ownerUserId: string;
  reachable: boolean;
  role: AgentRole;
  useWhen: string;
}

export interface Team {
  agents: TeamAgent[];
  people: { handle: string; image: string | null; name: string; userId: string }[];
}

export interface Credential {
  id: string;
  baseUrl?: string | null;
  createdAt: string;
  customModels?: CustomModelSpec[];
  keyPreview: string;
  label: string;
  provider: CredentialProvider;
  revokedAt: string | null;
}

/** One version of the instructions: author, reason and where it came from. */
export interface InstructionVersion {
  id: string;
  agentId: string;
  author: { id: string | null; type: "agent" | "person" | "system" };
  createdAt: string;
  proposalId: string | null;
  reason: string;
  restoredFromSeq: number | null;
  seq: number;
  source: "builder" | "create" | "edit" | "initial" | "proposal" | "redo" | "restore" | "undo";
  text: string;
}

export type AgentActionKind =
  | "base_rows_upserted"
  | "calendar_event_created"
  | "calendar_event_updated"
  | "channel_created"
  | "file_created"
  | "file_updated"
  | "issue_commented"
  | "issue_edited"
  | "issue_opened"
  | "mail_sent"
  | "memory_recorded"
  | "message_posted"
  | "proposal_applied"
  | "reminder_created"
  | "routine_scheduled"
  | "wiki_updated"
  | "wiki_written";

export interface AgentAction {
  id: string;
  agentId: string;
  createdAt: string;
  kind: AgentActionKind;
  messageId: string | null;
  params: Record<string, unknown>;
  requesterUserId: string | null;
  revertedAt: string | null;
  reverterUserId: string | null;
  revertibleUntil: string | null;
  target: { id: string; number?: number; slug?: string; title?: string; type: string };
}

/** Undo everything a message did: what was undone and what could not be, with the error code. */
export interface UndoAllResult {
  actions: AgentAction[];
  failed: { actionId: string; code: string }[];
}

export interface AgentInbox {
  recent: {
    at: string;
    channelId: string | null;
    runId: string;
    status: RunStatus;
    threadId: string | null;
    what: string;
  }[];
  waiting: {
    id: string;
    at: string;
    kind: "approval" | "memory_review" | "proposal" | "question" | "secret";
    title: string;
  }[];
}

export interface Reminder {
  id: string;
  agentId: string | null;
  at: string;
  channelId: string;
  createdAt: string;
  createdBy: ActorRef;
  status: "canceled" | "scheduled" | "sent";
  text: string;
  threadId: string | null;
}
