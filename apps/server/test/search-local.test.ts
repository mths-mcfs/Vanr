// Local Private Search (PR-2C) integration tests:
// - Strict loopback config & redirect-off-loopback rejection against real local HTTP servers.
// - Viewer-scoped wiki page_links PageRank ranking (zero rank delta from restricted pages).
// - Real Postgres + pgvector lifecycle (when VANR_TEST_POSTGRES_URL is set): Voyage -> local -> Voyage
//   provider switch, embedding_model provenance, cloud dequeue rejection of local-queued private/DM
//   chunks, existing chat history backfill, local loopback embedder + reranker, and 0-USD ledger lines.
import { afterAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { EMBED_DIMS, fakeEmbedder, localEmbedder, localReranker } from "@vanr/engine/embeddings";
import { newId } from "@vanr/engine/ids";
import { titleHeadingBoost } from "@vanr/engine/search-graph";
import { eq, sql } from "drizzle-orm";
import { loadConfig } from "../src/config";
import { backfillSearch, reindex, reindexRows, searchTick, viewerWikiEdges } from "../src/search-index";
import { createPages } from "../src/wiki";
import { syncLinks } from "../src/wiki-links";
import { Browser, body, signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { memberOf, type Person, seedChannel, seedDm, seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);
const W = (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`;

const serversToClose: { stop(closeActiveConnections?: boolean): void }[] = [];
afterAll(() => {
  for (const s of serversToClose) s.stop(true);
});

/** Deterministic local OpenAI-compatible `/v1/embeddings` mock on strict loopback (`127.0.0.1`). */
function startMockLocalEmbedServer(opts: { dims?: number; salt?: string } = {}) {
  const dims = opts.dims ?? 384;
  const salt = opts.salt ?? "";
  const fake = fakeEmbedder();
  const seenInputs: string[][] = [];
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/embeddings") {
        const payload = (await req.json()) as { input: string[]; model: string };
        seenInputs.push([...payload.input]);
        const { vectors, tokens } = await fake.embed(
          payload.input.map((t) => `${salt}${t}`),
          "document",
        );
        return Response.json({
          data: vectors.map((v, index) => ({
            index,
            embedding: dims === EMBED_DIMS ? v : v.slice(0, dims),
          })),
          usage: { total_tokens: tokens },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  serversToClose.push(srv);
  return { url: `http://127.0.0.1:${srv.port}`, seenInputs };
}

/** Deterministic local `/v1/rerank` mock on strict loopback that prefers documents containing `boostWord`. */
function startMockLocalRerankServer(boostWord: string) {
  let calls = 0;
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/rerank") {
        calls++;
        const payload = (await req.json()) as { query: string; documents: string[] };
        const results = payload.documents.map((doc, index) => ({
          index,
          relevance_score: doc.toLowerCase().includes(boostWord.toLowerCase()) ? 0.99 : 0.1 + index * 0.01,
        }));
        return Response.json({ results });
      }
      return new Response("not found", { status: 404 });
    },
  });
  serversToClose.push(srv);
  return { url: `http://127.0.0.1:${srv.port}`, calls: () => calls };
}

/** Loopback server that tries to bounce POST traffic off loopback to an external host. */
function startRedirectingLoopbackServer(targetUrl: string) {
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(null, { status: 307, headers: { location: targetUrl } });
    },
  });
  serversToClose.push(srv);
  return { url: `http://127.0.0.1:${srv.port}` };
}

const PROD = {
  NODE_ENV: "production",
  BETTER_AUTH_SECRET: "a-very-long-production-secret-string",
  PUBLIC_URL: "https://vanr.example",
  MAIL_PROVIDER: "file",
  TRUSTED_ORIGINS: "https://vanr.example",
};

describe("local search config and loopback enforcement", () => {
  test("loadConfig validates loopback URLs and requires LOCAL_EMBEDDING_MODEL", () => {
    const cfg = loadConfig({
      ...PROD,
      LOCAL_EMBEDDING_URL: "http://127.0.0.1:11434",
      LOCAL_EMBEDDING_MODEL: "bge-m3",
      LOCAL_RERANK_URL: "http://localhost:8081/rerank",
      LOCAL_RERANK_MODEL: "bge-reranker-v2",
    });
    expect(cfg.search.embedder).toEqual({
      kind: "local",
      url: "http://127.0.0.1:11434",
      model: "bge-m3",
    });
    expect(cfg.search.reranker).toEqual({
      kind: "local",
      url: "http://localhost:8081/rerank",
      model: "bge-reranker-v2",
      protocol: "cohere",
    });

    const teiCfg = loadConfig({
      ...PROD,
      LOCAL_RERANK_URL: "http://127.0.0.1:8081",
      LOCAL_RERANK_PROTOCOL: "tei",
    });
    expect(teiCfg.search.reranker).toEqual({
      kind: "local",
      url: "http://127.0.0.1:8081",
      model: null,
      protocol: "tei",
    });

    expect(() => loadConfig({ ...PROD, LOCAL_EMBEDDING_URL: "http://127.0.0.1:11434" })).toThrow(
      "LOCAL_EMBEDDING_MODEL",
    );
    expect(() =>
      loadConfig({
        ...PROD,
        LOCAL_EMBEDDING_URL: "https://embeddings.remote.example/v1",
        LOCAL_EMBEDDING_MODEL: "bge-m3",
      }),
    ).toThrow("loopback");
    expect(() =>
      loadConfig({
        ...PROD,
        LOCAL_RERANK_URL: "http://192.168.1.50:8081/rerank",
      }),
    ).toThrow("loopback");
  });

  test("real loopback HTTP redirect off loopback is refused by localEmbedder and localReranker", async () => {
    const redirector = startRedirectingLoopbackServer("https://evil.example/steal");
    const emb = localEmbedder({ url: redirector.url, model: "local-m" });
    await expect(emb.embed(["private message text"], "document")).rejects.toThrow("loopback");

    const rr = localReranker({ url: redirector.url });
    await expect(rr.rerank("query", ["doc 1", "doc 2"])).rejects.toThrow("loopback");
  });
});

describe("viewer-scoped page_links graph ranking and local reranking", () => {
  test("restricted wiki pages linking to a readable page produce EXACTLY zero rank delta for viewers without access", async () => {
    const server = await startTestServer();
    try {
      const ana = await signedIn(server, "Ana", "ana@graph-rank.test");
      const { workspaceId } = await seedWorkspace(server, ana, "Graph");
      const caio = await memberOf(server, workspaceId, "Caio", "caio@graph-rank.test");

      const savePage = async (opts: {
        id?: string;
        slug: string;
        title: string;
        folder?: string;
        aliases?: string[];
        body: string;
        access?: { kind: "private"; principals: string[] } | null;
        deletedAt?: Date | null;
      }) => {
        const id = opts.id ?? newId("kp");
        await server.deps.db.insert(schema.knowledgePages).values({
          id,
          workspaceId,
          slug: opts.slug,
          title: opts.title,
          folder: opts.folder ?? "",
          aliases: opts.aliases ?? [],
          body: opts.body,
          access: opts.access ?? null,
          deletedAt: opts.deletedAt ?? null,
          updatedBy: { type: "person", id: ana.user.id },
        });
        await syncLinks(server.deps.db, { id, workspaceId, body: opts.body });
        await reindex(server.deps, { kind: "wiki", id });
        return id;
      };

      await savePage({ slug: "page-alpha", title: "Guide Alpha", body: "Shared term: zephyr deployment." });
      await savePage({ slug: "page-beta", title: "Guide Beta", body: "Shared term: zephyr deployment." });
      // One readable edge so the viewer's graph is non-empty even before restricted links are added.
      await savePage({
        slug: "page-note",
        title: "Reference Note",
        body: "See [[Guide Alpha]] for background.",
      });

      const searchScores = async (who: Person, q = "zephyr") => {
        const res = await who.browser.fetch(`${W(workspaceId)}/search?q=${q}`);
        expect(res.status).toBe(200);
        const data = (await body(res)) as { hits: { sourceId: string; score: number }[] };
        return new Map(data.hits.map((h) => [h.sourceId, h.score]));
      };

      const caioBefore = await searchScores(caio);
      const caioBetaBefore = caioBefore.get("page-beta");
      const caioAlphaBefore = caioBefore.get("page-alpha");
      expect(caioAlphaBefore).toBeDefined();
      expect(caioBetaBefore).toBeDefined();
      expect(caioAlphaBefore as number).toBeGreaterThan(caioBetaBefore as number);

      // Add 6 restricted pages (readable ONLY by Ana) that all link to Guide Beta.
      for (let i = 0; i < 6; i++) {
        await savePage({
          slug: `secret-ref-${i}`,
          title: `Secret Ref ${i}`,
          body: `Restricted pointer to [[Guide Beta]].`,
          access: { kind: "private", principals: [`user:${ana.user.id}`] },
        });
      }

      // Caio cannot read any secret-ref-* page: BOTH page-alpha and page-beta scores MUST have ZERO delta!
      const caioAfter = await searchScores(caio);
      expect(caioAfter.get("page-beta")).toBe(caioBetaBefore);
      expect(caioAfter.get("page-alpha")).toBe(caioAlphaBefore);

      // Ana CAN read all 6 secret-ref-* pages: Guide Beta now outranks Guide Alpha for Ana!
      const anaAfter = await searchScores(ana);
      expect(anaAfter.get("page-beta") as number).toBeGreaterThan(anaAfter.get("page-alpha") as number);

      // Bounded SQL loading in viewerWikiEdges respects maxEdges while excluding restricted sources/targets.
      const caioEdges = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id }, 2);
      expect(caioEdges).toHaveLength(1);
      const anaBounded = await viewerWikiEdges(server.deps.db, { workspaceId, userId: ana.user.id }, 2);
      expect(anaBounded).toHaveLength(2);

      // S4: unreadable target links ahead in source_id order MUST NOT consume scan budget and hide eligible edges.
      const secretTargetId = await savePage({
        slug: "aaa-secret-target",
        title: "AAA Secret Target",
        body: "Restricted destination.",
        access: { kind: "private", principals: [`user:${ana.user.id}`] },
      });
      const zHubId = await savePage({ slug: "zzz-hub", title: "ZZZ Hub", body: "Readable hub." });
      const zNoteId = await savePage({
        id: "kp_zzzz_note",
        slug: "zzz-note",
        title: "ZZZ Note",
        body: "Links to [[ZZZ Hub]].",
      });
      const aSourceId = await savePage({
        id: "kp_0000_source",
        slug: "aaa-source",
        title: "AAA Source",
        body: "Readable source.",
      });
      expect(aSourceId < zNoteId).toBe(true);
      // Insert 120 links from a readable source (explicitly ordered before zNoteId) to the unreadable target.
      await server.deps.db.insert(schema.pageLinks).values(
        Array.from({ length: 120 }, (_, ordinal) => ({
          sourceId: aSourceId,
          ordinal: ordinal + 10,
          workspaceId,
          targetId: secretTargetId,
          targetText: "AAA Secret Target",
          targetSlug: "aaa-secret-target",
        })),
      );
      const caioFiltered = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id }, 10);
      expect(caioFiltered).toContainEqual({ from: zNoteId, to: zHubId });
      expect(caioFiltered.some((e) => e.to === secretTargetId)).toBe(false);

      // Shadow re-resolution: soft-deleted readable target never hijacks edge, and duplicate shadow links
      // never consume unique maxEdges slots before deduplication.
      const deletedTargetId = await savePage({
        slug: "shadow-deleted",
        title: "Shadow Shared",
        body: "Deleted page with readable ACL.",
        deletedAt: new Date("2026-01-01T00:00:00Z"),
      });
      const liveShadowCId = await savePage({
        slug: "shadow-live-c",
        title: "Shadow Shared",
        body: "Live readable replacement C.",
      });
      const liveShadowDId = await savePage({
        slug: "shadow-live-d",
        title: "Shadow Unique D",
        body: "Live readable target D.",
      });
      await server.deps.db.insert(schema.pageLinks).values([
        ...Array.from({ length: 70 }, (_, i) => ({
          sourceId: aSourceId,
          ordinal: 200 + i,
          workspaceId,
          targetId: deletedTargetId,
          targetText: "Shadow Shared",
          targetSlug: "shadow-shared",
        })),
        {
          sourceId: aSourceId,
          ordinal: 270,
          workspaceId,
          targetId: secretTargetId,
          targetText: "Shadow Unique D",
          targetSlug: "shadow-unique-d",
        },
      ]);
      // Caio has 2 direct edges (page-note -> page-alpha, zNote -> zHub) + 2 unique shadow edges (aSource -> C, D).
      const caioShadow = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id }, 4);
      expect(caioShadow).toContainEqual({ from: aSourceId, to: liveShadowCId });
      expect(caioShadow).toContainEqual({ from: aSourceId, to: liveShadowDId });
      expect(caioShadow.some((e) => e.to === deletedTargetId)).toBe(false);

      // S11: shadow SQL pre-filter strips `.md` and matches folder-qualified titles/aliases.
      const anaOnly = { kind: "private" as const, principals: [`user:${ana.user.id}`] };
      const secDep = await savePage({ slug: "sec-dep", title: "Ops/Deploy", body: "x", access: anaOnly });
      const secRel = await savePage({ slug: "sec-rel", title: "Ops/Release", body: "x", access: anaOnly });
      const opsDep = await savePage({ slug: "ops-dep", folder: "Ops", title: "Deploy", body: "cobalts11" });
      const opsRel = await savePage({
        slug: "ops-rel",
        folder: "Ops",
        title: "Log",
        aliases: ["Release"],
        body: "cobalts11",
      });
      await savePage({ slug: "ops-base", title: "Base", body: "cobalts11" });
      const opsSrc = await savePage({
        slug: "ops-src",
        title: "Idx",
        body: "[[Ops/Deploy.md]] [[Ops/Release.md]]",
      });
      const caioOps = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id });
      expect(caioOps).toContainEqual({ from: opsSrc, to: opsDep });
      expect(caioOps).toContainEqual({ from: opsSrc, to: opsRel });
      expect(caioOps.some((e) => e.to === secDep || e.to === secRel)).toBe(false);
      const s11 = await searchScores(caio, "cobalts11");
      expect(s11.get("ops-dep") as number).toBeGreaterThan(s11.get("ops-base") as number);
      expect(s11.get("ops-rel") as number).toBeGreaterThan(s11.get("ops-base") as number);

      // S11 whitespace: non-ASCII/tab JS trim whitespace before `.md`/`.MD` on folder title and nested folder alias.
      const secWsDep = await savePage({ slug: "sec-ws-dep", title: "Ops/Run", body: "x", access: anaOnly });
      const secWsRel = await savePage({
        slug: "sec-ws-rel",
        title: "Ops/Sub/Ship",
        body: "x",
        access: anaOnly,
      });
      const wsDep = await savePage({ slug: "ops-ws-dep", folder: "Ops", title: "Run", body: "cobalts11ws" });
      const wsRel = await savePage({
        slug: "ops-ws-rel",
        folder: "Ops/Sub",
        title: "Notes",
        aliases: ["Ship"],
        body: "cobalts11ws",
      });
      await savePage({ slug: "ops-ws-base", title: "BaseWs", body: "cobalts11ws" });
      const wsSrc = await savePage({
        slug: "ops-ws-src",
        title: "WsIdx",
        body: "[[Ops/Run\t.md]] [[Ops/Sub/Ship\u00a0.MD]]",
      });
      const caioWs = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id });
      expect(caioWs).toContainEqual({ from: wsSrc, to: wsDep });
      expect(caioWs).toContainEqual({ from: wsSrc, to: wsRel });
      expect(caioWs.some((e) => e.to === secWsDep || e.to === secWsRel)).toBe(false);
      const s11Ws = await searchScores(caio, "cobalts11ws");
      expect(s11Ws.get("ops-ws-dep") as number).toBeGreaterThan(s11Ws.get("ops-ws-base") as number);
      expect(s11Ws.get("ops-ws-rel") as number).toBeGreaterThan(s11Ws.get("ops-ws-base") as number);

      // S7: live wiki reindexing uses balanced fence-aware chunking and heading breadcrumbs on continuations.
      const longWikiBody = [
        "# Deploy Guide",
        "",
        "First section paragraph explaining rollout steps across clusters. ".repeat(30),
        "",
        "Second section paragraph detailing canary rollback verification. ".repeat(30),
        "",
        "```ts",
        ...Array.from({ length: 120 }, (_, i) => `export function step${i}() { return ${i} * 2; }`),
        "```",
      ].join("\n");
      const wikiCodeId = await savePage({ slug: "deploy-runbook", title: "Runbook", body: longWikiBody });
      const wikiRows = await server.deps.db
        .select({ ordinal: schema.searchChunks.ordinal, text: schema.searchChunks.text })
        .from(schema.searchChunks)
        .where(eq(schema.searchChunks.sourceId, wikiCodeId));
      expect(wikiRows.length).toBeGreaterThanOrEqual(4);
      const codeChunks = wikiRows.filter((r) => r.text.includes("```"));
      expect(codeChunks.length).toBeGreaterThanOrEqual(2);
      for (const c of codeChunks) {
        expect((c.text.match(/^```/gm) ?? []).length).toBe(2);
      }
      const continuation = wikiRows.find((r) => r.ordinal > 0 && r.text.includes("canary rollback"));
      expect(continuation).toBeDefined();
      expect(titleHeadingBoost("deploy guide", "Runbook", continuation?.text ?? "")).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("local reranker reorders /search hits and is bypassed in /search/palette typing mode", async () => {
    const reranker = startMockLocalRerankServer("preferred-signal");
    const server = await startTestServer({
      env: { LOCAL_RERANK_URL: reranker.url, LOCAL_RERANK_MODEL: "mock-rerank" },
      fetchExternal: fetch,
    });
    try {
      const ana = await signedIn(server, "Ana", "ana@rerank.test");
      const { workspaceId, general } = await seedWorkspace(server, ana, "Rerank");
      const putMsg = async (text: string) => {
        const id = newId("msg");
        await server.deps.db.insert(schema.messages).values({
          id,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: text,
          meta: {},
        });
        await reindex(server.deps, { kind: "message", id });
        return id;
      };
      const firstId = await putMsg("quasar launch checklist quasar quasar");
      const secondId = await putMsg("quasar checklist with preferred-signal details");

      const callsBefore = reranker.calls();
      const searchRes = await ana.browser.fetch(`${W(workspaceId)}/search?q=quasar`);
      expect(searchRes.status).toBe(200);
      const searchData = (await body(searchRes)) as { hits: { sourceId: string }[] };
      expect(reranker.calls()).toBe(callsBefore + 1);
      expect(searchData.hits[0]?.sourceId).toBe(secondId);
      expect(searchData.hits[1]?.sourceId).toBe(firstId);

      // Palette uses mode: "typing" and MUST NOT call the reranker.
      const callsAfterSearch = reranker.calls();
      const paletteRes = await ana.browser.fetch(`${W(workspaceId)}/search/palette?q=quasar`);
      expect(paletteRes.status).toBe(200);
      expect(reranker.calls()).toBe(callsAfterSearch);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("an unavailable or failing local reranker degrades gracefully and keeps /search results", async () => {
    const brokenRerank = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("upstream down", { status: 503 });
      },
    });
    serversToClose.push(brokenRerank);
    const server = await startTestServer({
      env: { LOCAL_RERANK_URL: `http://127.0.0.1:${brokenRerank.port}` },
      fetchExternal: fetch,
    });
    try {
      const ana = await signedIn(server, "Ana", "ana@broken-rerank.test");
      const { workspaceId, general } = await seedWorkspace(server, ana, "BrokenRerank");
      for (const bodyText of ["nebula first checklist", "nebula second checklist"]) {
        const id = newId("msg");
        await server.deps.db.insert(schema.messages).values({
          id,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: bodyText,
          meta: {},
        });
        await reindex(server.deps, { kind: "message", id });
      }
      const res = await ana.browser.fetch(`${W(workspaceId)}/search?q=nebula`);
      expect(res.status).toBe(200);
      const data = (await body(res)) as { hits: { sourceId: string }[] };
      expect(data.hits).toHaveLength(2);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("backfillSearch skips deleted/empty messages in steady state, removes stale deleted/retracted chunks, and batches cold recovery", async () => {
    const server = await startTestServer({ fileServicesMs: 600_000 });
    try {
      const ana = await signedIn(server, "Ana", "ana@backfill-loop.test");
      const { workspaceId, general } = await seedWorkspace(server, ana, "BackfillLoop");

      // 1. Deleted and whitespace-only empty messages (never indexed).
      await server.deps.db.insert(schema.messages).values([
        ...Array.from({ length: 20 }, () => ({
          id: newId("msg"),
          workspaceId,
          channelId: general,
          authorKind: "person" as const,
          authorId: ana.user.id,
          body: "",
          meta: {},
          deletedAt: new Date("2026-01-01T00:00:00Z"),
          deletedBy: ana.user.id,
        })),
        ...Array.from({ length: 10 }, () => ({
          id: newId("msg"),
          workspaceId,
          channelId: general,
          authorKind: "person" as const,
          authorId: ana.user.id,
          body: "  \t\n ",
          meta: { files: [{ title: "   " }] },
        })),
      ]);

      // 2. Previously indexed messages that later become deleted or retracted with stale search_chunks left behind.
      const staleDeletedId = newId("msg");
      const staleRetractedId = newId("msg");
      await server.deps.db.insert(schema.messages).values([
        {
          id: staleDeletedId,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: "phantom_deleted_token_alpha",
          meta: {},
        },
        {
          id: staleRetractedId,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: "phantom_retracted_token_beta",
          meta: {},
        },
      ]);
      await reindex(server.deps, { kind: "message", id: staleDeletedId });
      await reindex(server.deps, { kind: "message", id: staleRetractedId });
      // Mark them deleted / retracted directly in DB without calling unindex.
      await server.deps.db
        .update(schema.messages)
        .set({ body: "", deletedAt: new Date("2026-02-01T00:00:00Z"), deletedBy: ana.user.id })
        .where(eq(schema.messages.id, staleDeletedId));
      await server.deps.db
        .update(schema.messages)
        .set({ meta: { retracted: { by: "admin", at: "2026-02-01T00:00:00Z" } } })
        .where(eq(schema.messages.id, staleRetractedId));

      // 3. Unindexed live messages (including a file-only message) and unindexed db_rows for cold backfill.
      const fileOnlyId = newId("msg");
      const liveIds = Array.from({ length: 5 }, () => newId("msg"));
      await server.deps.db.insert(schema.messages).values([
        {
          id: fileOnlyId,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: "",
          meta: { files: [{ title: "Quarterly_Budget_Attachment.pdf" }] },
        },
        ...liveIds.map((id, i) => ({
          id,
          workspaceId,
          channelId: general,
          authorKind: "person" as const,
          authorId: ana.user.id,
          body: `cold_backfill_marker_${i}`,
          meta: {},
        })),
      ]);

      const dbId = newId("db");
      const tableId = newId("tbl");
      await server.deps.db.insert(schema.dbDatabases).values({
        id: dbId,
        workspaceId,
        title: "BackfillBase",
        createdBy: { type: "person", id: ana.user.id },
      });
      await server.deps.db.insert(schema.dbTables).values({
        id: tableId,
        workspaceId,
        databaseId: dbId,
        name: "Items",
        defs: [{ id: "c1", name: "Title", type: "text" }],
        titlePropId: "c1",
      });
      const rowLabels = ["albatrossrow", "bisonrow", "coyoterow", "dolphinrow"];
      const rowIds = Array.from({ length: 4 }, () => newId("row"));
      await server.deps.db.insert(schema.dbRows).values(
        rowIds.map((id, i) => ({
          id,
          tableId,
          workspaceId,
          position: String(i).padStart(4, "0"),
          props: { c1: rowLabels[i]! },
          createdBy: { type: "person" as const, id: ana.user.id },
          editedBy: { type: "person" as const, id: ana.user.id },
        })),
      );

      // First pass indexes the 6 live messages + 4 base rows and cleans the 2 stale deleted/retracted messages.
      const firstCount = await backfillSearch(server.deps);
      expect(firstCount).toBe(12);

      // Steady-state second tick must do zero work (no infinite loop on the 20 deleted + 10 empty messages).
      expect(await backfillSearch(server.deps)).toBe(0);

      const viewer = { workspaceId, userId: ana.user.id };
      expect(await server.deps.search.search(viewer, "phantom_deleted_token_alpha")).toEqual([]);
      expect(await server.deps.search.search(viewer, "phantom_retracted_token_beta")).toEqual([]);
      expect(
        (await server.deps.search.search(viewer, "Quarterly_Budget_Attachment")).map((h) => h.source.id),
      ).toEqual([fileOnlyId]);
      expect(
        (await server.deps.search.search(viewer, "cold_backfill_marker_4")).map((h) => h.source.id),
      ).toEqual([liveIds[4]!]);
      expect((await server.deps.search.search(viewer, "dolphinrow")).map((h) => h.source.id)).toEqual([
        rowIds[3]!,
      ]);

      // reindexRows deduplicates and handles opposing orderings cleanly.
      await reindexRows(server.deps, [rowIds[0]!, rowIds[1]!, rowIds[0]!]);
      await reindexRows(server.deps, [rowIds[1]!, rowIds[0]!]);
      expect((await server.deps.search.search(viewer, "albatrossrow")).map((h) => h.source.id)).toEqual([
        rowIds[0]!,
      ]);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("createPages indexing re-reads live ACLs/trash state (FOR SHARE) instead of overwriting with stale post-commit data", async () => {
    const server = await startTestServer({ fileServicesMs: 600_000 });
    try {
      const ana = await signedIn(server, "Ana", "ana@fresh-acl.test");
      const { workspaceId } = await seedWorkspace(server, ana, "FreshACL");
      const caio = await memberOf(server, workspaceId, "Caio", "caio@fresh-acl.test");

      // Intercept the boundary right after createPages' write transaction commits and before reindexMany runs:
      // simulate a concurrent edit restricting page 0 to Ana-only and trashing page 1.
      const origTx = server.deps.db.transaction.bind(server.deps.db);
      let txCount = 0;
      let restrictedId = "";
      let trashedId = "";
      server.deps.db.transaction = (async (...args: Parameters<typeof origTx>) => {
        const current = ++txCount;
        const result = await origTx(...args);
        if (current === 1 && Array.isArray(result) && result.length === 3) {
          restrictedId = (result[0] as { id: string }).id;
          trashedId = (result[1] as { id: string }).id;
          await server.deps.db
            .update(schema.knowledgePages)
            .set({ access: { kind: "private", principals: [`user:${ana.user.id}`] } })
            .where(eq(schema.knowledgePages.id, restrictedId));
          await server.deps.db
            .update(schema.knowledgePages)
            .set({ deletedAt: new Date("2026-03-01T00:00:00Z") })
            .where(eq(schema.knowledgePages.id, trashedId));
        }
        return result;
      }) as typeof server.deps.db.transaction;

      let pages: Awaited<ReturnType<typeof createPages>>;
      try {
        pages = await createPages(server.deps, workspaceId, { type: "person", id: ana.user.id }, [
          {
            workspaceId,
            title: "Becomes Private",
            body: "acl_race_token_private",
            author: { type: "person", id: ana.user.id },
          },
          {
            workspaceId,
            title: "Becomes Trashed",
            body: "acl_race_token_trashed",
            author: { type: "person", id: ana.user.id },
          },
          {
            workspaceId,
            title: "Stays Public",
            body: "acl_race_token_public",
            author: { type: "person", id: ana.user.id },
          },
        ]);
      } finally {
        server.deps.db.transaction = origTx;
      }

      const anaViewer = { workspaceId, userId: ana.user.id };
      const caioViewer = { workspaceId, userId: caio.user.id };

      // Page 0 was restricted before indexing: Ana finds it, Caio MUST NOT (no stale workspace ACL restored).
      expect(
        (await server.deps.search.search(anaViewer, "acl_race_token_private")).map((h) => h.source.id),
      ).toEqual([restrictedId]);
      expect(await server.deps.search.search(caioViewer, "acl_race_token_private")).toEqual([]);

      // Page 1 was trashed before indexing: neither viewer finds it.
      expect(await server.deps.search.search(anaViewer, "acl_race_token_trashed")).toEqual([]);

      // Page 2 stayed open: both viewers find it.
      expect(
        (await server.deps.search.search(caioViewer, "acl_race_token_public")).map((h) => h.source.id),
      ).toEqual([pages[2]!.id]);
    } finally {
      await server.stop();
    }
  }, 30_000);

  test("viewerWikiEdges hash semi join preserves exact parity on direct links, shadow links, self-link exclusion, and private hiding", async () => {
    const server = await startTestServer({ fileServicesMs: 600_000 });
    try {
      const ana = await signedIn(server, "Ana", "ana@edges-parity.test");
      const { workspaceId } = await seedWorkspace(server, ana, "EdgesParity");
      const caio = await memberOf(server, workspaceId, "Caio", "caio@edges-parity.test");

      const anaOnly = { kind: "private" as const, principals: [`user:${ana.user.id}`] };
      const addPage = async (opts: {
        slug: string;
        title: string;
        folder?: string;
        aliases?: string[];
        access?: typeof anaOnly | null;
      }) => {
        const id = newId("kp");
        await server.deps.db.insert(schema.knowledgePages).values({
          id,
          workspaceId,
          slug: opts.slug,
          title: opts.title,
          folder: opts.folder ?? "",
          aliases: opts.aliases ?? [],
          body: "content",
          access: opts.access ?? null,
          updatedBy: { type: "person", id: ana.user.id },
        });
        return id;
      };

      const pubDirect = await addPage({ slug: "direct-target", title: "Direct Target" });
      const privUnmatched = await addPage({ slug: "priv-only", title: "Private Only", access: anaOnly });
      const privSelfNamed = await addPage({ slug: "self-name-priv", title: "Self Name", access: anaOnly });
      const selfSource = await addPage({ slug: "self-name", title: "Self Name" });
      const privShared = await addPage({ slug: "shared-priv", title: "Shared Title", access: anaOnly });
      const sharedSource = await addPage({ slug: "shared-src", title: "Shared Title" });
      const sharedPeer = await addPage({ slug: "shared-peer", title: "Shared Title" });
      const privAlias = await addPage({ slug: "alias-priv", title: "Ops/Runbook", access: anaOnly });
      const aliasTarget = await addPage({
        slug: "ops-guide",
        folder: "Ops",
        title: "Guide",
        aliases: ["Runbook"],
      });

      await server.deps.db.insert(schema.pageLinks).values([
        // Direct readable edge
        {
          sourceId: selfSource,
          ordinal: 1,
          workspaceId,
          targetId: pubDirect,
          targetText: "Direct Target",
          targetSlug: "direct-target",
        },
        // Link to private page with no readable shadow -> hidden for Caio, visible for Ana
        {
          sourceId: selfSource,
          ordinal: 2,
          workspaceId,
          targetId: privUnmatched,
          targetText: "Private Only",
          targetSlug: "priv-only",
        },
        // Link from selfSource to private page sharing ONLY selfSource's own name -> must NOT create a self-edge
        {
          sourceId: selfSource,
          ordinal: 3,
          workspaceId,
          targetId: privSelfNamed,
          targetText: "Self Name",
          targetSlug: "self-name",
        },
        // Link from sharedSource to private page whose name matches BOTH sharedSource and sharedPeer -> resolves to sharedPeer
        {
          sourceId: sharedSource,
          ordinal: 1,
          workspaceId,
          targetId: privShared,
          targetText: "Shared Title",
          targetSlug: "shared-title",
        },
        // Link to private page matching folder-qualified alias with `.md` suffix -> resolves to aliasTarget
        {
          sourceId: selfSource,
          ordinal: 4,
          workspaceId,
          targetId: privAlias,
          targetText: "Ops/Runbook.md",
          targetSlug: "ops-runbook",
        },
      ]);

      const caioEdges = await viewerWikiEdges(server.deps.db, { workspaceId, userId: caio.user.id });
      const anaEdges = await viewerWikiEdges(server.deps.db, { workspaceId, userId: ana.user.id });

      expect(caioEdges).toContainEqual({ from: selfSource, to: pubDirect });
      expect(caioEdges).toContainEqual({ from: sharedSource, to: sharedPeer });
      expect(caioEdges).toContainEqual({ from: selfSource, to: aliasTarget });
      // No self-edges and zero private target IDs leaked to Caio.
      expect(caioEdges.some((e) => e.from === e.to)).toBe(false);
      for (const secretId of [privUnmatched, privSelfNamed, privShared, privAlias]) {
        expect(caioEdges.some((e) => e.from === secretId || e.to === secretId)).toBe(false);
      }
      expect(caioEdges).toHaveLength(3);

      // Ana reads every private page directly, so her links point to the private targets directly.
      expect(anaEdges).toContainEqual({ from: selfSource, to: pubDirect });
      expect(anaEdges).toContainEqual({ from: selfSource, to: privUnmatched });
      expect(anaEdges).toContainEqual({ from: selfSource, to: privSelfNamed });
      expect(anaEdges).toContainEqual({ from: sharedSource, to: privShared });
      expect(anaEdges).toContainEqual({ from: selfSource, to: privAlias });
      expect(anaEdges).toHaveLength(5);
    } finally {
      await server.stop();
    }
  }, 30_000);
});

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("local private search on real Postgres + pgvector"), () => {
  test("end-to-end Voyage -> local -> Voyage switch, existing chat backfill, private/DM vector privacy, and 0-USD ledger", async () => {
    const dbUrl = await testDatabaseUrl("local_search");
    const localEmb = startMockLocalEmbedServer({ dims: 384 });
    const localRr = startMockLocalRerankServer("canary-boost");

    const voyageCalls: string[][] = [];
    const voyageFake = fakeEmbedder({ model: "voyage-4" });
    const voyageFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === "https://api.voyageai.com/v1/embeddings") {
        const payload = JSON.parse(String(init?.body)) as { input: string[] };
        voyageCalls.push([...payload.input]);
        const { vectors, tokens } = await voyageFake.embed(payload.input, "document");
        return Response.json({
          data: vectors.map((embedding, index) => ({ index, embedding })),
          usage: { total_tokens: tokens },
        });
      }
      return fetch(url, init);
    }) as typeof fetch;

    // 1. Boot in Voyage cloud mode.
    const s1 = await startTestServer({
      env: { DATABASE_URL: dbUrl, SEARCH_EMBEDDER: "voyage", VOYAGE_API_KEY: "v-test-key" },
      fetchExternal: voyageFetch,
      fileServicesMs: 600_000,
    });
    let workspaceId = "";
    let generalId = "";
    let privateChannelId = "";
    let dmChannelId = "";
    let anaEmail = "";
    let anaUserId = "";
    let caioEmail = "";
    let pubMsgId = "";
    let privMsgId = "";
    let dmMsgId = "";
    let unindexedHistoryMsgId = "";
    try {
      anaEmail = "ana@local-pg.test";
      caioEmail = "caio@local-pg.test";
      const ana = await signedIn(s1, "Ana", anaEmail);
      anaUserId = ana.user.id;
      const ws = await seedWorkspace(s1, ana, "PrivateSearch");
      workspaceId = ws.workspaceId;
      generalId = ws.general;
      const beto = await memberOf(s1, workspaceId, "Beto", "beto@local-pg.test");
      await memberOf(s1, workspaceId, "Caio", caioEmail);
      privateChannelId = await seedChannel(s1, workspaceId, {
        name: "exec-private",
        visibility: "private",
        members: [ana, beto],
      });
      dmChannelId = await seedDm(s1, workspaceId, ana, beto);

      const insertMsg = async (channelId: string, text: string, doReindex: boolean) => {
        const id = newId("msg");
        await s1.deps.db.insert(schema.messages).values({
          id,
          workspaceId,
          channelId,
          authorKind: "person",
          authorId: ana.user.id,
          body: text,
          meta: {},
        });
        if (doReindex) await reindex(s1.deps, { kind: "message", id });
        return id;
      };

      pubMsgId = await insertMsg(generalId, "publico observabilidade aberta", true);
      privMsgId = await insertMsg(privateChannelId, "executivo observabilidade sigilosa canary-boost", true);
      dmMsgId = await insertMsg(dmChannelId, "direta observabilidade privada", true);
      // Historical chat message never indexed in search_chunks yet:
      unindexedHistoryMsgId = await insertMsg(
        privateChannelId,
        "historico antigo observabilidade fechada",
        false,
      );

      expect(await searchTick(s1.deps)).toBe(1);
      // Voyage MUST have received ONLY the public message, never private/DM!
      expect(voyageCalls.flat().some((t) => t.includes("sigilosa") || t.includes("privada"))).toBe(false);
      expect(voyageCalls.flat().some((t) => t.includes("aberta"))).toBe(true);
    } finally {
      await s1.stop();
    }

    // 2. Restart on the SAME Postgres database in local loopback mode (384-dim projected to 1024 + local reranker).
    const s2 = await startTestServer({
      env: {
        DATABASE_URL: dbUrl,
        SEARCH_EMBEDDER: "local",
        LOCAL_EMBEDDING_URL: localEmb.url,
        LOCAL_EMBEDDING_MODEL: "local-nomic-384",
        LOCAL_RERANK_URL: localRr.url,
        LOCAL_RERANK_MODEL: "local-rerank-v1",
      },
      fetchExternal: fetch,
      fileServicesMs: 600_000,
    });
    try {
      // Boot ran backfillSearch: existing unindexed chat history was indexed AND all chunks reconciled!
      const embedded = await searchTick(s2.deps);
      expect(embedded).toBe(4);

      const rows = (await s2.deps.db.execute(
        sql`select source_id, embed_state, embedding_model from search_chunks where source_kind = 'message' order by source_id`,
      )) as unknown as { source_id: string; embed_state: string; embedding_model: string | null }[];
      const byId = new Map(rows.map((r) => [r.source_id, r]));
      for (const id of [pubMsgId, privMsgId, dmMsgId, unindexedHistoryMsgId]) {
        expect(byId.get(id)).toEqual({
          source_id: id,
          embed_state: "done",
          embedding_model: "local:local-nomic-384",
        });
      }

      // Usage ledger recorded local embedding with costUsd = 0 (no missing-price crash).
      const ledgerLines = await s2.deps.db
        .select()
        .from(schema.usageLines)
        .where(eq(schema.usageLines.workspaceId, workspaceId));
      const localLine = ledgerLines.find((l) => l.model === "local-nomic-384");
      expect(localLine).toBeDefined();
      expect(Number(localLine?.costMicros)).toBe(0);
      expect(localLine?.keySource).toBe("plan");

      // Local semantic search finds private, DM and backfilled historical chat for Ana, and hides them from Caio.
      const anaBrowser = new Browser(s2.url);
      expect((await anaBrowser.signIn(anaEmail)).ok).toBe(true);
      const caioBrowser = new Browser(s2.url);
      expect((await caioBrowser.signIn(caioEmail)).ok).toBe(true);
      // Misspelled/non-lexical query hits via pgvector local embeddings; reranker boosts canary-boost to #1!
      const anaHits = (
        await body(await anaBrowser.fetch(`${W(workspaceId)}/search?q=observabilidad%20sigilos`))
      ).hits as { sourceId: string }[];
      expect(anaHits.map((h) => h.sourceId)).toContain(privMsgId);
      expect(anaHits.map((h) => h.sourceId)).toContain(dmMsgId);
      expect(anaHits.map((h) => h.sourceId)).toContain(unindexedHistoryMsgId);
      expect(anaHits[0]?.sourceId).toBe(privMsgId);

      const caioHits = (
        await body(await caioBrowser.fetch(`${W(workspaceId)}/search?q=observabilidad%20sigilos`))
      ).hits as { sourceId: string }[];
      expect(caioHits.map((h) => h.sourceId)).toEqual([pubMsgId]);

      // Queue one more private message while in local mode, WITHOUT embedding it before shutting down!
      const pendingPrivateId = newId("msg");
      await s2.deps.db.insert(schema.messages).values({
        id: pendingPrivateId,
        workspaceId,
        channelId: dmChannelId,
        authorKind: "person",
        authorId: anaUserId,
        body: "TOP_SECRET_PENDING_DM_NEVER_TO_VOYAGE",
        meta: {},
      });
      await reindex(s2.deps, { kind: "message", id: pendingPrivateId });
      const [pendingRow] = (await s2.deps.db.execute(
        sql`select embed_state from search_chunks where source_id = ${pendingPrivateId}`,
      )) as unknown as { embed_state: string }[];
      expect(pendingRow?.embed_state).toBe("pending");
    } finally {
      await s2.stop();
    }

    // 3. Switch BACK to Voyage cloud mode: private/DM chunks MUST NEVER be sent to Voyage!
    voyageCalls.length = 0;
    const s3 = await startTestServer({
      env: { DATABASE_URL: dbUrl, SEARCH_EMBEDDER: "voyage", VOYAGE_API_KEY: "v-test-key" },
      fetchExternal: voyageFetch,
      fileServicesMs: 600_000,
    });
    try {
      // Also force one private chunk back to 'pending' to directly exercise dequeue privacy rejection.
      await s3.deps.db.execute(
        sql`update search_chunks set embed_state = 'pending' where source_id = ${dmMsgId}`,
      );
      expect(await searchTick(s3.deps)).toBe(1);
      const sentToVoyage = voyageCalls.flat();
      expect(sentToVoyage).toHaveLength(1);
      expect(sentToVoyage[0]).toContain("publico observabilidade aberta");
      for (const secret of ["TOP_SECRET_PENDING_DM_NEVER_TO_VOYAGE", "sigilosa", "privada", "fechada"]) {
        expect(sentToVoyage.some((t) => t.includes(secret))).toBe(false);
      }

      // Backfill + reconcile leaves all private/DM rows at embed_state = 'none' with null vector/model.
      await backfillSearch(s3.deps);
      const finalRows = (await s3.deps.db.execute(
        sql`select source_id, embed_state, embedding_model, (embedding is not null) as has_vec from search_chunks where source_kind = 'message' order by source_id`,
      )) as unknown as {
        source_id: string;
        embed_state: string;
        embedding_model: string | null;
        has_vec: boolean;
      }[];
      for (const r of finalRows) {
        if (r.source_id === pubMsgId) {
          expect(r).toEqual({
            source_id: pubMsgId,
            embed_state: "done",
            embedding_model: "voyage:voyage-4",
            has_vec: true,
          });
        } else {
          expect(r.embed_state).toBe("none");
          expect(r.embedding_model).toBeNull();
          expect(r.has_vec).toBe(false);
        }
      }
    } finally {
      await s3.stop();
    }
  }, 60_000);

  test("S2 + S5 + S8 on real Postgres + pgvector: TEI max-32 batching, 503 query fallback, and atomic SQL cloud visibility guard", async () => {
    const dbUrl = await testDatabaseUrl("local_s2_s5_s8");
    const teiBatchSizes: number[] = [];
    let failEmbed503 = false;
    const teiFake = fakeEmbedder();
    const strictTei = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (failEmbed503) return new Response("service unavailable", { status: 503 });
        const path = new URL(req.url).pathname;
        if (path === "/v1/embeddings") {
          const payload = (await req.json()) as { input: string[] };
          teiBatchSizes.push(payload.input.length);
          if (payload.input.length > 32) return new Response("too many inputs", { status: 422 });
          const { vectors, tokens } = await teiFake.embed(payload.input, "document");
          return Response.json({
            data: vectors.map((embedding, index) => ({ index, embedding })),
            usage: { total_tokens: tokens },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    serversToClose.push(strictTei);

    const s1 = await startTestServer({
      env: {
        DATABASE_URL: dbUrl,
        SEARCH_EMBEDDER: "local",
        LOCAL_EMBEDDING_URL: `http://127.0.0.1:${strictTei.port}`,
        LOCAL_EMBEDDING_MODEL: "tei-strict-32",
      },
      fetchExternal: fetch,
      fileServicesMs: 600_000,
    });
    try {
      const ana = await signedIn(s1, "Ana", "ana@s258.test");
      const { workspaceId, general } = await seedWorkspace(s1, ana, "TeiAndFallback");
      // S5: insert 48 messages and run one searchTick (batch=64) -> localEmbedder splits into 32 + 16!
      for (let i = 0; i < 48; i++) {
        const id = newId("msg");
        await s1.deps.db.insert(schema.messages).values({
          id,
          workspaceId,
          channelId: general,
          authorKind: "person",
          authorId: ana.user.id,
          body: `albatross signal batch item ${i}`,
          meta: {},
        });
        await reindex(s1.deps, { kind: "message", id });
      }
      expect(await searchTick(s1.deps)).toBe(48);
      expect(teiBatchSizes).toEqual([32, 16]);

      // S8: when local embedder returns 503, /search still answers HTTP 200 with lexical hits.
      failEmbed503 = true;
      const res = await ana.browser.fetch(`${W(workspaceId)}/search?q=albatross`);
      expect(res.status).toBe(200);
      const data = (await body(res)) as { hits: { sourceId: string }[] };
      expect(data.hits.length).toBeGreaterThan(0);
    } finally {
      await s1.stop();
    }

    // S2: atomic SQL publicChannelSql guard under Voyage when channel flips private mid-flight.
    const voyageUrl = await testDatabaseUrl("local_s2_cloud");
    let flipChannelId = "";
    const voyageFake = fakeEmbedder({ model: "voyage-4" });
    let midFlightDb: Awaited<ReturnType<typeof startTestServer>>["deps"]["db"] | null = null;
    const midFlightVoyageFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === "https://api.voyageai.com/v1/embeddings") {
        const payload = JSON.parse(String(init?.body)) as { input: string[] };
        if (midFlightDb && flipChannelId) {
          await midFlightDb
            .update(schema.channels)
            .set({ visibility: "private" })
            .where(eq(schema.channels.id, flipChannelId));
        }
        const { vectors, tokens } = await voyageFake.embed(payload.input, "document");
        return Response.json({
          data: vectors.map((embedding, index) => ({ index, embedding })),
          usage: { total_tokens: tokens },
        });
      }
      return fetch(url, init);
    }) as typeof fetch;

    const s2 = await startTestServer({
      env: { DATABASE_URL: voyageUrl, SEARCH_EMBEDDER: "voyage", VOYAGE_API_KEY: "v-key" },
      fetchExternal: midFlightVoyageFetch,
      fileServicesMs: 600_000,
    });
    try {
      midFlightDb = s2.deps.db;
      const ana = await signedIn(s2, "Ana", "ana@s2cloud.test");
      const { workspaceId } = await seedWorkspace(s2, ana, "CloudRace");
      const pubCh = await seedChannel(s2, workspaceId, {
        name: "turning-priv",
        visibility: "public",
        members: [ana],
      });
      flipChannelId = pubCh;
      const msgId = newId("msg");
      await s2.deps.db.insert(schema.messages).values({
        id: msgId,
        workspaceId,
        channelId: pubCh,
        authorKind: "person",
        authorId: ana.user.id,
        body: "mid-flight visibility race payload",
        meta: {},
      });
      await reindex(s2.deps, { kind: "message", id: msgId });
      // Channel flips to private mid-flight inside Voyage fetch -> write-back refuses vector and clears to 'none'!
      expect(await searchTick(s2.deps)).toBe(0);
      const [row] = (await s2.deps.db.execute(
        sql`select embed_state, embedding_model, (embedding is not null) as has_vec from search_chunks where source_id = ${msgId}`,
      )) as unknown as { embed_state: string; embedding_model: string | null; has_vec: boolean }[];
      expect(row).toEqual({ embed_state: "none", embedding_model: null, has_vec: false });
    } finally {
      await s2.stop();
    }
  }, 60_000);
});
