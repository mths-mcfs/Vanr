import {
  AI_ACCOUNT_SHARINGS,
  type AiAccountKind,
  type AiAccountSharing,
  type AiAccountStatus,
  type AiLaneKind,
  EXECUTION_MODES,
  EXECUTION_PURPOSES,
  type ExecutionMode,
  type ExecutionPurpose,
  HARNESS_EXECUTORS,
  type HarnessExecutor,
  INFERENCE_FAILURE_CLASSES,
  type InferenceFailureClass,
} from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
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
import { agents, credentials, runs } from "./agents";
import { users } from "./auth";
import { createdAt, ts, updatedAt } from "./columns";
import { processRuns } from "./processes";
import { runners } from "./runners";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const AI_ACCOUNT_KINDS = [
  "api_credential",
  "runner_harness",
] as const satisfies readonly AiAccountKind[];

export const AI_ACCOUNT_STATUSES = [
  "active",
  "paused",
  "revoked",
] as const satisfies readonly AiAccountStatus[];

export const AI_LANE_KINDS = ["api", "harness"] as const satisfies readonly AiLaneKind[];

export const INFERENCE_REQUEST_STATUSES = ["queued", "running", "completed", "failed", "canceled"] as const;
export type InferenceRequestStatus = (typeof INFERENCE_REQUEST_STATUSES)[number];

export const INFERENCE_ATTEMPT_STATUSES = ["pending", "running", "completed", "failed", "canceled"] as const;
export type InferenceAttemptStatus = (typeof INFERENCE_ATTEMPT_STATUSES)[number];

export const aiExecutionAccounts = pgTable(
  "ai_execution_accounts",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    label: text("label").notNull(),
    kind: text("kind", { enum: AI_ACCOUNT_KINDS }).$type<AiAccountKind>().notNull(),
    sharing: text("sharing", { enum: AI_ACCOUNT_SHARINGS })
      .$type<AiAccountSharing>()
      .notNull()
      .default("personal"),
    status: text("status", { enum: AI_ACCOUNT_STATUSES })
      .$type<AiAccountStatus>()
      .notNull()
      .default("active"),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runnerId: text("runner_id"),
    credentialId: text("credential_id"),
    executor: text("executor", { enum: HARNESS_EXECUTORS }).$type<HarnessExecutor>(),
    model: text("model"),
    maxConcurrency: integer("max_concurrency"),
    ownerConsentAt: ts("owner_consent_at"),
    ownerRevokedAt: ts("owner_revoked_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("ai_execution_accounts_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "ai_execution_accounts_runner_tenant_fk",
      columns: [t.workspaceId, t.runnerId],
      foreignColumns: [runners.workspaceId, runners.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ai_execution_accounts_credential_tenant_fk",
      columns: [t.workspaceId, t.credentialId],
      foreignColumns: [credentials.workspaceId, credentials.id],
    }).onDelete("cascade"),
    index("ai_execution_accounts_workspace_idx").on(t.workspaceId, t.status, t.sharing),
    index("ai_execution_accounts_owner_idx").on(t.workspaceId, t.ownerUserId),
    check("ai_execution_accounts_label_nonempty_chk", sql`length(btrim(${t.label})) > 0`),
    check("ai_execution_accounts_kind_chk", sql`${t.kind} in ('api_credential', 'runner_harness')`),
    check("ai_execution_accounts_sharing_chk", sql`${t.sharing} in ('personal', 'workspace')`),
    check("ai_execution_accounts_status_chk", sql`${t.status} in ('active', 'paused', 'revoked')`),
    check(
      "ai_execution_accounts_executor_chk",
      sql`${t.executor} is null or ${t.executor} in ('claude_code', 'codex', 'antigravity', 'acp', 'opencode', 'cursor', 'cline', 'copilot', 'hermes')`,
    ),
    check(
      "ai_execution_accounts_binding_chk",
      sql`(${t.kind} = 'api_credential' and ${t.credentialId} is not null and ${t.runnerId} is null and ${t.executor} is null) or (${t.kind} = 'runner_harness' and ${t.runnerId} is not null and ${t.executor} is not null and ${t.credentialId} is null)`,
    ),
    check(
      "ai_execution_accounts_max_concurrency_chk",
      sql`${t.maxConcurrency} is null or ${t.maxConcurrency} > 0`,
    ),
  ],
);

export const aiExecutionGrants = pgTable(
  "ai_execution_grants",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    accountId: text("account_id").notNull(),
    sectorId: text("sector_id"),
    purposes: jsonb("purposes").$type<ExecutionPurpose[]>().notNull(),
    maxConcurrency: integer("max_concurrency"),
    maxDailyRuns: integer("max_daily_runs"),
    maxMonthlyUsd: doublePrecision("max_monthly_usd"),
    grantedByUserId: text("granted_by_user_id").notNull(),
    revokedAt: ts("revoked_at"),
    revokedByUserId: text("revoked_by_user_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "ai_execution_grants_account_tenant_fk",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [aiExecutionAccounts.workspaceId, aiExecutionAccounts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "ai_execution_grants_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    index("ai_execution_grants_account_idx").on(t.workspaceId, t.accountId),
    uniqueIndex("ai_execution_grants_active_scope_uq")
      .on(t.workspaceId, t.accountId, sql`coalesce(${t.sectorId}, '')`)
      .where(sql`revoked_at is null`),
    check(
      "ai_execution_grants_purposes_chk",
      sql`jsonb_typeof(${t.purposes}) = 'array' and jsonb_array_length(${t.purposes}) > 0`,
    ),
    check(
      "ai_execution_grants_max_concurrency_chk",
      sql`${t.maxConcurrency} is null or ${t.maxConcurrency} > 0`,
    ),
    check("ai_execution_grants_max_daily_runs_chk", sql`${t.maxDailyRuns} is null or ${t.maxDailyRuns} > 0`),
    check(
      "ai_execution_grants_max_monthly_usd_chk",
      sql`${t.maxMonthlyUsd} is null or ${t.maxMonthlyUsd} > 0`,
    ),
    check(
      "ai_execution_grants_revoked_chk",
      sql`(${t.revokedAt} is null and ${t.revokedByUserId} is null) or (${t.revokedAt} is not null and ${t.revokedByUserId} is not null)`,
    ),
  ],
);

export const inferenceRequests = pgTable(
  "inference_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    purpose: text("purpose", { enum: EXECUTION_PURPOSES }).$type<ExecutionPurpose>().notNull(),
    mode: text("mode", { enum: EXECUTION_MODES }).$type<ExecutionMode>().notNull(),
    sectorId: text("sector_id"),
    actorUserId: text("actor_user_id"),
    agentId: text("agent_id"),
    runId: text("run_id"),
    processRunId: text("process_run_id"),
    status: text("status", { enum: INFERENCE_REQUEST_STATUSES })
      .$type<InferenceRequestStatus>()
      .notNull()
      .default("queued"),
    selectedAccountId: text("selected_account_id"),
    failureClass: text("failure_class", { enum: INFERENCE_FAILURE_CLASSES }).$type<InferenceFailureClass>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("inference_requests_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "inference_requests_selected_account_tenant_fk",
      columns: [t.workspaceId, t.selectedAccountId],
      foreignColumns: [aiExecutionAccounts.workspaceId, aiExecutionAccounts.id],
    }).onDelete("set null"),
    foreignKey({
      name: "inference_requests_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
    foreignKey({
      name: "inference_requests_agent_tenant_fk",
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("set null"),
    foreignKey({
      name: "inference_requests_run_tenant_fk",
      columns: [t.workspaceId, t.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    }).onDelete("set null"),
    foreignKey({
      name: "inference_requests_process_run_tenant_fk",
      columns: [t.workspaceId, t.processRunId],
      foreignColumns: [processRuns.workspaceId, processRuns.id],
    }).onDelete("set null"),
    index("inference_requests_workspace_status_idx").on(t.workspaceId, t.status, t.createdAt),
    index("inference_requests_workspace_run_idx").on(t.workspaceId, t.runId).where(sql`run_id is not null`),
    check(
      "inference_requests_purpose_chk",
      sql`${t.purpose} in ('principal', 'sector', 'process', 'debate', 'desk', 'utility')`,
    ),
    check(
      "inference_requests_mode_chk",
      sql`${t.mode} in ('completion', 'server_managed_loop', 'harness_managed_loop')`,
    ),
    check(
      "inference_requests_status_chk",
      sql`${t.status} in ('queued', 'running', 'completed', 'failed', 'canceled')`,
    ),
    check(
      "inference_requests_failure_class_chk",
      sql`${t.failureClass} is null or ${t.failureClass} in ('not_started', 'refused', 'unknown')`,
    ),
  ],
);

export const inferenceAttempts = pgTable(
  "inference_attempts",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    requestId: text("request_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    laneKind: text("lane_kind", { enum: AI_LANE_KINDS }).$type<AiLaneKind>().notNull(),
    accountId: text("account_id"),
    runnerId: text("runner_id"),
    executor: text("executor", { enum: HARNESS_EXECUTORS }).$type<HarnessExecutor>(),
    model: text("model"),
    status: text("status", { enum: INFERENCE_ATTEMPT_STATUSES })
      .$type<InferenceAttemptStatus>()
      .notNull()
      .default("pending"),
    failureClass: text("failure_class", { enum: INFERENCE_FAILURE_CLASSES }).$type<InferenceFailureClass>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("inference_attempts_request_attempt_uq").on(t.requestId, t.attemptNumber),
    foreignKey({
      name: "inference_attempts_request_tenant_fk",
      columns: [t.workspaceId, t.requestId],
      foreignColumns: [inferenceRequests.workspaceId, inferenceRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "inference_attempts_account_tenant_fk",
      columns: [t.workspaceId, t.accountId],
      foreignColumns: [aiExecutionAccounts.workspaceId, aiExecutionAccounts.id],
    }).onDelete("set null"),
    foreignKey({
      name: "inference_attempts_runner_tenant_fk",
      columns: [t.workspaceId, t.runnerId],
      foreignColumns: [runners.workspaceId, runners.id],
    }).onDelete("set null"),
    index("inference_attempts_workspace_request_idx").on(t.workspaceId, t.requestId),
    check("inference_attempts_attempt_number_chk", sql`${t.attemptNumber} >= 1`),
    check("inference_attempts_lane_kind_chk", sql`${t.laneKind} in ('api', 'harness')`),
    check(
      "inference_attempts_executor_chk",
      sql`${t.executor} is null or ${t.executor} in ('claude_code', 'codex', 'antigravity', 'acp', 'opencode', 'cursor', 'cline', 'copilot', 'hermes')`,
    ),
    check(
      "inference_attempts_status_chk",
      sql`${t.status} in ('pending', 'running', 'completed', 'failed', 'canceled')`,
    ),
    check(
      "inference_attempts_failure_class_chk",
      sql`${t.failureClass} is null or ${t.failureClass} in ('not_started', 'refused', 'unknown')`,
    ),
  ],
);
