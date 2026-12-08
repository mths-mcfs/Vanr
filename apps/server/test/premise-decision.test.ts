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

async function setupMarginBase(who: Person, workspaceId: string) {
  const api = basesApi(who.browser);
  const base = await api.create(workspaceId, { title: "Deals" });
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

  test("respects restricted page ACLs and supports standalone Base watchers without a Wiki page", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Acl");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));

    // Watcher on a private page: Beto cannot see the queued decision.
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

    // Standalone Base watcher (pageId: null, no host page): visible to workspace members.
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

  test("skips queueing when the watcher or its target page was deleted before delivery", async () => {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId } = await seedWorkspace(server, ana, "Deleted");
    const page = await wikiApi(ana.browser).createWikiPage(workspaceId, {
      title: "Temp rule",
      body: "Floor 30%.",
    });
    const { base } = await setupMarginBase(ana, workspaceId);
    const made = await call(ana, "POST", `/api/v1/workspaces/${workspaceId}/wiki/watchers`, {
      name: "Temp watcher",
      databaseId: base.id,
      pageId: page.slug,
      query: { agg: "min", prop: "p_margin" },
      assertion: { op: "gte", value: 30 },
    });
    expect(made.status).toBe(201);

    await wikiApi(ana.browser).deleteWikiPage(workspaceId, page.slug);
    const subscriber = premiseChallengedDecisions(server.deps);
    await subscriber.handle({
      id: "ev_deleted_page",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: made.body.id,
      actor: null,
      payload: {
        watcherId: made.body.id,
        pageId: made.body.pageId,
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

    await call(ana, "DELETE", `/api/v1/workspaces/${workspaceId}/wiki/watchers/${made.body.id}`);
    await subscriber.handle({
      id: "ev_deleted_watcher",
      workspaceId,
      sectorId: null,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: made.body.id,
      actor: null,
      payload: { watcherId: made.body.id },
      attempt: 1,
      dedupeKey: "knowledge.premise_challenged:deleted_watcher",
      source: null,
      untrusted: false,
      occurredAt: new Date().toISOString(),
    });

    const list = await call(ana, "GET", `/api/v1/workspaces/${workspaceId}/decisions`);
    expect(list.body.decisions).toEqual([]);
  });
});
