import { describe, expect, test } from "bun:test";
import { createSealer } from "@vanr/engine/seal";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { MailAccountRow } from "./mail";
import { listFolders, listMessages, readMessage, searchMessages, sendMessage } from "./mail-composio";
import { parseMail } from "./mime";

const KEY = "composio-secret-key-123";
const SECRET = "test-auth-secret";
const sealer = createSealer(SECRET, "mail");

type Account = MailAccountRow;

const accountOf = (provider: "gmail" | "outlook"): Account =>
  ({
    id: `mail_${provider}`,
    workspaceId: "ws_1",
    provider,
    preset: null,
    via: "composio",
    address: provider === "gmail" ? "ana@gmail.com" : "ana@outlook.com",
    label: provider,
    status: "active",
    secret: sealer.seal(JSON.stringify({ via: "composio", connectedAccountId: "ca_1" })),
    disabledActions: [],
    confirmActions: [],
    createdBy: "usr_1",
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as Account;

type ProxyCall = { method: string; endpoint: string; body: unknown };
type Handler = (call: ProxyCall) => Response | Promise<Response>;

function harness(handler: Handler) {
  const calls: ProxyCall[] = [];
  const fetchExternal = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        endpoint?: string;
        body?: unknown;
      };
      const call = { method: req.method ?? "GET", endpoint: req.endpoint ?? "", body: req.body };
      calls.push(call);
      return handler(call);
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  const deps = {
    config: {
      authSecret: SECRET,
      integrations: {
        composio: { apiKey: KEY, apiUrl: "https://composio.test", authConfigs: {} },
      },
    },
    now: () => new Date("2026-11-14T12:00:00Z"),
    fetchExternal,
  } as unknown as AppDeps;
  return { deps, calls };
}

const proxy = (data: unknown, status = 200) => Response.json({ status, data });

const rawMail = (o: {
  from?: string;
  to?: string;
  cc?: string;
  replyTo?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  text?: string;
}) =>
  [
    `From: ${o.from ?? "Ana <ana@customer.test>"}`,
    `To: ${o.to ?? "me@gmail.com"}`,
    ...(o.cc ? [`Cc: ${o.cc}`] : []),
    ...(o.replyTo ? [`Reply-To: ${o.replyTo}`] : []),
    `Subject: ${o.subject ?? "Order 7"}`,
    `Date: Sat, 14 Nov 2026 12:00:00 +0000`,
    `Message-ID: ${o.messageId ?? "<m1@customer.test>"}`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`] : []),
    ...(o.references ? [`References: ${o.references}`] : []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    o.text ?? "Where is my order?",
  ].join("\r\n");

describe("Composio Gmail mailbox", () => {
  test("lists, searches, reads raw messages and sends RFC 2822 replies", async () => {
    const raws = new Map([
      ["m1", rawMail({ replyTo: "replies@customer.test", subject: "Order 7" })],
      ["m2", rawMail({ from: "billing@other.test", subject: "Invoice 9", text: "Invoice attached" })],
    ]);
    const h = harness((call) => {
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/labels")) {
        return proxy({
          labels: [
            { id: "INBOX", name: "INBOX", type: "system" },
            { id: "SENT", name: "SENT", type: "system" },
            { id: "TRASH", name: "TRASH", type: "system" },
            { id: "Label_1", name: "Clients", type: "user" },
          ],
        });
      }
      if (url.pathname.endsWith("/messages") && call.method === "GET") {
        return proxy({ messages: [{ id: "m1" }, { id: "m2" }] });
      }
      if (url.pathname.endsWith("/messages/send")) {
        const body = call.body as { raw: string };
        const parsed = Buffer.from(body.raw, "base64url").toString("utf8");
        expect(parsed).toContain("In-Reply-To: <m1@customer.test>");
        expect(parsed).toContain("References: <root@customer.test> <m1@customer.test>");
        return proxy({ id: "sent-1" });
      }
      const id = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.endsWith(`/messages/${id}`)) {
        const raw = raws.get(id);
        if (!raw) return new Response("missing", { status: 404 });
        return proxy({
          id,
          threadId: `th-${id}`,
          labelIds: id === "m1" ? ["INBOX", "UNREAD"] : ["INBOX"],
          raw: Buffer.from(raw).toString("base64url"),
        });
      }
      return new Response("not found", { status: 404 });
    });
    const account = accountOf("gmail");
    const folders = await listFolders(h.deps, account);
    expect(folders.map((f) => [f.name, f.special])).toEqual([
      ["INBOX", "inbox"],
      ["Sent", "sent"],
      ["Trash", "trash"],
      ["Clients", null],
    ]);
    const listed = await listMessages(h.deps, account, { folder: "INBOX", limit: 10 });
    expect(listed.map((m) => [m.id, m.fromAddress, m.subject, m.unread])).toEqual([
      ["m1", "ana@customer.test", "Order 7", true],
      ["m2", "billing@other.test", "Invoice 9", false],
    ]);
    const searched = await searchMessages(h.deps, account, {
      folder: "INBOX",
      subject: "order",
      unreadOnly: true,
      since: new Date("2026-11-01T00:00:00Z"),
      limit: 10,
    });
    expect(searched.map((m) => m.id)).toEqual(["m1"]);
    const message = await readMessage(h.deps, account, "m1");
    expect(message).toMatchObject({
      id: "m1",
      threadId: "th-m1",
      fromAddress: "ana@customer.test",
      replyTo: "replies@customer.test",
      subject: "Order 7",
      messageId: "<m1@customer.test>",
      text: "Where is my order?",
      attachments: [],
    });
    const sent = await sendMessage(h.deps, account, {
      from: "me@gmail.com",
      to: ["replies@customer.test"],
      cc: [],
      subject: "Re: Order 7",
      text: "It ships today.",
      inReplyTo: "<m1@customer.test>",
      references: "<root@customer.test> <m1@customer.test>",
    });
    expect(sent).toEqual({ id: "sent-1" });
    const sendCall = h.calls.at(-1);
    expect(sendCall?.endpoint).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
  });
});

describe("Composio Outlook/Graph mailbox", () => {
  const graphMessage = (o: {
    id: string;
    subject: string;
    from: string;
    text: string;
    unread?: boolean;
  }) => ({
    id: o.id,
    conversationId: "conv-1",
    subject: o.subject,
    body: { contentType: "text", content: o.text },
    bodyPreview: o.text.slice(0, 80),
    from: { emailAddress: { name: "Customer", address: o.from } },
    toRecipients: [{ emailAddress: { address: "ana@outlook.com" } }],
    ccRecipients: [{ emailAddress: { address: "boss@customer.test" } }],
    replyTo: [{ emailAddress: { address: "reply@customer.test" } }],
    receivedDateTime: "2026-11-14T11:00:00Z",
    internetMessageId: `<${o.id}@customer.test>`,
    internetMessageHeaders: [
      { name: "In-Reply-To", value: "<root@customer.test>" },
      { name: "References", value: "<root@customer.test>" },
    ],
    isRead: o.unread === true ? false : true,
    attachments: [{ name: "order.pdf" }],
  });

  test("lists, searches, reads, folders and sends sendMail JSON with threading headers", async () => {
    const sent: unknown[] = [];
    const h = harness((call) => {
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/mailFolders")) {
        return proxy({
          value: [
            { id: "f-inbox", displayName: "Inbox", wellKnownName: "inbox" },
            { id: "f-sent", displayName: "Sent Items", wellKnownName: "sentitems" },
            { id: "f-trash", displayName: "Deleted Items", wellKnownName: "deleteditems" },
            { id: "f-custom", displayName: "Clients" },
          ],
        });
      }
      if (url.pathname.endsWith("/mailFolders/inbox/messages")) {
        return proxy({
          value: [
            graphMessage({
              id: "g1",
              subject: "Order 7",
              from: "ana@customer.test",
              text: "Help",
              unread: true,
            }),
            graphMessage({ id: "g2", subject: "Invoice", from: "other@other.test", text: "Paid" }),
          ],
        });
      }
      if (url.pathname.endsWith("/messages/g1")) {
        return proxy(
          graphMessage({
            id: "g1",
            subject: "Order 7",
            from: "ana@customer.test",
            text: "Help",
            unread: true,
          }),
        );
      }
      if (url.pathname.endsWith("/sendMail")) {
        sent.push(call.body);
        return proxy({ id: "graph-sent" });
      }
      return new Response("not found", { status: 404 });
    });
    const account = accountOf("outlook");
    const folders = await listFolders(h.deps, account);
    expect(folders.map((f) => [f.name, f.special])).toEqual([
      ["INBOX", "inbox"],
      ["Sent", "sent"],
      ["Trash", "trash"],
      ["Clients", null],
    ]);
    const searched = await searchMessages(h.deps, account, {
      subject: "order",
      unreadOnly: true,
      limit: 5,
    });
    expect(searched.map((m) => m.id)).toEqual(["g1"]);
    const msg = await readMessage(h.deps, account, "g1");
    expect(msg).toMatchObject({
      id: "g1",
      fromAddress: "ana@customer.test",
      replyTo: "reply@customer.test",
      subject: "Order 7",
      text: "Help",
      attachments: ["order.pdf"],
      inReplyTo: "<root@customer.test>",
      references: "<root@customer.test>",
    });
    const out = await sendMessage(h.deps, account, {
      from: "ana@outlook.com",
      to: ["reply@customer.test"],
      cc: ["boss@customer.test"],
      subject: "Re: Order 7",
      text: "On its way",
      inReplyTo: "<g1@customer.test>",
      references: "<root@customer.test> <g1@customer.test>",
    });
    expect(out).toEqual({ id: "graph-sent" });
    expect(sent[0]).toMatchObject({
      saveToSentItems: true,
      message: {
        subject: "Re: Order 7",
        body: { contentType: "Text", content: "On its way" },
        toRecipients: [{ emailAddress: { address: "reply@customer.test" } }],
        ccRecipients: [{ emailAddress: { address: "boss@customer.test" } }],
        internetMessageHeaders: [
          { name: "In-Reply-To", value: "<g1@customer.test>" },
          { name: "References", value: "<root@customer.test> <g1@customer.test>" },
        ],
      },
    });
    expect(h.calls.at(-1)?.endpoint).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    // A Graph message's synthetic raw still parses into the same sender/thread when a consumer needs RFC 2822.
    const parsed = await parseMail(msg.raw);
    expect([parsed.fromAddress, parsed.inReplyTo, parsed.subject]).toEqual([
      "ana@customer.test",
      "<root@customer.test>",
      "Order 7",
    ]);
  });
});

describe("Composio proxy failures", () => {
  test("never leaks the api key from an HTTP error body", async () => {
    const h = harness(
      () =>
        new Response(`proxy failed for key ${KEY}`, {
          status: 500,
          headers: { "content-type": "text/plain" },
        }),
    );
    const err = await sendMessage(h.deps, accountOf("outlook"), {
      from: "ana@outlook.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).message).not.toContain(KEY);
  });

  test("rejects an HTTP non-2xx answer even when its body is a valid proxy envelope", async () => {
    const h = harness(() => Response.json({ status: 200, data: { id: "would-send" } }, { status: 500 }));
    const err = await sendMessage(h.deps, accountOf("outlook"), {
      from: "ana@outlook.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
  });

  test("rejects a non-2xx status inside a 200 proxy envelope even when its data fits the schema", async () => {
    const h = harness(() => proxy({ id: "would-send" }, 401));
    const err = await sendMessage(h.deps, accountOf("outlook"), {
      from: "ana@outlook.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).message).toContain("401");
  });

  test("sanitizes a key echoed in a failed proxy envelope and rejects malformed responses", async () => {
    const echoed = harness(() => proxy(`denied ${KEY}`, 403));
    const err = await sendMessage(echoed.deps, accountOf("gmail"), {
      from: "ana@gmail.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).message).not.toContain(KEY);

    const malformed = harness(() => Response.json({ status: 200 }));
    const bad = await listMessages(malformed.deps, accountOf("gmail")).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(HttpError);
  });
});
