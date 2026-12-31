import type {
  BrowserLevel,
  CommandApprovalMode,
  CommandRule,
  HarnessExecutor,
  InjectionSignal,
  InterventionFailReason,
  RunnerAccess,
  RunnerCli,
  RunnerSandbox,
  SecretBrowserBinding,
} from "@vanr/contract";
import type { NetworkPolicyFrame } from "@vanr/core/runner-protocol";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { browserProfiles, browserSessions } from "./browser-profiles";
import { createdAt, ts, updatedAt } from "./columns";
import type { BlockedLoad } from "./json";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export interface RunnerAccessRow {
  folders: { path: string; agents: string[] }[];
  tools: RunnerAccess["tools"];
}

/** Device credential rotates per minted session; reusing `tokenPrevHash` revokes the runner. */
export const runners = pgTable(
  "runners",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    name: text("name").notNull(),
    os: text("os").notNull().default(""),
    arch: text("arch").notNull().default(""),
    hostname: text("hostname").notNull().default(""),
    runnerRelease: text("runner_release").notNull().default(""),
    tokenHash: text("token_hash").notNull(),
    /** New credential handed out with the last session and not used yet. */
    tokenPendingHash: text("token_pending_hash"),
    /** Credential the current one replaced: if used again, it revokes the runner. */
    tokenPrevHash: text("token_prev_hash"),
    credentialRotatedAt: ts("credential_rotated_at"),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason", { enum: ["manual", "reuse"] }),
    sandbox: jsonb("sandbox").$type<RunnerSandbox>(),
    storeKey: text("store_key").notNull(),
    pairedByUserId: text("paired_by_user_id").notNull(),
    workDir: text("work_dir"),
    access: jsonb("access")
      .$type<RunnerAccessRow>()
      .notNull()
      .default({ folders: [], tools: { claude: false, codex: false, commands: false, browser: false } }),
    executors: jsonb("executors").$type<HarnessExecutor[]>().notNull().default([]),
    cli: jsonb("cli").$type<Partial<Record<HarnessExecutor, RunnerCli>>>().notNull().default({}),
    browser: boolean("browser").notNull().default(false),
    paused: boolean("paused").notNull().default(false),
    scope: text("scope", { enum: ["personal", "workspace"] })
      .notNull()
      .default("personal"),
    roles: jsonb("roles").$type<string[]>().notNull().default([]),
    maxConcurrentHarnesses: integer("max_concurrent_harnesses").notNull().default(4),
    lastOnlineAt: ts("last_online_at"),
    disconnectedAt: ts("disconnected_at"),
    removedAt: ts("removed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("runners_ws_id_uq").on(t.workspaceId, t.id),
    uniqueIndex("runners_token_uq").on(t.tokenHash),
    index("runners_token_pending_idx").on(t.tokenPendingHash),
    index("runners_token_prev_idx").on(t.tokenPrevHash),
    index("runners_workspace_idx").on(t.workspaceId),
    check("runners_scope_chk", sql`${t.scope} in ('personal', 'workspace')`),
    check("runners_roles_chk", sql`jsonb_typeof(${t.roles}) = 'array'`),
    check("runners_max_concurrent_harnesses_chk", sql`${t.maxConcurrentHarnesses} > 0`),
  ],
);

/** Single-use session for WebSocket `hello` (2-minute lifetime). */
export const runnerSessions = pgTable(
  "runner_sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    /** Using the session promotes the pending credential to current. */
    credentialHash: text("credential_hash"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
  },
  (t) => [index("runner_sessions_runner_idx").on(t.runnerId)],
);

export const networkRequests = pgTable(
  "network_requests",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    status: text("status", { enum: ["pending", "allowed", "denied", "removed"] })
      .notNull()
      .default("pending"),
    context: text("context").notNull().default(""),
    channelId: text("channel_id"),
    threadId: text("thread_id"),
    messageId: text("message_id"),
    runId: text("run_id"),
    sectorId: text("sector_id"),
    decidedBy: text("decided_by"),
    decidedAt: ts("decided_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("network_requests_agent_idx").on(t.agentId, t.status),
    uniqueIndex("network_requests_open_uq")
      .on(t.agentId, sql`coalesce(${t.sectorId}, '')`, t.domain)
      .where(sql`${t.status} in ('pending', 'allowed')`),
    foreignKey({
      name: "network_requests_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
  ],
);

/** Device-code pairing request (10-minute lifetime); `tokenSealed` stays sealed until runner fetch. */
export const runnerPairings = pgTable(
  "runner_pairings",
  {
    userCode: text("user_code").primaryKey(),
    deviceCodeHash: text("device_code_hash").notNull(),
    name: text("name").notNull().default(""),
    os: text("os").notNull(),
    arch: text("arch").notNull(),
    hostname: text("hostname").notNull(),
    version: text("version").notNull(),
    previousRunnerId: text("previous_runner_id"),
    status: text("status", { enum: ["pending", "approved", "denied", "claimed"] })
      .notNull()
      .default("pending"),
    workspaceId: text("workspace_id"),
    runnerId: text("runner_id"),
    signedOffBy: text("signed_off_by"),
    /** Token sealed between confirmation and runner fetch; cleared immediately once fetched. */
    tokenSealed: text("token_sealed"),
    lastPollAt: ts("last_poll_at"),
    intervalSeconds: integer("interval_seconds").notNull().default(3),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [uniqueIndex("runner_pairings_code_uq").on(t.deviceCodeHash)],
);

export interface TaskUsageRow {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  /** What the CLI says it would cost through the API (Claude Code reports it; Codex does not). Not billed. */
  costUsd: number | null;
}

export const runnerJobs = pgTable(
  "runner_jobs",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    runnerId: text("runner_id").notNull(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    assignmentId: text("assignment_id"),
    threadId: text("thread_id"),
    channelId: text("channel_id"),
    title: text("title").notNull(),
    executor: text("executor", { enum: ["claude_code", "codex", "shell"] }).notNull(),
    prompt: text("prompt").notNull(),
    status: text("status", { enum: ["queued", "running", "done", "failed", "interrupted", "canceled"] })
      .notNull()
      .default("queued"),
    resumedJobId: text("resumed_job_id"),
    branch: text("branch"),
    prUrl: text("pr_url"),
    files: jsonb("files").$type<string[]>().notNull().default([]),
    exitCode: integer("exit_code"),
    tailLine: text("tail_line"),
    result: text("result"),
    session: text("session"),
    outputTail: jsonb("output_tail").$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    endedAt: ts("ended_at"),
    lastSignalAt: ts("last_signal_at"),
    planItemId: text("plan_item_id"),
    usage: jsonb("usage").$type<TaskUsageRow | null>(),
    denied: jsonb("denied").$type<string[]>().notNull().default([]),
    diff: text("diff"),
    /** Marks job completion processing done; engine resumes from here. */
    settledAt: ts("settled_at"),
    /** Marks `usage` tokens ledgered so crash replays never double-count. */
    costRecordedAt: ts("cost_recorded_at"),
  },
  (t) => [
    index("runner_jobs_thread_idx").on(t.threadId),
    index("runner_jobs_runner_idx").on(t.runnerId),
    index("runner_jobs_assignment_idx").on(t.assignmentId),
  ],
);

export const agentEnvironments = pgTable("agent_environments", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  workspaceId: workspace(),
  status: text("status", { enum: ["none", "running", "stopped", "archived"] })
    .notNull()
    .default("none"),
  lastUsedAt: ts("last_used_at"),
  /** Cloud sandbox state; `cloudSince` null = paused, `cloudPauseAt` and `cloudNetwork` last confirmed. */
  cloud: boolean("cloud").notNull().default(false),
  cloudSandboxId: text("cloud_sandbox_id"),
  cloudSince: ts("cloud_since"),
  cloudSeenAt: ts("cloud_seen_at"),
  cloudPauseAt: ts("cloud_pause_at"),
  cloudNetwork: jsonb("cloud_network").$type<NetworkPolicyFrame>(),
  monthlyMinutes: integer("monthly_minutes"),
  stoppedBy: text("stopped_by"),
  updatedAt: updatedAt(),
});

export const cloudUsage = pgTable(
  "cloud_usage",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    day: text("day").notNull(),
    seconds: integer("seconds").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.day] }),
    index("cloud_usage_workspace_day").on(t.workspaceId, t.day),
  ],
);

/** Command/path approval rules; missing row defaults to `auto`. */
export const agentCommandPolicies = pgTable("agent_command_policies", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  workspaceId: workspace(),
  mode: text("mode", { enum: ["manual", "auto"] })
    .$type<CommandApprovalMode>()
    .notNull()
    .default("auto"),
  rules: jsonb("rules").$type<CommandRule[]>().notNull().default([]),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

export const sandboxPolicies = pgTable("sandbox_policies", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  network: text("network", { enum: ["off", "allowlist", "open"] })
    .notNull()
    .default("allowlist"),
  permittedDomains: jsonb("permitted_domains").$type<string[]>().notNull().default([]),
  minutesPerDay: integer("minutes_per_day").notNull().default(120),
  cloudIdleMinutes: integer("cloud_idle_minutes").notNull().default(10),
  cloudMonthlyMinutes: integer("cloud_monthly_minutes").notNull().default(600),
  cloudScreen: boolean("cloud_screen").notNull().default(false),
  commandTimeoutSec: integer("command_timeout_sec").notNull().default(120),
  requireApproval: boolean("require_approval").notNull().default(false),
  updatedAt: updatedAt(),
});

export const secretPrompts = pgTable(
  "secret_prompts",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").notNull(),
    name: text("name").notNull(),
    purpose: text("purpose").notNull().default(""),
    target: text("target", { enum: ["env", "file"] }).notNull(),
    filePath: text("file_path"),
    status: text("status", { enum: ["pending", "delivered", "declined", "expired", "canceled"] })
      .notNull()
      .default("pending"),
    targetUserId: text("target_user_id"),
    publicKey: text("public_key").notNull(),
    channelId: text("channel_id"),
    threadId: text("thread_id"),
    messageId: text("message_id"),
    runId: text("run_id"),
    decidedBy: text("decided_by"),
    browser: jsonb("browser").$type<SecretBrowserBinding>(),
    /** Sector the secret is asked for: once delivered it belongs to that sector's executions only. */
    sectorId: text("sector_id"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    fulfilledAt: ts("fulfilled_at"),
  },
  (t) => [
    index("secret_prompts_agent_idx").on(t.agentId),
    index("secret_prompts_pending_expires_idx").on(t.expiresAt).where(sql`status = 'pending'`),
    foreignKey({
      name: "secret_prompts_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
  ],
);

/** Null `sectorId` is the agent's own secret and participates in the unique key. */
export const runnerSecrets = pgTable(
  "runner_secrets",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").notNull(),
    name: text("name").notNull(),
    workspaceId: workspace(),
    target: text("target", { enum: ["env", "file"] }).notNull(),
    filePath: text("file_path"),
    deliveredBy: text("delivered_by"),
    browser: jsonb("browser").$type<SecretBrowserBinding>(),
    sectorId: text("sector_id"),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("runner_secrets_scope_uq").on(t.agentId, t.runnerId, t.name, t.sectorId).nullsNotDistinct(),
    foreignKey({
      name: "runner_secrets_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
  ],
);

export const INTERVENTION_FAIL_REASONS = [
  "needs_info",
  "site_blocked",
  "no_access",
  "other",
] as const satisfies readonly InterventionFailReason[];

export const browserInterventions = pgTable(
  "browser_interventions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").notNull(),
    kind: text("kind", { enum: ["login", "captcha", "confirm", "other", "intervention"] }).notNull(),
    status: text("status", { enum: ["pending", "active", "done", "failed", "canceled", "expired"] })
      .notNull()
      .default("pending"),
    instructions: text("instructions").notNull().default(""),
    url: text("url"),
    controllingUserId: text("controlling_user_id"),
    targetUserId: text("target_user_id"),
    note: text("note"),
    reason: text("reason", { enum: INTERVENTION_FAIL_REASONS }),
    channelId: text("channel_id"),
    threadId: text("thread_id"),
    messageId: text("message_id"),
    runId: text("run_id"),
    sectorId: text("sector_id"),
    processRunId: text("process_run_id"),
    stepId: text("step_id"),
    profileId: text("profile_id"),
    leaseId: text("lease_id"),
    createdAt: createdAt(),
    /** When a person took control; restarts the intervention deadline (`expiresAt`). */
    takenAt: ts("taken_at"),
    expiresAt: ts("expires_at").notNull(),
    handledAt: ts("handled_at"),
  },
  (t) => [
    index("browser_interventions_agent_idx").on(t.agentId),
    index("browser_interventions_open_expires_idx")
      .on(t.expiresAt)
      .where(sql`status in ('active', 'pending')`),
    index("browser_interventions_process_run_idx")
      .on(t.workspaceId, t.processRunId)
      .where(sql`process_run_id is not null`),
    foreignKey({
      name: "browser_interventions_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_interventions_profile_tenant_fk",
      columns: [t.workspaceId, t.profileId],
      foreignColumns: [browserProfiles.workspaceId, browserProfiles.id],
    }).onDelete("set null"),
    foreignKey({
      name: "browser_interventions_lease_tenant_fk",
      columns: [t.workspaceId, t.leaseId],
      foreignColumns: [browserSessions.workspaceId, browserSessions.id],
    }).onDelete("set null"),
    check("browser_interventions_owner_chk", sql`${t.agentId} is not null or ${t.sectorId} is not null`),
  ],
);

export const browserPolicies = pgTable("browser_policies", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  workspaceId: workspace(),
  permittedDomains: jsonb("permitted_domains").$type<string[]>().notNull().default([]),
  readDomains: jsonb("read_domains").$type<string[]>().notNull().default([]),
  /** Empty = legacy row (strict with a list, default without). */
  level: text("level").$type<BrowserLevel>(),
  privateRanges: jsonb("private_ranges").$type<string[]>().notNull().default([]),
  privateRangesRunnerId: text("private_ranges_runner_id"),
  updatedAt: updatedAt(),
});

/** Append-only trigger, no FKs; thumbnails stored outside files in blob store. */
export const browserLogEntries = pgTable(
  "browser_log_entries",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    agentId: text("agent_id"),
    runnerId: text("runner_id").notNull(),
    runId: text("run_id"),
    channelId: text("channel_id"),
    sectorId: text("sector_id"),
    processRunId: text("process_run_id"),
    stepId: text("step_id"),
    profileId: text("profile_id"),
    tool: text("tool").notNull(),
    action: jsonb("action").$type<Record<string, unknown>>().notNull(),
    url: text("url"),
    outcome: text("outcome", { enum: ["ok", "error", "blocked"] }).notNull(),
    message: text("message"),
    blocked: jsonb("blocked").$type<BlockedLoad[]>().notNull().default([]),
    signals: jsonb("signals").$type<InjectionSignal[]>().notNull().default([]),
    shotKey: text("shot_key"),
    at: ts("at").notNull(),
  },
  (t) => [
    index("browser_log_entries_agent_idx").on(t.agentId, t.at),
    index("browser_log_entries_run_idx").on(t.runId),
    index("browser_log_entries_sector_idx").on(t.sectorId, t.at).where(sql`sector_id is not null`),
    index("browser_log_entries_process_run_idx")
      .on(t.workspaceId, t.processRunId, t.at)
      .where(sql`process_run_id is not null`),
    check("browser_log_entries_owner_chk", sql`${t.agentId} is not null or ${t.sectorId} is not null`),
  ],
);
