import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { createDatabase } from "../bases/write";
import type { RunningServer } from "../server";
import { captureDeskBaseGrants } from "./catalog-projection";
import { DESK_TEAM_CONSULT_REQUESTED } from "./consult";
import { DESK_EFFECT_APPROVAL_SUBKIND, DESK_SEND_MESSAGE_TOOL } from "./effects-policy";

const {
  credentials,
  dbViews,
  decisionItems,
  deskCredentialHealth,
  deskIntents,
  deskTurnAttempts,
  deskTurns,
  domainEvents,
  externalConversations,
  externalMessages,
  sectorMembers,
  sectors,
} = schema;

let server: RunningServer;

beforeAll(async () => {
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  await server.stop();
}, SERVER_TEST_MS);

describe("GET /api/v1/workspaces/:workspaceId/desk/health", () => {
  test(
    "aggregates credential health, turns, deliveries, quality metrics, drift, and enforces strict sector ACL",
    async () => {
      const admin = await signedIn(server, "Ana", `metrics-ana-${Date.now()}@desk.test`);
      const { workspaceId } = await seedWorkspace(server, admin, "MetricsWS");
      const memberA = await memberOf(server, workspaceId, "Beto", `metrics-beto-${Date.now()}@desk.test`);
      const outsider = await memberOf(server, workspaceId, "Caio", `metrics-caio-${Date.now()}@desk.test`);
      const w = ws(workspaceId);
      const db = server.deps.db;
      const now = new Date();
      const old = new Date(now.getTime() - 48 * 3_600_000);

      const sectorA = await seedDeskSector(server, workspaceId, { name: "Setor A" });
      const sectorB = await seedDeskSector(server, workspaceId, { name: "Setor B" });

      await db
        .insert(sectorMembers)
        .values({ workspaceId, sectorId: sectorA, userId: memberA.user.id, role: "member" });

      const credA = newId("crd");
      const credB = newId("crd");
      await db.insert(credentials).values([
        {
          id: credA,
          workspaceId,
          label: "Key Setor A",
          provider: "anthropic",
          secret: "enc-a",
          keyPreview: "sk-a",
          createdBy: admin.user.id,
        },
        {
          id: credB,
          workspaceId,
          label: "Key Setor B SECRET",
          provider: "anthropic",
          secret: "enc-b",
          keyPreview: "sk-b",
          createdBy: admin.user.id,
        },
      ]);

      await db
        .update(sectors)
        .set({ executionProfile: { credentialId: credA } })
        .where(eq(sectors.id, sectorA));
      await db
        .update(sectors)
        .set({ executionProfile: { credentialId: credB } })
        .where(eq(sectors.id, sectorB));

      await db.insert(deskCredentialHealth).values([
        {
          id: newId("dch"),
          workspaceId,
          credentialKey: `cred:${credA}`,
          credentialId: credA,
          credentialFingerprint: "fp-a",
          state: "healthy",
          consecutiveFailures: 0,
        },
        {
          id: newId("dch"),
          workspaceId,
          credentialKey: `cred:${credB}`,
          credentialId: credB,
          credentialFingerprint: "fp-b",
          state: "open",
          openedAt: now,
          incidentId: "dci_secret_b",
          consecutiveFailures: 3,
          lastErrorCode: "auth",
          lastErrorStatus: 401,
        },
      ]);

      const createdBase = await createDatabase(server.deps, {
        workspaceId,
        title: "Imóveis A",
        sectorId: sectorA,
        actor: { type: "person", id: admin.user.id },
      });
      const [table] = await db
        .select()
        .from(schema.dbTables)
        .where(eq(schema.dbTables.databaseId, createdBase.id));
      if (!table) throw new Error("expected table");
      const titleProp = table.defs[0] as { id: string };
      const [initialView] = await db.select().from(dbViews).where(eq(dbViews.databaseId, createdBase.id));
      if (!initialView) throw new Error("expected view");
      const capturedGrants = await captureDeskBaseGrants(
        db,
        workspaceId,
        [{ databaseId: createdBase.id, viewIds: [initialView.id], columns: [titleProp.id] }],
        now,
      );

      const brgARes = await call(admin, "POST", `${w}/desk/bridges`, {
        platform: "whatsapp",
        provider: "uazapi",
        label: "WA Setor A",
        baseUrl: "https://a.example",
        apiToken: newId("fixture_a"),
        sectorId: sectorA,
        autoReplyEnabled: true,
      });
      const brgBRes = await call(admin, "POST", `${w}/desk/bridges`, {
        platform: "instagram",
        provider: "instagram_meta",
        label: "IG Setor B",
        baseUrl: "https://graph.example",
        apiToken: newId("fixture_b"),
        webhookSecret: `${newId("wh_b")}_${newId("ref")}`,
        accountRef: "ig-acct-b",
        sectorId: sectorB,
        autoReplyEnabled: true,
      });
      const brgU = await call(admin, "POST", `${w}/desk/bridges`, {
        platform: "whatsapp",
        provider: "zapi",
        label: "WA Sem Setor",
        baseUrl: "https://u.example",
        apiToken: newId("fixture_u"),
        accountRef: "inst-u",
      });
      expect(brgARes.status).toBe(201);
      expect(brgBRes.status).toBe(201);
      expect(brgU.status).toBe(201);
      const bridgeA = (brgARes.body as { bridge: T.DeskBridge }).bridge;
      const bridgeB = (brgBRes.body as { bridge: T.DeskBridge }).bridge;

      await db
        .update(schema.externalBridges)
        .set({ deskConfig: { bases: capturedGrants } })
        .where(eq(schema.externalBridges.id, bridgeA.id));
      await db
        .update(dbViews)
        .set({ config: { filter: { prop: titleProp.id, op: "contains", value: "drift" } } })
        .where(eq(dbViews.id, initialView.id));

      const convA = newId("ecv");
      const convB = newId("ecv");
      await db.insert(externalConversations).values([
        {
          id: convA,
          workspaceId,
          bridgeId: bridgeA.id,
          platform: "whatsapp",
          destinationEpoch: bridgeA.destinationEpoch,
          externalKey: "chat:a",
          contactHandle: "5511999900001",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: convB,
          workspaceId,
          bridgeId: bridgeB.id,
          platform: "instagram",
          destinationEpoch: bridgeB.destinationEpoch,
          externalKey: "chat:b",
          contactHandle: "ig_b",
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const turnADone = newId("dtn");
      const turnAPending = newId("dtn");
      const turnBWait = newId("dtn");
      const turnAOldDone = newId("dtn");
      const turnAConv2 = newId("ecv");
      const turnAConv3 = newId("ecv");
      await db.insert(externalConversations).values([
        {
          id: turnAConv2,
          workspaceId,
          bridgeId: bridgeA.id,
          platform: "whatsapp",
          destinationEpoch: bridgeA.destinationEpoch,
          externalKey: "chat:a2",
          contactHandle: "5511999900002",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: turnAConv3,
          workspaceId,
          bridgeId: bridgeA.id,
          platform: "whatsapp",
          destinationEpoch: bridgeA.destinationEpoch,
          externalKey: "chat:a3",
          contactHandle: "5511999900003",
          createdAt: old,
          updatedAt: old,
        },
      ]);

      await db.insert(deskTurns).values([
        {
          id: turnADone,
          workspaceId,
          sectorId: sectorA,
          bridgeId: bridgeA.id,
          conversationId: convA,
          destinationEpoch: bridgeA.destinationEpoch,
          firstInboundSeq: 1,
          lastInboundSeq: 1,
          wantedSeq: 1,
          status: "done",
          outcomeKind: "no_reply:acknowledgment_only",
          availableAt: now,
          maxWaitAt: now,
          autoReplyDeadlineAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: turnAPending,
          workspaceId,
          sectorId: sectorA,
          bridgeId: bridgeA.id,
          conversationId: turnAConv2,
          destinationEpoch: bridgeA.destinationEpoch,
          firstInboundSeq: 1,
          lastInboundSeq: 1,
          wantedSeq: 1,
          status: "pending",
          availableAt: old,
          maxWaitAt: old,
          autoReplyDeadlineAt: now,
          createdAt: old,
          updatedAt: old,
        },
        {
          id: turnAOldDone,
          workspaceId,
          sectorId: sectorA,
          bridgeId: bridgeA.id,
          conversationId: turnAConv3,
          destinationEpoch: bridgeA.destinationEpoch,
          firstInboundSeq: 1,
          lastInboundSeq: 1,
          wantedSeq: 1,
          status: "done",
          outcomeKind: "no_reply:spam_or_noise",
          availableAt: old,
          maxWaitAt: old,
          autoReplyDeadlineAt: old,
          createdAt: old,
          updatedAt: old,
        },
        {
          id: turnBWait,
          workspaceId,
          sectorId: sectorB,
          bridgeId: bridgeB.id,
          conversationId: convB,
          destinationEpoch: bridgeB.destinationEpoch,
          firstInboundSeq: 1,
          lastInboundSeq: 1,
          wantedSeq: 1,
          status: "waiting_provider",
          availableAt: now,
          maxWaitAt: now,
          autoReplyDeadlineAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      await db.insert(deskTurnAttempts).values({
        id: newId("dta"),
        workspaceId,
        turnId: turnADone,
        attemptNo: 1,
        status: "ok",
        metaJson: {
          repeatedQuestion: {
            detected: true,
            retried: true,
            resolved: true,
            matchedKeys: ["name"],
            reasons: ["known_fact:name"],
          },
        },
        createdAt: now,
      });

      await db.insert(externalMessages).values([
        {
          id: newId("ems"),
          workspaceId,
          conversationId: convA,
          bridgeId: bridgeA.id,
          destinationEpoch: bridgeA.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "Sent ok",
          deliveryStatus: "delivered",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newId("ems"),
          workspaceId,
          conversationId: convA,
          bridgeId: bridgeA.id,
          destinationEpoch: bridgeA.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "Failed out",
          deliveryStatus: "failed",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newId("ems"),
          workspaceId,
          conversationId: convB,
          bridgeId: bridgeB.id,
          destinationEpoch: bridgeB.destinationEpoch,
          direction: "outbound",
          senderType: "agent",
          body: "B ambiguous",
          deliveryStatus: "ambiguous",
          createdAt: now,
          updatedAt: now,
        },
      ]);

      await db.insert(domainEvents).values([
        {
          id: newId("evt"),
          workspaceId,
          sectorId: sectorA,
          type: DESK_TEAM_CONSULT_REQUESTED,
          subjectKind: "desk_conversation",
          subjectId: convA,
          payload: { bridgeId: bridgeA.id, question: "Tem vaga?" },
          occurredAt: now,
        },
        {
          id: newId("evt"),
          workspaceId,
          sectorId: sectorB,
          type: DESK_TEAM_CONSULT_REQUESTED,
          subjectKind: "desk_conversation",
          subjectId: convB,
          payload: { bridgeId: bridgeB.id, question: "Segredo B" },
          occurredAt: now,
        },
      ]);

      await db.insert(deskIntents).values([
        {
          id: newId("din"),
          workspaceId,
          sectorId: sectorA,
          bridgeId: bridgeA.id,
          conversationId: convA,
          destinationEpoch: bridgeA.destinationEpoch,
          status: "rejected",
          rejectionReason: "process_inactive",
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newId("din"),
          workspaceId,
          sectorId: sectorB,
          bridgeId: bridgeB.id,
          conversationId: convB,
          destinationEpoch: bridgeB.destinationEpoch,
          status: "failed",
          errorCode: "boom_b",
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ]);

      await db.insert(decisionItems).values([
        {
          id: newId("dec"),
          workspaceId,
          sectorId: sectorA,
          kind: "desk_handoff",
          status: "pending",
          title: "Approve A",
          summary: "K2 A",
          subjectKind: "desk_conversation",
          subjectId: convA,
          payload: {
            subKind: DESK_EFFECT_APPROVAL_SUBKIND,
            tool: DESK_SEND_MESSAGE_TOOL,
            bridgeId: bridgeA.id,
          },
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newId("dec"),
          workspaceId,
          sectorId: sectorB,
          kind: "desk_handoff",
          status: "pending",
          title: "Approve B",
          summary: "K2 B",
          subjectKind: "desk_conversation",
          subjectId: convB,
          payload: {
            subKind: DESK_EFFECT_APPROVAL_SUBKIND,
            tool: DESK_SEND_MESSAGE_TOOL,
            bridgeId: bridgeB.id,
          },
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const adminRes = await call(admin, "GET", `${w}/desk/health?windowHours=24`);
      expect(adminRes.status).toBe(200);
      const adminBody = adminRes.body as T.DeskHealthSummary;
      expect(adminBody.openIncidents).toBe(1);
      expect(adminBody.driftedCatalogBridges).toBe(1);
      expect(adminBody.pendingEffectApprovals).toBe(2);
      expect(adminBody.turns).toEqual({
        pending: 1,
        running: 0,
        waitingProvider: 1,
        waitingConfig: 0,
        done: 1,
        escalated: 0,
        canceled: 0,
      });
      expect(adminBody.deliveries).toEqual({ sent: 0, delivered: 1, read: 0, failed: 1, ambiguous: 1 });
      expect(adminBody.quality).toEqual({
        repeatedQuestionDetected: 1,
        repeatedQuestionResolved: 1,
        noReply: 1,
        consultTeam: 2,
        intentsRejected: 1,
        intentsFailed: 1,
        pendingEffectApprovals: 2,
        driftedCatalogBridges: 1,
      });
      expect(adminBody.sectors).toHaveLength(3);

      const memberARes = await call(memberA, "GET", `${w}/desk/health?windowHours=24`);
      expect(memberARes.status).toBe(200);
      const memberABody = memberARes.body as T.DeskHealthSummary;
      expect(memberABody.openIncidents).toBe(0);
      expect(memberABody.credentials.map((c) => c.credentialKey)).toEqual([`cred:${credA}`]);
      expect(memberABody.sectors.map((s) => s.sectorId)).toEqual([sectorA]);
      expect(memberABody.turns.waitingProvider).toBe(0);
      expect(memberABody.turns.pending).toBe(1);
      expect(memberABody.turns.done).toBe(1);
      expect(memberABody.deliveries.ambiguous).toBe(0);
      expect(memberABody.deliveries.delivered).toBe(1);
      expect(memberABody.deliveries.failed).toBe(1);
      expect(memberABody.quality.consultTeam).toBe(1);
      expect(memberABody.quality.intentsRejected).toBe(1);
      expect(memberABody.quality.intentsFailed).toBe(0);
      expect(memberABody.pendingEffectApprovals).toBe(1);
      expect(memberABody.driftedCatalogBridges).toBe(1);
      expect(JSON.stringify(memberABody)).not.toContain("Key Setor B");
      expect(JSON.stringify(memberABody)).not.toContain("dci_secret_b");
      expect(JSON.stringify(memberABody)).not.toContain("IG Setor B");
      expect(JSON.stringify(memberABody)).not.toContain("WA Sem Setor");

      const crossSector = await call(memberA, "GET", `${w}/desk/health?sectorId=${sectorB}`);
      expect(crossSector.status).toBe(200);
      const crossBody = crossSector.body as T.DeskHealthSummary;
      expect(crossBody.sectors).toEqual([]);
      expect(crossBody.credentials).toEqual([]);
      expect(crossBody.openIncidents).toBe(0);

      const outsiderRes = await call(outsider, "GET", `${w}/desk/health`);
      expect(outsiderRes.status).toBe(200);
      const outsiderBody = outsiderRes.body as T.DeskHealthSummary;
      expect(outsiderBody.sectors).toEqual([]);
      expect(outsiderBody.credentials).toEqual([]);
      expect(outsiderBody.openIncidents).toBe(0);

      const badWindow = await call(admin, "GET", `${w}/desk/health?windowHours=9999`);
      expect(badWindow.status).toBe(400);

      const memberB = await memberOf(server, workspaceId, "Dina", `metrics-dina-${Date.now()}@desk.test`);
      await db
        .insert(sectorMembers)
        .values({ workspaceId, sectorId: sectorB, userId: memberB.user.id, role: "member" });
      await db
        .update(schema.externalBridges)
        .set({ sectorId: sectorB })
        .where(eq(schema.externalBridges.id, bridgeA.id));
      const movedRes = await call(memberB, "GET", `${w}/desk/health?windowHours=24`);
      expect(movedRes.status).toBe(200);
      const movedBody = movedRes.body as T.DeskHealthSummary;
      expect(movedBody.quality.repeatedQuestionDetected).toBe(0);
      expect(movedBody.quality.repeatedQuestionResolved).toBe(0);
      expect(movedBody.turns.done).toBe(0);
      expect(movedBody.turns.pending).toBe(0);
    },
    SERVER_TEST_MS,
  );
});
