import type { McpScope } from "@vanr/contract";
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
import { createdAt, ts, updatedAt } from "./columns";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export type ToolAccessLevel = "read" | "write" | "approval" | "off";

export interface StoredTool {
  name: string;
  description: string;
  label: string;
  access: ToolAccessLevel;
  proposedAccess: ToolAccessLevel;
  readOnlyHint: boolean;
  inputSchema: Record<string, unknown>;
  /** The workspace has decided on this tool; a new tool without a decision stays away from agents. */
  confirmed: boolean;
}

export const connections = pgTable(
  "connections",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    connector: text("connector").notNull(),
    custom: boolean("custom").notNull().default(false),
    label: text("label").notNull(),
    accountDisplayName: text("account_display_name"),
    serverUrl: text("server_url"),
    authKind: text("auth_kind", { enum: ["api_key", "oauth", "none"] }).notNull(),
    /** Sealed JSON: {apiKey} or the OAuth tokens. */
    secret: text("secret"),
    tools: jsonb("tools").$type<StoredTool[]>().notNull().default([]),
    vettedAt: ts("vetted_at"),
    status: text("status", { enum: ["pending", "active", "reauth_required"] })
      .notNull()
      .default("active"),
    createdBy: text("created_by"),
    /** Agent's own account overrides the workspace connection for that service. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    scopeRequest: jsonb("scope_request").$type<ScopeRequest | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    index("connections_workspace_idx").on(t.workspaceId),
    index("connections_agent_idx").on(t.agentId),
    uniqueIndex("connections_agent_connector_uq")
      .on(t.agentId, t.connector)
      .where(sql`${t.agentId} is not null and ${t.revokedAt} is null and ${t.status} <> 'pending'`),
  ],
);

export interface ScopeRequest {
  /** Union of the scope already requested and what the service required (RFC 6749 §3.3). */
  scope: string;
  attempts: number;
  tool: string;
  at: string;
}

export const oauthStates = pgTable(
  "oauth_states",
  {
    state: text("state").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: ["connector", "github_app", "mail"] }).notNull(),
    targetId: text("target_id"),
    /** Sealed JSON: PKCE verifier, client and token endpoint. */
    secret: text("secret"),
    nextPath: text("next_path").notNull(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("oauth_states_exp_idx").on(t.expiresAt)],
);

/** Empty `connectionId` for built-ins, `*`, `tool:<name>`, and `deny:<name>`. */
export const agentGrants = pgTable(
  "agent_grants",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    connectionId: text("connection_id").notNull().default(""),
    scope: text("scope").notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.connectionId, t.scope] })],
);

/** Channel rules can only restrict workspace grants (`*` = all connections). */
export const agentChannelAccess = pgTable(
  "agent_channel_access",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    channelId: text("channel_id").notNull(),
    connectionId: text("connection_id").notNull(),
    level: text("level", { enum: ["off", "read", "approval"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.channelId, t.connectionId] })],
);

export const githubInstallations = pgTable(
  "github_installations",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    accountUsername: text("account_username").notNull(),
    suspended: boolean("suspended").notNull().default(false),
    repoScope: text("repo_scope", { enum: ["all", "selected"] })
      .notNull()
      .default("selected"),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [index("github_installations_workspace_idx").on(t.workspaceId)],
);

export interface MailPolicyRow {
  folders: string[];
  senderAllowlist: string[];
  lookbackDays: number | null;
  recipientAllowlist: string[];
  sendsPerDay: number;
  autoSend: boolean;
  senderAddress: string | null;
}

export const mailConnections = pgTable(
  "mail_connections",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    provider: text("provider").notNull(),
    preset: text("preset"),
    via: text("via", { enum: ["composio", "imap"] }).notNull(),
    address: text("address").notNull(),
    label: text("label").notNull(),
    status: text("status", { enum: ["pending", "active", "reauth_required"] })
      .notNull()
      .default("active"),
    secret: text("secret"),
    disabledActions: jsonb("disabled_actions").$type<string[]>().notNull().default([]),
    confirmActions: jsonb("confirm_actions").$type<string[]>().notNull().default([]),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("mail_connections_address_uq").on(t.workspaceId, t.address),
    unique("mail_connections_workspace_id_id_uq").on(t.workspaceId, t.id),
  ],
);

export const agentMailboxes = pgTable(
  "agent_mailboxes",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => mailConnections.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    level: text("level", { enum: ["none", "read", "read_write"] }).notNull(),
    deletable: boolean("deletable").notNull().default(false),
    policy: jsonb("policy").$type<MailPolicyRow>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.accountId] })],
);

export interface DatabasePolicyRow {
  tables: string[];
  maskedColumns: string[];
  queriesPerDay: number | null;
  timeoutSeconds: 15 | 30 | 60;
}

export const dataSources = pgTable(
  "data_sources",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    label: text("label").notNull(),
    provider: text("provider").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(5432),
    database: text("database").notNull(),
    username: text("username").notNull(),
    sslmode: text("sslmode", { enum: ["disable", "require", "verify-full"] })
      .notNull()
      .default("require"),
    secret: text("secret").notNull(),
    status: text("status", { enum: ["active", "reauth_required"] })
      .notNull()
      .default("active"),
    canWrite: boolean("can_write").notNull().default(false),
    disabledActions: jsonb("disabled_actions").$type<string[]>().notNull().default([]),
    hiddenSuggestion: jsonb("hidden_suggestion").$type<string[]>().notNull().default([]),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("data_sources_workspace_idx").on(t.workspaceId)],
);

export const agentDatabases = pgTable(
  "agent_databases",
  {
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => dataSources.id, { onDelete: "cascade" }),
    workspaceId: workspace(),
    level: text("level", { enum: ["none", "read"] }).notNull(),
    policy: jsonb("policy").$type<DatabasePolicyRow>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.connectionId] })],
);

export const integrationUsage = pgTable(
  "integration_usage",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    /** Null for a sector's own use (no agent): then `sectorId` is set and the quota counts per sector. */
    agentId: text("agent_id"),
    sectorId: text("sector_id"),
    resourceId: text("resource_id").notNull(),
    kind: text("kind", { enum: ["mail_send", "db_query"] }).notNull(),
    at: ts("at").notNull(),
  },
  (t) => [
    index("integration_usage_idx").on(t.agentId, t.resourceId, t.kind, t.at),
    index("integration_usage_sector_idx")
      .on(t.sectorId, t.resourceId, t.kind, t.at)
      .where(sql`sector_id is not null`),
    foreignKey({
      name: "integration_usage_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("restrict"),
    check("integration_usage_actor_chk", sql`${t.agentId} is not null or ${t.sectorId} is not null`),
  ],
);

export interface S3ConfigRow {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string | null;
  pathAddressing: boolean;
}

export interface StorageMigrationRow {
  status: "running" | "done" | "failed";
  copied: number;
  total: number;
  error: string | null;
}

export const workspaceStorage = pgTable("workspace_storage", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["builtin", "s3"] }).notNull(),
  s3: jsonb("s3").$type<S3ConfigRow>(),
  secret: text("secret"),
  accessKeyIdPreview: text("access_key_id_preview"),
  secretPreview: text("secret_preview"),
  transfer: jsonb("transfer").$type<StorageMigrationRow>(),
  updatedAt: updatedAt(),
});

export interface StoredFormField {
  key: string;
  title: string;
  kind: "text" | "number" | "integer" | "boolean" | "choice";
  choices: string[];
  required: boolean;
}

export interface StoredInputForm {
  key: string;
  message: string;
  fields: StoredFormField[];
}

export type ConnectorTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

/** Polled with `FOR UPDATE SKIP LOCKED` and `lease_until`. */
export const connectorTasks = pgTable(
  "connector_tasks",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    threadId: text("thread_id"),
    runId: text("run_id"),
    requestedBy: text("requested_by"),
    tool: text("tool").notNull(),
    toolLabel: text("tool_label").notNull(),
    label: text("label").notNull(),
    remoteTaskId: text("remote_task_id").notNull(),
    /** Pinned at plan time; re-checked on every poll and answer. */
    access: text("access", { enum: ["read", "write", "approval", "off"] })
      .$type<ToolAccessLevel>()
      .notNull(),
    asks: boolean("asks").notNull(),
    status: text("status", {
      enum: ["working", "input_required", "completed", "failed", "cancelled", "expired"],
    })
      .$type<ConnectorTaskStatus>()
      .notNull(),
    statusMessage: text("status_message"),
    pollIntervalMs: integer("poll_interval_ms").notNull(),
    nextPollAt: ts("next_poll_at"),
    expiresAt: ts("expires_at"),
    leaseUntil: ts("lease_until"),
    forms: jsonb("forms").$type<StoredInputForm[]>(),
    declined: jsonb("declined").$type<string[]>(),
    /** Keys of the questions the server took an answer for: a poll that only repeats them is still `working`. */
    answered: jsonb("answered").$type<string[]>().notNull().default([]),
    result: text("result"),
    isError: boolean("is_error").notNull().default(false),
    rounds: integer("rounds").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    messageId: text("message_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("connector_tasks_remote_uq").on(t.connectionId, t.remoteTaskId),
    index("connector_tasks_due_idx").on(t.status, t.nextPollAt),
  ],
);

export const agentMailInboxes = pgTable(
  "agent_mail_inboxes",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["agentmail", "memory"] }).notNull(),
    remoteId: text("remote_id").notNull(),
    address: text("address").notNull(),
    dailySendCap: integer("daily_send_cap").notNull().default(20),
    createdBy: text("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("agent_mail_inboxes_agent_uq").on(t.agentId),
    uniqueIndex("agent_mail_inboxes_remote_uq").on(t.provider, t.remoteId),
  ],
);

export const agentMailInboxMessages = pgTable(
  "agent_mail_inbox_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    inboxId: text("inbox_id")
      .notNull()
      .references(() => agentMailInboxes.id, { onDelete: "cascade" }),
    /** The message's id at the provider: the same delivery repeated is stored once. */
    remoteId: text("remote_id").notNull(),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    /** The conversation an `out` mail was sent from: only that channel's readers see it. Null for incoming mail. */
    channelId: text("channel_id"),
    from: text("from").notNull(),
    to: jsonb("to").$type<string[]>().notNull(),
    cc: jsonb("cc").$type<string[]>().notNull().default([]),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    at: ts("at").notNull(),
  },
  (t) => [
    uniqueIndex("agent_mail_inbox_messages_remote_uq").on(t.inboxId, t.remoteId),
    index("agent_mail_inbox_messages_inbox_idx").on(t.inboxId, t.at),
  ],
);

/** Read-only personal MCP token; only SHA-256 is stored. */
export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    hint: text("hint").notNull(),
    scopes: jsonb("scopes").$type<McpScope[]>().notNull().default(["chat", "wiki", "issues"]),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    uniqueIndex("mcp_tokens_hash_uq").on(t.tokenHash),
    index("mcp_tokens_user_idx").on(t.workspaceId, t.userId),
  ],
);
