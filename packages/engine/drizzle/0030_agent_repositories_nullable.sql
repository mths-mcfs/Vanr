ALTER TABLE "agents" ALTER COLUMN "repositories" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "repositories" DROP DEFAULT;--> statement-breakpoint
UPDATE "agents" SET "repositories" = NULL WHERE "repositories" = '[]'::jsonb;
