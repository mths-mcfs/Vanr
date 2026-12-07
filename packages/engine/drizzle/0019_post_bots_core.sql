CREATE TABLE "knowledge_watchers" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"page_id" text,
	"database_id" text NOT NULL,
	"name" text NOT NULL,
	"query_json" jsonb NOT NULL,
	"assertion_json" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_checked_at" timestamp with time zone,
	"last_value_json" jsonb,
	"last_fired_at" timestamp with time zone,
	"fire_count" integer DEFAULT 0 NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_watchers_status_chk" CHECK ("knowledge_watchers"."status" in ('active', 'paused', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "decision_items" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"process_run_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"effect" text,
	"subject_kind" text,
	"subject_id" text,
	"approval_id" text,
	"payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolution_json" jsonb,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"dedupe_key" text,
	"due_at" timestamp with time zone,
	"created_by" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_items_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "decision_items_kind_chk" CHECK ("decision_items"."kind" in ('action_approval', 'knowledge_gap', 'wiki_promote_conflict', 'cross_sector_debate', 'premise_challenged', 'process_ask', 'desk_handoff')),
	CONSTRAINT "decision_items_status_chk" CHECK ("decision_items"."status" in ('pending', 'resolved', 'dismissed', 'expired', 'canceled')),
	CONSTRAINT "decision_items_approval_chk" CHECK ("decision_items"."kind" <> 'action_approval' or "decision_items"."approval_id" is not null),
	CONSTRAINT "decision_items_process_run_sector_chk" CHECK ("decision_items"."process_run_id" is null or "decision_items"."sector_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "domain_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"type" text NOT NULL,
	"subject_kind" text,
	"subject_id" text,
	"payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor" jsonb,
	"untrusted" boolean DEFAULT false NOT NULL,
	"source" text,
	"dedupe_key" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"claimed_by" text,
	"delivered_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"delivered_at" timestamp with time zone,
	"last_error" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_events_status_chk" CHECK ("domain_events"."status" in ('pending', 'processing', 'delivered', 'dead'))
);
--> statement-breakpoint
CREATE TABLE "process_run_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"step_id" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"input_json" jsonb,
	"output_json" jsonb,
	"error" text,
	"effect_key" text,
	"agent_run_id" text,
	"decision_item_id" text,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "process_run_steps_status_chk" CHECK ("process_run_steps"."status" in ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'canceled'))
);
--> statement-breakpoint
CREATE TABLE "process_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"process_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"mode" text DEFAULT 'live' NOT NULL,
	"trigger" text NOT NULL,
	"routine_id" text,
	"routine_execution_id" text,
	"source_event_id" text,
	"dedupe_key" text,
	"workflow_id" text,
	"input_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output_json" jsonb,
	"wait_json" jsonb,
	"wait_until" timestamp with time zone,
	"would_do" jsonb,
	"error" text,
	"error_code" text,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"started_by" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "process_runs_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "process_runs_workspace_sector_id_uq" UNIQUE("workspace_id","sector_id","id"),
	CONSTRAINT "process_runs_status_chk" CHECK ("process_runs"."status" in ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'canceled')),
	CONSTRAINT "process_runs_mode_chk" CHECK ("process_runs"."mode" in ('live', 'dry_run')),
	CONSTRAINT "process_runs_trigger_chk" CHECK ("process_runs"."trigger" in ('manual', 'routine', 'event', 'desk', 'coordinator', 'decision'))
);
--> statement-breakpoint
CREATE TABLE "process_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"process_id" text NOT NULL,
	"n" integer NOT NULL,
	"spec_json" jsonb NOT NULL,
	"spec_hash" text NOT NULL,
	"author" jsonb NOT NULL,
	"note" text,
	"restored_from" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "process_versions_workspace_process_n_uq" UNIQUE("workspace_id","process_id","n")
);
--> statement-breakpoint
CREATE TABLE "processes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"paused_reason" text,
	"version" integer,
	"draft_spec_json" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processes_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "processes_workspace_sector_id_uq" UNIQUE("workspace_id","sector_id","id"),
	CONSTRAINT "processes_status_chk" CHECK ("processes"."status" in ('draft', 'active', 'paused', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "sector_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"mode" text DEFAULT 'use' NOT NULL,
	"created_by" text,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sector_grants_kind_chk" CHECK ("sector_grants"."resource_kind" in ('agent', 'connection', 'credential', 'database', 'mail_connection', 'runner', 'runner_folder')),
	CONSTRAINT "sector_grants_mode_chk" CHECK ("sector_grants"."mode" in ('read', 'use', 'write'))
);
--> statement-breakpoint
CREATE TABLE "sector_members" (
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sector_members_sector_id_user_id_pk" PRIMARY KEY("sector_id","user_id"),
	CONSTRAINT "sector_members_role_chk" CHECK ("sector_members"."role" in ('lead', 'member'))
);
--> statement-breakpoint
CREATE TABLE "sectors" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"paused_reason" text,
	"paused_by" text,
	"paused_at" timestamp with time zone,
	"budget_per_month_usd" double precision,
	"budget_notice" text,
	"policy_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sectors_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "sectors_status_chk" CHECK ("sectors"."status" in ('active', 'paused'))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "is_primary" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "process_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "process_run_id" text;--> statement-breakpoint
ALTER TABLE "db_databases" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "doc_kind" text DEFAULT 'doc' NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "doc_status" text DEFAULT 'draft' NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "policy_spec_json" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "intake_process_id" text;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "outbound_persona_json" jsonb;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "desk_config_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "gate_decisions" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "usage_lines" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_workspace_scope_id_uq" UNIQUE("workspace_id","scope","id");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_workspace_sector_id_uq" UNIQUE("workspace_id","sector_id","id");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_workspace_process_id_uq" UNIQUE("workspace_id","process_id","id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "db_databases" ADD CONSTRAINT "db_databases_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "knowledge_watchers" ADD CONSTRAINT "knowledge_watchers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_watchers" ADD CONSTRAINT "knowledge_watchers_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_watchers" ADD CONSTRAINT "knowledge_watchers_page_tenant_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."knowledge_pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_watchers" ADD CONSTRAINT "knowledge_watchers_database_tenant_fk" FOREIGN KEY ("workspace_id","database_id") REFERENCES "public"."db_databases"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_items" ADD CONSTRAINT "decision_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_items" ADD CONSTRAINT "decision_items_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_items" ADD CONSTRAINT "decision_items_approval_tenant_fk" FOREIGN KEY ("workspace_id","approval_id") REFERENCES "public"."approvals"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_items" ADD CONSTRAINT "decision_items_process_run_sector_fk" FOREIGN KEY ("workspace_id","sector_id","process_run_id") REFERENCES "public"."process_runs"("workspace_id","sector_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_events" ADD CONSTRAINT "domain_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_events" ADD CONSTRAINT "domain_events_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_run_steps" ADD CONSTRAINT "process_run_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_run_steps" ADD CONSTRAINT "process_run_steps_run_tenant_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."process_runs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_run_steps" ADD CONSTRAINT "process_run_steps_agent_run_tenant_fk" FOREIGN KEY ("workspace_id","agent_run_id") REFERENCES "public"."runs"("workspace_id","id") ON DELETE set null ("agent_run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_run_steps" ADD CONSTRAINT "process_run_steps_decision_tenant_fk" FOREIGN KEY ("workspace_id","decision_item_id") REFERENCES "public"."decision_items"("workspace_id","id") ON DELETE set null ("decision_item_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_runs" ADD CONSTRAINT "process_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_runs" ADD CONSTRAINT "process_runs_process_sector_fk" FOREIGN KEY ("workspace_id","sector_id","process_id") REFERENCES "public"."processes"("workspace_id","sector_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_runs" ADD CONSTRAINT "process_runs_version_fk" FOREIGN KEY ("workspace_id","process_id","version") REFERENCES "public"."process_versions"("workspace_id","process_id","n") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_versions" ADD CONSTRAINT "process_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_versions" ADD CONSTRAINT "process_versions_process_tenant_fk" FOREIGN KEY ("workspace_id","process_id") REFERENCES "public"."processes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "processes" ADD CONSTRAINT "processes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "processes" ADD CONSTRAINT "processes_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sector_members" ADD CONSTRAINT "sector_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sector_members" ADD CONSTRAINT "sector_members_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sector_members" ADD CONSTRAINT "sector_members_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sectors" ADD CONSTRAINT "sectors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_watchers_active_idx" ON "knowledge_watchers" USING btree ("workspace_id","database_id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "decision_items_dedupe_uq" ON "decision_items" USING btree ("workspace_id","dedupe_key") WHERE dedupe_key is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "decision_items_approval_uq" ON "decision_items" USING btree ("approval_id") WHERE approval_id is not null;--> statement-breakpoint
CREATE INDEX "decision_items_queue_idx" ON "decision_items" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "decision_items_sector_idx" ON "decision_items" USING btree ("workspace_id","sector_id","status") WHERE sector_id is not null;--> statement-breakpoint
CREATE INDEX "decision_items_run_idx" ON "decision_items" USING btree ("process_run_id") WHERE process_run_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "domain_events_dedupe_uq" ON "domain_events" USING btree ("workspace_id","dedupe_key") WHERE dedupe_key is not null;--> statement-breakpoint
CREATE INDEX "domain_events_pending_idx" ON "domain_events" USING btree ("available_at") WHERE status in ('pending', 'processing');--> statement-breakpoint
CREATE INDEX "domain_events_type_idx" ON "domain_events" USING btree ("workspace_id","type","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "process_run_steps_attempt_uq" ON "process_run_steps" USING btree ("run_id","step_id","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "process_runs_dedupe_uq" ON "process_runs" USING btree ("process_id","dedupe_key") WHERE dedupe_key is not null;--> statement-breakpoint
CREATE INDEX "process_runs_process_idx" ON "process_runs" USING btree ("process_id","created_at");--> statement-breakpoint
CREATE INDEX "process_runs_sector_status_idx" ON "process_runs" USING btree ("workspace_id","sector_id","status");--> statement-breakpoint
CREATE INDEX "process_runs_active_idx" ON "process_runs" USING btree ("status","updated_at") WHERE status in ('queued', 'running', 'waiting');--> statement-breakpoint
CREATE INDEX "process_runs_wait_idx" ON "process_runs" USING btree ("wait_until") WHERE status = 'waiting' and wait_until is not null;--> statement-breakpoint
CREATE INDEX "processes_sector_idx" ON "processes" USING btree ("workspace_id","sector_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sector_grants_active_uq" ON "sector_grants" USING btree ("sector_id","resource_kind","resource_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "sector_grants_resource_idx" ON "sector_grants" USING btree ("workspace_id","resource_kind","resource_id");--> statement-breakpoint
CREATE INDEX "sector_members_user_idx" ON "sector_members" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sectors_slug_uq" ON "sectors" USING btree ("workspace_id","slug") WHERE archived_at is null;--> statement-breakpoint
CREATE INDEX "sectors_workspace_idx" ON "sectors" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_process_sector_fk" FOREIGN KEY ("workspace_id","sector_id","process_id") REFERENCES "public"."processes"("workspace_id","sector_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_superseded_scope_fk" FOREIGN KEY ("workspace_id","scope","superseded_by") REFERENCES "public"."memories"("workspace_id","scope","id") ON DELETE set null ("superseded_by") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_superseded_sector_fk" FOREIGN KEY ("workspace_id","sector_id","superseded_by") REFERENCES "public"."memories"("workspace_id","sector_id","id") ON DELETE set null ("superseded_by") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_superseded_process_fk" FOREIGN KEY ("workspace_id","process_id","superseded_by") REFERENCES "public"."memories"("workspace_id","process_id","id") ON DELETE set null ("superseded_by") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_process_run_sector_fk" FOREIGN KEY ("workspace_id","sector_id","process_run_id") REFERENCES "public"."process_runs"("workspace_id","sector_id","id") ON DELETE set null ("process_run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "db_databases" ADD CONSTRAINT "db_databases_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_intake_process_fk" FOREIGN KEY ("workspace_id","sector_id","intake_process_id") REFERENCES "public"."processes"("workspace_id","sector_id","id") ON DELETE set null ("intake_process_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_intake_process_tenant_fk" FOREIGN KEY ("workspace_id","intake_process_id") REFERENCES "public"."processes"("workspace_id","id") ON DELETE set null ("intake_process_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gate_decisions" ADD CONSTRAINT "gate_decisions_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_lines" ADD CONSTRAINT "usage_lines_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agents_primary_uq" ON "agents" USING btree ("workspace_id") WHERE is_primary;--> statement-breakpoint
CREATE UNIQUE INDEX "memories_sector_path_uq" ON "memories" USING btree ("workspace_id","sector_id","path") WHERE scope = 'sector' and archived = false and path is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "memories_process_path_uq" ON "memories" USING btree ("workspace_id","process_id","path") WHERE scope = 'process' and archived = false and path is not null;--> statement-breakpoint
CREATE INDEX "memories_sector_idx" ON "memories" USING btree ("workspace_id","sector_id","process_id") WHERE sector_id is not null;--> statement-breakpoint
CREATE INDEX "runs_process_run_idx" ON "runs" USING btree ("process_run_id") WHERE process_run_id is not null;--> statement-breakpoint
CREATE INDEX "knowledge_pages_doc_idx" ON "knowledge_pages" USING btree ("workspace_id","doc_kind","doc_status");--> statement-breakpoint
CREATE INDEX "knowledge_pages_sector_idx" ON "knowledge_pages" USING btree ("workspace_id","sector_id") WHERE sector_id is not null;--> statement-breakpoint
CREATE INDEX "usage_lines_sector_idx" ON "usage_lines" USING btree ("sector_id","at") WHERE sector_id is not null;--> statement-breakpoint
CREATE INDEX "routines_sector_idx" ON "routines" USING btree ("workspace_id","sector_id") WHERE sector_id is not null;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_scope_owner_chk" CHECK (("memories"."scope" in ('agent', 'person', 'workspace') and "memories"."sector_id" is null and "memories"."process_id" is null) or ("memories"."scope" = 'sector' and "memories"."sector_id" is not null and "memories"."process_id" is null and "memories"."agent_id" is null and "memories"."owner_user_id" is null) or ("memories"."scope" = 'process' and "memories"."sector_id" is not null and "memories"."process_id" is not null and "memories"."agent_id" is null and "memories"."owner_user_id" is null));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_process_run_sector_chk" CHECK ("runs"."process_run_id" is null or "runs"."sector_id" is not null);--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_doc_kind_chk" CHECK ("knowledge_pages"."doc_kind" in ('doc', 'policy', 'faq_external'));--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_doc_status_chk" CHECK ("knowledge_pages"."doc_status" in ('draft', 'official', 'archived'));