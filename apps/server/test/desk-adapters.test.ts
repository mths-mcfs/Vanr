import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createServer, connect as netConnect, type Server } from "node:net";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { WorkspaceMember } from "../src/context";
import {
  configureDeskLimitsForTest,
  pollDeskEmailBridges,
  recoverPendingDeskDeliveries,
} from "../src/integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import { isSenderAuthenticated, parseRawHeaders, resolveMailAuthTrust } from "../src/integrations/desk-email";
import { connectImap } from "../src/integrations/mail";
import { buildMail, parseMail } from "../src/integrations/mime";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, seedWorkspace } from "./seed";

const synth = (...p: string[]) => p.join("-");
const sig = (sec: string, body: string) =>
  `sha256=${createHmac("sha256", sec).update(Buffer.from(body, "utf8")).digest("hex")}`;

let server: RunningServer;
let model: ScriptedDesk;
let skewMs = 0;
const calls: { url: string; headers: Headers; body: string }[] = [];
const fakeFetch: typeof fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, headers: new Headers(init?.headers), body });
    return Response.json({ ok: true });
  },
  { preconnect: () => {} },
);

const post = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const postSig = (url: string, sec: string, body: string) =>
  post(url, body, { "x-hub-signature-256": sig(sec, body) });
const msgRow = async (id: string) =>
  (await server.deps.db.select().from(schema.externalMessages).where(eq(schema.externalMessages.id, id)))[0];
const brRow = async (id: string) =>
  (await server.deps.db.select().from(schema.externalBridges).where(eq(schema.externalBridges.id, id)))[0];
const convRows = (id: string) =>
  server.deps.db
    .select()
    .from(schema.externalConversations)
    .where(eq(schema.externalConversations.bridgeId, id));
const pollMail = () => {
  skewMs += 61_000;
  return pollDeskEmailBridges(server.deps);
};

let seq = 0;
async function team() {
  const n = ++seq;
  const admin = await signedIn(server, "Ana", `ana${n}@adapters.test`);
  const { workspaceId, general } = await seedWorkspace(server, admin);
  const member = await memberOf(server, workspaceId, "Beto", `beto${n}@adapters.test`);
  const agent = await seedAgent(server, workspaceId, admin, `lia${n}`, [general]);
  const w = ws(workspaceId);
  const me: WorkspaceMember = { workspaceId, userId: admin.user.id, role: "owner", handle: "ana" };
  // Auto-reply runs only on a bridge bound to a sector; no debounce, so `settle` sees the reply at once.
  const bound = { sectorId: await seedDeskSector(server, workspaceId), deskConfig: { debounceMs: 0 } };
  const mk = (body: Record<string, unknown>) => call(admin, "POST", `${w}/desk/bridges`, body);
  const mkMail = (mailConnectionId?: string, extra?: Record<string, unknown>) =>
    mk({
      platform: "email",
      provider: "email_imap",
      label: "Mail",
      ...(mailConnectionId ? { mailConnectionId } : {}),
      ...extra,
    });
  const patchBr = (id: string, body: Record<string, unknown>) =>
    call(admin, "PATCH", `${w}/desk/bridges/${id}`, body);
  const send = (cid: string, direction: "outbound" | "internal_note", body: string) =>
    call(member, "POST", `${w}/desk/conversations/${cid}/messages`, { direction, body });
  const sendRow = async (cid: string, body: string) => {
    const r = await send(cid, "outbound", body);
    await settle(server);
    return msgRow(r.body.message.id);
  };
  const retry = (cid: string, mid: string) =>
    call(member, "POST", `${w}/desk/conversations/${cid}/messages/${mid}/retry`);
  const msgsOf = async (cid: string) =>
    (await call(member, "GET", `${w}/desk/conversations/${cid}/messages`)).body.messages as {
      externalMessageId: string | null;
      body: string;
      attachments: { url?: string }[];
    }[];
  return {
    w,
    workspaceId,
    admin,
    member,
    agent,
    me,
    bound,
    mk,
    mkMail,
    patchBr,
    send,
    sendRow,
    retry,
    msgsOf,
  };
}

const mails: FakeMailServer[] = [];
const servers: Server[] = [];
const startMail = async (opts?: Parameters<typeof startFakeMail>[0]) => {
  const m = await startFakeMail(opts);
  mails.push(m);
  return m;
};
const connectMail = (
  me: WorkspaceMember,
  m: FakeMailServer,
  address = m.user,
  imapPort = m.imapPort,
  smtpPort = m.smtpPort,
) =>
  connectImap(server.deps, me, {
    preset: "other",
    address,
    username: m.user,
    password: m.password,
    imapHost: m.host,
    imapPort,
    smtpHost: m.host,
    smtpPort,
  });

let mailSeq = 0;
const addrOf = (from: string) => (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
type DeliverOpts = {
  to?: string;
  id?: string;
  inReplyTo?: string | null;
  references?: string | null;
  extra?: string[];
  auth?: boolean | string;
  rawWire?: boolean;
};
function deliver(m: FakeMailServer, from: string, subject: string, text: string, o?: DeliverOpts) {
  const built = buildMail({
    from,
    to: [o?.to ?? m.user],
    subject,
    text,
    date: new Date(),
    messageId: o?.id ?? `<in-${++mailSeq}@client.test>`,
    inReplyTo: o?.inReplyTo ?? null,
    references: o?.references ?? null,
  });
  const addr = addrOf(from);
  const dom = addr.slice(addr.lastIndexOf("@") + 1);
  const a = o?.auth ?? true;
  const authHdr =
    a === true
      ? [`Authentication-Results: mx.test; dmarc=pass header.from=${dom}; dkim=pass header.d=${dom}`]
      : typeof a === "string"
        ? [a]
        : [];
  const pre = [...authHdr, ...(o?.extra ?? [])];
  const raw = pre.length ? `${pre.join("\r\n")}\r\n${built}` : built;
  if (o?.rawWire) {
    const box = m.folders.get("INBOX");
    if (!box) throw new Error("missing INBOX");
    box.messages.push({ uid: box.nextUid++, flags: [], raw, encoding: "latin1", date: new Date() });
    return;
  }
  m.deliver("INBOX", raw);
}

const onLines = (sock: import("node:net").Socket, fn: (line: string) => void) => {
  let buf = "";
  sock.on("data", (c: Buffer) => {
    buf += c.toString("utf8");
    for (let at = buf.indexOf("\r\n"); at >= 0; at = buf.indexOf("\r\n")) {
      fn(buf.slice(0, at));
      buf = buf.slice(at + 2);
    }
  });
};

function tcpProxy(port: number, wire: (c: import("node:net").Socket, u: import("node:net").Socket) => void) {
  const p = createServer((c) => {
    const u = netConnect({ host: "127.0.0.1", port });
    wire(c, u);
    for (const ev of ["close", "error"] as const) {
      c.on(ev, () => u.destroy());
      u.on(ev, () => c.destroy());
    }
  });
  servers.push(p);
  return new Promise<number>((r) =>
    p.listen(0, "127.0.0.1", () => r((p.address() as { port: number }).port)),
  );
}

const imapFaultProxy = (
  port: number,
  h: { failList?: () => boolean; rewriteFetch?: (s: string) => string },
) =>
  tcpProxy(port, (c, u) => {
    onLines(c, (line) => {
      const p = line.split(" ");
      if (h.failList?.() && p[1]?.toUpperCase() === "LIST")
        c.write(`${p[0]} BAD simulated post-send LIST failure\r\n`);
      else if (h.rewriteFetch && p[1]?.toUpperCase() === "UID" && p[2]?.toUpperCase() === "FETCH" && p[3]) {
        p[3] = h.rewriteFetch(p[3]);
        u.write(`${p.join(" ")}\r\n`);
      } else u.write(`${line}\r\n`);
    });
    u.on("data", (d) => c.write(d));
  });

const smtpFaultProxy = (port: number, mode: () => "ok" | "dropAck" | "temp451" | "perm550") =>
  tcpProxy(port, (c, u) => {
    let [inData, sawDot, cBuf] = [false, false, ""];
    c.on("data", (d: Buffer) => {
      cBuf += d.toString("utf8");
      for (;;) {
        if (inData) {
          const end = cBuf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          u.write(cBuf.slice(0, end + 5));
          cBuf = cBuf.slice(end + 5);
          [inData, sawDot] = [false, true];
          continue;
        }
        const at = cBuf.indexOf("\r\n");
        if (at < 0) return;
        const line = cBuf.slice(0, at);
        cBuf = cBuf.slice(at + 2);
        const m = mode();
        if ((m === "temp451" || m === "perm550") && line.toUpperCase().startsWith("RCPT TO:")) {
          c.write(m === "temp451" ? "451 Temporary local problem\r\n" : "550 no such user\r\n");
          continue;
        }
        if (line.toUpperCase() === "DATA") inData = true;
        u.write(`${line}\r\n`);
      }
    });
    onLines(u, (line) => {
      if (sawDot && mode() === "dropAck" && line.startsWith("250")) {
        sawDot = false;
        c.destroy();
        u.destroy();
      } else c.write(`${line}\r\n`);
    });
  });

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    now: () => new Date(Date.now() + skewMs),
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);
afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);
beforeEach(() => {
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000, mailPollMs: 60_000 });
  calls.length = 0;
});
afterEach(async () => {
  for (const m of mails.splice(0)) m.stop();
  for (const s of servers.splice(0)) s.close();
  await server.deps.db
    .update(schema.externalBridges)
    .set({ enabled: false })
    .where(eq(schema.externalBridges.provider, "email_imap"));
});

describe("Instagram & Facebook Messenger direct adapters", () => {
  const SPECS = [
    ["instagram", "instagram_meta", "instagram", "page", "graph.instagram.com", "ig:", "id,username", false],
    ["facebook", "messenger_meta", "page", "instagram", "graph.facebook.com", "fb:", "id,name", true],
  ] as const;

  for (const [platform, provider, obj, wrongObj, host, pfx, fields, msgType] of SPECS) {
    test(
      `${provider}: default baseUrl, required App Secret, destination checks, send, rotation & epoch switch`,
      async () => {
        const defBase = `https://${host}/v21.0`;
        const t = await team();
        const [tok1, tok2] = [synth(platform, "tok", "v1"), synth(platform, "tok", "v2")];
        const [whSec, whSec2, verTok] = [
          synth(platform, "wh", "sec", "0001"),
          synth(platform, "wh", "sec", "0002"),
          synth(platform, "ver", "tok", "0001"),
        ];
        const baseIn = { platform, provider, label: platform, accountRef: "acct-100", apiToken: tok1 };

        // Meta requires an explicit provider-issued App Secret (never auto-generated locally).
        const noSec = await t.mk(baseIn);
        expect([noSec.status, noSec.body.error?.params?.field]).toEqual([400, "webhookSecret"]);

        // Omitting baseUrl selects the coherent Meta API host (graph.instagram.com vs graph.facebook.com).
        const cr = await t.mk({
          ...baseIn,
          webhookSecret: whSec,
          verifyToken: verTok,
          autoReplyEnabled: true,
          allowlist: ["user-42"],
          ...t.bound,
        });
        const bid: string = cr.body.bridge.id;
        const hook = `${server.url}/api/v1/webhooks/bridges/${bid}`;
        expect([cr.status, cr.body.bridge.baseUrl]).toEqual([201, defBase]);
        expect(cr.body).toMatchObject({
          tokenizedWebhookUrl: null,
          webhookSecret: whSec,
          verifyToken: verTok,
        });

        const testRes = await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/test`);
        expect(testRes.body).toEqual({ ok: true, status: 200, message: "Connection verified" });
        expect(calls.at(-1)?.url).toBe(`${defBase}/acct-100?fields=${fields}`);
        expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${tok1}`);

        const chal = (tok: string, c: string) =>
          fetch(`${hook}?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=${c}`);
        expect((await chal("bad", "c1")).status).toBe(403);
        const okVer = await chal(verTok, "chal_ok");
        expect([okVer.status, await okVer.text()]).toEqual([200, "chal_ok"]);

        const wrap = (id: string | null, messaging: Record<string, unknown>[], o: string | null = obj) =>
          JSON.stringify({
            ...(o !== null ? { object: o } : {}),
            entry: [{ ...(id !== null ? { id } : {}), time: 1700000000, messaging }],
          });
        const ev = (sId: string, rId: string, extra: Record<string, unknown>) => ({
          sender: { id: sId },
          recipient: { id: rId },
          ...extra,
        });
        const msg = (mid: string, text = "x", rId = "acct-100") =>
          ev("user-42", rId, { message: { mid, text } });

        const sample = wrap("acct-100", [msg("m-s", "hi")]);
        expect((await post(hook, sample, { "x-hub-signature-256": "sha256=deadbeef" })).status).toBe(401);
        expect((await postSig(`${hook}/${whSec}`, whSec, sample)).status).toBe(401);

        // Echo, delivery, read, and reaction events MUST be ignored (zero conversations, zero loops).
        calls.length = 0;
        for (const item of [
          ev("acct-100", "user-42", { message: { mid: "m-echo", is_echo: true, text: "bot" } }),
          ev("user-42", "acct-100", { delivery: { mids: ["m-1"], watermark: 1 } }),
          ev("user-42", "acct-100", { read: { watermark: 2 } }),
          ev("user-42", "acct-100", { reaction: { mid: "m-1", action: "react" } }),
        ]) {
          const r = await postSig(hook, whSec, wrap("acct-100", [item]));
          expect([r.status, ((await r.json()) as { ignored?: boolean }).ignored]).toEqual([200, true]);
        }
        await settle(server);
        expect([await convRows(bid), calls]).toEqual([[], []]);

        // Strict destination admission: missing/wrong object (400), missing/wrong entry.id & recipient.id (403).
        for (const bad of [wrap("acct-100", [msg("m-no")], null), wrap("acct-100", [msg("m-wo")], wrongObj)])
          expect((await postSig(hook, whSec, bad)).status).toBe(400);
        for (const bad of [
          wrap(null, [msg("m-ne")]),
          wrap("acct-999", [msg("m-we")]),
          wrap("acct-100", [msg("m-wr", "x", "acct-999")]),
        ]) {
          const r = await postSig(hook, whSec, bad);
          expect([r.status, ((await r.json()) as { error?: { code?: string } }).error?.code]).toEqual([
            403,
            "desk.account_mismatch",
          ]);
        }

        // Valid inbound message -> stable ig:/fb: key, auto-reply, idempotent retry.
        const inBody = wrap("acct-100", [msg("m1", "[[reply:Hi!]]")]);
        const inRes = await postSig(hook, whSec, inBody);
        const { conversationId: cid1 } = (await inRes.json()) as { conversationId: string };
        expect(inRes.status).toBe(202);
        await settle(server);
        expect((await convRows(bid))[0]).toMatchObject({
          externalKey: `${pfx}user-42`,
          contactHandle: "user-42",
        });
        const dup = await (await postSig(hook, whSec, inBody)).json();
        expect(dup).toMatchObject({ ok: true, duplicate: true, conversationId: cid1 });

        // Attachment-only message falls back to summary and strips unsafe URLs.
        const atts = [
          { type: "image", payload: { url: "https://cdn.example/p.jpg", title: "Receipt" } },
          { type: "file", payload: { url: "javascript:alert(1)", title: "Bad" } },
        ];
        const attBody = wrap("acct-100", [
          ev("user-42", "acct-100", { message: { mid: "m-a1", attachments: atts } }),
        ]);
        await postSig(hook, whSec, attBody);
        await settle(server);
        const attMsg = (await t.msgsOf(cid1)).find((m) => m.externalMessageId === "m-a1");
        expect(attMsg?.body).toBe("[image: Receipt] [file: Bad]");
        expect(attMsg?.attachments.map((a) => a.url)).toEqual(["https://cdn.example/p.jpg", undefined]);

        // Outbound Graph API send hits the provider's default host and payload shape.
        calls.length = 0;
        expect((await t.send(cid1, "outbound", "Manual reply")).status).toBe(201);
        await settle(server);
        expect([calls.length, calls[0]?.url]).toEqual([1, `${defBase}/acct-100/messages`]);
        expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${tok1}`);
        const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
        expect(sent).toMatchObject({ recipient: { id: "user-42" }, message: { text: "Manual reply" } });
        expect(sent.messaging_type).toBe(msgType ? "RESPONSE" : undefined);

        // Destination switch rejects apiToken reuse AND missing/reused Meta webhookSecret; bumps epoch with replacement.
        for (const [patch, field] of [
          [{ accountRef: "acct-200", apiToken: tok1, webhookSecret: whSec2 }, "apiToken"],
          [{ accountRef: "acct-200", apiToken: tok2 }, "webhookSecret"],
          [{ accountRef: "acct-200", apiToken: tok2, webhookSecret: whSec }, "webhookSecret"],
        ] as const) {
          const r = await t.patchBr(bid, patch);
          expect([r.status, r.body.error?.params?.field]).toEqual([400, field]);
        }
        const sw = await t.patchBr(bid, { accountRef: "acct-200", apiToken: tok2, webhookSecret: whSec2 });
        expect([sw.status, sw.body.bridge.destinationEpoch, sw.body.webhookSecret]).toEqual([200, 2, whSec2]);
        expect(sw.body.verifyToken !== verTok).toBe(true);
        expect((await chal(verTok, "old")).status).toBe(403);
        const okNew = await chal(sw.body.verifyToken, "ok");
        expect([okNew.status, await okNew.text()]).toEqual([200, "ok"]);

        // Empty-body rotate-secret rotates verifyToken only and preserves Meta's App Secret (whSec2).
        const rot = await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/rotate-secret`, {});
        expect([rot.status, rot.body.webhookSecret]).toEqual([200, ""]);
        expect(rot.body.verifyToken !== sw.body.verifyToken).toBe(true);
        expect([
          (await chal(sw.body.verifyToken, "old")).status,
          (await chal(rot.body.verifyToken, "ok")).status,
        ]).toEqual([403, 200]);

        const ep2 = wrap("acct-200", [msg("m-e2", "Epoch 2", "acct-200")]);
        expect((await postSig(hook, whSec, ep2)).status).toBe(401);
        const ep2Json = (await (await postSig(hook, whSec2, ep2)).json()) as { conversationId: string };
        expect(ep2Json.conversationId).not.toBe(cid1);
        expect((await t.send(cid1, "outbound", "stale")).status).toBe(409);
      },
      SERVER_TEST_MS,
    );
  }
});

describe("Email (email_imap) direct IMAP/SMTP adapter", () => {
  test(
    "a burst of 3 IMAP messages in one conversation coalesces into one desk-runtime turn and one reply",
    async () => {
      const t = await team();
      const mail = await startMail();
      const acct = await connectMail(t.me, mail);
      const cr = await t.mkMail(acct.id, {
        accountRef: "mx.test",
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
        sectorId: t.bound.sectorId,
        deskConfig: { debounceMs: 300 },
      });
      expect(cr.status).toBe(201);
      const bid: string = cr.body.bridge.id;
      await pollMail();
      const asked = model.requests.length;
      deliver(mail, "joao@client.test", "Burst", "Hi, first part", { id: "<burst-1@c.test>" });
      deliver(mail, "joao@client.test", "Re: Burst", "second part", {
        id: "<burst-2@c.test>",
        inReplyTo: "<burst-1@c.test>",
      });
      deliver(mail, "joao@client.test", "Re: Burst", "[[reply:One reply for the burst]]", {
        id: "<burst-3@c.test>",
        inReplyTo: "<burst-1@c.test>",
      });
      expect(await pollMail()).toBe(3);
      await settle(server);
      const rows = await convRows(bid);
      expect(rows).toHaveLength(1);
      const turns = model.requests.slice(asked);
      expect(turns).toHaveLength(1);
      expect(JSON.stringify(turns[0]?.messages)).toContain("second part");
      expect(mail.sent).toHaveLength(1);
      expect((await parseMail(mail.sent[0]?.raw ?? "")).text).toContain("One reply for the burst");
    },
    SERVER_TEST_MS,
  );

  test(
    "validation, testDeskBridge, webhook rejection, baseline poll, idempotent re-poll & loop/bounce filtering",
    async () => {
      const [t, other] = [await team(), await team()];
      const mail = await startMail();
      const [acct, otherAcct] = [await connectMail(t.me, mail), await connectMail(other.me, mail)];
      const [compId, staleId, now] = [newId("mail"), newId("mail"), new Date()];
      const baseMc = { workspaceId: t.workspaceId, label: "x", createdAt: now, updatedAt: now };
      await server.deps.db.insert(schema.mailConnections).values([
        { ...baseMc, id: compId, provider: "gmail", via: "composio", address: "c@a.test", status: "active" },
        {
          ...baseMc,
          id: staleId,
          provider: "other",
          via: "imap",
          address: "i@a.test",
          status: "reauth_required",
        },
      ]);

      const compMk = await t.mkMail(compId);
      expect(compMk.status).toBe(201);
      await t.patchBr(compMk.body.bridge.id, { enabled: false });
      const badMk = [await t.mkMail(), await t.mkMail(otherAcct.id), await t.mkMail(staleId)];
      expect(badMk.map((r) => r.status)).toEqual([400, 404, 400]);

      const cr = await t.mkMail(acct.id);
      const bid: string = cr.body.bridge.id;
      expect(cr.status).toBe(201);
      expect(cr.body).toMatchObject({ tokenizedWebhookUrl: null, verifyToken: null });
      expect(cr.body.bridge).toMatchObject({
        platform: "email",
        provider: "email_imap",
        mailConnectionId: acct.id,
        webhookUrl: "",
        webhookSecretConfigured: false,
      });
      const hook = `${server.url}/api/v1/webhooks/bridges/${bid}`;
      const rejStatus = [
        (await post(hook, "{}")).status,
        (await fetch(`${hook}?hub.mode=subscribe`)).status,
        (await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/rotate-secret`, {})).status,
      ];
      expect(rejStatus).toEqual([404, 404, 400]);
      expect((await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/test`)).body).toMatchObject({
        ok: true,
        status: 200,
      });

      // First poll baselines existing mail without backfilling.
      deliver(mail, "old@client.test", "Old", "Skip");
      expect([await pollMail(), (await convRows(bid)).length]).toEqual([0, 0]);
      expect((await brRow(bid))?.mailCursorJson).toMatchObject({
        accountId: acct.id,
        folder: "INBOX",
        lastUid: 1,
      });

      // Ignore self-sent, Auto-Submitted, Precedence: bulk, bounce, spoofed From; ingest 1 genuine email.
      deliver(mail, mail.user, "Self", "loop");
      deliver(mail, "ooo@client.test", "OOO", "away", { extra: ["Auto-Submitted: auto-replied"] });
      deliver(mail, "news@list.test", "News", "promo", { extra: ["Precedence: bulk"] });
      deliver(mail, "mailer-daemon@mx.test", "Bounce", "550", { extra: ["Return-Path: <>"] });
      mail.deliver(
        "INBOX",
        `From: a@c.test, b@c.test\r\nTo: ${mail.user}\r\nSubject: X\r\nMessage-ID: <m@c.test>\r\n\r\nSkip`,
      );
      deliver(mail, "Joao Silva <joao@client.test>", "Order 42", "Where is my order?", { id: "<c1@c.test>" });

      expect(await pollMail()).toBe(1);
      const convs = await convRows(bid);
      expect(convs).toHaveLength(1);
      expect(convs[0]).toMatchObject({
        platform: "email",
        contactHandle: "joao@client.test",
        contactName: "Joao Silva",
        subject: "Order 42",
        unreadCount: 1,
      });

      // Cursor rollback + re-poll is strictly idempotent (zero duplicates).
      const saved = (await brRow(bid))?.mailCursorJson as Record<string, unknown>;
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: { ...saved, lastUid: 1 } })
        .where(eq(schema.externalBridges.id, bid));
      expect([await pollMail(), (await t.msgsOf(convs[0]?.id ?? "")).length]).toEqual([0, 1]);
    },
    SERVER_TEST_MS,
  );

  test(
    "SMTP replies, Auto-Submitted, threading, auth checks, incomplete IMAP fetch, lost SMTP ack, 451/550, revoke & epoch switch",
    async () => {
      const t = await team();
      const mail1 = await startMail();
      let failList = false;
      let fetchMode: "ok" | "dropFirst" | "expungeFirst" = "ok";
      let smtpMode: "ok" | "dropAck" | "temp451" | "perm550" = "ok";
      const imapPort = await imapFaultProxy(mail1.imapPort, {
        failList: () => failList,
        rewriteFetch: (seqSet) => {
          const uids = seqSet.split(",");
          if (uids.length <= 1 || fetchMode === "ok") return seqSet;
          if (fetchMode === "expungeFirst") {
            const box = mail1.folders.get("INBOX");
            if (box) box.messages = box.messages.filter((m) => m.uid !== Number(uids[0]));
          }
          return uids.slice(1).join(",");
        },
      });
      const smtpPort = await smtpFaultProxy(mail1.smtpPort, () => smtpMode);
      const acct1 = await connectMail(t.me, mail1, mail1.user, imapPort, smtpPort);
      const { body: cr } = await t.mkMail(acct1.id, {
        accountRef: "mx.test",
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
        ...t.bound,
      });
      const bid: string = cr.bridge.id;
      const lastUid = async () =>
        ((await brRow(bid))?.mailCursorJson as { lastUid?: number } | null)?.lastUid;
      const st = (r?: { deliveryStatus: string; deliveryAttempts: number }) => [
        r?.deliveryStatus,
        r?.deliveryAttempts,
      ];
      await pollMail(); // baselines empty INBOX at lastUid = 0

      // Incomplete IMAP fetch: advertises UIDs 1 & 2, returns only UID 2 -> MUST NOT skip UID 1!
      deliver(mail1, "Joao <joao@client.test>", "Order 99", "[[reply:Shipped today!]]", {
        id: "<c99a@c.test>",
      });
      deliver(mail1, "other@client.test", "Other", "Second msg", { id: "<u2@c.test>" });
      fetchMode = "dropFirst";
      expect([await pollMail(), await lastUid(), (await convRows(bid)).length]).toEqual([0, 0, 0]);

      // Next poll fetches both UIDs cleanly with zero duplicates; allowlisted joao triggers opt-in auto-reply.
      fetchMode = "ok";
      expect([await pollMail(), await lastUid(), await pollMail()]).toEqual([2, 2, 0]);
      await settle(server);
      const conv1 = (await convRows(bid)).find((c) => c.contactHandle === "joao@client.test");
      if (!conv1) throw new Error("expected conversation");
      expect([mail1.sent.length, mail1.sent[0]?.from, mail1.sent[0]?.to]).toEqual([
        1,
        mail1.user,
        ["joao@client.test"],
      ]);
      const auto1 = await parseMail(mail1.sent[0]?.raw ?? "");
      expect([auto1.subject, auto1.inReplyTo, auto1.references]).toEqual([
        "Re: Order 99",
        "<c99a@c.test>",
        "<c99a@c.test>",
      ]);
      expect(auto1.messageId).toMatch(/^<vanr\.ems_.+@workshop\.test>$/);
      expect(mail1.sent[0]?.raw).toMatch(/^Auto-Submitted:\s*auto-replied$/im);

      // Genuinely expunged UID 3 between SEARCH and FETCH advances cleanly to UID 4.
      deliver(mail1, "exp@client.test", "Expunged", "Gone", { id: "<u3@c.test>" });
      deliver(mail1, "keep@client.test", "Survived", "Kept", { id: "<u4@c.test>" });
      fetchMode = "expungeFirst";
      expect([await pollMail(), await lastUid()]).toEqual([1, 4]);
      expect((await convRows(bid)).map((c) => c.subject)).toContain("Survived");
      fetchMode = "ok";

      // Internal note stays excluded from email auto-reply prompt.
      await t.send(conv1.id, "internal_note", "INTERNAL_VIP_SECRET");
      const asked = model.requests.length;
      deliver(mail1, "joao@client.test", "Re: Order 99", "[[reply:Checking!]]", {
        inReplyTo: auto1.messageId,
      });
      expect(await pollMail()).toBe(1);
      await settle(server);
      const prompts = model.requests.slice(asked).map((r) => r.system + JSON.stringify(r.messages));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain("INTERNAL_VIP_SECRET");
      const auto2 = await parseMail(mail1.sent[1]?.raw ?? "");

      // Manual reply preserves Re:, In-Reply-To, References, omits Auto-Submitted, and persists outbound Message-ID.
      await t.patchBr(bid, { autoReplyEnabled: false });
      const manRow = await t.sendRow(conv1.id, "Tracking BR123.");
      const parsedMan = await parseMail(mail1.sent[2]?.raw ?? "");
      expect([parsedMan.subject, parsedMan.inReplyTo]).toEqual(["Re: Order 99", auto2.messageId]);
      expect([manRow?.deliveryStatus, manRow?.externalMessageId]).toEqual(["sent", parsedMan.messageId]);
      expect(parsedMan.references).toContain("<c99a@c.test>");
      expect(mail1.sent[2]?.raw).not.toMatch(/^Auto-Submitted:/im);

      // In-Reply-To (with 30+ earlier References), normalized-subject & aligned DKIM subdomain thread into conv1; cross-sender isolated.
      const beforeConvs = (await convRows(bid)).length;
      const longRefs = Array.from({ length: 30 }, (_, i) => `<hist-${i + 1}@c.test>`).join(" ");
      deliver(mail1, "joao@client.test", "Different subject", "Got tracking!", {
        inReplyTo: parsedMan.messageId,
        references: longRefs,
      });
      deliver(mail1, "joao@client.test", "Re: Fwd: Enc: Res:   Order 99 ", "By subject!");
      deliver(mail1, "joao@client.test", "Subdomain DKIM", "Aligned sub!", {
        inReplyTo: parsedMan.messageId,
        auth: "Authentication-Results: mx.test; dkim=pass header.d=mail.client.test",
      });
      deliver(mail1, "eve@evil.test", "Hijack", "Inject", { inReplyTo: parsedMan.messageId });
      expect([await pollMail(), (await convRows(bid)).length]).toEqual([4, beforeConvs + 1]);
      const bodies = (await t.msgsOf(conv1.id)).map((m) => m.body);
      expect(bodies).toEqual(expect.arrayContaining(["Got tracking!", "By subject!", "Aligned sub!"]));
      expect(bodies).not.toContain("Inject");

      // Unauthenticated/forged Authentication-Results MUST NOT thread into conv1 and MUST NOT trigger auto-reply!
      await t.patchBr(bid, { autoReplyEnabled: true });
      const sentBeforeSpoof = mail1.sent.length;
      const badAuths: (boolean | string)[] = [
        false,
        "Authentication-Results: mx.test; dmarc=fail header.from=client.test",
        "Authentication-Results: mx.test; dkim=pass header.d=client.test; dmarc=fail header.from=client.test",
        "Authentication-Results: mx.test; dkim=pass header.d=notclient.test",
        "Received: from attacker.evil\r\nAuthentication-Results: mx.test; dmarc=pass header.from=client.test",
        "Authentication-Results: mx.test (dmarc=pass header.from=client.test); spf=fail",
      ];
      for (const [i, auth] of badAuths.entries())
        deliver(mail1, "joao@client.test", "Order 99", `[[reply:Spoof ${i}]]`, {
          inReplyTo: parsedMan.messageId,
          auth,
        });
      expect(await pollMail()).toBe(badAuths.length);
      await settle(server);
      const unauthCount = (await convRows(bid)).filter((c) =>
        c.externalKey.startsWith("email-unauth:"),
      ).length;
      expect([mail1.sent.length, unauthCount]).toEqual([sentBeforeSpoof, badAuths.length]);
      expect((await t.msgsOf(conv1.id)).some((m) => m.body.includes("Spoof"))).toBe(false);
      await t.patchBr(bid, { autoReplyEnabled: false });

      // sentOutOf(err): post-SMTP IMAP LIST fails -> marked sent, NEVER retried!
      failList = true;
      const b0 = mail1.sent.length;
      const postRow = await t.sendRow(conv1.id, "Post-accept IMAP fail");
      failList = false;
      expect([mail1.sent.length - b0, ...st(postRow)]).toEqual([1, "sent", 1]);

      // Lost SMTP ack after DATA -> ambiguous, 0 automatic retries, operator retry 409, 1 email queued total.
      smtpMode = "dropAck";
      const b1 = mail1.sent.length;
      const ambRow = await t.sendRow(conv1.id, "Lost ack reply");
      expect([mail1.sent.length - b1, ...st(ambRow)]).toEqual([1, "ambiguous", 1]);
      const r409 = await t.retry(conv1.id, ambRow?.id ?? "");
      expect([r409.status, r409.body.error?.code]).toEqual([409, "desk.retry_not_allowed"]);
      expect(mail1.sent.length - b1).toBe(1);

      // Pre-accept 451 -> 3 attempts (0 queued), succeeds on retry; permanent 550 -> 1 attempt (0 queued).
      smtpMode = "temp451";
      const b2 = mail1.sent.length;
      const tmpRow = await t.sendRow(conv1.id, "Temp 451 reply");
      expect([mail1.sent.length - b2, ...st(tmpRow)]).toEqual([0, "failed", 3]);
      smtpMode = "ok";
      expect((await t.retry(conv1.id, tmpRow?.id ?? "")).status).toBe(200);
      await settle(server);
      expect([mail1.sent.length - b2, ...st(await msgRow(tmpRow?.id ?? ""))]).toEqual([1, "sent", 1]);

      smtpMode = "perm550";
      const b3 = mail1.sent.length;
      const permRow = await t.sendRow(conv1.id, "Reply 550");
      smtpMode = "ok";
      expect([mail1.sent.length - b3, ...st(permRow)]).toEqual([0, "failed", 1]);

      // mailConnectionId switch bumps destination_epoch, resets mail_cursor_json, isolates conversations.
      const mail2 = await startMail();
      const acct2 = await connectMail(t.me, mail2, "support2@workshop.test");
      const sw = await t.patchBr(bid, { mailConnectionId: acct2.id });
      expect([sw.status, sw.body.bridge.destinationEpoch]).toEqual([200, 2]);
      expect((await brRow(bid))?.mailCursorJson).toBeNull();
      expect((await t.send(conv1.id, "outbound", "old epoch")).status).toBe(409);

      expect(await pollMail()).toBe(0);
      deliver(mail2, "joao@client.test", "Order 99", "Epoch 2 mail", { to: "support2@workshop.test" });
      expect(await pollMail()).toBe(1);
      const ep2Conv = (await convRows(bid)).find((c) => c.destinationEpoch === 2);
      if (!ep2Conv) throw new Error("expected epoch 2 conversation");
      expect(ep2Conv.id).not.toBe(conv1.id);

      // Deleting mail_connections (ON DELETE SET NULL) revokes pending outbound cleanly & blocks new sends.
      const bNow = await brRow(bid);
      const [pendingId, oldTs] = [newId("ems"), new Date(Date.now() - 120_000)];
      await server.deps.db.insert(schema.externalMessages).values({
        id: pendingId,
        workspaceId: t.workspaceId,
        conversationId: ep2Conv.id,
        bridgeId: bid,
        destinationEpoch: bNow?.destinationEpoch ?? 2,
        direction: "outbound",
        senderType: "person",
        body: "Queued before disconnect",
        deliveryStatus: "pending",
        deliveryAttempts: 0,
        deliveryClaimedAt: oldTs,
        deliveryPayloadJson: { expectedVersion: bNow?.version ?? 1, target: "joao@client.test" },
        createdAt: oldTs,
        updatedAt: oldTs,
      });
      await server.deps.db.delete(schema.mailConnections).where(eq(schema.mailConnections.id, acct2.id));
      expect((await brRow(bid))?.mailConnectionId).toBeNull();
      expect(await recoverPendingDeskDeliveries(server.deps, { forceExpired: true })).toBe(1);
      await settle(server);
      expect(await msgRow(pendingId)).toMatchObject({
        deliveryStatus: "revoked",
        deliveryError: "mail_connection_unavailable",
      });
      expect(mail2.sent).toHaveLength(0);
      const postDel = await t.send(ep2Conv.id, "outbound", "After disconnect");
      expect([postDel.status, postDel.body.error?.code]).toEqual([409, "desk.mail_connection_unavailable"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "email auth trust binding: fail-closed unconfigured IMAP, accountRef validation, RFC 8601 reason & internal/external Received boundary",
    async () => {
      const t = await team();
      const mail = await startMail();
      const acct = await connectMail(t.me, mail);

      // Invalid accountRef hostnames (including RFC 1035 >63-octet labels) rejected with 400; 63-octet label succeeds.
      const label63 = `${"a".repeat(63)}.test`;
      const label64 = `${"a".repeat(64)}.test`;
      for (const bad of [
        "not a host",
        "localhost",
        "127.0.0.1",
        "mx.test/path",
        "mx.test;evil",
        label64,
        `mx.${"b".repeat(64)}`,
      ]) {
        const r = await t.mkMail(acct.id, { accountRef: bad });
        expect([r.status, r.body.error?.params?.field]).toEqual([400, "accountRef"]);
      }
      const ok63 = await t.mkMail(acct.id, { accountRef: label63, enabled: false });
      expect([ok63.status, ok63.body.bridge.accountRef]).toEqual([201, label63]);

      // 1. Custom IMAP (preset: "other") WITHOUT accountRef MUST fail closed:
      // even with a top-level Authentication-Results, it neither joins an existing conversation nor auto-replies.
      const crUnconf = await t.mkMail(acct.id, {
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
        ...t.bound,
      });
      expect(crUnconf.status).toBe(201);
      const bid: string = crUnconf.body.bridge.id;
      await pollMail(); // baseline at UID 0

      deliver(mail, "joao@client.test", "Order 77", "[[reply:First unconf]]", {
        id: "<o77-1@c.test>",
        auth: "Authentication-Results: mx.example; dmarc=pass header.from=client.test",
      });
      deliver(mail, "joao@client.test", "Re: Order 77", "[[reply:Reply unconf]]", {
        id: "<o77-2@c.test>",
        inReplyTo: "<o77-1@c.test>",
        auth: "Authentication-Results: mx.example; dmarc=pass header.from=client.test",
      });
      expect(await pollMail()).toBe(2);
      await settle(server);
      const unconfConvs = await convRows(bid);
      expect(unconfConvs).toHaveLength(2);
      expect(unconfConvs.every((c) => c.externalKey.startsWith("email-unauth:"))).toBe(true);
      expect(mail.sent).toHaveLength(0);

      // 2. PATCH accountRef rejects invalid & 64-octet labels, accepts 63-octet label, and binds trusted authserv-id
      // (trimmed + lowercased) WITHOUT bumping destinationEpoch or resetting cursor!
      for (const bad of ["bad host", label64]) {
        const badPatch = await t.patchBr(bid, { accountRef: bad });
        expect([badPatch.status, badPatch.body.error?.params?.field]).toEqual([400, "accountRef"]);
      }
      const cursorBefore = (await brRow(bid))?.mailCursorJson;
      const patch63 = await t.patchBr(bid, { accountRef: label63 });
      expect([patch63.status, patch63.body.bridge.accountRef, patch63.body.bridge.destinationEpoch]).toEqual([
        200,
        label63,
        1,
      ]);
      const bound = await t.patchBr(bid, { accountRef: "  MX.Test  " });
      expect([bound.status, bound.body.bridge.accountRef, bound.body.bridge.destinationEpoch]).toEqual([
        200,
        "mx.test",
        1,
      ]);
      expect((await brRow(bid))?.mailCursorJson).toEqual(cursorBefore);

      // Seed an authenticated root conversation from allowlisted sender using trusted authserv-id (with version).
      deliver(mail, "joao@client.test", "Order 88", "[[reply:Root ok!]]", {
        id: "<o88-root@c.test>",
        auth: "Authentication-Results: MX.TEST 1; dmarc=pass header.from=client.test",
      });
      expect(await pollMail()).toBe(1);
      await settle(server);
      const rootConv = (await convRows(bid)).find((c) => c.subject === "Order 88");
      if (!rootConv) throw new Error("expected Order 88 conversation");
      expect(rootConv.externalKey.startsWith("email-unauth:")).toBe(false);
      expect(mail.sent).toHaveLength(1);
      const rootAutoId = (await parseMail(mail.sent[0]?.raw ?? "")).messageId;

      // 3. RFC 8601 quoted authserv-id, empty/quoted/unquoted reason, malformed foreign header ignored,
      // explicit v1 method, and verified loopback / no-from local Received hops MUST all authenticate,
      // thread into the SAME conversation, and trigger opt-in auto-replies!
      const validCases = [
        {
          label: "quoted-authserv-id",
          auth: 'Authentication-Results: "mx.test"; dmarc=pass header.from=client.test',
        },
        {
          label: "empty-quoted-reason",
          auth: 'Authentication-Results: mx.test; dmarc=pass reason="" header.from=client.test',
        },
        {
          label: "malformed-foreign-ignored",
          auth: [
            'Authentication-Results: foreign.relay; dkim=pass "unclosed',
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "malformed-foreign-preamble-ignored",
          auth: [
            "Authentication-Results: foreign.relay (unclosed comment; dmarc=pass",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "malformed-quoted-foreign-preamble-ignored",
          auth: [
            'Authentication-Results: "foreign.relay" (unclosed comment',
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-leap-date-and-weekday-received",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 29 Feb 2024 12:00:00 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-two-digit-year-received",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-military-zone-and-time-comments-received",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05 (local):02:38 Z",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-adjacent-year-hour-received",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 2605:02:38 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-qp-comment-received",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\x07)",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-qp-bare-lf-comment-received",
          rawWire: true,
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\n)",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-qp-bare-cr-comment-received",
          rawWire: true,
          auth: [
            "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\r)",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-qp-after-domain-literal-quote",
          rawWire: true,
          auth: [
            'Resent-Message-ID: <id@[foo"bar]> (obs-qp \\\n)',
            "Authentication-Results: mx.test (obs-qp \\\n); dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "valid-obs-qp-in-domain-literal-and-quoted-name",
          rawWire: true,
          auth: [
            "Resent-Message-ID: <id@[127.0.0.1\\\n]>",
            'Reply-To: "Bob \\\n" <bob@client.test>',
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "explicit-v1-method",
          auth: "Authentication-Results: mx.test; dmarc/1=pass header.from=client.test",
        },
        {
          label: "quoted-dmarc-reason",
          auth: 'Authentication-Results: mx.test; dmarc=pass reason="accepted by policy" header.from=client.test',
        },
        {
          label: "unquoted-dmarc-reason",
          auth: "Authentication-Results: mx.test; dmarc=pass reason=ok header.from=client.test",
        },
        {
          label: "quoted-dkim-reason",
          auth: 'Authentication-Results: mx.test; dkim=pass reason="good signature" header.d=client.test',
        },
        {
          label: "unquoted-dkim-reason",
          auth: "Authentication-Results: mx.test; dkim=pass reason=ok header.d=mail.client.test",
        },
        {
          label: "internal-lmtp-hop",
          auth: [
            "Received: by 127.0.0.1 (Dovecot, from userid 1000) with LMTP id mda1; Sat, 05 Dec 2026 21:00:00 +0000",
            'Authentication-Results: mx.test; dmarc=pass reason="accepted by policy" header.from=client.test',
          ].join("\r\n"),
        },
        {
          label: "no-from-local-lmtp",
          auth: [
            "Received: by 127.0.0.1 with LMTP; Sat, 05 Dec 2026 21:00:00 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "verified-loopback-lmtp",
          auth: [
            "Received: from mx.test ([127.0.0.1]) by 127.0.0.1 with LMTP; Sat, 05 Dec 2026 21:00:00 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "verified-ipv6-loopback-lmtp",
          auth: [
            "Received: from mx.test ([IPv6:::1]) by mx.test with LMTP; Sat, 05 Dec 2026 21:00:00 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "internal-relay-hop",
          auth: [
            "Received: from mx.test (localhost [127.0.0.1]) by 127.0.0.1 with ESMTPS id r1; Sat, 05 Dec 2026 21:00:00 +0000",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
        {
          label: "untrusted-fail-ignored-when-trusted-passes",
          auth: [
            "Authentication-Results: untrusted.relay; dmarc=fail header.from=client.test",
            "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
          ].join("\r\n"),
        },
      ];
      const convsBeforeValid = (await convRows(bid)).length;
      const sentBeforeValid = mail.sent.length;
      for (const c of validCases) {
        deliver(mail, "joao@client.test", "Re: Order 88", `[[reply:OK ${c.label}]]`, {
          inReplyTo: rootAutoId,
          auth: c.auth,
          rawWire: "rawWire" in c ? c.rawWire : false,
        });
      }
      let validIngested = 0;
      for (let n = await pollMail(); n > 0; n = await pollMail()) validIngested += n;
      expect(validIngested).toBe(validCases.length);
      await settle(server);
      expect((await convRows(bid)).length).toBe(convsBeforeValid);
      // The burst lands in one conversation, whose debounce lane coalesces it: at least one auto-reply, never more
      // than one per message.
      expect(mail.sent.length).toBeGreaterThan(sentBeforeValid);
      expect(mail.sent.length).toBeLessThanOrEqual(sentBeforeValid + validCases.length);
      const rootBodies = (await t.msgsOf(rootConv.id)).map((m) => m.body);
      for (const c of validCases) expect(rootBodies).toContain(`[[reply:OK ${c.label}]]`);

      // 4. Untrusted authserv-id, unknown RFC 8601 versions, malformed trusted header/reason, trusted dmarc=fail,
      // unverified/malformed Received hops & spoofed EHLO MUST all fail closed (separate email-unauth:*, 0 auto-replies)!
      const rejectedCases = [
        "Authentication-Results: untrusted.relay; dmarc=pass header.from=client.test",
        "Authentication-Results: mx.test 2; dmarc=pass header.from=client.test",
        "Authentication-Results: mx.test; dmarc/2=pass header.from=client.test",
        "Authentication-Results: mx.test; dkim/2=pass header.d=client.test",
        "Authentication-Results: mx.test v1; dmarc=pass header.from=client.test",
        "Authentication-Results: mx.test 1 extra; dmarc=pass header.from=client.test",
        'Authentication-Results: " mx.test "; dmarc=pass header.from=client.test',
        'Authentication-Results: mx.test; dmarc=pass "unclosed',
        [
          "Authentication-Results: mx.test (unclosed comment; dmarc=pass header.from=client.test",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Authentication-Results: (unclosed comment",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Authentication-Results: garbage (unclosed comment",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        "Authentication-Results: mx.test; dmarc=pass action=none header.from=client.test",
        "Authentication-Results: sub.mx.test; dmarc=pass header.from=client.test",
        'Authentication-Results: mx.test; dkim=pass header.d=client.test; dmarc=fail reason="policy reject" header.from=client.test',
        'Authentication-Results: mx.test; dmarc=pass reason="a" reason="b" header.from=client.test',
        [
          "Received: from spoof.evil by mx.test with ESMTPS id ext1; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP id mda2; Sat, 05 Dec 2026 21:00:00 +0000",
          "Received: from spoof.evil by mx.test with ESMTPS id ext2; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from mx.test (attacker.evil [203.0.113.9]) by mx.test with ESMTPS id ext3; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from mx.test (mx.test [203.0.113.5]) by mx.test with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from mx.test ([203.0.113.9]) by mx.test with ESMTPS id ext4; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from mx.test by mx.test with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from [127.0.0.1] by mx.test with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: from mx.test ([10.0.0.1]) by mx.test with LMTP; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP from attacker.evil; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 (unclosed with LMTP; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; 31 Apr 2026 12:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; 29 Feb 2025 12:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; 30 Feb 2026 12:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; 31 Nov 2026 12:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; Mon, 28 May 2026 05:02:38 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38(local)+0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        [
          "Received: by 127.0.0.1 with LMTP; Thu, 28 May 26 05:02:38 +0000 (raw \n lf)",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
        "Authentication-Results: mx.test (raw \n lf); dmarc=pass header.from=client.test",
        "Authentication-Results: mx.test (raw \r cr); dmarc=pass header.from=client.test",
        'Authentication-Results: mx.test; dmarc=pass reason="raw \n lf" header.from=client.test',
        [
          "Received: from mx.test by evil.relay with ESMTPS id ext5; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.test; dmarc=pass header.from=client.test",
        ].join("\r\n"),
      ];
      const sentBeforeRej = mail.sent.length;
      const unauthBefore = (await convRows(bid)).filter((c) =>
        c.externalKey.startsWith("email-unauth:"),
      ).length;
      for (const [i, auth] of rejectedCases.entries()) {
        deliver(mail, "joao@client.test", "Re: Order 88", `[[reply:Reject ${i}]]`, {
          inReplyTo: rootAutoId,
          auth,
          rawWire: true,
        });
      }
      let rejIngested = 0;
      for (let n = await pollMail(); n > 0; n = await pollMail()) rejIngested += n;
      expect(rejIngested).toBe(rejectedCases.length);
      await settle(server);
      const unauthAfter = (await convRows(bid)).filter((c) =>
        c.externalKey.startsWith("email-unauth:"),
      ).length;
      expect([mail.sent.length, unauthAfter - unauthBefore]).toEqual([sentBeforeRej, rejectedCases.length]);
      expect((await t.msgsOf(rootConv.id)).some((m) => m.body.includes("Reject"))).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test("verified hosted IMAP presets match real-world Gmail, Fastmail, Outlook, iCloud, Yahoo and Zoho layouts and fail closed on unknown presets", () => {
    const check = (
      preset: string,
      rawHdrs: string,
      accountRef: string | null = null,
      imapHost?: string,
      from = "joao@customer.example",
    ) => {
      const trust = resolveMailAuthTrust({ accountRef }, { preset }, imapHost);
      return isSenderAuthenticated(parseRawHeaders(`${rawHdrs}\r\n\r\n`), from, trust);
    };

    // Unconfigured "other" fails closed without explicit accountRef; the hosted presets have automatic trust.
    expect(resolveMailAuthTrust({ accountRef: null }, { preset: "other" })).toBeNull();
    expect(
      check("other", "Authentication-Results: mx.provider.example; dmarc=pass header.from=customer.example"),
    ).toBe(false);
    for (const [preset, authServId] of [
      ["icloud", "mx01.mail.icloud.com"],
      ["yahoo", "mta5.am0.yahoodns.net"],
      ["zoho", "mx.zoho.com"],
    ] as const) {
      expect(resolveMailAuthTrust({ accountRef: null }, { preset })?.profile).toBe(preset);
      expect(
        check(preset, `Authentication-Results: ${authServId}; dmarc=pass header.from=customer.example`),
      ).toBe(true);
      expect(
        check(preset, "Authentication-Results: mx.provider.example; dmarc=pass header.from=customer.example"),
      ).toBe(false);
      expect(
        check(preset, `Authentication-Results: ${authServId}; dmarc=fail header.from=customer.example`),
      ).toBe(false);
    }
    expect(
      check(
        "icloud",
        [
          "Received: from mail.customer.example ([198.51.100.1]) by mx01.mail.icloud.com with ESMTPS; Sat, 14 Nov 2026 12:00:00 +0000",
          "Authentication-Results: mx01.mail.icloud.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);
    expect(
      check(
        "icloud",
        [
          "Received: from relay.evil.example (198.51.100.2) by mx01.mail.icloud.com with ESMTPS; Sat, 14 Nov 2026 12:00:00 +0000",
          "Received: from origin.evil.example (198.51.100.3) by relay.evil.example with ESMTPS; Sat, 14 Nov 2026 11:59:59 +0000",
          "Authentication-Results: mx01.mail.icloud.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    // Explicit accountRef still works on any preset.
    expect(
      check(
        "icloud",
        "Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=customer.example",
        "dmarc.icloud.com",
      ),
    ).toBe(true);

    // Gmail: real-world Delivered-To + address-only IPv6 hop + single mx.google.com border ingress hop -> authenticates!
    expect(
      check(
        "gmail",
        [
          "Delivered-To: support@gmail.com",
          "Received: by 2002:a05:6000:1234:b0:123:4567:89ab with SMTP id x12csp123456; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "X-Received: by 2002:a05:6000:5678:: with SMTP id y98mr12345; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Return-Path: <joao@customer.example>",
          "Received: from mail.customer.example (mail.customer.example. [198.51.100.91]) by mx.google.com with ESMTPS id a1; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Authentication-Results: mx.google.com; dkim=pass header.i=@customer.example header.s=s1 header.b=abc; spf=pass smtp.mailfrom=joao@customer.example; dmarc=pass (p=REJECT) header.from=customer.example",
          "Received: from origin.customer.example ([10.0.0.2]) by mail.customer.example with ESMTPS; Sat, 05 Dec 2026 20:59:59 +0000",
        ].join("\r\n"),
        null,
        "imap.gmail.com",
      ),
    ).toBe(true);
    expect(
      check(
        "gmail",
        [
          "Delivered-To: support@gmail.com",
          "Received: by 2002:a05:6000:1234:b0:123:4567:89ab with SMTP id x12csp123456; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Received: from mail.customer.example by mx.google.com with ESMTPS; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Authentication-Results: mx.google.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);
    // Gmail rejects forged Authentication-Results below a SECOND external Received hop, unverified non-border hops, and foreign/sub authserv-id.
    expect(
      check(
        "gmail",
        [
          "Delivered-To: support@gmail.com",
          "Received: by 2002:a05:6000:1234:b0:123:4567:89ab with SMTP id x12csp123456; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Received: from relay.attacker.example ([198.51.100.2]) by mx.google.com with ESMTPS id g1; Sat, 05 Dec 2026 21:00:00 -0800 (PST)",
          "Received: from origin.attacker.example ([198.51.100.3]) by relay.attacker.example with ESMTPS id r1; Sat, 05 Dec 2026 20:59:58 +0000",
          "Authentication-Results: mx.google.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "gmail",
        [
          "Received: from mail-internal.google.com by imap.gmail.com with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx.google.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check("gmail", "Authentication-Results: evil.example; dmarc=pass header.from=customer.example"),
    ).toBe(false);
    expect(
      check("gmail", "Authentication-Results: sub.mx.google.com; dmarc=pass header.from=customer.example"),
    ).toBe(false);

    // Fastmail: documented Cyrus LMTPA local delivery trace with RFC 1918 10.x peer -> authenticates!
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44])",
          "  by sloti2d1t19 (Cyrus 3.1.6-731-g19d3b16-fmstable-20190627v1) with LMTPA;",
          "  Tue, 16 Jul 2019 00:43:28 -0400",
          "Authentication-Results: mail.messagingengine.com; dmarc=pass header.from=customer.example",
          "Received: from mail.customer.example ([198.51.100.1]) by mx.fastmail.com with ESMTPS; Tue, 16 Jul 2019 00:43:27 -0400",
        ].join("\r\n"),
      ),
    ).toBe(true);
    // Fastmail: full 4-hop Cyrus -> LMTPProxy -> Postfix -> Authentication Milter chain with split A-R headers -> authenticates!
    const fastmailFull4Hop = [
      "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44])",
      "  by sloti2d1t19 (Cyrus 3.1.6-731-g19d3b16-fmstable-20190627v1) with LMTPA;",
      "  Thu, 28 May 2026 05:02:38 +0000",
      "Received: from phl-mx-04.messagingengine.com ([10.202.2.201])",
      "  by lmtpproxy1.nyi.internal (LMTPProxy) with LMTP;",
      "  Thu, 28 May 2026 05:02:37 +0000",
      "Received: from phl-mx-04.messagingengine.com (localhost [127.0.0.1])",
      "  by mailmx.nyi.internal (Postfix) with ESMTP id 1A2B3C4D5E;",
      "  Thu, 28 May 2026 05:02:36 +0000",
      "Received: from mailmx.nyi.internal (localhost [127.0.0.1])",
      "  by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B3C4D5E;",
      "  Thu, 28 May 2026 05:02:35 +0000",
      "Authentication-Results: phl-mx-04.messagingengine.com; x-ptr=pass x-ptr-helo=mail.customer.example",
      "Authentication-Results: phl-mx-04.messagingengine.com; bimi=skipped (DMARC Policy is not at enforcement)",
      "Authentication-Results: phl-mx-04.messagingengine.com; arc=none (no signatures found)",
      "Authentication-Results: phl-mx-04.messagingengine.com;",
      "  dkim=pass (2048-bit rsa key sha256) header.d=customer.example header.i=@customer.example header.b=AbCdEfGh header.a=rsa-sha256 header.s=s1 x-bits=2048;",
      "  dmarc=pass (p=reject, sp=reject, d=none) header.from=customer.example;",
      "  spf=pass smtp.mailfrom=joao@customer.example",
      "Received: from mail.customer.example (mail.customer.example [198.51.100.1])",
      "  by mailmx.nyi.internal (Postfix) with ESMTPS id 1A2B3C4D5E;",
      "  Thu, 28 May 2026 05:02:34 +0000",
    ].join("\r\n");
    expect(check("fastmail", fastmailFull4Hop)).toBe(true);
    // Fastmail: observed variant with slotsi*, short MX `from phl-mx-04`, and omitted `with` on LMTPProxy & Authentication Milter.
    expect(
      check(
        "fastmail",
        [
          "Received: from stl-compute-02.internal (stl-compute-02.internal [10.204.2.62])",
          "  by slotsi01m71 (Cyrus 3.10.0) with LMTPA; Thu, 28 May 2026 05:02:38 +0000",
          "Received: from phl-mx-04 ([10.202.2.203]) by stl-compute-02.internal (LMTPProxy); Thu, 28 May 2026 05:02:37 +0000",
          "Received: from phl-mx-04.messagingengine.com (localhost [127.0.0.1]) by mailmx.phl.internal (Postfix) with ESMTP id 9988; Thu, 28 May 2026 05:02:36 +0000",
          "Received: from mailmx.phl.internal (localhost [127.0.0.1]) by phl-mx-04.messagingengine.com (Authentication Milter) id 9988; Thu, 28 May 2026 05:02:35 +0000",
          "Authentication-Results: phl-mx-04.messagingengine.com; x-ptr=pass",
          "Authentication-Results: phl-mx-04.messagingengine.com; dkim=pass header.d=customer.example x-bits=2048",
          "Received: from mailfhigh.phl.internal (phl-outbound-01.internal [10.202.2.181]) by mailmx.phl.internal (Postfix) with ESMTP id 9987; Thu, 28 May 2026 05:02:34 +0000",
        ].join("\r\n"),
      ),
    ).toBe(true);
    // Fastmail rejects public IP anywhere in the 4-hop chain, forged results after the next hop post-milter (including internal-only mail),
    // mismatched milter authserv-id, non-loopback milter hops, non-LMTP Cyrus slots, and foreign authserv-id.
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44])",
          "  by sloti2d1t19 (Cyrus 3.1.6) with LMTPA; Thu, 28 May 2026 05:02:38 +0000",
          "Received: from phl-mx-04.messagingengine.com ([198.51.100.2])",
          "  by lmtpproxy1.nyi.internal (LMTPProxy) with LMTP; Thu, 28 May 2026 05:02:37 +0000",
          "Received: from phl-mx-04.messagingengine.com (localhost [127.0.0.1])",
          "  by mailmx.nyi.internal (Postfix) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:36 +0000",
          "Received: from mailmx.nyi.internal (localhost [127.0.0.1])",
          "  by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:35 +0000",
          "Authentication-Results: phl-mx-04.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44]) by sloti2d1t19 (Cyrus 3.1.6) with LMTPA; Thu, 28 May 2026 05:02:38 +0000",
          "Received: from phl-mx-04.messagingengine.com ([10.202.2.201]) by lmtpproxy1.nyi.internal (LMTPProxy) with LMTP; Thu, 28 May 2026 05:02:37 +0000",
          "Received: from phl-mx-04.messagingengine.com (localhost [127.0.0.1]) by mailmx.nyi.internal (Postfix) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:36 +0000",
          "Received: from mailmx.nyi.internal (localhost [127.0.0.1]) by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:35 +0000",
          "Authentication-Results: phl-mx-04.messagingengine.com; x-ptr=pass",
          "Received: from mailfhigh.phl.internal (phl-outbound-01.internal [10.202.2.181]) by mailmx.phl.internal (Postfix) with ESMTP id 1A2A; Thu, 28 May 2026 05:02:34 +0000",
          "Authentication-Results: phl-mx-04.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44]) by sloti2d1t19 (Cyrus 3.1.6) with LMTPA; Thu, 28 May 2026 05:02:38 +0000",
          "Received: from mailmx.nyi.internal (localhost [127.0.0.1]) by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:35 +0000",
          "Authentication-Results: other-mx.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from mailmx.nyi.internal ([10.202.2.201]) by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B; Thu, 28 May 2026 05:02:35 +0000",
          "Authentication-Results: phl-mx-04.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [198.51.100.2])",
          "  by sloti2d1t19 (Cyrus 3.1.6) with LMTPA; Tue, 16 Jul 2019 00:43:28 -0400",
          "Authentication-Results: mail.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44])",
          "  by sloti2d1t19 with ESMTPS; Tue, 16 Jul 2019 00:43:28 -0400",
          "Authentication-Results: mail.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "fastmail",
        [
          "Received: from mail.customer.example ([198.51.100.1]) by mx.fastmail.com with ESMTPS; Tue, 16 Jul 2019 00:43:27 -0400",
          "Authentication-Results: mail.messagingengine.com; dmarc=pass header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check("fastmail", "Authentication-Results: evil.example; dmarc=pass header.from=customer.example"),
    ).toBe(false);

    // Outlook / EOP: omitted authserv-id + dmarc action=none + compauth -> authenticates!
    expect(
      check(
        "outlook",
        [
          "Authentication-Results: spf=pass (sender IP is 198.51.100.1) smtp.mailfrom=customer.example;",
          "  dkim=pass (signature was verified) header.d=customer.example;",
          "  dmarc=pass action=none header.from=customer.example;",
          "  compauth=pass reason=100",
        ].join("\r\n"),
      ),
    ).toBe(true);
    // Outlook: exact published Exchange Online 3-hop IPv6 + outlook.office365.com delivery trace -> authenticates!
    const outlookPublishedTrace = [
      "Received: from AM7PR03MB6165.eurprd03.prod.outlook.com (::1) by AS4PR03MB8554.eurprd03.prod.outlook.com with HTTPS; Thu, 28 May 2026 05:02:38 +0000",
      "Received: from BN1PR14CA0025.namprd14.prod.outlook.com (2603:10b6:408:e3::30) by AM7PR03MB6165.eurprd03.prod.outlook.com (2603:10a6:20b:141::24) with Microsoft SMTP Server (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384) id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000",
      "Received: from BN3PEPF0000B06D.namprd21.prod.outlook.com (2603:10b6:408:e3:cafe::8d) by BN1PR14CA0025.outlook.office365.com (2603:10b6:408:e3::30) with Microsoft SMTP Server (version=TLS1_3, cipher=TLS_AES_256_GCM_SHA384) id 15.21.71.13 via Frontend Transport; Thu, 28 May 2026 05:02:31 +0000",
      "Authentication-Results: spf=pass (sender IP is 194.63.252.55) smtp.mailfrom=dj-leo.no; dkim=pass (signature was verified) header.d=dj-leo.no;dmarc=pass action=none header.from=dj-leo.no;compauth=pass reason=100",
      "Received-SPF: Pass (protection.outlook.com: domain of dj-leo.no designates 194.63.252.55 as permitted sender)",
      "Received: from smtp.domeneshop.no (194.63.252.55) by BN3PEPF0000B06D.mail.protection.outlook.com (10.167.243.72) with Microsoft SMTP Server (version=TLS1_3, cipher=TLS_AES_256_GCM_SHA384) id 15.21.71.13 via Frontend Transport; Thu, 28 May 2026 05:02:31 +0000",
    ].join("\r\n");
    expect(check("outlook", outlookPublishedTrace, null, "outlook.office365.com", "leo@dj-leo.no")).toBe(
      true,
    );
    // Outlook: EU Exchange Online IPv6 prefix (2a01:111:f400::/38) and bare outlook.office365.com pass; out-of-range prefixes fail!
    expect(
      check(
        "outlook",
        [
          "Received: from DB8PR03CA0001.eurprd03.prod.outlook.com (2a01:111:f400:7c00::1) by outlook.office365.com (2a01:111:f7ff::1) with Microsoft SMTP Server id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);
    for (const badV6 of ["2001:db8::1", "2603:1100::1", "2a01:111:f800::1", "2a01:111:f3ff::1"]) {
      expect(
        check(
          "outlook",
          [
            `Received: from BN1PR14CA0025.namprd14.prod.outlook.com (${badV6}) by AM7PR03MB6165.eurprd03.prod.outlook.com (2603:10a6:20b:141::24) with Microsoft SMTP Server id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000`,
            "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
          ].join("\r\n"),
        ),
      ).toBe(false);
    }
    // Outlook: stops at external ingress Received hop so forged EOP header below it is NEVER trusted!
    expect(
      check(
        "outlook",
        [
          "Received: from AM7PR03MB6165.eurprd03.prod.outlook.com (::1) by AS4PR03MB8554.eurprd03.prod.outlook.com with HTTPS; Thu, 28 May 2026 05:02:38 +0000",
          "Received: from BN1PR14CA0025.namprd14.prod.outlook.com (2603:10b6:408:e3::30) by AM7PR03MB6165.eurprd03.prod.outlook.com (2603:10a6:20b:141::24) with Microsoft SMTP Server id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000",
          "Received: from smtp.domeneshop.no (194.63.252.55) by BN3PEPF0000B06D.mail.protection.outlook.com (10.167.243.72) with Microsoft SMTP Server id 15.21.71.13 via Frontend Transport; Thu, 28 May 2026 05:02:31 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=dj-leo.no; dmarc=pass action=none header.from=dj-leo.no",
        ].join("\r\n"),
        null,
        "outlook.office365.com",
        "leo@dj-leo.no",
      ),
    ).toBe(false);
    // Outlook: explicit *.protection.outlook.com below verified internal Exchange Online hop -> authenticates!
    expect(
      check(
        "outlook",
        [
          "Received: from fe1.prod.exchangelabs.com (10.167.241.36) by mbx1.prod.exchangelabs.com with Microsoft SMTP Server (version=TLS1_2) id 15.20.1; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: mx1.mail.protection.outlook.com; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);
    // Outlook: rejects dmarc=fail, unverified/external Received hops, non-Exchange outlook.com hosts, and foreign authserv-id;
    // ignores malformed foreign headers (including malformed foreign preamble!) above EOP result.
    expect(
      check(
        "outlook",
        "Authentication-Results: dkim=pass header.d=customer.example; dmarc=fail action=oreject header.from=customer.example",
      ),
    ).toBe(false);
    expect(
      check(
        "outlook",
        [
          "Received: from fe1.prod.exchangelabs.com (203.0.113.5) by mbx1.prod.exchangelabs.com with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "outlook",
        [
          "Received: from fe1.prod.exchangelabs.com by mbx1.prod.exchangelabs.com with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "outlook",
        [
          "Received: from mail.customer.example ([198.51.100.1]) by mx1.mail.protection.outlook.com with ESMTPS; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check(
        "outlook",
        [
          "Received: from evil.outlook.com (10.167.241.36) by mbx1.prod.exchangelabs.com with Microsoft SMTP Server id 15.20.1; Sat, 05 Dec 2026 21:00:00 +0000",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(false);
    expect(
      check("outlook", "Authentication-Results: evil.example; dmarc=pass header.from=customer.example"),
    ).toBe(false);
    expect(
      check(
        "outlook",
        [
          'Authentication-Results: foreign.relay; dkim=pass "unclosed',
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);
    expect(
      check(
        "outlook",
        [
          "Authentication-Results: foreign.relay (unclosed comment; dmarc=pass",
          "Authentication-Results: spf=pass smtp.mailfrom=customer.example; dmarc=pass action=none header.from=customer.example",
        ].join("\r\n"),
      ),
    ).toBe(true);

    // RFC 5322 §3.3 & §4.3 real calendar date, year-form & weekday validation in Received trace dates.
    for (const validDate of [
      "Thu, 28 May 2026 05:02:38 +0000",
      "28 May 2026 05:02:38 +0000",
      "Thu, 28 May 26 05:02:38 +0000",
      "Thu, 28 May 26 05:02:38 Z",
      "Thu, 28 May 26 05:02:38Z",
      "Thu, 28 May 26 05:02:38 A",
      "Thu, 28 May 26 05:02:38 I",
      "Thu, 28 May 26 05:02:38 K",
      "Thu, 28 May 26 05 (local):02:38 +0000",
      "Thu, 28 May 26 05:02:38(local) +0000",
      "Thu, 28 May 26 05:02:38(local)Z",
      "Thu, 28 May 2605:02:38 +0000",
      "Thu, 28 May 2605 (local):02:38 +0000",
      "Thu, 28 May 202605:02:38 +0000",
      "Thu,28May2605:02:38Z",
      "Thu, 28 May 26 05:02:38 +0000 (UTC)",
      "Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\x07 \\) \\\\)",
      "Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\n)",
      "Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\r)",
      "Thu, 28 May 26 05:02:38 +0000 (obs-qp \\\n\r\n )",
      "Thu (dow), 28 (d) May (m) 26 (y) 05 (h) : (c) 02 (m) : (s) 38 (s) Z (utc)",
      "Thu, 28 May 26 05 (h) : (m) 02 Z",
      "Fri, 31 Dec 99 23:59:59 +0000",
      "Tue, 29 Feb 00 12:00:00 +0000",
      "Sat, 01 Jan 100 00:00:00 +0000",
      "Sat, 28 Jun 1969 12:00:00 +0000",
      "1 Jan 3000 12:00:00 +0000",
      "Sat, 1 Jan 10000 12:00:00 +0000",
      "Thu, 29 Feb 2024 12:00:00 +0000",
      "Tue, 29 Feb 2000 12:00:00 +0000",
    ]) {
      expect(
        check(
          "other",
          [
            `Received: by mx.test with LMTP; ${validDate}`,
            "Authentication-Results: mx.test; dmarc=pass header.from=customer.example",
          ].join("\r\n"),
          "mx.test",
        ),
      ).toBe(true);
    }
    for (const badDate of [
      "31 Apr 2026 12:00:00 +0000",
      "31 Nov 2026 12:00:00 +0000",
      "29 Feb 2025 12:00:00 +0000",
      "29 Feb 25 12:00:00 +0000",
      "29 Feb 1900 12:00:00 +0000",
      "29 Feb 3000 12:00:00 +0000",
      "30 Feb 2026 12:00:00 +0000",
      "29 Feb 2100 12:00:00 +0000",
      "1 Jan 1899 12:00:00 +0000",
      "1 Jan 0026 12:00:00 +0000",
      "Mon, 28 May 2026 05:02:38 +0000",
      "Mon, 28 May 26 05:02:38 +0000",
      "Thu, 28 May 26 05:02:38 J",
      "Thu, 28 May 26 05:02:38 UTC",
      "Thu, 28 May 26 05:02:38+0000",
      "Thu, 28 May 26 05:02:38(local)+0000",
      "Thu, 28 May 26 05:02:38 (local)+0000",
      "Thu, 28 May 26 05:02(local)+0000",
      "Thu, 28 May 26 05:02:38 +2400",
      "Thu, 28 May 265:02:38 +0000",
      "Thu, 28 May 2026 5:02:38 +0000",
      "Thu, 28 May 26 05:02:38 +0000 (raw \x07 control)",
      "Thu, 28 May 26 05:02:38 +0000 (raw \n lf)",
      "Thu, 28 May 26 05:02:38 +0000 (raw \r cr)",
      "Thu, 28 May 26 05:02:38 +0000 (unclosed \\)",
      "Fri, 29 Feb 2024 12:00:00 +0000",
    ]) {
      expect(
        check(
          "other",
          [
            `Received: by mx.test with LMTP; ${badDate}`,
            "Authentication-Results: mx.test; dmarc=pass header.from=customer.example",
          ].join("\r\n"),
          "mx.test",
        ),
      ).toBe(false);
    }
  });

  test(
    "Fastmail 4-hop chain & Outlook published IPv6 delivery trace authenticate end-to-end (threading + allowlisted auto-reply)",
    async () => {
      const cases = [
        {
          preset: "fastmail" as const,
          sender: "joao@customer.example",
          validAuth: [
            "Received: from compute4.internal (compute4.nyi.internal [10.202.2.44])",
            "  by sloti2d1t19 (Cyrus 3.1.6-731-g19d3b16-fmstable-20190627v1) with LMTPA;",
            "  Thu, 28 May 2026 05:02:38 +0000",
            "Received: from phl-mx-04.messagingengine.com ([10.202.2.201])",
            "  by lmtpproxy1.nyi.internal (LMTPProxy) with LMTP;",
            "  Thu, 28 May 2026 05:02:37 +0000",
            "Received: from phl-mx-04.messagingengine.com (localhost [127.0.0.1])",
            "  by mailmx.nyi.internal (Postfix) with ESMTP id 1A2B3C4D5E;",
            "  Thu, 28 May 2026 05:02:36 +0000",
            "Received: from mailmx.nyi.internal (localhost [127.0.0.1])",
            "  by phl-mx-04.messagingengine.com (Authentication Milter) with ESMTP id 1A2B3C4D5E;",
            "  Thu, 28 May 2026 05:02:35 +0000",
            "Authentication-Results: phl-mx-04.messagingengine.com; x-ptr=pass x-ptr-helo=mail.customer.example",
            "Authentication-Results: phl-mx-04.messagingengine.com; bimi=skipped",
            "Authentication-Results: phl-mx-04.messagingengine.com; arc=none",
            "Authentication-Results: phl-mx-04.messagingengine.com; dkim=pass header.d=customer.example x-bits=2048; dmarc=pass header.from=customer.example; spf=pass smtp.mailfrom=joao@customer.example",
            "Received: from mail.customer.example (mail.customer.example [198.51.100.1])",
            "  by mailmx.nyi.internal (Postfix) with ESMTPS id 1A2B3C4D5E;",
            "  Thu, 28 May 2026 05:02:34 +0000",
          ].join("\r\n"),
          spoofAuth: [
            "Received: from compute4.internal (compute4.nyi.internal [198.51.100.2])",
            "  by sloti2d1t19 (Cyrus 3.1.6) with LMTPA; Thu, 28 May 2026 05:02:38 +0000",
            "Authentication-Results: phl-mx-04.messagingengine.com; dmarc=pass header.from=customer.example",
          ].join("\r\n"),
        },
        {
          preset: "outlook" as const,
          sender: "leo@dj-leo.no",
          validAuth: [
            "Received: from AM7PR03MB6165.eurprd03.prod.outlook.com (::1) by AS4PR03MB8554.eurprd03.prod.outlook.com with HTTPS; Thu, 28 May 2026 05:02:38 +0000",
            "Received: from BN1PR14CA0025.namprd14.prod.outlook.com (2603:10b6:408:e3::30) by AM7PR03MB6165.eurprd03.prod.outlook.com (2603:10a6:20b:141::24) with Microsoft SMTP Server (version=TLS1_2, cipher=TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384) id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000",
            "Received: from BN3PEPF0000B06D.namprd21.prod.outlook.com (2603:10b6:408:e3:cafe::8d) by BN1PR14CA0025.outlook.office365.com (2603:10b6:408:e3::30) with Microsoft SMTP Server (version=TLS1_3, cipher=TLS_AES_256_GCM_SHA384) id 15.21.71.13 via Frontend Transport; Thu, 28 May 2026 05:02:31 +0000",
            "Authentication-Results: spf=pass (sender IP is 194.63.252.55) smtp.mailfrom=dj-leo.no; dkim=pass (signature was verified) header.d=dj-leo.no;dmarc=pass action=none header.from=dj-leo.no;compauth=pass reason=100",
            "Received-SPF: Pass (protection.outlook.com: domain of dj-leo.no designates 194.63.252.55 as permitted sender)",
            "Received: from smtp.domeneshop.no (194.63.252.55) by BN3PEPF0000B06D.mail.protection.outlook.com (10.167.243.72) with Microsoft SMTP Server (version=TLS1_3, cipher=TLS_AES_256_GCM_SHA384) id 15.21.71.13 via Frontend Transport; Thu, 28 May 2026 05:02:31 +0000",
          ].join("\r\n"),
          spoofAuth: [
            "Received: from BN1PR14CA0025.namprd14.prod.outlook.com (2001:db8::1) by AM7PR03MB6165.eurprd03.prod.outlook.com (2603:10a6:20b:141::24) with Microsoft SMTP Server id 15.21.71.12; Thu, 28 May 2026 05:02:37 +0000",
            "Authentication-Results: spf=pass smtp.mailfrom=dj-leo.no; dmarc=pass action=none header.from=dj-leo.no",
          ].join("\r\n"),
        },
      ];

      for (const tc of cases) {
        const t = await team();
        const mail = await startMail();
        const acct = await connectMail(t.me, mail);
        await server.deps.db
          .update(schema.mailConnections)
          .set({ preset: tc.preset })
          .where(eq(schema.mailConnections.id, acct.id));
        const cr = await t.mkMail(acct.id, {
          autoReplyEnabled: true,
          allowlist: [tc.sender],
          ...t.bound,
        });
        expect(cr.status).toBe(201);
        const bid: string = cr.body.bridge.id;
        await pollMail();

        // First authenticated message + follow-up reply MUST thread into one conversation and trigger 2 auto-replies.
        deliver(mail, tc.sender, `Order ${tc.preset}`, `[[reply:Hello ${tc.preset}!]]`, {
          id: `<root-${tc.preset}@c.test>`,
          auth: tc.validAuth,
        });
        expect(await pollMail()).toBe(1);
        await settle(server);
        expect(mail.sent).toHaveLength(1);
        const autoReplyId = (await parseMail(mail.sent[0]?.raw ?? "")).messageId;

        deliver(mail, tc.sender, `Re: Order ${tc.preset}`, `[[reply:Followup ${tc.preset}!]]`, {
          id: `<reply-${tc.preset}@c.test>`,
          inReplyTo: autoReplyId,
          auth: tc.validAuth,
        });
        expect(await pollMail()).toBe(1);
        await settle(server);
        const convsAfterValid = await convRows(bid);
        expect(convsAfterValid).toHaveLength(1);
        expect(convsAfterValid[0]?.externalKey.startsWith("email-unauth:")).toBe(false);
        expect(mail.sent).toHaveLength(2);
        const bodies = (await t.msgsOf(convsAfterValid[0]?.id ?? "")).map((m) => m.body);
        expect(bodies).toEqual(
          expect.arrayContaining([`[[reply:Hello ${tc.preset}!]]`, `[[reply:Followup ${tc.preset}!]]`]),
        );

        // Spoofed/external peer MUST land in a separate email-unauth:* conversation with zero auto-reply.
        deliver(mail, tc.sender, `Re: Order ${tc.preset}`, `[[reply:Spoof ${tc.preset}!]]`, {
          id: `<spoof-${tc.preset}@c.test>`,
          inReplyTo: autoReplyId,
          auth: tc.spoofAuth,
        });
        expect(await pollMail()).toBe(1);
        await settle(server);
        const convsAfterSpoof = await convRows(bid);
        expect(convsAfterSpoof).toHaveLength(2);
        expect(convsAfterSpoof.filter((c) => c.externalKey.startsWith("email-unauth:"))).toHaveLength(1);
        expect(mail.sent).toHaveLength(2);
      }
    },
    SERVER_TEST_MS,
  );
});
