CREATE TABLE "ai_execution_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"label" text NOT NULL,
	"kind" text NOT NULL,
	"sharing" text DEFAULT 'personal' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"owner_user_id" text NOT NULL,
	"runner_id" text,
	"credential_id" text,
	"executor" text,
	"model" text,
	"max_concurrency" integer,
	"owner_consent_at" timestamp with time zone,
	"owner_revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_execution_accounts_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "ai_execution_accounts_label_nonempty_chk" CHECK (length(btrim("ai_execution_accounts"."label")) > 0),
	CONSTRAINT "ai_execution_accounts_kind_chk" CHECK ("ai_execution_accounts"."kind" in ('api_credential', 'runner_harness')),
	CONSTRAINT "ai_execution_accounts_sharing_chk" CHECK ("ai_execution_accounts"."sharing" in ('personal', 'workspace')),
	CONSTRAINT "ai_execution_accounts_status_chk" CHECK ("ai_execution_accounts"."status" in ('active', 'paused', 'revoked')),
	CONSTRAINT "ai_execution_accounts_executor_chk" CHECK ("ai_execution_accounts"."executor" is null or "ai_execution_accounts"."executor" in ('claude_code', 'codex', 'antigravity', 'acp', 'opencode', 'cursor', 'cline', 'copilot', 'hermes')),
	CONSTRAINT "ai_execution_accounts_binding_chk" CHECK (("ai_execution_accounts"."kind" = 'api_credential' and "ai_execution_accounts"."credential_id" is not null and "ai_execution_accounts"."runner_id" is null and "ai_execution_accounts"."executor" is null) or ("ai_execution_accounts"."kind" = 'runner_harness' and "ai_execution_accounts"."runner_id" is not null and "ai_execution_accounts"."executor" is not null and "ai_execution_accounts"."credential_id" is null)),
	CONSTRAINT "ai_execution_accounts_max_concurrency_chk" CHECK ("ai_execution_accounts"."max_concurrency" is null or "ai_execution_accounts"."max_concurrency" > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_execution_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"account_id" text NOT NULL,
	"sector_id" text,
	"purposes" jsonb NOT NULL,
	"max_concurrency" integer,
	"max_daily_runs" integer,
	"max_monthly_usd" double precision,
	"granted_by_user_id" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_execution_grants_purposes_chk" CHECK (jsonb_typeof("ai_execution_grants"."purposes") = 'array' and jsonb_array_length("ai_execution_grants"."purposes") > 0),
	CONSTRAINT "ai_execution_grants_max_concurrency_chk" CHECK ("ai_execution_grants"."max_concurrency" is null or "ai_execution_grants"."max_concurrency" > 0),
	CONSTRAINT "ai_execution_grants_max_daily_runs_chk" CHECK ("ai_execution_grants"."max_daily_runs" is null or "ai_execution_grants"."max_daily_runs" > 0),
	CONSTRAINT "ai_execution_grants_max_monthly_usd_chk" CHECK ("ai_execution_grants"."max_monthly_usd" is null or "ai_execution_grants"."max_monthly_usd" > 0),
	CONSTRAINT "ai_execution_grants_revoked_chk" CHECK (("ai_execution_grants"."revoked_at" is null and "ai_execution_grants"."revoked_by_user_id" is null) or ("ai_execution_grants"."revoked_at" is not null and "ai_execution_grants"."revoked_by_user_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "inference_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"request_id" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"lane_kind" text NOT NULL,
	"account_id" text,
	"runner_id" text,
	"executor" text,
	"model" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure_class" text,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_attempts_request_attempt_uq" UNIQUE("request_id","attempt_number"),
	CONSTRAINT "inference_attempts_attempt_number_chk" CHECK ("inference_attempts"."attempt_number" >= 1),
	CONSTRAINT "inference_attempts_lane_kind_chk" CHECK ("inference_attempts"."lane_kind" in ('api', 'harness')),
	CONSTRAINT "inference_attempts_executor_chk" CHECK ("inference_attempts"."executor" is null or "inference_attempts"."executor" in ('claude_code', 'codex', 'antigravity', 'acp', 'opencode', 'cursor', 'cline', 'copilot', 'hermes')),
	CONSTRAINT "inference_attempts_status_chk" CHECK ("inference_attempts"."status" in ('pending', 'running', 'completed', 'failed', 'canceled')),
	CONSTRAINT "inference_attempts_failure_class_chk" CHECK ("inference_attempts"."failure_class" is null or "inference_attempts"."failure_class" in ('not_started', 'refused', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "inference_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"purpose" text NOT NULL,
	"mode" text NOT NULL,
	"sector_id" text,
	"actor_user_id" text,
	"agent_id" text,
	"run_id" text,
	"process_run_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"selected_account_id" text,
	"failure_class" text,
	"error_code" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_requests_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "inference_requests_purpose_chk" CHECK ("inference_requests"."purpose" in ('principal', 'sector', 'process', 'debate', 'desk', 'utility')),
	CONSTRAINT "inference_requests_mode_chk" CHECK ("inference_requests"."mode" in ('completion', 'server_managed_loop', 'harness_managed_loop')),
	CONSTRAINT "inference_requests_status_chk" CHECK ("inference_requests"."status" in ('queued', 'running', 'completed', 'failed', 'canceled')),
	CONSTRAINT "inference_requests_failure_class_chk" CHECK ("inference_requests"."failure_class" is null or "inference_requests"."failure_class" in ('not_started', 'refused', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "scope" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "roles" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "max_concurrent_harnesses" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_ws_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_scope_chk" CHECK ("runners"."scope" in ('personal', 'workspace'));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_roles_chk" CHECK (jsonb_typeof("runners"."roles") = 'array');--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_max_concurrent_harnesses_chk" CHECK ("runners"."max_concurrent_harnesses" > 0);--> statement-breakpoint
ALTER TABLE "ai_execution_accounts" ADD CONSTRAINT "ai_execution_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_accounts" ADD CONSTRAINT "ai_execution_accounts_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_accounts" ADD CONSTRAINT "ai_execution_accounts_runner_tenant_fk" FOREIGN KEY ("workspace_id","runner_id") REFERENCES "public"."runners"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_accounts" ADD CONSTRAINT "ai_execution_accounts_credential_tenant_fk" FOREIGN KEY ("workspace_id","credential_id") REFERENCES "public"."credentials"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_grants" ADD CONSTRAINT "ai_execution_grants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_grants" ADD CONSTRAINT "ai_execution_grants_account_tenant_fk" FOREIGN KEY ("workspace_id","account_id") REFERENCES "public"."ai_execution_accounts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_execution_grants" ADD CONSTRAINT "ai_execution_grants_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_attempts" ADD CONSTRAINT "inference_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_attempts" ADD CONSTRAINT "inference_attempts_request_tenant_fk" FOREIGN KEY ("workspace_id","request_id") REFERENCES "public"."inference_requests"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_attempts" ADD CONSTRAINT "inference_attempts_account_tenant_fk" FOREIGN KEY ("workspace_id","account_id") REFERENCES "public"."ai_execution_accounts"("workspace_id","id") ON DELETE set null ("account_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_attempts" ADD CONSTRAINT "inference_attempts_runner_tenant_fk" FOREIGN KEY ("workspace_id","runner_id") REFERENCES "public"."runners"("workspace_id","id") ON DELETE set null ("runner_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_selected_account_tenant_fk" FOREIGN KEY ("workspace_id","selected_account_id") REFERENCES "public"."ai_execution_accounts"("workspace_id","id") ON DELETE set null ("selected_account_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_agent_tenant_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE set null ("agent_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_run_tenant_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."runs"("workspace_id","id") ON DELETE set null ("run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_requests" ADD CONSTRAINT "inference_requests_process_run_tenant_fk" FOREIGN KEY ("workspace_id","process_run_id") REFERENCES "public"."process_runs"("workspace_id","id") ON DELETE set null ("process_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_execution_accounts_workspace_idx" ON "ai_execution_accounts" USING btree ("workspace_id","status","sharing");--> statement-breakpoint
CREATE INDEX "ai_execution_accounts_owner_idx" ON "ai_execution_accounts" USING btree ("workspace_id","owner_user_id");--> statement-breakpoint
CREATE INDEX "ai_execution_grants_account_idx" ON "ai_execution_grants" USING btree ("workspace_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_execution_grants_active_scope_uq" ON "ai_execution_grants" USING btree ("workspace_id","account_id",coalesce("sector_id", '')) WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "inference_attempts_workspace_request_idx" ON "inference_attempts" USING btree ("workspace_id","request_id");--> statement-breakpoint
CREATE INDEX "inference_requests_workspace_status_idx" ON "inference_requests" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "inference_requests_workspace_run_idx" ON "inference_requests" USING btree ("workspace_id","run_id") WHERE run_id is not null;