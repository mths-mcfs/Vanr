import type * as T from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { dbRows } from "./bases";
import { createdAt, ts, updatedAt } from "./columns";
import { externalBridges } from "./desk";
import { workspaces } from "./workspaces";

const wsCol = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const DESK_CONTACT_PLATFORMS = ["whatsapp", "instagram", "facebook", "email", "plugin"] as const;

export const DESK_CONTACT_IDENTITY_KINDS = ["phone", "email", "handle", "external_key"] as const;
export type DeskContactIdentityKind = (typeof DESK_CONTACT_IDENTITY_KINDS)[number];

export const DESK_CONTACT_MERGE_STATUSES = ["suggested", "merged", "dismissed", "reverted"] as const;
export type DeskContactMergeStatus = (typeof DESK_CONTACT_MERGE_STATUSES)[number];

export const deskContacts = pgTable(
  "desk_contacts",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    displayName: text("display_name"),
    notes: text("notes"),
    baseRowId: text("base_row_id"),
    mergedIntoContactId: text("merged_into_contact_id"),
    mergedAt: ts("merged_at"),
    mergedByUserId: text("merged_by_user_id").references(() => users.id, { onDelete: "set null" }),
    erasedAt: ts("erased_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("desk_contacts_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "desk_contacts_base_row_tenant_fk",
      columns: [t.workspaceId, t.baseRowId],
      foreignColumns: [dbRows.workspaceId, dbRows.id],
    }).onDelete("set null"),
    foreignKey({
      name: "desk_contacts_merged_into_tenant_fk",
      columns: [t.workspaceId, t.mergedIntoContactId],
      foreignColumns: [t.workspaceId, t.id],
    }).onDelete("set null"),
    check(
      "desk_contacts_merged_into_self_chk",
      sql`${t.mergedIntoContactId} is null or ${t.mergedIntoContactId} <> ${t.id}`,
    ),
    check("desk_contacts_merged_at_chk", sql`${t.mergedIntoContactId} is null or ${t.mergedAt} is not null`),
    index("desk_contacts_workspace_updated_idx").on(t.workspaceId, t.updatedAt),
    index("desk_contacts_workspace_base_row_idx")
      .on(t.workspaceId, t.baseRowId)
      .where(sql`${t.baseRowId} is not null`),
    index("desk_contacts_workspace_merged_into_idx")
      .on(t.workspaceId, t.mergedIntoContactId)
      .where(sql`${t.mergedIntoContactId} is not null`),
  ],
);

export const deskContactIdentities = pgTable(
  "desk_contact_identities",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    contactId: text("contact_id").notNull(),
    platform: text("platform", { enum: DESK_CONTACT_PLATFORMS }).$type<T.DeskPlatform>().notNull(),
    identityKind: text("identity_kind", { enum: DESK_CONTACT_IDENTITY_KINDS })
      .$type<DeskContactIdentityKind>()
      .notNull(),
    identityValue: text("identity_value").notNull(),
    rawValue: text("raw_value").notNull(),
    verified: boolean("verified").notNull().default(false),
    bridgeId: text("bridge_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("desk_contact_identities_workspace_id_id_uq").on(t.workspaceId, t.id),
    uniqueIndex("desk_contact_identities_ws_plat_kind_val_uq").on(
      t.workspaceId,
      t.platform,
      t.identityKind,
      t.identityValue,
    ),
    index("desk_contact_identities_ws_contact_idx").on(t.workspaceId, t.contactId),
    index("desk_contact_identities_ws_kind_val_idx").on(t.workspaceId, t.identityKind, t.identityValue),
    foreignKey({
      name: "desk_contact_identities_contact_tenant_fk",
      columns: [t.workspaceId, t.contactId],
      foreignColumns: [deskContacts.workspaceId, deskContacts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_contact_identities_bridge_tenant_fk",
      columns: [t.workspaceId, t.bridgeId],
      foreignColumns: [externalBridges.workspaceId, externalBridges.id],
    }).onDelete("set null"),
    check(
      "desk_contact_identities_platform_chk",
      sql`${t.platform} in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin')`,
    ),
    check(
      "desk_contact_identities_kind_chk",
      sql`${t.identityKind} in ('phone', 'email', 'handle', 'external_key')`,
    ),
    check(
      "desk_contact_identities_value_chk",
      sql`length(btrim(${t.identityValue})) > 0 and lower(btrim(${t.identityValue})) not like 'email-unauth:%'`,
    ),
    check(
      "desk_contact_identities_raw_value_chk",
      sql`length(btrim(${t.rawValue})) > 0 and lower(btrim(${t.rawValue})) not like 'email-unauth:%'`,
    ),
  ],
);

export const deskContactMerges = pgTable(
  "desk_contact_merges",
  {
    id: text("id").primaryKey(),
    workspaceId: wsCol(),
    sourceContactId: text("source_contact_id").notNull(),
    targetContactId: text("target_contact_id").notNull(),
    status: text("status", { enum: DESK_CONTACT_MERGE_STATUSES })
      .$type<DeskContactMergeStatus>()
      .notNull()
      .default("suggested"),
    reason: text("reason").notNull(),
    matchKey: text("match_key"),
    movedIdentityIds: jsonb("moved_identity_ids").$type<string[]>().notNull().default([]),
    movedConversationIds: jsonb("moved_conversation_ids").$type<string[]>().notNull().default([]),
    confirmedByUserId: text("confirmed_by_user_id").references(() => users.id, { onDelete: "set null" }),
    confirmedAt: ts("confirmed_at"),
    revertedByUserId: text("reverted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    revertedAt: ts("reverted_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "desk_contact_merges_source_tenant_fk",
      columns: [t.workspaceId, t.sourceContactId],
      foreignColumns: [deskContacts.workspaceId, deskContacts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "desk_contact_merges_target_tenant_fk",
      columns: [t.workspaceId, t.targetContactId],
      foreignColumns: [deskContacts.workspaceId, deskContacts.id],
    }).onDelete("cascade"),
    check("desk_contact_merges_distinct_contacts_chk", sql`${t.sourceContactId} <> ${t.targetContactId}`),
    check(
      "desk_contact_merges_status_chk",
      sql`${t.status} in ('suggested', 'merged', 'dismissed', 'reverted')`,
    ),
    check("desk_contact_merges_reason_nonempty_chk", sql`length(btrim(${t.reason})) > 0`),
    check(
      "desk_contact_merges_moved_ids_chk",
      sql`jsonb_typeof(${t.movedIdentityIds}) = 'array' and jsonb_typeof(${t.movedConversationIds}) = 'array'`,
    ),
    check(
      "desk_contact_merges_lifecycle_chk",
      sql`(${t.status} in ('suggested', 'dismissed') and ${t.confirmedAt} is null and ${t.revertedAt} is null) or (${t.status} = 'merged' and ${t.confirmedAt} is not null and ${t.revertedAt} is null) or (${t.status} = 'reverted' and ${t.confirmedAt} is not null and ${t.revertedAt} is not null)`,
    ),
    index("desk_contact_merges_ws_status_idx").on(t.workspaceId, t.status, t.createdAt),
    index("desk_contact_merges_ws_source_idx").on(t.workspaceId, t.sourceContactId),
    index("desk_contact_merges_ws_target_idx").on(t.workspaceId, t.targetContactId),
  ],
);
