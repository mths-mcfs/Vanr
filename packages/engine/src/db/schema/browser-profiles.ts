import type { BrowserProfileStatus, BrowserSessionLeaseState } from "@vanr/contract";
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
import { runners } from "./runners";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const BROWSER_PROFILE_STATUSES = [
  "active",
  "archived",
  "disabled",
] as const satisfies readonly BrowserProfileStatus[];

export const BROWSER_SESSION_LEASE_STATES = [
  "active",
  "waiting_human",
  "released",
  "expired",
] as const satisfies readonly BrowserSessionLeaseState[];

export const browserProfiles = pgTable(
  "browser_profiles",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    runnerId: text("runner_id").notNull(),
    profileKey: text("profile_key").notNull(),
    label: text("label").notNull(),
    portalDomains: jsonb("portal_domains").$type<string[]>().notNull().default([]),
    headed: boolean("headed").notNull().default(false),
    status: text("status", { enum: BROWSER_PROFILE_STATUSES })
      .$type<BrowserProfileStatus>()
      .notNull()
      .default("active"),
    lastUsedAt: ts("last_used_at"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("browser_profiles_workspace_id_id_uq").on(t.workspaceId, t.id),
    unique("browser_profiles_workspace_sector_runner_id_uq").on(t.workspaceId, t.sectorId, t.runnerId, t.id),
    unique("browser_profiles_workspace_sector_key_uq").on(t.workspaceId, t.sectorId, t.profileKey),
    foreignKey({
      name: "browser_profiles_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_profiles_runner_tenant_fk",
      columns: [t.workspaceId, t.runnerId],
      foreignColumns: [runners.workspaceId, runners.id],
    }).onDelete("cascade"),
    index("browser_profiles_workspace_sector_idx").on(t.workspaceId, t.sectorId, t.status),
    index("browser_profiles_workspace_runner_idx").on(t.workspaceId, t.runnerId),
    check("browser_profiles_profile_key_chk", sql`${t.profileKey} ~ '^[a-zA-Z0-9_-]{1,64}$'`),
    check("browser_profiles_label_nonempty_chk", sql`length(btrim(${t.label})) > 0`),
    check("browser_profiles_status_chk", sql`${t.status} in ('active', 'archived', 'disabled')`),
    check("browser_profiles_portal_domains_chk", sql`jsonb_typeof(${t.portalDomains}) = 'array'`),
  ],
);

export const browserSessions = pgTable(
  "browser_sessions",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    sectorId: text("sector_id").notNull(),
    profileId: text("profile_id").notNull(),
    runnerId: text("runner_id").notNull(),
    state: text("state", { enum: BROWSER_SESSION_LEASE_STATES })
      .$type<BrowserSessionLeaseState>()
      .notNull()
      .default("active"),
    generation: integer("generation").notNull(),
    holderRunId: text("holder_run_id"),
    headed: boolean("headed").notNull().default(false),
    pageFingerprint: text("page_fingerprint"),
    humanWaitUntil: ts("human_wait_until"),
    acquiredAt: ts("acquired_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    releasedAt: ts("released_at"),
  },
  (t) => [
    unique("browser_sessions_workspace_id_id_uq").on(t.workspaceId, t.id),
    unique("browser_sessions_profile_generation_uq").on(t.profileId, t.generation),
    uniqueIndex("browser_sessions_one_open_per_profile_uq")
      .on(t.profileId)
      .where(sql`state in ('active', 'waiting_human')`),
    index("browser_sessions_open_runner_idx")
      .on(t.workspaceId, t.runnerId)
      .where(sql`state in ('active', 'waiting_human')`),
    index("browser_sessions_workspace_sector_acquired_idx").on(t.workspaceId, t.sectorId, t.acquiredAt),
    foreignKey({
      name: "browser_sessions_profile_tenant_fk",
      columns: [t.workspaceId, t.sectorId, t.runnerId, t.profileId],
      foreignColumns: [
        browserProfiles.workspaceId,
        browserProfiles.sectorId,
        browserProfiles.runnerId,
        browserProfiles.id,
      ],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_sessions_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "browser_sessions_runner_tenant_fk",
      columns: [t.workspaceId, t.runnerId],
      foreignColumns: [runners.workspaceId, runners.id],
    }).onDelete("cascade"),
    check("browser_sessions_generation_chk", sql`${t.generation} >= 1`),
    check(
      "browser_sessions_state_chk",
      sql`${t.state} in ('active', 'waiting_human', 'released', 'expired')`,
    ),
    check("browser_sessions_expires_after_acquired_chk", sql`${t.expiresAt} > ${t.acquiredAt}`),
    check(
      "browser_sessions_released_at_chk",
      sql`(${t.state} in ('active', 'waiting_human') and ${t.releasedAt} is null) or (${t.state} in ('released', 'expired') and ${t.releasedAt} is not null)`,
    ),
    check(
      "browser_sessions_human_wait_until_chk",
      sql`${t.state} <> 'waiting_human' or ${t.humanWaitUntil} is not null`,
    ),
  ],
);
