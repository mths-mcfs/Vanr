CREATE TABLE "wiki_page_favorites" (
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"page_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wiki_page_favorites_workspace_id_user_id_page_id_pk" PRIMARY KEY("workspace_id","user_id","page_id")
);
--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "parent_id" text;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "sort_order" double precision;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "icon" text;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "cover" jsonb;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD COLUMN "is_template" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "wiki_page_favorites" ADD CONSTRAINT "wiki_page_favorites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_page_favorites" ADD CONSTRAINT "wiki_page_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wiki_page_favorites" ADD CONSTRAINT "wiki_page_favorites_page_tenant_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."knowledge_pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_parent_tenant_fk" FOREIGN KEY ("workspace_id","parent_id") REFERENCES "public"."knowledge_pages"("workspace_id","id") ON DELETE set null ("parent_id") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_pages_parent_idx" ON "knowledge_pages" USING btree ("workspace_id","parent_id");