import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { type Catalog, type CatalogQuery, readCatalog } from "./catalog";
import expected from "./fixtures/catalog.json";
import basesRelations from "./fixtures/catalog-bases-relations.json";
import calendarAgents from "./fixtures/catalog-calendar-agents-feeds-and-google.json";
import confinedLessons from "./fixtures/catalog-confined-lessons-and-free-channel-names.json";
import connectorsP1 from "./fixtures/catalog-connectors-p1.json";
import conversation from "./fixtures/catalog-conversation.json";
import debatesP1 from "./fixtures/catalog-debates-p1.json";
import externalChannels from "./fixtures/catalog-external-channels.json";
import identityFirstAttempt from "./fixtures/catalog-identity-first-attempt.json";
import issueDelegates from "./fixtures/catalog-issue-delegates-sessions-fields.json";
import mcpTokenScopes from "./fixtures/catalog-mcp-token-scopes.json";
import memoryBitemporalAndArchives from "./fixtures/catalog-memory-bitemporal-and-archives.json";
import messageEffects from "./fixtures/catalog-message-effects.json";
import routineVersions from "./fixtures/catalog-routine-versions-drafts-and-triggers.json";
import secureBrowserP1 from "./fixtures/catalog-secure-browser-p1.json";
import secureRunnerP1 from "./fixtures/catalog-secure-runner-p1.json";
import wikiAnnotations from "./fixtures/catalog-wiki-annotations.json";
import { MIGRATIONS_DIR, openDb } from "./index";

// The fixture is the catalog of the database the product ran on before the port, with every name
// translated to the Vanr vocabulary. The initial migration alone has to rebuild it exactly; each later
// migration adds what its own fixture lists, or redefines an object of the same table and name (an index whose
// condition changed), and changes nothing else, so the whole chain builds the historical catalog plus those.
const fixture: Catalog = expected;
/** What each migration after the initial one adds, in the order of the journal. */
const additions: Partial<Catalog>[] = [
  basesRelations,
  wikiAnnotations,
  identityFirstAttempt,
  messageEffects,
  confinedLessons,
  debatesP1,
  secureBrowserP1,
  issueDelegates,
  connectorsP1,
  routineVersions,
  conversation,
  // The reply-mode backfill only rewrites rows.
  {},
  secureRunnerP1,
  calendarAgents,
  mcpTokenScopes,
  memoryBitemporalAndArchives,
  externalChannels,
];

const sections = [
  "extensions",
  "tables",
  "columns",
  "constraints",
  "indexes",
  "sequences",
  "triggers",
  "functions",
] as const;

const key = (x: unknown) => JSON.stringify(x);
const named = (x: unknown) => x as { table?: string; name?: string };
const sameObject = (a: unknown, b: unknown) =>
  named(a).name !== undefined && named(a).table === named(b).table && named(a).name === named(b).name;
const sorted = <T>(xs: readonly T[]) =>
  [...xs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

/**
 * Compares section by section, so a failure names what differs instead of dumping the whole catalog. With
 * `added`, the expected catalog is the fixture plus those additions.
 */
async function expectFixture(query: CatalogQuery, added: readonly Partial<Catalog>[] = []) {
  const actual = await readCatalog(query);
  for (const section of sections) {
    let want: unknown[] = [...fixture[section]];
    // A later entry with the same table and name replaces the earlier one (the migration redefined it).
    for (const item of added.flatMap((a): unknown[] => a[section] ?? []))
      want = [...want.filter((w) => !sameObject(w, item)), item];
    const got: unknown[] = actual[section];
    expect({ [section]: added.length ? sorted(got) : got }).toEqual({
      [section]: added.length ? sorted(want) : want,
    });
  }
}

/** Applies only the initial migration's statements, as the migrator would. */
async function initialOnly(pg: PGlite) {
  const text = await Bun.file(join(MIGRATIONS_DIR, "0000_init.sql")).text();
  for (const statement of text.split("--> statement-breakpoint"))
    if (statement.trim()) await pg.exec(statement);
}

describe("the migrations", () => {
  test("the initial one alone builds the historical catalog on PGlite", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      await initialOnly(pg);
      await expectFixture(async (text) => (await pg.query<Record<string, unknown>>(text)).rows);
    } finally {
      await pg.close();
    }
  });

  test("the whole chain builds the historical catalog plus each migration's additions on PGlite", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
      await expectFixture(async (text) => (await pg.query<Record<string, unknown>>(text)).rows, additions);
    } finally {
      await pg.close();
    }
  });

  test("every migration in the journal has its additions listed", async () => {
    const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
    expect(journal.entries.length).toBe(1 + additions.length);
  });

  test("0005 confines the old feedback lessons of a private channel or a DM, and only those, and drops people from private debates' search readers, once", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const backfill = tags.find((t) => t.startsWith("0005_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(backfill))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into channels (id, workspace_id, name, visibility) values
          ('ch_open', 'w', 'open', 'public'), ('ch_secret', 'w', 'secret', 'private');
        insert into channels (id, workspace_id, name, kind, dm_key) values ('ch_dm', 'w', 'dm', 'dm', 'a|b');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance)
          values ('ag', 'w', 'Lia', 'lia', 'm', 'u', '{}');
        insert into messages (id, workspace_id, channel_id, author_kind, author_id, body) values
          ('m_open', 'w', 'ch_open', 'person', 'u', 'x'), ('m_secret', 'w', 'ch_secret', 'person', 'u', 'x'),
          ('m_dm', 'w', 'ch_dm', 'person', 'u', 'x');
        insert into memories (id, workspace_id, agent_id, text, source, origin_message_id) values
          ('l_open', 'w', 'ag', 'a', 'feedback', 'm_open'), ('l_secret', 'w', 'ag', 'b', 'feedback', 'm_secret'),
          ('l_dm', 'w', 'ag', 'c', 'feedback', 'm_dm'), ('l_gone', 'w', 'ag', 'd', 'feedback', 'm_deleted'),
          ('n_secret', 'w', 'ag', 'e', 'conversation', 'm_secret');
        insert into search_chunks (workspace_id, source_kind, source_id, ordinal, title, title_fold, text, tsv, url,
          scope_kind, channel_id, principals, created_at, updated_at, text_hash) values
          ('w', 'debate', 'deb', 0, 't', 't', 'x', ''::tsvector, '/d', 'channel', 'ch_secret',
            '{user:u1,agent:ag,user:u2}', now(), now(), 'h'),
          ('w', 'file', 'f', 0, 't', 't', 'x', ''::tsvector, '/f', 'private', null, '{user:u1}', now(), now(), 'h');
      `);
      await run(backfill);
      const confined = async () =>
        (
          await pg.query<{ id: string; channel_id: string | null }>(
            "select id, channel_id from memories order by id",
          )
        ).rows;
      const want = [
        { id: "l_dm", channel_id: "ch_dm" },
        { id: "l_gone", channel_id: null },
        { id: "l_open", channel_id: null },
        { id: "l_secret", channel_id: "ch_secret" },
        { id: "n_secret", channel_id: null },
      ];
      expect(await confined()).toEqual(want);
      // A private channel's debate keeps only its agents as readers from outside; a file's readers stay.
      const readers = async () =>
        (
          await pg.query<{ source_kind: string; principals: string[] }>(
            "select source_kind, principals from search_chunks order by source_kind",
          )
        ).rows;
      const readersWant = [
        { source_kind: "debate", principals: ["agent:ag"] },
        { source_kind: "file", principals: ["user:u1"] },
      ];
      expect(await readers()).toEqual(readersWant);
      // Run again (the updates alone, the column being there): nothing changes.
      const text = await Bun.file(join(MIGRATIONS_DIR, `${backfill}.sql`)).text();
      for (const update of text.split("--> statement-breakpoint").filter((st) => st.includes("UPDATE")))
        await pg.exec(update);
      expect(await confined()).toEqual(want);
      expect(await readers()).toEqual(readersWant);
    } finally {
      await pg.close();
    }
  });

  test("0015 gives pre-existing mcp_tokens rows the legacy default scopes without widening", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const target = tags.find((t) => t.startsWith("0015_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into mcp_tokens (id, workspace_id, user_id, name, token_hash, hint, expires_at)
          values ('mcpt_old', 'w', 'u1', 'Legacy token', 'hash_old', '1234', now() + interval '30 days');
      `);
      await run(target);
      const rows = (
        await pg.query<{ id: string; scopes: string[] }>(
          "select id, scopes from mcp_tokens where id = 'mcpt_old'",
        )
      ).rows;
      expect(rows).toEqual([{ id: "mcpt_old", scopes: ["chat", "wiki", "issues"] }]);
    } finally {
      await pg.close();
    }
  });

  test("0016 preserves pre-existing memories and memory_reviews, enforces checked reasons, and allows legacy inserts", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const target = tags.find((t) => t.startsWith("0016_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w', 'W');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance)
          values ('ag', 'w', 'Lia', 'lia', 'm', 'u1', '{}');
        insert into memories (id, workspace_id, agent_id, scope, path, text)
          values ('mem_old', 'w', 'ag', 'agent', 'notes/a.md', 'Legacy memory');
        insert into memory_versions (id, workspace_id, memory_id, seq, op, text, path, archived, sha256, author_kind)
          values ('mv_old', 'w', 'mem_old', 1, 'create', 'Legacy memory', 'notes/a.md', false, 'sha_old', 'person');
        insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool)
          values ('mrv_old', 'w', 'ag', 'agent', 'create', 'Legacy candidate', '{}', 'remember');
      `);
      await run(target);
      const memRows = (
        await pg.query<{
          id: string;
          valid_from: Date | null;
          valid_until: Date | null;
          superseded_by: string | null;
          confidence: number;
        }>("select id, valid_from, valid_until, superseded_by, confidence from memories where id = 'mem_old'")
      ).rows;
      expect(memRows).toEqual([
        { id: "mem_old", valid_from: null, valid_until: null, superseded_by: null, confidence: 1 },
      ]);
      const verRows = (
        await pg.query<{
          id: string;
          valid_from: Date | null;
          valid_until: Date | null;
        }>("select id, valid_from, valid_until from memory_versions where id = 'mv_old'")
      ).rows;
      expect(verRows).toEqual([{ id: "mv_old", valid_from: null, valid_until: null }]);
      const revRows = (
        await pg.query<{
          id: string;
          reason: string;
          conflicting_memory_id: string | null;
          conflicting_base_sha256: string | null;
        }>(
          "select id, reason, conflicting_memory_id, conflicting_base_sha256 from memory_reviews where id = 'mrv_old'",
        )
      ).rows;
      expect(revRows).toEqual([
        {
          id: "mrv_old",
          reason: "untrusted_source",
          conflicting_memory_id: null,
          conflicting_base_sha256: null,
        },
      ]);
      // Old-binary insert omitting all 0016 columns succeeds cleanly during rolling upgrades.
      await pg.exec(`
        insert into memories (id, workspace_id, agent_id, scope, path, text)
          values ('mem_rolling', 'w', 'ag', 'agent', 'notes/b.md', 'Old binary write');
        insert into memory_versions (id, workspace_id, memory_id, seq, op, text, path, archived, sha256, author_kind)
          values ('mv_rolling', 'w', 'mem_rolling', 1, 'create', 'Old binary write', 'notes/b.md', false, 'sha_roll', 'person');
        insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool)
          values ('mrv_rolling', 'w', 'ag', 'agent', 'create', 'Old binary review', '{}', 'remember');
      `);
      // Archived canceled-before-start empty window (valid_until = valid_from, archived = true) is allowed.
      await pg.exec(`
        insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
          values ('mem_canceled', 'w', 'ag', 'agent', 'Canceled future', true, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z');
      `);
      // Invalid reason fails the checked constraint.
      let rejected = false;
      try {
        await pg.exec(`
          insert into memory_reviews (id, workspace_id, agent_id, scope, op, text, origin, tool, reason)
            values ('mrv_bad', 'w', 'ag', 'agent', 'create', 'Bad', '{}', 'remember', 'unknown_reason');
        `);
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
      // Inverted temporal window (valid_until < valid_from) and active empty window (archived = false, valid_until = valid_from) fail.
      for (const badSql of [
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_win', 'w', 'ag', 'agent', 'Bad window', false, '2026-06-01T00:00:00Z', '2026-05-01T00:00:00Z')`,
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_arch_inv', 'w', 'ag', 'agent', 'Bad arch inv', true, '2026-06-01T00:00:00Z', '2026-05-01T00:00:00Z')`,
        `insert into memories (id, workspace_id, agent_id, scope, text, archived, valid_from, valid_until)
           values ('mem_bad_empty', 'w', 'ag', 'agent', 'Bad active empty', false, '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')`,
      ]) {
        let windowRejected = false;
        try {
          await pg.exec(badSql);
        } catch {
          windowRejected = true;
        }
        expect(windowRejected).toBe(true);
      }
    } finally {
      await pg.close();
    }
  });

  test("0017 enforces tenant-bound composite FKs, provider check, and durable event idempotency", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const journal = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = journal.entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        for (const statement of text.split("--> statement-breakpoint"))
          if (statement.trim()) await pg.exec(statement);
      };
      const target = tags.find((t) => t.startsWith("0017_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into channels (id, workspace_id, name, visibility) values
          ('ch1', 'w1', 'general', 'public'),
          ('ch2', 'w2', 'general', 'public');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}'),
          ('ag2', 'w2', 'Max', 'max', 'm', 'u2', '{}');
      `);
      await run(target);
      // Same-workspace bridge succeeds with auto_reply_enabled defaulting to false and enabled defaulting to true.
      await pg.exec(`
        insert into external_channel_bridges
          (id, workspace_id, provider, label, channel_id, agent_id, base_url, sealed_secret, webhook_secret_hash)
        values
          ('ecb_1', 'w1', 'chatwoot', 'Support', 'ch1', 'ag1', 'https://cw.example', 'v1.a.b.c', 'hash1');
      `);
      const rows = (
        await pg.query<{ auto_reply_enabled: boolean; enabled: boolean; allowlist_json: string[] }>(
          "select auto_reply_enabled, enabled, allowlist_json from external_channel_bridges where id = 'ecb_1'",
        )
      ).rows;
      expect(rows).toEqual([{ auto_reply_enabled: false, enabled: true, allowlist_json: [] }]);
      // Cross-workspace channel or agent is rejected by the tenant-bound composite FKs.
      for (const badSql of [
        `insert into external_channel_bridges
          (id, workspace_id, provider, label, channel_id, agent_id, base_url, sealed_secret, webhook_secret_hash)
         values ('ecb_xch', 'w1', 'chatwoot', 'Bad', 'ch2', 'ag1', 'https://cw.example', 'v1.a.b.c', 'h')`,
        `insert into external_channel_bridges
          (id, workspace_id, provider, label, channel_id, agent_id, base_url, sealed_secret, webhook_secret_hash)
         values ('ecb_xag', 'w1', 'uazapi', 'Bad', 'ch1', 'ag2', 'https://uaz.example', 'v1.a.b.c', 'h')`,
        `insert into external_channel_bridges
          (id, workspace_id, provider, label, channel_id, agent_id, base_url, sealed_secret, webhook_secret_hash)
         values ('ecb_badp', 'w1', 'baileys', 'Bad', 'ch1', 'ag1', 'https://x.example', 'v1.a.b.c', 'h')`,
      ]) {
        let rejected = false;
        try {
          await pg.exec(badSql);
        } catch {
          rejected = true;
        }
        expect(rejected).toBe(true);
      }
      // Event deduplication enforces unique (bridge_id, destination_epoch, external_event_id),
      // allowing the same external_event_id in a newer destination_epoch.
      await pg.exec(`
        insert into external_channel_events (id, workspace_id, bridge_id, destination_epoch, external_event_id, sender_id)
        values ('ece_1', 'w1', 'ecb_1', 1, 'evt_1', '+5511999999999');
      `);
      let dupRejected = false;
      try {
        await pg.exec(`
          insert into external_channel_events (id, workspace_id, bridge_id, destination_epoch, external_event_id, sender_id)
          values ('ece_2', 'w1', 'ecb_1', 1, 'evt_1', '+5511999999999');
        `);
      } catch {
        dupRejected = true;
      }
      expect(dupRejected).toBe(true);
      await pg.exec(`
        insert into external_channel_events (id, workspace_id, bridge_id, destination_epoch, external_event_id, sender_id)
        values ('ece_3', 'w1', 'ecb_1', 2, 'evt_1', '+5511999999999');
      `);

      // Tenant-bound root message FK on external_channel_conversations rejects cross-workspace & cross-channel roots
      // and cascades when the root message is deleted.
      await pg.exec(`
        insert into channels (id, workspace_id, name, visibility) values ('ch1b', 'w1', 'other', 'public');
        insert into messages (id, workspace_id, channel_id, author_kind, author_id, body) values
          ('m_w1_ch1', 'w1', 'ch1', 'agent', 'ag1', 'root 1'),
          ('m_w1_ch1b', 'w1', 'ch1b', 'agent', 'ag1', 'root other ch'),
          ('m_w2_ch2', 'w2', 'ch2', 'agent', 'ag2', 'root other ws');
      `);
      for (const badConvSql of [
        `insert into external_channel_conversations
          (id, workspace_id, bridge_id, channel_id, destination_epoch, external_conversation_key, thread_root_message_id)
         values ('ecc_xws', 'w1', 'ecb_1', 'ch2', 1, 'conv:1', 'm_w2_ch2')`,
        `insert into external_channel_conversations
          (id, workspace_id, bridge_id, channel_id, destination_epoch, external_conversation_key, thread_root_message_id)
         values ('ecc_xch', 'w1', 'ecb_1', 'ch1', 1, 'conv:2', 'm_w1_ch1b')`,
      ]) {
        let rejected = false;
        try {
          await pg.exec(badConvSql);
        } catch {
          rejected = true;
        }
        expect(rejected).toBe(true);
      }
      await pg.exec(`
        insert into external_channel_conversations
          (id, workspace_id, bridge_id, channel_id, destination_epoch, external_conversation_key, thread_root_message_id)
        values ('ecc_ok', 'w1', 'ecb_1', 'ch1', 1, 'conv:ok', 'm_w1_ch1');
      `);
      await pg.exec(`delete from messages where id = 'm_w1_ch1'`);
      const remainingConvs = (
        await pg.query<{ id: string }>("select id from external_channel_conversations where id = 'ecc_ok'")
      ).rows;
      expect(remainingConvs).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  // The comparison has to see these drifts; each one leaves every other part of the catalog alone.
  const drifts = [
    ["a disabled trigger", "alter table browser_log_entries disable trigger user"],
    ["a column collation", 'alter table browser_log_entries alter column url type text collate "C"'],
  ] as const;
  for (const [what, statement] of drifts) {
    test(`notices ${what}`, async () => {
      const pg = new PGlite({ extensions: { pg_trgm } });
      try {
        await migrate(drizzle({ client: pg }), { migrationsFolder: MIGRATIONS_DIR });
        const query = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
        // the chain's catalog is the fixture plus the additions: the drift must show against that
        const before = await readCatalog(query);
        await pg.exec(statement);
        expect(await readCatalog(query)).not.toEqual(before);
      } finally {
        await pg.close();
      }
    });
  }

  test("tells apart collations of the same name in different schemas", async () => {
    const pg = new PGlite();
    try {
      await pg.exec(`create schema a; create schema b;
        create collation a.same from "C"; create collation b.same from "C";
        create table t (v text collate a.same)`);
      const query = async (text: string) => (await pg.query<Record<string, unknown>>(text)).rows;
      const before = await readCatalog(query);
      await pg.exec("alter table t alter column v type text collate b.same");
      expect(await readCatalog(query)).not.toEqual(before);
    } finally {
      await pg.close();
    }
  });

  // Runs only where a disposable Postgres is available (the CI job starts one); never point it at a
  // database you care about: it applies the migrations there.
  const url = process.env.VANR_TEST_POSTGRES_URL;
  test.skipIf(!url)("builds the expected catalog on Postgres", async () => {
    // openDb applies the migrations; its client is not exposed, so a second one reads the catalog.
    const { close } = await openDb({ kind: "postgres", url: url ?? "" });
    await close();
    const sql = postgres(url ?? "", { max: 1, onnotice: () => {} });
    try {
      await expectFixture(async (text) => [...(await sql.unsafe(text))], additions);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
