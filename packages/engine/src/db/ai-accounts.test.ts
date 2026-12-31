import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR } from "./index";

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

describe("0040 ai execution accounts and inference schema", () => {
  test("upgrades pre-0040 runners rows with safe defaults", async () => {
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
      const targetIdx = journal.entries.findIndex(
        (entry) => entry.tag === "0040_ai_execution_accounts_and_inference",
      );
      if (targetIdx < 0) throw new Error("missing 0040_ai_execution_accounts_and_inference migration entry");
      for (const entry of journal.entries.slice(0, targetIdx)) await apply(entry.tag);
      await pg.exec(`
        insert into users (id, name, email) values ('u_pre', 'Pre', 'pre@example.com');
        insert into workspaces (id, name) values ('w_pre', 'Pre WS');
        insert into runners (id, workspace_id, name, token_hash, store_key, paired_by_user_id)
          values ('rnr_pre', 'w_pre', 'Existing Runner', 'th_pre', 'sk_pre', 'u_pre');
      `);
      const target = journal.entries[targetIdx];
      if (!target) throw new Error("missing 0040_ai_execution_accounts_and_inference migration entry");
      await apply(target.tag);
      const row = (
        await pg.query<{ scope: string; roles: string[]; max_concurrent_harnesses: number }>(
          "select scope, roles, max_concurrent_harnesses from runners where id = 'rnr_pre'",
        )
      ).rows[0];
      expect(row).toEqual({
        scope: "personal",
        roles: [],
        max_concurrent_harnesses: 4,
      });
    } finally {
      await pg.close();
    }
  }, 30_000);

  test("enforces defaults, check constraints, active grant uniqueness, cross-workspace FKs, and column-scoped SET NULL deletes", async () => {
    const { pg, refusal } = await bootDb();
    try {
      await pg.exec(`
        insert into users (id, name, email) values ('u1', 'Ana', 'u1@example.com');
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into sectors (id, workspace_id, name, slug) values ('sec_1', 'w1', 'Ops', 'ops'), ('sec_2', 'w2', 'Sales', 'sales');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance, is_primary)
          values ('agt_1', 'w1', 'Principal W1', 'p1', 'claude-sonnet', 'u1', '{"adornment":"","color":"#000","eyes":"dot","mouth":"smile"}'::jsonb, true),
                 ('agt_2', 'w2', 'Principal W2', 'p2', 'claude-sonnet', 'u1', '{"adornment":"","color":"#000","eyes":"dot","mouth":"smile"}'::jsonb, true);
        insert into processes (id, workspace_id, sector_id, name)
          values ('prc_1', 'w1', 'sec_1', 'Proc W1'), ('prc_2', 'w2', 'sec_2', 'Proc W2');
        insert into process_versions (id, workspace_id, process_id, n, spec_json, spec_hash, author)
          values ('pv_1', 'w1', 'prc_1', 1, '{}'::jsonb, 'h1', '{"type":"person","id":"u1"}'::jsonb),
                 ('pv_2', 'w2', 'prc_2', 1, '{}'::jsonb, 'h2', '{"type":"person","id":"u1"}'::jsonb);
        insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger)
          values ('prun_1', 'w1', 'sec_1', 'prc_1', 1, 'manual'),
                 ('prun_2', 'w2', 'sec_2', 'prc_2', 1, 'manual');
        insert into runs (id, workspace_id, agent_id, model)
          values ('run_1', 'w1', 'agt_1', 'claude-sonnet'),
                 ('run_2', 'w2', 'agt_2', 'claude-sonnet');
        insert into credentials (id, workspace_id, label, provider, secret, key_preview)
          values ('cred_1', 'w1', 'OpenAI W1', 'openai', 'enc1', 'sk-...1'),
                 ('cred_2', 'w2', 'OpenAI W2', 'openai', 'enc2', 'sk-...2');
        insert into runners (id, workspace_id, name, token_hash, store_key, paired_by_user_id)
          values ('rnr_1', 'w1', 'Mac W1', 'th1', 'sk1', 'u1'),
                 ('rnr_2', 'w2', 'Mac W2', 'th2', 'sk2', 'u1');
      `);

      const runnerDefaults = (
        await pg.query<{ scope: string; roles: string[]; max_concurrent_harnesses: number }>(
          "select scope, roles, max_concurrent_harnesses from runners where id = 'rnr_1'",
        )
      ).rows[0];
      expect(runnerDefaults).toEqual({
        scope: "personal",
        roles: [],
        max_concurrent_harnesses: 4,
      });

      for (const [code, constraint, change] of [
        ["23514", "runners_scope_chk", "scope = 'global'"],
        ["23514", "runners_roles_chk", "roles = '{}'::jsonb"],
        ["23514", "runners_max_concurrent_harnesses_chk", "max_concurrent_harnesses = 0"],
      ] as const) {
        const statement = `update runners set ${change} where id = 'rnr_1'`;
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        insert into ai_execution_accounts (id, workspace_id, label, kind, sharing, status, owner_user_id, credential_id)
          values ('acc_api', 'w1', 'Workspace OpenAI', 'api_credential', 'workspace', 'active', 'u1', 'cred_1');
        insert into ai_execution_accounts (id, workspace_id, label, kind, sharing, status, owner_user_id, runner_id, executor, model)
          values ('acc_rnr', 'w1', 'Personal Claude', 'runner_harness', 'personal', 'active', 'u1', 'rnr_1', 'claude_code', 'claude-sonnet');
        insert into ai_execution_accounts (id, workspace_id, label, kind, sharing, status, owner_user_id, credential_id)
          values ('acc_w2', 'w2', 'Other WS', 'api_credential', 'workspace', 'active', 'u1', 'cred_2');
      `);

      for (const [code, constraint, statement] of [
        [
          "23514",
          "ai_execution_accounts_label_nonempty_chk",
          "update ai_execution_accounts set label = '   ' where id = 'acc_api'",
        ],
        [
          "23514",
          "ai_execution_accounts_binding_chk",
          "update ai_execution_accounts set kind = 'bogus' where id = 'acc_api'",
        ],
        [
          "23514",
          "ai_execution_accounts_sharing_chk",
          "update ai_execution_accounts set sharing = 'public' where id = 'acc_api'",
        ],
        [
          "23514",
          "ai_execution_accounts_status_chk",
          "update ai_execution_accounts set status = 'deleted' where id = 'acc_api'",
        ],
        [
          "23514",
          "ai_execution_accounts_max_concurrency_chk",
          "update ai_execution_accounts set max_concurrency = 0 where id = 'acc_api'",
        ],
        [
          "23514",
          "ai_execution_accounts_binding_chk",
          "insert into ai_execution_accounts (id, workspace_id, label, kind, owner_user_id, runner_id, executor) values ('bad_api', 'w1', 'Bad', 'api_credential', 'u1', 'rnr_1', 'codex')",
        ],
        [
          "23514",
          "ai_execution_accounts_binding_chk",
          "insert into ai_execution_accounts (id, workspace_id, label, kind, owner_user_id, runner_id) values ('bad_rnr_no_exec', 'w1', 'Bad', 'runner_harness', 'u1', 'rnr_1')",
        ],
        [
          "23514",
          "ai_execution_accounts_binding_chk",
          "insert into ai_execution_accounts (id, workspace_id, label, kind, owner_user_id, credential_id, runner_id, executor) values ('bad_both', 'w1', 'Bad', 'runner_harness', 'u1', 'cred_1', 'rnr_1', 'codex')",
        ],
        [
          "23503",
          "ai_execution_accounts_credential_tenant_fk",
          "insert into ai_execution_accounts (id, workspace_id, label, kind, owner_user_id, credential_id) values ('xws_cred', 'w1', 'Cross', 'api_credential', 'u1', 'cred_2')",
        ],
        [
          "23503",
          "ai_execution_accounts_runner_tenant_fk",
          "insert into ai_execution_accounts (id, workspace_id, label, kind, owner_user_id, runner_id, executor) values ('xws_rnr', 'w1', 'Cross', 'runner_harness', 'u1', 'rnr_2', 'codex')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, max_concurrency, max_daily_runs, max_monthly_usd, granted_by_user_id)
          values ('gr_1', 'w1', 'acc_api', 'sec_1', '["sector","process"]'::jsonb, 2, 100, 25.5, 'u1');
        insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, granted_by_user_id)
          values ('gr_wide', 'w1', 'acc_api', null, '["utility"]'::jsonb, 'u1');
      `);

      for (const [code, constraint, statement] of [
        [
          "23505",
          "ai_execution_grants_active_scope_uq",
          "insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, granted_by_user_id) values ('gr_dup_sec', 'w1', 'acc_api', 'sec_1', '[\"sector\"]'::jsonb, 'u1')",
        ],
        [
          "23505",
          "ai_execution_grants_active_scope_uq",
          "insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, granted_by_user_id) values ('gr_dup_wide', 'w1', 'acc_api', null, '[\"utility\"]'::jsonb, 'u1')",
        ],
        [
          "23514",
          "ai_execution_grants_purposes_chk",
          "update ai_execution_grants set purposes = '[]'::jsonb where id = 'gr_1'",
        ],
        [
          "23514",
          "ai_execution_grants_max_concurrency_chk",
          "update ai_execution_grants set max_concurrency = 0 where id = 'gr_1'",
        ],
        [
          "23514",
          "ai_execution_grants_max_daily_runs_chk",
          "update ai_execution_grants set max_daily_runs = 0 where id = 'gr_1'",
        ],
        [
          "23514",
          "ai_execution_grants_max_monthly_usd_chk",
          "update ai_execution_grants set max_monthly_usd = 0 where id = 'gr_1'",
        ],
        [
          "23514",
          "ai_execution_grants_revoked_chk",
          "update ai_execution_grants set revoked_at = now() where id = 'gr_1'",
        ],
        [
          "23503",
          "ai_execution_grants_account_tenant_fk",
          "insert into ai_execution_grants (id, workspace_id, account_id, purposes, granted_by_user_id) values ('gr_xacc', 'w1', 'acc_w2', '[\"principal\"]'::jsonb, 'u1')",
        ],
        [
          "23503",
          "ai_execution_grants_sector_tenant_fk",
          "insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, granted_by_user_id) values ('gr_xsec', 'w1', 'acc_api', 'sec_2', '[\"sector\"]'::jsonb, 'u1')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        update ai_execution_grants set revoked_at = now(), revoked_by_user_id = 'u1' where id = 'gr_wide';
        insert into ai_execution_grants (id, workspace_id, account_id, sector_id, purposes, granted_by_user_id)
          values ('gr_wide_2', 'w1', 'acc_api', null, '["utility"]'::jsonb, 'u1');
      `);

      await pg.exec(`
        insert into inference_requests (id, workspace_id, purpose, mode, sector_id, agent_id, run_id, process_run_id, selected_account_id, status)
          values ('req_1', 'w1', 'sector', 'harness_managed_loop', 'sec_1', 'agt_1', 'run_1', 'prun_1', 'acc_rnr', 'running');
        insert into inference_attempts (id, workspace_id, request_id, attempt_number, lane_kind, account_id, runner_id, executor, status)
          values ('att_1', 'w1', 'req_1', 1, 'harness', 'acc_rnr', 'rnr_1', 'claude_code', 'running');
      `);

      for (const [code, constraint, statement] of [
        [
          "23505",
          "inference_attempts_request_attempt_uq",
          "insert into inference_attempts (id, workspace_id, request_id, attempt_number, lane_kind) values ('att_dup', 'w1', 'req_1', 1, 'api')",
        ],
        [
          "23514",
          "inference_attempts_attempt_number_chk",
          "insert into inference_attempts (id, workspace_id, request_id, attempt_number, lane_kind) values ('att_zero', 'w1', 'req_1', 0, 'api')",
        ],
        [
          "23503",
          "inference_requests_selected_account_tenant_fk",
          "update inference_requests set selected_account_id = 'acc_w2' where id = 'req_1'",
        ],
        [
          "23503",
          "inference_requests_agent_tenant_fk",
          "update inference_requests set agent_id = 'agt_2' where id = 'req_1'",
        ],
        [
          "23503",
          "inference_requests_run_tenant_fk",
          "update inference_requests set run_id = 'run_2' where id = 'req_1'",
        ],
        [
          "23503",
          "inference_requests_process_run_tenant_fk",
          "update inference_requests set process_run_id = 'prun_2' where id = 'req_1'",
        ],
        [
          "23503",
          "inference_attempts_request_tenant_fk",
          "insert into inference_attempts (id, workspace_id, request_id, attempt_number, lane_kind) values ('att_xws', 'w2', 'req_1', 2, 'api')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec("delete from runners where id = 'rnr_1'");
      expect(
        (
          await pg.query(
            "select workspace_id, selected_account_id, sector_id, agent_id, run_id, process_run_id from inference_requests where id = 'req_1'",
          )
        ).rows,
      ).toEqual([
        {
          workspace_id: "w1",
          selected_account_id: null,
          sector_id: "sec_1",
          agent_id: "agt_1",
          run_id: "run_1",
          process_run_id: "prun_1",
        },
      ]);
      expect(
        (
          await pg.query(
            "select workspace_id, account_id, runner_id from inference_attempts where id = 'att_1'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", account_id: null, runner_id: null }]);

      await pg.exec("delete from runs where id = 'run_1'");
      await pg.exec("delete from agents where id = 'agt_1'");
      await pg.exec("delete from process_runs where id = 'prun_1'");
      await pg.exec("delete from processes where id = 'prc_1'");
      await pg.exec("delete from sectors where id = 'sec_1'");
      expect(
        (
          await pg.query(
            "select workspace_id, sector_id, agent_id, run_id, process_run_id from inference_requests where id = 'req_1'",
          )
        ).rows,
      ).toEqual([
        {
          workspace_id: "w1",
          sector_id: null,
          agent_id: null,
          run_id: null,
          process_run_id: null,
        },
      ]);
      expect((await pg.query("select id from ai_execution_grants where id = 'gr_1'")).rows).toEqual([]);
    } finally {
      await pg.close();
    }
  }, 30_000);
});
