import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { compactSnapshots, compactSnapshotText, isSnapshotFile } from "../../scripts/compact-snapshots.ts";
import { type Catalog, type CatalogQuery, readCatalog } from "./catalog";
import expected from "./fixtures/catalog.json";
import aiExecutionAccountsAndInference from "./fixtures/catalog-ai-execution-accounts-and-inference.json";
import atendimentoBridges from "./fixtures/catalog-atendimento-bridges.json";
import basesRelations from "./fixtures/catalog-bases-relations.json";
import browserProfilesAndSessions from "./fixtures/catalog-browser-profiles-and-sessions.json";
import calendarAgents from "./fixtures/catalog-calendar-agents-feeds-and-google.json";
import confinedLessons from "./fixtures/catalog-confined-lessons-and-free-channel-names.json";
import connectorsP1 from "./fixtures/catalog-connectors-p1.json";
import conversation from "./fixtures/catalog-conversation.json";
import debatesP1 from "./fixtures/catalog-debates-p1.json";
import deskChannelTruth from "./fixtures/catalog-desk-channel-truth.json";
import deskContactsAndIdentities from "./fixtures/catalog-desk-contacts-and-identities.json";
import deskCredentialHealth from "./fixtures/catalog-desk-credential-health.json";
import deskFacts from "./fixtures/catalog-desk-facts.json";
import deskIntents from "./fixtures/catalog-desk-intents.json";
import hotPollingPartialIndexes from "./fixtures/catalog-hot-polling-partial-indexes.json";
import humanProjectManagement from "./fixtures/catalog-human-project-management.json";
import identityFirstAttempt from "./fixtures/catalog-identity-first-attempt.json";
import issueDelegates from "./fixtures/catalog-issue-delegates-sessions-fields.json";
import ledgerCountersAndRunsHasUsageLines from "./fixtures/catalog-ledger-counters-and-runs-has-usage-lines.json";
import mcpTokenScopes from "./fixtures/catalog-mcp-token-scopes.json";
import memoryBitemporalAndArchives from "./fixtures/catalog-memory-bitemporal-and-archives.json";
import messageEffects from "./fixtures/catalog-message-effects.json";
import postBotsCore from "./fixtures/catalog-post-bots-core.json";
import principalSectorsCore from "./fixtures/catalog-principal-sectors-core.json";
import routineVersions from "./fixtures/catalog-routine-versions-drafts-and-triggers.json";
import searchTitleTrgmGistIdx from "./fixtures/catalog-search-title-trgm-gist-idx.json";
import secureBrowserP1 from "./fixtures/catalog-secure-browser-p1.json";
import secureRunnerP1 from "./fixtures/catalog-secure-runner-p1.json";
import singletonPrincipalCutover from "./fixtures/catalog-singleton-principal-cutover.json";
import untrustedProvenanceAndArtifacts from "./fixtures/catalog-untrusted-provenance-and-artifacts.json";
import wikiAnnotations from "./fixtures/catalog-wiki-annotations.json";
import wikiNotionMeta from "./fixtures/catalog-wiki-notion-meta.json";
import { MIGRATIONS_DIR, openDb } from "./index";

const fixture: Catalog = expected;

type Section = (typeof sections)[number];
type Ref = string | { table: string; name: string };
type MigrationDelta = Partial<Catalog> & { removed?: Partial<Record<Section, Ref[]>> };

const durableHardening: MigrationDelta = {
  columns: [
    {
      table: "debates",
      name: "durable_start_intent_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "routine_executions",
      name: "durable_handoff_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "runs",
      name: "final_message_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "runs",
      name: "would_do",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  indexes: [
    {
      table: "debates",
      name: "debates_durable_start_intent_idx",
      definition:
        "CREATE INDEX debates_durable_start_intent_idx ON public.debates USING btree (durable_start_intent_at) WHERE ((status = 'open'::text) AND (durable_start_intent_at IS NOT NULL))",
    },
    {
      table: "routine_executions",
      name: "routine_executions_durable_handoff_idx",
      definition:
        "CREATE INDEX routine_executions_durable_handoff_idx ON public.routine_executions USING btree (durable_handoff_at) WHERE (durable_handoff_at IS NOT NULL)",
    },
  ],
};

const wikiOfficialVersionPinning: MigrationDelta = {
  columns: [
    {
      table: "knowledge_pages",
      name: "official_version",
      type: "integer",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "page_revisions",
      name: "doc_kind",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "page_revisions",
      name: "policy_spec_json",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "page_revisions",
      name: "promotion_meta",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "page_revisions",
      name: "sector_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  constraints: [
    {
      table: "knowledge_pages",
      name: "knowledge_pages_official_version_chk",
      type: "c",
      definition:
        "CHECK ((((doc_status = 'official'::text) AND (official_version IS NOT NULL) AND (official_version = version)) OR ((doc_status = 'archived'::text) AND (official_version IS NULL)) OR ((doc_status = 'draft'::text) AND ((official_version IS NULL) OR ((official_version >= 1) AND (official_version < version))))))",
    },
    {
      table: "page_revisions",
      name: "page_revisions_doc_kind_chk",
      type: "c",
      definition:
        "CHECK (((doc_kind IS NULL) OR (doc_kind = ANY (ARRAY['doc'::text, 'policy'::text, 'faq_external'::text]))))",
    },
  ],
};

const uploadSessionsIssueId: MigrationDelta = {
  columns: [
    {
      table: "upload_sessions",
      name: "issue_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
};

const agentRepositoriesNullable: MigrationDelta = {
  columns: [
    {
      table: "agents",
      name: "repositories",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  removed: {
    constraints: [{ table: "agents", name: "agents_repositories_not_null" }],
  },
};

const cloudPauseAt: MigrationDelta = {
  columns: [
    {
      table: "agent_environments",
      name: "cloud_network",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "agent_environments",
      name: "cloud_pause_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
};

const pluginsSystem: MigrationDelta = {
  tables: ["plugin_installations", "plugin_kv", "plugin_tokens", "plugin_webhook_deliveries"],
  columns: [
    {
      table: "external_bridges",
      name: "plugin_installation_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "created_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "granted_scopes",
      type: "text[]",
      notNull: true,
      default: "'{}'::text[]",
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "installed_by",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "manifest_hash",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "manifest_json",
      type: "jsonb",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "name",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "provisioned_json",
      type: "jsonb",
      notNull: true,
      default: `'{"skillIds": [], "connectionIds": []}'::jsonb`,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "sealed_secrets",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "slug",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "status",
      type: "text",
      notNull: true,
      default: "'active'::text",
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "uninstalled_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "updated_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "version",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_installations",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_kv",
      name: "installation_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_kv",
      name: "key",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_kv",
      name: "updated_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "plugin_kv",
      name: "value_json",
      type: "jsonb",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_kv",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "created_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "created_by",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "expires_at",
      type: "timestamp with time zone",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "hint",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "installation_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "last_used_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "name",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "revoked_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "scopes",
      type: "text[]",
      notNull: true,
      default: "'{}'::text[]",
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "token_hash",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_tokens",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "attempts",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "delivered_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "error",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "event_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "event_type",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "http_status",
      type: "integer",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "installation_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "kind",
      type: "text",
      notNull: true,
      default: "'webhook'::text",
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "status",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "webhook_name",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "plugin_webhook_deliveries",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
  ],
  constraints: [
    {
      table: "external_bridges",
      name: "external_bridges_platform_chk",
      type: "c",
      definition:
        "CHECK ((platform = ANY (ARRAY['whatsapp'::text, 'instagram'::text, 'facebook'::text, 'email'::text, 'plugin'::text])))",
    },
    {
      table: "external_bridges",
      name: "external_bridges_platform_provider_chk",
      type: "c",
      definition:
        "CHECK ((((platform = 'whatsapp'::text) AND (provider = ANY (ARRAY['uazapi'::text, 'zapi'::text, 'whatsapp_cloud'::text]))) OR ((platform = 'instagram'::text) AND (provider = 'instagram_meta'::text)) OR ((platform = 'facebook'::text) AND (provider = 'messenger_meta'::text)) OR ((platform = 'email'::text) AND (provider = 'email_imap'::text)) OR ((platform = 'plugin'::text) AND (provider = 'plugin_adapter'::text))))",
    },
    {
      table: "external_bridges",
      name: "external_bridges_plugin_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, plugin_installation_id) REFERENCES plugin_installations(workspace_id, id) ON DELETE SET NULL (plugin_installation_id)",
    },
    {
      table: "external_bridges",
      name: "external_bridges_provider_chk",
      type: "c",
      definition:
        "CHECK ((provider = ANY (ARRAY['uazapi'::text, 'zapi'::text, 'whatsapp_cloud'::text, 'instagram_meta'::text, 'messenger_meta'::text, 'email_imap'::text, 'plugin_adapter'::text])))",
    },
    {
      table: "external_conversations",
      name: "external_conversations_platform_chk",
      type: "c",
      definition:
        "CHECK ((platform = ANY (ARRAY['whatsapp'::text, 'instagram'::text, 'facebook'::text, 'email'::text, 'plugin'::text])))",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_created_at_not_null",
      type: "n",
      definition: "NOT NULL created_at",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_granted_scopes_not_null",
      type: "n",
      definition: "NOT NULL granted_scopes",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_id_not_null",
      type: "n",
      definition: "NOT NULL id",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_manifest_chk",
      type: "c",
      definition: "CHECK ((jsonb_typeof(manifest_json) = 'object'::text))",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_manifest_hash_not_null",
      type: "n",
      definition: "NOT NULL manifest_hash",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_manifest_json_not_null",
      type: "n",
      definition: "NOT NULL manifest_json",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_name_not_null",
      type: "n",
      definition: "NOT NULL name",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_pkey",
      type: "p",
      definition: "PRIMARY KEY (id)",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_provisioned_chk",
      type: "c",
      definition: "CHECK ((jsonb_typeof(provisioned_json) = 'object'::text))",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_provisioned_json_not_null",
      type: "n",
      definition: "NOT NULL provisioned_json",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_slug_not_null",
      type: "n",
      definition: "NOT NULL slug",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_status_chk",
      type: "c",
      definition: "CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'error'::text])))",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_status_not_null",
      type: "n",
      definition: "NOT NULL status",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_updated_at_not_null",
      type: "n",
      definition: "NOT NULL updated_at",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_version_not_null",
      type: "n",
      definition: "NOT NULL version",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_workspace_id_id_uq",
      type: "u",
      definition: "UNIQUE (workspace_id, id)",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_installation_id_key_pk",
      type: "p",
      definition: "PRIMARY KEY (installation_id, key)",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_installation_id_not_null",
      type: "n",
      definition: "NOT NULL installation_id",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_installation_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, installation_id) REFERENCES plugin_installations(workspace_id, id) ON DELETE CASCADE",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_key_not_null",
      type: "n",
      definition: "NOT NULL key",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_updated_at_not_null",
      type: "n",
      definition: "NOT NULL updated_at",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_value_json_not_null",
      type: "n",
      definition: "NOT NULL value_json",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_created_at_not_null",
      type: "n",
      definition: "NOT NULL created_at",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_expires_at_not_null",
      type: "n",
      definition: "NOT NULL expires_at",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_hint_not_null",
      type: "n",
      definition: "NOT NULL hint",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_id_not_null",
      type: "n",
      definition: "NOT NULL id",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_installation_id_not_null",
      type: "n",
      definition: "NOT NULL installation_id",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_installation_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, installation_id) REFERENCES plugin_installations(workspace_id, id) ON DELETE CASCADE",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_name_not_null",
      type: "n",
      definition: "NOT NULL name",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_pkey",
      type: "p",
      definition: "PRIMARY KEY (id)",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_scopes_not_null",
      type: "n",
      definition: "NOT NULL scopes",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_token_hash_not_null",
      type: "n",
      definition: "NOT NULL token_hash",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_token_hash_uq",
      type: "u",
      definition: "UNIQUE (token_hash)",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_attempts_not_null",
      type: "n",
      definition: "NOT NULL attempts",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_delivered_at_not_null",
      type: "n",
      definition: "NOT NULL delivered_at",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_event_id_not_null",
      type: "n",
      definition: "NOT NULL event_id",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_event_type_not_null",
      type: "n",
      definition: "NOT NULL event_type",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_id_not_null",
      type: "n",
      definition: "NOT NULL id",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_installation_id_not_null",
      type: "n",
      definition: "NOT NULL installation_id",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_installation_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, installation_id) REFERENCES plugin_installations(workspace_id, id) ON DELETE CASCADE",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_kind_chk",
      type: "c",
      definition: "CHECK ((kind = ANY (ARRAY['webhook'::text, 'hook'::text])))",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_kind_not_null",
      type: "n",
      definition: "NOT NULL kind",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_pkey",
      type: "p",
      definition: "PRIMARY KEY (id)",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_status_chk",
      type: "c",
      definition: "CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'failed'::text])))",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_status_not_null",
      type: "n",
      definition: "NOT NULL status",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_webhook_name_not_null",
      type: "n",
      definition: "NOT NULL webhook_name",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "sector_grants",
      name: "sector_grants_kind_chk",
      type: "c",
      definition:
        "CHECK ((resource_kind = ANY (ARRAY['connection'::text, 'credential'::text, 'data_source'::text, 'database'::text, 'mail_connection'::text, 'plugin'::text, 'runner'::text, 'runner_folder'::text])))",
    },
  ],
  indexes: [
    {
      table: "plugin_installations",
      name: "plugin_installations_active_slug_uq",
      definition:
        "CREATE UNIQUE INDEX plugin_installations_active_slug_uq ON public.plugin_installations USING btree (workspace_id, slug) WHERE (uninstalled_at IS NULL)",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_pkey",
      definition:
        "CREATE UNIQUE INDEX plugin_installations_pkey ON public.plugin_installations USING btree (id)",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_workspace_id_id_uq",
      definition:
        "CREATE UNIQUE INDEX plugin_installations_workspace_id_id_uq ON public.plugin_installations USING btree (workspace_id, id)",
    },
    {
      table: "plugin_installations",
      name: "plugin_installations_workspace_idx",
      definition:
        "CREATE INDEX plugin_installations_workspace_idx ON public.plugin_installations USING btree (workspace_id)",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_installation_id_key_pk",
      definition:
        "CREATE UNIQUE INDEX plugin_kv_installation_id_key_pk ON public.plugin_kv USING btree (installation_id, key)",
    },
    {
      table: "plugin_kv",
      name: "plugin_kv_workspace_installation_idx",
      definition:
        "CREATE INDEX plugin_kv_workspace_installation_idx ON public.plugin_kv USING btree (workspace_id, installation_id)",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_pkey",
      definition: "CREATE UNIQUE INDEX plugin_tokens_pkey ON public.plugin_tokens USING btree (id)",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_token_hash_uq",
      definition:
        "CREATE UNIQUE INDEX plugin_tokens_token_hash_uq ON public.plugin_tokens USING btree (token_hash)",
    },
    {
      table: "plugin_tokens",
      name: "plugin_tokens_workspace_installation_idx",
      definition:
        "CREATE INDEX plugin_tokens_workspace_installation_idx ON public.plugin_tokens USING btree (workspace_id, installation_id)",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_event_uq",
      definition:
        "CREATE UNIQUE INDEX plugin_webhook_deliveries_event_uq ON public.plugin_webhook_deliveries USING btree (installation_id, kind, webhook_name, event_id)",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_inst_time_idx",
      definition:
        "CREATE INDEX plugin_webhook_deliveries_inst_time_idx ON public.plugin_webhook_deliveries USING btree (workspace_id, installation_id, delivered_at)",
    },
    {
      table: "plugin_webhook_deliveries",
      name: "plugin_webhook_deliveries_pkey",
      definition:
        "CREATE UNIQUE INDEX plugin_webhook_deliveries_pkey ON public.plugin_webhook_deliveries USING btree (id)",
    },
  ],
};

const deskOpenAudience: MigrationDelta = {
  columns: [
    {
      table: "external_bridges",
      name: "audience_mode",
      type: "text",
      notNull: true,
      default: "'allowlist'::text",
      collation: null,
    },
    {
      table: "external_bridges",
      name: "blocklist_json",
      type: "jsonb",
      notNull: true,
      default: "'[]'::jsonb",
      collation: null,
    },
  ],
  constraints: [
    {
      table: "external_bridges",
      name: "external_bridges_audience_mode_chk",
      type: "c",
      definition: "CHECK ((audience_mode = ANY (ARRAY['allowlist'::text, 'open'::text])))",
    },
    {
      table: "external_bridges",
      name: "external_bridges_audience_mode_not_null",
      type: "n",
      definition: "NOT NULL audience_mode",
    },
    {
      table: "external_bridges",
      name: "external_bridges_blocklist_json_not_null",
      type: "n",
      definition: "NOT NULL blocklist_json",
    },
  ],
  indexes: [
    {
      table: "external_conversations",
      name: "external_conversations_bridge_epoch_created_idx",
      definition:
        "CREATE INDEX external_conversations_bridge_epoch_created_idx ON public.external_conversations USING btree (bridge_id, destination_epoch, created_at)",
    },
  ],
};

const deskDeliveryOwnership: MigrationDelta = {
  columns: [
    {
      table: "external_messages",
      name: "authorized_by_user_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "external_messages",
      name: "delivery_attempt",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "external_messages",
      name: "delivery_attempts_json",
      type: "jsonb",
      notNull: true,
      default: "'[]'::jsonb",
      collation: null,
    },
    {
      table: "external_messages",
      name: "delivery_claim_token",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  constraints: [
    {
      table: "external_messages",
      name: "external_messages_authorized_by_user_id_users_id_fk",
      type: "f",
      definition: "FOREIGN KEY (authorized_by_user_id) REFERENCES users(id) ON DELETE SET NULL",
    },
    {
      table: "external_messages",
      name: "external_messages_delivery_attempt_chk",
      type: "c",
      definition: "CHECK ((delivery_attempt >= 0))",
    },
    {
      table: "external_messages",
      name: "external_messages_delivery_attempt_not_null",
      type: "n",
      definition: "NOT NULL delivery_attempt",
    },
    {
      table: "external_messages",
      name: "external_messages_delivery_attempts_json_not_null",
      type: "n",
      definition: "NOT NULL delivery_attempts_json",
    },
  ],
};

const deskTurnsDelta: MigrationDelta = {
  tables: ["desk_turn_attempts", "desk_turns"],
  columns: [
    {
      table: "desk_turn_attempts",
      name: "attempt_no",
      type: "integer",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "cache_read_tokens",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "cache_write_tokens",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "cost_usd",
      type: "double precision",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "created_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "credential_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "error_code",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "input_tokens",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "latency_ms",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "message_ids_json",
      type: "jsonb",
      notNull: true,
      default: "'[]'::jsonb",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "model",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "output_tokens",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "status",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "stop_reason",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "tool_calls_json",
      type: "jsonb",
      notNull: true,
      default: "'[]'::jsonb",
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "turn_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turn_attempts",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "attempts",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "auto_reply_deadline_at",
      type: "timestamp with time zone",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "automation_generation",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "available_at",
      type: "timestamp with time zone",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "batch_key",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "binding_revision",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "bridge_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "claim_token",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "claimed_seq",
      type: "integer",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "conversation_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "created_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "destination_epoch",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "first_inbound_seq",
      type: "integer",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "last_error_code",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "last_inbound_seq",
      type: "integer",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "lease_until",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "max_wait_at",
      type: "timestamp with time zone",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "outcome_kind",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "sector_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "status",
      type: "text",
      notNull: true,
      default: "'pending'::text",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "updated_at",
      type: "timestamp with time zone",
      notNull: true,
      default: "now()",
      collation: null,
    },
    {
      table: "desk_turns",
      name: "wanted_seq",
      type: "integer",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "desk_turns",
      name: "workspace_id",
      type: "text",
      notNull: true,
      default: null,
      collation: null,
    },
    {
      table: "external_conversations",
      name: "automation_generation",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "external_conversations",
      name: "binding_revision",
      type: "integer",
      notNull: true,
      default: "1",
      collation: null,
    },
    {
      table: "external_conversations",
      name: "inbound_seq",
      type: "integer",
      notNull: true,
      default: "0",
      collation: null,
    },
    {
      table: "external_messages",
      name: "admission_status",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "external_messages",
      name: "inbound_seq",
      type: "integer",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  constraints: [
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_attempt_no_not_null",
      type: "n",
      definition: "NOT NULL attempt_no",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_cache_read_tokens_not_null",
      type: "n",
      definition: "NOT NULL cache_read_tokens",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_cache_write_tokens_not_null",
      type: "n",
      definition: "NOT NULL cache_write_tokens",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_cost_usd_not_null",
      type: "n",
      definition: "NOT NULL cost_usd",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_created_at_not_null",
      type: "n",
      definition: "NOT NULL created_at",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_id_not_null",
      type: "n",
      definition: "NOT NULL id",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_input_tokens_not_null",
      type: "n",
      definition: "NOT NULL input_tokens",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_latency_ms_not_null",
      type: "n",
      definition: "NOT NULL latency_ms",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_message_ids_json_not_null",
      type: "n",
      definition: "NOT NULL message_ids_json",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_metrics_chk",
      type: "c",
      definition:
        "CHECK (((attempt_no >= 1) AND (input_tokens >= 0) AND (output_tokens >= 0) AND (cache_read_tokens >= 0) AND (cache_write_tokens >= 0) AND (cost_usd >= (0)::double precision) AND (latency_ms >= 0)))",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_output_tokens_not_null",
      type: "n",
      definition: "NOT NULL output_tokens",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_pkey",
      type: "p",
      definition: "PRIMARY KEY (id)",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_status_chk",
      type: "c",
      definition:
        "CHECK ((status = ANY (ARRAY['ok'::text, 'fenced'::text, 'retryable_error'::text, 'fatal_error'::text, 'config_error'::text, 'canceled'::text])))",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_status_not_null",
      type: "n",
      definition: "NOT NULL status",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_tool_calls_json_not_null",
      type: "n",
      definition: "NOT NULL tool_calls_json",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_turn_attempt_uq",
      type: "u",
      definition: "UNIQUE (turn_id, attempt_no)",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_turn_id_not_null",
      type: "n",
      definition: "NOT NULL turn_id",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_turn_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, turn_id) REFERENCES desk_turns(workspace_id, id) ON DELETE CASCADE",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "desk_turns",
      name: "desk_turns_attempts_not_null",
      type: "n",
      definition: "NOT NULL attempts",
    },
    {
      table: "desk_turns",
      name: "desk_turns_auto_reply_deadline_at_not_null",
      type: "n",
      definition: "NOT NULL auto_reply_deadline_at",
    },
    {
      table: "desk_turns",
      name: "desk_turns_automation_generation_not_null",
      type: "n",
      definition: "NOT NULL automation_generation",
    },
    {
      table: "desk_turns",
      name: "desk_turns_available_at_not_null",
      type: "n",
      definition: "NOT NULL available_at",
    },
    {
      table: "desk_turns",
      name: "desk_turns_binding_revision_not_null",
      type: "n",
      definition: "NOT NULL binding_revision",
    },
    {
      table: "desk_turns",
      name: "desk_turns_bridge_id_not_null",
      type: "n",
      definition: "NOT NULL bridge_id",
    },
    {
      table: "desk_turns",
      name: "desk_turns_bridge_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, bridge_id) REFERENCES external_bridges(workspace_id, id) ON DELETE CASCADE",
    },
    {
      table: "desk_turns",
      name: "desk_turns_conversation_id_not_null",
      type: "n",
      definition: "NOT NULL conversation_id",
    },
    {
      table: "desk_turns",
      name: "desk_turns_conversation_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, conversation_id, bridge_id, destination_epoch) REFERENCES external_conversations(workspace_id, id, bridge_id, destination_epoch) ON DELETE CASCADE",
    },
    {
      table: "desk_turns",
      name: "desk_turns_created_at_not_null",
      type: "n",
      definition: "NOT NULL created_at",
    },
    {
      table: "desk_turns",
      name: "desk_turns_destination_epoch_not_null",
      type: "n",
      definition: "NOT NULL destination_epoch",
    },
    {
      table: "desk_turns",
      name: "desk_turns_first_inbound_seq_not_null",
      type: "n",
      definition: "NOT NULL first_inbound_seq",
    },
    {
      table: "desk_turns",
      name: "desk_turns_id_not_null",
      type: "n",
      definition: "NOT NULL id",
    },
    {
      table: "desk_turns",
      name: "desk_turns_last_inbound_seq_not_null",
      type: "n",
      definition: "NOT NULL last_inbound_seq",
    },
    {
      table: "desk_turns",
      name: "desk_turns_max_wait_at_not_null",
      type: "n",
      definition: "NOT NULL max_wait_at",
    },
    {
      table: "desk_turns",
      name: "desk_turns_pkey",
      type: "p",
      definition: "PRIMARY KEY (id)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_revisions_chk",
      type: "c",
      definition: "CHECK (((binding_revision >= 1) AND (automation_generation >= 1) AND (attempts >= 0)))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_running_lease_chk",
      type: "c",
      definition:
        "CHECK (((status <> 'running'::text) OR ((claim_token IS NOT NULL) AND (lease_until IS NOT NULL) AND (claimed_seq IS NOT NULL))))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_sector_tenant_fk",
      type: "f",
      definition:
        "FOREIGN KEY (workspace_id, sector_id) REFERENCES sectors(workspace_id, id) ON DELETE SET NULL (sector_id)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_seq_chk",
      type: "c",
      definition:
        "CHECK (((first_inbound_seq >= 1) AND (last_inbound_seq >= first_inbound_seq) AND (last_inbound_seq <= wanted_seq) AND (wanted_seq >= first_inbound_seq) AND ((claimed_seq IS NULL) OR ((claimed_seq >= first_inbound_seq) AND (claimed_seq <= wanted_seq)))))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_status_chk",
      type: "c",
      definition:
        "CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'waiting_provider'::text, 'waiting_config'::text, 'done'::text, 'escalated'::text, 'canceled'::text])))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_status_not_null",
      type: "n",
      definition: "NOT NULL status",
    },
    {
      table: "desk_turns",
      name: "desk_turns_updated_at_not_null",
      type: "n",
      definition: "NOT NULL updated_at",
    },
    {
      table: "desk_turns",
      name: "desk_turns_wanted_seq_not_null",
      type: "n",
      definition: "NOT NULL wanted_seq",
    },
    {
      table: "desk_turns",
      name: "desk_turns_workspace_id_id_uq",
      type: "u",
      definition: "UNIQUE (workspace_id, id)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_workspace_id_not_null",
      type: "n",
      definition: "NOT NULL workspace_id",
    },
    {
      table: "desk_turns",
      name: "desk_turns_workspace_id_workspaces_id_fk",
      type: "f",
      definition: "FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE",
    },
    {
      table: "external_conversations",
      name: "external_conversations_automation_generation_chk",
      type: "c",
      definition: "CHECK ((automation_generation >= 1))",
    },
    {
      table: "external_conversations",
      name: "external_conversations_automation_generation_not_null",
      type: "n",
      definition: "NOT NULL automation_generation",
    },
    {
      table: "external_conversations",
      name: "external_conversations_binding_revision_chk",
      type: "c",
      definition: "CHECK ((binding_revision >= 1))",
    },
    {
      table: "external_conversations",
      name: "external_conversations_binding_revision_not_null",
      type: "n",
      definition: "NOT NULL binding_revision",
    },
    {
      table: "external_conversations",
      name: "external_conversations_inbound_seq_chk",
      type: "c",
      definition: "CHECK ((inbound_seq >= 0))",
    },
    {
      table: "external_conversations",
      name: "external_conversations_inbound_seq_not_null",
      type: "n",
      definition: "NOT NULL inbound_seq",
    },
    {
      table: "external_messages",
      name: "external_messages_admission_status_chk",
      type: "c",
      definition:
        "CHECK (((admission_status IS NULL) OR (admission_status = ANY (ARRAY['pending'::text, 'eligible'::text, 'manual'::text, 'unauthenticated'::text, 'blocked'::text, 'rate_limited'::text, 'ignored'::text]))))",
    },
    {
      table: "external_messages",
      name: "external_messages_eligible_seq_chk",
      type: "c",
      definition:
        "CHECK (((admission_status IS NULL) OR (admission_status <> 'eligible'::text) OR (inbound_seq IS NOT NULL)))",
    },
    {
      table: "external_messages",
      name: "external_messages_inbound_seq_chk",
      type: "c",
      definition: "CHECK (((inbound_seq IS NULL) OR (inbound_seq >= 1)))",
    },
  ],
  indexes: [
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_pkey",
      definition: "CREATE UNIQUE INDEX desk_turn_attempts_pkey ON public.desk_turn_attempts USING btree (id)",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_turn_attempt_uq",
      definition:
        "CREATE UNIQUE INDEX desk_turn_attempts_turn_attempt_uq ON public.desk_turn_attempts USING btree (turn_id, attempt_no)",
    },
    {
      table: "desk_turn_attempts",
      name: "desk_turn_attempts_turn_created_idx",
      definition:
        "CREATE INDEX desk_turn_attempts_turn_created_idx ON public.desk_turn_attempts USING btree (workspace_id, turn_id, created_at)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_active_conv_uq",
      definition:
        "CREATE UNIQUE INDEX desk_turns_active_conv_uq ON public.desk_turns USING btree (conversation_id) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text, 'waiting_provider'::text, 'waiting_config'::text]))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_bridge_status_idx",
      definition:
        "CREATE INDEX desk_turns_bridge_status_idx ON public.desk_turns USING btree (workspace_id, bridge_id, status)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_claim_due_idx",
      definition:
        "CREATE INDEX desk_turns_claim_due_idx ON public.desk_turns USING btree (status, available_at, lease_until) WHERE (status = ANY (ARRAY['pending'::text, 'running'::text, 'waiting_provider'::text]))",
    },
    {
      table: "desk_turns",
      name: "desk_turns_pkey",
      definition: "CREATE UNIQUE INDEX desk_turns_pkey ON public.desk_turns USING btree (id)",
    },
    {
      table: "desk_turns",
      name: "desk_turns_workspace_id_id_uq",
      definition:
        "CREATE UNIQUE INDEX desk_turns_workspace_id_id_uq ON public.desk_turns USING btree (workspace_id, id)",
    },
    {
      table: "external_messages",
      name: "external_messages_conv_inbound_seq_uq",
      definition:
        "CREATE UNIQUE INDEX external_messages_conv_inbound_seq_uq ON public.external_messages USING btree (conversation_id, inbound_seq) WHERE (inbound_seq IS NOT NULL)",
    },
  ],
};

const additions: MigrationDelta[] = [
  basesRelations,
  wikiAnnotations,
  identityFirstAttempt,
  messageEffects,
  confinedLessons,
  debatesP1,
  secureBrowserP1,
  issueDelegates,
  connectorsP1,
  routineVersions,
  conversation,
  {},
  secureRunnerP1,
  calendarAgents,
  mcpTokenScopes,
  memoryBitemporalAndArchives,
  atendimentoBridges,
  durableHardening,
  postBotsCore,
  principalSectorsCore,
  singletonPrincipalCutover,
  hotPollingPartialIndexes,
  humanProjectManagement,
  wikiNotionMeta,
  ledgerCountersAndRunsHasUsageLines,
  searchTitleTrgmGistIdx,
  wikiOfficialVersionPinning,
  uploadSessionsIssueId,
  cloudPauseAt,
  agentRepositoriesNullable,
  pluginsSystem,
  deskOpenAudience,
  deskDeliveryOwnership,
  deskTurnsDelta,
  deskChannelTruth,
  deskCredentialHealth,
  deskIntents,
  deskFacts,
  untrustedProvenanceAndArtifacts,
  aiExecutionAccountsAndInference,
  browserProfilesAndSessions,
  deskContactsAndIdentities,
];

const sections = [
  "extensions",
  "tables",
  "columns",
  "constraints",
  "indexes",
  "sequences",
  "triggers",
  "functions",
] as const;

const key = (x: unknown) => JSON.stringify(x);
const named = (x: unknown) => x as { table?: string; name?: string };
const sameObject = (a: unknown, b: unknown) =>
  named(a).name !== undefined && named(a).table === named(b).table && named(a).name === named(b).name;
const sorted = <T>(xs: readonly T[]) =>
  [...xs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

async function expectFixture(query: CatalogQuery, added: readonly MigrationDelta[] = []) {
  const actual = await readCatalog(query);
  for (const section of sections) {
    let want: unknown[] = [...fixture[section]];
    for (const delta of added) {
      for (const gone of delta.removed?.[section] ?? [])
        want = want.filter((w) => (typeof gone === "string" ? w !== gone : !sameObject(w, gone)));
      for (const item of (delta[section] ?? []) as unknown[])
        want = [...want.filter((w) => !sameObject(w, item)), item];
    }
    const got: unknown[] = actual[section];
    expect({ [section]: added.length ? sorted(got) : got }).toEqual({
      [section]: added.length ? sorted(want) : want,
    });
  }
}

async function initialOnly(pg: PGlite) {
  const text = await Bun.file(join(MIGRATIONS_DIR, "0000_init.sql")).text();
  for (const statement of text.split("--> statement-breakpoint"))
    if (statement.trim()) await pg.exec(statement);
}

describe("the migrations", () => {
  test("the initial one alone builds the historical catalog on PGlite", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      await initialOnly(pg);
      await expectFixture(async (text) => (await pg.query<Record<string, unknown>>(text)).rows);
    } finally {
      await pg.close();
    }
  });

  test("the whole chain builds the historical catalog plus each migration's additions on PGlite", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
      await expectFixture(async (text) => (await pg.query<Record<string, unknown>>(text)).rows, additions);
    } finally {
      await pg.close();
    }
  });

  test("every migration in the journal has its additions listed", async () => {
    const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
    expect(journal.entries.length).toBe(1 + additions.length);
  });

  test("every migration snapshot is compacted to a single line", () => {
    const metaDir = join(MIGRATIONS_DIR, "meta");
    const snapshots = readdirSync(metaDir).filter(isSnapshotFile).sort();
    expect(snapshots.length).toBeGreaterThan(0);
    const expanded = snapshots.filter((name) => {
      const raw = readFileSync(join(metaDir, name), "utf8");
      return raw !== compactSnapshotText(raw);
    });
    expect(
      expanded,
      "Run `bun run --cwd packages/engine db:compact-snapshots` to compact expanded snapshots.",
    ).toEqual([]);
  });

  test("compactSnapshots minifies expanded snapshots and leaves _journal.json alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "vanr-snapshots-"));
    try {
      const snap = join(dir, "0000_snapshot.json");
      const journal = join(dir, "_journal.json");
      const journalRaw = '{\n  "entries": []\n}\n';
      writeFileSync(snap, '{\n  "version": "7",\n  "tables": {}\n}\n', "utf8");
      writeFileSync(journal, journalRaw, "utf8");

      expect(compactSnapshots(dir)).toEqual(["0000_snapshot.json"]);
      expect(readFileSync(snap, "utf8")).toBe('{"version":"7","tables":{}}\n');
      expect(readFileSync(journal, "utf8")).toBe(journalRaw);
      expect(compactSnapshots(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("0005 confines the old feedback lessons of a private channel or a DM, and only those, and drops people from private debates' search readers, once", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const backfill = tags.find((t) => t.startsWith("0005_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(backfill))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into channels (id, workspace_id, name, visibility) values
          ('ch_open', 'w', 'open', 'public'), ('ch_secret', 'w', 'secret', 'private');
        insert into channels (id, workspace_id, name, kind, dm_key) values ('ch_dm', 'w', 'dm', 'dm', 'a|b');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance)
          values ('ag', 'w', 'Lia', 'lia', 'm', 'u', '{}');
        insert into messages (id, workspace_id, channel_id, author_kind, author_id, body) values
          ('m_open', 'w', 'ch_open', 'person', 'u', 'x'), ('m_secret', 'w', 'ch_secret', 'person', 'u', 'x'),
          ('m_dm', 'w', 'ch_dm', 'person', 'u', 'x');
        insert into memories (id, workspace_id, agent_id, text, source, origin_message_id) values
          ('l_open', 'w', 'ag', 'a', 'feedback', 'm_open'), ('l_secret', 'w', 'ag', 'b', 'feedback', 'm_secret'),
          ('l_dm', 'w', 'ag', 'c', 'feedback', 'm_dm'), ('l_gone', 'w', 'ag', 'd', 'feedback', 'm_deleted'),
          ('n_secret', 'w', 'ag', 'e', 'conversation', 'm_secret');
        insert into search_chunks (workspace_id, source_kind, source_id, ordinal, title, title_fold, text, tsv, url,
          scope_kind, channel_id, principals, created_at, updated_at, text_hash) values
          ('w', 'debate', 'deb', 0, 't', 't', 'x', ''::tsvector, '/d', 'channel', 'ch_secret',
            '{user:u1,agent:ag,user:u2}', now(), now(), 'h'),
          ('w', 'file', 'f', 0, 't', 't', 'x', ''::tsvector, '/f', 'private', null, '{user:u1}', now(), now(), 'h');
      `);
      await run(backfill);
      const confined = async () =>
        (
          await pg.query<{ id: string; channel_id: string | null }>(
            "select id, channel_id from memories order by id",
          )
        ).rows;
      const want = [
        { id: "l_dm", channel_id: "ch_dm" },
        { id: "l_gone", channel_id: null },
        { id: "l_open", channel_id: null },
        { id: "l_secret", channel_id: "ch_secret" },
        { id: "n_secret", channel_id: null },
      ];
      expect(await confined()).toEqual(want);
      const readers = async () =>
        (
          await pg.query<{ source_kind: string; principals: string[] }>(
            "select source_kind, principals from search_chunks order by source_kind",
          )
        ).rows;
      const readersWant = [
        { source_kind: "debate", principals: ["agent:ag"] },
        { source_kind: "file", principals: ["user:u1"] },
      ];
      expect(await readers()).toEqual(readersWant);
      const text = await Bun.file(join(MIGRATIONS_DIR, `${backfill}.sql`)).text();
      for (const update of text.split("--> statement-breakpoint").filter((st) => st.includes("UPDATE")))
        await pg.exec(update);
      expect(await confined()).toEqual(want);
      expect(await readers()).toEqual(readersWant);
    } finally {
      await pg.close();
    }
  });

  test("0015 gives pre-existing mcp_tokens rows the legacy default scopes without widening", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const target = tags.find((t) => t.startsWith("0015_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into mcp_tokens (id, workspace_id, user_id, name, token_hash, hint, expires_at)
          values ('mcpt_old', 'w', 'u1', 'Legacy token', 'hash_old', '1234', now() + interval '30 days');
      `);
      await run(target);
      const rows = (
        await pg.query<{ id: string; scopes: string[] }>(
          "select id, scopes from mcp_tokens where id = 'mcpt_old'",
        )
      ).rows;
      expect(rows).toEqual([{ id: "mcpt_old", scopes: ["chat", "wiki", "issues"] }]);
    } finally {
      await pg.close();
    }
  });

  test("0016 preserves pre-existing memories and memory_reviews, enforces checked reasons, and allows legacy inserts", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const target = tags.find((t) => t.startsWith("0016_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance)
          values ('ag', 'w', 'Lia', 'lia', 'm', 'u1', '{}');
        insert into memories (id, workspace_id, agent_id, scope, path, text)
          values ('mem_old', 'w', 'ag', 'agent', 'notes/a.md', 'Legacy memory');
        insert into memory_versions (id, workspace_id, memory_id, seq, op, text, path, archived, sha256, author_kind)
          values ('mv_old', 'w', 'mem_old', 1, 'create', 'Legacy memory', 'notes/a.md', false, 'sha_old', 'person');
        insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool)
          values ('mrv_old', 'w', 'ag', 'agent', 'create', 'Legacy candidate', '{}', 'remember');
      `);
      await run(target);
      const memRows = (
        await pg.query<{
          id: string;
          valid_from: Date | null;
          valid_until: Date | null;
          superseded_by: string | null;
          confidence: number;
        }>("select id, valid_from, valid_until, superseded_by, confidence from memories where id = 'mem_old'")
      ).rows;
      expect(memRows).toEqual([
        { id: "mem_old", valid_from: null, valid_until: null, superseded_by: null, confidence: 1 },
      ]);
      const verRows = (
        await pg.query<{
          id: string;
          valid_from: Date | null;
          valid_until: Date | null;
        }>("select id, valid_from, valid_until from memory_versions where id = 'mv_old'")
      ).rows;
      expect(verRows).toEqual([{ id: "mv_old", valid_from: null, valid_until: null }]);
      const revRows = (
        await pg.query<{
          id: string;
          reason: string;
          conflicting_memory_id: string | null;
          conflicting_base_sha256: string | null;
        }>(
          "select id, reason, conflicting_memory_id, conflicting_base_sha256 from memory_reviews where id = 'mrv_old'",
        )
      ).rows;
      expect(revRows).toEqual([
        {
          id: "mrv_old",
          reason: "untrusted_source",
          conflicting_memory_id: null,
          conflicting_base_sha256: null,
        },
      ]);
      await pg.exec(`
        insert into memories (id, workspace_id, agent_id, scope, path, text)
          values ('mem_rolling', 'w', 'ag', 'agent', 'notes/b.md', 'Old binary write');
        insert into memory_versions (id, workspace_id, memory_id, seq, op, text, path, archived, sha256, author_kind)
          values ('mv_rolling', 'w', 'mem_rolling', 1, 'create', 'Old binary write', 'notes/b.md', false, 'sha_roll', 'person');
        insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool)
          values ('mrv_rolling', 'w', 'ag', 'agent', 'create', 'Old binary review', '{}', 'remember');
      `);
      await pg.exec(`
        insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
          values ('mem_canceled', 'w', 'ag', 'agent', 'Canceled future', true, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
      `);
      let rejected = false;
      try {
        await pg.exec(`
          insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool, reason)
            values ('mrv_bad', 'w', 'ag', 'agent', 'create', 'Bad', '{}', 'remember', 'unknown_reason');
        `);
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
      for (const badSql of [
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_win', 'w', 'ag', 'agent', 'Bad window', false, '2026-06-01T00:00:00Z', '2026-05-01T00:00:00Z')`,
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_arch_inv', 'w', 'ag', 'agent', 'Bad arch inv', true, '2026-06-01T00:00:00Z', '2026-05-01T00:00:00Z')`,
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_empty', 'w', 'ag', 'agent', 'Bad active empty', false, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')`,
      ]) {
        let windowRejected = false;
        try {
          await pg.exec(badSql);
        } catch {
          windowRejected = true;
        }
        expect(windowRejected).toBe(true);
      }
    } finally {
      await pg.close();
    }
  });

  test("0017 enforces Atendimento composite tenant FKs, platform/provider pairing, internal note check, and partial idempotency", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0017_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1','W1'), ('w2','W2');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1','w1','Lia','lia','m','u1','{}'), ('ag2','w2','Max','max','m','u2','{}');
        insert into mail_connections (id, workspace_id, provider, via, address, label) values
          ('mc1','w1','imap','imap','a@w1.test','W1'), ('mc2','w2','imap','imap','a@w2.test','W2');`);
      await run(target);
      await pg.exec(`
        insert into external_bridges (id,workspace_id,platform,provider,label,mail_connection_id,base_url,account_ref,sealed_secrets,webhook_secret_hash,agent_id) values
          ('eb_1','w1','whatsapp','whatsapp_cloud','Support','mc1','https://graph.example','pn_1','s','h1','ag1'),
          ('eb_2','w1','whatsapp','uazapi','Other',null,'https://uaz.example',null,'s','h2',null);
        insert into external_conversations (id,workspace_id,bridge_id,platform,destination_epoch,external_key,contact_handle,assigned_agent_id) values
          ('ec_1','w1','eb_1','whatsapp',1,'chat:5511999999999','5511999999999','ag1'),
          ('ec_2','w1','eb_1','whatsapp',2,'chat:5511999999999','5511999999999','ag1');
        insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,external_message_id,delivery_status) values
          ('em_1','w1','ec_1','eb_1',1,'inbound','contact','hi','wamid.1','received'),
          ('em_2','w1','ec_2','eb_1',2,'inbound','contact','e2','wamid.1','received'),
          ('em_n1','w1','ec_1','eb_1',1,'internal_note','person','n1',null,'internal'),
          ('em_n2','w1','ec_1','eb_1',1,'internal_note','person','n2',null,'internal');`);
      expect(
        (
          await pg.query(
            "select auto_reply_enabled, enabled, destination_epoch from external_bridges where id='eb_1'",
          )
        ).rows[0],
      ).toEqual({ auto_reply_enabled: false, enabled: true, destination_epoch: 1 });
      for (const sql of [
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash) values ('b1','w1','whatsapp','email_imap','B','s','h')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash) values ('b2','w1','whatsapp','unknown_provider','B','s','h')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash,agent_id) values ('b3','w1','whatsapp','uazapi','B','s','h','ag2')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,mail_connection_id,sealed_secrets,webhook_secret_hash) values ('b4','w1','email','email_imap','BadMail','mc2','s','h')`,
        `insert into external_conversations (id,workspace_id,bridge_id,platform,destination_epoch,external_key,contact_handle) values ('c2','w2','eb_1','whatsapp',1,'k','h')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,external_message_id,delivery_status) values ('m3','w1','ec_1','eb_1',1,'inbound','contact','d','wamid.1','received')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m4','w1','ec_1','eb_1',1,'internal_note','person','x','pending')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m5','w1','ec_1','eb_2',1,'inbound','contact','wrong-bridge','received')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m6','w1','ec_1','eb_1',2,'inbound','contact','wrong-epoch','received')`,
      ]) {
        await expect(pg.exec(sql)).rejects.toThrow();
      }
      await pg.exec(`delete from mail_connections where id = 'mc1'`);
      expect(
        (await pg.query("select workspace_id, mail_connection_id from external_bridges where id = 'eb_1'"))
          .rows[0],
      ).toEqual({ workspace_id: "w1", mail_connection_id: null });
      await pg.exec(`delete from workspaces where id = 'w1'`);
      expect((await pg.query("select id from external_bridges where id = 'eb_1'")).rows).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  test("0018 upgrades 0017 cleanly, preserves pre-existing rows as NULL, and accepts rolling-upgrade inserts", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0018_")) ?? "";
      expect(target).toStartWith("0018_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}');
        insert into debates (id, workspace_id, title, goal, created_by) values
          ('deb_legacy', 'w1', 'Legacy debate', 'Keep local owner', '{"type":"person","id":"u1"}');
        insert into runs (id, workspace_id, agent_id, status, model) values
          ('run_legacy', 'w1', 'ag1', 'done', 'm');
        insert into routines (id, workspace_id, name, prompt, agent_id, target, trigger, created_by) values
          ('rtn_1', 'w1', 'Daily', 'Check status', 'ag1', '{"kind":"file"}', '{"kind":"webhook"}', 'u1');
        insert into routine_executions (id, routine_id, at, status) values
          ('rrun_legacy', 'rtn_1', now(), 'running');
      `);
      await run(target);
      expect(
        (await pg.query("select id, durable_start_intent_at from debates where id = 'deb_legacy'")).rows,
      ).toEqual([{ id: "deb_legacy", durable_start_intent_at: null }]);
      expect(
        (await pg.query("select id, final_message_id, would_do from runs where id = 'run_legacy'")).rows,
      ).toEqual([{ id: "run_legacy", final_message_id: null, would_do: null }]);
      expect(
        (await pg.query("select id, durable_handoff_at from routine_executions where id = 'rrun_legacy'"))
          .rows,
      ).toEqual([{ id: "rrun_legacy", durable_handoff_at: null }]);
      await pg.exec(`
        insert into debates (id, workspace_id, title, goal, created_by) values
          ('deb_rolling', 'w1', 'Rolling debate', 'Goal', '{"type":"person","id":"u1"}');
        insert into runs (id, workspace_id, agent_id, status, model) values
          ('run_rolling', 'w1', 'ag1', 'running', 'm');
        insert into routine_executions (id, routine_id, at, status) values
          ('rrun_rolling', 'rtn_1', now(), 'pending');
      `);
      await pg.exec(`
        insert into debates (id, workspace_id, title, goal, created_by, durable_start_intent_at) values
          ('deb_durable', 'w1', 'Durable debate', 'Goal', '{"type":"person","id":"u1"}', now());
        insert into runs (id, workspace_id, agent_id, status, model, final_message_id, would_do) values
          ('run_durable', 'w1', 'ag1', 'done', 'm', 'msg_1', '[{"tool":"create_issue","title":"Open","effect":"K1","decision":"allow"}]');
        insert into routine_executions (id, routine_id, at, status, durable_handoff_at) values
          ('rrun_handoff', 'rtn_1', now(), 'running', now());
      `);
      expect(
        (await pg.query("select final_message_id, would_do from runs where id = 'run_durable'")).rows,
      ).toEqual([
        {
          final_message_id: "msg_1",
          would_do: [{ tool: "create_issue", title: "Open", effect: "K1", decision: "allow" }],
        },
      ]);
    } finally {
      await pg.close();
    }
  });

  test("0019 adds sectors and processes additively, keeps tenants and sectors apart, and keeps history on delete", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0019_")) ?? "";
      expect(target).toStartWith("0019_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}'), ('ag2', 'w1', 'Max', 'max', 'm', 'u1', '{}'),
          ('agx', 'w2', 'Rui', 'rui', 'm', 'u2', '{}');
        insert into memories (id, workspace_id, agent_id, scope, path, text) values
          ('mem_old', 'w1', 'ag1', 'agent', 'notes.md', 'x'), ('mem_old2', 'w1', 'ag1', 'agent', 'more.md', 'y');
        insert into memories (id, workspace_id, scope, path, text) values ('mem_ws', 'w1', 'workspace', 'w.md', 'w');
        -- Before 0019 nothing kept a successor in its store: this legacy link must survive the upgrade.
        update memories set archived = true, superseded_by = 'mem_ws' where id = 'mem_old';
        insert into knowledge_pages (id, workspace_id, slug, title, updated_by) values
          ('pg_old', 'w1', 'old', 'Old', '{"type":"person","id":"u1"}');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash) values
          ('eb_old', 'w1', 'whatsapp', 'uazapi', 'Old', 's', 'h');`);
      await run(target);
      expect((await pg.query("select is_primary from agents where id = 'ag1'")).rows).toEqual([
        { is_primary: false },
      ]);
      expect(
        (await pg.query("select doc_kind, doc_status, sector_id from knowledge_pages where id = 'pg_old'"))
          .rows,
      ).toEqual([{ doc_kind: "doc", doc_status: "draft", sector_id: null }]);
      expect(
        (
          await pg.query(
            "select sector_id, intake_process_id, desk_config_json from external_bridges where id = 'eb_old'",
          )
        ).rows,
      ).toEqual([{ sector_id: null, intake_process_id: null, desk_config_json: {} }]);
      expect((await pg.query("select superseded_by from memories where id = 'mem_old'")).rows).toEqual([
        { superseded_by: "mem_ws" },
      ]);
      await pg.exec("update memories set superseded_by = 'mem_old2' where id = 'mem_old'");
      await pg.exec(`
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_a', 'w1', 'Sales', 'sales'), ('sec_b', 'w1', 'Finance', 'finance'), ('sec_c', 'w1', 'Desk', 'desk'),
          ('sec_x', 'w2', 'Other', 'other');
        insert into processes (id, workspace_id, sector_id, name) values
          ('proc_a1', 'w1', 'sec_a', 'Quote'), ('proc_a2', 'w1', 'sec_a', 'Follow-up'),
          ('proc_b1', 'w1', 'sec_b', 'Invoice'), ('proc_c1', 'w1', 'sec_c', 'Intake'),
          ('proc_c2', 'w1', 'sec_c', 'Triage'), ('proc_x1', 'w2', 'sec_x', 'Elsewhere');
        insert into process_versions (id, workspace_id, process_id, n, spec_json, spec_hash, author) values
          ('pv_a1', 'w1', 'proc_a1', 1, '{}', 'h', '{"type":"person","id":"u1"}'),
          ('pv_b1', 'w1', 'proc_b1', 1, '{}', 'h', '{"type":"person","id":"u1"}');
        insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger) values
          ('pr_a', 'w1', 'sec_a', 'proc_a1', 1, 'manual'), ('pr_b', 'w1', 'sec_b', 'proc_b1', 1, 'manual');
        insert into runs (id, workspace_id, agent_id, model) values ('run_x', 'w2', 'agx', 'm');
        insert into runs (id, workspace_id, agent_id, model, sector_id, process_run_id) values
          ('run_a', 'w1', 'ag1', 'm', 'sec_a', 'pr_a'), ('run_b', 'w1', 'ag2', 'm', 'sec_b', 'pr_b');
        insert into decision_items (id, workspace_id, kind, title) values ('di_x', 'w2', 'process_ask', 'Elsewhere');
        insert into decision_items (id, workspace_id, kind, title, dedupe_key) values ('di_k1', 'w1', 'process_ask', 'K', 'k');
        insert into decision_items (id, workspace_id, sector_id, process_run_id, kind, title) values
          ('di_a', 'w1', 'sec_a', 'pr_a', 'process_ask', 'Discount?'), ('di_b', 'w1', 'sec_b', 'pr_b', 'process_ask', 'Refund?');
        insert into usage_lines (id, workspace_id, sector_id, source, model, at) values ('ul_a', 'w1', 'sec_a', 'message', 'm', now());
        insert into gate_decisions (id, workspace_id, sector_id, agent_id, tool, effect, decision) values
          ('gd_a', 'w1', 'sec_a', 'ag1', 't', 'K0', 'allow');
        insert into process_run_steps (id, workspace_id, run_id, step_id, kind, agent_run_id, decision_item_id) values
          ('st_a', 'w1', 'pr_a', 's1', 'agent_task', 'run_a', 'di_a');
        update agents set is_primary = true where id = 'ag1';
        update external_bridges set sector_id = 'sec_c', intake_process_id = 'proc_c1' where id = 'eb_old';
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, sector_id, intake_process_id) values
          ('eb_2', 'w1', 'whatsapp', 'uazapi', 'Two', 's', 'h2', 'sec_c', 'proc_c2');
        insert into memories (id, workspace_id, scope, sector_id, process_id, path, text) values
          ('mem_s', 'w1', 'sector', 'sec_a', null, 'rules.md', 'sector rule'),
          ('mem_sb', 'w1', 'sector', 'sec_b', null, 'rules.md', 'other sector rule'),
          ('mem_p1', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'a1'),
          ('mem_p2', 'w1', 'process', 'sec_a', 'proc_a2', 'precedent.md', 'a2');
        insert into memories (id, workspace_id, scope, sector_id, process_id, path, text, archived) values
          ('mem_p1_old', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'old', true),
          ('mem_s_old', 'w1', 'sector', 'sec_a', null, 'rules.md', 'old rule', true);
        insert into memories (id, workspace_id, scope, path, text) values ('mem_x', 'w2', 'workspace', 'x.md', 'x');
        update memories set superseded_by = 'mem_p1' where id = 'mem_p1_old';
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_e', 'w1', 'Events', 'events'), ('sec_p', 'w1', 'Policies', 'policies');
        insert into knowledge_pages (id, workspace_id, slug, title, updated_by, doc_kind, doc_status, sector_id) values
          ('pg_policy', 'w1', 'discounts', 'Discounts', '{"type":"person","id":"u1"}', 'policy', 'official', 'sec_p');
        insert into domain_events (id, workspace_id, sector_id, type) values ('evt_1', 'w1', 'sec_e', 'base.row_updated');
        insert into sectors (id, workspace_id, name, slug) values ('sec_r', 'w1', 'Ran', 'ran');
        insert into processes (id, workspace_id, sector_id, name) values ('proc_r1', 'w1', 'sec_r', 'Done');
        insert into process_versions (id, workspace_id, process_id, n, spec_json, spec_hash, author) values
          ('pv_r1', 'w1', 'proc_r1', 1, '{}', 'h', '{"type":"person","id":"u1"}');
        insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger, status) values
          ('pr_r', 'w1', 'sec_r', 'proc_r1', 1, 'manual', 'succeeded');
        insert into process_run_steps (id, workspace_id, run_id, step_id, kind, status) values
          ('st_r', 'w1', 'pr_r', 's1', 'deterministic_code', 'succeeded');`);
      for (const [constraint, statement] of [
        ["agents_primary_uq", "update agents set is_primary = true where id = 'ag2'"],
        [
          "memories_process_path_uq",
          "insert into memories (id, workspace_id, scope, sector_id, process_id, path, text) values ('m1', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'dup')",
        ],
        [
          "memories_sector_path_uq",
          "insert into memories (id, workspace_id, scope, sector_id, path, text) values ('m2', 'w1', 'sector', 'sec_a', 'rules.md', 'dup')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, scope, sector_id, text) values ('m3', 'w1', 'process', 'sec_a', 'no process')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, agent_id, scope, sector_id, text) values ('m4', 'w1', 'ag1', 'agent', 'sec_a', 'agent in a sector')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, agent_id, scope, sector_id, text) values ('m5', 'w1', 'ag1', 'sector', 'sec_a', 'sector with an agent')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, scope, text) values ('m6', 'w1', 'nowhere', 'unknown scope')",
        ],
        [
          "memories_process_sector_fk",
          "insert into memories (id, workspace_id, scope, sector_id, process_id, text) values ('m7', 'w1', 'process', 'sec_b', 'proc_a1', 'wrong sector')",
        ],
        [
          "memories_sector_tenant_fk",
          "insert into memories (id, workspace_id, scope, sector_id, text) values ('m8', 'w1', 'sector', 'sec_x', 'other workspace')",
        ],
        [
          "memories_superseded_sector_scope_fk",
          "update memories set superseded_by = 'mem_ws' where id = 'mem_p1_old'",
        ],
        [
          "memories_superseded_sector_scope_fk",
          "update memories set superseded_by = 'mem_p1' where id = 'mem_s_old'",
        ],
        [
          "memories_superseded_sector_scope_fk",
          "update memories set superseded_by = 'mem_sb' where id = 'mem_s_old'",
        ],
        [
          "memories_superseded_sector_scope_fk",
          "update memories set superseded_by = 'mem_x' where id = 'mem_s_old'",
        ],
        [
          "memories_superseded_process_fk",
          "update memories set superseded_by = 'mem_p2' where id = 'mem_p1_old'",
        ],
        [
          "external_bridges_intake_process_fk",
          "update external_bridges set intake_process_id = 'proc_b1' where id = 'eb_2'",
        ],
        [
          "external_bridges_intake_process_tenant_fk",
          "update external_bridges set sector_id = null, intake_process_id = 'proc_x1' where id = 'eb_2'",
        ],
        [
          "external_bridges_sector_tenant_fk",
          "update external_bridges set sector_id = 'sec_x' where id = 'eb_2'",
        ],
        [
          "process_runs_version_fk",
          "insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger) values ('pr1', 'w1', 'sec_a', 'proc_a2', 1, 'manual')",
        ],
        [
          "process_run_steps_agent_run_tenant_fk",
          "insert into process_run_steps (id, workspace_id, run_id, step_id, kind, agent_run_id) values ('st1', 'w1', 'pr_a', 's2', 'agent_task', 'run_x')",
        ],
        [
          "process_run_steps_agent_run_tenant_fk",
          "insert into process_run_steps (id, workspace_id, run_id, step_id, kind, agent_run_id) values ('st3', 'w1', 'pr_a', 's4', 'agent_task', 'run_b')",
        ],
        [
          "process_run_steps_decision_tenant_fk",
          "insert into process_run_steps (id, workspace_id, run_id, step_id, kind, decision_item_id) values ('st2', 'w1', 'pr_a', 's3', 'wait_decision', 'di_x')",
        ],
        [
          "process_run_steps_decision_tenant_fk",
          "insert into process_run_steps (id, workspace_id, run_id, step_id, kind, decision_item_id) values ('st4', 'w1', 'pr_a', 's5', 'wait_decision', 'di_b')",
        ],
        [
          "decision_items_dedupe_uq",
          "insert into decision_items (id, workspace_id, kind, title, dedupe_key) values ('di_k2', 'w1', 'process_ask', 'K', 'k')",
        ],
        [
          "runs_process_run_sector_fk",
          "insert into runs (id, workspace_id, agent_id, model, sector_id, process_run_id) values ('r1', 'w1', 'ag2', 'm', 'sec_a', 'pr_b')",
        ],
        [
          "runs_process_run_sector_chk",
          "insert into runs (id, workspace_id, agent_id, model, process_run_id) values ('r2', 'w1', 'ag2', 'm', 'pr_b')",
        ],
        [
          "decision_items_process_run_sector_fk",
          "insert into decision_items (id, workspace_id, sector_id, process_run_id, kind, title) values ('d1', 'w1', 'sec_a', 'pr_b', 'process_ask', 'T')",
        ],
        [
          "decision_items_process_run_sector_chk",
          "insert into decision_items (id, workspace_id, process_run_id, kind, title) values ('d2', 'w1', 'pr_b', 'process_ask', 'T')",
        ],
        [
          "decision_items_approval_chk",
          "insert into decision_items (id, workspace_id, kind, title) values ('d3', 'w1', 'action_approval', 'Send')",
        ],
        [
          "usage_lines_sector_tenant_fk",
          "insert into usage_lines (id, workspace_id, sector_id, source, model, at) values ('ul1', 'w1', 'sec_x', 'message', 'm', now())",
        ],
        [
          "gate_decisions_sector_tenant_fk",
          "insert into gate_decisions (id, workspace_id, sector_id, agent_id, tool, effect, decision) values ('gd1', 'w1', 'sec_x', 'ag1', 't', 'K0', 'allow')",
        ],
        ["memories_process_sector_fk", "delete from processes where id = 'proc_a2'"],
        ["knowledge_pages_sector_tenant_fk", "delete from sectors where id = 'sec_p'"],
        ["domain_events_sector_tenant_fk", "delete from sectors where id = 'sec_e'"],
        ["process_runs_process_sector_fk", "delete from sectors where id = 'sec_r'"],
        ["process_runs_process_sector_fk", "delete from processes where id = 'proc_r1'"],
      ] as const) {
        await expect(pg.exec(statement)).rejects.toMatchObject({ constraint });
      }
      await expect(pg.exec("delete from sectors where id = 'sec_a'")).rejects.toThrow();
      expect(
        (await pg.query("select count(*)::int as n from memories where sector_id = 'sec_a'")).rows,
      ).toEqual([{ n: 5 }]);
      await pg.exec("update decision_items set status = 'resolved' where id = 'di_k1'");
      await pg.exec(
        "insert into decision_items (id, workspace_id, kind, title, dedupe_key) values ('di_k2', 'w1', 'process_ask', 'K', 'k')",
      );
      await expect(
        pg.exec(
          "insert into decision_items (id, workspace_id, kind, title, dedupe_key) values ('di_k3', 'w1', 'process_ask', 'K', 'k')",
        ),
      ).rejects.toMatchObject({ constraint: "decision_items_dedupe_uq" });
      await pg.exec("delete from decision_items where id = 'di_a'");
      await pg.exec("delete from runs where id = 'run_a'");
      expect(
        (
          await pg.query(
            "select workspace_id, run_id, agent_run_id, decision_item_id from process_run_steps where id = 'st_a'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", run_id: "pr_a", agent_run_id: null, decision_item_id: null }]);
      await pg.exec("update agents set archived_at = now() where id = 'ag1'");
      await expect(pg.exec("update agents set is_primary = true where id = 'ag2'")).rejects.toMatchObject({
        constraint: "agents_primary_uq",
      });
      await pg.exec("update agents set is_primary = false where id = 'ag1'");
      await pg.exec("update agents set is_primary = true where id = 'ag2'");
      await pg.exec("delete from processes where id = 'proc_c2'");
      expect(
        (
          await pg.query(
            "select workspace_id, sector_id, intake_process_id from external_bridges where id = 'eb_2'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", sector_id: "sec_c", intake_process_id: null }]);
      await pg.exec("delete from sectors where id = 'sec_c'");
      expect(
        (
          await pg.query(
            "select id, workspace_id, sector_id, intake_process_id from external_bridges where workspace_id = 'w1' order by id",
          )
        ).rows,
      ).toEqual([
        { id: "eb_2", workspace_id: "w1", sector_id: null, intake_process_id: null },
        { id: "eb_old", workspace_id: "w1", sector_id: null, intake_process_id: null },
      ]);
      // Trigger OID order can delay cascades; restrict checks run at statement end.
      const history = [
        "decision_items",
        "domain_events",
        "process_runs",
        "memories",
        "runs",
        "knowledge_pages",
        "gate_decisions",
        "usage_lines",
      ];
      for (const table of history) {
        const fk = `${table}_workspace_id_workspaces_id_fk`;
        const { rows } = await pg.query<{ def: string }>(
          "select pg_get_constraintdef(oid) as def from pg_constraint where conname = $1",
          [fk],
        );
        await pg.exec(
          `alter table ${table} drop constraint ${fk}; alter table ${table} add constraint ${fk} ${rows[0]?.def}`,
        );
      }
      const fired = (
        await pg.query<{ table: string }>(
          `select c.conrelid::regclass::text as table from pg_trigger t join pg_constraint c on c.oid = t.tgconstraint
           where t.tgrelid = 'workspaces'::regclass and t.tgfoid = '"RI_FKey_cascade_del"'::regproc order by t.tgname`,
        )
      ).rows.map((r) => r.table);
      expect(Math.min(...history.map((t) => fired.indexOf(t)))).toBeGreaterThan(
        Math.max(fired.indexOf("sectors"), fired.indexOf("processes")),
      );
      await pg.exec("delete from workspaces where id = 'w1'");
      for (const table of ["sectors", "processes", "process_run_steps", ...history])
        expect((await pg.query(`select 1 from ${table} where workspace_id = 'w1'`)).rows).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  test("0020 lets sectors run without an agent, scopes runner state by sector, and keeps the append-only log apart", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0020_")) ?? "";
      expect(target).toStartWith("0020_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}');
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_a', 'w1', 'Sales', 'sales'), ('sec_b', 'w1', 'Finance', 'finance'), ('sec_x', 'w2', 'Other', 'other');
        insert into runner_secrets (agent_id, runner_id, name, workspace_id, target) values
          ('ag1', 'rn1', 'TOKEN', 'w1', 'env');
        insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id) values
          ('sg_old', 'w1', 'sec_a', 'connection', 'conn1');`);
      await run(target);
      expect((await pg.query("select id, sector_id from runner_secrets")).rows).toEqual([
        { id: new Bun.CryptoHasher("md5").update("ag1:rn1:TOKEN").digest("hex"), sector_id: null },
      ]);
      expect((await pg.query("select policy_json from sector_grants where id = 'sg_old'")).rows).toEqual([
        { policy_json: {} },
      ]);
      expect((await pg.query("select execution_profile_json from sectors where id = 'sec_a'")).rows).toEqual([
        { execution_profile_json: {} },
      ]);
      const fails = async (statement: string, message: string) =>
        expect(pg.exec(statement)).rejects.toThrow(message);

      await pg.exec(`
        insert into runs (id, workspace_id, agent_id, model, sector_id) values ('run_s', 'w1', null, 'm', 'sec_a');
        insert into routines (id, workspace_id, name, prompt, agent_id, sector_id, target, trigger, created_by) values
          ('rt_s', 'w1', 'Weekly', '', null, 'sec_a', '{"kind":"process","processId":"p","inputMapping":{}}',
            '{"kind":"webhook"}', 'u1');
        insert into integration_usage (id, workspace_id, agent_id, sector_id, resource_id, kind, at) values
          ('iu_s', 'w1', null, 'sec_a', 'mail1', 'mail_send', now());`);
      await fails(
        "insert into runs (id, workspace_id, agent_id, model) values ('run_none', 'w1', null, 'm')",
        "runs_actor_chk",
      );
      await fails(
        `insert into routines (id, workspace_id, name, prompt, agent_id, sector_id, target, trigger, created_by) values
          ('rt_f', 'w1', 'File', '', null, 'sec_a', '{"kind":"file"}', '{"kind":"webhook"}', 'u1')`,
        "routines_actor_chk",
      );
      await fails(
        `insert into routines (id, workspace_id, name, prompt, agent_id, target, trigger, created_by) values
          ('rt_n', 'w1', 'None', '', null, '{"kind":"process","processId":"p","inputMapping":{}}', '{"kind":"webhook"}', 'u1')`,
        "routines_actor_chk",
      );
      await fails(
        "insert into integration_usage (id, workspace_id, resource_id, kind, at) values ('iu_n', 'w1', 'mail1', 'db_query', now())",
        "integration_usage_actor_chk",
      );
      await fails(
        "insert into runs (id, workspace_id, agent_id, model, sector_id) values ('run_x', 'w1', null, 'm', 'sec_x')",
        "runs_sector_tenant_fk",
      );

      await pg.exec(`insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id, policy_json)
        values ('sg_ds', 'w1', 'sec_a', 'data_source', 'db1', '{"maxQueriesPerDay":50}')`);
      await fails(
        `insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id, policy_json)
          values ('sg_bad', 'w1', 'sec_a', 'database', 'b1', '[]')`,
        "sector_grants_policy_chk",
      );
      await fails(
        "update sectors set execution_profile_json = '\"fast\"' where id = 'sec_a'",
        "sectors_execution_profile_chk",
      );

      const upsert = (sector: string | null, by: string) =>
        pg.query(
          `insert into runner_secrets (id, agent_id, runner_id, name, workspace_id, target, sector_id, delivered_by)
           values (md5(random()::text), 'ag1', 'rn1', 'TOKEN', 'w1', 'env', $1, $2)
           on conflict (agent_id, runner_id, name, sector_id) do update set delivered_by = excluded.delivered_by`,
          [sector, by],
        );
      await upsert(null, "u2");
      await upsert("sec_a", "u3");
      await upsert("sec_a", "u4");
      expect(
        (await pg.query("select sector_id, delivered_by from runner_secrets order by sector_id nulls first"))
          .rows,
      ).toEqual([
        { sector_id: null, delivered_by: "u2" },
        { sector_id: "sec_a", delivered_by: "u4" },
      ]);

      await pg.exec(`insert into network_requests (id, workspace_id, agent_id, domain, sector_id) values
        ('nr_own', 'w1', 'ag1', 'api.example.com', null), ('nr_a', 'w1', 'ag1', 'api.example.com', 'sec_a')`);
      await fails(
        "insert into network_requests (id, workspace_id, agent_id, domain) values ('nr_dup', 'w1', 'ag1', 'api.example.com')",
        "network_requests_open_uq",
      );

      await pg.exec(`
        insert into runner_secrets (id, agent_id, runner_id, name, workspace_id, target, sector_id) values
          ('rs_b', 'ag1', 'rn1', 'TOKEN', 'w1', 'env', 'sec_b');
        insert into network_requests (id, workspace_id, agent_id, domain, sector_id) values
          ('nr_b', 'w1', 'ag1', 'api.example.com', 'sec_b');
        insert into secret_prompts (id, workspace_id, agent_id, runner_id, name, target, public_key, expires_at, sector_id)
          values ('sp_b', 'w1', 'ag1', 'rn1', 'KEY', 'env', 'pk', now(), 'sec_b'),
            ('sp_own', 'w1', 'ag1', 'rn1', 'KEY', 'env', 'pk', now(), null);
        insert into browser_interventions (id, workspace_id, agent_id, runner_id, kind, expires_at, sector_id)
          values ('bi_b', 'w1', 'ag1', 'rn1', 'login', now(), 'sec_b'), ('bi_own', 'w1', 'ag1', 'rn1', 'login', now(), null);
        insert into browser_log_entries (id, workspace_id, agent_id, runner_id, tool, action, outcome, at, sector_id)
          values ('bl_b', 'w1', 'ag1', 'rn1', 'browser_click', '{}', 'ok', now(), 'sec_b');`);
      await pg.exec("delete from sectors where id = 'sec_b'");
      expect((await pg.query("select 1 from runner_secrets where id = 'rs_b'")).rows).toHaveLength(0);
      expect((await pg.query("select 1 from network_requests where id = 'nr_b'")).rows).toHaveLength(0);
      expect((await pg.query("select id from secret_prompts")).rows).toEqual([{ id: "sp_own" }]);
      expect((await pg.query("select id from browser_interventions")).rows).toEqual([{ id: "bi_own" }]);
      expect((await pg.query("select sector_id from browser_log_entries")).rows).toEqual([
        { sector_id: "sec_b" },
      ]);
      await fails("delete from sectors where id = 'sec_a'", "runs_sector_tenant_fk");
      await pg.exec("delete from runs where id = 'run_s'; delete from integration_usage where id = 'iu_s'");
      await fails("delete from sectors where id = 'sec_a'", "routines_sector_tenant_fk");
      await pg.exec(`delete from routines where id = 'rt_s';
        insert into integration_usage (id, workspace_id, sector_id, resource_id, kind, at) values
          ('iu_s', 'w1', 'sec_a', 'mail1', 'mail_send', now())`);
      await fails("delete from sectors where id = 'sec_a'", "integration_usage_sector_tenant_fk");

      await pg.exec("delete from workspaces where id = 'w1'");
      for (const table of [
        "sectors",
        "runs",
        "routines",
        "integration_usage",
        "runner_secrets",
        "network_requests",
      ])
        expect((await pg.query(`select 1 from ${table} where workspace_id = 'w1'`)).rows).toHaveLength(0);
      expect((await pg.query("select id from browser_log_entries")).rows).toEqual([{ id: "bl_b" }]);
    } finally {
      await pg.close();
    }
  });

  test("0021 leaves every workspace with one active agent, its Principal Agent, whatever it had before", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0021_")) ?? "";
      expect(target).toStartWith("0021_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into users (id, name, email) values ('u1', 'Ana', 'ana@x'), ('u2', 'Bia', 'bia@x'), ('u3', 'Cai', 'cai@x');
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2'), ('w3', 'W3'), ('w4', 'W4');
        insert into members (workspace_id, user_id, role, handle, member_since) values
          ('w1', 'u1', 'owner', 'ana', now()),
          ('w2', 'u3', 'member', 'cai', now() - interval '2 days'),
          ('w2', 'u2', 'owner', 'principal', now()),
          ('w3', 'u1', 'owner', 'ana', now());
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary, archived_at, created_at) values
          ('ag_old', 'w1', 'Old', 'old', 'm', 'u1', '{}', true, now() - interval '1 day', now() - interval '9 days'),
          ('ag_first', 'w1', 'First', 'first', 'm', 'u1', '{}', false, null, now() - interval '5 days'),
          ('ag_late', 'w1', 'Late', 'late', 'm', 'u1', '{}', false, null, now() - interval '2 days'),
          ('ag_gone', 'w2', 'Gone', 'principal-2', 'm', 'u2', '{}', false, now(), now() - interval '3 days'),
          ('ag_lead', 'w3', 'Lead', 'lead', 'm', 'u1', '{}', true, null, now()),
          ('ag_side', 'w3', 'Side', 'side', 'm', 'u1', '{}', false, null, now() - interval '7 days');
        insert into approvals (id, workspace_id, agent_id, tool, scope, title, expires_at) values
          ('ap_late', 'w1', 'ag_late', 'post_message', 'channel', 'Post', now() + interval '1 day'),
          ('ap_first', 'w1', 'ag_first', 'post_message', 'channel', 'Post', now() + interval '1 day');
        insert into questions (id, workspace_id, agent_id, channel_id, text) values ('q_late', 'w1', 'ag_late', 'ch', 'Which?');
        insert into reminders (id, workspace_id, agent_id, channel_id, text, at, created_by_type, created_by_id) values
          ('rm_late', 'w1', 'ag_late', 'ch', 'Ping', now() + interval '1 day', 'agent', 'ag_late');
        insert into runs (id, workspace_id, agent_id, model, status) values
          ('run_late', 'w1', 'ag_late', 'm', 'running'), ('run_first', 'w1', 'ag_first', 'm', 'running');
        insert into delegations (id, workspace_id, requester_agent_id, delegate_agent_id, question) values
          ('del1', 'w1', 'ag_first', 'ag_late', 'Help?');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, agent_id) values
          ('eb1', 'w1', 'whatsapp', 'uazapi', 'B', 's', 'h', 'ag_late');
        insert into sectors (id, workspace_id, name, slug) values ('sec_a', 'w1', 'Sales', 'sales');
        insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id) values
          ('sg_agent', 'w1', 'sec_a', 'agent', 'ag_first'), ('sg_conn', 'w1', 'sec_a', 'connection', 'conn1');
        -- The agent that becomes w1's Principal thought on someone's plan.
        update agents set harness_kind = 'claude_code', harness_model = 'opus' where id = 'ag_first';`);
      await run(target);

      const active = await pg.query<{ workspace_id: string; id: string; is_primary: boolean }>(
        "select workspace_id, id, is_primary from agents where archived_at is null order by workspace_id",
      );
      const made = active.rows.find((r) => r.workspace_id === "w2");
      expect(active.rows).toEqual([
        { workspace_id: "w1", id: "ag_first", is_primary: true },
        { workspace_id: "w2", id: made?.id ?? "", is_primary: true },
        { workspace_id: "w3", id: "ag_lead", is_primary: true },
      ]);
      expect(
        (await pg.query("select harness_kind, harness_model from agents where id = 'ag_first'")).rows,
      ).toEqual([{ harness_kind: "model", harness_model: null }]);
      expect(
        (await pg.query("select id, is_primary from agents where archived_at is not null order by id")).rows,
      ).toEqual([
        { id: "ag_gone", is_primary: false },
        { id: "ag_late", is_primary: false },
        { id: "ag_old", is_primary: false },
        { id: "ag_side", is_primary: false },
      ]);
      expect((await pg.query("select id, status from approvals order by id")).rows).toEqual([
        { id: "ap_first", status: "pending" },
        { id: "ap_late", status: "canceled" },
      ]);
      expect(
        (
          await pg.query<{ trail: { code: string }[] }>("select trail from approvals where id = 'ap_late'")
        ).rows[0]?.trail.at(-1),
      ).toMatchObject({ code: "canceled", text: "The agent was archived" });
      expect((await pg.query("select status from questions")).rows).toEqual([{ status: "expired" }]);
      expect((await pg.query("select status from reminders")).rows).toEqual([{ status: "canceled" }]);
      expect((await pg.query("select id, status from runs order by id")).rows).toEqual([
        { id: "run_first", status: "running" },
        { id: "run_late", status: "canceled" },
      ]);
      expect(
        (
          await pg.query(
            "select name, handle, role, owner_user_id, created_by from agents where workspace_id = 'w2' and archived_at is null",
          )
        ).rows,
      ).toEqual([
        {
          name: "Principal",
          handle: "principal-3",
          role: "assistant",
          owner_user_id: "u2",
          created_by: "u2",
        },
      ]);
      const scopes = await pg.query<{ scope: string }>(
        "select scope from agent_grants where agent_id = $1 and connection_id = '' order by scope",
        [made?.id],
      );
      expect(scopes.rows.map((r) => r.scope)).toContain("wiki:write");
      expect(scopes.rows.map((r) => r.scope)).not.toContain("*");
      expect(scopes.rows).toHaveLength(17);
      expect(
        (
          await pg.query(
            "select seq, author_kind, author_id, source from instruction_versions where agent_id = $1",
            [made?.id],
          )
        ).rows,
      ).toEqual([{ seq: 1, author_kind: "person", author_id: "u2", source: "create" }]);
      expect((await pg.query("select 1 from agents where workspace_id = 'w4'")).rows).toHaveLength(0);

      expect((await pg.query("select to_regclass('delegations') as t")).rows).toEqual([{ t: null }]);
      expect(
        (
          await pg.query(
            "select table_name, column_name from information_schema.columns where (table_name, column_name) in (('external_bridges', 'agent_id'), ('external_conversations', 'assigned_agent_id'))",
          )
        ).rows,
      ).toEqual([]);
      expect((await pg.query("select id from sector_grants")).rows).toEqual([{ id: "sg_conn" }]);

      const fails = (statement: string, constraint: string) =>
        expect(pg.exec(statement)).rejects.toMatchObject({ constraint });
      await fails(
        "insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary) values ('ag_2nd', 'w1', 'Two', 'two', 'm', 'u1', '{}', true)",
        "agents_workspace_singleton_uq",
      );
      await expect(
        pg.exec(
          "insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary) values ('ag_2nd', 'w1', 'Two', 'two', 'm', 'u1', '{}', true)",
        ),
      ).rejects.toMatchObject({ code: "23505" });
      await fails(
        "insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values ('ag_plain', 'w4', 'Plain', 'plain', 'm', 'u1', '{}')",
        "agents_principal_chk",
      );
      await fails(
        "insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id) values ('sg_again', 'w1', 'sec_a', 'agent', 'ag_first')",
        "sector_grants_kind_chk",
      );
      await pg.exec(`update agents set archived_at = now(), is_primary = false where id = 'ag_lead';
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary) values
          ('ag_next', 'w3', 'Next', 'next', 'm', 'u1', '{}', true)`);
    } finally {
      await pg.close();
    }
  });

  test("0023 enforces composite tenant FKs, restricts deleting sectors in use, and cascades workspace deletion", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
      const fails = (statement: string, constraint: string) =>
        expect(pg.exec(statement)).rejects.toMatchObject({ constraint });

      await pg.exec(`
        insert into users (id, name, email) values ('u1', 'Ana', 'ana@x'), ('u2', 'Bia', 'bia@x');
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into members (workspace_id, user_id, role, handle, member_since) values
          ('w1', 'u1', 'owner', 'ana', now()),
          ('w2', 'u2', 'owner', 'bia', now());
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_1', 'w1', 'Eng', 'eng'),
          ('sec_2', 'w2', 'Ops', 'ops');
        insert into projects (id, workspace_id, sector_id, name, visibility, created_by) values
          ('prj_1', 'w1', 'sec_1', 'Roadmap', 'sector', 'u1'),
          ('prj_2', 'w1', null, 'Inbox', 'private', 'u1');
        insert into project_members (workspace_id, project_id, user_id, role) values
          ('w1', 'prj_2', 'u1', 'manager');
        insert into board_columns (id, workspace_id, project_id, name, stage, color, position) values
          ('col_w', 'w1', null, 'Todo', 'todo', null, 0),
          ('col_p', 'w1', 'prj_1', 'Planned', 'todo', 'cobalt', 0),
          ('col_w2', 'w2', null, 'Todo', 'todo', null, 0);
        insert into issue_views (id, workspace_id, project_id, name, filter, view_type, group_by, sort_by, columns, created_by) values
          ('iview_1', 'w1', 'prj_1', 'By priority', '{"match":"all","rules":[]}', 'list', 'priority', '[{"key":"dueDate","dir":"asc"}]', '["title","status"]', 'u1');
        insert into issues (id, workspace_id, number, title, column_id, created_by, project_id, start_date, due_date, subtask_position, delegated_sector_id) values
          ('iss_1', 'w1', 1, 'Ship v1', 'col_p', '{"type":"person","id":"u1"}', 'prj_1', '2026-12-01', '2026-12-10', 1, 'sec_1'),
          ('iss_2', 'w2', 1, 'Other', 'col_w2', '{"type":"person","id":"u2"}', null, null, null, null, null);
        insert into issue_timeline (id, issue_id, kind, text, author, page_refs) values
          ('iac_1', 'iss_1', 'comment', 'See spec', '{"type":"person","id":"u1"}', '[{"pageId":"pg_1","title":"Spec"}]');
        insert into issue_checklists (id, workspace_id, issue_id, title, position) values
          ('ichk_1', 'w1', 'iss_1', 'Launch', 0);
        insert into issue_checklist_items (id, workspace_id, checklist_id, title, assignee_id, due_date, position) values
          ('ichki_1', 'w1', 'ichk_1', 'QA pass', 'u1', '2026-12-09', 0);
        insert into issue_links (id, workspace_id, issue_id, target_kind, target_id, target_meta, label, created_by) values
          ('ilnk_1', 'w1', 'iss_1', 'base_row', 'dbr_1', '{"databaseId":"db_1","tableId":"dbt_1"}', 'Row 1', 'u1');
        insert into work_tags (id, workspace_id, project_id, name, name_lower, color) values
          ('wtag_w', 'w1', null, 'Urgent', 'urgent', 'rose'),
          ('wtag_p', 'w1', 'prj_1', 'Urgent', 'urgent', 'amber');
        insert into work_templates (id, workspace_id, project_id, kind, name, payload, created_by) values
          ('wtpl_1', 'w1', 'prj_1', 'project', 'Sprint', '{"statuses":[]}', 'u1');
        insert into files (id, workspace_id, title, kind, created_by, updated_by, project_id) values
          ('fil_1', 'w1', 'Spec.pdf', 'file', '{"type":"person","id":"u1"}', '{"type":"person","id":"u1"}', 'prj_1');
        insert into upload_sessions (id, workspace_id, user_id, project_id, file_name, content_type, size, expires_at) values
          ('upl_1', 'w1', 'u1', 'prj_1', 'spec.pdf', 'application/pdf', 10, now() + interval '1 hour');
      `);

      await pg.exec("update issues set subtask_position = null where id = 'iss_1'");
      expect((await pg.query("select subtask_position from issues where id = 'iss_1'")).rows).toEqual([
        { subtask_position: null },
      ]);

      const failsFk = (statement: string, constraint: string) =>
        expect(pg.exec(statement)).rejects.toMatchObject({ code: "23503", constraint });
      await failsFk(
        "insert into projects (id, workspace_id, sector_id, name) values ('prj_bad', 'w1', 'sec_2', 'Bad')",
        "projects_sector_tenant_fk",
      );
      await failsFk(
        "insert into project_members (workspace_id, project_id, user_id) values ('w1', 'prj_2', 'u2')",
        "project_members_member_fk",
      );
      await failsFk(
        "insert into issue_checklists (id, workspace_id, issue_id, title) values ('ichk_bad', 'w1', 'iss_2', 'Bad')",
        "issue_checklists_issue_tenant_fk",
      );
      await failsFk(
        "insert into issue_checklist_items (id, workspace_id, checklist_id, title) values ('ichki_bad', 'w2', 'ichk_1', 'Bad')",
        "issue_checklist_items_checklist_tenant_fk",
      );
      await failsFk(
        "insert into issue_links (id, workspace_id, issue_id, target_kind, url) values ('ilnk_bad', 'w1', 'iss_2', 'url', 'https://example.com')",
        "issue_links_issue_tenant_fk",
      );
      await failsFk(
        "insert into board_columns (id, workspace_id, project_id, name, stage, position) values ('col_bad', 'w2', 'prj_1', 'Bad', 'todo', 0)",
        "board_columns_project_tenant_fk",
      );
      await failsFk(
        "insert into issue_views (id, workspace_id, project_id, name, filter, created_by) values ('iview_bad', 'w2', 'prj_1', 'Bad', '{\"match\":\"all\",\"rules\":[]}', 'u2')",
        "issue_views_project_tenant_fk",
      );
      await failsFk(
        "insert into work_tags (id, workspace_id, project_id, name, name_lower) values ('wtag_bad', 'w2', 'prj_1', 'Bad', 'bad')",
        "work_tags_project_tenant_fk",
      );
      await failsFk(
        "insert into work_templates (id, workspace_id, project_id, kind, name, payload) values ('wtpl_bad', 'w2', 'prj_1', 'task', 'Bad', '{}')",
        "work_templates_project_tenant_fk",
      );
      await failsFk("update issues set project_id = 'prj_1' where id = 'iss_2'", "issues_project_tenant_fk");
      await failsFk(
        "update issues set delegated_sector_id = 'sec_2' where id = 'iss_1'",
        "issues_delegated_sector_tenant_fk",
      );
      await failsFk(
        'insert into files (id, workspace_id, title, kind, created_by, updated_by, project_id) values (\'fil_bad\', \'w2\', \'Bad\', \'file\', \'{"type":"person","id":"u2"}\', \'{"type":"person","id":"u2"}\', \'prj_1\')',
        "files_project_tenant_fk",
      );

      await fails(
        "insert into work_tags (id, workspace_id, project_id, name, name_lower) values ('wtag_w2', 'w1', null, 'URGENT', 'urgent')",
        "work_tags_workspace_name_uq",
      );
      await fails(
        "insert into work_tags (id, workspace_id, project_id, name, name_lower) values ('wtag_p2', 'w1', 'prj_1', 'URGENT', 'urgent')",
        "work_tags_project_name_uq",
      );

      await fails("delete from sectors where id = 'sec_1'", "projects_sector_tenant_fk");
      await pg.exec("update projects set sector_id = null where id = 'prj_1'");
      await fails("delete from sectors where id = 'sec_1'", "issues_delegated_sector_tenant_fk");
      await pg.exec("update projects set sector_id = 'sec_1' where id = 'prj_1'");

      await fails("delete from projects where id = 'prj_1'", "files_project_tenant_fk");
      await pg.exec("update files set project_id = null where id = 'fil_1'");
      await fails("delete from projects where id = 'prj_1'", "issues_project_tenant_fk");
      await pg.exec("update files set project_id = 'prj_1' where id = 'fil_1'");

      await pg.exec(`
        insert into projects (id, workspace_id, name) values ('prj_del', 'w1', 'Temp');
        insert into project_members (workspace_id, project_id, user_id) values ('w1', 'prj_del', 'u1');
        insert into board_columns (id, workspace_id, project_id, name, stage, position) values ('col_del', 'w1', 'prj_del', 'Tmp', 'todo', 0);
        insert into issue_views (id, workspace_id, project_id, name, filter, created_by) values ('iview_del', 'w1', 'prj_del', 'Tmp', '{"match":"all","rules":[]}', 'u1');
        insert into work_tags (id, workspace_id, project_id, name, name_lower) values ('wtag_del', 'w1', 'prj_del', 'Tmp', 'tmp');
        insert into work_templates (id, workspace_id, project_id, kind, name, payload) values ('wtpl_del', 'w1', 'prj_del', 'task', 'Tmp', '{}');
        delete from projects where id = 'prj_del';
      `);
      expect(
        (await pg.query("select 1 from project_members where project_id = 'prj_del'")).rows,
      ).toHaveLength(0);
      expect((await pg.query("select 1 from board_columns where id = 'col_del'")).rows).toHaveLength(0);
      expect((await pg.query("select 1 from issue_views where id = 'iview_del'")).rows).toHaveLength(0);
      expect((await pg.query("select 1 from work_tags where id = 'wtag_del'")).rows).toHaveLength(0);
      expect((await pg.query("select 1 from work_templates where id = 'wtpl_del'")).rows).toHaveLength(0);

      await pg.exec("delete from workspaces where id = 'w1'");
      for (const table of [
        "projects",
        "project_members",
        "board_columns",
        "issue_views",
        "issues",
        "issue_checklists",
        "issue_checklist_items",
        "issue_links",
        "work_tags",
        "work_templates",
        "files",
        "sectors",
      ]) {
        expect((await pg.query(`select 1 from ${table} where workspace_id = 'w1'`)).rows).toHaveLength(0);
      }
      expect(
        (
          await pg.query(
            "select i.id, c.id as column_id from issues i join board_columns c on c.id = i.column_id where i.workspace_id = 'w2'",
          )
        ).rows,
      ).toEqual([{ id: "iss_2", column_id: "col_w2" }]);
    } finally {
      await pg.close();
    }
  });

  test("0025 backfills runs.ledgered, usage_lines.counted, and workspace/sector counters (including zero-sum), locks tables, and appends lock-free deltas via triggers", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0025_")) ?? "";
      expect(target).toStartWith("0025_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary) values
          ('ag1', 'w1', 'Principal', 'principal', 'm', 'u1', '{}', true);
        insert into sectors (id, workspace_id, name, slug) values
          ('sec1', 'w1', 'Sales', 'sales'),
          ('sec_zero', 'w1', 'Zero', 'zero');
        insert into runs (id, workspace_id, agent_id, model, cost_usd, created_at) values
          ('run_legacy', 'w1', 'ag1', 'm', 0.5, '2026-09-15T00:00:00Z'),
          ('run_cross', 'w1', 'ag1', 'm', 0.75, '2026-09-30T23:55:00Z'),
          ('run_same', 'w1', 'ag1', 'm', 0.25, '2026-10-05T12:00:00Z');
        insert into usage_lines (id, workspace_id, agent_id, user_id, run_id, sector_id, source, model, cost_micros, at) values
          ('ul_cross_1', 'w1', 'ag1', 'u1', 'run_cross', 'sec1', 'chat', 'm', 500000, '2026-09-30T23:56:00Z'),
          ('ul_cross_2', 'w1', 'ag1', 'u1', 'run_cross', 'sec1', 'chat', 'm', 250000, '2026-10-01T00:05:00Z'),
          ('ul_same', 'w1', 'ag1', 'u1', 'run_same', null, 'chat', 'm', 250000, '2026-10-05T12:00:00Z'),
          ('ul_emb', 'w1', null, null, null, 'sec1', 'embedding', 'm', 900000, '2026-10-06T00:00:00Z'),
          ('ul_old_search', 'w1', null, null, null, null, 'search', 'm', 400000, '2026-10-07T00:00:00Z'),
          ('ul_zero_pos', 'w1', 'ag1', 'u1', null, 'sec_zero', 'chat', 'm', 500000, '2026-11-01T00:00:00Z'),
          ('ul_zero_neg', 'w1', 'ag1', 'u1', null, 'sec_zero', 'chat', 'm', -500000, '2026-11-02T00:00:00Z');
        insert into budget_counters (scope, period, workspace_id, spent_micros) values
          ('workspace:w1', '2026-10', 'w1', 123),
          ('sector:sec1', '2026-10', 'w1', 456),
          ('agent:ag1', '2026-10', 'w1', 789);
      `);
      await run(target);

      expect((await pg.query("select id, ledgered from runs order by id")).rows).toEqual([
        { id: "run_cross", ledgered: true },
        { id: "run_legacy", ledgered: false },
        { id: "run_same", ledgered: true },
      ]);
      expect(
        (await pg.query<{ n: number }>("select count(*)::int as n from usage_lines where not counted"))
          .rows[0]?.n,
      ).toBe(0);
      expect(
        (await pg.query("select scope, period, spent_micros from budget_counters order by scope, period"))
          .rows,
      ).toEqual([
        { scope: "agent:ag1", period: "2026-10", spent_micros: 789 },
        { scope: "sector:sec1", period: "2026-09", spent_micros: 500000 },
        { scope: "sector:sec1", period: "2026-10", spent_micros: 1150000 },
        { scope: "sector:sec_zero", period: "2026-11", spent_micros: 0 },
        { scope: "workspace:w1", period: "2026-09", spent_micros: 500000 },
        { scope: "workspace:w1", period: "2026-10", spent_micros: 500000 },
        { scope: "workspace:w1", period: "2026-11", spent_micros: 0 },
      ]);

      await pg.exec("delete from usage_lines where id = 'ul_zero_neg'");
      expect(
        (
          await pg.query(
            `select scope, (coalesce(c.spent_micros, 0) + coalesce(d.delta, 0))::int as total
             from budget_counters c
             left join (
               select scope, period, sum(delta_micros) as delta
               from usage_counter_deltas group by scope, period
             ) d using (scope, period)
             where period = '2026-11'
             order by scope`,
          )
        ).rows,
      ).toEqual([
        { scope: "sector:sec_zero", total: 500000 },
        { scope: "workspace:w1", total: 500000 },
      ]);

      const deltasBefore = (
        await pg.query<{ n: number }>("select count(*)::int as n from usage_counter_deltas")
      ).rows[0]?.n;
      await pg.exec(`
        insert into usage_lines (id, workspace_id, user_id, run_id, sector_id, source, model, cost_micros, at, counted) values
          ('ul_direct_skip', 'w1', 'u1', null, 'sec1', 'chat', 'm', 100000, '2026-10-08T00:00:00Z', true);
      `);
      expect(
        (await pg.query<{ n: number }>("select count(*)::int as n from usage_counter_deltas")).rows[0]?.n,
      ).toBe(deltasBefore);

      await pg.exec(`
        insert into usage_lines (id, workspace_id, user_id, run_id, sector_id, source, model, cost_micros, at) values
          ('ul_late', 'w1', 'u1', 'run_same', 'sec1', 'search', 'm', 300000, '2026-10-10T00:00:00Z');
      `);
      await pg.exec("delete from usage_lines where id = 'ul_late'");
      expect((await pg.query("select distinct run_id from usage_run_recheck order by run_id")).rows).toEqual([
        { run_id: "run_same" },
      ]);

      await pg.exec("delete from workspaces where id = 'w1'");
      expect((await pg.query("select 1 from budget_counters")).rows).toHaveLength(0);
      expect(
        (await pg.query("select 1 from usage_counter_deltas where workspace_id = 'w1'")).rows,
      ).toHaveLength(0);
      expect((await pg.query("select distinct run_id from usage_run_recheck order by run_id")).rows).toEqual([
        { run_id: "run_cross" },
        { run_id: "run_same" },
      ]);
    } finally {
      await pg.close();
    }
  });

  test("0027 backfills official_version from proven domain_events, snapshots page_revisions metadata, and enforces strict CHECK invariants", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0027_")) ?? "";
      expect(target).toStartWith("0027_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);

      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_a', 'w1', 'Sales', 'sales'),
          ('sec_b', 'w1', 'Ops', 'ops');
        -- 1. Playtest bug (non-policy): promoted at v2 (faq_external in sec_a), edited at v3 (forged note 'promoted' and changed to doc in sec_b).
        insert into knowledge_pages (id, workspace_id, slug, title, body, version, doc_kind, doc_status, sector_id, policy_spec_json, updated_by) values
          ('pg_diverged', 'w1', 'diverged', 'SLA', '120 hours', 3, 'doc', 'official', 'sec_b', null, '{"type":"person","id":"u1"}'),
          -- 1b. S2: diverged policy with policy_spec_json on tip (unrecoverable spec -> draft, null, locked=true + audit event).
          ('pg_diverged_spec', 'w1', 'diverged-spec', 'Discount', 'Up to 90%', 3, 'policy', 'official', 'sec_a', '{"discountMaxPct":90}', '{"type":"person","id":"u1"}'),
          -- 1c. S2: diverged policy whose v3 cleared policy_spec_json to NULL (also unrecoverable -> draft, null, locked=true + audit event).
          ('pg_diverged_cleared', 'w1', 'diverged-cleared', 'Discount cleared', 'Up to 10%', 3, 'policy', 'official', 'sec_a', null, '{"type":"person","id":"u1"}'),
          -- 1d. S14: v2 promoted as faq_external, v3 switched to policy with NULL spec -> keeps v2 pinned as FAQ.
          ('pg_faq_to_policy', 'w1', 'faq-to-policy', 'SLA FAQ', '120h policy draft', 3, 'policy', 'official', 'sec_a', null, '{"type":"person","id":"u1"}'),
          -- 1e. S14: v2 promoted as policy, v3 switched to doc with NULL spec -> unrecoverable_policy_spec, locked=true.
          ('pg_policy_to_doc', 'w1', 'policy-to-doc', 'Discount doc', 'Plain text', 3, 'doc', 'official', 'sec_a', null, '{"type":"person","id":"u1"}'),
          -- 2. Clean official at tip v2.
          ('pg_clean', 'w1', 'clean', 'Clean', '48 hours', 2, 'policy', 'official', 'sec_a', '{"hours":48}', '{"type":"person","id":"u1"}'),
          -- 2b. S3: official at tip v2 with proven event but no page_revisions row yet (materialized before update).
          ('pg_no_rev', 'w1', 'no-rev', 'Legacy FAQ', '48h', 2, 'faq_external', 'official', null, null, '{"type":"person","id":"u1"}'),
          -- 3. Created directly as official at v1.
          ('pg_created_off', 'w1', 'created-off', 'Direct', 'Rule', 1, 'policy', 'official', 'sec_a', null, '{"type":"person","id":"u1"}'),
          -- 4. Promoted v2 -> demoted v3 -> promoted v4 -> edited v5.
          ('pg_repromoted', 'w1', 'repromoted', 'Repromoted', 'v5 body', 5, 'doc', 'official', null, null, '{"type":"person","id":"u1"}'),
          -- 5. S4: official with no proven event (requires revalidation -> draft, null, locked=true + audit event).
          ('pg_unproven', 'w1', 'unproven', 'Unproven', 'v2 body', 2, 'policy', 'official', null, null, '{"type":"person","id":"u1"}'),
          -- 6. Plain draft and archived pages.
          ('pg_draft', 'w1', 'draft', 'Draft', 'text', 1, 'doc', 'draft', null, null, '{"type":"person","id":"u1"}'),
          ('pg_archived', 'w1', 'archived', 'Archived', 'old', 2, 'policy', 'archived', 'sec_a', null, '{"type":"person","id":"u1"}');

        insert into page_revisions (page_id, version, title, body, author, note) values
          ('pg_diverged', 1, 'SLA', 'draft', '{"type":"person","id":"u1"}', null),
          ('pg_diverged', 2, 'SLA', '48 hours', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_diverged', 3, 'SLA', '120 hours', '{"type":"person","id":"u2"}', 'promoted'),
          ('pg_diverged_spec', 2, 'Discount', 'Up to 10%', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_diverged_spec', 3, 'Discount', 'Up to 90%', '{"type":"person","id":"u2"}', 'meta'),
          ('pg_diverged_cleared', 2, 'Discount cleared', 'Up to 10%', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_diverged_cleared', 3, 'Discount cleared', 'Up to 10%', '{"type":"person","id":"u2"}', 'meta'),
          ('pg_faq_to_policy', 2, 'SLA FAQ', '48h', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_faq_to_policy', 3, 'SLA FAQ', '120h policy draft', '{"type":"person","id":"u2"}', 'meta'),
          ('pg_policy_to_doc', 2, 'Discount doc', 'Max 10%', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_policy_to_doc', 3, 'Discount doc', 'Plain text', '{"type":"person","id":"u2"}', 'meta'),
          ('pg_clean', 1, 'Clean', 'draft', '{"type":"person","id":"u1"}', null),
          ('pg_clean', 2, 'Clean', '48 hours', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_created_off', 1, 'Direct', 'Rule', '{"type":"person","id":"u1"}', null),
          ('pg_repromoted', 2, 'Repromoted', 'v2', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_repromoted', 3, 'Repromoted', 'v3', '{"type":"person","id":"u1"}', 'meta'),
          ('pg_repromoted', 4, 'Repromoted', 'v4', '{"type":"person","id":"u1"}', 'promoted'),
          ('pg_repromoted', 5, 'Repromoted', 'v5 body', '{"type":"person","id":"u2"}', 'publish'),
          ('pg_unproven', 1, 'Unproven', 'v1', '{"type":"person","id":"u1"}', null),
          ('pg_unproven', 2, 'Unproven', 'v2 body', '{"type":"person","id":"u1"}', 'promoted');

        insert into domain_events (id, workspace_id, sector_id, type, subject_kind, subject_id, payload_json) values
          ('ev_d1', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged', '{"pageId":"pg_diverged","version":1,"action":"created","docKind":"faq_external","docStatus":"draft"}'),
          ('ev_d2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged', '{"pageId":"pg_diverged","version":2,"action":"promoted","docKind":"faq_external","docStatus":"official"}'),
          ('ev_d3', 'w1', 'sec_b', 'wiki.page_updated', 'wiki_page', 'pg_diverged', '{"pageId":"pg_diverged","version":3,"action":"updated","docKind":"doc","docStatus":"official"}'),
          ('ev_ds2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged_spec', '{"pageId":"pg_diverged_spec","version":2,"action":"promoted","docKind":"policy","docStatus":"official"}'),
          ('ev_ds3', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged_spec', '{"pageId":"pg_diverged_spec","version":3,"action":"updated","docKind":"policy","docStatus":"official"}'),
          ('ev_dc2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged_cleared', '{"pageId":"pg_diverged_cleared","version":2,"action":"promoted","docKind":"policy","docStatus":"official"}'),
          ('ev_dc3', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_diverged_cleared', '{"pageId":"pg_diverged_cleared","version":3,"action":"updated","docKind":"policy","docStatus":"official"}'),
          ('ev_fp2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_faq_to_policy', '{"pageId":"pg_faq_to_policy","version":2,"action":"promoted","docKind":"faq_external","docStatus":"official"}'),
          ('ev_fp3', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_faq_to_policy', '{"pageId":"pg_faq_to_policy","version":3,"action":"updated","docKind":"policy","docStatus":"official"}'),
          ('ev_pd2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_policy_to_doc', '{"pageId":"pg_policy_to_doc","version":2,"action":"promoted","docKind":"policy","docStatus":"official"}'),
          ('ev_pd3', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_policy_to_doc', '{"pageId":"pg_policy_to_doc","version":3,"action":"updated","docKind":"doc","docStatus":"official"}'),
          ('ev_c1', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_clean', '{"pageId":"pg_clean","version":1,"action":"created","docKind":"policy","docStatus":"draft"}'),
          ('ev_c2', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_clean', '{"pageId":"pg_clean","version":2,"action":"promoted","docKind":"policy","docStatus":"official"}'),
          ('ev_nr2', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_no_rev', '{"pageId":"pg_no_rev","version":2,"action":"promoted","docKind":"faq_external","docStatus":"official"}'),
          ('ev_o1', 'w1', 'sec_a', 'wiki.page_updated', 'wiki_page', 'pg_created_off', '{"pageId":"pg_created_off","version":1,"action":"created","docKind":"policy","docStatus":"official"}'),
          ('ev_r2', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_repromoted', '{"pageId":"pg_repromoted","version":2,"action":"promoted","docKind":"doc","docStatus":"official"}'),
          ('ev_r3', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_repromoted', '{"pageId":"pg_repromoted","version":3,"action":"updated","docKind":"doc","docStatus":"draft"}'),
          ('ev_r4', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_repromoted', '{"pageId":"pg_repromoted","version":4,"action":"promoted","docKind":"doc","docStatus":"official"}'),
          ('ev_r5', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_repromoted', '{"pageId":"pg_repromoted","version":5,"action":"updated","docKind":"doc","docStatus":"official"}'),
          ('ev_u2', 'w1', null, 'wiki.page_updated', 'wiki_page', 'pg_unproven', '{"pageId":"pg_unproven","version":2,"action":"updated","docKind":"policy","docStatus":"official"}');
      `);

      await run(target);

      expect(
        (
          await pg.query(
            "select id, doc_status, version, official_version, locked from knowledge_pages order by id",
          )
        ).rows,
      ).toEqual([
        { id: "pg_archived", doc_status: "archived", version: 2, official_version: null, locked: false },
        { id: "pg_clean", doc_status: "official", version: 2, official_version: 2, locked: false },
        { id: "pg_created_off", doc_status: "official", version: 1, official_version: 1, locked: false },
        { id: "pg_diverged", doc_status: "draft", version: 3, official_version: 2, locked: false },
        { id: "pg_diverged_cleared", doc_status: "draft", version: 3, official_version: null, locked: true },
        { id: "pg_diverged_spec", doc_status: "draft", version: 3, official_version: null, locked: true },
        { id: "pg_draft", doc_status: "draft", version: 1, official_version: null, locked: false },
        { id: "pg_faq_to_policy", doc_status: "draft", version: 3, official_version: 2, locked: false },
        { id: "pg_no_rev", doc_status: "official", version: 2, official_version: 2, locked: false },
        { id: "pg_policy_to_doc", doc_status: "draft", version: 3, official_version: null, locked: true },
        { id: "pg_repromoted", doc_status: "draft", version: 5, official_version: 4, locked: false },
        { id: "pg_unproven", doc_status: "draft", version: 2, official_version: null, locked: true },
      ]);

      expect(
        (
          await pg.query(
            "select version, doc_kind, sector_id, policy_spec_json from page_revisions where page_id = 'pg_diverged_spec' order by version",
          )
        ).rows,
      ).toEqual([
        { version: 2, doc_kind: "policy", sector_id: "sec_a", policy_spec_json: null },
        { version: 3, doc_kind: "policy", sector_id: "sec_a", policy_spec_json: { discountMaxPct: 90 } },
      ]);
      expect(
        (
          await pg.query(
            "select version, doc_kind, sector_id, policy_spec_json from page_revisions where page_id = 'pg_clean' order by version",
          )
        ).rows,
      ).toEqual([
        { version: 1, doc_kind: "policy", sector_id: "sec_a", policy_spec_json: null },
        { version: 2, doc_kind: "policy", sector_id: "sec_a", policy_spec_json: { hours: 48 } },
      ]);
      expect(
        (
          await pg.query(
            "select version, title, body, doc_kind, sector_id from page_revisions where page_id = 'pg_no_rev'",
          )
        ).rows,
      ).toEqual([
        { version: 2, title: "Legacy FAQ", body: "48h", doc_kind: "faq_external", sector_id: null },
      ]);
      expect(
        (
          await pg.query(
            "select subject_id, payload_json, status from domain_events where type = 'wiki.official_revalidation_required' order by subject_id",
          )
        ).rows,
      ).toEqual([
        {
          subject_id: "pg_diverged_cleared",
          status: "delivered",
          payload_json: {
            pageId: "pg_diverged_cleared",
            version: 3,
            docKind: "policy",
            reason: "unrecoverable_policy_spec",
            previousLocked: false,
          },
        },
        {
          subject_id: "pg_diverged_spec",
          status: "delivered",
          payload_json: {
            pageId: "pg_diverged_spec",
            version: 3,
            docKind: "policy",
            reason: "unrecoverable_policy_spec",
            previousLocked: false,
          },
        },
        {
          subject_id: "pg_policy_to_doc",
          status: "delivered",
          payload_json: {
            pageId: "pg_policy_to_doc",
            version: 3,
            docKind: "doc",
            reason: "unrecoverable_policy_spec",
            previousLocked: false,
          },
        },
        {
          subject_id: "pg_unproven",
          status: "delivered",
          payload_json: {
            pageId: "pg_unproven",
            version: 2,
            docKind: "policy",
            reason: "missing_provenance",
            previousLocked: false,
          },
        },
      ]);

      expect(
        (
          await pg.query(
            "select version, doc_kind, sector_id, policy_spec_json from page_revisions where page_id = 'pg_diverged' order by version",
          )
        ).rows,
      ).toEqual([
        { version: 1, doc_kind: "faq_external", sector_id: "sec_a", policy_spec_json: null },
        { version: 2, doc_kind: "faq_external", sector_id: "sec_a", policy_spec_json: null },
        { version: 3, doc_kind: "doc", sector_id: "sec_b", policy_spec_json: null },
      ]);
      expect(
        (
          await pg.query(
            `select kp.id, pr.version, pr.doc_kind, pr.body
             from knowledge_pages kp
             join page_revisions pr on pr.page_id = kp.id and pr.version = kp.official_version
             where kp.id = 'pg_faq_to_policy'`,
          )
        ).rows,
      ).toEqual([{ id: "pg_faq_to_policy", version: 2, doc_kind: "faq_external", body: "48h" }]);

      for (const bad of [
        "update knowledge_pages set doc_status = 'official', official_version = null where id = 'pg_diverged'",
        "update knowledge_pages set doc_status = 'official', official_version = 2 where id = 'pg_diverged'",
        "update knowledge_pages set doc_status = 'archived', official_version = 2 where id = 'pg_diverged'",
        "update knowledge_pages set doc_status = 'draft', official_version = 3 where id = 'pg_diverged'",
        "update knowledge_pages set doc_status = 'draft', official_version = 4 where id = 'pg_diverged'",
        "update knowledge_pages set doc_status = 'draft', official_version = 0 where id = 'pg_diverged'",
      ]) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code: "23514" });
      }
      await expect(
        pg.exec("update page_revisions set doc_kind = 'invalid' where page_id = 'pg_clean' and version = 1"),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await pg.close();
    }
  });

  test("0028 adds upload_sessions.issue_id additively, preserves existing rows as NULL, and allows rolling-upgrade inserts", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0028_")) ?? "";
      expect(target).toStartWith("0028_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into upload_sessions (id, workspace_id, user_id, file_name, content_type, size, expires_at)
          values ('upl_legacy', 'w1', 'u1', 'old.bin', 'application/octet-stream', 10, now() + interval '1 day');
      `);
      await run(target);
      expect(
        (await pg.query("select id, issue_id from upload_sessions where id = 'upl_legacy'")).rows,
      ).toEqual([{ id: "upl_legacy", issue_id: null }]);
      await pg.exec(`
        insert into upload_sessions (id, workspace_id, user_id, file_name, content_type, size, expires_at)
          values ('upl_rolling', 'w1', 'u1', 'roll.bin', 'application/octet-stream', 10, now() + interval '1 day');
        insert into upload_sessions (id, workspace_id, user_id, issue_id, file_name, content_type, size, expires_at)
          values ('upl_task', 'w1', 'u1', 'iss_1', 'task.bin', 'application/octet-stream', 10, now() + interval '1 day');
      `);
      expect(
        (
          await pg.query(
            "select id, issue_id from upload_sessions where id in ('upl_rolling', 'upl_task') order by id",
          )
        ).rows,
      ).toEqual([
        { id: "upl_rolling", issue_id: null },
        { id: "upl_task", issue_id: "iss_1" },
      ]);
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0030 makes agents.repositories nullable, maps legacy [] to NULL, and preserves explicit []", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0030_")) ?? "";
      expect(target).toStartWith("0030_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary, repositories)
          values ('agt_legacy', 'w1', 'L', 'l', 'm', 'u1', '{}'::jsonb, true, '[]'::jsonb);
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary, archived_at, repositories)
          values ('agt_list', 'w1', 'A', 'a', 'm', 'u1', '{}'::jsonb, false, now(), '["org/a"]'::jsonb);
      `);
      await run(target);
      await pg.exec(`
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary, archived_at)
          values ('agt_default', 'w1', 'D', 'd', 'm', 'u1', '{}'::jsonb, false, now());
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary, archived_at, repositories)
          values ('agt_none', 'w1', 'N', 'n', 'm', 'u1', '{}'::jsonb, false, now(), '[]'::jsonb);
      `);
      const rows = (await pg.query("select id, repositories from agents order by id")).rows;
      expect(rows).toEqual([
        { id: "agt_default", repositories: null },
        { id: "agt_legacy", repositories: null },
        { id: "agt_list", repositories: ["org/a"] },
        { id: "agt_none", repositories: [] },
      ]);
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0031 upgrades 0030 cleanly, enforces plugin tenant FKs, partial slug uniqueness, and plugin desk/grant checks", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0031_")) ?? "";
      expect(target).toStartWith("0031_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into sectors (id, workspace_id, name, slug) values ('sec_1', 'w1', 'Desk', 'desk');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_legacy', 'w1', 'whatsapp', 'uazapi', 'Legacy', 's', 'h1');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
          values ('ec_legacy', 'w1', 'eb_legacy', 'whatsapp', 1, 'k1', 'h1');
        insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id)
          values ('sg_legacy', 'w1', 'sec_1', 'runner', 'run_1');
      `);
      await run(target);
      expect(
        (await pg.query("select id, plugin_installation_id from external_bridges where id = 'eb_legacy'"))
          .rows,
      ).toEqual([{ id: "eb_legacy", plugin_installation_id: null }]);
      await pg.exec(`
        insert into plugin_installations (id, workspace_id, slug, name, version, manifest_json, manifest_hash)
          values
            ('plg_1', 'w1', 'pulse', 'Pulse', '1.0.0', '{}'::jsonb, 'hash1'),
            ('plg_2', 'w2', 'pulse', 'Pulse W2', '1.0.0', '{}'::jsonb, 'hash2'),
            ('plg_old', 'w1', 'archived', 'Archived', '1.0.0', '{}'::jsonb, 'hash3');
      `);
      expect(
        (await pg.query("select id, provisioned_json from plugin_installations where id = 'plg_1'")).rows,
      ).toEqual([{ id: "plg_1", provisioned_json: { connectionIds: [], skillIds: [] } }]);
      await pg.exec(`
        update plugin_installations set uninstalled_at = now() where id = 'plg_old';
        insert into plugin_installations (id, workspace_id, slug, name, version, manifest_json, manifest_hash)
          values ('plg_reinstalled', 'w1', 'archived', 'Archived v2', '2.0.0', '{}'::jsonb, 'hash4');
        insert into plugin_kv (workspace_id, installation_id, key, value_json)
          values ('w1', 'plg_1', 'counters', '{"total":1}'::jsonb);
        insert into plugin_tokens (id, workspace_id, installation_id, name, token_hash, hint, expires_at)
          values ('ptok_1', 'w1', 'plg_1', 'Main', 'thash_1', '1234', now() + interval '30 days');
        insert into plugin_webhook_deliveries (id, workspace_id, installation_id, webhook_name, event_id, event_type, status, http_status)
          values ('pwd_1', 'w1', 'plg_1', 'crm', 'evt_1', 'issue.created', 'delivered', 200);
        insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id)
          values ('sg_plugin', 'w1', 'sec_1', 'plugin', 'plg_1');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, plugin_installation_id)
          values ('eb_plugin', 'w1', 'plugin', 'plugin_adapter', 'Telegram', 's', 'h2', 'plg_1');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
          values ('ec_plugin', 'w1', 'eb_plugin', 'plugin', 1, 'tg:1', '@alice');
      `);
      for (const bad of [
        "insert into plugin_installations (id, workspace_id, slug, name, version, manifest_json, manifest_hash) values ('plg_dup', 'w1', 'pulse', 'Dup', '1.0.0', '{}'::jsonb, 'h')",
        "insert into plugin_installations (id, workspace_id, slug, name, version, status, manifest_json, manifest_hash) values ('plg_bad_st', 'w1', 'bad-st', 'Bad', '1.0.0', 'broken', '{}'::jsonb, 'h')",
        "insert into plugin_installations (id, workspace_id, slug, name, version, manifest_json, manifest_hash) values ('plg_bad_mf', 'w1', 'bad-mf', 'Bad', '1.0.0', '[]'::jsonb, 'h')",
        "insert into plugin_installations (id, workspace_id, slug, name, version, manifest_json, manifest_hash, provisioned_json) values ('plg_bad_pr', 'w1', 'bad-pr', 'Bad', '1.0.0', '{}'::jsonb, 'h', '[]'::jsonb)",
        "insert into plugin_kv (workspace_id, installation_id, key, value_json) values ('w2', 'plg_1', 'x', '1'::jsonb)",
        "insert into plugin_tokens (id, workspace_id, installation_id, name, token_hash, hint, expires_at) values ('ptok_x', 'w2', 'plg_1', 'Cross', 'thash_x', '5678', now() + interval '1 day')",
        "insert into plugin_tokens (id, workspace_id, installation_id, name, token_hash, hint, expires_at) values ('ptok_dup', 'w1', 'plg_1', 'Dup', 'thash_1', '9999', now() + interval '1 day')",
        "insert into plugin_webhook_deliveries (id, workspace_id, installation_id, webhook_name, event_id, event_type, status) values ('pwd_x', 'w2', 'plg_1', 'crm', 'evt_2', 'issue.created', 'failed')",
        "insert into plugin_webhook_deliveries (id, workspace_id, installation_id, webhook_name, event_id, event_type, status) values ('pwd_bad', 'w1', 'plg_1', 'crm', 'evt_3', 'issue.created', 'queued')",
        "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, plugin_installation_id) values ('eb_cross', 'w1', 'plugin', 'plugin_adapter', 'Cross', 's', 'h3', 'plg_2')",
        "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash) values ('eb_bad_pair1', 'w1', 'plugin', 'uazapi', 'Bad', 's', 'h4')",
        "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash) values ('eb_bad_pair2', 'w1', 'whatsapp', 'plugin_adapter', 'Bad', 's', 'h5')",
        "insert into sector_grants (id, workspace_id, sector_id, resource_kind, resource_id) values ('sg_bad', 'w1', 'sec_1', 'unknown', 'x')",
      ]) {
        await expect(pg.exec(bad)).rejects.toThrow();
      }
      await pg.exec("delete from plugin_installations where id = 'plg_1'");
      expect(
        (
          await pg.query(
            "select workspace_id, plugin_installation_id from external_bridges where id = 'eb_plugin'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", plugin_installation_id: null }]);
      expect((await pg.query("select key from plugin_kv where installation_id = 'plg_1'")).rows).toHaveLength(
        0,
      );
      expect(
        (await pg.query("select id from plugin_tokens where installation_id = 'plg_1'")).rows,
      ).toHaveLength(0);
      expect(
        (await pg.query("select id from plugin_webhook_deliveries where installation_id = 'plg_1'")).rows,
      ).toHaveLength(0);
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0032 upgrades 0031 cleanly, defaults audience_mode and blocklist_json, and enforces audience_mode check", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0032_")) ?? "";
      expect(target).toStartWith("0032_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_legacy', 'w1', 'whatsapp', 'uazapi', 'Legacy', 's', 'h1');
      `);
      await run(target);
      expect(
        (
          await pg.query(
            "select id, audience_mode, blocklist_json from external_bridges where id = 'eb_legacy'",
          )
        ).rows,
      ).toEqual([{ id: "eb_legacy", audience_mode: "allowlist", blocklist_json: [] }]);
      await pg.exec(`
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, audience_mode, blocklist_json)
          values ('eb_open', 'w1', 'whatsapp', 'uazapi', 'Open', 's', 'h2', 'open', '["+5511999999999"]'::jsonb);
      `);
      expect(
        (
          await pg.query(
            "select id, audience_mode, blocklist_json from external_bridges where id = 'eb_open'",
          )
        ).rows,
      ).toEqual([{ id: "eb_open", audience_mode: "open", blocklist_json: ["+5511999999999"] }]);
      for (const [bad, code] of [
        [
          "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, audience_mode) values ('eb_bad', 'w1', 'whatsapp', 'uazapi', 'Bad', 's', 'h3', 'public')",
          "23514",
        ],
        [
          "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, audience_mode) values ('eb_null_mode', 'w1', 'whatsapp', 'uazapi', 'NullMode', 's', 'h4', null)",
          "23502",
        ],
        [
          "insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, blocklist_json) values ('eb_null_bl', 'w1', 'whatsapp', 'uazapi', 'NullBL', 's', 'h5', null)",
          "23502",
        ],
      ] as const) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code });
      }
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0033 upgrades 0032 cleanly, adds delivery ownership defaults, enforces checks and sets authorized_by_user_id null on user delete", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0033_")) ?? "";
      expect(target).toStartWith("0033_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into users (id, name, email) values ('u_auth', 'Auth', 'auth@desk.test');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_1', 'w1', 'whatsapp', 'uazapi', 'Main', 's', 'h1');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
          values ('ec_1', 'w1', 'eb_1', 'whatsapp', 1, 'k1', 'h1');
        insert into external_messages (id, workspace_id, conversation_id, bridge_id, destination_epoch, direction, sender_type, body, delivery_status)
          values ('em_legacy', 'w1', 'ec_1', 'eb_1', 1, 'outbound', 'agent', 'Hi', 'pending');
      `);
      await run(target);
      expect(
        (
          await pg.query(
            "select id, delivery_attempt, delivery_claim_token, delivery_attempts_json, authorized_by_user_id from external_messages where id = 'em_legacy'",
          )
        ).rows,
      ).toEqual([
        {
          id: "em_legacy",
          delivery_attempt: 0,
          delivery_claim_token: null,
          delivery_attempts_json: [],
          authorized_by_user_id: null,
        },
      ]);
      await pg.exec(`
        update external_messages
        set delivery_attempt = 2, delivery_claim_token = 'dcl_1', authorized_by_user_id = 'u_auth'
        where id = 'em_legacy';
      `);
      await pg.exec("delete from users where id = 'u_auth'");
      expect(
        (
          await pg.query(
            "select delivery_attempt, delivery_claim_token, authorized_by_user_id from external_messages where id = 'em_legacy'",
          )
        ).rows,
      ).toEqual([{ delivery_attempt: 2, delivery_claim_token: "dcl_1", authorized_by_user_id: null }]);
      for (const [bad, code] of [
        ["update external_messages set delivery_attempt = -1 where id = 'em_legacy'", "23514"],
        ["update external_messages set delivery_attempt = null where id = 'em_legacy'", "23502"],
        ["update external_messages set delivery_attempts_json = null where id = 'em_legacy'", "23502"],
        ["update external_messages set authorized_by_user_id = 'u_missing' where id = 'em_legacy'", "23503"],
      ] as const) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code });
      }
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0034 upgrades 0033 cleanly, adds desk_turns and desk_turn_attempts, and enforces active turn uniqueness", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = (await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json()) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0034_")) ?? "";
      expect(target).toStartWith("0034_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into sectors (id, workspace_id, name, slug) values ('sec_1', 'w1', 'Sales', 'sales');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, sector_id)
          values ('eb_1', 'w1', 'whatsapp', 'uazapi', 'Main', 's', 'h1', 'sec_1');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
          values ('ec_1', 'w1', 'eb_1', 'whatsapp', 1, 'k1', 'h1');
        insert into external_messages (id, workspace_id, conversation_id, bridge_id, destination_epoch, direction, sender_type, body, delivery_status)
          values ('em_legacy', 'w1', 'ec_1', 'eb_1', 1, 'inbound', 'contact', 'Hi', 'received');
      `);
      await run(target);
      expect(
        (
          await pg.query(
            "select inbound_seq, binding_revision, automation_generation from external_conversations where id = 'ec_1'",
          )
        ).rows,
      ).toEqual([{ inbound_seq: 0, binding_revision: 1, automation_generation: 1 }]);
      expect(
        (await pg.query("select inbound_seq, admission_status from external_messages where id = 'em_legacy'"))
          .rows,
      ).toEqual([{ inbound_seq: null, admission_status: null }]);
      await pg.exec(`
        insert into desk_turns (
          id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch,
          first_inbound_seq, last_inbound_seq, wanted_seq, status,
          available_at, max_wait_at, auto_reply_deadline_at
        ) values (
          'dtn_1', 'w1', 'sec_1', 'eb_1', 'ec_1', 1,
          1, 1, 1, 'pending', now(), now(), now()
        );
        insert into desk_turn_attempts (id, workspace_id, turn_id, attempt_no, status)
          values ('dta_1', 'w1', 'dtn_1', 1, 'ok');
      `);
      for (const [bad, code] of [
        [
          `insert into desk_turns (id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch, first_inbound_seq, last_inbound_seq, wanted_seq, claimed_seq, claim_token, lease_until, status, available_at, max_wait_at, auto_reply_deadline_at)
           values ('dtn_dup', 'w1', 'sec_1', 'eb_1', 'ec_1', 1, 2, 2, 2, 2, 'dtc_1', now(), 'running', now(), now(), now())`,
          "23505",
        ],
        [
          `insert into desk_turn_attempts (id, workspace_id, turn_id, attempt_no, status)
           values ('dta_dup', 'w1', 'dtn_1', 1, 'fenced')`,
          "23505",
        ],
        ["update external_messages set admission_status = 'bogus' where id = 'em_legacy'", "23514"],
        ["update external_messages set inbound_seq = 0 where id = 'em_legacy'", "23514"],
        ["update external_messages set admission_status = 'eligible' where id = 'em_legacy'", "23514"],
        [
          `insert into desk_turns (id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch, first_inbound_seq, last_inbound_seq, wanted_seq, status, available_at, max_wait_at, auto_reply_deadline_at)
           values ('dtn_bad_run', 'w1', 'sec_1', 'eb_1', 'ec_1', 1, 2, 2, 2, 'running', now(), now(), now())`,
          "23514",
        ],
        [`update desk_turns set last_inbound_seq = 3, wanted_seq = 2 where id = 'dtn_1'`, "23514"],
        [`update desk_turns set claimed_seq = 2, wanted_seq = 1 where id = 'dtn_1'`, "23514"],
      ] as const) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code });
      }
      await pg.exec("update desk_turns set status = 'done' where id = 'dtn_1'");
      await pg.exec(`
        insert into desk_turns (
          id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch,
          first_inbound_seq, last_inbound_seq, wanted_seq, status,
          available_at, max_wait_at, auto_reply_deadline_at
        ) values (
          'dtn_2', 'w1', 'sec_1', 'eb_1', 'ec_1', 1,
          2, 2, 2, 'pending', now(), now(), now()
        );
      `);
      await pg.exec("delete from sectors where id = 'sec_1'");
      expect((await pg.query("select sector_id from desk_turns where id = 'dtn_2'")).rows).toEqual([
        { sector_id: null },
      ]);
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0035 upgrades 0034 cleanly, adds channel truth, pause provenance, reply_to isolation and fromMe reconciliations", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = (await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json()) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0035_")) ?? "";
      expect(target).toStartWith("0035_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into users (id, name, email) values ('u_op', 'Op', 'op@desk.test');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_1', 'w1', 'whatsapp', 'uazapi', 'Main', 's', 'h1');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle, automation_generation)
          values
            ('ec_1', 'w1', 'eb_1', 'whatsapp', 1, 'k1', 'h1', 3),
            ('ec_2', 'w1', 'eb_1', 'whatsapp', 1, 'k2', 'h2', 1);
        insert into external_messages (id, workspace_id, conversation_id, bridge_id, destination_epoch, direction, sender_type, body, delivery_status, delivery_payload_json)
          values
            ('em_1', 'w1', 'ec_1', 'eb_1', 1, 'outbound', 'agent', 'Hello', 'sent', null),
            ('em_2', 'w1', 'ec_2', 'eb_1', 1, 'inbound', 'contact', 'Other', 'received', null),
            ('em_legacy_pending', 'w1', 'ec_1', 'eb_1', 1, 'outbound', 'agent', 'Legacy pending auto', 'pending', '{"expectedVersion":1,"target":"h1","isAutoReply":true}'::jsonb);
      `);
      await run(target);
      expect(
        (
          await pg.query(
            "select delivery_payload_json->>'expectedAutomationGeneration' as gen from external_messages where id = 'em_legacy_pending'",
          )
        ).rows,
      ).toEqual([{ gen: "3" }]);
      expect(
        (
          await pg.query(
            "select pause_reason, paused_at, pause_expires_at, paused_by_user_id, pause_sla_at, pause_sla_notified_at from external_conversations where id = 'ec_1'",
          )
        ).rows,
      ).toEqual([
        {
          pause_reason: null,
          paused_at: null,
          pause_expires_at: null,
          paused_by_user_id: null,
          pause_sla_at: null,
          pause_sla_notified_at: null,
        },
      ]);
      await pg.exec(`
        update external_messages set delivery_status = 'delivered', provider_message_id = 'wamid.1' where id = 'em_1';
        update external_messages set delivery_status = 'read' where id = 'em_1';
        insert into external_messages (id, workspace_id, conversation_id, bridge_id, destination_epoch, direction, sender_type, body, delivery_status, reply_to_external_message_id, reply_to_message_id)
          values ('em_reply', 'w1', 'ec_1', 'eb_1', 1, 'inbound', 'contact', 'Replying', 'received', 'wamid.1', 'em_1');
        update external_conversations set auto_reply_override = 'off', pause_reason = 'human_reply', paused_at = now(), pause_expires_at = now() + interval '1 hour', paused_by_user_id = 'u_op' where id = 'ec_1';
        insert into desk_from_me_reconciliations (id, workspace_id, bridge_id, conversation_id, destination_epoch, external_message_id, body, reconcile_after)
          values ('dfr_1', 'w1', 'eb_1', 'ec_1', 1, 'ext_fm_1', 'Hi from phone', now() + interval '15 seconds');
      `);
      for (const [bad, code] of [
        ["update external_conversations set pause_reason = 'bogus' where id = 'ec_1'", "23514"],
        [
          "update external_conversations set pause_reason = null, pause_expires_at = now() + interval '1 hour' where id = 'ec_1'",
          "23514",
        ],
        [
          "update external_conversations set pause_reason = 'operator', pause_expires_at = now() + interval '1 hour' where id = 'ec_1'",
          "23514",
        ],
        [
          "update external_conversations set pause_reason = 'handoff', pause_expires_at = now() + interval '1 hour' where id = 'ec_1'",
          "23514",
        ],
        ["update external_messages set reply_to_message_id = 'em_2' where id = 'em_reply'", "23503"],
        ["update external_messages set reply_to_message_id = 'em_reply' where id = 'em_reply'", "23514"],
        [
          "insert into desk_from_me_reconciliations (id, workspace_id, bridge_id, conversation_id, destination_epoch, external_message_id, body, reconcile_after) values ('dfr_dup', 'w1', 'eb_1', 'ec_1', 1, 'ext_fm_1', 'Dup', now())",
          "23505",
        ],
        ["update desk_from_me_reconciliations set status = 'bogus' where id = 'dfr_1'", "23514"],
        [
          "insert into desk_delivery_parts (id, workspace_id, bridge_id, conversation_id, message_id, destination_epoch, delivery_attempt, part_index, provider_message_id, delivery_status) values ('ddp_bad', 'w1', 'eb_1', 'ec_1', 'em_1', 1, 0, 0, 'p1', 'sent')",
          "23514",
        ],
        [
          "insert into desk_pending_status_events (id, workspace_id, bridge_id, destination_epoch, provider_message_id, status, expires_at) values ('dps_bad', 'w1', 'eb_1', 1, 'p1', 'bogus', now())",
          "23514",
        ],
      ] as const) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code });
      }
      await pg.exec("delete from users where id = 'u_op'");
      expect(
        (await pg.query("select paused_by_user_id from external_conversations where id = 'ec_1'")).rows,
      ).toEqual([{ paused_by_user_id: null }]);
      await pg.exec("delete from external_messages where id = 'em_1'");
      expect(
        (await pg.query("select reply_to_message_id from external_messages where id = 'em_reply'")).rows,
      ).toEqual([{ reply_to_message_id: null }]);
    } finally {
      await pg.close();
    }
  }, 20_000);

  test("0036 upgrades 0035 cleanly, adds desk_credential_health and enforces state, lease, open incident and uniqueness constraints", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = (await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json()) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0036_")) ?? "";
      expect(target).toStartWith("0036_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into credentials (id, workspace_id, label, provider, secret, key_preview)
          values ('cred_1', 'w1', 'Primary', 'openai', 'sealed', 'sk-...1234');
      `);
      await run(target);
      await pg.exec(`
        insert into desk_credential_health (id, workspace_id, credential_key, credential_id, credential_fingerprint)
          values ('dch_1', 'w1', 'openai:primary', 'cred_1', 'fp_1');
      `);
      expect(
        (
          await pg.query(
            "select credential_id, state, consecutive_failures, opened_at, incident_id, probe_token, probe_lease_until from desk_credential_health where id = 'dch_1'",
          )
        ).rows,
      ).toEqual([
        {
          credential_id: "cred_1",
          state: "healthy",
          consecutive_failures: 0,
          opened_at: null,
          incident_id: null,
          probe_token: null,
          probe_lease_until: null,
        },
      ]);
      await pg.exec(`
        update desk_credential_health
        set state = 'open', opened_at = now(), cooldown_until = now() + interval '5 minutes', incident_id = 'inc_1', consecutive_failures = 3
        where id = 'dch_1';
      `);
      expect(
        (
          await pg.query(
            "select state, incident_id, consecutive_failures from desk_credential_health where id = 'dch_1'",
          )
        ).rows,
      ).toEqual([{ state: "open", incident_id: "inc_1", consecutive_failures: 3 }]);
      await pg.exec(`
        update desk_credential_health
        set state = 'half_open', probe_token = 'prb_1', probe_lease_until = now() + interval '1 minute'
        where id = 'dch_1';
      `);
      expect(
        (await pg.query("select state, probe_token from desk_credential_health where id = 'dch_1'")).rows,
      ).toEqual([{ state: "half_open", probe_token: "prb_1" }]);
      for (const [bad, code] of [
        [
          "insert into desk_credential_health (id, workspace_id, credential_key, credential_fingerprint) values ('dch_dup', 'w1', 'openai:primary', 'fp_2')",
          "23505",
        ],
        ["update desk_credential_health set state = 'bogus' where id = 'dch_1'", "23514"],
        ["update desk_credential_health set consecutive_failures = -1 where id = 'dch_1'", "23514"],
        [
          "update desk_credential_health set state = 'half_open', probe_token = null, probe_lease_until = now() + interval '1 minute' where id = 'dch_1'",
          "23514",
        ],
        [
          "update desk_credential_health set state = 'half_open', probe_token = 'prb_2', probe_lease_until = null where id = 'dch_1'",
          "23514",
        ],
        [
          "update desk_credential_health set state = 'open', opened_at = null, incident_id = 'inc_1' where id = 'dch_1'",
          "23514",
        ],
        [
          "update desk_credential_health set state = 'open', opened_at = now(), incident_id = null where id = 'dch_1'",
          "23514",
        ],
        ["update desk_credential_health set credential_id = 'cred_missing' where id = 'dch_1'", "23503"],
      ] as const) {
        await expect(pg.exec(bad)).rejects.toMatchObject({ code });
      }
      await pg.exec("delete from credentials where id = 'cred_1'");
      expect(
        (await pg.query("select id, credential_id from desk_credential_health where id = 'dch_1'")).rows,
      ).toEqual([{ id: "dch_1", credential_id: null }]);
      await pg.exec("delete from workspaces where id = 'w1'");
      expect((await pg.query("select id from desk_credential_health where id = 'dch_1'")).rows).toEqual([]);
    } finally {
      await pg.close();
    }
  }, 30_000);

  test("0037 upgrades 0036 cleanly, adds desk_intents and enforces lifecycle, tenancy, run uniqueness and history on delete", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = (await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json()) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const target = tags.find((t) => t.startsWith("0037_")) ?? "";
      expect(target).toBe("0037_desk_intents");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      for (const n of [1, 2])
        await pg.exec(`
          insert into workspaces (id, name) values ('w${n}', 'W${n}');
          insert into sectors (id, workspace_id, name, slug) values ('sec_${n}', 'w${n}', 'Sales', 'sales');
          insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, sector_id)
            values ('eb_${n}', 'w${n}', 'whatsapp', 'uazapi', 'Main', 's', 'h${n}', 'sec_${n}');
          insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
            values ('ec_${n}', 'w${n}', 'eb_${n}', 'whatsapp', 1, 'k1', 'h1');
          insert into desk_turns (id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch, first_inbound_seq, last_inbound_seq, wanted_seq, status, available_at, max_wait_at, auto_reply_deadline_at)
            values ('dtn_${n}', 'w${n}', 'sec_${n}', 'eb_${n}', 'ec_${n}', 1, 1, 1, 1, 'pending', now(), now(), now());
          insert into processes (id, workspace_id, sector_id, name) values ('proc_${n}', 'w${n}', 'sec_${n}', 'Quote');
          insert into process_versions (id, workspace_id, process_id, n, spec_json, spec_hash, author)
            values ('pv_${n}', 'w${n}', 'proc_${n}', 1, '{}', 'h', '{"type":"person","id":"u1"}');
          insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger) values
            ('pr_${n}', 'w${n}', 'sec_${n}', 'proc_${n}', 1, 'desk'),
            ('pr_${n}_failed', 'w${n}', 'sec_${n}', 'proc_${n}', 1, 'desk');
        `);
      await run(target);
      await pg.exec(`
        insert into desk_intents (id, workspace_id, sector_id, bridge_id, conversation_id, turn_id, process_id) values
          ('din_ok', 'w1', 'sec_1', 'eb_1', 'ec_1', 'dtn_1', 'proc_1'),
          ('din_rejected', 'w1', 'sec_1', 'eb_1', 'ec_1', 'dtn_1', 'proc_1'),
          ('din_failed', 'w1', 'sec_1', 'eb_1', 'ec_1', 'dtn_1', 'proc_1'),
          ('din_open', 'w1', 'sec_1', 'eb_1', 'ec_1', 'dtn_1', 'proc_1'),
          ('din_w2', 'w2', 'sec_2', 'eb_2', 'ec_2', 'dtn_2', 'proc_2');
      `);
      expect(
        (
          await pg.query(
            "select destination_epoch, binding_revision, status, summary, fields_json, process_run_id, rejection_reason, error_code, notified_at, completed_at from desk_intents where id = 'din_ok'",
          )
        ).rows,
      ).toEqual([
        {
          destination_epoch: 1,
          binding_revision: 1,
          status: "requested",
          summary: "",
          fields_json: {},
          process_run_id: null,
          rejection_reason: null,
          error_code: null,
          notified_at: null,
          completed_at: null,
        },
      ]);
      expect(
        (await pg.query("select id from desk_intents where workspace_id = 'w1' and process_run_id is null"))
          .rows,
      ).toHaveLength(4);
      await pg.exec(`
        update desk_intents set status = 'started', process_run_id = 'pr_1' where id = 'din_ok';
        update desk_intents set status = 'started', process_run_id = 'pr_1_failed' where id = 'din_failed';
        update desk_intents set status = 'started', process_run_id = 'pr_2' where id = 'din_w2';
      `);
      expect(
        (
          await pg.query(
            "select id, status, process_run_id, completed_at from desk_intents where status = 'started' order by id",
          )
        ).rows,
      ).toEqual([
        { id: "din_failed", status: "started", process_run_id: "pr_1_failed", completed_at: null },
        { id: "din_ok", status: "started", process_run_id: "pr_1", completed_at: null },
        { id: "din_w2", status: "started", process_run_id: "pr_2", completed_at: null },
      ]);
      await pg.exec(`
        update desk_intents set status = 'completed', completed_at = now() where id = 'din_ok';
        update desk_intents set status = 'rejected', rejection_reason = 'process_paused', completed_at = now() where id = 'din_rejected';
        update desk_intents set status = 'failed', error_code = 'step_failed', completed_at = now() where id = 'din_failed';
      `);
      const settled =
        "select id, status, process_run_id, rejection_reason, error_code, completed_at is not null as done from desk_intents where workspace_id = 'w1' order by id";
      expect((await pg.query(settled)).rows).toEqual([
        {
          id: "din_failed",
          status: "failed",
          process_run_id: "pr_1_failed",
          rejection_reason: null,
          error_code: "step_failed",
          done: true,
        },
        {
          id: "din_ok",
          status: "completed",
          process_run_id: "pr_1",
          rejection_reason: null,
          error_code: null,
          done: true,
        },
        {
          id: "din_open",
          status: "requested",
          process_run_id: null,
          rejection_reason: null,
          error_code: null,
          done: false,
        },
        {
          id: "din_rejected",
          status: "rejected",
          process_run_id: null,
          rejection_reason: "process_paused",
          error_code: null,
          done: true,
        },
      ]);
      await pg.exec(`
        insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger)
          values ('pr_1_free', 'w1', 'sec_1', 'proc_1', 1, 'desk');
      `);
      for (const [code, constraint, change] of [
        ["23514", "desk_intents_status_chk", "status = 'bogus'"],
        ["23514", "desk_intents_revisions_chk", "destination_epoch = 0"],
        ["23514", "desk_intents_revisions_chk", "binding_revision = 0"],
        ["23514", "desk_intents_fields_chk", "fields_json = '[]'"],
        ["23514", "desk_intents_fields_chk", "fields_json = '\"text\"'"],
        ["23514", "desk_intents_requested_clean_chk", "process_run_id = 'pr_1_free'"],
        ["23514", "desk_intents_requested_clean_chk", "rejection_reason = 'r'"],
        ["23514", "desk_intents_requested_clean_chk", "error_code = 'e'"],
        ["23514", "desk_intents_terminal_chk", "completed_at = now()"],
        ["23514", "desk_intents_started_clean_chk", "status = 'started', rejection_reason = 'r'"],
        ["23514", "desk_intents_started_clean_chk", "status = 'started', error_code = 'e'"],
        ["23514", "desk_intents_terminal_chk", "status = 'started', completed_at = now()"],
        ["23514", "desk_intents_terminal_chk", "status = 'rejected', completed_at = now()"],
        ["23514", "desk_intents_terminal_chk", "status = 'rejected', rejection_reason = 'r'"],
        [
          "23514",
          "desk_intents_terminal_chk",
          "status = 'rejected', rejection_reason = 'r', completed_at = now(), process_run_id = 'pr_1_free'",
        ],
        [
          "23514",
          "desk_intents_terminal_chk",
          "status = 'completed', error_code = 'e', completed_at = now()",
        ],
        ["23514", "desk_intents_terminal_chk", "status = 'completed'"],
        [
          "23514",
          "desk_intents_terminal_chk",
          "status = 'failed', rejection_reason = 'r', completed_at = now()",
        ],
        ["23514", "desk_intents_terminal_chk", "status = 'failed', error_code = 'e'"],
        ["23514", "desk_intents_claim_chk", "claim_token = 'dic_1'"],
        ["23514", "desk_intents_claim_chk", "lease_until = now() + interval '1 minute'"],
        [
          "23514",
          "desk_intents_claim_chk",
          "status = 'started', process_run_id = 'pr_1_free', claim_token = 'dic_1', lease_until = now() + interval '1 minute'",
        ],
        ["23505", "desk_intents_process_run_uq", "status = 'started', process_run_id = 'pr_1'"],
        ["23503", "desk_intents_workspace_id_workspaces_id_fk", "workspace_id = 'w_missing'"],
        ["23503", "desk_intents_conversation_tenant_fk", "bridge_id = 'eb_2'"],
        ["23503", "desk_intents_conversation_tenant_fk", "conversation_id = 'ec_2'"],
        ["23503", "desk_intents_conversation_tenant_fk", "conversation_id = 'ec_missing'"],
        ["23503", "desk_intents_conversation_tenant_fk", "destination_epoch = 2"],
        ["23503", "desk_intents_sector_tenant_fk", "sector_id = 'sec_2'"],
        ["23503", "desk_intents_turn_tenant_fk", "turn_id = 'dtn_2'"],
        ["23503", "desk_intents_process_tenant_fk", "process_id = 'proc_2'"],
        ["23503", "desk_intents_process_run_tenant_fk", "status = 'started', process_run_id = 'pr_2_failed'"],
        ["23503", "desk_intents_process_run_tenant_fk", "status = 'started', process_run_id = 'pr_missing'"],
      ] as const) {
        const err = await pg.exec(`update desk_intents set ${change} where id = 'din_open'`).then(
          () => null,
          (e: { code?: string; constraint?: string }) => e,
        );
        expect({ change, code: err?.code, constraint: err?.constraint }).toEqual({
          change,
          code,
          constraint,
        });
      }
      const links =
        "select id, status, turn_id, process_run_id, process_id, sector_id from desk_intents where id = 'din_ok'";
      const row = {
        id: "din_ok",
        status: "completed",
        turn_id: "dtn_1",
        process_run_id: "pr_1",
        process_id: "proc_1",
        sector_id: "sec_1",
      };
      expect((await pg.query(links)).rows).toEqual([row]);
      await pg.exec(
        "update desk_intents set status = 'started', process_run_id = 'pr_1_free' where id = 'din_open'",
      );
      await pg.exec("delete from desk_turns where id = 'dtn_1'");
      expect((await pg.query(links)).rows).toEqual([{ ...row, turn_id: null }]);
      await pg.exec("delete from process_runs where workspace_id = 'w1'");
      expect((await pg.query(links)).rows).toEqual([{ ...row, turn_id: null, process_run_id: null }]);
      await pg.exec("delete from processes where id = 'proc_1'");
      expect((await pg.query(links)).rows).toEqual([
        { ...row, turn_id: null, process_run_id: null, process_id: null },
      ]);
      await pg.exec("delete from sectors where id = 'sec_1'");
      expect(
        (
          await pg.query(
            "select id, status, turn_id, process_run_id, process_id, sector_id from desk_intents where workspace_id = 'w1' order by id",
          )
        ).rows,
      ).toEqual(
        [
          ["din_failed", "failed"],
          ["din_ok", "completed"],
          ["din_open", "started"],
          ["din_rejected", "rejected"],
        ].map(([id, status]) => ({
          id,
          status,
          turn_id: null,
          process_run_id: null,
          process_id: null,
          sector_id: null,
        })),
      );
      await pg.exec("delete from workspaces where id = 'w2'");
      expect((await pg.query("select distinct workspace_id from desk_intents")).rows).toEqual([
        { workspace_id: "w1" },
      ]);
      await pg.exec("delete from workspaces where id = 'w1'");
      expect((await pg.query("select id from desk_intents")).rows).toEqual([]);
    } finally {
      await pg.close();
    }
  }, 30_000);

  test("0038 upgrades 0037 cleanly, adds desk_facts and attempt metadata, and enforces checks, active uniqueness, tenancy and history on delete", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = (await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json()) as {
        entries: { tag: string }[];
      };
      const tags = journal.entries.map((e) => e.tag);
      const run = async (tag: string) => {
        await pg.exec("begin");
        try {
          for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
            "--> statement-breakpoint",
          ))
            if (st.trim()) await pg.exec(st);
          await pg.exec("commit");
        } catch (err) {
          await pg.exec("rollback");
          throw err;
        }
      };
      const refusal = async (statement: string) => {
        const err = await pg.exec(statement).then(
          () => null,
          (e: { code?: string; constraint?: string }) => e,
        );
        return { statement, code: err?.code, constraint: err?.constraint };
      };
      const target = tags.find((t) => t.startsWith("0038_")) ?? "";
      expect(target).toBe("0038_desk_facts");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      for (const n of [1, 2])
        await pg.exec(`
          insert into workspaces (id, name) values ('w${n}', 'W${n}');
          insert into sectors (id, workspace_id, name, slug) values ('sec_${n}', 'w${n}', 'Sales', 'sales');
          insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, sector_id)
            values ('eb_${n}', 'w${n}', 'whatsapp', 'uazapi', 'Main', 's', 'h${n}', 'sec_${n}');
          insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle) values
            ('ec_${n}', 'w${n}', 'eb_${n}', 'whatsapp', 1, 'k1', 'h1'),
            ('ec_${n}_other', 'w${n}', 'eb_${n}', 'whatsapp', 1, 'k2', 'h2');
          insert into external_messages (id, workspace_id, conversation_id, bridge_id, destination_epoch, direction, sender_type, body, delivery_status) values
            ('em_${n}', 'w${n}', 'ec_${n}', 'eb_${n}', 1, 'inbound', 'contact', 'Hi', 'received'),
            ('em_${n}_other', 'w${n}', 'ec_${n}_other', 'eb_${n}', 1, 'inbound', 'contact', 'Hi', 'received');
          insert into desk_turns (id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch, first_inbound_seq, last_inbound_seq, wanted_seq, status, available_at, max_wait_at, auto_reply_deadline_at)
            values ('dtn_${n}', 'w${n}', 'sec_${n}', 'eb_${n}', 'ec_${n}', 1, 1, 1, 1, 'pending', now(), now(), now());
          insert into desk_turn_attempts (id, workspace_id, turn_id, attempt_no, status)
            values ('dta_${n}', 'w${n}', 'dtn_${n}', 1, 'ok');
        `);
      await run(target);

      await pg.exec(`
        insert into desk_turn_attempts (id, workspace_id, turn_id, attempt_no, status)
          values ('dta_new', 'w1', 'dtn_1', 2, 'ok');
      `);
      expect(
        (await pg.query("select id, meta_json from desk_turn_attempts where workspace_id = 'w1' order by id"))
          .rows,
      ).toEqual([
        { id: "dta_1", meta_json: {} },
        { id: "dta_new", meta_json: {} },
      ]);
      for (const bad of ["'[]'", "'123'", "'\"text\"'", "'null'"]) {
        const statement = `update desk_turn_attempts set meta_json = ${bad} where id = 'dta_1'`;
        expect(await refusal(statement)).toEqual({
          statement,
          code: "23514",
          constraint: "desk_turn_attempts_meta_chk",
        });
      }
      await expect(
        pg.exec("update desk_turn_attempts set meta_json = null where id = 'dta_1'"),
      ).rejects.toMatchObject({ code: "23502" });
      await pg.exec(
        `update desk_turn_attempts set meta_json = '{"signals":["repeated_question_detected"]}' where id = 'dta_1'`,
      );

      await pg.exec(`
        insert into desk_facts (id, workspace_id, bridge_id, conversation_id, kind, fact_key, value_text) values
          ('df_1', 'w1', 'eb_1', 'ec_1', 'lead_field', 'name', 'Maria'),
          ('df_question', 'w1', 'eb_1', 'ec_1', 'asked_question', 'name', 'Qual é o seu nome?'),
          ('df_preference', 'w1', 'eb_1', 'ec_1', 'preference', 'floor', 'High floor'),
          ('df_constraint', 'w1', 'eb_1', 'ec_1', 'constraint', 'pets', 'Has a dog'),
          ('df_other', 'w1', 'eb_1', 'ec_1_other', 'lead_field', 'name', 'João'),
          ('df_w2', 'w2', 'eb_2', 'ec_2', 'lead_field', 'name', 'Ana');
      `);
      expect(
        (
          await pg.query(
            "select destination_epoch, status, asked_count, source_message_id, source_turn_id, created_at is not null as created, updated_at is not null as updated from desk_facts where id = 'df_1'",
          )
        ).rows,
      ).toEqual([
        {
          destination_epoch: 1,
          status: "active",
          asked_count: 0,
          source_message_id: null,
          source_turn_id: null,
          created: true,
          updated: true,
        },
      ]);

      await pg.exec(`
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle)
          values ('ec_1b', 'w1', 'eb_1', 'whatsapp', 1, 'k1b', 'h1b');
        insert into desk_turns (id, workspace_id, sector_id, bridge_id, conversation_id, destination_epoch, first_inbound_seq, last_inbound_seq, wanted_seq, status, available_at, max_wait_at, auto_reply_deadline_at)
          values ('dtn_1b', 'w1', 'sec_1', 'eb_1', 'ec_1b', 1, 1, 1, 1, 'pending', now(), now(), now());
      `);
      for (const [code, constraint, change] of [
        ["23514", "desk_facts_kind_chk", "kind = 'bogus'"],
        ["23514", "desk_facts_status_chk", "status = 'bogus'"],
        ["23514", "desk_facts_epoch_chk", "destination_epoch = 0"],
        ["23514", "desk_facts_key_nonempty_chk", "fact_key = ''"],
        ["23514", "desk_facts_key_nonempty_chk", "fact_key = '   '"],
        ["23514", "desk_facts_asked_count_chk", "asked_count = -1"],
        ["23503", "desk_facts_workspace_id_workspaces_id_fk", "workspace_id = 'w_missing'"],
        ["23503", "desk_facts_conversation_tenant_fk", "conversation_id = 'ec_2'"],
        ["23503", "desk_facts_conversation_tenant_fk", "conversation_id = 'ec_missing'"],
        ["23503", "desk_facts_conversation_tenant_fk", "bridge_id = 'eb_2'"],
        ["23503", "desk_facts_conversation_tenant_fk", "destination_epoch = 2"],
        ["23503", "desk_facts_source_msg_tenant_fk", "source_message_id = 'em_2'"],
        ["23503", "desk_facts_source_msg_tenant_fk", "source_message_id = 'em_1_other'"],
        ["23503", "desk_facts_source_msg_tenant_fk", "source_message_id = 'em_missing'"],
        ["23503", "desk_facts_source_turn_tenant_fk", "source_turn_id = 'dtn_2'"],
        ["23503", "desk_facts_source_turn_tenant_fk", "source_turn_id = 'dtn_1b'"],
        ["23503", "desk_facts_source_turn_tenant_fk", "source_turn_id = 'dtn_missing'"],
      ] as const) {
        const statement = `update desk_facts set ${change} where id = 'df_1'`;
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }
      await pg.exec("begin");
      await pg.exec("alter table desk_facts drop constraint desk_facts_conversation_tenant_fk");
      const crossBridge = "update desk_facts set bridge_id = 'eb_2' where id = 'df_1'";
      expect(await refusal(crossBridge)).toEqual({
        statement: crossBridge,
        code: "23503",
        constraint: "desk_facts_bridge_tenant_fk",
      });
      await pg.exec("rollback");

      const insertName = (id: string, status: string) =>
        `insert into desk_facts (id, workspace_id, bridge_id, conversation_id, kind, fact_key, value_text, status)
         values ('${id}', 'w1', 'eb_1', 'ec_1', 'lead_field', 'name', 'Old', '${status}')`;
      const duplicate = insertName("df_dup", "active");
      const activeTwice = { code: "23505", constraint: "desk_facts_active_conv_kind_key_uq" };
      expect(await refusal(duplicate)).toEqual({ statement: duplicate, ...activeTwice });
      for (const [id, status] of [
        ["df_answered_1", "answered"],
        ["df_answered_2", "answered"],
        ["df_superseded_1", "superseded"],
        ["df_superseded_2", "superseded"],
      ] as const)
        await pg.exec(insertName(id, status));
      const reactivated = "update desk_facts set status = 'active' where id = 'df_answered_1'";
      expect(await refusal(reactivated)).toEqual({ statement: reactivated, ...activeTwice });
      expect(
        (
          await pg.query(
            "select status, count(*)::int as n from desk_facts where conversation_id = 'ec_1' and kind = 'lead_field' and fact_key = 'name' group by status order by status",
          )
        ).rows,
      ).toEqual([
        { status: "active", n: 1 },
        { status: "answered", n: 2 },
        { status: "superseded", n: 2 },
      ]);

      await pg.exec(
        "update desk_facts set source_message_id = 'em_1', source_turn_id = 'dtn_1' where id = 'df_1'",
      );
      const links =
        "select id, workspace_id, conversation_id, value_text, source_message_id, source_turn_id from desk_facts where id = 'df_1'";
      const row = {
        id: "df_1",
        workspace_id: "w1",
        conversation_id: "ec_1",
        value_text: "Maria",
        source_message_id: "em_1",
        source_turn_id: "dtn_1",
      };
      expect((await pg.query(links)).rows).toEqual([row]);
      await pg.exec("delete from external_messages where id = 'em_1'");
      expect((await pg.query(links)).rows).toEqual([{ ...row, source_message_id: null }]);
      await pg.exec("delete from desk_turns where id = 'dtn_1'");
      expect((await pg.query(links)).rows).toEqual([
        { ...row, source_message_id: null, source_turn_id: null },
      ]);
      await pg.exec("delete from external_conversations where id = 'ec_1'");
      expect((await pg.query("select id from desk_facts order by id")).rows).toEqual([
        { id: "df_other" },
        { id: "df_w2" },
      ]);
      await pg.exec("delete from workspaces where id = 'w1'");
      expect((await pg.query("select id from desk_facts")).rows).toEqual([{ id: "df_w2" }]);
    } finally {
      await pg.close();
    }
  }, 30_000);

  const drifts = [
    ["a disabled trigger", "alter table browser_log_entries disable trigger user"],
    ["a column collation", 'alter table browser_log_entries alter column url type text collate "C"'],
  ] as const;
  for (const [what, statement] of drifts) {
    test(`notices ${what}`, async () => {
      const pg = new PGlite({ extensions: { pg_trgm } });
      try {
        await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
        const query = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
        const before = await readCatalog(query);
        await pg.exec(statement);
        expect(await readCatalog(query)).not.toEqual(before);
      } finally {
        await pg.close();
      }
    });
  }

  test("tells apart collations of the same name in different schemas", async () => {
    const pg = new PGlite();
    try {
      await pg.exec(`create schema a; create schema b;
        create collation a.same from "C"; create collation b.same from "C";
        create table t (v text collate a.same)`);
      const query = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
      const before = await readCatalog(query);
      await pg.exec("alter table t alter column v type text collate b.same");
      expect(await readCatalog(query)).not.toEqual(before);
    } finally {
      await pg.close();
    }
  });

  // Disposable CI Postgres only: applies migrations directly.
  const url = process.env.VANR_TEST_POSTGRES_URL;
  test.skipIf(!url)("builds the expected catalog on Postgres", async () => {
    // openDb applies the migrations; its client is not exposed, so a second one reads the catalog.
    const { close } = await openDb({ kind: "postgres", url: url ?? "" });
    await close();
    const sql = postgres(url ?? "", { max: 1, onnotice: () => {} });
    try {
      await expectFixture(async (text) => [...(await sql.unsafe(text))], additions);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
