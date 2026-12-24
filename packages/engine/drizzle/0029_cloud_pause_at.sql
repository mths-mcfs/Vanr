ALTER TABLE "agent_environments" ADD COLUMN "cloud_pause_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "cloud_network" jsonb;