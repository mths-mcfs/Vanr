CREATE TABLE "desk_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"bridge_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"turn_id" text,
	"process_id" text,
	"process_run_id" text,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"binding_revision" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"fields_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rejection_reason" text,
	"error_code" text,
	"claim_token" text,
	"lease_until" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "desk_intents_status_chk" CHECK ("desk_intents"."status" in ('requested', 'started', 'rejected', 'completed', 'failed')),
	CONSTRAINT "desk_intents_revisions_chk" CHECK ("desk_intents"."destination_epoch" >= 1 and "desk_intents"."binding_revision" >= 1),
	CONSTRAINT "desk_intents_fields_chk" CHECK (jsonb_typeof("desk_intents"."fields_json") = 'object'),
	CONSTRAINT "desk_intents_terminal_chk" CHECK (("desk_intents"."status" in ('requested', 'started') and "desk_intents"."completed_at" is null) or ("desk_intents"."status" = 'rejected' and "desk_intents"."process_run_id" is null and "desk_intents"."rejection_reason" is not null and "desk_intents"."completed_at" is not null) or ("desk_intents"."status" = 'completed' and "desk_intents"."rejection_reason" is null and "desk_intents"."error_code" is null and "desk_intents"."completed_at" is not null) or ("desk_intents"."status" = 'failed' and "desk_intents"."rejection_reason" is null and "desk_intents"."completed_at" is not null)),
	CONSTRAINT "desk_intents_requested_clean_chk" CHECK ("desk_intents"."status" <> 'requested' or ("desk_intents"."process_run_id" is null and "desk_intents"."rejection_reason" is null and "desk_intents"."error_code" is null)),
	CONSTRAINT "desk_intents_started_clean_chk" CHECK ("desk_intents"."status" <> 'started' or ("desk_intents"."rejection_reason" is null and "desk_intents"."error_code" is null)),
	CONSTRAINT "desk_intents_claim_chk" CHECK (("desk_intents"."claim_token" is null and "desk_intents"."lease_until" is null) or ("desk_intents"."status" = 'requested' and "desk_intents"."claim_token" is not null and "desk_intents"."lease_until" is not null))
);
--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_conversation_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE set null ("sector_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_turn_tenant_fk" FOREIGN KEY ("workspace_id","turn_id") REFERENCES "public"."desk_turns"("workspace_id","id") ON DELETE set null ("turn_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_process_tenant_fk" FOREIGN KEY ("workspace_id","process_id") REFERENCES "public"."processes"("workspace_id","id") ON DELETE set null ("process_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_intents" ADD CONSTRAINT "desk_intents_process_run_tenant_fk" FOREIGN KEY ("workspace_id","process_run_id") REFERENCES "public"."process_runs"("workspace_id","id") ON DELETE set null ("process_run_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "desk_intents_conv_created_idx" ON "desk_intents" USING btree ("workspace_id","conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "desk_intents_process_run_uq" ON "desk_intents" USING btree ("workspace_id","process_run_id") WHERE "desk_intents"."process_run_id" is not null;