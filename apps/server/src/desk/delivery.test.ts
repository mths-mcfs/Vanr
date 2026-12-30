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
  isAuthorizedClosingReply,
  persistInboundConversationMessage,
  recoverStaleSendingDeliveries,
  requeueRetryableDelivery,
  settleOutboundDelivery,
} from "./delivery";

const { domainEvents, externalBridges, externalConversations, externalMessages, members, sectorMembers } =
  schema;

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
  await server.deps.db.insert(sectorMembers).values({ workspaceId, sectorId, userId: member.user.id });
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

      await cleanupAbandonedDelivery(server.deps.db, claimA.ownership, false, 60_000);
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

      const staleRequeue = await requeueRetryableDelivery(server.deps.db, claimA.ownership, {
        leaseMs: 60_000,
        error: "429",
        httpStatus: 429,
        recordedAt: new Date().toISOString(),
      });
      expect(staleRequeue).toBe(false);

      const settledB = await settleOutboundDelivery(server.deps.db, claimB.ownership, {
        status: "sent",
        attempts: 1,
        error: null,
        httpStatus: 200,
        launched: true,
        leaseMs: 60_000,
        recordedAt: new Date().toISOString(),
      });
      expect(settledB).toEqual({ applied: true, promotedFromAmbiguous: false, status: "sent" });

      const lateFailA = await settleOutboundDelivery(server.deps.db, claimA.ownership, {
        status: "failed",
        attempts: 1,
        error: "stale failure",
        httpStatus: 500,
        launched: true,
        leaseMs: 60_000,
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
          leaseMs: 1_000,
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
      const emptyChain = (): unknown =>
        new Proxy(Promise.resolve([]), {
          get(t, p) {
            if (p === "then" || p === "catch" || p === "finally") {
              const fn = Reflect.get(t, p, t);
              return typeof fn === "function" ? fn.bind(t) : fn;
            }
            return () => emptyChain();
          },
        });
      await expect(
        server.deps.db.transaction(async (tx) => {
          let dupChecks = 0;
          const proxyTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === "select") {
                return (...args: unknown[]) => {
                  if (dupChecks === 0) {
                    dupChecks++;
                    return emptyChain();
                  }
                  return (target.select as (...a: unknown[]) => unknown)(...args);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          return persistInboundConversationMessage(proxyTx as unknown as typeof server.deps.db, {
            bridge: ctx.bridge,
            externalMessageId: "dup-ext-1",
            externalKey: "chat:5511888880002",
            contactHandle: "5511888880002",
            contactName: "Outro",
            body: "Dup across keys",
            preview: "Dup across keys",
            attachments: [],
            meta: { source: `external:uazapi:${ctx.bridgeId}:5511888880002` },
            now: now2,
          });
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
    "clock_timestamp lease expiry during slow gate, pre-recovery expired settlement/requeue, and Step B commit drop preserve delivery invariants",
    async () => {
      const ctx = await setupDesk();
      const convId = newId("ecv");
      await server.deps.db.insert(externalConversations).values({
        id: convId,
        workspaceId: ctx.workspaceId,
        bridgeId: ctx.bridgeId,
        platform: "whatsapp",
        destinationEpoch: ctx.bridge.destinationEpoch,
        externalKey: "chat:5511999990099",
        contactHandle: "5511999990099",
      });

      const makePending = async (body: string) => {
        const id = newId("ems");
        await server.deps.db.insert(externalMessages).values({
          id,
          workspaceId: ctx.workspaceId,
          conversationId: convId,
          bridgeId: ctx.bridgeId,
          destinationEpoch: ctx.bridge.destinationEpoch,
          direction: "outbound",
          senderType: "person",
          body,
          deliveryStatus: "pending",
          deliveryPayloadJson: { expectedVersion: ctx.bridge.version, target: "5511999990099" },
        });
        return id;
      };

      const slowAId = await makePending("slow-step-a");
      const claimSlowA = await claimPendingDelivery(server.deps.db, slowAId, { leaseMs: 120 });
      if (!claimSlowA) throw new Error("expected claimSlowA");
      let launchedSlowA = 0;
      const slowARes = await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimSlowA.ownership,
        leaseMs: 120,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => {
          await Bun.sleep(180);
          return { ok: true };
        },
        launch: async () => {
          launchedSlowA++;
          return "ok";
        },
        onSending: () => {},
      });
      expect(slowARes).toEqual({ kind: "ownership_lost" });
      expect(launchedSlowA).toBe(0);
      expect((await msgRow(slowAId))?.deliveryStatus).toBe("pending");

      const slowBId = await makePending("slow-step-b");
      const claimSlowB = await claimPendingDelivery(server.deps.db, slowBId, { leaseMs: 120 });
      if (!claimSlowB) throw new Error("expected claimSlowB");
      let gateCalls = 0;
      let launchedSlowB = 0;
      const slowBRes = await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimSlowB.ownership,
        leaseMs: 120,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => {
          gateCalls++;
          if (gateCalls === 2) await Bun.sleep(180);
          return { ok: true };
        },
        launch: async () => {
          launchedSlowB++;
          return "ok";
        },
        onSending: () => {},
      });
      expect(slowBRes).toEqual({ kind: "ownership_lost" });
      expect(launchedSlowB).toBe(0);

      const expPendingId = await makePending("expired-unlaunched-revoke");
      const claimExpPending = await claimPendingDelivery(server.deps.db, expPendingId, { leaseMs: 100 });
      if (!claimExpPending) throw new Error("expected claimExpPending");
      await server.deps.db
        .update(externalMessages)
        .set({ deliveryClaimedAt: sql`clock_timestamp() - interval '60 seconds'` })
        .where(eq(externalMessages.id, expPendingId));
      const rejectedRevoke = await settleOutboundDelivery(server.deps.db, claimExpPending.ownership, {
        status: "revoked",
        attempts: 0,
        error: "bridge_paused",
        httpStatus: null,
        launched: false,
        leaseMs: 100,
        recordedAt: new Date().toISOString(),
      });
      expect(rejectedRevoke).toEqual({ applied: false, promotedFromAmbiguous: false, status: "pending" });
      expect((await msgRow(expPendingId))?.deliveryStatus).toBe("pending");

      const expSendingId = await makePending("expired-sending-before-recovery");
      const claimExpSending = await claimPendingDelivery(server.deps.db, expSendingId, { leaseMs: 100 });
      if (!claimExpSending) throw new Error("expected claimExpSending");
      await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claimExpSending.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => "ok",
        onSending: () => {},
      });
      await server.deps.db
        .update(externalMessages)
        .set({ deliveryClaimedAt: sql`clock_timestamp() - interval '60 seconds'` })
        .where(eq(externalMessages.id, expSendingId));
      const expiredRequeue = await requeueRetryableDelivery(server.deps.db, claimExpSending.ownership, {
        leaseMs: 100,
        error: "429",
        httpStatus: 429,
        recordedAt: new Date().toISOString(),
      });
      expect(expiredRequeue).toBe(false);
      const expiredAck = await settleOutboundDelivery(server.deps.db, claimExpSending.ownership, {
        status: "sent",
        attempts: 1,
        error: null,
        httpStatus: 200,
        launched: true,
        leaseMs: 100,
        recordedAt: new Date().toISOString(),
      });
      expect(expiredAck).toEqual({ applied: true, promotedFromAmbiguous: false, status: "sent" });
      const expSendingRow = await msgRow(expSendingId);
      expect(expSendingRow?.deliveryStatus).toBe("sent");
      expect(expSendingRow?.deliveryAttemptsJson).toEqual([
        expect.objectContaining({ outcome: "sent", lateConfirmation: true }),
      ]);

      const commitDropId = await makePending("step-b-commit-drop");
      const claimCommitDrop = await claimPendingDelivery(server.deps.db, commitDropId, { leaseMs: 60_000 });
      if (!claimCommitDrop) throw new Error("expected claimCommitDrop");
      let txCount = 0;
      const dropCommitDb = new Proxy(server.deps.db, {
        get(target, prop) {
          if (prop === "transaction") {
            return async (fn: (tx: unknown) => Promise<unknown>) => {
              txCount++;
              const res = await target.transaction(fn as never);
              if (txCount === 2) throw new Error("ECONNRESET");
              return res;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let launchCount = 0;
      const commitDropRes = await fencedDeliveryLaunch({
        db: dropCommitDb,
        ownership: claimCommitDrop.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => {
          launchCount++;
          return "accepted-250";
        },
        onSending: () => {},
      });
      expect(commitDropRes).toEqual({ kind: "response", res: "accepted-250" });
      expect(launchCount).toBe(1);

      await server.deps.db.delete(externalMessages).where(eq(externalMessages.conversationId, convId));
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
          async () => ctx.bridge,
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

  test(
    "closing handoff reply survives a new inbound customer message before outbound send, but revokes on pause or epoch change",
    async () => {
      const ctx = await setupDesk();
      const [bridgeNow] = await server.deps.db
        .select()
        .from(externalBridges)
        .where(eq(externalBridges.id, ctx.bridgeId));
      if (!bridgeNow) throw new Error("expected bridge");

      const firstIn = await postHook(ctx.hookUrl, ctx.uaz("wamid.closing-in-1", "Oi"));
      expect(firstIn.status).toBe(202);
      const { conversationId: cid } = (await firstIn.json()) as { conversationId: string };
      await settle(server);

      const batchKey = `desk-batch:${cid}:b1`;
      const handoffAt = new Date(Date.now() - 60_000);
      await server.deps.db.insert(domainEvents).values({
        id: newId("dev"),
        workspaceId: ctx.workspaceId,
        sectorId: bridgeNow.sectorId,
        type: "desk.handoff_requested",
        subjectKind: "desk_conversation",
        subjectId: cid,
        source: `desk:${ctx.bridgeId}`,
        dedupeKey: `${batchKey}:handoff`,
        untrusted: true,
        payload: { bridgeId: ctx.bridgeId, conversationId: cid, batchKey },
      });

      const closingMsgId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: closingMsgId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: bridgeNow.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Encaminhei para um atendente.",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: bridgeNow.version,
          expectedAutomationGeneration: 1,
          target: "5511999990001",
          isAutoReply: true,
          isClosingReply: true,
          closingBatchKey: batchKey,
        },
        runId: batchKey,
        createdAt: handoffAt,
        updatedAt: handoffAt,
      });
      await server.deps.db
        .update(externalConversations)
        .set({ status: "pending", autoReplyOverride: "off", updatedAt: handoffAt })
        .where(eq(externalConversations.id, cid));

      const secondIn = await postHook(ctx.hookUrl, ctx.uaz("wamid.closing-in-2", "Tem alguem ai?"));
      expect(secondIn.status).toBe(200);
      const [convAfterInbound] = await server.deps.db
        .select()
        .from(externalConversations)
        .where(eq(externalConversations.id, cid));
      const closingRowBefore = await msgRow(closingMsgId);
      if (!convAfterInbound || !closingRowBefore) throw new Error("expected conv and closing message");
      expect(convAfterInbound.updatedAt.getTime()).toBeGreaterThan(closingRowBefore.createdAt.getTime());
      expect(
        await isAuthorizedClosingReply(server.deps.db, closingRowBefore, bridgeNow, convAfterInbound),
      ).toBe(true);

      externalCalls.length = 0;
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);
      const sentClosing = await msgRow(closingMsgId);
      expect(externalCalls).toHaveLength(1);
      expect([sentClosing?.deliveryStatus, sentClosing?.deliveryError]).toEqual(["sent", null]);

      const unflaggedId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: unflaggedId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: bridgeNow.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Not a closing reply",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: bridgeNow.version,
          target: "5511999990001",
          isAutoReply: true,
        },
        runId: batchKey,
        createdAt: handoffAt,
        updatedAt: handoffAt,
      });
      const unflaggedRow = await msgRow(unflaggedId);
      if (!unflaggedRow) throw new Error("expected unflagged row");
      expect(await isAuthorizedClosingReply(server.deps.db, unflaggedRow, bridgeNow, convAfterInbound)).toBe(
        false,
      );

      const pausedClosingId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: pausedClosingId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: bridgeNow.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Paused bridge closing reply",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: bridgeNow.version,
          expectedAutomationGeneration: 1,
          target: "5511999990001",
          isAutoReply: true,
          isClosingReply: true,
          closingBatchKey: batchKey,
        },
        runId: batchKey,
        createdAt: handoffAt,
        updatedAt: handoffAt,
      });
      await server.deps.db
        .update(externalBridges)
        .set({ enabled: false })
        .where(eq(externalBridges.id, ctx.bridgeId));
      externalCalls.length = 0;
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const revokedPaused = await msgRow(pausedClosingId);
      expect(externalCalls).toHaveLength(0);
      expect([revokedPaused?.deliveryStatus, revokedPaused?.deliveryError]).toEqual([
        "revoked",
        "bridge_paused",
      ]);

      await server.deps.db
        .update(externalBridges)
        .set({ enabled: true, autoReplyEnabled: false })
        .where(eq(externalBridges.id, ctx.bridgeId));
      const [disabledAutoBridge] = await server.deps.db
        .select()
        .from(externalBridges)
        .where(eq(externalBridges.id, ctx.bridgeId));
      if (!disabledAutoBridge) throw new Error("expected bridge");

      const overrideBatchKey = `desk-batch:${cid}:b2`;
      await server.deps.db.insert(domainEvents).values({
        id: newId("dev"),
        workspaceId: ctx.workspaceId,
        sectorId: disabledAutoBridge.sectorId,
        type: "desk.handoff_requested",
        subjectKind: "desk_conversation",
        subjectId: cid,
        source: `desk:${ctx.bridgeId}`,
        dedupeKey: `${overrideBatchKey}:handoff`,
        untrusted: true,
        payload: { bridgeId: ctx.bridgeId, conversationId: cid, batchKey: overrideBatchKey },
      });
      await server.deps.db
        .update(externalConversations)
        .set({ status: "open", autoReplyOverride: "on", updatedAt: handoffAt })
        .where(eq(externalConversations.id, cid));
      const overrideClosingId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: overrideClosingId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: disabledAutoBridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Fechamento com override on.",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: disabledAutoBridge.version,
          expectedAutomationGeneration: 1,
          target: "5511999990001",
          isAutoReply: true,
          isClosingReply: true,
          closingBatchKey: overrideBatchKey,
        },
        runId: overrideBatchKey,
        createdAt: handoffAt,
        updatedAt: handoffAt,
      });
      await server.deps.db
        .update(externalConversations)
        .set({ status: "pending", autoReplyOverride: "off", updatedAt: handoffAt })
        .where(eq(externalConversations.id, cid));
      const thirdIn = await postHook(ctx.hookUrl, ctx.uaz("wamid.closing-in-3", "Mais uma duvida"));
      expect(thirdIn.status).toBe(200);
      const overrideConv = await convRow(cid);
      const overrideMsg = await msgRow(overrideClosingId);
      if (!overrideConv || !overrideMsg) throw new Error("expected override conv and msg");
      expect(overrideConv.updatedAt.getTime()).toBeGreaterThan(overrideMsg.createdAt.getTime());
      expect(
        await isAuthorizedClosingReply(server.deps.db, overrideMsg, disabledAutoBridge, overrideConv),
      ).toBe(true);
      externalCalls.length = 0;
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);
      const sentOverride = await msgRow(overrideClosingId);
      expect(externalCalls).toHaveLength(1);
      expect([sentOverride?.deliveryStatus, sentOverride?.deliveryError]).toEqual(["sent", null]);

      const epochClosingId = newId("ems");
      await server.deps.db.insert(externalMessages).values({
        id: epochClosingId,
        workspaceId: ctx.workspaceId,
        conversationId: cid,
        bridgeId: ctx.bridgeId,
        destinationEpoch: disabledAutoBridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Epoch changed closing reply",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: disabledAutoBridge.version,
          expectedAutomationGeneration: 1,
          target: "5511999990001",
          isAutoReply: true,
          isClosingReply: true,
          closingBatchKey: overrideBatchKey,
        },
        runId: overrideBatchKey,
        createdAt: handoffAt,
        updatedAt: handoffAt,
      });
      const epochClosingRow = await msgRow(epochClosingId);
      if (!epochClosingRow) throw new Error("expected epoch closing row");
      expect(
        await isAuthorizedClosingReply(server.deps.db, epochClosingRow, disabledAutoBridge, {
          ...overrideConv,
          destinationEpoch: disabledAutoBridge.destinationEpoch + 1,
        }),
      ).toBe(false);
      await server.deps.db
        .update(externalBridges)
        .set({ destinationEpoch: disabledAutoBridge.destinationEpoch + 1 })
        .where(eq(externalBridges.id, ctx.bridgeId));
      externalCalls.length = 0;
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const revokedEpoch = await msgRow(epochClosingId);
      expect(externalCalls).toHaveLength(0);
      expect([revokedEpoch?.deliveryStatus, revokedEpoch?.deliveryError]).toEqual([
        "revoked",
        "bridge_config_changed",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "cleanupAbandonedDelivery returns true only when transitioning owned sending row to ambiguous",
    async () => {
      const ctx = await setupDesk();
      const convId = newId("ecv");
      await server.deps.db.insert(externalConversations).values({
        id: convId,
        workspaceId: ctx.workspaceId,
        bridgeId: ctx.bridgeId,
        platform: "whatsapp",
        destinationEpoch: ctx.bridge.destinationEpoch,
        externalKey: "chat:5511999990077",
        contactHandle: "5511999990077",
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
        body: "Cleanup return value",
        deliveryStatus: "pending",
        deliveryPayloadJson: { expectedVersion: ctx.bridge.version, target: "5511999990077" },
      });
      const claim = await claimPendingDelivery(server.deps.db, msgId, { leaseMs: 60_000 });
      if (!claim) throw new Error("expected claim");
      expect(await cleanupAbandonedDelivery(server.deps.db, claim.ownership, false, 60_000)).toBe(false);
      expect((await msgRow(msgId))?.deliveryClaimToken).toBeNull();

      const claim2 = await claimPendingDelivery(server.deps.db, msgId, { leaseMs: 60_000 });
      if (!claim2) throw new Error("expected claim2");
      await fencedDeliveryLaunch({
        db: server.deps.db,
        ownership: claim2.ownership,
        leaseMs: 60_000,
        prevAttempts: 0,
        alreadySending: false,
        signal: new AbortController().signal,
        abortReason: () => "aborted",
        checkGate: async () => ({ ok: true }),
        launch: async () => "ok",
        onSending: () => {},
      });
      expect(await cleanupAbandonedDelivery(server.deps.db, claim2.ownership, true, 60_000)).toBe(true);
      expect((await msgRow(msgId))?.deliveryStatus).toBe("ambiguous");
      expect(await cleanupAbandonedDelivery(server.deps.db, claim2.ownership, true, 60_000)).toBe(false);
    },
    SERVER_TEST_MS,
  );
});
