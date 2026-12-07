// The official wiki on a real Postgres with pgvector (the CI `postgres` job). The promotion check finds an
// official page that contradicts the draft without a [[link]] and without a single word in common: only the
// search's vector leg (pgvector, HNSW) can bring it, and a lexical-only search proves it doesn't. The embedder
// is a deterministic stand-in behind the local endpoint: words of the same concept land on the same axis, so
// "refunds ... days ... purchase" sits next to "reimbursed ... week ... orders". Also on Postgres: owners
// overriding blocked promotions of pages that link each other at the same time (no deadlock), the writer's
// rollback and post-commit callback inside a caller's transaction, concurrent watcher checks firing
// `knowledge.premise_challenged` once, and the external FAQ's stable hash.
import { describe, expect, test } from "bun:test";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { EMBED_DIMS } from "@vanr/engine/embeddings";
import { and, eq } from "drizzle-orm";
import { pageBySlug } from "../src/wiki";
import { checkWikiPromotion } from "../src/wiki-checks";
import { compileExternalFaqPackage, wikiTxWriter } from "../src/wiki-official";
import { checkWatchersForDatabase } from "../src/wiki-watchers";
import { basesApi } from "./bases-api";
import { signedIn, startTestServer } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call } from "./route-calls";
import { seedWorkspace } from "./seed";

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

/** The local embedding endpoint (OpenAI's shape) answered in process; anything else has no network. */
const embeddings: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/embeddings")) throw new Error(`no network in tests: ${url}`);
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

async function boot() {
  const url = await testDatabaseUrl("wikivec");
  const server = await startTestServer({
    env: {
      DATABASE_URL: url,
      SEARCH_EMBEDDER: "local",
      LOCAL_EMBEDDING_URL: "http://127.0.0.1:9/v1",
      LOCAL_EMBEDDING_MODEL: "concepts",
    },
    fetchExternal: embeddings,
  });
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Vector wiki");
  return { server, ana, workspaceId };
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
          .set({ docStatus: "official" })
          .where(
            and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.slug, slug)),
          );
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
          page: { slug: neighbor, title: "Money-back guarantee" },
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
      const results = await Promise.all(
        pairs.flatMap(([l, r]) => [
          call(ana, "POST", `${W}/pages/${l}/promote`, override),
          call(ana, "POST", `${W}/pages/${r}/promote`, override),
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
});
