CREATE TABLE "desk_credential_health" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"credential_key" text NOT NULL,
	"credential_id" text,
	"credential_fingerprint" text NOT NULL,
	"state" text DEFAULT 'healthy' NOT NULL,
	"opened_at" timestamp with time zone,
	"cooldown_until" timestamp with time zone,
	"probe_token" text,
	"probe_lease_until" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"last_error_status" integer,
	"incident_id" text,
	"incident_notified_at" timestamp with time zone,
	"recovered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_credential_health_state_chk" CHECK ("desk_credential_health"."state" in ('healthy', 'open', 'half_open')),
	CONSTRAINT "desk_credential_health_failures_chk" CHECK ("desk_credential_health"."consecutive_failures" >= 0),
	CONSTRAINT "desk_credential_health_half_open_chk" CHECK ("desk_credential_health"."state" <> 'half_open' or ("desk_credential_health"."probe_token" is not null and "desk_credential_health"."probe_lease_until" is not null)),
	CONSTRAINT "desk_credential_health_open_chk" CHECK ("desk_credential_health"."state" = 'healthy' or ("desk_credential_health"."opened_at" is not null and "desk_credential_health"."incident_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "desk_credential_health" ADD CONSTRAINT "desk_credential_health_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "desk_credential_health" ADD CONSTRAINT "desk_credential_health_credential_id_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."credentials"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "desk_credential_health_ws_key_uq" ON "desk_credential_health" USING btree ("workspace_id","credential_key");--> statement-breakpoint
CREATE INDEX "desk_credential_health_state_cooldown_idx" ON "desk_credential_health" USING btree ("workspace_id","state","cooldown_until") WHERE "desk_credential_health"."state" in ('open', 'half_open');