import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { agents, type MemoryOrigin, memories } from "./agents";
import { channels } from "./chat";
import { createdAt, ts, updatedAt } from "./columns";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

const author = () => ({
  authorKind: text("author_kind", { enum: ["person", "agent", "system"] }).notNull(),
  authorId: text("author_id"),
});

/** Append-only; restore appends a new row (`restoredFromSeq`). */
export const instructionVersions = pgTable(
  "instruction_versions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    text: text("text").notNull(),
    ...author(),
    reason: text("reason").notNull().default(""),
    source: text("source", {
      enum: ["initial", "create", "edit", "proposal", "undo", "redo", "restore", "builder"],
    }).notNull(),
    proposalId: text("proposal_id"),
    restoredFromSeq: integer("restored_from_seq"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("instruction_versions_uq").on(t.agentId, t.seq)],
);

export const memoryVersions = pgTable(
  "memory_versions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    memoryId: text("memory_id")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    op: text("op", {
      enum: ["initial", "create", "update", "archive", "unarchive", "rename", "restore"],
    }).notNull(),
    text: text("text").notNull(),
    path: text("path"),
    archived: boolean("archived").notNull(),
    sha256: text("sha256").notNull(),
    ...author(),
    runId: text("run_id"),
    reason: text("reason").notNull().default(""),
    approvedByUserId: text("approved_by_user_id"),
    restoredFromSeq: integer("restored_from_seq"),
    /** Valid-time start recorded by this version (null on pre-0016 versions or open-start memories). */
    validFrom: ts("valid_from"),
    /** Valid-time end recorded by this version (null = open-ended or pre-0016 version). */
    validUntil: ts("valid_until"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("memory_versions_uq").on(t.memoryId, t.seq)],
);

/** Held for approval on flag-A writes; fails if base text hash changed. */
export const memoryReviews = pgTable(
  "memory_reviews",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    scope: text("scope", { enum: ["agent", "person", "workspace"] }).notNull(),
    ownerUserId: text("owner_user_id"),
    /** Confined channel visibility for reviews raised from channel-confined writes. */
    channelId: text("channel_id"),
    op: text("op", { enum: ["create", "update", "archive", "rename"] }).notNull(),
    memoryId: text("memory_id"),
    conflictingMemoryId: text("conflicting_memory_id").references(() => memories.id, {
      onDelete: "set null",
    }),
    path: text("path"),
    newPath: text("new_path"),
    text: text("text").notNull(),
    kind: text("kind", { enum: ["fact", "decision", "preference", "lesson"] })
      .notNull()
      .default("fact"),
    about: text("about"),
    replaces: text("replaces"),
    /** SHA-256 of target text (or conflicting item on legacy create reviews). */
    baseSha256: text("base_sha256"),
    /** SHA-256 of `conflicting_memory_id` text when the review was queued, verified before superseding it. */
    conflictingBaseSha256: text("conflicting_base_sha256"),
    /** Checked review category: existing rows default to `untrusted_source`. */
    reason: text("reason", { enum: ["untrusted_source", "contradiction"] })
      .notNull()
      .default("untrusted_source"),
    reasons: jsonb("reasons").$type<{ flag: string; source: string }[]>().notNull().default([]),
    origin: jsonb("origin").$type<MemoryOrigin>().notNull(),
    tool: text("tool").notNull(),
    status: text("status", { enum: ["pending", "approved", "rejected", "failed"] })
      .notNull()
      .default("pending"),
    deciderUserId: text("decider_user_id"),
    decidedAt: ts("decided_at"),
    note: text("note"),
    resultMemoryId: text("result_memory_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("memory_reviews_pending_idx").on(t.workspaceId, t.agentId).where(sql`status = 'pending'`),
    check("memory_reviews_reason_chk", sql`${t.reason} in ('untrusted_source', 'contradiction')`),
  ],
);

export const agentTestCases = pgTable(
  "agent_test_cases",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    input: text("input").notNull(),
    mustInclude: jsonb("must_include").$type<string[]>().notNull().default([]),
    mustNotInclude: jsonb("must_not_include").$type<string[]>().notNull().default([]),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("agent_test_cases_agent_idx").on(t.agentId)],
);

export interface EvalSide {
  text: string;
  pass: boolean;
  failed: string[];
}

export interface EvalCaseResult {
  caseId: string;
  input: string;
  before: EvalSide;
  after: EvalSide;
}

export interface EvalSummary {
  cases: number;
  beforePass: number;
  afterPass: number;
  regressions: number;
}

/** Advisory only; one open round per agent. */
export const agentEvals = pgTable(
  "agent_evals",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    proposalId: text("proposal_id"),
    beforeText: text("before_text").notNull(),
    textAfter: text("text_after").notNull(),
    status: text("status", { enum: ["running", "done", "failed"] })
      .notNull()
      .default("running"),
    total: integer("total").notNull().default(0),
    results: jsonb("results").$type<EvalCaseResult[]>().notNull().default([]),
    summary: jsonb("summary").$type<EvalSummary>(),
    error: text("error"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("agent_evals_agent_idx").on(t.agentId, t.createdAt),
    uniqueIndex("agent_evals_running_uq").on(t.agentId).where(sql`status = 'running'`),
  ],
);

export interface ConsolidatedItem {
  action: "keep" | "merge" | "rewrite" | "drop";
  sources: string[];
  path: string | null;
  text: string;
  reason: string;
  /** Inherited: if any source came from an untrusted source, the result does too. */
  untrustedSource: boolean;
}

export interface ConsolidationTier1Stats {
  expired: number;
  deduplicated: number;
  superseded: number;
  resolvedItems: number;
  savedBytes: number;
  skippedLlm: boolean;
}

export const memoryConsolidations = pgTable(
  "memory_consolidations",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["running", "ready", "applied", "discarded", "failed"] })
      .notNull()
      .default("running"),
    items: jsonb("items").$type<ConsolidatedItem[]>().notNull().default([]),
    /** SHA-256 of each read item's text, by id: applying only works if all still match. */
    bases: jsonb("bases").$type<Record<string, string>>().notNull().default({}),
    /** Deterministic Tier-1 pre-pass stats before Tier-2 LLM synthesis (null on pre-0016 rows). */
    tier1Stats: jsonb("tier1_stats").$type<ConsolidationTier1Stats | null>(),
    covered: integer("covered").notNull().default(0),
    total: integer("total").notNull().default(0),
    error: text("error"),
    runId: text("run_id"),
    createdBy: text("created_by"),
    deciderUserId: text("decider_user_id"),
    createdAt: createdAt(),
    decidedAt: ts("decided_at"),
  },
  (t) => [
    index("memory_consolidations_agent_idx").on(t.agentId, t.createdAt),
    uniqueIndex("memory_consolidations_open_uq").on(t.agentId).where(sql`status in ('running', 'ready')`),
  ],
);

export interface ArchivedToolScope {
  agentId: string;
  toolName: string;
  mailAccount?: string;
}

export interface ArchivedCompactionEntry {
  role: "user" | "assistant";
  content: unknown[];
  createdAt?: string;
  /** Originating channel message id when this entry came from a persisted chat message (for deletion scrubbing). */
  sourceMessageId?: string;
  /** Referenced channel message ids carried by recalled compacted history entries (for deletion scrubbing). */
  sourceMessageIds?: string[];
  pruned?: boolean;
  incompleteTurn?: boolean;
  agentId?: string;
  /** Tool access scopes carried by this entry (revalidated against live agent grants on recall). */
  toolScopes?: ArchivedToolScope[];
  /** True when this entry carries or followed requester-scoped output (never persisted with a shared audience). */
  requesterScoped?: boolean;
  untrusted?: boolean;
  untrustedSources?: string[];
}

/** Lossless compaction archive scoped to tenant, channel, thread, and audience. */
export const threadCompactionArchives = pgTable(
  "thread_compaction_archives",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    channelId: text("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    threadId: text("thread_id"),
    runId: text("run_id").notNull(),
    audienceUserId: text("audience_user_id"),
    sourceChannelId: text("source_channel_id").references(() => channels.id, { onDelete: "cascade" }),
    /** SHA-256 of the archived span inside this run, keeping retries idempotent. */
    spanHash: text("span_hash").notNull(),
    summary: text("summary").notNull(),
    entriesJson: jsonb("entries_json").$type<ArchivedCompactionEntry[]>().notNull().default([]),
    tokenCount: integer("token_count").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("thread_compaction_archives_scope_idx").on(t.workspaceId, t.channelId, t.threadId, t.createdAt),
    uniqueIndex("thread_compaction_archives_run_span_uq").on(t.runId, t.spanHash),
  ],
);
