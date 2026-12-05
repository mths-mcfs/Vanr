ALTER TABLE "agents" ADD CONSTRAINT "agents_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
CREATE TABLE "external_channel_bridges" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"channel_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"base_url" text NOT NULL,
	"sealed_secret" text NOT NULL,
	"webhook_secret_hash" text NOT NULL,
	"allowlist_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"auto_reply_enabled" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_channel_bridges_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "external_channel_bridges_provider_chk" CHECK ("external_channel_bridges"."provider" in ('chatwoot', 'uazapi', 'zapi'))
);
--> statement-breakpoint
CREATE TABLE "external_channel_events" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"bridge_id" text NOT NULL,
	"external_event_id" text NOT NULL,
	"sender_id" text,
	"message_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "external_channel_bridges" ADD CONSTRAINT "external_channel_bridges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_channel_bridges" ADD CONSTRAINT "external_channel_bridges_channel_tenant_fk" FOREIGN KEY ("workspace_id","channel_id") REFERENCES "public"."channels"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_channel_bridges" ADD CONSTRAINT "external_channel_bridges_agent_tenant_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_channel_events" ADD CONSTRAINT "external_channel_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_channel_events" ADD CONSTRAINT "external_channel_events_bridge_tenant_fk" FOREIGN KEY ("workspace_id","bridge_id") REFERENCES "public"."external_channel_bridges"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "external_channel_bridges_workspace_idx" ON "external_channel_bridges" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "external_channel_bridges_channel_idx" ON "external_channel_bridges" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "external_channel_bridges_agent_idx" ON "external_channel_bridges" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_channel_events_bridge_event_uq" ON "external_channel_events" USING btree ("bridge_id","external_event_id");--> statement-breakpoint
CREATE INDEX "external_channel_events_received_idx" ON "external_channel_events" USING btree ("bridge_id","received_at");