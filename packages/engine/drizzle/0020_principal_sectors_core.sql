ALTER TABLE "sector_grants" DROP CONSTRAINT "sector_grants_kind_chk";--> statement-breakpoint
ALTER TABLE "routines" DROP CONSTRAINT "routines_sector_tenant_fk";
--> statement-breakpoint
DROP INDEX "network_requests_open_uq";--> statement-breakpoint
ALTER TABLE "runner_secrets" DROP CONSTRAINT "runner_secrets_agent_id_runner_id_name_pk";--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_usage" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ALTER COLUMN "agent_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "sector_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_usage" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "network_requests" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "runner_secrets" ADD COLUMN "id" text;--> statement-breakpoint
UPDATE "runner_secrets" SET "id" = md5("agent_id" || ':' || "runner_id" || ':' || "name") WHERE "id" IS NULL;--> statement-breakpoint
ALTER TABLE "runner_secrets" ALTER COLUMN "id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_secrets" ADD CONSTRAINT "runner_secrets_pkey" PRIMARY KEY ("id");--> statement-breakpoint
ALTER TABLE "runner_secrets" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "secret_prompts" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "sector_grants" ADD COLUMN "policy_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sectors" ADD COLUMN "execution_profile_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_usage" ADD CONSTRAINT "integration_usage_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD CONSTRAINT "browser_interventions_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_requests" ADD CONSTRAINT "network_requests_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_secrets" ADD CONSTRAINT "runner_secrets_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_prompts" ADD CONSTRAINT "secret_prompts_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_usage_sector_idx" ON "integration_usage" USING btree ("sector_id","resource_id","kind","at") WHERE sector_id is not null;--> statement-breakpoint
CREATE INDEX "browser_log_entries_sector_idx" ON "browser_log_entries" USING btree ("sector_id","at") WHERE sector_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "network_requests_open_uq" ON "network_requests" USING btree ("agent_id",coalesce("sector_id", ''),"domain") WHERE "network_requests"."status" in ('pending', 'allowed');--> statement-breakpoint
ALTER TABLE "runner_secrets" ADD CONSTRAINT "runner_secrets_scope_uq" UNIQUE NULLS NOT DISTINCT("agent_id","runner_id","name","sector_id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_actor_chk" CHECK ("runs"."agent_id" is not null or "runs"."sector_id" is not null);--> statement-breakpoint
ALTER TABLE "integration_usage" ADD CONSTRAINT "integration_usage_actor_chk" CHECK ("integration_usage"."agent_id" is not null or "integration_usage"."sector_id" is not null);--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_policy_chk" CHECK (jsonb_typeof("sector_grants"."policy_json") = 'object');--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_kind_chk" CHECK ("sector_grants"."resource_kind" in ('agent', 'connection', 'credential', 'data_source', 'database', 'mail_connection', 'runner', 'runner_folder'));--> statement-breakpoint
ALTER TABLE "sectors" ADD CONSTRAINT "sectors_execution_profile_chk" CHECK (jsonb_typeof("sectors"."execution_profile_json") = 'object');--> statement-breakpoint
ALTER TABLE "routines" ADD CONSTRAINT "routines_actor_chk" CHECK ("routines"."agent_id" is not null or ("routines"."sector_id" is not null and "routines"."target"->>'kind' = 'process'));