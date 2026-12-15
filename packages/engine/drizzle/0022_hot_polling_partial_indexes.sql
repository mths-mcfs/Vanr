CREATE INDEX "memories_origin_message_idx" ON "memories" USING btree ("origin_message_id") WHERE scope = 'agent' and archived = false;--> statement-breakpoint
CREATE INDEX "messages_effects_pending_agent_idx" ON "messages" USING btree ("created_at") WHERE effects_pending = true and author_kind = 'agent' and deleted_at is null;--> statement-breakpoint
CREATE INDEX "debates_open_deadline_idx" ON "debates" USING btree ("deadline") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "questions_open_created_idx" ON "questions" USING btree ("created_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "reversible_actions_outbox_idx" ON "reversible_actions" USING btree (("params"->>'outboxId')) WHERE target->>'type' = 'outbox';--> statement-breakpoint
CREATE INDEX "browser_interventions_open_expires_idx" ON "browser_interventions" USING btree ("expires_at") WHERE status in ('active', 'pending');--> statement-breakpoint
CREATE INDEX "secret_prompts_pending_expires_idx" ON "secret_prompts" USING btree ("expires_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "search_chunks_embed_id_idx" ON "search_chunks" USING btree ("id") WHERE embed_state in ('pending', 'working');--> statement-breakpoint
CREATE INDEX "effect_keys_debate_concluded_pending_idx" ON "effect_keys" USING btree ("key") WHERE tool = 'debate.concluded' and status = 'pending';--> statement-breakpoint
CREATE INDEX "notifications_muted_idx" ON "notifications" USING btree ("muted_until") WHERE muted_until is not null and done_at is null;