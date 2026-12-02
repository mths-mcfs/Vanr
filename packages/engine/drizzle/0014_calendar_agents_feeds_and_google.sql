CREATE TABLE "calendar_entry_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"actor" jsonb NOT NULL,
	"kind" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"action_id" text,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calendar_ics_feeds" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "google_calendar_busy_times" (
	"connection_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"google_id" text NOT NULL,
	"start" timestamp with time zone NOT NULL,
	"end" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "google_calendar_cleanups" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"google_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "google_calendar_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"email" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text NOT NULL,
	"token_expires_at" timestamp with time zone NOT NULL,
	"sync_token" text,
	"channel_id" text,
	"channel_resource_id" text,
	"channel_token_hash" text,
	"channel_expires_at" timestamp with time zone,
	"synced_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"page_token" text,
	"full_scan_at" timestamp with time zone,
	"imported_until" timestamp with time zone,
	"backfill_to" timestamp with time zone,
	"backfill_token" text,
	"syncing_until" timestamp with time zone,
	"dirty" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "google_calendar_pairs" (
	"connection_id" text NOT NULL,
	"entry_id" text NOT NULL,
	"occurrence" text DEFAULT '' NOT NULL,
	"google_id" text NOT NULL,
	"origin" text NOT NULL,
	"hash" text NOT NULL,
	"start" timestamp with time zone NOT NULL,
	"seen_at" timestamp with time zone,
	"frozen" boolean DEFAULT false NOT NULL,
	"free" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outside_busy_times" (
	"calendar_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"start" timestamp with time zone NOT NULL,
	"end" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outside_calendars" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"host" text NOT NULL,
	"fetched_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_entries" ADD COLUMN "ruled_here" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_proposals" ADD COLUMN "options" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_proposals" ADD COLUMN "chosen" integer;--> statement-breakpoint
ALTER TABLE "calendar_proposals" ADD COLUMN "decided_by" text;--> statement-breakpoint
ALTER TABLE "calendar_proposals" ADD COLUMN "channel_id" text;--> statement-breakpoint
ALTER TABLE "calendar_proposals" ADD COLUMN "message_id" text;--> statement-breakpoint
ALTER TABLE "calendar_entry_changes" ADD CONSTRAINT "calendar_entry_changes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_ics_feeds" ADD CONSTRAINT "calendar_ics_feeds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_calendar_busy_times" ADD CONSTRAINT "google_calendar_busy_times_connection_id_google_calendar_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."google_calendar_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_calendar_busy_times" ADD CONSTRAINT "google_calendar_busy_times_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_calendar_cleanups" ADD CONSTRAINT "google_calendar_cleanups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_calendar_connections" ADD CONSTRAINT "google_calendar_connections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "google_calendar_pairs" ADD CONSTRAINT "google_calendar_pairs_connection_id_google_calendar_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."google_calendar_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outside_busy_times" ADD CONSTRAINT "outside_busy_times_calendar_id_outside_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "public"."outside_calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outside_busy_times" ADD CONSTRAINT "outside_busy_times_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outside_calendars" ADD CONSTRAINT "outside_calendars_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_entry_changes_entry_idx" ON "calendar_entry_changes" USING btree ("entry_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_ics_feeds_token_uq" ON "calendar_ics_feeds" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_ics_feeds_live_uq" ON "calendar_ics_feeds" USING btree ("workspace_id","user_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_busy_times_uq" ON "google_calendar_busy_times" USING btree ("connection_id","google_id");--> statement-breakpoint
CREATE INDEX "google_calendar_busy_times_user_idx" ON "google_calendar_busy_times" USING btree ("workspace_id","user_id","start");--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_cleanups_uq" ON "google_calendar_cleanups" USING btree ("workspace_id","user_id","email","google_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_connections_user_uq" ON "google_calendar_connections" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_connections_channel_uq" ON "google_calendar_connections" USING btree ("channel_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_pairs_entry_uq" ON "google_calendar_pairs" USING btree ("connection_id","entry_id","occurrence");--> statement-breakpoint
CREATE UNIQUE INDEX "google_calendar_pairs_google_uq" ON "google_calendar_pairs" USING btree ("connection_id","google_id");--> statement-breakpoint
CREATE INDEX "outside_busy_times_user_idx" ON "outside_busy_times" USING btree ("workspace_id","user_id","start");--> statement-breakpoint
CREATE INDEX "outside_calendars_user_idx" ON "outside_calendars" USING btree ("workspace_id","user_id");