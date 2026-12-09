-- One agent per workspace, its Principal Agent. Every statement holds for any earlier state: no agent, one, several
-- active ones with or without a flag, or a stale flag left on an archived row.
-- 1. An archived agent keeps no Principal flag.
UPDATE "agents" SET "is_primary" = false WHERE "archived_at" IS NOT NULL AND "is_primary";--> statement-breakpoint
-- 2. A workspace with active agents but no active Principal promotes its oldest active agent. The Principal thinks
-- on the model, never on someone's personal plan: a harness it had goes back to the model.
UPDATE "agents" AS a SET "is_primary" = true, "harness_kind" = 'model', "harness_model" = NULL
WHERE a."archived_at" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "agents" p WHERE p."workspace_id" = a."workspace_id" AND p."archived_at" IS NULL AND p."is_primary"
  )
  AND a."id" = (
    SELECT b."id" FROM "agents" b
    WHERE b."workspace_id" = a."workspace_id" AND b."archived_at" IS NULL
    ORDER BY b."created_at", b."id" LIMIT 1
  );--> statement-breakpoint
-- 3. Every other active agent is archived as `archiveAgent` does: its pending approvals are canceled, its open
-- questions expire, its scheduled reminders are canceled and its unfinished runs stop.
UPDATE "approvals" SET
  "status" = 'canceled',
  "decided_at" = now(),
  "trail" = "trail" || jsonb_build_array(jsonb_build_object(
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'text', 'The agent was archived',
    'code', 'canceled',
    'params', '{}'::jsonb
  ))
WHERE "status" = 'pending'
  AND "agent_id" IN (SELECT "id" FROM "agents" WHERE "archived_at" IS NULL AND NOT "is_primary");--> statement-breakpoint
UPDATE "questions" SET "status" = 'expired'
WHERE "status" = 'open'
  AND "agent_id" IN (SELECT "id" FROM "agents" WHERE "archived_at" IS NULL AND NOT "is_primary");--> statement-breakpoint
UPDATE "reminders" SET "status" = 'canceled'
WHERE "status" = 'scheduled'
  AND "agent_id" IN (SELECT "id" FROM "agents" WHERE "archived_at" IS NULL AND NOT "is_primary");--> statement-breakpoint
UPDATE "runs" SET "status" = 'canceled', "finished_at" = now()
WHERE "status" IN ('queued', 'running', 'paused_for_input', 'paused_for_approval')
  AND "agent_id" IN (SELECT "id" FROM "agents" WHERE "archived_at" IS NULL AND NOT "is_primary");--> statement-breakpoint
UPDATE "agents" SET "archived_at" = now(), "updated_at" = now() WHERE "archived_at" IS NULL AND NOT "is_primary";--> statement-breakpoint
-- 4. A workspace with no active agent gets its Principal Agent, as `ensurePrincipal` makes it: owned by its oldest
-- owner (else admin, else member), a free @ shared with people and archived agents, every built-in area granted
-- and no connector, and its first instructions version. A workspace with no member has nobody to own it.
WITH "owners" AS (
  SELECT DISTINCT ON (w."id") w."id" AS "workspace_id", m."user_id"
  FROM "workspaces" w
  JOIN "members" m ON m."workspace_id" = w."id"
  WHERE NOT EXISTS (SELECT 1 FROM "agents" a WHERE a."workspace_id" = w."id" AND a."archived_at" IS NULL)
  ORDER BY w."id", CASE m."role" WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m."member_since", m."user_id"
),
"handles" AS (
  SELECT o."workspace_id", o."user_id", (
    SELECT c."handle"
    FROM generate_series(1, 10000) AS n(i)
    CROSS JOIN LATERAL (SELECT CASE WHEN n.i = 1 THEN 'principal' ELSE 'principal-' || n.i END AS "handle") c
    WHERE NOT EXISTS (SELECT 1 FROM "members" x WHERE x."workspace_id" = o."workspace_id" AND x."handle" = c."handle")
      AND NOT EXISTS (SELECT 1 FROM "agents" x WHERE x."workspace_id" = o."workspace_id" AND x."handle" = c."handle")
    ORDER BY n.i LIMIT 1
  ) AS "handle"
  FROM "owners" o
),
"made" AS (
  INSERT INTO "agents" (
    "id", "workspace_id", "name", "handle", "role", "model", "owner_user_id", "appearance", "is_primary",
    "created_by", "created_at", "updated_at"
  )
  SELECT
    'agt_' || substr(md5(random()::text || clock_timestamp()::text || h."workspace_id"), 1, 16),
    h."workspace_id", 'Principal', h."handle", 'assistant', 'claude-haiku-5-5', h."user_id",
    '{"color":"teal","eyes":"dots","adornment":"none"}'::jsonb, true, h."user_id", now(), now()
  FROM "handles" h
  RETURNING "id", "workspace_id", "owner_user_id"
),
"granted" AS (
  INSERT INTO "agent_grants" ("agent_id", "workspace_id", "connection_id", "scope")
  SELECT m."id", m."workspace_id", '', s."scope"
  FROM "made" m
  CROSS JOIN (VALUES
    ('context:read'), ('context:write'), ('drive:read'), ('drive:write'), ('issues:read'), ('issues:write'),
    ('calendar:read'), ('calendar:write'), ('wiki:read'), ('wiki:write'), ('skills:read'), ('schedule:read'),
    ('schedule:write'), ('debate:read'), ('debate:write'), ('bases:read'), ('bases:write')
  ) AS s("scope")
  RETURNING 1
)
INSERT INTO "instruction_versions" (
  "id", "workspace_id", "agent_id", "seq", "text", "author_kind", "author_id", "reason", "source", "created_at"
)
SELECT
  'ins_' || substr(md5(random()::text || clock_timestamp()::text || m."id"), 1, 16),
  m."workspace_id", m."id", 1, '', 'person', m."owner_user_id", '', 'create', now()
FROM "made" m;--> statement-breakpoint
-- 5. From here on the database holds it: an active agent is the Principal, and a workspace has one active agent.
DROP INDEX IF EXISTS "agents_primary_uq";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "agents_workspace_singleton_uq" ON "agents" USING btree ("workspace_id") WHERE archived_at is null;--> statement-breakpoint
ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "agents_principal_chk";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_principal_chk" CHECK ("agents"."archived_at" is not null or "agents"."is_primary");--> statement-breakpoint
-- 6. What only several agents needed: agent-to-agent delegations, a Desk channel's or conversation's agent, and a
-- sector's agent grants.
DROP TABLE IF EXISTS "delegations" CASCADE;--> statement-breakpoint
ALTER TABLE "external_bridges" DROP CONSTRAINT IF EXISTS "external_bridges_agent_tenant_fk";--> statement-breakpoint
ALTER TABLE "external_conversations" DROP CONSTRAINT IF EXISTS "external_conversations_agent_tenant_fk";--> statement-breakpoint
ALTER TABLE "external_bridges" DROP COLUMN IF EXISTS "agent_id";--> statement-breakpoint
ALTER TABLE "external_conversations" DROP COLUMN IF EXISTS "assigned_agent_id";--> statement-breakpoint
DELETE FROM "sector_grants" WHERE "resource_kind" = 'agent';--> statement-breakpoint
ALTER TABLE "sector_grants" DROP CONSTRAINT IF EXISTS "sector_grants_kind_chk";--> statement-breakpoint
ALTER TABLE "sector_grants" ADD CONSTRAINT "sector_grants_kind_chk" CHECK ("sector_grants"."resource_kind" in ('connection', 'credential', 'data_source', 'database', 'mail_connection', 'runner', 'runner_folder'));
