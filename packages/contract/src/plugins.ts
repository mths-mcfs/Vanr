export const PLUGIN_MANIFEST_VERSION = 1;

export const PLUGIN_SCOPES = [
  "issues:read",
  "issues:write",
  "bases:read",
  "bases:write",
  "wiki:read",
  "chat:post",
  "kv:read",
  "kv:write",
  "events:subscribe",
  "desk:bridge",
] as const;

export type PluginScope =
  | "issues:read"
  | "issues:write"
  | "bases:read"
  | "bases:write"
  | "wiki:read"
  | "chat:post"
  | "kv:read"
  | "kv:write"
  | "events:subscribe"
  | "desk:bridge";

export type PluginStatus = "active" | "paused" | "error";

export type PluginToolAccess = "read" | "write" | "approval";

export type PluginAuthKind = "oauth" | "api_key" | "none";

export type PluginUiSlot = "app" | "settings";

export type PluginCardTone = "neutral" | "info" | "success" | "warning" | "danger";

export interface PluginManifestConnector {
  id: string;
  label: string;
  description?: string;
  serverUrl: string;
  auth: PluginAuthKind;
  defaultToolAccess?: PluginToolAccess;
}

export interface PluginManifestSkill {
  name: string;
  description: string;
  body: string;
  license?: string | null;
}

export interface PluginManifestProcessTemplate {
  name: string;
  description?: string;
  spec: Record<string, unknown>;
}

export interface PluginManifestWebhook {
  name: string;
  url: string;
  events: string[];
  untrusted?: boolean;
}

export interface PluginManifestTool {
  name: string;
  description: string;
  access: PluginToolAccess;
  inputSchema: Record<string, unknown>;
  code: string;
  timeoutMs?: number;
}

export interface PluginManifestHook {
  name: string;
  events: string[];
  untrusted?: boolean;
  code: string;
  timeoutMs?: number;
}

export interface PluginManifestDeskAdapter {
  platformLabel: string;
  inboundCode: string;
  outboundCode: string;
  timeoutMs?: number;
}

export interface PluginManifestUi {
  title: string;
  description?: string;
  slot: PluginUiSlot;
  html?: string;
  url?: string;
  allowTools?: string[];
  allowKv?: boolean;
}

export interface PluginManifest {
  manifestVersion: 1;
  slug: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  icon?: string;
  accentColor?: string;
  permissions: PluginScope[];
  connectors?: PluginManifestConnector[];
  skills?: PluginManifestSkill[];
  processTemplates?: PluginManifestProcessTemplate[];
  webhooks?: PluginManifestWebhook[];
  tools?: PluginManifestTool[];
  hooks?: PluginManifestHook[];
  deskAdapter?: PluginManifestDeskAdapter;
  ui?: PluginManifestUi;
}

export interface PluginCardMetric {
  label: string;
  value: string;
  delta?: string;
  tone?: PluginCardTone;
}

export interface PluginCardField {
  label: string;
  value: string;
}

export interface PluginCardLink {
  label: string;
  href: string;
}

export interface PluginCardTable {
  columns: string[];
  rows: string[][];
}

export interface PluginCard {
  $schema: "vanr.card.v1";
  title: string;
  subtitle?: string;
  tone?: PluginCardTone;
  metrics?: PluginCardMetric[];
  fields?: PluginCardField[];
  table?: PluginCardTable;
  links?: PluginCardLink[];
  callout?: string;
}

export interface PluginProvisionedRefs {
  connectionIds: string[];
  skillIds: string[];
}

export interface PluginInstallation {
  id: string;
  slug: string;
  name: string;
  version: string;
  description: string;
  status: PluginStatus;
  manifest: PluginManifest;
  manifestHash: string;
  grantedScopes: PluginScope[];
  secretKeys: string[];
  provisioned: PluginProvisionedRefs;
  hasUi: boolean;
  hasDeskAdapter: boolean;
  toolCount: number;
  hookCount: number;
  webhookCount: number;
  installedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PluginCatalogEntry {
  slug: string;
  name: string;
  version: string;
  description: string;
  category: string;
  tiers: number[];
  accentColor: string;
  manifest: PluginManifest;
}

export interface PluginToken {
  id: string;
  installationId: string;
  name: string;
  hint: string;
  scopes: PluginScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}

export interface PluginTokenCreated extends PluginToken {
  token: string;
}

export interface PluginKvEntry {
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface PluginWebhookDelivery {
  id: string;
  installationId: string;
  kind: "webhook" | "hook";
  webhookName: string;
  eventId: string;
  eventType: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  httpStatus: number | null;
  error: string | null;
  deliveredAt: string;
}

export interface PluginUiSession {
  installationId: string;
  pluginSlug: string;
  pluginName: string;
  title: string;
  description: string | null;
  slot: PluginUiSlot;
  html: string | null;
  url: string | null;
  allowTools: string[];
  allowKv: boolean;
  allowKvWrite: boolean;
  sessionToken: string;
  expiresAt: string;
}

export interface PluginInstallInput {
  manifest?: PluginManifest;
  catalogSlug?: string;
  grantedScopes?: PluginScope[];
  secrets?: Record<string, string>;
}

export interface PluginPatchInput {
  status?: "active" | "paused";
  manifest?: PluginManifest;
  grantedScopes?: PluginScope[];
}

export interface PluginSecretsInput {
  secrets: Record<string, string | null>;
}

export interface PluginTokenInput {
  name: string;
  scopes: PluginScope[];
}

export interface PluginKvPutInput {
  value: unknown;
}

export interface PluginToolInvokeInput {
  tool: string;
  args?: Record<string, unknown>;
}

export interface PluginToolInvokeResult {
  ok: boolean;
  content: string;
  isError: boolean;
  card: PluginCard | null;
  durationMs: number;
}

export interface PluginBridgeVerifyResult {
  valid: boolean;
  installationId: string;
  workspaceId: string;
  userId: string;
  allowTools: string[];
  allowKv: boolean;
  allowKvWrite: boolean;
}

export interface PluginProcessTemplateApplyInput {
  sectorId: string;
  name?: string;
}

export interface PluginProcessTemplateApplyResult {
  processId: string;
  sectorId: string;
  name: string;
  version: number;
}
