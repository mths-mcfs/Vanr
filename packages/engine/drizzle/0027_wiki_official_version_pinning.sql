ALTER TABLE "knowledge_pages" ADD COLUMN "official_version" integer;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "doc_kind" text;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "policy_spec_json" jsonb;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "promotion_meta" jsonb;--> statement-breakpoint
INSERT INTO "page_revisions" ("page_id", "version", "title", "body", "props", "doc_kind", "sector_id", "policy_spec_json", "author", "note", "created_at")
SELECT kp."id", kp."version", kp."title", kp."body", kp."props", kp."doc_kind", kp."sector_id", kp."policy_spec_json", kp."updated_by", NULL, kp."updated_at"
FROM "knowledge_pages" kp
WHERE kp."doc_status" = 'official'
  AND NOT EXISTS (SELECT 1 FROM "page_revisions" pr WHERE pr."page_id" = kp."id" AND pr."version" = kp."version")
ON CONFLICT ("page_id", "version") DO NOTHING;--> statement-breakpoint
WITH latest_events AS (
  SELECT DISTINCT ON (de."workspace_id", de."subject_id", (de."payload_json"->>'version')::integer)
    de."workspace_id", de."subject_id" AS "page_id", (de."payload_json"->>'version')::integer AS "version",
    de."sector_id", de."payload_json"->>'docKind' AS "doc_kind"
  FROM "domain_events" de
  WHERE de."type" = 'wiki.page_updated' AND de."subject_kind" = 'wiki_page' AND (de."payload_json"->>'version') ~ '^[0-9]{1,9}$'
  ORDER BY de."workspace_id", de."subject_id", (de."payload_json"->>'version')::integer, de."occurred_at" DESC, de."id" DESC
),
rev_meta AS (
  SELECT
    pr."page_id", pr."version",
    CASE WHEN ev."doc_kind" IN ('doc', 'policy', 'faq_external') THEN ev."doc_kind" ELSE kp."doc_kind" END AS "doc_kind",
    CASE WHEN ev."page_id" IS NOT NULL THEN ev."sector_id" ELSE kp."sector_id" END AS "sector_id",
    CASE WHEN pr."version" = kp."version" THEN kp."policy_spec_json" ELSE NULL END AS "policy_spec_json"
  FROM "page_revisions" pr
  INNER JOIN "knowledge_pages" kp ON kp."id" = pr."page_id"
  LEFT JOIN latest_events ev ON ev."workspace_id" = kp."workspace_id" AND ev."page_id" = kp."id" AND ev."version" = pr."version"
  WHERE pr."doc_kind" IS NULL
)
UPDATE "page_revisions" pr
SET "doc_kind" = rm."doc_kind", "sector_id" = rm."sector_id", "policy_spec_json" = rm."policy_spec_json"
FROM rev_meta rm
WHERE pr."page_id" = rm."page_id" AND pr."version" = rm."version";--> statement-breakpoint
WITH wiki_events AS (
  SELECT de."workspace_id", de."subject_id" AS "page_id", (de."payload_json"->>'version')::integer AS "version",
    de."payload_json"->>'docStatus' AS "doc_status", de."payload_json"->>'action' AS "action"
  FROM "domain_events" de
  WHERE de."type" = 'wiki.page_updated' AND de."subject_kind" = 'wiki_page' AND (de."payload_json"->>'version') ~ '^[0-9]{1,9}$'
),
last_non_official AS (
  SELECT kp."id" AS "page_id", MAX(we."version") AS "max_non_official"
  FROM "knowledge_pages" kp
  INNER JOIN wiki_events we ON we."workspace_id" = kp."workspace_id" AND we."page_id" = kp."id"
    AND we."version" BETWEEN 1 AND kp."version" AND COALESCE(we."doc_status", '') <> 'official'
  WHERE kp."doc_status" = 'official'
  GROUP BY kp."id"
),
proven_official AS (
  SELECT kp."id" AS "page_id", MAX(we."version") AS "proven_version"
  FROM "knowledge_pages" kp
  LEFT JOIN last_non_official lno ON lno."page_id" = kp."id"
  INNER JOIN wiki_events we ON we."workspace_id" = kp."workspace_id" AND we."page_id" = kp."id"
    AND we."version" BETWEEN 1 AND kp."version" AND we."doc_status" = 'official'
    AND we."action" IN ('promoted', 'created') AND we."version" > COALESCE(lno."max_non_official", 0)
  INNER JOIN "page_revisions" pr ON pr."page_id" = kp."id" AND pr."version" = we."version"
  WHERE kp."doc_status" = 'official'
  GROUP BY kp."id"
),
classified AS (
  SELECT kp."id" AS "page_id", kp."workspace_id", kp."sector_id", kp."version" AS "tip_version",
    kp."doc_kind", kp."locked" AS "previous_locked", po."proven_version",
    CASE
      WHEN po."proven_version" IS NULL THEN 'missing_provenance'
      WHEN po."proven_version" < kp."version" AND kp."policy_spec_json" IS NOT NULL
        AND (kp."doc_kind" = 'policy' OR pr."doc_kind" = 'policy') THEN 'unrecoverable_policy_spec'
      ELSE NULL
    END AS "revalidation_reason"
  FROM "knowledge_pages" kp
  LEFT JOIN proven_official po ON po."page_id" = kp."id"
  LEFT JOIN "page_revisions" pr ON pr."page_id" = kp."id" AND pr."version" = po."proven_version"
  WHERE kp."doc_status" = 'official'
),
audit_events AS (
  INSERT INTO "domain_events" ("id", "workspace_id", "sector_id", "type", "subject_kind", "subject_id", "payload_json", "source", "dedupe_key", "status", "delivered_at")
  SELECT 'evt_' || substr(md5(c."page_id" || ':0027:' || c."tip_version"::text), 1, 20),
    c."workspace_id", c."sector_id", 'wiki.official_revalidation_required', 'wiki_page', c."page_id",
    jsonb_build_object('pageId', c."page_id", 'version', c."tip_version", 'docKind', c."doc_kind", 'reason', c."revalidation_reason", 'previousLocked', c."previous_locked"),
    'migration:0027', 'wiki.official_revalidation_required:' || c."page_id" || ':v' || c."tip_version"::text, 'delivered', now()
  FROM classified c
  WHERE c."revalidation_reason" IS NOT NULL
  ON CONFLICT DO NOTHING
)
UPDATE "knowledge_pages" kp
SET
  "official_version" = CASE WHEN c."revalidation_reason" IS NOT NULL THEN NULL ELSE c."proven_version" END,
  "doc_status" = CASE WHEN c."revalidation_reason" IS NULL AND c."proven_version" = c."tip_version" THEN 'official' ELSE 'draft' END,
  "locked" = CASE WHEN c."revalidation_reason" IS NOT NULL THEN true ELSE kp."locked" END
FROM classified c
WHERE kp."id" = c."page_id";--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_official_version_chk" CHECK (("knowledge_pages"."doc_status" = 'official' and "knowledge_pages"."official_version" is not null and "knowledge_pages"."official_version" = "knowledge_pages"."version") or ("knowledge_pages"."doc_status" = 'archived' and "knowledge_pages"."official_version" is null) or ("knowledge_pages"."doc_status" = 'draft' and ("knowledge_pages"."official_version" is null or ("knowledge_pages"."official_version" >= 1 and "knowledge_pages"."official_version" < "knowledge_pages"."version"))));--> statement-breakpoint
ALTER TABLE "page_revisions" ADD CONSTRAINT "page_revisions_doc_kind_chk" CHECK ("page_revisions"."doc_kind" is null or "page_revisions"."doc_kind" in ('doc', 'policy', 'faq_external'));
