import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { configureDeskLimitsForTest, recoverPendingDeskDeliveries } from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import type { RunningServer } from "../server";
import {
  authorizeManualRetry,
  claimPendingDelivery,
  cleanupAbandonedDelivery,
  fencedDeliveryLaunch,
  InboundDuplicateRollbackError,
  persistInboundConversationMessage,
  recoverStaleSendingDeliveries,
  requeueRetryableDelivery,
  settleOutboundDelivery,
} from "./delivery";

const { externalBridges, externalConversations, externalMessages, members } = schema;

let server: RunningServer;
let model: ScriptedDesk;
let externalHandler: (u: string, i?: RequestInit) => Response | Promise<Response> = () =>
  Response.json({ ok: true });
const externalCalls: { url: string; body: string }[] = [];

const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    externalCalls.push({ url, body });
    return externalHandler(url, init);
  },
  { preconnect: () => {} },
);

const postHook = (url: string, body: string) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });

let seq = 0;
async function setupDesk() {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `deliv-ana${n}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `deliv-beto${n}@desk.test`);
  const w = ws(workspaceId);
  const sectorId = await seedDeskSector(server, workspaceId);
  const created = await call(admin, "POST", `${w}/desk/bridges`, {
    platform: "whatsapp",
    provider: "uazapi",
    label: `Bridge ${n}`,
    baseUrl: "https://uaz.example",
    apiToken: `uaz-tok-${n}`,
    autoReplyEnabled: true,
    allowlist: ["5511999990001"],
    sectorId,
    deskConfig: { debounceMs: 0 },
  });
  expect(created.status).toBe(201);
  const bridgeId = created.body.bridge.id as string;
  const hookUrl = created.body.tokenizedWebhookUrl as string;
  const [bridge] = await server.deps.db
    .select()
    .from(externalBridges)
    .where(eq(externalBridges.id, bridgeId));
  if (!bridge) throw new Error("bridge not found");
  const uaz = (id: string, text: string) =>
    JSON.stringify({
      message: {
        messageid: id,
        chatid: "5511999990001@s.whatsapp.net",
        sender: "5511999990001",
        senderName: "Cliente",
        text,
      },
    });
  return { w, workspaceId, admin, member, bridge, bridgeId, hookUrl, uaz };
}

const msgRow = async (id: string) =>
  (await server.deps.db.select().from(externalMessages).where(eq(externalMessages.id, id)))[0];

const convRow = async (id: string) =>
  (await server.deps.db.select().from(externalConversations).where(eq(externalConversations.id, id)))[0];

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000 });
  externalCalls.length = 0;
  externalHandler = () => Response.json({ ok: true });
});

describe("Desk outbound ownership, Emenda E3, inbound dedupe and manual retry", () => {
  test(
    "pre-launch claim_token and attempt fencing aborts stale worker without launching HTTP",
    async () => {
      const ctx = await setupDesk();
      const convId = newId("ecv");
      await server.deps.db.insert(externalConversations).values({
        id: convId,
        workspaceId: ctx.workspaceId,
        bridgeId: ctx.bridgeId,
        platform: "whatsapp",
        destinationEpoch: ctx.bridge.destinationEpoch,
        externalKey: "chat:5511999990001",
        contactHandle: "5511999990001",
      });
      const msgId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: msgId,
        workspaceId: ctx.workspaceId,
        conversationId: convId,
        bridgeId: ctx.bridgeId,
        destinationEpoch: ctx.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        body: "Ownership fenced",
        deliveryStatus: "pending",
        deliveryPayloadJson: { expectedVersion: ctx.bridge.version, target: "5511999990001" },
      });

      const claimA = await claimPendingDelivery(server.deps.db, msgId, { leaseMs: 60_000 });
      if (!claimA) throw new Error("expected claimA");
      expect(claimA.ownership.attempt).toBe(1);
      expect(claimA.ownership.claimToken).toStartWith("dcl_");

      const blockedB = await claimPendingDelivery(server.deps.db, msgId, { leaseMs: 60_000 });
      expect(blockedB).toBeNull();

      await server.deps.db
        .update(externalMessages)
        .set({ deliveryClaimedAt: sql`now() - interval '120 seconds'` })
        .where(eq(externalMessages.id, msgId));

      let launchedByExpiredA = false;
      const expiredRes = await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimA.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => {
          launchedByExpiredA = true;
          return "ok";
        },
        onSending: () => {},
      });
      expect(expiredRes).toEqual({ kind: "ownership_lost" });
      expect(launchedByExpiredA).toBe(false);

      const claimB = await claimPendingDelivery(server.deps.db, msgId, { leaseMs: 60_000 });
      if (!claimB) throw new Error("expected claimB");
      expect(claimB.ownership.attempt).toBe(2);
      expect(claimB.ownership.claimToken).not.toBe(claimA.ownership.claimToken);

      let launchedByStolenA = false;
      const stolenRes = await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimA.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => {
          launchedByStolenA = true;
          return "ok";
        },
        onSending: () => {},
      });
      expect(stolenRes).toEqual({ kind: "ownership_lost" });
      expect(launchedByStolenA).toBe(false);

      await cleanupAbandonedDelivery(server.deps.db, claimA.ownership, false);
      const afterStaleCleanup = await msgRow(msgId);
      expect(afterStaleCleanup?.deliveryClaimToken).toBe(claimB.ownership.claimToken);
      expect(afterStaleCleanup?.deliveryAttempt).toBe(2);

      let launchedByB = false;
      const resB = await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimB.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => {
          launchedByB = true;
          return "ok";
        },
        onSending: () => {},
      });
      expect(resB).toEqual({ kind: "response", res: "ok" });
      expect(launchedByB).toBe(true);

      const staleRequeue = await requeueRetryableDelivery(
        server.deps.db,
        claimA.ownership,
        "429",
        429,
        new Date().toISOString(),
      );
      expect(staleRequeue).toBe(false);

      const settledB = await settleOutboundDelivery(server.deps.db, claimB.ownership, {
        status: "sent",
        attempts: 1,
        error: null,
        httpStatus: 200,
        launched: true,
        recordedAt: new Date().toISOString(),
      });
      expect(settledB).toEqual({ applied: true, promotedFromAmbiguous: false, status: "sent" });

      const lateFailA = await settleOutboundDelivery(server.deps.db, claimA.ownership, {
        status: "failed",
        attempts: 1,
        error: "stale failure",
        httpStatus: 500,
        launched: true,
        recordedAt: new Date().toISOString(),
      });
      expect(lateFailA).toEqual({ applied: false, promotedFromAmbiguous: false, status: "sent" });
      const finalRow = await msgRow(msgId);
      expect(finalRow?.deliveryStatus).toBe("sent");
      expect(finalRow?.deliveryError).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "Emenda E3 preserves late post-launch gateway acceptance by promoting ambiguous to sent without regressing sent or double-sending",
    async () => {
      const ctx = await setupDesk();
      const { conversationId: cid } = (await (
        await postHook(ctx.hookUrl, ctx.uaz("e3-in-1", "Oi"))
      ).json()) as { conversationId: string };
      await settle(server);

      let started!: () => void;
      let release!: () => void;
      const onStart = new Promise<void>((r) => {
        started = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });

      externalCalls.length = 0;
      externalHandler = async () => {
        started();
        await gate;
        return Response.json({ ok: true });
      };

      const sent = await call(ctx.member, "POST", `${ctx.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Late ack message",
      });
      expect(sent.status).toBe(201);
      const mid = sent.body.message.id as string;
      await onStart;

      const duringSend = await msgRow(mid);
      expect(duringSend?.deliveryStatus).toBe("sending");
      expect(duringSend?.deliveryClaimToken).toStartWith("dcl_");
      expect(duringSend?.deliveryAttempt).toBe(1);

      await server.deps.db
        .update(externalMessages)
        .set({ deliveryClaimedAt: sql`now() - interval '120 seconds'` })
        .where(eq(externalMessages.id, mid));

      const transitioned = await recoverStaleSendingDeliveries(server.deps.db, {
        leaseMs: 1_000,
        limit: 50,
      });
      expect(transitioned.map((r) => r.id)).toContain(mid);

      const whileAmbiguous = await msgRow(mid);
      expect(whileAmbiguous?.deliveryStatus).toBe("ambiguous");
      expect(whileAmbiguous?.deliveryClaimToken).toBeNull();
      expect(whileAmbiguous?.deliveryAttempt).toBe(1);

      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(0);

      release();
      await settle(server);

      const afterLateAck = await msgRow(mid);
      expect(externalCalls).toHaveLength(1);
      expect(afterLateAck?.deliveryStatus).toBe("sent");
      expect(afterLateAck?.deliveryError).toBeNull();
      expect(afterLateAck?.deliveryClaimToken).toBeNull();
      expect(afterLateAck?.deliveryAttemptsJson).toEqual([
        expect.objectContaining({
          attempt: 1,
          outcome: "sent",
          status: 200,
          lateConfirmation: true,
        }),
      ]);

      const lateErrorAfterSent = await settleOutboundDelivery(
        server.deps.db,
        { messageId: mid, claimToken: "dcl_other", attempt: 1 },
        {
          status: "ambiguous",
          attempts: 1,
          error: "late timeout",
          httpStatus: null,
          launched: true,
          recordedAt: new Date().toISOString(),
        },
      );
      expect(lateErrorAfterSent).toEqual({ applied: false, promotedFromAmbiguous: false, status: "sent" });
      expect((await msgRow(mid))?.deliveryStatus).toBe("sent");
    },
    SERVER_TEST_MS,
  );

  test(
    "inbound dedupe updates unreadCount and conversation metadata strictly once and rolls back orphan conversations on cross-key duplicates",
    async () => {
      const ctx = await setupDesk();
      const now1 = new Date("2026-12-29T12:00:00Z");
      const now2 = new Date("2026-12-29T12:01:00Z");

      const first = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as typeof server.deps.db, {
          bridge: ctx.bridge,
          externalMessageId: "dup-ext-1",
          externalKey: "chat:5511999990001",
          contactHandle: "5511999990001",
          contactName: "Maria",
          body: "Primeira mensagem",
          preview: "Primeira mensagem",
          attachments: [],
          meta: { source: `external:uazapi:${ctx.bridgeId}:5511999990001` },
          now: now1,
        }),
      );
      expect(first.kind).toBe("created");
      if (first.kind !== "created") return;
      expect(first.conv.unreadCount).toBe(1);

      await server.deps.db
        .update(externalConversations)
        .set({ status: "resolved", unreadCount: 0, lastMessagePreview: "Resolvida" })
        .where(eq(externalConversations.id, first.conv.id));

      const dupSameConv = await server.deps.db.transaction((tx) =>
        persistInboundConversationMessage(tx as unknown as typeof server.deps.db, {
          bridge: ctx.bridge,
          externalMessageId: "dup-ext-1",
          externalKey: "chat:5511999990001",
          contactHandle: "5511999990001",
          contactName: "Maria",
          body: "Primeira mensagem",
          preview: "Primeira mensagem",
          attachments: [],
          meta: { source: `external:uazapi:${ctx.bridgeId}:5511999990001` },
          now: now2,
        }),
      );
      expect(dupSameConv).toEqual({ kind: "duplicate", cid: first.conv.id, mid: first.msg.id });
      const convAfterDup = await convRow(first.conv.id);
      expect([convAfterDup?.status, convAfterDup?.unreadCount, convAfterDup?.lastMessagePreview]).toEqual([
        "resolved",
        0,
        "Resolvida",
      ]);

      const convsBeforeCrossKey = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.bridgeId, ctx.bridgeId));
      await expect(
        server.deps.db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(externalConversations)
            .values({
              id: newId("ecv"),
              workspaceId: ctx.workspaceId,
              bridgeId: ctx.bridgeId,
              platform: "whatsapp",
              destinationEpoch: ctx.bridge.destinationEpoch,
              externalKey: "chat:5511888880002",
              contactHandle: "5511888880002",
              unreadCount: 0,
              createdAt: now2,
              updatedAt: now2,
            })
            .returning({ id: externalConversations.id });
          if (!inserted) throw new Error("expected inserted conversation");
          const [msg] = await tx
            .insert(externalMessages)
            .values({
              id: newId("ems"),
              workspaceId: ctx.workspaceId,
              conversationId: inserted.id,
              bridgeId: ctx.bridgeId,
              destinationEpoch: ctx.bridge.destinationEpoch,
              direction: "inbound",
              senderType: "contact",
              senderId: "5511888880002",
              body: "Dup across keys",
              externalMessageId: "dup-ext-1",
              deliveryStatus: "received",
              createdAt: now2,
              updatedAt: now2,
            })
            .onConflictDoNothing()
            .returning();
          if (!msg) throw new InboundDuplicateRollbackError();
        }),
      ).rejects.toBeInstanceOf(InboundDuplicateRollbackError);

      const convsAfterCrossKey = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.bridgeId, ctx.bridgeId));
      expect(convsAfterCrossKey).toHaveLength(convsBeforeCrossKey.length);
    },
    SERVER_TEST_MS,
  );

  test(
    "manual retry keeps isAutoReply false, records authorizedByUserId, enforces bridge/member guards and revokes if authorizer leaves",
    async () => {
      const ctx = await setupDesk();
      const { conversationId: cid } = (await (
        await postHook(ctx.hookUrl, ctx.uaz("retry-in-1", "Preciso de ajuda"))
      ).json()) as { conversationId: string };
      await settle(server);

      await call(ctx.member, "PATCH", `${ctx.w}/desk/conversations/${cid}`, {
        autoReplyOverride: "off",
      });

      const failedAutoId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: failedAutoId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: ctx.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        senderName: "Bot",
        body: "Resposta automatica que falhou",
        deliveryStatus: "failed",
        deliveryAttempts: 3,
        deliveryAttempt: 2,
        deliveryError: "HTTP 400",
        deliveryPayloadJson: {
          expectedVersion: ctx.bridge.version,
          target: "5511999990001",
          isAutoReply: true,
        },
      });

      const outsider = await signedIn(server, "Fora", `outsider-${seq}@desk.test`);
      const deniedOutsider = await call(
        outsider,
        "POST",
        `${ctx.w}/desk/conversations/${cid}/messages/${failedAutoId}/retry`,
      );
      expect(deniedOutsider.status).toBe(404);

      const conv = await convRow(cid);
      if (!conv) throw new Error("expected conversation");
      await expect(
        authorizeManualRetry(
          server.deps,
          { ...ctx.member, workspaceId: ctx.workspaceId, userId: "   ", role: "member", handle: "blank" },
          conv,
          failedAutoId,
          () => {},
          async () => ({ target: "5511999990001", isGroup: false }),
        ),
      ).rejects.toMatchObject({ status: 403 });

      await call(ctx.admin, "POST", `${ctx.w}/desk/bridges/${ctx.bridgeId}/pause`);
      const pausedRetry = await call(
        ctx.member,
        "POST",
        `${ctx.w}/desk/conversations/${cid}/messages/${failedAutoId}/retry`,
      );
      expect([pausedRetry.status, pausedRetry.body.error?.code]).toEqual([409, "desk.bridge_paused"]);
      await call(ctx.admin, "POST", `${ctx.w}/desk/bridges/${ctx.bridgeId}/resume`);

      externalCalls.length = 0;
      const retried = await call(
        ctx.member,
        "POST",
        `${ctx.w}/desk/conversations/${cid}/messages/${failedAutoId}/retry`,
      );
      expect(retried.status).toBe(200);
      await settle(server);

      const sentRow = await msgRow(failedAutoId);
      expect(externalCalls).toHaveLength(1);
      expect(sentRow?.deliveryStatus).toBe("sent");
      expect(sentRow?.authorizedByUserId).toBe(ctx.member.user.id);
      expect(sentRow?.deliveryPayloadJson?.isAutoReply).toBe(false);
      expect(sentRow?.deliveryPayloadJson?.authorizedByUserId).toBe(ctx.member.user.id);
      expect(sentRow?.deliveryAttempts).toBe(1);
      expect(sentRow?.deliveryAttempt).toBe(3);

      const revokedId = newId("ems");
      const [latestBridge] = await server.deps.db
        .select()
        .from(externalBridges)
        .where(eq(externalBridges.id, ctx.bridgeId));
      if (!latestBridge) throw new Error("expected latestBridge");
      await server.deps.db.insert(externalMessages).values({
        id: revokedId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: ctx.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Authorizer removed before launch",
        deliveryStatus: "pending",
        deliveryAttempts: 0,
        deliveryAttempt: 1,
        authorizedByUserId: ctx.member.user.id,
        deliveryPayloadJson: {
          expectedVersion: latestBridge.version,
          target: "5511999990001",
          isAutoReply: false,
          authorizedByUserId: ctx.member.user.id,
        },
      });
      await server.deps.db
        .delete(members)
        .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, ctx.member.user.id)));

      externalCalls.length = 0;
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);

      const revokedRow = await msgRow(revokedId);
      expect(externalCalls).toHaveLength(0);
      expect([revokedRow?.deliveryStatus, revokedRow?.deliveryError]).toEqual([
        "revoked",
        "authorizer_revoked",
      ]);
    },
    SERVER_TEST_MS,
  );
});
