// Outbound media requests fail closed on attachment URLs, and captionless WhatsApp media becomes structured
// attachments instead of disappearing as empty_text.
import { describe, expect, test } from "bun:test";
import type { DeskAttachment } from "@vanr/contract";
import { HttpError } from "../http";
import { buildProviderSendRequests, parseWhatsAppPayload, validateAttachmentUrl } from "./desk-media";
import type { NetPolicy } from "./net";

const PUBLIC: NetPolicy = { allowPrivate: true, allowPlaintext: true };
const PUBLIC_DNS: NetPolicy = {
  allowPrivate: false,
  allowPlaintext: false,
  resolve: async () => ["93.184.216.34"],
};

async function errorOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error("expected rejection");
}

describe("validateAttachmentUrl", () => {
  test("accepts https URLs and strips fragments", async () => {
    expect(await validateAttachmentUrl("https://cdn.example/receipt.pdf#page=2", PUBLIC_DNS)).toBe(
      "https://cdn.example/receipt.pdf",
    );
    expect(await validateAttachmentUrl("http://cdn.example/a.png", PUBLIC)).toBe("http://cdn.example/a.png");
  });

  test.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "https://cdn.example/a\r\nBcc: x@y.test",
    "https://cdn.example/a\nx",
    "https://cdn.example/a\u0000b",
    "",
  ])("rejects unsafe scheme or control character: %p", async (raw) => {
    expect((await errorOf(() => validateAttachmentUrl(raw, PUBLIC))).code).toBe("invalid_url");
  });

  test("requires https when the installation disallows plaintext", async () => {
    expect((await errorOf(() => validateAttachmentUrl("http://cdn.example/a.png", PUBLIC_DNS))).code).toBe(
      "invalid_url",
    );
  });

  test("rejects a private host when the installation disallows private networks", async () => {
    const policy: NetPolicy = {
      allowPrivate: false,
      allowPlaintext: true,
      resolve: async () => ["127.0.0.1"],
    };
    expect((await errorOf(() => validateAttachmentUrl("https://internal.example/a.png", policy))).code).toBe(
      "blocked_host",
    );
  });

  test("rejects a missing URL", async () => {
    expect((await errorOf(() => validateAttachmentUrl(undefined, PUBLIC))).code).toBe("invalid_url");
  });
});

describe("buildProviderSendRequests", () => {
  const base = {
    baseUrl: "https://api.example/v1",
    accountRef: "acct-1",
    apiToken: "tok-1",
    clientToken: "client-1",
    target: "5511999990000",
    policy: PUBLIC,
  };
  const image: DeskAttachment = {
    kind: "image",
    url: "https://cdn.example/photo.jpg",
    name: "photo.jpg",
  };
  const audio: DeskAttachment = { kind: "audio", url: "https://cdn.example/voice.ogg" };
  const document: DeskAttachment = {
    kind: "document",
    url: "https://cdn.example/files/receipt.pdf",
    name: "receipt.pdf",
    mimeType: "application/pdf",
  };
  const video: DeskAttachment = { kind: "video", url: "https://cdn.example/clip.mp4" };

  test("rejects an empty message and an invalid attachment before any request", async () => {
    expect(
      (await errorOf(() => buildProviderSendRequests({ ...base, provider: "uazapi", text: "" }))).code,
    ).toBe("invalid_request");
    const err = await errorOf(() =>
      buildProviderSendRequests({
        ...base,
        provider: "whatsapp_cloud",
        text: "hi",
        attachments: [image, { kind: "image", url: "javascript:alert(1)" }],
      }),
    );
    expect([err.status, err.code]).toEqual([400, "invalid_url"]);
  });

  test("whatsapp_cloud sends text-only, caption on the first attachment, and captionless attachment-only", async () => {
    const textOnly = await buildProviderSendRequests({
      ...base,
      provider: "whatsapp_cloud",
      text: "Hello",
    });
    expect(textOnly).toEqual([
      {
        url: "https://api.example/v1/acct-1/messages",
        headers: { accept: "application/json", authorization: "Bearer tok-1" },
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: "5511999990000",
          type: "text",
          text: { body: "Hello" },
        },
      },
    ]);

    const withMedia = await buildProviderSendRequests({
      ...base,
      provider: "whatsapp_cloud",
      text: "Caption",
      attachments: [image, document],
    });
    expect(withMedia).toHaveLength(2);
    expect(withMedia[0]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511999990000",
      type: "image",
      image: { link: "https://cdn.example/photo.jpg", caption: "Caption", filename: "photo.jpg" },
    });
    expect(withMedia[1]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511999990000",
      type: "document",
      document: { link: "https://cdn.example/files/receipt.pdf", filename: "receipt.pdf" },
    });

    const captionless = await buildProviderSendRequests({
      ...base,
      provider: "whatsapp_cloud",
      text: "",
      attachments: [audio],
    });
    expect(captionless[0]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511999990000",
      type: "audio",
      audio: { link: "https://cdn.example/voice.ogg" },
    });
  });

  test("meta providers send attachment-only and text plus attachment payloads", async () => {
    for (const provider of ["messenger_meta", "instagram_meta"] as const) {
      const only = await buildProviderSendRequests({
        ...base,
        provider,
        text: "",
        attachments: [image, document],
      });
      expect(only).toHaveLength(2);
      const second = only[1];
      if (!second) throw new Error("missing second attachment request");
      expect(only[0]?.body).toEqual({
        ...(provider === "messenger_meta" ? { messaging_type: "RESPONSE" } : {}),
        recipient: { id: "5511999990000" },
        message: {
          attachment: {
            type: "image",
            payload: { url: "https://cdn.example/photo.jpg", is_reusable: true },
          },
        },
      });
      expect((second.body as { message: { attachment: { type: string } } }).message.attachment.type).toBe(
        "file",
      );

      const both = await buildProviderSendRequests({
        ...base,
        provider,
        text: "Hi",
        attachments: [image],
      });
      expect(both).toHaveLength(2);
      const first = both[0];
      const next = both[1];
      if (!first || !next) throw new Error("missing meta send request");
      expect((first.body as { message: unknown }).message).toEqual({ text: "Hi" });
      expect((next.body as { message: unknown }).message).toMatchObject({
        attachment: { type: "image", payload: { is_reusable: true } },
      });
    }
  });

  test("uazapi uses send/text for text-only and send/media for attachments", async () => {
    const textOnly = await buildProviderSendRequests({ ...base, provider: "uazapi", text: "Hello" });
    expect(textOnly).toEqual([
      {
        url: "https://api.example/v1/send/text",
        headers: { accept: "application/json", token: "tok-1" },
        body: { number: "5511999990000", text: "Hello" },
      },
    ]);
    const media = await buildProviderSendRequests({
      ...base,
      provider: "uazapi",
      text: "Look",
      attachments: [image, audio],
    });
    expect(media).toHaveLength(2);
    expect(media[0]).toMatchObject({
      url: "https://api.example/v1/send/media",
      body: {
        number: "5511999990000",
        type: "image",
        file: "https://cdn.example/photo.jpg",
        text: "Look",
      },
    });
    expect(media[1]?.body).toEqual({
      number: "5511999990000",
      type: "audio",
      file: "https://cdn.example/voice.ogg",
    });
    const attachmentOnly = await buildProviderSendRequests({
      ...base,
      provider: "uazapi",
      text: "",
      attachments: [image],
    });
    expect(attachmentOnly).toHaveLength(1);
    expect(attachmentOnly[0]?.url).toBe("https://api.example/v1/send/media");
    expect(attachmentOnly[0]?.body).toEqual({
      number: "5511999990000",
      type: "image",
      file: "https://cdn.example/photo.jpg",
    });
  });

  test("zapi uses send-text and media endpoints with extension and caption", async () => {
    const textOnly = await buildProviderSendRequests({ ...base, provider: "zapi", text: "Hello" });
    expect(textOnly).toEqual([
      {
        url: "https://api.example/v1/instances/acct-1/token/tok-1/send-text",
        headers: { accept: "application/json", "client-token": "client-1" },
        body: { phone: "5511999990000", message: "Hello" },
      },
    ]);
    const media = await buildProviderSendRequests({
      ...base,
      provider: "zapi",
      text: "See",
      attachments: [image, audio, document, video],
    });
    expect(media.map((r) => r.url)).toEqual([
      "https://api.example/v1/instances/acct-1/token/tok-1/send-image",
      "https://api.example/v1/instances/acct-1/token/tok-1/send-audio",
      "https://api.example/v1/instances/acct-1/token/tok-1/send-document/pdf",
      "https://api.example/v1/instances/acct-1/token/tok-1/send-video",
    ]);
    expect(media[0]?.body).toEqual({
      phone: "5511999990000",
      image: "https://cdn.example/photo.jpg",
      caption: "See",
    });
    expect(media[2]?.body).toEqual({
      phone: "5511999990000",
      document: "https://cdn.example/files/receipt.pdf",
      fileName: "receipt.pdf",
    });
    const attachmentOnly = await buildProviderSendRequests({
      ...base,
      provider: "zapi",
      text: "",
      attachments: [document],
    });
    expect(attachmentOnly).toHaveLength(1);
    expect(attachmentOnly[0]?.url).toBe(
      "https://api.example/v1/instances/acct-1/token/tok-1/send-document/pdf",
    );
    expect(JSON.parse(JSON.stringify(attachmentOnly[0]?.body))).toEqual({
      phone: "5511999990000",
      document: "https://cdn.example/files/receipt.pdf",
      fileName: "receipt.pdf",
    });
  });
});

describe("parseWhatsAppPayload", () => {
  const cloud = (message: Record<string, unknown>) =>
    ({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: "pn-1" },
                contacts: [{ wa_id: "5511999990000", profile: { name: "Ana" } }],
                messages: [{ id: "m1", from: "5511999990000", ...message }],
              },
            },
          ],
        },
      ],
    }) as Record<string, unknown>;

  test("whatsapp_cloud accepts captionless media blocks with id/mime/filename/url", () => {
    const images = parseWhatsAppPayload(
      "whatsapp_cloud",
      cloud({
        type: "image",
        image: { id: "media-1", mime_type: "image/jpeg", link: "https://cdn.example/a.jpg" },
      }),
    );
    expect(images).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "m1",
          text: "",
          attachments: [
            {
              kind: "image",
              id: "media-1",
              mimeType: "image/jpeg",
              url: "https://cdn.example/a.jpg",
            },
          ],
        },
      ],
    });

    const docs = parseWhatsAppPayload(
      "whatsapp_cloud",
      cloud({
        type: "document",
        document: {
          id: "media-2",
          mime_type: "application/pdf",
          filename: "invoice.pdf",
          caption: "Here",
        },
      }),
    );
    expect(docs).toMatchObject({
      kind: "messages",
      events: [
        {
          text: "Here",
          attachments: [{ kind: "document", id: "media-2", name: "invoice.pdf" }],
        },
      ],
    });
  });

  test.each(["audio", "voice", "video", "sticker"] as const)(
    "whatsapp_cloud accepts captionless %s media",
    (kind) => {
      const parsed = parseWhatsAppPayload(
        "whatsapp_cloud",
        cloud({ type: kind, [kind]: { id: `id-${kind}`, mime_type: `${kind}/ogg` } }),
      );
      expect(parsed).toMatchObject({
        kind: "messages",
        events: [{ text: "", attachments: [{ kind, id: `id-${kind}`, mimeType: `${kind}/ogg` }] }],
      });
    },
  );

  test("rejects messages with neither text nor valid attachment", () => {
    expect(parseWhatsAppPayload("whatsapp_cloud", cloud({ type: "image", image: { caption: "" } }))).toEqual({
      kind: "ignore",
      reason: "no_messages",
    });
    expect(parseWhatsAppPayload("whatsapp_cloud", cloud({ type: "text", text: { body: "   " } }))).toEqual({
      kind: "ignore",
      reason: "no_messages",
    });
  });

  test.each(["image", "audio", "voice", "document", "video", "sticker"] as const)(
    "uazapi accepts captionless %s media blocks",
    (kind) => {
      const parsed = parseWhatsAppPayload("uazapi", {
        message: {
          messageid: `u-${kind}`,
          chatid: "5511999990000@s.whatsapp.net",
          sender: "5511999990000",
          [kind]: {
            id: `media-${kind}`,
            mimetype: `${kind === "voice" ? "audio" : kind}/ogg`,
            url: `https://cdn.example/${kind}`,
          },
        },
      });
      expect(parsed).toMatchObject({
        kind: "messages",
        events: [
          {
            externalMessageId: `u-${kind}`,
            text: "",
            attachments: [
              {
                kind,
                id: `media-${kind}`,
                mimeType: `${kind === "voice" ? "audio" : kind}/ogg`,
                url: `https://cdn.example/${kind}`,
              },
            ],
          },
        ],
      });
    },
  );

  test.each(["image", "audio", "voice", "document", "video", "sticker"] as const)(
    "zapi accepts captionless %s media blocks",
    (kind) => {
      const parsed = parseWhatsAppPayload("zapi", {
        type: "ReceivedCallback",
        messageId: `z-${kind}`,
        phone: "5511999990000",
        instanceId: "inst-1",
        [kind]: {
          id: `media-${kind}`,
          mimetype: `${kind === "voice" ? "audio" : kind}/ogg`,
          [`${kind}Url`]: `https://cdn.example/${kind}`,
          fileName: `${kind}.bin`,
        },
      });
      expect(parsed).toMatchObject({
        kind: "messages",
        events: [
          {
            externalMessageId: `z-${kind}`,
            text: "",
            attachments: [
              {
                kind,
                id: `media-${kind}`,
                mimeType: `${kind === "voice" ? "audio" : kind}/ogg`,
                url: `https://cdn.example/${kind}`,
                name: `${kind}.bin`,
              },
            ],
          },
        ],
      });
    },
  );

  test("uazapi and zapi ignore messages without text or attachments", () => {
    expect(
      parseWhatsAppPayload("uazapi", {
        message: { messageid: "u-empty", sender: "5511999990000", text: "  " },
      }),
    ).toEqual({ kind: "ignore", reason: "empty_text" });
    expect(
      parseWhatsAppPayload("zapi", {
        type: "ReceivedCallback",
        messageId: "z-empty",
        phone: "5511999990000",
      }),
    ).toEqual({ kind: "ignore", reason: "empty_text" });
  });
});
