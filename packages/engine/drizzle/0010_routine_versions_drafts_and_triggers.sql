CREATE TABLE "routine_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"routine_id" text NOT NULL,
	"n" integer NOT NULL,
	"content" jsonb NOT NULL,
	"author" jsonb NOT NULL,
	"restored_from" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "routine_executions" ADD COLUMN "version" integer;--> statement-breakpoint
ALTER TABLE "routine_executions" ADD COLUMN "replay_of" text;--> statement-breakpoint
ALTER TABLE "routine_executions" ADD COLUMN "would_do" jsonb;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "extra_triggers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ADD COLUMN "draft" jsonb;--> statement-breakpoint
ALTER TABLE "routine_versions" ADD CONSTRAINT "routine_versions_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_versions_n_uq" ON "routine_versions" USING btree ("routine_id","n");