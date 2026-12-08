// Sectors: the parts of a workspace that own budgets, grants, policies and processes. A sector can be
// paused (the kill switch): its processes, routines and desk replies stop until it resumes.
import type {
  SectorExecutionProfile,
  SectorGrantKind,
  SectorGrantMode,
  SectorMemberRole,
  SectorPolicy,
} from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createdAt, ts, updatedAt } from "./columns";
import { members, workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const sectors = pgTable(
  "sectors",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: ["active", "paused"] })
      .notNull()
      .default("active"),
    pausedReason: text("paused_reason"),
    pausedBy: text("paused_by"),
    pausedAt: ts("paused_at"),
    /** Monthly cap on the sector's model spend (`sector:<id>` in the ledger); null = no sector cap. */
    budgetPerMonthUsd: doublePrecision("budget_per_month_usd"),
    /** Last budget warning sent (`75:2026-10`), so it is not repeated within the month. */
    budgetNotice: text("budget_notice"),
    policy: jsonb("policy_json").$type<SectorPolicy>().notNull().default({}),
    /** Model, effort and token cap of the sector's own runs, and the credential and runner they use. */
    executionProfile: jsonb("execution_profile_json").$type<SectorExecutionProfile>().notNull().default({}),
    createdBy: text("created_by"),
    archivedAt: ts("archived_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("sectors_workspace_id_id_uq").on(t.workspaceId, t.id),
    uniqueIndex("sectors_slug_uq").on(t.workspaceId, t.slug).where(sql`archived_at is null`),
    index("sectors_workspace_idx").on(t.workspaceId),
    check("sectors_status_chk", sql`${t.status} in ('active', 'paused')`),
    check("sectors_execution_profile_chk", sql`jsonb_typeof(${t.executionProfile}) = 'object'`),
  ],
);

export const sectorMembers = pgTable(
  "sector_members",
  {
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["lead", "member"] })
      .$type<SectorMemberRole>()
      .notNull()
      .default("member"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.sectorId, t.userId] }),
    foreignKey({
      name: "sector_members_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "sector_members_member_fk",
      columns: [t.workspaceId, t.userId],
      foreignColumns: [members.workspaceId, members.userId],
    }).onDelete("cascade"),
    index("sector_members_user_idx").on(t.workspaceId, t.userId),
    check("sector_members_role_chk", sql`${t.role} in ('lead', 'member')`),
  ],
);

/**
 * A workspace resource the sector may use: a connector, mailbox, credential, base, external data source, runner,
 * runner folder or agent.
 */
export const sectorGrants = pgTable(
  "sector_grants",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    resourceKind: text("resource_kind", {
      enum: [
        "agent",
        "connection",
        "credential",
        "data_source",
        "database",
        "mail_connection",
        "runner",
        "runner_folder",
      ],
    })
      .$type<SectorGrantKind>()
      .notNull(),
    resourceId: text("resource_id").notNull(),
    mode: text("mode", { enum: ["read", "use", "write"] })
      .$type<SectorGrantMode>()
      .notNull()
      .default("use"),
    /** Limits on how the sector uses the resource (quotas, allowed operations); empty = the resource's defaults. */
    policy: jsonb("policy_json").$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text("created_by"),
    revokedAt: ts("revoked_at"),
    revokedBy: text("revoked_by"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "sector_grants_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    uniqueIndex("sector_grants_active_uq")
      .on(t.sectorId, t.resourceKind, t.resourceId)
      .where(sql`revoked_at is null`),
    index("sector_grants_resource_idx").on(t.workspaceId, t.resourceKind, t.resourceId),
    check(
      "sector_grants_kind_chk",
      sql`${t.resourceKind} in ('agent', 'connection', 'credential', 'data_source', 'database', 'mail_connection', 'runner', 'runner_folder')`,
    ),
    check("sector_grants_mode_chk", sql`${t.mode} in ('read', 'use', 'write')`),
    check("sector_grants_policy_chk", sql`jsonb_typeof(${t.policy}) = 'object'`),
  ],
);
