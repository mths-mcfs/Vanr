// The Principal Agent's knowledge tools on the real server (PGlite), called as the runtime calls them (`runTool`,
// with the gate): a Base built in conversation and read back from the database, a column that never overwrites a
// schema saved meanwhile, Bases and watchers that answer only to who reaches them, and the promotion of a wiki page,
// which always asks the person who asked, is never remembered, and gets that far only for a governor.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { gate } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../../test/harness";
import { call as route } from "../../../test/route-calls";
import { memberOf, type Person, seedWorkspace } from "../../../test/seed";
import { racing, seedAgent, toolRun } from "../../../test/tool-run";
import { wikiApi } from "../../../test/wiki-api";
import { type AgentRow, lockPrincipal, takePrincipal } from "../../agents";
import { createDatabase } from "../../bases/write";
import { openDm } from "../../channels";
import type { RunningServer } from "../../server";
import { type ApprovalRequest, planOf, type ToolContext, type ToolDef } from "../tools";
import { knowledgeTools } from "./knowledge";

const { agents, dbDatabases, dbTables, dbViews, knowledgePages, knowledgeWatchers, sectors, sectorMembers } =
  schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@knowledge-tools.test`;
const db = () => server.deps.db;
const W = (ws: string) => `/api/v1/workspaces/${ws}/wiki`;

async function makePrimary(agent: AgentRow): Promise<AgentRow> {
  return db().transaction(async (tx) => {
    await lockPrincipal(tx, agent.workspaceId);
    await takePrincipal(tx, agent.workspaceId, agent.id);
    const [row] = await tx.select().from(agents).where(eq(agents.id, agent.id));
    if (!row) throw new Error("agent gone");
    return row;
  });
}

/** Ana owns the workspace; Beto leads Sales; Carla is in no sector. Lia is the Principal Agent. */
async function world() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const carla = await memberOf(server, workspaceId, "Carla", email("carla"));
  const sales = newId("sec");
  await db()
    .insert(sectors)
    .values({ id: sales, workspaceId, name: "Sales", slug: `sales-${++n}` });
  await db()
    .insert(sectorMembers)
    .values({ workspaceId, sectorId: sales, userId: beto.user.id, role: "lead" });
  const [salesRow] = await db().select().from(sectors).where(eq(sectors.id, sales));
  const lia = await makePrimary(await seedAgent(server, workspaceId, ana, { channels: [general] }));
  const tools = knowledgeTools();
  const session = async (asker: Person) => {
    const dm = await openDm(db(), {
      workspaceId,
      userId: asker.user.id,
      other: { type: "agent", id: lia.id },
    });
    return toolRun(server, { workspaceId, agent: lia, channelId: dm, asker, tools });
  };
  const as = async (asker: Person) => (await session(asker)).call;
  return { workspaceId, ana, beto, carla, sales, salesSlug: salesRow?.slug ?? "", lia, tools, session, as };
}

const tableOf = async (databaseId: string) => {
  const [t] = await db().select().from(dbTables).where(eq(dbTables.databaseId, databaseId));
  if (!t) throw new Error("no table");
  return t;
};
const baseId = (text: string) => /Base (dbs_\w+)/.exec(text)?.[1] ?? "";

/** Makes a page official without the check (a page that already went through it). */
const official = (workspaceId: string, slug: string) =>
  db()
    .update(knowledgePages)
    .set({ docStatus: "official" })
    .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.slug, slug)));
const pageRow = async (workspaceId: string, slug: string) => {
  const [p] = await db()
    .select()
    .from(knowledgePages)
    .where(and(eq(knowledgePages.workspaceId, workspaceId), eq(knowledgePages.slug, slug)));
  if (!p) throw new Error("no page");
  return p;
};

describe("knowledge tools: Bases built in conversation", () => {
  test(
    "live: create_base -> add_base_column -> create_base_view -> create_knowledge_watcher -> list_knowledge_watchers",
    async () => {
      const w = await world();
      const beto = await w.as(w.beto);
      const made = await beto("create_base", {
        title: "Leads",
        sector: w.salesSlug,
        columns: [
          { name: "Stage", type: "select", options: ["New", "Won"] },
          { name: "Value", type: "number" },
        ],
      });
      expect(made.isError).toBe(false);
      const id = baseId(made.content);
      const [base] = await db().select().from(dbDatabases).where(eq(dbDatabases.id, id));
      expect(base).toMatchObject({
        title: "Leads",
        sectorId: w.sales,
        createdBy: { type: "person", id: w.beto.user.id },
      });
      const t1 = await tableOf(id);
      expect(t1.defs.map((d) => [d.name, d.type])).toEqual([
        ["Name", "text"],
        ["Stage", "select"],
        ["Value", "number"],
      ]);
      expect(made.content).toContain(`schema version ${t1.schemaVersion}`);

      const added = await beto("add_base_column", {
        base: "leads",
        column: { name: "Closed on", type: "date" },
        schemaVersion: t1.schemaVersion,
      });
      expect(added.isError).toBe(false);
      const t2 = await tableOf(id);
      expect(t2.schemaVersion).toBe(t1.schemaVersion + 1);
      // Every column read stays as it was, ids included; the new one comes last.
      expect(t2.defs.slice(0, 3)).toEqual(t1.defs);
      expect(t2.defs.map((d) => d.name)).toEqual(["Name", "Stage", "Value", "Closed on"]);

      const view = await beto("create_base_view", {
        base: id,
        name: "Pipeline",
        type: "board",
        groupBy: "Stage",
        filter: { prop: "Stage", op: "neq", value: "Won" },
        sorts: [{ column: "Value", dir: "desc" }],
      });
      expect(view.isError).toBe(false);
      const stage = t2.defs.find((d) => d.name === "Stage");
      const value = t2.defs.find((d) => d.name === "Value");
      const won = stage?.options?.find((o) => o.name === "Won");
      const [board] = await db()
        .select()
        .from(dbViews)
        .where(and(eq(dbViews.databaseId, id), eq(dbViews.name, "Pipeline")));
      expect(board).toMatchObject({ type: "board", tableId: t2.id });
      expect(board?.config).toMatchObject({
        groupBy: { prop: stage?.id },
        filter: { prop: stage?.id, op: "neq", value: won?.id },
        sorts: [{ prop: value?.id, dir: "desc" }],
      });

      const watch = await beto("create_knowledge_watcher", {
        name: "Pipeline never empty",
        base: id,
        sector: w.salesSlug,
        agg: "sum",
        column: "Value",
        op: "gte",
        value: 0,
      });
      expect(watch.isError).toBe(false);
      const [kw] = await db().select().from(knowledgeWatchers).where(eq(knowledgeWatchers.databaseId, id));
      expect(kw).toMatchObject({
        sectorId: w.sales,
        query: { tableId: t2.id, agg: "sum", prop: value?.id, filter: null },
        assertion: { op: "gte", value: 0 },
        createdBy: { type: "person", id: w.beto.user.id },
      });

      const listed = (await beto("list_knowledge_watchers", { base: "Leads" })).content;
      expect(listed).toContain(`${kw?.id} · "Pipeline never empty" · active · Base "Leads"`);
      expect(listed).toContain("sum(Value) gte 0");
    },
    SERVER_TEST_MS,
  );

  test(
    "add_base_column keeps the schema version: a stale version or a save in between refuses and saves nothing",
    async () => {
      const w = await world();
      const { call } = await w.session(w.ana);
      const id = baseId((await call("create_base", { title: "Stock" })).content);
      const before = await tableOf(id);

      const stale = await call("add_base_column", {
        base: id,
        column: { name: "Qty", type: "number" },
        schemaVersion: before.schemaVersion + 1,
      });
      expect(stale.isError).toBe(true);
      expect(stale.content).toContain("nothing was saved");
      expect(await tableOf(id)).toMatchObject({ schemaVersion: before.schemaVersion, defs: before.defs });

      // Someone saves the columns after the tool read them and before its write: refused, theirs stays.
      const theirs = { id: "prop_theirs", name: "Theirs", type: "text" as const };
      const raced = racing(server, () =>
        db()
          .update(dbTables)
          .set({ defs: [...before.defs, theirs], schemaVersion: before.schemaVersion + 1 })
          .where(eq(dbTables.id, before.id)),
      );
      const lost = await call(
        "add_base_column",
        { base: id, column: { name: "Qty", type: "number" } },
        {
          deps: raced,
        },
      );
      expect(lost.isError).toBe(true);
      expect(lost.content).toContain("Someone changed the columns");
      const after = await tableOf(id);
      expect(after.schemaVersion).toBe(before.schemaVersion + 1);
      expect(after.defs.map((d) => d.name)).toEqual([...before.defs.map((d) => d.name), "Theirs"]);

      const dup = await call("add_base_column", { base: id, column: { name: "theirs", type: "number" } });
      expect(dup.isError).toBe(true);
      expect((await tableOf(id)).schemaVersion).toBe(after.schemaVersion);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a sector's Base, a private page's Base and a trashed page's Base answer as missing to who doesn't reach them",
    async () => {
      const w = await world();
      const ana = await w.as(w.ana);
      const beto = await w.as(w.beto);
      const carla = await w.as(w.carla);
      const salesBase = baseId(
        (
          await beto("create_base", {
            title: "Deals",
            sector: w.salesSlug,
            columns: [{ name: "Amount", type: "number" }],
          })
        ).content,
      );
      // Carla is in no sector: no Base in Sales, no write to Sales's Base, no watcher on it.
      const intoSales = await carla("create_base", { title: "Mine", sector: w.salesSlug });
      expect(intoSales.content).toContain("not found");
      const write = await carla("add_base_column", { base: salesBase, column: { name: "X", type: "text" } });
      expect([write.isError, write.content]).toEqual([true, `Base ${salesBase} not found.`]);
      expect((await carla("create_base_view", { base: "Deals", name: "All", type: "table" })).isError).toBe(
        true,
      );
      const watch = await carla("create_knowledge_watcher", {
        name: "Peek",
        base: salesBase,
        agg: "count",
        op: "gte",
        value: 0,
      });
      expect(watch.content).toBe(`Base ${salesBase} not found.`);
      expect((await tableOf(salesBase)).defs.map((d) => d.name)).toEqual(["Name", "Amount"]);
      expect(await db().select().from(dbViews).where(eq(dbViews.databaseId, salesBase))).toHaveLength(1);

      // Ana's Base inside a page only she reads.
      const wiki = wikiApi(w.ana.browser);
      const secret = await wiki.setWikiPageAccess(
        w.workspaceId,
        (await wiki.createWikiPage(w.workspaceId, { title: "Payroll", body: "Salaries." })).slug,
        {
          kind: "private",
          userIds: [w.ana.user.id],
          agentIds: [],
        },
      );
      const payrollOut = await ana("create_base", { title: "Payroll", page: secret.slug });
      const payroll = baseId(payrollOut.content);
      expect(payroll).not.toBe("");
      const asBeto = await beto("add_base_column", {
        base: payroll,
        column: { name: "Bonus", type: "number" },
      });
      expect(asBeto.content).toBe(`Base ${payroll} not found.`);
      // Beto can't put a Base inside it either.
      expect((await beto("create_base", { title: "Spy", page: secret.slug })).isError).toBe(true);
      // A linked Base Beto may read doesn't open the private source to him.
      const linked = await createDatabase(server.deps, {
        workspaceId: w.workspaceId,
        title: "Payroll mirror",
        linkedTableId: (await tableOf(payroll)).id,
        actor: { type: "person", id: w.ana.user.id },
      });
      const mirror = await beto("create_knowledge_watcher", {
        name: "Mirror",
        base: linked.id,
        agg: "count",
        op: "gte",
        value: 0,
      });
      expect(mirror.content).toBe(`Base ${linked.id} not found.`);
      expect(
        (await ana("add_base_column", { base: payroll, column: { name: "Bonus", type: "number" } })).isError,
      ).toBe(false);

      // Once its page is in the trash, the Base answers as missing even to its owner.
      await db()
        .update(knowledgePages)
        .set({ deletedAt: new Date() })
        .where(eq(knowledgePages.slug, secret.slug));
      const trashed = await ana("add_base_column", {
        base: payroll,
        column: { name: "Tax", type: "number" },
      });
      expect(trashed.content).toBe(`Base ${payroll} not found.`);
      expect(
        await db().select().from(knowledgeWatchers).where(eq(knowledgeWatchers.workspaceId, w.workspaceId)),
      ).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: list_knowledge_watchers never shows a watcher on a private page, a trashed page or another sector",
    async () => {
      const w = await world();
      const ana = await w.as(w.ana);
      const beto = await w.as(w.beto);
      const wiki = wikiApi(w.ana.browser);
      const open = baseId((await ana("create_base", { title: "Orders" })).content);
      const premise = await wiki.createWikiPage(w.workspaceId, {
        title: "Order premise",
        body: "Orders flow.",
      });
      const hidden = await wiki.setWikiPageAccess(
        w.workspaceId,
        (
          await wiki.createWikiPage(w.workspaceId, {
            title: "Board premise",
            body: "Board only.",
          })
        ).slug,
        {
          kind: "private",
          userIds: [w.ana.user.id],
          agentIds: [],
        },
      );
      const salesBase = baseId((await beto("create_base", { title: "Quotes", sector: w.salesSlug })).content);
      const watch = (name: string, base: string, page?: string) =>
        ana("create_knowledge_watcher", { name, base, page, agg: "count", op: "gte", value: 0 });
      for (const out of [
        await watch("Open", open),
        await watch("On premise", open, premise.slug),
        await watch("On board", open, hidden.slug),
        await watch("In sales", salesBase),
      ])
        expect([out.isError, out.content]).toEqual([false, out.content]);

      const names = async (who: Person) =>
        [
          ...(await (await w.as(who))("list_knowledge_watchers", {})).content.matchAll(/"([^"]+)" · active/g),
        ].map((m) => m[1]);
      expect((await names(w.ana)).sort()).toEqual(["In sales", "On board", "On premise", "Open"]);
      expect((await names(w.beto)).sort()).toEqual(["In sales", "On premise", "Open"]);
      expect((await names(w.carla)).sort()).toEqual(["On premise", "Open"]);
      await db()
        .update(knowledgePages)
        .set({ deletedAt: new Date() })
        .where(eq(knowledgePages.id, (await pageRow(w.workspaceId, premise.slug)).id));
      expect((await names(w.carla)).sort()).toEqual(["Open"]);
      const byPage = await (await w.as(w.carla))("list_knowledge_watchers", { page: hidden.slug });
      expect(byPage.isError).toBe(true);
      expect(byPage.content).not.toContain("On board");
    },
    SERVER_TEST_MS,
  );
});

describe("knowledge tools: promote_wiki_page (S1)", () => {
  /** A draft no official page contradicts. */
  const cleanDraft = async (w: Awaited<ReturnType<typeof world>>) =>
    (
      await wikiApi(w.ana.browser).createWikiPage(w.workspaceId, {
        title: "Uniforms",
        body: "Aprons are washed every Tuesday.",
      })
    ).slug;

  /** A draft that an official page contradicts (the fake model is told so). */
  async function conflictedDraft(w: Awaited<ReturnType<typeof world>>) {
    const wiki = wikiApi(w.ana.browser);
    await wiki.createWikiPage(w.workspaceId, {
      title: "Refund rule",
      body: "Refunds are accepted within 30 days of purchase. [[reply:Refund rule says 30 days; the draft says 7 days]]",
    });
    await official(w.workspaceId, "refund-rule");
    return (
      await wiki.createWikiPage(w.workspaceId, {
        title: "Refund window",
        body: "Refunds are accepted within 7 days of purchase.",
      })
    ).slug;
  }

  const toolNamed = (w: Awaited<ReturnType<typeof world>>, name: string) =>
    w.tools.find((t) => t.name === name) as ToolDef<unknown>;

  test(
    "plan asks a person with policy and no rule: gate() says ask, the request is not rememberable, a standing rule is never consulted",
    async () => {
      const w = await world();
      const clean = await cleanDraft(w);
      const { ctx, call } = await w.session(w.ana);
      const tool = toolNamed(w, "promote_wiki_page");

      // Through runTool: one request, with nothing to remember, even with a standing rule that would match anything.
      const asked: ApprovalRequest[] = [];
      let consulted = 0;
      const over = (decide: "approved" | "rejected"): Partial<ToolContext> => ({
        async standingRule() {
          consulted++;
          return { id: "rule_any" };
        },
        async requestApproval(req) {
          asked.push(req);
          return { id: `apr_${asked.length}`, decision: decide, reason: null, byName: "Ana" };
        },
      });
      const rejected = await call("promote_wiki_page", { page: clean }, over("rejected"));
      expect(rejected.isError).toBe(true);
      expect(asked[0]).toMatchObject({
        tool: "promote_wiki_page",
        gateReason: "policy",
        rule: null,
        effect: "K2",
      });
      expect(asked[0]?.preview.body).toContain("Check found no conflicts.");
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("draft");

      const promoted = await call("promote_wiki_page", { page: clean }, over("approved"));
      expect(promoted.isError).toBe(false);
      expect(promoted.content).toContain("is official now");
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("official");
      expect(asked).toHaveLength(2);
      expect(asked.every((a) => a.rule === null)).toBe(true);
      expect(consulted).toBe(0);

      // A conflicting official page: the preview names it, and the gate still asks.
      const conflicted = await conflictedDraft(w);
      const plan = await planOf(ctx(), tool, { page: conflicted });
      expect(plan.policy).toBe("ask");
      expect(plan.rule).toBeUndefined();
      expect(plan.effect).toBe("K2");
      expect(plan.preview.body).toContain(
        'Contradicts "Refund rule" (refund-rule): Refund rule says 30 days',
      );
      expect(plan.preview.body).toContain("Not promoted while these conflicts stand");
      const decision = gate(ctx().risk, {
        tool: tool.name,
        effect: plan.effect,
        destination: plan.destination,
        raises: plan.raises,
        policy: plan.policy,
        input: plan.payload,
        preview: plan.preview,
      });
      expect(decision).toMatchObject({ kind: "ask", reason: "policy", effect: "K2" });

      // Approved without override, the conflict still stops it; with override and a reason it goes through.
      const stopped = await call("promote_wiki_page", { page: conflicted }, over("approved"));
      expect(stopped.isError).toBe(true);
      expect(stopped.content).toContain("was not promoted");
      expect((await pageRow(w.workspaceId, conflicted)).docStatus).toBe("draft");
      const forced = await call(
        "promote_wiki_page",
        { page: conflicted, override: true, reason: "The 7-day window replaces the old rule" },
        over("approved"),
      );
      expect(forced.content).toContain("promoted over its conflicts");
      expect((await pageRow(w.workspaceId, conflicted)).docStatus).toBe("official");

      // `run` never promotes without a person's approval, whatever the gate said.
      const third = await wikiApi(w.ana.browser).createWikiPage(w.workspaceId, {
        title: "Ovens",
        body: "Clean ovens nightly.",
      });
      const planned = await planOf(ctx(), tool, { page: third.slug });
      const unapproved = await tool.run(
        ctx(),
        { page: third.slug },
        { payload: planned.payload, approved: false },
      );
      expect(typeof unapproved === "string" ? unapproved : unapproved.isError).toBe(true);
      expect((await pageRow(w.workspaceId, third.slug)).docStatus).toBe("draft");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: only a governor gets a request; a plain member, a page they don't read and a lead demoted after the plan promote nothing",
    async () => {
      const w = await world();
      const clean = await cleanDraft(w);
      // Beto (a plain workspace member) can't make a workspace page official: refused before any request
      // (toolRun's requestApproval throws if asked).
      const beto = await w.session(w.beto);
      const member = await beto.call("promote_wiki_page", { page: clean });
      expect(member.isError).toBe(true);
      expect(member.content).toContain("admin");
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("draft");

      // A private page of Ana's reads as missing to Beto, even as a lead.
      const wiki = wikiApi(w.ana.browser);
      const secret = await wiki.setWikiPageAccess(
        w.workspaceId,
        (await wiki.createWikiPage(w.workspaceId, { title: "Board rule", body: "Board only." })).slug,
        {
          kind: "private",
          userIds: [w.ana.user.id],
          agentIds: [],
        },
      );
      expect((await beto.call("promote_wiki_page", { page: secret.slug })).content).toBe(
        `Page ${secret.slug} not found.`,
      );

      // The lead of Sales governs a Sales page: asked, approved, official.
      const made = await route(w.beto, "POST", `${W(w.workspaceId)}/pages`, {
        title: "Sales discounts",
        body: "Discounts stop at fifteen percent for wholesale.",
        sectorId: w.sales,
      });
      expect(made.status).toBe(201);
      const salesPage = made.body.slug as string;
      const approve: Partial<ToolContext> = {
        async requestApproval() {
          return { id: "apr_1", decision: "approved", reason: null, byName: "Beto" };
        },
      };
      // Carla, outside Sales, is refused there too.
      const carla = await (await w.as(w.carla))("promote_wiki_page", { page: salesPage });
      expect(carla.isError).toBe(true);

      // Planned while Beto led Sales, run after he lost the lead: the run checks again and promotes nothing.
      const tool = toolNamed(w, "promote_wiki_page");
      const planned = await planOf(beto.ctx(), tool, { page: salesPage });
      expect(planned.policy).toBe("ask");
      await db()
        .update(sectorMembers)
        .set({ role: "member" })
        .where(and(eq(sectorMembers.sectorId, w.sales), eq(sectorMembers.userId, w.beto.user.id)));
      const demoted = await tool.run(
        beto.ctx(),
        { page: salesPage },
        { payload: planned.payload, approved: true },
      );
      expect(typeof demoted === "string" ? null : demoted.isError).toBe(true);
      expect((await pageRow(w.workspaceId, salesPage)).docStatus).toBe("draft");
      // And demoted, the whole call is refused before any request.
      expect((await beto.call("promote_wiki_page", { page: salesPage }, approve)).isError).toBe(true);

      await db()
        .update(sectorMembers)
        .set({ role: "lead" })
        .where(and(eq(sectorMembers.sectorId, w.sales), eq(sectorMembers.userId, w.beto.user.id)));
      const lead = await beto.call("promote_wiki_page", { page: salesPage }, approve);
      expect(lead.isError).toBe(false);
      expect((await pageRow(w.workspaceId, salesPage)).docStatus).toBe("official");
    },
    SERVER_TEST_MS,
  );
});
