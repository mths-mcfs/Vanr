CREATE TABLE "thread_compaction_archives" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"thread_id" text,
	"run_id" text NOT NULL,
	"audience_user_id" text,
	"source_channel_id" text,
	"span_hash" text NOT NULL,
	"summary" text NOT NULL,
	"entries_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"token_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "valid_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "valid_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "superseded_by" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "confidence" double precision DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_consolidations" ADD COLUMN "tier1_stats" jsonb;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD COLUMN "channel_id" text;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD COLUMN "conflicting_memory_id" text;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD COLUMN "conflicting_base_sha256" text;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD COLUMN "reason" text DEFAULT 'untrusted_source' NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_versions" ADD COLUMN "valid_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_versions" ADD COLUMN "valid_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "thread_compaction_archives" ADD CONSTRAINT "thread_compaction_archives_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_compaction_archives" ADD CONSTRAINT "thread_compaction_archives_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_compaction_archives" ADD CONSTRAINT "thread_compaction_archives_source_channel_id_channels_id_fk" FOREIGN KEY ("source_channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_compaction_archives_scope_idx" ON "thread_compaction_archives" USING btree ("workspace_id","channel_id","thread_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "thread_compaction_archives_run_span_uq" ON "thread_compaction_archives" USING btree ("run_id","span_hash");--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_superseded_by_memories_id_fk" FOREIGN KEY ("superseded_by") REFERENCES "public"."memories"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD CONSTRAINT "memory_reviews_conflicting_memory_id_memories_id_fk" FOREIGN KEY ("conflicting_memory_id") REFERENCES "public"."memories"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memories_valid_until_idx" ON "memories" USING btree ("workspace_id","valid_until") WHERE valid_until is not null;--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_valid_window_chk" CHECK ("memories"."valid_until" is null or "memories"."valid_from" is null or "memories"."valid_until" > "memories"."valid_from" or ("memories"."archived" = true and "memories"."valid_until" = "memories"."valid_from"));--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD CONSTRAINT "memory_reviews_reason_chk" CHECK ("memory_reviews"."reason" in ('untrusted_source', 'contradiction'));