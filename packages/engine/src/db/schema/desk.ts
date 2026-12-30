import type * as T from "@vanr/contract";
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
import { credentials } from "./agents";
import { users } from "./auth";
import { createdAt, ts, updatedAt } from "./columns";
import { mailConnections } from "./integrations";
import { pluginInstallations } from "./plugins";
import { processes, processRuns } from "./processes";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const wsCol = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });
const PLAT = ["whatsapp", "instagram", "facebook", "email", "plugin"] as const;
const PROV = [
  "uazapi",
  "zapi",
  "whatsapp_cloud",
  "instagram_meta",
  "messenger_meta",
  "email_imap",
  "plugin_adapter",
] as const;
const AUDIENCE = ["allowlist", "open"] as const;
const STAT = ["open", "pending", "resolved"] as const;
const OVER = ["inherit", "on", "off"] as const;
const DIR = ["inbound", "outbound", "internal_note"] as const;
const SENDER = ["contact", "person", "agent", "system"] as const;
const DELIV = [
  "received",
  "pending",
  "sending",
  "sent",
  "delivered",
  "read",
  "failed",
  "ambiguous",
  "revoked",
  "internal",
] as const;
export const DESK_PAUSE_REASONS = ["human_reply", "handoff", "takeover", "operator"] as const;
export type DeskPauseReason = (typeof DESK_PAUSE_REASONS)[number];
export const DESK_CHANNEL_STATUSES = ["sent", "delivered", "read", "failed"] as const;
export type DeskChannelStatus = (typeof DESK_CHANNEL_STATUSES)[number];
export const DESK_FROM_ME_RECONCILIATION_STATUSES = [
  "pending",
  "matched_echo",
  "promoted_human",
  "expired",
] as const;
export type DeskFromMeReconciliationStatus = (typeof DESK_FROM_ME_RECONCILIATION_STATUSES)[number];
export const DESK_ADMISSION_STATUSES = [
  "pending",
  "eligible",
  "manual",
  "unauthenticated",
  "blocked",
  "rate_limited",
  "ignored",
] as const;
export type DeskAdmissionStatus = (typeof DESK_ADMISSION_STATUSES)[number];
export const DESK_TURN_STATUSES = [
  "pending",
  "running",
  "waiting_provider",
  "waiting_config",
  "done",
  "escalated",
  "canceled",
] as const;
export type DeskTurnStatus = (typeof DESK_TURN_STATUSES)[number];
export const DESK_TURN_ATTEMPT_STATUSES = [
  "ok",
  "fenced",
  "retryable_error",
  "fatal_error",
  "config_error",
  "canceled",
] as const;
export type DeskTurnAttemptStatus = (typeof DESK_TURN_ATTEMPT_STATUSES)[number];
export const DESK_CREDENTIAL_HEALTH_STATES = ["healthy", "open", "half_open"] as const;
export type DeskCredentialHealthState = (typeof DESK_CREDENTIAL_HEALTH_STATES)[number];
export const DESK_INTENT_STATUSES = ["requested", "started", "rejected", "completed", "failed"] as const;
export type DeskIntentStatus = (typeof DESK_INTENT_STATUSES)[number];

export interface DeskTurnAttemptToolCall {
  tool: string;
  ok: boolean;
  errorCode?: string;
}

export interface DeskDeliveryAttemptRecord {
  attempt: number;
  claimToken: string;
  outcome: "sent" | "delivered" | "read" | "failed" | "ambiguous" | "revoked" | "retryable";
  status: number | null;
  error: string | null;
  providerMessageId?: string | null;
  providerMessageIds?: string[];
  expectedPartCount?: number;
  lateConfirmation?: boolean;
  recordedAt: string;
}

export interface DeskStoredAttachment extends T.DeskAttachment {
  storedBlobToken?: string;
}

export interface DeskPendingAdmissionContext {
  expectedAutomationGeneration: number;
  autoReplyEligibleAtReceipt?: boolean;
  lazyResumeEligibleAtReceipt?: boolean;
  webhookSecretHash?: string | null;
  expectedManifestHash?: string | null;
  mailConnectionId?: string | null;
  requireSenderAuth?: boolean;
  senderAuthenticated?: boolean;
}

export interface DeskDeliveryPayload {
  expectedVersion: number;
  expectedAutomationGeneration?: number;
  target: string;
  isGroup?: boolean;
  isAutoReply?: boolean;
  isClosingReply?: boolean;
  closingBatchKey?: string;
  senderId?: string;
  authorizedByUserId?: string;
  pendingAdmission?: DeskPendingAdmissionContext;
}

export const externalBridges = pgTable(
  "external_bridges",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    platform: text("platform", { enum: PLAT }).$type<T.DeskPlatform>().notNull(),
    provider: text("provider", { enum: PROV }).$type<T.DeskProvider>().notNull(),
    label: text("label").notNull(),
    mailConnectionId: text("mail_connection_id"),
    pluginInstallationId: text("plugin_installation_id"),
    baseUrl: text("base_url"),
    accountRef: text("account_ref"),
    sealedSecrets: text("sealed_secrets").notNull(),
    webhookSecretHash: text("webhook_secret_hash").notNull(),
    verifyTokenHash: text("verify_token_hash"),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    version: integer("version").notNull().default(1),
    autoReplyEnabled: boolean("auto_reply_enabled").notNull().default(false),
    audienceMode: text("audience_mode", { enum: AUDIENCE })
      .$type<T.DeskAudienceMode>()
      .notNull()
      .default("allowlist"),
    allowlistJson: jsonb("allowlist_json").$type<string[]>().notNull().default([]),
    blocklistJson: jsonb("blocklist_json").$type<string[]>().notNull().default([]),
    mailCursorJson: jsonb("mail_cursor_json").$type<Record<string, unknown> | null>(),
    enabled: boolean("enabled").notNull().default(true),
    sectorId: text("sector_id"),
    intakeProcessId: text("intake_process_id"),
    outboundPersona: jsonb("outbound_persona_json").$type<T.DeskOutboundPersona | null>(),
    deskConfig: jsonb("desk_config_json").$type<T.DeskConfig>().notNull().default({}),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("external_bridges_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "external_bridges_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
    foreignKey({
      name: "external_bridges_intake_process_fk",
      columns: [t.workspaceId, t.sectorId, t.intakeProcessId],
      foreignColumns: [processes.workspaceId, processes.sectorId, processes.id],
    }).onDelete("set null"),
    foreignKey({
      name: "external_bridges_intake_process_tenant_fk",
      columns: [t.workspaceId, t.intakeProcessId],
      foreignColumns: [processes.workspaceId, processes.id],
    }).onDelete("set null"),
    check(
      "external_bridges_platform_chk",
      sql`${t.platform} in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin')`,
    ),
    check(
      "external_bridges_provider_chk",
      sql`${t.provider} in ('uazapi', 'zapi', 'whatsapp_cloud', 'instagram_meta', 'messenger_meta', 'email_imap', 'plugin_adapter')`,
    ),
    check("external_bridges_audience_mode_chk", sql`${t.audienceMode} in ('allowlist', 'open')`),
    check(
      "external_bridges_platform_provider_chk",
      sql`(${t.platform} = 'whatsapp' and ${t.provider} in ('uazapi', 'zapi', 'whatsapp_cloud')) or (${t.platform} = 'instagram' and ${t.provider} = 'instagram_meta') or (${t.platform} = 'facebook' and ${t.provider} = 'messenger_meta') or (${t.platform} = 'email' and ${t.provider} = 'email_imap') or (${t.platform} = 'plugin' and ${t.provider} = 'plugin_adapter')`,
    ),
    foreignKey({
      name: "external_bridges_mail_conn_tenant_fk",
      columns: [t.workspaceId, t.mailConnectionId],
      foreignColumns: [mailConnections.workspaceId, mailConnections.id],
    }).onDelete("set null"),
    foreignKey({
      name: "external_bridges_plugin_tenant_fk",
      columns: [t.workspaceId, t.pluginInstallationId],
      foreignColumns: [pluginInstallations.workspaceId, pluginInstallations.id],
    }).onDelete("set null"),
    index("external_bridges_workspace_idx").on(t.workspaceId),
  ],
);

export const externalConversations = pgTable(
  "external_conversations",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    bridgeId: text("bridge_id").notNull(),
    platform: text("platform", { enum: PLAT }).$type<T.DeskPlatform>().notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    externalKey: text("external_key").notNull(),
    contactName: text("contact_name"),
    contactHandle: text("contact_handle").notNull(),
    contactAvatarUrl: text("contact_avatar_url"),
    subject: text("subject"),
    status: text("status", { enum: STAT }).$type<T.DeskConversationStatus>().notNull().default("open"),
    assignedUserId: text("assigned_user_id").references(() => users.id, { onDelete: "set null" }),
    autoReplyOverride: text("auto_reply_override", { enum: OVER })
      .$type<T.DeskAutoReplyOverride>()
      .notNull()
      .default("inherit"),
    pauseReason: text("pause_reason", { enum: DESK_PAUSE_REASONS }).$type<T.DeskPauseReason>(),
    pausedAt: ts("paused_at"),
    pauseExpiresAt: ts("pause_expires_at"),
    pausedByUserId: text("paused_by_user_id").references(() => users.id, { onDelete: "set null" }),
    pauseSlaAt: ts("pause_sla_at"),
    pauseSlaNotifiedAt: ts("pause_sla_notified_at"),
    unreadCount: integer("unread_count").notNull().default(0),
    inboundSeq: integer("inbound_seq").notNull().default(0),
    bindingRevision: integer("binding_revision").notNull().default(1),
    automationGeneration: integer("automation_generation").notNull().default(1),
    lastMessageAt: ts("last_message_at"),
    lastMessagePreview: text("last_message_preview"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("external_conversations_workspace_id_id_uq").on(t.workspaceId, t.id),
    unique("external_conversations_tenant_bridge_epoch_uq").on(
      t.workspaceId,
      t.id,
      t.bridgeId,
      t.destinationEpoch,
    ),
    check(
      "external_conversations_platform_chk",
      sql`${t.platform} in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin')`,
    ),
    check("external_conversations_status_chk", sql`${t.status} in ('open', 'pending', 'resolved')`),
    check(
      "external_conversations_auto_reply_override_chk",
      sql`${t.autoReplyOverride} in ('inherit', 'on', 'off')`,
    ),
    check(
      "external_conversations_pause_reason_chk",
      sql`${t.pauseReason} is null or ${t.pauseReason} in ('human_reply', 'handoff', 'takeover', 'operator')`,
    ),
    check(
      "external_conversations_pause_expiry_chk",
      sql`${t.pauseExpiresAt} is null or (${t.pauseReason} is not null and ${t.pauseReason} = 'human_reply')`,
    ),
    check("external_conversations_inbound_seq_chk", sql`${t.inboundSeq} >= 0`),
    check("external_conversations_binding_revision_chk", sql`${t.bindingRevision} >= 1`),
    check("external_conversations_automation_generation_chk", sql`${t.automationGeneration} >= 1`),
    foreignKey({
      name: "external_conversations_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    uniqueIndex("external_conversations_bridge_epoch_key_uq").on(
      t.bridgeId,
      t.destinationEpoch,
      t.externalKey,
    ),
    index("external_conversations_workspace_status_idx").on(t.workspaceId, t.status, t.lastMessageAt),
    index("external_conversations_bridge_epoch_created_idx").on(t.bridgeId, t.destinationEpoch, t.createdAt),
    index("external_conversations_pause_sla_idx")
      .on(t.pauseSlaAt)
      .where(sql`${t.pauseSlaAt} is not null and ${t.pauseSlaNotifiedAt} is null`),
    index("external_conversations_pause_expiry_idx")
      .on(t.pauseExpiresAt)
      .where(sql`${t.pauseExpiresAt} is not null`),
  ],
);

export const externalMessages = pgTable(
  "external_messages",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    conversationId: text("conversation_id").notNull(),
    bridgeId: text("bridge_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    direction: text("direction", { enum: DIR }).$type<T.DeskMessageDirection>().notNull(),
    senderType: text("sender_type", { enum: SENDER }).$type<T.DeskSenderType>().notNull(),
    senderId: text("sender_id"),
    senderName: text("sender_name"),
    body: text("body").notNull(),
    attachmentsJson: jsonb("attachments_json").$type<DeskStoredAttachment[]>().notNull().default([]),
    externalMessageId: text("external_message_id"),
    providerMessageId: text("provider_message_id"),
    replyToExternalMessageId: text("reply_to_external_message_id"),
    replyToMessageId: text("reply_to_message_id"),
    inboundSeq: integer("inbound_seq"),
    admissionStatus: text("admission_status", { enum: DESK_ADMISSION_STATUSES }),
    untrustedMetaJson: jsonb("untrusted_meta_json").$type<T.DeskUntrustedMeta | null>(),
    deliveryStatus: text("delivery_status", { enum: DELIV }).$type<T.DeskDeliveryStatus>().notNull(),
    deliveryAttempts: integer("delivery_attempts").notNull().default(0),
    deliveryAttempt: integer("delivery_attempt").notNull().default(0),
    deliveryClaimToken: text("delivery_claim_token"),
    deliveryError: text("delivery_error"),
    deliveryPayloadJson: jsonb("delivery_payload_json").$type<DeskDeliveryPayload | null>(),
    deliveryAttemptsJson: jsonb("delivery_attempts_json")
      .$type<DeskDeliveryAttemptRecord[]>()
      .notNull()
      .default([]),
    deliveryClaimedAt: ts("delivery_claimed_at"),
    authorizedByUserId: text("authorized_by_user_id").references(() => users.id, { onDelete: "set null" }),
    runId: text("run_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("external_messages_workspace_conv_id_uq").on(t.workspaceId, t.conversationId, t.id),
    check("external_messages_direction_chk", sql`${t.direction} in ('inbound', 'outbound', 'internal_note')`),
    check(
      "external_messages_sender_type_chk",
      sql`${t.senderType} in ('contact', 'person', 'agent', 'system')`,
    ),
    check(
      "external_messages_delivery_status_chk",
      sql`${t.deliveryStatus} in ('received', 'pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'ambiguous', 'revoked', 'internal')`,
    ),
    check(
      "external_messages_internal_note_status_chk",
      sql`${t.direction} <> 'internal_note' or ${t.deliveryStatus} = 'internal'`,
    ),
    check("external_messages_delivery_attempt_chk", sql`${t.deliveryAttempt} >= 0`),
    check(
      "external_messages_reply_to_self_chk",
      sql`${t.replyToMessageId} is null or ${t.replyToMessageId} <> ${t.id}`,
    ),
    check("external_messages_inbound_seq_chk", sql`${t.inboundSeq} is null or ${t.inboundSeq} >= 1`),
    check(
      "external_messages_admission_status_chk",
      sql`${t.admissionStatus} is null or ${t.admissionStatus} in ('pending', 'eligible', 'manual', 'unauthenticated', 'blocked', 'rate_limited', 'ignored')`,
    ),
    check(
      "external_messages_eligible_seq_chk",
      sql`${t.admissionStatus} is null or ${t.admissionStatus} <> 'eligible' or ${t.inboundSeq} is not null`,
    ),
    foreignKey({
      name: "external_messages_conversation_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "external_messages_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "external_messages_reply_to_conv_fk",
      columns: [t.workspaceId, t.conversationId, t.replyToMessageId],
      foreignColumns: [t.workspaceId, t.conversationId, t.id],
    }).onDelete("set null"),
    uniqueIndex("external_messages_bridge_epoch_ext_id_uq")
      .on(t.bridgeId, t.destinationEpoch, t.externalMessageId)
      .where(sql`${t.externalMessageId} is not null`),
    uniqueIndex("external_messages_conv_inbound_seq_uq")
      .on(t.conversationId, t.inboundSeq)
      .where(sql`${t.inboundSeq} is not null`),
    index("external_messages_provider_msg_idx")
      .on(t.workspaceId, t.bridgeId, t.destinationEpoch, t.providerMessageId)
      .where(sql`${t.providerMessageId} is not null`),
    index("external_messages_conv_created_idx").on(t.conversationId, t.createdAt),
    index("external_messages_delivery_pending_idx").on(t.deliveryStatus, t.deliveryClaimedAt),
  ],
);

export const deskFromMeReconciliations = pgTable(
  "desk_from_me_reconciliations",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    bridgeId: text("bridge_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    externalMessageId: text("external_message_id").notNull(),
    senderId: text("sender_id"),
    senderName: text("sender_name"),
    body: text("body").notNull(),
    attachmentsJson: jsonb("attachments_json").$type<DeskStoredAttachment[]>().notNull().default([]),
    replyToExternalMessageId: text("reply_to_external_message_id"),
    wasSentByApi: boolean("was_sent_by_api").notNull().default(false),
    status: text("status", { enum: DESK_FROM_ME_RECONCILIATION_STATUSES }).notNull().default("pending"),
    matchedMessageId: text("matched_message_id"),
    reconcileAfter: ts("reconcile_after").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "desk_from_me_reconciliations_conv_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_from_me_reconciliations_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_from_me_reconciliations_matched_msg_fk",
      columns: [t.workspaceId, t.conversationId, t.matchedMessageId],
      foreignColumns: [externalMessages.workspaceId, externalMessages.conversationId, externalMessages.id],
    }).onDelete("set null"),
    check(
      "desk_from_me_reconciliations_status_chk",
      sql`${t.status} in ('pending', 'matched_echo', 'promoted_human', 'expired')`,
    ),
    uniqueIndex("desk_from_me_reconciliations_bridge_epoch_ext_uq").on(
      t.bridgeId,
      t.destinationEpoch,
      t.externalMessageId,
    ),
    index("desk_from_me_reconciliations_pending_conv_idx")
      .on(t.conversationId, t.reconcileAfter)
      .where(sql`${t.status} = 'pending'`),
  ],
);

export const deskDeliveryParts = pgTable(
  "desk_delivery_parts",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    bridgeId: text("bridge_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    messageId: text("message_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    deliveryAttempt: integer("delivery_attempt").notNull(),
    partIndex: integer("part_index").notNull().default(0),
    providerMessageId: text("provider_message_id").notNull(),
    deliveryStatus: text("delivery_status", { enum: DESK_CHANNEL_STATUSES }).notNull().default("sent"),
    deliveryError: text("delivery_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "desk_delivery_parts_conv_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_delivery_parts_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_delivery_parts_msg_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.messageId],
      foreignColumns: [externalMessages.workspaceId, externalMessages.conversationId, externalMessages.id],
    }).onDelete("cascade"),
    check("desk_delivery_parts_attempt_chk", sql`${t.deliveryAttempt} >= 1 and ${t.partIndex} >= 0`),
    check(
      "desk_delivery_parts_status_chk",
      sql`${t.deliveryStatus} in ('sent', 'delivered', 'read', 'failed')`,
    ),
    uniqueIndex("desk_delivery_parts_msg_attempt_part_uq").on(t.messageId, t.deliveryAttempt, t.partIndex),
    index("desk_delivery_parts_provider_msg_idx").on(
      t.workspaceId,
      t.bridgeId,
      t.destinationEpoch,
      t.providerMessageId,
    ),
  ],
);

export const deskPendingStatusEvents = pgTable(
  "desk_pending_status_events",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    bridgeId: text("bridge_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    providerMessageId: text("provider_message_id").notNull(),
    status: text("status", { enum: DESK_CHANNEL_STATUSES }).notNull(),
    error: text("error"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "desk_pending_status_events_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    check(
      "desk_pending_status_events_status_chk",
      sql`${t.status} in ('sent', 'delivered', 'read', 'failed')`,
    ),
    uniqueIndex("desk_pending_status_events_scope_uq").on(
      t.workspaceId,
      t.bridgeId,
      t.destinationEpoch,
      t.providerMessageId,
      t.status,
    ),
    index("desk_pending_status_events_expires_idx").on(t.expiresAt),
  ],
);

export const deskTurns = pgTable(
  "desk_turns",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    sectorId: text("sector_id"),
    bridgeId: text("bridge_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    bindingRevision: integer("binding_revision").notNull().default(1),
    automationGeneration: integer("automation_generation").notNull().default(1),
    firstInboundSeq: integer("first_inbound_seq").notNull(),
    lastInboundSeq: integer("last_inbound_seq").notNull(),
    wantedSeq: integer("wanted_seq").notNull(),
    claimedSeq: integer("claimed_seq"),
    status: text("status", { enum: DESK_TURN_STATUSES }).notNull().default("pending"),
    availableAt: ts("available_at").notNull(),
    maxWaitAt: ts("max_wait_at").notNull(),
    autoReplyDeadlineAt: ts("auto_reply_deadline_at").notNull(),
    claimToken: text("claim_token"),
    leaseUntil: ts("lease_until"),
    attempts: integer("attempts").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    outcomeKind: text("outcome_kind"),
    batchKey: text("batch_key"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("desk_turns_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "desk_turns_conversation_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_turns_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_turns_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
    check(
      "desk_turns_status_chk",
      sql`${t.status} in ('pending', 'running', 'waiting_provider', 'waiting_config', 'done', 'escalated', 'canceled')`,
    ),
    check(
      "desk_turns_seq_chk",
      sql`${t.firstInboundSeq} >= 1 and ${t.lastInboundSeq} >= ${t.firstInboundSeq} and ${t.lastInboundSeq} <= ${t.wantedSeq} and ${t.wantedSeq} >= ${t.firstInboundSeq} and (${t.claimedSeq} is null or (${t.claimedSeq} >= ${t.firstInboundSeq} and ${t.claimedSeq} <= ${t.wantedSeq}))`,
    ),
    check(
      "desk_turns_running_lease_chk",
      sql`${t.status} <> 'running' or (${t.claimToken} is not null and ${t.leaseUntil} is not null and ${t.claimedSeq} is not null)`,
    ),
    check(
      "desk_turns_revisions_chk",
      sql`${t.bindingRevision} >= 1 and ${t.automationGeneration} >= 1 and ${t.attempts} >= 0`,
    ),
    uniqueIndex("desk_turns_active_conv_uq")
      .on(t.conversationId)
      .where(sql`${t.status} in ('pending', 'running', 'waiting_provider', 'waiting_config')`),
    index("desk_turns_claim_due_idx")
      .on(t.status, t.availableAt, t.leaseUntil)
      .where(sql`${t.status} in ('pending', 'running', 'waiting_provider')`),
    index("desk_turns_bridge_status_idx").on(t.workspaceId, t.bridgeId, t.status),
  ],
);

export const deskTurnAttempts = pgTable(
  "desk_turn_attempts",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    turnId: text("turn_id").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    model: text("model"),
    credentialId: text("credential_id"),
    status: text("status", { enum: DESK_TURN_ATTEMPT_STATUSES }).notNull(),
    stopReason: text("stop_reason"),
    errorCode: text("error_code"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    toolCallsJson: jsonb("tool_calls_json").$type<DeskTurnAttemptToolCall[]>().notNull().default([]),
    messageIdsJson: jsonb("message_ids_json").$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    unique("desk_turn_attempts_turn_attempt_uq").on(t.turnId, t.attemptNo),
    foreignKey({
      name: "desk_turn_attempts_turn_tenant_fk",
      columns: [t.workspaceId, t.turnId],
      foreignColumns: [deskTurns.workspaceId, deskTurns.id],
    }).onDelete("cascade"),
    check(
      "desk_turn_attempts_status_chk",
      sql`${t.status} in ('ok', 'fenced', 'retryable_error', 'fatal_error', 'config_error', 'canceled')`,
    ),
    check(
      "desk_turn_attempts_metrics_chk",
      sql`${t.attemptNo} >= 1 and ${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0 and ${t.costUsd} >= 0 and ${t.latencyMs} >= 0`,
    ),
    index("desk_turn_attempts_turn_created_idx").on(t.workspaceId, t.turnId, t.createdAt),
  ],
);

export const deskCredentialHealth = pgTable(
  "desk_credential_health",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    credentialKey: text("credential_key").notNull(),
    credentialId: text("credential_id").references(() => credentials.id, { onDelete: "set null" }),
    credentialFingerprint: text("credential_fingerprint").notNull(),
    state: text("state", { enum: DESK_CREDENTIAL_HEALTH_STATES }).notNull().default("healthy"),
    openedAt: ts("opened_at"),
    cooldownUntil: ts("cooldown_until"),
    probeToken: text("probe_token"),
    probeLeaseUntil: ts("probe_lease_until"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    lastErrorStatus: integer("last_error_status"),
    incidentId: text("incident_id"),
    incidentNotifiedAt: ts("incident_notified_at"),
    recoveredAt: ts("recovered_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("desk_credential_health_ws_key_uq").on(t.workspaceId, t.credentialKey),
    check("desk_credential_health_state_chk", sql`${t.state} in ('healthy', 'open', 'half_open')`),
    check("desk_credential_health_failures_chk", sql`${t.consecutiveFailures} >= 0`),
    check(
      "desk_credential_health_half_open_chk",
      sql`${t.state} <> 'half_open' or (${t.probeToken} is not null and ${t.probeLeaseUntil} is not null)`,
    ),
    check(
      "desk_credential_health_open_chk",
      sql`${t.state} = 'healthy' or (${t.openedAt} is not null and ${t.incidentId} is not null)`,
    ),
    index("desk_credential_health_state_cooldown_idx")
      .on(t.workspaceId, t.state, t.cooldownUntil)
      .where(sql`${t.state} in ('open', 'half_open')`),
  ],
);

export const deskIntents = pgTable(
  "desk_intents",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    sectorId: text("sector_id"),
    bridgeId: text("bridge_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    turnId: text("turn_id"),
    processId: text("process_id"),
    processRunId: text("process_run_id"),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    bindingRevision: integer("binding_revision").notNull().default(1),
    status: text("status", { enum: DESK_INTENT_STATUSES })
      .$type<DeskIntentStatus>()
      .notNull()
      .default("requested"),
    summary: text("summary").notNull().default(""),
    fieldsJson: jsonb("fields_json").$type<Record<string, string>>().notNull().default({}),
    rejectionReason: text("rejection_reason"),
    errorCode: text("error_code"),
    notifiedAt: ts("notified_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: ts("completed_at"),
  },
  (t) => [
    foreignKey({
      name: "desk_intents_conversation_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_intents_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_intents_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
    foreignKey({
      name: "desk_intents_turn_tenant_fk",
      columns: [t.workspaceId, t.turnId],
      foreignColumns: [deskTurns.workspaceId, deskTurns.id],
    }).onDelete("set null"),
    foreignKey({
      name: "desk_intents_process_tenant_fk",
      columns: [t.workspaceId, t.processId],
      foreignColumns: [processes.workspaceId, processes.id],
    }).onDelete("set null"),
    foreignKey({
      name: "desk_intents_process_run_tenant_fk",
      columns: [t.workspaceId, t.processRunId],
      foreignColumns: [processRuns.workspaceId, processRuns.id],
    }).onDelete("set null"),
    check(
      "desk_intents_status_chk",
      sql`${t.status} in ('requested', 'started', 'rejected', 'completed', 'failed')`,
    ),
    check("desk_intents_revisions_chk", sql`${t.destinationEpoch} >= 1 and ${t.bindingRevision} >= 1`),
    check("desk_intents_fields_chk", sql`jsonb_typeof(${t.fieldsJson}) = 'object'`),
    check(
      "desk_intents_terminal_chk",
      sql`(${t.status} in ('requested', 'started') and ${t.completedAt} is null) or (${t.status} = 'rejected' and ${t.processRunId} is null and ${t.rejectionReason} is not null and ${t.completedAt} is not null) or (${t.status} = 'completed' and ${t.rejectionReason} is null and ${t.errorCode} is null and ${t.completedAt} is not null) or (${t.status} = 'failed' and ${t.rejectionReason} is null and ${t.completedAt} is not null)`,
    ),
    check(
      "desk_intents_requested_clean_chk",
      sql`${t.status} <> 'requested' or (${t.processRunId} is null and ${t.rejectionReason} is null and ${t.errorCode} is null)`,
    ),
    check(
      "desk_intents_started_clean_chk",
      sql`${t.status} <> 'started' or (${t.rejectionReason} is null and ${t.errorCode} is null)`,
    ),
    index("desk_intents_conv_created_idx").on(t.workspaceId, t.conversationId, t.createdAt),
    uniqueIndex("desk_intents_process_run_uq")
      .on(t.workspaceId, t.processRunId)
      .where(sql`${t.processRunId} is not null`),
  ],
);
