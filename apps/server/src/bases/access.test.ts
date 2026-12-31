import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import ExcelJS from "exceljs";
import { apiError, basesApi } from "../../test/bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, seedChannel, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import { wikiApi } from "../../test/wiki-api";
import { baseReadable } from "../ci/evaluator";
import { fromPremiseChallenged } from "../decisions/projectors";
import { enqueueDecision, listDecisions } from "../decisions/service";
import { premiseChallengedDecisions } from "../events/subscribers";
import {
  listBaseResources,
  listBasesRead,
  McpToolError,
  queryBaseRead,
  readBaseMarkdown,
} from "../mcp-domains";
import { coordinatorViewer, findBase, reachesBase } from "../runtime/coordinator/knowledge";
import type { ToolContext } from "../runtime/tools";
import { backfillSearch, dbAccess, reindexRows } from "../search-index";
import type { RunningServer } from "../server";
import { resolveWikiMentions, searchWikiMentions } from "../wiki/mentions";
import { checkWatchersForDatabase, createWatcher, listWatchers } from "../wiki/watchers";
import {
  type BaseViewer,
  canReadBaseForSectors,
  canReadDatabase,
  DB_ROW_CHUNK_MARKER,
  isPublicDatabase,
  publicDatabasesSql,
  publicDbRowSql,
  readableDatabasesSql,
} from "./access";
import { rowChunks } from "./core";
import { redactRowsSnapshot, unreadableDerivedPropIds } from "./derived-access";
import { exportCsv, exportXlsx, XLSX_MIME } from "./export";
import { linkedRollupStatus } from "./links";
import { baseAudience, emitBaseEvent } from "./realtime";
import { BASE_UNDOERS } from "./undo";

let server: RunningServer;
let n = 0;
const email = (who: string) => `${who}${++n}@bases-access.test`;
const W = (ws: string) => `/api/v1/workspaces/${ws}`;

beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

async function seedSector(workspaceId: string, name: string) {
  const id = newId("sec");
  await server.deps.db.insert(schema.sectors).values({
    id,
    workspaceId,
    name,
    slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${++n}`,
  });
  return id;
}

async function addSectorMember(workspaceId: string, sectorId: string, userId: string) {
  await server.deps.db.insert(schema.sectorMembers).values({ workspaceId, sectorId, userId });
}

async function seedFixture() {
  const admin = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, admin, "Acme");
  const secMember = await memberOf(server, workspaceId, "Beto", email("beto"));
  const outsideMember = await memberOf(server, workspaceId, "Caio", email("caio"));
  const otherAdmin = await signedIn(server, "Duda", email("duda"));
  const otherWs = await seedWorkspace(server, otherAdmin, "Other");

  const secA = await seedSector(workspaceId, "Finance");
  const secB = await seedSector(workspaceId, "Sales");
  await addSectorMember(workspaceId, secA, secMember.user.id);

  const privateCh = await seedChannel(server, workspaceId, {
    name: "secret-room",
    visibility: "private",
    members: [admin],
  });
  const secACh = await seedChannel(server, workspaceId, {
    name: "finance-room",
    visibility: "public",
    members: [admin, secMember, outsideMember],
  });
  await server.deps.db.update(schema.channels).set({ sectorId: secA }).where(eq(schema.channels.id, secACh));

  const wiki = wikiApi(admin.browser);
  const pubPage = await wiki.createWikiPage(workspaceId, { title: "Public Host", body: "open" });
  const privPageCreated = await wiki.createWikiPage(workspaceId, { title: "Private Host", body: "secret" });
  const privPage = await wiki.setWikiPageAccess(workspaceId, privPageCreated.slug, {
    kind: "private",
    userIds: [admin.user.id],
    agentIds: [],
  });
  const chanPageCreated = await wiki.createWikiPage(workspaceId, { title: "Channel Host", body: "chan" });
  const chanPage = await wiki.setWikiPageAccess(workspaceId, chanPageCreated.slug, {
    kind: "channel",
    channelId: privateCh,
  });
  const trashedPage = await wiki.createWikiPage(workspaceId, { title: "Trashed Host", body: "gone" });
  const archivedPage = await wiki.createWikiPage(workspaceId, { title: "Archived Host", body: "old" });

  const [privFileRow] = await server.deps.db
    .insert(schema.files)
    .values({
      id: newId("fil"),
      workspaceId,
      channelId: privateCh,
      kind: "table",
      title: "Private Table",
      version: 1,
      createdBy: { type: "person", id: admin.user.id },
      updatedBy: { type: "person", id: admin.user.id },
    })
    .returning();
  if (!privFileRow) throw new Error("failed to seed private file");

  const [pubFileRow] = await server.deps.db
    .insert(schema.files)
    .values({
      id: newId("fil"),
      workspaceId,
      channelId: null,
      kind: "table",
      title: "Public Table",
      version: 1,
      createdBy: { type: "person", id: admin.user.id },
      updatedBy: { type: "person", id: admin.user.id },
    })
    .returning();
  if (!pubFileRow) throw new Error("failed to seed public file");

  const adminApi = basesApi(admin.browser);
  const openBase = await adminApi.create(workspaceId, { title: "Open Base" });
  const sectorBase = await adminApi.create(workspaceId, { title: "Finance Ledger" });
  const grantedBase = await adminApi.create(workspaceId, { title: "Shared Forecast" });
  const revokedBase = await adminApi.create(workspaceId, { title: "Revoked Forecast" });
  const secPrivPageBase = await adminApi.create(workspaceId, {
    title: "Finance Secret Page Base",
    pageSlug: privPage.slug,
  });
  const pubPageBase = await adminApi.create(workspaceId, {
    title: "Public Page Base",
    pageSlug: pubPage.slug,
  });
  const chanPageBase = await adminApi.create(workspaceId, {
    title: "Channel Page Base",
    pageSlug: chanPage.slug,
  });
  const trashedPageBase = await adminApi.create(workspaceId, {
    title: "Trashed Page Base",
    pageSlug: trashedPage.slug,
  });
  const archivedPageBase = await adminApi.create(workspaceId, {
    title: "Archived Page Base",
    pageSlug: archivedPage.slug,
  });
  const privFileBase = await adminApi.create(workspaceId, { title: "Private File Base" });
  const pubFileBase = await adminApi.create(workspaceId, { title: "Public File Base" });

  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sectorId: secA })
    .where(eq(schema.dbDatabases.id, sectorBase.id));
  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sectorId: secA })
    .where(eq(schema.dbDatabases.id, grantedBase.id));
  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sectorId: secA })
    .where(eq(schema.dbDatabases.id, revokedBase.id));
  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sectorId: secA })
    .where(eq(schema.dbDatabases.id, secPrivPageBase.id));
  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sourceFileId: privFileRow.id })
    .where(eq(schema.dbDatabases.id, privFileBase.id));
  await server.deps.db
    .update(schema.dbDatabases)
    .set({ sourceFileId: pubFileRow.id })
    .where(eq(schema.dbDatabases.id, pubFileBase.id));

  await server.deps.db.insert(schema.sectorGrants).values([
    {
      id: newId("sg"),
      workspaceId,
      sectorId: secB,
      resourceKind: "database",
      resourceId: grantedBase.id,
      createdBy: admin.user.id,
    },
    {
      id: newId("sg"),
      workspaceId,
      sectorId: secB,
      resourceKind: "database",
      resourceId: revokedBase.id,
      createdBy: admin.user.id,
      revokedAt: new Date(),
    },
  ]);

  await wiki.deleteWikiPage(workspaceId, trashedPage.slug);
  await server.deps.db
    .update(schema.knowledgePages)
    .set({ docStatus: "archived" })
    .where(
      and(
        eq(schema.knowledgePages.workspaceId, workspaceId),
        eq(schema.knowledgePages.slug, archivedPage.slug),
      ),
    );

  const agent = await seedAgent(server, workspaceId, admin, {
    channels: [general, secACh],
    scopes: ["context:read", "bases:read", "bases:write"],
  });

  return {
    workspaceId,
    general,
    secACh,
    privateCh,
    secA,
    secB,
    admin,
    secMember,
    outsideMember,
    otherAdmin,
    otherWsId: otherWs.workspaceId,
    agent,
    privPage,
    pubPage,
    privFileRow,
    bases: {
      open: openBase,
      sector: sectorBase,
      granted: grantedBase,
      revoked: revokedBase,
      secPrivPage: secPrivPageBase,
      pubPage: pubPageBase,
      chanPage: chanPageBase,
      trashedPage: trashedPageBase,
      archivedPage: archivedPageBase,
      privFile: privFileBase,
      pubFile: pubFileBase,
    },
  };
}

describe("bases unified access guard", () => {
  test(
    "SQL and in-memory guards have 100% parity across sector, page, file, grant, agent, and public rules",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const allBases = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.workspaceId, f.workspaceId));
      const byKey = Object.fromEntries(
        Object.entries(f.bases).map(([k, b]) => {
          const row = allBases.find((r) => r.id === b.id);
          if (!row) throw new Error(`missing base ${k}`);
          return [k, row];
        }),
      );
      type Key = keyof typeof f.bases;

      const cases: { name: string; viewer: BaseViewer; expectReadable: Key[] }[] = [
        {
          name: "workspace admin (configure)",
          viewer: { workspaceId: f.workspaceId, userId: f.admin.user.id },
          expectReadable: [
            "open",
            "sector",
            "granted",
            "revoked",
            "secPrivPage",
            "pubPage",
            "chanPage",
            "archivedPage",
            "privFile",
            "pubFile",
          ],
        },
        {
          name: "sector A member (strict intersection with private page and private file)",
          viewer: { workspaceId: f.workspaceId, userId: f.secMember.user.id },
          expectReadable: ["open", "sector", "granted", "revoked", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "member outside sector A",
          viewer: { workspaceId: f.workspaceId, userId: f.outsideMember.user.id },
          expectReadable: ["open", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "outsider from another workspace",
          viewer: { workspaceId: f.workspaceId, userId: f.otherAdmin.user.id },
          expectReadable: [],
        },
        {
          name: "agent in sector A without user",
          viewer: { workspaceId: f.workspaceId, agentId: f.agent.id, sectorIds: [f.secA] },
          expectReadable: ["open", "sector", "granted", "revoked", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "agent in sector B sees granted base but not ungranted or revoked",
          viewer: { workspaceId: f.workspaceId, agentId: f.agent.id, sectorIds: [f.secB] },
          expectReadable: ["open", "granted", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "agent without sectors sees only workspace-open bases",
          viewer: { workspaceId: f.workspaceId, agentId: f.agent.id, sectorIds: [] },
          expectReadable: ["open", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "agent in sector A acting for outside member intersects strictly",
          viewer: {
            workspaceId: f.workspaceId,
            agentId: f.agent.id,
            userId: f.outsideMember.user.id,
            sectorIds: [f.secA],
          },
          expectReadable: ["open", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "agent in sector A acting for sector A member sees sector A bases",
          viewer: {
            workspaceId: f.workspaceId,
            agentId: f.agent.id,
            userId: f.secMember.user.id,
            sectorIds: [f.secA],
          },
          expectReadable: ["open", "sector", "granted", "revoked", "pubPage", "archivedPage", "pubFile"],
        },
        {
          name: "empty viewer fails closed",
          viewer: { workspaceId: f.workspaceId },
          expectReadable: [],
        },
      ];

      for (const tc of cases) {
        const sqlIds = new Set(
          (
            await db
              .select({ id: schema.dbDatabases.id })
              .from(schema.dbDatabases)
              .where(readableDatabasesSql(tc.viewer))
          ).map((r) => r.id),
        );
        for (const [key, row] of Object.entries(byKey)) {
          const want = tc.expectReadable.includes(key as Key);
          const gotSql = sqlIds.has(row.id);
          const gotMem = await canReadDatabase(db, tc.viewer, row);
          expect({ case: tc.name, key, gotSql, gotMem }).toEqual({
            case: tc.name,
            key,
            gotSql: want,
            gotMem: want,
          });
        }
      }

      const publicSqlIds = new Set(
        (
          await db
            .select({ id: schema.dbDatabases.id })
            .from(schema.dbDatabases)
            .where(publicDatabasesSql(f.workspaceId))
        ).map((r) => r.id),
      );
      const wantPublic = new Set<Key>(["open", "pubPage", "pubFile"]);
      for (const [key, row] of Object.entries(byKey)) {
        const want = wantPublic.has(key as Key);
        const gotSql = publicSqlIds.has(row.id);
        const gotMem = await isPublicDatabase(db, f.workspaceId, row.id);
        expect({ key, gotSql, gotMem }).toEqual({ key, gotSql: want, gotMem: want });
      }

      const evalCases: { sectors: string[]; key: Key; want: boolean }[] = [
        { sectors: [], key: "open", want: true },
        { sectors: [], key: "sector", want: false },
        { sectors: [f.secA], key: "sector", want: true },
        { sectors: [f.secA], key: "secPrivPage", want: false },
        { sectors: [f.secB], key: "granted", want: true },
        { sectors: [f.secB], key: "revoked", want: false },
        { sectors: [f.secB], key: "sector", want: false },
        { sectors: [f.secA], key: "trashedPage", want: false },
      ];
      for (const ec of evalCases) {
        const id = f.bases[ec.key].id;
        expect(await canReadBaseForSectors(db, f.workspaceId, ec.sectors, id)).toBe(ec.want);
        expect(await baseReadable(db, f.workspaceId, ec.sectors, id)).toBe(ec.want);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "all HTTP routes return 404 for outside member and for sector member blocked by private host page",
    async () => {
      const f = await seedFixture();
      const adminApi = basesApi(f.admin.browser);
      const secApi = basesApi(f.secMember.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const targets = [
        {
          label: "sector base denied to outside member",
          base: f.bases.sector,
          actor: f.outsideMember,
          api: outApi,
        },
        {
          label: "sector base with private host page denied to sector member",
          base: f.bases.secPrivPage,
          actor: f.secMember,
          api: secApi,
        },
      ];

      for (const t of targets) {
        const table = t.base.tables[0];
        const view = t.base.views[0];
        if (!table || !view) throw new Error("missing table/view");
        const row = await adminApi.createRow(f.workspaceId, t.base.id, table.id, {
          props: { [table.titlePropId]: `SecretRow-${t.base.id}` },
        });

        const listed = await t.api.list(f.workspaceId);
        expect(listed.bases.some((b) => b.id === t.base.id)).toBe(false);

        const routeCalls: [string, () => Promise<number>][] = [
          ["GET base", async () => (await apiError(t.api.get(f.workspaceId, t.base.id))).status],
          [
            "PATCH base",
            async () => (await apiError(t.api.update(f.workspaceId, t.base.id, { title: "X" }))).status,
          ],
          ["DELETE base", async () => (await apiError(t.api.remove(f.workspaceId, t.base.id))).status],
          [
            "PUT schema",
            async () =>
              (
                await apiError(
                  t.api.saveSchema(f.workspaceId, t.base.id, table.id, {
                    defs: table.defs,
                    parentVersion: table.schemaVersion,
                  }),
                )
              ).status,
          ],
          [
            "POST query",
            async () => (await apiError(t.api.query(f.workspaceId, t.base.id, table.id))).status,
          ],
          [
            "POST summaries",
            async () => (await apiError(t.api.summaries(f.workspaceId, t.base.id, table.id, {}))).status,
          ],
          [
            "POST aggregate",
            async () => (await apiError(t.api.aggregate(f.workspaceId, t.base.id, table.id, {}))).status,
          ],
          [
            "POST row",
            async () =>
              (
                await apiError(
                  t.api.createRow(f.workspaceId, t.base.id, table.id, {
                    props: { [table.titlePropId]: "N" },
                  }),
                )
              ).status,
          ],
          [
            "POST bulk",
            async () =>
              (
                await apiError(
                  t.api.bulkRows(f.workspaceId, t.base.id, table.id, {
                    ops: [{ props: { [table.titlePropId]: "B" } }],
                  }),
                )
              ).status,
          ],
          ["GET row", async () => (await apiError(t.api.getRow(f.workspaceId, t.base.id, row.id))).status],
          [
            "PATCH row",
            async () =>
              (
                await apiError(
                  t.api.updateRow(f.workspaceId, t.base.id, row.id, { props: { [table.titlePropId]: "U" } }),
                )
              ).status,
          ],
          [
            "DELETE row",
            async () => (await apiError(t.api.deleteRow(f.workspaceId, t.base.id, row.id))).status,
          ],
          [
            "POST view",
            async () =>
              (
                await apiError(
                  t.api.createView(f.workspaceId, t.base.id, {
                    tableId: table.id,
                    name: "V2",
                    type: "table",
                  }),
                )
              ).status,
          ],
          [
            "PATCH view",
            async () =>
              (await apiError(t.api.updateView(f.workspaceId, t.base.id, view.id, { name: "V3" }))).status,
          ],
          [
            "DELETE view",
            async () => (await apiError(t.api.deleteView(f.workspaceId, t.base.id, view.id))).status,
          ],
          [
            "POST import csv",
            async () =>
              (await apiError(t.api.importCsv(f.workspaceId, t.base.id, table.id, { csv: "Name\nA" })))
                .status,
          ],
          [
            "POST import xlsx",
            async () =>
              (
                await t.actor.browser.fetch(
                  `${W(f.workspaceId)}/bases/${t.base.id}/tables/${table.id}/import.xlsx`,
                  {
                    method: "POST",
                    headers: { "content-type": XLSX_MIME },
                    body: new Uint8Array([0x50, 0x4b]),
                  },
                )
              ).status,
          ],
          [
            "POST export csv",
            async () =>
              (
                await t.actor.browser.json(
                  `${W(f.workspaceId)}/bases/${t.base.id}/tables/${table.id}/export`,
                  "POST",
                  {},
                )
              ).status,
          ],
          [
            "GET export xlsx",
            async () =>
              (
                await t.actor.browser.fetch(
                  `${W(f.workspaceId)}/bases/${t.base.id}/tables/${table.id}/export.xlsx`,
                )
              ).status,
          ],
        ];

        for (const [op, run] of routeCalls) {
          expect({ target: t.label, op, status: await run() }).toEqual({
            target: t.label,
            op,
            status: 404,
          });
        }
      }

      expect(
        (await apiError(outApi.create(f.workspaceId, { title: "Bad Host", pageSlug: f.privPage.slug })))
          .status,
      ).toBe(404);
      const fromFileRes = await f.outsideMember.browser.json(`${W(f.workspaceId)}/bases/from-file`, "POST", {
        fileId: f.privFileRow.id,
      });
      expect(fromFileRes.status).toBe(404);

      const secTable = f.bases.sector.tables[0];
      if (!secTable) throw new Error("missing sector table");
      expect((await secApi.get(f.workspaceId, f.bases.sector.id)).id).toBe(f.bases.sector.id);
      const createdBySec = await secApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "Allowed Entry" },
      });
      expect(createdBySec.id.startsWith("dbr_")).toBe(true);
      expect((await adminApi.get(f.workspaceId, f.bases.sector.id)).id).toBe(f.bases.sector.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "linked bases, views, relations, linkedTitles, relationTargets, and row relation writes enforce source base access",
    async () => {
      const f = await seedFixture();
      const adminApi = basesApi(f.admin.browser);
      const secApi = basesApi(f.secMember.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const secTable = f.bases.sector.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !openTable) throw new Error("missing tables");

      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "TopSecretDeal" },
      });

      expect(
        (await apiError(outApi.create(f.workspaceId, { title: "Leak Link", linkedTableId: secTable.id })))
          .status,
      ).toBe(404);
      expect(
        (
          await apiError(
            outApi.createView(f.workspaceId, f.bases.open.id, {
              tableId: secTable.id,
              name: "Leak View",
              type: "table",
            }),
          )
        ).status,
      ).toBe(404);
      const badRelSchema = await apiError(
        outApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
          defs: [
            ...openTable.defs,
            { id: "p_rel_leak", name: "LeakRel", type: "relation", relation: { tableId: secTable.id } },
          ],
          parentVersion: openTable.schemaVersion,
        }),
      );
      expect(badRelSchema).toEqual({ status: 400, code: "base.invalid_schema" });

      const linkedView = await adminApi.createView(f.workspaceId, f.bases.open.id, {
        tableId: secTable.id,
        name: "Finance View",
        type: "table",
      });
      await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          ...openTable.defs,
          { id: "p_rel", name: "Deal", type: "relation", relation: { tableId: secTable.id } },
        ],
        parentVersion: openTable.schemaVersion,
      });
      const openRow = await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "Public Wrapper", p_rel: [secRow.id] },
      });

      const outBase = await outApi.get(f.workspaceId, f.bases.open.id);
      expect(outBase.tables.map((t) => t.id)).toEqual([openTable.id]);
      expect(outBase.views.some((v) => v.id === linkedView.id)).toBe(false);
      expect(outBase.relationTargets).toEqual([]);

      const secBaseView = await secApi.get(f.workspaceId, f.bases.open.id);
      expect(secBaseView.tables.map((t) => t.id)).toContain(secTable.id);
      expect(secBaseView.views.some((v) => v.id === linkedView.id)).toBe(true);
      expect(secBaseView.relationTargets.map((rt) => rt.tableId)).toEqual([secTable.id]);

      expect((await apiError(outApi.query(f.workspaceId, f.bases.open.id, secTable.id))).status).toBe(404);
      expect((await secApi.query(f.workspaceId, f.bases.open.id, secTable.id)).total).toBe(1);

      const outQuery = await outApi.query(f.workspaceId, f.bases.open.id, openTable.id);
      expect(outQuery.linked[secRow.id]).toBeUndefined();
      const outDetail = await outApi.getRow(f.workspaceId, f.bases.open.id, openRow.id);
      expect(outDetail.linked[secRow.id]).toBeUndefined();

      const secQuery = await secApi.query(f.workspaceId, f.bases.open.id, openTable.id);
      expect(secQuery.linked[secRow.id]?.title).toBe("TopSecretDeal");

      const outWriteRel = await apiError(
        outApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
          props: { [openTable.titlePropId]: "Probe", p_rel: [secRow.id] },
        }),
      );
      expect(outWriteRel).toEqual({ status: 400, code: "base.invalid_props" });

      const outBulkRel = await apiError(
        outApi.bulkRows(f.workspaceId, f.bases.open.id, openTable.id, {
          ops: [{ props: { [openTable.titlePropId]: "ProbeBulk", p_rel: [secRow.id] } }],
        }),
      );
      expect(outBulkRel).toEqual({ status: 400, code: "base.invalid_props" });

      const secWriteRel = await secApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "LegitLink", p_rel: [secRow.id] },
      });
      expect(secWriteRel.props.p_rel).toEqual([secRow.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "search, MCP, wiki mentions, and agent base-tools enforce the unified access guard",
    async () => {
      const f = await seedFixture();
      const adminApi = basesApi(f.admin.browser);
      const secTable = f.bases.sector.tables[0];
      const secPrivTable = f.bases.secPrivPage.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !secPrivTable || !openTable) throw new Error("missing tables");

      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "ZirconBudgetToken" },
      });
      await adminApi.createRow(f.workspaceId, f.bases.secPrivPage.id, secPrivTable.id, {
        props: { [secPrivTable.titlePropId]: "QuartzSecretToken" },
      });
      await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "OpenPublicToken" },
      });

      const searchIds = async (userId: string, q: string) =>
        (
          await server.deps.search.search({ workspaceId: f.workspaceId, userId }, q, {
            kinds: ["db_row"],
          })
        ).map((h) => h.source.id);

      expect(await searchIds(f.admin.user.id, "ZirconBudgetToken")).toContain(secRow.id);
      expect(await searchIds(f.secMember.user.id, "ZirconBudgetToken")).toContain(secRow.id);
      expect(await searchIds(f.outsideMember.user.id, "ZirconBudgetToken")).toEqual([]);
      expect(await searchIds(f.secMember.user.id, "QuartzSecretToken")).toEqual([]);
      expect(await searchIds(f.admin.user.id, "QuartzSecretToken")).toHaveLength(1);

      const memberObj = (userId: string, role: "admin" | "member", handle: string) => ({
        workspaceId: f.workspaceId,
        userId,
        role,
        handle,
      });
      const outMe = memberObj(f.outsideMember.user.id, "member", "caio");
      const secMe = memberObj(f.secMember.user.id, "member", "beto");

      expect(await listBasesRead(server.deps, outMe, {})).not.toContain(f.bases.sector.id);
      expect(await listBasesRead(server.deps, secMe, {})).toContain(f.bases.sector.id);
      expect(
        (await listBaseResources(server.deps, outMe, 50)).some((r) => r.name === f.bases.sector.id),
      ).toBe(false);
      expect(
        (await listBaseResources(server.deps, secMe, 50)).some((r) => r.name === f.bases.sector.id),
      ).toBe(true);
      await expect(queryBaseRead(server.deps, outMe, { baseId: f.bases.sector.id })).rejects.toThrow(
        McpToolError,
      );
      await expect(
        readBaseMarkdown(server.deps, outMe, f.bases.sector.id, () => new McpToolError("missing")),
      ).rejects.toThrow(McpToolError);
      expect(await queryBaseRead(server.deps, secMe, { baseId: f.bases.sector.id })).toContain(
        "ZirconBudgetToken",
      );

      const outMentions = await searchWikiMentions(server.deps.db, outMe, {
        q: "Finance",
        kind: "base",
      });
      expect(outMentions.some((m) => m.id === f.bases.sector.id)).toBe(false);
      const secMentions = await searchWikiMentions(server.deps.db, secMe, {
        q: "Finance",
        kind: "base",
      });
      expect(secMentions.some((m) => m.id === f.bases.sector.id)).toBe(true);
      const resolvedOut = await resolveWikiMentions(server.deps.db, outMe, [
        { kind: "base", id: f.bases.sector.id },
        { kind: "row", id: secRow.id },
      ]);
      expect(resolvedOut).toHaveLength(2);
      expect(resolvedOut.every((r) => r.accessible === false)).toBe(true);

      const generalRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });
      expect((await generalRun.call("list_bases", {})).content).not.toContain(f.bases.sector.id);
      expect((await generalRun.call("query_base", { base: f.bases.sector.id })).isError).toBe(true);

      const secRunAllowed = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.secACh,
        asker: f.secMember,
      });
      expect((await secRunAllowed.call("list_bases", {})).content).toContain(f.bases.sector.id);
      expect((await secRunAllowed.call("query_base", { base: f.bases.sector.id })).content).toContain(
        "ZirconBudgetToken",
      );

      const secRunOutsideAsker = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.secACh,
        asker: f.outsideMember,
      });
      expect((await secRunOutsideAsker.call("list_bases", {})).content).not.toContain(f.bases.sector.id);
      expect((await secRunOutsideAsker.call("read_base_schema", { base: f.bases.sector.id })).isError).toBe(
        true,
      );
      expect((await secRunOutsideAsker.call("query_base", { base: f.bases.sector.id })).isError).toBe(true);
      const blockedUpsert = await secRunOutsideAsker.call(
        "upsert_base_rows",
        {
          base: f.bases.sector.id,
          rows: [{ values: { Name: "Blocked" } }],
        },
        {
          requestApproval: async () => ({
            id: "ap_test",
            decision: "approved",
            reason: null,
            byName: null,
          }),
        },
      );
      expect(blockedUpsert.isError).toBe(true);
      expect(blockedUpsert.content).toContain("not found");
    },
    SERVER_TEST_MS,
  );

  test(
    "archived agents, deleted source files, private-project source files, and cloud embed SQL fail closed",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const adminApi = basesApi(f.admin.browser);

      const archivedAgent = await seedAgent(server, f.workspaceId, f.admin, {
        channels: [f.general, f.secACh],
        scopes: ["context:read", "bases:read"],
      });
      await db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, archivedAgent.id));

      const privateProjId = newId("prj");
      await db.insert(schema.projects).values({
        id: privateProjId,
        workspaceId: f.workspaceId,
        name: "Secret Project",
        visibility: "private",
      });
      const [privProjFile] = await db
        .insert(schema.files)
        .values({
          id: newId("fil"),
          workspaceId: f.workspaceId,
          projectId: privateProjId,
          kind: "table",
          title: "Private Project Table",
          version: 1,
          createdBy: { type: "person", id: f.admin.user.id },
          updatedBy: { type: "person", id: f.admin.user.id },
        })
        .returning();
      const [deletedFile] = await db
        .insert(schema.files)
        .values({
          id: newId("fil"),
          workspaceId: f.workspaceId,
          kind: "table",
          title: "Deleted Table",
          version: 1,
          deletedAt: new Date(),
          createdBy: { type: "person", id: f.admin.user.id },
          updatedBy: { type: "person", id: f.admin.user.id },
        })
        .returning();
      if (!privProjFile || !deletedFile) throw new Error("failed to seed files");

      const privProjBase = await adminApi.create(f.workspaceId, { title: "Private Project Base" });
      const deletedFileBase = await adminApi.create(f.workspaceId, { title: "Deleted File Base" });
      await db
        .update(schema.dbDatabases)
        .set({ sourceFileId: privProjFile.id })
        .where(eq(schema.dbDatabases.id, privProjBase.id));
      await db
        .update(schema.dbDatabases)
        .set({ sourceFileId: deletedFile.id })
        .where(eq(schema.dbDatabases.id, deletedFileBase.id));

      const [openRow] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.id, f.bases.open.id));
      const [privProjBaseRow] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.id, privProjBase.id));
      const [deletedFileBaseRow] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.id, deletedFileBase.id));
      if (!openRow || !privProjBaseRow || !deletedFileBaseRow) throw new Error("missing bases");

      const archivedViewer: BaseViewer = {
        workspaceId: f.workspaceId,
        agentId: archivedAgent.id,
        sectorIds: [f.secA],
      };
      const archivedSqlIds = new Set(
        (
          await db
            .select({ id: schema.dbDatabases.id })
            .from(schema.dbDatabases)
            .where(readableDatabasesSql(archivedViewer))
        ).map((r) => r.id),
      );
      expect(archivedSqlIds.has(openRow.id)).toBe(false);
      expect(await canReadDatabase(db, archivedViewer, openRow)).toBe(false);

      const outViewer: BaseViewer = { workspaceId: f.workspaceId, userId: f.outsideMember.user.id };
      const outSqlIds = new Set(
        (
          await db
            .select({ id: schema.dbDatabases.id })
            .from(schema.dbDatabases)
            .where(readableDatabasesSql(outViewer))
        ).map((r) => r.id),
      );
      expect(outSqlIds.has(privProjBaseRow.id)).toBe(false);
      expect(await canReadDatabase(db, outViewer, privProjBaseRow)).toBe(false);
      expect(outSqlIds.has(deletedFileBaseRow.id)).toBe(false);
      expect(await canReadDatabase(db, outViewer, deletedFileBaseRow)).toBe(false);

      const openTable = f.bases.open.tables[0];
      const secTable = f.bases.sector.tables[0];
      const privPageTable = f.bases.secPrivPage.tables[0];
      const privFileTable = f.bases.privFile.tables[0];
      if (!openTable || !secTable || !privPageTable || !privFileTable) throw new Error("missing tables");

      const openDbRow = await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "EmbedOpen" },
      });
      const secDbRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "EmbedSec" },
      });
      const privPageDbRow = await adminApi.createRow(
        f.workspaceId,
        f.bases.secPrivPage.id,
        privPageTable.id,
        {
          props: { [privPageTable.titlePropId]: "EmbedPrivPage" },
        },
      );
      const privFileDbRow = await adminApi.createRow(f.workspaceId, f.bases.privFile.id, privFileTable.id, {
        props: { [privFileTable.titlePropId]: "EmbedPrivFile" },
      });

      const access = dbAccess(db);
      const embedSql = access.cloudEmbedSourceSql?.({
        sourceKind: sql`${schema.searchChunks.sourceKind}`,
        sourceId: sql`${schema.searchChunks.sourceId}`,
      });
      if (!embedSql) throw new Error("missing cloudEmbedSourceSql");
      const embedRows = await db
        .select({ sourceId: schema.searchChunks.sourceId })
        .from(schema.searchChunks)
        .where(
          and(
            eq(schema.searchChunks.workspaceId, f.workspaceId),
            eq(schema.searchChunks.sourceKind, "db_row"),
            embedSql,
          ),
        );
      const embedIds = new Set(embedRows.map((r) => r.sourceId));
      expect(embedIds.has(openDbRow.id)).toBe(true);
      expect(embedIds.has(secDbRow.id)).toBe(false);
      expect(embedIds.has(privPageDbRow.id)).toBe(false);
      expect(embedIds.has(privFileDbRow.id)).toBe(false);

      const pubDirect = await db
        .select({ id: schema.dbRows.id })
        .from(schema.dbRows)
        .where(and(eq(schema.dbRows.workspaceId, f.workspaceId), publicDbRowSql(sql`${schema.dbRows.id}`)));
      const pubDirectIds = new Set(pubDirect.map((r) => r.id));
      expect(pubDirectIds.has(openDbRow.id)).toBe(true);
      expect(pubDirectIds.has(secDbRow.id)).toBe(false);
      expect(pubDirectIds.has(privPageDbRow.id)).toBe(false);
      expect(pubDirectIds.has(privFileDbRow.id)).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "rollups and formulas over restricted bases are redacted everywhere and omitted from search_chunks",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const adminApi = basesApi(f.admin.browser);
      const secApi = basesApi(f.secMember.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const secTable = f.bases.sector.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !openTable) throw new Error("missing tables");

      await adminApi.saveSchema(f.workspaceId, f.bases.sector.id, secTable.id, {
        defs: [...secTable.defs, { id: "p_amt", name: "Amount", type: "number" }],
        parentVersion: secTable.schemaVersion,
      });
      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "ClassifiedDeal", p_amt: 987654 },
      });

      const savedOpen = await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          ...openTable.defs,
          { id: "p_rel", name: "Deal", type: "relation", relation: { tableId: secTable.id } },
          {
            id: "p_roll",
            name: "DealAmount",
            type: "rollup",
            rollup: { relationPropId: "p_rel", targetPropId: "p_amt", fn: "sum" },
          },
          {
            id: "p_f1",
            name: "Doubled",
            type: "formula",
            formula: { expression: 'prop("DealAmount") * 2' },
          },
          {
            id: "p_f2",
            name: "Chained",
            type: "formula",
            formula: { expression: 'prop("Doubled") + 1' },
          },
        ],
        parentVersion: openTable.schemaVersion,
      });
      const openRow = await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "PublicSummary", p_rel: [secRow.id] },
      });

      const secQuery = await secApi.query(f.workspaceId, f.bases.open.id, openTable.id);
      expect(secQuery.rows[0]?.computed.p_roll).toBe(987654);
      expect(secQuery.rows[0]?.computed.p_f1).toBe(1975308);
      expect(secQuery.rows[0]?.computed.p_f2).toBe(1975309);

      const secFilter = await secApi.query(f.workspaceId, f.bases.open.id, openTable.id, {
        filter: { prop: "p_roll", op: "gt", value: 1 },
      });
      expect(secFilter.total).toBe(1);
      const outQuery = await outApi.query(f.workspaceId, f.bases.open.id, openTable.id, {
        filter: { prop: "p_roll", op: "gt", value: 1 },
      });
      expect(outQuery.total).toBe(0);
      const outQueryAll = await outApi.query(f.workspaceId, f.bases.open.id, openTable.id);
      expect(outQueryAll.rows[0]?.computed.p_roll).toBeUndefined();
      expect(outQueryAll.rows[0]?.computed.p_f1).toBeUndefined();
      expect(outQueryAll.rows[0]?.computed.p_f2).toBeUndefined();

      const outDetail = await outApi.getRow(f.workspaceId, f.bases.open.id, openRow.id);
      expect(outDetail.computed.p_roll).toBeUndefined();
      expect(outDetail.computed.p_f1).toBeUndefined();
      expect(outDetail.computed.p_f2).toBeUndefined();

      const outSum = await outApi.summaries(f.workspaceId, f.bases.open.id, openTable.id, {
        summaries: { p_roll: "sum", p_f1: "sum", p_f2: "sum" },
      });
      expect(outSum.values.p_roll).toBe(0);
      expect(outSum.values.p_f1).toBe(0);
      expect(outSum.values.p_f2).toBe(0);

      const outAgg = await outApi.aggregate(f.workspaceId, f.bases.open.id, openTable.id, {
        y: "p_roll",
        agg: "sum",
      });
      expect(outAgg.groups[0]?.value).toBe(0);

      const [openTableRow] = await db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, savedOpen.id));
      if (!openTableRow) throw new Error("missing openTableRow");
      const outViewer: BaseViewer = { workspaceId: f.workspaceId, userId: f.outsideMember.user.id };
      const outCsv = await exportCsv(
        server.deps,
        openTableRow,
        null,
        { type: "person", id: f.outsideMember.user.id },
        outViewer,
      );
      expect(outCsv.csv).not.toContain("987654");
      expect(outCsv.csv).not.toContain("1975308");
      expect(outCsv.csv).not.toContain("1975309");

      const outXlsx = await exportXlsx(
        server.deps,
        openTableRow,
        null,
        { type: "person", id: f.outsideMember.user.id },
        outViewer,
      );
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(outXlsx.bytes.slice().buffer as ArrayBuffer);
      const sheetText = JSON.stringify(wb.worksheets[0]?.getSheetValues() ?? []);
      expect(sheetText).not.toContain("987654");
      expect(sheetText).not.toContain("1975308");
      expect(sheetText).not.toContain("1975309");

      const outMe = {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
        role: "member" as const,
        handle: "caio",
      };
      const mcpQuery = await queryBaseRead(server.deps, outMe, { baseId: f.bases.open.id });
      expect(mcpQuery).not.toContain("987654");
      expect(mcpQuery).not.toContain("1975308");
      expect(mcpQuery).not.toContain("1975309");
      const mcpMd = await readBaseMarkdown(
        server.deps,
        outMe,
        f.bases.open.id,
        () => new McpToolError("missing"),
      );
      expect(mcpMd).not.toContain("987654");
      expect(mcpMd).not.toContain("1975308");
      expect(mcpMd).not.toContain("1975309");

      const agentSqlRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.outsideMember,
      });
      const agentSqlOut = await agentSqlRun.call("query_base", { base: f.bases.open.id });
      expect(agentSqlOut.isError).toBe(false);
      expect(agentSqlOut.content).toContain("PublicSummary");
      expect(agentSqlOut.content).not.toContain("987654");
      expect(agentSqlOut.content).not.toContain("1975308");
      expect(agentSqlOut.content).not.toContain("1975309");

      await db
        .update(schema.dbTables)
        .set({ calcVersion: openTableRow.calcVersion + 1, calcDoneVersion: 0 })
        .where(eq(schema.dbTables.id, openTable.id));
      await db.update(schema.dbRows).set({ calcVersion: 0 }).where(eq(schema.dbRows.id, openRow.id));
      const agentPureRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.outsideMember,
      });
      const agentPureOut = await agentPureRun.call(
        "query_base",
        { base: f.bases.open.id },
        { pureRead: true },
      );
      expect(agentPureOut.isError).toBe(false);
      expect(agentPureOut.content).toContain("PublicSummary");
      expect(agentPureOut.content).not.toContain("987654");
      expect(agentPureOut.content).not.toContain("1975308");
      expect(agentPureOut.content).not.toContain("1975309");

      const chunks = await db
        .select({ title: schema.searchChunks.title, text: schema.searchChunks.text })
        .from(schema.searchChunks)
        .where(
          and(eq(schema.searchChunks.sourceKind, "db_row"), eq(schema.searchChunks.sourceId, openRow.id)),
        );
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.map((c) => c.title).join(" ")).toContain("PublicSummary");
      const allChunkText = chunks.map((c) => c.text).join("\n");
      expect(allChunkText).not.toContain("987654");
      expect(allChunkText).not.toContain("1975308");
      expect(allChunkText).not.toContain("1975309");

      const [openDbRowRecord] = await db
        .select({ props: schema.dbRows.props })
        .from(schema.dbRows)
        .where(eq(schema.dbRows.id, openRow.id));
      if (!openDbRowRecord) throw new Error("missing openDbRowRecord");
      const directChunks = rowChunks(
        openTableRow,
        {
          id: openRow.id,
          workspaceId: f.workspaceId,
          props: openDbRowRecord.props,
          computed: { p_roll: 987654, p_f1: 1975308, p_f2: 1975309 },
          body: null,
          createdAt: new Date(),
          createdBy: { type: "person", id: f.admin.user.id },
          editedAt: new Date(),
          editedBy: { type: "person", id: f.admin.user.id },
        },
        () => "Ana",
      );
      expect(directChunks[0]?.text ?? "").not.toContain("987654");
      expect(directChunks[0]?.text ?? "").not.toContain("1975308");
      expect(directChunks[0]?.text ?? "").not.toContain("1975309");
    },
    SERVER_TEST_MS,
  );

  test(
    "hidden linked views, undo/redo after revocation, coordinator sourceFileId, watcher decisions, from-file, read_base_schema, and realtime audience",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const adminApi = basesApi(f.admin.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const secTable = f.bases.sector.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !openTable) throw new Error("missing tables");

      const linkedView = await adminApi.createView(f.workspaceId, f.bases.open.id, {
        tableId: secTable.id,
        name: "HiddenFinance",
        type: "table",
      });
      expect((await apiError(outApi.deleteView(f.workspaceId, f.bases.open.id, linkedView.id))).status).toBe(
        404,
      );

      const schemaRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.outsideMember,
      });
      const schemaOut = await schemaRun.call("read_base_schema", { base: f.bases.open.id });
      expect(schemaOut.isError).toBe(false);
      expect(schemaOut.content).not.toContain("HiddenFinance");

      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "BeforeRevoke" },
      });
      const actionId = newId("rev");
      await db.insert(schema.reversibleActions).values({
        id: actionId,
        workspaceId: f.workspaceId,
        agentId: f.agent.id,
        kind: "base_rows_upserted",
        target: { type: "base", id: f.bases.sector.id, title: f.bases.sector.title },
        params: {
          tableId: secTable.id,
          created: [secRow.id],
          updated: [],
        },
      });
      const [actionRow] = await db
        .select()
        .from(schema.reversibleActions)
        .where(eq(schema.reversibleActions.id, actionId));
      if (!actionRow) throw new Error("missing actionRow");
      expect(
        await apiError(BASE_UNDOERS.base_rows_upserted.undo(server.deps, actionRow, f.outsideMember.user.id)),
      ).toEqual({ status: 409, code: "action.gone" });
      expect(
        await apiError(BASE_UNDOERS.base_rows_upserted.redo(server.deps, actionRow, f.outsideMember.user.id)),
      ).toEqual({ status: 409, code: "action.gone" });

      const [privFileBaseRow] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.id, f.bases.privFile.id));
      if (!privFileBaseRow) throw new Error("missing privFileBaseRow");
      const fakeCtx = {
        deps: server.deps,
        workspaceId: f.workspaceId,
        agent: f.agent,
      } as unknown as ToolContext;
      const outRequester = { userId: f.outsideMember.user.id, role: "member" as const };
      expect(await reachesBase(fakeCtx, outRequester, privFileBaseRow)).toBe(false);
      await expect(findBase(fakeCtx, outRequester, f.bases.privFile.id)).rejects.toThrow("not found");
      const archivedCtx = {
        ...fakeCtx,
        agent: { ...f.agent, archivedAt: new Date() },
      } as unknown as ToolContext;
      expect(
        await reachesBase(archivedCtx, { userId: f.admin.user.id, role: "owner" }, privFileBaseRow),
      ).toBe(false);

      const [pubPageRow] = await db
        .select({ id: schema.knowledgePages.id })
        .from(schema.knowledgePages)
        .where(
          and(
            eq(schema.knowledgePages.workspaceId, f.workspaceId),
            eq(schema.knowledgePages.slug, f.pubPage.slug),
          ),
        );
      if (!pubPageRow) throw new Error("missing pubPageRow");
      const watcherDecision = await enqueueDecision(
        db,
        fromPremiseChallenged({
          workspaceId: f.workspaceId,
          sectorId: null,
          watcherId: "kw_test",
          pageId: pubPageRow.id,
          databaseId: f.bases.open.id,
          sourceDatabaseId: f.bases.sector.id,
          title: "Restricted premise",
          observed: "sum = 0",
          eventId: `evt_${++n}`,
        }),
      );
      const outMember = {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
        role: "member" as const,
        handle: "caio",
      };
      const secMemberObj = {
        workspaceId: f.workspaceId,
        userId: f.secMember.user.id,
        role: "member" as const,
        handle: "beto",
      };
      const outDecisions = await listDecisions(db, outMember);
      expect(outDecisions.decisions.some((d) => d.id === watcherDecision.row.id)).toBe(false);
      const secDecisions = await listDecisions(db, secMemberObj);
      expect(secDecisions.decisions.some((d) => d.id === watcherDecision.row.id)).toBe(true);

      const [openTableFile] = await db
        .select()
        .from(schema.files)
        .where(and(eq(schema.files.workspaceId, f.workspaceId), sql`${schema.files.channelId} is null`));
      if (!openTableFile) throw new Error("missing open table file");
      const [secFileBase] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.sourceFileId, openTableFile.id));
      if (!secFileBase) throw new Error("missing open file base");
      await db
        .update(schema.dbDatabases)
        .set({ sectorId: f.secA })
        .where(eq(schema.dbDatabases.id, secFileBase.id));
      const fromFileRes = await f.outsideMember.browser.json(`${W(f.workspaceId)}/bases/from-file`, "POST", {
        fileId: openTableFile.id,
      });
      expect(fromFileRes.status).toBe(404);

      const sectorAud = await baseAudience(db, f.workspaceId, f.bases.sector.id);
      expect(Array.isArray(sectorAud)).toBe(true);
      const wsEvents: unknown[] = [];
      const userEvents: string[] = [];
      emitBaseEvent(
        {
          hub: {
            toWorkspace(_ws, ev) {
              wsEvents.push(ev);
            },
            toUser(_ws, userId) {
              userEvents.push(userId);
            },
          },
        },
        f.workspaceId,
        sectorAud,
        { type: "base.updated", baseId: f.bases.sector.id },
      );
      expect(wsEvents).toHaveLength(0);
      expect(userEvents).toContain(f.admin.user.id);
      expect(userEvents).toContain(f.secMember.user.id);
      expect(userEvents).not.toContain(f.outsideMember.user.id);
    },
    SERVER_TEST_MS,
  );

  test(
    "mutation responses, conflict payloads, watchers, legacy decisions, linkedRollupStatus, coordinator archived sectors, and stale missing targets fail closed",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const adminApi = basesApi(f.admin.browser);
      const secApi = basesApi(f.secMember.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const secTable = f.bases.sector.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !openTable) throw new Error("missing tables");

      await adminApi.saveSchema(f.workspaceId, f.bases.sector.id, secTable.id, {
        defs: [...secTable.defs, { id: "p_amt", name: "Amount", type: "number" }],
        parentVersion: secTable.schemaVersion,
      });
      await db
        .update(schema.dbTables)
        .set({ name: "ClassifiedFinanceTable" })
        .where(eq(schema.dbTables.id, secTable.id));
      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "SecretRow", p_amt: 654321 },
      });

      await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          ...openTable.defs,
          { id: "p_rel", name: "Deal", type: "relation", relation: { tableId: secTable.id } },
          {
            id: "p_roll",
            name: "DealAmount",
            type: "rollup",
            rollup: { relationPropId: "p_rel", targetPropId: "p_amt", fn: "sum" },
          },
          {
            id: "p_f1",
            name: "Doubled",
            type: "formula",
            formula: { expression: 'prop("DealAmount") * 2' },
          },
        ],
        parentVersion: openTable.schemaVersion,
      });
      const openRow = await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "LinkedPublic", p_rel: [secRow.id] },
      });

      const createdOut = await outApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "OutCreated" },
      });
      expect(createdOut.computed.p_roll).toBeUndefined();
      expect(createdOut.computed.p_f1).toBeUndefined();

      const patchedOut = await outApi.updateRow(f.workspaceId, f.bases.open.id, openRow.id, {
        props: { [openTable.titlePropId]: "LinkedPublicEdited" },
      });
      expect(patchedOut.computed.p_roll).toBeUndefined();
      expect(patchedOut.computed.p_f1).toBeUndefined();

      const bulkOut = await outApi.bulkRows(f.workspaceId, f.bases.open.id, openTable.id, {
        ops: [{ rowId: openRow.id, props: { [openTable.titlePropId]: "LinkedPublicBulk" } }],
      });
      expect(bulkOut.rows[0]?.computed.p_roll).toBeUndefined();
      expect(bulkOut.rows[0]?.computed.p_f1).toBeUndefined();

      const conflictRes = await f.outsideMember.browser.json(
        `${W(f.workspaceId)}/bases/${f.bases.open.id}/rows/${openRow.id}`,
        "PATCH",
        { props: { [openTable.titlePropId]: "Stale" }, parentVersion: 1 },
      );
      expect(conflictRes.status).toBe(409);
      const conflictText = await conflictRes.text();
      expect(conflictText).not.toContain("654321");
      expect(conflictText).not.toContain("1308642");

      const secPatched = await secApi.updateRow(f.workspaceId, f.bases.open.id, openRow.id, {
        props: { [openTable.titlePropId]: "LinkedPublicSec" },
      });
      expect(secPatched.computed.p_roll).toBe(654321);
      expect(secPatched.computed.p_f1).toBe(1308642);

      const upsertRun = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.outsideMember,
      });
      const upsertConflict = await upsertRun.call(
        "upsert_base_rows",
        {
          base: f.bases.open.id,
          rows: [{ id: openRow.id, parentVersion: 1, values: { Name: "StaleTool" } }],
        },
        {
          requestApproval: async () => ({ id: "ap_u", decision: "approved", reason: null, byName: null }),
        },
      );
      expect(upsertConflict.isError).toBe(true);
      expect(upsertConflict.content).toContain("conflict");
      expect(upsertConflict.content).not.toContain("654321");
      expect(upsertConflict.content).not.toContain("1308642");

      const outMember = {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
        role: "member" as const,
        handle: "caio",
      };
      const secMe = {
        workspaceId: f.workspaceId,
        userId: f.secMember.user.id,
        role: "member" as const,
        handle: "beto",
      };
      const adminMe = {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
        role: "owner" as const,
        handle: "ana",
      };

      expect(
        await apiError(
          createWatcher(server.deps, outMember, {
            name: "ProbeRollup",
            databaseId: f.bases.open.id,
            pageSlug: f.pubPage.slug,
            query: { tableId: openTable.id, agg: "sum", prop: "p_roll" },
            assertion: { op: "lt", value: 100 },
          }),
        ),
      ).toEqual({ status: 404, code: "not_found" });
      expect(
        await apiError(
          createWatcher(server.deps, outMember, {
            name: "ProbeFilter",
            databaseId: f.bases.open.id,
            pageSlug: f.pubPage.slug,
            query: {
              tableId: openTable.id,
              agg: "count",
              filter: { prop: "p_f1", op: "gt", value: 10 },
            },
            assertion: { op: "lt", value: 1 },
          }),
        ),
      ).toEqual({ status: 404, code: "not_found" });

      const secWatcher = await createWatcher(server.deps, secMe, {
        name: "DerivedWatcher",
        databaseId: f.bases.open.id,
        pageSlug: f.pubPage.slug,
        query: { tableId: openTable.id, agg: "sum", prop: "p_roll" },
        assertion: { op: "lt", value: 100 },
      });
      expect((await listWatchers(server.deps, outMember)).some((w) => w.id === secWatcher.id)).toBe(false);
      expect((await listWatchers(server.deps, secMe)).some((w) => w.id === secWatcher.id)).toBe(true);

      const [premiseEvent] = await db
        .select()
        .from(schema.domainEvents)
        .where(
          and(
            eq(schema.domainEvents.workspaceId, f.workspaceId),
            eq(schema.domainEvents.type, "knowledge.premise_challenged"),
            eq(schema.domainEvents.subjectId, secWatcher.id),
          ),
        );
      if (!premiseEvent) throw new Error("missing premise event");
      expect(premiseEvent.payload.depDatabaseIds).toEqual([f.bases.sector.id]);

      await premiseChallengedDecisions(server.deps).handle({
        ...premiseEvent,
        occurredAt: premiseEvent.occurredAt.toISOString(),
        attempt: 1,
      });
      expect(
        (await listDecisions(db, outMember)).decisions.some((d) => d.payload.watcherId === secWatcher.id),
      ).toBe(false);
      expect(
        (await listDecisions(db, secMe)).decisions.some((d) => d.payload.watcherId === secWatcher.id),
      ).toBe(true);
      expect(
        (await listDecisions(db, adminMe)).decisions.some((d) => d.payload.watcherId === secWatcher.id),
      ).toBe(true);

      await db
        .delete(schema.sectorMembers)
        .where(
          and(
            eq(schema.sectorMembers.workspaceId, f.workspaceId),
            eq(schema.sectorMembers.sectorId, f.secA),
            eq(schema.sectorMembers.userId, f.secMember.user.id),
          ),
        );
      const checks = await checkWatchersForDatabase(server.deps, f.workspaceId, f.bases.open.id);
      expect(checks.find((c) => c.row.id === secWatcher.id)?.skipped).toBe("no_access");

      const legacyMissing = await enqueueDecision(db, {
        workspaceId: f.workspaceId,
        kind: "premise_challenged",
        title: "Unresolvable legacy",
        summary: "x",
        sectorId: null,
        subjectKind: null,
        subjectId: null,
        payload: { watcherId: "kw_gone", eventId: newId("evt") },
        dedupeKey: `premise:legacy-missing-${++n}`,
        createdBy: null,
      });
      expect((await listDecisions(db, adminMe)).decisions.some((d) => d.id === legacyMissing.row.id)).toBe(
        false,
      );
      expect((await listDecisions(db, outMember)).decisions.some((d) => d.id === legacyMissing.row.id)).toBe(
        false,
      );

      const sectorWatcherId = newId("kw");
      await db.insert(schema.knowledgeWatchers).values({
        id: sectorWatcherId,
        workspaceId: f.workspaceId,
        sectorId: f.secA,
        pageId: null,
        databaseId: f.bases.sector.id,
        name: "LiveSectorWatcher",
        query: { tableId: secTable.id, agg: "count" },
        assertion: { op: "lt", value: 1 },
        createdBy: { type: "person", id: f.admin.user.id },
      });
      const legacyLive = await enqueueDecision(db, {
        workspaceId: f.workspaceId,
        kind: "premise_challenged",
        title: "Resolvable legacy",
        summary: "x",
        sectorId: null,
        subjectKind: null,
        subjectId: null,
        payload: { watcherId: sectorWatcherId, eventId: newId("evt") },
        dedupeKey: `premise:legacy-live-${++n}`,
        createdBy: null,
      });
      expect((await listDecisions(db, outMember)).decisions.some((d) => d.id === legacyLive.row.id)).toBe(
        false,
      );
      expect((await listDecisions(db, adminMe)).decisions.some((d) => d.id === legacyLive.row.id)).toBe(true);

      const [secTableCur] = await db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, secTable.id));
      const [openTableCur] = await db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, openTable.id));
      if (!secTableCur || !openTableCur) throw new Error("missing tables");
      await adminApi.saveSchema(f.workspaceId, f.bases.sector.id, secTable.id, {
        defs: [
          ...secTableCur.defs,
          { id: "p_amt_f", name: "AmountF", type: "formula", formula: { expression: 'prop("Amount")' } },
        ],
        parentVersion: secTableCur.schemaVersion,
      });
      await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          ...openTableCur.defs,
          {
            id: "p_roll_f",
            name: "DealAmountF",
            type: "rollup",
            rollup: { relationPropId: "p_rel", targetPropId: "p_amt_f", fn: "sum" },
          },
        ],
        parentVersion: openTableCur.schemaVersion,
      });
      await db
        .update(schema.dbTables)
        .set({ calcVersion: secTableCur.calcVersion + 10, calcDoneVersion: 0 })
        .where(eq(schema.dbTables.id, secTable.id));
      const [openTableRow] = await db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.id, openTable.id));
      if (!openTableRow) throw new Error("missing openTableRow");
      const todayDay = server.deps.now().toISOString().slice(0, 10);
      const outStatus = await linkedRollupStatus(db, openTableRow, todayDay, undefined, {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
      });
      expect(outStatus.staleReason).toBeNull();
      const adminStatus = await linkedRollupStatus(db, openTableRow, todayDay, undefined, {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
      });
      expect(adminStatus.staleReason).toContain("ClassifiedFinanceTable");

      await db.update(schema.sectors).set({ archivedAt: new Date() }).where(eq(schema.sectors.id, f.secA));
      const [secBaseRow] = await db
        .select()
        .from(schema.dbDatabases)
        .where(eq(schema.dbDatabases.id, f.bases.sector.id));
      if (!secBaseRow) throw new Error("missing secBaseRow");
      const fakeAdminCtx = {
        deps: server.deps,
        workspaceId: f.workspaceId,
        agent: f.agent,
      } as unknown as ToolContext;
      const adminReq = { userId: f.admin.user.id, role: "owner" as const };
      expect(await reachesBase(fakeAdminCtx, adminReq, secBaseRow)).toBe(false);
      const coordHidden = await unreadableDerivedPropIds(
        db,
        openTableRow,
        coordinatorViewer(fakeAdminCtx, adminReq),
      );
      expect(coordHidden.has("p_roll")).toBe(true);
      expect(coordHidden.has("p_f1")).toBe(true);

      const tmpTarget = await adminApi.create(f.workspaceId, { title: "TmpTarget" });
      const tmpTargetTable = tmpTarget.tables[0];
      const tmpOpen = await adminApi.create(f.workspaceId, { title: "TmpOpen" });
      const tmpOpenTable = tmpOpen.tables[0];
      if (!tmpTargetTable || !tmpOpenTable) throw new Error("missing tmp tables");
      await adminApi.saveSchema(f.workspaceId, tmpTarget.id, tmpTargetTable.id, {
        defs: [...tmpTargetTable.defs, { id: "p_n", name: "N", type: "number" }],
        parentVersion: tmpTargetTable.schemaVersion,
      });
      const tmpTargetRow = await adminApi.createRow(f.workspaceId, tmpTarget.id, tmpTargetTable.id, {
        props: { [tmpTargetTable.titlePropId]: "T", p_n: 777111 },
      });
      await adminApi.saveSchema(f.workspaceId, tmpOpen.id, tmpOpenTable.id, {
        defs: [
          ...tmpOpenTable.defs,
          { id: "p_r", name: "Rel", type: "relation", relation: { tableId: tmpTargetTable.id } },
          {
            id: "p_rs",
            name: "Sum",
            type: "rollup",
            rollup: { relationPropId: "p_r", targetPropId: "p_n", fn: "sum" },
          },
        ],
        parentVersion: tmpOpenTable.schemaVersion,
      });
      const tmpOpenRow = await adminApi.createRow(f.workspaceId, tmpOpen.id, tmpOpenTable.id, {
        props: { [tmpOpenTable.titlePropId]: "Holder", p_r: [tmpTargetRow.id] },
      });
      await db.delete(schema.dbDatabases).where(eq(schema.dbDatabases.id, tmpTarget.id));
      await db
        .update(schema.dbTables)
        .set({ calcVersion: 2, calcDoneVersion: 1 })
        .where(eq(schema.dbTables.id, tmpOpenTable.id));
      const staleDetail = await adminApi.getRow(f.workspaceId, tmpOpen.id, tmpOpenRow.id);
      expect(staleDetail.computed.p_rs).toBeUndefined();
      await db
        .update(schema.dbTables)
        .set({ calcVersion: 2, calcDoneVersion: 2 })
        .where(eq(schema.dbTables.id, tmpOpenTable.id));
      const stillStale = await adminApi.getRow(f.workspaceId, tmpOpen.id, tmpOpenRow.id);
      expect(stillStale.computed.p_rs).toBeUndefined();
      await db
        .update(schema.dbRows)
        .set({ computed: { p_rs: { err: "bad_rollup" } }, calcVersion: 2 })
        .where(eq(schema.dbRows.id, tmpOpenRow.id));
      const recalcedDetail = await adminApi.getRow(f.workspaceId, tmpOpen.id, tmpOpenRow.id);
      expect(recalcedDetail.computed.p_rs).toEqual({ err: "bad_rollup" });
    },
    SERVER_TEST_MS,
  );

  test(
    "legacy premise decisions, pre-upgrade db_row chunks, stale formula replacement, and snapshot redaction fail closed",
    async () => {
      const f = await seedFixture();
      const db = server.deps.db;
      const adminApi = basesApi(f.admin.browser);
      const outApi = basesApi(f.outsideMember.browser);

      const secTable = f.bases.sector.tables[0];
      const openTable = f.bases.open.tables[0];
      if (!secTable || !openTable) throw new Error("missing tables");

      await adminApi.saveSchema(f.workspaceId, f.bases.sector.id, secTable.id, {
        defs: [...secTable.defs, { id: "p_amt", name: "Amount", type: "number" }],
        parentVersion: secTable.schemaVersion,
      });
      const secRow = await adminApi.createRow(f.workspaceId, f.bases.sector.id, secTable.id, {
        props: { [secTable.titlePropId]: "HiddenDeal", p_amt: 543210 },
      });
      const openSchema = await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          ...openTable.defs,
          { id: "p_rel", name: "Deals", type: "relation", relation: { tableId: secTable.id } },
          {
            id: "p_roll",
            name: "Total",
            type: "rollup",
            rollup: { relationPropId: "p_rel", targetPropId: "p_amt", fn: "sum" },
          },
          {
            id: "p_f1",
            name: "Derived",
            type: "formula",
            formula: { expression: 'prop("p_roll") + 1', resultType: "number" },
          },
        ],
        parentVersion: openTable.schemaVersion,
      });
      const openRow = await adminApi.createRow(f.workspaceId, f.bases.open.id, openTable.id, {
        props: { [openTable.titlePropId]: "LegacyChunkHolder", p_rel: [secRow.id] },
      });

      const adminMe = {
        workspaceId: f.workspaceId,
        userId: f.admin.user.id,
        role: "admin" as const,
        handle: "ana",
      };
      const outMe = {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
        role: "member" as const,
        handle: "caio",
      };
      const wRow = await createWatcher(server.deps, adminMe, {
        name: "Legacy Rollup Watcher",
        databaseId: f.bases.open.id,
        query: { tableId: openTable.id, agg: "sum", prop: "p_roll" },
        assertion: { op: "lt", value: 10 },
      });
      const legacyDecision = (
        await enqueueDecision(db, {
          workspaceId: f.workspaceId,
          kind: "premise_challenged",
          title: "Legacy Rollup Watcher",
          summary: "Sum is 543210",
          sectorId: null,
          subjectKind: null,
          subjectId: null,
          payload: { watcherId: wRow.id, databaseId: f.bases.open.id, eventId: newId("evt") },
          dedupeKey: `legacy-dep-${newId("d")}`,
          createdBy: null,
        })
      ).row;
      expect((await listDecisions(db, outMe)).decisions.some((d) => d.id === legacyDecision.id)).toBe(false);
      expect((await listDecisions(db, adminMe)).decisions.some((d) => d.id === legacyDecision.id)).toBe(true);

      await db
        .update(schema.searchChunks)
        .set({
          text: "Total: 543210 LegacyPreUpgradeToken",
          tsv: sql`to_tsvector('simple', 'LegacyChunkHolder Total 543210 LegacyPreUpgradeToken')`,
          isFacets: [],
        })
        .where(
          and(eq(schema.searchChunks.sourceKind, "db_row"), eq(schema.searchChunks.sourceId, openRow.id)),
        );
      const beforeBackfill = await server.deps.search.search(
        { workspaceId: f.workspaceId, userId: f.outsideMember.user.id },
        "LegacyPreUpgradeToken",
        { kinds: ["db_row"] },
      );
      expect(beforeBackfill).toHaveLength(0);
      await backfillSearch(server.deps);
      const [rebuiltChunk] = await db
        .select()
        .from(schema.searchChunks)
        .where(
          and(eq(schema.searchChunks.sourceKind, "db_row"), eq(schema.searchChunks.sourceId, openRow.id)),
        );
      expect(rebuiltChunk?.isFacets).toContain(DB_ROW_CHUNK_MARKER);
      expect(rebuiltChunk?.text).not.toContain("543210");
      expect(rebuiltChunk?.text).not.toContain("LegacyPreUpgradeToken");
      const afterBackfill = await server.deps.search.search(
        { workspaceId: f.workspaceId, userId: f.outsideMember.user.id },
        "LegacyChunkHolder",
        { kinds: ["db_row"] },
      );
      expect(afterBackfill.map((h) => h.source.id)).toContain(openRow.id);

      await db
        .update(schema.dbTables)
        .set({
          defs: openSchema.defs.map((d) =>
            d.id === "p_f1"
              ? {
                  id: "p_f1",
                  name: "Derived",
                  type: "formula",
                  formula: { expression: "42", resultType: "number" },
                }
              : d,
          ),
          calcVersion: openSchema.recalc.version + 1,
          calcDoneVersion: openSchema.recalc.version,
        })
        .where(eq(schema.dbTables.id, openTable.id));
      const staleGet = await outApi.getRow(f.workspaceId, f.bases.open.id, openRow.id);
      expect(staleGet.computed.p_f1).toBeUndefined();
      const staleProbe = await outApi.query(f.workspaceId, f.bases.open.id, openTable.id, {
        filter: { prop: "p_f1", op: "eq", value: 543211 },
      });
      expect(staleProbe.total).toBe(0);
      await reindexRows(server.deps, [openRow.id]);
      const [staleReindexedChunk] = await db
        .select()
        .from(schema.searchChunks)
        .where(
          and(eq(schema.searchChunks.sourceKind, "db_row"), eq(schema.searchChunks.sourceId, openRow.id)),
        );
      expect(staleReindexedChunk?.isFacets).toContain(DB_ROW_CHUNK_MARKER);
      expect(staleReindexedChunk?.text).not.toContain("543211");
      expect(staleReindexedChunk?.text).not.toContain("543210");
      expect(
        await server.deps.search.search(
          { workspaceId: f.workspaceId, userId: f.outsideMember.user.id },
          "543211",
          { kinds: ["db_row"] },
        ),
      ).toHaveLength(0);

      await db
        .update(schema.dbTables)
        .set({
          defs: openSchema.defs,
          calcVersion: openSchema.recalc.version,
          calcDoneVersion: openSchema.recalc.version,
        })
        .where(eq(schema.dbTables.id, openTable.id));
      const [dbRow] = await db.select().from(schema.dbRows).where(eq(schema.dbRows.id, openRow.id));
      if (!dbRow) throw new Error("missing dbRow");
      const [redacted] = await redactRowsSnapshot(db, openTable.id, [dbRow], {
        workspaceId: f.workspaceId,
        userId: f.outsideMember.user.id,
      });
      expect(redacted?.computed.p_roll).toBeUndefined();
      expect(redacted?.computed.p_f1).toBeUndefined();

      await adminApi.saveSchema(f.workspaceId, f.bases.open.id, openTable.id, {
        defs: [
          { id: openTable.titlePropId, name: "Name", type: "text" },
          {
            id: "p_f1",
            name: "Derived",
            type: "formula",
            formula: { expression: "42", resultType: "number" },
          },
        ],
        parentVersion: openSchema.schemaVersion,
      });
      const [afterRemoveRel] = await db.select().from(schema.dbRows).where(eq(schema.dbRows.id, openRow.id));
      expect(afterRemoveRel?.computed.p_roll).toBeUndefined();
      expect(afterRemoveRel?.computed.p_f1).not.toBe(543211);
    },
    SERVER_TEST_MS,
  );
});
