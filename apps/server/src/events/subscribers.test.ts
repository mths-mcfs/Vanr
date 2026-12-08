// The `premise_challenged` item names the watched column as the Base calls it now, never by its `p_…` id.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { basesApi } from "../../test/bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call } from "../../test/route-calls";
import { seedWorkspace } from "../../test/seed";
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
