// The search contract against the real implementation: the same contract test (fuzz without leaks,
// recall, removing/going private, the agent ∩ person intersection) on PGlite (no vector) and on a real
// Postgres (with pgvector and the fake embedder), plus what only SQL has: operators, vector and queue.
// The real Postgres runs only where a disposable one is available (the CI `postgres` job starts one);
// each index gets a database of its own, so the tests never see each other's rows.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { z } from "zod";
import { type Db, MIGRATIONS_DIR, type OpenDb, openDb, schema } from "./db";
import { EMBED_DIMS, fakeEmbedder, localEmbedder } from "./embeddings";
import type { AccessWorld, ChunkInput, SourceRef, Viewer } from "./search";
import { searchContract } from "./search-contract";
import { PgSearchIndex, worldAccess } from "./search-pg";

const url = process.env.VANR_TEST_POSTGRES_URL;

/** PGlite returns `{ rows }`. */
const StateRows = z.array(z.object({ source_id: z.string(), embed_state: z.string() }));
const IdRows = z.array(z.object({ id: z.string(), embed_state: z.string() }));

const opened: OpenDb[] = [];
afterAll(async () => {
  for (const o of opened) await o.close();
});

let shared: Promise<OpenDb> | null = null;

/**
 * An empty `search_chunks` on PGlite. Opening and migrating takes ~2 s, so the tests (which run one at a
 * time) share one in-memory database and each starts from an emptied table with the ids reset, as a new
 * database would have.
 */
async function pglite() {
  shared ??= openDb({ kind: "pglite", dataDir: null }).then((o) => {
    opened.push(o);
    return o;
  });
  const { db } = await shared;
  await db.execute(sql`truncate search_chunks restart identity`);
  return db;
}

let databases = 0;

/** A new, empty database on the server of `VANR_TEST_POSTGRES_URL`, with the migrations applied. */
async function realPostgres() {
  const admin = postgres(url ?? "", { max: 1, onnotice: () => {} });
  const name = `search_${process.pid}_${Date.now().toString(36)}_${databases++}`;
  try {
    await admin.unsafe(`create database "${name}"`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const target = new URL(url ?? "");
  target.pathname = `/${name}`;
  const o = await openDb({ kind: "postgres", url: target.toString() });
  opened.push(o);
  return o.db;
}

searchContract(
  "PGlite (lexical only)",
  async (world) => new PgSearchIndex(await pglite(), { access: worldAccess(world) }),
);

if (url)
  searchContract("real Postgres (lexical + vector)", async (world) => {
    const index = new PgSearchIndex(await realPostgres(), {
      access: worldAccess(world),
      embedder: fakeEmbedder(),
    });
    expect(await index.vectorOn()).toBe(true);
    // Every contract insert goes through the queue before searching: the vector must honor the permission too.
    const upsert = index.upsert.bind(index);
    index.upsert = async (s, c) => {
      await upsert(s, c);
      while ((await index.embedPending(256)) > 0);
    };
    return index;
  });

const world: AccessWorld = {
  publicChannels: new Set(["pub"]),
  members: new Map([
    ["pub", new Set(["user:u1", "agent:a1"])],
    ["priv", new Set(["user:u1"])],
  ]),
  workspaceMembers: new Set(["user:u1", "user:u2"]),
};

const chunk = (over: Partial<ChunkInput> & Pick<ChunkInput, "text">): ChunkInput => ({
  workspaceId: "o",
  ordinal: 0,
  title: "Nota",
  scope: { kind: "channel", channelId: "pub" },
  url: "/x",
  updatedAt: "2026-10-10T12:00:00Z",
  ...over,
});

describe("search in SQL: beyond the contract", () => {
  test.each(["channel", "workspace"])(
    "revoking %s access during a search hides its content",
    async (kind) => {
      const db = await pglite();
      const changing = {
        publicChannels: new Set(["pub"]),
        members: new Map([["pub", new Set<string>()]]),
        workspaceMembers: new Set(["user:u2"]),
      } satisfies AccessWorld;
      const access = worldAccess(changing);
      const captured = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let reads = 0;
      const index = new PgSearchIndex(db, {
        access: {
          ...access,
          async readable(workspaceId, principal) {
            const channels = await access.readable(workspaceId, principal);
            if (++reads === 1) {
              captured.resolve();
              await resume.promise;
            }
            return channels;
          },
        },
      });
      await index.upsert({ kind: "wiki", id: "secret" }, [chunk({ text: "orçamento confidencial" })]);
      const pending = index.search({ workspaceId: "o", userId: "u2" }, "orcamento", { withText: true });
      await captured.promise;
      if (kind === "channel") {
        changing.publicChannels.delete("pub");
        await index.channelVisibility("pub", false);
      } else changing.workspaceMembers.delete("user:u2");
      resume.resolve();
      expect(await pending).toEqual([]);
    },
  );

  test.each(url ? ["PGlite", "real Postgres"] : ["PGlite"])(
    "a reindex of the source during a search still returns it (%s)",
    async (backend) => {
      const real = backend === "real Postgres";
      const access = worldAccess(world);
      const src: SourceRef = { kind: "file", id: "harbor" };
      const version = (updatedAt: string) => [
        chunk({ text: "harbor expansion roadmap", scope: { kind: "workspace" }, updatedAt }),
      ];
      let reads = 0;
      const db = real ? await realPostgres() : await pglite();
      const index: PgSearchIndex = new PgSearchIndex(db, {
        ...(real ? { embedder: fakeEmbedder() } : {}),
        access: {
          ...access,
          // The second read is the permission check after the legs: the file is saved again right then.
          async readable(workspaceId, principal) {
            if (++reads === 2) await index.upsert(src, version("2026-10-11T12:00:00Z"));
            return access.readable(workspaceId, principal);
          },
        },
      });
      await index.upsert(src, version("2026-10-10T12:00:00Z"));
      if (real) expect(await index.embedPending()).toBe(1);
      const hits = await index.search({ workspaceId: "o", userId: "u1" }, "harbor");
      expect(reads).toBe(2);
      expect(hits.map((h) => h.source.id)).toEqual(["harbor"]);
    },
    15_000,
  );

  test.each(url ? ["PGlite", "real Postgres"] : ["PGlite"])(
    "replaying a source the index already holds writes nothing; a changed fact replaces it (%s)",
    async (backend) => {
      const db = backend === "real Postgres" ? await realPostgres() : await pglite();
      const index = new PgSearchIndex(db, { access: worldAccess(world), embedder: fakeEmbedder() });
      const src: SourceRef = { kind: "file", id: "steady" };
      const version = (over: Partial<ChunkInput> = {}) => [
        chunk({ text: "lighthouse", ...over }),
        chunk({ text: "keeper", ordinal: 1, ...over }),
      ];
      const rows = async () => {
        const result = await db.execute(
          sql`select id::text as id, embed_state from search_chunks where source_id = 'steady' order by ordinal`,
        );
        return IdRows.parse(Array.isArray(result) ? result : (result as { rows?: unknown }).rows);
      };
      await index.upsert(src, version());
      const first = await rows();
      await index.upsert(src, version());
      await index.upsert(src, [...version()].reverse());
      expect(await rows()).toEqual(first);
      // The channel the file sits in is now private (no `channelVisibility` on the way): the replay takes the
      // chunks off the vector queue.
      await index.upsert(src, version({ scope: { kind: "channel", channelId: "priv" } }));
      const moved = await rows();
      expect(moved.map((r) => r.embed_state)).toEqual(["none", "none"]);
      expect(moved.map((r) => r.id)).not.toEqual(first.map((r) => r.id));
      await index.upsert(src, version({ scope: { kind: "channel", channelId: "priv" }, page: 2 }));
      expect((await rows()).map((r) => r.id)).not.toEqual(moved.map((r) => r.id));
      // The same `title\ntext` split elsewhere hashes the same, and is still another chunk.
      await index.upsert(src, [chunk({ title: "Nota", text: "light\nhouse" })]);
      const split = await rows();
      await index.upsert(src, [chunk({ title: "Nota\nlight", text: "house" })]);
      expect((await rows()).map((r) => r.id)).not.toEqual(split.map((r) => r.id));
    },
    15_000,
  );

  test.each([
    ["an exclusion", "harbor -cancelado", {}, { text: "harbor plan cancelado" }],
    [
      "a channel filter",
      "harbor",
      { filters: { channelIds: ["pub"] } },
      { scope: { kind: "channel", channelId: "priv" } },
    ],
  ] as const)("a source rewritten during a search must still pass %s", async (_, query, opts, change) => {
    const access = worldAccess(world);
    const src: SourceRef = { kind: "wiki", id: "plan" };
    let reads = 0;
    const index: PgSearchIndex = new PgSearchIndex(await pglite(), {
      access: {
        ...access,
        async readable(workspaceId, principal) {
          if (++reads === 2)
            await index.upsert(src, [
              chunk({ text: "harbor plan", updatedAt: "2026-10-11T12:00:00Z", ...change }),
            ]);
          return access.readable(workspaceId, principal);
        },
      },
    });
    await index.upsert(src, [chunk({ text: "harbor plan" })]);
    expect(await index.search({ workspaceId: "o", userId: "u1" }, query, opts)).toEqual([]);
    expect(reads).toBe(2);
  });

  test.each(["support@example.com", "https://example.com/path", "version 1.2.3"])(
    "the body is searchable with the same tokenization as the query: %s",
    async (text) => {
      const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
      await index.upsert({ kind: "wiki", id: "tokens" }, [chunk({ text })]);
      const viewer = { workspaceId: "o", userId: "u1" };
      expect((await index.search(viewer, text)).map((h) => h.source.id)).toEqual(["tokens"]);
    },
  );

  test("phrases do not join dictionary copies, including exclusions", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    const source: SourceRef = { kind: "wiki", id: "positions" };
    await index.upsert(source, [chunk({ text: "hotel eco" })]);
    const viewer = { workspaceId: "o", userId: "u1" };
    const ids = async (query: string) => (await index.search(viewer, query)).map((h) => h.source.id);
    expect(await ids('"hotel eco"')).toEqual(["positions"]);
    expect(await ids('"eco hotel"')).toEqual([]);
    expect(await ids('hotel -"eco hotel"')).toEqual(["positions"]);
  });

  test("excluding a phrase keeps its stop words", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    await index.upsert({ kind: "wiki", id: "stopwords" }, [chunk({ text: "março aprovado" })]);
    const viewer = { workspaceId: "o", userId: "u1" };
    expect((await index.search(viewer, 'aprovado -"de marco"')).map((h) => h.source.id)).toEqual([
      "stopwords",
    ]);
    expect(await index.search(viewer, 'aprovado -"marco aprovado"')).toEqual([]);
  });

  test("a similar title cannot supply a reversed phrase", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    await index.upsert({ kind: "wiki", id: "title" }, [chunk({ title: "Orçamento aprovado", text: "Alfa" })]);
    const viewer = { workspaceId: "o", userId: "u1" };
    expect((await index.search(viewer, '"orcamento aprovado"')).map((h) => h.source.id)).toEqual(["title"]);
    expect(await index.search(viewer, '"aprovado orcamento"')).toEqual([]);
  });

  test("Portuguese stemming, accents, quotes and exclusion", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    await index.upsert({ kind: "wiki", id: "w1" }, [
      chunk({ title: "Relatórios", text: "Os orçamentos aprovados de março" }),
    ]);
    await index.upsert({ kind: "wiki", id: "w2" }, [
      chunk({ title: "Outro", text: "orçamento reprovado em abril" }),
    ]);
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    const ids = async (q: string) => (await index.search(u1, q)).map((h) => h.source.id).sort();
    expect(await ids("orcamento")).toEqual(["w1", "w2"]);
    expect(await ids("relatorio")).toEqual(["w1"]);
    expect(await ids('"orcamentos aprovados"')).toEqual(["w1"]);
    expect(await ids('"aprovados orcamentos"')).toEqual([]);
    expect(await ids("orcamento -abril")).toEqual(["w1"]);
    expect(await ids('orcamento -"de marco"')).toEqual(["w2"]);
  });

  test("operators in SQL: from, in, has, is, before, after, mention", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    const put = (id: string, c: Partial<ChunkInput>) =>
      index.upsert({ kind: "message", id }, [chunk({ text: "deploy hoje", ...c })]);
    await put("m1", { authorId: "user:u1", createdAt: "2026-10-01T10:00:00Z", facets: { has: ["link"] } });
    await put("m2", {
      authorId: "agent:a1",
      createdAt: "2026-10-05T10:00:00Z",
      facets: { is: ["agent"], mentions: ["user:u2"] },
    });
    await put("m3", {
      authorId: "user:u1",
      scope: { kind: "channel", channelId: "priv" },
      createdAt: "2026-10-09T10:00:00Z",
    });
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    const ids = async (filters: object) =>
      (await index.search(u1, "deploy", { filters })).map((h) => h.source.id).sort();
    expect(await ids({ authors: ["user:u1"] })).toEqual(["m1", "m3"]);
    expect(await ids({ channelIds: ["priv"] })).toEqual(["m3"]);
    expect(await ids({ has: ["link"] })).toEqual(["m1"]);
    expect(await ids({ is: ["agent"] })).toEqual(["m2"]);
    expect(await ids({ before: "2026-10-05" })).toEqual(["m1"]);
    expect(await ids({ after: "2026-10-05" })).toEqual(["m3"]);
    expect(await ids({ after: "2026-10-01", before: "2026-10-09" })).toEqual(["m2"]);
    expect(await ids({ mentions: ["user:u2"] })).toEqual(["m2"]);
    // A filter opens nothing: u2 does not read the private channel, not even with `in:` pointing at it.
    expect(
      (
        await index.search({ workspaceId: "o", userId: "u2" }, "deploy", {
          filters: { channelIds: ["priv"] },
        })
      ).length,
    ).toBe(0);
  });

  test("while typing, the last word counts as a prefix; a name with a typo is found by trigram", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    await index.upsert({ kind: "file", id: "f1" }, [
      chunk({ title: "Planejamento trimestral.pdf", text: "orçamentação anual" }),
    ]);
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    expect((await index.search(u1, "orcamen", { mode: "typing" })).map((h) => h.source.id)).toEqual(["f1"]);
    expect((await index.search(u1, "orcamen")).map((h) => h.source.id)).toEqual([]);
    expect((await index.search(u1, "planejamneto trimestral")).map((h) => h.source.id)).toEqual(["f1"]);
  });

  test("a NUL character, which Postgres text cannot hold, breaks neither a filter nor an indexed chunk", async () => {
    const index = new PgSearchIndex(await pglite(), { access: worldAccess(world) });
    await index.upsert({ kind: "message", id: "n1" }, [
      chunk({ title: "No\u0000ta", text: "deploy\u0000 hoje" }),
    ]);
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    expect((await index.search(u1, "deploy")).map((h) => h.source.id)).toEqual(["n1"]);
    const filtered = await index.search(u1, "deploy", {
      filters: { channelIds: ["pub", "x\u0000"], authors: [] },
    });
    expect(filtered.map((h) => h.source.id)).toEqual(["n1"]);
    expect(await index.search(u1, "deploy", { filters: { channelIds: ["\u0000"] } })).toEqual([]);
  });

  test("without pgvector the index stays lexical, and the queue, visibility and purge statements run", async () => {
    const db = await pglite();
    const embedder = fakeEmbedder();
    const index = new PgSearchIndex(db, { access: worldAccess(world), embedder });
    expect(await index.ensureVector()).toBe(false);
    expect(await index.vectorOn()).toBe(false);
    const states = async () => {
      const result = await db.execute(
        sql`select source_id, embed_state from search_chunks order by source_id`,
      );
      return StateRows.parse(typeof result === "object" && result ? Reflect.get(result, "rows") : result).map(
        (r) => [r.source_id, r.embed_state],
      );
    };
    await index.withDb(db).upsert({ kind: "wiki", id: "v1" }, [chunk({ text: "observabilidade" })]);
    await index.upsert({ kind: "message", id: "p1" }, [
      chunk({ text: "observabilidade secreta", scope: { kind: "channel", channelId: "priv" } }),
    ]);
    // A public channel queues the chunk for the vector; a private one never does.
    expect(await states()).toEqual([
      ["p1", "none"],
      ["v1", "pending"],
    ]);
    expect(await index.embedPending()).toBe(0);
    expect(embedder.calls).toBe(0);
    await index.channelVisibility("pub", false);
    expect(await states()).toEqual([
      ["p1", "none"],
      ["v1", "none"],
    ]);
    await index.channelVisibility("pub", true);
    expect(await states()).toEqual([
      ["p1", "none"],
      ["v1", "pending"],
    ]);
    await index.purgeWorkspace("other");
    expect((await states()).length).toBe(2);
    await index.purgeWorkspace("o");
    expect(await states()).toEqual([]);
  });

  test("a failing optional reranker logs via onRerankError and preserves lexical search results", async () => {
    const db = await pglite();
    const errors: unknown[] = [];
    const index = new PgSearchIndex(db, {
      access: worldAccess(world),
      reranker: {
        model: "broken-rerank",
        isLocal: true,
        async rerank() {
          throw new Error("reranker offline");
        },
      },
      onRerankError: (err) => errors.push(err),
    });
    await index.upsert({ kind: "wiki", id: "r1" }, [
      chunk({ title: "Runbook", text: "canary deploy steps" }),
    ]);
    await index.upsert({ kind: "wiki", id: "r2" }, [chunk({ title: "Notes", text: "canary rollout guide" })]);
    const hits = await index.search({ workspaceId: "o", userId: "u1" }, "canary");
    expect(hits.map((h) => h.source.id).sort()).toEqual(["r1", "r2"]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("reranker offline");
  });

  test("a failing wikiGraph logs via onGraphError and preserves authorized wiki search results", async () => {
    const db = await pglite();
    const errors: unknown[] = [];
    const index = new PgSearchIndex(db, {
      access: worldAccess(world),
      wikiGraph: async () => {
        throw new Error("graph query timeout");
      },
      onGraphError: (err) => errors.push(err),
    });
    await index.upsert({ kind: "wiki", id: "g1" }, [
      chunk({ title: "Architecture", text: "solstice protocol" }),
    ]);
    const hits = await index.search({ workspaceId: "o", userId: "u1" }, "solstice");
    expect(hits.map((h) => h.source.id)).toEqual(["g1"]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("graph query timeout");
  });

  test("S5: reranker candidate batch is capped at 32 inputs even when 48 chunks match", async () => {
    const db = await pglite();
    const seenCounts: number[] = [];
    const index = new PgSearchIndex(db, {
      access: worldAccess(world),
      reranker: {
        model: "tei-rerank",
        isLocal: true,
        async rerank(_query, docs) {
          seenCounts.push(docs.length);
          if (docs.length > 32) throw new Error("TEI 422 batch > 32");
          return {
            order: docs.map((_, i) => i).reverse(),
            scores: docs.map((_, i) => docs.length - i),
          };
        },
      },
    });
    for (let i = 0; i < 48; i++) {
      await index.upsert({ kind: "message", id: `b${i}` }, [chunk({ text: `telemetry beacon ${i}` })]);
    }
    const hits = await index.search({ workspaceId: "o", userId: "u1" }, "telemetry", { limit: 48 });
    expect(hits).toHaveLength(48);
    expect(seenCounts).toEqual([32]);
  });

  test("upsert deduplicates in-flight isPublicChannel calls per channel and batches multi-row chunk inserts", async () => {
    const db = await pglite();
    const publicChannels = new Set(["pub"]);
    const baseAccess = worldAccess({
      publicChannels,
      members: new Map([["pub", new Set(["user:u1"])]]),
      workspaceMembers: new Set(["user:u1"]),
    });
    const callsByChannel = new Map<string, number>();
    const index = new PgSearchIndex(db, {
      access: {
        ...baseAccess,
        async isPublicChannel(channelId) {
          callsByChannel.set(channelId, (callsByChannel.get(channelId) ?? 0) + 1);
          await Promise.resolve();
          return baseAccess.isPublicChannel(channelId);
        },
      },
      embedder: fakeEmbedder(),
    });
    const source: SourceRef = { kind: "file", id: "batched-doc" };
    const chunks: ChunkInput[] = Array.from({ length: 550 }, (_, ordinal) =>
      chunk({
        ordinal,
        text: `batched section ${ordinal} marker_${ordinal}`,
        page: ordinal % 2 === 0 ? ordinal + 1 : undefined,
        authorId: ordinal % 3 === 0 ? "user:u1" : undefined,
        scope: { kind: "channel", channelId: "pub" },
      }),
    );

    await index.upsert(source, chunks);
    expect(callsByChannel.get("pub")).toBe(1);

    const rows = z
      .array(z.object({ ordinal: z.number(), page: z.number().nullable(), embed_state: z.string() }))
      .parse(
        (
          (await db.execute(
            sql`select ordinal, page, embed_state from search_chunks where source_id = 'batched-doc' order by ordinal`,
          )) as { rows?: unknown }
        ).rows,
      );
    expect(rows).toHaveLength(550);
    expect(rows[0]).toEqual({ ordinal: 0, page: 1, embed_state: "pending" });
    expect(rows[1]).toEqual({ ordinal: 1, page: null, embed_state: "pending" });
    expect(rows[549]).toEqual({ ordinal: 549, page: null, embed_state: "pending" });
    expect(
      (await index.search({ workspaceId: "o", userId: "u1" }, "marker_549")).map((h) => h.ordinal),
    ).toEqual([549]);

    // Channel visibility is NOT cached across separate upsert() invocations.
    publicChannels.delete("pub");
    await index.upsert(source, chunks);
    expect(callsByChannel.get("pub")).toBe(2);
    const states = z
      .array(z.object({ embed_state: z.string() }))
      .parse(
        (
          (await db.execute(
            sql`select distinct embed_state from search_chunks where source_id = 'batched-doc'`,
          )) as { rows?: unknown }
        ).rows,
      );
    expect(states).toEqual([{ embed_state: "none" }]);

    // Empty replacement deletes every batched chunk cleanly.
    await index.upsert(source, []);
    const remaining = z
      .array(z.object({ c: z.number() }))
      .parse(
        (
          (await db.execute(
            sql`select count(*)::int as c from search_chunks where source_id = 'batched-doc'`,
          )) as { rows?: unknown }
        ).rows,
      );
    expect(remaining[0]?.c).toBe(0);
  });

  test("staleSources proves full chunk equality and detects text, page, scope, missing, and channel privacy changes", async () => {
    const db = await pglite();
    const publicChannels = new Set(["pub"]);
    const access = worldAccess({
      publicChannels,
      members: new Map([["pub", new Set(["user:u1"])]]),
      workspaceMembers: new Set(["user:u1"]),
    });
    const index = new PgSearchIndex(db, { access, embedder: fakeEmbedder() });
    const a = [chunk({ title: "A", text: "alpha", page: 1 })];
    const b = [chunk({ title: "B", text: "beta", scope: { kind: "workspace" } })];
    await index.upsert({ kind: "file", id: "fa" }, a);
    await index.upsert({ kind: "file", id: "fb" }, b);

    expect(
      await index.staleSources("file", [
        { id: "fa", chunks: a },
        { id: "fb", chunks: b },
      ]),
    ).toEqual([]);

    // Content or page change marks only that source stale; missing source is stale.
    expect(
      await index.staleSources("file", [
        { id: "fa", chunks: [chunk({ title: "A", text: "alpha edited", page: 1 })] },
        { id: "fb", chunks: b },
        { id: "fc", chunks: [chunk({ title: "C", text: "missing" })] },
      ]),
    ).toEqual(["fa", "fc"]);

    // Channel turning private marks only the channel-scoped source stale under cloud embedder.
    publicChannels.delete("pub");
    expect(
      await index.staleSources("file", [
        { id: "fa", chunks: a },
        { id: "fb", chunks: b },
      ]),
    ).toEqual(["fa"]);
  });

  test("upsertMany batches >500 total chunks across sources, deduplicates keys (last wins), skips unchanged, and removes emptied sources", async () => {
    const db = await pglite();
    const index = new PgSearchIndex(db, { access: worldAccess(world), embedder: fakeEmbedder() });

    // 60 sources * 12 chunks = 720 chunks (> INSERT_BATCH = 500) plus a duplicate entry for s0.
    const entries = [
      {
        source: { kind: "wiki" as const, id: "s0" },
        chunks: [chunk({ ordinal: 0, text: "stale_duplicate_payload" })],
      },
      ...Array.from({ length: 60 }, (_, s) => ({
        source: {
          kind: (s % 3 === 0 ? "wiki" : s % 3 === 1 ? "file" : "message") as SourceRef["kind"],
          id: `s${s}`,
        },
        chunks: Array.from({ length: 12 }, (_, ordinal) =>
          chunk({
            ordinal,
            text: `batchsource${s} chunkmarker${s}x${ordinal}`,
            scope: { kind: "workspace" },
          }),
        ),
      })),
    ];

    await index.upsertMany(entries);
    const total = z
      .array(z.object({ c: z.number() }))
      .parse(
        ((await db.execute(sql`select count(*)::int as c from search_chunks`)) as { rows?: unknown }).rows,
      );
    expect(total[0]?.c).toBe(720);

    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    // Earlier duplicate entry for s0 was superseded by the last entry.
    expect(await index.search(u1, "stale_duplicate_payload")).toEqual([]);
    expect((await index.search(u1, "chunkmarker0x11")).map((h) => h.source.id)).toEqual(["s0"]);
    expect((await index.search(u1, "chunkmarker59x11")).map((h) => h.source.id)).toEqual(["s59"]);

    const idsFor = async (sourceId: string) =>
      z
        .array(z.object({ id: z.string() }))
        .parse(
          (
            (await db.execute(
              sql`select id::text as id from search_chunks where source_id = ${sourceId} order by ordinal`,
            )) as { rows?: unknown }
          ).rows,
        )
        .map((r) => r.id);

    const s1Before = await idsFor("s1");
    const s2Before = await idsFor("s2");

    // Re-upserting s1 unchanged + s2 modified + s3 emptied in one batch leaves s1 row IDs intact.
    await index.upsertMany([
      entries[2]!, // s1 unchanged
      {
        source: { kind: "message", id: "s2" },
        chunks: [chunk({ ordinal: 0, text: "s2_replaced_payload", scope: { kind: "workspace" } })],
      },
      { source: { kind: "wiki", id: "s3" }, chunks: [] },
    ]);

    expect(await idsFor("s1")).toEqual(s1Before);
    expect(await idsFor("s2")).not.toEqual(s2Before);
    expect(await idsFor("s3")).toEqual([]);
    expect((await index.search(u1, "s2_replaced_payload")).map((h) => h.source.id)).toEqual(["s2"]);
    expect(await index.search(u1, "chunkmarker3x0")).toEqual([]);
  });

  test("upsertMany [A, B] and [B, A] produce identical indexed state and lock keys deterministically", async () => {
    const db = await pglite();
    const index = new PgSearchIndex(db, { access: worldAccess(world) });
    const a = {
      source: { kind: "wiki" as const, id: "doc-a" },
      chunks: [chunk({ title: "Alpha", text: "alpha parity token", scope: { kind: "workspace" } })],
    };
    const b = {
      source: { kind: "wiki" as const, id: "doc-b" },
      chunks: [chunk({ title: "Beta", text: "beta parity token", scope: { kind: "workspace" } })],
    };

    await index.upsertMany([a, b]);
    const snapshot = async () =>
      z
        .array(z.object({ source_id: z.string(), title: z.string(), text: z.string() }))
        .parse(
          (
            (await db.execute(
              sql`select source_id, title, text from search_chunks order by source_id, ordinal`,
            )) as { rows?: unknown }
          ).rows,
        );
    const first = await snapshot();

    // Reverse order replay produces identical rows without rewriting.
    await index.upsertMany([b, a]);
    expect(await snapshot()).toEqual(first);

    // Reverse order overwrite with new text converges cleanly.
    await index.upsertMany([
      { ...b, chunks: [chunk({ title: "Beta2", text: "beta updated", scope: { kind: "workspace" } })] },
      { ...a, chunks: [chunk({ title: "Alpha2", text: "alpha updated", scope: { kind: "workspace" } })] },
    ]);
    expect(await snapshot()).toEqual([
      { source_id: "doc-a", title: "Alpha2", text: "alpha updated" },
      { source_id: "doc-b", title: "Beta2", text: "beta updated" },
    ]);
  });

  test("byName trigram KNN matches word_similarity parity across typos, folded accents, threshold, ties, and ordinal=0 only", async () => {
    const db = await pglite();
    const index = new PgSearchIndex(db, { access: worldAccess(world) });
    const viewer: Viewer = { workspaceId: "o", userId: "u1" };

    await index.upsertMany([
      {
        source: { kind: "wiki", id: "exact-accent" },
        chunks: [
          chunk({ title: "Orçamento Estratégico", text: "conteudo neutro um", ordinal: 0 }),
          chunk({ title: "Orçamento Estratégico", text: "conteudo neutro dois", ordinal: 1 }),
        ],
      },
      {
        source: { kind: "wiki", id: "close-title" },
        chunks: [chunk({ title: "Planejamento Trimestral Financeiro", text: "conteudo neutro tres" })],
      },
      {
        source: { kind: "wiki", id: "weaker-title" },
        chunks: [chunk({ title: "Planejamento Trimestralizado", text: "conteudo neutro quatro" })],
      },
      {
        source: { kind: "wiki", id: "below-threshold" },
        chunks: [chunk({ title: "Catalogo Completo", text: "conteudo neutro cinco" })],
      },
      {
        source: { kind: "wiki", id: "tie-a" },
        chunks: [chunk({ title: "Cronograma Operacional", text: "conteudo neutro seis" })],
      },
      {
        source: { kind: "wiki", id: "tie-b" },
        chunks: [chunk({ title: "Cronograma Operacional", text: "conteudo neutro sete" })],
      },
      {
        source: { kind: "wiki", id: "ordinal-gt0-only" },
        chunks: [
          chunk({ title: "Outro Assunto", text: "cabecalho", ordinal: 0 }),
          chunk({ title: "Cronograma Operacional", text: "corpo sem termo", ordinal: 1 }),
        ],
      },
    ]);

    const referenceByName = async (name: string) => {
      const res = (await db.execute(sql`
        select c.source_id, c.ordinal,
          word_similarity(${name}, c.title_fold) as ws,
          c.title_fold <->> ${name} as dist
        from search_chunks c
        where c.workspace_id = 'o' and ${name} <% c.title_fold and c.ordinal = 0
        order by word_similarity(${name}, c.title_fold) desc, c.id asc
        limit 50`)) as { rows?: unknown };
      return z
        .array(
          z.object({
            source_id: z.string(),
            ordinal: z.number(),
            ws: z.number(),
            dist: z.number(),
          }),
        )
        .parse(res.rows);
    };

    for (const [query, expectedIds] of [
      ["orcamneto estrategico", ["exact-accent"]],
      ["planejamneto trimestral", ["close-title", "weaker-title"]],
      ["cronogrma operacional", ["tie-a", "tie-b"]],
    ] as const) {
      const ref = await referenceByName(query);
      expect(ref.map((r) => r.source_id)).toEqual([...expectedIds]);
      for (const r of ref) {
        expect(Math.abs(r.dist - (1 - r.ws))).toBeLessThan(1e-6);
        expect(r.ordinal).toBe(0);
      }
      const hits = await index.search(viewer, query);
      expect(hits.map((h) => h.source.id)).toEqual([...expectedIds]);
      expect(hits.every((h) => h.ordinal === 0)).toBe(true);
    }

    // Below threshold title is excluded; ordinal > 0 never matches via title-only trigram.
    expect(await index.search(viewer, "cronogrma operacional")).not.toContainEqual(
      expect.objectContaining({ source: { kind: "wiki", id: "ordinal-gt0-only" } }),
    );
    expect(await index.search(viewer, "zxqwyk")).toEqual([]);
  });

  test("lexical leg drops duplicate c.tsv @@ recheck only when phrases.length === 0 and keeps phrase ts_filter for phrases.length > 0", async () => {
    const rawDb = await pglite();
    const dialect = new PgDialect();
    const executedSql: string[] = [];
    const spyingDb = new Proxy(rawDb, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (query: SQL) => {
            executedSql.push(dialect.sqlToQuery(query).sql);
            return target.execute(query);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Db;

    const index = new PgSearchIndex(spyingDb, { access: worldAccess(world) });
    const viewer: Viewer = { workspaceId: "o", userId: "u1" };
    await index.upsertMany([
      {
        source: { kind: "wiki", id: "exact-phrase" },
        chunks: [chunk({ title: "Nota A", text: "alvo hotel eco" })],
      },
      {
        source: { kind: "wiki", id: "reversed-phrase" },
        chunks: [chunk({ title: "Nota B", text: "eco hotel" })],
      },
      {
        source: { kind: "wiki", id: "other-term" },
        chunks: [chunk({ title: "Nota C", text: "orçamentação anual" })],
      },
    ]);

    // phrases.length === 0: match "all", match "any", and mode "typing" emit a single tsv @@ predicate.
    for (const [query, opts, want] of [
      ["alvo hotel", { match: "all" as const }, ["exact-phrase"]],
      ["alvo orçamentação", { match: "any" as const }, ["exact-phrase", "other-term"]],
      ["orcamen", { mode: "typing" as const }, ["other-term"]],
    ] as const) {
      executedSql.length = 0;
      const hits = await index.search(viewer, query, opts);
      expect(hits.map((h) => h.source.id).sort()).toEqual([...want].sort());
      const lexicalQuery = executedSql.find((s) => s.includes("ts_rank_cd"));
      expect(lexicalQuery).toBeDefined();
      expect(lexicalQuery?.match(/tsv @@/g)?.length).toBe(1);
    }

    // phrases.length > 0: keeps ts_filter(c.tsv, '{A,D}') for both match "all" and match "any".
    for (const [query, opts, want] of [
      ['"hotel eco"', { match: "all" as const }, ["exact-phrase"]],
      ['"eco hotel"', { match: "all" as const }, ["reversed-phrase"]],
      ['alvo "hotel eco"', { match: "all" as const }, ["exact-phrase"]],
      ['alvo "eco hotel"', { match: "all" as const }, []],
      ['alvo "eco hotel"', { match: "any" as const }, ["exact-phrase", "reversed-phrase"]],
      ['inexistente "hotel eco"', { match: "any" as const }, ["exact-phrase"]],
    ] as const) {
      executedSql.length = 0;
      const hits = await index.search(viewer, query, opts);
      expect(hits.map((h) => h.source.id).sort()).toEqual([...want].sort());
      const lexicalQuery = executedSql.find((s) => s.includes("ts_rank_cd"));
      expect(lexicalQuery).toBeDefined();
      expect(lexicalQuery).toContain("ts_filter(c.tsv, '{A,D}')");
    }
  });

  test("JOIN unnest hydration enforces live channel revocation between legs and hydration with zero duplicate rows", async () => {
    const db = await pglite();
    const changing = {
      publicChannels: new Set(["pub", "revoke-me"]),
      members: new Map([
        ["pub", new Set<string>()],
        ["revoke-me", new Set<string>()],
      ]),
      workspaceMembers: new Set(["user:u2"]),
    } satisfies AccessWorld;
    const baseAccess = worldAccess(changing);
    let reads = 0;
    const index = new PgSearchIndex(db, {
      access: {
        ...baseAccess,
        async readable(workspaceId, principal) {
          if (++reads === 2) {
            changing.publicChannels.delete("revoke-me");
          }
          return baseAccess.readable(workspaceId, principal);
        },
      },
    });

    await index.upsertMany([
      {
        source: { kind: "wiki", id: "stay-doc" },
        chunks: [
          chunk({
            title: "Relatorio Albatroz",
            text: "albatroz relatorio principal",
            ordinal: 0,
            scope: { kind: "channel", channelId: "pub" },
          }),
          chunk({
            title: "Relatorio Albatroz",
            text: "albatroz secao secundaria",
            ordinal: 1,
            scope: { kind: "channel", channelId: "pub" },
          }),
        ],
      },
      {
        source: { kind: "wiki", id: "revoked-doc" },
        chunks: [
          chunk({
            title: "Relatorio Albatroz",
            text: "albatroz confidencial",
            ordinal: 0,
            scope: { kind: "channel", channelId: "revoke-me" },
          }),
        ],
      },
    ]);

    const hits = await index.search({ workspaceId: "o", userId: "u2" }, "relatorio albatroz");
    expect(reads).toBe(2);
    expect(hits.map((h) => `${h.source.id}:${h.ordinal}`)).toEqual(["stay-doc:0", "stay-doc:1"]);
    expect(new Set(hits.map((h) => `${h.source.kind}:${h.source.id}:${h.ordinal}`)).size).toBe(hits.length);
  });

  test.each(url ? ["PGlite", "real Postgres"] : ["PGlite"])(
    "S2: 500 tied titles keep exact deterministic order before and after REINDEX (%s)",
    async (backend) => {
      const db = backend === "real Postgres" ? await realPostgres() : await pglite();
      const index = new PgSearchIndex(db, { access: worldAccess(world) });
      const viewer: Viewer = { workspaceId: "o", userId: "u1" };
      const baseMs = Date.parse("2026-10-10T12:00:00Z");
      const entries = Array.from({ length: 500 }, (_, i) => {
        const ts = new Date(baseMs - i * 1000).toISOString();
        return {
          source: { kind: "wiki" as const, id: `tie-${String(i + 1).padStart(3, "0")}` },
          chunks: [
            chunk({
              title: "Cronograma Operacional",
              text: "neutro",
              ordinal: 0,
              createdAt: ts,
              updatedAt: ts,
            }),
          ],
        };
      });
      await index.upsertMany(entries);
      await db.execute(sql`analyze search_chunks`);

      const expectedTop1 = ["tie-001"];
      const expectedTop50 = Array.from({ length: 50 }, (_, i) => `tie-${String(i + 1).padStart(3, "0")}`);

      const exactBefore = await index.search(viewer, "cronograma operacional", { limit: 1 });
      const typoBefore = await index.search(viewer, "cronogrma operacional", { limit: 50 });
      expect(exactBefore.map((h) => h.source.id)).toEqual(expectedTop1);
      expect(typoBefore.map((h) => h.source.id)).toEqual(expectedTop50);

      await db.execute(sql`reindex index search_chunks_title_trgm_idx`);

      const exactAfter = await index.search(viewer, "cronograma operacional", { limit: 1 });
      const typoAfter = await index.search(viewer, "cronogrma operacional", { limit: 50 });
      expect(exactAfter.map((h) => h.source.id)).toEqual(expectedTop1);
      expect(typoAfter.map((h) => h.source.id)).toEqual(expectedTop50);
    },
    25_000,
  );
});

describe.skipIf(!url)("search on a real Postgres", () => {
  test("concurrent replacements of an existing source stay complete", async () => {
    const db = await realPostgres();
    const index = new PgSearchIndex(db, { access: worldAccess(world) });
    const source: SourceRef = { kind: "wiki", id: "concurrent" };
    const viewer = { workspaceId: "o", userId: "u1" };
    const version = (text: string) => [chunk({ text }), chunk({ text, ordinal: 1 })];
    await index.upsert(source, version("versao inicial"));
    // Warm both connections so startup does not serialize the replacements.
    await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`)]);
    const results = await Promise.allSettled([
      index.upsert(source, version("versao alfa")),
      index.upsert(source, version("versao beta")),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const hits = await index.search(viewer, "versao", { withText: true });
    expect(hits.map((h) => h.ordinal).sort()).toEqual([0, 1]);
    expect(new Set(hits.map((h) => h.text)).size).toBe(1);
  });

  test("the vector leg honors explicit phrases with all and any matching", async () => {
    const index = new PgSearchIndex(await realPostgres(), {
      access: worldAccess(world),
      embedder: fakeEmbedder(),
    });
    await index.upsert({ kind: "wiki", id: "vector-phrase" }, [chunk({ text: "arquivo de receitas" })]);
    expect(await index.embedPending()).toBe(1);
    const viewer = { workspaceId: "o", userId: "u1" };
    expect(await index.search(viewer, '"frasenula frasenula"')).toEqual([]);
    expect(
      (await index.search(viewer, 'arquivo "frasenula frasenula"', { match: "any" })).map((h) => h.source.id),
    ).toEqual(["vector-phrase"]);
  });

  test.each([false, true])(
    "the queue revalidates privacy between workspace calls (stale upsert: %s)",
    async (staleUpsert) => {
      const db = await realPostgres();
      const channels = new Set(["first", "second"]);
      const access = worldAccess({
        publicChannels: channels,
        members: new Map(),
        workspaceMembers: new Set(),
      });
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<void>();
      const resumeUpsert = Promise.withResolvers<void>();
      let holdEligibility = false;
      const deliveries: string[][] = [];
      const fake = fakeEmbedder();
      const index = new PgSearchIndex(db, {
        access: {
          ...access,
          async isPublicChannel(channelId) {
            const answer = await access.isPublicChannel(channelId);
            if (holdEligibility) {
              holdEligibility = false;
              checked.resolve();
              await resumeUpsert.promise;
            }
            return answer;
          },
        },
        embedder: {
          model: fake.model,
          async embed(texts, kind) {
            deliveries.push([...texts]);
            if (deliveries.length === 1) {
              started.resolve();
              await resume.promise;
            }
            return fake.embed(texts, kind);
          },
        },
      });
      const second: SourceRef = { kind: "wiki", id: "second" };
      const confidential = chunk({
        workspaceId: "w2",
        text: "CONFIDENTIAL DOCUMENT",
        scope: { kind: "channel", channelId: "second" },
      });
      await index.upsert({ kind: "wiki", id: "first" }, [
        chunk({ workspaceId: "w1", text: "public document", scope: { kind: "channel", channelId: "first" } }),
      ]);
      await index.upsert(second, [confidential]);
      const pending = index.embedPending();
      await started.promise;
      let saving: Promise<void> | undefined;
      if (staleUpsert) {
        holdEligibility = true;
        saving = index.upsert(second, [confidential]);
        await checked.promise;
      }
      channels.delete("second");
      await index.channelVisibility("second", false);
      resumeUpsert.resolve();
      await saving;
      resume.resolve();
      await pending;
      // A stale upsert may have queued a new row outside the original batch.
      await index.embedPending();
      expect(deliveries).toEqual([["Nota\npublic document"]]);
    },
  );

  test("vector: finds by similar shape, leaves the index when the channel turns private and never enters if private", async () => {
    const access = worldAccess(world);
    const embedder = fakeEmbedder();
    const index = new PgSearchIndex(await realPostgres(), { access, embedder });
    const src: SourceRef = { kind: "wiki", id: "v1" };
    await index.upsert(src, [
      chunk({ title: "Arquitetura", text: "infraestrutura de observabilidade distribuída" }),
    ]);
    await index.upsert({ kind: "message", id: "p1" }, [
      chunk({ text: "observabilidade secreta", scope: { kind: "channel", channelId: "priv" } }),
    ]);
    await index.upsert({ kind: "message", id: "p2" }, [
      chunk({ text: "observabilidade minha", scope: { kind: "private", principals: ["user:u1"] } }),
    ]);
    expect(await index.embedPending()).toBe(1);
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    // "observabilidad infraestrutur" does not match lexically (not even by stem), but the vector finds it.
    const hits = await index.search(u1, "observabilidad infraestrutur");
    expect(hits.map((h) => h.source.id)).toEqual(["v1"]);
    // Editing without changing the text does not send it to the embedder again.
    const before = embedder.calls;
    await index.upsert(src, [
      chunk({ title: "Arquitetura", text: "infraestrutura de observabilidade distribuída" }),
    ]);
    expect(await index.embedPending()).toBe(0);
    expect(embedder.calls).toBe(before);
    // The channel turns private: the vector leaves at once.
    await index.channelVisibility("pub", false);
    expect(await index.search(u1, "observabilidad infraestrutur")).toEqual([]);
  });

  test("vector queue: two instances at once never claim the same chunk", async () => {
    const db = await realPostgres();
    const embedder = fakeEmbedder();
    const a = new PgSearchIndex(db, { access: worldAccess(world), embedder });
    const b = new PgSearchIndex(db, { access: worldAccess(world), embedder });
    for (let i = 0; i < 40; i++)
      await a.upsert({ kind: "message", id: `q${i}` }, [chunk({ text: `item ${i} da fila` })]);
    const [x, y] = await Promise.all([a.embedPending(30), b.embedPending(30)]);
    expect((x ?? 0) + (y ?? 0)).toBe(40);
    expect(await a.embedPending()).toBe(0);
  });

  test("model provenance & safe provider switching: Voyage -> local -> Voyage, mismatch exclusion, and cloud dequeue privacy guard", async () => {
    const db = await realPostgres();
    const access = worldAccess(world);
    const cloudDeliveries: string[][] = [];
    const cloudBase = fakeEmbedder({ model: "voyage-4" });
    const cloudEmbedder = {
      model: cloudBase.model,
      async embed(texts: readonly string[], kind: "document" | "query") {
        cloudDeliveries.push([...texts]);
        return cloudBase.embed(texts, kind);
      },
    };
    const localA = fakeEmbedder({ model: "local-bge-m3", isLocal: true });
    const localB = fakeEmbedder({ model: "local-nomic", isLocal: true });

    const voyageIndex = new PgSearchIndex(db, { access, embedder: cloudEmbedder });
    expect(await voyageIndex.ensureVector()).toBe(true);
    // ensureVector idempotently adds nullable embedding_model text alongside embedding halfvec(1024).
    const cols = await db.execute(
      sql`select column_name from information_schema.columns where table_name = 'search_chunks' and column_name in ('embedding', 'embedding_model') order by column_name`,
    );
    expect(
      (Array.isArray(cols) ? cols : []).map((r) => String((r as { column_name: string }).column_name)),
    ).toEqual(["embedding", "embedding_model"]);

    const pubSrc: SourceRef = { kind: "message", id: "m-pub" };
    const privSrc: SourceRef = { kind: "message", id: "m-priv" };
    const dmSrc: SourceRef = { kind: "wiki", id: "w-priv" };
    await voyageIndex.upsert(pubSrc, [
      chunk({ title: "Public", text: "infraestrutura observabilidade aberta" }),
    ]);
    await voyageIndex.upsert(privSrc, [
      chunk({
        title: "Private",
        text: "observabilidade confidencial diretoria",
        scope: { kind: "channel", channelId: "priv" },
      }),
    ]);
    await voyageIndex.upsert(dmSrc, [
      chunk({
        title: "Secret Page",
        text: "observabilidade pessoal restrita",
        scope: { kind: "private", principals: ["user:u1"] },
      }),
    ]);
    // Voyage embeds ONLY the public chunk and stores embedding_model = 'voyage-4'.
    expect(await voyageIndex.embedPending()).toBe(1);
    expect(cloudDeliveries.flat()).toEqual(["Public\ninfraestrutura observabilidade aberta"]);

    const rowStates = async () => {
      const res = await db.execute(
        sql`select source_id, embed_state, embedding_model, (embedding is not null) as has_vec from search_chunks order by source_id`,
      );
      return (Array.isArray(res) ? res : []) as {
        source_id: string;
        embed_state: string;
        embedding_model: string | null;
        has_vec: boolean;
      }[];
    };
    expect(await rowStates()).toEqual([
      { source_id: "m-priv", embed_state: "none", embedding_model: null, has_vec: false },
      { source_id: "m-pub", embed_state: "done", embedding_model: "voyage:voyage-4", has_vec: true },
      { source_id: "w-priv", embed_state: "none", embedding_model: null, has_vec: false },
    ]);

    // Switch to local-bge-m3: before reconciliation, voyage-4 vectors MUST NOT be scored by local-bge-m3.
    const localIndex = new PgSearchIndex(db, { access, embedder: localA });
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    const u2: Viewer = { workspaceId: "o", userId: "u2" };
    expect(await localIndex.search(u1, "observabilidad infraestrutur")).toEqual([]);

    // Upsert replay under local-bge-m3 MUST NOT reuse the cached voyage-4 vector.
    await localIndex.upsert(pubSrc, [
      chunk({ title: "Public", text: "infraestrutura observabilidade aberta" }),
    ]);
    expect((await rowStates()).find((r) => r.source_id === "m-pub")).toEqual({
      source_id: "m-pub",
      embed_state: "pending",
      embedding_model: null,
      has_vec: false,
    });

    // Reconcile queues private/DM chunks too under local mode; embedPending embeds all 3.
    expect(await localIndex.reconcileEmbeddings()).toBe(2);
    expect(await localIndex.embedPending()).toBe(3);
    expect(await rowStates()).toEqual([
      { source_id: "m-priv", embed_state: "done", embedding_model: "local:local-bge-m3", has_vec: true },
      { source_id: "m-pub", embed_state: "done", embedding_model: "local:local-bge-m3", has_vec: true },
      { source_id: "w-priv", embed_state: "done", embedding_model: "local:local-bge-m3", has_vec: true },
    ]);

    // Local semantic search finds private chunks for u1 (non-lexical query: only the vector leg can hit),
    // and NEVER leaks them to u2.
    const u1Hits = await localIndex.search(u1, "observabilidad confidenc");
    expect(u1Hits.map((h) => h.source.id)).toContain("m-priv");
    expect((await localIndex.search(u2, "observabilidad confidenc")).map((h) => h.source.id)).not.toContain(
      "m-priv",
    );

    // Switching to a second local model (local-nomic) excludes local-bge-m3 vectors immediately.
    const localBIndex = new PgSearchIndex(db, { access, embedder: localB });
    expect(await localBIndex.search(u1, "observabilidad confidenc")).toEqual([]);

    // Queue a fresh private chunk + stale working claim under local mode, then switch back to cloud Voyage
    // WITHOUT calling reconcile first: dequeue MUST reject private chunks to 'none' and NEVER send them to Voyage!
    await localIndex.upsert({ kind: "message", id: "m-queued-local" }, [
      chunk({
        title: "DM",
        text: "ULTRA SECRET DM QUEUED UNDER LOCAL",
        scope: { kind: "channel", channelId: "priv" },
      }),
    ]);
    await db.execute(
      sql`update search_chunks set embed_state = 'working', embed_claimed_at = '2020-01-01T00:00:00Z' where source_id = 'w-priv'`,
    );

    const voyageBack = new PgSearchIndex(db, { access, embedder: cloudEmbedder });
    // Before reconcile, local-bge-m3 vectors are excluded from Voyage vector scoring.
    expect(await voyageBack.search(u1, "observabilidad infraestrutur")).toEqual([]);
    // Dequeue discards BOTH the pending local private chunk AND the stale working private wiki chunk.
    cloudDeliveries.length = 0;
    expect(await voyageBack.embedPending()).toBe(0);
    expect(cloudDeliveries).toEqual([]);
    const afterDequeue = await rowStates();
    expect(afterDequeue.find((r) => r.source_id === "m-queued-local")).toEqual({
      source_id: "m-queued-local",
      embed_state: "none",
      embedding_model: null,
      has_vec: false,
    });
    expect(afterDequeue.find((r) => r.source_id === "w-priv")).toEqual({
      source_id: "w-priv",
      embed_state: "none",
      embedding_model: null,
      has_vec: false,
    });

    // Reconcile under Voyage clears remaining local private vectors and re-queues ONLY public chunks.
    await voyageBack.reconcileEmbeddings();
    expect(await voyageBack.embedPending()).toBe(1);
    expect(cloudDeliveries.flat()).toEqual(["Public\ninfraestrutura observabilidade aberta"]);
    expect(await rowStates()).toEqual([
      { source_id: "m-priv", embed_state: "none", embedding_model: null, has_vec: false },
      { source_id: "m-pub", embed_state: "done", embedding_model: "voyage:voyage-4", has_vec: true },
      { source_id: "m-queued-local", embed_state: "none", embedding_model: null, has_vec: false },
      { source_id: "w-priv", embed_state: "none", embedding_model: null, has_vec: false },
    ]);
  });

  test("S3 + D2: local model named 'voyage-4' never collides with Voyage, and pre-upgrade untagged Voyage rows stay intact with 0 calls", async () => {
    const db = await realPostgres();
    const access = worldAccess(world);
    const localSameName = fakeEmbedder({ model: "voyage-4", isLocal: true });
    const voyageDeliveries: string[][] = [];
    const voyageBase = fakeEmbedder({ model: "voyage-4" });
    const cloudVoyage = {
      model: "voyage-4",
      async embed(texts: readonly string[], kind: "document" | "query") {
        if (kind === "document") voyageDeliveries.push([...texts]);
        return voyageBase.embed(texts, kind);
      },
    };

    // 1. Local model literally named "voyage-4" embeds public + private chunks under `local:voyage-4`.
    const localIdx = new PgSearchIndex(db, { access, embedder: localSameName });
    await localIdx.upsert({ kind: "message", id: "local-pub" }, [
      chunk({ text: "infraestrutura observabilidade publica" }),
    ]);
    await localIdx.upsert({ kind: "message", id: "local-priv" }, [
      chunk({
        text: "infraestrutura observabilidade secreta",
        scope: { kind: "channel", channelId: "priv" },
      }),
    ]);
    expect(await localIdx.embedPending()).toBe(2);

    // 2. Switch to cloud Voyage ("voyage:voyage-4"): local vectors are NOT scored, private is cleared, public re-embeds.
    const voyageIdx = new PgSearchIndex(db, { access, embedder: cloudVoyage });
    const u1: Viewer = { workspaceId: "o", userId: "u1" };
    expect(await voyageIdx.search(u1, "observabilidad infraestrutur")).toEqual([]);
    expect(await voyageIdx.reconcileEmbeddings()).toBe(2);
    expect(await voyageIdx.embedPending()).toBe(1);
    expect(voyageDeliveries.flat()).toEqual(["Nota\ninfraestrutura observabilidade publica"]);

    // 3. Simulate pre-upgrade untagged Voyage row (embedding_model IS NULL, embed_state = 'done', vector present).
    await db.execute(sql`update search_chunks set embedding_model = null where source_id = 'local-pub'`);
    voyageDeliveries.length = 0;
    expect(await voyageIdx.reconcileEmbeddings()).toBe(1);
    expect(await voyageIdx.embedPending()).toBe(0);
    expect(voyageDeliveries).toEqual([]);
    // Preserved pre-upgrade vector is tagged `voyage:voyage-4` in-place and immediately searchable.
    expect((await voyageIdx.search(u1, "observabilidad infraestrutur")).map((h) => h.source.id)).toEqual([
      "local-pub",
    ]);

    // 4. Switching to local invalidates pre-upgrade NULL rows (since they belong to Voyage).
    await db.execute(sql`update search_chunks set embedding_model = null where source_id = 'local-pub'`);
    expect(await localIdx.reconcileEmbeddings()).toBe(2);
    const [requeued] = (await db.execute(
      sql`select embed_state, embedding_model from search_chunks where source_id = 'local-pub'`,
    )) as unknown as { embed_state: string; embedding_model: string | null }[];
    expect(requeued).toEqual({ embed_state: "pending", embedding_model: null });
  });

  test("S8 + S9: query embedding outage falls back to lexical hits, and [70000, 0, ...] normalizes cleanly into halfvec", async () => {
    const db = await realPostgres();
    const access = worldAccess(world);
    // S9: local provider returning out-of-halfvec-range [70000, 0, ...] normalizes to [1, 0, ...] and persists.
    const hugeEmb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "huge-vec",
      fetch: (async () =>
        Response.json({
          data: [{ index: 0, embedding: [70_000, ...new Array<number>(EMBED_DIMS - 1).fill(0)] }],
          usage: { total_tokens: 4 },
        })) as unknown as typeof fetch,
    });
    const okIdx = new PgSearchIndex(db, { access, embedder: hugeEmb });
    await okIdx.upsert({ kind: "wiki", id: "hv1" }, [chunk({ title: "Halfvec", text: "cobalt telemetry" })]);
    expect(await okIdx.embedPending()).toBe(1);

    // S8: query embedding 503 falls back cleanly to lexical hits and calls onEmbedError.
    const embedErrors: unknown[] = [];
    const downIdx = new PgSearchIndex(db, {
      access,
      embedder: {
        model: "huge-vec",
        isLocal: true,
        async embed() {
          throw new Error("local embedder 503: unavailable");
        },
      },
      onEmbedError: (err) => embedErrors.push(err),
    });
    const hits = await downIdx.search({ workspaceId: "o", userId: "u1" }, "cobalt");
    expect(hits.map((h) => h.source.id)).toEqual(["hv1"]);
    expect(embedErrors).toHaveLength(1);
  });

  test("S2: channel flipping private before dispatch or mid-flight never leaks text or persists vector", async () => {
    const db = await realPostgres();
    const publicChannels = new Set(["chan-a", "chan-b"]);
    const baseAccess = worldAccess({
      publicChannels,
      members: new Map([
        ["chan-a", new Set(["user:u1"])],
        ["chan-b", new Set(["user:u1"])],
      ]),
      workspaceMembers: new Set(["user:u1"]),
    });
    const deliveries: string[][] = [];
    const fake = fakeEmbedder({ model: "voyage-4" });
    let flipBeforeDispatch = false;
    let flipMidFlight = false;
    let checks = 0;

    const index = new PgSearchIndex(db, {
      access: {
        ...baseAccess,
        async isPublicChannel(channelId) {
          checks++;
          // Flip chan-a private right after the first dequeue check (simulating race before dispatch).
          if (flipBeforeDispatch && channelId === "chan-a" && checks === 2) {
            publicChannels.delete("chan-a");
          }
          return baseAccess.isPublicChannel(channelId);
        },
      },
      embedder: {
        model: "voyage-4",
        async embed(texts, kind) {
          deliveries.push([...texts]);
          if (flipMidFlight) publicChannels.delete("chan-b");
          return fake.embed(texts, kind);
        },
      },
    });

    await index.upsert({ kind: "message", id: "race-a" }, [
      chunk({ text: "SECRET_BEFORE_DISPATCH", scope: { kind: "channel", channelId: "chan-a" } }),
    ]);
    checks = 0;
    flipBeforeDispatch = true;
    expect(await index.embedPending()).toBe(0);
    expect(deliveries).toEqual([]);
    const [rowA] = (await db.execute(
      sql`select embed_state, (embedding is not null) as has_vec from search_chunks where source_id = 'race-a'`,
    )) as unknown as { embed_state: string; has_vec: boolean }[];
    expect(rowA).toEqual({ embed_state: "none", has_vec: false });

    flipBeforeDispatch = false;
    await index.upsert({ kind: "message", id: "race-b" }, [
      chunk({ text: "SECRET_MID_FLIGHT", scope: { kind: "channel", channelId: "chan-b" } }),
    ]);
    flipMidFlight = true;
    expect(await index.embedPending()).toBe(0);
    const [rowB] = (await db.execute(
      sql`select embed_state, (embedding is not null) as has_vec from search_chunks where source_id = 'race-b'`,
    )) as unknown as { embed_state: string; has_vec: boolean }[];
    expect(rowB).toEqual({ embed_state: "none", has_vec: false });
  });

  test("batched upsert preserves unchanged vectors by hash/model while re-queuing changed chunks", async () => {
    const db = await realPostgres();
    const embedder = fakeEmbedder({ model: "voyage-4" });
    const index = new PgSearchIndex(db, { access: worldAccess(world), embedder });
    const source: SourceRef = { kind: "file", id: "vec-batch" };
    await index.upsert(source, [
      chunk({ ordinal: 0, text: "steady vector chunk zero" }),
      chunk({ ordinal: 1, text: "original vector chunk one" }),
    ]);
    expect(await index.embedPending()).toBe(2);

    // Update only ordinal 1: ordinal 0 keeps its done vector in the batched insert, ordinal 1 goes pending.
    await index.upsert(source, [
      chunk({ ordinal: 0, text: "steady vector chunk zero" }),
      chunk({ ordinal: 1, text: "modified vector chunk one" }),
    ]);
    const rows = (await db.execute(
      sql`select ordinal, embed_state, embedding_model, (embedding is not null) as has_vec
          from search_chunks where source_id = 'vec-batch' order by ordinal`,
    )) as unknown as {
      ordinal: number;
      embed_state: string;
      embedding_model: string | null;
      has_vec: boolean;
    }[];
    expect(rows).toEqual([
      { ordinal: 0, embed_state: "done", embedding_model: "voyage:voyage-4", has_vec: true },
      { ordinal: 1, embed_state: "pending", embedding_model: null, has_vec: false },
    ]);
  });

  test("upsertMany concurrent [A,B] vs [B,A] never deadlocks, preserves per-source vectors, and batches embedPending/reconcileEmbeddings", async () => {
    const db = await realPostgres();
    const embedder = fakeEmbedder({ model: "voyage-4" });
    const access = {
      ...worldAccess(world),
      publicChannelSql: (col: ReturnType<typeof sql>) => sql`${col} = 'pub'`,
    };
    const index = new PgSearchIndex(db, { access, embedder });
    const srcA: SourceRef = { kind: "wiki", id: "lock-a" };
    const srcB: SourceRef = { kind: "wiki", id: "lock-b" };
    const mk = (id: string, text: string) => ({
      source: { kind: "wiki" as const, id },
      chunks: [chunk({ ordinal: 0, text }), chunk({ ordinal: 1, text: `${text} tail` })],
    });

    await index.upsertMany([mk("lock-a", "seed a"), mk("lock-b", "seed b")]);
    expect(await index.embedPending()).toBe(4);

    // Concurrent opposing batch orders [A, B] vs [B, A] and single upserts must never deadlock.
    await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`), db.execute(sql`select 1`)]);
    const settled = await Promise.allSettled([
      index.upsertMany([mk("lock-a", "wave1 a"), mk("lock-b", "wave1 b")]),
      index.upsertMany([mk("lock-b", "wave2 b"), mk("lock-a", "wave2 a")]),
      index.upsert(srcA, mk("lock-a", "wave3 a").chunks),
      index.upsert(srcB, mk("lock-b", "wave3 b").chunks),
    ]);
    expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);

    // Cloud reconcileEmbeddings with publicChannelSql ignores clean private/DM chunks in SQL.
    await index.upsertMany([
      {
        source: { kind: "message", id: "priv-clean" },
        chunks: [chunk({ text: "private clean", scope: { kind: "channel", channelId: "priv" } })],
      },
      {
        source: { kind: "message", id: "pub-embed" },
        chunks: [chunk({ text: "public embed", scope: { kind: "channel", channelId: "pub" } })],
      },
    ]);
    expect(await index.embedPending()).toBe(5);
    expect(await index.reconcileEmbeddings()).toBe(0);

    // Unchanged source keeps done vector; edited chunk re-queues while sibling chunk keeps done vector.
    await index.upsertMany([
      {
        source: { kind: "wiki", id: "lock-a" },
        chunks: [chunk({ ordinal: 0, text: "steady_zero" }), chunk({ ordinal: 1, text: "changing_one" })],
      },
      {
        source: { kind: "message", id: "pub-embed" },
        chunks: [chunk({ text: "public embed", scope: { kind: "channel", channelId: "pub" } })],
      },
    ]);
    expect(await index.embedPending()).toBe(2);
    await index.upsertMany([
      {
        source: { kind: "wiki", id: "lock-a" },
        chunks: [chunk({ ordinal: 0, text: "steady_zero" }), chunk({ ordinal: 1, text: "edited_one" })],
      },
      {
        source: { kind: "message", id: "pub-embed" },
        chunks: [chunk({ text: "public embed", scope: { kind: "channel", channelId: "pub" } })],
      },
    ]);
    const states = (await db.execute(
      sql`select source_id, ordinal, embed_state from search_chunks
          where source_id in ('lock-a', 'pub-embed') order by source_id, ordinal`,
    )) as unknown as { source_id: string; ordinal: number; embed_state: string }[];
    expect(states).toEqual([
      { source_id: "lock-a", ordinal: 0, embed_state: "done" },
      { source_id: "lock-a", ordinal: 1, embed_state: "pending" },
      { source_id: "pub-embed", ordinal: 0, embed_state: "done" },
    ]);
  });

  test.each(["cloud", "local"] as const)(
    "S1: embedPending (%s) batched write-back and concurrent upsertMany never deadlock (40P01) when trigger pauses on z",
    async (mode) => {
      const db = await realPostgres();
      const embedder =
        mode === "local"
          ? fakeEmbedder({ model: "local-s1", isLocal: true })
          : fakeEmbedder({ model: "voyage-4" });
      const access = {
        ...worldAccess(world),
        ...(mode === "cloud"
          ? { publicChannelSql: (col: ReturnType<typeof sql>) => sql`${col} = 'pub'` }
          : {}),
      };
      const index = new PgSearchIndex(db, { access, embedder });
      expect(await index.vectorOn()).toBe(true);

      // Seed background done rows so the planner chooses the source_uq index (visiting 'a' before 'z')
      // while 'z' has a smaller search_chunks.id than 'a'.
      const bgEntries = Array.from({ length: 400 }, (_, i) => ({
        source: { kind: "wiki" as const, id: `bg-${String(i).padStart(4, "0")}` },
        chunks: [chunk({ text: `background item ${i}`, scope: { kind: "channel", channelId: "priv" } })],
      }));
      await index.upsertMany(bgEntries);
      if (mode === "local") {
        await db.execute(sql`update search_chunks set embed_state = 'none' where source_kind = 'wiki'`);
      }

      const srcZ: SourceRef = { kind: "db_row", id: "z" };
      const srcA: SourceRef = { kind: "db_row", id: "a" };
      await index.upsert(srcZ, [chunk({ text: "before_text_z", scope: { kind: "workspace" } })]);
      await index.upsert(srcA, [chunk({ text: "before_text_a", scope: { kind: "workspace" } })]);
      await db.execute(sql`analyze search_chunks`);

      // Pause inside embedPending's batched UPDATE when marking 'z' done to force overlap with upsertMany.
      await db.execute(sql`
        create or replace function test_pause_z_embed() returns trigger as $$
        begin
          if new.source_id = 'z' and new.embed_state = 'done' then
            perform pg_sleep(0.35);
          end if;
          return new;
        end;
        $$ language plpgsql`);
      await db.execute(sql`
        create trigger trg_test_pause_z_embed
        before update on search_chunks
        for each row execute function test_pause_z_embed()`);

      await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`)]);
      const embedPromise = index.embedPending(64);
      await Bun.sleep(80);
      const upsertPromise = index.upsertMany([
        { source: srcA, chunks: [chunk({ text: "after_text_a", scope: { kind: "workspace" } })] },
        { source: srcZ, chunks: [chunk({ text: "after_text_z", scope: { kind: "workspace" } })] },
      ]);
      const results = await Promise.allSettled([embedPromise, upsertPromise]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);

      const viewer: Viewer = { workspaceId: "o", userId: "u1" };
      expect(await index.search(viewer, "before_text_a")).toEqual([]);
      expect(await index.search(viewer, "before_text_z")).toEqual([]);
      expect((await index.search(viewer, "after_text_a")).map((h) => h.source.id)).toEqual(["a"]);
      expect((await index.search(viewer, "after_text_z")).map((h) => h.source.id)).toEqual(["z"]);
    },
    15_000,
  );

  test("S1: embedPending provider-failure rollback and concurrent upsertMany never deadlock (40P01) when trigger pauses on a", async () => {
    const db = await realPostgres();
    let failEmbed = true;
    const base = fakeEmbedder({ model: "voyage-4" });
    const flakyEmbedder = {
      model: base.model,
      async embed(texts: readonly string[], kind: "document" | "query") {
        if (failEmbed) throw new Error("provider outage");
        return base.embed(texts, kind);
      },
    };
    const index = new PgSearchIndex(db, {
      access: { ...worldAccess(world), publicChannelSql: (col) => sql`${col} = 'pub'` },
      embedder: flakyEmbedder,
    });
    expect(await index.vectorOn()).toBe(true);

    const srcZ: SourceRef = { kind: "db_row", id: "z" };
    const srcA: SourceRef = { kind: "db_row", id: "a" };
    await index.upsert(srcZ, [chunk({ text: "before_rollback_z", scope: { kind: "workspace" } })]);
    await index.upsert(srcA, [chunk({ text: "before_rollback_a", scope: { kind: "workspace" } })]);
    // Reorder heap tuples (update z in-place so a can appear before z on a heap/bitmap scan) and analyze.
    await db.execute(sql`update search_chunks set updated_at = updated_at where source_id = 'z'`);
    await db.execute(sql`analyze search_chunks`);

    // Pause when returning 'a' to pending on provider failure to force overlap with upsertMany([a, z]).
    await db.execute(sql`
      create or replace function test_pause_a_pending() returns trigger as $$
      begin
        if new.source_id = 'a' and new.embed_state = 'pending' and old.embed_state = 'working' then
          perform pg_sleep(0.35);
        end if;
        return new;
      end;
      $$ language plpgsql`);
    await db.execute(sql`
      create trigger trg_test_pause_a_pending
      before update on search_chunks
      for each row execute function test_pause_a_pending()`);

    await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`)]);
    const embedPromise = index.embedPending(64).catch((err) => err);
    await Bun.sleep(80);
    const upsertPromise = index.upsertMany([
      { source: srcA, chunks: [chunk({ text: "after_rollback_a", scope: { kind: "workspace" } })] },
      { source: srcZ, chunks: [chunk({ text: "after_rollback_z", scope: { kind: "workspace" } })] },
    ]);
    const [embedErr, upsertRes] = await Promise.all([embedPromise, Promise.allSettled([upsertPromise])]);
    expect(String(embedErr)).toContain("provider outage");
    expect(upsertRes[0]?.status).toBe("fulfilled");

    failEmbed = false;
    const viewer: Viewer = { workspaceId: "o", userId: "u1" };
    expect(await index.search(viewer, "before_rollback_a")).toEqual([]);
    expect(await index.search(viewer, "before_rollback_z")).toEqual([]);
    expect((await index.search(viewer, "after_rollback_a")).map((h) => h.source.id)).toEqual(["a"]);
    expect((await index.search(viewer, "after_rollback_z")).map((h) => h.source.id)).toEqual(["z"]);
  }, 15_000);

  test("S1: reconcileEmbeddings model-switch UPDATE and concurrent upsertMany never deadlock (40P01)", async () => {
    const db = await realPostgres();
    const access = {
      ...worldAccess(world),
      publicChannelSql: (col: ReturnType<typeof sql>) => sql`${col} = 'pub'`,
    };
    const modelA = new PgSearchIndex(db, {
      access,
      embedder: fakeEmbedder({ model: "local-a", isLocal: true }),
    });
    const modelB = new PgSearchIndex(db, {
      access,
      embedder: fakeEmbedder({ model: "local-b", isLocal: true }),
    });
    expect(await modelA.vectorOn()).toBe(true);

    const srcZ: SourceRef = { kind: "db_row", id: "z" };
    const srcA: SourceRef = { kind: "db_row", id: "a" };
    await modelA.upsert(srcZ, [chunk({ text: "before_reconcile_z", scope: { kind: "workspace" } })]);
    await modelA.upsert(srcA, [chunk({ text: "before_reconcile_a", scope: { kind: "workspace" } })]);
    expect(await modelA.embedPending(64)).toBe(2);
    // Move z tuple after a in physical heap order, then analyze.
    await db.execute(sql`update search_chunks set updated_at = updated_at where source_id = 'z'`);
    await db.execute(sql`analyze search_chunks`);

    // Pause when reconcileEmbeddings re-queues 'a' on model switch to force overlap with upsertMany([a, z]).
    await db.execute(sql`
      create or replace function test_pause_a_reconcile() returns trigger as $$
      begin
        if new.source_id = 'a' and new.embed_state = 'pending' and old.embed_state = 'done' then
          perform pg_sleep(0.35);
        end if;
        return new;
      end;
      $$ language plpgsql`);
    await db.execute(sql`
      create trigger trg_test_pause_a_reconcile
      before update on search_chunks
      for each row execute function test_pause_a_reconcile()`);

    await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`)]);
    const reconcilePromise = modelB.reconcileEmbeddings(500);
    await Bun.sleep(80);
    const upsertPromise = modelB.upsertMany([
      { source: srcA, chunks: [chunk({ text: "after_reconcile_a", scope: { kind: "workspace" } })] },
      { source: srcZ, chunks: [chunk({ text: "after_reconcile_z", scope: { kind: "workspace" } })] },
    ]);
    const results = await Promise.allSettled([reconcilePromise, upsertPromise]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);

    const viewer: Viewer = { workspaceId: "o", userId: "u1" };
    expect(await modelB.search(viewer, "before_reconcile_a")).toEqual([]);
    expect(await modelB.search(viewer, "before_reconcile_z")).toEqual([]);
    expect((await modelB.search(viewer, "after_reconcile_a")).map((h) => h.source.id)).toEqual(["a"]);
    expect((await modelB.search(viewer, "after_reconcile_z")).map((h) => h.source.id)).toEqual(["z"]);
  }, 15_000);

  test.each(["channelVisibility", "purgeWorkspace"] as const)(
    "S1: embedPending missedIds cleanup when channel turns private mid-flight never deadlocks (40P01) against concurrent %s",
    async (competitor) => {
      const db = await realPostgres();
      await db.execute(
        sql`create table test_channel_visibility (id text primary key, is_public boolean not null)`,
      );
      await db.execute(sql`insert into test_channel_visibility (id, is_public) values ('pub', true)`);

      const srcZ: SourceRef = { kind: "db_row", id: "z" };
      const srcA: SourceRef = { kind: "db_row", id: "a" };
      const base = fakeEmbedder({ model: "voyage-4" });
      let call = 0;
      const writeBackStarting = Promise.withResolvers<void>();
      let index!: PgSearchIndex;
      const embedder = {
        model: base.model,
        async embed(texts: readonly string[], kind: "document" | "query") {
          call++;
          if (call === 1) {
            // Insert 'a' while 'z' is claimed so rolling 'z' back places 'z' after 'a' in physical heap order
            // while 'z' still has the smaller search_chunks.id.
            await index.upsert(srcA, [
              chunk({ text: "missed_cleanup_a", scope: { kind: "channel", channelId: "pub" } }),
            ]);
            throw new Error("simulated first embed failure");
          }
          // Channel turns private during the second provider call so every row in the slice loses cloud eligibility.
          await db.execute(sql`update test_channel_visibility set is_public = false where id = 'pub'`);
          const res = await base.embed(texts, kind);
          writeBackStarting.resolve();
          return res;
        },
      };
      index = new PgSearchIndex(db, {
        access: {
          ...worldAccess(world),
          publicChannelSql: (col) =>
            sql`exists (select 1 from test_channel_visibility tv where tv.id = ${col} and tv.is_public)`,
        },
        embedder,
      });
      expect(await index.vectorOn()).toBe(true);

      await index.upsert(srcZ, [
        chunk({ text: "missed_cleanup_z", scope: { kind: "channel", channelId: "pub" } }),
      ]);
      await expect(index.embedPending(64)).rejects.toThrow("simulated first embed failure");
      await db.execute(sql`analyze search_chunks`);
      await db.execute(sql`analyze test_channel_visibility`);

      // Pause on 'a' during the working -> none transition to force overlap with channelVisibility(false) / purgeWorkspace.
      await db.execute(sql`
        create or replace function test_pause_a_missed_clear() returns trigger as $$
        begin
          if new.source_id = 'a' and old.embed_state = 'working' and new.embed_state = 'none' then
            perform pg_sleep(0.45);
          end if;
          return new;
        end;
        $$ language plpgsql`);
      await db.execute(sql`
        create trigger trg_test_pause_a_missed_clear
        before update on search_chunks
        for each row execute function test_pause_a_missed_clear()`);

      await Promise.all([db.execute(sql`select 1`), db.execute(sql`select 1`)]);
      const embedPromise = index.embedPending(64);
      await writeBackStarting.promise;
      await Bun.sleep(80);
      const concurrentPromise =
        competitor === "channelVisibility"
          ? index.channelVisibility("pub", false)
          : index.purgeWorkspace("o");
      const results = await Promise.allSettled([embedPromise, concurrentPromise]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect((results[0] as PromiseFulfilledResult<number>).value).toBe(0);

      const rows = (await db.execute(
        sql`select source_id, embed_state, embedding_model, (embedding is not null) as has_vec
            from search_chunks where workspace_id = 'o' order by source_id`,
      )) as unknown as {
        source_id: string;
        embed_state: string;
        embedding_model: string | null;
        has_vec: boolean;
      }[];
      if (competitor === "channelVisibility") {
        expect(rows).toEqual([
          { source_id: "a", embed_state: "none", embedding_model: null, has_vec: false },
          { source_id: "z", embed_state: "none", embedding_model: null, has_vec: false },
        ]);
      } else {
        expect(rows).toEqual([]);
      }
    },
    15_000,
  );

  test("W3B-8: partial GiST trigram KNN, single tsv predicate, and JOIN unnest hydration plans + live revocation on Postgres", async () => {
    type PlanNode = {
      "Node Type": string;
      "Index Name"?: string;
      Plans?: PlanNode[];
    };
    const PlanNodeSchema: z.ZodType<PlanNode> = z.lazy(() =>
      z.object({
        "Node Type": z.string(),
        "Index Name": z.string().optional(),
        Plans: z.array(PlanNodeSchema).optional(),
      }),
    );
    const ExplainJsonRows = z.array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: PlanNodeSchema })) }));
    const flattenPlan = (node: PlanNode): PlanNode[] => [
      node,
      ...(node.Plans ?? []).flatMap((c) => flattenPlan(c)),
    ];

    const rawDb = await realPostgres();
    const dialect = new PgDialect();
    const captured: { sqlText: string; plan: PlanNode }[] = [];
    const explainDb = new Proxy(rawDb, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (query: SQL) => {
            const sqlText = dialect.sqlToQuery(query).sql;
            if (sqlText.trimStart().toLowerCase().startsWith("select ")) {
              const planRes = await target.execute(sql`explain (analyze, format json) ${query}`);
              const parsed = ExplainJsonRows.parse(planRes);
              captured.push({ sqlText, plan: parsed[0]!["QUERY PLAN"][0]!.Plan });
            }
            return target.execute(query);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Db;

    // Seed 5,000 rows (1,000 sources x 5 ordinals) so Postgres planner chooses real index scans.
    await rawDb.execute(sql`
      insert into search_chunks (
        workspace_id, source_kind, source_id, ordinal, title, title_fold, text, tsv, url,
        scope_kind, channel_id, principals, created_at, updated_at, embed_state, text_hash
      )
      select
        'o',
        'wiki',
        'bulk_' || (i / 5),
        i % 5,
        'Documento ' || i,
        'documento ' || i || ' assunto ' || md5(i::text),
        'corpo neutro ' || i || ' bloco ' || md5((i + 1)::text),
        to_tsvector('simple', 'documento ' || i || ' corpo neutro ' || md5(i::text)),
        '/bulk/' || i,
        'channel',
        'pub',
        '{}'::text[],
        now(),
        now(),
        'none',
        md5(i::text)
      from generate_series(0, 4999) as i
    `);

    const changing = {
      publicChannels: new Set(["pub", "ephemeral"]),
      members: new Map([
        ["pub", new Set(["user:u1"])],
        ["ephemeral", new Set(["user:u1"])],
      ]),
      workspaceMembers: new Set(["user:u1", "user:u2"]),
    } satisfies AccessWorld;
    const baseAccess = worldAccess(changing);
    let revokeOnRead: number | null = null;
    let reads = 0;
    const index = new PgSearchIndex(explainDb, {
      access: {
        ...baseAccess,
        async readable(workspaceId, principal) {
          reads++;
          if (revokeOnRead !== null && reads === revokeOnRead) {
            changing.publicChannels.delete("ephemeral");
          }
          return baseAccess.readable(workspaceId, principal);
        },
      },
    });

    await index.upsertMany([
      {
        source: { kind: "wiki", id: "target-accent" },
        chunks: [
          chunk({ title: "Planejamento Estratégico Trimestral", text: "albatroz relatorio principal" }),
          chunk({
            title: "Planejamento Estratégico Trimestral",
            text: "albatroz anexo secundario",
            ordinal: 1,
          }),
        ],
      },
      {
        source: { kind: "wiki", id: "target-weaker" },
        chunks: [chunk({ title: "Planejamento Estratégico Trimestralizado", text: "conteudo neutro zero" })],
      },
      {
        source: { kind: "wiki", id: "target-tie-1" },
        chunks: [chunk({ title: "Relatório Orçamentário", text: "conteudo neutro um" })],
      },
      {
        source: { kind: "wiki", id: "target-tie-2" },
        chunks: [chunk({ title: "Relatório Orçamentário", text: "conteudo neutro dois" })],
      },
      {
        source: { kind: "wiki", id: "target-revoked" },
        chunks: [
          chunk({
            title: "Planejamento Estratégico Trimestral",
            text: "albatroz confidencial",
            scope: { kind: "channel", channelId: "ephemeral" },
          }),
        ],
      },
    ]);
    await rawDb.execute(sql`analyze search_chunks`);

    // 1. GiST trigram KNN + single tsv @@ + JOIN unnest hydration plans.
    captured.length = 0;
    const viewer: Viewer = { workspaceId: "o", userId: "u1" };
    const hits = await index.search(viewer, "planejamneto estrategico trimestral");
    expect(hits.map((h) => h.source.id)).toEqual(["target-accent", "target-revoked", "target-weaker"]);
    expect(hits.every((h) => h.ordinal === 0)).toBe(true);

    const lexicalEntry = captured.find((c) => c.sqlText.includes("ts_rank_cd"));
    const byNameEntry = captured.find((c) => c.sqlText.includes("<->>"));
    const hydrationEntry = captured.find((c) => c.sqlText.includes("unnest("));
    expect(lexicalEntry).toBeDefined();
    expect(byNameEntry).toBeDefined();
    expect(hydrationEntry).toBeDefined();

    // Lexical leg without phrases emits a single tsv @@ predicate.
    expect(lexicalEntry?.sqlText.match(/tsv @@/g)?.length).toBe(1);

    // byName leg uses partial GiST KNN + Incremental Sort on <= 1000 and partial GIN on > 1000, with 0 Seq Scan.
    const byNameNodes = flattenPlan(byNameEntry!.plan);
    expect(
      byNameNodes.some(
        (n) => n["Node Type"] === "Index Scan" && n["Index Name"] === "search_chunks_title_trgm_idx",
      ),
    ).toBe(true);
    expect(byNameNodes.some((n) => n["Node Type"] === "Incremental Sort")).toBe(true);
    expect(
      byNameNodes.some(
        (n) =>
          (n["Node Type"] === "Bitmap Index Scan" || n["Node Type"] === "Index Scan") &&
          n["Index Name"] === "search_chunks_title_trgm_long_idx",
      ),
    ).toBe(true);
    expect(byNameNodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);

    // Hydration uses JOIN unnest + Index Scan on search_chunks_source_uq with 0 Seq Scan.
    const hydrationNodes = flattenPlan(hydrationEntry!.plan);
    expect(
      hydrationNodes.some(
        (n) =>
          (n["Node Type"] === "Index Scan" || n["Node Type"] === "Index Only Scan") &&
          n["Index Name"] === "search_chunks_source_uq",
      ),
    ).toBe(true);
    expect(hydrationNodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);

    // 2. Deterministic parity with word_similarity on ties and accents on Postgres 18.6.
    const tieHits = await index.search(viewer, "relatrio orcamentario");
    const refTies = z.array(z.object({ source_id: z.string(), ws: z.number(), dist: z.number() })).parse(
      await rawDb.execute(sql`
          select c.source_id,
            word_similarity('relatrio orcamentario', c.title_fold) as ws,
            c.title_fold <->> 'relatrio orcamentario' as dist
          from search_chunks c
          where c.workspace_id = 'o' and 'relatrio orcamentario' <% c.title_fold and c.ordinal = 0
          order by word_similarity('relatrio orcamentario', c.title_fold) desc, c.created_at desc, c.id asc
          limit 50`),
    );
    expect(tieHits.map((h) => h.source.id)).toEqual(refTies.map((r) => r.source_id));
    for (const r of refTies) {
      expect(Math.abs(r.dist - (1 - r.ws))).toBeLessThan(1e-6);
    }

    // 3. Live permission revocation between legs and JOIN unnest hydration hides revoked channel cleanly.
    reads = 0;
    revokeOnRead = 2;
    const revHits = await index.search({ workspaceId: "o", userId: "u2" }, "albatroz");
    expect(reads).toBe(2);
    expect(revHits.map((h) => `${h.source.id}:${h.ordinal}`)).toEqual(["target-accent:0", "target-accent:1"]);
    expect(new Set(revHits.map((h) => `${h.source.kind}:${h.source.id}:${h.ordinal}`)).size).toBe(
      revHits.length,
    );
  }, 20_000);

  test("S1: migrating 0025->0026 with a 13,199-char title, upserting long titles, and boundary 1000/1001-byte titles never fail with 54000", async () => {
    const md5 = (s: string) => createHash("md5").update(s).digest("hex");
    const buildAdversarialTitle = (byteLen: number, suffix: string) => {
      const parts: string[] = [];
      let len = 0;
      let i = 1;
      const budget = byteLen - suffix.length - 1;
      while (len < budget) {
        const h = md5(`adv_${byteLen}_${i++}`);
        parts.push(h);
        len += h.length + 1;
      }
      const prefix = parts.join(" ").slice(0, budget).trimEnd();
      const pad = "a".repeat(Math.max(0, budget - prefix.length));
      const full = `${prefix}${pad} ${suffix}`;
      expect(Buffer.byteLength(full, "utf8")).toBe(byteLen);
      return full;
    };

    // 1. Create a fresh Postgres database at migration 0025 (before 0026).
    const admin = postgres(url ?? "", { max: 1, onnotice: () => {} });
    const dbName = `search_s1_${process.pid}_${Date.now().toString(36)}_${databases++}`;
    try {
      await admin.unsafe(`create database "${dbName}"`);
    } finally {
      await admin.end({ timeout: 5 });
    }
    const target = new URL(url ?? "");
    target.pathname = `/${dbName}`;
    const client = postgres(target.toString(), { max: 4, onnotice: () => {} });
    const db = drizzlePostgres({ client, schema });
    try {
      const { entries } = await Bun.file(join(MIGRATIONS_DIR, "meta", "_journal.json")).json();
      const tags: string[] = entries.map((e: { tag: string }) => e.tag);
      const runMigration = async (tag: string) => {
        const text = await Bun.file(join(MIGRATIONS_DIR, `${tag}.sql`)).text();
        await client.begin(async (tx) => {
          for (const st of text.split("--> statement-breakpoint")) {
            if (st.trim()) await tx.unsafe(st);
          }
        });
      };
      const targetTag = tags.find((t) => t.startsWith("0026_")) ?? "";
      expect(targetTag).toStartWith("0026_");
      for (const tag of tags.slice(0, tags.indexOf(targetTag))) await runMigration(tag);

      // Seed the exact S1 repro row (400 MD5 hashes = 13,199 chars, body = quasarabc) BEFORE applying 0026.
      const longTitleRows = z
        .array(z.object({ long_title: z.string() }))
        .parse(
          await client.unsafe(
            `select string_agg(md5(i::text), ' ' order by i) as long_title from generate_series(1, 400) i`,
          ),
        );
      const longTitle = longTitleRows[0]!.long_title;
      expect(Buffer.byteLength(longTitle, "utf8")).toBe(13199);

      await client.unsafe(
        `insert into search_chunks (
           workspace_id, source_kind, source_id, ordinal, title, title_fold, text, tsv, url,
           scope_kind, channel_id, principals, created_at, updated_at, embed_state, text_hash
         ) values (
           'o', 'db_row', 'migrated-long', 0, $1, $1, 'quasarabc',
           setweight(to_tsvector('simple', $1), 'A') || setweight(to_tsvector('simple', 'quasarabc'), 'D'),
           '/db/migrated', 'workspace', null, '{}'::text[], now(), now(), 'none', 'hash-mig'
         )`,
        [longTitle],
      );

      // Applying 0026 succeeds with 0 errors (no 54000 index row size overflow).
      await runMigration(targetTag);

      const index = new PgSearchIndex(db, { access: worldAccess(world) });
      const viewer: Viewer = { workspaceId: "o", userId: "u1" };

      // Migrated 13,199-char row is searchable by body AND by title substring/typo.
      expect((await index.search(viewer, "quasarabc")).map((h) => h.source.id)).toEqual(["migrated-long"]);
      const token42 = md5("42");
      const token42Typo = `${token42.slice(0, 15)}${token42[15] === "a" ? "b" : "a"}${token42.slice(16)}`;
      expect((await index.search(viewer, token42Typo)).map((h) => h.source.id)).toEqual(["migrated-long"]);

      // 2. Upsert a new 13,199-char title row on 0026 + exact 1000-byte and 1001-byte boundary titles.
      const newLongTitle = buildAdversarialTitle(13199, "nebulosaestelar");
      const exact1000Title = buildAdversarialTitle(1000, "zafirocemlimite");
      const exact1001Title = buildAdversarialTitle(1001, "zafiroumlimite");

      await index.upsertMany([
        {
          source: { kind: "db_row", id: "upserted-long" },
          chunks: [chunk({ title: newLongTitle, text: "quasarupserted", scope: { kind: "workspace" } })],
        },
        {
          source: { kind: "db_row", id: "boundary-1000" },
          chunks: [chunk({ title: exact1000Title, text: "neutro", scope: { kind: "workspace" } })],
        },
        {
          source: { kind: "db_row", id: "boundary-1001" },
          chunks: [chunk({ title: exact1001Title, text: "neutro", scope: { kind: "workspace" } })],
        },
      ]);

      const lengths = z.array(z.object({ source_id: z.string(), len: z.number() })).parse(
        await db.execute(sql`
            select source_id, octet_length(title_fold)::int as len
            from search_chunks
            where source_id in ('migrated-long', 'upserted-long', 'boundary-1000', 'boundary-1001')
            order by source_id`),
      );
      expect(lengths).toEqual([
        { source_id: "boundary-1000", len: 1000 },
        { source_id: "boundary-1001", len: 1001 },
        { source_id: "migrated-long", len: 13199 },
        { source_id: "upserted-long", len: 13199 },
      ]);

      // Body + title typo queries find the upserted 13,199-char row and both boundary rows cleanly.
      expect((await index.search(viewer, "quasarupserted")).map((h) => h.source.id)).toEqual([
        "upserted-long",
      ]);
      expect((await index.search(viewer, "nebulosaestlar")).map((h) => h.source.id)).toEqual([
        "upserted-long",
      ]);
      expect((await index.search(viewer, "zafirocemlimte")).map((h) => h.source.id)).toEqual([
        "boundary-1000",
      ]);
      expect((await index.search(viewer, "zafiroumlimte")).map((h) => h.source.id)).toEqual([
        "boundary-1001",
      ]);
    } finally {
      await client.end({ timeout: 5 });
    }
  }, 25_000);
});
