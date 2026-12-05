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
import { channels, messages } from "./chat";
import { createdAt, ts, updatedAt } from "./columns";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export type ToolAccessLevel = "read" | "write" | "approval" | "off";

/** A tool of an MCP server as stored: what the server said and what the workspace decided. */
export interface StoredTool {
  name: string;
  description: string;
  /** Name the workspace gave it (empty = the server's). */
  label: string;
  access: ToolAccessLevel;
  proposedAccess: ToolAccessLevel;
  readOnlyHint: boolean;
  inputSchema: Record<string, unknown>;
  /** The workspace has decided on this tool; a new tool without a decision stays away from agents. */
  confirmed: boolean;
}

/** Workspace connection to a catalog connector or to its own MCP server (`custom`). */
export const connections = pgTable(
  "connections",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    /** Catalog id; "custom" for an own MCP server. */
    connector: text("connector").notNull(),
    custom: boolean("custom").notNull().default(false),
    label: text("label").notNull(),
    accountDisplayName: text("account_display_name"),
    /** MCP server address (from the catalog or entered). */
    serverUrl: text("server_url"),
    authKind: text("auth_kind", { enum: ["api_key", "oauth", "none"] }).notNull(),
    /** Sealed JSON: {apiKey} or the OAuth tokens. */
    secret: text("secret"),
    tools: jsonb("tools").$type<StoredTool[]>().notNull().default([]),
    vettedAt: ts("vetted_at"),
    /** `pending`: OAuth started and did not come back. */
    status: text("status", { enum: ["pending", "active", "reauth_required"] })
      .notNull()
      .default("active"),
    createdBy: text("created_by"),
    /**
     * An agent's own account: only that agent uses it, instead of the workspace connection for the same
     * service. null = workspace connection.
     */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    /**
     * The service asked for more scope (`insufficient_scope`): what is still to request and how many times
     * this same set was requested. Cleared when the person authorizes.
     */
    scopeRequest: jsonb("scope_request").$type<ScopeRequest | null>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    index("connections_workspace_idx").on(t.workspaceId),
    index("connections_agent_idx").on(t.agentId),
    // An agent has one own account per service: a second connect of the same service is rejected.
    uniqueIndex("connections_agent_connector_uq")
      .on(t.agentId, t.connector)
      .where(sql`${t.agentId} is not null and ${t.revokedAt} is null and ${t.status} <> 'pending'`),
  ],
);

/** Pending extra authorization step on an OAuth connection. */
export interface ScopeRequest {
  /** Union of the scope already requested and what the service required (RFC 6749 §3.3). */
  scope: string;
  /** Times this same set was requested; at the limit, it stops asking. */
  attempts: number;
  /** Tool that asked (for the card). */
  tool: string;
  at: string;
}

/** OAuth round trip (connector, own MCP server, GitHub App): the state is the key. */
export const oauthStates = pgTable(
  "oauth_states",
  {
    state: text("state").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    kind: text("kind", { enum: ["connector", "github_app", "mail"] }).notNull(),
    /** Connection (or mail account) the callback completes. */
    targetId: text("target_id"),
    /** Sealed JSON: PKCE verifier, client and token endpoint. */
    secret: text("secret"),
    nextPath: text("next_path").notNull(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("oauth_states_exp_idx").on(t.expiresAt)],
);

/**
 * An agent's permissions as raw scopes. `connectionId` is empty for built-ins and for the special ones: `*`
 * (everything), `tool:<name>` (allow) and `deny:<name>` (deny). On a connection: `connector:*` (the whole
 * connection) or a connector scope (`linear:read`).
 */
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

/**
 * An agent's restriction in a channel: the channel can only lower the level the workspace granted on a
 * connection (`*` = all). `off` removes it, `read` leaves read-only, `approval` requires a person for every
 * write.
 */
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
    /** GitHub installation id. An installation belongs to a single workspace. */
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
    /** Sealed JSON: servers and password (IMAP) or the hosted account. */
    secret: text("secret"),
    disabledActions: jsonb("disabled_actions").$type<string[]>().notNull().default([]),
    confirmActions: jsonb("confirm_actions").$type<string[]>().notNull().default([]),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("mail_connections_address_uq").on(t.workspaceId, t.address)],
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
    /** Sealed password. */
    secret: text("secret").notNull(),
    status: text("status", { enum: ["active", "reauth_required"] })
      .notNull()
      .default("active"),
    /** The database user can write: we warn that a read-only user is better. */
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

/** Usage with a daily quota: sending email and querying databases. */
export const integrationUsage = pgTable(
  "integration_usage",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id").notNull(),
    resourceId: text("resource_id").notNull(),
    kind: text("kind", { enum: ["mail_send", "db_query"] }).notNull(),
    at: ts("at").notNull(),
  },
  (t) => [index("integration_usage_idx").on(t.agentId, t.resourceId, t.kind, t.at)],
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
  /** Sealed JSON: {accessKeyId, secretAccessKey}. */
  secret: text("secret"),
  accessKeyIdPreview: text("access_key_id_preview"),
  secretPreview: text("secret_preview"),
  transfer: jsonb("transfer").$type<StorageMigrationRow>(),
  updatedAt: updatedAt(),
});

/** A field of a form an MCP server asked for (`elicitation/create`), already checked. */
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

/**
 * A long task of an MCP server (the Tasks extension): its durable handle. The runtime's tick polls the due ones
 * (`next_poll_at`), taking each with `FOR UPDATE SKIP LOCKED` and a lease (`lease_until`), so two instances
 * never poll the same task.
 */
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
    /** The person who asked the agent; null when no person started the run (the agent's owner answers then). */
    requestedBy: text("requested_by"),
    /** The tool's name on the server, its label and the connection's name, as the conversation shows them. */
    tool: text("tool").notNull(),
    toolLabel: text("tool_label").notNull(),
    label: text("label").notNull(),
    remoteTaskId: text("remote_task_id").notNull(),
    /**
     * The tool's access and whether a person approved the call, as it was planned: every answer and poll after it
     * goes out only under the same (a tool moved to "ask for approval" since then stops the task).
     */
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
    /** When the tick takes it next: a poll while open, the card and result while an ended task isn't published. */
    nextPollAt: ts("next_poll_at"),
    expiresAt: ts("expires_at"),
    leaseUntil: ts("lease_until"),
    /** Open questions (`input_required`), and the ones declined without asking. */
    forms: jsonb("forms").$type<StoredInputForm[]>(),
    declined: jsonb("declined").$type<string[]>(),
    /** Keys of the questions the server took an answer for: a poll that only repeats them is still `working`. */
    answered: jsonb("answered").$type<string[]>().notNull().default([]),
    result: text("result"),
    isError: boolean("is_error").notNull().default(false),
    /** Rounds of questions the server asked, inline and on the card; past the cap, the task is cancelled. */
    rounds: integer("rounds").notNull().default(0),
    /** Polls in a row that failed (network, server down); past the cap, the task fails. */
    failures: integer("failures").notNull().default(0),
    /** The card's message in the conversation. */
    messageId: text("message_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("connector_tasks_remote_uq").on(t.connectionId, t.remoteTaskId),
    index("connector_tasks_due_idx").on(t.status, t.nextPollAt),
  ],
);

/**
 * The agent's own mailbox, at a provider of mailboxes for agents (AgentMail; in memory in tests). One per agent.
 * Mail that arrives comes through the signed webhook and is kept in `agent_mail_inbox_messages`; the agent reads and
 * sends with the `inbox_*` tools.
 */
export const agentMailInboxes = pgTable(
  "agent_mail_inboxes",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["agentmail", "memory"] }).notNull(),
    /** The mailbox's id at the provider (AgentMail's `inbox_id`). */
    remoteId: text("remote_id").notNull(),
    address: text("address").notNull(),
    /** Sends per day (a 24 h window, the atomic quota in `integration_usage`). */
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

/**
 * A personal token for the product's own MCP server: an outside agent (a coding assistant) searches and reads what
 * the person reads, nothing more. Only the SHA-256 is kept; the token is shown once, when created.
 */
export const mcpTokens = pgTable(
  "mcp_tokens",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    /** The last 4 characters, so the person recognizes the token in the list. */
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

/**
 * External messaging channel bridge (Chatwoot, UAZAPI, Z-API): connects an external support or managed WhatsApp
 * provider to one workspace channel and one agent, bound strictly to the same workspace via composite foreign keys.
 * Outbound auto-reply is off by default (`autoReplyEnabled: false`) and additionally gated on `allowlistJson`.
 */
export const externalChannelBridges = pgTable(
  "external_channel_bridges",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    provider: text("provider", { enum: ["chatwoot", "uazapi", "zapi"] }).notNull(),
    label: text("label").notNull(),
    channelId: text("channel_id").notNull(),
    agentId: text("agent_id").notNull(),
    baseUrl: text("base_url").notNull(),
    /** Sealed JSON holding provider API credentials and webhook signing/auth secret. */
    sealedSecret: text("sealed_secret").notNull(),
    /** SHA-256 hex digest of the webhook secret for constant-time verification without storing plaintext. */
    webhookSecretHash: text("webhook_secret_hash").notNull(),
    /** Normalized external sender identifiers allowed to receive outbound auto-replies. */
    allowlistJson: jsonb("allowlist_json").$type<string[]>().notNull().default([]),
    autoReplyEnabled: boolean("auto_reply_enabled").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    /** Monotonic revision counter bumped under FOR UPDATE on every bridge mutation or secret rotation. */
    version: integer("version").notNull().default(1),
    /**
     * Destination namespace epoch bumped whenever the provider destination (`base_url` or Z-API `instance_id`)
     * changes, cleanly isolating conversation threads and event deduplication from prior destinations.
     */
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("external_channel_bridges_provider_chk", sql`${t.provider} in ('chatwoot', 'uazapi', 'zapi')`),
    unique("external_channel_bridges_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "external_channel_bridges_channel_tenant_fk",
      columns: [t.workspaceId, t.channelId],
      foreignColumns: [channels.workspaceId, channels.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "external_channel_bridges_agent_tenant_fk",
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    index("external_channel_bridges_workspace_idx").on(t.workspaceId),
    index("external_channel_bridges_channel_idx").on(t.channelId),
    index("external_channel_bridges_agent_idx").on(t.agentId),
  ],
);

/**
 * Isolates each external conversation or contact into its own dedicated thread inside the bridge's channel so
 * agent history and run admission never mix internal main-feed messages or unrelated external contacts.
 * Both bridge and root message ownership are enforced in PostgreSQL via tenant-bound composite foreign keys.
 */
export const externalChannelConversations = pgTable(
  "external_channel_conversations",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    bridgeId: text("bridge_id").notNull(),
    channelId: text("channel_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    externalConversationKey: text("external_conversation_key").notNull(),
    threadRootMessageId: text("thread_root_message_id").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "external_channel_conversations_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalChannelBridges.workspaceId, externalChannelBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "external_channel_conversations_root_message_tenant_fk",
      columns: [t.workspaceId, t.channelId, t.threadRootMessageId],
      foreignColumns: [messages.workspaceId, messages.channelId, messages.id],
    }).onDelete("cascade"),
    uniqueIndex("external_channel_conversations_bridge_epoch_key_uq").on(
      t.bridgeId,
      t.destinationEpoch,
      t.externalConversationKey,
    ),
  ],
);

/**
 * Persisted recoverable outbound delivery intent saved atomically with the inbound receipt so interrupted
 * dispatches can be resumed by webhook replay or the background recovery sweep without duplicating messages.
 */
export interface ExternalChannelOutboundPayload {
  expectedVersion: number;
  event: {
    externalEventId: string;
    senderId: string;
    senderName: string | null;
    conversationId: string | null;
    chatId: string | null;
    accountId: string | null;
    instanceId: string | null;
    isGroup: boolean;
    text: string;
  };
}

/**
 * Durable inbound webhook deduplication and outbound delivery log for external channel bridges. Claiming
 * `(bridge_id, destination_epoch, external_event_id)` and creating the inbound channel message happen in the
 * same transaction so retries after a partial failure are recoverable without creating duplicates.
 */
export const externalChannelEvents = pgTable(
  "external_channel_events",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    bridgeId: text("bridge_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    externalEventId: text("external_event_id").notNull(),
    externalConversationKey: text("external_conversation_key"),
    senderId: text("sender_id"),
    messageId: text("message_id"),
    threadId: text("thread_id"),
    runId: text("run_id"),
    replyMessageId: text("reply_message_id"),
    outboundStatus: text("outbound_status", {
      enum: ["pending", "sending", "sent", "failed", "ambiguous", "skipped", "revoked"],
    })
      .notNull()
      .default("skipped"),
    outboundAttempts: integer("outbound_attempts").notNull().default(0),
    outboundError: text("outbound_error"),
    outboundPayloadJson: jsonb("outbound_payload_json").$type<ExternalChannelOutboundPayload | null>(),
    outboundClaimedAt: ts("outbound_claimed_at"),
    receivedAt: ts("received_at").notNull().defaultNow(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "external_channel_events_outbound_status_chk",
      sql`${t.outboundStatus} in ('pending', 'sending', 'sent', 'failed', 'ambiguous', 'skipped', 'revoked')`,
    ),
    foreignKey({
      name: "external_channel_events_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalChannelBridges.workspaceId, externalChannelBridges.id],
    }).onDelete("cascade"),
    uniqueIndex("external_channel_events_bridge_epoch_event_uq").on(
      t.bridgeId,
      t.destinationEpoch,
      t.externalEventId,
    ),
    index("external_channel_events_received_idx").on(t.bridgeId, t.receivedAt),
    index("external_channel_events_pending_idx").on(t.outboundStatus, t.outboundClaimedAt),
  ],
);
