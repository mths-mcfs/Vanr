import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { BasePropDef, TrustPromotion } from "@vanr/contract";
import { gate, RiskTracker } from "@vanr/core/effects";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { basesApi } from "../../test/bases-api";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { memberOf, seedWorkspace } from "../../test/seed";
import { seedAgent, toolRun } from "../../test/tool-run";
import { openDm } from "../channels";
import { liveBaseFacts } from "../ci/evaluator";
import { spawnSubagents } from "../runtime/coordinator/subagents";
import { define } from "../runtime/tools";
import type { RunningServer } from "../server";
import * as basesRealtime from "./realtime";
import { BASE_UNDOERS } from "./undo";
import {
  bulkRows,
  createDatabase,
  createRow,
  createRowTx,
  deleteRows,
  importRows,
  rewriteRows,
  updateRow,
} from "./write";

const { dbCalcDirty, dbRows, dbTables, domainEvents, sectors, sectorMembers } = schema;

let server: RunningServer;
let n = 0;
const email = (who: string) => `${who}${++n}@bases-trust.test`;
const W = (ws: string) => `/api/v1/workspaces/${ws}`;

beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);

afterAll(() => server.stop(), SERVER_TEST_MS);

async function setupWorkspace() {
  const admin = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, admin, "TrustBases");
  const member = await memberOf(server, workspaceId, "Beto", email("beto"));
  const outsider = await memberOf(server, workspaceId, "Caio", email("caio"));
  const agent = await seedAgent(server, workspaceId, admin, { channels: [general] });
  const api = basesApi(admin.browser);
  const base = await api.create(workspaceId, { title: `Leads-${++n}` });
  const [table] = await server.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id));
  if (!table) throw new Error("missing table");
  const numProp: BasePropDef = { id: "prop_amt", name: "Amount", type: "number" };
  const savedTable = await api.saveSchema(workspaceId, base.id, table.id, {
    defs: [...table.defs, numProp],
    parentVersion: table.schemaVersion,
  });
  const [freshTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, savedTable.id));
  if (!freshTable) throw new Error("missing fresh table");
  return { workspaceId, general, admin, member, outsider, agent, api, base, table: freshTable };
}

function externalSendTool() {
  return define({
    name: "send_external_note",
    description: "Send an external note",
    effect: "K2",
    input: z.object({ body: z.string() }),
    async plan(_ctx, input) {
      return {
        destination: { kind: "external", allowed: true, target: "partner@outside.test" },
        payload: input,
        preview: { title: "Send external", body: input.body },
      };
    },
    async run() {
      return "sent";
    },
  });
}

describe("bases untrusted provenance, Flag A reads, and human promotion", () => {
  test(
    "createRow, createRowTx, bulkRows, rewriteRows, updateRow, and deleteRows persist untrusted and emit untrusted domain events",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };
      const titleProp = f.table.titlePropId;

      const r1 = await createRow(server.deps, f.table, {
        props: { [titleProp]: "UntrustedDirect", prop_amt: 10 },
        actor,
        untrusted: true,
      });
      const r2 = await server.deps.db.transaction(async (tx) => {
        const res = await createRowTx(server.deps, tx, f.table.id, {
          props: { [titleProp]: "UntrustedTx", prop_amt: 20 },
          actor,
          untrusted: true,
        });
        return res;
      });
      await r2.afterCommit();

      const bulkFast = await bulkRows(
        server.deps,
        f.table,
        [{ props: { [titleProp]: "BulkUntrusted", prop_amt: 30 }, untrusted: true }],
        actor,
      );
      const r3 = bulkFast.rows[0];
      if (!r3) throw new Error("missing bulk row");

      for (const row of [r1, r2.row, r3]) {
        expect(row.untrusted).toBe(true);
        const fetched = await f.api.getRow(f.workspaceId, f.base.id, row.id);
        expect(fetched.untrusted).toBe(true);
        const [evt] = await server.deps.db
          .select()
          .from(domainEvents)
          .where(and(eq(domainEvents.subjectId, row.id), eq(domainEvents.type, "base.row_created")))
          .orderBy(desc(domainEvents.occurredAt));
        expect(evt?.untrusted).toBe(true);
      }

      const queried = await f.api.query(f.workspaceId, f.base.id, f.table.id);
      expect(queried.rows.every((r) => r.untrusted === true)).toBe(true);

      const updated = await updateRow(server.deps, f.table, r1.id, {
        props: { prop_amt: 11 },
        actor,
        untrusted: false,
      });
      expect(updated.row.untrusted).toBe(true);
      const [updEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, r1.id), eq(domainEvents.type, "base.row_updated")))
        .orderBy(desc(domainEvents.occurredAt));
      expect(updEvt?.untrusted).toBe(true);

      const patchedHuman = await f.api.updateRow(f.workspaceId, f.base.id, r1.id, {
        props: { prop_amt: 12 },
      });
      expect(patchedHuman.untrusted).toBe(true);

      const bulkMixed = await bulkRows(
        server.deps,
        f.table,
        [
          { rowId: r1.id, props: { prop_amt: 13 }, untrusted: false },
          { props: { [titleProp]: "BulkMixedUntrusted", prop_amt: 40 }, untrusted: true },
        ],
        actor,
      );
      expect(bulkMixed.rows[0]?.untrusted).toBe(true);
      expect(bulkMixed.rows[1]?.untrusted).toBe(true);

      const rw = await rewriteRows(
        server.deps,
        f.table,
        actor,
        async (ops) => {
          await ops.update(r2.row.id, { props: { prop_amt: 25 }, untrusted: false });
        },
        undefined,
        f.base.id,
      );
      expect(rw[0]?.untrusted).toBe(true);

      await deleteRows(server.deps, f.table, [r3.id], actor);
      const [delEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, r3.id), eq(domainEvents.type, "base.row_deleted")))
        .orderBy(desc(domainEvents.occurredAt));
      expect(delEvt?.untrusted).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "query_base (SQL, pureRead SQL, pureRead memory, code_run, linked relation) and search raise Flag A and trigger Effects Gate",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };
      const titleProp = f.table.titlePropId;

      const untrustedRow = await createRow(server.deps, f.table, {
        props: { [titleProp]: "ZetaExternalPayload", prop_amt: 50 },
        actor,
        untrusted: true,
      });

      const targetBase = await f.api.create(f.workspaceId, { title: `RelSource-${++n}` });
      const [targetTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, targetBase.id));
      if (!targetTable) throw new Error("missing target table");
      const linkedUntrusted = await createRow(server.deps, targetTable, {
        props: { [targetTable.titlePropId]: "LinkedExternal" },
        actor,
        untrusted: true,
      });

      const hostBase = await f.api.create(f.workspaceId, { title: `RelHost-${++n}` });
      const [hostTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, hostBase.id));
      if (!hostTable) throw new Error("missing host table");
      const relDefs: BasePropDef[] = [
        ...hostTable.defs,
        { id: "prop_rel", name: "Linked", type: "relation", relation: { tableId: targetTable.id } },
        { id: "prop_today", name: "NowDay", type: "formula", formula: { expression: "today()" } },
      ];
      await f.api.saveSchema(f.workspaceId, hostBase.id, hostTable.id, {
        defs: relDefs,
        parentVersion: hostTable.schemaVersion,
      });
      const [freshHostTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, hostTable.id));
      if (!freshHostTable) throw new Error("missing fresh host table");

      await createRow(server.deps, freshHostTable, {
        props: { [freshHostTable.titlePropId]: "TrustedParent", prop_rel: [linkedUntrusted.id] },
        actor: { type: "person", id: f.admin.user.id },
      });

      const extTool = externalSendTool();
      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
        tools: [extTool],
      });

      const cases = [
        {
          label: "query_base SQL",
          runCall: (risk: RiskTracker) => run.call("query_base", { base: f.base.id }, { risk }),
          expectedSource: `base:${f.base.id}`,
        },
        {
          label: "query_base pureRead SQL",
          runCall: (risk: RiskTracker) =>
            run.call("query_base", { base: f.base.id }, { risk, pureRead: true }),
          expectedSource: `base:${f.base.id}`,
        },
        {
          label: "query_base linked relation SQL",
          runCall: (risk: RiskTracker) => run.call("query_base", { base: hostBase.id }, { risk }),
          expectedSource: `base:${targetBase.id}`,
        },
        {
          label: "query_base linked relation pureRead memory",
          runCall: async (risk: RiskTracker) => {
            await server.deps.db
              .update(dbTables)
              .set({ calcDay: "2020-01-01" })
              .where(eq(dbTables.id, freshHostTable.id));
            return run.call("query_base", { base: hostBase.id }, { risk, pureRead: true });
          },
          expectedSource: `base:${targetBase.id}`,
          expectedText: "[freshness: volatile formulas computed in memory",
        },
        {
          label: "search workspace db_row",
          runCall: (risk: RiskTracker) => run.call("search", { query: "ZetaExternalPayload" }, { risk }),
          expectedSource: `base:${f.base.id}`,
        },
      ];

      for (const tc of cases) {
        const risk = new RiskTracker();
        const out = await tc.runCall(risk);
        expect(out.isError, tc.label).toBe(false);
        if (tc.expectedText) expect(out.content, tc.label).toContain(tc.expectedText);
        expect(risk.flags.has("A"), tc.label).toBe(true);
        expect(
          risk.reasons.some((r) => r.flag === "A" && r.source === tc.expectedSource),
          tc.label,
        ).toBe(true);
        const decision = gate(risk, {
          tool: "send_external_note",
          effect: "K2",
          destination: { kind: "external", allowed: false, target: "partner@outside.test" },
          input: {},
          preview: { title: "Send external" },
        });
        expect(decision.kind, tc.label).toBe("deny");
        expect(decision.kind === "deny" ? decision.reason : null, tc.label).toBe("untrusted_to_external");
      }

      const codeRisk = new RiskTracker();
      const codeOut = await run.call(
        "code_run",
        { code: `return await call("query_base", { base: ${JSON.stringify(f.base.id)} });` },
        { risk: codeRisk },
      );
      expect(codeOut.isError).toBe(false);
      expect(codeRisk.flags.has("A")).toBe(true);
      expect(codeOut.content).toContain("Untrusted provenance (host-verified)");
      expect(codeOut.content).toContain(`base:${f.base.id}`);

      expect(untrustedRow.untrusted).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "upsert_base_rows in a Flag A run marks written rows untrusted and preserves untrusted on clean agent edits",
    async () => {
      const f = await setupWorkspace();
      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });

      const taintedRisk = new RiskTracker([{ flag: "A", source: "mail:msg_42" }]);
      const created = await run.call(
        "upsert_base_rows",
        { base: f.base.id, rows: [{ values: { Name: "FromFlagA", Amount: 77 } }] },
        { risk: taintedRisk },
      );
      expect(created.isError).toBe(false);

      const page = await f.api.query(f.workspaceId, f.base.id, f.table.id);
      const row = page.rows.find((r) => r.props[f.table.titlePropId] === "FromFlagA");
      if (!row) throw new Error("missing created row");
      expect(row.untrusted).toBe(true);

      const cleanRisk = new RiskTracker();
      const edited = await run.call(
        "upsert_base_rows",
        {
          base: f.base.id,
          rows: [{ id: row.id, parentVersion: row.version, values: { Amount: 88 } }],
        },
        { risk: cleanRisk },
      );
      expect(edited.isError).toBe(false);
      const after = await f.api.getRow(f.workspaceId, f.base.id, row.id);
      expect(after.untrusted).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "promote-trust clears untrusted, records TrustPromotion, removes Flag A on subsequent reads/search, and enforces ACL + strict input",
    async () => {
      const f = await setupWorkspace();
      const sectorId = newId("sec");
      await server.deps.db.insert(sectors).values({
        id: sectorId,
        workspaceId: f.workspaceId,
        name: "Finance",
        slug: `finance-${++n}`,
      });
      await server.deps.db
        .insert(sectorMembers)
        .values({ workspaceId: f.workspaceId, sectorId, userId: f.member.user.id });

      const secBase = await server.deps.db
        .update(schema.dbDatabases)
        .set({ sectorId })
        .where(eq(schema.dbDatabases.id, f.base.id))
        .returning();
      expect(secBase[0]?.sectorId).toBe(sectorId);

      const row = await createRow(server.deps, f.table, {
        props: { [f.table.titlePropId]: "PromotableRowToken", prop_amt: 123 },
        actor: { type: "agent", id: f.agent.id },
        untrusted: true,
      });

      const denied = await f.outsider.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { parentVersion: row.version, note: "trying to bypass" },
      );
      expect(denied.status).toBe(404);

      const invalid = await f.member.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { parentVersion: row.version, extraField: true },
      );
      expect(invalid.status).toBe(400);

      const missingVersion = await f.member.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { note: "no version" },
      );
      expect(missingVersion.status).toBe(400);

      const staleVersion = await f.member.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { parentVersion: row.version + 99 },
      );
      expect(staleVersion.status).toBe(409);

      const promotedRes = await f.member.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { parentVersion: row.version, note: "verified with invoice" },
      );
      expect(promotedRes.status).toBe(200);
      const promoted = (await promotedRes.json()) as {
        untrusted?: boolean;
        version: number;
        editedAt: string;
        editedBy: { type: string; id: string };
      };
      expect(promoted.untrusted).toBe(false);
      expect(promoted.version).toBe(row.version + 1);
      expect(promoted.editedAt).toBe(row.editedAt.toISOString());
      expect(promoted.editedBy).toEqual(row.editedBy);

      const retryStale = await f.member.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${row.id}/promote-trust`,
        "POST",
        { parentVersion: row.version },
      );
      expect(retryStale.status).toBe(409);

      await expect(
        BASE_UNDOERS.base_rows_upserted.undo(
          server.deps,
          {
            id: newId("act"),
            workspaceId: f.workspaceId,
            agentId: f.agent.id,
            runId: null,
            messageId: null,
            requesterUserId: f.member.user.id,
            kind: "base_rows_upserted",
            target: { type: "base", id: f.base.id, title: f.base.title },
            params: { tableId: f.table.id, created: [row.id], updated: [] },
            createdAt: server.deps.now(),
            revertibleUntil: null,
            revertedAt: null,
            reverterUserId: null,
          },
          f.member.user.id,
        ),
      ).rejects.toMatchObject({ status: 409, code: "action.changed_since" });

      const revokedRow = await createRow(server.deps, f.table, {
        props: { [f.table.titlePropId]: "RevokedMidPromote", prop_amt: 99 },
        actor: { type: "agent", id: f.agent.id },
        untrusted: true,
      });
      const spy = spyOn(basesRealtime, "publishRows").mockImplementationOnce(async () => {
        await server.deps.db
          .delete(sectorMembers)
          .where(
            and(
              eq(sectorMembers.workspaceId, f.workspaceId),
              eq(sectorMembers.sectorId, sectorId),
              eq(sectorMembers.userId, f.member.user.id),
            ),
          );
      });
      try {
        const revokedRes = await f.member.browser.json(
          `${W(f.workspaceId)}/bases/${f.base.id}/rows/${revokedRow.id}/promote-trust`,
          "POST",
          { parentVersion: revokedRow.version },
        );
        expect(revokedRes.status).toBe(404);
      } finally {
        spy.mockRestore();
        await server.deps.db
          .insert(sectorMembers)
          .values({ workspaceId: f.workspaceId, sectorId, userId: f.member.user.id })
          .onConflictDoNothing();
      }

      const [stored] = await server.deps.db.select().from(dbRows).where(eq(dbRows.id, row.id));
      expect(stored?.untrusted).toBe(false);

      const [evt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, row.id), eq(domainEvents.type, "base.row_trust_promoted")));
      expect(evt?.untrusted).toBe(false);
      const promo = (evt?.payload as { promotion?: TrustPromotion } | undefined)?.promotion;
      expect(promo?.promotedByUserId).toBe(f.member.user.id);
      expect(promo?.note).toBe("verified with invoice");
      expect(typeof promo?.promotedAt).toBe("string");

      await server.deps.db.update(schema.channels).set({ sectorId }).where(eq(schema.channels.id, f.general));

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.member,
      });

      const afterQueryRisk = new RiskTracker();
      const qOut = await run.call("query_base", { base: f.base.id }, { risk: afterQueryRisk });
      expect(qOut.isError).toBe(false);
      expect(afterQueryRisk.flags.has("A")).toBe(false);

      const openBase = await f.api.create(f.workspaceId, { title: `OpenSearch-${++n}` });
      const [openTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, openBase.id));
      if (!openTable) throw new Error("missing open table");
      const openRow = await createRow(server.deps, openTable, {
        props: { [openTable.titlePropId]: "PromotableSearchToken" },
        actor: { type: "agent", id: f.agent.id },
        untrusted: true,
      });

      const beforeSearchRisk = new RiskTracker();
      const sBefore = await run.call(
        "search",
        { query: "PromotableSearchToken" },
        { risk: beforeSearchRisk },
      );
      expect(sBefore.isError).toBe(false);
      expect(sBefore.content).toContain("PromotableSearchToken");
      expect(beforeSearchRisk.flags.has("A")).toBe(true);

      const promoOpen = await f.admin.browser.json(
        `${W(f.workspaceId)}/bases/${openBase.id}/rows/${openRow.id}/promote-trust`,
        "POST",
        { parentVersion: openRow.version },
      );
      expect(promoOpen.status).toBe(200);

      const afterSearchRisk = new RiskTracker();
      const sOut = await run.call("search", { query: "PromotableSearchToken" }, { risk: afterSearchRisk });
      expect(sOut.isError).toBe(false);
      expect(sOut.content).toContain("PromotableSearchToken");
      expect(afterSearchRisk.flags.has("A")).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "Business CI liveBaseFacts excludes untrusted rows until human promotion",
    async () => {
      const f = await setupWorkspace();
      const trusted = await createRow(server.deps, f.table, {
        props: { [f.table.titlePropId]: "TrustedSale", prop_amt: 100 },
        actor: { type: "person", id: f.admin.user.id },
      });
      const untrusted = await createRow(server.deps, f.table, {
        props: { [f.table.titlePropId]: "UntrustedSale", prop_amt: 900 },
        actor: { type: "agent", id: f.agent.id },
        untrusted: true,
      });
      expect(trusted.untrusted).toBe(false);
      expect(untrusted.untrusted).toBe(true);

      const facts = liveBaseFacts(server.deps.db);
      const before = await facts({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
        at: server.deps.now(),
        queries: [
          { name: "total_amt", databaseId: f.base.id, tableId: f.table.id, agg: "sum", y: "prop_amt" },
          { name: "row_count", databaseId: f.base.id, tableId: f.table.id, agg: "count" },
        ],
      });
      expect(before).toEqual({ total_amt: 100, row_count: 1 });

      const promo = await f.admin.browser.json(
        `${W(f.workspaceId)}/bases/${f.base.id}/rows/${untrusted.id}/promote-trust`,
        "POST",
        { parentVersion: untrusted.version },
      );
      expect(promo.status).toBe(200);

      const after = await facts({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
        at: server.deps.now(),
        queries: [
          { name: "total_amt", databaseId: f.base.id, tableId: f.table.id, agg: "sum", y: "prop_amt" },
          { name: "row_count", databaseId: f.base.id, tableId: f.table.id, agg: "count" },
        ],
      });
      expect(after).toEqual({ total_amt: 1000, row_count: 2 });

      const allUntrustedBase = await f.api.create(f.workspaceId, { title: `AllUntrusted-${++n}` });
      const [auTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, allUntrustedBase.id));
      if (!auTable) throw new Error("missing all-untrusted table");
      const savedAu = await f.api.saveSchema(f.workspaceId, allUntrustedBase.id, auTable.id, {
        defs: [...auTable.defs, { id: "prop_amt", name: "Amount", type: "number" }],
        parentVersion: auTable.schemaVersion,
      });
      const [freshAu] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, savedAu.id));
      if (!freshAu) throw new Error("missing fresh all-untrusted table");
      await createRow(server.deps, freshAu, {
        props: { [freshAu.titlePropId]: "OnlyUntrusted", prop_amt: 50 },
        actor: { type: "agent", id: f.agent.id },
        untrusted: true,
      });
      const auFacts = await facts({
        workspaceId: f.workspaceId,
        sectorIds: [],
        actor: { type: "agent", id: f.agent.id },
        at: server.deps.now(),
        queries: [
          { name: "cnt", databaseId: allUntrustedBase.id, tableId: freshAu.id, agg: "count" },
          { name: "sum", databaseId: allUntrustedBase.id, tableId: freshAu.id, agg: "sum", y: "prop_amt" },
          { name: "avg", databaseId: allUntrustedBase.id, tableId: freshAu.id, agg: "avg", y: "prop_amt" },
          { name: "min", databaseId: allUntrustedBase.id, tableId: freshAu.id, agg: "min", y: "prop_amt" },
          { name: "max", databaseId: allUntrustedBase.id, tableId: freshAu.id, agg: "max", y: "prop_amt" },
        ],
      });
      expect(auFacts).toEqual({ cnt: 0, sum: 0 });
    },
    SERVER_TEST_MS,
  );

  test(
    "rewriteRows.remove, createDatabase, and importRows propagate untrusted; conflict and deleted-target rollups fail closed",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };
      const titleProp = f.table.titlePropId;

      const trustedForRemove = await createRow(server.deps, f.table, {
        props: { [titleProp]: "RemoveMe", prop_amt: 1 },
        actor: { type: "person", id: f.admin.user.id },
      });
      await rewriteRows(
        server.deps,
        f.table,
        actor,
        async (ops) => {
          await ops.remove([trustedForRemove.id]);
        },
        undefined,
        f.base.id,
        { untrusted: true },
      );
      const [rmEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(
          and(eq(domainEvents.subjectId, trustedForRemove.id), eq(domainEvents.type, "base.row_deleted")),
        );
      expect(rmEvt?.untrusted).toBe(true);

      const createdDb = await createDatabase(server.deps, {
        workspaceId: f.workspaceId,
        title: `UntrustedCreated-${++n}`,
        actor,
        titlePropId: "p_title",
        defs: [{ id: "p_title", name: "Name", type: "text" }],
        rows: [{ p_title: "Seeded" }],
        untrusted: true,
      });
      const [createdTable] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, createdDb.id));
      if (!createdTable) throw new Error("missing created table");
      const [createdRow] = await server.deps.db
        .select()
        .from(dbRows)
        .where(eq(dbRows.tableId, createdTable.id));
      expect(createdRow?.untrusted).toBe(true);
      const [createImpEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, createdTable.id), eq(domainEvents.type, "base.rows_imported")));
      expect(createImpEvt?.untrusted).toBe(true);

      await importRows(server.deps, f.table, {
        defs: null,
        rows: (t) => [{ [t.titlePropId]: "ImportedUntrusted", prop_amt: 5 }],
        actor,
        untrusted: true,
      });
      const [impRow] = await server.deps.db
        .select()
        .from(dbRows)
        .where(
          and(
            eq(dbRows.tableId, f.table.id),
            eq(dbRows.props, { [titleProp]: "ImportedUntrusted", prop_amt: 5 }),
          ),
        );
      expect(impRow?.untrusted).toBe(true);
      const [impEvt] = await server.deps.db
        .select()
        .from(domainEvents)
        .where(and(eq(domainEvents.subjectId, f.table.id), eq(domainEvents.type, "base.rows_imported")));
      expect(impEvt?.untrusted).toBe(true);

      const targetBase = await f.api.create(f.workspaceId, { title: `RollupTarget-${++n}` });
      const [rawTarget] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, targetBase.id));
      if (!rawTarget) throw new Error("missing target");
      await f.api.saveSchema(f.workspaceId, targetBase.id, rawTarget.id, {
        defs: [...rawTarget.defs, { id: "p_hrs", name: "Hours", type: "number" }],
        parentVersion: rawTarget.schemaVersion,
      });
      const [targetTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, rawTarget.id));
      if (!targetTable) throw new Error("missing fresh target");
      const targetRow = await createRow(server.deps, targetTable, {
        props: { [targetTable.titlePropId]: "ExtTask", p_hrs: 7 },
        actor,
        untrusted: true,
      });

      const hostBase = await f.api.create(f.workspaceId, { title: `RollupHost-${++n}` });
      const [rawHost] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, hostBase.id));
      if (!rawHost) throw new Error("missing host");
      await f.api.saveSchema(f.workspaceId, hostBase.id, rawHost.id, {
        defs: [
          ...rawHost.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: targetTable.id } },
          {
            id: "p_sum",
            name: "HoursSum",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_hrs", fn: "sum" },
          },
        ],
        parentVersion: rawHost.schemaVersion,
      });
      const [hostTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, rawHost.id));
      if (!hostTable) throw new Error("missing fresh host");
      const hostRow = await createRow(server.deps, hostTable, {
        props: { [hostTable.titlePropId]: "Parent", p_tasks: [targetRow.id] },
        actor: { type: "person", id: f.admin.user.id },
      });
      await updateRow(server.deps, hostTable, hostRow.id, {
        props: { [hostTable.titlePropId]: "ParentV2" },
        actor: { type: "person", id: f.admin.user.id },
      });

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
      });
      const conflictRisk = new RiskTracker();
      const conflictOut = await run.call(
        "upsert_base_rows",
        {
          base: hostBase.id,
          rows: [{ id: hostRow.id, parentVersion: hostRow.version, values: { Name: "StaleWrite" } }],
        },
        { risk: conflictRisk },
      );
      expect(conflictOut.isError).toBe(true);
      expect(conflictRisk.flags.has("A")).toBe(true);
      expect(conflictRisk.reasons.some((r) => r.source === `base:${targetBase.id}`)).toBe(true);
      expect(conflictOut.content).toContain('"linkedUntrusted":true');

      await server.deps.db.delete(dbRows).where(eq(dbRows.id, targetRow.id));
      await server.deps.db.insert(dbCalcDirty).values({
        id: newId("dcd"),
        workspaceId: f.workspaceId,
        tableId: targetTable.id,
        rowIds: [targetRow.id],
      });
      const normalOut = await run.call("query_base", { base: hostBase.id });
      expect(normalOut.isError).toBe(false);
      expect(normalOut.content).not.toContain("HoursSum");

      const cappedOut = await run.call(
        "query_base",
        { base: hostBase.id },
        { pureRead: true, pureReadRecomputeMaxRows: 0 },
      );
      expect(cappedOut.isError).toBe(false);
      expect(cappedOut.content).not.toContain("HoursSum");

      const filterNormalDel = await run.call("query_base", {
        base: hostBase.id,
        filter: { prop: "HoursSum", op: "eq", value: 7 },
      });
      expect(filterNormalDel.isError).toBe(false);
      expect(filterNormalDel.content).toContain("0 rows match");

      const filterCappedDel = await run.call(
        "query_base",
        { base: hostBase.id, filter: { prop: "HoursSum", op: "eq", value: 7 } },
        { pureRead: true, pureReadRecomputeMaxRows: 0 },
      );
      expect(filterCappedDel.isError).toBe(false);
      expect(filterCappedDel.content).toContain("0 rows match");

      const conflictAfterDelete = await run.call("upsert_base_rows", {
        base: hostBase.id,
        rows: [{ id: hostRow.id, parentVersion: hostRow.version, values: { Name: "StaleAfterDelete" } }],
      });
      expect(conflictAfterDelete.isError).toBe(true);
      expect(conflictAfterDelete.content).not.toContain("HoursSum");
    },
    SERVER_TEST_MS,
  );

  test(
    "edited-then-promoted linked target never exposes stale cached rollup while db_calc_dirty is pending",
    async () => {
      const f = await setupWorkspace();
      const actor = { type: "agent" as const, id: f.agent.id };

      const targetBase = await f.api.create(f.workspaceId, { title: `PromoTarget-${++n}` });
      const [rawTarget] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, targetBase.id));
      if (!rawTarget) throw new Error("missing target table");
      await f.api.saveSchema(f.workspaceId, targetBase.id, rawTarget.id, {
        defs: [...rawTarget.defs, { id: "p_hrs", name: "Hours", type: "number" }],
        parentVersion: rawTarget.schemaVersion,
      });
      const [targetTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, rawTarget.id));
      if (!targetTable) throw new Error("missing fresh target table");
      const targetRow = await createRow(server.deps, targetTable, {
        props: { [targetTable.titlePropId]: "ExtTask", p_hrs: 7 },
        actor,
        untrusted: true,
      });

      const hostBase = await f.api.create(f.workspaceId, { title: `PromoHost-${++n}` });
      const [rawHost] = await server.deps.db
        .select()
        .from(dbTables)
        .where(eq(dbTables.databaseId, hostBase.id));
      if (!rawHost) throw new Error("missing host table");
      await f.api.saveSchema(f.workspaceId, hostBase.id, rawHost.id, {
        defs: [
          ...rawHost.defs,
          { id: "p_tasks", name: "Tasks", type: "relation", relation: { tableId: targetTable.id } },
          {
            id: "p_sum",
            name: "HoursSum",
            type: "rollup",
            rollup: { relationPropId: "p_tasks", targetPropId: "p_hrs", fn: "sum" },
          },
        ],
        parentVersion: rawHost.schemaVersion,
      });
      const [hostTable] = await server.deps.db.select().from(dbTables).where(eq(dbTables.id, rawHost.id));
      if (!hostTable) throw new Error("missing fresh host table");
      const hostRow = await createRow(server.deps, hostTable, {
        props: { [hostTable.titlePropId]: "Parent", p_tasks: [targetRow.id] },
        actor: { type: "person", id: f.admin.user.id },
      });
      await updateRow(server.deps, hostTable, hostRow.id, {
        props: { [hostTable.titlePropId]: "ParentV2" },
        actor: { type: "person", id: f.admin.user.id },
      });

      await server.deps.db
        .update(dbRows)
        .set({ props: { [targetTable.titlePropId]: "ExtTask", p_hrs: 42 } })
        .where(eq(dbRows.id, targetRow.id));
      await server.deps.db.insert(dbCalcDirty).values({
        id: newId("dcd"),
        workspaceId: f.workspaceId,
        tableId: targetTable.id,
        rowIds: [targetRow.id],
      });

      const promo = await f.admin.browser.json(
        `${W(f.workspaceId)}/bases/${targetBase.id}/rows/${targetRow.id}/promote-trust`,
        "POST",
        { parentVersion: targetRow.version },
      );
      expect(promo.status).toBe(200);

      const run = await toolRun(server, {
        workspaceId: f.workspaceId,
        agent: f.agent,
        channelId: f.general,
        asker: f.admin,
        tools: [spawnSubagents()],
      });

      const normalRisk = new RiskTracker();
      const normalOut = await run.call("query_base", { base: hostBase.id }, { risk: normalRisk });
      expect(normalOut.isError).toBe(false);
      expect(normalRisk.flags.has("A")).toBe(false);
      expect(normalOut.content).toContain('"HoursSum":"42"');
      expect(normalOut.content).not.toContain('"HoursSum":"7"');

      const staleFilterNormal = await run.call("query_base", {
        base: hostBase.id,
        filter: { prop: "HoursSum", op: "eq", value: 7 },
      });
      expect(staleFilterNormal.isError).toBe(false);
      expect(staleFilterNormal.content).toContain("0 rows match");

      const freshFilterNormal = await run.call("query_base", {
        base: hostBase.id,
        filter: { prop: "HoursSum", op: "eq", value: 42 },
      });
      expect(freshFilterNormal.isError).toBe(false);
      expect(freshFilterNormal.content).toContain("1 rows match");
      expect(freshFilterNormal.content).toContain('"HoursSum":"42"');

      const staleFilterNormalCapped = await run.call(
        "query_base",
        { base: hostBase.id, filter: { prop: "HoursSum", op: "eq", value: 7 } },
        { pureReadRecomputeMaxRows: 0 },
      );
      expect(staleFilterNormalCapped.isError).toBe(false);
      expect(staleFilterNormalCapped.content).toContain("0 rows match");

      const cappedRisk = new RiskTracker();
      const cappedOut = await run.call(
        "query_base",
        { base: hostBase.id },
        { risk: cappedRisk, pureRead: true, pureReadRecomputeMaxRows: 0 },
      );
      expect(cappedOut.isError).toBe(false);
      expect(cappedRisk.flags.has("A")).toBe(false);
      expect(cappedOut.content).not.toContain("HoursSum");

      const staleFilterCapped = await run.call(
        "query_base",
        { base: hostBase.id, filter: { prop: "HoursSum", op: "eq", value: 7 } },
        { pureRead: true, pureReadRecomputeMaxRows: 0 },
      );
      expect(staleFilterCapped.isError).toBe(false);
      expect(staleFilterCapped.content).toContain("0 rows match");

      const conflictRisk = new RiskTracker();
      const conflictOut = await run.call(
        "upsert_base_rows",
        {
          base: hostBase.id,
          rows: [{ id: hostRow.id, parentVersion: hostRow.version, values: { Name: "StaleEdit" } }],
        },
        { risk: conflictRisk },
      );
      expect(conflictOut.isError).toBe(true);
      expect(conflictRisk.flags.has("A")).toBe(false);
      expect(conflictOut.content).toContain('"HoursSum":"42"');
      expect(conflictOut.content).not.toContain('"HoursSum":"7"');

      let step = 0;
      const seenResults: string[] = [];
      const spy = spyOn(server.deps.runtime, "modelTurn").mockImplementation(async (req) => {
        for (const m of req.messages) {
          for (const c of m.content) {
            if (c.type === "tool_result") seenResults.push(c.content);
          }
        }
        step++;
        if (step === 1) {
          return {
            ok: true,
            runId: newId("run"),
            content: [
              { type: "tool_use", id: "tu_q", name: "query_base", input: { base: hostBase.id } },
              {
                type: "tool_use",
                id: "tu_f",
                name: "query_base",
                input: { base: hostBase.id, filter: { prop: "HoursSum", op: "eq", value: 7 } },
              },
            ],
            raw: undefined,
            text: "",
            toolUses: [
              { type: "tool_use", id: "tu_q", name: "query_base", input: { base: hostBase.id } },
              {
                type: "tool_use",
                id: "tu_f",
                name: "query_base",
                input: { base: hostBase.id, filter: { prop: "HoursSum", op: "eq", value: 7 } },
              },
            ],
            stop: "tool_use",
            usage: { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
            costUsd: 0,
          };
        }
        return {
          ok: true,
          runId: newId("run"),
          content: [{ type: "text", text: "ok" }],
          raw: undefined,
          text: "ok",
          toolUses: [],
          stop: "end_turn",
          usage: { inputTokens: 10, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
          costUsd: 0,
        };
      });
      try {
        const dmId = await openDm(server.deps.db, {
          workspaceId: f.workspaceId,
          userId: f.admin.user.id,
          other: { type: "agent", id: f.agent.id },
        });
        const subRun = await toolRun(server, {
          workspaceId: f.workspaceId,
          agent: f.agent,
          channelId: dmId,
          asker: f.admin,
          tools: [spawnSubagents()],
        });
        const subRisk = new RiskTracker();
        const subOut = await subRun.call(
          "spawn_subagents",
          {
            tasks: [{ id: "t1", title: "Read", instructions: "Query host base" }],
            tools: ["query_base"],
            maxTurns: 3,
          },
          { risk: subRisk },
        );
        expect(subOut.isError).toBe(false);
        expect(subRisk.flags.has("A")).toBe(false);
        expect(seenResults.join("\n")).toContain('"HoursSum":"42"');
        expect(seenResults.join("\n")).not.toContain('"HoursSum":"7"');
        expect(seenResults.join("\n")).toContain("0 rows match");
      } finally {
        spy.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );
});
