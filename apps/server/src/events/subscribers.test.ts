// The `premise_challenged` item names the watched column as the Base calls it now, never by its `p_…` id.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { basesApi } from "../../test/bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call } from "../../test/route-calls";
import { memberOf, type Person, seedWorkspace } from "../../test/seed";
import { wikiApi } from "../../test/wiki-api";
import type { RunningServer } from "../server";
import { checkWatchersForDatabase } from "../wiki-watchers";
import { premiseChallengedDecisions } from "./subscribers";

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

test("a challenged premise reads the column's current name; a removed column falls back to its id", async () => {
  const ana = await signedIn(server, "Ana", "ana@subscribers.test");
  const { workspaceId } = await seedWorkspace(server, ana, "Ops");
  const api = basesApi(ana.browser);
  const base = await api.create(workspaceId, { title: "Deals" });
  const table = base.tables[0];
  if (!table) throw new Error("no table");
  const defs = (margin: string | null) => [
    { id: table.titlePropId, name: "Name", type: "text" as const },
    ...(margin ? [{ id: "p_margin", name: margin, type: "number" as const }] : []),
  ];
  const saved = await api.saveSchema(workspaceId, base.id, table.id, {
    defs: defs("Margin"),
    parentVersion: table.schemaVersion,
  });
  const row = await api.createRow(workspaceId, base.id, table.id, {
    props: { [table.titlePropId]: "A", p_margin: 40 },
  });
  const made = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
    name: "Margin floor",
    databaseId: base.id,
    query: { agg: "min", prop: "p_margin" },
    assertion: { op: "gte", value: 30 },
  });
  expect(made.status).toBe(201);
  await api.updateRow(workspaceId, base.id, row.id, { props: { p_margin: 12 } });
  await checkWatchersForDatabase(server.deps, workspaceId, base.id);
  const [event] = await server.deps.db
    .select()
    .from(schema.domainEvents)
    .where(
      and(
        eq(schema.domainEvents.workspaceId, workspaceId),
        eq(schema.domainEvents.type, "knowledge.premise_challenged"),
      ),
    );
  if (!event) throw new Error("no event");
  // Each delivery under a fresh id is a new event to the subscriber: its own item, whatever the bus did.
  const deliver = async () => {
    const id = newId("evt");
    await premiseChallengedDecisions(server.deps).handle({
      id,
      workspaceId,
      sectorId: event.sectorId,
      type: event.type,
      subjectKind: event.subjectKind,
      subjectId: event.subjectId,
      actor: event.actor,
      payload: event.payload,
      attempt: 1,
      dedupeKey: null,
      source: event.source,
      untrusted: event.untrusted,
      occurredAt: event.occurredAt.toISOString(),
    });
    const items = await server.deps.db
      .select({ summary: schema.decisionItems.summary })
      .from(schema.decisionItems)
      .where(
        and(
          eq(schema.decisionItems.workspaceId, workspaceId),
          eq(schema.decisionItems.dedupeKey, `premise:${id}`),
        ),
      );
    return items.map((i) => i.summary);
  };

  expect(await deliver()).toEqual(["min(Margin) = 12 (expected >= 30)"]);
  const renamed = await api.saveSchema(workspaceId, base.id, table.id, {
    defs: defs("Gross margin"),
    parentVersion: saved.schemaVersion,
  });
  expect(await deliver()).toEqual(["min(Gross margin) = 12 (expected >= 30)"]);
  await api.saveSchema(workspaceId, base.id, table.id, {
    defs: defs(null),
    parentVersion: renamed.schemaVersion,
  });
  expect(await deliver()).toEqual(["min(p_margin) = 12 (expected >= 30)"]);
});

/** Ana's source Base inside a page only she reads, with a breach waiting to happen, and Beto in the workspace. */
async function restrictedSource(tag: string) {
  const ana = await signedIn(server, "Ana", `ana.${tag}@subscribers.test`);
  const { workspaceId } = await seedWorkspace(server, ana, "Ops");
  const beto = await memberOf(server, workspaceId, "Beto", `beto.${tag}@subscribers.test`);
  const wiki = wikiApi(ana.browser);
  const api = basesApi(ana.browser);
  const pageId = async (title: string) => {
    const [p] = await server.deps.db
      .select({ id: schema.knowledgePages.id, slug: schema.knowledgePages.slug })
      .from(schema.knowledgePages)
      .where(and(eq(schema.knowledgePages.workspaceId, workspaceId), eq(schema.knowledgePages.title, title)));
    if (!p) throw new Error(`no page ${title}`);
    return p;
  };
  const board = await wiki.createWikiPage(workspaceId, { title: "Board deals", body: "x" });
  const source = await api.create(workspaceId, { title: "Deals", pageSlug: board.slug });
  const table = source.tables[0];
  if (!table) throw new Error("no table");
  await api.saveSchema(workspaceId, source.id, table.id, {
    defs: [
      { id: table.titlePropId, name: "Name", type: "text" },
      { id: "p_margin", name: "Executive Margin", type: "number" },
    ],
    parentVersion: table.schemaVersion,
  });
  const row = await api.createRow(workspaceId, source.id, table.id, {
    props: { [table.titlePropId]: "A", p_margin: 40 },
  });
  const watch = async (name: string, databaseId: string, pageSlug?: string) => {
    const made = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name,
      databaseId,
      ...(pageSlug ? { pageId: pageSlug } : {}),
      query: { agg: "min", prop: "p_margin", tableId: table.id },
      assertion: { op: "gte", value: 30 },
    });
    expect(made.status).toBe(201);
    return made.body.id as string;
  };
  const D = `/api/v1/workspaces/${workspaceId}/decisions?kind=premise_challenged`;
  const items = async (who: Person) =>
    ((await call(who, "GET", D)).body.decisions as { id: string; title: string; summary: string }[])
      .map((d) => d.title)
      .sort();
  const breach = async (expected: number) => {
    await api.updateRow(workspaceId, source.id, row.id, { props: { p_margin: 12 } });
    for (let i = 0; i < 100 && (await items(ana)).length < expected; i++) await Bun.sleep(50);
  };
  const restrict = async () => {
    const id = (await pageId("Board deals")).id;
    await wiki.setWikiPageAccess(workspaceId, board.slug, { kind: "private", userIds: [], agentIds: [] });
    return id;
  };
  const trash = async () => wiki.deleteWikiPage(workspaceId, (await pageId("Board deals")).slug);
  const events = () =>
    server.deps.db
      .select()
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.workspaceId, workspaceId),
          eq(schema.domainEvents.type, "knowledge.premise_challenged"),
        ),
      );
  // A late delivery of each recorded event, under a fresh id: how many items it queues.
  const redeliver = async () => {
    let queued = 0;
    for (const event of await events()) {
      const id = newId("evt");
      await premiseChallengedDecisions(server.deps).handle({
        id,
        workspaceId,
        sectorId: event.sectorId,
        type: event.type,
        subjectKind: event.subjectKind,
        subjectId: event.subjectId,
        actor: event.actor,
        payload: event.payload,
        attempt: 1,
        dedupeKey: null,
        source: event.source,
        untrusted: event.untrusted,
        occurredAt: event.occurredAt.toISOString(),
      });
      queued += (
        await server.deps.db
          .select({ id: schema.decisionItems.id })
          .from(schema.decisionItems)
          .where(eq(schema.decisionItems.dedupeKey, `premise:${id}`))
      ).length;
    }
    return queued;
  };
  const payloadOf = async (title: string) => {
    const [item] = await server.deps.db
      .select()
      .from(schema.decisionItems)
      .where(and(eq(schema.decisionItems.workspaceId, workspaceId), eq(schema.decisionItems.title, title)));
    return { subjectId: item?.subjectId, ...item?.payload };
  };
  return {
    ana,
    beto,
    workspaceId,
    wiki,
    api,
    table,
    watch,
    items,
    breach,
    restrict,
    trash,
    redeliver,
    payloadOf,
  };
}

test("R2: a standalone linked Base over a restricted source: only the source's readers see the premise, and its trash hides it", async () => {
  const s = await restrictedSource("standalone");
  const linked = await s.api.create(s.workspaceId, { title: "Linked", linkedTableId: s.table.id });
  const pricing = await s.wiki.createWikiPage(s.workspaceId, { title: "Public pricing", body: "x" });
  await s.watch("No page", linked.id);
  await s.watch("Public page", linked.id, pricing.slug);
  const boardId = await s.restrict();
  await s.breach(2);

  expect(await s.items(s.ana)).toEqual(["No page", "Public page"]);
  expect(await s.items(s.beto)).toEqual([]);
  // The source's page fills the first free slot: the subject without a premise page, the host beside one.
  expect(await s.payloadOf("No page")).toMatchObject({ subjectId: boardId });
  expect(await s.payloadOf("Public page")).toMatchObject({ hostPageId: boardId });

  await s.trash();
  expect(await s.items(s.ana)).toEqual([]);
  expect(await s.redeliver()).toBe(0);
});

test("R2: three distinct pages: the source's host page gates the item, and its trash hides it from everyone", async () => {
  const s = await restrictedSource("three");
  const premise = await s.wiki.createWikiPage(s.workspaceId, { title: "Pricing premise", body: "x" });
  const linkedHost = await s.wiki.createWikiPage(s.workspaceId, { title: "Linked board", body: "x" });
  const linked = await s.api.create(s.workspaceId, {
    title: "Linked",
    pageSlug: linkedHost.slug,
    linkedTableId: s.table.id,
  });
  await s.watch("Three pages", linked.id, premise.slug);
  const boardId = await s.restrict();
  await s.breach(1);

  expect(await s.items(s.ana)).toEqual(["Three pages"]);
  expect(await s.items(s.beto)).toEqual([]);
  expect(await s.payloadOf("Three pages")).toMatchObject({ sourceHostPageId: boardId });

  await s.trash();
  expect(await s.items(s.ana)).toEqual([]);
  expect(await s.redeliver()).toBe(0);
});
