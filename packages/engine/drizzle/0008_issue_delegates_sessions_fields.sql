CREATE TABLE "issue_blocks" (
	"workspace_id" text NOT NULL,
	"blocker_id" text NOT NULL,
	"blocked_id" text NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_fields" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"state" text NOT NULL,
	"trigger" text NOT NULL,
	"requested_by" text,
	"channel_id" text,
	"message_id" text,
	"run_id" text,
	"reason" text,
	"brief" jsonb,
	"cap_usd" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "issue_views" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"filter" jsonb NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "board_columns" ADD COLUMN "agent_id" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "delegate" jsonb;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "delegation" jsonb;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "session_cap_usd" double precision;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "delegation_rev" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "triage" jsonb;--> statement-breakpoint
ALTER TABLE "issue_blocks" ADD CONSTRAINT "issue_blocks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_blocks" ADD CONSTRAINT "issue_blocks_blocker_id_issues_id_fk" FOREIGN KEY ("blocker_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_blocks" ADD CONSTRAINT "issue_blocks_blocked_id_issues_id_fk" FOREIGN KEY ("blocked_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_fields" ADD CONSTRAINT "issue_fields_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_sessions" ADD CONSTRAINT "issue_sessions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_sessions" ADD CONSTRAINT "issue_sessions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_sessions" ADD CONSTRAINT "issue_sessions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_views" ADD CONSTRAINT "issue_views_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_views" ADD CONSTRAINT "issue_views_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_blocks_pair_uq" ON "issue_blocks" USING btree ("blocker_id","blocked_id");--> statement-breakpoint
CREATE INDEX "issue_blocks_blocked_idx" ON "issue_blocks" USING btree ("blocked_id");--> statement-breakpoint
CREATE INDEX "issue_fields_workspace_idx" ON "issue_fields" USING btree ("workspace_id","position");--> statement-breakpoint
CREATE INDEX "issue_sessions_issue_idx" ON "issue_sessions" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "issue_sessions_run_idx" ON "issue_sessions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "issue_sessions_message_idx" ON "issue_sessions" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "issue_sessions_requester_idx" ON "issue_sessions" USING btree ("workspace_id","requested_by");--> statement-breakpoint
CREATE INDEX "issue_views_workspace_idx" ON "issue_views" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;