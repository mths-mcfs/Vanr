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
  | "failed"
  | "ambiguous"
  | "revoked"
  | "internal";

export interface DeskAttachment {
  kind: string;
  id?: string;
  name?: string;
  mimeType?: string;
  url?: string;
  size?: number;
}

export interface DeskUntrustedMeta {
  source: string;
  injectionSignals?: InjectionSignal[];
  notice?: string;
  isGroup?: boolean;
}

/** How the channel presents itself to customers, whatever agent or person writes the reply. */
export interface DeskOutboundPersona {
  name: string;
  signature?: string | null;
  tone?: string | null;
}

/** A Base the channel's runtime may read: only these views and columns. */
export interface DeskBaseGrant {
  columns: string[];
  databaseId: string;
  viewIds: string[];
}

/**
 * What the bridge's customer-service runtime may see and do. It reads only what is granted here, never the
 * workspace's internal tools.
 */
export interface DeskConfig {
  bases?: DeskBaseGrant[];
  /** Offer free/busy slots of these calendars (never event details). */
  calendarAvailability?: { calendarIds: string[] } | null;
  /** Wait this long after a customer message for more before replying. */
  debounceMs?: number;
  /** Model of the bridge's replies; missing means the sector's execution profile. */
  model?: string;
  /** Desk tools the runtime may call. */
  tools?: string[];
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
  allowlist: string[];
  autoReplyEnabled: boolean;
  enabled: boolean;
  /** Sector the bridge answers for; null = unbound, and auto-reply stays paused. */
  sectorId?: string | null;
  /** Process a new conversation may start (one of the sector's). */
  intakeProcessId?: string | null;
  outboundPersona?: DeskOutboundPersona | null;
  deskConfig?: DeskConfig;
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
  allowlist?: string[];
  autoReplyEnabled?: boolean;
  enabled?: boolean;
  sectorId?: string | null;
  intakeProcessId?: string | null;
  outboundPersona?: DeskOutboundPersona | null;
  deskConfig?: DeskConfig;
}

export interface UpdateDeskBridgeInput extends DeskBridgeInputFields {
  label?: string;
  clientToken?: string | null;
  /** The `version` the change was made against: a bridge changed since then is refused (409 `version.stale`). */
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
  unreadCount: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  createdAt: string;
  updatedAt: string;
  /** Where the conversation stands outside its messages. Only on the single conversation's read. */
  runtime?: DeskConversationRuntime;
}

/** Why the bridge's runtime won't reply on its own: no sector, or its sector is paused or archived. */
export type DeskAutoReplyStop = "no_sector" | "sector_paused" | "sector_archived";

/**
 * The conversation's customer-service state, as any member may read it: the sector its bridge answers for, why
 * auto-reply stopped, and the open handoff and latest desk-started run of this conversation (whatever the bridge
 * is bound to now). The handoff and the run show only to whoever sees their sector.
 */
export interface DeskConversationRuntime {
  sectorId: string | null;
  sectorName: string | null;
  autoReplyStop: DeskAutoReplyStop | null;
  handoffDecisionId: string | null;
  processRun: { id: string; processId: string; processName: string; status: ProcessRunStatus } | null;
}

/** One official `faq_external` page the sector's channel answers from, in the compiler's order. */
export interface DeskFaqPage {
  id: string;
  title: string;
  body: string;
}

/** An outside calendar of a sector member: the runtime reads its free/busy while its owner is in the sector. */
export interface DeskSectorCalendar {
  id: string;
  name: string;
  ownerUserId: string;
  ownerName: string;
}

/**
 * What a bridge bound to the sector answers from and may reach, for the admin configuring it: its external FAQ page
 * by page, its members' outside calendars (names only), and the Bases it owns or was granted.
 */
export interface DeskSectorResources {
  sectorId: string;
  faq: { compiledAt: string; pages: DeskFaqPage[] };
  calendars: DeskSectorCalendar[];
  reachableBaseIds: string[];
}

export interface UpdateDeskConversationInput {
  status?: DeskConversationStatus;
  assignedUserId?: string | null;
  autoReplyOverride?: DeskAutoReplyOverride;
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
  /** Null: the bridge's sector drafted it, with no agent. */
  agentId: string | null;
  runId: string;
  note?: DeskMessage;
}
