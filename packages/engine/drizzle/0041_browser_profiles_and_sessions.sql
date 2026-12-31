CREATE TABLE "browser_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"profile_key" text NOT NULL,
	"label" text NOT NULL,
	"portal_domains" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"headed" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_profiles_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "browser_profiles_workspace_sector_runner_id_uq" UNIQUE("workspace_id","sector_id","runner_id","id"),
	CONSTRAINT "browser_profiles_workspace_sector_key_uq" UNIQUE("workspace_id","sector_id","profile_key"),
	CONSTRAINT "browser_profiles_profile_key_chk" CHECK ("browser_profiles"."profile_key" ~ '^[a-zA-Z0-9_-]{1,64}$'),
	CONSTRAINT "browser_profiles_label_nonempty_chk" CHECK (length(btrim("browser_profiles"."label")) > 0),
	CONSTRAINT "browser_profiles_status_chk" CHECK ("browser_profiles"."status" in ('active', 'archived', 'disabled')),
	CONSTRAINT "browser_profiles_portal_domains_chk" CHECK (jsonb_typeof("browser_profiles"."portal_domains") = 'array')
);
--> statement-breakpoint
CREATE TABLE "browser_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"generation" integer NOT NULL,
	"holder_run_id" text,
	"headed" boolean DEFAULT false NOT NULL,
	"page_fingerprint" text,
	"human_wait_until" timestamp with time zone,
	"acquired_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "browser_sessions_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "browser_sessions_profile_generation_uq" UNIQUE("profile_id","generation"),
	CONSTRAINT "browser_sessions_generation_chk" CHECK ("browser_sessions"."generation" >= 1),
	CONSTRAINT "browser_sessions_state_chk" CHECK ("browser_sessions"."state" in ('active', 'waiting_human', 'released', 'expired')),
	CONSTRAINT "browser_sessions_expires_after_acquired_chk" CHECK ("browser_sessions"."expires_at" > "browser_sessions"."acquired_at"),
	CONSTRAINT "browser_sessions_released_at_chk" CHECK (("browser_sessions"."state" in ('active', 'waiting_human') and "browser_sessions"."released_at" is null) or ("browser_sessions"."state" in ('released', 'expired') and "browser_sessions"."released_at" is not null)),
	CONSTRAINT "browser_sessions_human_wait_until_chk" CHECK ("browser_sessions"."state" <> 'waiting_human' or "browser_sessions"."human_wait_until" is not null)
);
--> statement-breakpoint
ALTER TABLE "browser_interventions" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "process_run_id" text;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "step_id" text;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "profile_id" text;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "lease_id" text;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD COLUMN "process_run_id" text;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD COLUMN "step_id" text;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD COLUMN "profile_id" text;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_runner_tenant_fk" FOREIGN KEY ("workspace_id","runner_id") REFERENCES "public"."runners"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_profile_tenant_fk" FOREIGN KEY ("workspace_id","sector_id","runner_id","profile_id") REFERENCES "public"."browser_profiles"("workspace_id","sector_id","runner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_sessions" ADD CONSTRAINT "browser_sessions_runner_tenant_fk" FOREIGN KEY ("workspace_id","runner_id") REFERENCES "public"."runners"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "browser_profiles_workspace_sector_idx" ON "browser_profiles" USING btree ("workspace_id","sector_id","status");--> statement-breakpoint
CREATE INDEX "browser_profiles_workspace_runner_idx" ON "browser_profiles" USING btree ("workspace_id","runner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "browser_sessions_one_open_per_profile_uq" ON "browser_sessions" USING btree ("profile_id") WHERE state in ('active', 'waiting_human');--> statement-breakpoint
CREATE INDEX "browser_sessions_open_runner_idx" ON "browser_sessions" USING btree ("workspace_id","runner_id") WHERE state in ('active', 'waiting_human');--> statement-breakpoint
CREATE INDEX "browser_sessions_workspace_sector_acquired_idx" ON "browser_sessions" USING btree ("workspace_id","sector_id","acquired_at");--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD CONSTRAINT "browser_interventions_profile_tenant_fk" FOREIGN KEY ("workspace_id","profile_id") REFERENCES "public"."browser_profiles"("workspace_id","id") ON DELETE set null ("profile_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD CONSTRAINT "browser_interventions_lease_tenant_fk" FOREIGN KEY ("workspace_id","lease_id") REFERENCES "public"."browser_sessions"("workspace_id","id") ON DELETE set null ("lease_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "browser_interventions_process_run_idx" ON "browser_interventions" USING btree ("workspace_id","process_run_id") WHERE process_run_id is not null;--> statement-breakpoint
CREATE INDEX "browser_log_entries_process_run_idx" ON "browser_log_entries" USING btree ("workspace_id","process_run_id","at") WHERE process_run_id is not null;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD CONSTRAINT "browser_interventions_owner_chk" CHECK ("browser_interventions"."agent_id" is not null or "browser_interventions"."sector_id" is not null);--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD CONSTRAINT "browser_log_entries_owner_chk" CHECK ("browser_log_entries"."agent_id" is not null or "browser_log_entries"."sector_id" is not null);