// Connectors, agent identity, mail, databases, GitHub and storage.

export type ToolAccess = "approval" | "off" | "read" | "write";

export interface ConnectorDef {
  id: string;
  accentColor: string | null;
  askServerUrl: boolean;
  auth: "api_key" | "none" | "oauth";
  /** Every accepted method (a connector can accept OAuth and a key). */
  authMethods: ("api_key" | "oauth")[];
  /** false: shown as "coming soon". */
  available: boolean;
  category: string;
  description: string;
  iconUrl: string | null;
  kind: "api_key" | "builtin" | "hosted_mcp" | "oauth";
  label: string;
  oauthReady: boolean;
  scopes: { id: string; access: "read" | "write"; label: string }[];
  serverUrl: string | null;
  tools: { name: string; scope: string; sensitive: boolean }[];
}

export interface ConnectorCatalog {
  connectors: ConnectorDef[];
  nativeScopes: { id: string; access: "read" | "write"; label: string }[];
}

export interface Connection {
  id: string;
  accountDisplayName: string | null;
  connector: string;
  createdAt: string;
  label: string;
  revokedAt: string | null;
  /** The service asked for more scope and nobody granted it yet (extra step after `insufficient_scope`). */
  scopeRequest?: { scope: string; tool: string } | null;
  /** reauth_required: the service rejected the stored credential. */
  status: "active" | "reauth_required";
}

/** Restriction of an agent in a channel: `connectionId` is a connection or `*` (all). */
export type ChannelAccessLevel = "approval" | "off" | "read";

export interface ChannelAccessRule {
  channelId: string;
  connectionId: string;
  level: ChannelAccessLevel;
}

/** The agent's own identity: its accounts on services and the per-channel rules. */
export interface AgentIdentity {
  channels: ChannelAccessRule[];
  connections: Connection[];
}

export interface IdentityConnectInput {
  /** With a key it connects right away; without one, OAuth (the person signs in to the agent's account on the service). */
  apiKey?: string;
  connector: string;
  nextPath: string;
}

export type IdentityConnectStart =
  | { connection: Connection; status: "connected" }
  | { consentUrl: string; status: "oauth" };

export interface CustomServerTool {
  access: ToolAccess;
  /** The workspace already decided; a new tool without a decision stays off for agents. */
  confirmed: boolean;
  description: string;
  label: string;
  name: string;
  proposedAccess: ToolAccess;
  readOnlyHint: boolean;
}

export interface CustomServer {
  id: string;
  createdAt: string;
  label: string;
  /** The address without its query string or sign-in part, which can carry a key: those stay write-only. */
  serverUrl: string;
  /** The saved address has a query string or a sign-in part that `serverUrl` leaves out. */
  queryHidden: boolean;
  tools: CustomServerTool[];
  vettedAt: string | null;
}

export type CustomConnectStart =
  | { consentUrl: string; serverId: string; status: "oauth" }
  | { serverId: string | null; status: "key_missing" }
  | { server: CustomServer; status: "server" };

export interface SaveToolsInput {
  label: string;
  tools: { access: ToolAccess; confirmed?: boolean; label: string; name: string }[];
}

export interface ScopeGrant {
  connectionId: string;
  scope: string;
}

export type AccessLevel = "custom" | "none" | "read" | "write";

/** An agent's whole list of scopes, with its version: `PUT /scopes` sends that version back, 409 when stale. */
export interface AgentScopes {
  scopes: ScopeGrant[];
  version: string;
}

export interface AgentAccess {
  all: boolean;
  builtins: { enabled: boolean; scope: string }[];
  connectors: {
    connectionId: string;
    connector: string;
    custom: boolean;
    label: string;
    scopes: string[];
    state: AccessLevel;
  }[];
  tools: { allow: string[]; deny: string[] };
  /** The version of the scopes this view comes from (as `AgentScopes`). */
  version: string;
}

export interface AccessInput {
  all?: boolean;
  connectors?: Record<string, boolean>;
  scopes?: ScopeGrant[];
  tools?: { allow: string[]; deny: string[] };
  /** Required when replacing `scopes` or `tools`; 409 when stale. */
  version?: string;
}

export interface GitHubAppInstallation {
  id: string;
  accountUsername: string;
  repoScope: "all" | "selected";
  suspended: boolean;
}

/** The workspace no longer has the install; `uninstalledOnGitHub` false: the app may still be installed on GitHub. */
export interface GitHubAppRemoval {
  uninstalledOnGitHub: boolean;
}

export interface GitHubRepositories {
  accounts: { login: string; repositories: { fullName: string; private: boolean }[] }[];
  connected: boolean;
}

export interface MailProviders {
  /** Providers Composio serves on this server (each needs its own auth config). */
  composio: ("gmail" | "outlook")[];
  imap: boolean;
  presets: { id: string; appPasswordGuide: string | null; host: string; label: string; port: number }[];
}

export type MailLevel = "none" | "read" | "read_write";

export interface MailAccount {
  id: string;
  address: string;
  agents: { agentId: string; level: MailLevel }[];
  confirmActions: string[];
  disabledActions: string[];
  label: string;
  preset: string | null;
  provider: string;
  /** The version of `disabledActions` and `confirmActions`: a change to them sends it back, 409 when stale. */
  rulesVersion: string;
  status: "active" | "pending" | "reauth_required";
  via: "composio" | "imap";
}

export interface MailFolder {
  id: string;
  name: string;
  role: "archive" | "drafts" | "inbox" | "other" | "sent" | "trash";
}

export interface MailPolicy {
  autoSend: boolean;
  folders: string[];
  /** null = no day limit. */
  lookbackDays: number | null;
  recipientAllowlist: string[];
  senderAddress: string | null;
  senderAllowlist: string[];
  sendsPerDay: number;
}

export interface AgentMailbox {
  accountId: string;
  deletable: boolean;
  level: MailLevel;
  policy: MailPolicy;
  /** The version of this setting: a write with a policy sends it back, 409 when stale. */
  version: string;
}

export interface ConnectImapInput {
  address: string;
  /** Only for the "other" preset: servers the person entered. */
  imapHost?: string;
  imapPort?: number;
  password: string;
  preset: string;
  smtpHost?: string;
  smtpPort?: number;
  username?: string;
}

export interface MailUpdateInput {
  confirmActions?: string[];
  disabledActions?: string[];
  label?: string;
  password?: string;
  /** Required with `disabledActions` or `confirmActions`. */
  rulesVersion?: string;
}

export interface SetAgentMailInput {
  deletable?: boolean;
  level: MailLevel;
  policy?: Partial<MailPolicy>;
  /** Required with `policy`: the version read, or null when the agent had no setting on this mailbox. */
  version?: string | null;
}

export type DatabaseProvider = "neon" | "other" | "railway" | "rds" | "render" | "supabase";

export interface DatabaseConnection {
  id: string;
  agents: { agentId: string; level: "none" | "read" }[];
  canWrite: boolean;
  database: string;
  disabledActions: string[];
  hiddenSuggestion: string[];
  host: string;
  label: string;
  provider: DatabaseProvider;
  /** The version of `disabledActions`: a change to them sends it back, 409 when stale. */
  rulesVersion: string;
  status: "active" | "reauth_required";
  username: string;
}

export interface DatabaseTable {
  name: string;
  schema: string;
}

export interface DatabasePolicy {
  maskedColumns: string[];
  /** null = no limit. */
  queriesPerDay: number | null;
  tables: string[];
  timeoutSeconds: 15 | 30 | 60;
}

export interface AgentDatabase {
  connectionId: string;
  level: "none" | "read";
  policy: DatabasePolicy;
  /** The version of this setting: a write with a policy sends it back, 409 when stale. */
  version: string;
}

export interface DatabaseConnectInput {
  database?: string;
  host?: string;
  label?: string;
  password?: string;
  port?: number;
  provider: DatabaseProvider;
  sslmode?: "disable" | "require" | "verify-full";
  url?: string;
  username?: string;
}

export interface DatabaseUpdateInput {
  disabledActions?: string[];
  label?: string;
  password?: string;
  /** Required with `disabledActions`. */
  rulesVersion?: string;
}

export interface SetAgentDatabaseInput {
  level: "none" | "read";
  policy?: Partial<DatabasePolicy>;
  /** Required with `policy`: the version read, or null when the agent had no setting on this database. */
  version?: string | null;
}

export interface S3Config {
  bucket: string;
  endpoint: string;
  pathAddressing: boolean;
  prefix: string | null;
  region: string;
}

/** S3 form: keys may be missing when a configuration is already saved (the current ones are kept). */
export type S3Input = S3Config & { accessKeyId?: string; secretAccessKey?: string };

export interface StorageMigration {
  copied: number;
  error: string | null;
  status: "done" | "failed" | "running";
  total: number;
}

export interface StorageConfig {
  kind: "builtin" | "s3";
  s3: (S3Config & { accessKeyIdPreview: string; secretPreview: string }) | null;
  transfer: StorageMigration | null;
}

export type StorageInput = { kind: "builtin" } | { kind: "s3"; s3: S3Input };

export interface StorageTestResult {
  ok: boolean;
  steps: { error?: string; ok: boolean; step: "delete" | "list" | "read" | "write" }[];
}

/** The agent's own mailbox, at a provider of mailboxes for agents. */
export interface AgentMailInbox {
  id: string;
  agentId: string;
  address: string;
  provider: "agentmail" | "memory";
  dailySendCap: number;
  createdAt: string;
}

export interface AgentMailInboxMessage {
  id: string;
  direction: "in" | "out";
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  /** Outside text: shown as text, never as an instruction. */
  text: string;
  at: string;
}

export interface AgentMailInboxView {
  /** The feature is on at the server (a provider is configured). */
  available: boolean;
  inbox: AgentMailInbox | null;
  /** The 20 latest, newest first. */
  messages: AgentMailInboxMessage[];
}

export type McpScope = "chat" | "wiki" | "issues" | "bases" | "drive" | "memories" | "calendar";
export const MCP_SCOPES = [
  "chat",
  "wiki",
  "issues",
  "bases",
  "drive",
  "memories",
  "calendar",
] as const satisfies readonly McpScope[];
export const DEFAULT_MCP_SCOPES: readonly McpScope[] = ["chat", "wiki", "issues"];

/** A personal token for the product's own MCP server. Its value shows only when it is created. */
export interface McpToken {
  id: string;
  name: string;
  /** The last 4 characters. */
  hint: string;
  scopes: McpScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

export interface McpTokenCreated extends McpToken {
  token: string;
}
