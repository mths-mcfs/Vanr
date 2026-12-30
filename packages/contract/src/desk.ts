import type { BaseFilter } from "./bases.ts";
import type { InjectionSignal } from "./browser.ts";
import type { ProcessRunStatus } from "./processes.ts";

export type DeskPlatform = "whatsapp" | "instagram" | "facebook" | "email" | "plugin";
export const DESK_PLATFORMS = ["whatsapp", "instagram", "facebook", "email", "plugin"] as const;
export type DeskProvider =
  | "uazapi"
  | "zapi"
  | "whatsapp_cloud"
  | "instagram_meta"
  | "messenger_meta"
  | "email_imap"
  | "plugin_adapter";
export const DESK_PROVIDERS = [
  "uazapi",
  "zapi",
  "whatsapp_cloud",
  "instagram_meta",
  "messenger_meta",
  "email_imap",
  "plugin_adapter",
] as const;
export type DeskAudienceMode = "allowlist" | "open";
export const DESK_AUDIENCE_MODES = ["allowlist", "open"] as const;
export type DeskAttachmentStatus = "pending" | "ready" | "failed" | "unsupported";
export const DESK_ATTACHMENT_STATUSES = ["pending", "ready", "failed", "unsupported"] as const;
export type DeskConversationStatus = "open" | "pending" | "resolved";
export const DESK_CONVERSATION_STATUSES = ["open", "pending", "resolved"] as const;
export type DeskAutoReplyOverride = "inherit" | "on" | "off";
export const DESK_AUTO_REPLY_OVERRIDES = ["inherit", "on", "off"] as const;
export type DeskMessageDirection = "inbound" | "outbound" | "internal_note";
export type DeskSenderType = "contact" | "person" | "agent" | "system";
export type DeskDeliveryStatus =
  | "received"
  | "pending"
  | "sending"
  | "sent"
  | "delivered"
  | "read"
  | "failed"
  | "ambiguous"
  | "revoked"
  | "internal";
export type DeskPauseReason = "human_reply" | "handoff" | "takeover" | "operator";
export const DESK_PAUSE_REASONS = ["human_reply", "handoff", "takeover", "operator"] as const;

export interface DeskAttachment {
  kind: string;
  id?: string;
  name?: string;
  mimeType?: string;
  url?: string;
  size?: number;
  mediaStatus?: DeskAttachmentStatus;
  extractedText?: string;
  mediaError?: string;
  storedMimeType?: string;
}

export interface DeskUntrustedMeta {
  source: string;
  injectionSignals?: InjectionSignal[];
  notice?: string;
  isGroup?: boolean;
}

export interface DeskOutboundPersona {
  name: string;
  signature?: string | null;
  tone?: string | null;
}

export type DeskCatalogDriftReason =
  | "snapshot_missing"
  | "snapshot_corrupted"
  | "view_missing"
  | "filter_invalid"
  | "view_filter_changed";

export interface DeskViewFilterSnapshot {
  filter: BaseFilter | null;
  filterHash: string;
  schemaVersion: number;
  capturedAt: string;
}

export interface DeskBaseGrantInput {
  columns: string[];
  databaseId: string;
  viewIds: string[];
  reapproveViewFilters?: boolean;
}

export interface DeskBaseGrant {
  columns: string[];
  databaseId: string;
  viewIds: string[];
  viewFilterSnapshots?: Record<string, DeskViewFilterSnapshot>;
  viewFilterDrifted?: boolean;
  driftedViewIds?: string[];
}

export type DeskWeekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
export const DESK_WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

export type DeskDataClassification = "published" | "private";
export const DESK_DATA_CLASSIFICATIONS = ["published", "private"] as const;

export type DeskPublishedSourceKind =
  | "faq_external_official"
  | "policy_official_publishable"
  | "base_external_projection"
  | "calendar_availability";
export const DESK_PUBLISHED_SOURCE_KINDS = [
  "faq_external_official",
  "policy_official_publishable",
  "base_external_projection",
  "calendar_availability",
] as const;

export type DeskPrivateSourceKind =
  | "wiki_internal"
  | "base_internal"
  | "internal_note"
  | "conversation_history"
  | "workspace_secret"
  | "unknown";

export type DeskDataSourceKind = DeskPublishedSourceKind | DeskPrivateSourceKind;

export type DeskSourceProvenance =
  | {
      kind: DeskPublishedSourceKind;
      classification: "published";
      raisesFlagB: false;
      resourceId?: string;
    }
  | {
      kind: DeskDataSourceKind;
      classification: "private";
      raisesFlagB: true;
      resourceId?: string;
    };

export interface DeskBusinessHours {
  timezone?: string;
  days?: DeskWeekday[];
  start: string;
  end: string;
}

export interface DeskOpenPolicy {
  maxMessagesPerContactPerMin?: number;
  maxNewContactsPerDay?: number;
  pauseOnHumanReply?: boolean;
}

export interface DeskModelFallback {
  credentialId?: string | null;
  model: string;
}

export interface DeskConfigInput {
  bases?: DeskBaseGrantInput[];
  calendarAvailability?: { calendarIds: string[] } | null;
  debounceMs?: number;
  model?: string;
  fallbackModels?: DeskModelFallback[];
  autoReplyDeadlineMinutes?: number;
  tools?: string[];
  openPolicy?: DeskOpenPolicy;
  timezone?: string;
  businessHours?: DeskBusinessHours | null;
  processReplyTemplate?: string | null;
  handoffFallbackText?: string | null;
  gapFallbackText?: string | null;
  prefixTokenLimit?: number;
  humanReplyPauseTtlMinutes?: number | null;
  pauseSlaMinutes?: number | null;
  autoGreetingPatterns?: string[];
}

export interface DeskConfig {
  bases?: DeskBaseGrant[];
  calendarAvailability?: { calendarIds: string[] } | null;
  debounceMs?: number;
  model?: string;
  fallbackModels?: DeskModelFallback[];
  autoReplyDeadlineMinutes?: number;
  tools?: string[];
  openPolicy?: DeskOpenPolicy;
  timezone?: string;
  businessHours?: DeskBusinessHours | null;
  processReplyTemplate?: string | null;
  handoffFallbackText?: string | null;
  gapFallbackText?: string | null;
  prefixTokenLimit?: number;
  humanReplyPauseTtlMinutes?: number | null;
  pauseSlaMinutes?: number | null;
  autoGreetingPatterns?: string[];
}

export interface DeskBridge {
  id: string;
  platform: DeskPlatform;
  provider: DeskProvider;
  label: string;
  mailConnectionId: string | null;
  pluginInstallationId?: string | null;
  baseUrl: string | null;
  accountRef: string | null;
  audienceMode: DeskAudienceMode;
  allowlist: string[];
  blocklist: string[];
  autoReplyEnabled: boolean;
  enabled: boolean;
  sectorId?: string | null;
  intakeProcessId?: string | null;
  outboundPersona?: DeskOutboundPersona | null;
  deskConfig?: DeskConfig;
  viewFilterDrifted?: boolean;
  destinationEpoch: number;
  version: number;
  webhookUrl: string;
  webhookSecretConfigured: boolean;
  verifyTokenConfigured: boolean;
  apiTokenConfigured: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DeskBridgeCreated {
  bridge: DeskBridge;
  webhookSecret: string;
  verifyToken: string | null;
  tokenizedWebhookUrl: string | null;
}

export interface DeskBridgeUpdated {
  bridge: DeskBridge;
  webhookSecret?: string;
  verifyToken?: string | null;
  tokenizedWebhookUrl?: string | null;
}

export interface DeskBridgeSecretRotated extends DeskBridgeCreated {}

export interface DeskBridgeInputFields {
  mailConnectionId?: string | null;
  pluginInstallationId?: string | null;
  baseUrl?: string | null;
  accountRef?: string | null;
  apiToken?: string;
  webhookSecret?: string;
  verifyToken?: string;
  audienceMode?: DeskAudienceMode;
  allowlist?: string[];
  blocklist?: string[];
  autoReplyEnabled?: boolean;
  enabled?: boolean;
  sectorId?: string | null;
  intakeProcessId?: string | null;
  outboundPersona?: DeskOutboundPersona | null;
  deskConfig?: DeskConfigInput;
}

export interface UpdateDeskBridgeInput extends DeskBridgeInputFields {
  label?: string;
  clientToken?: string | null;
  expectedVersion?: number;
}

export interface CreateDeskBridgeInput extends DeskBridgeInputFields {
  platform: DeskPlatform;
  provider: DeskProvider;
  label: string;
  clientToken?: string;
}

export interface DeskBridgeTestResult {
  ok: boolean;
  status: number | null;
  message: string;
}

export interface DeskConversation {
  id: string;
  bridgeId: string;
  platform: DeskPlatform;
  destinationEpoch: number;
  externalKey: string;
  contactName: string | null;
  contactHandle: string;
  contactAvatarUrl: string | null;
  subject: string | null;
  status: DeskConversationStatus;
  assignedUserId: string | null;
  autoReplyOverride: DeskAutoReplyOverride;
  pauseReason?: DeskPauseReason | null;
  pausedAt?: string | null;
  pauseExpiresAt?: string | null;
  pausedByUserId?: string | null;
  pauseSlaAt?: string | null;
  unreadCount: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  createdAt: string;
  updatedAt: string;
  runtime?: DeskConversationRuntime;
}

export type DeskAutoReplyStop = "no_sector" | "sector_paused" | "sector_archived";

export interface DeskConversationDecisionLink {
  id: string;
  kind: "desk_handoff" | "knowledge_gap";
  status: "canceled" | "dismissed" | "expired" | "pending" | "resolved";
  title: string;
}

export interface DeskConversationRuntime {
  sectorId: string | null;
  sectorName: string | null;
  autoReplyStop: DeskAutoReplyStop | null;
  handoffDecisionId: string | null;
  gapDecisionId?: string | null;
  decisions?: DeskConversationDecisionLink[];
  processRun: { id: string; processId: string; processName: string; status: ProcessRunStatus } | null;
}

export interface DeskFaqPage {
  id: string;
  title: string;
  body: string;
}

export interface DeskSectorCalendar {
  id: string;
  name: string;
  ownerUserId: string;
  ownerName: string;
}

export interface DeskBridgeFilterDrift {
  bridgeId: string;
  databaseId: string;
  viewIds: string[];
  reasons: DeskCatalogDriftReason[];
}

export interface DeskSectorResources {
  sectorId: string;
  faq: { compiledAt: string; pages: DeskFaqPage[] };
  calendars: DeskSectorCalendar[];
  reachableBaseIds: string[];
  viewFilterDrifted?: boolean;
  driftedBridges?: DeskBridgeFilterDrift[];
}

export interface UpdateDeskConversationInput {
  status?: DeskConversationStatus;
  assignedUserId?: string | null;
  autoReplyOverride?: DeskAutoReplyOverride;
  pauseReason?: DeskPauseReason;
  markRead?: boolean;
}

export interface DeskMessage {
  id: string;
  conversationId: string;
  bridgeId: string;
  destinationEpoch: number;
  direction: DeskMessageDirection;
  senderType: DeskSenderType;
  senderId: string | null;
  senderName: string | null;
  body: string;
  attachments: DeskAttachment[];
  externalMessageId: string | null;
  providerMessageId?: string | null;
  replyToExternalMessageId?: string | null;
  replyToMessageId?: string | null;
  untrustedMeta: DeskUntrustedMeta | null;
  deliveryStatus: DeskDeliveryStatus;
  deliveryAttempts: number;
  deliveryError: string | null;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeskMessagesQuery {
  before?: string;
  limit?: number;
}

export interface DeskMessagePage {
  messages: DeskMessage[];
  nextBefore: string | null;
}

export interface CreateDeskMessageInput {
  direction: "outbound" | "internal_note";
  body: string;
  attachments?: DeskAttachment[];
}

export interface CreateDeskDraftInput {
  agentId?: string;
  instruction?: string;
  saveAsNote?: boolean;
}

export interface DeskDraftResult {
  text: string;
  agentId: string | null;
  runId: string;
  note?: DeskMessage;
}

export type DeskCredentialHealthState = "healthy" | "open" | "half_open";
export const DESK_CREDENTIAL_HEALTH_STATES = ["healthy", "open", "half_open"] as const;

export interface DeskHealthWindowQuery {
  windowHours?: number;
  sectorId?: string;
  bridgeId?: string;
}

export interface DeskHealthCredentialSummary {
  credentialKey: string;
  label: string;
  state: DeskCredentialHealthState;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  lastErrorStatus: number | null;
  incidentId: string | null;
  openedAt: string | null;
  cooldownUntil: string | null;
  recoveredAt: string | null;
}

export interface DeskHealthTurnCounts {
  pending: number;
  running: number;
  waitingProvider: number;
  waitingConfig: number;
  done: number;
  escalated: number;
  canceled: number;
}

export interface DeskHealthDeliveryCounts {
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  ambiguous: number;
}

export interface DeskHealthQualityCounts {
  repeatedQuestionDetected: number;
  repeatedQuestionResolved: number;
  noReply: number;
  consultTeam: number;
  intentsRejected: number;
  intentsFailed: number;
  pendingEffectApprovals: number;
  driftedCatalogBridges: number;
}

export interface DeskHealthBridgeSummary {
  bridgeId: string;
  label: string;
  platform: DeskPlatform;
  provider: DeskProvider;
  sectorId: string | null;
  sectorName: string | null;
  enabled: boolean;
  autoReplyEnabled: boolean;
  viewFilterDrifted: boolean;
  driftedViewIds: string[];
  turns: DeskHealthTurnCounts;
  deliveries: DeskHealthDeliveryCounts;
  quality: DeskHealthQualityCounts;
}

export interface DeskHealthSectorSummary {
  sectorId: string | null;
  sectorName: string;
  bridgeCount: number;
  openIncidents: number;
  credentials: DeskHealthCredentialSummary[];
  turns: DeskHealthTurnCounts;
  deliveries: DeskHealthDeliveryCounts;
  quality: DeskHealthQualityCounts;
  bridges: DeskHealthBridgeSummary[];
}

export interface DeskHealthSummary {
  generatedAt: string;
  windowHours: number;
  windowStart: string;
  openIncidents: number;
  credentials: DeskHealthCredentialSummary[];
  turns: DeskHealthTurnCounts;
  deliveries: DeskHealthDeliveryCounts;
  quality: DeskHealthQualityCounts;
  driftedCatalogBridges: number;
  pendingEffectApprovals: number;
  sectors: DeskHealthSectorSummary[];
}
