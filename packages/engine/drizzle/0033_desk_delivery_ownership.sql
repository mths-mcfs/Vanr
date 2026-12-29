ALTER TABLE "external_messages" ADD COLUMN "delivery_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "delivery_claim_token" text;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "delivery_attempts_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "external_messages" ADD COLUMN "authorized_by_user_id" text;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_authorized_by_user_id_users_id_fk" FOREIGN KEY ("authorized_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_delivery_attempt_chk" CHECK ("external_messages"."delivery_attempt" >= 0);