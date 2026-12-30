import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type * as T from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "../../test/desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "../../test/harness";
import { call, ws } from "../../test/route-calls";
import { memberOf, seedWorkspace } from "../../test/seed";
import { configureDeskLimitsForTest } from "../integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../integrations/desk-compiler";
import { parseWhatsAppPayload } from "../integrations/desk-media";
import type { RunningServer } from "../server";
import {
  canTransitionChannelDeliveryStatus,
  extractProviderMessageId,
  matchesAutoGreetingPattern,
} from "./channel-events";
import { configureDeskEscalationForTest } from "./escalation";
import { configureFromMeReconcileWindowForTest, sweepPendingFromMeReconciliations } from "./from-me";
import { claimNextDeskTurn } from "./turns";

let server: RunningServer;
let model: ScriptedDesk;
let externalHandler: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
  Response.json({ ok: true, messageid: "uaz-default-id" });

const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return externalHandler(url, init);
  },
  { preconnect: () => {} },
);

const signMeta = (sec: string, body: string) =>
  `sha256=${createHmac("sha256", sec).update(Buffer.from(body, "utf8")).digest("hex")}`;

const postRaw = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  postRaw(url, JSON.stringify(body), headers);

let seq = 0;
async function setupWorld() {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `ch-ana${n}@desk.test`);
  const { workspaceId } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `ch-beto${n}@desk.test`);
  const w = ws(workspaceId);
  const sectorId = await seedDeskSector(server, workspaceId);
  await server.deps.db
    .insert(schema.sectorMembers)
    .values({ workspaceId, sectorId, userId: member.user.id, role: "lead" });

  const mkBridge = async (patch: Record<string, unknown>) => {
    const res = await call(admin, "POST", `${w}/desk/bridges`, {
      platform: "whatsapp",
      provider: "uazapi",
      label: `Ch ${n}`,
      baseUrl: "https://gw.example",
      apiToken: `tok-ch-${n}-secret-1234`,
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
  externalHandler = () => Response.json({ ok: true, messageid: "uaz-default-id" });
  model.requests.length = 0;
});

afterAll(async () => {
  configureDeskLimitsForTest();
  configureDeskEscalationForTest();
  configureFromMeReconcileWindowForTest();
  resetDeskRuntimeForTest(server.deps);
  await server?.stop();
}, SERVER_TEST_MS);

describe("channel events parsers and status transitions", () => {
  test("extracts providerMessageId across all gateway response formats", () => {
    expect(
      extractProviderMessageId(
        "whatsapp_cloud",
        JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: "wamid.cloud.1" }] }),
      ),
    ).toBe("wamid.cloud.1");
    expect(extractProviderMessageId("uazapi", JSON.stringify({ messageid: "uaz-1" }))).toBe("uaz-1");
    expect(extractProviderMessageId("uazapi", JSON.stringify({ data: { key: { id: "uaz-key-2" } } }))).toBe(
      "uaz-key-2",
    );
    expect(extractProviderMessageId("zapi", JSON.stringify({ zaapId: "z-1", messageId: "3EB0ZAPI" }))).toBe(
      "3EB0ZAPI",
    );
    expect(extractProviderMessageId("instagram_meta", JSON.stringify({ message_id: "ig.mid.1" }))).toBe(
      "ig.mid.1",
    );
    expect(extractProviderMessageId("messenger_meta", JSON.stringify({ message_id: "fb.mid.1" }))).toBe(
      "fb.mid.1",
    );
    expect(
      extractProviderMessageId("plugin_adapter", JSON.stringify({ data: { providerMessageId: "plg-99" } })),
    ).toBe("plg-99");
  });

  test("enforces E3 non-regression delivery status state machine", () => {
    expect(canTransitionChannelDeliveryStatus("sent", "delivered")).toBe(true);
    expect(canTransitionChannelDeliveryStatus("delivered", "read")).toBe(true);
    expect(canTransitionChannelDeliveryStatus("ambiguous", "sent")).toBe(true);
    expect(canTransitionChannelDeliveryStatus("ambiguous", "delivered")).toBe(true);
    expect(canTransitionChannelDeliveryStatus("sent", "failed")).toBe(true);
    expect(canTransitionChannelDeliveryStatus("ambiguous", "failed")).toBe(true);

    expect(canTransitionChannelDeliveryStatus("read", "delivered")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("read", "sent")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("read", "failed")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("delivered", "sent")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("delivered", "failed")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("failed", "failed")).toBe(false);
    expect(canTransitionChannelDeliveryStatus("revoked", "sent")).toBe(false);
  });

  test("parses reply_to references and separates fromMe from wasSentByApi across providers", () => {
    const cloud = parseWhatsAppPayload("whatsapp_cloud", {
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: "pn-1" },
                messages: [
                  {
                    id: "wamid.reply",
                    from: "5511999990000",
                    type: "text",
                    text: { body: "Sobre isso" },
                    context: { id: "wamid.orig" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(cloud).toMatchObject({
      kind: "messages",
      events: [{ externalMessageId: "wamid.reply", replyToExternalMessageId: "wamid.orig" }],
    });

    const uazQuoted = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-r1",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        text: "Sim",
        quoted: { stanzaId: "uaz-orig-1" },
      },
    });
    expect(uazQuoted).toMatchObject({
      kind: "messages",
      events: [{ externalMessageId: "uaz-r1", replyToExternalMessageId: "uaz-orig-1" }],
    });

    const uazFromMe = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-fm-1",
        chatid: "5511999990000@s.whatsapp.net",
        fromMe: true,
        wasSentByApi: false,
        text: "Celular",
      },
    });
    expect(uazFromMe).toMatchObject({
      kind: "messages",
      events: [{ externalMessageId: "uaz-fm-1", fromMe: true }],
    });
    if (uazFromMe.kind === "messages") {
      expect(uazFromMe.events[0]?.wasSentByApi).toBeUndefined();
    }

    const zapiRef = parseWhatsAppPayload("zapi", {
      type: "ReceivedCallback",
      messageId: "z-r1",
      phone: "5511999990000",
      text: { message: "Respondendo" },
      referenceMessageId: "z-orig-1",
      fromMe: true,
      fromApi: true,
    });
    expect(zapiRef).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "z-r1",
          replyToExternalMessageId: "z-orig-1",
          fromMe: true,
          wasSentByApi: true,
        },
      ],
    });

    expect(
      matchesAutoGreetingPattern("Olá! No momento estamos fora do expediente.", ["fora do expediente"]),
    ).toBe(true);
    expect(matchesAutoGreetingPattern("Posso te ajudar agora?", ["fora do expediente"])).toBe(false);
  });
});

describe("Pillar 1: delivery truth, providerMessageId and status webhooks", () => {
  test(
    "whatsapp_cloud captures providerMessageId, advances sent -> delivered -> read, blocks regression, and alerts once on async failed",
    async () => {
      const t = await setupWorld();
      const whSec = "whsec-cloud-truth-123456";
      const created = await t.mkBridge({
        provider: "whatsapp_cloud",
        baseUrl: "https://graph.example/v21.0",
        accountRef: "pn-truth-1",
        webhookSecret: whSec,
        verifyToken: "whver-cloud-truth-123456",
      });
      const hook = `${server.url}/api/v1/webhooks/bridges/${created.bridge.id}`;

      externalHandler = () =>
        Response.json({
          messaging_product: "whatsapp",
          messages: [{ id: "wamid.out.ok" }],
        });

      const inBody = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: "pn-truth-1" },
                  contacts: [{ wa_id: "5511988880001", profile: { name: "Maria" } }],
                  messages: [
                    {
                      id: "wamid.in.1",
                      from: "5511988880001",
                      type: "text",
                      text: { body: "[[reply:Oi Maria!]]" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const inRes = await postRaw(hook, inBody, { "x-hub-signature-256": signMeta(whSec, inBody) });
      expect(inRes.status).toBe(202);
      const { conversationId: cid } = (await inRes.json()) as { conversationId: string };
      await settle(server);

      const outbound = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
      expect(outbound?.deliveryStatus).toBe("sent");
      expect(outbound?.providerMessageId).toBe("wamid.out.ok");
      const outId = outbound?.id as string;

      const sendStatus = async (
        id: string,
        status: string,
        extra?: Record<string, unknown>,
        phoneId = "pn-truth-1",
      ) => {
        const body = JSON.stringify({
          object: "whatsapp_business_account",
          entry: [
            {
              changes: [
                {
                  value: {
                    metadata: { phone_number_id: phoneId },
                    statuses: [{ id, status, recipient_id: "5511988880001", ...extra }],
                  },
                },
              ],
            },
          ],
        });
        return postRaw(hook, body, { "x-hub-signature-256": signMeta(whSec, body) });
      };

      expect((await sendStatus("wamid.out.ok", "delivered", undefined, "pn-wrong")).status).toBe(403);
      expect((await sendStatus("wamid.out.ok", "delivered")).status).toBe(200);
      expect((await t.msgRow(outId))?.deliveryStatus).toBe("delivered");

      expect((await sendStatus("wamid.out.ok", "read")).status).toBe(200);
      expect((await t.msgRow(outId))?.deliveryStatus).toBe("read");

      await sendStatus("wamid.out.ok", "delivered");
      await sendStatus("wamid.out.ok", "sent");
      await sendStatus("wamid.out.ok", "failed", { errors: [{ code: 131047, title: "Late failure" }] });
      expect((await t.msgRow(outId))?.deliveryStatus).toBe("read");
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBe(0);

      externalHandler = () =>
        Response.json({
          messaging_product: "whatsapp",
          messages: [{ id: "wamid.out.fail" }],
        });
      const m2 = await call(t.member, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Segunda msg que vai falhar assincronamente",
      });
      expect(m2.status).toBe(201);
      await settle(server);
      const outId2 = m2.body.message.id as string;
      expect((await t.msgRow(outId2))?.providerMessageId).toBe("wamid.out.fail");
      expect((await t.msgRow(outId2))?.deliveryStatus).toBe("sent");

      const f1 = await sendStatus("wamid.out.fail", "failed", {
        errors: [{ code: 131026, title: "Message undeliverable" }],
      });
      expect(f1.status).toBe(200);
      const failedRow = await t.msgRow(outId2);
      expect(failedRow?.deliveryStatus).toBe("failed");
      expect(failedRow?.deliveryError).toContain("131026");
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBe(1);

      await sendStatus("wamid.out.fail", "failed", {
        errors: [{ code: 131026, title: "Message undeliverable" }],
      });
      expect((await t.notificationsOf(cid, "desk_delivery_failed")).length).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "uazapi ack and zapi MessageStatusCallback reconcile ambiguous and sent deliveries scoped by bridge",
    async () => {
      const t = await setupWorld();
      const uaz = await t.mkBridge({ provider: "uazapi", label: "UAZ Status" });
      const zapi = await t.mkBridge({
        provider: "zapi",
        label: "ZAPI Status",
        accountRef: "inst-zapi-1",
      });

      externalHandler = () => Response.json({ messageid: "uaz-msg-77" });
      const uIn = await postJson(uaz.tokenizedWebhookUrl as string, {
        message: {
          messageid: "uaz-in-77",
          chatid: "5511988880010@s.whatsapp.net",
          sender: "5511988880010",
          text: "[[reply:Resposta UAZ]]",
        },
      });
      const { conversationId: uCid } = (await uIn.json()) as { conversationId: string };
      await settle(server);
      const uOut = (await t.msgsOf(uCid)).find((m) => m.direction === "outbound");
      expect(uOut?.providerMessageId).toBe("uaz-msg-77");
      await server.deps.db
        .update(schema.externalMessages)
        .set({ deliveryStatus: "ambiguous", deliveryError: "timeout" })
        .where(eq(schema.externalMessages.id, uOut?.id as string));

      await postJson(uaz.tokenizedWebhookUrl as string, {
        event: "messages_update",
        data: { messageid: "uaz-msg-77", ack: 3 },
      });
      expect((await t.msgRow(uOut?.id as string))?.deliveryStatus).toBe("delivered");
      expect((await t.msgRow(uOut?.id as string))?.deliveryError).toBeNull();

      externalHandler = () => Response.json({ zaapId: "zp-1", messageId: "zapi-msg-88" });
      const zIn = await postJson(zapi.tokenizedWebhookUrl as string, {
        type: "ReceivedCallback",
        instanceId: "inst-zapi-1",
        messageId: "zapi-in-88",
        phone: "5511988880011",
        text: { message: "[[reply:Resposta ZAPI]]" },
      });
      const { conversationId: zCid } = (await zIn.json()) as { conversationId: string };
      await settle(server);
      const zOut = (await t.msgsOf(zCid)).find((m) => m.direction === "outbound");
      expect(zOut?.providerMessageId).toBe("zapi-msg-88");

      const wrongInst = await postJson(zapi.tokenizedWebhookUrl as string, {
        type: "MessageStatusCallback",
        instanceId: "inst-wrong",
        status: "READ",
        ids: ["zapi-msg-88"],
      });
      expect(wrongInst.status).toBe(403);

      const zRead = await postJson(zapi.tokenizedWebhookUrl as string, {
        type: "MessageStatusCallback",
        instanceId: "inst-zapi-1",
        status: "READ",
        ids: ["zapi-msg-88"],
      });
      expect(zRead.status).toBe(200);
      expect((await t.msgRow(zOut?.id as string))?.deliveryStatus).toBe("read");
    },
    SERVER_TEST_MS,
  );

  test(
    "captures providerMessageId on instagram_meta and messenger_meta outbound deliveries",
    async () => {
      const t = await setupWorld();
      for (const [platform, provider, obj, mid] of [
        ["instagram", "instagram_meta", "instagram", "ig-out-mid-1"],
        ["facebook", "messenger_meta", "page", "fb-out-mid-1"],
      ] as const) {
        const whSec = `whsec-${provider}-123456`;
        const created = await t.mkBridge({
          platform,
          provider,
          label: `${provider} Truth`,
          baseUrl: "https://graph.example/v21.0",
          accountRef: `acct-${provider}`,
          webhookSecret: whSec,
          verifyToken: `whver-${provider}-123456`,
        });
        const hook = `${server.url}/api/v1/webhooks/bridges/${created.bridge.id}`;
        externalHandler = () => Response.json({ recipient_id: "u-meta-1", message_id: mid });
        const body = JSON.stringify({
          object: obj,
          entry: [
            {
              id: `acct-${provider}`,
              messaging: [
                {
                  sender: { id: "u-meta-1" },
                  recipient: { id: `acct-${provider}` },
                  message: { mid: `in-${provider}-1`, text: "[[reply:Meta reply]]" },
                },
              ],
            },
          ],
        });
        const res = await postRaw(hook, body, { "x-hub-signature-256": signMeta(whSec, body) });
        expect(res.status).toBe(202);
        const { conversationId: cid } = (await res.json()) as { conversationId: string };
        await settle(server);
        const out = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
        expect(out?.deliveryStatus).toBe("sent");
        expect(out?.providerMessageId).toBe(mid);
      }
    },
    SERVER_TEST_MS,
  );
});

describe("Pillar 3: Emenda E1 fromMe 3-class classification and auto-greeting filter", () => {
  test(
    "classifies Class 1 echo (reconciles without pausing), Class 2 human reply (persists + cancels turn + pauses), and filters WhatsApp Business auto-greetings",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({
        provider: "uazapi",
        label: "FromMe E1",
        deskConfig: {
          debounceMs: 0,
          autoGreetingPatterns: ["agradecemos seu contato", "fora do horario"],
        },
      });
      const hook = b.tokenizedWebhookUrl as string;
      const phone = "5511966660001";

      externalHandler = () => Response.json({ messageid: "uaz-bot-100" });
      const r1 = await postJson(hook, {
        message: {
          messageid: "in-e1-1",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[reply:Ola da IA]]",
        },
      });
      const { conversationId: cid } = (await r1.json()) as { conversationId: string };
      await settle(server);
      const botMsg = (await t.msgsOf(cid)).find((m) => m.direction === "outbound");
      expect(botMsg?.providerMessageId).toBe("uaz-bot-100");
      await server.deps.db
        .update(schema.externalMessages)
        .set({ deliveryStatus: "ambiguous" })
        .where(eq(schema.externalMessages.id, botMsg?.id as string));

      const echoRes = await postJson(hook, {
        message: {
          messageid: "uaz-bot-100",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: true,
          text: "Ola da IA",
        },
      });
      expect(echoRes.status).toBe(200);
      expect((await t.msgRow(botMsg?.id as string))?.deliveryStatus).toBe("sent");
      expect((await t.convRow(cid))?.autoReplyOverride).toBe("inherit");
      expect((await t.convRow(cid))?.pauseReason).toBeNull();
      expect((await t.msgsOf(cid)).filter((m) => m.direction === "outbound")).toHaveLength(1);

      for (const automatedPayload of [
        {
          message: {
            messageid: "auto-flag-1",
            chatid: `${phone}@s.whatsapp.net`,
            fromMe: true,
            isAutoReply: true,
            text: "Mensagem automatica",
          },
        },
        {
          message: {
            messageid: "auto-flag-2",
            chatid: `${phone}@s.whatsapp.net`,
            fromMe: true,
            isGreeting: true,
            text: "Bem vindo!",
          },
        },
        {
          message: {
            messageid: "auto-flag-3",
            chatid: `${phone}@s.whatsapp.net`,
            fromMe: true,
            fromBot: true,
            text: "Bot externo",
          },
        },
        {
          message: {
            messageid: "auto-flag-4",
            chatid: "status@broadcast",
            fromMe: true,
            text: "Status",
          },
        },
        {
          message: {
            messageid: "auto-pattern-1",
            chatid: `${phone}@s.whatsapp.net`,
            fromMe: true,
            text: "Olá! Agradecemos seu contato, retornaremos em breve.",
          },
        },
      ]) {
        const res = await postJson(hook, automatedPayload);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { ignored?: boolean }).ignored).toBe(true);
      }
      expect((await t.convRow(cid))?.autoReplyOverride).toBe("inherit");
      expect((await t.convRow(cid))?.pauseReason).toBeNull();

      const genBefore = (await t.convRow(cid))?.automationGeneration ?? 1;
      const heldReq = postJson(hook, {
        message: {
          messageid: "in-e1-hold",
          chatid: `${phone}@s.whatsapp.net`,
          sender: phone,
          text: "[[hold:fm-cancel]] [[reply:IA nao deve falar por cima]]",
        },
      });
      await heldReq;
      await model.held("fm-cancel");

      const humanPhone = await postJson(hook, {
        message: {
          messageid: "phone-human-1",
          chatid: `${phone}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: false,
          text: "Oi! Estou te respondendo do celular.",
        },
      });
      expect(humanPhone.status).toBe(200);
      model.release("fm-cancel");
      await settle(server);

      const convAfter = await t.convRow(cid);
      expect(convAfter?.autoReplyOverride).toBe("off");
      expect(convAfter?.pauseReason).toBe("human_reply");
      expect(convAfter?.automationGeneration).toBeGreaterThan(genBefore);
      const outMsgs = (await t.msgsOf(cid)).filter((m) => m.direction === "outbound");
      expect(outMsgs.map((m) => [m.senderType, m.body])).toEqual([
        ["agent", "Ola da IA"],
        ["person", "Oi! Estou te respondendo do celular."],
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "Class 3 inconclusive race while outbound is sending: holds auto-reply, reconciles echo without pausing, or promotes human reply on mismatch",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ provider: "uazapi", label: "FromMe Race" });
      const hook = b.tokenizedWebhookUrl as string;

      let resolveEchoHttp!: (res: Response) => void;
      const echoHttpStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          resolve();
          return new Promise<Response>((res) => {
            resolveEchoHttp = res;
          });
        };
      });

      const phoneA = "5511966660010";
      await postJson(hook, {
        message: {
          messageid: "race-in-a1",
          chatid: `${phoneA}@s.whatsapp.net`,
          sender: phoneA,
          text: "[[reply:Resposta em voo A]]",
        },
      });
      await echoHttpStarted;
      const convA = (
        await server.deps.db
          .select()
          .from(schema.externalConversations)
          .where(
            and(
              eq(schema.externalConversations.bridgeId, b.bridge.id),
              eq(schema.externalConversations.externalKey, `chat:${phoneA}`),
            ),
          )
      )[0];
      const cidA = convA?.id as string;

      const raceEcho = await postJson(hook, {
        message: {
          messageid: "wamid-inflight-echo",
          chatid: `${phoneA}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: false,
          text: "Resposta em voo A",
        },
      });
      expect(raceEcho.status).toBe(200);

      await postJson(hook, {
        message: {
          messageid: "race-in-a2",
          chatid: `${phoneA}@s.whatsapp.net`,
          sender: phoneA,
          text: "[[reply:Resposta apos reconciliacao]]",
        },
      });
      expect(await claimNextDeskTurn(server.deps.db, { conversationId: cidA })).toBeNull();

      resolveEchoHttp(Response.json({ messageid: "wamid-inflight-echo" }));
      externalHandler = () => Response.json({ messageid: "wamid-after-echo" });
      await settle(server);

      expect((await t.convRow(cidA))?.autoReplyOverride).toBe("inherit");
      expect((await t.convRow(cidA))?.pauseReason).toBeNull();
      const outA = (await t.msgsOf(cidA)).filter((m) => m.direction === "outbound");
      expect(outA.map((m) => [m.senderType, m.body])).toEqual([
        ["agent", "Resposta em voo A"],
        ["agent", "Resposta apos reconciliacao"],
      ]);

      let resolveMismatchHttp!: (res: Response) => void;
      const mismatchHttpStarted = new Promise<void>((resolve) => {
        externalHandler = () => {
          resolve();
          return new Promise<Response>((res) => {
            resolveMismatchHttp = res;
          });
        };
      });

      const phoneB = "5511966660011";
      await postJson(hook, {
        message: {
          messageid: "race-in-b1",
          chatid: `${phoneB}@s.whatsapp.net`,
          sender: phoneB,
          text: "[[reply:Resposta em voo B]]",
        },
      });
      await mismatchHttpStarted;
      const convB = (
        await server.deps.db
          .select()
          .from(schema.externalConversations)
          .where(
            and(
              eq(schema.externalConversations.bridgeId, b.bridge.id),
              eq(schema.externalConversations.externalKey, `chat:${phoneB}`),
            ),
          )
      )[0];
      const cidB = convB?.id as string;

      await postJson(hook, {
        message: {
          messageid: "wamid-real-human-during-send",
          chatid: `${phoneB}@s.whatsapp.net`,
          fromMe: true,
          wasSentByApi: false,
          text: "Humano falou durante envio",
        },
      });

      resolveMismatchHttp(Response.json({ messageid: "wamid-bot-b-different" }));
      await settle(server);
      await sweepPendingFromMeReconciliations(server.deps);

      const convBAfter = await t.convRow(cidB);
      expect(convBAfter?.autoReplyOverride).toBe("off");
      expect(convBAfter?.pauseReason).toBe("human_reply");
      const outB = (await t.msgsOf(cidB)).filter((m) => m.direction === "outbound");
      expect(outB.map((m) => [m.senderType, m.body])).toEqual([
        ["agent", "Resposta em voo B"],
        ["person", "Humano falou durante envio"],
      ]);
    },
    SERVER_TEST_MS,
  );
});

describe("Pillar 4: reply_to context and strict conversation isolation", () => {
  test(
    "resolves reply_to strictly within the same conversation, injects quoted excerpt into model prompt, and never leaks another conversation's message",
    async () => {
      const t = await setupWorld();
      const b = await t.mkBridge({ provider: "uazapi", label: "ReplyTo Isolation" });
      const hook = b.tokenizedWebhookUrl as string;

      const phoneA = "5511955550001";
      const phoneB = "5511955550002";

      externalHandler = () => Response.json({ messageid: "uaz-secret-out-A" });
      const rA = await postJson(hook, {
        message: {
          messageid: "in-secret-A",
          chatid: `${phoneA}@s.whatsapp.net`,
          sender: phoneA,
          text: "[[reply:SEGREDO_CONVERSA_A_999]]",
        },
      });
      const { conversationId: cidA } = (await rA.json()) as { conversationId: string };
      await settle(server);
      const outA = (await t.msgsOf(cidA)).find((m) => m.direction === "outbound");
      expect(outA?.providerMessageId).toBe("uaz-secret-out-A");

      const rA2 = await postJson(hook, {
        message: {
          messageid: "in-reply-A",
          chatid: `${phoneA}@s.whatsapp.net`,
          sender: phoneA,
          text: "[[reply:Entendi sua citacao]]",
          quoted: { messageid: "uaz-secret-out-A" },
        },
      });
      expect(rA2.status).toBe(202);
      await settle(server);

      const msgsA = await t.msgsOf(cidA);
      const replyMsgA = msgsA.find((m) => m.externalMessageId === "in-reply-A");
      expect(replyMsgA?.replyToExternalMessageId).toBe("uaz-secret-out-A");
      expect(replyMsgA?.replyToMessageId).toBe(outA?.id);
      const promptA = JSON.stringify(model.requests.at(-1)?.messages ?? []);
      expect(promptA).toContain("replying to support");
      expect(promptA).toContain("SEGREDO_CONVERSA_A_999");

      model.requests.length = 0;
      const rB = await postJson(hook, {
        message: {
          messageid: "in-cross-B",
          chatid: `${phoneB}@s.whatsapp.net`,
          sender: phoneB,
          text: "[[reply:Sem vazamento]]",
          quoted: { messageid: "uaz-secret-out-A" },
        },
      });
      expect(rB.status).toBe(202);
      const { conversationId: cidB } = (await rB.json()) as { conversationId: string };
      await settle(server);

      const msgsB = await t.msgsOf(cidB);
      const replyMsgB = msgsB.find((m) => m.externalMessageId === "in-cross-B");
      expect(replyMsgB?.replyToExternalMessageId).toBe("uaz-secret-out-A");
      expect(replyMsgB?.replyToMessageId).toBeNull();
      const promptB = JSON.stringify(model.requests.at(-1)?.messages ?? []);
      expect(promptB).not.toContain("SEGREDO_CONVERSA_A_999");
      expect(promptB).not.toContain("replying to");
    },
    SERVER_TEST_MS,
  );
});
