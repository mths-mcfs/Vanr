import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS_DIR } from "./index";

const MIGRATION_TAG = "0042_desk_contacts_and_identities";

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

describe("0042 desk contacts and identities schema", () => {
  test("upgrades pre-0042 external_conversations preserving existing rows", async () => {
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
        insert into workspaces (id, name) values ('w_pre', 'Pre WS');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_pre', 'w_pre', 'whatsapp', 'uazapi', 'WA', 'sec', 'hash');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle, contact_name)
          values ('ec_pre', 'w_pre', 'eb_pre', 'whatsapp', 1, 'chat:5511999990000', '5511999990000', 'Maria');
      `);
      const target = journal.entries[targetIdx];
      if (!target) throw new Error(`missing ${MIGRATION_TAG} migration entry`);
      await apply(target.tag);
      const row = (
        await pg.query<{ id: string; contact_id: string | null; contact_name: string | null }>(
          "select id, contact_id, contact_name from external_conversations where id = 'ec_pre'",
        )
      ).rows[0];
      expect(row).toEqual({
        id: "ec_pre",
        contact_id: null,
        contact_name: "Maria",
      });
    } finally {
      await pg.close();
    }
  }, 30_000);

  test("enforces checks, cross-tenant FKs, anti-email-unauth guard, uniqueness, and column-scoped SET NULL", async () => {
    const { pg, refusal } = await bootDb();
    try {
      await pg.exec(`
        insert into users (id, name, email) values ('u1', 'Ana', 'ana@example.com');
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into db_databases (id, workspace_id, title, created_by)
          values ('db_1', 'w1', 'CRM W1', '{"type":"person","id":"u1"}'::jsonb),
                 ('db_2', 'w2', 'CRM W2', '{"type":"person","id":"u1"}'::jsonb);
        insert into db_tables (id, workspace_id, database_id, name, title_prop_id)
          values ('tbl_1', 'w1', 'db_1', 'Clients', 'p_title'),
                 ('tbl_2', 'w2', 'db_2', 'Clients', 'p_title');
        insert into db_rows (id, workspace_id, table_id, position, created_by, edited_by)
          values ('row_1', 'w1', 'tbl_1', 'a0', '{"type":"person","id":"u1"}'::jsonb, '{"type":"person","id":"u1"}'::jsonb),
                 ('row_2', 'w2', 'tbl_2', 'a0', '{"type":"person","id":"u1"}'::jsonb, '{"type":"person","id":"u1"}'::jsonb);
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_1', 'w1', 'whatsapp', 'uazapi', 'WA W1', 'sec', 'hash1'),
                 ('eb_2', 'w2', 'whatsapp', 'uazapi', 'WA W2', 'sec', 'hash2');
        insert into desk_contacts (id, workspace_id, display_name, base_row_id)
          values ('dc_1', 'w1', 'Maria', 'row_1'),
                 ('dc_1b', 'w1', 'Maria 2', 'row_1'),
                 ('dc_2', 'w2', 'Joao', 'row_2');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle, contact_id)
          values ('ec_1', 'w1', 'eb_1', 'whatsapp', 1, 'chat:5511999991111', '5511999991111', 'dc_1'),
                 ('ec_2', 'w2', 'eb_2', 'whatsapp', 1, 'chat:5511999992222', '5511999992222', 'dc_2');
        insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value, verified, bridge_id)
          values ('dci_1', 'w1', 'dc_1', 'whatsapp', 'phone', '5511999991111', '+55 (11) 99999-1111', true, 'eb_1'),
                 ('dci_2', 'w2', 'dc_2', 'whatsapp', 'phone', '5511999991111', '+55 (11) 99999-1111', true, 'eb_2');
        insert into desk_contact_merges (id, workspace_id, source_contact_id, target_contact_id, status, reason, match_key)
          values ('dcm_1', 'w1', 'dc_1b', 'dc_1', 'suggested', 'shared_phone', 'phone:5511999991111');
      `);

      for (const [code, constraint, statement] of [
        [
          "23503",
          "desk_contacts_base_row_tenant_fk",
          "insert into desk_contacts (id, workspace_id, base_row_id) values ('dc_xrow', 'w1', 'row_2')",
        ],
        [
          "23514",
          "desk_contacts_merged_into_self_chk",
          "update desk_contacts set merged_into_contact_id = 'dc_1', merged_at = now() where id = 'dc_1'",
        ],
        [
          "23514",
          "desk_contacts_merged_at_chk",
          "update desk_contacts set merged_into_contact_id = 'dc_1', merged_at = null where id = 'dc_1b'",
        ],
        [
          "23503",
          "desk_contacts_merged_into_tenant_fk",
          "update desk_contacts set merged_into_contact_id = 'dc_2', merged_at = now() where id = 'dc_1b'",
        ],
        [
          "23503",
          "external_conversations_contact_tenant_fk",
          "update external_conversations set contact_id = 'dc_2' where id = 'ec_1'",
        ],
        [
          "23505",
          "desk_contact_identities_ws_plat_kind_val_uq",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_dup', 'w1', 'dc_1b', 'whatsapp', 'phone', '5511999991111', '5511999991111')",
        ],
        [
          "23514",
          "desk_contact_identities_value_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_unauth', 'w1', 'dc_1', 'email', 'external_key', 'email-unauth:acc1:1:42', 'sender@example.com')",
        ],
        [
          "23514",
          "desk_contact_identities_value_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_unauth_upper', 'w1', 'dc_1', 'email', 'email', '  EMAIL-UNAUTH:acc1:1:42 ', 'sender@example.com')",
        ],
        [
          "23514",
          "desk_contact_identities_raw_value_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_raw_unauth', 'w1', 'dc_1', 'email', 'email', 'a@b.com', 'email-unauth:acc1:1:42')",
        ],
        [
          "23514",
          "desk_contact_identities_value_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_blank', 'w1', 'dc_1', 'whatsapp', 'phone', '   ', '123')",
        ],
        [
          "23514",
          "desk_contact_identities_platform_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_plat', 'w1', 'dc_1', 'telegram', 'handle', '@a', '@a')",
        ],
        [
          "23514",
          "desk_contact_identities_kind_chk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_kind', 'w1', 'dc_1', 'whatsapp', 'ssn', '123', '123')",
        ],
        [
          "23503",
          "desk_contact_identities_contact_tenant_fk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value) values ('dci_xcontact', 'w1', 'dc_2', 'whatsapp', 'phone', '5511000000000', '5511000000000')",
        ],
        [
          "23503",
          "desk_contact_identities_bridge_tenant_fk",
          "insert into desk_contact_identities (id, workspace_id, contact_id, platform, identity_kind, identity_value, raw_value, bridge_id) values ('dci_xbridge', 'w1', 'dc_1', 'whatsapp', 'phone', '5511000000001', '5511000000001', 'eb_2')",
        ],
        [
          "23514",
          "desk_contact_merges_distinct_contacts_chk",
          "insert into desk_contact_merges (id, workspace_id, source_contact_id, target_contact_id, status, reason) values ('dcm_self', 'w1', 'dc_1', 'dc_1', 'suggested', 'same')",
        ],
        [
          "23514",
          "desk_contact_merges_lifecycle_chk",
          "update desk_contact_merges set status = 'bogus' where id = 'dcm_1'",
        ],
        [
          "23514",
          "desk_contact_merges_reason_nonempty_chk",
          "update desk_contact_merges set reason = '   ' where id = 'dcm_1'",
        ],
        [
          "23514",
          "desk_contact_merges_moved_ids_chk",
          "update desk_contact_merges set moved_identity_ids = '{}'::jsonb where id = 'dcm_1'",
        ],
        [
          "23514",
          "desk_contact_merges_lifecycle_chk",
          "update desk_contact_merges set status = 'merged' where id = 'dcm_1'",
        ],
        [
          "23514",
          "desk_contact_merges_lifecycle_chk",
          "update desk_contact_merges set status = 'reverted', confirmed_at = now() where id = 'dcm_1'",
        ],
        [
          "23503",
          "desk_contact_merges_target_tenant_fk",
          "insert into desk_contact_merges (id, workspace_id, source_contact_id, target_contact_id, status, reason) values ('dcm_xtarget', 'w1', 'dc_1', 'dc_2', 'suggested', 'xtenant')",
        ],
      ] as const) {
        expect(await refusal(statement)).toEqual({ statement, code, constraint });
      }

      await pg.exec(`
        update desk_contacts set merged_into_contact_id = 'dc_1', merged_at = now(), merged_by_user_id = 'u1' where id = 'dc_1b';
        update desk_contact_merges set status = 'merged', confirmed_by_user_id = 'u1', confirmed_at = now(), moved_identity_ids = '["dci_1"]'::jsonb where id = 'dcm_1';
      `);

      await pg.exec("delete from db_rows where id = 'row_1'");
      expect(
        (
          await pg.query(
            "select id, workspace_id, base_row_id from desk_contacts where id in ('dc_1', 'dc_1b') order by id",
          )
        ).rows,
      ).toEqual([
        { id: "dc_1", workspace_id: "w1", base_row_id: null },
        { id: "dc_1b", workspace_id: "w1", base_row_id: null },
      ]);

      await pg.exec("delete from external_bridges where id = 'eb_1'");
      expect(
        (await pg.query("select id, workspace_id, bridge_id from desk_contact_identities where id = 'dci_1'"))
          .rows,
      ).toEqual([{ id: "dci_1", workspace_id: "w1", bridge_id: null }]);

      await pg.exec(`
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash)
          values ('eb_1b', 'w1', 'whatsapp', 'uazapi', 'WA W1B', 'sec', 'hash1b');
        insert into external_conversations (id, workspace_id, bridge_id, platform, destination_epoch, external_key, contact_handle, contact_id)
          values ('ec_1b', 'w1', 'eb_1b', 'whatsapp', 1, 'chat:5511999993333', '5511999993333', 'dc_1');
      `);

      await pg.exec("delete from desk_contacts where id = 'dc_1'");
      expect(
        (await pg.query("select id, workspace_id, contact_id from external_conversations where id = 'ec_1b'"))
          .rows,
      ).toEqual([{ id: "ec_1b", workspace_id: "w1", contact_id: null }]);
      expect(
        (
          await pg.query(
            "select id, workspace_id, merged_into_contact_id from desk_contacts where id = 'dc_1b'",
          )
        ).rows,
      ).toEqual([{ id: "dc_1b", workspace_id: "w1", merged_into_contact_id: null }]);
      expect((await pg.query("select id from desk_contact_identities where id = 'dci_1'")).rows).toEqual([]);
      expect((await pg.query("select id from desk_contact_merges where id = 'dcm_1'")).rows).toEqual([]);
    } finally {
      await pg.close();
    }
  }, 30_000);
});
