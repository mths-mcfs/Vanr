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
    "https://user:pass@cdn.example/a.png",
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

  test("aborts DNS validation with the pre-send signal", async () => {
    const controller = new AbortController();
    controller.abort("halted");
    let caught: unknown;
    try {
      await validateAttachmentUrl("https://cdn.example/a.png", PUBLIC_DNS, controller.signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe("halted");
  });

  test("a pre-aborted signal never resolves DNS or leaks an unhandled rejection", async () => {
    const controller = new AbortController();
    controller.abort("halted");
    let resolveCalls = 0;
    const policy: NetPolicy = {
      allowPrivate: false,
      allowPlaintext: false,
      resolve: async () => {
        resolveCalls += 1;
        throw new Error("resolve must not run after abort");
      },
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let caught: unknown;
      try {
        await validateAttachmentUrl("https://cdn.example/a.png", policy, controller.signal);
      } catch (err) {
        caught = err;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(caught).toBe("halted");
      expect(resolveCalls).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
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
      image: { link: "https://cdn.example/photo.jpg", caption: "Caption" },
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
      const attachments = provider === "instagram_meta" ? [image, audio] : [image, document];
      const only = await buildProviderSendRequests({
        ...base,
        provider,
        text: "",
        attachments,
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
        provider === "instagram_meta" ? "audio" : "file",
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

  test("instagram_meta cleanly refuses document attachments", async () => {
    const err = await errorOf(() =>
      buildProviderSendRequests({
        ...base,
        provider: "instagram_meta",
        text: "",
        attachments: [document],
      }),
    );
    expect([err.status, err.code, err.params?.field]).toEqual([400, "invalid_request", "attachments"]);
  });

  test("rejects more than the attachment limit", async () => {
    const err = await errorOf(() =>
      buildProviderSendRequests({
        ...base,
        provider: "uazapi",
        text: "too many",
        attachments: Array.from({ length: 11 }, () => image),
      }),
    );
    expect([err.status, err.code, err.params?.field]).toEqual([400, "invalid_request", "attachments"]);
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

  test("whatsapp_cloud, uazapi and zapi send text first for audio or overlong captions", async () => {
    const long = "x".repeat(1025);
    for (const provider of ["whatsapp_cloud", "uazapi", "zapi"] as const) {
      for (const [text, attachments] of [
        ["Voice caption", [audio]],
        [long, [image]],
      ] as const) {
        const reqs = await buildProviderSendRequests({ ...base, provider, text, attachments });
        expect(reqs).toHaveLength(2);
        const first = JSON.stringify(reqs[0]?.body);
        const second = JSON.stringify(reqs[1]?.body);
        const marker = text.length > 1024 ? "xxxx" : "Voice caption";
        expect(first).toContain(marker);
        expect(second).not.toContain(marker);
        expect(second).not.toContain("caption");
        if (provider === "whatsapp_cloud") expect(reqs[0]?.url).toBe(reqs[1]?.url);
        else expect(reqs[0]?.url).not.toBe(reqs[1]?.url);
      }
    }
  });

  test("uazapi sends document names as docName and never as image metadata", async () => {
    const doc = await buildProviderSendRequests({
      ...base,
      provider: "uazapi",
      text: "",
      attachments: [document],
    });
    expect(doc[0]?.body).toEqual({
      number: "5511999990000",
      type: "document",
      file: "https://cdn.example/files/receipt.pdf",
      docName: "receipt.pdf",
    });
    const img = await buildProviderSendRequests({
      ...base,
      provider: "uazapi",
      text: "",
      attachments: [image],
    });
    expect(img[0]?.body).toEqual({
      number: "5511999990000",
      type: "image",
      file: "https://cdn.example/photo.jpg",
    });
  });

  test("zapi maps common MIME subtypes to extensions and reduces paths to the file name", async () => {
    for (const [mimeType, ext] of [
      ["text/plain", "txt"],
      ["image/jpeg", "jpg"],
    ] as const) {
      const reqs = await buildProviderSendRequests({
        ...base,
        provider: "zapi",
        text: "",
        attachments: [{ kind: "document", url: "https://cdn.example/files/blob", mimeType }],
      });
      expect(reqs[0]?.url).toBe(`https://api.example/v1/instances/acct-1/token/tok-1/send-document/${ext}`);
    }
    const traversal = await buildProviderSendRequests({
      ...base,
      provider: "zapi",
      text: "",
      attachments: [
        {
          kind: "document",
          url: "https://cdn.example/files/blob",
          name: "../../etc/passwd",
          mimeType: "application/pdf",
        },
      ],
    });
    const traversalBody = traversal[0]?.body as { fileName?: string } | undefined;
    expect(traversalBody?.fileName).toBe("passwd");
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

  test("sanitizes inbound attachment ids, names, URLs and MIME types", () => {
    const longId = `id-${"x".repeat(300)}`;
    const expectedId = longId.slice(0, 200);
    const parsed = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "u-sanitize",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        document: {
          id: `\u0000${longId}\u007f`,
          fileName: "../../etc/passwd",
          mimeType: "application/pdf\u0000",
          url: "https://user:pass@cdn.example/doc.pdf",
        },
      },
    });
    expect(parsed).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "u-sanitize",
          text: "",
          attachments: [{ kind: "document", id: expectedId, name: "passwd" }],
        },
      ],
    });
    const att = (parsed as { events: { attachments?: Record<string, unknown>[] }[] }).events[0]
      ?.attachments?.[0];
    expect(att?.id).toHaveLength(200);
    expect(att?.url).toBeUndefined();
    expect(att?.mimeType).toBe("application/pdf");
  });

  test("uazapi v2 reads content objects with uppercase URL and flat file URL fields", () => {
    const content = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-v2-content",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        mediaType: "image",
        content: {
          URL: "https://cdn.example/photo.jpg",
          mimetype: "image/jpeg",
          caption: "Look",
          fileLength: 1234,
          fileName: "photo.jpg",
        },
      },
    });
    expect(content).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "uaz-v2-content",
          text: "Look",
          attachments: [
            {
              kind: "image",
              url: "https://cdn.example/photo.jpg",
              mimeType: "image/jpeg",
              name: "photo.jpg",
              size: 1234,
            },
          ],
        },
      ],
    });
    for (const field of ["fileURL", "fileUrl", "mediaUrl"] as const) {
      const flat = parseWhatsAppPayload("uazapi", {
        message: {
          messageid: `uaz-flat-${field}`,
          chatid: "5511999990000@s.whatsapp.net",
          sender: "5511999990000",
          mediaType: "document",
          [field]: "https://cdn.example/file.pdf",
          fileName: "file.pdf",
          mimetype: "application/pdf",
        },
      });
      expect(flat).toMatchObject({
        kind: "messages",
        events: [
          {
            externalMessageId: `uaz-flat-${field}`,
            attachments: [
              {
                kind: "document",
                url: "https://cdn.example/file.pdf",
                name: "file.pdf",
                mimeType: "application/pdf",
              },
            ],
          },
        ],
      });
    }
  });

  test("uazapi v2 non-media content messages never create phantom attachments", () => {
    const cases = [
      [
        "ExtendedTextMessage",
        { text: "See https://preview.example/page", title: "Preview", description: "Link preview" },
      ],
      ["LocationMessage", { name: "Office", address: "Street 1", latitude: -23.5, longitude: -46.6 }],
      ["PollCreationMessage", { name: "Lunch?", options: ["Yes", "No"] }],
    ] as const;
    for (const [messageType, content] of cases) {
      const parsed = parseWhatsAppPayload("uazapi", {
        message: {
          messageid: `uaz-${messageType}`,
          chatid: "5511999990000@s.whatsapp.net",
          sender: "5511999990000",
          messageType,
          content,
          body: "Hello there",
        },
      });
      expect(parsed).toMatchObject({
        kind: "messages",
        events: [{ externalMessageId: `uaz-${messageType}`, text: "Hello there" }],
      });
      const events = (parsed as { events: { attachments?: unknown[] }[] }).events;
      expect(events[0]?.attachments ?? []).toEqual([]);
    }
  });

  test("uazapi v2 empty mediaType falls through to a media messageType", () => {
    const parsed = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-empty-media-type",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        mediaType: "",
        messageType: "ImageMessage",
        content: { URL: "https://cdn.example/photo.jpg" },
      },
    });
    expect(parsed).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "uaz-empty-media-type",
          attachments: [{ kind: "image", url: "https://cdn.example/photo.jpg" }],
        },
      ],
    });
  });

  test("uazapi v2 empty fileURL falls through to mediaUrl", () => {
    const parsed = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-empty-file-url",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        mediaType: "document",
        fileURL: "",
        mediaUrl: "https://cdn.example/file.pdf",
        fileName: "file.pdf",
        mimetype: "application/pdf",
      },
    });
    expect(parsed).toMatchObject({
      kind: "messages",
      events: [
        {
          externalMessageId: "uaz-empty-file-url",
          attachments: [
            {
              kind: "document",
              url: "https://cdn.example/file.pdf",
              name: "file.pdf",
              mimeType: "application/pdf",
            },
          ],
        },
      ],
    });
  });

  test("uazapi v2 rejects a javascript fileURL even when the message has an id", () => {
    const parsed = parseWhatsAppPayload("uazapi", {
      message: {
        messageid: "uaz-js-url",
        id: "msg-1",
        chatid: "5511999990000@s.whatsapp.net",
        sender: "5511999990000",
        text: "Hello",
        fileURL: "javascript:alert(1)",
      },
    });
    expect(parsed).toMatchObject({
      kind: "messages",
      events: [{ externalMessageId: "uaz-js-url", text: "Hello" }],
    });
    const events = (parsed as { events: { attachments?: unknown[] }[] }).events;
    expect(events[0]?.attachments ?? []).toEqual([]);
  });
});
