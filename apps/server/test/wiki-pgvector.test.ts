// The official wiki on a real Postgres with pgvector (the CI `postgres` job). The promotion check finds an
// official page that contradicts the draft without a [[link]] and without a single word in common: only the
// search's vector leg (pgvector, HNSW) can bring it, and a lexical-only search proves it doesn't. The embedder
// is a deterministic stand-in behind the local endpoint: words of the same concept land on the same axis, so
// "refunds ... days ... purchase" sits next to "reimbursed ... week ... orders". Pages still waiting for their
// embedding never push out what the search found, and under a cloud embedder (Voyage, the same stand-in) a
// restricted draft is never sent and restricted pages are never waited for. Also on Postgres: owners
// overriding blocked promotions of pages that link each other at the same time (no deadlock), the writer's
// rollback and post-commit callback inside a caller's transaction, concurrent watcher checks firing
// `knowledge.premise_challenged` once, and the external FAQ's stable hash.
import { describe, expect, test } from "bun:test";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { EMBED_DIMS } from "@vanr/engine/embeddings";
import { and, eq, sql } from "drizzle-orm";
import { pageBySlug } from "../src/wiki";
import { checkWikiPromotion } from "../src/wiki-checks";
import { compileExternalFaqPackage, wikiTxWriter } from "../src/wiki-official";
import { checkWatchersForDatabase } from "../src/wiki-watchers";
import { basesApi } from "./bases-api";
import { signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call } from "./route-calls";
import { seedChannel, seedWorkspace } from "./seed";

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

const CONCEPTS: string[][] = [
  ["refund", "refunds", "reimbursed", "reimbursement", "returned", "money", "back"],
  ["days", "deadline", "week", "window", "fortnight"],
  ["purchase", "orders", "bought"],
  ["water", "ficus", "plants", "monday"],
];

/** A unit vector with one axis per concept (other words share a faint axis each, by a hash). */
function conceptVector(text: string): number[] {
  const v = new Array<number>(EMBED_DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    const c = CONCEPTS.findIndex((words) => words.includes(w));
    if (c >= 0) v[c] = (v[c] ?? 0) + 1;
    else {
      let h = 0;
      for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      const at = 16 + (h % (EMBED_DIMS - 16));
      v[at] = (v[at] ?? 0) + 0.05;
    }
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

/** While true, the embedder answers 503 (configured and down). */
let embedderDown = false;
/** The URL of every embedding request, in order. */
const embedCalls: string[] = [];

/** The local embedding endpoint (OpenAI's shape) answered in process; anything else has no network. */
const embeddings: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/embeddings")) throw new Error(`no network in tests: ${url}`);
    embedCalls.push(url);
    if (embedderDown) return new Response("down", { status: 503 });
    const { input: texts } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({
      data: texts.map((t, index) => ({ embedding: conceptVector(t), index })),
      usage: { total_tokens: texts.length },
    });
  },
  { preconnect: () => {} },
) as typeof fetch;

let n = 0;
const email = (who: string) => `${who}${++n}@wiki-pgvector.test`;

/** A server on its own database; `cloud`: Voyage (answered by the same stand-in) instead of the local embedder. */
async function boot(opts: { cloud?: boolean } = {}) {
  const url = await testDatabaseUrl("wikivec");
  const server = await startTestServer({
    env: opts.cloud
      ? { DATABASE_URL: url, SEARCH_EMBEDDER: "voyage", VOYAGE_API_KEY: "test" }
      : {
          DATABASE_URL: url,
          SEARCH_EMBEDDER: "local",
          LOCAL_EMBEDDING_URL: "http://127.0.0.1:9/v1",
          LOCAL_EMBEDDING_MODEL: "concepts",
        },
    fetchExternal: embeddings,
  });
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Vector wiki");
  const W = `/api/v1/workspaces/${workspaceId}/wiki`;
  const make = async (title: string, body: string) =>
    (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
  const official = (slug: string) =>
    server.deps.db
      .update(schema.knowledgePages)
      .set({ docStatus: "official", officialVersion: sql`${schema.knowledgePages.version}` })
      .where(and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.slug, slug)));
  /** Restricts the page to its creator; restricting gives it a new slug, returned. */
  const hide = async (slug: string) => {
    const r = await call(ana, "PUT", `${W}/pages/${slug}/access`, {
      access: { kind: "private", userIds: [], agentIds: [] },
    });
    expect(r.status).toBe(200);
    return r.body.slug as string;
  };
  /** Scopes the page to a channel; scoping gives it a new slug, returned. */
  const inChannel = async (slug: string, channelId: string) => {
    const r = await call(ana, "PUT", `${W}/pages/${slug}/access`, {
      access: { kind: "channel", channelId },
    });
    expect(r.status).toBe(200);
    return r.body.slug as string;
  };
  return { server, ana, workspaceId, general, W, make, official, hide, inChannel };
}

/** The embed states of a page's chunks. */
async function embedStates(
  server: Awaited<ReturnType<typeof boot>>["server"],
  viewer: { workspaceId: string; userId: string },
  slug: string,
) {
  const page = await pageBySlug(server.deps.db, viewer, slug);
  const rows = await server.deps.db
    .select({ state: schema.searchChunks.embedState })
    .from(schema.searchChunks)
    .where(eq(schema.searchChunks.sourceId, page.id));
  return [...new Set(rows.map((r) => r.state))];
}

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("official wiki on Postgres with pgvector"), () => {
  test("the promotion catches an unlinked contradiction only the vector leg finds", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      expect(await server.deps.search.vectorOn()).toBe(true);
      const page = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body, docKind: "policy" })).body.slug as string;
      const neighbor = await page(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during a two fortnight window. [[reply:Conflicting reimbursement periods]]",
      );
      const distractor = await page("Office plants", "Water the ficus every monday.");
      for (const slug of [neighbor, distractor])
        await server.deps.db
          .update(schema.knowledgePages)
          .set({ docStatus: "official", officialVersion: sql`${schema.knowledgePages.version}` })
          .where(
            and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.slug, slug)),
          );
      // 45 drafts with the draft's own words never push the official page out: only official pages are searched.
      for (let i = 0; i < 45; i++)
        await page(`Refund deadline copy ${i}`, "Refunds accepted within 7 days of purchase only.");
      while ((await server.deps.search.embedPending()) > 0);
      const draft = await page("Refund deadline", "Refunds accepted within 7 days of purchase only.");
      const row = await pageBySlug(server.deps.db, { workspaceId, system: true }, draft);
      const viewer = { workspaceId, userId: ana.user.id };

      // Not one word in common: the lexical leg alone doesn't bring the neighbor.
      const lexical = await server.deps.search.search(
        viewer,
        "refund deadline refunds accepted within days purchase only",
        {
          kinds: ["wiki"],
          match: "any",
          lexicalOnly: true,
        },
      );
      const neighborRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, neighbor);
      expect(lexical.map((h) => h.source.id)).not.toContain(neighborRow.id);

      const report = await checkWikiPromotion(server.deps, row, viewer, {
        model: () => server.deps.runtime.providerForWorkspace(workspaceId),
      });
      expect(report.neighbors[0]?.slug).toBe(neighbor);
      expect(report.contradictions).toEqual([
        {
          page: { slug: neighbor, title: "Money-back guarantee", version: 1 },
          summary: "Conflicting reimbursement periods",
        },
      ]);
      expect(report.brokenLinks).toEqual([]);

      // Through the route: blocked, then promoted over it with the exception recorded.
      const blocked = await call(ana, "POST", `${W}/pages/${draft}/promote`, { parentVersion: 1 });
      expect(blocked.body.outcome).toBe("conflicts");
      const forced = await call(ana, "POST", `${W}/pages/${draft}/promote`, {
        parentVersion: 1,
        resolution: "override",
        reason: "Legal shortened the window",
      });
      expect(forced.body).toMatchObject({ outcome: "promoted", exception: true });
      const overridden = await server.deps.db
        .select()
        .from(schema.domainEvents)
        .where(eq(schema.domainEvents.type, "wiki.promotion_overridden"));
      expect(overridden.map((e) => e.subjectId)).toEqual([row.id]);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("owners override blocked promotions of pages that link each other at once: no deadlock, both commit", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const make = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
      const pairs: [string, string][] = [];
      for (let i = 0; i < 4; i++)
        pairs.push([
          await make(`Left ${i}`, `[[Right ${i}]] [[Missing left ${i}]]`),
          await make(`Right ${i}`, `[[Left ${i}]] [[Missing right ${i}]]`),
        ]);
      const override = { parentVersion: 1, resolution: "override", reason: "known" };
      // Promotions of one workspace commit one at a time; one that saw other official pages is told to check
      // again (409 `wiki.official.changed`), and retries.
      const promote = async (slug: string) => {
        for (let i = 0; ; i++) {
          const r = await call(ana, "POST", `${W}/pages/${slug}/promote`, override);
          if (r.body?.error?.code !== "wiki.official.changed" || i === 10) return r;
        }
      };
      const results = await Promise.all(
        pairs.flatMap(([l, r]) => [
          promote(l),
          promote(r),
          // A save of each page's neighbor races the promotion: it may win (409 stale) but never deadlocks.
          call(ana, "PUT", `${W}/pages/${l}`, { body: `[[Right]] edited`, parentVersion: 1 }),
        ]),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s >= 500)).toEqual([]);
      expect(results.filter((r) => r.body?.error?.code === "wiki.busy")).toEqual([]);
      // Every right page (never edited) is official.
      for (const [, r] of pairs)
        expect((await pageBySlug(server.deps.db, { workspaceId, system: true }, r)).docStatus).toBe(
          "official",
        );
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("the writer commits with the caller's own writes, rolls back clean, and runs afterCommit after it", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const writer = wikiTxWriter(server.deps);
      const actor = { type: "person" as const, id: ana.user.id };
      await expect(
        server.deps.db.transaction(async (tx) => {
          await writer.writePage(tx, {
            workspaceId,
            actor,
            pageId: null,
            title: "Decision page",
            body: "narwhal",
          });
          await insertDomainEvent(tx, { workspaceId, type: "process.decision_resolved" });
          throw new Error("resolution failed");
        }),
      ).rejects.toThrow("resolution failed");
      const events = () =>
        server.deps.db
          .select()
          .from(schema.domainEvents)
          .where(eq(schema.domainEvents.workspaceId, workspaceId));
      expect(await events()).toEqual([]);
      expect(
        await server.deps.db
          .select()
          .from(schema.knowledgePages)
          .where(eq(schema.knowledgePages.title, "Decision page")),
      ).toEqual([]);

      const write = await server.deps.db.transaction(async (tx) => {
        const w = await writer.writePage(tx, {
          workspaceId,
          actor,
          pageId: null,
          title: "Decision page",
          body: "narwhal",
        });
        await insertDomainEvent(tx, { workspaceId, type: "process.decision_resolved" });
        return w;
      });
      expect((await events()).map((e) => e.type).sort()).toEqual([
        "process.decision_resolved",
        "wiki.page_updated",
      ]);
      const viewer = { workspaceId, userId: ana.user.id };
      expect(await server.deps.search.search(viewer, "narwhal", { lexicalOnly: true })).toEqual([]);
      await write.afterCommit();
      expect(
        (await server.deps.search.search(viewer, "narwhal", { lexicalOnly: true })).map((h) => h.source.id),
      ).toEqual([write.value.pageId]);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("concurrent watcher checks fire knowledge.premise_challenged once; the FAQ hash is stable", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const api = basesApi(ana.browser);
      const base = await api.create(workspaceId, { title: "Deals" });
      const table = base.tables[0];
      if (!table) throw new Error("no table");
      await api.saveSchema(workspaceId, base.id, table.id, {
        defs: [
          { id: table.titlePropId, name: "Name", type: "text" },
          { id: "p_margin", name: "Margin", type: "number" },
        ],
        parentVersion: table.schemaVersion,
      });
      const deal = await api.createRow(workspaceId, base.id, table.id, { props: { p_margin: 40 } });
      const watcher = await call(ana, "POST", `${W}/watchers`, {
        name: "Margin floor",
        databaseId: base.id,
        query: { agg: "min", prop: "p_margin" },
        assertion: { op: "gte", value: 30 },
      });
      expect(watcher.status).toBe(201);
      await api.updateRow(workspaceId, base.id, deal.id, { props: { p_margin: 5 } });
      const checks = await Promise.all(
        Array.from({ length: 6 }, () => checkWatchersForDatabase(server.deps, workspaceId, base.id)),
      );
      expect(checks.flat().filter((c) => c.fired).length).toBe(1);
      const fired = await server.deps.db
        .select()
        .from(schema.domainEvents)
        .where(eq(schema.domainEvents.type, "knowledge.premise_challenged"));
      expect(fired.map((e) => e.dedupeKey)).toEqual([`knowledge.premise_challenged:${watcher.body.id}:1`]);

      const faq = await call(ana, "POST", `${W}/pages`, {
        title: "Shipping",
        body: "Two days.",
        docKind: "faq_external",
      });
      await call(ana, "POST", `${W}/pages/${faq.body.slug}/promote`, { parentVersion: 1 });
      const [one, two] = await Promise.all([
        compileExternalFaqPackage(server.deps, { workspaceId, sectorId: null }),
        compileExternalFaqPackage(server.deps, { workspaceId, sectorId: null }),
      ]);
      expect(one.text).toBe("## Shipping\n\nTwo days.");
      expect(two.hash).toBe(one.hash);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("two contradictory drafts promoted at once: one commits, the other is told to check again and finds it", async () => {
    const { server, ana, workspaceId } = await boot();
    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const original = deps.testModelFor;
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const make = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
      const a = await make("Returns A", "Returns close after 10 days. `[[reply:A and B disagree]]`");
      const b = await make("Returns B", "Returns close after 20 days.");
      // Both checks finish (no official page yet) before either commits.
      let arrived = 0;
      let release!: () => void;
      const both = new Promise<void>((r) => {
        release = r;
      });
      deps.testModelFor = async (ws) => {
        if (++arrived === 2) release();
        await both;
        return original(ws);
      };
      const [ra, rb] = await Promise.all([
        call(ana, "POST", `${W}/pages/${a}/promote`, { parentVersion: 1 }),
        call(ana, "POST", `${W}/pages/${b}/promote`, { parentVersion: 1 }),
      ]);
      deps.testModelFor = original;
      const outcomes = [ra, rb].map((r) => r.body.outcome ?? r.body.error.code).sort();
      expect(outcomes).toEqual(["promoted", "wiki.official.changed"]);
      const loser = ra.body.outcome === "promoted" ? b : a;
      const again = await call(ana, "POST", `${W}/pages/${loser}/promote`, { parentVersion: 1 });
      expect(again.body.outcome).toBe("conflicts");
      expect(again.body.report.contradictions.length).toBe(1);
    } finally {
      deps.testModelFor = original;
      await server.stop();
    }
  }, 60_000);

  test("an embedder that is down leaves the semantic review incomplete: blocked until an audited override", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const make = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
      const neighbor = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows. `[[reply:Conflicting periods]]`",
      );
      await server.deps.db
        .update(schema.knowledgePages)
        .set({ docStatus: "official", officialVersion: sql`${schema.knowledgePages.version}` })
        .where(
          and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.slug, neighbor)),
        );
      while ((await server.deps.search.embedPending()) > 0);
      const draft = await make("Refund deadline", "Refunds accepted within 7 days of purchase only.");
      const P = `${W}/pages/${draft}/promote`;
      embedderDown = true;
      const blocked = await call(ana, "POST", P, { parentVersion: 1 });
      expect([blocked.body.outcome, blocked.body.report.modelChecked]).toEqual(["conflicts", false]);
      expect(blocked.body.report.uncheckedNeighbors).toBe(1);
      expect((await call(ana, "POST", P, { parentVersion: 1, resolution: "override" })).status).toBe(400);
      const forced = await call(ana, "POST", P, { parentVersion: 1, resolution: "override", reason: "down" });
      expect([forced.body.outcome, forced.body.exception]).toEqual(["promoted", true]);
    } finally {
      embedderDown = false;
      await server.stop();
    }
  }, 60_000);

  test("a retry right after a contradictory page went official compares it before its embedding exists", async () => {
    const { server, ana, workspaceId } = await boot();
    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const original = deps.testModelFor;
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const make = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
      // Not one word in common: only the vector leg, or the comparison of a page not yet embedded, pairs them.
      const a = await make(
        "Refund deadline",
        "Refunds accepted within 7 days of purchase only. `[[reply:Conflicting periods]]`",
      );
      const b = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows.",
      );
      let arrived = 0;
      let release!: () => void;
      const both = new Promise<void>((r) => {
        release = r;
      });
      deps.testModelFor = async (ws) => {
        if (++arrived === 2) release();
        await both;
        return original(ws);
      };
      const [ra, rb] = await Promise.all([
        call(ana, "POST", `${W}/pages/${a}/promote`, { parentVersion: 1 }),
        call(ana, "POST", `${W}/pages/${b}/promote`, { parentVersion: 1 }),
      ]);
      deps.testModelFor = original;
      expect([ra, rb].map((r) => r.body.outcome ?? r.body.error.code).sort()).toEqual([
        "promoted",
        "wiki.official.changed",
      ]);
      const [winner, loser] = ra.body.outcome === "promoted" ? [a, b] : [b, a];
      const won = await pageBySlug(server.deps.db, { workspaceId, system: true }, winner);
      const embedded = await server.deps.db
        .select({ id: schema.searchChunks.id })
        .from(schema.searchChunks)
        .where(and(eq(schema.searchChunks.sourceId, won.id), sql`embedding is not null`));
      expect(embedded).toEqual([]);
      const again = await call(ana, "POST", `${W}/pages/${loser}/promote`, { parentVersion: 1 });
      expect([again.body.outcome, again.body.report.contradictions.length]).toEqual(["conflicts", 1]);
    } finally {
      deps.testModelFor = original;
      await server.stop();
    }
  }, 60_000);

  test("official pages waiting for their embedding never push out the neighbor the search found", async () => {
    const { server, ana, W, make, official } = await boot();
    try {
      const neighbor = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows. `[[reply:Conflicting periods]]`",
      );
      await official(neighbor);
      while ((await server.deps.search.embedPending()) > 0);
      // Five official pages still in the embedding queue: compared after the search's own neighbor.
      for (let i = 0; i < 5; i++)
        await official(await make(`Office plants ${i}`, "Water the ficus every monday."));
      const draft = await make("Refund deadline", "Refunds accepted within 7 days of purchase only.");
      const P = `${W}/pages/${draft}/promote`;
      const blocked = await call(ana, "POST", P, { parentVersion: 1 });
      expect(blocked.body.outcome).toBe("conflicts");
      expect(blocked.body.report.contradictions.map((c: { page: { slug: string } }) => c.page.slug)).toEqual([
        neighbor,
      ]);
      expect([
        blocked.body.report.testModel,
        blocked.body.report.modelChecked,
        blocked.body.report.uncheckedNeighbors,
      ]).toEqual([true, false, 0]);
      // A sixth one past the cap is unsearched: the review is incomplete.
      await official(await make("Office plants 5", "Water the ficus every monday."));
      const again = await call(ana, "POST", P, { parentVersion: 1 });
      expect([again.body.outcome, again.body.report.contradictions.length]).toEqual(["conflicts", 1]);
      expect(again.body.report.modelChecked).toBe(false);
      expect(again.body.report.uncheckedNeighbors).toBeGreaterThanOrEqual(1);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("with a cloud embedder, restricted official pages it never embeds don't block a draft", async () => {
    const { server, ana, workspaceId, W, make, official, hide } = await boot({ cloud: true });
    try {
      for (let i = 0; i < 6; i++) {
        const slug = await hide(await make(`Payroll ${i}`, "Salaries close each fifth business morning."));
        await official(slug);
        expect(await embedStates(server, { workspaceId, userId: ana.user.id }, slug)).toEqual(["none"]);
      }
      const policy = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows.",
      );
      await official(policy);
      while ((await server.deps.search.embedPending()) > 0);
      const unrelated = await make("Office plants", "Water ficus plants every monday.");
      const clean = await call(ana, "POST", `${W}/pages/${unrelated}/promote`, { parentVersion: 1 });
      expect([clean.body.outcome, clean.body.exception]).toEqual(["promoted", false]);
      expect([
        clean.body.report.testModel,
        clean.body.report.modelChecked,
        clean.body.report.uncheckedNeighbors,
      ]).toEqual([true, false, 0]);
      const draft = await make(
        "Refund deadline",
        "Refunds accepted within 7 days of purchase only. `[[reply:Conflicting periods]]`",
      );
      const blocked = await call(ana, "POST", `${W}/pages/${draft}/promote`, { parentVersion: 1 });
      expect(blocked.body.outcome).toBe("conflicts");
      expect(
        blocked.body.report.contradictions.map((c: { page: { slug: string } }) => c.page.slug),
      ).toContain(policy);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("a restricted draft never goes to a cloud embedder: the official pages its words miss stay unsearched", async () => {
    const { server, ana, workspaceId, W, make, official, hide } = await boot({ cloud: true });
    try {
      const viewer = { workspaceId, userId: ana.user.id };
      const draft = await hide(
        await make("Refund deadline", "Refunds accepted within 7 days of purchase only."),
      );
      const check = async () =>
        checkWikiPromotion(server.deps, await pageBySlug(server.deps.db, viewer, draft), viewer, {
          model: () => server.deps.runtime.providerForWorkspace(workspaceId),
        });
      // No other official page: nothing left unsearched.
      embedCalls.length = 0;
      const alone = await check();
      expect([embedCalls.length, alone.testModel, alone.modelChecked, alone.uncheckedNeighbors]).toEqual([
        0,
        true,
        false,
        0,
      ]);
      // An official page without a word in common: only the vector leg, skipped here, could have found it.
      const policy = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows.",
      );
      await official(policy);
      while ((await server.deps.search.embedPending()) > 0);
      embedCalls.length = 0;
      const missed = await check();
      expect([embedCalls.length, missed.modelChecked, missed.uncheckedNeighbors]).toEqual([0, false, 1]);
      const version = (await pageBySlug(server.deps.db, viewer, draft)).version;
      const P = `${W}/pages/${draft}/promote`;
      const blocked = await call(ana, "POST", P, { parentVersion: version });
      expect([blocked.body.outcome, blocked.body.report.uncheckedNeighbors]).toEqual(["conflicts", 1]);
      const forced = await call(ana, "POST", P, {
        parentVersion: version,
        resolution: "override",
        reason: "known",
      });
      expect([forced.body.outcome, forced.body.exception]).toEqual(["promoted", true]);
      expect(embedCalls.length).toBe(0);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("with a cloud embedder, public-channel pages follow the index's canEmbed rule while private-channel pages stay isolated", async () => {
    const { server, ana, workspaceId, general, W, make, official, hide, inChannel } = await boot({
      cloud: true,
    });
    try {
      const viewer = { workspaceId, userId: ana.user.id };
      const secretCh = await seedChannel(server, workspaceId, {
        name: "secret-board",
        visibility: "private",
        members: [ana],
      });
      // Private-channel official page is never embedded by cloud and never blocks unrelated promotions.
      const secretPolicy = await inChannel(
        await make("Secret board memo", "Salaries close each fifth business morning."),
        secretCh,
      );
      await official(secretPolicy);
      expect(await embedStates(server, viewer, secretPolicy)).toEqual(["none"]);

      // Public-channel official page IS embedded by cloud: queued -> compared directly.
      const pubPolicy = await inChannel(
        await make(
          "Money-back guarantee",
          "Customers get reimbursed for returned orders during two fortnight windows. `[[reply:Conflicting periods]]`",
        ),
        general,
      );
      await official(pubPolicy);
      expect(await embedStates(server, viewer, pubPolicy)).toEqual(["pending"]);

      const wsDraft = await make("Refund deadline", "Refunds accepted within 7 days of purchase only.");
      const queuedRes = await call(ana, "POST", `${W}/pages/${wsDraft}/promote`, { parentVersion: 1 });
      expect([
        queuedRes.body.outcome,
        queuedRes.body.report.testModel,
        queuedRes.body.report.modelChecked,
        queuedRes.body.report.uncheckedNeighbors,
        queuedRes.body.report.contradictions.length,
      ]).toEqual(["conflicts", true, false, 0, 1]);

      // Embed the public-channel official page, then simulate embedder 503 -> unsearched = 1, not 0.
      while ((await server.deps.search.embedPending()) > 0);
      embedderDown = true;
      const downRes = await call(ana, "POST", `${W}/pages/${wsDraft}/promote`, { parentVersion: 1 });
      embedderDown = false;
      expect([
        downRes.body.outcome,
        downRes.body.report.modelChecked,
        downRes.body.report.uncheckedNeighbors,
      ]).toEqual(["conflicts", false, 1]);

      // Private draft against embedded public-channel official -> 0 cloud calls, 1 unchecked.
      const privDraft = await hide(
        await make("Private refunds", "Refunds accepted within 7 days of purchase only."),
      );
      const privVer = (await pageBySlug(server.deps.db, viewer, privDraft)).version;
      embedCalls.length = 0;
      const privRes = await call(ana, "POST", `${W}/pages/${privDraft}/promote`, {
        parentVersion: privVer,
      });
      expect([
        embedCalls.length,
        privRes.body.outcome,
        privRes.body.report.modelChecked,
        privRes.body.report.uncheckedNeighbors,
      ]).toEqual([0, "conflicts", false, 1]);

      // Private-channel draft -> 0 cloud calls, 1 unchecked.
      const secretDraft = await inChannel(
        await make("Secret refunds", "Refunds accepted within 7 days of purchase only."),
        secretCh,
      );
      const secretVer = (await pageBySlug(server.deps.db, viewer, secretDraft)).version;
      embedCalls.length = 0;
      const secretRes = await call(ana, "POST", `${W}/pages/${secretDraft}/promote`, {
        parentVersion: secretVer,
      });
      expect([
        embedCalls.length,
        secretRes.body.outcome,
        secretRes.body.report.modelChecked,
        secretRes.body.report.uncheckedNeighbors,
      ]).toEqual([0, "conflicts", false, 1]);

      // Public-channel draft -> vector search runs and finds the unlinked contradiction directly.
      const pubDraft = await inChannel(
        await make("Channel refunds", "Refunds accepted within 7 days of purchase only."),
        general,
      );
      const pubVer = (await pageBySlug(server.deps.db, viewer, pubDraft)).version;
      embedCalls.length = 0;
      const pubRes = await call(ana, "POST", `${W}/pages/${pubDraft}/promote`, { parentVersion: pubVer });
      expect(embedCalls.length).toBe(1);
      expect([
        pubRes.body.outcome,
        pubRes.body.report.testModel,
        pubRes.body.report.modelChecked,
        pubRes.body.report.uncheckedNeighbors,
        pubRes.body.report.contradictions.length,
      ]).toEqual(["conflicts", true, false, 0, 1]);
    } finally {
      embedderDown = false;
      await server.stop();
    }
  }, 60_000);

  test("a short draft with no searchable terms counts eligible official pages as unsearched instead of passing", async () => {
    const { server, ana, workspaceId, W, make, official, hide } = await boot({ cloud: true });
    try {
      const viewer = { workspaceId, userId: ana.user.id };
      const shortPriv = await hide(await make("退款", "禁止。"));
      const privVer = (await pageBySlug(server.deps.db, viewer, shortPriv)).version;

      // With no official pages, the empty-query draft has nothing to miss.
      embedCalls.length = 0;
      const alone = await checkWikiPromotion(
        server.deps,
        await pageBySlug(server.deps.db, viewer, shortPriv),
        viewer,
        { model: () => server.deps.runtime.providerForWorkspace(workspaceId) },
      );
      expect([embedCalls.length, alone.testModel, alone.modelChecked, alone.uncheckedNeighbors]).toEqual([
        0,
        true,
        false,
        0,
      ]);

      // With an embedded public official policy, both private and public short drafts are blocked until override.
      const policy = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows.",
      );
      await official(policy);
      while ((await server.deps.search.embedPending()) > 0);

      embedCalls.length = 0;
      const blockedPriv = await call(ana, "POST", `${W}/pages/${shortPriv}/promote`, {
        parentVersion: privVer,
      });
      expect([
        embedCalls.length,
        blockedPriv.body.outcome,
        blockedPriv.body.report.modelChecked,
        blockedPriv.body.report.uncheckedNeighbors,
      ]).toEqual([0, "conflicts", false, 1]);

      const forcedPriv = await call(ana, "POST", `${W}/pages/${shortPriv}/promote`, {
        parentVersion: privVer,
        resolution: "override",
        reason: "short cjk policy reviewed manually",
      });
      expect([embedCalls.length, forcedPriv.body.outcome, forcedPriv.body.exception]).toEqual([
        0,
        "promoted",
        true,
      ]);

      const shortPub = await make("退货", "禁止。");
      embedCalls.length = 0;
      const blockedPub = await call(ana, "POST", `${W}/pages/${shortPub}/promote`, { parentVersion: 1 });
      expect([
        embedCalls.length,
        blockedPub.body.outcome,
        blockedPub.body.report.modelChecked,
        blockedPub.body.report.uncheckedNeighbors,
      ]).toEqual([0, "conflicts", false, 1]);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("two proposal batches over the same pages in opposite orders: both commit, no deadlock", async () => {
    const { server, ana, workspaceId } = await boot();
    try {
      const W = `/api/v1/workspaces/${workspaceId}/wiki`;
      const make = async (title: string, body: string) =>
        (await call(ana, "POST", `${W}/pages`, { title, body })).body.slug as string;
      const one = await make("Refund one", "Refunds within 30 days. `[[reply:one disagrees]]`");
      const two = await make("Refund two", "Refunds within 30 days. `[[reply:two disagrees]]`");
      for (const slug of [one, two])
        await server.deps.db
          .update(schema.knowledgePages)
          .set({ docStatus: "official", officialVersion: sql`${schema.knowledgePages.version}` })
          .where(eq(schema.knowledgePages.slug, slug));
      const drafts = [
        await make("Refund A", "Refunds within 7 days."),
        await make("Refund B", "Refunds within 7 days."),
      ];
      const edit = (slug: string) => ({ slug, note: "", edits: [{ oldStr: "30 days", newStr: "7 days" }] });
      const [x, y] = await Promise.all([
        call(ana, "POST", `${W}/pages/${drafts[0]}/promote`, {
          parentVersion: 1,
          resolution: "propose",
          proposals: [edit(one), edit(two)],
        }),
        call(ana, "POST", `${W}/pages/${drafts[1]}/promote`, {
          parentVersion: 1,
          resolution: "propose",
          proposals: [edit(two), edit(one)],
        }),
      ]);
      expect([x.body.outcome, y.body.outcome]).toEqual(["proposed", "proposed"]);
      const open = await server.deps.db
        .select()
        .from(schema.pageAnnotations)
        .where(eq(schema.pageAnnotations.kind, "proposal"));
      expect(open.length).toBe(4);
    } finally {
      await server.stop();
    }
  }, 60_000);

  test("diverged official pages are excluded from tip search_chunks and compared on their pinned official revision", async () => {
    const { server, ana, W, make, official } = await boot();
    try {
      const neighbor = await make(
        "Money-back guarantee",
        "Customers get reimbursed for returned orders during two fortnight windows. `[[reply:Conflicting periods]]`",
      );
      await official(neighbor);
      while ((await server.deps.search.embedPending()) > 0);
      // Rewrite the tip to unrelated words so its search_chunks vector moves to another concept completely.
      const edit = await call(ana, "PUT", `${W}/pages/${neighbor}`, {
        body: "Water the ficus every monday.",
        parentVersion: 1,
      });
      expect(edit.body).toMatchObject({ docStatus: "draft", version: 2, officialVersion: 1 });
      while ((await server.deps.search.embedPending()) > 0);

      const draft = await make("Refund deadline", "Refunds accepted within 7 days of purchase only.");
      const blocked = await call(ana, "POST", `${W}/pages/${draft}/promote`, { parentVersion: 1 });
      expect(blocked.body.outcome).toBe("conflicts");
      expect(blocked.body.report.contradictions).toEqual([
        {
          page: { slug: neighbor, title: "Money-back guarantee", version: 1, currentVersion: 2 },
          summary: "Conflicting periods",
        },
      ]);
      expect(blocked.body.report.uncheckedNeighbors).toBe(0);
    } finally {
      await server.stop();
    }
  }, 60_000);
});
