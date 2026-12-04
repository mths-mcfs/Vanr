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
import { eq, sql } from "drizzle-orm";
import { loadConfig } from "../src/config";
import { backfillSearch, reindex, searchTick, viewerWikiEdges } from "../src/search-index";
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
        slug: string;
        title: string;
        body: string;
        access?: { kind: "private"; principals: string[] } | null;
      }) => {
        const id = newId("kp");
        await server.deps.db.insert(schema.knowledgePages).values({
          id,
          workspaceId,
          slug: opts.slug,
          title: opts.title,
          body: opts.body,
          access: opts.access ?? null,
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

      const searchScores = async (who: Person) => {
        const res = await who.browser.fetch(`${W(workspaceId)}/search?q=zephyr`);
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
          embedding_model: "local-nomic-384",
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
            embedding_model: "voyage-4",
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
});
