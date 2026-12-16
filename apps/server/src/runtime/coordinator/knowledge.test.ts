// The Principal Agent's knowledge tools on the real server (PGlite), called as the runtime calls them (`runTool`,
// with the gate): a Base built in conversation and read back from the database, a column that never overwrites a
// schema saved meanwhile, Bases and watchers that answer only to who reaches them, and the promotion of a wiki page,
// which always asks the person who asked, is never remembered, and gets that far only for a governor.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { gate } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { emptyUsage } from "@vanr/engine/models/types";
import { and, eq, sql } from "drizzle-orm";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../../test/harness";
import { call as route } from "../../../test/route-calls";
import { memberOf, type Person, seedWorkspace } from "../../../test/seed";
import { racing, seedAgent, toolRun } from "../../../test/tool-run";
import { wikiApi } from "../../../test/wiki-api";
import { createDatabase } from "../../bases/write";
import { openDm } from "../../channels";
import { HttpError } from "../../http";
import type { RunningServer } from "../../server";
import { type ApprovalRequest, planOf, type ToolContext, type ToolDef } from "../tools";
import { knowledgeTools } from "./knowledge";

const { dbDatabases, dbTables, dbViews, knowledgePages, knowledgeWatchers, sectors, sectorMembers } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@knowledge-tools.test`;
const db = () => server.deps.db;
const W = (ws: string) => `/api/v1/workspaces/${ws}/wiki`;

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
  const lia = await seedAgent(server, workspaceId, ana, { channels: [general] });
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
/**
 * The server's deps with a write that lands right before the `nth` transaction the call opens (1: the first), so
 * the reads before it happened and the transaction's own locked reads see it.
 */
function racingAt(nth: number, before: () => Promise<unknown>): RunningServer["deps"] {
  let opened = 0;
  const db = new Proxy(server.deps.db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target);
      return async (...args: Parameters<typeof target.transaction>) => {
        if (++opened === nth) await before();
        return target.transaction(...args);
      };
    },
  });
  return { ...server.deps, db };
}

const baseId = (text: string) => /Base (dbs_\w+)/.exec(text)?.[1] ?? "";

/** Makes a page official without the check (a page that already went through it). */
const official = (workspaceId: string, slug: string) =>
  db()
    .update(knowledgePages)
    .set({ docStatus: "official", officialVersion: sql`${knowledgePages.version}` })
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
    "attack: an archived or another workspace's sector never owns a new Base; an oversized watcher filter is a tool error",
    async () => {
      const w = await world();
      const other = await world();
      const archived = newId("sec");
      await db()
        .insert(sectors)
        .values({
          id: archived,
          workspaceId: w.workspaceId,
          name: "Old",
          slug: `old-${++n}`,
          archivedAt: new Date(),
        });
      for (const sectorId of [archived, other.sales, ""]) {
        const err = await createDatabase(server.deps, {
          workspaceId: w.workspaceId,
          title: "Ghost",
          sectorId,
          actor: { type: "person", id: w.ana.user.id },
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).code).toBe("base.sector");
      }
      expect(
        await db()
          .select()
          .from(dbDatabases)
          .where(and(eq(dbDatabases.workspaceId, w.workspaceId), eq(dbDatabases.title, "Ghost"))),
      ).toEqual([]);

      const ana = await w.as(w.ana);
      const id = baseId(
        (await ana("create_base", { title: "Sales log", columns: [{ name: "Amount", type: "number" }] }))
          .content,
      );
      const huge = await ana("create_knowledge_watcher", {
        name: "Huge",
        base: id,
        agg: "count",
        filter: { and: Array.from({ length: 60 }, (_, i) => ({ prop: "Amount", op: "gt", value: i })) },
        op: "gte",
        value: 0,
      });
      expect(huge.isError).toBe(true);
      expect(huge.content).toContain("Invalid watcher query");
      expect(await db().select().from(knowledgeWatchers).where(eq(knowledgeWatchers.databaseId, id))).toEqual(
        [],
      );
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
      // A Sales page everyone reads: a watcher on it takes its sector, even over the workspace's Base.
      const salesPremise = await route(w.beto, "POST", `${W(w.workspaceId)}/pages`, {
        title: "Sales premise",
        body: "Quotes flow.",
        sectorId: w.sales,
      });
      expect(salesPremise.status).toBe(201);
      const watch = (name: string, base: string, page?: string, sector?: string) =>
        ana("create_knowledge_watcher", { name, base, page, sector, agg: "count", op: "gte", value: 0 });
      for (const out of [
        await watch("Open", open),
        await watch("On premise", open, premise.slug),
        await watch("On board", open, hidden.slug),
        await watch("In sales", salesBase),
        await watch("Sales named", open, undefined, w.salesSlug),
        await watch("Sales page", open, salesPremise.body.slug),
      ])
        expect([out.isError, out.content]).toEqual([false, out.content]);
      const onOpen = await db()
        .select()
        .from(knowledgeWatchers)
        .where(eq(knowledgeWatchers.databaseId, open));
      expect(
        onOpen
          .filter((k) => k.sectorId === w.sales)
          .map((k) => k.name)
          .sort(),
      ).toEqual(["Sales named", "Sales page"]);

      const names = async (who: Person) =>
        [
          ...(await (await w.as(who))("list_knowledge_watchers", {})).content.matchAll(/"([^"]+)" · active/g),
        ].map((m) => m[1]);
      expect((await names(w.ana)).sort()).toEqual([
        "In sales",
        "On board",
        "On premise",
        "Open",
        "Sales named",
        "Sales page",
      ]);
      expect((await names(w.beto)).sort()).toEqual([
        "In sales",
        "On premise",
        "Open",
        "Sales named",
        "Sales page",
      ]);
      // Carla reads the workspace's Base and the Sales page, but isn't in Sales: neither sector watcher shows.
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
      // An override on a clean check pins none: the approval can't turn into one at the commit.
      const cleanOverride = await planOf(ctx(), tool, {
        page: clean,
        override: true,
        reason: "just in case",
      });
      expect(cleanOverride.payload).toMatchObject({ override: false, reason: null, contradictionSlugs: [] });

      const rejected = await call("promote_wiki_page", { page: clean }, over("rejected"));
      expect(rejected.isError).toBe(true);
      expect(asked[0]).toMatchObject({
        tool: "promote_wiki_page",
        gateReason: "policy",
        rule: null,
        effect: "K2",
      });
      expect(asked[0]?.preview.body).toContain("Simulated check");
      expect(asked[0]?.preview.body).not.toContain("No conflicts found");
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("draft");

      const promoted = await call("promote_wiki_page", { page: clean }, over("approved"));
      expect(promoted.isError).toBe(false);
      expect(promoted.content).toContain("is official now");
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("official");
      expect(asked).toHaveLength(2);
      expect(asked.every((a) => a.rule === null)).toBe(true);
      expect(consulted).toBe(0);

      // A conflicting official page. Without an override the call is refused with the findings, and nobody is asked.
      const conflicted = await conflictedDraft(w);
      const bare = await planOf(ctx(), tool, { page: conflicted });
      expect([bare.effect, bare.destination.kind, bare.policy]).toEqual(["K0", "none", undefined]);
      const stopped = await call("promote_wiki_page", { page: conflicted }, over("approved"));
      expect(stopped.isError).toBe(true);
      expect(stopped.content).toContain('Contradicts "Refund rule" (refund-rule)');
      expect(stopped.content).toContain("Not promoted while these conflicts stand");
      expect(asked).toHaveLength(2);
      expect((await pageRow(w.workspaceId, conflicted)).docStatus).toBe("draft");

      // With an override, the preview names the conflicts and the gate asks; the plan pins what the check saw.
      const overriding = {
        page: conflicted,
        override: true,
        reason: "The 7-day window replaces the old rule",
      };
      const plan = await planOf(ctx(), tool, overriding);
      expect(plan.policy).toBe("ask");
      expect(plan.rule).toBeUndefined();
      expect(plan.effect).toBe("K2");
      expect(plan.preview.body).toContain(
        'Contradicts "Refund rule" (refund-rule): Refund rule says 30 days',
      );
      expect(plan.preview.body).toContain("Promoted over the conflicts");
      expect(plan.payload).toMatchObject({
        contradictionSlugs: ["refund-rule"],
        brokenLinks: [],
        uncheckedNeighbors: 0,
        override: true,
      });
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

      const forced = await call("promote_wiki_page", overriding, over("approved"));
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
    "attack: a conflicting policy made official between the plan and the approval stops the override",
    async () => {
      const w = await world();
      const conflicted = await conflictedDraft(w);
      const { ctx, call } = await w.session(w.ana);
      const tool = toolNamed(w, "promote_wiki_page");
      const overriding = {
        page: conflicted,
        override: true,
        reason: "The 7-day window replaces the old rule",
      };
      const wiki = wikiApi(w.ana.browser);
      const newConflict = async (title: string) => {
        const slug = (
          await wiki.createWikiPage(w.workspaceId, {
            title,
            body: `Refunds are accepted within 14 days of purchase. [[reply:${title} says 14 days]]`,
          })
        ).slug;
        await official(w.workspaceId, slug);
      };

      // Through runTool: the person approves what they saw; a new official page lands before the approval.
      let asked = 0;
      const out = await call("promote_wiki_page", overriding, {
        async requestApproval(req) {
          asked++;
          expect(req.preview.body).not.toContain("Board refunds");
          await newConflict("Board refunds");
          return { id: "apr_1", decision: "approved", reason: null, byName: "Ana" };
        },
      });
      expect(asked).toBe(1);
      expect(out.isError).toBe(true);
      expect((await pageRow(w.workspaceId, conflicted)).docStatus).toBe("draft");

      // Straight into `run` with the approved plan: the official pages changed, so nothing is promoted.
      const planned = await planOf(ctx(), tool, overriding);
      await newConflict("Store refunds");
      const ran = await tool.run(ctx(), overriding, { payload: planned.payload, approved: true });
      expect(typeof ran === "string" ? ran : ran.content).toContain("The official pages changed");
      expect((await pageRow(w.workspaceId, conflicted)).docStatus).toBe("draft");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: an approved override never commits over a link broken or a conflict made official once run started",
    async () => {
      const w = await world();
      const wiki = wikiApi(w.ana.browser);
      await wiki.createWikiPage(w.workspaceId, {
        title: "Policy target",
        body: "Where refunds are explained.",
      });
      await conflictedDraft(w);
      const linked = (
        await wiki.createWikiPage(w.workspaceId, {
          title: "Refund note",
          body: "Refunds are accepted within 7 days of purchase. See [[Policy target]].",
        })
      ).slug;
      const { ctx } = await w.session(w.ana);
      const tool = toolNamed(w, "promote_wiki_page");
      const overriding = { page: linked, override: true, reason: "The note replaces the old rule" };
      const approvedRun = async (deps?: RunningServer["deps"]) => {
        const planned = await planOf(ctx(), tool, overriding);
        expect(planned.payload).toMatchObject({ override: true, brokenLinks: [] });
        const out = await tool.run(ctx(deps ? { deps } : {}), overriding, {
          payload: planned.payload,
          approved: true,
        });
        return typeof out === "string" ? { content: out, isError: false } : out;
      };
      const trash = (slug: string, deletedAt: Date | null) =>
        db()
          .update(knowledgePages)
          .set({ deletedAt })
          .where(and(eq(knowledgePages.workspaceId, w.workspaceId), eq(knowledgePages.slug, slug)));
      const stopped = (out: { content: string; isError?: boolean }) => {
        expect(out.isError).toBe(true);
        expect(out.content).toContain("changed against the official pages since it was approved");
      };

      // (1) The link's target goes to the trash between the plan and the run.
      const planned = await planOf(ctx(), tool, overriding);
      await trash("policy-target", new Date());
      const ran = await tool.run(ctx(), overriding, { payload: planned.payload, approved: true });
      stopped(typeof ran === "string" ? { content: ran } : ran);
      expect((await pageRow(w.workspaceId, linked)).docStatus).toBe("draft");
      await trash("policy-target", null);

      // (1b) ...or after the check, right before the promotion's transaction (the run's second one).
      stopped(await approvedRun(racingAt(2, () => trash("policy-target", new Date()))));
      expect((await pageRow(w.workspaceId, linked)).docStatus).toBe("draft");
      await trash("policy-target", null);

      // (2) A contradicting page made official once the run started, before `promotePage` checks.
      const later = racingAt(1, async () => {
        const slug = (
          await wiki.createWikiPage(w.workspaceId, {
            title: "Board refunds",
            body: "Refunds are accepted within 14 days of purchase. [[reply:Board refunds says 14 days]]",
          })
        ).slug;
        await official(w.workspaceId, slug);
      });
      stopped(await approvedRun(later));
      expect((await pageRow(w.workspaceId, linked)).docStatus).toBe("draft");
      expect(
        (
          await db()
            .select()
            .from(schema.domainEvents)
            .where(eq(schema.domainEvents.workspaceId, w.workspaceId))
        ).filter((e) => e.type === "wiki.promotion_overridden"),
      ).toEqual([]);

      // Nothing changed: the same approval goes through, over the conflict the person saw.
      const fine = await approvedRun();
      expect(fine.content).toContain("promoted over its conflicts");
      expect((await pageRow(w.workspaceId, linked)).docStatus).toBe("official");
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
      // A locked page stays as it is for a lead who isn't an admin: refused before any request.
      await db().update(knowledgePages).set({ locked: true }).where(eq(knowledgePages.slug, salesPage));
      const locked = await beto.call("promote_wiki_page", { page: salesPage });
      expect([locked.isError, locked.content]).toEqual([true, "This page is locked."]);
      await db().update(knowledgePages).set({ locked: false }).where(eq(knowledgePages.slug, salesPage));
      const lead = await beto.call("promote_wiki_page", { page: salesPage }, approve);
      expect(lead.isError).toBe(false);
      expect((await pageRow(w.workspaceId, salesPage)).docStatus).toBe("official");
    },
    SERVER_TEST_MS,
  );

  test(
    "with a real model (testModel=false), preview reports no conflicts found instead of simulated check",
    async () => {
      const w = await world();
      const clean = await cleanDraft(w);
      const { ctx } = await w.session(w.ana);
      const tool = toolNamed(w, "promote_wiki_page");
      const realDeps: RunningServer["deps"] = {
        ...server.deps,
        testModelFor: async () => () => false,
        runtime: {
          ...server.deps.runtime,
          providerForWorkspace: async () => ({
            kind: "anthropic",
            async *stream() {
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
      };
      const plan = await planOf(ctx({ deps: realDeps }), tool, { page: clean });
      expect(plan.preview.body).toContain("Check found no conflicts.");
      expect(plan.preview.body).toContain("No conflicts found:");
      expect(plan.preview.body).not.toContain("Simulated check");

      // S5: if the workspace falls back to testModel=true between plan and run, commit is refused.
      const switched = await tool.run(ctx(), { page: clean }, { payload: plan.payload, approved: true });
      expect(typeof switched === "string" ? false : switched.isError).toBe(true);
      expect((await pageRow(w.workspaceId, clean)).docStatus).toBe("draft");
    },
    SERVER_TEST_MS,
  );
});
