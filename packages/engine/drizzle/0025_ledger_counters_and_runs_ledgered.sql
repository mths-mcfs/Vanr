ALTER TABLE "runs" ADD COLUMN "ledgered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_lines" ADD COLUMN "counted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "usage_counter_deltas" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"scope" text NOT NULL,
	"period" text NOT NULL,
	"delta_micros" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "usage_counter_deltas_workspace_id_idx" ON "usage_counter_deltas" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "usage_counter_deltas_scope_period_idx" ON "usage_counter_deltas" USING btree ("scope", "period") INCLUDE ("delta_micros");--> statement-breakpoint
CREATE TABLE "usage_run_recheck" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "usage_run_recheck_run_id_idx" ON "usage_run_recheck" USING btree ("run_id");--> statement-breakpoint
LOCK TABLE "runs", "usage_lines", "budget_counters" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
UPDATE "usage_lines" SET "counted" = true WHERE NOT "counted";--> statement-breakpoint
UPDATE "runs"
SET "ledgered" = true
WHERE EXISTS (SELECT 1 FROM "usage_lines" ul WHERE ul."run_id" = "runs"."id");--> statement-breakpoint
CREATE INDEX "runs_unledgered_cost_idx" ON "runs" USING btree ("workspace_id", "created_at") INCLUDE ("id", "cost_usd") WHERE cost_usd <> 0 AND NOT ledgered;--> statement-breakpoint
DELETE FROM "budget_counters" WHERE "scope" LIKE 'workspace:%' OR "scope" LIKE 'sector:%';--> statement-breakpoint
INSERT INTO "budget_counters" ("scope", "period", "workspace_id", "spent_micros")
SELECT
  'workspace:' || "workspace_id",
  to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM'),
  "workspace_id",
  SUM("cost_micros")::bigint
FROM "usage_lines"
WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
GROUP BY "workspace_id", to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM')
ON CONFLICT ("scope", "period") DO UPDATE SET "spent_micros" = EXCLUDED."spent_micros";--> statement-breakpoint
INSERT INTO "budget_counters" ("scope", "period", "workspace_id", "spent_micros")
SELECT
  'sector:' || "sector_id",
  to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM'),
  "workspace_id",
  SUM("cost_micros")::bigint
FROM "usage_lines"
WHERE "sector_id" IS NOT NULL
GROUP BY "workspace_id", "sector_id", to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM')
ON CONFLICT ("scope", "period") DO UPDATE SET "spent_micros" = EXCLUDED."spent_micros";--> statement-breakpoint
CREATE FUNCTION "usage_lines_delta_ins"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public."usage_counter_deltas" ("workspace_id", "scope", "period", "delta_micros")
  SELECT "workspace_id", "scope", "period", sum("delta")::bigint
  FROM (
    SELECT
      "workspace_id",
      'sector:' || "sector_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      "cost_micros" AS "delta"
    FROM new_rows
    WHERE NOT "counted" AND "sector_id" IS NOT NULL AND "cost_micros" <> 0
    UNION ALL
    SELECT
      "workspace_id",
      'workspace:' || "workspace_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      "cost_micros" AS "delta"
    FROM new_rows
    WHERE NOT "counted"
      AND NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
      AND "cost_micros" <> 0
  ) d
  GROUP BY "workspace_id", "scope", "period"
  HAVING sum("delta") <> 0;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_delta_ins_trg"
  AFTER INSERT ON "usage_lines"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_delta_ins"();--> statement-breakpoint
CREATE FUNCTION "usage_lines_delta_upd"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public."usage_counter_deltas" ("workspace_id", "scope", "period", "delta_micros")
  SELECT "workspace_id", "scope", "period", sum("delta")::bigint
  FROM (
    SELECT
      "workspace_id",
      'sector:' || "sector_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      -"cost_micros" AS "delta"
    FROM old_rows
    WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
    UNION ALL
    SELECT
      "workspace_id",
      'sector:' || "sector_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      "cost_micros" AS "delta"
    FROM new_rows
    WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
    UNION ALL
    SELECT
      "workspace_id",
      'workspace:' || "workspace_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      -"cost_micros" AS "delta"
    FROM old_rows
    WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
      AND "cost_micros" <> 0
    UNION ALL
    SELECT
      "workspace_id",
      'workspace:' || "workspace_id" AS "scope",
      to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      "cost_micros" AS "delta"
    FROM new_rows
    WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
      AND "cost_micros" <> 0
  ) d
  GROUP BY "workspace_id", "scope", "period"
  HAVING sum("delta") <> 0;

  INSERT INTO public."usage_run_recheck" ("run_id")
  SELECT DISTINCT o."run_id"
  FROM old_rows o
  WHERE o."run_id" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM new_rows n WHERE n."id" = o."id" AND n."run_id" = o."run_id"
    );

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_delta_upd_trg"
  AFTER UPDATE ON "usage_lines"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_delta_upd"();--> statement-breakpoint
CREATE FUNCTION "usage_lines_delta_del"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public."usage_counter_deltas" ("workspace_id", "scope", "period", "delta_micros")
  SELECT "workspace_id", "scope", "period", sum("delta")::bigint
  FROM (
    SELECT
      o."workspace_id",
      'sector:' || o."sector_id" AS "scope",
      to_char(o."at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      -o."cost_micros" AS "delta"
    FROM old_rows o
    WHERE o."sector_id" IS NOT NULL
      AND o."cost_micros" <> 0
      AND EXISTS (SELECT 1 FROM public."workspaces" w WHERE w."id" = o."workspace_id")
    UNION ALL
    SELECT
      o."workspace_id",
      'workspace:' || o."workspace_id" AS "scope",
      to_char(o."at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
      -o."cost_micros" AS "delta"
    FROM old_rows o
    WHERE NOT (o."source" = 'embedding' OR (o."source" = 'search' AND o."user_id" IS NULL))
      AND o."cost_micros" <> 0
      AND EXISTS (SELECT 1 FROM public."workspaces" w WHERE w."id" = o."workspace_id")
  ) d
  GROUP BY "workspace_id", "scope", "period"
  HAVING sum("delta") <> 0;

  INSERT INTO public."usage_run_recheck" ("run_id")
  SELECT DISTINCT o."run_id"
  FROM old_rows o
  WHERE o."run_id" IS NOT NULL;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_delta_del_trg"
  AFTER DELETE ON "usage_lines"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_delta_del"();--> statement-breakpoint
CREATE FUNCTION "workspaces_clean_deltas"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public."usage_counter_deltas"
  WHERE "workspace_id" IN (SELECT "id" FROM old_rows);
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "workspaces_clean_deltas_trg"
  AFTER DELETE ON "workspaces"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "workspaces_clean_deltas"();
