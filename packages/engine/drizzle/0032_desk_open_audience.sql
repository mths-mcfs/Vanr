ALTER TABLE "external_bridges" ADD COLUMN "audience_mode" text DEFAULT 'allowlist' NOT NULL;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "blocklist_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "external_conversations_bridge_epoch_created_idx" ON "external_conversations" USING btree ("bridge_id","destination_epoch","created_at");--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_audience_mode_chk" CHECK ("external_bridges"."audience_mode" in ('allowlist', 'open'));