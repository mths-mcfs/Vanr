ALTER TABLE "agents" ADD CONSTRAINT "agents_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "mail_connections" ADD CONSTRAINT "mail_connections_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
CREATE TABLE "external_bridges" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"platform" text NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"mail_connection_id" text,
	"base_url" text,
	"account_ref" text,
	"sealed_secrets" text NOT NULL,
	"webhook_secret_hash" text NOT NULL,
	"verify_token_hash" text,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"agent_id" text,
	"auto_reply_enabled" boolean DEFAULT false NOT NULL,
	"allowlist_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"mail_cursor_json" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_bridges_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "external_bridges_platform_chk" CHECK ("external_bridges"."platform" in ('whatsapp', 'instagram', 'facebook', 'email')),
	CONSTRAINT "external_bridges_provider_chk" CHECK ("external_bridges"."provider" in ('uazapi', 'zapi', 'whatsapp_cloud', 'instagram_meta', 'messenger_meta', 'email_imap')),
	CONSTRAINT "external_bridges_platform_provider_chk" CHECK (("external_bridges"."platform" = 'whatsapp' and "external_bridges"."provider" in ('uazapi', 'zapi', 'whatsapp_cloud')) or ("external_bridges"."platform" = 'instagram' and "external_bridges"."provider" = 'instagram_meta') or ("external_bridges"."platform" = 'facebook' and "external_bridges"."provider" = 'messenger_meta') or ("external_bridges"."platform" = 'email' and "external_bridges"."provider" = 'email_imap'))
);
--> statement-breakpoint
CREATE TABLE "external_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"platform" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"external_key" text NOT NULL,
	"contact_name" text,
	"contact_handle" text NOT NULL,
	"contact_avatar_url" text,
	"subject" text,
	"status" text DEFAULT 'open' NOT NULL,
	"assigned_user_id" text,
	"assigned_agent_id" text,
	"auto_reply_override" text DEFAULT 'inherit' NOT NULL,
	"unread_count" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone,
	"last_message_preview" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_conversations_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "external_conversations_tenant_bridge_epoch_uq" UNIQUE("workspace_id","id","bridge_id","destination_epoch"),
	CONSTRAINT "external_conversations_platform_chk" CHECK ("external_conversations"."platform" in ('whatsapp', 'instagram', 'facebook', 'email')),
	CONSTRAINT "external_conversations_status_chk" CHECK ("external_conversations"."status" in ('open', 'pending', 'resolved')),
	CONSTRAINT "external_conversations_auto_reply_override_chk" CHECK ("external_conversations"."auto_reply_override" in ('inherit', 'on', 'off'))
);
--> statement-breakpoint
CREATE TABLE "external_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"destination_epoch" integer DEFAULT 1 NOT NULL,
	"direction" text NOT NULL,
	"sender_type" text NOT NULL,
	"sender_id" text,
	"sender_name" text,
	"body" text NOT NULL,
	"attachments_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"external_message_id" text,
	"untrusted_meta_json" jsonb,
	"delivery_status" text NOT NULL,
	"delivery_attempts" integer DEFAULT 0 NOT NULL,
	"delivery_error" text,
	"delivery_payload_json" jsonb,
	"delivery_claimed_at" timestamp with time zone,
	"run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_messages_direction_chk" CHECK ("external_messages"."direction" in ('inbound', 'outbound', 'internal_note')),
	CONSTRAINT "external_messages_sender_type_chk" CHECK ("external_messages"."sender_type" in ('contact', 'person', 'agent', 'system')),
	CONSTRAINT "external_messages_delivery_status_chk" CHECK ("external_messages"."delivery_status" in ('received', 'pending', 'sending', 'sent', 'failed', 'ambiguous', 'revoked', 'internal')),
	CONSTRAINT "external_messages_internal_note_status_chk" CHECK ("external_messages"."direction" <> 'internal_note' or "external_messages"."delivery_status" = 'internal')
);
--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_mail_conn_tenant_fk" FOREIGN KEY ("workspace_id","mail_connection_id") REFERENCES "public"."mail_connections"("workspace_id","id") ON DELETE set null ("mail_connection_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_agent_tenant_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_assigned_user_id_users_id_fk" FOREIGN KEY ("assigned_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_agent_tenant_fk" FOREIGN KEY ("workspace_id","assigned_agent_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_conversation_tenant_fk" FOREIGN KEY ("workspace_id","conversation_id","bridge_id","destination_epoch") REFERENCES "public"."external_conversations"("workspace_id","id","bridge_id","destination_epoch") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_messages" ADD CONSTRAINT "external_messages_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_bridges_workspace_idx" ON "external_bridges" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_conversations_bridge_epoch_key_uq" ON "external_conversations" USING btree ("bridge_id","destination_epoch","external_key");--> statement-breakpoint
CREATE INDEX "external_conversations_workspace_status_idx" ON "external_conversations" USING btree ("workspace_id","status","last_message_at");--> statement-breakpoint
CREATE UNIQUE INDEX "external_messages_bridge_epoch_ext_id_uq" ON "external_messages" USING btree ("bridge_id","destination_epoch","external_message_id") WHERE "external_messages"."external_message_id" is not null;--> statement-breakpoint
CREATE INDEX "external_messages_conv_created_idx" ON "external_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "external_messages_delivery_pending_idx" ON "external_messages" USING btree ("delivery_status","delivery_claimed_at");