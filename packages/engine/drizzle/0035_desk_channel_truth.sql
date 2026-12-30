CREATE TABLE "desk_delivery_parts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"message_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"delivery_attempt" integer NOT NULL,
	"part_index" integer DEFAULT 0 NOT NULL,
	"provider_message_id" text NOT NULL,
	"delivery_status" text DEFAULT 'sent' NOT NULL,
	"delivery_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_delivery_parts_attempt_chk" CHECK ("desk_delivery_parts"."delivery_attempt" >= 1 and "desk_delivery_parts"."part_index" >= 0),
	CONSTRAINT "desk_delivery_parts_status_chk" CHECK ("desk_delivery_parts"."delivery_status" in ('sent', 'delivered', 'read', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "desk_from_me_reconciliations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"external_message_id" text NOT NULL,
	"sender_id" text,
	"sender_name" text,
	"body" text NOT NULL,
	"attachments_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reply_to_external_message_id" text,
	"was_sent_by_api" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"matched_message_id" text,
	"reconcile_after" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_from_me_reconciliations_status_chk" CHECK ("desk_from_me_reconciliations"."status" in ('pending', 'matched_echo', 'promoted_human', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "desk_pending_status_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"provider_message_id" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_pending_status_events_status_chk" CHECK ("desk_pending_status_events"."status" in ('sent', 'delivered', 'read', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "external_messages" DROP CONSTRAINT "external_messages_delivery_status_chk";--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "pause_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "paused_by_user_id" text;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "pause_sla_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "pause_sla_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "reply_to_external_message_id" text;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "reply_to_message_id" text;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_workspace_conv_id_uq" UNIQUE("workspace_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "desk_delivery_parts" ADD CONSTRAINT "desk_delivery_parts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_delivery_parts" ADD CONSTRAINT "desk_delivery_parts_conv_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_delivery_parts" ADD CONSTRAINT "desk_delivery_parts_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_delivery_parts" ADD CONSTRAINT "desk_delivery_parts_msg_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","message_id") REFERENCES "public"."external_messages"("workspace_id","conversation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_from_me_reconciliations" ADD CONSTRAINT "desk_from_me_reconciliations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_from_me_reconciliations" ADD CONSTRAINT "desk_from_me_reconciliations_conv_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_from_me_reconciliations" ADD CONSTRAINT "desk_from_me_reconciliations_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_from_me_reconciliations" ADD CONSTRAINT "desk_from_me_reconciliations_matched_msg_fk" FOREIGN KEY ("workspace_id","conversation_id","matched_message_id") REFERENCES "public"."external_messages"("workspace_id","conversation_id","id") ON DELETE set null ("matched_message_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_pending_status_events" ADD CONSTRAINT "desk_pending_status_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_pending_status_events" ADD CONSTRAINT "desk_pending_status_events_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desk_delivery_parts_msg_attempt_part_uq" ON "desk_delivery_parts" USING btree ("message_id","delivery_attempt","part_index");--> statement-breakpoint
CREATE INDEX "desk_delivery_parts_provider_msg_idx" ON "desk_delivery_parts" USING btree ("workspace_id","bridge_id","destination_epoch","provider_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "desk_from_me_reconciliations_bridge_epoch_ext_uq" ON "desk_from_me_reconciliations" USING btree ("bridge_id","destination_epoch","external_message_id");--> statement-breakpoint
CREATE INDEX "desk_from_me_reconciliations_pending_conv_idx" ON "desk_from_me_reconciliations" USING btree ("conversation_id","reconcile_after") WHERE "desk_from_me_reconciliations"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "desk_pending_status_events_scope_uq" ON "desk_pending_status_events" USING btree ("workspace_id","bridge_id","destination_epoch","provider_message_id","status");--> statement-breakpoint
CREATE INDEX "desk_pending_status_events_expires_idx" ON "desk_pending_status_events" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_paused_by_user_id_users_id_fk" FOREIGN KEY ("paused_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_reply_to_conv_fk" FOREIGN KEY ("workspace_id","conversation_id","reply_to_message_id") REFERENCES "public"."external_messages"("workspace_id","conversation_id","id") ON DELETE set null ("reply_to_message_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_conversations_pause_sla_idx" ON "external_conversations" USING btree ("pause_sla_at") WHERE "external_conversations"."pause_sla_at" is not null and "external_conversations"."pause_sla_notified_at" is null;--> statement-breakpoint
CREATE INDEX "external_conversations_pause_expiry_idx" ON "external_conversations" USING btree ("pause_expires_at") WHERE "external_conversations"."pause_expires_at" is not null;--> statement-breakpoint
CREATE INDEX "external_messages_provider_msg_idx" ON "external_messages" USING btree ("workspace_id","bridge_id","destination_epoch","provider_message_id") WHERE "external_messages"."provider_message_id" is not null;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_pause_reason_chk" CHECK ("external_conversations"."pause_reason" is null or "external_conversations"."pause_reason" in ('human_reply', 'handoff', 'takeover', 'operator'));--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_pause_expiry_chk" CHECK ("external_conversations"."pause_expires_at" is null or ("external_conversations"."pause_reason" is not null and "external_conversations"."pause_reason" = 'human_reply'));--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_reply_to_self_chk" CHECK ("external_messages"."reply_to_message_id" is null or "external_messages"."reply_to_message_id" <> "external_messages"."id");--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_delivery_status_chk" CHECK ("external_messages"."delivery_status" in ('received', 'pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'ambiguous', 'revoked', 'internal'));--> statement-breakpoint
UPDATE "external_messages" m SET "delivery_payload_json" = jsonb_set(m."delivery_payload_json", '{expectedAutomationGeneration}', to_jsonb(c."automation_generation"), true) FROM "external_conversations" c WHERE m."workspace_id" = c."workspace_id" AND m."conversation_id" = c."id" AND m."direction" = 'outbound' AND m."delivery_status" IN ('pending', 'sending') AND m."delivery_payload_json" IS NOT NULL AND coalesce((m."delivery_payload_json"->>'isAutoReply')::boolean, false) = true AND NOT (m."delivery_payload_json" ? 'expectedAutomationGeneration');