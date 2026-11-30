ALTER TABLE "browser_interventions" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "browser_interventions" ADD COLUMN "taken_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browser_log_entries" ADD COLUMN "signals" jsonb DEFAULT '[]'::jsonb NOT NULL;