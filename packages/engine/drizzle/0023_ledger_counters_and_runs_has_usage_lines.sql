ALTER TABLE "runs" ADD COLUMN "has_usage_lines" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "runs" SET "has_usage_lines" = true WHERE EXISTS (SELECT 1 FROM "usage_lines" ul WHERE ul."run_id" = "runs"."id");--> statement-breakpoint
CREATE INDEX "runs_unledgered_cost_idx" ON "runs" USING btree ("workspace_id", "created_at") INCLUDE ("cost_usd") WHERE cost_usd > 0 AND NOT has_usage_lines;--> statement-breakpoint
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
HAVING SUM("cost_micros") <> 0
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
HAVING SUM("cost_micros") <> 0
ON CONFLICT ("scope", "period") DO UPDATE SET "spent_micros" = EXCLUDED."spent_micros";--> statement-breakpoint
CREATE FUNCTION "usage_lines_sync_counters"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old_period text;
  v_new_period text;
  v_old_ws boolean;
  v_new_ws boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_new_period := to_char(NEW."at" AT TIME ZONE 'UTC', 'YYYY-MM');
    v_new_ws := NOT (NEW."source" = 'embedding' OR (NEW."source" = 'search' AND NEW."user_id" IS NULL));
    IF NEW."sector_id" IS NOT NULL AND NEW."cost_micros" <> 0 THEN
      INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
      VALUES ('sector:' || NEW."sector_id", v_new_period, NEW."workspace_id", NEW."cost_micros")
      ON CONFLICT ("scope", "period") DO UPDATE
        SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
    END IF;
    IF v_new_ws AND NEW."cost_micros" <> 0 THEN
      INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
      VALUES ('workspace:' || NEW."workspace_id", v_new_period, NEW."workspace_id", NEW."cost_micros")
      ON CONFLICT ("scope", "period") DO UPDATE
        SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
    END IF;
    IF NEW."run_id" IS NOT NULL THEN
      UPDATE public."runs" SET "has_usage_lines" = true
      WHERE "id" = NEW."run_id" AND NOT "has_usage_lines";
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_old_period := to_char(OLD."at" AT TIME ZONE 'UTC', 'YYYY-MM');
    v_old_ws := NOT (OLD."source" = 'embedding' OR (OLD."source" = 'search' AND OLD."user_id" IS NULL));
    IF OLD."sector_id" IS NOT NULL AND OLD."cost_micros" <> 0 THEN
      UPDATE public."budget_counters"
      SET "spent_micros" = "spent_micros" - OLD."cost_micros"
      WHERE "scope" = 'sector:' || OLD."sector_id" AND "period" = v_old_period;
    END IF;
    IF v_old_ws AND OLD."cost_micros" <> 0 THEN
      UPDATE public."budget_counters"
      SET "spent_micros" = "spent_micros" - OLD."cost_micros"
      WHERE "scope" = 'workspace:' || OLD."workspace_id" AND "period" = v_old_period;
    END IF;
    IF OLD."run_id" IS NOT NULL THEN
      UPDATE public."runs"
      SET "has_usage_lines" = EXISTS (SELECT 1 FROM public."usage_lines" l WHERE l."run_id" = OLD."run_id")
      WHERE "id" = OLD."run_id" AND "has_usage_lines";
    END IF;
    RETURN OLD;
  END IF;

  v_old_period := to_char(OLD."at" AT TIME ZONE 'UTC', 'YYYY-MM');
  v_new_period := to_char(NEW."at" AT TIME ZONE 'UTC', 'YYYY-MM');
  v_old_ws := NOT (OLD."source" = 'embedding' OR (OLD."source" = 'search' AND OLD."user_id" IS NULL));
  v_new_ws := NOT (NEW."source" = 'embedding' OR (NEW."source" = 'search' AND NEW."user_id" IS NULL));

  IF OLD."sector_id" IS DISTINCT FROM NEW."sector_id"
     OR OLD."workspace_id" IS DISTINCT FROM NEW."workspace_id"
     OR v_old_period IS DISTINCT FROM v_new_period
     OR v_old_ws IS DISTINCT FROM v_new_ws
     OR OLD."cost_micros" IS DISTINCT FROM NEW."cost_micros"
  THEN
    IF OLD."sector_id" IS NOT NULL AND OLD."cost_micros" <> 0 THEN
      UPDATE public."budget_counters"
      SET "spent_micros" = "spent_micros" - OLD."cost_micros"
      WHERE "scope" = 'sector:' || OLD."sector_id" AND "period" = v_old_period;
    END IF;
    IF NEW."sector_id" IS NOT NULL AND NEW."cost_micros" <> 0 THEN
      INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
      VALUES ('sector:' || NEW."sector_id", v_new_period, NEW."workspace_id", NEW."cost_micros")
      ON CONFLICT ("scope", "period") DO UPDATE
        SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
    END IF;
    IF v_old_ws AND OLD."cost_micros" <> 0 THEN
      UPDATE public."budget_counters"
      SET "spent_micros" = "spent_micros" - OLD."cost_micros"
      WHERE "scope" = 'workspace:' || OLD."workspace_id" AND "period" = v_old_period;
    END IF;
    IF v_new_ws AND NEW."cost_micros" <> 0 THEN
      INSERT INTO public."budget_counters" ("scope", "period", "workspace_id", "spent_micros")
      VALUES ('workspace:' || NEW."workspace_id", v_new_period, NEW."workspace_id", NEW."cost_micros")
      ON CONFLICT ("scope", "period") DO UPDATE
        SET "spent_micros" = public."budget_counters"."spent_micros" + EXCLUDED."spent_micros";
    END IF;
  END IF;

  IF OLD."run_id" IS DISTINCT FROM NEW."run_id" THEN
    IF OLD."run_id" IS NOT NULL THEN
      UPDATE public."runs"
      SET "has_usage_lines" = EXISTS (SELECT 1 FROM public."usage_lines" l WHERE l."run_id" = OLD."run_id")
      WHERE "id" = OLD."run_id" AND "has_usage_lines";
    END IF;
    IF NEW."run_id" IS NOT NULL THEN
      UPDATE public."runs" SET "has_usage_lines" = true
      WHERE "id" = NEW."run_id" AND NOT "has_usage_lines";
    END IF;
  END IF;

  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "usage_lines_sync_counters_trg"
  AFTER INSERT OR UPDATE OR DELETE ON "usage_lines"
  FOR EACH ROW EXECUTE FUNCTION "usage_lines_sync_counters"();
