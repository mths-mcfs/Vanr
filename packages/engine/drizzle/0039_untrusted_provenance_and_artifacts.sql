CREATE TABLE "process_artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"process_run_id" text NOT NULL,
	"step_id" text NOT NULL,
	"sector_id" text NOT NULL,
	"artifact_kind" text NOT NULL,
	"artifact_id" text NOT NULL,
	"untrusted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "process_artifacts_kind_chk" CHECK ("process_artifacts"."artifact_kind" in ('wiki_page', 'base_row', 'file', 'issue', 'decision', 'external'))
);
--> statement-breakpoint
ALTER TABLE "db_rows" ADD COLUMN "untrusted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "untrusted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "untrusted_reason" text;--> statement-breakpoint
ALTER TABLE "process_artifacts" ADD CONSTRAINT "process_artifacts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_artifacts" ADD CONSTRAINT "process_artifacts_run_sector_fk" FOREIGN KEY ("workspace_id","sector_id","process_run_id") REFERENCES "public"."process_runs"("workspace_id","sector_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "process_artifacts" ADD CONSTRAINT "process_artifacts_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "process_artifacts_run_idx" ON "process_artifacts" USING btree ("workspace_id","process_run_id","created_at");--> statement-breakpoint
CREATE INDEX "process_artifacts_sector_idx" ON "process_artifacts" USING btree ("workspace_id","sector_id","created_at");--> statement-breakpoint
CREATE INDEX "process_artifacts_target_idx" ON "process_artifacts" USING btree ("workspace_id","artifact_kind","artifact_id");--> statement-breakpoint
CREATE INDEX "db_rows_untrusted_idx" ON "db_rows" USING btree ("table_id") WHERE untrusted = true;--> statement-breakpoint
CREATE INDEX "knowledge_pages_untrusted_idx" ON "knowledge_pages" USING btree ("workspace_id") WHERE untrusted = true;