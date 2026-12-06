ALTER TABLE "runs" ADD COLUMN "final_message_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "would_do" jsonb;--> statement-breakpoint
ALTER TABLE "debates" ADD COLUMN "durable_start_intent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_executions" ADD COLUMN "durable_handoff_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "debates_durable_start_intent_idx" ON "debates" USING btree ("durable_start_intent_at") WHERE status = 'open' and durable_start_intent_at is not null;--> statement-breakpoint
CREATE INDEX "routine_executions_durable_handoff_idx" ON "routine_executions" USING btree ("durable_handoff_at") WHERE durable_handoff_at is not null;