import { describe, expect, test } from "bun:test";
import { createSealer } from "@vanr/engine/seal";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import type { MailAccountRow } from "./mail";
import {
  listFolders,
  listMessages,
  pollComposioFolder,
  readMessage,
  replyToOfRaw,
  resolveFolderTarget,
  searchMessages,
  sendMessage,
  transmitComposioMail,
} from "./mail-composio";
import { assertValidGraphLink, MAX_PROXY_BYTES, readCappedResponse } from "./mail-composio-wire";
import { parseMail } from "./mime";
import { isMailSendUncertain, MailSendUncertainError } from "./smtp";

const TEST_PROXY_CRED = "composio-test-credential-value";
const TEST_SEAL_INPUT = "test-seal-input-value";
const sealer = createSealer(TEST_SEAL_INPUT, "mail");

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

type ProxyCall = {
  method: string;
  endpoint: string;
  body: unknown;
  binaryBody?: { base64: string; content_type: string };
};
type Handler = (call: ProxyCall) => Response | Promise<Response>;

function harness(handler: Handler) {
  const calls: ProxyCall[] = [];
  const fetchExternal = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        endpoint?: string;
        body?: unknown;
        binary_body?: { base64: string; content_type: string };
      };
      const call: ProxyCall = {
        method: req.method ?? "GET",
        endpoint: req.endpoint ?? "",
        body: req.body,
        ...(req.binary_body ? { binaryBody: req.binary_body } : {}),
      };
      calls.push(call);
      return handler(call);
    },
    { preconnect: () => {} },
  ) as typeof fetch;
  const deps = {
    config: {
      authSecret: TEST_SEAL_INPUT,
      integrations: {
        composio: { apiKey: TEST_PROXY_CRED, apiUrl: "https://composio.test", authConfigs: {} },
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
    parentFolderId?: string;
    replyTo?: { emailAddress: { address: string } }[];
    extraHeaders?: { name: string; value: string }[];
  }) => ({
    id: o.id,
    conversationId: "conv-1",
    parentFolderId: o.parentFolderId ?? "f-inbox",
    subject: o.subject,
    body: { contentType: "text", content: o.text },
    bodyPreview: o.text.slice(0, 80),
    from: { emailAddress: { name: "Customer", address: o.from } },
    toRecipients: [{ emailAddress: { address: "ana@outlook.com" } }],
    ccRecipients: [{ emailAddress: { address: "boss@customer.test" } }],
    replyTo: o.replyTo ?? [{ emailAddress: { address: "reply@customer.test" } }],
    receivedDateTime: "2026-11-14T11:00:00Z",
    internetMessageId: `<${o.id}@customer.test>`,
    internetMessageHeaders: [
      { name: "In-Reply-To", value: "<root@customer.test>" },
      { name: "References", value: "<root@customer.test>" },
      ...(o.extraHeaders ?? []),
    ],
    isRead: o.unread !== true,
    hasAttachments: true,
    attachments: [{ name: "order.pdf" }],
  });

  const wellKnownMap: Record<string, { id: string; displayName: string; wellKnownName: string }> = {
    inbox: { id: "f-inbox", displayName: "Inbox", wellKnownName: "inbox" },
    sentitems: { id: "f-sent", displayName: "Sent Items", wellKnownName: "sentitems" },
    deleteditems: { id: "f-trash", displayName: "Deleted Items", wellKnownName: "deleteditems" },
  };
  const wellKnownReply = (pathname: string) => {
    const m = /\/mailFolders\/([^/]+)$/.exec(pathname);
    if (!m) return null;
    const hit = wellKnownMap[(m[1] ?? "").toLowerCase()];
    return hit ? proxy(hit) : proxy({ error: { code: "ErrorItemNotFound" } }, 404);
  };

  test("lists, searches, reads with headers select, and sends MIME sendMail preserving threading & Auto-Submitted", async () => {
    const sent: ProxyCall[] = [];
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
      const wk = wellKnownReply(url.pathname);
      if (wk) return wk;
      if (url.pathname.endsWith("/mailFolders/f-inbox/messages")) {
        expect(url.searchParams.get("$select")).not.toContain("body");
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
        expect(url.searchParams.get("$select")).toContain("internetMessageHeaders");
        expect(url.searchParams.get("$select")).toContain("parentFolderId");
        expect(url.searchParams.get("$expand")).toContain("attachments($select=");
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
        sent.push(call);
        return Response.json({
          status: 202,
          headers: { "request-id": "req-1" },
          binary_data: null,
          data: "",
        });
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
    const msg = await readMessage(h.deps, account, "g1", { folder: "INBOX" });
    expect(msg).toMatchObject({
      id: "g1",
      parentFolderId: "f-inbox",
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
      autoSubmitted: "auto-replied",
    });
    expect(out).toEqual({ id: null });
    expect(sent[0]?.binaryBody?.content_type).toBe("text/plain");
    const innerB64 = Buffer.from(sent[0]?.binaryBody?.base64 ?? "", "base64").toString("ascii");
    const transmittedRaw = Buffer.from(innerB64, "base64").toString("utf8");
    expect(transmittedRaw).toContain("To: reply@customer.test");
    expect(transmittedRaw).toContain("Cc: boss@customer.test");
    expect(transmittedRaw).toContain("In-Reply-To: <g1@customer.test>");
    expect(transmittedRaw).toContain("References: <root@customer.test> <g1@customer.test>");
    expect(transmittedRaw).toContain("Auto-Submitted: auto-replied");
    expect(h.calls.at(-1)?.endpoint).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    const parsed = await parseMail(msg.raw);
    expect([parsed.fromAddress, parsed.inReplyTo, parsed.subject]).toEqual([
      "ana@customer.test",
      "<root@customer.test>",
      "Order 7",
    ]);
  });

  test("rejects folder mismatch, wrong returned id, path traversal, unknown folder, and off-origin links", async () => {
    const h = harness((call) => {
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/mailFolders")) {
        return proxy({
          value: [
            { id: "f-inbox", displayName: "Inbox", wellKnownName: "inbox" },
            { id: "f-sent", displayName: "Sent Items", wellKnownName: "sentitems" },
            { id: "f-trash", displayName: "Deleted Items", wellKnownName: "deleteditems" },
          ],
        });
      }
      const wk = wellKnownReply(url.pathname);
      if (wk) return wk;
      if (url.pathname.endsWith("/messages/wrong-folder")) {
        return proxy(
          graphMessage({
            id: "wrong-folder",
            parentFolderId: "f-sent",
            subject: "S",
            from: "a@b.test",
            text: "x",
          }),
        );
      }
      if (url.pathname.endsWith("/messages/wrong-id")) {
        return proxy(
          graphMessage({
            id: "other-id",
            parentFolderId: "f-inbox",
            subject: "S",
            from: "a@b.test",
            text: "x",
          }),
        );
      }
      return new Response("not found", { status: 404 });
    });
    const account = accountOf("outlook");
    await expect(readMessage(h.deps, account, "wrong-folder", { folder: "INBOX" })).rejects.toMatchObject({
      code: "mail.not_in_folder",
    });
    await expect(readMessage(h.deps, account, "wrong-id", { folder: "INBOX" })).rejects.toBeInstanceOf(
      HttpError,
    );
    for (const badId of ["..", ".", "../secret", "a/b", "a\\b", "a%2fb", "a?x=1", "a#frag"]) {
      await expect(readMessage(h.deps, account, badId)).rejects.toMatchObject({ code: "invalid_request" });
    }
    for (const badFolder of ["..", ".", "../messages", "a/b", "a\\b", "a%2fb", "a?x=1"]) {
      await expect(resolveFolderTarget(h.deps, account, badFolder)).rejects.toMatchObject({
        code: "invalid_request",
      });
    }
    await expect(resolveFolderTarget(h.deps, account, "NonExistent")).rejects.toMatchObject({
      code: "mail.folder_not_found",
    });
    expect(() => assertValidGraphLink("https://evil.test/v1.0/me/messages")).toThrow(HttpError);
    expect(await resolveFolderTarget(h.deps, account, "f-trash")).toMatchObject({
      id: "f-trash",
      isTrash: true,
    });
    expect(await resolveFolderTarget(h.deps, account, " Deleted Items ")).toMatchObject({
      id: "f-trash",
      isTrash: true,
    });
  });

  test("strictly rejects ambiguous Reply-To headers and conflicting Graph replyTo values", async () => {
    expect(replyToOfRaw("Reply-To: a@ok.test\r\nReply-To: b@evil.test\r\n\r\nhi")).toBeNull();
    expect(replyToOfRaw("Reply-To: a@ok.test, b@evil.test\r\n\r\nhi")).toBeNull();
    expect(replyToOfRaw("Reply-To: team: a@ok.test;\r\n\r\nhi")).toBeNull();
    expect(replyToOfRaw("Reply-To: Support <support@ok.test>\r\n\r\nhi")).toBe("support@ok.test");
    const h = harness(() =>
      proxy(
        graphMessage({
          id: "g-conflict",
          subject: "Conflict",
          from: "a@ok.test",
          text: "x",
          replyTo: [{ emailAddress: { address: "one@ok.test" } }],
          extraHeaders: [{ name: "Reply-To", value: "two@evil.test" }],
        }),
      ),
    );
    const conflictMsg = await readMessage(h.deps, accountOf("outlook"), "g-conflict");
    expect(conflictMsg.replyTo).toBeNull();
  });
});

describe("Composio proxy failures", () => {
  test("accepts documented envelope with headers and binary_data while rejecting missing data", async () => {
    const h = harness((call) => {
      if (call.endpoint.includes("/labels")) {
        return Response.json({
          status: 200,
          headers: { "content-type": "application/json" },
          binary_data: { url: "https://cdn.composio.test/x", size: 0 },
          data: { labels: [{ id: "INBOX", name: "INBOX", type: "system" }] },
        });
      }
      return Response.json({ status: 200 });
    });
    expect(await listFolders(h.deps, accountOf("gmail"))).toEqual([
      { name: "INBOX", special: "inbox", roles: ["inbox"] },
    ]);
    await expect(listMessages(h.deps, accountOf("gmail"))).rejects.toBeInstanceOf(HttpError);
  });

  test("never leaks Bearer tokens, upstream bodies, headers, or api keys in errors", async () => {
    const bearer = "eyJhbGciOiJIUzI1NiJ9.secretpayload.sig";
    const hHttp = harness(
      () =>
        new Response(`upstream failed Authorization: Bearer ${bearer} key=${TEST_PROXY_CRED}`, {
          status: 500,
          headers: { "content-type": "text/plain", authorization: `Bearer ${bearer}` },
        }),
    );
    const err1 = await listFolders(hHttp.deps, accountOf("outlook")).catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(HttpError);
    expect((err1 as HttpError).message).toBe("Composio proxy returned HTTP 500");
    expect((err1 as HttpError).message).not.toContain(bearer);
    expect((err1 as HttpError).message).not.toContain(TEST_PROXY_CRED);

    const hInner = harness(() =>
      Response.json({
        status: 401,
        headers: { "www-authenticate": `Bearer ${bearer}` },
        data: { error: `Authorization: Bearer ${bearer} ${TEST_PROXY_CRED}` },
      }),
    );
    const err2 = await listFolders(hInner.deps, accountOf("gmail")).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(HttpError);
    expect((err2 as HttpError).message).toBe("Composio proxy returned provider status 401");
    expect((err2 as HttpError).message).not.toContain(bearer);
    expect((err2 as HttpError).message).not.toContain(TEST_PROXY_CRED);
  });

  test("rejects an HTTP non-2xx answer even when its body is a valid proxy envelope", async () => {
    const h = harness(() => Response.json({ status: 200, data: { id: "would-send" } }, { status: 500 }));
    const err = await sendMessage(h.deps, accountOf("outlook"), {
      from: "ana@outlook.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailSendUncertainError);
    expect(isMailSendUncertain(err)).toBe(true);
  });

  test("classifies ambiguous sends as uncertain while definitive 4xx rejections are not uncertain", async () => {
    const netFail = harness(() => {
      throw new TypeError("socket hang up");
    });
    const eNet = await sendMessage(netFail.deps, accountOf("gmail"), {
      from: "ana@gmail.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(isMailSendUncertain(eNet)).toBe(true);

    const badJson = harness(() => new Response("not-json", { status: 200 }));
    const eJson = await sendMessage(badJson.deps, accountOf("gmail"), {
      from: "ana@gmail.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(isMailSendUncertain(eJson)).toBe(true);

    const def401 = harness(() => proxy({ id: "would-send" }, 401));
    const e401 = await sendMessage(def401.deps, accountOf("outlook"), {
      from: "ana@outlook.com",
      to: ["a@b.test"],
      subject: "x",
      text: "y",
    }).catch((e: unknown) => e);
    expect(e401).toBeInstanceOf(HttpError);
    expect(isMailSendUncertain(e401)).toBe(false);
    expect((e401 as HttpError).message).toContain("401");
  });

  test("enforces streaming byte cap, rejects envelope tampering, and preserves threadId + Auto-Submitted", async () => {
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_PROXY_BYTES + 1));
        controller.close();
      },
    });
    await expect(readCappedResponse(new Response(oversized), MAX_PROXY_BYTES)).rejects.toThrow("size limit");

    const captured: ProxyCall[] = [];
    const h = harness((call) => {
      captured.push(call);
      return proxy({ id: "sent-9" });
    });
    const acct = accountOf("gmail");
    const tampered = "From: ana@gmail.com\r\nTo: team:buyer@sample.test;\r\nSubject: X\r\n\r\nhi";
    await expect(
      transmitComposioMail(h.deps, acct, { from: "ana@gmail.com", to: ["buyer@sample.test"] }, tampered),
    ).rejects.toMatchObject({ code: "invalid_mail_header" });
    const withBcc =
      "From: ana@gmail.com\r\nTo: buyer@sample.test\r\nBcc: spy@evil.test\r\nSubject: X\r\n\r\nhi";
    await expect(
      transmitComposioMail(h.deps, acct, { from: "ana@gmail.com", to: ["buyer@sample.test"] }, withBcc),
    ).rejects.toMatchObject({ code: "invalid_mail_header" });
    const mismatch = "From: ana@gmail.com\r\nTo: evil@sample.test\r\nSubject: X\r\n\r\nhi";
    await expect(
      transmitComposioMail(h.deps, acct, { from: "ana@gmail.com", to: ["buyer@sample.test"] }, mismatch),
    ).rejects.toMatchObject({ code: "invalid_mail_header" });
    expect(captured).toHaveLength(0);

    const validRaw =
      "From: ana@gmail.com\r\nTo: buyer@sample.test\r\nSubject: Re: Hi\r\nAuto-Submitted: auto-replied\r\n\r\nAuto reply";
    await transmitComposioMail(h.deps, acct, { from: "ana@gmail.com", to: ["buyer@sample.test"] }, validRaw, {
      threadId: "th-42",
    });
    const sendBody = captured[0]?.body as { raw: string; threadId?: string };
    expect(sendBody.threadId).toBe("th-42");
    expect(Buffer.from(sendBody.raw, "base64url").toString("utf8")).toContain("Auto-Submitted: auto-replied");
  });

  test("paginates Gmail bursts over 100, isolates metadata errors, and skips old mail below watermark", async () => {
    const h = harness((call) => {
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/profile"))
        return proxy({ emailAddress: "ana@gmail.com", historyId: "100" });
      if (url.pathname.endsWith("/messages")) {
        const page = url.searchParams.get("pageToken");
        if (!page) {
          return proxy({
            messages: Array.from({ length: 100 }, (_, i) => ({ id: `p1_${i}` })),
            nextPageToken: "page2",
          });
        }
        return proxy({
          messages: [{ id: "p2_0" }, { id: "p2_fail" }, { id: "old_msg" }],
        });
      }
      const id = url.pathname.split("/").at(-1) ?? "";
      if (id === "p2_fail") return new Response("boom", { status: 500 });
      const ts = id === "old_msg" ? "2026-11-10T00:00:00Z" : "2026-11-14T12:05:00Z";
      return proxy({
        id,
        labelIds: ["INBOX"],
        payload: {
          headers: [
            { name: "From", value: "a@b.test" },
            { name: "Subject", value: id },
            { name: "Date", value: ts },
          ],
        },
      });
    });
    const batch = await pollComposioFolder(h.deps, accountOf("gmail"), "INBOX", {
      accountId: "mail_gmail",
      folder: "INBOX",
      uidValidity: null,
      lastUid: Date.parse("2026-11-14T12:00:00Z"),
      watermarkMs: Date.parse("2026-11-14T12:00:00Z"),
      seenAtWatermark: [],
    });
    expect(batch.items).toHaveLength(101);
    expect(batch.failedIds).toEqual(["p2_fail"]);
    expect(batch.items.some((m) => m.id === "old_msg")).toBe(false);

    // Gmail historyId 404 falls back cleanly to temporal watermark query.
    const hHist = harness((call) => {
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/profile"))
        return proxy({ emailAddress: "ana@gmail.com", historyId: "200" });
      if (url.pathname.endsWith("/history")) return proxy({ error: "expired" }, 404);
      if (url.pathname.endsWith("/messages")) return proxy({ messages: [{ id: "fb1" }] });
      return proxy({
        id: "fb1",
        labelIds: ["INBOX"],
        payload: {
          headers: [
            { name: "From", value: "a@b.test" },
            { name: "Subject", value: "Recovered" },
            { name: "Date", value: "2026-11-14T12:10:00Z" },
          ],
        },
      });
    });
    const fbBatch = await pollComposioFolder(hHist.deps, accountOf("gmail"), "INBOX", {
      accountId: "mail_gmail",
      folder: "INBOX",
      uidValidity: null,
      lastUid: Date.parse("2026-11-14T12:00:00Z"),
      watermarkMs: Date.parse("2026-11-14T12:00:00Z"),
      seenAtWatermark: [],
      historyId: "999",
    });
    expect(fbBatch.items.map((m) => m.id)).toEqual(["fb1"]);

    // Graph delta bootstrap, nextLink continuation, and 410 recovery.
    const seenEndpoints: string[] = [];
    const hDelta = harness((call) => {
      seenEndpoints.push(call.endpoint);
      const url = new URL(call.endpoint);
      if (url.pathname.endsWith("/mailFolders/inbox")) {
        return proxy({ id: "f-inbox", displayName: "Caixa de Entrada" });
      }
      if (url.pathname.endsWith("/mailFolders/deleteditems")) {
        return proxy({ id: "f-trash", displayName: "Itens Excluídos" });
      }
      if (url.searchParams.get("$deltatoken") === "old") return proxy({ error: "gone" }, 410);
      if (url.pathname.includes("/delta")) {
        if (url.searchParams.get("$skiptoken") === "p2") {
          return proxy({
            value: [
              {
                id: "g-d2",
                parentFolderId: "f-inbox",
                subject: "Delta2",
                from: { emailAddress: { address: "a@b.test" } },
                receivedDateTime: "2026-11-14T12:12:00Z",
                isRead: false,
              },
            ],
            "@odata.deltaLink":
              "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=fresh",
          });
        }
        return proxy({
          value: [
            {
              id: "g-d1",
              parentFolderId: "f-inbox",
              subject: "Delta1",
              from: { emailAddress: { address: "a@b.test" } },
              receivedDateTime: "2026-11-14T12:10:00Z",
              isRead: false,
            },
          ],
          ...(url.searchParams.get("$deltatoken") === "fresh"
            ? {
                "@odata.deltaLink":
                  "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=next",
              }
            : {
                "@odata.nextLink":
                  "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$skiptoken=p2",
              }),
        });
      }
      return new Response("unexpected", { status: 404 });
    });
    const gFb = await pollComposioFolder(
      hDelta.deps,
      accountOf("outlook"),
      "INBOX",
      {
        accountId: "mail_outlook",
        folder: "INBOX",
        uidValidity: null,
        lastUid: 1000,
        watermarkMs: 1000,
        seenAtWatermark: [],
        deltaLink: "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=old",
      },
      { maxItems: 1 },
    );
    expect(gFb.items.map((m) => m.id)).toEqual(["g-d1"]);
    expect(gFb.deltaNextLink).toContain("$skiptoken=p2");
    expect(seenEndpoints.some((e) => e.includes("/messages/delta?$select="))).toBe(true);
    const gNext = await pollComposioFolder(hDelta.deps, accountOf("outlook"), "INBOX", {
      accountId: "mail_outlook",
      folder: "INBOX",
      uidValidity: null,
      lastUid: 1000,
      watermarkMs: 1000,
      seenAtWatermark: [],
      deltaNextLink: gFb.deltaNextLink,
    });
    expect(gNext.items.map((m) => m.id)).toEqual(["g-d2"]);
    expect(gNext.deltaLink).toContain("$deltatoken=fresh");
    await pollComposioFolder(hDelta.deps, accountOf("outlook"), "INBOX", {
      accountId: "mail_outlook",
      folder: "INBOX",
      uidValidity: null,
      lastUid: 1000,
      watermarkMs: 1000,
      seenAtWatermark: [],
      deltaLink: gNext.deltaLink,
    });
    expect(seenEndpoints.at(-1)).toContain("$deltatoken=fresh");
  });
});
