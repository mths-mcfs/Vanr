// Channels, messages, threads and the channel directory.

import type { AgentAction, HarnessExecutor } from "./agents.ts";
import type { AgentQuestion } from "./approvals.ts";
import type { ThreadAssignmentInfo } from "./assignments.ts";
import type { ActorRef, ActorType } from "./common.ts";
import type { FileRef } from "./files.ts";
import type { PluginCard } from "./plugins.ts";
import type { NetworkRequest } from "./runners.ts";
import type { SecretRequest } from "./secrets.ts";

export type ChannelVisibility = "private" | "public";

export interface Channel {
  id: string;
  /** Monthly spend cap for agents in the channel; null = no channel cap. */
  budgetPerMonthUsd: number | null;
  createdAt: string;
  /** The workspace's #general: nobody leaves it and its name does not change. */
  isGeneral: boolean;
  isMember: boolean;
  name: string;
  /** The sector whose exception channel this is; null for a channel of the whole workspace. */
  sectorId?: string | null;
  topic: string;
  unreadCount: number;
  visibility: ChannelVisibility;
}

/**
 * A private channel archived when its last member left: its name is free again. Only the workspace's owners list
 * it and bring it back; restoring it makes the owner its member, and a name another channel took since is a 409
 * `channel.name_taken` (rename that one first).
 */
export interface ArchivedChannel {
  archivedAt: string;
  createdAt: string;
  id: string;
  name: string;
  topic: string;
}

export interface DirectMessage {
  channelId: string;
  unread: number;
  with: { id: string; name: string; type: ActorType };
}

export interface ChannelMember {
  id: string;
  type: ActorType;
}

/** When an agent speaks in a channel: only when @mentioned, also without a mention, or never. */
export type ReplyMode = "auto" | "mention" | "silent";

export interface DirectoryMember {
  id: string;
  /** Agents only: when it speaks in this channel. */
  replyMode?: ReplyMode;
  handle: string | null;
  name: string;
  type: ActorType;
}

export interface ReactionCount {
  agentIds: string[];
  count: number;
  reaction: string;
  userIds: string[];
}

export interface MessageMemory {
  id: string;
  agentId: string;
  text: string;
}

export type HandledStatus = "answered" | "blocked" | "canceled" | "failed" | "silent";

export interface MessageReceipts {
  blocked?: { agentId: string; reason: string }[];
  claimedBy: string[];
  handled: { agentId: string; runId: string; status: HandledStatus }[];
  /** Agents whose work on it ended unfinished inside a run the reader can't see (a private draft's): no run named. */
  interruptedBy?: string[];
  /** Agents in which the message waits for the run's end (the queue). */
  queuedBy?: string[];
  referenced?: string[];
  viewedBy: string[];
}

export interface MessageUsage {
  inputTokens: number;
  model: string;
  outputTokens: number;
}

export interface ReplyRef {
  author: ActorRef;
  authorName: string;
  excerpt: string;
  messageId: string;
  threadId: string | null;
}

/** A field of a form an outside service asked for (MCP `elicitation/create`). */
export interface ConnectorFormField {
  key: string;
  title: string;
  kind: "text" | "number" | "integer" | "boolean" | "choice";
  choices: string[];
  required: boolean;
}

export interface ConnectorInputForm {
  key: string;
  message: string;
  fields: ConnectorFormField[];
}

export type ConnectorTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

export interface ConnectorTaskCard {
  /** The task's id here (not the service's). */
  taskId: string;
  connectionId: string;
  /** The connection's name. */
  label: string;
  tool: string;
  /**
   * Who answers the service's questions: the person who asked the agent, or the agent's owner when no person
   * started the run. That person, or an admin, cancels.
   */
  answerer: string | null;
  status: ConnectorTaskStatus;
  statusMessage: string | null;
  forms: ConnectorInputForm[];
  /** The result (up to 2,000 characters) once it ended. */
  result: string | null;
  isError: boolean;
}

/** The answer to a task's questions: a value per field of each form, or a decline. */
export interface ConnectorTaskInput {
  responses: Record<
    string,
    { action: "accept"; values: Record<string, string | number | boolean> } | { action: "decline" }
  >;
}

/** Meta keys that render as cards. The card reads the state of the entity it points to. */
export interface MessageMeta {
  replyTo?: ReplyRef;
  files?: FileRef[];
  approvalId?: string;
  /** Card of a calendar proposal with up to 3 times; its state comes from the server. */
  calendarProposal?: { proposalId: string };
  proposalId?: string;
  /** The whole question; the server rewrites the meta when it is answered. */
  question?: AgentQuestion;
  /** The whole request, like the question's: the card needs the public key and the server updates it. */
  secretRequest?: SecretRequest;
  browserIntervention?: { id: string };
  /** Request for a new domain (the whole request, like the secret's; the server rewrites it on decision). */
  networkRequest?: NetworkRequest;
  /**
   * A connector's service asked for more permission (`insufficient_scope`): the amber card leads someone
   * who can configure it to grant the missing scope. `state` changes when the person grants it.
   */
  connectorScope?: {
    connectionId: string;
    connector: string;
    label: string;
    /** An agent's own account or the workspace's. */
    owner: "agent" | "workspace";
    /** New scopes (the ones not granted before), for display only. */
    scopes: string[];
    state?: "granted" | "pending";
    /** Label of the tool that needed it. */
    tool: string;
  };
  /**
   * A connector's long task (the MCP Tasks extension): it runs at the service after the run ended. The card shows
   * its progress, the service's questions (`input_required`) and the result.
   */
  connectorTask?: ConnectorTaskCard;
  /** Run answer: how many tools the agent called before it (absent when no tool was called). */
  toolSteps?: number;
  /** Written by the test model (no Anthropic key), not by the agent's model. */
  testModel?: boolean;
  memoryEdits?: { itemId: string; kind: string; text: string }[];
  debate?: { debateId: string; title: string };
  /** A process draft the principal agent wrote or changed: the card opens it in the process editor. */
  processDraft?: {
    dryRunSummary?: string | null;
    name: string;
    processId: string;
    sectorId: string;
    stepCount: number;
    steps: { id: string; kind: string; title: string }[];
    /** The published version the draft was written over; null for a process never published. */
    version: number | null;
  };
  debateSuggestion?: {
    agentIds: string[];
    debateId?: string | null;
    goal?: string;
    state?: "accepted" | "dismissed" | "pending";
    title: string;
  };
  assignmentPlan?: {
    assignmentId: string;
    environment: string | null;
    executor: string;
    goal: string;
    title: string;
  };
  assignmentDecision?: { assignmentId: string; decisionId: string };
  assignmentReview?: { assignmentId: string; reviewId: string };
  assignmentSubmission?: { assignmentId: string; submissionId: string };
  assignmentCommand?: { id: string; assignmentId: string; command: string; jobId: string; tool: string };
  assignmentReport?: { assignmentId: string; text: string };
  assignmentSuggestion?: { assignmentId: string; status?: "accepted" | "declined" | "pending"; text: string };
  assignmentLink?: { assignmentId: string };
  plugin?: {
    card?: PluginCard;
    installationId: string;
    name: string;
    slug: string;
    untrusted?: boolean;
  };
  assignmentStart?: { assignmentId: string };
  /** Turn sent by the assignment engine (the agent works on an item; "" is the planning turn). */
  assignmentTurn?: { assignmentId: string; itemId: string; n: number };
  job?: { assignmentId?: string; jobId: string };
  delegation?: { agentId: string };
  /** The agent joined the conversation on its own (nobody called it: it came through the `auto` reply mode). */
  joined?: boolean;
  /** The request of an agent session on an issue (`sessionId`: the session it opened). */
  workedIssue?: { issueId: string; number: number; sessionId?: string };
  claimedIssue?: { issueId: string; number: number };
  bodyTemplate?: string;
  templateVars?: Record<string, string | number>;
  /** Notice that the environment's harness could not answer (`bodyTemplate` `harness.*`). */
  harnessUnavailable?: {
    agentId: string;
    code: string;
    harness: HarnessExecutor;
    resetsAt?: string | null;
    runnerId: string | null;
  };
  canceled?: boolean;
  interrupted?: boolean;
  reminder?: { reminderId: string };
  /** A request a routine posted; `test`: a test run (its writes don't run). */
  routine?: { name: string; routineId: string; test?: boolean };
  /** A routine's failure alert: `streak` failures in a row, `paused` when it paused itself. */
  routineAlert?: { paused: boolean; routineId: string; runId: string; streak: number };
  /** Outside content pasted into the message (email, routine webhook): the run that reads it raises flag A with this source. */
  untrusted?: string;
  fromRoutine?: { name: string; routineId: string };
  isThreadRoot?: boolean;
  citedAgentIds?: string[];
  spawnsThread?: boolean;
  /** Feedback on an agent's answer (it becomes a lesson for the agent). */
  feedback?: { agentId: string; messageId: string };
  /** Message posted by an agent and undone (action `message_posted`): the body is hidden on screen. */
  retracted?: { actorUserId: string; at: string };
  /** An answer that went through the requester's draft; `edited`: that person changed the text. */
  draft?: { by: string; edited: boolean };
  [key: string]: unknown;
}

export interface Message {
  id: string;
  /** Agent actions that came from this message (undo). */
  actions: AgentAction[];
  agentMentionIds: string[];
  author: ActorRef;
  body: string;
  channelId: string;
  clientId: string | null;
  createdAt: string;
  /** Deleted: the "message deleted" mark stays, with no text, file or reaction. */
  deletedAt?: string | null;
  editedAt: string | null;
  /** Client only: optimistic send. */
  local?: "failed" | "pending";
  memories: MessageMemory[];
  meta: MessageMeta;
  reactions: ReactionCount[];
  receipts: MessageReceipts;
  replyCount: number;
  runId: string | null;
  threadId: string | null;
  usage: MessageUsage | null;
}

export interface MessagesQuery {
  before?: string;
  limit?: number;
  threadId?: string;
}

export interface MessagePin {
  channelId: string;
  message: Message;
  messageId: string;
  pinnedAt: string;
  pinnedBy: string;
}

export type ThreadState = "archived" | "closed" | "open";

export interface ThreadInfo {
  id: string;
  actionNeeded: boolean;
  assignment: ThreadAssignmentInfo | null;
  channelId: string;
  channelName: string;
  context: {
    channelId: string;
    count: number;
    lastMessageId: string | null;
    moved: boolean;
    omittedMessageIds: string[];
    rootMessageId: string | null;
  };
  createdBy: ActorRef;
  firstReplyAt: string | null;
  following: boolean;
  lastMessage: { author: ActorRef; createdAt: string; excerpt: string } | null;
  lastTouchedAt: string;
  manageable: boolean;
  /** Agents muted in this thread: they don't carry on without an @mention. */
  mutedAgentIds: string[];
  opener: ActorRef;
  openingText: string;
  participants: ActorRef[];
  replyCount: number;
  resolvedSuggestion: boolean;
  state: ThreadState;
  title: string;
  venue: "channel" | "dm";
  working: boolean;
}

export interface WorkingRun {
  agentId: string;
  channelId: string;
  runId: string;
  startedAt: string;
  status: string;
  threadId: string | null;
  what: string;
}

/** An agent's draft that only the person who asked sees. */
export interface ReplyDraft {
  id: string;
  agentId: string;
  body: string;
  channelId: string;
  createdAt: string;
  runId: string;
  threadId: string | null;
}

/** A message a recap cites: the number the recap uses and where it is. */
export interface RecapSource {
  author: ActorRef;
  createdAt: string;
  excerpt: string;
  messageId: string;
  n: number;
}

export interface RecapPoint {
  /** Numbers of the messages the point comes from. */
  sources: number[];
  /** Plain text, no markdown. */
  text: string;
}

export interface Recap {
  /** How many messages the recap read. */
  covered: number;
  points: RecapPoint[];
  sources: RecapSource[];
  /** No Anthropic key: a sample made without a model. */
  testModel: boolean;
}
