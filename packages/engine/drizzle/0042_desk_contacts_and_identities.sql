CREATE TABLE "desk_contact_identities" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"contact_id" text NOT NULL,
	"platform" text NOT NULL,
	"identity_kind" text NOT NULL,
	"identity_value" text NOT NULL,
	"raw_value" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"bridge_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_contact_identities_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "desk_contact_identities_platform_chk" CHECK ("desk_contact_identities"."platform" in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin')),
	CONSTRAINT "desk_contact_identities_kind_chk" CHECK ("desk_contact_identities"."identity_kind" in ('phone', 'email', 'handle', 'external_key')),
	CONSTRAINT "desk_contact_identities_value_chk" CHECK (length(btrim("desk_contact_identities"."identity_value")) > 0 and lower(btrim("desk_contact_identities"."identity_value")) not like 'email-unauth:%'),
	CONSTRAINT "desk_contact_identities_raw_value_chk" CHECK (length(btrim("desk_contact_identities"."raw_value")) > 0 and lower(btrim("desk_contact_identities"."raw_value")) not like 'email-unauth:%')
);
--> statement-breakpoint
CREATE TABLE "desk_contact_merges" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"source_contact_id" text NOT NULL,
	"target_contact_id" text NOT NULL,
	"status" text DEFAULT 'suggested' NOT NULL,
	"reason" text NOT NULL,
	"match_key" text,
	"moved_identity_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"moved_conversation_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confirmed_by_user_id" text,
	"confirmed_at" timestamp with time zone,
	"reverted_by_user_id" text,
	"reverted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_contact_merges_distinct_contacts_chk" CHECK ("desk_contact_merges"."source_contact_id" <> "desk_contact_merges"."target_contact_id"),
	CONSTRAINT "desk_contact_merges_status_chk" CHECK ("desk_contact_merges"."status" in ('suggested', 'merged', 'dismissed', 'reverted')),
	CONSTRAINT "desk_contact_merges_reason_nonempty_chk" CHECK (length(btrim("desk_contact_merges"."reason")) > 0),
	CONSTRAINT "desk_contact_merges_moved_ids_chk" CHECK (jsonb_typeof("desk_contact_merges"."moved_identity_ids") = 'array' and jsonb_typeof("desk_contact_merges"."moved_conversation_ids") = 'array'),
	CONSTRAINT "desk_contact_merges_lifecycle_chk" CHECK (("desk_contact_merges"."status" in ('suggested', 'dismissed') and "desk_contact_merges"."confirmed_at" is null and "desk_contact_merges"."reverted_at" is null) or ("desk_contact_merges"."status" = 'merged' and "desk_contact_merges"."confirmed_at" is not null and "desk_contact_merges"."reverted_at" is null) or ("desk_contact_merges"."status" = 'reverted' and "desk_contact_merges"."confirmed_at" is not null and "desk_contact_merges"."reverted_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "desk_contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"display_name" text,
	"notes" text,
	"base_row_id" text,
	"merged_into_contact_id" text,
	"merged_at" timestamp with time zone,
	"merged_by_user_id" text,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_contacts_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "desk_contacts_merged_into_self_chk" CHECK ("desk_contacts"."merged_into_contact_id" is null or "desk_contacts"."merged_into_contact_id" <> "desk_contacts"."id"),
	CONSTRAINT "desk_contacts_merged_at_chk" CHECK ("desk_contacts"."merged_into_contact_id" is null or "desk_contacts"."merged_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "db_rows" ADD CONSTRAINT "db_rows_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "external_conversations" ADD COLUMN "contact_id" text;--> statement-breakpoint
ALTER TABLE "desk_contact_identities" ADD CONSTRAINT "desk_contact_identities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_identities" ADD CONSTRAINT "desk_contact_identities_contact_tenant_fk" FOREIGN KEY ("workspace_id","contact_id") REFERENCES "public"."desk_contacts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_identities" ADD CONSTRAINT "desk_contact_identities_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE set null ("bridge_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_merges" ADD CONSTRAINT "desk_contact_merges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_merges" ADD CONSTRAINT "desk_contact_merges_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_merges" ADD CONSTRAINT "desk_contact_merges_reverted_by_user_id_users_id_fk" FOREIGN KEY ("reverted_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_merges" ADD CONSTRAINT "desk_contact_merges_source_tenant_fk" FOREIGN KEY ("workspace_id","source_contact_id") REFERENCES "public"."desk_contacts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contact_merges" ADD CONSTRAINT "desk_contact_merges_target_tenant_fk" FOREIGN KEY ("workspace_id","target_contact_id") REFERENCES "public"."desk_contacts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contacts" ADD CONSTRAINT "desk_contacts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contacts" ADD CONSTRAINT "desk_contacts_merged_by_user_id_users_id_fk" FOREIGN KEY ("merged_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contacts" ADD CONSTRAINT "desk_contacts_base_row_tenant_fk" FOREIGN KEY ("workspace_id","base_row_id") REFERENCES "public"."db_rows"("workspace_id","id") ON DELETE set null ("base_row_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_contacts" ADD CONSTRAINT "desk_contacts_merged_into_tenant_fk" FOREIGN KEY ("workspace_id","merged_into_contact_id") REFERENCES "public"."desk_contacts"("workspace_id","id") ON DELETE set null ("merged_into_contact_id") ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desk_contact_identities_ws_plat_kind_val_uq" ON "desk_contact_identities" USING btree ("workspace_id","platform","identity_kind","identity_value");--> statement-breakpoint
CREATE INDEX "desk_contact_identities_ws_contact_idx" ON "desk_contact_identities" USING btree ("workspace_id","contact_id");--> statement-breakpoint
CREATE INDEX "desk_contact_identities_ws_kind_val_idx" ON "desk_contact_identities" USING btree ("workspace_id","identity_kind","identity_value");--> statement-breakpoint
CREATE INDEX "desk_contact_merges_ws_status_idx" ON "desk_contact_merges" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "desk_contact_merges_ws_source_idx" ON "desk_contact_merges" USING btree ("workspace_id","source_contact_id");--> statement-breakpoint
CREATE INDEX "desk_contact_merges_ws_target_idx" ON "desk_contact_merges" USING btree ("workspace_id","target_contact_id");--> statement-breakpoint
CREATE INDEX "desk_contacts_workspace_updated_idx" ON "desk_contacts" USING btree ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "desk_contacts_workspace_base_row_idx" ON "desk_contacts" USING btree ("workspace_id","base_row_id") WHERE "desk_contacts"."base_row_id" is not null;--> statement-breakpoint
CREATE INDEX "desk_contacts_workspace_merged_into_idx" ON "desk_contacts" USING btree ("workspace_id","merged_into_contact_id") WHERE "desk_contacts"."merged_into_contact_id" is not null;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_contact_tenant_fk" FOREIGN KEY ("workspace_id","contact_id") REFERENCES "public"."desk_contacts"("workspace_id","id") ON DELETE set null ("contact_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_conversations_ws_contact_idx" ON "external_conversations" USING btree ("workspace_id","contact_id") WHERE "external_conversations"."contact_id" is not null;