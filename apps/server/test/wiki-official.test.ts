// The official wiki on PGlite: document fields and who may change them, the promotion with its check (broken
// links, an official neighbor the search finds without a [[link]], the owner's override and proposals), the
// writer inside a caller's transaction, the compiled external FAQ and the knowledge watchers over a Base. The
// vector leg of the search needs pgvector: `wiki-pgvector.test.ts` proves it on a real Postgres.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { pageBySlug } from "../src/wiki";
import { compileExternalFaqPackage, wikiTxWriter } from "../src/wiki-official";
import { checkWatchersForDatabase } from "../src/wiki-watchers";
import { basesApi } from "./bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { wikiApi } from "./wiki-api";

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

/** Makes a page official without the check (the fixture of a page that already went through it). */
async function official(workspaceId: string, slug: string) {
  const row = await rowOf(workspaceId, slug);
  await db()
    .update(schema.knowledgePages)
    .set({ docStatus: "official" })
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

    // Caio isn't in Sales: neither a new page nor a move puts a page there.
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
    // Official only through the promotion.
    const sneak = await call(caio, "PATCH", `${W(workspaceId)}/pages/${mine.body.slug}/meta`, {
      parentVersion: 1,
      docStatus: "official",
    });
    expect(sneak.status).toBe(400);
  });

  test("every version and every change of status records wiki.page_updated with ids only", async () => {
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
      ["doc_changed", 2, null],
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
      page: { docStatus: "official" },
    });
    const again = await call(ana, "POST", `${W(workspaceId)}/pages/${global.slug}/promote`, {
      parentVersion: 1,
    });
    expect(again.status).toBe(409);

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

    // An official page's fields are the governor's: Caio can't archive it, Beto can.
    const archive = { parentVersion: 1, docStatus: "archived" };
    expect(
      (await call(caio, "PATCH", `${W(workspaceId)}/pages/${local.body.slug}/meta`, archive)).status,
    ).toBe(403);
    const archived = await call(beto, "PATCH", `${W(workspaceId)}/pages/${local.body.slug}/meta`, archive);
    expect(archived.body.docStatus).toBe("archived");
  });

  test("conflicts block until the owner overrides with a reason, proposes, or cancels; private pages never show", async () => {
    const { workspaceId, ana, beto } = await team();
    const wiki = wikiApi(ana.browser);
    // An official refund rule, unlinked from the draft, that the fake model is told contradicts it.
    await wiki.createWikiPage(workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(workspaceId, "refund-rule");
    // An official page Ana reads but Beto doesn't, with the same words.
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
    expect(blocked.body.report.modelChecked).toBe(true);
    expect((await rowOf(workspaceId, draft.slug)).docStatus).toBe("draft");

    // Beto (an admin now, to promote) still never sees the page he doesn't read.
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

    // Proposals go only to the pages in conflict, and the draft stays a draft.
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

  test("two owners override blocked promotions of pages that link each other at the same time: both commit", async () => {
    const { workspaceId, ana, beto } = await team();
    const ops = await sector(workspaceId, "Ops", [{ who: beto, role: "lead" }]);
    // Each links the other and a page that doesn't exist: both are blocked, both need the override.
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
    for (let round = 0; round < 3; round++) {
      const [ra, rb] = await Promise.all([
        call(ana, "POST", `${W(workspaceId)}/pages/${a.slug}/promote`, override),
        call(beto, "POST", `${W(workspaceId)}/pages/${b.body.slug}/promote`, override),
      ]);
      expect([ra.status, rb.status]).toEqual([200, 200]);
      expect([ra.body.exception, rb.body.exception]).toEqual([true, true]);
      for (const [who, slug] of [
        [ana, a.slug],
        [beto, b.body.slug],
      ] as const)
        await call(who, "PATCH", `${W(workspaceId)}/pages/${slug}/meta`, {
          parentVersion: 1,
          docStatus: "draft",
        });
    }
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

    // The same checks as the wiki: a member can't archive an official page, a stale version is refused.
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

    // It holds again, then breaks again: one more event.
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
    // Paused, it doesn't check.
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

    // A sector's watcher: Caio isn't in Sales; Beto is.
    expect((await watch(caio, { sectorId: sales })).status).toBe(403);
    const mine = await watch(beto, { sectorId: sales });
    expect(mine.status).toBe(201);
    // Only who created it, an admin or the lead changes it.
    expect((await call(caio, "DELETE", `${W(workspaceId)}/watchers/${mine.body.id}`)).status).toBe(403);
    expect((await call(ana, "DELETE", `${W(workspaceId)}/watchers/${mine.body.id}`)).status).toBe(204);

    // A database of another workspace is 404; a sector page must match the database's sector.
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
