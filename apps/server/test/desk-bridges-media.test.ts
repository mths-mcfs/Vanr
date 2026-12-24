// Desk bridges deliver real media attachments outbound and keep captionless WhatsApp media inbound.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import {
  configureDeskLimitsForTest,
  createDeskMessage,
  recoverPendingDeskDeliveries,
} from "../src/integrations/desk-bridges";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, seedWorkspace } from "./seed";

const synth = (...p: string[]) => p.join("-");
const signMeta = (sec: string, body: string) =>
  `sha256=${createHmac("sha256", sec).update(Buffer.from(body, "utf8")).digest("hex")}`;

let server: RunningServer;
const externalCalls: { method: string; url: string; headers: Headers; body: string }[] = [];
const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    externalCalls.push({
      method: (init?.method ?? "GET").toUpperCase(),
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

const postHook = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

const msgRow = async (id: string) =>
  (await server.deps.db.select().from(schema.externalMessages).where(eq(schema.externalMessages.id, id)))[0];

let seq = 0;
async function team() {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `ana${n}@media.test`);
  const { workspaceId } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `beto${n}@media.test`);
  const w = ws(workspaceId);
  const mkBridge = (body: Record<string, unknown>) => call(admin, "POST", `${w}/desk/bridges`, body);
  const msgsOf = async (cid: string) =>
    (await call(member, "GET", `${w}/desk/conversations/${cid}/messages`)).body.messages as {
      id: string;
      externalMessageId: string | null;
      body: string;
      attachments: { kind: string; id?: string; url?: string; name?: string; mimeType?: string }[];
      deliveryStatus: string;
    }[];
  return {
    admin,
    member,
    workspaceId,
    w,
    mkBridge,
    msgsOf,
    me: { workspaceId, userId: admin.user.id, role: "owner" as const, handle: "ana" },
  };
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
  });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
}, SERVER_TEST_MS);
beforeEach(() => {
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000 });
  externalCalls.length = 0;
});

describe("Desk bridges media", () => {
  test(
    "WhatsApp Cloud captionless media inbound, outbound attachments and attachment-only messages",
    async () => {
      const t = await team();
      const [apiTok, whSec, verTok] = [
        synth("wa", "media", "tok"),
        synth("wa", "media", "sec", "0001"),
        synth("wa", "media", "ver", "0001"),
      ];
      const { body: created } = await t.mkBridge({
        platform: "whatsapp",
        provider: "whatsapp_cloud",
        label: "Cloud Media",
        baseUrl: "https://graph.example/v21.0",
        accountRef: "pn-media",
        apiToken: apiTok,
        webhookSecret: whSec,
        verifyToken: verTok,
      });
      const hook = `${server.url}/api/v1/webhooks/bridges/${created.bridge.id}`;
      const inboundBody = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: "pn-media" },
                  contacts: [{ wa_id: "5511999990001", profile: { name: "Maria" } }],
                  messages: [
                    {
                      id: "wamid.media-image",
                      from: "5511999990001",
                      type: "image",
                      image: {
                        id: "media-img-1",
                        mime_type: "image/jpeg",
                        caption: "",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const inRes = await postHook(hook, inboundBody, {
        "x-hub-signature-256": signMeta(whSec, inboundBody),
      });
      expect(inRes.status).toBe(200);
      const inJson = (await inRes.json()) as { processed: number; conversationId: string };
      expect([inJson.processed, typeof inJson.conversationId]).toEqual([1, "string"]);
      const cid = inJson.conversationId;
      const stored = await t.msgsOf(cid);
      expect(stored[0]).toMatchObject({
        externalMessageId: "wamid.media-image",
        body: "",
        attachments: [{ kind: "image", id: "media-img-1", mimeType: "image/jpeg" }],
      });

      // Text + attachment: caption travels on the first Cloud media object.
      externalCalls.length = 0;
      const sent = await call(t.member, "POST", `${t.w}/desk/conversations/${cid}/messages`, {
        direction: "outbound",
        body: "Receipt attached",
        attachments: [{ kind: "image", url: "https://cdn.example/receipt.jpg", name: "receipt.jpg" }],
      });
      expect(sent.status).toBe(201);
      await settle(server);
      expect(externalCalls).toHaveLength(1);
      expect(externalCalls[0]?.url).toBe("https://graph.example/v21.0/pn-media/messages");
      expect(JSON.parse(externalCalls[0]?.body ?? "{}")).toMatchObject({
        to: "5511999990001",
        type: "image",
        image: {
          link: "https://cdn.example/receipt.jpg",
          caption: "Receipt attached",
          filename: "receipt.jpg",
        },
      });

      // Attachment-only message with an empty body succeeds instead of failing "Empty message".
      externalCalls.length = 0;
      const attachmentOnly = await createDeskMessage(server.deps, t.me, cid, {
        direction: "outbound",
        body: "",
        attachments: [{ kind: "audio", url: "https://cdn.example/voice.ogg" }],
      });
      await settle(server);
      expect((await msgRow(attachmentOnly.id))?.deliveryStatus).toBe("sent");
      expect(externalCalls).toHaveLength(1);
      expect(JSON.parse(externalCalls[0]?.body ?? "{}")).toEqual({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "5511999990001",
        type: "audio",
        audio: { link: "https://cdn.example/voice.ogg" },
      });

      // Unsafe attachment URL fails closed: the provider is never called.
      externalCalls.length = 0;
      const unsafe = await createDeskMessage(server.deps, t.me, cid, {
        direction: "outbound",
        body: "bad link",
        attachments: [{ kind: "image", url: "javascript:alert(1)" }],
      });
      await settle(server);
      expect((await msgRow(unsafe.id))?.deliveryStatus).toBe("failed");
      expect(externalCalls).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "uazapi and zapi accept captionless media webhooks and store structured attachments",
    async () => {
      const t = await team();
      const uaz = await t.mkBridge({
        platform: "whatsapp",
        provider: "uazapi",
        label: "UAZ Media",
        baseUrl: "https://uaz.example",
        apiToken: synth("uaz", "media", "tok"),
      });
      const uBody = JSON.stringify({
        message: {
          messageid: "uaz-media-1",
          chatid: "5511988887777@s.whatsapp.net",
          sender: "5511988887777",
          audio: { id: "audio-1", mimetype: "audio/ogg", url: "https://cdn.example/a.ogg" },
        },
      });
      const uRes = await postHook(uaz.body.tokenizedWebhookUrl, uBody);
      expect(uRes.status).toBe(200);
      const uCid = ((await uRes.json()) as { conversationId: string }).conversationId;
      expect((await t.msgsOf(uCid))[0]).toMatchObject({
        externalMessageId: "uaz-media-1",
        body: "",
        attachments: [
          { kind: "audio", id: "audio-1", mimeType: "audio/ogg", url: "https://cdn.example/a.ogg" },
        ],
      });

      const zapi = await t.mkBridge({
        platform: "whatsapp",
        provider: "zapi",
        label: "ZAPI Media",
        baseUrl: "https://zapi.example",
        accountRef: "inst-media",
        apiToken: synth("zapi", "media", "tok"),
      });
      const zBody = JSON.stringify({
        type: "ReceivedCallback",
        instanceId: "inst-media",
        messageId: "zapi-media-1",
        phone: "5511966665555",
        document: {
          documentUrl: "https://cdn.example/doc.pdf",
          fileName: "doc.pdf",
          mimeType: "application/pdf",
        },
      });
      const zRes = await postHook(zapi.body.tokenizedWebhookUrl, zBody);
      expect(zRes.status).toBe(200);
      const zCid = ((await zRes.json()) as { conversationId: string }).conversationId;
      expect((await t.msgsOf(zCid))[0]).toMatchObject({
        externalMessageId: "zapi-media-1",
        body: "",
        attachments: [
          {
            kind: "document",
            url: "https://cdn.example/doc.pdf",
            name: "doc.pdf",
            mimeType: "application/pdf",
          },
        ],
      });

      // Outbound zapi attachment uses /send-document/{ext} with the caption.
      externalCalls.length = 0;
      const zSend = await createDeskMessage(server.deps, t.me, zCid, {
        direction: "outbound",
        body: "Document attached",
        attachments: [{ kind: "document", url: "https://cdn.example/invoice.pdf", name: "invoice.pdf" }],
      });
      await settle(server);
      expect((await msgRow(zSend.id))?.deliveryStatus).toBe("sent");
      expect(externalCalls[0]?.url).toBe(
        "https://zapi.example/instances/inst-media/token/zapi-media-tok/send-document/pdf",
      );
      expect(JSON.parse(externalCalls[0]?.body ?? "{}")).toEqual({
        phone: "5511966665555",
        document: "https://cdn.example/invoice.pdf",
        fileName: "invoice.pdf",
        caption: "Document attached",
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "pending attachment recovery dispatches stored attachments",
    async () => {
      const t = await team();
      const uaz = await t.mkBridge({
        platform: "whatsapp",
        provider: "uazapi",
        label: "UAZ Recover",
        baseUrl: "https://uaz.example",
        apiToken: synth("uaz", "recover", "tok"),
      });
      const uRes = await postHook(
        uaz.body.tokenizedWebhookUrl,
        JSON.stringify({
          message: {
            messageid: "uaz-recover-in",
            chatid: "5511955554444@s.whatsapp.net",
            sender: "5511955554444",
            text: "Hello",
          },
        }),
      );
      const cid = ((await uRes.json()) as { conversationId: string }).conversationId;
      const [bridge] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, uaz.body.bridge.id));
      const old = new Date(Date.now() - 120_000);
      const id = newId("ems");
      await server.deps.db.insert(schema.externalMessages).values({
        id,
        workspaceId: t.workspaceId,
        conversationId: cid,
        bridgeId: uaz.body.bridge.id,
        destinationEpoch: bridge?.destinationEpoch ?? 1,
        direction: "outbound",
        senderType: "person",
        deliveryStatus: "pending",
        body: "",
        attachmentsJson: [{ kind: "image", url: "https://cdn.example/late.png" }],
        deliveryClaimedAt: old,
        deliveryPayloadJson: {
          expectedVersion: bridge?.version ?? 1,
          target: "5511955554444",
        },
        createdAt: old,
        updatedAt: old,
      });
      externalCalls.length = 0;
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);
      expect((await msgRow(id))?.deliveryStatus).toBe("sent");
      expect(externalCalls[0]?.url).toBe("https://uaz.example/send/media");
      expect(JSON.parse(externalCalls[0]?.body ?? "{}")).toEqual({
        number: "5511955554444",
        type: "image",
        file: "https://cdn.example/late.png",
      });
    },
    SERVER_TEST_MS,
  );
});
