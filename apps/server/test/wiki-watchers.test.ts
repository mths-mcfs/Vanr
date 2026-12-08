// A knowledge watcher on a linked view reads rows of another Base: whoever creates, changes, checks or lists it
// must read that source Base's host page too, and a host page in the trash reads as no access.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { RunningServer } from "../src/server";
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
