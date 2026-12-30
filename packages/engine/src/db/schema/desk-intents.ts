import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createdAt, ts, updatedAt } from "./columns";
import { deskTurns, externalBridges, externalConversations } from "./desk";
import { processes, processRuns } from "./processes";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

export const DESK_INTENT_STATUSES = ["requested", "started", "rejected", "completed", "failed"] as const;
export type DeskIntentStatus = (typeof DESK_INTENT_STATUSES)[number];

export const deskIntents = pgTable(
  "desk_intents",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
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
    claimToken: text("claim_token"),
    leaseUntil: ts("lease_until"),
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
    check(
      "desk_intents_claim_chk",
      sql`(${t.claimToken} is null and ${t.leaseUntil} is null) or (${t.status} = 'requested' and ${t.claimToken} is not null and ${t.leaseUntil} is not null)`,
    ),
    index("desk_intents_conv_created_idx").on(t.workspaceId, t.conversationId, t.createdAt),
    uniqueIndex("desk_intents_process_run_uq")
      .on(t.workspaceId, t.processRunId)
      .where(sql`${t.processRunId} is not null`),
  ],
);
