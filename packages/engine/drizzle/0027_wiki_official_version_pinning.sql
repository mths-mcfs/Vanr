ALTER TABLE "knowledge_pages" ADD COLUMN "official_version" integer;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "doc_kind" text;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "sector_id" text;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "policy_spec_json" jsonb;--> statement-breakpoint
ALTER TABLE "page_revisions" ADD COLUMN "promotion_meta" jsonb;--> statement-breakpoint
WITH rev_meta AS (
  SELECT
    pr."page_id",
    pr."version",
    CASE
      WHEN ev."doc_kind" IN ('doc', 'policy', 'faq_external') THEN ev."doc_kind"
      ELSE kp."doc_kind"
    END AS "doc_kind",
    CASE
      WHEN ev."has_event" THEN ev."sector_id"
      ELSE kp."sector_id"
    END AS "sector_id",
    kp."policy_spec_json" AS "policy_spec_json"
  FROM "page_revisions" pr
  INNER JOIN "knowledge_pages" kp ON kp."id" = pr."page_id"
  LEFT JOIN LATERAL (
    SELECT
      true AS "has_event",
      de."sector_id",
      de."payload_json"->>'docKind' AS "doc_kind"
    FROM "domain_events" de
    WHERE de."workspace_id" = kp."workspace_id"
      AND de."type" = 'wiki.page_updated'
      AND de."subject_kind" = 'wiki_page'
      AND de."subject_id" = kp."id"
      AND (de."payload_json"->>'version') ~ '^[0-9]{1,9}$'
      AND (de."payload_json"->>'version')::integer = pr."version"
    ORDER BY de."occurred_at" DESC, de."id" DESC
    LIMIT 1
  ) ev ON true
)
UPDATE "page_revisions" pr
SET
  "doc_kind" = rm."doc_kind",
  "sector_id" = rm."sector_id",
  "policy_spec_json" = rm."policy_spec_json"
FROM rev_meta rm
WHERE pr."page_id" = rm."page_id"
  AND pr."version" = rm."version";--> statement-breakpoint
WITH official_events AS (
  SELECT
    kp."id" AS "page_id",
    kp."version" AS "tip_version",
    (
      SELECT MAX((de."payload_json"->>'version')::integer)
      FROM "domain_events" de
      WHERE de."workspace_id" = kp."workspace_id"
        AND de."type" = 'wiki.page_updated'
        AND de."subject_kind" = 'wiki_page'
        AND de."subject_id" = kp."id"
        AND (de."payload_json"->>'version') ~ '^[0-9]{1,9}$'
        AND (de."payload_json"->>'version')::integer BETWEEN 1 AND kp."version"
        AND de."payload_json"->>'docStatus' = 'official'
        AND de."payload_json"->>'action' IN ('promoted', 'created')
        AND (de."payload_json"->>'version')::integer > COALESCE(
          (
            SELECT MAX((de2."payload_json"->>'version')::integer)
            FROM "domain_events" de2
            WHERE de2."workspace_id" = kp."workspace_id"
              AND de2."type" = 'wiki.page_updated'
              AND de2."subject_kind" = 'wiki_page'
              AND de2."subject_id" = kp."id"
              AND (de2."payload_json"->>'version') ~ '^[0-9]{1,9}$'
              AND (de2."payload_json"->>'version')::integer BETWEEN 1 AND kp."version"
              AND COALESCE(de2."payload_json"->>'docStatus', '') <> 'official'
          ),
          0
        )
        AND (
          (de."payload_json"->>'version')::integer = kp."version"
          OR EXISTS (
            SELECT 1
            FROM "page_revisions" pr
            WHERE pr."page_id" = kp."id"
              AND pr."version" = (de."payload_json"->>'version')::integer
          )
        )
    ) AS "proven_version"
  FROM "knowledge_pages" kp
  WHERE kp."doc_status" = 'official'
)
UPDATE "knowledge_pages" kp
SET
  "official_version" = oe."proven_version",
  "doc_status" = CASE
    WHEN oe."proven_version" = oe."tip_version" THEN 'official'
    ELSE 'draft'
  END
FROM official_events oe
WHERE kp."id" = oe."page_id";--> statement-breakpoint
ALTER TABLE "knowledge_pages" ADD CONSTRAINT "knowledge_pages_official_version_chk" CHECK (("knowledge_pages"."doc_status" = 'official' and "knowledge_pages"."official_version" is not null and "knowledge_pages"."official_version" = "knowledge_pages"."version") or ("knowledge_pages"."doc_status" = 'archived' and "knowledge_pages"."official_version" is null) or ("knowledge_pages"."doc_status" = 'draft' and ("knowledge_pages"."official_version" is null or ("knowledge_pages"."official_version" >= 1 and "knowledge_pages"."official_version" < "knowledge_pages"."version"))));--> statement-breakpoint
ALTER TABLE "page_revisions" ADD CONSTRAINT "page_revisions_doc_kind_chk" CHECK ("page_revisions"."doc_kind" is null or "page_revisions"."doc_kind" in ('doc', 'policy', 'faq_external'));