import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import postgres from "postgres";
import { compactSnapshots, compactSnapshotText, isSnapshotFile } from "../../scripts/compact-snapshots.ts";
import { type Catalog, type CatalogQuery, readCatalog } from "./catalog";
import expected from "./fixtures/catalog.json";
import atendimentoBridges from "./fixtures/catalog-atendimento-bridges.json";
import basesRelations from "./fixtures/catalog-bases-relations.json";
import calendarAgents from "./fixtures/catalog-calendar-agents-feeds-and-google.json";
import confinedLessons from "./fixtures/catalog-confined-lessons-and-free-channel-names.json";
import connectorsP1 from "./fixtures/catalog-connectors-p1.json";
import conversation from "./fixtures/catalog-conversation.json";
import debatesP1 from "./fixtures/catalog-debates-p1.json";
import identityFirstAttempt from "./fixtures/catalog-identity-first-attempt.json";
import issueDelegates from "./fixtures/catalog-issue-delegates-sessions-fields.json";
import mcpTokenScopes from "./fixtures/catalog-mcp-token-scopes.json";
import memoryBitemporalAndArchives from "./fixtures/catalog-memory-bitemporal-and-archives.json";
import messageEffects from "./fixtures/catalog-message-effects.json";
import postBotsCore from "./fixtures/catalog-post-bots-core.json";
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
const durableHardening: Partial<Catalog> = {
  columns: [
    {
      table: "debates",
      name: "durable_start_intent_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "routine_executions",
      name: "durable_handoff_at",
      type: "timestamp with time zone",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "runs",
      name: "final_message_id",
      type: "text",
      notNull: false,
      default: null,
      collation: null,
    },
    {
      table: "runs",
      name: "would_do",
      type: "jsonb",
      notNull: false,
      default: null,
      collation: null,
    },
  ],
  indexes: [
    {
      table: "debates",
      name: "debates_durable_start_intent_idx",
      definition:
        "CREATE INDEX debates_durable_start_intent_idx ON public.debates USING btree (durable_start_intent_at) WHERE ((status = 'open'::text) AND (durable_start_intent_at IS NOT NULL))",
    },
    {
      table: "routine_executions",
      name: "routine_executions_durable_handoff_idx",
      definition:
        "CREATE INDEX routine_executions_durable_handoff_idx ON public.routine_executions USING btree (durable_handoff_at) WHERE (durable_handoff_at IS NOT NULL)",
    },
  ],
};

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
  atendimentoBridges,
  durableHardening,
  postBotsCore,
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

  test("every migration snapshot is compacted to a single line", () => {
    const metaDir = join(MIGRATIONS_DIR, "meta");
    const snapshots = readdirSync(metaDir).filter(isSnapshotFile).sort();
    expect(snapshots.length).toBeGreaterThan(0);
    const expanded = snapshots.filter((name) => {
      const raw = readFileSync(join(metaDir, name), "utf8");
      return raw !== compactSnapshotText(raw);
    });
    expect(
      expanded,
      "Run `bun run --cwd packages/engine db:compact-snapshots` to compact expanded snapshots.",
    ).toEqual([]);
  });

  test("compactSnapshots minifies expanded snapshots and leaves _journal.json alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "vanr-snapshots-"));
    try {
      const snap = join(dir, "0000_snapshot.json");
      const journal = join(dir, "_journal.json");
      const journalRaw = '{\n  "entries": []\n}\n';
      writeFileSync(snap, '{\n  "version": "7",\n  "tables": {}\n}\n', "utf8");
      writeFileSync(journal, journalRaw, "utf8");

      expect(compactSnapshots(dir)).toEqual(["0000_snapshot.json"]);
      expect(readFileSync(snap, "utf8")).toBe('{"version":"7","tables":{}}\n');
      expect(readFileSync(journal, "utf8")).toBe(journalRaw);
      expect(compactSnapshots(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test("0017 enforces Atendimento composite tenant FKs, platform/provider pairing, internal note check, and partial idempotency", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0017_")) ?? "";
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1','W1'), ('w2','W2');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1','w1','Lia','lia','m','u1','{}'), ('ag2','w2','Max','max','m','u2','{}');
        insert into mail_connections (id, workspace_id, provider, via, address, label) values
          ('mc1','w1','imap','imap','a@w1.test','W1'), ('mc2','w2','imap','imap','a@w2.test','W2');`);
      await run(target);
      await pg.exec(`
        insert into external_bridges (id,workspace_id,platform,provider,label,mail_connection_id,base_url,account_ref,sealed_secrets,webhook_secret_hash,agent_id) values
          ('eb_1','w1','whatsapp','whatsapp_cloud','Support','mc1','https://graph.example','pn_1','s','h1','ag1'),
          ('eb_2','w1','whatsapp','uazapi','Other',null,'https://uaz.example',null,'s','h2',null);
        insert into external_conversations (id,workspace_id,bridge_id,platform,destination_epoch,external_key,contact_handle,assigned_agent_id) values
          ('ec_1','w1','eb_1','whatsapp',1,'chat:5511999999999','5511999999999','ag1'),
          ('ec_2','w1','eb_1','whatsapp',2,'chat:5511999999999','5511999999999','ag1');
        insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,external_message_id,delivery_status) values
          ('em_1','w1','ec_1','eb_1',1,'inbound','contact','hi','wamid.1','received'),
          ('em_2','w1','ec_2','eb_1',2,'inbound','contact','e2','wamid.1','received'),
          ('em_n1','w1','ec_1','eb_1',1,'internal_note','person','n1',null,'internal'),
          ('em_n2','w1','ec_1','eb_1',1,'internal_note','person','n2',null,'internal');`);
      expect(
        (
          await pg.query(
            "select auto_reply_enabled, enabled, destination_epoch from external_bridges where id='eb_1'",
          )
        ).rows[0],
      ).toEqual({ auto_reply_enabled: false, enabled: true, destination_epoch: 1 });
      for (const sql of [
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash) values ('b1','w1','whatsapp','email_imap','B','s','h')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash) values ('b2','w1','whatsapp','unknown_provider','B','s','h')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,sealed_secrets,webhook_secret_hash,agent_id) values ('b3','w1','whatsapp','uazapi','B','s','h','ag2')`,
        `insert into external_bridges (id,workspace_id,platform,provider,label,mail_connection_id,sealed_secrets,webhook_secret_hash) values ('b4','w1','email','email_imap','BadMail','mc2','s','h')`,
        `insert into external_conversations (id,workspace_id,bridge_id,platform,destination_epoch,external_key,contact_handle) values ('c2','w2','eb_1','whatsapp',1,'k','h')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,external_message_id,delivery_status) values ('m3','w1','ec_1','eb_1',1,'inbound','contact','d','wamid.1','received')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m4','w1','ec_1','eb_1',1,'internal_note','person','x','pending')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m5','w1','ec_1','eb_2',1,'inbound','contact','wrong-bridge','received')`,
        `insert into external_messages (id,workspace_id,conversation_id,bridge_id,destination_epoch,direction,sender_type,body,delivery_status) values ('m6','w1','ec_1','eb_1',2,'inbound','contact','wrong-epoch','received')`,
      ]) {
        await expect(pg.exec(sql)).rejects.toThrow();
      }
      await pg.exec(`delete from mail_connections where id = 'mc1'`);
      expect(
        (await pg.query("select workspace_id, mail_connection_id from external_bridges where id = 'eb_1'"))
          .rows[0],
      ).toEqual({ workspace_id: "w1", mail_connection_id: null });
      await pg.exec(`delete from workspaces where id = 'w1'`);
      expect((await pg.query("select id from external_bridges where id = 'eb_1'")).rows).toHaveLength(0);
    } finally {
      await pg.close();
    }
  });

  test("0018 upgrades 0017 cleanly, preserves pre-existing rows as NULL, and accepts rolling-upgrade inserts", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0018_")) ?? "";
      expect(target).toStartWith("0018_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      // Seed pre-0018 rows in debates, runs, and routine_executions before applying 0018.
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}');
        insert into debates (id, workspace_id, title, goal, created_by) values
          ('deb_legacy', 'w1', 'Legacy debate', 'Keep local owner', '{"type":"person","id":"u1"}');
        insert into runs (id, workspace_id, agent_id, status, model) values
          ('run_legacy', 'w1', 'ag1', 'done', 'm');
        insert into routines (id, workspace_id, name, prompt, agent_id, target, trigger, created_by) values
          ('rtn_1', 'w1', 'Daily', 'Check status', 'ag1', '{"kind":"file"}', '{"kind":"webhook"}', 'u1');
        insert into routine_executions (id, routine_id, at, status) values
          ('rrun_legacy', 'rtn_1', now(), 'running');
      `);
      await run(target);
      expect(
        (await pg.query("select id, durable_start_intent_at from debates where id = 'deb_legacy'")).rows,
      ).toEqual([{ id: "deb_legacy", durable_start_intent_at: null }]);
      expect(
        (await pg.query("select id, final_message_id, would_do from runs where id = 'run_legacy'")).rows,
      ).toEqual([{ id: "run_legacy", final_message_id: null, would_do: null }]);
      expect(
        (await pg.query("select id, durable_handoff_at from routine_executions where id = 'rrun_legacy'"))
          .rows,
      ).toEqual([{ id: "rrun_legacy", durable_handoff_at: null }]);
      // Old-binary inserts omitting all 0018 columns succeed cleanly during rolling upgrades.
      await pg.exec(`
        insert into debates (id, workspace_id, title, goal, created_by) values
          ('deb_rolling', 'w1', 'Rolling debate', 'Goal', '{"type":"person","id":"u1"}');
        insert into runs (id, workspace_id, agent_id, status, model) values
          ('run_rolling', 'w1', 'ag1', 'running', 'm');
        insert into routine_executions (id, routine_id, at, status) values
          ('rrun_rolling', 'rtn_1', now(), 'pending');
      `);
      // New-binary writes populate all 0018 columns cleanly.
      await pg.exec(`
        insert into debates (id, workspace_id, title, goal, created_by, durable_start_intent_at) values
          ('deb_durable', 'w1', 'Durable debate', 'Goal', '{"type":"person","id":"u1"}', now());
        insert into runs (id, workspace_id, agent_id, status, model, final_message_id, would_do) values
          ('run_durable', 'w1', 'ag1', 'done', 'm', 'msg_1', '[{"tool":"create_issue","title":"Open","effect":"K1","decision":"allow"}]');
        insert into routine_executions (id, routine_id, at, status, durable_handoff_at) values
          ('rrun_handoff', 'rtn_1', now(), 'running', now());
      `);
      expect(
        (await pg.query("select final_message_id, would_do from runs where id = 'run_durable'")).rows,
      ).toEqual([
        {
          final_message_id: "msg_1",
          would_do: [{ tool: "create_issue", title: "Open", effect: "K1", decision: "allow" }],
        },
      ]);
    } finally {
      await pg.close();
    }
  });

  test("0019 adds sectors and processes additively, keeps tenants apart, and nulls only its own columns on delete", async () => {
    const pg = new PGlite({ extensions: { pg_trgm } });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const run = async (tag: string) => {
        for (const st of (await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text()).split(
          "--> statement-breakpoint",
        ))
          if (st.trim()) await pg.exec(st);
      };
      const target = tags.find((t) => t.startsWith("0019_")) ?? "";
      expect(target).toStartWith("0019_");
      for (const tag of tags.slice(0, tags.indexOf(target))) await run(tag);
      await pg.exec(`
        insert into workspaces (id, name) values ('w1', 'W1'), ('w2', 'W2');
        insert into agents (id, workspace_id, name, handle, model, owner_user_id, appearance) values
          ('ag1', 'w1', 'Lia', 'lia', 'm', 'u1', '{}'), ('ag2', 'w1', 'Max', 'max', 'm', 'u1', '{}');
        insert into memories (id, workspace_id, agent_id, scope, path, text) values
          ('mem_old', 'w1', 'ag1', 'agent', 'notes.md', 'x');
        insert into knowledge_pages (id, workspace_id, slug, title, updated_by) values
          ('pg_old', 'w1', 'old', 'Old', '{"type":"person","id":"u1"}');
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash) values
          ('eb_old', 'w1', 'whatsapp', 'uazapi', 'Old', 's', 'h');`);
      await run(target);
      // Rows from before 0019 keep working with the new columns at their defaults.
      expect((await pg.query("select is_primary from agents where id = 'ag1'")).rows).toEqual([
        { is_primary: false },
      ]);
      expect(
        (await pg.query("select doc_kind, doc_status, sector_id from knowledge_pages where id = 'pg_old'"))
          .rows,
      ).toEqual([{ doc_kind: "doc", doc_status: "draft", sector_id: null }]);
      expect(
        (
          await pg.query(
            "select sector_id, intake_process_id, desk_config_json from external_bridges where id = 'eb_old'",
          )
        ).rows,
      ).toEqual([{ sector_id: null, intake_process_id: null, desk_config_json: {} }]);
      await pg.exec(`
        insert into sectors (id, workspace_id, name, slug) values
          ('sec_a', 'w1', 'Sales', 'sales'), ('sec_b', 'w1', 'Finance', 'finance'), ('sec_x', 'w2', 'Other', 'other');
        insert into processes (id, workspace_id, sector_id, name) values
          ('proc_a1', 'w1', 'sec_a', 'Quote'), ('proc_a2', 'w1', 'sec_a', 'Follow-up'),
          ('proc_b1', 'w1', 'sec_b', 'Invoice'), ('proc_x1', 'w2', 'sec_x', 'Elsewhere');
        update agents set is_primary = true where id = 'ag1';
        update external_bridges set sector_id = 'sec_a', intake_process_id = 'proc_a1' where id = 'eb_old';
        insert into external_bridges (id, workspace_id, platform, provider, label, sealed_secrets, webhook_secret_hash, sector_id, intake_process_id) values
          ('eb_2', 'w1', 'whatsapp', 'uazapi', 'Two', 's', 'h2', 'sec_a', 'proc_a2');
        insert into memories (id, workspace_id, scope, sector_id, process_id, path, text) values
          ('mem_s', 'w1', 'sector', 'sec_a', null, 'rules.md', 'sector rule'),
          ('mem_p1', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'a1'),
          ('mem_p2', 'w1', 'process', 'sec_a', 'proc_a2', 'precedent.md', 'a2');
        insert into memories (id, workspace_id, scope, sector_id, process_id, path, text, archived) values
          ('mem_p1_old', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'old', true);`);
      for (const [constraint, statement] of [
        // One active primary agent per workspace.
        ["agents_primary_uq", "update agents set is_primary = true where id = 'ag2'"],
        // A duplicate active path in one process, or in one sector.
        [
          "memories_process_path_uq",
          "insert into memories (id, workspace_id, scope, sector_id, process_id, path, text) values ('m1', 'w1', 'process', 'sec_a', 'proc_a1', 'precedent.md', 'dup')",
        ],
        [
          "memories_sector_path_uq",
          "insert into memories (id, workspace_id, scope, sector_id, path, text) values ('m2', 'w1', 'sector', 'sec_a', 'rules.md', 'dup')",
        ],
        // The owner columns must match the scope.
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, scope, sector_id, text) values ('m3', 'w1', 'process', 'sec_a', 'no process')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, agent_id, scope, sector_id, text) values ('m4', 'w1', 'ag1', 'agent', 'sec_a', 'agent in a sector')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, agent_id, scope, sector_id, text) values ('m5', 'w1', 'ag1', 'sector', 'sec_a', 'sector with an agent')",
        ],
        [
          "memories_scope_owner_chk",
          "insert into memories (id, workspace_id, scope, text) values ('m6', 'w1', 'nowhere', 'unknown scope')",
        ],
        // A process of another sector, or a sector of another workspace.
        [
          "memories_process_sector_fk",
          "insert into memories (id, workspace_id, scope, sector_id, process_id, text) values ('m7', 'w1', 'process', 'sec_b', 'proc_a1', 'wrong sector')",
        ],
        [
          "memories_sector_tenant_fk",
          "insert into memories (id, workspace_id, scope, sector_id, text) values ('m8', 'w1', 'sector', 'sec_x', 'other workspace')",
        ],
        // An intake process of another sector of the same workspace, or of another workspace.
        [
          "external_bridges_intake_process_fk",
          "update external_bridges set intake_process_id = 'proc_b1' where id = 'eb_2'",
        ],
        [
          "external_bridges_intake_process_tenant_fk",
          "update external_bridges set sector_id = null, intake_process_id = 'proc_x1' where id = 'eb_2'",
        ],
        [
          "external_bridges_sector_tenant_fk",
          "update external_bridges set sector_id = 'sec_x' where id = 'eb_2'",
        ],
        // A process run starts from a published version of its process, in the process's sector.
        [
          "process_runs_version_fk",
          "insert into process_runs (id, workspace_id, sector_id, process_id, version, trigger) values ('pr1', 'w1', 'sec_a', 'proc_a1', 1, 'manual')",
        ],
        // An approval item needs its approval.
        [
          "decision_items_approval_chk",
          "insert into decision_items (id, workspace_id, kind, title) values ('di1', 'w1', 'action_approval', 'Send')",
        ],
      ] as const) {
        await expect(pg.exec(statement)).rejects.toMatchObject({ constraint });
      }
      // Deleting a process clears only the bridge's intake; deleting a sector clears only the sector columns.
      await pg.exec("delete from processes where id = 'proc_a2'");
      expect(
        (
          await pg.query(
            "select workspace_id, sector_id, intake_process_id from external_bridges where id = 'eb_2'",
          )
        ).rows,
      ).toEqual([{ workspace_id: "w1", sector_id: "sec_a", intake_process_id: null }]);
      expect((await pg.query("select id from memories where id = 'mem_p2'")).rows).toHaveLength(0);
      await pg.exec("delete from sectors where id = 'sec_a'");
      expect(
        (
          await pg.query(
            "select id, workspace_id, sector_id, intake_process_id from external_bridges where workspace_id = 'w1' order by id",
          )
        ).rows,
      ).toEqual([
        { id: "eb_2", workspace_id: "w1", sector_id: null, intake_process_id: null },
        { id: "eb_old", workspace_id: "w1", sector_id: null, intake_process_id: null },
      ]);
      expect((await pg.query("select id from memories where workspace_id = 'w1' order by id")).rows).toEqual([
        { id: "mem_old" },
      ]);
      await pg.exec("delete from workspaces where id = 'w1'");
      expect((await pg.query("select id from sectors where workspace_id = 'w1'")).rows).toHaveLength(0);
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
