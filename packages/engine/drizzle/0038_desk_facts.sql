CREATE TABLE "desk_facts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"kind" text NOT NULL,
	"fact_key" text NOT NULL,
	"value_text" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"source_message_id" text,
	"source_turn_id" text,
	"asked_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_facts_kind_chk" CHECK ("desk_facts"."kind" in ('lead_field', 'asked_question', 'preference', 'constraint')),
	CONSTRAINT "desk_facts_status_chk" CHECK ("desk_facts"."status" in ('active', 'answered', 'superseded')),
	CONSTRAINT "desk_facts_epoch_chk" CHECK ("desk_facts"."destination_epoch" >= 1),
	CONSTRAINT "desk_facts_key_nonempty_chk" CHECK (length(btrim("desk_facts"."fact_key")) > 0),
	CONSTRAINT "desk_facts_asked_count_chk" CHECK ("desk_facts"."asked_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "desk_turn_attempts" ADD COLUMN "meta_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "desk_facts" ADD CONSTRAINT "desk_facts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_facts" ADD CONSTRAINT "desk_facts_conversation_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_facts" ADD CONSTRAINT "desk_facts_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_turns" ADD CONSTRAINT "desk_turns_workspace_conv_id_uq" UNIQUE("workspace_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "desk_facts" ADD CONSTRAINT "desk_facts_source_msg_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","source_message_id") REFERENCES "public"."external_messages"("workspace_id","conversation_id","id") ON DELETE set null ("source_message_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_facts" ADD CONSTRAINT "desk_facts_source_turn_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","source_turn_id") REFERENCES "public"."desk_turns"("workspace_id","conversation_id","id") ON DELETE set null ("source_turn_id") ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desk_facts_active_conv_kind_key_uq" ON "desk_facts" USING btree ("workspace_id","conversation_id","kind","fact_key") WHERE "desk_facts"."status" = 'active';--> statement-breakpoint
CREATE INDEX "desk_facts_conv_status_idx" ON "desk_facts" USING btree ("workspace_id","conversation_id","status","updated_at");--> statement-breakpoint
ALTER TABLE "desk_turn_attempts" ADD CONSTRAINT "desk_turn_attempts_meta_chk" CHECK (jsonb_typeof("desk_turn_attempts"."meta_json") = 'object');