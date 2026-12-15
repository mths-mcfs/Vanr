// A knowledge watcher on a linked view reads rows of another Base: whoever creates, changes, checks or lists it
// must read that source Base's host page too, and a host page in the trash reads as no access.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Db, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { RunningServer } from "../src/server";
import { checkWatchersForDatabase, listWatchers } from "../src/wiki-watchers";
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

test("a linked-view watcher takes the source Base's host page ACL on create, patch, check and list", async () => {
  const ana = await signedIn(server, "Ana", "ana@wiki-watchers.test");
  const { workspaceId } = await seedWorkspace(server, ana, "Ops");
  const beto = await memberOf(server, workspaceId, "Beto", "beto@wiki-watchers.test");
  const W = `/api/v1/workspaces/${workspaceId}/wiki/watchers`;
  const wiki = wikiApi(ana.browser);

  // The source Base lives inside a page; a linked Base and Beto's own Base show its table through a view.
  const host = await wiki.createWikiPage(workspaceId, { title: "Board deals", body: "x" });
  const source = await basesApi(ana.browser).create(workspaceId, { title: "Deals", pageSlug: host.slug });
  const table = source.tables[0];
  if (!table) throw new Error("no table");
  await basesApi(ana.browser).saveSchema(workspaceId, source.id, table.id, {
    defs: [
      { id: table.titlePropId, name: "Name", type: "text" },
      { id: "p_margin", name: "Margin", type: "number" },
    ],
    parentVersion: table.schemaVersion,
  });
  await basesApi(ana.browser).createRow(workspaceId, source.id, table.id, {
    props: { [table.titlePropId]: "A", p_margin: 40 },
  });
  const linked = await basesApi(ana.browser).create(workspaceId, {
    title: "Linked",
    linkedTableId: table.id,
  });
  const mine = await basesApi(beto.browser).create(workspaceId, { title: "Mine" });
  await basesApi(beto.browser).createView(workspaceId, mine.id, {
    tableId: table.id,
    name: "Deals",
    type: "table",
  });
  const onSource = { agg: "min", prop: "p_margin", tableId: table.id };
  const watch = (who: Person, databaseId: string, query: Record<string, unknown>) =>
    call(who, "POST", W, { name: "Margin", databaseId, query, assertion: { op: "gte", value: 30 } });

  // While Beto reads the host page, both of them watch the source through a view.
  const anas = await watch(ana, linked.id, onSource);
  expect(anas.status).toBe(201);
  const betos = await watch(beto, linked.id, onSource);
  expect(betos.status).toBe(201);
  const betosOwn = await watch(beto, mine.id, { agg: "count" });
  expect(betosOwn.status).toBe(201);

  // The host page becomes Ana's alone: Beto still reads both Bases with views, never the source's page.
  await wiki.setWikiPageAccess(workspaceId, host.slug, { kind: "private", userIds: [], agentIds: [] });

  // create
  expect((await watch(beto, mine.id, onSource)).status).toBe(404);
  // patch: his own watcher can't be pointed at the source
  const patched = await call(beto, "PATCH", `${W}/${betosOwn.body.id}`, {
    query: { agg: "count", tableId: table.id },
  });
  expect(patched.status).toBe(404);
  // check and list, as Beto: the watchers on the source are gone for him
  expect((await call(beto, "POST", `${W}/${anas.body.id}/check`, {})).status).toBe(404);
  expect((await call(beto, "POST", `${W}/${betos.body.id}/check`, {})).status).toBe(404);
  expect((await call(beto, "GET", W)).body.watchers.map((w: { id: string }) => w.id)).toEqual([
    betosOwn.body.id,
  ]);
  // the check a row write runs, as each watcher's creator: Beto's no longer reads the source
  const checks = await checkWatchersForDatabase(server.deps, workspaceId, source.id);
  const byId = new Map(checks.map((c) => [c.row.id, c]));
  expect(byId.get(anas.body.id)).toMatchObject({ value: 40, holds: true });
  expect(byId.get(betos.body.id)?.skipped).toBe("no_access");
  expect((await call(ana, "POST", `${W}/${anas.body.id}/check`, {})).status).toBe(200);

  // The host page goes to the trash: not even Ana reads the source through the view any more.
  // A restricted page has a slug of its own.
  const hostSlug = (await wiki.listWikiPages(workspaceId)).find((p) => p.title === "Board deals")?.slug ?? "";
  await wiki.deleteWikiPage(workspaceId, hostSlug);
  expect((await call(ana, "POST", `${W}/${anas.body.id}/check`, {})).status).toBe(404);
  expect((await watch(ana, linked.id, onSource)).status).toBe(404);
  const afterTrash = await checkWatchersForDatabase(server.deps, workspaceId, source.id);
  expect(afterTrash.find((c) => c.row.id === anas.body.id)?.skipped).toBe("no_access");
});

function countSql<T>(db: Db, fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const client = (
    db as unknown as {
      $client: {
        query: (...args: unknown[]) => unknown;
        transaction: (
          cb: (tx: { query: (...args: unknown[]) => unknown }) => Promise<unknown>,
        ) => Promise<unknown>;
      };
    }
  ).$client;
  const origQuery = client.query.bind(client);
  const origTx = client.transaction.bind(client);
  let queries = 0;
  client.query = ((...args: unknown[]) => {
    queries++;
    return origQuery(...args);
  }) as typeof client.query;
  client.transaction = ((cb) =>
    origTx((tx) => {
      const origTxQuery = tx.query.bind(tx);
      tx.query = ((...args: unknown[]) => {
        queries++;
        return origTxQuery(...args);
      }) as typeof tx.query;
      return cb(tx);
    })) as typeof client.transaction;
  return fn().then(
    (result) => {
      client.query = origQuery;
      client.transaction = origTx;
      return { result, queries };
    },
    (err) => {
      client.query = origQuery;
      client.transaction = origTx;
      throw err;
    },
  );
}

test(
  "listWatchers denies linked-view watchers on any of the three pages, deleted pages, or wrong-workspace pages",
  async () => {
    const ana = await signedIn(server, "Ana3", "ana3@wiki-watchers.test");
    const { workspaceId } = await seedWorkspace(server, ana, "ThreePages");
    const beto = await memberOf(server, workspaceId, "Beto3", "beto3@wiki-watchers.test");
    const other = await seedWorkspace(server, ana, "OtherWs");
    const W = `/api/v1/workspaces/${workspaceId}/wiki/watchers`;
    const wiki = wikiApi(ana.browser);
    const bases = basesApi(ana.browser);

    // Three distinct pages: watcher.pageId, linkedBase.pageId, and sourceBase.pageId.
    const watcherPage = await wiki.createWikiPage(workspaceId, { title: "Watcher Premise", body: "p1" });
    const hostBasePage = await wiki.createWikiPage(workspaceId, { title: "Linked Host", body: "p2" });
    const sourceBasePage = await wiki.createWikiPage(workspaceId, { title: "Source Host", body: "p3" });

    const sourceBase = await bases.create(workspaceId, {
      title: "SourceBase",
      pageSlug: sourceBasePage.slug,
    });
    const sourceTable = sourceBase.tables[0];
    if (!sourceTable) throw new Error("no source table");

    const linkedBase = await bases.create(workspaceId, {
      title: "LinkedBase",
      pageSlug: hostBasePage.slug,
      linkedTableId: sourceTable.id,
    });

    const created = await call(ana, "POST", W, {
      name: "Three-page watcher",
      databaseId: linkedBase.id,
      pageId: watcherPage.slug,
      query: { agg: "count", tableId: sourceTable.id },
      assertion: { op: "gte", value: 0 },
    });
    expect(created.status).toBe(201);
    const wid = created.body.id as string;

    const listIds = async (who: Person) =>
      ((await call(who, "GET", W)).body.watchers as { id: string }[]).map((w) => w.id);

    // Initially readable by both Ana and Beto.
    expect(await listIds(ana)).toContain(wid);
    expect(await listIds(beto)).toContain(wid);

    // 1. Restrict the 3rd page (source Base's host page): denied for Beto, still readable by Ana.
    const restrictedSource = await wiki.setWikiPageAccess(workspaceId, sourceBasePage.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    expect(await listIds(beto)).not.toContain(wid);
    expect(await listIds(ana)).toContain(wid);
    await wiki.setWikiPageAccess(workspaceId, restrictedSource.slug, null);
    expect(await listIds(beto)).toContain(wid);

    // 2. Restrict the 2nd page (linked Base's host page): denied for Beto, still readable by Ana.
    const restrictedHost = await wiki.setWikiPageAccess(workspaceId, hostBasePage.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    expect(await listIds(beto)).not.toContain(wid);
    expect(await listIds(ana)).toContain(wid);
    await wiki.setWikiPageAccess(workspaceId, restrictedHost.slug, null);
    expect(await listIds(beto)).toContain(wid);

    // 3. Restrict the 1st page (watcher's own page): denied for Beto, still readable by Ana.
    const restrictedWatcher = await wiki.setWikiPageAccess(workspaceId, watcherPage.slug, {
      kind: "private",
      userIds: [],
      agentIds: [],
    });
    expect(await listIds(beto)).not.toContain(wid);
    expect(await listIds(ana)).toContain(wid);
    await wiki.setWikiPageAccess(workspaceId, restrictedWatcher.slug, null);
    expect(await listIds(beto)).toContain(wid);

    // 4. Trash each of the three pages in turn: denied even for Ana (deletedAt IS NULL guard).
    for (const slug of [restrictedSource.slug, restrictedHost.slug, restrictedWatcher.slug]) {
      await wiki.deleteWikiPage(workspaceId, slug);
      expect(await listIds(ana)).not.toContain(wid);
      await wiki.restoreWikiTrash(workspaceId, slug);
      expect(await listIds(ana)).toContain(wid);
    }

    // 5. Wrong-workspace host page: point a base's pageId at an open page in another workspace.
    // readablePagesSql alone allows `access is null`, so workspaceId must be enforced explicitly.
    const foreignPage = await wiki.createWikiPage(other.workspaceId, { title: "Foreign Open", body: "open" });
    const localBase = await bases.create(workspaceId, { title: "LocalBase" });
    const localWatcher = await call(ana, "POST", W, {
      name: "Local watcher",
      databaseId: localBase.id,
      query: { agg: "count" },
      assertion: { op: "gte", value: 0 },
    });
    expect(localWatcher.status).toBe(201);
    expect(await listIds(ana)).toContain(localWatcher.body.id);
    await server.deps.db
      .update(schema.dbDatabases)
      .set({ pageId: foreignPage.id })
      .where(eq(schema.dbDatabases.id, localBase.id));
    expect(await listIds(ana)).not.toContain(localWatcher.body.id);
  },
  SERVER_TEST_MS,
);

test(
  "listWatchers executes O(1) SQL queries regardless of watcher count",
  async () => {
    const ana = await signedIn(server, "AnaBatch", "anabatch@wiki-watchers.test");
    const { workspaceId } = await seedWorkspace(server, ana, "BatchWatchers");
    const wiki = wikiApi(ana.browser);
    const bases = basesApi(ana.browser);

    const host = await wiki.createWikiPage(workspaceId, { title: "Batch Host", body: "h" });
    const source = await bases.create(workspaceId, { title: "Batch Source", pageSlug: host.slug });
    const table = source.tables[0];
    if (!table) throw new Error("no table");
    const linked = await bases.create(workspaceId, { title: "Batch Linked", linkedTableId: table.id });

    const now = new Date();
    await server.deps.db.insert(schema.knowledgeWatchers).values(
      Array.from({ length: 40 }, (_, i) => ({
        id: `kw_o1_${i}`,
        workspaceId,
        sectorId: null,
        pageId: host.id,
        databaseId: i % 2 === 0 ? source.id : linked.id,
        name: `Batch watcher ${i}`,
        query: i % 2 === 0 ? { agg: "count" } : { agg: "count", tableId: table.id },
        assertion: { op: "gte", value: 0 },
        status: "active" as const,
        createdBy: { type: "person" as const, id: ana.user.id },
        createdAt: now,
        updatedAt: now,
      })),
    );

    const { result, queries } = await countSql(server.deps.db, () =>
      listWatchers(server.deps, { workspaceId, userId: ana.user.id, role: "owner", handle: "anabatch" }),
    );
    expect(result).toHaveLength(40);
    // 1 watchers + 1 db_tables + 1 db_databases + 1 knowledge_pages (+ BEGIN/COMMIT = at most 6)
    expect(queries).toBeGreaterThanOrEqual(4);
    expect(queries).toBeLessThanOrEqual(6);
  },
  SERVER_TEST_MS,
);
