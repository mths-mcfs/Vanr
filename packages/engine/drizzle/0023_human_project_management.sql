CREATE TABLE "issue_checklist_items" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"checklist_id" text NOT NULL,
	"title" text NOT NULL,
	"done" boolean DEFAULT false NOT NULL,
	"assignee_id" text,
	"due_date" text,
	"position" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_checklists" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"title" text NOT NULL,
	"position" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_checklists_workspace_id_id_uq" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "issue_links" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"issue_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" text,
	"target_meta" jsonb,
	"label" text,
	"url" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_links_target_kind_chk" CHECK ("issue_links"."target_kind" in ('wiki_page', 'base_row', 'base', 'url'))
);
--> statement-breakpoint
CREATE TABLE "project_members" (
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'editor' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_members_project_id_user_id_pk" PRIMARY KEY("project_id","user_id"),
	CONSTRAINT "project_members_role_chk" CHECK ("project_members"."role" in ('manager', 'editor', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"sector_id" text,
	"name" text NOT NULL,
	"description" text,
	"color" text DEFAULT 'cobalt' NOT NULL,
	"icon" text,
	"visibility" text DEFAULT 'workspace' NOT NULL,
	"position" double precision DEFAULT 0 NOT NULL,
	"default_view" text DEFAULT 'list' NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_workspace_id_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "projects_color_chk" CHECK ("projects"."color" in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink')),
	CONSTRAINT "projects_visibility_chk" CHECK ("projects"."visibility" in ('workspace', 'sector', 'private')),
	CONSTRAINT "projects_default_view_chk" CHECK ("projects"."default_view" in ('list', 'board', 'calendar', 'timeline'))
);
--> statement-breakpoint
CREATE TABLE "work_tags" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"name_lower" text NOT NULL,
	"color" text DEFAULT 'cobalt' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_tags_color_chk" CHECK ("work_tags"."color" in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink'))
);
--> statement-breakpoint
CREATE TABLE "work_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"payload" jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_templates_kind_chk" CHECK ("work_templates"."kind" in ('project', 'task'))
);
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "upload_sessions" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "board_columns" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "board_columns" ADD COLUMN "color" text;--> statement-breakpoint
ALTER TABLE "issue_timeline" ADD COLUMN "page_refs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_views" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "issue_views" ADD COLUMN "view_type" text DEFAULT 'list';--> statement-breakpoint
ALTER TABLE "issue_views" ADD COLUMN "group_by" text;--> statement-breakpoint
ALTER TABLE "issue_views" ADD COLUMN "sort_by" jsonb;--> statement-breakpoint
ALTER TABLE "issue_views" ADD COLUMN "columns" jsonb;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "start_date" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "subtask_position" double precision;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "delegated_sector_id" text;--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_workspace_id_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "issue_checklist_items" ADD CONSTRAINT "issue_checklist_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_checklist_items" ADD CONSTRAINT "issue_checklist_items_checklist_tenant_fk" FOREIGN KEY ("workspace_id","checklist_id") REFERENCES "public"."issue_checklists"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_checklists" ADD CONSTRAINT "issue_checklists_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_checklists" ADD CONSTRAINT "issue_checklists_issue_tenant_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issues"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_issue_tenant_fk" FOREIGN KEY ("workspace_id","issue_id") REFERENCES "public"."issues"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_member_fk" FOREIGN KEY ("workspace_id","user_id") REFERENCES "public"."members"("workspace_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_sector_tenant_fk" FOREIGN KEY ("workspace_id","sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_tags" ADD CONSTRAINT "work_tags_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_tags" ADD CONSTRAINT "work_tags_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_templates" ADD CONSTRAINT "work_templates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_templates" ADD CONSTRAINT "work_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_templates" ADD CONSTRAINT "work_templates_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_checklist_items_checklist_idx" ON "issue_checklist_items" USING btree ("checklist_id","position");--> statement-breakpoint
CREATE INDEX "issue_checklists_issue_idx" ON "issue_checklists" USING btree ("issue_id","position");--> statement-breakpoint
CREATE INDEX "issue_links_issue_idx" ON "issue_links" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "issue_links_target_idx" ON "issue_links" USING btree ("workspace_id","target_kind","target_id");--> statement-breakpoint
CREATE INDEX "project_members_user_idx" ON "project_members" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "projects_workspace_position_idx" ON "projects" USING btree ("workspace_id","position");--> statement-breakpoint
CREATE INDEX "projects_workspace_sector_idx" ON "projects" USING btree ("workspace_id","sector_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_tags_workspace_name_uq" ON "work_tags" USING btree ("workspace_id","name_lower") WHERE project_id is null;--> statement-breakpoint
CREATE UNIQUE INDEX "work_tags_project_name_uq" ON "work_tags" USING btree ("project_id","name_lower") WHERE project_id is not null;--> statement-breakpoint
CREATE INDEX "work_tags_workspace_idx" ON "work_tags" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "work_templates_workspace_kind_idx" ON "work_templates" USING btree ("workspace_id","kind");--> statement-breakpoint
CREATE INDEX "work_templates_project_idx" ON "work_templates" USING btree ("project_id") WHERE project_id is not null;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_views" ADD CONSTRAINT "issue_views_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_project_tenant_fk" FOREIGN KEY ("workspace_id","project_id") REFERENCES "public"."projects"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_delegated_sector_tenant_fk" FOREIGN KEY ("workspace_id","delegated_sector_id") REFERENCES "public"."sectors"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "files_project_idx" ON "files" USING btree ("workspace_id","project_id") WHERE project_id is not null;--> statement-breakpoint
CREATE INDEX "board_columns_project_idx" ON "board_columns" USING btree ("project_id","position");--> statement-breakpoint
CREATE INDEX "issue_views_project_idx" ON "issue_views" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "issues_project_archived_idx" ON "issues" USING btree ("project_id","archived_at");--> statement-breakpoint
CREATE INDEX "issues_parent_subtask_idx" ON "issues" USING btree ("workspace_id","parent_id","subtask_position");--> statement-breakpoint
ALTER TABLE "board_columns" ADD CONSTRAINT "board_columns_color_chk" CHECK ("board_columns"."color" is null or "board_columns"."color" in ('teal', 'cobalt', 'amber', 'rose', 'violet', 'moss', 'clay', 'ink'));--> statement-breakpoint
ALTER TABLE "issue_views" ADD CONSTRAINT "issue_views_view_type_chk" CHECK ("issue_views"."view_type" is null or "issue_views"."view_type" in ('list', 'board', 'calendar', 'timeline'));