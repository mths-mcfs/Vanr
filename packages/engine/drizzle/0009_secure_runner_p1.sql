CREATE TABLE "agent_command_policies" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"mode" text DEFAULT 'auto' NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_usage" (
	"agent_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"day" text NOT NULL,
	"seconds" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "cloud_usage_agent_id_day_pk" PRIMARY KEY("agent_id","day")
);
--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "cloud" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "cloud_sandbox_id" text;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "cloud_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "cloud_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "monthly_minutes" integer;--> statement-breakpoint
ALTER TABLE "agent_environments" ADD COLUMN "stopped_by" text;--> statement-breakpoint
ALTER TABLE "sandbox_policies" ADD COLUMN "cloud_idle_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_policies" ADD COLUMN "cloud_monthly_minutes" integer DEFAULT 600 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_policies" ADD COLUMN "cloud_screen" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_command_policies" ADD CONSTRAINT "agent_command_policies_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_command_policies" ADD CONSTRAINT "agent_command_policies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_usage" ADD CONSTRAINT "cloud_usage_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_usage" ADD CONSTRAINT "cloud_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cloud_usage_workspace_day" ON "cloud_usage" USING btree ("workspace_id","day");