import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { PrefixTooLargeError } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { ModelContent, ModelEvent, ModelProvider, ModelRequest, Usage } from "@vanr/engine/models/types";
import { and, asc, eq, sql } from "drizzle-orm";
import { seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import type { WorkspaceMember } from "../context";
import { resolveDecision } from "../decisions/service";
import type { HttpError } from "../http";
import { configureDeskLimitsForTest } from "../integrations/desk-bridges";
import { bindDeskRuntime, compileDeskPrefix, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { memoryTxWriter } from "../memory/agent-memory";
import type { RunningServer } from "../server";
import { patchMeta, promotePage, wikiTxWriter } from "../wiki/official";
import { DESK_NO_REPLY, DESK_TEAM_CONSULT_REQUESTED, deskConsult, normalizeConsultQuestion } from "./consult";
import { DEFAULT_DESK_HANDOFF_REPLY } from "./context";
import { checkExternalFaqBudgetForPage } from "./faq-budget";
import { deskConversationRuntime } from "./outcomes";

const { decisionItems, deskTurnAttempts, deskTurns, domainEvents, externalConversations, externalMessages } =
  schema;

type TurnPlan = (req: ModelRequest, step: number) => Extract<ModelEvent, { type: "turn" }>;

const defaultUsage: Usage = {
  inputTokens: 80,
  cachedTokens: 0,
  cacheWriteTokens: 20,
  cacheWrite1hTokens: 20,
  outputTokens: 20,
};

let server: RunningServer;
let activePlan: TurnPlan = () => ({
  type: "turn",
  content: [{ type: "text", text: "Default reply" }],
  raw: null,
  stop: "end_turn",
  usage: defaultUsage,
});
let capturedRequests: ModelRequest[] = [];

const okFetch: typeof fetch = Object.assign(async () => Response.json({ ok: true, messageid: "uaz-8b-1" }), {
  preconnect: () => {},
});

const postHook = (url: string, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const uazInbound = (id: string, phone: string, text: string) => ({
  message: {
    messageid: id,
    chatid: `${phone}@s.whatsapp.net`,
    sender: phone,
    senderName: "Cliente",
    text,
  },
});

const dynamicProvider: ModelProvider = {
  kind: "anthropic",
  keySource: "workspace",
  async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
    capturedRequests.push(req);
    const step = req.messages.filter((m) => m.role === "assistant").length;
    yield activePlan(req, step);
  },
};

let seq = 0;
async function setupDesk(deskConfig?: T.DeskConfigInput) {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `c8b-ana${n}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin, `Desk8b-${n}`);
  const lead = await memberOf(server, workspaceId, "Beto", `c8b-beto${n}@desk.test`);
  const sectorId = await seedDeskSector(server, workspaceId, { name: "Sales" });
  await server.deps.db
    .insert(schema.sectorMembers)
    .values({ workspaceId, sectorId, userId: lead.user.id, role: "lead" });
  const w = ws(workspaceId);
  const created = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Desk8b ${n}`,
    baseUrl: "https://uaz.example",
    apiToken: `tok-8b-${n}-secret-1234`,
    autoReplyEnabled: true,
    audienceMode: "open",
    sectorId,
    deskConfig: { debounceMs: 0, ...deskConfig },
  });
  expect(created.status).toBe(201);
  const bridgeId = created.body.bridge.id as string;
  const hook = created.body.tokenizedWebhookUrl as string;
  const adminMember: WorkspaceMember = {
    workspaceId,
    userId: admin.user.id,
    role: "owner",
    handle: admin.user.email.split("@")[0] ?? "ana",
  };
  const convRow = async (cid: string) =>
    (await server.deps.db.select().from(externalConversations).where(eq(externalConversations.id, cid)))[0];
  const msgsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(externalMessages)
      .where(eq(externalMessages.conversationId, cid))
      .orderBy(asc(externalMessages.createdAt), asc(externalMessages.id));
  const turnsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(deskTurns)
      .where(eq(deskTurns.conversationId, cid))
      .orderBy(asc(deskTurns.createdAt), asc(deskTurns.id));
  const attemptsOf = async (turnId: string) =>
    server.deps.db
      .select()
      .from(deskTurnAttempts)
      .where(eq(deskTurnAttempts.turnId, turnId))
      .orderBy(asc(deskTurnAttempts.attemptNo));
  const decisionsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(decisionItems)
      .where(
        and(
          eq(decisionItems.workspaceId, workspaceId),
          eq(decisionItems.subjectKind, "desk_conversation"),
          eq(decisionItems.subjectId, cid),
        ),
      )
      .orderBy(asc(decisionItems.createdAt), asc(decisionItems.id));
  const eventsOf = async (cid: string, type: string) =>
    server.deps.db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, workspaceId),
          eq(domainEvents.subjectId, cid),
          eq(domainEvents.type, type),
        ),
      )
      .orderBy(asc(domainEvents.occurredAt), asc(domainEvents.id));
  const notificationsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.workspaceId, workspaceId),
          sql`${schema.notifications.source}->>'conversationId' = ${cid}`,
        ),
      );
  return {
    workspaceId,
    admin,
    adminMember,
    lead,
    w,
    sectorId,
    bridgeId,
    hook,
    convRow,
    msgsOf,
    turnsOf,
    attemptsOf,
    decisionsOf,
    eventsOf,
    notificationsOf,
  };
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: okFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  bindDeskRuntime(server.deps, {
    model: {
      resolve: async () => ({ provider: dynamicProvider, model: "claude-haiku-5-5", test: true }),
    },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  configureDeskLimitsForTest();
  resetDeskRuntimeForTest(server.deps);
  await server?.stop();
}, SERVER_TEST_MS);

describe("PR 8b: consult_team, audited no_reply, and publishable policies in prefix", () => {
  test(
    "consult_team replies in the same turn, caps at 1/turn, dedupes normalized open questions, works with 3-act cycle, and NEVER pauses AI",
    async () => {
      const t = await setupDesk();
      const phone = "5511988880001";
      capturedRequests = [];

      activePlan = (_req, step) => {
        if (step === 0) {
          return {
            type: "turn",
            content: [
              {
                type: "tool_use",
                id: "ct_1",
                name: "consult_team",
                input: { question: "Tem láje?!", summary: "Customer asked about concrete slab" },
              },
              {
                type: "tool_use",
                id: "ct_2",
                name: "consult_team",
                input: { question: "Aceita pet?", summary: "Second consult in same turn" },
              },
            ],
            raw: null,
            stop: "tool_use",
            usage: defaultUsage,
          };
        }
        return {
          type: "turn",
          content: [{ type: "text", text: "O imóvel tem 2 vagas. Vou confirmar a laje com nossa equipe." }],
          raw: null,
          stop: "end_turn",
          usage: defaultUsage,
        };
      };

      const r1 = await postHook(t.hook, uazInbound("c8b-1", phone, "Tem laje e vagas?"));
      const { conversationId: cid } = (await r1.json()) as { conversationId: string };
      await settle(server);

      const conv1 = await t.convRow(cid);
      expect(conv1?.autoReplyOverride).toBe("inherit");
      expect(conv1?.pauseReason).toBeNull();
      expect(conv1?.pausedAt).toBeNull();

      const outbound1 = (await t.msgsOf(cid)).filter((m) => m.direction === "outbound");
      expect(outbound1.map((m) => m.body)).toEqual([
        "O imóvel tem 2 vagas. Vou confirmar a laje com nossa equipe.",
      ]);

      const [turn1] = await t.turnsOf(cid);
      expect(turn1?.status).toBe("done");
      expect(turn1?.outcomeKind).toBe("replied");
      const [att1] = await t.attemptsOf(turn1?.id ?? "");
      expect(att1?.toolCallsJson).toEqual([
        { tool: "consult_team", ok: true },
        { tool: "consult_team", ok: false, errorCode: "consult_limit_reached" },
      ]);

      const consultEvents1 = await t.eventsOf(cid, DESK_TEAM_CONSULT_REQUESTED);
      expect(consultEvents1).toHaveLength(1);
      await waitFor(
        async () => (await t.decisionsOf(cid)).length === 1 && (await t.notificationsOf(cid)).length === 1,
      );
      const decisions1 = await t.decisionsOf(cid);
      expect(decisions1).toHaveLength(1);
      expect(decisions1[0]?.kind).toBe("knowledge_gap");
      expect(decisions1[0]?.status).toBe("pending");
      expect(decisions1[0]?.payload.consult).toBe(true);
      expect(decisions1[0]?.payload.normalizedQuestion).toBe(normalizeConsultQuestion("Tem láje?!"));
      const runtime1 = await deskConversationRuntime(server.deps.db, t.adminMember, {
        id: cid,
        bridgeId: t.bridgeId,
        workspaceId: t.workspaceId,
      });
      expect(runtime1.gapDecisionId).toBe(decisions1[0]?.id ?? null);
      expect(await t.notificationsOf(cid)).toHaveLength(1);

      const consultSub = deskConsult(server.deps);
      const firstEv = consultEvents1[0];
      if (!firstEv) throw new Error("missing consult event");
      await consultSub.handle({
        id: firstEv.id,
        workspaceId: firstEv.workspaceId,
        sectorId: firstEv.sectorId,
        type: firstEv.type,
        subjectKind: firstEv.subjectKind,
        subjectId: firstEv.subjectId,
        payload: firstEv.payload,
        actor: firstEv.actor,
        untrusted: firstEv.untrusted,
        source: firstEv.source,
        dedupeKey: firstEv.dedupeKey,
        attempt: 1,
        occurredAt: firstEv.occurredAt.toISOString(),
      });
      expect(await t.decisionsOf(cid)).toHaveLength(1);
      const notifsAfterRetry = await t.notificationsOf(cid);
      expect(notifsAfterRetry).toHaveLength(1);
      expect(notifsAfterRetry[0]?.count).toBe(1);

      await consultSub.handle({
        id: newId("evt"),
        workspaceId: firstEv.workspaceId,
        sectorId: firstEv.sectorId,
        type: firstEv.type,
        subjectKind: firstEv.subjectKind,
        subjectId: firstEv.subjectId,
        payload: { ...firstEv.payload, question: "SPOOFED ACTOR" },
        actor: { type: "person", id: t.admin.user.id },
        untrusted: true,
        source: firstEv.source,
        dedupeKey: null,
        attempt: 1,
        occurredAt: new Date().toISOString(),
      });
      await consultSub.handle({
        id: newId("evt"),
        workspaceId: firstEv.workspaceId,
        sectorId: firstEv.sectorId,
        type: firstEv.type,
        subjectKind: firstEv.subjectKind,
        subjectId: firstEv.subjectId,
        payload: { ...firstEv.payload, question: "SPOOFED SOURCE" },
        actor: null,
        untrusted: true,
        source: "desk:other_bridge",
        dedupeKey: null,
        attempt: 1,
        occurredAt: new Date().toISOString(),
      });
      await consultSub.handle({
        id: newId("evt"),
        workspaceId: newId("ws"),
        sectorId: firstEv.sectorId,
        type: firstEv.type,
        subjectKind: firstEv.subjectKind,
        subjectId: firstEv.subjectId,
        payload: { ...firstEv.payload, question: "SPOOFED WORKSPACE" },
        actor: null,
        untrusted: true,
        source: firstEv.source,
        dedupeKey: null,
        attempt: 1,
        occurredAt: new Date().toISOString(),
      });
      expect(await t.decisionsOf(cid)).toHaveLength(1);

      await Promise.all([
        consultSub.handle({
          id: newId("evt"),
          workspaceId: firstEv.workspaceId,
          sectorId: firstEv.sectorId,
          type: firstEv.type,
          subjectKind: firstEv.subjectKind,
          subjectId: firstEv.subjectId,
          payload: { ...firstEv.payload, question: "Tem   vaga coberta?" },
          actor: null,
          untrusted: true,
          source: firstEv.source,
          dedupeKey: null,
          attempt: 1,
          occurredAt: new Date().toISOString(),
        }),
        consultSub.handle({
          id: newId("evt"),
          workspaceId: firstEv.workspaceId,
          sectorId: firstEv.sectorId,
          type: firstEv.type,
          subjectKind: firstEv.subjectKind,
          subjectId: firstEv.subjectId,
          payload: { ...firstEv.payload, question: "tem vaga cobérta?!" },
          actor: null,
          untrusted: true,
          source: firstEv.source,
          dedupeKey: null,
          attempt: 1,
          occurredAt: new Date().toISOString(),
        }),
      ]);
      const withConcurrent = await t.decisionsOf(cid);
      expect(withConcurrent).toHaveLength(2);
      const concurrentId = withConcurrent.find((d) => d.id !== decisions1[0]?.id)?.id;
      if (concurrentId) {
        await resolveDecision(
          server.deps,
          { wiki: wikiTxWriter(server.deps), memory: memoryTxWriter(server.deps) },
          t.adminMember,
          concurrentId,
          { outcome: "dismissed", choice: "dismiss", note: "cleanup" },
        );
      }
      expect((await t.decisionsOf(cid)).filter((d) => d.status === "pending")).toHaveLength(1);

      activePlan = (_req, step) => {
        if (step === 0) {
          return {
            type: "turn",
            content: [
              {
                type: "tool_use",
                id: "ct_dup",
                name: "consult_team",
                input: { question: "tem   laje", summary: "Customer asked again" },
              },
            ],
            raw: null,
            stop: "tool_use",
            usage: defaultUsage,
          };
        }
        return {
          type: "turn",
          content: [{ type: "text", text: "Ainda estamos confirmando a laje; posso ajudar com algo mais?" }],
          raw: null,
          stop: "end_turn",
          usage: defaultUsage,
        };
      };

      await postHook(t.hook, uazInbound("c8b-2", phone, "Conseguiu ver se tem laje?"));
      await settle(server);
      await waitFor(async () => {
        const evs = await t.eventsOf(cid, DESK_TEAM_CONSULT_REQUESTED);
        return evs.length === 2 && evs.every((e) => e.status === "delivered");
      });

      const conv2 = await t.convRow(cid);
      expect(conv2?.pauseReason).toBeNull();
      expect(conv2?.autoReplyOverride).toBe("inherit");
      expect((await t.msgsOf(cid)).filter((m) => m.direction === "outbound")).toHaveLength(2);
      expect((await t.decisionsOf(cid)).filter((d) => d.status === "pending")).toHaveLength(1);
      const notifsAfterDup = await t.notificationsOf(cid);
      expect(notifsAfterDup).toHaveLength(1);
      expect(notifsAfterDup[0]?.count).toBe(2);

      const decId = decisions1[0]?.id;
      if (!decId) throw new Error("missing decision id");
      await resolveDecision(
        server.deps,
        { wiki: wikiTxWriter(server.deps), memory: memoryTxWriter(server.deps) },
        t.adminMember,
        decId,
        { outcome: "resolved", choice: "approve", note: "Sim, tem laje", desk: { knowledgeAction: "none" } },
      );

      await consultSub.handle({
        id: firstEv.id,
        workspaceId: firstEv.workspaceId,
        sectorId: firstEv.sectorId,
        type: firstEv.type,
        subjectKind: firstEv.subjectKind,
        subjectId: firstEv.subjectId,
        payload: firstEv.payload,
        actor: firstEv.actor,
        untrusted: firstEv.untrusted,
        source: firstEv.source,
        dedupeKey: firstEv.dedupeKey,
        attempt: 2,
        occurredAt: firstEv.occurredAt.toISOString(),
      });
      expect((await t.decisionsOf(cid)).filter((d) => d.status === "pending")).toHaveLength(0);
      expect((await t.notificationsOf(cid))[0]?.count).toBe(2);

      await postHook(t.hook, uazInbound("c8b-3", phone, "E sobre a laje?"));
      await settle(server);
      await waitFor(
        async () => (await t.decisionsOf(cid)).length === 3 && (await t.notificationsOf(cid))[0]?.count === 3,
      );
      const decisionsAfterResolve = await t.decisionsOf(cid);
      expect(decisionsAfterResolve).toHaveLength(3);
      expect(decisionsAfterResolve.filter((d) => d.status === "pending")).toHaveLength(1);
      const notifsAfterResolve = await t.notificationsOf(cid);
      expect(notifsAfterResolve).toHaveLength(1);
      expect(notifsAfterResolve[0]?.count).toBe(3);
    },
    SERVER_TEST_MS,
  );

  test(
    "consult_team with same normalized question as handoff_human(knowledge_gap) in the same turn emits only one decision",
    async () => {
      const t = await setupDesk();
      activePlan = () => ({
        type: "turn",
        content: [
          {
            type: "tool_use",
            id: "ct_same",
            name: "consult_team",
            input: { question: "Aceita FGTS?", summary: "FGTS" },
          },
          {
            type: "tool_use",
            id: "hh_same",
            name: "handoff_human",
            input: { reason: "knowledge_gap", summary: "FGTS", question: "aceita fgts" },
          },
        ],
        raw: null,
        stop: "tool_use",
        usage: defaultUsage,
      });
      const res = await postHook(t.hook, uazInbound("c8b-same", "5511988880002", "Aceita FGTS?"));
      const { conversationId: cid } = (await res.json()) as { conversationId: string };
      await settle(server);
      expect(await t.eventsOf(cid, DESK_TEAM_CONSULT_REQUESTED)).toHaveLength(0);
      await waitFor(async () => (await t.decisionsOf(cid)).length === 1);
      expect(await t.decisionsOf(cid)).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "audited no_reply persists outcome without sending text or pausing, while empty_reply still fails loudly with fallback",
    async () => {
      const t = await setupDesk();
      const phoneNoReply = "5511988880010";
      const phoneEmpty = "5511988880011";

      activePlan = () => ({
        type: "turn",
        content: [
          { type: "text", text: "SHOULD_NOT_BE_SENT" },
          {
            type: "tool_use",
            id: "nr_1",
            name: "no_reply",
            input: { reason: "acknowledgment_only", summary: "Customer replied only ok thanks" },
          },
        ],
        raw: null,
        stop: "tool_use",
        usage: defaultUsage,
      });

      const rNr = await postHook(t.hook, uazInbound("nr-msg-1", phoneNoReply, "Obrigado!"));
      const { conversationId: cidNr } = (await rNr.json()) as { conversationId: string };
      await settle(server);

      expect((await t.msgsOf(cidNr)).filter((m) => m.direction === "outbound")).toHaveLength(0);
      const convNr = await t.convRow(cidNr);
      expect(convNr?.pauseReason).toBeNull();
      expect(convNr?.autoReplyOverride).toBe("inherit");
      const [turnNr] = await t.turnsOf(cidNr);
      expect(turnNr?.status).toBe("done");
      expect(turnNr?.outcomeKind).toBe("no_reply:acknowledgment_only");
      const [attNr] = await t.attemptsOf(turnNr?.id ?? "");
      expect(attNr?.status).toBe("ok");
      expect(attNr?.stopReason).toBe("no_reply:acknowledgment_only");
      expect(attNr?.toolCallsJson).toEqual([{ tool: "no_reply", ok: true }]);
      const nrEvents = await t.eventsOf(cidNr, DESK_NO_REPLY);
      expect(nrEvents).toHaveLength(1);
      expect(nrEvents[0]?.payload).toMatchObject({
        reason: "acknowledgment_only",
        summary: "Customer replied only ok thanks",
        turnId: turnNr?.id,
      });
      expect(await t.eventsOf(cidNr, "desk.handoff_requested")).toHaveLength(0);

      activePlan = () => ({
        type: "turn",
        content: [] as ModelContent[],
        raw: null,
        stop: "end_turn",
        usage: defaultUsage,
      });

      const rEmp = await postHook(t.hook, uazInbound("emp-msg-1", phoneEmpty, "Preciso de ajuda"));
      const { conversationId: cidEmp } = (await rEmp.json()) as { conversationId: string };
      await settle(server);

      const outboundEmp = (await t.msgsOf(cidEmp)).filter((m) => m.direction === "outbound");
      expect(outboundEmp.map((m) => m.body)).toEqual([DEFAULT_DESK_HANDOFF_REPLY]);
      const convEmp = await t.convRow(cidEmp);
      expect(convEmp?.pauseReason).toBe("handoff");
      expect(convEmp?.autoReplyOverride).toBe("off");
      const [turnEmp] = await t.turnsOf(cidEmp);
      expect(turnEmp?.status).toBe("escalated");
      expect(turnEmp?.outcomeKind).toBe("handoff");
      expect(await t.eventsOf(cidEmp, DESK_NO_REPLY)).toHaveLength(0);
      const handoffEvents = await t.eventsOf(cidEmp, "desk.handoff_requested");
      expect(handoffEvents).toHaveLength(1);
      expect(handoffEvents[0]?.payload.reason).toBe("empty_reply");
    },
    SERVER_TEST_MS,
  );

  test(
    "loads ONLY official publishable===true policies into 1h cached prefix, enforces combined 8k budget on publish/patch, and enters waiting_config with deduped alert on overflow",
    async () => {
      const t = await setupDesk({ prefixTokenLimit: 1_000 });
      const actor = { type: "person" as const, id: t.admin.user.id };
      const writer = wikiTxWriter(server.deps);
      let privatePolicyId = "";
      let largeNonPublishableId = "";

      await server.deps.db.transaction(async (tx) => {
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Hours FAQ",
          body: "We open from 9am to 6pm.",
          docKind: "faq_external",
          docStatus: "official",
        });
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: null,
          pageId: null,
          title: "Global Refund Policy",
          body: "GLOBAL_PUBLISHABLE_POLICY_VISIBLE",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: true },
        });
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Sector Warranty Policy",
          body: "SECTOR_PUBLISHABLE_POLICY_VISIBLE",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: true },
        });
        const priv = await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Hidden False Policy",
          body: "LEAK_FALSE_POLICY",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: false },
        });
        privatePolicyId = priv.value.pageId;
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "False Audience External Policy",
          body: "LEAK_FALSE_AUDIENCE_EXTERNAL",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: false, audience: "external" },
        });
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Audience External Without Publishable",
          body: "LEAK_AUDIENCE_ONLY",
          docKind: "policy",
          docStatus: "official",
          policySpec: { audience: "external" },
        });
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "String True Policy",
          body: "LEAK_STRING_TRUE",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: "true" },
        });
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Draft Publishable Policy",
          body: "LEAK_DRAFT_POLICY",
          docKind: "policy",
          docStatus: "draft",
          policySpec: { publishable: true },
        });
        const restricted = await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Restricted Publishable Policy",
          body: "LEAK_RESTRICTED_POLICY",
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: true },
        });
        await tx
          .update(schema.knowledgePages)
          .set({ access: { kind: "private", principals: [`user:${t.admin.user.id}`] } })
          .where(eq(schema.knowledgePages.id, restricted.value.pageId));
        const hugePrivate = await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Huge Internal Policy",
          body: "i".repeat(4_000),
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: false },
        });
        largeNonPublishableId = hugePrivate.value.pageId;
      });

      const sector = { id: t.sectorId, name: "Sales", description: "" };
      const compiled1 = await compileDeskPrefix(server.deps, {
        workspaceId: t.workspaceId,
        sector,
        persona: null,
        limit: 1_000,
      });
      const compiled2 = await compileDeskPrefix(server.deps, {
        workspaceId: t.workspaceId,
        sector,
        persona: null,
        limit: 1_000,
      });
      expect(compiled1).toBe(compiled2);
      expect(compiled1.cacheTtl).toBe("1h");
      expect(compiled1.system).toContain("Global Refund Policy: GLOBAL_PUBLISHABLE_POLICY_VISIBLE");
      expect(compiled1.system).toContain("Sector Warranty Policy: SECTOR_PUBLISHABLE_POLICY_VISIBLE");
      for (const forbidden of [
        "LEAK_FALSE_POLICY",
        "LEAK_FALSE_AUDIENCE_EXTERNAL",
        "LEAK_AUDIENCE_ONLY",
        "LEAK_STRING_TRUE",
        "LEAK_DRAFT_POLICY",
        "LEAK_RESTRICTED_POLICY",
      ]) {
        expect(compiled1.system).not.toContain(forbidden);
      }

      const [nonPubRow] = await server.deps.db
        .select()
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.id, largeNonPublishableId));
      if (!nonPubRow) throw new Error("missing huge private policy");
      expect(await checkExternalFaqBudgetForPage(server.deps.db, nonPubRow, 1_000)).toBeNull();

      await expect(
        server.deps.db.transaction((tx) =>
          writer.writePage(tx, {
            actor,
            workspaceId: t.workspaceId,
            sectorId: t.sectorId,
            pageId: null,
            title: "Oversized Publishable Policy",
            body: "z".repeat(4_000),
            docKind: "policy",
            docStatus: "official",
            policySpec: { publishable: true },
          }),
        ),
      ).rejects.toMatchObject({ code: "wiki.faq_external.over_budget" } satisfies Partial<HttpError>);

      await server.deps.db.transaction(async (tx) => {
        await tx
          .update(schema.knowledgePages)
          .set({ body: "q".repeat(3_500) })
          .where(eq(schema.knowledgePages.id, privatePolicyId));
      });
      const [privRow] = await server.deps.db
        .select()
        .from(schema.knowledgePages)
        .where(eq(schema.knowledgePages.id, privatePolicyId));
      if (!privRow) throw new Error("missing private policy");
      const draftFlipped = await patchMeta(server.deps, privRow, t.adminMember, {
        parentVersion: privRow.version,
        doc: { policySpec: { publishable: true } },
      });
      expect(draftFlipped.docStatus).toBe("draft");
      const promoted = await promotePage(server.deps, {
        row: draftFlipped,
        me: t.adminMember,
        parentVersion: draftFlipped.version,
      });
      expect(promoted.outcome).toBe("conflicts");
      if (promoted.outcome !== "conflicts") throw new Error("expected promotion conflict");
      expect(promoted.report.faqBudget?.overBudget).toBe(true);
      expect(promoted.report.faqBudget?.overflowSectorIds).toEqual([t.sectorId]);

      const compiled3 = await compileDeskPrefix(server.deps, {
        workspaceId: t.workspaceId,
        sector,
        persona: null,
        limit: 1_000,
      });
      expect(compiled3).toBe(compiled1);

      await server.deps.db.transaction(async (tx) => {
        await writer.writePage(tx, {
          actor,
          workspaceId: t.workspaceId,
          sectorId: t.sectorId,
          pageId: null,
          title: "Pushed Over Limit",
          body: "w".repeat(1_300),
          docKind: "policy",
          docStatus: "official",
          policySpec: { publishable: true },
        });
      });
      const compiledAfterPolicy = await compileDeskPrefix(server.deps, {
        workspaceId: t.workspaceId,
        sector,
        persona: null,
        limit: 1_000,
      });
      expect(compiledAfterPolicy.system).not.toBe(compiled1.system);
      expect(compiledAfterPolicy.system).toContain("Pushed Over Limit:");

      const bridgePatch = await call(t.admin, "PATCH", `${t.w}/desk/bridges/${t.bridgeId}`, {
        deskConfig: { debounceMs: 0, prefixTokenLimit: 500 },
      });
      expect(bridgePatch.status).toBe(200);

      await expect(
        compileDeskPrefix(server.deps, { workspaceId: t.workspaceId, sector, persona: null, limit: 500 }),
      ).rejects.toBeInstanceOf(PrefixTooLargeError);

      activePlan = () => ({
        type: "turn",
        content: [{ type: "text", text: "Should not run" }],
        raw: null,
        stop: "end_turn",
        usage: defaultUsage,
      });
      const rOver1 = await postHook(t.hook, uazInbound("ov-1", "5511988880020", "Oi"));
      const { conversationId: cidOver1 } = (await rOver1.json()) as { conversationId: string };
      await settle(server);

      const [turnOver1] = await t.turnsOf(cidOver1);
      expect(turnOver1?.status).toBe("waiting_config");
      expect(turnOver1?.lastErrorCode).toBe("prefix_too_large");
      expect((await t.msgsOf(cidOver1)).filter((m) => m.direction === "outbound")).toHaveLength(0);
      expect(await t.eventsOf(cidOver1, "desk.configuration_error")).toHaveLength(1);
      await waitFor(async () => (await t.notificationsOf(cidOver1)).length === 2);
      const firstAlertRows = await t.notificationsOf(cidOver1);
      expect(firstAlertRows.map((n) => n.userId).sort()).toEqual([t.admin.user.id, t.lead.user.id].sort());

      const rOver2 = await postHook(t.hook, uazInbound("ov-2", "5511988880021", "Oi de novo"));
      const { conversationId: cidOver2 } = (await rOver2.json()) as { conversationId: string };
      await settle(server);
      const [turnOver2] = await t.turnsOf(cidOver2);
      expect(turnOver2?.status).toBe("waiting_config");
      await waitFor(async () => {
        const rows = await t.eventsOf(cidOver2, "desk.configuration_error");
        return rows.length === 1 && rows[0]?.status === "delivered";
      });
      const allConfigNotifs = await server.deps.db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.workspaceId, t.workspaceId),
            eq(schema.notifications.kind, "desk_handoff"),
            sql`${schema.notifications.source}->>'bridgeId' = ${t.bridgeId}`,
          ),
        );
      expect(allConfigNotifs).toHaveLength(2);
      expect(allConfigNotifs.every((n) => n.count === 1)).toBe(true);

      await server.deps.db
        .update(schema.notifications)
        .set({ doneAt: new Date() })
        .where(
          and(
            eq(schema.notifications.workspaceId, t.workspaceId),
            eq(schema.notifications.kind, "desk_handoff"),
            sql`${schema.notifications.source}->>'bridgeId' = ${t.bridgeId}`,
          ),
        );
      const rOver3 = await postHook(t.hook, uazInbound("ov-3", "5511988880022", "Nova queda"));
      const { conversationId: cidOver3 } = (await rOver3.json()) as { conversationId: string };
      await settle(server);
      await waitFor(async () => {
        const rows = await t.eventsOf(cidOver3, "desk.configuration_error");
        return rows.length === 1 && rows[0]?.status === "delivered";
      });
      await waitFor(async () => {
        const rows = await server.deps.db
          .select()
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.workspaceId, t.workspaceId),
              eq(schema.notifications.kind, "desk_handoff"),
              sql`${schema.notifications.source}->>'bridgeId' = ${t.bridgeId}`,
            ),
          );
        return (
          rows.length === 2 &&
          rows.every((n) => n.doneAt === null && n.count === 1 && n.source.conversationId === cidOver3)
        );
      });
    },
    SERVER_TEST_MS,
  );
});
