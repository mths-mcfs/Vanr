// Issues, board columns and activity.

import type { ActorRef } from "./common.ts";
import type { ProjectTone, ProjectViewType } from "./projects.ts";

export type IssueStage = "canceled" | "done" | "in_progress" | "reviewing" | "todo";

export type IssuePriority = "high" | "low" | "medium" | "none" | "urgent";

/** Evidence of a criterion: a link, a test output or a screenshot (a Drive file). */
export interface CriterionEvidence {
  /** The screenshot's Drive file. */
  fileId?: string | null;
  kind: "image" | "link" | "test";
  /** The link's URL, the test's output or the screenshot's caption. */
  text: string;
}

/** What the clean-context checker said of the criterion, with the evidence of that moment. */
export interface CriterionCheck {
  agentId: string;
  at: string;
  passes: boolean;
  reason: string;
}

export interface IssueCriterion {
  id: string;
  /** The last check; it goes away when the text or the evidence changes. */
  check?: CriterionCheck | null;
  done: boolean;
  evidence?: CriterionEvidence[];
  text: string;
}

/** A spec the AI wrote from a conversation: a draft the person reviews and creates. */
export interface IssueSpec {
  criteria: string[];
  description: string;
  subIssues: { criteria: string[]; title: string }[];
  title: string;
}

/** Body of `draftIssueSpec`. */
export interface IssueSpecInput {
  agentId: string;
  channelId: string;
  /** Up to this message of the channel, when there's no thread. */
  messageId?: string | null;
  /** The thread the issue comes from; without it, the channel's last messages up to `messageId`. */
  threadId?: string | null;
}

/** The triage's suggestion: it only suggests; the person accepts it (all or part) or dismisses it. */
export interface IssueTriage {
  agentId: string;
  at: string;
  reason: string;
  state: "accepted" | "dismissed" | "pending";
  suggestion: {
    /** A person (user id). */
    assignee?: string | null;
    columnId?: string;
    /** An agent (id). */
    delegate?: string | null;
    labels?: string[];
    priority?: IssuePriority;
  };
}

/** The delegation limit: what the agent may and may not do, and when to call someone. */
export interface DelegationLimit {
  actions?: string;
  constraints?: string;
  escalate?: string;
  objective?: string;
  scope?: string;
}

/** The states of an agent session; `stale` is an open one with no activity for too long. */
export type IssueSessionState =
  | "active"
  | "awaiting_input"
  | "canceled"
  | "complete"
  | "error"
  | "pending"
  | "stale";

export type IssueSessionTrigger = "agent" | "ask" | "assign" | "column" | "create" | "mention";

export interface IssueSessionActivity {
  at: string;
  kind: "action" | "elicitation" | "error" | "response" | "thought";
  ok?: boolean;
  runId: string;
  seq: number;
  text?: string;
  tool?: string;
}

export interface IssueSession {
  id: string;
  /** Only who reads the session's conversation sees its activities; the others get `null`. */
  activities?: IssueSessionActivity[] | null;
  agentId: string;
  brief: DelegationLimit | null;
  /** The session's cap (copied from the issue when it starts; changing the issue's applies to the open one). */
  capUsd: number | null;
  channelId: string | null;
  /** What the session spent in the ledger (every call of its runs); `null` without view_usage. */
  costUsd: number | null;
  createdAt: string;
  endedAt: string | null;
  issueId: string;
  issueNumber: number;
  issueTitle: string;
  lastActivityAt: string;
  reason: string | null;
  requestedBy: string | null;
  runId: string | null;
  state: IssueSessionState;
  trigger: IssueSessionTrigger;
  updatedAt: string;
}

/** The kinds of an issue field. */
export type IssueFieldKind = "checkbox" | "date" | "number" | "person" | "select" | "text" | "url";

export interface IssueField {
  id: string;
  kind: IssueFieldKind;
  name: string;
  /**
   * Only on a `select`: the stored value is the option's id. A retired option (taken off the list) can't be picked,
   * but the issues that had it keep it.
   */
  options: { id: string; label: string; retired?: boolean }[];
}

/** A field's value: text, a `YYYY-MM-DD` date, an option's id, a link and a person's id go as text. */
export type IssueFieldValue = boolean | number | string;

/** Body of `createIssueField`. */
export interface IssueFieldInput {
  kind: IssueFieldKind;
  name: string;
  options?: { id?: string; label: string }[];
}

/** Body of `updateIssueField`: the kind doesn't change (the stored values would be of another kind). */
export interface IssueFieldPatch {
  index?: number;
  name?: string;
  options?: { id?: string; label: string }[];
}

/**
 * What a filter looks at: one of the issue's own fields (`FILTER_KEYS` in the server's issue-fields)
 * or a typed field written `field:<id>`. The server checks the shape.
 */
export type IssueFilterKey = string;

export type IssueFilterOp = "contains" | "empty" | "gt" | "is" | "is_not" | "lt" | "not_empty";

export interface IssueFilterRule {
  key: IssueFilterKey;
  op: IssueFilterOp;
  value?: IssueFieldValue | null;
}

/** An AND (`all`) or OR (`any`) group; a group may hold groups (two levels at most). */
export interface IssueFilter {
  match: "all" | "any";
  rules: (IssueFilter | IssueFilterRule)[];
}

export interface IssueViewSort {
  dir: "asc" | "desc";
  key: string;
}

export interface IssueView {
  id: string;
  columns?: string[] | null;
  createdAt: string;
  createdBy: string;
  filter: IssueFilter;
  groupBy?: string | null;
  name: string;
  projectId?: string | null;
  /** Seen by the whole workspace; otherwise only by its author. */
  shared: boolean;
  sortBy?: IssueViewSort[] | null;
  updatedAt: string;
  viewType?: ProjectViewType | null;
}

/** Body of `createIssueView`. */
export interface IssueViewInput {
  columns?: string[] | null;
  filter?: IssueFilter;
  groupBy?: string | null;
  name: string;
  projectId?: string | null;
  shared?: boolean;
  sortBy?: IssueViewSort[] | null;
  viewType?: ProjectViewType | null;
}

/** Body of `updateIssueView`. */
export interface IssueViewPatch {
  columns?: string[] | null;
  filter?: IssueFilter;
  groupBy?: string | null;
  name?: string;
  projectId?: string | null;
  shared?: boolean;
  sortBy?: IssueViewSort[] | null;
  viewType?: ProjectViewType | null;
}

/** Body of `checkIssueCriteria`, `triageIssue` and `askIssueAgent`'s agent. */
export interface IssueAgentInput {
  agentId: string;
}

/** Body of `setCriterionEvidence`. */
export interface CriterionEvidenceInput {
  evidence: CriterionEvidence[];
}

/** Body of `setIssueCriteria`: a criterion with an `id` keeps its check mark; one without is born unchecked. */
export interface IssueCriteriaInput {
  criteria: { id?: string; text: string }[];
}

export interface IssueRef {
  id: string;
  number: number;
  status: IssueStage;
  title: string;
}

export interface IssuePageRef {
  pageId: string;
  slug?: string;
  title: string;
}

export interface Issue {
  id: string;
  archivedAt?: string | null;
  /** Always a person. */
  assignee: ActorRef | null;
  blockedBy: IssueRef[];
  blocks: IssueRef[];
  boardPosition: number;
  channelId: string | null;
  columnId: string;
  completedAt?: string | null;
  createdAt: string;
  createdBy: ActorRef;
  criteria: IssueCriterion[];
  debates: { id: string; title: string }[];
  /** The agent that works on it. */
  delegate: ActorRef | null;
  delegatedSectorId?: string | null;
  delegation: DelegationLimit | null;
  description: string;
  dueDate: string | null;
  /** The workspace's typed fields (field id → value); a field with no value is left out. */
  fields: Record<string, IssueFieldValue>;
  files: string[];
  labels: string[];
  number: number;
  parent: { id: string; number: number; title: string } | null;
  priority: IssuePriority;
  projectId?: string | null;
  pullRequests: string[];
  /** The agent's latest session (its state, without content; the activities come from `listIssueSessions`). */
  session: IssueSession | null;
  /** Spending cap of each agent session on this issue (US$); `null` = only the agent's monthly budget. */
  sessionCapUsd: number | null;
  source: { id?: string; kind: "agent" | "debate" | "manual" | "message" | "plugin" } | null;
  startDate?: string | null;
  status: IssueStage;
  subIssues: IssueRef[];
  subtaskPosition?: number | null;
  title: string;
  /** The triage's suggestion, while there is one. */
  triage: IssueTriage | null;
  updatedAt: string;
  /** A summary of the latest session, for the older clients. */
  work: { reason: string | null; runId: string | null; state: "blocked" | "idle" | "working" } | null;
}

export interface IssueColumn {
  id: string;
  /** An issue that enters this column is delegated to this agent. */
  agentId: string | null;
  color?: ProjectTone | null;
  name: string;
  position: number;
  projectId?: string | null;
  stage: IssueStage;
}

export interface IssueActivity {
  id: string;
  attachments: string[];
  author: ActorRef;
  auto: boolean;
  createdAt: string;
  event: string | null;
  kind: "comment" | "event";
  pageRefs?: IssuePageRef[];
  text: string;
  textKey: string | null;
  textVars: Record<string, string | number> | null;
}

/** Body of `createIssue`. */
export interface IssueInput {
  /** A person. An agent here still works (it becomes the delegate), for the older clients. */
  assignee?: ActorRef | null;
  channelId?: string;
  columnId?: string;
  criteria?: string[];
  delegate?: ActorRef | null;
  delegatedSectorId?: string | null;
  delegation?: DelegationLimit | null;
  description?: string;
  dueDate?: string | null;
  /** Typed fields (id → value). */
  fields?: Record<string, IssueFieldValue | null>;
  fileIds?: string[];
  labels?: string[];
  parentId?: string | null;
  priority?: IssuePriority;
  projectId?: string | null;
  sessionCapUsd?: number | null;
  startDate?: string | null;
  subtaskPosition?: number | null;
  title: string;
}

/** Body of `updateIssue`. */
export interface IssuePatch {
  /** Additive attachments to link to this issue (cannot be combined with `fileIds`). */
  addFileIds?: string[];
  /** Right under this issue of the column (`null` = on top); the server works out the position. */
  after?: string | null;
  archived?: boolean;
  assignee?: ActorRef | null;
  boardPosition?: number;
  columnId?: string;
  delegate?: ActorRef | null;
  delegatedSectorId?: string | null;
  delegation?: DelegationLimit | null;
  description?: string;
  dueDate?: string | null;
  /** Only the fields sent change; `null` clears one. */
  fields?: Record<string, IssueFieldValue | null>;
  fileIds?: string[];
  labels?: string[];
  parentId?: string | null;
  priority?: IssuePriority;
  projectId?: string | null;
  /** Attachments to unlink from this issue without deleting them from Drive (cannot be combined with `fileIds`). */
  removeFileIds?: string[];
  sessionCapUsd?: number | null;
  startDate?: string | null;
  subtaskPosition?: number | null;
  title?: string;
  /** Closes the triage's suggestion; what was accepted goes in the other fields of the same request. */
  triage?: "accepted" | "dismissed";
}

/** Body of `createIssueComment`. */
export interface IssueCommentInput {
  attachedFileIds?: string[];
  pageRefs?: IssuePageRef[];
  text: string;
}

/** Body of `createIssueColumn`. */
export interface IssueColumnInput {
  afterId?: string;
  color?: ProjectTone | null;
  name: string;
  stage: IssueStage;
}

/** Body of `updateIssueColumn`. */
export interface IssueColumnPatch {
  agentId?: string | null;
  color?: ProjectTone | null;
  index?: number;
  name?: string;
  stage?: IssueStage;
}
