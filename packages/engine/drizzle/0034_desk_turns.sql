CREATE TABLE "desk_turn_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"attempt_no" integer NOT NULL,
	"model" text,
	"credential_id" text,
	"status" text NOT NULL,
	"stop_reason" text,
	"error_code" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"tool_calls_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"message_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_turn_attempts_turn_attempt_uq" UNIQUE("turn_id","attempt_no"),
	CONSTRAINT "desk_turn_attempts_status_chk" CHECK ("desk_turn_attempts"."status" in ('ok', 'fenced', 'retryable_error', 'fatal_error', 'config_error', 'canceled')),
	CONSTRAINT "desk_turn_attempts_metrics_chk" CHECK ("desk_turn_attempts"."attempt_no" >= 1 and "desk_turn_attempts"."input_tokens" >= 0 and "desk_turn_attempts"."output_tokens" >= 0 and "desk_turn_attempts"."cache_read_tokens" >= 0 and "desk_turn_attempts"."cache_write_tokens" >= 0 and "desk_turn_attempts"."cost_usd" >= 0 and "desk_turn_attempts"."latency_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "desk_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"bridge_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"binding_revision" integer DEFAULT 1 NOT NULL,
	"automation_generation" integer DEFAULT 1 NOT NULL,
	"first_inbound_seq" integer NOT NULL,
	"last_inbound_seq" integer NOT NULL,
	"wanted_seq" integer NOT NULL,
	"claimed_seq" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	"max_wait_at" timestamp with time zone NOT NULL,
	"auto_reply_deadline_at" timestamp with time zone NOT NULL,
	"claim_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"outcome_kind" text,
	"batch_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_turns_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "desk_turns_status_chk" CHECK ("desk_turns"."status" in ('pending', 'running', 'waiting_provider', 'waiting_config', 'done', 'escalated', 'canceled')),
	CONSTRAINT "desk_turns_seq_chk" CHECK ("desk_turns"."first_inbound_seq" >= 1 and "desk_turns"."last_inbound_seq" >= "desk_turns"."first_inbound_seq" and "desk_turns"."last_inbound_seq" <= "desk_turns"."wanted_seq" and "desk_turns"."wanted_seq" >= "desk_turns"."first_inbound_seq" and ("desk_turns"."claimed_seq" is null or ("desk_turns"."claimed_seq" >= "desk_turns"."first_inbound_seq" and "desk_turns"."claimed_seq" <= "desk_turns"."wanted_seq"))),
	CONSTRAINT "desk_turns_running_lease_chk" CHECK ("desk_turns"."status" <> 'running' or ("desk_turns"."claim_token" is not null and "desk_turns"."lease_until" is not null and "desk_turns"."claimed_seq" is not null)),
	CONSTRAINT "desk_turns_revisions_chk" CHECK ("desk_turns"."binding_revision" >= 1 and "desk_turns"."automation_generation" >= 1 and "desk_turns"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "inbound_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "binding_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "automation_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "inbound_seq" integer;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "admission_status" text;--> statement-breakpoint
ALTER TABLE "desk_turn_attempts" ADD CONSTRAINT "desk_turn_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turn_attempts" ADD CONSTRAINT "desk_turn_attempts_turn_tenant_fk" FOREIGN KEY ("workspace_id","turn_id") REFERENCES "public"."desk_turns"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turns" ADD CONSTRAINT "desk_turns_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turns" ADD CONSTRAINT "desk_turns_conversation_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turns" ADD CONSTRAINT "desk_turns_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turns" ADD CONSTRAINT "desk_turns_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "desk_turn_attempts_turn_created_idx" ON "desk_turn_attempts" USING btree ("workspace_id","turn_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "desk_turns_active_conv_uq" ON "desk_turns" USING btree ("conversation_id") WHERE "desk_turns"."status" in ('pending', 'running', 'waiting_provider', 'waiting_config');--> statement-breakpoint
CREATE INDEX "desk_turns_claim_due_idx" ON "desk_turns" USING btree ("status","available_at","lease_until") WHERE "desk_turns"."status" in ('pending', 'running', 'waiting_provider');--> statement-breakpoint
CREATE INDEX "desk_turns_bridge_status_idx" ON "desk_turns" USING btree ("workspace_id","bridge_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "external_messages_conv_inbound_seq_uq" ON "external_messages" USING btree ("conversation_id","inbound_seq") WHERE "external_messages"."inbound_seq" is not null;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_inbound_seq_chk" CHECK ("external_conversations"."inbound_seq" >= 0);--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_binding_revision_chk" CHECK ("external_conversations"."binding_revision" >= 1);--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_automation_generation_chk" CHECK ("external_conversations"."automation_generation" >= 1);--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_inbound_seq_chk" CHECK ("external_messages"."inbound_seq" is null or "external_messages"."inbound_seq" >= 1);--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_admission_status_chk" CHECK ("external_messages"."admission_status" is null or "external_messages"."admission_status" in ('pending', 'eligible', 'manual', 'unauthenticated', 'blocked', 'rate_limited', 'ignored'));--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_eligible_seq_chk" CHECK ("external_messages"."admission_status" is null or "external_messages"."admission_status" <> 'eligible' or "external_messages"."inbound_seq" is not null);