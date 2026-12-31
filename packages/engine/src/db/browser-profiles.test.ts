import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR } from "./index";

const MIGRATION_TAG = "0041_browser_profiles_and_sessions";

async function bootDb() {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
  const refusal = async (statement: string) => {
    try {
      await pg.exec(statement);
      return null;
    } catch (error) {
      const err = error as { code?: string; constraint?: string };
      return { statement, code: err.code ?? null, constraint: err.constraint ?? null };
    }
  };
  return { pg, refusal };
}

describe("0041 browser profiles and sessions schema", () => {
  test("upgrades pre-0041 browser_interventions and browser_log_entries preserving existing rows", async () => {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as {
      entries: { tag: string }[];
    };
    const pg = new PGlite({ extensions: { pg_trgm } });
    const apply = async (tag: string) => {
      const text = readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8");
      await pg.exec("BEGIN");
      for (const stmt of text.split("--> statement-breakpoint")) {
        if (stmt.trim()) await pg.exec(stmt);
      }
      await pg.exec("COMMIT");
    };
    try {
      const targetIdx = journal.entries.findIndex((entry) => entry.tag === MIGRATION_TAG);
      if (targetIdx < 0) throw new Error(`missing ${MIGRATION_TAG} migration entry`);
      for (const entry of journal.entries.slice(0, targetIdx)) await apply(entry.tag);
      await pg.exec(`
        insert into users (id, name, email) values ('u_pre', 'Pre', 'pre@example.com');
        insert into workspaces (id, name) values ('w_pre', 'Pre WS');
        insert into sectors (id, workspace_id, name, slug) values ('sec_pre', 'w_pre', 'Ops', 'ops');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary)
          values ('agt_pre', 'w_pre', 'Principal', 'p1', 'claude-sonnet', 'u_pre', '{"adornment":"","color":"#000","eyes":"dot","mouth":"smile"}'::jsonb, true);
        insert into runners (id, workspace_id, name, token_hash, store_key, paired_by_user_id)
          values ('rnr_pre', 'w_pre', 'Runner', 'th_pre', 'sk_pre', 'u_pre');
        insert into browser_interventions (id, workspace_id, agent_id, runner_id, kind, status, instructions, expires_at)
          values ('bi_pre', 'w_pre', 'agt_pre', 'rnr_pre', 'login', 'pending', 'Sign in', now() + interval '10 minutes');
        insert into browser_log_entries (id, workspace_id, agent_id, runner_id, tool, action, outcome, at)
          values ('ble_pre', 'w_pre', 'agt_pre', 'rnr_pre', 'browser_navigate', '{"url":"https://example.com"}'::jsonb, 'ok', now());
      `);
      const target = journal.entries[targetIdx];
      if (!target) throw new Error(`missing ${MIGRATION_TAG} migration entry`);
      await apply(target.tag);
      const biRow = (
        await pg.query<{
          id: string;
          agent_id: string | null;
          process_run_id: string | null;
          step_id: string | null;
          profile_id: string | null;
          lease_id: string | null;
        }>(
          "select id, agent_id, process_run_id, step_id, profile_id, lease_id from browser_interventions where id = 'bi_pre'",
        )
      ).rows[0];
      expect(biRow).toEqual({
        id: "bi_pre",
        agent_id: "agt_pre",
        process_run_id: null,
        step_id: null,
        profile_id: null,
        lease_id: null,
      });
      const bleRow = (
        await pg.query<{
          id: string;
          agent_id: string | null;
          process_run_id: string | null;
          step_id: string | null;
          profile_id: string | null;
        }>(
          "select id, agent_id, process_run_id, step_id, profile_id from browser_log_entries where id = 'ble_pre'",
        )
      ).rows[0];
      expect(bleRow).toEqual({
        id: "ble_pre",
        agent_id: "agt_pre",
        process_run_id: null,
        step_id: null,
        profile_id: null,
      });
    } finally {
      await pg.close();
    }
  }, 30_000);

  test("enforces profile and session checks, cross-tenant FKs, partial open-lease uniqueness, nullable agent_id, and column-scoped SET NULL", async () => {
    const { pg, refusal } = await bootDb();
    try {
      await pg.exec(`
        insert into users (id, name, email) values ('u1', 'Ana', 'u1@example.com');
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into sectors (id, workspace_id, name, slug)
          values ('sec_1', 'w1', 'Ops', 'ops'),
                 ('sec_1b', 'w1', 'Finance', 'finance'),
                 ('sec_2', 'w2', 'Sales', 'sales');
        insert into runners (id, workspace_id, name, token_hash, store_key, paired_by_user_id)
          values ('rnr_1', 'w1', 'Runner W1', 'th1', 'sk1', 'u1'),
                 ('rnr_1b', 'w1', 'Runner W1B', 'th1b', 'sk1b', 'u1'),
                 ('rnr_2', 'w2', 'Runner W2', 'th2', 'sk2', 'u1');
        insert into browser_profiles (id, workspace_id, sector_id, runner_id, profile_key, label, portal_domains, created_by)
          values ('bp_1', 'w1', 'sec_1', 'rnr_1', 'erp_main-01', 'ERP Principal', '["erp.example.com"]'::jsonb, 'u1'),
                 ('bp_2', 'w2', 'sec_2', 'rnr_2', 'erp_main-01', 'ERP W2', '["erp.example.com"]'::jsonb, 'u1');
      `);

      const defaults = (
        await pg.query<{ headed: boolean; status: string; portal_domains: string[] }>(
          "select headed, status, portal_domains from browser_profiles where id = 'bp_1'",
        )
      ).rows[0];
      expect(defaults).toEqual({
        headed: false,
        status: "active",
        portal_domains: ["erp.example.com"],
      });

      for (const [code, constraint, statement] of [
        [
          "23505",
          "browser_profiles_workspace_sector_key_uq",
          "insert into browser_profiles (id, workspace_id, sector_id, runner_id, profile_key, label) values ('bp_dup', 'w1', 'sec_1', 'rnr_1', 'erp_main-01', 'Dup')",
        ],
        [
          "23514",
          "browser_profiles_profile_key_chk",
          "update browser_profiles set profile_key = '../escape' where id = 'bp_1'",
        ],
        [
          "23514",
          "browser_profiles_profile_key_chk",
          `update browser_profiles set profile_key = '${"a".repeat(65)}' where id = 'bp_1'`,
        ],
        [
          "23514",
          "browser_profiles_label_nonempty_chk",
          "update browser_profiles set label = '   ' where id = 'bp_1'",
        ],
        [
          "23514",
          "browser_profiles_status_chk",
          "update browser_profiles set status = 'deleted' where id = 'bp_1'",
        ],
        [
          "23514",
          "browser_profiles_portal_domains_chk",
          "update browser_profiles set portal_domains = '{}'::jsonb where id = 'bp_1'",
        ],
        [
          "23503",
          "browser_profiles_sector_tenant_fk",
          "insert into browser_profiles (id, workspace_id, sector_id, runner_id, profile_key, label) values ('bp_xsec', 'w1', 'sec_2', 'rnr_1', 'xsec', 'Cross sector')",
        ],
        [
          "23503",
          "browser_profiles_runner_tenant_fk",
          "insert into browser_profiles (id, workspace_id, sector_id, runner_id, profile_key, label) values ('bp_xrnr', 'w1', 'sec_1', 'rnr_2', 'xrnr', 'Cross runner')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, holder_run_id, acquired_at, expires_at)
          values ('bsl_1', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'active', 1, 'prun_1', '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z'),
                 ('bsl_w2', 'w2', 'sec_2', 'bp_2', 'rnr_2', 'active', 1, 'prun_2', '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z');
      `);

      for (const [code, constraint, statement] of [
        [
          "23505",
          "browser_sessions_one_open_per_profile_uq",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at) values ('bsl_open2', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'active', 2, '2026-01-01T10:01:00Z', '2026-01-01T10:11:00Z')",
        ],
        [
          "23505",
          "browser_sessions_one_open_per_profile_uq",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, human_wait_until, acquired_at, expires_at) values ('bsl_wait2', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'waiting_human', 2, '2026-01-01T10:15:00Z', '2026-01-01T10:01:00Z', '2026-01-01T10:15:00Z')",
        ],
        [
          "23514",
          "browser_sessions_generation_chk",
          "update browser_sessions set generation = 0 where id = 'bsl_1'",
        ],
        [
          "23514",
          "browser_sessions_released_at_chk",
          "update browser_sessions set state = 'bogus' where id = 'bsl_1'",
        ],
        [
          "23514",
          "browser_sessions_expires_after_acquired_chk",
          "update browser_sessions set expires_at = acquired_at where id = 'bsl_1'",
        ],
        [
          "23514",
          "browser_sessions_released_at_chk",
          "update browser_sessions set released_at = '2026-01-01T10:05:00Z' where id = 'bsl_1'",
        ],
        [
          "23514",
          "browser_sessions_released_at_chk",
          "update browser_sessions set state = 'released' where id = 'bsl_1'",
        ],
        [
          "23514",
          "browser_sessions_human_wait_until_chk",
          "update browser_sessions set state = 'waiting_human' where id = 'bsl_1'",
        ],
        [
          "23503",
          "browser_sessions_profile_tenant_fk",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_xsec', 'w1', 'sec_1b', 'bp_1', 'rnr_1', 'released', 99, '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z', '2026-01-01T10:05:00Z')",
        ],
        [
          "23503",
          "browser_sessions_profile_tenant_fk",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_xws', 'w1', 'sec_1', 'bp_2', 'rnr_1', 'released', 99, '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z', '2026-01-01T10:05:00Z')",
        ],
        [
          "23503",
          "browser_sessions_profile_tenant_fk",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_xrnr_same_ws', 'w1', 'sec_1', 'bp_1', 'rnr_1b', 'released', 99, '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z', '2026-01-01T10:05:00Z')",
        ],
        [
          "23503",
          "browser_sessions_profile_tenant_fk",
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_xrnr', 'w1', 'sec_1', 'bp_1', 'rnr_2', 'released', 99, '2026-01-01T10:00:00Z', '2026-01-01T10:10:00Z', '2026-01-01T10:05:00Z')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        update browser_sessions set state = 'released', released_at = '2026-01-01T10:05:00Z' where id = 'bsl_1';
        insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at)
          values ('bsl_2', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'active', 2, '2026-01-01T10:06:00Z', '2026-01-01T10:16:00Z');
      `);

      expect(
        await refusal(
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_dup_gen', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'released', 1, '2026-01-01T10:07:00Z', '2026-01-01T10:17:00Z', '2026-01-01T10:08:00Z')",
        ),
      ).toEqual({
        statement:
          "insert into browser_sessions (id, workspace_id, sector_id, profile_id, runner_id, state, generation, acquired_at, expires_at, released_at) values ('bsl_dup_gen', 'w1', 'sec_1', 'bp_1', 'rnr_1', 'released', 1, '2026-01-01T10:07:00Z', '2026-01-01T10:17:00Z', '2026-01-01T10:08:00Z')",
        code: "23505",
        constraint: "browser_sessions_profile_generation_uq",
      });

      await pg.exec(`
        insert into browser_interventions (id, workspace_id, agent_id, runner_id, kind, status, instructions, sector_id, process_run_id, step_id, profile_id, lease_id, expires_at)
          values ('bi_proc', 'w1', null, 'rnr_1', 'captcha', 'pending', 'Solve captcha', 'sec_1', 'prun_1', 'step_login', 'bp_1', 'bsl_2', '2026-01-01T10:20:00Z');
        insert into browser_log_entries (id, workspace_id, agent_id, runner_id, sector_id, process_run_id, step_id, profile_id, tool, action, outcome, at)
          values ('ble_proc', 'w1', null, 'rnr_1', 'sec_1', 'prun_1', 'step_login', 'bp_1', 'browser_navigate', '{"url":"https://erp.example.com"}'::jsonb, 'ok', '2026-01-01T10:07:00Z');
      `);

      for (const [code, constraint, statement] of [
        [
          "23514",
          "browser_interventions_owner_chk",
          "insert into browser_interventions (id, workspace_id, agent_id, runner_id, kind, status, instructions, sector_id, expires_at) values ('bi_orphan', 'w1', null, 'rnr_1', 'login', 'pending', 'No owner', null, '2026-01-01T10:20:00Z')",
        ],
        [
          "23514",
          "browser_log_entries_owner_chk",
          "insert into browser_log_entries (id, workspace_id, agent_id, runner_id, sector_id, tool, action, outcome, at) values ('ble_orphan', 'w1', null, 'rnr_1', null, 'browser_read', '{}'::jsonb, 'ok', '2026-01-01T10:07:00Z')",
        ],
        [
          "23503",
          "browser_interventions_profile_tenant_fk",
          "update browser_interventions set profile_id = 'bp_2' where id = 'bi_proc'",
        ],
        [
          "23503",
          "browser_interventions_lease_tenant_fk",
          "update browser_interventions set lease_id = 'bsl_w2' where id = 'bi_proc'",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec("delete from users where id = 'u1'");
      expect((await pg.query("select created_by from browser_profiles where id = 'bp_1'")).rows).toEqual([
        { created_by: null },
      ]);

      await pg.exec("delete from browser_sessions where id = 'bsl_2'");
      expect(
        (
          await pg.query(
            "select workspace_id, profile_id, lease_id from browser_interventions where id = 'bi_proc'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", profile_id: "bp_1", lease_id: null }]);

      await pg.exec("delete from browser_profiles where id = 'bp_1'");
      expect(
        (
          await pg.query(
            "select workspace_id, profile_id, lease_id from browser_interventions where id = 'bi_proc'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", profile_id: null, lease_id: null }]);
    } finally {
      await pg.close();
    }
  }, 30_000);
});
