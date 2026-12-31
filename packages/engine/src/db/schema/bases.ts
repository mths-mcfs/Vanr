import type { BasePropDef, BaseViewConfig } from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createdAt, ts, updatedAt } from "./columns";
import type { Actor } from "./content";
import type { Props } from "./json";
import { sectors } from "./sectors";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const dbDatabases = pgTable(
  "db_databases",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    title: text("title").notNull(),
    icon: text("icon"),
    kind: text("kind", { enum: ["database", "linked"] })
      .notNull()
      .default("database"),
    /** Wiki page the database is embedded in (inline); null = standalone database. */
    pageId: text("page_id"),
    /** File table the database was migrated from, so it is not migrated twice. */
    sourceFileId: text("source_file_id"),
    sectorId: text("sector_id"),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("db_databases_workspace_idx").on(t.workspaceId, t.updatedAt),
    uniqueIndex("db_databases_file_uq").on(t.workspaceId, t.sourceFileId),
    unique("db_databases_workspace_id_id_uq").on(t.workspaceId, t.id),
    foreignKey({
      name: "db_databases_sector_tenant_fk",
      columns: [t.workspaceId, t.sectorId],
      foreignColumns: [sectors.workspaceId, sectors.id],
    }).onDelete("set null"),
  ],
);

export const dbTables = pgTable(
  "db_tables",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    databaseId: text("database_id")
      .notNull()
      .references(() => dbDatabases.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    defs: jsonb("defs").$type<BasePropDef[]>().notNull().default([]),
    titlePropId: text("title_prop_id").notNull(),
    /** Bumped on every schema write: writers send the version they read (409 if it changed). */
    schemaVersion: integer("schema_version").notNull().default(1),
    /** Bumped when a formula or a type changes: a row with a lower `calc_version` needs recalculation. */
    calcVersion: integer("calc_version").notNull().default(1),
    calcDoneVersion: integer("calc_done_version").notNull().default(1),
    /** Day (UTC) of the last recalculation of formulas that use now()/today(). */
    calcDay: text("calc_day"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("db_tables_database_idx").on(t.databaseId),
    index("db_tables_pending_idx").on(t.workspaceId).where(sql`calc_done_version < calc_version`),
  ],
);

export const dbRows = pgTable(
  "db_rows",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    tableId: text("table_id")
      .notNull()
      .references(() => dbTables.id, { onDelete: "cascade" }),
    /** Fractional key (manual order); compare with `COLLATE "C"`. */
    position: text("position").notNull(),
    props: jsonb("props").$type<Props>().notNull().default({}),
    computed: jsonb("computed").$type<Record<string, unknown>>().notNull().default({}),
    body: text("body"),
    version: integer("version").notNull().default(1),
    calcVersion: integer("calc_version").notNull().default(1),
    untrusted: boolean("untrusted").notNull().default(false),
    createdBy: jsonb("created_by").$type<Actor>().notNull(),
    editedBy: jsonb("edited_by").$type<Actor>().notNull(),
    createdAt: createdAt(),
    editedAt: ts("edited_at").notNull().defaultNow(),
  },
  (t) => [
    unique("db_rows_workspace_id_id_uq").on(t.workspaceId, t.id),
    index("db_rows_table_pos_idx").on(t.tableId, sql`${t.position} collate "C"`, t.id),
    index("db_rows_props_gin").using("gin", t.props.op("jsonb_path_ops")),
    index("db_rows_calc_idx").on(t.tableId, t.calcVersion),
    index("db_rows_untrusted_idx").on(t.tableId).where(sql`untrusted = true`),
  ],
);

export const dbViews = pgTable(
  "db_views",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    databaseId: text("database_id")
      .notNull()
      .references(() => dbDatabases.id, { onDelete: "cascade" }),
    tableId: text("table_id")
      .notNull()
      .references(() => dbTables.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type", {
      enum: ["table", "board", "list", "gallery", "calendar", "timeline", "chart", "form"],
    }).notNull(),
    position: text("position").notNull(),
    config: jsonb("config").$type<BaseViewConfig>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("db_views_database_idx").on(t.databaseId), index("db_views_table_idx").on(t.tableId)],
);

/** Crash-safe queue of rows whose dependent rollups/formulas still need marking stale. */
export const dbCalcDirty = pgTable(
  "db_calc_dirty",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    tableId: text("table_id").notNull(),
    rowIds: jsonb("row_ids").$type<string[]>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("db_calc_dirty_table_idx").on(t.tableId, t.createdAt)],
);

/** Pre-provisioned table; nothing writes to it yet. */
export const dbCellJobs = pgTable(
  "db_cell_jobs",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    tableId: text("table_id")
      .notNull()
      .references(() => dbTables.id, { onDelete: "cascade" }),
    rowId: text("row_id")
      .notNull()
      .references(() => dbRows.id, { onDelete: "cascade" }),
    propId: text("prop_id").notNull(),
    agentId: text("agent_id").notNull(),
    status: text("status", { enum: ["queued", "running", "review", "done", "failed", "canceled"] }).notNull(),
    result: jsonb("result"),
    error: text("error"),
    costMicros: integer("cost_micros").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    requester: jsonb("requester").$type<Actor>().notNull(),
    /** The row version read to build the request: if the row changed, the answer doesn't write over it. */
    rowVersion: integer("row_version").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("db_cell_jobs_live_uq")
      .on(t.rowId, t.propId)
      .where(sql`status in ('queued', 'running', 'review')`),
    index("db_cell_jobs_queue_idx").on(t.status, t.createdAt),
    index("db_cell_jobs_table_idx").on(t.tableId, t.propId, t.createdAt),
  ],
);
