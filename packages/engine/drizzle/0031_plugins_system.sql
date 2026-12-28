CREATE TABLE "plugin_installations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"manifest_json" jsonb NOT NULL,
	"manifest_hash" text NOT NULL,
	"granted_scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"sealed_secrets" text,
	"provisioned_json" jsonb DEFAULT '{"connectionIds":[],"skillIds":[]}'::jsonb NOT NULL,
	"installed_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uninstalled_at" timestamp with time zone,
	CONSTRAINT "plugin_installations_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "plugin_installations_status_chk" CHECK ("plugin_installations"."status" in ('active', 'paused', 'error')),
	CONSTRAINT "plugin_installations_manifest_chk" CHECK (jsonb_typeof("plugin_installations"."manifest_json") = 'object'),
	CONSTRAINT "plugin_installations_provisioned_chk" CHECK (jsonb_typeof("plugin_installations"."provisioned_json") = 'object')
);
--> statement-breakpoint
CREATE TABLE "plugin_kv" (
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"key" text NOT NULL,
	"value_json" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_kv_installation_id_key_pk" PRIMARY KEY("installation_id","key")
);
--> statement-breakpoint
CREATE TABLE "plugin_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"hint" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "plugin_tokens_token_hash_uq" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "plugin_webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"kind" text DEFAULT 'webhook' NOT NULL,
	"webhook_name" text NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL,
	"http_status" integer,
	"error" text,
	"delivered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_webhook_deliveries_kind_chk" CHECK ("plugin_webhook_deliveries"."kind" in ('webhook', 'hook')),
	CONSTRAINT "plugin_webhook_deliveries_status_chk" CHECK ("plugin_webhook_deliveries"."status" in ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "external_bridges" DROP CONSTRAINT "external_bridges_platform_chk";--> statement-breakpoint
ALTER TABLE "external_bridges" DROP CONSTRAINT "external_bridges_provider_chk";--> statement-breakpoint
ALTER TABLE "external_bridges" DROP CONSTRAINT "external_bridges_platform_provider_chk";--> statement-breakpoint
ALTER TABLE "external_conversations" DROP CONSTRAINT "external_conversations_platform_chk";--> statement-breakpoint
ALTER TABLE "sector_grants" DROP CONSTRAINT "sector_grants_kind_chk";--> statement-breakpoint
ALTER TABLE "external_bridges" ADD COLUMN "plugin_installation_id" text;--> statement-breakpoint
ALTER TABLE "plugin_installations" ADD CONSTRAINT "plugin_installations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_kv" ADD CONSTRAINT "plugin_kv_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_kv" ADD CONSTRAINT "plugin_kv_installation_tenant_fk" FOREIGN KEY ("workspace_id","installation_id") REFERENCES "public"."plugin_installations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_tokens" ADD CONSTRAINT "plugin_tokens_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_tokens" ADD CONSTRAINT "plugin_tokens_installation_tenant_fk" FOREIGN KEY ("workspace_id","installation_id") REFERENCES "public"."plugin_installations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_webhook_deliveries" ADD CONSTRAINT "plugin_webhook_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_webhook_deliveries" ADD CONSTRAINT "plugin_webhook_deliveries_installation_tenant_fk" FOREIGN KEY ("workspace_id","installation_id") REFERENCES "public"."plugin_installations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_installations_active_slug_uq" ON "plugin_installations" USING btree ("workspace_id","slug") WHERE uninstalled_at is null;--> statement-breakpoint
CREATE INDEX "plugin_installations_workspace_idx" ON "plugin_installations" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "plugin_kv_workspace_installation_idx" ON "plugin_kv" USING btree ("workspace_id","installation_id");--> statement-breakpoint
CREATE INDEX "plugin_tokens_workspace_installation_idx" ON "plugin_tokens" USING btree ("workspace_id","installation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_webhook_deliveries_event_uq" ON "plugin_webhook_deliveries" USING btree ("installation_id","kind","webhook_name","event_id");--> statement-breakpoint
CREATE INDEX "plugin_webhook_deliveries_inst_time_idx" ON "plugin_webhook_deliveries" USING btree ("workspace_id","installation_id","delivered_at");--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_plugin_tenant_fk" FOREIGN KEY ("workspace_id","plugin_installation_id") REFERENCES "public"."plugin_installations"("workspace_id","id") ON DELETE set null ("plugin_installation_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_platform_chk" CHECK ("external_bridges"."platform" in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin'));--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_provider_chk" CHECK ("external_bridges"."provider" in ('uazapi', 'zapi', 'whatsapp_cloud', 'instagram_meta', 'messenger_meta', 'email_imap', 'plugin_adapter'));--> statement-breakpoint
ALTER TABLE "external_bridges" ADD CONSTRAINT "external_bridges_platform_provider_chk" CHECK (("external_bridges"."platform" = 'whatsapp' and "external_bridges"."provider" in ('uazapi', 'zapi', 'whatsapp_cloud')) or ("external_bridges"."platform" = 'instagram' and "external_bridges"."provider" = 'instagram_meta') or ("external_bridges"."platform" = 'facebook' and "external_bridges"."provider" = 'messenger_meta') or ("external_bridges"."platform" = 'email' and "external_bridges"."provider" = 'email_imap') or ("external_bridges"."platform" = 'plugin' and "external_bridges"."provider" = 'plugin_adapter'));--> statement-breakpoint
ALTER TABLE "external_conversations" ADD CONSTRAINT "external_conversations_platform_chk" CHECK ("external_conversations"."platform" in ('whatsapp', 'instagram', 'facebook', 'email', 'plugin'));--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_kind_chk" CHECK ("sector_grants"."resource_kind" in ('connection', 'credential', 'data_source', 'database', 'mail_connection', 'plugin', 'runner', 'runner_folder'));