CREATE TABLE "agent_mail_inbox_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"inbox_id" text NOT NULL,
	"remote_id" text NOT NULL,
	"direction" text NOT NULL,
	"channel_id" text,
	"from" text NOT NULL,
	"to" jsonb NOT NULL,
	"cc" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"subject" text NOT NULL,
	"text" text NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_mail_inboxes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"provider" text NOT NULL,
	"remote_id" text NOT NULL,
	"address" text NOT NULL,
	"daily_send_cap" integer DEFAULT 20 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "connector_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"thread_id" text,
	"run_id" text,
	"requested_by" text,
	"tool" text NOT NULL,
	"tool_label" text NOT NULL,
	"label" text NOT NULL,
	"remote_task_id" text NOT NULL,
	"access" text NOT NULL,
	"asks" boolean NOT NULL,
	"status" text NOT NULL,
	"status_message" text,
	"poll_interval_ms" integer NOT NULL,
	"next_poll_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"forms" jsonb,
	"declined" jsonb,
	"answered" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"result" text,
	"is_error" boolean DEFAULT false NOT NULL,
	"rounds" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mcp_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "asked_owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_mail_inbox_messages" ADD CONSTRAINT "agent_mail_inbox_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mail_inbox_messages" ADD CONSTRAINT "agent_mail_inbox_messages_inbox_id_agent_mail_inboxes_id_fk" FOREIGN KEY ("inbox_id") REFERENCES "public"."agent_mail_inboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mail_inboxes" ADD CONSTRAINT "agent_mail_inboxes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_mail_inboxes" ADD CONSTRAINT "agent_mail_inboxes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_tasks" ADD CONSTRAINT "connector_tasks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_tasks" ADD CONSTRAINT "connector_tasks_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_tasks" ADD CONSTRAINT "connector_tasks_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_mail_inbox_messages_remote_uq" ON "agent_mail_inbox_messages" USING btree ("inbox_id","remote_id");--> statement-breakpoint
CREATE INDEX "agent_mail_inbox_messages_inbox_idx" ON "agent_mail_inbox_messages" USING btree ("inbox_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_mail_inboxes_agent_uq" ON "agent_mail_inboxes" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_mail_inboxes_remote_uq" ON "agent_mail_inboxes" USING btree ("provider","remote_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connector_tasks_remote_uq" ON "connector_tasks" USING btree ("connection_id","remote_task_id");--> statement-breakpoint
CREATE INDEX "connector_tasks_due_idx" ON "connector_tasks" USING btree ("status","next_poll_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_tokens_hash_uq" ON "mcp_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "mcp_tokens_user_idx" ON "mcp_tokens" USING btree ("workspace_id","user_id");