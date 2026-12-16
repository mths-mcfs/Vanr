ALTER TABLE "runs" ADD COLUMN "usage_line_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
LOCK TABLE "runs", "usage_lines", "budget_counters" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
UPDATE "runs" r
SET "usage_line_count" = c."cnt"
FROM (
  SELECT "run_id", count(*)::integer AS "cnt"
  FROM "usage_lines"
  WHERE "run_id" IS NOT NULL
  GROUP BY "run_id"
) c
WHERE r."id" = c."run_id";--> statement-breakpoint
CREATE INDEX "runs_unledgered_cost_idx" ON "runs" USING btree ("workspace_id", "created_at") INCLUDE ("cost_usd") WHERE cost_usd <> 0 AND usage_line_count = 0;--> statement-breakpoint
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
CREATE FUNCTION "runs_sync_usage_line_count"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT "workspace_id"
    FROM new_rows
    GROUP BY "workspace_id"
    ORDER BY "workspace_id" COLLATE "C" ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('ws-ledger:' || r."workspace_id", 0));
  END LOOP;

  FOR r IN
    SELECT nr."id", count(ul."id")::integer AS "cnt"
    FROM new_rows nr
    LEFT JOIN public."usage_lines" ul ON ul."run_id" = nr."id"
    GROUP BY nr."id", nr."usage_line_count"
    HAVING nr."usage_line_count" <> count(ul."id")
    ORDER BY nr."id" COLLATE "C" ASC
  LOOP
    UPDATE public."runs"
    SET "usage_line_count" = r."cnt"
    WHERE "id" = r."id" AND "usage_line_count" <> r."cnt";
  END LOOP;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "z_runs_sync_usage_line_count_trg"
  AFTER INSERT ON "runs"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "runs_sync_usage_line_count"();--> statement-breakpoint
CREATE FUNCTION "usage_lines_sync_counters_ins"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT "workspace_id"
    FROM (
      SELECT "workspace_id" FROM new_rows
      UNION ALL
      SELECT rn."workspace_id"
      FROM public."runs" rn
      JOIN (SELECT DISTINCT "run_id" FROM new_rows WHERE "run_id" IS NOT NULL) nr
        ON rn."id" = nr."run_id"
    ) ws
    GROUP BY "workspace_id"
    ORDER BY "workspace_id" COLLATE "C" ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('ws-ledger:' || r."workspace_id", 0));
  END LOOP;

  FOR r IN
    SELECT "scope", "period", min("workspace_id") AS "workspace_id", sum("delta")::bigint AS "delta"
    FROM (
      SELECT
        'sector:' || "sector_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        "cost_micros" AS "delta"
      FROM new_rows
      WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
      UNION ALL
      SELECT
        'workspace:' || "workspace_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        "cost_micros" AS "delta"
      FROM new_rows
      WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
        AND "cost_micros" <> 0
    ) d
    GROUP BY "scope", "period"
    HAVING sum("delta") <> 0
    ORDER BY "scope" COLLATE "C" ASC, "period" COLLATE "C" ASC
  LOOP
    INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
    SELECT r."scope", r."period", r."workspace_id", r."delta"
    FROM public."workspaces" w
    WHERE w."id" = r."workspace_id"
    ON CONFLICT ("scope", "period") DO UPDATE
      SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
  END LOOP;

  FOR r IN
    SELECT "run_id"
    FROM new_rows
    WHERE "run_id" IS NOT NULL
    GROUP BY "run_id"
    ORDER BY "run_id" COLLATE "C" ASC
  LOOP
    UPDATE public."runs" rn
    SET "usage_line_count" = cnt."n"
    FROM (SELECT count(*)::integer AS "n" FROM public."usage_lines" ul WHERE ul."run_id" = r."run_id") cnt
    WHERE rn."id" = r."run_id" AND rn."usage_line_count" <> cnt."n";
  END LOOP;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_sync_counters_ins_trg"
  AFTER INSERT ON "usage_lines"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_sync_counters_ins"();--> statement-breakpoint
CREATE FUNCTION "usage_lines_sync_counters_upd"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT "workspace_id"
    FROM (
      SELECT "workspace_id" FROM old_rows
      UNION ALL
      SELECT "workspace_id" FROM new_rows
      UNION ALL
      SELECT rn."workspace_id"
      FROM public."runs" rn
      JOIN (
        SELECT "run_id" FROM old_rows WHERE "run_id" IS NOT NULL
        UNION
        SELECT "run_id" FROM new_rows WHERE "run_id" IS NOT NULL
      ) ur ON rn."id" = ur."run_id"
    ) ws
    GROUP BY "workspace_id"
    ORDER BY "workspace_id" COLLATE "C" ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('ws-ledger:' || r."workspace_id", 0));
  END LOOP;

  FOR r IN
    SELECT "scope", "period", min("workspace_id") AS "workspace_id", sum("delta")::bigint AS "delta"
    FROM (
      SELECT
        'sector:' || "sector_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        -"cost_micros" AS "delta"
      FROM old_rows
      WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
      UNION ALL
      SELECT
        'sector:' || "sector_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        "cost_micros" AS "delta"
      FROM new_rows
      WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
      UNION ALL
      SELECT
        'workspace:' || "workspace_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        -"cost_micros" AS "delta"
      FROM old_rows
      WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
        AND "cost_micros" <> 0
      UNION ALL
      SELECT
        'workspace:' || "workspace_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        "cost_micros" AS "delta"
      FROM new_rows
      WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
        AND "cost_micros" <> 0
    ) d
    GROUP BY "scope", "period"
    HAVING sum("delta") <> 0
    ORDER BY "scope" COLLATE "C" ASC, "period" COLLATE "C" ASC
  LOOP
    INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
    SELECT r."scope", r."period", r."workspace_id", r."delta"
    FROM public."workspaces" w
    WHERE w."id" = r."workspace_id"
    ON CONFLICT ("scope", "period") DO UPDATE
      SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
  END LOOP;

  FOR r IN
    SELECT "run_id"
    FROM (
      SELECT "run_id" FROM old_rows WHERE "run_id" IS NOT NULL
      UNION ALL
      SELECT "run_id" FROM new_rows WHERE "run_id" IS NOT NULL
    ) d
    GROUP BY "run_id"
    ORDER BY "run_id" COLLATE "C" ASC
  LOOP
    UPDATE public."runs" rn
    SET "usage_line_count" = cnt."n"
    FROM (SELECT count(*)::integer AS "n" FROM public."usage_lines" ul WHERE ul."run_id" = r."run_id") cnt
    WHERE rn."id" = r."run_id" AND rn."usage_line_count" <> cnt."n";
  END LOOP;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_sync_counters_upd_trg"
  AFTER UPDATE ON "usage_lines"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_sync_counters_upd"();--> statement-breakpoint
CREATE FUNCTION "usage_lines_sync_counters_del"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT "workspace_id"
    FROM (
      SELECT "workspace_id" FROM old_rows
      UNION ALL
      SELECT rn."workspace_id"
      FROM public."runs" rn
      JOIN (SELECT DISTINCT "run_id" FROM old_rows WHERE "run_id" IS NOT NULL) orw
        ON rn."id" = orw."run_id"
    ) ws
    GROUP BY "workspace_id"
    ORDER BY "workspace_id" COLLATE "C" ASC
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('ws-ledger:' || r."workspace_id", 0));
  END LOOP;

  FOR r IN
    SELECT "scope", "period", min("workspace_id") AS "workspace_id", sum("delta")::bigint AS "delta"
    FROM (
      SELECT
        'sector:' || "sector_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        -"cost_micros" AS "delta"
      FROM old_rows
      WHERE "sector_id" IS NOT NULL AND "cost_micros" <> 0
      UNION ALL
      SELECT
        'workspace:' || "workspace_id" AS "scope",
        to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM') AS "period",
        "workspace_id",
        -"cost_micros" AS "delta"
      FROM old_rows
      WHERE NOT ("source" = 'embedding' OR ("source" = 'search' AND "user_id" IS NULL))
        AND "cost_micros" <> 0
    ) d
    GROUP BY "scope", "period"
    HAVING sum("delta") <> 0
    ORDER BY "scope" COLLATE "C" ASC, "period" COLLATE "C" ASC
  LOOP
    INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
    SELECT r."scope", r."period", r."workspace_id", r."delta"
    FROM public."workspaces" w
    WHERE w."id" = r."workspace_id"
    ON CONFLICT ("scope", "period") DO UPDATE
      SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
  END LOOP;

  FOR r IN
    SELECT "run_id"
    FROM old_rows
    WHERE "run_id" IS NOT NULL
    GROUP BY "run_id"
    ORDER BY "run_id" COLLATE "C" ASC
  LOOP
    UPDATE public."runs" rn
    SET "usage_line_count" = cnt."n"
    FROM (SELECT count(*)::integer AS "n" FROM public."usage_lines" ul WHERE ul."run_id" = r."run_id") cnt
    WHERE rn."id" = r."run_id" AND rn."usage_line_count" <> cnt."n";
  END LOOP;

  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_sync_counters_del_trg"
  AFTER DELETE ON "usage_lines"
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION "usage_lines_sync_counters_del"();
