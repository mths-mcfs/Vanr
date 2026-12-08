// Wiring between `knowledge.premise_challenged` domain events and the Decisions queue: a Base row update
// breaking a watcher opens one `premise_challenged` decision item per event, respects page ACLs, and stays
// idempotent if the event bus redelivers after resolution.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { premiseChallengedDecisions } from "../src/events/subscribers";
import type { RunningServer } from "../src/server";
import { pageBySlug } from "../src/wiki";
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

let seq = 0;
const email = (who: string) => `${who}${++seq}@premise-decision.test`;

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("timed out waiting for premise_challenged decision");
    await Bun.sleep(40);
  }
}

async function setupMarginBase(who: Person, workspaceId: string, pageSlug?: string) {
  const api = basesApi(who.browser);
  const base = await api.create(workspaceId, { title: "Deals", ...(pageSlug ? { pageSlug } : {}) });
  const table = base.tables[0];
  if (!table) throw new Error("missing base table");
  await api.saveSchema(workspaceId, base.id, table.id, {
    defs: [
      { id: table.titlePropId, name: "Name", type: "text" },
      { id: "p_margin", name: "Margin", type: "number" },
    ],
    parentVersion: table.schemaVersion,
  });
  const row = await api.createRow(workspaceId, base.id, table.id, {
    props: { [table.titlePropId]: "Enterprise", p_margin: 40 },
  });
  return { api, base, table, row };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("premise_challenged decision subscriber", () => {
  test("a Base update breaking a watcher queues one premise_challenged decision and redelivery after resolution does not duplicate", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Ops");
    const page = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Pricing floor",
      body: "Margins stay at or above 30%.",
    });
    const pageRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, page.slug);
    const { api, base, row } = await setupMarginBase(ana, workspaceId);

    const made = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Margin floor",
      databaseId: base.id,
      pageId: page.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(made.status).toBe(201);

    await api.updateRow(workspaceId, base.id, row.id, { props: { p_margin: 12 } });

    const queued = await waitFor(async () => {
      const list = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions?status=open`);
      return list.body.decisions?.find((d: { kind: string }) => d.kind === "premise_challenged");
    });
    expect(queued).toMatchObject({
      kind: "premise_challenged",
      title: "Margin floor",
      summary: "min(p_margin) = 12 (expected >= 30)",
      subjectKind: "page",
      subjectId: pageRow.id,
      status: "pending",
    });
    expect(queued.payload.watcherId).toBe(made.body.id);
    expect(typeof queued.payload.eventId).toBe("string");

    // Redelivering while pending does not create a second item.
    const [ev] = await server.deps.db
      .select()
      .from(schema.domainEvents)
      .where(
        and(
          eq(schema.domainEvents.workspaceId, workspaceId),
          eq(schema.domainEvents.id, queued.payload.eventId),
        ),
      );
    expect(ev).toBeDefined();
    const toBusEvent = (row: typeof schema.domainEvents.$inferSelect) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      sectorId: row.sectorId,
      type: row.type,
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
      actor: row.actor,
      payload: row.payload,
      attempt: row.attempts,
      dedupeKey: row.dedupeKey,
      source: row.source,
      untrusted: row.untrusted,
      occurredAt: row.occurredAt.toISOString(),
    });
    const subscriber = premiseChallengedDecisions(server.deps);
    if (ev) await subscriber.handle(toBusEvent(ev));

    // Resolve the decision and redeliver again: still one row total.
    const resolved = await call(
      ana,
      "POST",
      `/api/v1/workspaces/${workspaceId}/decisions/${queued.id}/resolve`,
      {
        choice: "Update policy margin floor",
        note: "Approved exception for Q4.",
      },
    );
    expect(resolved.status).toBe(200);
    if (ev) await subscriber.handle(toBusEvent(ev));

    const allRows = await server.deps.db
      .select()
      .from(schema.decisionItems)
      .where(
        and(
          eq(schema.decisionItems.workspaceId, workspaceId),
          eq(schema.decisionItems.kind, "premise_challenged"),
        ),
      );
    expect(allRows).toHaveLength(1);
    expect(allRows[0]?.status).toBe("resolved");
  });

  test("an overlapping concurrent delivery racing with resolution never reopens the premise", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Race");
    const page = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Race floor",
      body: "Margins stay above 30%.",
    });
    const { base } = await setupMarginBase(ana, workspaceId);
    const made = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Race margin",
      databaseId: base.id,
      pageId: page.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(made.status).toBe(201);

    const raceEvent = {
      id: "ev_race_overlap",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: made.body.id as string,
      actor: null,
      payload: {
        watcherId: made.body.id,
        pageId: made.body.pageId,
        agg: "min",
        prop: "p_margin",
        value: 9,
        assertion: { op: "gte", value: 30 },
      },
      attempt: 1,
      dedupeKey: "knowledge.premise_challenged:race_overlap",
      source: null,
      untrusted: false,
      occurredAt: new Date().toISOString(),
    };

    // Hold delivery B after all pre-transaction lookups, right before entering the lock-protected transaction.
    const arrivedAtTx = deferred<void>();
    const releaseSecond = deferred<void>();
    const heldDb = new Proxy(server.deps.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            arrivedAtTx.resolve();
            await releaseSecond.promise;
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const slowDelivery = premiseChallengedDecisions({ ...server.deps, db: heldDb }).handle(raceEvent);
    await arrivedAtTx.promise;

    // While delivery B is suspended mid-flight, delivery A queues the item and Ana resolves it.
    await premiseChallengedDecisions(server.deps).handle(raceEvent);
    const open = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions?status=open`);
    const item = open.body.decisions.find((d: { title: string }) => d.title === "Race margin");
    expect(item).toBeDefined();
    const resolved = await call(
      ana,
      "POST",
      `/api/v1/workspaces/${workspaceId}/decisions/${item.id}/resolve`,
      { choice: "Acknowledge race", note: "Closed before slow delivery finished." },
    );
    expect(resolved.status).toBe(200);

    // Release delivery B: the advisory lock + all-status lookup inside the tx must keep the item closed.
    releaseSecond.resolve();
    await slowDelivery;

    const rows = await server.deps.db
      .select()
      .from(schema.decisionItems)
      .where(
        and(
          eq(schema.decisionItems.workspaceId, workspaceId),
          eq(schema.decisionItems.kind, "premise_challenged"),
          eq(schema.decisionItems.dedupeKey, "premise:ev_race_overlap"),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("resolved");
  });

  test("enforces both watched page and Base host page ACLs, and supports standalone Base watchers", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Acl");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));

    // 1. Watcher on a private page: Beto cannot see the queued decision.
    const privatePage = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Private pricing",
      body: "Secret floor 30%.",
    });
    const privateRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, privatePage.slug);
    await server.deps.db
      .update(schema.knowledgePages)
      .set({ access: { kind: "private", principals: [`user:${ana.user.id}`] } })
      .where(eq(schema.knowledgePages.id, privateRow.id));

    const privateBase = await setupMarginBase(ana, workspaceId);
    const privateWatcher = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Secret margin",
      databaseId: privateBase.base.id,
      pageId: privatePage.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(privateWatcher.status).toBe(201);
    await privateBase.api.updateRow(workspaceId, privateBase.base.id, privateBase.row.id, {
      props: { p_margin: 10 },
    });

    await waitFor(async () => {
      const list = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions?status=open`);
      return list.body.decisions?.find((d: { title: string }) => d.title === "Secret margin");
    });
    const betoSeesPrivate = await call(
      beto,
      "GET",
      `/api/v1/workspaces/${workspaceId}/decisions?status=open`,
    );
    expect(betoSeesPrivate.body.decisions.map((d: { title: string }) => d.title)).not.toContain(
      "Secret margin",
    );

    // 2. Base hosted on a restricted Wiki page + watcher pointing to a workspace-visible premise page:
    // Beto reads the premise page, NOT the host page, so Decisions must hide the item from both list and get.
    const restrictedHost = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Restricted payroll host",
      body: "Only Ana reads this Base host.",
    });
    const hostRow = await pageBySlug(server.deps.db, { workspaceId, system: true }, restrictedHost.slug);
    await server.deps.db
      .update(schema.knowledgePages)
      .set({ access: { kind: "private", principals: [`user:${ana.user.id}`] } })
      .where(eq(schema.knowledgePages.id, hostRow.id));

    const publicPremise = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Public margin premise",
      body: "Workspace-visible premise.",
    });
    const publicPremiseRow = await pageBySlug(
      server.deps.db,
      { workspaceId, system: true },
      publicPremise.slug,
    );
    expect(
      (await call(beto, "GET", `/api/v1/workspaces/${workspaceId}/wiki/pages/${publicPremise.slug}`)).status,
    ).toBe(200);
    expect(
      (await call(beto, "GET", `/api/v1/workspaces/${workspaceId}/wiki/pages/${restrictedHost.slug}`)).status,
    ).toBe(404);

    const hostedBase = await setupMarginBase(ana, workspaceId, restrictedHost.slug);
    const dualPageWatcher = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Payroll margin",
      databaseId: hostedBase.base.id,
      pageId: publicPremise.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(dualPageWatcher.status).toBe(201);
    await hostedBase.api.updateRow(workspaceId, hostedBase.base.id, hostedBase.row.id, {
      props: { p_margin: 7 },
    });

    const anaPayroll = await waitFor(async () => {
      const list = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions?status=open`);
      return list.body.decisions?.find((d: { title: string }) => d.title === "Payroll margin");
    });
    expect(anaPayroll).toMatchObject({
      kind: "premise_challenged",
      subjectKind: "page",
      subjectId: publicPremiseRow.id,
      payload: { watcherId: dualPageWatcher.body.id, hostPageId: hostRow.id },
    });
    const betoListAfterHost = await call(
      beto,
      "GET",
      `/api/v1/workspaces/${workspaceId}/decisions?status=open`,
    );
    expect(betoListAfterHost.body.decisions.map((d: { title: string }) => d.title)).not.toContain(
      "Payroll margin",
    );
    const betoDirectHost = await call(
      beto,
      "GET",
      `/api/v1/workspaces/${workspaceId}/decisions/${anaPayroll.id}`,
    );
    expect(betoDirectHost.status).toBe(404);

    // 3. Standalone Base watcher (pageId: null, no host page): visible to workspace members.
    const openBase = await setupMarginBase(ana, workspaceId);
    const openWatcher = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Open margin",
      databaseId: openBase.base.id,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(openWatcher.status).toBe(201);
    await openBase.api.updateRow(workspaceId, openBase.base.id, openBase.row.id, {
      props: { p_margin: 5 },
    });

    const betoOpen = await waitFor(async () => {
      const list = await call(beto, "GET", `/api/v1/workspaces/${workspaceId}/decisions?status=open`);
      return list.body.decisions?.find((d: { title: string }) => d.title === "Open margin");
    });
    expect(betoOpen).toMatchObject({
      kind: "premise_challenged",
      subjectKind: null,
      subjectId: null,
    });
  });

  test("skips queueing when the watcher, its target page, or its Base host page was deleted before delivery", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Deleted");
    const subscriber = premiseChallengedDecisions(server.deps);

    // 1. Target page trashed before delivery.
    const trashedPage = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Temp rule",
      body: "Floor 30%.",
    });
    const base1 = await setupMarginBase(ana, workspaceId);
    const watcherOnTrashedPage = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Temp watcher",
      databaseId: base1.base.id,
      pageId: trashedPage.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(watcherOnTrashedPage.status).toBe(201);
    await wikiApi(ana.browser).deleteWikiPage(workspaceId, trashedPage.slug);
    await subscriber.handle({
      id: "ev_deleted_page",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: watcherOnTrashedPage.body.id,
      actor: null,
      payload: {
        watcherId: watcherOnTrashedPage.body.id,
        pageId: watcherOnTrashedPage.body.pageId,
        agg: "min",
        prop: "p_margin",
        value: 5,
        assertion: { op: "gte", value: 30 },
      },
      attempt: 1,
      dedupeKey: "knowledge.premise_challenged:deleted_page",
      source: null,
      untrusted: false,
      occurredAt: new Date().toISOString(),
    });

    // 2. Separate watcher on a live page deleted with 204 before delivery.
    const livePage = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Live rule",
      body: "Floor 30%.",
    });
    const base2 = await setupMarginBase(ana, workspaceId);
    const deletedWatcher = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Deleted watcher",
      databaseId: base2.base.id,
      pageId: livePage.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(deletedWatcher.status).toBe(201);
    const removed = await call(
      ana,
      "DELETE",
      `/api/v1/workspaces/${workspaceId}/wiki/watchers/${deletedWatcher.body.id}`,
    );
    expect(removed.status).toBe(204);
    await subscriber.handle({
      id: "ev_deleted_watcher",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: deletedWatcher.body.id,
      actor: null,
      payload: { watcherId: deletedWatcher.body.id },
      attempt: 1,
      dedupeKey: "knowledge.premise_challenged:deleted_watcher",
      source: null,
      untrusted: false,
      occurredAt: new Date().toISOString(),
    });

    // 3. Base host page trashed before delivery while the watcher's own premise page stays live.
    const trashedHost = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Trashed host",
      body: "Host for a Base.",
    });
    const hostedBase = await setupMarginBase(ana, workspaceId, trashedHost.slug);
    const watcherOnTrashedHost = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Trashed host watcher",
      databaseId: hostedBase.base.id,
      pageId: livePage.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(watcherOnTrashedHost.status).toBe(201);
    await wikiApi(ana.browser).deleteWikiPage(workspaceId, trashedHost.slug);
    await subscriber.handle({
      id: "ev_deleted_host",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: watcherOnTrashedHost.body.id,
      actor: null,
      payload: {
        watcherId: watcherOnTrashedHost.body.id,
        pageId: watcherOnTrashedHost.body.pageId,
        agg: "min",
        prop: "p_margin",
        value: 5,
        assertion: { op: "gte", value: 30 },
      },
      attempt: 1,
      dedupeKey: "knowledge.premise_challenged:deleted_host",
      source: null,
      untrusted: false,
      occurredAt: new Date().toISOString(),
    });

    const list = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions`);
    expect(list.body.decisions).toEqual([]);
    const rows = await server.deps.db
      .select()
      .from(schema.decisionItems)
      .where(eq(schema.decisionItems.workspaceId, workspaceId));
    expect(rows).toEqual([]);
  });
});
