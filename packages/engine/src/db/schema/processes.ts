// Immutable published versions; runs pin the version they started with.
import type {
  ActorRef,
  ProcessArtifactKind,
  ProcessRunMode,
  ProcessRunStatus,
  ProcessRunStepStatus,
  ProcessRunTrigger,
  ProcessSpecDocument,
  ProcessStatus,
  ProcessWait,
} from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { runs } from "./agents";
import { createdAt, ts, updatedAt } from "./columns";
import { decisionItems } from "./control";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const processes = pgTable(
  "processes",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: ["draft", "active", "paused", "archived"] })
      .$type<ProcessStatus>()
      .notNull()
      .default("draft"),
    pausedReason: text("paused_reason"),
    version: integer("version"),
    draftSpec: jsonb("draft_spec_json").$type<ProcessSpecDocument>(),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("processes_workspace_id_id_uq").on(t.workspaceId, t.id),
    // Target of the FKs that must also prove the process belongs to the row's sector.
    unique("processes_workspace_sector_id_uq").on(t.workspaceId, t.sectorId, t.id),
    foreignKey({
      name: "processes_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    index("processes_sector_idx").on(t.workspaceId, t.sectorId),
    check("processes_status_chk", sql`${t.status} in ('draft', 'active', 'paused', 'archived')`),
  ],
);

export const processVersions = pgTable(
  "process_versions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    processId: text("process_id").notNull(),
    n: integer("n").notNull(),
    spec: jsonb("spec_json").$type<ProcessSpecDocument>().notNull(),
    specHash: text("spec_hash").notNull(),
    author: jsonb("author").$type<ActorRef>().notNull(),
    note: text("note"),
    restoredFrom: integer("restored_from"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("process_versions_workspace_process_n_uq").on(t.workspaceId, t.processId, t.n),
    foreignKey({
      name: "process_versions_process_tenant_fk",
      columns: [t.workspaceId, t.processId],
      foreignColumns: [processes.workspaceId, processes.id],
    }).onDelete("cascade"),
  ],
);

export const processRuns = pgTable(
  "process_runs",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    processId: text("process_id").notNull(),
    version: integer("version").notNull(),
    status: text("status", {
      enum: ["queued", "running", "waiting", "paused", "succeeded", "failed", "canceled"],
    })
      .$type<ProcessRunStatus>()
      .notNull()
      .default("queued"),
    mode: text("mode", { enum: ["live", "dry_run"] })
      .$type<ProcessRunMode>()
      .notNull()
      .default("live"),
    trigger: text("trigger", { enum: ["manual", "routine", "event", "desk", "coordinator", "decision"] })
      .$type<ProcessRunTrigger>()
      .notNull(),
    routineId: text("routine_id"),
    routineExecutionId: text("routine_execution_id"),
    sourceEventId: text("source_event_id"),
    /** Idempotency of the launch (event id, routine slot, client key): one run per key and process. */
    dedupeKey: text("dedupe_key"),
    workflowId: text("workflow_id"),
    input: jsonb("input_json").$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb("output_json").$type<Record<string, unknown>>(),
    wait: jsonb("wait_json").$type<ProcessWait>(),
    waitUntil: ts("wait_until"),
    wouldDo: jsonb("would_do").$type<{ tool: string; title: string; effect: string; decision: string }[]>(),
    error: text("error"),
    errorCode: text("error_code"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    startedBy: jsonb("started_by").$type<ActorRef>(),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("process_runs_workspace_id_id_uq").on(t.workspaceId, t.id),
    unique("process_runs_workspace_sector_id_uq").on(t.workspaceId, t.sectorId, t.id),
    // Runs are history: a process or sector that ran is archived, not deleted.
    foreignKey({
      name: "process_runs_process_sector_fk",
      columns: [t.workspaceId, t.sectorId, t.processId],
      foreignColumns: [processes.workspaceId, processes.sectorId, processes.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "process_runs_version_fk",
      columns: [t.workspaceId, t.processId, t.version],
      foreignColumns: [processVersions.workspaceId, processVersions.processId, processVersions.n],
    }),
    uniqueIndex("process_runs_dedupe_uq").on(t.processId, t.dedupeKey).where(sql`dedupe_key is not null`),
    index("process_runs_process_idx").on(t.processId, t.createdAt),
    index("process_runs_sector_status_idx").on(t.workspaceId, t.sectorId, t.status),
    index("process_runs_active_idx")
      .on(t.status, t.updatedAt)
      .where(sql`status in ('queued', 'running', 'waiting')`),
    index("process_runs_wait_idx").on(t.waitUntil).where(sql`status = 'waiting' and wait_until is not null`),
    check(
      "process_runs_status_chk",
      sql`${t.status} in ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'canceled')`,
    ),
    check("process_runs_mode_chk", sql`${t.mode} in ('live', 'dry_run')`),
    check(
      "process_runs_trigger_chk",
      sql`${t.trigger} in ('manual', 'routine', 'event', 'desk', 'coordinator', 'decision')`,
    ),
  ],
);

export const processRunSteps = pgTable(
  "process_run_steps",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    runId: text("run_id").notNull(),
    stepId: text("step_id").notNull(),
    attempt: integer("attempt").notNull().default(1),
    kind: text("kind").notNull(),
    status: text("status", {
      enum: ["pending", "running", "waiting", "succeeded", "failed", "skipped", "canceled"],
    })
      .$type<ProcessRunStepStatus>()
      .notNull()
      .default("pending"),
    input: jsonb("input_json").$type<Record<string, unknown>>(),
    output: jsonb("output_json").$type<Record<string, unknown>>(),
    error: text("error"),
    effectKey: text("effect_key"),
    agentRunId: text("agent_run_id"),
    decisionItemId: text("decision_item_id"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    foreignKey({
      name: "process_run_steps_run_tenant_fk",
      columns: [t.workspaceId, t.runId],
      foreignColumns: [processRuns.workspaceId, processRuns.id],
    }).onDelete("cascade"),
    // A step's agent run and decision belong to the step's own process run.
    foreignKey({
      name: "process_run_steps_agent_run_tenant_fk",
      columns: [t.workspaceId, t.runId, t.agentRunId],
      foreignColumns: [runs.workspaceId, runs.processRunId, runs.id],
    }).onDelete("set null"),
    foreignKey({
      name: "process_run_steps_decision_tenant_fk",
      columns: [t.workspaceId, t.runId, t.decisionItemId],
      foreignColumns: [decisionItems.workspaceId, decisionItems.processRunId, decisionItems.id],
    }).onDelete("set null"),
    uniqueIndex("process_run_steps_attempt_uq").on(t.runId, t.stepId, t.attempt),
    check(
      "process_run_steps_status_chk",
      sql`${t.status} in ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'canceled')`,
    ),
  ],
);

export const processArtifacts = pgTable(
  "process_artifacts",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    processRunId: text("process_run_id").notNull(),
    stepId: text("step_id").notNull(),
    sectorId: text("sector_id").notNull(),
    artifactKind: text("artifact_kind", {
      enum: ["wiki_page", "base_row", "file", "issue", "decision", "external"],
    })
      .$type<ProcessArtifactKind>()
      .notNull(),
    artifactId: text("artifact_id").notNull(),
    untrusted: boolean("untrusted").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "process_artifacts_run_sector_fk",
      columns: [t.workspaceId, t.sectorId, t.processRunId],
      foreignColumns: [processRuns.workspaceId, processRuns.sectorId, processRuns.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "process_artifacts_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("restrict"),
    index("process_artifacts_run_idx").on(t.workspaceId, t.processRunId, t.createdAt),
    index("process_artifacts_sector_idx").on(t.workspaceId, t.sectorId, t.createdAt),
    index("process_artifacts_target_idx").on(t.workspaceId, t.artifactKind, t.artifactId),
    check(
      "process_artifacts_kind_chk",
      sql`${t.artifactKind} in ('wiki_page', 'base_row', 'file', 'issue', 'decision', 'external')`,
    ),
  ],
);
