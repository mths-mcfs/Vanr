import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { embedderStorageKey, fakeEmbedder } from "@vanr/core/embeddings";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { emptyUsage } from "@vanr/engine/models/types";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { officialPolicies } from "../src/ci/evaluator";
import { fromKnowledgeGap } from "../src/decisions/projectors";
import { enqueueDecision } from "../src/decisions/service";
import { reportLines } from "../src/runtime/coordinator/knowledge";
import type { RunningServer } from "../src/server";
import { createProposal } from "../src/wiki/annotations";
import { blocksPromotion, checkWikiPromotion, promotionReportHash } from "../src/wiki/checks";
import { compileExternalFaqPackage, externalFaqPages, promotePage, wikiTxWriter } from "../src/wiki/official";
import { checkWatchersForDatabase } from "../src/wiki/watchers";
import { createPage, pageBySlug, pageLock, untrashPage } from "../src/wiki/wiki";
import { basesApi } from "./bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { seedAgent as seedToolAgent, toolRun } from "./tool-run";
import { wikiApi } from "./wiki-api";
import { connect, until } from "./wiki-live";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@wiki-official.test`;
const db = () => server.deps.db;
const W = (ws: string) => `/api/v1/workspaces/${ws}/wiki`;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId } = await seedWorkspace(server, ana, "Ops");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
  return { workspaceId, ana, beto, caio };
}

async function sector(
  workspaceId: string,
  name: string,
  people: { who: Person; role: "lead" | "member" }[] = [],
) {
  const id = newId("sec");
  await db()
    .insert(schema.sectors)
    .values({ id, workspaceId, name, slug: `${name.toLowerCase()}-${++n}` });
  for (const p of people)
    await db()
      .insert(schema.sectorMembers)
      .values({ workspaceId, sectorId: id, userId: p.who.user.id, role: p.role });
  return id;
}

const events = (workspaceId: string, type: string) =>
  db()
    .select()
    .from(schema.domainEvents)
    .where(and(eq(schema.domainEvents.workspaceId, workspaceId), eq(schema.domainEvents.type, type)));

const rowOf = (workspaceId: string, slug: string) => pageBySlug(db(), { workspaceId, system: true }, slug);

async function promoteRetrying(who: Person, path: string, payload: object) {
  for (let i = 0; ; i++) {
    const r = await call(who, "POST", path, payload);
    if (r.body?.error?.code !== "wiki.official.changed" || i === 5) return r;
  }
}

async function official(workspaceId: string, slug: string) {
  const row = await rowOf(workspaceId, slug);
  await db()
    .update(schema.knowledgePages)
    .set({ docStatus: "official", officialVersion: row.version })
    .where(eq(schema.knowledgePages.id, row.id));
}

describe("document fields", () => {
  test("a new page is a draft; a sector takes being in it; the summary carries kind, status and sector", async () => {
    const { workspaceId, beto, caio } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: beto, role: "member" }]);
    const made = await call(beto, "POST", `${W(workspaceId)}/pages`, {
      title: "Discounts",
      body: "Up to 15%.",
      docKind: "policy",
      sectorId: sales,
      policySpec: { discountMaxPct: 15 },
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ docKind: "policy", docStatus: "draft", sectorId: sales });
    const list = await wikiApi(beto.browser).listWikiPages(workspaceId);
    expect(list.find((p) => p.slug === made.body.slug)).toMatchObject({ docKind: "policy", sectorId: sales });
    expect((await rowOf(workspaceId, made.body.slug)).policySpec).toEqual({ discountMaxPct: 15 });

    const outsider = await call(caio, "POST", `${W(workspaceId)}/pages`, { title: "Plant", sectorId: sales });
    expect([outsider.status, outsider.body.error.code]).toEqual([403, "wiki.sector.member"]);
    const ghost = await call(caio, "POST", `${W(workspaceId)}/pages`, {
      title: "Ghost",
      sectorId: "sec_nope",
    });
    expect([ghost.status, ghost.body.error.code]).toEqual([400, "wiki.sector"]);
    const mine = await call(caio, "POST", `${W(workspaceId)}/pages`, { title: "Mine" });
    const move = await call(caio, "PATCH", `${W(workspaceId)}/pages/${mine.body.slug}/meta`, {
      parentVersion: 1,
      sectorId: sales,
    });
    expect(move.status).toBe(403);
    const sneak = await call(caio, "PATCH", `${W(workspaceId)}/pages/${mine.body.slug}/meta`, {
      parentVersion: 1,
      docStatus: "official",
    });
    expect(sneak.status).toBe(400);
  });

  test("every version, a change of document fields included, records wiki.page_updated with ids only", async () => {
    const { workspaceId, ana } = await team();
    const wiki = wikiApi(ana.browser);
    const page = await wiki.createWikiPage(workspaceId, { title: "Secret plan", body: "zebra" });
    await wiki.replaceWikiPage(workspaceId, page.slug, { body: "zebra two", parentVersion: 1 });
    await call(ana, "PATCH", `${W(workspaceId)}/pages/${page.slug}/meta`, {
      parentVersion: 2,
      docKind: "policy",
    });
    const rows = (await events(workspaceId, "wiki.page_updated")).sort(
      (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
    );
    expect(rows.map((r) => [r.payload.action, r.payload.version, r.dedupeKey])).toEqual([
      ["created", 1, `wiki.page_updated:${rows[0]?.subjectId}:v1`],
      ["updated", 2, `wiki.page_updated:${rows[0]?.subjectId}:v2`],
      ["updated", 3, `wiki.page_updated:${rows[0]?.subjectId}:v3`],
    ]);
    expect(JSON.stringify(rows.map((r) => r.payload))).not.toContain("Secret");
    expect(JSON.stringify(rows.map((r) => r.payload))).not.toContain("zebra");
  });
});

describe("promotion", () => {
  test("only an admin promotes a workspace page and only the lead a sector page; a clean page goes official", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const ops = await sector(workspaceId, "Ops", [
      { who: beto, role: "lead" },
      { who: caio, role: "member" },
    ]);
    const global = await wikiApi(beto.browser).createWikiPage(workspaceId, {
      title: "Hours",
      body: "9 to 5.",
    });
    const denied = await call(beto, "POST", `${W(workspaceId)}/pages/${global.slug}/promote`, {
      parentVersion: 1,
    });
    expect([denied.status, denied.body.error.code]).toEqual([403, "wiki.official.governor"]);
    const promoted = await call(ana, "POST", `${W(workspaceId)}/pages/${global.slug}/promote`, {
      parentVersion: 1,
    });
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({
      outcome: "promoted",
      exception: false,
      page: { docStatus: "official", version: 2 },
    });
    const again = await call(ana, "POST", `${W(workspaceId)}/pages/${global.slug}/promote`, {
      parentVersion: 2,
    });
    expect([again.status, again.body.error.code]).toEqual([409, "wiki.official.already"]);

    const local = await call(caio, "POST", `${W(workspaceId)}/pages`, {
      title: "Shifts",
      sectorId: ops,
      body: "x",
    });
    expect(
      (await call(caio, "POST", `${W(workspaceId)}/pages/${local.body.slug}/promote`, { parentVersion: 1 }))
        .status,
    ).toBe(403);
    const stale = await call(beto, "POST", `${W(workspaceId)}/pages/${local.body.slug}/promote`, {
      parentVersion: 9,
    });
    expect([stale.status, stale.body.error.code]).toEqual([409, "wiki.stale_draft"]);
    const lead = await call(beto, "POST", `${W(workspaceId)}/pages/${local.body.slug}/promote`, {
      parentVersion: 1,
    });
    expect(lead.body.outcome).toBe("promoted");
    const promotions = (await events(workspaceId, "wiki.page_updated")).filter(
      (e) => e.payload.action === "promoted",
    );
    expect(promotions.map((e) => e.sectorId).sort()).toEqual([null, ops].sort());

    const archive = { parentVersion: 2, docStatus: "archived" };
    expect(
      (await call(caio, "PATCH", `${W(workspaceId)}/pages/${local.body.slug}/meta`, archive)).status,
    ).toBe(403);
    const archived = await call(beto, "PATCH", `${W(workspaceId)}/pages/${local.body.slug}/meta`, archive);
    expect(archived.body.docStatus).toBe("archived");
  });

  test("conflicts block until the owner overrides with a reason, proposes, or cancels; private pages never show", async () => {
    const { workspaceId, ana, beto } = await team();
    const wiki = wikiApi(ana.browser);
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(workspaceId, "refund-rule");
    const hidden = await wiki.createWikiPage(workspaceId, {
      title: "Board refunds",
      body: "Refunds within days of purchase, board only. [[reply:Board says otherwise]]",
    });
    await wiki.setWikiPageAccess(workspaceId, hidden.slug, { kind: "private", userIds: [], agentIds: [] });
    const hiddenSlug =
      (await wiki.listWikiPages(workspaceId)).find((p) => p.title === "Board refunds")?.slug ?? "";
    await official(workspaceId, hiddenSlug);
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Refund window",
      body: "Refunds are accepted within 7 days of purchase. See [[Nowhere]].",
    });
    const P = `${W(workspaceId)}/pages/${draft.slug}`;

    const blocked = await call(ana, "POST", `${P}/promote`, { parentVersion: 1 });
    expect(blocked.body.outcome).toBe("conflicts");
    expect(blocked.body.report.brokenLinks).toEqual([{ target: "Nowhere", state: "missing" }]);
    expect(
      blocked.body.report.contradictions.map((c: { page: { slug: string } }) => c.page.slug).sort(),
    ).toEqual([hiddenSlug, "refund-rule"].sort());
    expect(blocked.body.report.testModel).toBe(true);
    expect(blocked.body.report.modelChecked).toBe(false);
    expect((await rowOf(workspaceId, draft.slug)).docStatus).toBe("draft");

    await db()
      .update(schema.members)
      .set({ role: "admin" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
    const asBeto = await call(beto, "POST", `${P}/promotion/check`, {});
    expect(JSON.stringify(asBeto.body)).not.toContain("Board");
    expect(asBeto.body.contradictions.map((c: { page: { slug: string } }) => c.page.slug)).toEqual([
      "refund-rule",
    ]);

    expect(
      (await call(ana, "POST", `${P}/promote`, { parentVersion: 1, resolution: "cancel" })).body,
    ).toEqual({
      outcome: "cancelled",
    });
    const noReason = await call(ana, "POST", `${P}/promote`, { parentVersion: 1, resolution: "override" });
    expect([noReason.status, noReason.body.error.code]).toEqual([400, "wiki.official.reason"]);

    const elsewhere = await call(ana, "POST", `${P}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      proposals: [{ slug: draft.slug, note: "", edits: [{ oldStr: "7", newStr: "30" }] }],
    });
    expect(elsewhere.status).toBe(400);
    const proposed = await call(ana, "POST", `${P}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      proposals: [
        {
          slug: "refund-rule",
          note: "Align with the new window",
          edits: [{ oldStr: "within 30 days", newStr: "within 7 days" }],
        },
      ],
    });
    expect(proposed.body.outcome).toBe("proposed");
    const annotations = await wiki.listWikiPageAnnotations(workspaceId, "refund-rule");
    expect(annotations.proposals.map((p) => p.hunks.map((h) => h.newStr))).toEqual([["within 7 days"]]);
    expect((await rowOf(workspaceId, draft.slug)).docStatus).toBe("draft");

    const forced = await call(ana, "POST", `${P}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "The board approved the shorter window",
    });
    expect(forced.body).toMatchObject({
      outcome: "promoted",
      exception: true,
      page: { docStatus: "official" },
    });
    const [overridden] = await events(workspaceId, "wiki.promotion_overridden");
    expect(overridden?.payload).toMatchObject({
      reason: "The board approved the shorter window",
      brokenLinks: 1,
      contradictions: 2,
    });
  });

  test("a contradicted promotion waits in Decisions once per version; each reader sees only pages they read; going official closes it", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const wiki = wikiApi(ana.browser);
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(workspaceId, "refund-rule");
    const hidden = await wiki.createWikiPage(workspaceId, {
      title: "Board refunds",
      body: "Refunds within days of purchase, board only. [[reply:Board says otherwise]]",
    });
    await wiki.setWikiPageAccess(workspaceId, hidden.slug, { kind: "private", userIds: [], agentIds: [] });
    const hiddenSlug =
      (await wiki.listWikiPages(workspaceId)).find((p) => p.title === "Board refunds")?.slug ?? "";
    await official(workspaceId, hiddenSlug);
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Refund window",
      body: "Refunds are accepted within 7 days of purchase.",
    });
    const draftId = (await rowOf(workspaceId, draft.slug)).id;
    const ids = {
      rule: (await rowOf(workspaceId, "refund-rule")).id,
      hidden: (await rowOf(workspaceId, hiddenSlug)).id,
    };
    const P = `${W(workspaceId)}/pages/${draft.slug}`;
    const D = `/api/v1/workspaces/${workspaceId}/decisions`;
    const published: { type: string; decisionId?: string }[] = [];
    const stop = server.deps.hub.onPublish((_, e) => published.push(e as never));
    const conflictItems = async (who: Person) =>
      (await call(who, "GET", `${D}?kind=wiki_promote_conflict`)).body.decisions as {
        id: string;
        status: string;
        title: string;
        subjectId: string;
        payload: { version: number; conflicts: { pageId: string; title: string }[] };
        resolution: { choice: string; note: string | null } | null;
      }[];

    const blocked = await call(ana, "POST", `${P}/promote`, { parentVersion: 1 });
    expect(blocked.status).toBe(200);
    expect(blocked.body.outcome).toBe("conflicts");
    expect(Object.keys(blocked.body).sort()).toEqual(["outcome", "report"]);
    const [item, ...more] = await conflictItems(ana);
    expect(more).toEqual([]);
    expect(item).toMatchObject({ status: "pending", title: "Refund window", subjectId: draftId });
    expect(item?.payload.version).toBe(1);
    expect(item?.payload.conflicts.map((c) => c.pageId).sort()).toEqual([ids.hidden, ids.rule].sort());
    expect(published.filter((e) => e.type === "decision.updated" && e.decisionId === item?.id).length).toBe(
      1,
    );

    expect((await call(ana, "POST", `${P}/promote`, { parentVersion: 1 })).body.outcome).toBe("conflicts");
    expect((await conflictItems(ana)).map((d) => d.id)).toEqual([item?.id ?? ""]);
    expect(published.filter((e) => e.type === "decision.updated" && e.decisionId === item?.id).length).toBe(
      1,
    );

    await db()
      .update(schema.members)
      .set({ role: "admin" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
    const asBeto = await call(beto, "GET", `${D}/${item?.id}`);
    expect(asBeto.body.payload.conflicts.map((c: { pageId: string }) => c.pageId)).toEqual([ids.rule]);
    expect(JSON.stringify(asBeto.body)).not.toContain("Board");
    expect(JSON.stringify(await conflictItems(caio))).not.toContain("Board");

    const forced = await call(ana, "POST", `${P}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "The board approved the shorter window",
    });
    expect(forced.body.outcome).toBe("promoted");
    const [closed] = await conflictItems(ana);
    expect(closed).toMatchObject({
      id: item?.id,
      status: "resolved",
      resolution: { choice: "promoted", note: "The board approved the shorter window" },
    });
    expect(published.filter((e) => e.type === "decision.updated" && e.decisionId === item?.id).length).toBe(
      2,
    );
    stop();
  });

  test("a promotion conflict on a restricted page shows only to the page's readers, and leaves with it to the trash", async () => {
    const { workspaceId, ana, beto } = await team();
    const wiki = wikiApi(ana.browser);
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(workspaceId, "refund-rule");
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Secret refund window",
      body: "Refunds are accepted within 7 days of purchase.",
    });
    await wiki.setWikiPageAccess(workspaceId, draft.slug, { kind: "private", userIds: [], agentIds: [] });
    const slug =
      (await wiki.listWikiPages(workspaceId)).find((p) => p.title === "Secret refund window")?.slug ?? "";
    const blocked = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promote`, {
      parentVersion: (await rowOf(workspaceId, slug)).version,
    });
    expect(blocked.body.outcome).toBe("conflicts");
    const D = `/api/v1/workspaces/${workspaceId}/decisions?kind=wiki_promote_conflict`;
    expect((await call(ana, "GET", D)).body.decisions.length).toBe(1);
    await db()
      .update(schema.members)
      .set({ role: "admin" })
      .where(and(eq(schema.members.workspaceId, workspaceId), eq(schema.members.userId, beto.user.id)));
    expect((await call(beto, "GET", D)).body.decisions).toEqual([]);
    await wiki.deleteWikiPage(workspaceId, slug);
    expect((await call(ana, "GET", D)).body.decisions).toEqual([]);
  });

  async function whileChecking<T>(workspaceId: string, slow: () => Promise<T>, during: () => Promise<void>) {
    const runtime = server.deps.runtime as unknown as Record<string, unknown>;
    const original = runtime.providerForWorkspace as (ws: string) => Promise<unknown>;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const paused = new Promise<void>((r) => {
      entered = r;
    });
    let first = true;
    runtime.providerForWorkspace = async (ws: string) => {
      if (ws === workspaceId && first) {
        first = false;
        entered();
        await gate;
      }
      return original(ws);
    };
    try {
      const pending = slow();
      await paused;
      await during();
      release();
      return await pending;
    } finally {
      runtime.providerForWorkspace = original;
    }
  }

  async function contradictedDraft(title: string) {
    const t = await team();
    const wiki = wikiApi(t.ana.browser);
    await wiki.createWikiPage(t.workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(t.workspaceId, "refund-rule");
    const draft = await wiki.createWikiPage(t.workspaceId, {
      title,
      body: "Refunds within 7 days of purchase.",
    });
    const pending = async () =>
      (
        await db()
          .select()
          .from(schema.decisionItems)
          .where(
            and(
              eq(schema.decisionItems.workspaceId, t.workspaceId),
              eq(schema.decisionItems.kind, "wiki_promote_conflict"),
              eq(schema.decisionItems.status, "pending"),
            ),
          )
      ).map((d) => ({ subjectId: d.subjectId, sectorId: d.sectorId }));
    return { ...t, P: `${W(t.workspaceId)}/pages/${draft.slug}`, pending };
  }

  test("R1: an override that commits while another check waits on its model leaves no conflict pending", async () => {
    const { workspaceId, ana, P, pending } = await contradictedDraft("Return window");
    const slow = await whileChecking(
      workspaceId,
      () => call(ana, "POST", `${P}/promote`, { parentVersion: 1 }),
      async () => {
        const forced = await call(ana, "POST", `${P}/promote`, {
          parentVersion: 1,
          resolution: "override",
          reason: "Approved",
        });
        expect(forced.body.outcome).toBe("promoted");
      },
    );
    expect(slow.body.outcome).toBe("conflicts");
    expect(await pending()).toEqual([]);
  });

  test("R1: a page moved to a sector while its check waits queues no conflict under the old sector", async () => {
    const { workspaceId, ana, P, pending } = await contradictedDraft("Return exceptions");
    const finance = await sector(workspaceId, "Finance");
    const slow = await whileChecking(
      workspaceId,
      () => call(ana, "POST", `${P}/promote`, { parentVersion: 1 }),
      async () => {
        const moved = await call(ana, "PATCH", `${P}/meta`, { parentVersion: 1, sectorId: finance });
        expect(moved.status).toBe(200);
      },
    );
    expect(slow.body.outcome).toBe("conflicts");
    expect(await pending()).toEqual([]);
    const again = await call(ana, "POST", `${P}/promote`, { parentVersion: 2 });
    expect(again.body.outcome).toBe("conflicts");
    expect((await pending()).map((d) => d.sectorId)).toEqual([finance]);
  });

  test("two owners override blocked promotions of pages that link each other at the same time: both commit", async () => {
    const { workspaceId, ana, beto } = await team();
    const ops = await sector(workspaceId, "Ops", [{ who: beto, role: "lead" }]);
    const a = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Window A",
      body: "Returns close after 10 days. [[Window B]] [[Gone A]]",
    });
    const b = await call(beto, "POST", `${W(workspaceId)}/pages`, {
      title: "Window B",
      sectorId: ops,
      body: "Returns close after 20 days. [[Window A]] [[Gone B]]",
    });
    const override = { parentVersion: 1, resolution: "override", reason: "known gap" };
    const [ra, rb] = await Promise.all([
      promoteRetrying(ana, `${W(workspaceId)}/pages/${a.slug}/promote`, override),
      promoteRetrying(beto, `${W(workspaceId)}/pages/${b.body.slug}/promote`, override),
    ]);
    expect([ra.body.outcome, rb.body.outcome]).toEqual(["promoted", "promoted"]);
    expect([ra.body.exception, rb.body.exception]).toEqual([true, true]);
  });
});

describe("the writer inside a caller's transaction", () => {
  test("a rollback leaves no page and no event, and afterCommit runs only after the commit", async () => {
    const { workspaceId, ana, beto } = await team();
    const writer = wikiTxWriter(server.deps);
    const person = { type: "person" as const, id: ana.user.id };
    await expect(
      db().transaction(async (tx) => {
        await writer.writePage(tx, {
          workspaceId,
          actor: person,
          pageId: null,
          title: "Rolled back",
          body: "x",
        });
        throw new Error("the decision failed");
      }),
    ).rejects.toThrow("the decision failed");
    const gone = await db()
      .select()
      .from(schema.knowledgePages)
      .where(eq(schema.knowledgePages.title, "Rolled back"));
    expect(gone).toEqual([]);
    expect(await events(workspaceId, "wiki.page_updated")).toEqual([]);

    const write = await db().transaction((tx) =>
      writer.writePage(tx, {
        workspaceId,
        actor: person,
        pageId: null,
        title: "Kept quokka",
        body: "quokka policy",
        docKind: "policy",
        docStatus: "official",
      }),
    );
    expect(await server.deps.search.search({ workspaceId, userId: ana.user.id }, "quokka")).toEqual([]);
    await write.afterCommit();
    const hits = await server.deps.search.search({ workspaceId, userId: ana.user.id }, "quokka");
    expect(hits.map((h) => h.source.id)).toEqual([write.value.pageId]);
    const [row] = await db()
      .select()
      .from(schema.knowledgePages)
      .where(eq(schema.knowledgePages.id, write.value.pageId));
    expect(row).toMatchObject({ docKind: "policy", docStatus: "official", version: 1 });

    await expect(
      db().transaction((tx) =>
        writer.writePage(tx, {
          workspaceId,
          actor: { type: "person", id: beto.user.id },
          pageId: write.value.pageId,
          title: "Kept quokka",
          body: "changed",
          docStatus: "archived",
          version: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "wiki.official.governor" });
    const edited = await db().transaction((tx) =>
      writer.writePage(tx, {
        workspaceId,
        actor: person,
        pageId: write.value.pageId,
        title: "Kept quokka",
        body: "changed",
        version: 1,
      }),
    );
    expect(edited.value.version).toBe(2);
    await expect(
      db().transaction((tx) =>
        writer.writePage(tx, {
          workspaceId,
          actor: person,
          pageId: write.value.pageId,
          title: "Kept quokka",
          body: "again",
          version: 1,
        }),
      ),
    ).rejects.toMatchObject({ code: "wiki.stale_draft" });
  });
});

describe("the external FAQ", () => {
  test("official faq_external pages of the workspace then the sector, by slug; the same pages give the same hash", async () => {
    const { workspaceId, ana } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    const make = async (title: string, body: string, extra: Record<string, unknown> = {}) => {
      const r = await call(ana, "POST", `${W(workspaceId)}/pages`, {
        title,
        body,
        docKind: "faq_external",
        ...extra,
      });
      return r.body.slug as string;
    };
    const shipping = await make("Shipping", "We ship in 2 days.");
    const hours = await make("Hours", "Open 9 to 5.");
    const pricing = await make("Pricing", "Plans start at 10.", { sectorId: sales });
    const draft = await make("Draft answer", "not yet");
    const secret = await make("Internal", "staff only");
    await wikiApi(ana.browser).setWikiPageAccess(workspaceId, secret, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const secretSlug = (await wikiApi(ana.browser).listWikiPages(workspaceId)).find(
      (p) => p.title === "Internal",
    )?.slug;
    for (const s of [shipping, hours, pricing, secretSlug ?? ""]) await official(workspaceId, s);
    void draft;

    const one = await compileExternalFaqPackage(server.deps, { workspaceId, sectorId: sales });
    expect(one.text).toBe(
      "## Hours\n\nOpen 9 to 5.\n\n## Shipping\n\nWe ship in 2 days.\n\n## Pricing\n\nPlans start at 10.",
    );
    const two = await compileExternalFaqPackage(server.deps, { workspaceId, sectorId: sales });
    expect(two.hash).toBe(one.hash);
    expect(two.pageIds).toEqual(one.pageIds);
    const global = await compileExternalFaqPackage(server.deps, { workspaceId, sectorId: null });
    expect(global.text).not.toContain("Pricing");
    expect(global.hash).not.toBe(one.hash);
    const route = await call(ana, "GET", `${W(workspaceId)}/faq?sectorId=${sales}`);
    expect(route.body.hash).toBe(one.hash);
    expect((await call(ana, "GET", `${W(workspaceId)}/faq?sectorId=sec_other`)).status).toBe(404);
  });

  test("warns and blocks faq_external promotion or direct official publish when package exceeds desk prefix budget", async () => {
    const { workspaceId, ana } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    const hugeBody = "Detailed external FAQ policy answer for customers. ".repeat(600);
    const created = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Huge FAQ",
      body: hugeBody,
      docKind: "faq_external",
      sectorId: sales,
    });
    expect(created.status).toBe(201);
    const slug = created.body.slug as string;
    const version = created.body.version as number;

    const checked = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promotion/check`, {});
    expect(checked.status).toBe(200);
    expect(checked.body.faqBudget).toMatchObject({
      limit: 8_000,
      warning: true,
      overBudget: true,
      overflowSectorIds: [sales],
    });
    expect(checked.body.faqBudget.tokens).toBeGreaterThan(8_000);

    const blocked = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promote`, {
      parentVersion: version,
    });
    expect(blocked.status).toBe(200);
    expect(blocked.body.outcome).toBe("conflicts");
    expect(blocked.body.report.faqBudget.overBudget).toBe(true);

    const overridden = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promote`, {
      parentVersion: version,
      resolution: "override",
      reason: "Temporary large FAQ during migration",
      expect: { reportHash: checked.body.reportHash },
    });
    expect(overridden.status).toBe(200);
    expect(overridden.body.outcome).toBe("promoted");

    const writer = wikiTxWriter(server.deps);
    await expect(
      server.deps.db.transaction((tx) =>
        writer.writePage(tx, {
          workspaceId,
          pageId: null,
          title: "Direct Huge FAQ",
          body: hugeBody,
          docKind: "faq_external",
          docStatus: "official",
          sectorId: sales,
          actor: { type: "person", id: ana.user.id },
        }),
      ),
    ).rejects.toMatchObject({ code: "wiki.faq_external.over_budget" });
  });

  test("draft edits via wikiTxWriter succeed with oversized body on an official small FAQ", async () => {
    const { workspaceId, ana } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    const created = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Small FAQ",
      body: "Short answer.",
      docKind: "faq_external",
      sectorId: sales,
    });
    expect(created.status).toBe(201);
    const slug = created.body.slug as string;
    const promoted = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promote`, {
      parentVersion: created.body.version,
    });
    expect(promoted.status).toBe(200);
    const official = await rowOf(workspaceId, slug);
    const writer = wikiTxWriter(server.deps);
    const written = await server.deps.db.transaction((tx) =>
      writer.writePage(tx, {
        workspaceId,
        pageId: official.id,
        title: "Small FAQ",
        body: "d".repeat(30_000),
        docKind: "faq_external",
        sectorId: sales,
        actor: { type: "person", id: ana.user.id },
      }),
    );
    expect(written.value.version).toBe(official.version + 1);
    const after = await rowOf(workspaceId, slug);
    expect([after.docStatus, after.officialVersion]).toEqual(["draft", official.version]);
  });

  test("unrestricting and restoring official external FAQs enforce the budget", async () => {
    const { workspaceId, ana } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    const createdRestricted = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Private Huge FAQ",
      body: "p".repeat(26_000),
      docKind: "faq_external",
      sectorId: sales,
    });
    expect(createdRestricted.status).toBe(201);
    const restrictedAccess = await call(
      ana,
      "PUT",
      `${W(workspaceId)}/pages/${createdRestricted.body.slug}/access`,
      { access: { kind: "private", userIds: [ana.user.id], agentIds: [] } },
    );
    expect(restrictedAccess.status).toBe(200);
    const currentSlug = restrictedAccess.body.slug as string;
    const promotedRestricted = await call(ana, "POST", `${W(workspaceId)}/pages/${currentSlug}/promote`, {
      parentVersion: createdRestricted.body.version,
    });
    expect(promotedRestricted.status).toBe(200);
    const publicAgain = await call(ana, "PUT", `${W(workspaceId)}/pages/${currentSlug}/access`, {
      access: null,
    });
    expect([publicAgain.status, publicAgain.body.error.code]).toEqual([400, "wiki.faq_external.over_budget"]);

    const first = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "First Half FAQ",
      body: "a".repeat(15_000),
      docKind: "faq_external",
      sectorId: sales,
    });
    const firstPromoted = await call(ana, "POST", `${W(workspaceId)}/pages/${first.body.slug}/promote`, {
      parentVersion: first.body.version,
    });
    expect(firstPromoted.status).toBe(200);
    const firstRow = await rowOf(workspaceId, first.body.slug);
    const trashed = await call(ana, "DELETE", `${W(workspaceId)}/pages/${first.body.slug}`);
    expect(trashed.status).toBe(204);

    const filler = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Filler FAQ",
      body: "b".repeat(15_000),
      docKind: "faq_external",
      sectorId: sales,
    });
    const fillerPromoted = await call(ana, "POST", `${W(workspaceId)}/pages/${filler.body.slug}/promote`, {
      parentVersion: filler.body.version,
    });
    expect(fillerPromoted.status).toBe(200);

    const me = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
    await expect(untrashPage(server.deps, firstRow, me)).rejects.toMatchObject({
      code: "wiki.faq_external.over_budget",
    });
  });

  test("bridge prefixTokenLimit catches smaller FAQs, reportHash binds FAQ budget, and broken-link override cannot bypass new overflow", async () => {
    const { workspaceId, ana } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    await db()
      .insert(schema.externalBridges)
      .values({
        id: newId("ebr"),
        workspaceId,
        platform: "whatsapp",
        provider: "uazapi",
        label: "Compact",
        sealedSecrets: "{}",
        webhookSecretHash: "h",
        audienceMode: "allowlist",
        allowlistJson: [],
        blocklistJson: [],
        autoReplyEnabled: true,
        enabled: true,
        sectorId: sales,
        deskConfig: { prefixTokenLimit: 500 },
        destinationEpoch: 1,
        version: 1,
      });

    const compactFaq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Bridge Limit FAQ",
      body: "c".repeat(2_000),
      docKind: "faq_external",
      sectorId: sales,
    });
    const compactCheck = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${compactFaq.body.slug}/promotion/check`,
      {},
    );
    expect(compactCheck.status).toBe(200);
    expect(compactCheck.body.faqBudget).toMatchObject({
      limit: 500,
      overBudget: true,
      overflowSectorIds: [sales],
    });
    expect(compactCheck.body.faqBudget.tokens).toBeGreaterThan(500);
    expect(reportLines(compactCheck.body).join("\n")).toContain(
      `External FAQ package exceeds the desk prefix budget (${compactCheck.body.faqBudget.tokens} / 500 tokens; sectors: ${sales})`,
    );

    const baseHash = promotionReportHash({
      officialSnapshot: "snap",
      testModel: false,
      modelChecked: true,
      uncheckedNeighbors: 0,
      brokenLinks: [],
      contradictions: [],
      faqBudget: { tokens: 600, limit: 8000, warning: false, overBudget: false, overflowSectorIds: [] },
    });
    const changedTokensHash = promotionReportHash({
      officialSnapshot: "snap",
      testModel: false,
      modelChecked: true,
      uncheckedNeighbors: 0,
      brokenLinks: [],
      contradictions: [],
      faqBudget: { tokens: 650, limit: 8000, warning: false, overBudget: false, overflowSectorIds: [] },
    });
    const changedSectorsHash = promotionReportHash({
      officialSnapshot: "snap",
      testModel: false,
      modelChecked: true,
      uncheckedNeighbors: 0,
      brokenLinks: [],
      contradictions: [],
      faqBudget: { tokens: 650, limit: 8000, warning: false, overBudget: false, overflowSectorIds: [sales] },
    });
    expect(changedTokensHash).not.toBe(baseHash);
    expect(changedSectorsHash).not.toBe(changedTokensHash);

    const sales2 = await sector(workspaceId, "Support", [{ who: ana, role: "lead" }]);
    const brokenFaq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Broken Link FAQ",
      body: "See [[Missing Target]].",
      docKind: "faq_external",
      sectorId: sales2,
    });
    const brokenCheck = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${brokenFaq.body.slug}/promotion/check`,
      {},
    );
    expect(brokenCheck.body.brokenLinks).toHaveLength(1);
    expect(brokenCheck.body.faqBudget.overBudget).toBe(false);

    await db()
      .insert(schema.externalBridges)
      .values({
        id: newId("ebr"),
        workspaceId,
        platform: "whatsapp",
        provider: "uazapi",
        label: "Tight",
        sealedSecrets: "{}",
        webhookSecretHash: "h2",
        audienceMode: "allowlist",
        allowlistJson: [],
        blocklistJson: [],
        autoReplyEnabled: true,
        enabled: true,
        sectorId: sales2,
        deskConfig: { prefixTokenLimit: 500 },
        destinationEpoch: 1,
        version: 1,
      });
    const other = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Concurrent Filler",
      body: "z".repeat(2_000),
      docKind: "faq_external",
      sectorId: sales2,
    });
    const otherRow = await rowOf(workspaceId, other.body.slug);
    await db()
      .update(schema.knowledgePages)
      .set({ docStatus: "official", officialVersion: otherRow.version })
      .where(eq(schema.knowledgePages.id, otherRow.id));

    const brokenRow = await rowOf(workspaceId, brokenFaq.body.slug);
    const me = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
    await expect(
      promotePage(server.deps, {
        row: brokenRow,
        me,
        parentVersion: brokenRow.version,
        resolution: "override",
        reason: "Approve broken link only",
        expect: { reportHash: brokenCheck.body.reportHash },
      }),
    ).rejects.toMatchObject({ code: "wiki.official.changed" });
  });

  test("enforces custom-model context windows at publication time and rejects over-budget overrides when additional sectors overflow without expect", async () => {
    const { workspaceId, ana } = await team();
    const customCredId = newId("crd");
    await db()
      .insert(schema.credentials)
      .values({
        id: customCredId,
        workspaceId,
        provider: "custom",
        label: "Local small model",
        secret: "sealed",
        keyPreview: "sk-...1234",
        extra: {
          baseUrl: "https://local.example/v1",
          customModels: [{ id: "small-local", contextWindow: 8_192, utility: true }],
        },
      });
    const sales = await sector(workspaceId, "Sales", [{ who: ana, role: "lead" }]);
    const support = await sector(workspaceId, "Support", [{ who: ana, role: "lead" }]);
    await db()
      .insert(schema.sectorGrants)
      .values({
        id: newId("sgr"),
        workspaceId,
        sectorId: sales,
        resourceKind: "credential",
        resourceId: customCredId,
        mode: "use",
      });
    await db()
      .update(schema.sectors)
      .set({ executionProfile: { credentialId: customCredId } })
      .where(eq(schema.sectors.id, sales));
    await db()
      .insert(schema.externalBridges)
      .values({
        id: newId("ebr"),
        workspaceId,
        platform: "whatsapp",
        provider: "uazapi",
        label: "Custom Small",
        sealedSecrets: "{}",
        webhookSecretHash: "h_custom",
        audienceMode: "allowlist",
        allowlistJson: [],
        blocklistJson: [],
        autoReplyEnabled: true,
        enabled: true,
        sectorId: sales,
        deskConfig: {},
        destinationEpoch: 1,
        version: 1,
      });

    const customFaq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Custom Window FAQ",
      body: "a".repeat(8_000),
      docKind: "faq_external",
      sectorId: sales,
    });
    const customCheck = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${customFaq.body.slug}/promotion/check`,
      {},
    );
    expect(customCheck.status).toBe(200);
    expect(customCheck.body.faqBudget).toMatchObject({
      limit: 2_048,
      overBudget: true,
      overflowSectorIds: [sales],
    });
    expect(customCheck.body.faqBudget.tokens).toBeGreaterThan(2_048);

    await db()
      .update(schema.sectorGrants)
      .set({ mode: "read" })
      .where(eq(schema.sectorGrants.resourceId, customCredId));
    const readOnlyCheck = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${customFaq.body.slug}/promotion/check`,
      {},
    );
    expect(readOnlyCheck.status).toBe(200);
    expect(readOnlyCheck.body.faqBudget).toMatchObject({
      limit: 8_000,
      overBudget: false,
      overflowSectorIds: [],
    });

    const salesBridgeId = newId("ebr");
    const supportBridgeId = newId("ebr");
    await db()
      .update(schema.externalBridges)
      .set({ enabled: false })
      .where(eq(schema.externalBridges.sectorId, sales));
    await db()
      .insert(schema.externalBridges)
      .values([
        {
          id: salesBridgeId,
          workspaceId,
          platform: "whatsapp",
          provider: "uazapi",
          label: "Sales 500",
          sealedSecrets: "{}",
          webhookSecretHash: "h_s500",
          audienceMode: "allowlist",
          allowlistJson: [],
          blocklistJson: [],
          autoReplyEnabled: true,
          enabled: true,
          sectorId: sales,
          deskConfig: { prefixTokenLimit: 500 },
          destinationEpoch: 1,
          version: 1,
        },
        {
          id: supportBridgeId,
          workspaceId,
          platform: "whatsapp",
          provider: "uazapi",
          label: "Support 2000",
          sealedSecrets: "{}",
          webhookSecretHash: "h_sup2000",
          audienceMode: "allowlist",
          allowlistJson: [],
          blocklistJson: [],
          autoReplyEnabled: true,
          enabled: true,
          sectorId: support,
          deskConfig: { prefixTokenLimit: 2_000 },
          destinationEpoch: 1,
          version: 1,
        },
      ]);

    const globalFaq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Global FAQ",
      body: "b".repeat(2_000),
      docKind: "faq_external",
    });
    const globalRow = await rowOf(workspaceId, globalFaq.body.slug);
    const me = { workspaceId, userId: ana.user.id, role: "owner" as const, handle: "ana" };
    let txCount = 0;
    const tightDeps = {
      ...server.deps,
      db: new Proxy(server.deps.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) => {
              txCount++;
              if (txCount === 2) {
                await db()
                  .update(schema.externalBridges)
                  .set({ deskConfig: { prefixTokenLimit: 500 } })
                  .where(eq(schema.externalBridges.id, supportBridgeId));
              }
              return (
                target.transaction as (
                  f: (tx: unknown) => Promise<unknown>,
                  ...a: unknown[]
                ) => Promise<unknown>
              )(fn, ...rest);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
    await expect(
      promotePage(tightDeps, {
        row: globalRow,
        me,
        parentVersion: globalRow.version,
        resolution: "override",
        reason: "Approve Sales overflow only",
      }),
    ).rejects.toMatchObject({ code: "wiki.official.changed" });
  });
});

describe("knowledge watchers", () => {
  async function marginBase(who: Person, workspaceId: string) {
    const api = basesApi(who.browser);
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
    const rows = [];
    for (const [name, margin] of [
      ["A", 40],
      ["B", 35],
    ] as const)
      rows.push(
        await api.createRow(workspaceId, base.id, table.id, {
          props: { [table.titlePropId]: name, p_margin: margin },
        }),
      );
    return { api, base, table, rows };
  }

  test("a broken premise fires knowledge.premise_challenged once per break, idempotent across checks", async () => {
    const { workspaceId, ana } = await team();
    const page = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Pricing",
      body: "Margins stay above 30%.",
    });
    const { api, base, rows } = await marginBase(ana, workspaceId);
    const made = await call(ana, "POST", `${W(workspaceId)}/watchers`, {
      name: "Margin floor",
      databaseId: base.id,
      pageId: page.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ fireCount: 0, pageId: (await rowOf(workspaceId, page.slug)).id });

    await api.updateRow(workspaceId, base.id, rows[1]?.id ?? "", { props: { p_margin: 12 } });
    const [first] = await checkWatchersForDatabase(server.deps, workspaceId, base.id);
    expect(first).toMatchObject({ value: 12, holds: false, fired: true });
    const [second] = await checkWatchersForDatabase(server.deps, workspaceId, base.id);
    expect(second).toMatchObject({ value: 12, holds: false, fired: false });
    let fired = await events(workspaceId, "knowledge.premise_challenged");
    expect(fired.map((e) => e.dedupeKey)).toEqual([`knowledge.premise_challenged:${made.body.id}:1`]);
    expect(fired[0]?.payload).toMatchObject({
      watcherId: made.body.id,
      value: 12,
      assertion: { op: "gte", value: 30 },
    });

    await api.updateRow(workspaceId, base.id, rows[1]?.id ?? "", { props: { p_margin: 31 } });
    const back = await call(ana, "POST", `${W(workspaceId)}/watchers/${made.body.id}/check`, {});
    expect(back.body).toMatchObject({ holds: true, fired: false });
    await api.updateRow(workspaceId, base.id, rows[0]?.id ?? "", { props: { p_margin: 1 } });
    await checkWatchersForDatabase(server.deps, workspaceId, base.id);
    fired = await events(workspaceId, "knowledge.premise_challenged");
    expect(fired.map((e) => e.dedupeKey).sort()).toEqual([
      `knowledge.premise_challenged:${made.body.id}:1`,
      `knowledge.premise_challenged:${made.body.id}:2`,
    ]);
    await call(ana, "PATCH", `${W(workspaceId)}/watchers/${made.body.id}`, { status: "paused" });
    expect((await checkWatchersForDatabase(server.deps, workspaceId, base.id)).length).toBe(0);
  });

  test("tenant, sector and page access: who can't read the page or isn't in the sector can't watch or see it", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: beto, role: "member" }]);
    const secret = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Board pricing",
      body: "x",
    });
    await wikiApi(ana.browser).setWikiPageAccess(workspaceId, secret.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const secretSlug = (await wikiApi(ana.browser).listWikiPages(workspaceId)).find(
      (p) => p.title === "Board pricing",
    )?.slug;
    const { base } = await marginBase(ana, workspaceId);
    const watch = (who: Person, extra: Record<string, unknown>) =>
      call(who, "POST", `${W(workspaceId)}/watchers`, {
        name: "w",
        databaseId: base.id,
        query: { agg: "count" },
        assertion: { op: "gt", value: 0 },
        ...extra,
      });
    expect((await watch(beto, { pageId: secretSlug })).status).toBe(404);
    const onSecret = await watch(ana, { pageId: secretSlug });
    expect(onSecret.status).toBe(201);
    expect((await call(beto, "GET", `${W(workspaceId)}/watchers`)).body.watchers).toEqual([]);
    expect(
      (await call(beto, "POST", `${W(workspaceId)}/watchers/${onSecret.body.id}/check`, {})).status,
    ).toBe(404);

    expect((await watch(caio, { sectorId: sales })).status).toBe(403);
    const mine = await watch(beto, { sectorId: sales });
    expect(mine.status).toBe(201);
    expect((await call(caio, "DELETE", `${W(workspaceId)}/watchers/${mine.body.id}`)).status).toBe(403);
    expect((await call(ana, "DELETE", `${W(workspaceId)}/watchers/${mine.body.id}`)).status).toBe(204);

    const other = await signedIn(server, "Zed", email("zed"));
    const { workspaceId: otherWs } = await seedWorkspace(server, other, "Other");
    const foreign = await marginBase(other, otherWs);
    expect((await watch(ana, { databaseId: foreign.base.id })).status).toBe(404);
    await db().update(schema.dbDatabases).set({ sectorId: sales }).where(eq(schema.dbDatabases.id, base.id));
    const mismatch = await watch(ana, {});
    expect(mismatch.status).toBe(201);
    expect(mismatch.body.sectorId).toBe(sales);
    const ops = await sector(workspaceId, "Ops");
    expect((await watch(ana, { sectorId: ops })).body.error.code).toBe("wiki.watcher.sector");
  });
});

describe("review round 2", () => {
  async function swapped<T>(
    patch: Partial<typeof server.deps.runtime> & object,
    test: boolean,
    body: () => Promise<T>,
  ) {
    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const runtime = server.deps.runtime as unknown as Record<string, unknown>;
    const saved = {
      testModelFor: deps.testModelFor,
      ...Object.fromEntries(Object.keys(patch).map((k) => [k, runtime[k]])),
    };
    Object.assign(runtime, patch);
    if (!test) deps.testModelFor = async () => () => false;
    try {
      return await body();
    } finally {
      deps.testModelFor = saved.testModelFor;
      for (const k of Object.keys(patch)) runtime[k] = saved[k as keyof typeof saved];
    }
  }

  test("an unchecked neighbor blocks: no credential, no budget, a failed answer; only an override promotes", async () => {
    const { workspaceId, ana } = await team();
    const wiki = wikiApi(ana.browser);
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds within 30 days. `[[reply:NONE]]`",
    });
    await official(workspaceId, "refund-rule");
    const failing = {
      kind: "anthropic",
      keySource: "workspace",
      // biome-ignore lint/correctness/useYield: a stream that fails before its first event
      async *stream() {
        throw new Error("model down");
      },
    };
    const silent = {
      kind: "anthropic",
      keySource: "workspace",
      async *stream() {
        yield {
          type: "turn",
          content: [{ type: "text", text: " " }],
          raw: null,
          stop: "end",
          usage: emptyUsage(),
        };
      },
    };
    const cases: [string, Record<string, unknown>, boolean][] = [
      ["no credential", { providerForWorkspace: async () => ({ error: "no_credential" }) }, true],
      ["a failed answer", { providerForWorkspace: async () => failing }, true],
      ["an empty answer", { providerForWorkspace: async () => silent }, true],
      ["no budget", {}, false],
    ];
    await db()
      .update(schema.workspaces)
      .set({ agentBudgetDefaultUsd: 0 })
      .where(eq(schema.workspaces.id, workspaceId));
    for (const [name, patch, test] of cases) {
      const draft = await wiki.createWikiPage(workspaceId, {
        title: `Refunds ${name}`,
        body: "Refunds within 7 days.",
      });
      const P = `${W(workspaceId)}/pages/${draft.slug}/promote`;
      await swapped(patch, test, async () => {
        const blocked = await call(ana, "POST", P, { parentVersion: 1 });
        expect([name, blocked.body.outcome, blocked.body.report.uncheckedNeighbors]).toEqual([
          name,
          "conflicts",
          1,
        ]);
        expect(blocked.body.report.modelChecked).toBe(false);
        const forced = await call(ana, "POST", P, { parentVersion: 1, resolution: "override", reason: name });
        expect([name, forced.body.outcome, forced.body.exception]).toEqual([name, "promoted", true]);
      });
      await db()
        .update(schema.knowledgePages)
        .set({ docStatus: "draft", officialVersion: null })
        .where(eq(schema.knowledgePages.slug, draft.slug));
    }
    const overrides = await events(workspaceId, "wiki.promotion_overridden");
    expect(overrides.map((e) => e.payload.uncheckedNeighbors)).toEqual([1, 1, 1, 1]);
  });

  test("propose never promotes; a proposal batch is all or nothing", async () => {
    const { workspaceId, ana } = await team();
    const wiki = wikiApi(ana.browser);
    const clean = await wiki.createWikiPage(workspaceId, { title: "Clean", body: "Nothing to compare." });
    const none = await call(ana, "POST", `${W(workspaceId)}/pages/${clean.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
    });
    expect([none.status, none.body.error.code]).toEqual([409, "wiki.official.no_conflicts"]);
    expect((await rowOf(workspaceId, clean.slug)).docStatus).toBe("draft");

    for (const title of ["Refund one", "Refund two"]) {
      await wiki.createWikiPage(workspaceId, {
        title,
        body: `Refunds within 30 days. \`[[reply:${title} disagrees]]\``,
      });
      await official(workspaceId, title.toLowerCase().replace(" ", "-"));
    }
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Refund window",
      body: "Refunds within 7 days.",
    });
    const bad = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      proposals: [
        { slug: "refund-one", note: "", edits: [{ oldStr: "30 days", newStr: "7 days" }] },
        { slug: "refund-two", note: "", edits: [{ oldStr: "not in the page", newStr: "x" }] },
      ],
    });
    expect([bad.status, bad.body.error.code]).toEqual([400, "wiki.proposal.invalid"]);
    for (const slug of ["refund-one", "refund-two"])
      expect((await wiki.listWikiPageAnnotations(workspaceId, slug)).proposals).toEqual([]);
  });

  test("promotion proposals broadcast annotations_changed to each target page after commit and emit nothing on rollback", async () => {
    const { workspaceId, ana, beto } = await team();
    const wiki = wikiApi(ana.browser);
    for (const title of ["Target one", "Target two"]) {
      await wiki.createWikiPage(workspaceId, {
        title,
        body: `Shipping takes 14 days. \`[[reply:${title} disagrees]]\``,
      });
      await official(workspaceId, title.toLowerCase().replace(" ", "-"));
    }
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Shipping speed",
      body: "Shipping takes 2 days.",
    });

    const c1 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/target-one`);
    const c2 = connect(server, beto.browser, workspaceId, `wiki/${workspaceId}/target-two`);
    await Promise.all([c1.synced, c2.synced]);
    const annEvents = (c: typeof c1) => c.stateless.filter((e) => e.type === "annotations_changed");

    const failed = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      proposals: [
        { slug: "target-one", note: "Valid change", edits: [{ oldStr: "14 days", newStr: "2 days" }] },
        { slug: "target-two", note: "Invalid change", edits: [{ oldStr: "not present", newStr: "2 days" }] },
      ],
    });
    expect([failed.status, failed.body.error.code]).toEqual([400, "wiki.proposal.invalid"]);
    await Bun.sleep(100);
    expect(annEvents(c1)).toEqual([]);
    expect(annEvents(c2)).toEqual([]);

    const ok = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      proposals: [
        { slug: "target-one", note: "Align policy one", edits: [{ oldStr: "14 days", newStr: "2 days" }] },
        { slug: "target-two", note: "Align policy two", edits: [{ oldStr: "14 days", newStr: "2 days" }] },
      ],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.outcome).toBe("proposed");
    const bySlug = new Map<string, string>(
      (ok.body.proposals as { slug: string; id: string }[]).map((p) => [p.slug, p.id]),
    );
    await until(() =>
      annEvents(c1).some(
        (e) => e.action === "proposal_created" && e.annotationId === bySlug.get("target-one"),
      ),
    );
    await until(() =>
      annEvents(c2).some(
        (e) => e.action === "proposal_created" && e.annotationId === bySlug.get("target-two"),
      ),
    );
    expect(JSON.stringify(annEvents(c1))).not.toContain("Align policy one");
    expect(JSON.stringify(annEvents(c2))).not.toContain("Align policy two");

    c1.close();
    c2.close();
  });

  test("document fields are a version: a change after the governor read it is 409; a refused patch writes nothing", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: beto, role: "member" }]);
    const made = await call(beto, "POST", `${W(workspaceId)}/pages`, {
      title: "Discounts",
      body: "Ask first.",
      docKind: "policy",
      sectorId: sales,
      policySpec: { discountMaxPct: 10 },
    });
    const P = `${W(workspaceId)}/pages/${made.body.slug}`;
    const read = await call(ana, "POST", `${P}/promotion/check`, {});
    expect(read.body.document).toEqual({
      docKind: "policy",
      sectorId: sales,
      policySpec: { discountMaxPct: 10 },
    });
    expect((await call(caio, "PATCH", `${P}/meta`, { parentVersion: 1, sectorId: null })).status).toBe(403);
    const swap = await call(beto, "PATCH", `${P}/meta`, {
      parentVersion: 1,
      docKind: "faq_external",
      policySpec: { discountMaxPct: 90 },
    });
    expect(swap.body.version).toBe(2);
    const stale = await call(ana, "POST", `${P}/promote`, { parentVersion: 1 });
    expect([stale.status, stale.body.error.code]).toEqual([409, "wiki.stale_draft"]);
    const old = await call(beto, "PATCH", `${P}/meta`, { parentVersion: 1, docKind: "doc" });
    expect([old.status, old.body.error.code]).toEqual([409, "wiki.stale_draft"]);
    const half = await call(beto, "PATCH", `${P}/meta`, {
      parentVersion: 2,
      tags: ["red"],
      sectorId: "sec_missing",
    });
    expect([half.status, half.body.error.code]).toEqual([400, "wiki.sector"]);
    const row = await rowOf(workspaceId, made.body.slug);
    expect([row.version, row.tags, row.docKind]).toEqual([2, [], "faq_external"]);
  });

  test("an official page's audience and trash are its governor's, not its creator's", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await wikiApi(beto.browser).createWikiPage(workspaceId, { title: "Answers", body: "Hi." });
    await call(ana, "POST", `${W(workspaceId)}/pages/${page.slug}/promote`, { parentVersion: 1 });
    const P = `${W(workspaceId)}/pages/${page.slug}`;
    const hide = { access: { kind: "private", userIds: [], agentIds: [] } };
    for (const status of ["official", "archived"]) {
      if (status === "archived")
        expect((await call(ana, "PATCH", `${P}/meta`, { parentVersion: 2, docStatus: status })).status).toBe(
          200,
        );
      expect([status, (await call(beto, "GET", P)).body.accessEditable]).toEqual([status, false]);
      const hid = await call(beto, "PUT", `${P}/access`, hide);
      expect([status, hid.status, hid.body.error.code]).toEqual([status, 403, "wiki.official.governor"]);
      const gone = await call(beto, "DELETE", P);
      expect([status, gone.status, gone.body.error.code]).toEqual([status, 403, "wiki.official.governor"]);
    }
    expect((await call(ana, "PUT", `${P}/access`, hide)).status).toBe(200);
  });

  test("the writer answers 404 to an agent that doesn't read the page, whatever version it sends", async () => {
    const { workspaceId, ana } = await team();
    const secret = await wikiApi(ana.browser).createWikiPage(workspaceId, { title: "Board", body: "x" });
    await wikiApi(ana.browser).setWikiPageAccess(workspaceId, secret.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    const row = (
      await db().select().from(schema.knowledgePages).where(eq(schema.knowledgePages.title, "Board"))
    )[0];
    const agent = await seedAgent(server, workspaceId, ana, `lia${++n}`);
    await expect(
      db().transaction((tx) =>
        wikiTxWriter(server.deps).writePage(tx, {
          workspaceId,
          actor: { type: "agent", id: agent.id },
          pageId: row?.id ?? "",
          title: "Board",
          body: "y",
          version: 999,
        }),
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("S7: the agent puts a page in a sector or makes it official only on the authority of the person who asked it", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const sales = await sector(workspaceId, "Sales", [
      { who: beto, role: "lead" },
      { who: caio, role: "member" },
    ]);
    const agent = await seedAgent(server, workspaceId, ana, `lia${++n}`);
    const write = (title: string, requester: Person | null, more: { docStatus?: "official" } = {}) =>
      db().transaction(async (tx) => {
        const out = await wikiTxWriter(server.deps).writePage(tx, {
          workspaceId,
          actor: { type: "agent", id: agent.id },
          requesterUserId: requester?.user.id ?? null,
          pageId: null,
          title,
          body: "Notes",
          sectorId: sales,
          ...more,
        });
        return out.value.pageId;
      });
    await expect(write("For nobody", null)).rejects.toMatchObject({ status: 403, code: "wiki.requester" });
    expect(await write("For Caio", caio)).toStartWith("wiki_");
    expect(await write("For Ana", ana)).toStartWith("wiki_");
    const outsider = await memberOf(server, workspaceId, "Dora", email("dora"));
    await expect(write("For Dora", outsider)).rejects.toMatchObject({ status: 403 });
    await expect(write("Rule for Caio", caio, { docStatus: "official" })).rejects.toMatchObject({
      status: 403,
    });
    expect(await write("Rule for Beto", beto, { docStatus: "official" })).toStartWith("wiki_");
    const pages = await db()
      .select({ title: schema.knowledgePages.title, sectorId: schema.knowledgePages.sectorId })
      .from(schema.knowledgePages)
      .where(eq(schema.knowledgePages.workspaceId, workspaceId));
    expect(pages.map((p) => p.title).sort()).toEqual(["For Ana", "For Caio", "Rule for Beto"]);
    expect(pages.every((p) => p.sectorId === sales)).toBe(true);
  });

  test("S7: a requester outside the workspace, or outside the page's sector, changes no document field through the agent", async () => {
    const { workspaceId, ana, beto } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: beto, role: "lead" }]);
    const agent = await seedAgent(server, workspaceId, ana, `lia${++n}`);
    const write = (
      requester: Person,
      input: Partial<Parameters<ReturnType<typeof wikiTxWriter>["writePage"]>[1]>,
    ) =>
      db().transaction(async (tx) => {
        const out = await wikiTxWriter(server.deps).writePage(tx, {
          workspaceId,
          actor: { type: "agent", id: agent.id },
          requesterUserId: requester.user.id,
          pageId: null,
          title: "Page",
          body: "Notes",
          ...input,
        });
        return out.value;
      });
    const stranger = await signedIn(server, "Uri", email("uri"));
    await expect(
      write(stranger, { title: "Stranger policy", docKind: "policy", policySpec: { rule: "x" } }),
    ).rejects.toMatchObject({ status: 403 });
    const draft = await write(beto, { title: "Sales notes", sectorId: sales });
    const outsider = await memberOf(server, workspaceId, "Dora", email("dora"));
    await expect(
      write(outsider, {
        pageId: draft.pageId,
        version: draft.version,
        title: "Sales notes",
        docKind: "policy",
        policySpec: { rule: "x" },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const pages = await db()
      .select({ title: schema.knowledgePages.title, docKind: schema.knowledgePages.docKind })
      .from(schema.knowledgePages)
      .where(eq(schema.knowledgePages.workspaceId, workspaceId));
    expect(pages.map((p) => p.title)).toEqual(["Sales notes"]);
    expect(pages[0]?.docKind).not.toBe("policy");
  });

  test("S7: through the agent, a restricted page answers 404 to a requester who can't read it and takes a reader's edit", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const agent = await seedAgent(server, workspaceId, ana, `lia${++n}`);
    const wiki = wikiApi(ana.browser);
    const page = await wiki.createWikiPage(workspaceId, { title: "Payroll notes", body: "v1" });
    await wiki.setWikiPageAccess(workspaceId, page.slug, {
      kind: "private",
      userIds: [beto.user.id],
      agentIds: [agent.id],
    });
    const slug = (await wiki.listWikiPages(workspaceId)).find((p) => p.title === "Payroll notes")?.slug ?? "";
    const before = await rowOf(workspaceId, slug);
    const edit = (requester: Person) =>
      db().transaction(async (tx) => {
        const out = await wikiTxWriter(server.deps).writePage(tx, {
          workspaceId,
          actor: { type: "agent", id: agent.id },
          requesterUserId: requester.user.id,
          pageId: before?.id ?? "",
          version: before?.version,
          title: "Payroll notes",
          body: "v2",
        });
        return out.value;
      });
    await expect(edit(caio)).rejects.toMatchObject({ status: 404 });
    expect(await edit(beto)).toMatchObject({ version: (before?.version ?? 0) + 1 });
    expect((await rowOf(workspaceId, slug))?.body).toBe("v2");
  });

  test("S7: a requester outside the workspace gets no plain page and no body edit through the agent", async () => {
    const { workspaceId, ana } = await team();
    const agent = await seedAgent(server, workspaceId, ana, `lia${++n}`);
    const stranger = await signedIn(server, "Uri", email("uri"));
    const write = (pageId: string | null, version?: number) =>
      db().transaction((tx) =>
        wikiTxWriter(server.deps).writePage(tx, {
          workspaceId,
          actor: { type: "agent", id: agent.id },
          requesterUserId: stranger.user.id,
          pageId,
          ...(version !== undefined ? { version } : {}),
          title: "Open notes",
          body: "From outside",
        }),
      );
    await expect(write(null)).rejects.toMatchObject({ status: 403 });
    const open = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Open notes",
      body: "Inside",
    });
    const row = await rowOf(workspaceId, open.slug);
    await expect(write(row?.id ?? "", row?.version)).rejects.toMatchObject({ status: 403 });
    expect((await rowOf(workspaceId, open.slug))?.body).toBe("Inside");
  });

  test("setting an active watcher active again keeps its break: no new event", async () => {
    const { workspaceId, ana } = await team();
    const base = await basesApi(ana.browser).create(workspaceId, { title: "Empty" });
    const made = await call(ana, "POST", `${W(workspaceId)}/watchers`, {
      name: "Has rows",
      databaseId: base.id,
      query: { agg: "count" },
      assertion: { op: "gte", value: 1 },
    });
    expect(made.body.fireCount).toBe(1);
    for (let i = 0; i < 2; i++) {
      const again = await call(ana, "PATCH", `${W(workspaceId)}/watchers/${made.body.id}`, {
        status: "active",
        assertion: { value: 1, op: "gte" },
      });
      expect(again.body.fireCount).toBe(1);
    }
    for (const query of [{ agg: "count", filter: null }, { agg: "count" }, { agg: "count", filter: null }]) {
      const same = await call(ana, "PATCH", `${W(workspaceId)}/watchers/${made.body.id}`, { query });
      expect(same.body.fireCount).toBe(1);
    }
    expect((await events(workspaceId, "knowledge.premise_challenged")).length).toBe(1);
  });

  test("a proposal batch whose draft changed during the check is 409 and opens nothing", async () => {
    const { workspaceId, ana } = await team();
    const wiki = wikiApi(ana.browser);
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds within 30 days. `[[reply:Refund rule disagrees]]`",
    });
    await official(workspaceId, "refund-rule");
    const draft = await wiki.createWikiPage(workspaceId, {
      title: "Refund window",
      body: "Refunds within 7 days.",
    });
    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const original = deps.testModelFor;
    let arrived!: () => void;
    let release!: () => void;
    const checking = new Promise<void>((r) => {
      arrived = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    deps.testModelFor = async (ws) => {
      deps.testModelFor = original;
      arrived();
      await gate;
      return original(ws);
    };
    try {
      const pending = call(ana, "POST", `${W(workspaceId)}/pages/${draft.slug}/promote`, {
        parentVersion: 1,
        resolution: "propose",
        proposals: [{ slug: "refund-rule", note: "", edits: [{ oldStr: "30 days", newStr: "7 days" }] }],
      });
      await checking;
      await wiki.replaceWikiPage(workspaceId, draft.slug, {
        body: "Refunds within 30 days.",
        parentVersion: 1,
      });
      release();
      const r = await pending;
      expect([r.status, r.body.error?.code]).toEqual([409, "wiki.stale_draft"]);
    } finally {
      deps.testModelFor = original;
      release();
    }
    expect((await wiki.listWikiPageAnnotations(workspaceId, "refund-rule")).proposals).toEqual([]);
  });

  test("a metadata patch on a page restricted meanwhile answers 404, never the new version", async () => {
    const { workspaceId, ana, beto } = await team();
    const page = await wikiApi(beto.browser).createWikiPage(workspaceId, { title: "Race meta", body: "x" });
    const read = pageLock.row;
    pageLock.row = async (tx, id) => {
      pageLock.row = read;
      await tx
        .update(schema.knowledgePages)
        .set({ access: { kind: "private", principals: [`user:${ana.user.id}`] }, version: 7 })
        .where(eq(schema.knowledgePages.id, id));
      return read(tx, id);
    };
    try {
      const r = await call(beto, "PATCH", `${W(workspaceId)}/pages/${page.slug}/meta`, {
        parentVersion: 1,
        tags: ["x"],
      });
      expect([r.status, r.body.error.currentVersion]).toEqual([404, undefined]);
    } finally {
      pageLock.row = read;
    }
  });

  test("an agent's page that went official is no longer the agent's to undo", async () => {
    const { workspaceId, ana, beto } = await team();
    const agent = await seedAgent(server, workspaceId, beto, `lia${++n}`);
    const page = await createPage(server.deps, {
      workspaceId,
      title: "Agent answers",
      body: "Hi.",
      author: { type: "agent", id: agent.id, actingFor: beto.user.id },
    });
    const [action] = await db()
      .insert(schema.reversibleActions)
      .values({
        id: newId("act"),
        workspaceId,
        agentId: agent.id,
        requesterUserId: beto.user.id,
        kind: "wiki_written",
        target: { type: "wiki", id: page.id },
        revertibleUntil: new Date(Date.now() + 3_600_000),
      })
      .returning();
    const promoted = await call(ana, "POST", `${W(workspaceId)}/pages/${page.slug}/promote`, {
      parentVersion: 1,
    });
    expect(promoted.body.page).toMatchObject({ docStatus: "official", version: 2 });
    const undo = await call(beto, "POST", `/api/v1/workspaces/${workspaceId}/actions/${action?.id}/undo`, {});
    expect([undo.status, undo.body.error?.code]).toEqual([409, "action.changed_since"]);
    const row = await rowOf(workspaceId, page.slug);
    expect([row.docStatus, row.deletedAt]).toEqual(["official", null]);
  });
});

describe("the text of an official policy", () => {
  test("only its governor rewrites it: a member's PUT, an agent's tool and a member's accept are refused", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId, general } = await seedWorkspace(server, ana, "Policies");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
    const sales = await sector(workspaceId, "Sales", [
      { who: beto, role: "lead" },
      { who: caio, role: "member" },
    ]);
    const made = await call(beto, "POST", `${W(workspaceId)}/pages`, {
      title: "Discounts",
      body: "No discount above 10%.",
      docKind: "policy",
      sectorId: sales,
    });
    const P = `${W(workspaceId)}/pages/${made.body.slug}`;
    const draftEdit = await call(caio, "PUT", P, { body: "No discount above 12%.", parentVersion: 1 });
    expect(draftEdit.status).toBe(200);
    await official(workspaceId, made.body.slug);
    const version = async () => (await rowOf(workspaceId, made.body.slug)).version;

    const member = await call(caio, "PUT", P, {
      body: "Any discount is allowed.",
      parentVersion: await version(),
    });
    expect([member.status, member.body.error.code]).toEqual([403, "wiki.official.governor"]);

    const lia = await seedToolAgent(server, workspaceId, ana, { channels: [general] });
    const { call: tool } = await toolRun(server, { workspaceId, agent: lia, channelId: general, asker: ana });
    const agentEdit = await tool("update_wiki_page", {
      slug: made.body.slug,
      parent_version: await version(),
      edits: [{ old_str: "12%", new_str: "90%" }],
    });
    expect([agentEdit.isError, agentEdit.content]).toEqual([
      true,
      expect.stringContaining("Only the sector's lead or an admin can change its official pages"),
    ]);

    const row = await rowOf(workspaceId, made.body.slug);
    const { row: proposal } = await createProposal(server.deps, {
      page: row,
      author: { type: "agent", id: lia.id, actingFor: caio.user.id },
      parentVersion: row.version,
      edits: [{ oldStr: "12%", newStr: "50%" }],
      note: "",
    });
    const decide = (who: Person) =>
      call(who, "POST", `${W(workspaceId)}/annotations/${proposal.id}/decide`, {
        decisions: [{ hunkId: "h1", accept: true }],
      });
    const refused = await decide(caio);
    expect([refused.status, refused.body.error.code]).toEqual([403, "wiki.official.governor"]);
    expect((await rowOf(workspaceId, made.body.slug)).body).toBe("No discount above 12%.");

    expect((await decide(beto)).status).toBe(200);
    expect((await rowOf(workspaceId, made.body.slug)).body).toBe("No discount above 50%.");
    const lead = await call(beto, "PUT", P, {
      body: "No discount above 15%.",
      parentVersion: await version(),
    });
    expect(lead.status).toBe(200);
    const admin = await call(ana, "PUT", P, {
      body: "No discount above 20%.",
      parentVersion: await version(),
    });
    expect(admin.status).toBe(200);
    const after = await rowOf(workspaceId, made.body.slug);
    expect([after.body, after.docStatus, after.officialVersion]).toEqual([
      "No discount above 20%.",
      "draft",
      2,
    ]);
    const secondMember = await call(caio, "PUT", P, {
      body: "No discount above 99%.",
      parentVersion: after.version,
    });
    expect([secondMember.status, secondMember.body.error.code]).toEqual([403, "wiki.official.governor"]);
    const accessAttempt = await call(caio, "PUT", `${P}/access`, {
      access: { kind: "private", userIds: [], agentIds: [] },
    });
    expect([accessAttempt.status, accessAttempt.body.error.code]).toEqual([403, "wiki.official.governor"]);
    const deleteAttempt = await call(caio, "DELETE", P);
    expect([deleteAttempt.status, deleteAttempt.body.error.code]).toEqual([403, "wiki.official.governor"]);
  });
});

describe("official version pinning, diverged Wiki CI, expect and history promotion metadata (i411 PR 1)", () => {
  test("editing an official page puts the tip in review while Business CI and FAQ keep reading the pinned official revision", async () => {
    const { workspaceId, ana, beto } = await team();
    const sales = await sector(workspaceId, "Sales", [{ who: beto, role: "member" }]);
    const ops = await sector(workspaceId, "Ops", [{ who: ana, role: "lead" }]);
    const created = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Delivery SLA",
      body: "Deliveries within 48 hours.",
      docKind: "policy",
      sectorId: sales,
      policySpec: { maxHours: 48 },
    });
    expect(created.status).toBe(201);
    const slug = created.body.slug as string;
    const P = `${W(workspaceId)}/pages/${slug}`;
    const promoted = await call(ana, "POST", `${P}/promote`, { parentVersion: 1 });
    expect(promoted.body).toMatchObject({
      outcome: "promoted",
      page: { docStatus: "official", version: 2, officialVersion: 2 },
    });

    const edited = await call(ana, "PUT", P, { body: "Deliveries within 120 hours.", parentVersion: 2 });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({
      version: 3,
      docStatus: "draft",
      officialVersion: 2,
      body: "Deliveries within 120 hours.",
    });

    const metaChanged = await call(ana, "PATCH", `${P}/meta`, {
      parentVersion: 3,
      docKind: "doc",
      sectorId: ops,
      policySpec: { maxHours: 120 },
    });
    expect(metaChanged.status).toBe(200);
    expect(metaChanged.body).toMatchObject({
      version: 4,
      docStatus: "draft",
      officialVersion: 2,
      docKind: "doc",
      sectorId: ops,
    });

    const salesPolicies = await officialPolicies(db())({
      workspaceId,
      sectorIds: [sales],
      actor: { type: "person", id: ana.user.id },
    });
    expect(salesPolicies).toHaveLength(1);
    expect(salesPolicies[0]).toMatchObject({
      sectorId: sales,
      body: "Deliveries within 48 hours.",
      spec: { maxHours: 48 },
    });
    const opsPolicies = await officialPolicies(db())({
      workspaceId,
      sectorIds: [ops],
      actor: { type: "person", id: ana.user.id },
    });
    expect(opsPolicies).toHaveLength(0);

    const sneakEdit = await call(beto, "PUT", P, { body: "Sneak edit", parentVersion: 4 });
    expect([sneakEdit.status, sneakEdit.body.error.code]).toEqual([403, "wiki.official.governor"]);

    const restored = await call(ana, "POST", `${P}/versions/2/restore`, { parentVersion: 4 });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({
      version: 5,
      docStatus: "draft",
      officialVersion: 2,
      body: "Deliveries within 48 hours.",
    });

    const betoDemote = await call(beto, "PATCH", `${P}/meta`, { parentVersion: 5, docStatus: "draft" });
    expect([betoDemote.status, betoDemote.body.error.code]).toEqual([403, "wiki.official.governor"]);
    const demoted = await call(ana, "PATCH", `${P}/meta`, { parentVersion: 5, docStatus: "draft" });
    expect(demoted.status).toBe(200);
    expect(demoted.body).toMatchObject({
      version: 6,
      docStatus: "draft",
      officialVersion: null,
    });
    expect(
      await officialPolicies(db())({
        workspaceId,
        sectorIds: [sales],
        actor: { type: "person", id: ana.user.id },
      }),
    ).toHaveLength(0);

    const faq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Shipping FAQ",
      body: "Ships in 48 hours.",
      docKind: "faq_external",
    });
    const faqSlug = faq.body.slug as string;
    await call(ana, "POST", `${W(workspaceId)}/pages/${faqSlug}/promote`, { parentVersion: 1 });
    const memberFaqEdit = await call(beto, "PUT", `${W(workspaceId)}/pages/${faqSlug}`, {
      body: "Ships in 120 hours.",
      parentVersion: 2,
    });
    expect(memberFaqEdit.status).toBe(200);
    expect(memberFaqEdit.body).toMatchObject({ docStatus: "draft", version: 3, officialVersion: 2 });
    const compiled = await compileExternalFaqPackage(server.deps, { workspaceId, sectorId: null });
    expect(compiled.text).toContain("Ships in 48 hours.");
    expect(compiled.text).not.toContain("120 hours");
  });

  test("diverged official neighbors are compared by their pinned official revision in Wiki CI, and overflow counts in uncheckedNeighbors", async () => {
    const { workspaceId, ana, beto } = await team();
    const sla = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "SLA Oficial",
      body: "Atendimento em 48 horas. [[reply:SLA Oficial v2 diz 48 horas; rascunho diz 72 horas]]",
    });
    const slaSlug = sla.body.slug as string;
    const prom = await call(ana, "POST", `${W(workspaceId)}/pages/${slaSlug}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "Test directive link inside fixture body",
    });
    expect(prom.body.outcome).toBe("promoted");
    const edit = await call(beto, "PUT", `${W(workspaceId)}/pages/${slaSlug}`, {
      body: "Texto completamente diferente sobre oficina.",
      parentVersion: 2,
    });
    expect(edit.body).toMatchObject({ docStatus: "draft", version: 3, officialVersion: 2 });

    const candidate = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Prazo novo",
      body: "Atendimento em 72 horas.",
    });
    const check = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${candidate.body.slug}/promotion/check`,
      {},
    );
    expect(check.status).toBe(200);
    expect(check.body.contradictions).toEqual([
      {
        page: { slug: slaSlug, title: "SLA Oficial", version: 2, currentVersion: 3 },
        summary: "SLA Oficial v2 diz 48 horas; rascunho diz 72 horas",
      },
    ]);

    for (let i = 0; i < 5; i++) {
      const p = await call(ana, "POST", `${W(workspaceId)}/pages`, {
        title: `Diverged ${i}`,
        body: `Original rule ${i}.`,
      });
      await official(workspaceId, p.body.slug as string);
      const divEdit = await call(beto, "PUT", `${W(workspaceId)}/pages/${p.body.slug}`, {
        body: `Unrelated draft ${i}.`,
        parentVersion: 1,
      });
      expect(divEdit.body).toMatchObject({ docStatus: "draft", version: 2, officialVersion: 1 });
    }
    const overflow = await call(
      ana,
      "POST",
      `${W(workspaceId)}/pages/${candidate.body.slug}/promotion/check`,
      {},
    );
    expect(overflow.body.uncheckedNeighbors).toBeGreaterThanOrEqual(1);
  });

  test("expect prevents overriding changed findings, ignores neighbor draft edits, and persists promotion_meta with historical fallback", async () => {
    const { workspaceId, ana, beto } = await team();
    const neighbor = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Return rule",
      body: "Returns in 30 days.",
    });
    const nSlug = neighbor.body.slug as string;
    await call(ana, "POST", `${W(workspaceId)}/pages/${nSlug}/promote`, { parentVersion: 1 });

    const draft = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Return update",
      body: "Returns in 15 days. See [[Missing target]].",
    });
    const dSlug = draft.body.slug as string;
    const check = await call(ana, "POST", `${W(workspaceId)}/pages/${dSlug}/promotion/check`, {});
    expect(check.body.brokenLinks).toEqual([{ target: "Missing target", state: "missing" }]);
    const expectBody = { reportHash: check.body.reportHash };

    await call(beto, "PUT", `${W(workspaceId)}/pages/${nSlug}`, {
      body: "Draft edit on neighbor.",
      parentVersion: 2,
    });

    const okOverride = await call(ana, "POST", `${W(workspaceId)}/pages/${dSlug}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "Approved with missing link temporarily",
      expect: expectBody,
    });
    expect(okOverride.status).toBe(200);
    expect(okOverride.body).toMatchObject({
      outcome: "promoted",
      exception: true,
      page: { docStatus: "official", version: 2, officialVersion: 2 },
    });
    const fetched = await call(ana, "GET", `${W(workspaceId)}/pages/${dSlug}`);
    expect(fetched.body.history[0]).toMatchObject({
      version: 2,
      note: "promoted with an exception",
      promotion: {
        exception: true,
        reason: "Approved with missing link temporarily",
        brokenLinks: 1,
        contradictions: 0,
        uncheckedNeighbors: 0,
        testModel: true,
      },
    });

    const row = await rowOf(workspaceId, dSlug);
    await db()
      .update(schema.pageRevisions)
      .set({ promotionMeta: null })
      .where(and(eq(schema.pageRevisions.pageId, row.id), eq(schema.pageRevisions.version, 2)));
    const fallback = await call(ana, "GET", `${W(workspaceId)}/pages/${dSlug}`);
    expect(fallback.body.history[0].promotion).toEqual({
      exception: true,
      reason: "Approved with missing link temporarily",
      brokenLinks: 1,
      contradictions: 0,
      uncheckedNeighbors: 0,
      testModel: null,
    });

    const second = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Second draft",
      body: "See [[Broken link]].",
    });
    const sSlug = second.body.slug as string;
    const sCheck = await call(ana, "POST", `${W(workspaceId)}/pages/${sSlug}/promotion/check`, {});
    await call(ana, "POST", `${W(workspaceId)}/pages/${nSlug}/promote`, { parentVersion: 3 });
    const staleOverride = await call(ana, "POST", `${W(workspaceId)}/pages/${sSlug}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "Should fail because official pages changed",
      expect: { reportHash: sCheck.body.reportHash },
    });
    expect([staleOverride.status, staleOverride.body.error.code]).toEqual([409, "wiki.official.changed"]);
  });

  test("modelChecked is false under testModel=true and true under testModel=false when real model answers NONE", async () => {
    const { workspaceId, ana } = await team();
    const base = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Shipping rule",
      body: "Ships in 2 days.",
    });
    await call(ana, "POST", `${W(workspaceId)}/pages/${base.body.slug}/promote`, { parentVersion: 1 });
    const draft = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Shipping note",
      body: "Ships in 2 days from warehouse.",
    });
    const sim = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.body.slug}/promotion/check`, {});
    expect(sim.body).toMatchObject({ testModel: true, modelChecked: false, uncheckedNeighbors: 0 });

    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const runtime = server.deps.runtime as unknown as Record<string, unknown>;
    const savedTest = deps.testModelFor;
    const savedProvider = runtime.providerForWorkspace;
    deps.testModelFor = async () => () => false;
    runtime.providerForWorkspace = async () => ({
      kind: "anthropic",
      keySource: "workspace",
      async *stream() {
        yield {
          type: "turn",
          content: [{ type: "text", text: "NONE" }],
          raw: null,
          stop: "end",
          usage: emptyUsage(),
        };
      },
    });
    try {
      const real = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.body.slug}/promotion/check`, {});
      expect(real.body).toMatchObject({ testModel: false, modelChecked: true, uncheckedNeighbors: 0 });
    } finally {
      deps.testModelFor = savedTest;
      runtime.providerForWorkspace = savedProvider;
    }
  });

  test("S1: decision resolution never promotes on reject or without authority over the page, and checkDocChange requires governor on explicit official", async () => {
    const { workspaceId, ana, beto } = await team();
    const ops = await sector(workspaceId, "Ops", [{ who: beto, role: "lead" }]);
    const faq = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Global FAQ",
      body: "48 horas",
      docKind: "faq_external",
    });
    const faqSlug = faq.body.slug as string;
    expect(
      (await call(ana, "POST", `${W(workspaceId)}/pages/${faqSlug}/promote`, { parentVersion: 1 })).status,
    ).toBe(200);
    const faqRow = await rowOf(workspaceId, faqSlug);

    const writer = wikiTxWriter(server.deps);
    await expect(
      db().transaction((tx) =>
        writer.writePage(tx, {
          workspaceId,
          actor: { type: "person", id: beto.user.id },
          pageId: faqRow.id,
          title: "Global FAQ",
          body: "120 horas",
          docStatus: "official",
          version: 2,
        }),
      ),
    ).rejects.toMatchObject({ status: 403, code: "wiki.official.governor" });

    const d1 = (
      await enqueueDecision(
        db(),
        fromKnowledgeGap({
          workspaceId,
          sectorId: ops,
          gap: "gap_criterion",
          question: "SLA?",
          subjectKind: "test",
          subjectId: "s1-reject",
        }),
      )
    ).row;
    const leadReject = await call(
      beto,
      "POST",
      `/api/v1/workspaces/${workspaceId}/decisions/${d1.id}/resolve`,
      {
        choice: "reject",
        wiki: { pageId: faqRow.id, version: 2, title: "Global FAQ", body: "120 horas [[Ausente]]" },
      },
    );
    expect(leadReject.status).toBe(200);
    expect(await rowOf(workspaceId, faqSlug)).toMatchObject({
      docStatus: "draft",
      version: 3,
      officialVersion: 2,
    });
    expect((await externalFaqPages(server.deps, { workspaceId, sectorId: null })).map((p) => p.body)).toEqual(
      ["48 horas"],
    );

    await call(ana, "POST", `${W(workspaceId)}/pages/${faqSlug}/promote`, {
      parentVersion: 3,
      resolution: "override",
      reason: "reset",
    });
    await call(ana, "PUT", `${W(workspaceId)}/pages/${faqSlug}`, { parentVersion: 4, body: "48 horas" });
    await call(ana, "POST", `${W(workspaceId)}/pages/${faqSlug}/promote`, { parentVersion: 5 });
    const d2 = (
      await enqueueDecision(
        db(),
        fromKnowledgeGap({
          workspaceId,
          sectorId: ops,
          gap: "gap_criterion",
          question: "SLA 2?",
          subjectKind: "test",
          subjectId: "s1-approve",
        }),
      )
    ).row;
    const leadApprove = await call(
      beto,
      "POST",
      `/api/v1/workspaces/${workspaceId}/decisions/${d2.id}/resolve`,
      {
        choice: "approve",
        wiki: { pageId: faqRow.id, version: 6, title: "Global FAQ", body: "96 horas" },
      },
    );
    expect(leadApprove.status).toBe(200);
    expect(await rowOf(workspaceId, faqSlug)).toMatchObject({
      docStatus: "draft",
      version: 7,
      officialVersion: 6,
    });
    expect((await externalFaqPages(server.deps, { workspaceId, sectorId: null })).map((p) => p.body)).toEqual(
      ["48 horas"],
    );

    await call(ana, "POST", `${W(workspaceId)}/pages/${faqSlug}/promote`, { parentVersion: 7 });
    const d3 = (
      await enqueueDecision(
        db(),
        fromKnowledgeGap({
          workspaceId,
          sectorId: ops,
          gap: "gap_criterion",
          question: "SLA 3?",
          subjectKind: "test",
          subjectId: "s1-owner-reject",
        }),
      )
    ).row;
    const ownerReject = await call(
      ana,
      "POST",
      `/api/v1/workspaces/${workspaceId}/decisions/${d3.id}/resolve`,
      {
        choice: "reject",
        wiki: { pageId: faqRow.id, version: 8, title: "Global FAQ", body: "Rejected text" },
      },
    );
    expect(ownerReject.status).toBe(200);
    expect(await rowOf(workspaceId, faqSlug)).toMatchObject({
      docStatus: "draft",
      version: 9,
      officialVersion: 8,
    });
    expect((await externalFaqPages(server.deps, { workspaceId, sectorId: null })).map((p) => p.body)).toEqual(
      ["96 horas"],
    );
  });

  test("S3: editing an official page without a prior page_revisions row materializes it, and a missing diverged revision never serves draft text", async () => {
    const { workspaceId, ana, beto } = await team();
    const id = newId("wiki");
    const slug = `legacy-faq-${++n}`;
    await db()
      .insert(schema.knowledgePages)
      .values({
        id,
        workspaceId,
        slug,
        title: "Legacy FAQ",
        body: "48h",
        version: 2,
        docKind: "faq_external",
        docStatus: "official",
        officialVersion: 2,
        updatedBy: { type: "person", id: ana.user.id },
      });
    expect((await externalFaqPages(server.deps, { workspaceId, sectorId: null })).map((p) => p.body)).toEqual(
      ["48h"],
    );
    const edited = await call(beto, "PUT", `${W(workspaceId)}/pages/${slug}`, {
      parentVersion: 2,
      body: "120h",
    });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ docStatus: "draft", version: 3, officialVersion: 2 });
    expect((await externalFaqPages(server.deps, { workspaceId, sectorId: null })).map((p) => p.body)).toEqual(
      ["48h"],
    );

    await db()
      .delete(schema.pageRevisions)
      .where(and(eq(schema.pageRevisions.pageId, id), eq(schema.pageRevisions.version, 2)));
    expect(await externalFaqPages(server.deps, { workspaceId, sectorId: null })).toEqual([]);
  });

  test("S5 + S6: reportHash rejects changed contradiction summaries and mode switch, and allows long/many broken links and 6+ proposals", async () => {
    const { workspaceId, ana, beto } = await team();
    const n1 = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Prazo",
      body: "Prazo oficial 48h.",
    });
    await call(ana, "POST", `${W(workspaceId)}/pages/${n1.body.slug}/promote`, { parentVersion: 1 });
    const cand = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Prazo novo",
      body: "Prazo novo 120h.",
    });

    const deps = server.deps as { testModelFor: typeof server.deps.testModelFor };
    const runtime = server.deps.runtime as unknown as Record<string, unknown>;
    const savedTest = deps.testModelFor;
    const savedProvider = runtime.providerForWorkspace;
    let replyText = "Prazo 48h vs 120h";
    deps.testModelFor = async () => () => false;
    runtime.providerForWorkspace = async () => ({
      kind: "anthropic",
      keySource: "workspace",
      async *stream() {
        yield {
          type: "turn",
          content: [{ type: "text", text: replyText }],
          raw: null,
          stop: "end_turn",
          usage: emptyUsage(),
        };
      },
    });
    try {
      const first = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promotion/check`, {});
      expect(first.body.contradictions[0]).toMatchObject({
        page: { slug: n1.body.slug, version: 2 },
        summary: "Prazo 48h vs 120h",
      });
      replyText = "Limite 10% vs 90%";
      const changedSummary = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promote`, {
        parentVersion: 1,
        resolution: "override",
        reason: "Prazo aprovado",
        expect: { reportHash: first.body.reportHash },
      });
      expect([changedSummary.status, changedSummary.body.error.code]).toEqual([409, "wiki.official.changed"]);

      replyText = "NONE";
      const realClean = await call(
        ana,
        "POST",
        `${W(workspaceId)}/pages/${cand.body.slug}/promotion/check`,
        {},
      );
      expect(realClean.body).toMatchObject({ testModel: false, modelChecked: true });
      deps.testModelFor = savedTest;
      runtime.providerForWorkspace = savedProvider;
      const modeSwitch = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promote`, {
        parentVersion: 1,
        expect: { reportHash: realClean.body.reportHash },
      });
      expect([modeSwitch.status, modeSwitch.body.error.code]).toEqual([409, "wiki.official.changed"]);
    } finally {
      deps.testModelFor = savedTest;
      runtime.providerForWorkspace = savedProvider;
    }

    for (const [title, body] of [
      ["Longo", `[[${"X".repeat(401)}]]`],
      ["Muitos", Array.from({ length: 501 }, (_, i) => `[[Falta${i}]]`).join(" ")],
    ] as const) {
      const p = await call(ana, "POST", `${W(workspaceId)}/pages`, { title, body });
      const chk = await call(ana, "POST", `${W(workspaceId)}/pages/${p.body.slug}/promotion/check`, {});
      const ov = await call(ana, "POST", `${W(workspaceId)}/pages/${p.body.slug}/promote`, {
        parentVersion: 1,
        resolution: "override",
        reason: "OK",
        expect: { reportHash: chk.body.reportHash },
      });
      expect([ov.status, ov.body.outcome]).toEqual([200, "promoted"]);
    }

    const slugs: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = await call(ana, "POST", `${W(workspaceId)}/pages`, {
        title: `Gamma ${i}`,
        body: `Regra gamma valor antigo ${i}. [[reply:Gamma ${i} conflita]]`,
      });
      await official(workspaceId, p.body.slug as string);
      slugs.push(p.body.slug as string);
    }
    await call(beto, "PUT", `${W(workspaceId)}/pages/${slugs[5]}`, {
      parentVersion: 1,
      body: "Texto divergente valor antigo 5.",
    });
    const draft6 = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Gamma proposta",
      body: "Regra gamma valor novo.",
    });
    const chk6 = await call(ana, "POST", `${W(workspaceId)}/pages/${draft6.body.slug}/promotion/check`, {});
    expect(chk6.body.contradictions).toHaveLength(6);
    const prop6 = await call(ana, "POST", `${W(workspaceId)}/pages/${draft6.body.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      expect: { reportHash: chk6.body.reportHash },
      proposals: slugs.map((slug, i) => ({
        slug,
        note: `Fix ${i}`,
        edits: [{ oldStr: `valor antigo ${i}`, newStr: `valor novo ${i}` }],
      })),
    });
    expect([prop6.status, prop6.body.outcome]).toEqual([200, "proposed"]);
    expect(prop6.body.proposals).toHaveLength(6);
  });

  test("S8: concurrent edit turning a neighbor diverged mid-check never duplicates the neighbor or model call", async () => {
    const { workspaceId, ana, beto } = await team();
    const n = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Entrega",
      body: "Prazo entrega 48 horas. [[reply:Conflito de entrega]]",
    });
    await official(workspaceId, n.body.slug as string);
    const draft = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Nova entrega",
      body: "Prazo entrega 72 horas.",
    });

    const search = server.deps.search as unknown as { vectorOn: () => Promise<boolean> };
    const origVectorOn = search.vectorOn.bind(search);
    let flipped = false;
    search.vectorOn = async () => {
      if (!flipped) {
        flipped = true;
        await call(beto, "PUT", `${W(workspaceId)}/pages/${n.body.slug}`, {
          parentVersion: 1,
          body: "Rascunho concorrente.",
        });
      }
      return origVectorOn();
    };
    try {
      const res = await call(ana, "POST", `${W(workspaceId)}/pages/${draft.body.slug}/promotion/check`, {});
      expect(res.status).toBe(200);
      expect(res.body.neighbors.map((x: { slug: string }) => x.slug)).toEqual([n.body.slug]);
      expect(res.body.contradictions).toHaveLength(1);
    } finally {
      search.vectorOn = origVectorOn;
    }
  });

  function wrapVectorSnapshot(idb: typeof server.deps.db, afterVectorSnapshot: () => Promise<void>) {
    const dialect = new PgDialect();
    let sawReadOnlyRepeatable = false;
    let sawHalfvec = false;
    let fired = false;
    const wrapExec = <T extends object>(obj: T, root: boolean): T =>
      new Proxy(obj, {
        get(target, prop) {
          if (prop === "execute") {
            return async (stmt: Parameters<typeof idb.execute>[0]) => {
              const text = typeof stmt === "string" ? stmt : dialect.sqlToQuery(stmt.getSQL()).sql;
              if (text.includes("::halfvec")) {
                sawHalfvec = true;
                return { rows: [] };
              }
              return (target as typeof idb).execute(stmt);
            };
          }
          if (root && prop === "transaction") {
            return async (
              fn: (tx: Parameters<Parameters<typeof idb.transaction>[0]>[0]) => Promise<unknown>,
              config?: Parameters<typeof idb.transaction>[1],
            ) => {
              if (config?.isolationLevel === "repeatable read" && config?.accessMode === "read only") {
                sawReadOnlyRepeatable = true;
              }
              const before = sawHalfvec;
              const res = await idb.transaction((tx) => fn(wrapExec(tx, false)), config);
              if (!before && sawHalfvec && !fired) {
                fired = true;
                await afterVectorSnapshot();
              }
              return res;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    return {
      db: wrapExec(idb, true),
      stats: () => ({ sawReadOnlyRepeatable, sawHalfvec, fired }),
    };
  }

  test("S8: 6 pending pages with the 6th edited after pending query yields uncheckedNeighbors=0 and compares each once", async () => {
    const isolated = await startTestServer();
    try {
      const idb = isolated.deps.db;
      const ana = await signedIn(isolated, "Ana", email("s8-ana"));
      const { workspaceId } = await seedWorkspace(isolated, ana, "S8 Ops");
      const beto = await memberOf(isolated, workspaceId, "Beto", email("s8-beto"));
      const pages = `/api/v1/workspaces/${workspaceId}/wiki/pages`;
      for (let i = 0; i < 6; i++) {
        const item = await call(ana, "POST", pages, { title: `Receita ${i}`, body: "Bolo de chocolate" });
        await call(ana, "POST", `${pages}/${item.body.slug}/promote`, {
          parentVersion: 1,
          resolution: "override",
          reason: "ok",
        });
      }
      const cand = await call(ana, "POST", pages, { title: "Engenharia", body: "Computador" });
      const row = await pageBySlug(idb, { workspaceId, system: true }, cand.body.slug as string);
      await idb.execute(
        sql`alter table search_chunks add column embedding text, add column embedding_model text`,
      );
      await idb.execute(sql`update search_chunks set embed_state = 'pending' where source_kind = 'wiki'`);
      const ordered = await idb
        .select({ slug: schema.knowledgePages.slug })
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.docStatus, "official"))
        .orderBy(desc(schema.knowledgePages.updatedAt), asc(schema.knowledgePages.id));
      expect(ordered).toHaveLength(6);
      const sixth = ordered[5]?.slug ?? "";

      const wrapped = wrapVectorSnapshot(idb, async () => {
        const edit = await call(beto, "PUT", `${pages}/${sixth}`, {
          parentVersion: 2,
          body: "Alterada durante busca",
        });
        expect(edit.status).toBe(200);
        expect(edit.body.officialVersion).toBe(2);
      });
      (isolated.deps.search as unknown as { vectorOn: () => Promise<boolean> }).vectorOn = async () => true;
      const fakeDeps = {
        ...isolated.deps,
        db: wrapped.db,
        testModelFor: async () => () => false,
        config: {
          ...isolated.deps.config,
          search: { ...isolated.deps.config.search, embedder: { kind: "fake" as const } },
        },
      };
      let modelCalls = 0;
      const report = await checkWikiPromotion(
        fakeDeps,
        row,
        { workspaceId, userId: ana.user.id },
        {
          model: async () => ({
            kind: "anthropic",
            keySource: "workspace",
            async *stream() {
              modelCalls++;
              yield {
                type: "turn",
                content: [{ type: "text", text: "NONE" }],
                raw: null,
                stop: "end_turn",
                usage: emptyUsage(),
              };
            },
          }),
        },
      );
      expect(wrapped.stats()).toEqual({ sawReadOnlyRepeatable: true, sawHalfvec: true, fired: true });
      expect(report.neighbors).toHaveLength(6);
      expect(new Set(report.neighbors.map((x) => x.slug)).size).toBe(6);
      expect(modelCalls).toBe(6);
      expect(report.uncheckedNeighbors).toBe(0);
      expect(blocksPromotion(report)).toBe(false);
    } finally {
      await isolated.stop();
    }
  });

  test(
    "S15: 12 pending pages + 5 lexical matches + 11th edited mid-search still counts the 12th and blocks promotePage",
    async () => {
      const isolated = await startTestServer();
      try {
        const idb = isolated.deps.db;
        const ana = await signedIn(isolated, "Ana", email("s15-ana"));
        const { workspaceId } = await seedWorkspace(isolated, ana, "S15 Ops");
        const beto = await memberOf(isolated, workspaceId, "Beto", email("s15-beto"));
        const pages = `/api/v1/workspaces/${workspaceId}/wiki/pages`;
        const slugs: string[] = [];
        for (let i = 0; i < 12; i++) {
          const item = await call(ana, "POST", pages, {
            title: i < 5 ? `Engenharia ${i}` : `Receita ${i}`,
            body: i < 5 ? "Engenharia computador" : "Bolo de chocolate",
          });
          const slug = item.body.slug as string;
          await call(ana, "POST", `${pages}/${slug}/promote`, {
            parentVersion: 1,
            resolution: "override",
            reason: "ok",
          });
          slugs.push(slug);
        }
        for (let i = 0; i < slugs.length; i++) {
          await idb.execute(
            sql`update knowledge_pages set updated_at = now() - (${i} || ' minutes')::interval where slug = ${slugs[i]}`,
          );
        }
        const cand = await call(ana, "POST", pages, { title: "Engenharia nova", body: "Computador" });
        const row = await pageBySlug(idb, { workspaceId, system: true }, cand.body.slug as string);
        await idb.execute(
          sql`alter table search_chunks add column embedding text, add column embedding_model text`,
        );
        await idb.execute(sql`update search_chunks set embed_state = 'pending' where source_kind = 'wiki'`);

        const wrapped = wrapVectorSnapshot(idb, async () => {
          const edit = await call(beto, "PUT", `${pages}/${slugs[10]}`, {
            parentVersion: 2,
            body: "Alterada durante busca",
          });
          expect(edit.status).toBe(200);
          expect(edit.body.officialVersion).toBe(2);
        });
        (isolated.deps.search as unknown as { vectorOn: () => Promise<boolean> }).vectorOn = async () => true;
        const fakeDeps = {
          ...isolated.deps,
          db: wrapped.db,
          testModelFor: async () => () => false,
          config: {
            ...isolated.deps.config,
            search: { ...isolated.deps.config.search, embedder: { kind: "fake" as const } },
          },
          runtime: {
            ...isolated.deps.runtime,
            providerForWorkspace: async () => ({
              kind: "anthropic" as const,
              keySource: "workspace" as const,
              async *stream() {
                yield {
                  type: "turn" as const,
                  content: [{ type: "text" as const, text: "NONE" }],
                  raw: null,
                  stop: "end_turn" as const,
                  usage: emptyUsage(),
                };
              },
            }),
          },
        };
        const outcome = await promotePage(fakeDeps, {
          row,
          me: { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" },
          parentVersion: 1,
        });
        expect(wrapped.stats()).toEqual({ sawReadOnlyRepeatable: true, sawHalfvec: true, fired: true });
        expect(outcome.outcome).toBe("conflicts");
        if (outcome.outcome === "conflicts") {
          expect(outcome.report.neighbors).toHaveLength(11);
          expect(new Set(outcome.report.neighbors.map((x) => x.slug)).size).toBe(11);
          expect(outcome.report.neighbors.map((x) => x.slug)).toContain(slugs[10] ?? "");
          expect(outcome.report.neighbors.map((x) => x.slug)).not.toContain(slugs[11] ?? "");
          expect(outcome.report.uncheckedNeighbors).toBe(1);
        }
        const after = await pageBySlug(idb, { workspaceId, system: true }, cand.body.slug as string);
        expect(after).toMatchObject({ docStatus: "draft", version: 1, officialVersion: null });
      } finally {
        await isolated.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "S16: 6 working pages embedded after vector search but before final COUNT(*) still yield uncheckedNeighbors=1 and block promotePage",
    async () => {
      const isolated = await startTestServer();
      try {
        const idb = isolated.deps.db;
        const ana = await signedIn(isolated, "Ana", email("s16-ana"));
        const { workspaceId } = await seedWorkspace(isolated, ana, "S16 Ops");
        const pages = `/api/v1/workspaces/${workspaceId}/wiki/pages`;
        const slugs: string[] = [];
        for (let i = 0; i < 6; i++) {
          const item = await call(ana, "POST", pages, { title: `Receita ${i}`, body: "Bolo de chocolate" });
          const slug = item.body.slug as string;
          await call(ana, "POST", `${pages}/${slug}/promote`, {
            parentVersion: 1,
            resolution: "override",
            reason: "ok",
          });
          slugs.push(slug);
        }
        for (let i = 0; i < slugs.length; i++) {
          await idb.execute(
            sql`update knowledge_pages set updated_at = now() - (${i} || ' minutes')::interval where slug = ${slugs[i]}`,
          );
        }
        const cand = await call(ana, "POST", pages, { title: "Engenharia", body: "Computador" });
        const row = await pageBySlug(idb, { workspaceId, system: true }, cand.body.slug as string);
        await idb.execute(
          sql`alter table search_chunks add column embedding text, add column embedding_model text`,
        );
        await idb.execute(sql`update search_chunks set embed_state = 'working' where source_kind = 'wiki'`);

        const activeKey = embedderStorageKey(fakeEmbedder());
        const wrapped = wrapVectorSnapshot(idb, async () => {
          await idb.execute(
            sql`update search_chunks set embedding = '[0.1]', embedding_model = ${activeKey}, embed_state = 'done' where source_kind = 'wiki'`,
          );
        });
        (isolated.deps.search as unknown as { vectorOn: () => Promise<boolean> }).vectorOn = async () => true;
        let modelCalls = 0;
        const fakeDeps = {
          ...isolated.deps,
          db: wrapped.db,
          testModelFor: async () => () => false,
          config: {
            ...isolated.deps.config,
            search: { ...isolated.deps.config.search, embedder: { kind: "fake" as const } },
          },
          runtime: {
            ...isolated.deps.runtime,
            providerForWorkspace: async () => ({
              kind: "anthropic" as const,
              keySource: "workspace" as const,
              async *stream() {
                modelCalls++;
                yield {
                  type: "turn" as const,
                  content: [{ type: "text" as const, text: "NONE" }],
                  raw: null,
                  stop: "end_turn" as const,
                  usage: emptyUsage(),
                };
              },
            }),
          },
        };
        const outcome = await promotePage(fakeDeps, {
          row,
          me: { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" },
          parentVersion: 1,
        });
        expect(wrapped.stats()).toEqual({ sawReadOnlyRepeatable: true, sawHalfvec: true, fired: true });
        expect(modelCalls).toBe(5);
        expect(outcome.outcome).toBe("conflicts");
        if (outcome.outcome === "conflicts") {
          expect(outcome.report.neighbors).toHaveLength(5);
          expect(outcome.report.neighbors.map((x) => x.slug)).not.toContain(slugs[5] ?? "");
          expect(outcome.report.uncheckedNeighbors).toBe(1);
        }
        const after = await pageBySlug(idb, { workspaceId, system: true }, cand.body.slug as string);
        expect(after).toMatchObject({ docStatus: "draft", version: 1, officialVersion: null });
      } finally {
        await isolated.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test("S12: proposal targetVersion rejects stale diverged tip with 409 without writing, allows current version, and never blocks plain override", async () => {
    const { workspaceId, ana, beto } = await team();
    const target = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Politica prazo",
      body: "Prazo de entrega 48 horas. [[reply:Prazo oficial 48h conflita com 120h]]",
    });
    const slug = target.body.slug as string;
    const promoted = await call(ana, "POST", `${W(workspaceId)}/pages/${slug}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "seed",
    });
    expect(promoted.body.outcome).toBe("promoted");
    const v3 = await call(beto, "PUT", `${W(workspaceId)}/pages/${slug}`, {
      parentVersion: 2,
      body: "Novo prazo em análise.",
    });
    expect(v3.body).toMatchObject({ version: 3, officialVersion: 2 });

    const cand = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Prazo estendido",
      body: "Prazo de entrega 120 horas.",
    });
    const chk = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promotion/check`, {});
    expect(chk.body.contradictions[0]).toMatchObject({
      page: { slug, version: 2, currentVersion: 3 },
    });

    const v4 = await call(beto, "PUT", `${W(workspaceId)}/pages/${slug}`, {
      parentVersion: 3,
      body: "Novo prazo só para reembolso.",
    });
    expect(v4.body).toMatchObject({ version: 4, officialVersion: 2 });

    const stale = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      expect: { reportHash: chk.body.reportHash },
      proposals: [
        {
          slug,
          targetVersion: 3,
          note: "Ajustar prazo",
          edits: [{ oldStr: "Novo prazo", newStr: "Prazo 120h" }],
        },
      ],
    });
    expect([stale.status, stale.body.error.code]).toEqual([409, "wiki.official.changed"]);
    const targetRow = await rowOf(workspaceId, slug);
    const beforeAnns = await db()
      .select()
      .from(schema.pageAnnotations)
      .where(eq(schema.pageAnnotations.pageId, targetRow.id));
    expect(beforeAnns).toEqual([]);

    const chk2 = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promotion/check`, {});
    expect(chk2.body.contradictions[0]).toMatchObject({
      page: { slug, version: 2, currentVersion: 4 },
    });
    const ok = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promote`, {
      parentVersion: 1,
      resolution: "propose",
      expect: { reportHash: chk2.body.reportHash },
      proposals: [
        {
          slug,
          targetVersion: 4,
          note: "Ajustar prazo",
          edits: [{ oldStr: "Novo prazo", newStr: "Prazo 120h" }],
        },
      ],
    });
    expect([ok.status, ok.body.outcome]).toEqual([200, "proposed"]);
    const afterAnns = await db()
      .select()
      .from(schema.pageAnnotations)
      .where(eq(schema.pageAnnotations.pageId, targetRow.id));
    expect(afterAnns).toHaveLength(1);
    expect(afterAnns[0]?.parentVersion).toBe(4);

    await call(beto, "PUT", `${W(workspaceId)}/pages/${slug}`, {
      parentVersion: 4,
      body: "Rascunho v5",
    });
    const override = await call(ana, "POST", `${W(workspaceId)}/pages/${cand.body.slug}/promote`, {
      parentVersion: 1,
      resolution: "override",
      reason: "Aprovado mesmo com rascunho vizinho em v5",
      expect: { reportHash: chk2.body.reportHash },
    });
    expect([override.status, override.body.outcome]).toEqual([200, "promoted"]);
  });

  test("agentEdits ACL: atomic mixed sectorId+agentEdits PATCH, governor rules, and active official protection", async () => {
    const { workspaceId, ana, beto, caio } = await team();
    const sales = await sector(workspaceId, "Sales", [
      { who: beto, role: "lead" },
      { who: caio, role: "member" },
    ]);
    const ops = await sector(workspaceId, "Ops", [
      { who: beto, role: "member" },
      { who: caio, role: "lead" },
    ]);

    const adminDraft = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Admin draft",
      body: "Initial",
      sectorId: null,
    });
    const PAdmin = `${W(workspaceId)}/pages/${adminDraft.body.slug}`;
    expect((await call(ana, "GET", PAdmin)).body.agentEditsEditable).toBe(true);
    expect((await call(beto, "GET", PAdmin)).body.agentEditsEditable).toBe(false);
    const mixed = await call(beto, "PATCH", `${PAdmin}/meta`, {
      parentVersion: 1,
      sectorId: sales,
      agentEdits: "propose",
    });
    expect([mixed.status, mixed.body.error.code]).toEqual([403, "wiki.agent_edits.owner"]);
    const afterMixed = await rowOf(workspaceId, adminDraft.body.slug);
    expect([afterMixed.sectorId, afterMixed.agentEdits, afterMixed.version]).toEqual([null, "direct", 1]);

    const opsDraft = await call(ana, "POST", `${W(workspaceId)}/pages`, {
      title: "Ops draft",
      body: "Ops",
      sectorId: ops,
    });
    const POps = `${W(workspaceId)}/pages/${opsDraft.body.slug}`;
    expect((await call(caio, "GET", POps)).body.agentEditsEditable).toBe(true);
    expect((await call(beto, "GET", POps)).body.agentEditsEditable).toBe(false);
    const mixedOps = await call(beto, "PATCH", `${POps}/meta`, {
      parentVersion: 1,
      sectorId: sales,
      agentEdits: "propose",
    });
    expect([mixedOps.status, mixedOps.body.error.code]).toEqual([403, "wiki.agent_edits.owner"]);
    const afterMixedOps = await rowOf(workspaceId, opsDraft.body.slug);
    expect([afterMixedOps.sectorId, afterMixedOps.agentEdits, afterMixedOps.version]).toEqual([
      ops,
      "direct",
      1,
    ]);

    const caioSet = await call(caio, "PATCH", `${POps}/meta`, { parentVersion: 1, agentEdits: "propose" });
    expect([caioSet.status, caioSet.body.agentEdits]).toEqual([200, "propose"]);

    const mine = await call(beto, "POST", `${W(workspaceId)}/pages`, {
      title: "Beto handbook",
      body: "v1",
      sectorId: ops,
    });
    const PMine = `${W(workspaceId)}/pages/${mine.body.slug}`;
    expect((await call(beto, "GET", PMine)).body.agentEditsEditable).toBe(true);
    expect((await call(caio, "GET", PMine)).body.agentEditsEditable).toBe(true);
    expect((await call(ana, "GET", PMine)).body.agentEditsEditable).toBe(true);
    const betoOwn = await call(beto, "PATCH", `${PMine}/meta`, { parentVersion: 1, agentEdits: "propose" });
    expect([betoOwn.status, betoOwn.body.agentEdits]).toEqual([200, "propose"]);

    const promo = await call(caio, "POST", `${PMine}/promote`, { parentVersion: 1 });
    expect(promo.status).toBe(200);
    expect((await call(beto, "GET", PMine)).body.agentEditsEditable).toBe(false);
    expect((await call(caio, "GET", PMine)).body.agentEditsEditable).toBe(true);
    expect((await call(ana, "GET", PMine)).body.agentEditsEditable).toBe(true);
    const betoOnOfficial = await call(beto, "PATCH", `${PMine}/meta`, {
      parentVersion: 2,
      agentEdits: "direct",
    });
    expect([betoOnOfficial.status, betoOnOfficial.body.error.code]).toEqual([403, "wiki.official.governor"]);

    const diverged = await call(beto, "PUT", PMine, { parentVersion: 2, body: "v3 in review" });
    expect([diverged.status, diverged.body.docStatus, diverged.body.officialVersion]).toEqual([
      200,
      "draft",
      2,
    ]);
    expect((await call(beto, "GET", PMine)).body.agentEditsEditable).toBe(false);
    const betoInReview = await call(beto, "PATCH", `${PMine}/meta`, {
      parentVersion: 3,
      agentEdits: "direct",
    });
    expect([betoInReview.status, betoInReview.body.error.code]).toEqual([403, "wiki.official.governor"]);

    const moved = await call(ana, "PATCH", `${PMine}/meta`, { parentVersion: 3, sectorId: sales });
    expect([moved.status, moved.body.version, moved.body.officialVersion]).toEqual([200, 4, 2]);
    expect((await call(beto, "GET", PMine)).body.agentEditsEditable).toBe(false);
    expect((await call(caio, "GET", PMine)).body.agentEditsEditable).toBe(false);
    expect((await call(ana, "GET", PMine)).body.agentEditsEditable).toBe(true);
    expect(
      (await call(beto, "PATCH", `${PMine}/meta`, { parentVersion: 4, agentEdits: "direct" })).status,
    ).toBe(403);
    expect(
      (await call(caio, "PATCH", `${PMine}/meta`, { parentVersion: 4, agentEdits: "direct" })).status,
    ).toBe(403);

    const archived = await call(ana, "PATCH", `${PMine}/meta`, {
      parentVersion: 4,
      docStatus: "archived",
      sectorId: ops,
    });
    expect([archived.status, archived.body.docStatus]).toEqual([200, "archived"]);
    expect((await call(beto, "GET", PMine)).body.agentEditsEditable).toBe(false);
    expect((await call(caio, "GET", PMine)).body.agentEditsEditable).toBe(true);
    const betoArchived = await call(beto, "PATCH", `${PMine}/meta`, {
      parentVersion: 5,
      agentEdits: "direct",
    });
    expect([betoArchived.status, betoArchived.body.error.code]).toEqual([403, "wiki.official.governor"]);
    const caioArchived = await call(caio, "PATCH", `${PMine}/meta`, {
      parentVersion: 5,
      agentEdits: "direct",
    });
    expect([caioArchived.status, caioArchived.body.agentEdits]).toEqual([200, "direct"]);
  });
});
