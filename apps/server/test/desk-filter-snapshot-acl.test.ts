import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DeskToolset } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "../src/bases/write";
import {
  createDeskDraft,
  createDeskMessage,
  deleteDeskBridge,
  recoverPendingDeskDeliveries,
  retryDeskMessage,
  updateDeskConversation,
} from "../src/integrations/desk-bridges";
import {
  bindDeskRuntime,
  deskCatalogSearch,
  resetDeskRuntimeForTest,
  type Snapshot,
} from "../src/integrations/desk-compiler";
import { runDeskDraft } from "../src/integrations/desk-draft";
import { saveHumanOutboundDeskMessage } from "../src/integrations/desk-inbound-admit";
import { deskMediaBlobKey, ingestDeskMessageMedia } from "../src/integrations/desk-inbound-media";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { deskWorld } from "./desk-runtime-scenarios";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, TestSocket } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";

const {
  dbDatabases,
  dbTables,
  dbViews,
  externalBridges,
  externalConversations,
  externalMessages,
  members,
  sectorMembers,
} = schema;

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true }), {
  preconnect: () => {},
});

const signal = () => new AbortController().signal;

let server: RunningServer;
let model: ScriptedDesk;

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

async function seedCatalogFixture() {
  const world = await deskWorld(server, model);
  const base = await createDatabase(server.deps, {
    workspaceId: world.workspaceId,
    title: "Catalog",
    actor: { type: "person", id: world.admin.user.id },
    defs: [
      { id: "p_name", name: "Name", type: "text" },
      {
        id: "p_status",
        name: "Status",
        type: "select",
        options: [
          { id: "opt_pub", name: "Published" },
          { id: "opt_sold", name: "Sold" },
        ],
      },
      { id: "p_public", name: "Public", type: "checkbox" },
      { id: "p_price", name: "Price", type: "number" },
    ],
    titlePropId: "p_name",
    rows: [
      { p_name: "Casa Jardim", p_status: "opt_pub", p_public: true, p_price: 500_000 },
      { p_name: "Casa Vendida", p_status: "opt_sold", p_public: true, p_price: 400_000 },
      { p_name: "Casa Privada", p_status: "opt_pub", p_public: false, p_price: 900_000 },
    ],
  });
  await server.deps.db
    .update(dbDatabases)
    .set({ sectorId: world.sectorId })
    .where(eq(dbDatabases.id, base.id));
  const [table] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id));
  if (!table) throw new Error("missing table");
  const publicViewId = newId("dbv");
  await server.deps.db.insert(dbViews).values({
    id: publicViewId,
    workspaceId: world.workspaceId,
    databaseId: base.id,
    tableId: table.id,
    name: "Vitrine Publica",
    type: "table",
    position: "z",
    config: {
      filter: {
        and: [
          { prop: "p_status", op: "eq", value: "opt_pub" },
          { prop: "p_public", op: "eq", value: true },
        ],
      },
    },
  });
  const grant = { databaseId: base.id, viewIds: [publicViewId], columns: ["p_name", "p_price"] };
  const patched = await world.patch({
    deskConfig: { debounceMs: 0, tools: ["catalog_search"], bases: [grant] },
  });
  expect(patched.status).toBe(200);
  const bridge = await world.bridgeRow();
  if (!bridge) throw new Error("missing bridge");
  const snap: Snapshot = {
    workspaceId: world.workspaceId,
    bridgeId: bridge.id,
    version: bridge.version,
    epoch: bridge.destinationEpoch,
    sectorId: world.sectorId,
    conversationId: "ecv_snap",
  };
  const search = (query = "Casa") => deskCatalogSearch(server.deps, snap, { query, limit: 10 }, signal());
  return { world, base, table, publicViewId, grant, bridge, snap, search };
}

describe("Desk Base filter snapshot & drift (Emenda E4)", () => {
  test(
    "captures immutable view filter snapshot, blocks forged input, prevents silent view broadening, and exposes drift",
    async () => {
      const f = await seedCatalogFixture();
      const savedGrant = f.bridge.deskConfig.bases?.[0];
      expect(savedGrant?.viewFilterSnapshots?.[f.publicViewId]).toMatchObject({
        filter: {
          and: [
            { prop: "p_status", op: "eq", value: "opt_pub" },
            { prop: "p_public", op: "eq", value: true },
          ],
        },
        schemaVersion: f.table.schemaVersion,
      });
      expect(savedGrant?.viewFilterSnapshots?.[f.publicViewId]?.filterHash).toMatch(/^[0-9a-f]{64}$/);

      const forged = await f.world.patch({
        deskConfig: {
          tools: ["catalog_search"],
          bases: [
            {
              ...f.grant,
              viewFilterSnapshots: {
                [f.publicViewId]: {
                  filter: null,
                  filterHash: "0".repeat(64),
                  schemaVersion: 1,
                  capturedAt: new Date().toISOString(),
                },
              },
            },
          ],
        },
      });
      expect(forged.status).toBe(400);

      expect(await f.search()).toEqual({
        status: "matches",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });

      const beforeList = await call(f.world.admin, "GET", `${f.world.w}/desk/bridges`);
      expect(beforeList.body.bridges[0]).toMatchObject({
        viewFilterDrifted: false,
        deskConfig: {
          bases: [{ databaseId: f.base.id, viewFilterDrifted: false }],
        },
      });
      const beforeRes = await call(
        f.world.admin,
        "GET",
        `${f.world.w}/desk/sectors/${f.world.sectorId}/resources`,
      );
      expect(beforeRes.body.viewFilterDrifted).toBe(false);
      expect(beforeRes.body.driftedBridges).toEqual([]);

      await server.deps.db
        .update(dbViews)
        .set({ config: { filter: null } })
        .where(eq(dbViews.id, f.publicViewId));

      expect(await f.search()).toEqual({
        status: "matches",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });

      const driftedList = await call(f.world.admin, "GET", `${f.world.w}/desk/bridges`);
      expect(driftedList.body.bridges[0]).toMatchObject({
        viewFilterDrifted: true,
        deskConfig: {
          bases: [
            {
              databaseId: f.base.id,
              viewFilterDrifted: true,
              driftedViewIds: [f.publicViewId],
            },
          ],
        },
      });
      const driftedRes = await call(
        f.world.admin,
        "GET",
        `${f.world.w}/desk/sectors/${f.world.sectorId}/resources`,
      );
      expect(driftedRes.body.viewFilterDrifted).toBe(true);
      expect(driftedRes.body.driftedBridges).toEqual([
        {
          bridgeId: f.bridge.id,
          databaseId: f.base.id,
          viewIds: [f.publicViewId],
          reasons: ["view_filter_changed"],
        },
      ]);

      const unrelated = await f.world.patch({
        deskConfig: {
          debounceMs: 500,
          tools: ["catalog_search"],
          bases: [f.grant],
        },
      });
      expect(unrelated.status).toBe(200);
      expect(unrelated.body.bridge.viewFilterDrifted).toBe(true);
      expect(unrelated.body.bridge.deskConfig.bases[0].viewFilterSnapshots[f.publicViewId]).toEqual(
        savedGrant?.viewFilterSnapshots?.[f.publicViewId],
      );
      expect(
        await deskCatalogSearch(
          server.deps,
          { ...f.snap, version: unrelated.body.bridge.version },
          { query: "Casa", limit: 10 },
          signal(),
        ),
      ).toEqual({
        status: "matches",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });

      const refreshed = await f.world.patch({
        deskConfig: {
          debounceMs: 0,
          tools: ["catalog_search"],
          bases: [{ ...f.grant, reapproveViewFilters: true }],
        },
      });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.bridge.viewFilterDrifted).toBe(false);
      expect(refreshed.body.bridge.deskConfig.bases[0].viewFilterSnapshots[f.publicViewId].filter).toBeNull();
      const afterRefresh = await f.world.bridgeRow();
      expect("reapproveViewFilters" in (afterRefresh?.deskConfig.bases?.[0] ?? {})).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "fails closed when a snapshot filter column or option is removed, or the view or snapshot breaks",
    async () => {
      const f = await seedCatalogFixture();
      const tools = new DeskToolset({
        ports: { catalogSearch: (q, s) => deskCatalogSearch(server.deps, f.snap, q, s) },
        leadFields: [],
        processes: [],
      });

      const withoutColumn = f.table.defs.filter((d) => d.id !== "p_public");
      await server.deps.db.update(dbTables).set({ defs: withoutColumn }).where(eq(dbTables.id, f.table.id));
      await server.deps.db
        .update(dbViews)
        .set({ config: { filter: { prop: "p_status", op: "eq", value: "opt_pub" } } })
        .where(eq(dbViews.id, f.publicViewId));

      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "filter_invalid",
      });
      const lookedUnavailable = await tools.lookup(
        { tool: "catalog_search", query: { query: "Casa", limit: 10 } },
        signal(),
      );
      expect(lookedUnavailable.isError).toBe(true);
      expect(lookedUnavailable.status).toBe("unavailable");
      expect(lookedUnavailable.errorCode).toBe("catalog_unavailable");
      expect(JSON.parse(lookedUnavailable.content)).toMatchObject({
        status: "unavailable",
        items: [],
        reason: "filter_invalid",
      });

      const withoutOption = f.table.defs.map((d) =>
        d.id === "p_status" ? { ...d, options: [{ id: "opt_sold", name: "Sold" }] } : d,
      );
      await server.deps.db.update(dbTables).set({ defs: withoutOption }).where(eq(dbTables.id, f.table.id));
      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "filter_invalid",
      });

      await server.deps.db.update(dbTables).set({ defs: f.table.defs }).where(eq(dbTables.id, f.table.id));
      const corrupted = structuredClone(f.bridge.deskConfig);
      const snapEntry = corrupted.bases?.[0]?.viewFilterSnapshots?.[f.publicViewId];
      if (snapEntry) snapEntry.filter = null;
      await server.deps.db
        .update(externalBridges)
        .set({ deskConfig: corrupted })
        .where(eq(externalBridges.id, f.bridge.id));
      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "snapshot_corrupted",
      });

      await server.deps.db
        .update(externalBridges)
        .set({ deskConfig: f.bridge.deskConfig })
        .where(eq(externalBridges.id, f.bridge.id));
      await server.deps.db.delete(dbViews).where(eq(dbViews.id, f.publicViewId));
      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "view_missing",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "legacy bridge without snapshot runs valid live filter while flagging drift, and fails closed on missing or invalid view",
    async () => {
      const f = await seedCatalogFixture();
      await server.deps.db
        .update(externalBridges)
        .set({
          deskConfig: {
            debounceMs: 0,
            tools: ["catalog_search"],
            bases: [{ databaseId: f.base.id, viewIds: [f.publicViewId], columns: ["p_name", "p_price"] }],
          },
        })
        .where(eq(externalBridges.id, f.bridge.id));

      expect(await f.search()).toEqual({
        status: "matches",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });

      const listed = await call(f.world.admin, "GET", `${f.world.w}/desk/bridges`);
      expect(listed.body.bridges[0].viewFilterDrifted).toBe(true);
      const res = await call(f.world.admin, "GET", `${f.world.w}/desk/sectors/${f.world.sectorId}/resources`);
      expect(res.body.driftedBridges).toEqual([
        {
          bridgeId: f.bridge.id,
          databaseId: f.base.id,
          viewIds: [f.publicViewId],
          reasons: ["snapshot_missing"],
        },
      ]);

      await server.deps.db
        .update(dbViews)
        .set({ config: { filter: { prop: "p_deleted", op: "eq", value: "x" } } })
        .where(eq(dbViews.id, f.publicViewId));
      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "filter_invalid",
      });

      await server.deps.db.delete(dbViews).where(eq(dbViews.id, f.publicViewId));
      expect(await f.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "view_missing",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "fails closed as snapshot_corrupted when viewFilterSnapshots map exists but omits a view or is malformed",
    async () => {
      const f = await seedCatalogFixture();
      for (const badSnapshots of [{}, { [f.publicViewId]: null }, null, []]) {
        const corrupted = structuredClone(f.bridge.deskConfig);
        const firstBase = corrupted.bases?.[0];
        if (!firstBase) throw new Error("missing base");
        (firstBase as unknown as Record<string, unknown>).viewFilterSnapshots = badSnapshots;
        await server.deps.db
          .update(externalBridges)
          .set({ deskConfig: corrupted })
          .where(eq(externalBridges.id, f.bridge.id));
        await expect(f.search()).resolves.toEqual({
          status: "unavailable",
          items: [],
          reason: "snapshot_corrupted",
        });
        const res = await call(
          f.world.admin,
          "GET",
          `${f.world.w}/desk/sectors/${f.world.sectorId}/resources`,
        );
        expect(res.body.viewFilterDrifted).toBe(true);
        expect(res.body.driftedBridges).toEqual([
          {
            bridgeId: f.bridge.id,
            databaseId: f.base.id,
            viewIds: [f.publicViewId],
            reasons: ["snapshot_corrupted"],
          },
        ]);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "expands status-group filters on capture so later group edits neither broaden results nor hide drift",
    async () => {
      const world = await deskWorld(server, model);
      const base = await createDatabase(server.deps, {
        workspaceId: world.workspaceId,
        title: "Status Catalog",
        actor: { type: "person", id: world.admin.user.id },
        defs: [
          { id: "p_name", name: "Name", type: "text" },
          {
            id: "p_status",
            name: "Status",
            type: "status",
            options: [
              { id: "st_pub", name: "Public" },
              { id: "st_sold", name: "Sold" },
            ],
            groups: { todo: ["st_pub"], inProgress: [], done: ["st_sold"] },
          },
        ],
        titlePropId: "p_name",
        rows: [
          { p_name: "Casa Aberta", p_status: "st_pub" },
          { p_name: "Casa Vendida", p_status: "st_sold" },
        ],
      });
      await server.deps.db
        .update(dbDatabases)
        .set({ sectorId: world.sectorId })
        .where(eq(dbDatabases.id, base.id));
      const [table] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id));
      if (!table) throw new Error("missing table");
      const viewId = newId("dbv");
      await server.deps.db.insert(dbViews).values({
        id: viewId,
        workspaceId: world.workspaceId,
        databaseId: base.id,
        tableId: table.id,
        name: "Ativos",
        type: "table",
        position: "z",
        config: { filter: { prop: "p_status", op: "group", value: "todo" } },
      });
      const grant = { databaseId: base.id, viewIds: [viewId], columns: ["p_name"] };
      const patched = await world.patch({
        deskConfig: { debounceMs: 0, tools: ["catalog_search"], bases: [grant] },
      });
      expect(patched.status).toBe(200);
      const bridge = await world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");
      expect(bridge.deskConfig.bases?.[0]?.viewFilterSnapshots?.[viewId]?.filter).toEqual({
        prop: "p_status",
        op: "in",
        value: ["st_pub"],
      });
      const snap: Snapshot = {
        workspaceId: world.workspaceId,
        bridgeId: bridge.id,
        version: bridge.version,
        epoch: bridge.destinationEpoch,
        sectorId: world.sectorId,
        conversationId: "ecv_status",
      };
      expect(await deskCatalogSearch(server.deps, snap, { query: "Casa", limit: 10 }, signal())).toEqual({
        status: "matches",
        items: [{ Name: "Casa Aberta" }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });
      const widenedDefs = table.defs.map((d) =>
        d.id === "p_status" ? { ...d, groups: { todo: ["st_pub", "st_sold"], inProgress: [], done: [] } } : d,
      );
      await server.deps.db.update(dbTables).set({ defs: widenedDefs }).where(eq(dbTables.id, table.id));
      expect(await deskCatalogSearch(server.deps, snap, { query: "Casa", limit: 10 }, signal())).toEqual({
        status: "matches",
        items: [{ Name: "Casa Aberta" }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });
      const res = await call(world.admin, "GET", `${world.w}/desk/sectors/${world.sectorId}/resources`);
      expect(res.body.viewFilterDrifted).toBe(true);
      expect(res.body.driftedBridges).toEqual([
        {
          bridgeId: bridge.id,
          databaseId: base.id,
          viewIds: [viewId],
          reasons: ["view_filter_changed"],
        },
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "validates all reachable base grants before returning results even when the first base fills limit",
    async () => {
      const f = await seedCatalogFixture();
      const base2 = await createDatabase(server.deps, {
        workspaceId: f.world.workspaceId,
        title: "Catalog 2",
        actor: { type: "person", id: f.world.admin.user.id },
        defs: [{ id: "p_name", name: "Name", type: "text" }],
        titlePropId: "p_name",
        rows: [{ p_name: "Casa Extra" }],
      });
      await server.deps.db
        .update(dbDatabases)
        .set({ sectorId: f.world.sectorId })
        .where(eq(dbDatabases.id, base2.id));
      const [table2] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base2.id));
      if (!table2) throw new Error("missing table2");
      const view2Id = newId("dbv");
      const view2Row = {
        id: view2Id,
        workspaceId: f.world.workspaceId,
        databaseId: base2.id,
        tableId: table2.id,
        name: "Public 2",
        type: "table" as const,
        position: "z",
        config: { filter: null },
      };
      await server.deps.db.insert(dbViews).values(view2Row);
      const patched = await f.world.patch({
        deskConfig: {
          debounceMs: 0,
          tools: ["catalog_search"],
          bases: [f.grant, { databaseId: base2.id, viewIds: [view2Id], columns: ["p_name"] }],
        },
      });
      expect(patched.status).toBe(200);
      const bridge = await f.world.bridgeRow();
      if (!bridge) throw new Error("missing bridge");
      const snap: Snapshot = {
        workspaceId: f.world.workspaceId,
        bridgeId: bridge.id,
        version: bridge.version,
        epoch: bridge.destinationEpoch,
        sectorId: f.world.sectorId,
        conversationId: "ecv_multi",
      };
      expect(await deskCatalogSearch(server.deps, snap, { query: "Casa", limit: 1 }, signal())).toEqual({
        status: "truncated",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 2,
        normalizedQuery: "casa",
      });

      await server.deps.db.delete(dbViews).where(eq(dbViews.id, view2Id));
      expect(await deskCatalogSearch(server.deps, snap, { query: "Casa", limit: 1 }, signal())).toEqual({
        status: "unavailable",
        items: [],
        reason: "view_missing",
      });

      await server.deps.db.insert(dbViews).values(view2Row);
      const corrupted = structuredClone(bridge.deskConfig);
      const secondBase = corrupted.bases?.[1];
      if (!secondBase) throw new Error("missing second base");
      secondBase.viewFilterSnapshots = {};
      await server.deps.db
        .update(externalBridges)
        .set({ deskConfig: corrupted })
        .where(eq(externalBridges.id, bridge.id));
      expect(await deskCatalogSearch(server.deps, snap, { query: "Casa", limit: 1 }, signal())).toEqual({
        status: "unavailable",
        items: [],
        reason: "snapshot_corrupted",
      });
    },
    SERVER_TEST_MS,
  );
});

describe("Desk sector ACL guard & realtime isolation", () => {
  async function seedAclFixture() {
    const tag = newId("acl").slice(-6);
    const admin = await signedIn(server, "Admin", `admin-${tag}@acl.test`);
    const { workspaceId } = await seedWorkspace(server, admin);
    const sectorMember = await memberOf(server, workspaceId, "SectorMem", `secmem-${tag}@acl.test`);
    const otherSectorMember = await memberOf(server, workspaceId, "OtherSec", `othersec-${tag}@acl.test`);
    const assignedOutsider = await memberOf(server, workspaceId, "Assignee", `assignee-${tag}@acl.test`);
    const outsider = await memberOf(server, workspaceId, "Outsider", `outsider-${tag}@acl.test`);

    const sectorA = await seedDeskSector(server, workspaceId, { name: "Vendas" });
    const sectorB = await seedDeskSector(server, workspaceId, { name: "Financeiro" });
    await server.deps.db.insert(sectorMembers).values([
      { workspaceId, sectorId: sectorA, userId: sectorMember.user.id },
      { workspaceId, sectorId: sectorB, userId: otherSectorMember.user.id },
    ]);
    const w = ws(workspaceId);

    const mkBridge = async (label: string, sectorId: string | null) => {
      const created = await call(admin, "POST", `${w}/desk/bridges`, {
        platform: "whatsapp",
        provider: "uazapi",
        label,
        baseUrl: "https://uaz.example",
        apiToken: `uaz-acl-${label}-${tag}`,
        sectorId,
        deskConfig: { debounceMs: 0 },
      });
      expect(created.status).toBe(201);
      return {
        id: created.body.bridge.id as string,
        hookUrl: created.body.tokenizedWebhookUrl as string,
      };
    };

    const bridgeA = await mkBridge("BridgeA", sectorA);
    const bridgeB = await mkBridge("BridgeB", sectorB);
    const bridgeUnbound = await mkBridge("BridgeUnbound", null);

    const postInbound = async (hookUrl: string, sender: string, text: string) => {
      const res = await fetch(hookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            messageid: newId("wmid"),
            chatid: `${sender}@s.whatsapp.net`,
            sender,
            senderName: `Cliente ${sender.slice(-4)}`,
            text,
          },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { conversationId: string; messageId: string };
    };

    const convA = await postInbound(bridgeA.hookUrl, "5511900000001", "Oi Vendas");
    const convB = await postInbound(bridgeB.hookUrl, "5511900000002", "Oi Financeiro");
    const convUnbound = await postInbound(bridgeUnbound.hookUrl, "5511900000003", "Oi Sem Setor");

    await server.deps.db
      .update(externalConversations)
      .set({ assignedUserId: assignedOutsider.user.id })
      .where(eq(externalConversations.id, convA.conversationId));
    await server.deps.db
      .update(externalConversations)
      .set({ assignedUserId: assignedOutsider.user.id })
      .where(eq(externalConversations.id, convUnbound.conversationId));

    await server.deps.db
      .update(externalMessages)
      .set({
        attachmentsJson: [
          {
            kind: "image",
            name: "doc.jpg",
            mediaStatus: "ready",
            storedMimeType: "image/jpeg",
          },
        ],
      })
      .where(eq(externalMessages.id, convA.messageId));
    await server.deps.blobs.put(
      deskMediaBlobKey(workspaceId, convA.messageId, 0),
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      "image/jpeg",
    );

    const failedMsgId = newId("ems");
    const now = new Date();
    await server.deps.db.insert(externalMessages).values({
      id: failedMsgId,
      workspaceId,
      conversationId: convA.conversationId,
      bridgeId: bridgeA.id,
      destinationEpoch: 1,
      direction: "outbound",
      senderType: "person",
      body: "Failed send",
      deliveryStatus: "failed",
      deliveryAttempts: 1,
      deliveryPayloadJson: { expectedVersion: 1, target: "5511900000001", isAutoReply: false },
      createdAt: now,
      updatedAt: now,
    });

    const unboundFailedMsgId = newId("ems");
    await server.deps.db.insert(externalMessages).values({
      id: unboundFailedMsgId,
      workspaceId,
      conversationId: convUnbound.conversationId,
      bridgeId: bridgeUnbound.id,
      destinationEpoch: 1,
      direction: "outbound",
      senderType: "person",
      body: "Unbound failed",
      deliveryStatus: "failed",
      deliveryAttempts: 1,
      deliveryPayloadJson: { expectedVersion: 1, target: "5511900000003", isAutoReply: false },
      createdAt: now,
      updatedAt: now,
    });

    return {
      workspaceId,
      w,
      admin,
      sectorMember,
      otherSectorMember,
      assignedOutsider,
      outsider,
      sectorA,
      sectorB,
      bridgeA,
      bridgeB,
      bridgeUnbound,
      convA,
      convB,
      convUnbound,
      failedMsgId,
      unboundFailedMsgId,
      postInbound,
    };
  }

  test(
    "enforces sector ACL across list (before LIMIT), get, patch, messages, reply, attachment, retry, draft, and unbound bridges",
    async () => {
      const f = await seedAclFixture();

      const listIds = async (who: Person, query = "") => {
        const res = await call(who, "GET", `${f.w}/desk/conversations${query}`);
        expect(res.status).toBe(200);
        return (res.body.conversations as { id: string }[]).map((c) => c.id);
      };

      expect((await listIds(f.admin)).sort()).toEqual(
        [f.convA.conversationId, f.convB.conversationId, f.convUnbound.conversationId].sort(),
      );
      expect(await listIds(f.sectorMember)).toEqual([f.convA.conversationId]);
      expect(await listIds(f.otherSectorMember)).toEqual([f.convB.conversationId]);
      expect(await listIds(f.assignedOutsider)).toEqual([f.convA.conversationId]);
      expect(await listIds(f.outsider)).toEqual([]);

      expect(await listIds(f.sectorMember, "?limit=1")).toEqual([f.convA.conversationId]);
      expect(await listIds(f.assignedOutsider, "?limit=1")).toEqual([f.convA.conversationId]);

      const checkDeniedEveryRoute = async (who: Person, cid: string, mid: string, failedId: string) => {
        expect((await call(who, "GET", `${f.w}/desk/conversations/${cid}`)).status).toBe(404);
        expect(
          (await call(who, "PATCH", `${f.w}/desk/conversations/${cid}`, { status: "pending" })).status,
        ).toBe(404);
        expect((await call(who, "GET", `${f.w}/desk/conversations/${cid}/messages`)).status).toBe(404);
        expect(
          (
            await call(who, "POST", `${f.w}/desk/conversations/${cid}/messages`, {
              direction: "internal_note",
              body: "Blocked",
            })
          ).status,
        ).toBe(404);
        expect(
          (await call(who, "GET", `${f.w}/desk/conversations/${cid}/messages/${mid}/attachments/0`)).status,
        ).toBe(404);
        expect(
          (await call(who, "POST", `${f.w}/desk/conversations/${cid}/messages/${failedId}/retry`)).status,
        ).toBe(404);
        expect(
          (await call(who, "POST", `${f.w}/desk/conversations/${cid}/draft`, { instruction: "Hi" })).status,
        ).toBe(404);
      };

      await checkDeniedEveryRoute(f.outsider, f.convA.conversationId, f.convA.messageId, f.failedMsgId);
      await checkDeniedEveryRoute(
        f.otherSectorMember,
        f.convA.conversationId,
        f.convA.messageId,
        f.failedMsgId,
      );
      await checkDeniedEveryRoute(
        f.sectorMember,
        f.convUnbound.conversationId,
        f.convUnbound.messageId,
        f.unboundFailedMsgId,
      );
      await checkDeniedEveryRoute(
        f.assignedOutsider,
        f.convUnbound.conversationId,
        f.convUnbound.messageId,
        f.unboundFailedMsgId,
      );

      for (const allowed of [f.admin, f.sectorMember, f.assignedOutsider]) {
        expect(
          (await call(allowed, "GET", `${f.w}/desk/conversations/${f.convA.conversationId}`)).status,
        ).toBe(200);
        expect(
          (await call(allowed, "GET", `${f.w}/desk/conversations/${f.convA.conversationId}/messages`)).status,
        ).toBe(200);
        const attRes = await allowed.browser.json(
          `${f.w}/desk/conversations/${f.convA.conversationId}/messages/${f.convA.messageId}/attachments/0`,
          "GET",
        );
        expect(attRes.status).toBe(200);
        expect(
          (
            await call(allowed, "POST", `${f.w}/desk/conversations/${f.convA.conversationId}/messages`, {
              direction: "internal_note",
              body: `Note by ${allowed.user.name}`,
            })
          ).status,
        ).toBe(201);
        expect(
          (
            await call(allowed, "PATCH", `${f.w}/desk/conversations/${f.convA.conversationId}`, {
              autoReplyOverride: "off",
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await call(allowed, "POST", `${f.w}/desk/conversations/${f.convA.conversationId}/draft`, {
              instruction: "[[reply:Authorized draft]]",
            })
          ).status,
        ).toBe(200);
      }

      expect(
        (
          await call(
            f.assignedOutsider,
            "POST",
            `${f.w}/desk/conversations/${f.convA.conversationId}/messages/${f.failedMsgId}/retry`,
          )
        ).status,
      ).toBe(200);
      expect(
        (await call(f.admin, "GET", `${f.w}/desk/conversations/${f.convUnbound.conversationId}`)).status,
      ).toBe(200);
      expect(
        (
          await call(
            f.admin,
            "POST",
            `${f.w}/desk/conversations/${f.convUnbound.conversationId}/messages/${f.unboundFailedMsgId}/retry`,
          )
        ).status,
      ).toBe(200);

      await expect(
        runDeskDraft(
          server.deps,
          { workspaceId: f.workspaceId, userId: f.outsider.user.id, role: "member", handle: "outsider" },
          f.convA.conversationId,
          { instruction: "Direct call" },
        ),
      ).rejects.toMatchObject({ status: 404 });
    },
    SERVER_TEST_MS,
  );

  test(
    "does not emit desk.bridge_updated to former sector members after unbinding a bridge",
    async () => {
      const f = await seedAclFixture();
      const adminSock = await TestSocket.open(f.admin.browser, f.workspaceId);
      const secSock = await TestSocket.open(f.sectorMember.browser, f.workspaceId);
      const outsiderSock = await TestSocket.open(f.outsider.browser, f.workspaceId);
      try {
        const unbound = await call(f.admin, "PATCH", `${f.w}/desk/bridges/${f.bridgeA.id}`, {
          sectorId: null,
        });
        expect(unbound.status).toBe(200);
        const isBridgeA = (frame: Record<string, unknown>) =>
          frame.type === "event" &&
          (frame.event as { type?: string; bridgeId?: string }).type === "desk.bridge_updated" &&
          (frame.event as { bridgeId?: string }).bridgeId === f.bridgeA.id;
        await adminSock.next(isBridgeA);
        await settle(server);
        await Bun.sleep(60);
        expect(secSock.frames.some(isBridgeA)).toBe(false);
        expect(outsiderSock.frames.some(isBridgeA)).toBe(false);
      } finally {
        adminSock.close();
        secSock.close();
        outsiderSock.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "fails closed when access is revoked during draft media wait, LLM completion, or before write commits",
    async () => {
      const f = await seedAclFixture();
      const memberMe = {
        workspaceId: f.workspaceId,
        userId: f.sectorMember.user.id,
        role: "member" as const,
        handle: "secmem",
      };
      const revokeMember = () =>
        server.deps.db
          .delete(sectorMembers)
          .where(
            and(
              eq(sectorMembers.workspaceId, f.workspaceId),
              eq(sectorMembers.sectorId, f.sectorA),
              eq(sectorMembers.userId, f.sectorMember.user.id),
            ),
          );
      const restoreMember = () =>
        server.deps.db
          .insert(sectorMembers)
          .values({ workspaceId: f.workspaceId, sectorId: f.sectorA, userId: f.sectorMember.user.id })
          .onConflictDoNothing();

      await server.deps.db
        .update(externalMessages)
        .set({
          attachmentsJson: [
            {
              kind: "image",
              name: "pending.jpg",
              url: "https://media.example/pending.jpg",
              mediaStatus: "pending",
            },
          ],
        })
        .where(eq(externalMessages.id, f.convA.messageId));
      let releaseFetch!: () => void;
      let fetchStarted!: () => void;
      const started = new Promise<void>((r) => {
        fetchStarted = r;
      });
      const gate = new Promise<void>((r) => {
        releaseFetch = r;
      });
      const mediaJob = ingestDeskMessageMedia(server.deps, {
        workspaceId: f.workspaceId,
        messageId: f.convA.messageId,
        expectedEpoch: 1,
        provider: "uazapi",
        baseUrl: "https://uaz.example",
        apiToken: "tok",
        fetch: Object.assign(
          async () => {
            fetchStarted();
            await gate;
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
              status: 200,
              headers: { "content-type": "image/jpeg" },
            });
          },
          { preconnect: () => {} },
        ),
      });
      await started;
      let llmCalls = 0;
      const draftDeps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          completeForSector: async (input: Parameters<typeof server.deps.runtime.completeForSector>[0]) => {
            llmCalls += 1;
            return server.deps.runtime.completeForSector(input);
          },
        },
      };
      const draftDuringMedia = runDeskDraft(draftDeps, memberMe, f.convA.conversationId, {
        instruction: "[[reply:Should not run]]",
      });
      await Bun.sleep(20);
      await revokeMember();
      releaseFetch();
      await mediaJob;
      await expect(draftDuringMedia).rejects.toMatchObject({ status: 404 });
      expect(llmCalls).toBe(0);

      await restoreMember();
      const notesBefore = (
        await server.deps.db
          .select({ id: externalMessages.id })
          .from(externalMessages)
          .where(
            and(
              eq(externalMessages.conversationId, f.convA.conversationId),
              eq(externalMessages.direction, "internal_note"),
            ),
          )
      ).length;
      const revokingLlmDeps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          completeForSector: async () => {
            await revokeMember();
            return { ok: true as const, text: "Draft after revoke", runId: newId("run") };
          },
        },
      };
      await expect(
        createDeskDraft(revokingLlmDeps, memberMe, f.convA.conversationId, {
          instruction: "Hi",
          saveAsNote: true,
        }),
      ).rejects.toMatchObject({ status: 404 });
      const notesAfterDraft = (
        await server.deps.db
          .select({ id: externalMessages.id })
          .from(externalMessages)
          .where(
            and(
              eq(externalMessages.conversationId, f.convA.conversationId),
              eq(externalMessages.direction, "internal_note"),
            ),
          )
      ).length;
      expect(notesAfterDraft).toBe(notesBefore);

      const dbBeforeTx = new Proxy(server.deps.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: Parameters<typeof target.transaction>) => {
              await revokeMember();
              return target.transaction(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      await restoreMember();
      await expect(
        updateDeskConversation({ ...server.deps, db: dbBeforeTx }, memberMe, f.convA.conversationId, {
          status: "resolved",
        }),
      ).rejects.toMatchObject({ status: 404 });
      const [convAfterPatch] = await server.deps.db
        .select({ status: externalConversations.status })
        .from(externalConversations)
        .where(eq(externalConversations.id, f.convA.conversationId));
      expect(convAfterPatch?.status).toBe("open");

      await restoreMember();
      await expect(
        createDeskMessage({ ...server.deps, db: dbBeforeTx }, memberMe, f.convA.conversationId, {
          direction: "internal_note",
          body: "Should fail",
        }),
      ).rejects.toMatchObject({ status: 404 });
      const notesAfterMsg = (
        await server.deps.db
          .select({ id: externalMessages.id })
          .from(externalMessages)
          .where(
            and(
              eq(externalMessages.conversationId, f.convA.conversationId),
              eq(externalMessages.direction, "internal_note"),
            ),
          )
      ).length;
      expect(notesAfterMsg).toBe(notesBefore);

      const outboundBefore = (
        await server.deps.db
          .select({ id: externalMessages.id })
          .from(externalMessages)
          .where(
            and(
              eq(externalMessages.conversationId, f.convA.conversationId),
              eq(externalMessages.direction, "outbound"),
            ),
          )
      ).length;
      await restoreMember();
      await expect(
        createDeskMessage({ ...server.deps, db: dbBeforeTx }, memberMe, f.convA.conversationId, {
          direction: "outbound",
          body: "Should not send",
        }),
      ).rejects.toMatchObject({ status: 404 });
      const outboundAfter = (
        await server.deps.db
          .select({ id: externalMessages.id })
          .from(externalMessages)
          .where(
            and(
              eq(externalMessages.conversationId, f.convA.conversationId),
              eq(externalMessages.direction, "outbound"),
            ),
          )
      ).length;
      expect(outboundAfter).toBe(outboundBefore);

      await restoreMember();
      await expect(
        retryDeskMessage({ ...server.deps, db: dbBeforeTx }, memberMe, f.convA.conversationId, f.failedMsgId),
      ).rejects.toMatchObject({ status: 404 });
      const [failedAfter] = await server.deps.db
        .select({ deliveryStatus: externalMessages.deliveryStatus })
        .from(externalMessages)
        .where(eq(externalMessages.id, f.failedMsgId));
      expect(failedAfter?.deliveryStatus).toBe("failed");
    },
    SERVER_TEST_MS,
  );

  test(
    "delivers Desk realtime events only to authorized sector/assignee/admin sockets and never leaks to outsiders",
    async () => {
      const f = await seedAclFixture();
      const adminSock = await TestSocket.open(f.admin.browser, f.workspaceId);
      const secSock = await TestSocket.open(f.sectorMember.browser, f.workspaceId);
      const assignedSock = await TestSocket.open(f.assignedOutsider.browser, f.workspaceId);
      const outsiderSock = await TestSocket.open(f.outsider.browser, f.workspaceId);
      try {
        await f.postInbound(f.bridgeA.hookUrl, "5511900000001", "Mensagem setor A");
        const isConvA = (frame: Record<string, unknown>) =>
          frame.type === "event" &&
          (frame.event as { conversationId?: string }).conversationId === f.convA.conversationId;
        await adminSock.next(isConvA);
        await secSock.next(isConvA);
        await assignedSock.next(isConvA);

        await f.postInbound(f.bridgeUnbound.hookUrl, "5511900000003", "Mensagem sem setor");
        const isUnbound = (frame: Record<string, unknown>) =>
          frame.type === "event" &&
          (frame.event as { conversationId?: string }).conversationId === f.convUnbound.conversationId;
        await adminSock.next(isUnbound);
        await settle(server);
        await Bun.sleep(60);

        const eventFrames = (sock: TestSocket) =>
          sock.frames.filter((fr) => fr.type === "event").map((fr) => fr.event as Record<string, unknown>);
        expect(eventFrames(outsiderSock)).toEqual([]);
        expect(eventFrames(secSock).some((e) => e.conversationId === f.convUnbound.conversationId)).toBe(
          false,
        );
        expect(eventFrames(assignedSock).some((e) => e.conversationId === f.convUnbound.conversationId)).toBe(
          false,
        );
      } finally {
        adminSock.close();
        secSock.close();
        assignedSock.close();
        outsiderSock.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 hardening: incomplete snapshots fail closed & sanitize on admin read, demoted admins and revoked draft lookups fail closed, and delete uses atomic returning",
    async () => {
      const cat = await seedCatalogFixture();
      const txConfigs: unknown[] = [];
      const origTx = server.deps.db.transaction.bind(server.deps.db);
      const trackedDb = new Proxy(server.deps.db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return (...args: Parameters<typeof origTx>) => {
              txConfigs.push(args[1]);
              return origTx(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      expect(
        await deskCatalogSearch(
          { ...server.deps, db: trackedDb },
          cat.snap,
          { query: "Casa", limit: 10 },
          signal(),
        ),
      ).toEqual({
        status: "matches",
        items: [{ Name: "Casa Jardim", Price: 500_000 }],
        totalMatches: 1,
        normalizedQuery: "casa",
      });
      expect(txConfigs).toContainEqual({ isolationLevel: "repeatable read", accessMode: "read only" });

      const incompleteCfg = structuredClone(cat.bridge.deskConfig);
      const rawSnap = incompleteCfg.bases?.[0]?.viewFilterSnapshots?.[cat.publicViewId] as
        | Record<string, unknown>
        | undefined;
      if (rawSnap) delete rawSnap.capturedAt;
      await server.deps.db
        .update(externalBridges)
        .set({ deskConfig: incompleteCfg })
        .where(eq(externalBridges.id, cat.bridge.id));

      expect(await cat.search()).toEqual({
        status: "unavailable",
        items: [],
        reason: "snapshot_corrupted",
      });
      const listed = await call(cat.world.admin, "GET", `${cat.world.w}/desk/bridges`);
      expect(listed.status).toBe(200);
      expect(listed.body.bridges[0]).toMatchObject({
        viewFilterDrifted: true,
        deskConfig: {
          bases: [
            {
              databaseId: cat.base.id,
              viewFilterDrifted: true,
              driftedViewIds: [cat.publicViewId],
            },
          ],
        },
      });
      expect(listed.body.bridges[0].deskConfig.bases[0].viewFilterSnapshots).toBeUndefined();

      const f = await seedAclFixture();
      const adminMe = {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
        role: "owner" as const,
        handle: "admin",
      };
      const memberMe = {
        workspaceId: f.workspaceId,
        userId: f.sectorMember.user.id,
        role: "member" as const,
        handle: "secmem",
      };

      let modelCalls = 0;
      const origProvider = server.deps.runtime.providerForSector.bind(server.deps.runtime);
      const origComplete = server.deps.runtime.completeForSector.bind(server.deps.runtime);
      const providerRevokeDeps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          providerForSector: async (...args: Parameters<typeof origProvider>) => {
            await server.deps.db
              .delete(sectorMembers)
              .where(
                and(
                  eq(sectorMembers.workspaceId, f.workspaceId),
                  eq(sectorMembers.sectorId, f.sectorA),
                  eq(sectorMembers.userId, f.sectorMember.user.id),
                ),
              );
            return origProvider(...args);
          },
          completeForSector: async (...args: Parameters<typeof origComplete>) => {
            modelCalls++;
            return origComplete(...args);
          },
        },
      };
      await expect(
        runDeskDraft(providerRevokeDeps, memberMe, f.convA.conversationId, { instruction: "Hi" }),
      ).rejects.toMatchObject({ status: 404 });
      expect(modelCalls).toBe(0);

      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: f.workspaceId, sectorId: f.sectorA, userId: f.sectorMember.user.id });
      const completeRevokeDeps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          completeForSector: async () => {
            await server.deps.db
              .delete(sectorMembers)
              .where(
                and(
                  eq(sectorMembers.workspaceId, f.workspaceId),
                  eq(sectorMembers.sectorId, f.sectorA),
                  eq(sectorMembers.userId, f.sectorMember.user.id),
                ),
              );
            return { ok: true as const, text: "Should never return", runId: "run_revoked_post" };
          },
        },
      };
      await expect(
        createDeskDraft(completeRevokeDeps, memberMe, f.convA.conversationId, { saveAsNote: false }),
      ).rejects.toMatchObject({ status: 404 });

      const demoteDeps = {
        ...server.deps,
        runtime: {
          ...server.deps.runtime,
          completeForSector: async () => {
            await server.deps.db
              .update(members)
              .set({ role: "member" })
              .where(and(eq(members.workspaceId, f.workspaceId), eq(members.userId, f.admin.user.id)));
            return { ok: true as const, text: "Demoted note", runId: "run_demoted_admin" };
          },
        },
      };
      await expect(
        createDeskDraft(demoteDeps, adminMe, f.convA.conversationId, { saveAsNote: true }),
      ).rejects.toMatchObject({ status: 404 });
      const demotedNotes = await server.deps.db
        .select()
        .from(externalMessages)
        .where(
          and(
            eq(externalMessages.conversationId, f.convA.conversationId),
            eq(externalMessages.runId, "run_demoted_admin"),
          ),
        );
      expect(demotedNotes).toHaveLength(0);
      await expect(
        updateDeskConversation(server.deps, adminMe, f.convA.conversationId, { status: "pending" }),
      ).rejects.toMatchObject({ status: 404 });

      await server.deps.db
        .update(members)
        .set({ role: "owner" })
        .where(and(eq(members.workspaceId, f.workspaceId), eq(members.userId, f.admin.user.id)));
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: f.workspaceId, sectorId: f.sectorA, userId: f.sectorMember.user.id });

      const deliveredTo: string[] = [];
      const origToUser = server.deps.hub.toUser.bind(server.deps.hub);
      server.deps.hub.toUser = ((wsId, userId, ev, opts) => {
        if (wsId === f.workspaceId && ev.type === "desk.bridge_updated" && ev.bridgeId === f.bridgeA.id) {
          deliveredTo.push(userId);
        }
        return origToUser(wsId, userId, ev, opts);
      }) as typeof server.deps.hub.toUser;
      try {
        await server.deps.db
          .update(externalBridges)
          .set({ sectorId: null })
          .where(eq(externalBridges.id, f.bridgeA.id));
        await deleteDeskBridge(server.deps, adminMe, f.bridgeA.id);
      } finally {
        server.deps.hub.toUser = origToUser;
      }
      expect(deliveredTo).toEqual([f.admin.user.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "initial human outbound send records authorizer in payload and revokes launch after sector removal",
    async () => {
      const f = await seedAclFixture();
      const memberMe = {
        workspaceId: f.workspaceId,
        userId: f.sectorMember.user.id,
        role: "member" as const,
      };
      const [conv] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, f.convA.conversationId));
      if (!conv) throw new Error("expected conv");

      const saved = await saveHumanOutboundDeskMessage(
        server.deps,
        memberMe,
        conv,
        {
          senderType: "person",
          senderId: f.sectorMember.user.id,
          senderName: "Sector Member",
          body: "Queued human outbound reply",
          attachmentsJson: [],
        },
        { target: "5511999900001", isGroup: false },
        () => {},
        () => false,
      );
      expect(saved.msg.authorizedByUserId).toBe(f.sectorMember.user.id);
      expect(saved.msg.deliveryPayloadJson?.authorizedByUserId).toBe(f.sectorMember.user.id);

      const columnOnlyId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: columnOnlyId,
        workspaceId: f.workspaceId,
        conversationId: conv.id,
        bridgeId: f.bridgeA.id,
        destinationEpoch: conv.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        senderId: f.sectorMember.user.id,
        senderName: "Sector Member",
        body: "Column-only authorizer reply",
        deliveryStatus: "pending",
        authorizedByUserId: f.sectorMember.user.id,
        deliveryPayloadJson: {
          expectedVersion: saved.bridge.version,
          target: "5511999900001",
          isGroup: false,
          isAutoReply: false,
        },
      });

      await server.deps.db
        .delete(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, f.workspaceId),
            eq(sectorMembers.sectorId, f.sectorA),
            eq(sectorMembers.userId, f.sectorMember.user.id),
          ),
        );

      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(2);
      await settle(server);

      const [revokedInitial] = await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.id, saved.msg.id));
      expect([revokedInitial?.deliveryStatus, revokedInitial?.deliveryError]).toEqual([
        "revoked",
        "authorizer_revoked",
      ]);

      const [revokedColumnOnly] = await server.deps.db
        .select()
        .from(externalMessages)
        .where(eq(externalMessages.id, columnOnlyId));
      expect([revokedColumnOnly?.deliveryStatus, revokedColumnOnly?.deliveryError]).toEqual([
        "revoked",
        "authorizer_revoked",
      ]);
    },
    SERVER_TEST_MS,
  );
});
