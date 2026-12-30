import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns";
import { deskTurns, externalBridges, externalConversations, externalMessages } from "./desk";
import { workspaces } from "./workspaces";

export const DESK_FACT_KINDS = ["lead_field", "asked_question", "preference", "constraint"] as const;
export type DeskFactKind = (typeof DESK_FACT_KINDS)[number];

export const DESK_FACT_STATUSES = ["active", "answered", "superseded"] as const;
export type DeskFactStatus = (typeof DESK_FACT_STATUSES)[number];

export const deskFacts = pgTable(
  "desk_facts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bridgeId: text("bridge_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    destinationEpoch: integer("destination_epoch").notNull().default(1),
    kind: text("kind", { enum: DESK_FACT_KINDS }).$type<DeskFactKind>().notNull(),
    factKey: text("fact_key").notNull(),
    valueText: text("value_text").notNull(),
    status: text("status", { enum: DESK_FACT_STATUSES }).$type<DeskFactStatus>().notNull().default("active"),
    sourceMessageId: text("source_message_id"),
    sourceTurnId: text("source_turn_id"),
    askedCount: integer("asked_count").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "desk_facts_conversation_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.bridgeId, t.destinationEpoch],
      foreignColumns: [
        externalConversations.workspaceId,
        externalConversations.id,
        externalConversations.bridgeId,
        externalConversations.destinationEpoch,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_facts_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_facts_source_msg_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.sourceMessageId],
      foreignColumns: [externalMessages.workspaceId, externalMessages.conversationId, externalMessages.id],
    }).onDelete("set null"),
    foreignKey({
      name: "desk_facts_source_turn_tenant_fk",
      columns: [t.workspaceId, t.conversationId, t.sourceTurnId],
      foreignColumns: [deskTurns.workspaceId, deskTurns.conversationId, deskTurns.id],
    }).onDelete("set null"),
    check(
      "desk_facts_kind_chk",
      sql`${t.kind} in ('lead_field', 'asked_question', 'preference', 'constraint')`,
    ),
    check("desk_facts_status_chk", sql`${t.status} in ('active', 'answered', 'superseded')`),
    check("desk_facts_epoch_chk", sql`${t.destinationEpoch} >= 1`),
    check("desk_facts_key_nonempty_chk", sql`length(btrim(${t.factKey})) > 0`),
    check("desk_facts_asked_count_chk", sql`${t.askedCount} >= 0`),
    uniqueIndex("desk_facts_active_conv_kind_key_uq")
      .on(t.workspaceId, t.conversationId, t.kind, t.factKey)
      .where(sql`${t.status} = 'active'`),
    index("desk_facts_conv_status_idx").on(t.workspaceId, t.conversationId, t.status, t.updatedAt),
  ],
);
