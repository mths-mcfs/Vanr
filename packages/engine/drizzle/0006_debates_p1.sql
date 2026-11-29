ALTER TABLE "debates" ADD COLUMN "veto" jsonb;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "style" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "calibration" jsonb;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "roles" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "checked_round" integer;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "people_votes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "destinations" jsonb DEFAULT '[]'::jsonb NOT NULL;