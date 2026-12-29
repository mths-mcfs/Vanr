import type * as T from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { createdAt, ts, updatedAt } from "./columns";
import { mailConnections } from "./integrations";
import { pluginInstallations } from "./plugins";
import { processes } from "./processes";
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
  "failed",
  "ambiguous",
  "revoked",
  "internal",
] as const;

export interface DeskDeliveryAttemptRecord {
  attempt: number;
  claimToken: string;
  outcome: "sent" | "failed" | "ambiguous" | "revoked" | "retryable";
  status: number | null;
  error: string | null;
  lateConfirmation?: boolean;
  recordedAt: string;
}

export interface DeskStoredAttachment extends T.DeskAttachment {
  storedBlobToken?: string;
}

export interface DeskDeliveryPayload {
  expectedVersion: number;
  target: string;
  isGroup?: boolean;
  isAutoReply?: boolean;
  isClosingReply?: boolean;
  closingBatchKey?: string;
  senderId?: string;
  authorizedByUserId?: string;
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
    unreadCount: integer("unread_count").notNull().default(0),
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
    check("external_messages_direction_chk", sql`${t.direction} in ('inbound', 'outbound', 'internal_note')`),
    check(
      "external_messages_sender_type_chk",
      sql`${t.senderType} in ('contact', 'person', 'agent', 'system')`,
    ),
    check(
      "external_messages_delivery_status_chk",
      sql`${t.deliveryStatus} in ('received', 'pending', 'sending', 'sent', 'failed', 'ambiguous', 'revoked', 'internal')`,
    ),
    check(
      "external_messages_internal_note_status_chk",
      sql`${t.direction} <> 'internal_note' or ${t.deliveryStatus} = 'internal'`,
    ),
    check("external_messages_delivery_attempt_chk", sql`${t.deliveryAttempt} >= 0`),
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
    uniqueIndex("external_messages_bridge_epoch_ext_id_uq")
      .on(t.bridgeId, t.destinationEpoch, t.externalMessageId)
      .where(sql`${t.externalMessageId} is not null`),
    index("external_messages_conv_created_idx").on(t.conversationId, t.createdAt),
    index("external_messages_delivery_pending_idx").on(t.deliveryStatus, t.deliveryClaimedAt),
  ],
);
