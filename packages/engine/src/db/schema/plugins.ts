import type { PluginManifest, PluginProvisionedRefs, PluginScope, PluginStatus } from "@vanr/contract";
import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { createdAt, ts, updatedAt } from "./columns";
import { workspaces } from "./workspaces";

const workspace = () =>
  text("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" });

export const pluginInstallations = pgTable(
  "plugin_installations",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    version: text("version").notNull(),
    status: text("status", { enum: ["active", "paused", "error"] })
      .$type<PluginStatus>()
      .notNull()
      .default("active"),
    manifestJson: jsonb("manifest_json").$type<PluginManifest>().notNull(),
    manifestHash: text("manifest_hash").notNull(),
    grantedScopes: text("granted_scopes").array().$type<PluginScope[]>().notNull().default(sql`'{}'::text[]`),
    sealedSecrets: text("sealed_secrets"),
    provisionedJson: jsonb("provisioned_json")
      .$type<PluginProvisionedRefs>()
      .notNull()
      .default(sql`'{"connectionIds":[],"skillIds":[]}'::jsonb`),
    installedBy: text("installed_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    uninstalledAt: ts("uninstalled_at"),
  },
  (t) => [
    unique("plugin_installations_workspace_id_id_uq").on(t.workspaceId, t.id),
    uniqueIndex("plugin_installations_active_slug_uq")
      .on(t.workspaceId, t.slug)
      .where(sql`uninstalled_at is null`),
    index("plugin_installations_workspace_idx").on(t.workspaceId),
    check("plugin_installations_status_chk", sql`${t.status} in ('active', 'paused', 'error')`),
    check("plugin_installations_manifest_chk", sql`jsonb_typeof(${t.manifestJson}) = 'object'`),
    check("plugin_installations_provisioned_chk", sql`jsonb_typeof(${t.provisionedJson}) = 'object'`),
  ],
);

export const pluginKv = pgTable(
  "plugin_kv",
  {
    workspaceId: workspace(),
    installationId: text("installation_id").notNull(),
    key: text("key").notNull(),
    valueJson: jsonb("value_json").$type<unknown>().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.installationId, t.key] }),
    foreignKey({
      name: "plugin_kv_installation_tenant_fk",
      columns: [t.workspaceId, t.installationId],
      foreignColumns: [pluginInstallations.workspaceId, pluginInstallations.id],
    }).onDelete("cascade"),
    index("plugin_kv_workspace_installation_idx").on(t.workspaceId, t.installationId),
  ],
);

export const pluginTokens = pgTable(
  "plugin_tokens",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    installationId: text("installation_id").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique("plugin_tokens_token_hash_uq"),
    hint: text("hint").notNull(),
    scopes: text("scopes").array().$type<PluginScope[]>().notNull().default(sql`'{}'::text[]`),
    createdBy: text("created_by"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    foreignKey({
      name: "plugin_tokens_installation_tenant_fk",
      columns: [t.workspaceId, t.installationId],
      foreignColumns: [pluginInstallations.workspaceId, pluginInstallations.id],
    }).onDelete("cascade"),
    index("plugin_tokens_workspace_installation_idx").on(t.workspaceId, t.installationId),
  ],
);

export const pluginWebhookDeliveries = pgTable(
  "plugin_webhook_deliveries",
  {
    id: text("id").primaryKey(),
    workspaceId: workspace(),
    installationId: text("installation_id").notNull(),
    kind: text("kind", { enum: ["webhook", "hook"] })
      .$type<"webhook" | "hook">()
      .notNull()
      .default("webhook"),
    webhookName: text("webhook_name").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    status: text("status", { enum: ["pending", "delivered", "failed"] })
      .$type<"pending" | "delivered" | "failed">()
      .notNull(),
    attempts: integer("attempts").notNull().default(1),
    httpStatus: integer("http_status"),
    error: text("error"),
    deliveredAt: ts("delivered_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "plugin_webhook_deliveries_installation_tenant_fk",
      columns: [t.workspaceId, t.installationId],
      foreignColumns: [pluginInstallations.workspaceId, pluginInstallations.id],
    }).onDelete("cascade"),
    uniqueIndex("plugin_webhook_deliveries_event_uq").on(t.installationId, t.kind, t.webhookName, t.eventId),
    index("plugin_webhook_deliveries_inst_time_idx").on(t.workspaceId, t.installationId, t.deliveredAt),
    check("plugin_webhook_deliveries_kind_chk", sql`${t.kind} in ('webhook', 'hook')`),
    check("plugin_webhook_deliveries_status_chk", sql`${t.status} in ('pending', 'delivered', 'failed')`),
  ],
);
