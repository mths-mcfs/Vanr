import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { configureDeskLimitsForTest, recoverPendingDeskDeliveries } from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { parseWhatsAppPayload } from "../integrations/desk-media";
import type { RunningServer } from "../server";
import {
  finalizePendingAdmissionInTx,
  persistAndAdmitInboundMessage,
  recoverPendingAdmissions,
} from "./admission";
import { pruneExpiredPendingStatusEvents, reconcilePendingStatusEvents } from "./channel-events";
import { authorizeManualRetry, settleOutboundDelivery } from "./delivery";
import {
  applyConversationPauseInTx,
  configureDeskEscalationForTest,
  sweepDeskPauseLifecycle,
} from "./escalation";
import { configureFromMeReconcileWindowForTest, sweepPendingFromMeReconciliations } from "./from-me";

let server: RunningServer;
let model: ScriptedDesk;
let externalHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
  Response.json({ ok: true, messageid: "uaz-reg-default" });

const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return externalHandler(url, init);
  },
  { preconnect: () => {} },
);

const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

let seq = 0;
async function setupWorld() {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `reg-ana${n}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `reg-beto${n}@desk.test`);
  const w = ws(workspaceId);
  const sectorId = await seedDeskSector(server, workspaceId);
  await server.deps.db
    .insert(schema.sectorMembers)
    .values({ workspaceId, sectorId, userId: member.user.id, role: "lead" });

  const mkBridge = async (patch: Record<string, unknown> = {}) => {
    const res = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "whatsapp",
      provider: "uazapi",
      label: `Reg ${n}`,
      baseUrl: "https://gw.example",
      apiToken: `tok-reg-${n}-secret-1234`,
      autoReplyEnabled: true,
      audienceMode: "open",
      sectorId,
      deskConfig: { debounceMs: 0 },
      ...patch,
    });
    expect(res.status).toBe(201);
    return res.body as {
      bridge: T.DeskBridge;
      webhookSecret: string;
      tokenizedWebhookUrl: string | null;
    };
  };

  const convRow = async (cid: string) =>
    (
      await server.deps.db
        .select()
        .from(schema.externalConversations)
        .where(eq(schema.externalConversations.id, cid))
    )[0];

  const msgRow = async (mid: string) =>
    (
      await server.deps.db.select().from(schema.externalMessages).where(eq(schema.externalMessages.id, mid))
    )[0];

  const msgsOf = async (cid: string) =>
    server.deps.db
      .select()
      .from(schema.externalMessages)
      .where(eq(schema.externalMessages.conversationId, cid))
      .orderBy(asc(schema.externalMessages.createdAt), asc(schema.externalMessages.id));

  const notificationsOf = async (cid: string, kind?: string) =>
    server.deps.db
      .select()
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.workspaceId, workspaceId),
          kind ? eq(schema.notifications.kind, kind) : undefined,
          sql`${schema.notifications.source}->>'conversationId' = ${cid}`,
        ),
      );

  return { workspaceId, admin, member, w, sectorId, mkBridge, convRow, msgRow, msgsOf, notificationsOf };
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

beforeEach(() => {
  configureDeskLimitsForTest();
  configureDeskEscalationForTest();
  configureFromMeReconcileWindowForTest();
  externalHandler = () => Response.json({ ok: true, messageid: "uaz-reg-default" });
  model.requests.length = 0;
});

afterAll(async () => {
  configureDeskLimitsForTest();
  configureDeskEscalationForTest();
  configureFromMeReconcileWindowForTest();
  resetDeskRuntimeForTest(server.deps);
  await server?.stop();
}, SERVER_TEST_MS);

describe("R1 blocker regressions (B1–B10 + non-blockers)", () => {
  test("B8 & B10: UAZAPI reply_to fallbacks are all reachable and fromMe is never conflated with wasSentByApi", () => {
    const p1 = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "m1",
        chatid: "5511999990001@s.whatsapp.net",
        sender: "5511999990001",
        text: "via quotedMsg",
        quotedMsg: { id: "ref-quoted-msg" },
      },
    });
    expect(p1.kind).toBe("messages");
    if (p1.kind === "messages") expect(p1.events[0]?.replyToExternalMessageId).toBe("ref-quoted-msg");

    const p2 = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "m2",
        chatid: "5511999990001@s.whatsapp.net",
        sender: "5511999990001",
        text: "via contextInfo",
        contextInfo: { stanzaId: "ref-ctx-stanza" },
      },
    });
    expect(p2.kind).toBe("messages");
    if (p2.kind === "messages") expect(p2.events[0]?.replyToExternalMessageId).toBe("ref-ctx-stanza");

    const p3 = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "m3",
        chatid: "5511999990001@s.whatsapp.net",
        sender: "5511999990001",
        text: "via content.contextInfo",
        content: { text: "via content.contextInfo", contextInfo: { stanzaId: "ref-content-ctx" } },
      },
    });
    expect(p3.kind).toBe("messages");
    if (p3.kind === "messages") expect(p3.events[0]?.replyToExternalMessageId).toBe("ref-content-ctx");

    const conflictUaz = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-conflict-1",
        chatid: "5511999990001@s.whatsapp.net",
        sender: "5511999990001",
        fromMe: false,
        wasSentByApi: true,
        text: "conflicting flags",
      },
    });
    expect(conflictUaz.kind).toBe("messages");
    if (conflictUaz.kind === "messages") {
      expect(conflictUaz.events[0]?.fromMe).toBe(false);
      expect(conflictUaz.events[0]?.wasSentByApi).toBe(true);
    }

    const conflictZapi = parseWhatsAppPayload("zapi", {
      type: "ReceivedCallback",
      messageId: "zapi-conflict-1",
      phone: "5511999990001",
      fromMe: false,
      fromApi: true,
      text: { message: "conflicting zapi" },
    });
    expect(conflictZapi.kind).toBe("messages");
    if (conflictZapi.kind === "messages") {
      expect(conflictZapi.events[0]?.fromMe).toBe(false);
      expect(conflictZapi.events[0]?.wasSentByApi).toBe(true);
    }
  });

  test(
    "B1: pre-settlement failed status webhook is buffered and reconciled atomically on HTTP settlement with notification",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B1 Pre-Settlement" });
      const hook = b.tokenizedWebhookUrl as string;

      let releaseSend!: (res: Response) => void;
      let heldOnce = false;
      const sendStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          if (heldOnce) return Response.json({ messageid: "wamid-r2-extra" });
          heldOnce = true;
          resolve();
          return new Promise<Response>((res) => {
            releaseSend = res;
          });
        };
      });

      const phone = "5511911110001";
      const inbound = await postJson(hook, {
        message: {
          messageid: "b1-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Resposta B1]]",
        },
      });
      const { conversationId: cid } = (await inbound.json()) as { conversationId: string };
      await sendStarted;

      const earlyFail = await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "wamid-b1-early", status: "failed", error: "131047: window closed" },
      });
      expect(earlyFail.status).toBe(200);

      const buffered = await server.deps.db
        .select()
        .from(schema.deskPendingStatusEvents)
        .where(eq(schema.deskPendingStatusEvents.providerMessageId, "wamid-b1-early"));
      expect(buffered.length).toBe(1);

      releaseSend(Response.json({ messageid: "wamid-b1-early" }));
      await settle(server);

      const out = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
      expect(out?.providerMessageId).toBe("wamid-b1-early");
      expect(out?.deliveryStatus).toBe("failed");
      expect(out?.deliveryError).toContain("131047");

      const notifs = await t.notificationsOf(cid, "desk_delivery_failed");
      expect(notifs.length).toBe(1);

      const remainingBuffered = await server.deps.db
        .select()
        .from(schema.deskPendingStatusEvents)
        .where(eq(schema.deskPendingStatusEvents.providerMessageId, "wamid-b1-early"));
      expect(remainingBuffered.length).toBe(0);

      await server.deps.db.insert(schema.deskPendingStatusEvents).values({
        id: newId("dps"),
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        providerMessageId: "expired-status-id",
        status: "delivered",
        expiresAt: new Date(Date.now() - 10_000),
      });
      expect(await pruneExpiredPendingStatusEvents(server.deps.db)).toBeGreaterThanOrEqual(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "B2: manual retry scopes providerMessageId per attempt and ignores stale-attempt callbacks",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B2 Retry Scope" });
      const hook = b.tokenizedWebhookUrl as string;

      let sendCount = 0;
      externalHandler = () => {
        sendCount++;
        return Response.json({ messageid: sendCount === 1 ? "wamid-att-A" : "wamid-att-B" });
      };

      const phone = "5511911110002";
      const rIn = await postJson(hook, {
        message: {
          messageid: "b2-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Tentativa A]]",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await settle(server);
      const outA = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
      expect(outA?.providerMessageId).toBe("wamid-att-A");
      const mid = outA?.id as string;

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "wamid-att-A", status: "failed", error: "provider_rejected_A" },
      });
      expect((await t.msgRow(mid))?.deliveryStatus).toBe("failed");

      const retryRes = await call(
        t.admin,
        "POST",
        `${t.w}/desk/conversations/${cid}/messages/${mid}/retry`,
        {},
      );
      expect(retryRes.status).toBe(200);
      await settle(server);

      const outB = await t.msgRow(mid);
      expect(outB?.providerMessageId).toBe("wamid-att-B");
      expect(outB?.deliveryStatus).toBe("sent");

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "wamid-att-A", status: "failed", error: "late_replay_A" },
      });
      expect((await t.msgRow(mid))?.deliveryStatus).toBe("sent");

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "wamid-att-B", status: "read" },
      });
      expect((await t.msgRow(mid))?.deliveryStatus).toBe("read");
    },
    SERVER_TEST_MS,
  );

  test(
    "B3: multipart outbound tracks every part for aggregate status, failure notification, echo, and reply_to",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B3 Multipart" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511911110003";
      const rIn = await postJson(hook, {
        message: {
          messageid: "b3-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "Oi multipart",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await settle(server);

      let partNo = 0;
      externalHandler = () => {
        partNo++;
        return Response.json({ messageid: `mp-part-${partNo}` });
      };
      const sendRes = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Segue texto + audio",
        attachments: [{ kind: "audio", url: "https://files.example/voice.ogg", name: "voice.ogg" }],
      });
      expect(sendRes.status).toBe(201);
      await settle(server);

      const multiMsg = (await t.msgsOf(cid)).find((m) => m.body === "Segue texto + audio");
      expect(multiMsg?.providerMessageId).toBe("mp-part-1");
      const mid = multiMsg?.id as string;

      const parts = await server.deps.db
        .select()
        .from(schema.deskDeliveryParts)
        .where(eq(schema.deskDeliveryParts.messageId, mid));
      expect(parts.map((p) => p.providerMessageId).sort()).toEqual(["mp-part-1", "mp-part-2"]);

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "mp-part-1", status: "delivered" },
      });
      expect((await t.msgRow(mid))?.deliveryStatus).toBe("sent");

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "mp-part-2", status: "delivered" },
      });
      expect((await t.msgRow(mid))?.deliveryStatus).toBe("delivered");

      await call(t.admin, "PATCH", `${t.w}/desk/conversations/${cid}`, {
        autoReplyOverride: "inherit",
      });

      const echoPart2 = await postJson(hook, {
        message: {
          messageid: "mp-part-2",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: false,
          text: "",
        },
      });
      expect(echoPart2.status).toBe(200);
      expect((await t.convRow(cid))?.pauseReason).toBeNull();
      expect((await t.convRow(cid))?.autoReplyOverride).toBe("inherit");

      const quotePart2 = await postJson(hook, {
        message: {
          messageid: "b3-quote-part2",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "Citando a parte 2",
          quoted: { messageid: "mp-part-2" },
        },
      });
      expect(quotePart2.status).toBe(202);
      const quoteRow = (await t.msgsOf(cid)).find((m) => m.externalMessageId === "b3-quote-part2");
      expect(quoteRow?.replyToMessageId).toBe(mid);

      partNo = 0;
      externalHandler = () => {
        partNo++;
        return Response.json({ messageid: `mp2-part-${partNo}` });
      };
      const sendRes2 = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Segundo envio multipart",
        attachments: [{ kind: "audio", url: "https://files.example/voice2.ogg", name: "voice2.ogg" }],
      });
      expect(sendRes2.status).toBe(201);
      await settle(server);
      const multi2 = (await t.msgsOf(cid)).find((m) => m.body === "Segundo envio multipart");
      const mid2 = multi2?.id as string;

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "mp2-part-2", status: "failed", error: "audio_codec_rejected" },
      });
      expect((await t.msgRow(mid2))?.deliveryStatus).toBe("failed");
      expect((await t.msgRow(mid2))?.deliveryError).toContain("audio_codec_rejected");
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBeGreaterThanOrEqual(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "B4: body-only API event during in-flight sending never steals providerMessageId or ownership",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B4 InFlight Body" });
      const hook = b.tokenizedWebhookUrl as string;

      let releaseSend!: (res: Response) => void;
      let heldOnce = false;
      const sendStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          if (heldOnce) return Response.json({ messageid: "wamid-r2-extra" });
          heldOnce = true;
          resolve();
          return new Promise<Response>((res) => {
            releaseSend = res;
          });
        };
      });

      const phone = "5511911110004";
      const rIn = await postJson(hook, {
        message: {
          messageid: "b4-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Texto identico em voo]]",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await sendStarted;

      await postJson(hook, {
        message: {
          messageid: "external-api-wrong-id",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: true,
          text: "Texto identico em voo",
        },
      });

      const midFlight = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
      expect(midFlight?.providerMessageId).toBeNull();
      expect(midFlight?.deliveryStatus).toBe("sending");

      releaseSend(Response.json({ messageid: "actual-authoritative-id" }));
      await settle(server);

      const settled = (await t.msgsOf(cid)).find(
        (m) => m.direction === "outbound" && m.senderType === "agent",
      );
      expect(settled?.providerMessageId).toBe("actual-authoritative-id");
      expect(settled?.deliveryStatus).toBe("sent");
    },
    SERVER_TEST_MS,
  );

  test(
    "B5: deferred open-media admission persisted during pause never resurrects or lazy-resumes after TTL expiry",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({
        label: "B5 Deferred Media",
        deskConfig: { debounceMs: 0, humanReplyPauseTtlMinutes: 1 },
      });
      const [bridgeRow] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, b.bridge.id));
      expect(bridgeRow).toBeDefined();

      const convId = newId("ecv");
      const now = new Date();
      const [conv] = await server.deps.db
        .insert(schema.externalConversations)
        .values({
          id: convId,
          workspaceId: t.workspaceId,
          bridgeId: b.bridge.id,
          platform: "whatsapp",
          destinationEpoch: b.bridge.destinationEpoch,
          externalKey: "chat:5511911110005",
          contactHandle: "5511911110005",
          unreadCount: 0,
          inboundSeq: 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      expect(conv).toBeDefined();

      await server.deps.db.transaction(async (tx) => {
        await applyConversationPauseInTx(tx as unknown as Db, {
          workspaceId: t.workspaceId,
          conversation: conv as NonNullable<typeof conv>,
          reason: "human_reply",
          ttlMs: 30,
        });
      });

      const phase1 = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: bridgeRow as NonNullable<typeof bridgeRow>,
          externalMessageId: "b5-media-while-paused",
          externalKey: "chat:5511911110005",
          contactHandle: "5511911110005",
          contactName: "Cliente B5",
          body: "",
          preview: "[image]",
          attachments: [{ kind: "image", name: "photo.jpg" }],
          meta: { source: "external:uazapi:b5" },
          target: "5511911110005",
          isGroup: false,
          deferOpenRateLimit: true,
          now: new Date(Date.now() - 20_000),
        }),
      );
      expect(phase1.kind).toBe("needs_rate_limit");
      if (phase1.kind !== "needs_rate_limit") return;
      expect(phase1.autoReplyEligibleAtReceipt).toBe(false);

      const phase1Rec = await server.deps.db.transaction((tx) =>
        persistAndAdmitInboundMessage(tx as unknown as Db, server.deps, {
          bridge: bridgeRow as NonNullable<typeof bridgeRow>,
          externalMessageId: "b5-media-recover",
          externalKey: "chat:5511911110005",
          contactHandle: "5511911110005",
          contactName: "Cliente B5",
          body: "",
          preview: "[image]",
          attachments: [{ kind: "image", name: "photo2.jpg" }],
          meta: { source: "external:uazapi:b5" },
          target: "5511911110005",
          isGroup: false,
          deferOpenRateLimit: true,
          now: new Date(Date.now() - 20_000),
        }),
      );
      expect(phase1Rec.kind).toBe("needs_rate_limit");

      await Bun.sleep(60);

      const finalized = await server.deps.db.transaction(async (tx) => {
        const [liveConv] = await tx
          .select()
          .from(schema.externalConversations)
          .where(eq(schema.externalConversations.id, convId))
          .for("no key update");
        return finalizePendingAdmissionInTx(tx as unknown as Db, server.deps, {
          bridge: phase1.bridge,
          conv: liveConv as NonNullable<typeof liveConv>,
          msg: phase1.msg,
          target: phase1.target,
          isGroup: false,
          expectedAutomationGeneration: phase1.expectedAutomationGeneration,
          autoReplyEligibleAtReceipt: phase1.autoReplyEligibleAtReceipt,
          claimToken: phase1.claimToken,
          rateVerdict: { ok: true, count: 1 },
          now: new Date(),
        });
      });
      expect(finalized?.admissionStatus).toBe("manual");
      expect(finalized?.mediaAllowed).toBe(true);
      expect(finalized?.turn).toBeNull();
      expect((await t.convRow(convId))?.pauseReason).toBe("human_reply");
      expect((await t.convRow(convId))?.autoReplyOverride).toBe("off");

      if (phase1Rec.kind === "needs_rate_limit") {
        await server.deps.db
          .update(schema.externalMessages)
          .set({ createdAt: new Date(Date.now() - 20_000), deliveryClaimedAt: new Date(Date.now() - 20_000) })
          .where(eq(schema.externalMessages.id, phase1Rec.msg.id));
        expect(await recoverPendingAdmissions(server.deps)).toBeGreaterThanOrEqual(1);
        expect((await t.msgRow(phase1Rec.msg.id))?.admissionStatus).toBe("manual");
        expect((await t.convRow(convId))?.pauseReason).toBe("human_reply");
      }

      const turns = await server.deps.db
        .select()
        .from(schema.deskTurns)
        .where(eq(schema.deskTurns.conversationId, convId));
      expect(turns.length).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "B6: persisted automatic deliveries enforce expectedAutomationGeneration and defer during Class 3 holds",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B6 Delivery Fence" });

      const sentPayloads: string[] = [];
      externalHandler = (_url, init) => {
        sentPayloads.push(String(init?.body ?? ""));
        return Response.json({ messageid: `b6-sent-${sentPayloads.length}` });
      };

      const convId = newId("ecv");
      const now = new Date();
      await server.deps.db.insert(schema.externalConversations).values({
        id: convId,
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        platform: "whatsapp",
        destinationEpoch: b.bridge.destinationEpoch,
        externalKey: "chat:5511911110006",
        contactHandle: "5511911110006",
        automationGeneration: 2,
        unreadCount: 0,
        inboundSeq: 1,
        createdAt: now,
        updatedAt: now,
      });

      const staleMsgId = newId("ems");
      await server.deps.db.insert(schema.externalMessages).values({
        id: staleMsgId,
        workspaceId: t.workspaceId,
        conversationId: convId,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Resposta obsoleta gen 1",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: b.bridge.version,
          target: "5511911110006",
          isGroup: false,
          isAutoReply: true,
          expectedAutomationGeneration: 1,
        },
        createdAt: now,
        updatedAt: now,
      });

      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const staleAfter = await t.msgRow(staleMsgId);
      expect(staleAfter?.deliveryStatus).toBe("revoked");
      expect(staleAfter?.deliveryError).toBe("automation_generation_stale");
      expect(sentPayloads.length).toBe(0);

      const heldMsgId = newId("ems");
      await server.deps.db.insert(schema.externalMessages).values({
        id: heldMsgId,
        workspaceId: t.workspaceId,
        conversationId: convId,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Resposta segurada por Class 3",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: b.bridge.version,
          target: "5511911110006",
          isGroup: false,
          isAutoReply: true,
          expectedAutomationGeneration: 2,
        },
        createdAt: now,
        updatedAt: now,
      });
      await server.deps.db.insert(schema.deskFromMeReconciliations).values({
        id: newId("dfr"),
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        conversationId: convId,
        destinationEpoch: b.bridge.destinationEpoch,
        externalMessageId: "b6-pending-fromme",
        body: "Humano digitando no celular",
        wasSentByApi: false,
        status: "pending",
        reconcileAfter: new Date(Date.now() + 60_000),
      });

      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      expect((await t.msgRow(heldMsgId))?.deliveryStatus).toBe("pending");
      expect(sentPayloads.length).toBe(0);

      await sweepPendingFromMeReconciliations(server.deps, { forceExpired: true });
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      expect((await t.msgRow(heldMsgId))?.deliveryStatus).toBe("revoked");
      expect(sentPayloads.length).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "B7: TTL sweep at limit=1 does not starve later unanswered conversations",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B7 No Starvation" });

      const past = new Date(Date.now() - 60_000);
      const olderExpiry = new Date(Date.now() - 30_000);
      const newerExpiry = new Date(Date.now() - 10_000);

      const convIdle = newId("ecv");
      const convPending = newId("ecv");
      await server.deps.db.insert(schema.externalConversations).values([
        {
          id: convIdle,
          workspaceId: t.workspaceId,
          bridgeId: b.bridge.id,
          platform: "whatsapp",
          destinationEpoch: b.bridge.destinationEpoch,
          externalKey: "chat:5511911110007",
          contactHandle: "5511911110007",
          autoReplyOverride: "off",
          pauseReason: "human_reply",
          pausedAt: past,
          pauseExpiresAt: olderExpiry,
          createdAt: past,
          updatedAt: past,
        },
        {
          id: convPending,
          workspaceId: t.workspaceId,
          bridgeId: b.bridge.id,
          platform: "whatsapp",
          destinationEpoch: b.bridge.destinationEpoch,
          externalKey: "chat:5511911110008",
          contactHandle: "5511911110008",
          autoReplyOverride: "off",
          pauseReason: "human_reply",
          pausedAt: past,
          pauseExpiresAt: newerExpiry,
          createdAt: past,
          updatedAt: past,
        },
      ]);

      await server.deps.db.insert(schema.externalMessages).values({
        id: newId("ems"),
        workspaceId: t.workspaceId,
        conversationId: convPending,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "inbound",
        senderType: "contact",
        senderId: "5511911110008",
        body: "Ainda estou aguardando",
        externalMessageId: "b7-unanswered-1",
        deliveryStatus: "received",
        createdAt: new Date(past.getTime() + 5_000),
        updatedAt: new Date(past.getTime() + 5_000),
      });

      const sweep = await sweepDeskPauseLifecycle(server.deps, { limit: 1 });
      expect(sweep.ttlPendingNotified).toBe(1);
      expect((await t.convRow(convPending))?.pauseSlaNotifiedAt).not.toBeNull();
      expect((await t.notificationsOf(convPending, "desk_handoff")).length).toBe(1);
      expect((await t.notificationsOf(convIdle, "desk_handoff")).length).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "B9: quoting a rate_limited inbound or internal_note never exposes its body in the model prompt",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B9 Quote Isolation" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511911110009";
      const r1 = await postJson(hook, {
        message: {
          messageid: "b9-init",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Ola inicial]]",
        },
      });
      const { conversationId: cid } = (await r1.json()) as { conversationId: string };
      await settle(server);

      const now = new Date();
      await server.deps.db.insert(schema.externalMessages).values([
        {
          id: newId("ems"),
          workspaceId: t.workspaceId,
          conversationId: cid,
          bridgeId: b.bridge.id,
          destinationEpoch: b.bridge.destinationEpoch,
          direction: "inbound",
          senderType: "contact",
          senderId: phone,
          body: "SEG_RATE_LIMITED_SECRET_99",
          externalMessageId: "b9-denied-ext",
          admissionStatus: "rate_limited",
          deliveryStatus: "received",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: newId("ems"),
          workspaceId: t.workspaceId,
          conversationId: cid,
          bridgeId: b.bridge.id,
          destinationEpoch: b.bridge.destinationEpoch,
          direction: "internal_note",
          senderType: "person",
          body: "SEG_INTERNAL_NOTE_SECRET_99",
          externalMessageId: "b9-note-ext",
          deliveryStatus: "internal",
          createdAt: now,
          updatedAt: now,
        },
      ]);

      model.requests.length = 0;
      await postJson(hook, {
        message: {
          messageid: "b9-quote-denied",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Resposta limpa 1]]",
          quotedMsg: { id: "b9-denied-ext" },
        },
      });
      await settle(server);
      const prompt1 = JSON.stringify(model.requests.at(-1)?.messages ?? []);
      expect(prompt1).not.toContain("SEG_RATE_LIMITED_SECRET_99");

      model.requests.length = 0;
      await postJson(hook, {
        message: {
          messageid: "b9-quote-note",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Resposta limpa 2]]",
          contextInfo: { stanzaId: "b9-note-ext" },
        },
      });
      await settle(server);
      const prompt2 = JSON.stringify(model.requests.at(-1)?.messages ?? []);
      expect(prompt2).not.toContain("SEG_INTERNAL_NOTE_SECRET_99");
    },
    SERVER_TEST_MS,
  );

  test(
    "B10 + non-blockers: conflicting API event never pauses, group inbound keeps participant identity, and stale-epoch reconciliations expire",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "B10 + Group + Epoch" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511911110010";
      const r1 = await postJson(hook, {
        message: {
          messageid: "b10-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Oi B10]]",
        },
      });
      const { conversationId: cid } = (await r1.json()) as { conversationId: string };
      await settle(server);

      const conflictRes = await postJson(hook, {
        message: {
          messageid: "b10-conflict-api",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          fromMe: false,
          wasSentByApi: true,
          text: "Evento contraditorio",
        },
      });
      expect(conflictRes.status).toBe(200);
      await sweepPendingFromMeReconciliations(server.deps, { forceExpired: true });

      const convAfter = await t.convRow(cid);
      expect(convAfter?.autoReplyOverride).toBe("inherit");
      expect(convAfter?.pauseReason).toBeNull();
      expect((await t.msgsOf(cid)).some((m) => m.externalMessageId === "b10-conflict-api")).toBe(false);

      const groupRes = await postJson(hook, {
        message: {
          messageid: "grp-in-1",
          chatid: "120363000999@g.us",
          sender: "5511988887777@s.whatsapp.net",
          senderName: "Carlos",
          isGroup: true,
          text: "Mensagem no grupo",
        },
      });
      expect(groupRes.status).toBe(200);
      const { conversationId: grpCid } = (await groupRes.json()) as { conversationId: string };
      const grpConv = await t.convRow(grpCid);
      const grpMsg = (await t.msgsOf(grpCid))[0];
      expect(grpConv?.externalKey).toBe("group:120363000999@g.us");
      expect(grpMsg?.senderId).toBe("5511988887777");
      expect(grpMsg?.untrustedMetaJson?.source).toContain("5511988887777");

      const staleRecId = newId("dfr");
      await server.deps.db.insert(schema.deskFromMeReconciliations).values({
        id: staleRecId,
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        conversationId: cid,
        destinationEpoch: b.bridge.destinationEpoch,
        externalMessageId: "stale-epoch-fromme",
        body: "Em epoch antigo",
        wasSentByApi: false,
        status: "pending",
        reconcileAfter: new Date(Date.now() - 10_000),
      });
      await server.deps.db
        .update(schema.externalBridges)
        .set({ destinationEpoch: b.bridge.destinationEpoch + 1 })
        .where(eq(schema.externalBridges.id, b.bridge.id));

      await sweepPendingFromMeReconciliations(server.deps, { forceExpired: true });
      const [recRow] = await server.deps.db
        .select()
        .from(schema.deskFromMeReconciliations)
        .where(eq(schema.deskFromMeReconciliations.id, staleRecId));
      expect(recRow?.status).toBe("expired");
    },
    SERVER_TEST_MS,
  );
});

describe("R2 blocker regressions", () => {
  test(
    "R2-B1 & R2-B2: pending status reconciliation sweep catches stranded failures and echo ID recovery drains buffered failures",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "R2 B1+B2" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone1 = "5511922220001";
      externalHandler = () => Response.json({ messageid: "wamid-r2-stranded" });
      const r1 = await postJson(hook, {
        message: {
          messageid: "r2-b1-in",
          chatid: `${phone1}@s.whatsapp.net`,
          sender: phone1,
          text: "[[reply:Resposta stranded]]",
        },
      });
      const { conversationId: cid1 } = (await r1.json()) as { conversationId: string };
      await settle(server);
      const out1 = (await t.msgsOf(cid1)).find((m) => m.direction === "outbound");
      expect(out1?.deliveryStatus).toBe("sent");

      await server.deps.db.insert(schema.deskPendingStatusEvents).values({
        id: newId("dps"),
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        providerMessageId: "wamid-r2-stranded",
        status: "failed",
        error: "late_stranded_failure",
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(await reconcilePendingStatusEvents(server.deps)).toBe(1);
      expect((await t.msgRow(out1?.id as string))?.deliveryStatus).toBe("failed");
      expect((await t.notificationsOf(cid1, "desk_delivery_failed")).length).toBe(1);

      let releaseSend!: (res: Response) => void;
      let heldOnce = false;
      const sendStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          if (heldOnce) return Response.json({ messageid: "wamid-r2-extra" });
          heldOnce = true;
          resolve();
          return new Promise<Response>((res) => {
            releaseSend = res;
          });
        };
      });
      const phone2 = "5511922220002";
      const r2 = await postJson(hook, {
        message: {
          messageid: "r2-b2-in",
          chatid: `${phone2}@s.whatsapp.net`,
          sender: phone2,
          text: "[[reply:Texto recuperado por eco]]",
        },
      });
      const { conversationId: cid2 } = (await r2.json()) as { conversationId: string };
      await sendStarted;

      await postJson(hook, {
        message: {
          messageid: "wamid-r2-echo-fail",
          chatid: `${phone2}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: true,
          text: "Texto recuperado por eco",
        },
      });
      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "wamid-r2-echo-fail", status: "failed", error: "echo_buffered_fail" },
      });

      releaseSend(Response.json({ ok: true }));
      await settle(server);

      const out2 = (await t.msgsOf(cid2)).find((m) => m.direction === "outbound");
      expect(out2?.providerMessageId).toBe("wamid-r2-echo-fail");
      expect(out2?.deliveryStatus).toBe("failed");
      expect(out2?.deliveryError).toContain("echo_buffered_fail");
      expect((await t.notificationsOf(cid2, "desk_delivery_failed")).length).toBe(1);
      const leftover = await server.deps.db
        .select()
        .from(schema.deskPendingStatusEvents)
        .where(eq(schema.deskPendingStatusEvents.providerMessageId, "wamid-r2-echo-fail"));
      expect(leftover.length).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2-B3 & R2-B4: stale multipart callback never cancels an authorized retry and partial multipart failure never becomes read",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "R2 B3+B4" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511922220003";
      const rIn = await postJson(hook, {
        message: {
          messageid: "r2-b3-in",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "Oi R2 multipart",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await settle(server);

      let partNo = 0;
      externalHandler = () => {
        partNo++;
        return Response.json({ messageid: `r2-retry-p${partNo}` });
      };
      const sendRes = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Multipart para retry",
        attachments: [{ kind: "audio", url: "https://files.example/r2.ogg", name: "r2.ogg" }],
      });
      expect(sendRes.status).toBe(201);
      await settle(server);
      const msg1 = (await t.msgsOf(cid)).find((m) => m.body === "Multipart para retry");
      const mid1 = msg1?.id as string;

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r2-retry-p2", status: "failed", error: "part2_failed" },
      });
      expect((await t.msgRow(mid1))?.deliveryStatus).toBe("failed");

      const convObj = await t.convRow(cid);
      const [bridgeRow] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, b.bridge.id));
      await authorizeManualRetry(
        server.deps,
        {
          workspaceId: t.workspaceId,
          userId: t.admin.user.id,
          role: "admin",
          handle: "ana",
        },
        convObj as NonNullable<typeof convObj>,
        mid1,
        async () => bridgeRow as NonNullable<typeof bridgeRow>,
        async () => ({ target: phone, isGroup: false }),
      );
      expect((await t.msgRow(mid1))?.deliveryStatus).toBe("pending");

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r2-retry-p1", status: "delivered" },
      });
      expect((await t.msgRow(mid1))?.deliveryStatus).toBe("pending");

      let retryPartNo = 0;
      externalHandler = () => {
        retryPartNo++;
        return Response.json({ messageid: `r2-retry-b-p${retryPartNo}` });
      };
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);
      expect((await t.msgRow(mid1))?.deliveryStatus).toBe("sent");
      expect((await t.msgRow(mid1))?.providerMessageId).toBe("r2-retry-b-p1");

      let partialStep = 0;
      externalHandler = () => {
        partialStep++;
        if (partialStep === 1) return Response.json({ messageid: "r2-partial-p1" });
        return new Response("upstream error", { status: 500 });
      };
      const sendPartial = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Multipart parcial",
        attachments: [{ kind: "audio", url: "https://files.example/partial.ogg", name: "partial.ogg" }],
      });
      expect(sendPartial.status).toBe(201);
      await settle(server);
      const partialMsg = (await t.msgsOf(cid)).find((m) => m.body === "Multipart parcial");
      const partialId = partialMsg?.id as string;
      expect(partialMsg?.deliveryStatus).toBe("ambiguous");

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r2-partial-p1", status: "read" },
      });
      expect((await t.msgRow(partialId))?.deliveryStatus).toBe("ambiguous");
    },
    SERVER_TEST_MS,
  );

  test(
    "R2-E1 & R2-B6: expired Class 3 window never promotes a live in-flight echo and unfenced legacy auto-replies fail closed",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "R2 E1+B6" });
      const hook = b.tokenizedWebhookUrl as string;

      configureFromMeReconcileWindowForTest(15, 60_000);
      let releaseSend!: (res: Response) => void;
      let heldOnce = false;
      const sendStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          if (heldOnce) return Response.json({ messageid: "wamid-r2-extra" });
          heldOnce = true;
          resolve();
          return new Promise<Response>((res) => {
            releaseSend = res;
          });
        };
      });

      const phone = "5511922220004";
      const rIn = await postJson(hook, {
        message: {
          messageid: "r2-e1-in",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Eco lento em voo]]",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await sendStarted;

      await postJson(hook, {
        message: {
          messageid: "wamid-r2-slow-echo",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: false,
          text: "Eco lento em voo",
        },
      });

      await Bun.sleep(40);
      const earlySweep = await sweepPendingFromMeReconciliations(server.deps, { forceExpired: true });
      expect(earlySweep.promotedHuman).toBe(0);
      expect((await t.convRow(cid))?.pauseReason).toBeNull();

      releaseSend(Response.json({ messageid: "wamid-r2-slow-echo" }));
      await settle(server);

      expect((await t.convRow(cid))?.pauseReason).toBeNull();
      expect((await t.convRow(cid))?.autoReplyOverride).toBe("inherit");
      const outMsgs = (await t.msgsOf(cid)).filter((m) => m.direction === "outbound");
      expect(outMsgs.map((m) => m.senderType)).toEqual(["agent"]);

      const legacyId = newId("ems");
      const now = new Date();
      await server.deps.db.insert(schema.externalMessages).values({
        id: legacyId,
        workspaceId: t.workspaceId,
        conversationId: cid,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "agent",
        body: "Pre-upgrade sem expectedAutomationGeneration",
        deliveryStatus: "pending",
        deliveryPayloadJson: {
          expectedVersion: b.bridge.version,
          target: phone,
          isGroup: false,
          isAutoReply: true,
        },
        createdAt: now,
        updatedAt: now,
      });
      await recoverPendingDeskDeliveries(server.deps, { forceExpired: true });
      await settle(server);
      const legacyAfter = await t.msgRow(legacyId);
      expect(legacyAfter?.deliveryStatus).toBe("revoked");
      expect(legacyAfter?.deliveryError).toBe("automation_generation_stale");
    },
    SERVER_TEST_MS,
  );

  test(
    "R2-E2: lazy resume preserves TTL pending notification before clearing and never clears for blocked senders",
    async () => {
      const t = await setupWorld();
      const blockedPhone = "5511922228888";
      const okPhone = "5511922220005";
      const b = await t.mkBridge({
        label: "R2 E2",
        blocklist: [blockedPhone],
        deskConfig: { debounceMs: 0, humanReplyPauseTtlMinutes: 1 },
      });
      const hook = b.tokenizedWebhookUrl as string;

      const blockedConvId = newId("ecv");
      const past = new Date(Date.now() - 60_000);
      await server.deps.db.insert(schema.externalConversations).values({
        id: blockedConvId,
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        platform: "whatsapp",
        destinationEpoch: b.bridge.destinationEpoch,
        externalKey: `chat:${blockedPhone}`,
        contactHandle: blockedPhone,
        autoReplyOverride: "off",
        pauseReason: "human_reply",
        pausedAt: past,
        pauseExpiresAt: new Date(Date.now() - 5_000),
        createdAt: past,
        updatedAt: past,
      });

      await postJson(hook, {
        message: {
          messageid: "r2-blocked-after-ttl",
          chatid: `${blockedPhone}@s.whatsapp.net`,
          sender: blockedPhone,
          text: "Mensagem bloqueada",
        },
      });
      await settle(server);
      expect((await t.convRow(blockedConvId))?.pauseReason).toBe("human_reply");
      expect((await t.convRow(blockedConvId))?.autoReplyOverride).toBe("off");

      const okConvId = newId("ecv");
      await server.deps.db.insert(schema.externalConversations).values({
        id: okConvId,
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        platform: "whatsapp",
        destinationEpoch: b.bridge.destinationEpoch,
        externalKey: `chat:${okPhone}`,
        contactHandle: okPhone,
        autoReplyOverride: "off",
        pauseReason: "human_reply",
        pausedAt: past,
        pauseExpiresAt: new Date(Date.now() - 5_000),
        createdAt: past,
        updatedAt: past,
      });
      await server.deps.db.insert(schema.externalMessages).values({
        id: newId("ems"),
        workspaceId: t.workspaceId,
        conversationId: okConvId,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "inbound",
        senderType: "contact",
        senderId: okPhone,
        body: "Fiquei sem resposta durante a pausa",
        externalMessageId: "r2-unanswered-during-pause",
        deliveryStatus: "received",
        createdAt: new Date(past.getTime() + 10_000),
        updatedAt: new Date(past.getTime() + 10_000),
      });

      const freshRes = await postJson(hook, {
        message: {
          messageid: "r2-fresh-after-ttl",
          chatid: `${okPhone}@s.whatsapp.net`,
          sender: okPhone,
          text: "[[reply:Voltando a atender]]",
        },
      });
      expect(freshRes.status).toBe(202);
      await settle(server);

      expect((await t.convRow(okConvId))?.pauseReason).toBeNull();
      expect((await t.convRow(okConvId))?.autoReplyOverride).toBe("inherit");
      const notifs = await t.notificationsOf(okConvId, "desk_handoff");
      expect(notifs.length).toBe(1);
    },
    SERVER_TEST_MS,
  );
});

describe("R3 blocker regressions", () => {
  test(
    "R3-B1 & R3-B2: incomplete multipart stays ambiguous across echo reconciliation and expired-lease settlement",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "R3 B1+B2" });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511933330001";
      const rIn = await postJson(hook, {
        message: {
          messageid: "r3-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "Oi R3",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await settle(server);

      let step = 0;
      externalHandler = () => {
        step++;
        if (step === 1) return Response.json({ messageid: "r3-echo-p1" });
        return new Response("audio failed", { status: 500 });
      };
      const send1 = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Parcial eco conhecido",
        attachments: [{ kind: "audio", url: "https://files.example/r3a.ogg", name: "r3a.ogg" }],
      });
      expect(send1.status).toBe(201);
      await settle(server);
      const msg1 = (await t.msgsOf(cid)).find((m) => m.body === "Parcial eco conhecido");
      expect(msg1?.deliveryStatus).toBe("ambiguous");

      await postJson(hook, {
        message: {
          messageid: "r3-echo-p1",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: true,
          text: "Parcial eco conhecido",
        },
      });
      expect((await t.msgRow(msg1?.id as string))?.deliveryStatus).toBe("ambiguous");

      let step2 = 0;
      externalHandler = () => {
        step2++;
        if (step2 === 1) return Response.json({ ok: true });
        return new Response("audio failed 2", { status: 500 });
      };
      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r3-recov-p1", status: "read" },
      });
      const send2 = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Parcial eco recuperado",
        attachments: [{ kind: "audio", url: "https://files.example/r3b.ogg", name: "r3b.ogg" }],
      });
      expect(send2.status).toBe(201);
      await settle(server);
      const msg2 = (await t.msgsOf(cid)).find((m) => m.body === "Parcial eco recuperado");
      expect(msg2?.deliveryStatus).toBe("ambiguous");

      await postJson(hook, {
        message: {
          messageid: "r3-recov-p1",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: true,
          text: "Parcial eco recuperado",
        },
      });
      await sweepPendingFromMeReconciliations(server.deps, { forceExpired: true });
      expect((await t.msgRow(msg2?.id as string))?.deliveryStatus).toBe("ambiguous");

      const expId = newId("ems");
      const now = new Date();
      await server.deps.db.insert(schema.externalMessages).values({
        id: expId,
        workspaceId: t.workspaceId,
        conversationId: cid,
        bridgeId: b.bridge.id,
        destinationEpoch: b.bridge.destinationEpoch,
        direction: "outbound",
        senderType: "person",
        body: "Parcial lease expirado",
        deliveryStatus: "sending",
        deliveryAttempt: 1,
        deliveryClaimToken: "dcl_expired",
        deliveryClaimedAt: new Date(Date.now() - 120_000),
        createdAt: now,
        updatedAt: now,
      });
      await settleOutboundDelivery(
        server.deps.db,
        { messageId: expId, claimToken: "dcl_expired", attempt: 1 },
        {
          status: "ambiguous",
          attempts: 1,
          error: "HTTP 500",
          httpStatus: 500,
          launched: true,
          leaseMs: 60_000,
          recordedAt: now.toISOString(),
          providerMessageId: "r3-expired-p1",
          providerMessageIds: ["r3-expired-p1"],
          expectedPartCount: 2,
        },
      );
      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r3-expired-p1", status: "read" },
      });
      expect((await t.msgRow(expId))?.deliveryStatus).toBe("sending");
    },
    SERVER_TEST_MS,
  );

  test(
    "R3-B3: expired human_reply pause never makes inbound eligible when bridge autoReplyEnabled is false",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({
        label: "R3 B3 AutoReply Off",
        autoReplyEnabled: false,
        deskConfig: { debounceMs: 5_000, humanReplyPauseTtlMinutes: 1 },
      });
      const hook = b.tokenizedWebhookUrl as string;

      const phone = "5511933330002";
      const convId = newId("ecv");
      const past = new Date(Date.now() - 60_000);
      await server.deps.db.insert(schema.externalConversations).values({
        id: convId,
        workspaceId: t.workspaceId,
        bridgeId: b.bridge.id,
        platform: "whatsapp",
        destinationEpoch: b.bridge.destinationEpoch,
        externalKey: `chat:${phone}`,
        contactHandle: phone,
        autoReplyOverride: "off",
        pauseReason: "human_reply",
        pausedAt: past,
        pauseExpiresAt: new Date(Date.now() - 5_000),
        createdAt: past,
        updatedAt: past,
      });

      const rIn = await postJson(hook, {
        message: {
          messageid: "r3-b3-in",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Nao deveria responder]]",
        },
      });
      expect(rIn.status).toBe(200);
      await settle(server);

      const inMsg = (await t.msgsOf(convId)).find((m) => m.externalMessageId === "r3-b3-in");
      expect(inMsg?.admissionStatus).toBe("manual");
      const turns = await server.deps.db
        .select()
        .from(schema.deskTurns)
        .where(eq(schema.deskTurns.conversationId, convId));
      expect(turns.length).toBe(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "R4-B1: expired-lease partial multipart settlement reconciling a buffered failure clears claim and emits exactly one alert across settlement, sweep, and replay",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ label: "R4 B1 Expired Lease Alert" });
      const hook = b.tokenizedWebhookUrl as string;

      configureDeskLimitsForTest({ outboundClaimLeaseMs: 40 });
      const phone = "5511933330003";
      const rIn = await postJson(hook, {
        message: {
          messageid: "r4-in-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "Oi R4",
        },
      });
      const { conversationId: cid } = (await rIn.json()) as { conversationId: string };
      await settle(server);

      let releasePart2!: (res: Response) => void;
      const part2Started = new Promise<void>((resolve) => {
        let partNo = 0;
        externalHandler = () => {
          partNo++;
          if (partNo === 1) return Response.json({ messageid: "r4-exp-p1" });
          resolve();
          return new Promise<Response>((res) => {
            releasePart2 = res;
          });
        };
      });

      const sendRes = await call(t.admin, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Multipart lease expirado com falha",
        attachments: [{ kind: "audio", url: "https://files.example/r4.ogg", name: "r4.ogg" }],
      });
      expect(sendRes.status).toBe(201);
      await part2Started;

      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r4-exp-p1", status: "failed", error: "buffered_p1_fail" },
      });
      await Bun.sleep(70);

      releasePart2(new Response("part 2 error", { status: 500 }));
      await settle(server);

      const msg = (await t.msgsOf(cid)).find((m) => m.body === "Multipart lease expirado com falha");
      expect(msg?.deliveryStatus).toBe("failed");
      expect(msg?.deliveryError).toContain("buffered_p1_fail");
      expect(msg?.deliveryClaimToken).toBeNull();
      expect(msg?.deliveryClaimedAt).toBeNull();
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBe(1);

      await reconcilePendingStatusEvents(server.deps);
      await postJson(hook, {
        EventType: "messages_update",
        message: { messageid: "r4-exp-p1", status: "failed", error: "buffered_p1_fail" },
      });
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBe(1);
    },
    SERVER_TEST_MS,
  );
});
