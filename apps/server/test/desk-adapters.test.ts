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
import { connectImap } from "../src/integrations/mail";
import { buildMail, parseMail } from "../src/integrations/mime";
import type { RunningServer } from "../src/server";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { memberOf, seedWorkspace } from "./seed";

const synth = (...p: string[]) => p.join("-");
const sig = (sec: string, body: string) =>
  `sha256=${createHmac("sha256", sec).update(Buffer.from(body, "utf8")).digest("hex")}`;

let server: RunningServer;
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
  const mk = (body: Record<string, unknown>) => call(admin, "POST", `${w}/desk/bridges`, body);
  const patchBr = (id: string, body: Record<string, unknown>) =>
    call(admin, "PATCH", `${w}/desk/bridges/${id}`, body);
  const send = (cid: string, direction: "outbound" | "internal_note", body: string) =>
    call(member, "POST", `${w}/desk/conversations/${cid}/messages`, { direction, body });
  const msgsOf = async (cid: string) =>
    (await call(member, "GET", `${w}/desk/conversations/${cid}/messages`)).body.messages as {
      externalMessageId: string | null;
      body: string;
      attachments: { url?: string }[];
    }[];
  return { w, workspaceId, admin, member, agent, me, mk, patchBr, send, msgsOf };
}

const mails: FakeMailServer[] = [];
const servers: Server[] = [];
const startMail = async (opts?: Parameters<typeof startFakeMail>[0]) => {
  const m = await startFakeMail(opts);
  mails.push(m);
  return m;
};
const connectMail = (me: WorkspaceMember, m: FakeMailServer, address = m.user, imapPort = m.imapPort) =>
  connectImap(server.deps, me, {
    preset: "other",
    address,
    username: m.user,
    password: m.password,
    imapHost: m.host,
    imapPort,
    smtpHost: m.host,
    smtpPort: m.smtpPort,
  });

let mailSeq = 0;
function deliver(
  m: FakeMailServer,
  from: string,
  subject: string,
  text: string,
  o?: { to?: string; id?: string; inReplyTo?: string | null; extra?: string[] },
) {
  const built = buildMail({
    from,
    to: [o?.to ?? m.user],
    subject,
    text,
    date: new Date(),
    messageId: o?.id ?? `<in-${++mailSeq}@client.test>`,
    inReplyTo: o?.inReplyTo ?? null,
  });
  m.deliver("INBOX", o?.extra?.length ? `${o.extra.join("\r\n")}\r\n${built}` : built);
}

function failListProxy(targetPort: number, shouldFail: () => boolean): Promise<number> {
  const proxy = createServer((client) => {
    const up = netConnect({ host: "127.0.0.1", port: targetPort });
    let buf = "";
    client.on("data", (chunk: Buffer) => {
      if (!shouldFail()) return void up.write(chunk);
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\r\n"); at >= 0; at = buf.indexOf("\r\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const [tag = "*", cmd = ""] = line.split(" ");
        if (cmd.toUpperCase() === "LIST") client.write(`${tag} BAD simulated post-send LIST failure\r\n`);
        else up.write(`${line}\r\n`);
      }
    });
    up.on("data", (c) => client.write(c));
    for (const ev of ["close", "error"] as const) {
      client.on(ev, () => up.destroy());
      up.on(ev, () => client.destroy());
    }
  });
  servers.push(proxy);
  return new Promise<number>((res) =>
    proxy.listen(0, "127.0.0.1", () => {
      const a = proxy.address();
      res(typeof a === "object" && a ? a.port : 0);
    }),
  );
}

beforeAll(async () => {
  server = await startTestServer({
    fetchExternal: fakeFetch,
    env: { ALLOW_PRIVATE_NETWORKS: "true", ALLOW_PLAINTEXT_INTEGRATIONS: "true" },
    now: () => new Date(Date.now() + skewMs),
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);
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
    ["instagram", "instagram_meta", "instagram", "ig:", "id,username", false],
    ["facebook", "messenger_meta", "page", "fb:", "id,name", true],
  ] as const;

  for (const [platform, provider, obj, pfx, fields, msgType] of SPECS) {
    test(
      `${provider}: challenge, signed ingestion, echo/receipt ignore, accountRef mismatch, Graph send, test & epoch switch`,
      async () => {
        const t = await team();
        const [tok1, tok2] = [synth(platform, "tok", "v1"), synth(platform, "tok", "v2")];
        const [whSec, verTok] = [synth(platform, "wh", "sec", "0001"), synth(platform, "ver", "tok", "0001")];
        const cr = await t.mk({
          platform,
          provider,
          label: `${platform} main`,
          baseUrl: "https://graph.example/v21.0",
          accountRef: "acct-100",
          apiToken: tok1,
          webhookSecret: whSec,
          verifyToken: verTok,
          agentId: t.agent.id,
          autoReplyEnabled: true,
          allowlist: ["user-42"],
        });
        const bid: string = cr.body.bridge.id;
        const hook = `${server.url}/api/v1/webhooks/bridges/${bid}`;
        expect(cr.status).toBe(201);
        expect(cr.body).toMatchObject({
          tokenizedWebhookUrl: null,
          webhookSecret: whSec,
          verifyToken: verTok,
        });

        const testRes = await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/test`);
        expect(testRes.body).toEqual({ ok: true, status: 200, message: "Connection verified" });
        expect(calls.at(-1)?.url).toBe(`https://graph.example/v21.0/acct-100?fields=${fields}`);
        expect(calls.at(-1)?.headers.get("authorization")).toBe(`Bearer ${tok1}`);

        const getChal = (tok: string, c: string) =>
          fetch(`${hook}?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=${c}`);
        expect((await getChal("bad", "c1")).status).toBe(403);
        const okVer = await getChal(verTok, "chal_ok");
        expect([okVer.status, await okVer.text()]).toEqual([200, "chal_ok"]);

        const wrap = (id: string, messaging: Record<string, unknown>[]) =>
          JSON.stringify({ object: obj, entry: [{ id, time: 1700000000, messaging }] });
        const ev = (sId: string, rId: string, extra: Record<string, unknown>) => ({
          sender: { id: sId },
          recipient: { id: rId },
          ...extra,
        });

        const sample = wrap("acct-100", [ev("user-42", "acct-100", { message: { mid: "m-s", text: "hi" } })]);
        expect((await post(hook, sample, { "x-hub-signature-256": "sha256=deadbeef" })).status).toBe(401);
        expect((await postSig(`${hook}/${whSec}`, whSec, sample)).status).toBe(401);

        // Echo, delivery, read, and reaction events MUST be ignored (zero conversations, zero loops).
        calls.length = 0;
        const noise = [
          ev("acct-100", "user-42", { message: { mid: "m-echo", is_echo: true, text: "bot" } }),
          ev("user-42", "acct-100", { delivery: { mids: ["m-1"], watermark: 1 } }),
          ev("user-42", "acct-100", { read: { watermark: 2 } }),
          ev("user-42", "acct-100", { reaction: { mid: "m-1", action: "react" } }),
        ];
        for (const item of noise) {
          const r = await postSig(hook, whSec, wrap("acct-100", [item]));
          expect([r.status, ((await r.json()) as { ignored?: boolean }).ignored]).toEqual([200, true]);
        }
        await settle(server);
        expect([await convRows(bid), calls]).toEqual([[], []]);

        // accountRef mismatch fails closed (403).
        const badBody = wrap("acct-999", [ev("user-42", "acct-999", { message: { mid: "m-w", text: "x" } })]);
        const wrong = await postSig(hook, whSec, badBody);
        const wrongJson = (await wrong.json()) as { error?: { code?: string } };
        expect([wrong.status, wrongJson.error?.code]).toEqual([403, "desk.account_mismatch"]);

        // Valid inbound message -> stable ig:/fb: key, auto-reply, idempotent retry.
        const inBody = wrap("acct-100", [
          ev("user-42", "acct-100", { message: { mid: "m1", text: "[[reply:Hi!]]" } }),
        ]);
        const inRes = await postSig(hook, whSec, inBody);
        const { conversationId: cid1 } = (await inRes.json()) as { conversationId: string };
        expect(inRes.status).toBe(202);
        await settle(server);
        const conv1 = (await convRows(bid))[0];
        expect(conv1).toMatchObject({ externalKey: `${pfx}user-42`, contactHandle: "user-42" });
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

        // Outbound Graph API send payload check.
        calls.length = 0;
        expect((await t.send(cid1, "outbound", "Manual reply")).status).toBe(201);
        await settle(server);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe("https://graph.example/v21.0/acct-100/messages");
        expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${tok1}`);
        const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
        expect(sent).toMatchObject({ recipient: { id: "user-42" }, message: { text: "Manual reply" } });
        expect(sent.messaging_type).toBe(msgType ? "RESPONSE" : undefined);

        // Destination switch rejects apiToken reuse, bumps epoch, rotates secrets & isolates conversations.
        const reuse = await t.patchBr(bid, { accountRef: "acct-200", apiToken: tok1 });
        expect([reuse.status, reuse.body.error?.params?.field]).toEqual([400, "apiToken"]);
        const sw = await t.patchBr(bid, { accountRef: "acct-200", apiToken: tok2 });
        expect([sw.status, sw.body.bridge.destinationEpoch]).toEqual([200, 2]);
        expect([sw.body.webhookSecret !== whSec, sw.body.verifyToken !== verTok]).toEqual([true, true]);
        expect((await getChal(verTok, "old")).status).toBe(403);
        const okNew = await getChal(sw.body.verifyToken, "ok");
        expect([okNew.status, await okNew.text()]).toEqual([200, "ok"]);
        const ep2 = wrap("acct-200", [
          ev("user-42", "acct-200", { message: { mid: "m-e2", text: "Epoch 2" } }),
        ]);
        expect((await postSig(hook, whSec, ep2)).status).toBe(401);
        const ep2Res = await postSig(hook, sw.body.webhookSecret, ep2);
        const { conversationId: cid2 } = (await ep2Res.json()) as { conversationId: string };
        expect(cid2).not.toBe(cid1);
        expect((await t.send(cid1, "outbound", "stale")).status).toBe(409);
      },
      SERVER_TEST_MS,
    );
  }
});

describe("Email (email_imap) direct IMAP/SMTP adapter", () => {
  test(
    "validation, testDeskBridge, webhook rejection, baseline poll, idempotent re-poll & loop/bounce filtering",
    async () => {
      const [t, other] = [await team(), await team()];
      const mail = await startMail();
      const [acct, otherAcct] = [await connectMail(t.me, mail), await connectMail(other.me, mail)];
      const now = new Date();
      const [compId, staleId] = [newId("mail"), newId("mail")];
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

      const mkMail = (mailConnectionId?: string, extra?: Record<string, unknown>) =>
        t.mk({
          platform: "email",
          provider: "email_imap",
          label: "Support",
          ...(mailConnectionId ? { mailConnectionId } : {}),
          ...extra,
        });
      expect((await mkMail()).status).toBe(400);
      expect((await mkMail(otherAcct.id)).status).toBe(404);
      expect((await mkMail(compId)).status).toBe(400);
      expect((await mkMail(staleId)).status).toBe(400);

      const cr = await mkMail(acct.id, { agentId: t.agent.id });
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
      expect((await post(hook, "{}")).status).toBe(404);
      expect((await fetch(`${hook}?hub.mode=subscribe`)).status).toBe(404);
      expect((await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/rotate-secret`, {})).status).toBe(400);
      const tOk = await call(t.admin, "POST", `${t.w}/desk/bridges/${bid}/test`);
      expect(tOk.body).toMatchObject({ ok: true, status: 200 });

      // First poll baselines existing mail without backfilling.
      deliver(mail, "old@client.test", "Old", "Skip");
      expect(await pollMail()).toBe(0);
      expect(await convRows(bid)).toHaveLength(0);
      const cur = (await brRow(bid))?.mailCursorJson;
      expect(cur).toMatchObject({ accountId: acct.id, folder: "INBOX", lastUid: 1 });

      // Ignore self-sent, Auto-Submitted, Precedence: bulk, bounce, spoofed From; ingest 1 genuine email.
      deliver(mail, mail.user, "Self", "loop");
      deliver(mail, "ooo@client.test", "OOO", "away", { extra: ["Auto-Submitted: auto-replied"] });
      deliver(mail, "news@list.test", "News", "promo", { extra: ["Precedence: bulk"] });
      deliver(mail, "mailer-daemon@mx.test", "Bounce", "550", { extra: ["Return-Path: <>"] });
      const spoof = `From: a@c.test, b@c.test\r\nTo: ${mail.user}\r\nSubject: X\r\nMessage-ID: <m@c.test>\r\n\r\nSkip`;
      mail.deliver("INBOX", spoof);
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
      const patchCur = { mailCursorJson: { ...saved, lastUid: 1 } };
      await server.deps.db
        .update(schema.externalBridges)
        .set(patchCur)
        .where(eq(schema.externalBridges.id, bid));
      expect(await pollMail()).toBe(0);
      expect(await t.msgsOf(convs[0]?.id ?? "")).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "SMTP reply headers, In-Reply-To & subject threading, auto-reply note exclusion, sentOutOf no-double-send, ON DELETE SET NULL revoke & epoch switch",
    async () => {
      const t = await team();
      const mail1 = await startMail();
      let failList = false;
      const acct1 = await connectMail(
        t.me,
        mail1,
        mail1.user,
        await failListProxy(mail1.imapPort, () => failList),
      );
      const { body: cr } = await t.mk({
        platform: "email",
        provider: "email_imap",
        label: "Desk Mail",
        mailConnectionId: acct1.id,
        agentId: t.agent.id,
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
      });
      const bid: string = cr.bridge.id;
      await pollMail();

      // Inbound email triggers opt-in auto-reply via SMTP with Re:, In-Reply-To, References.
      deliver(mail1, "Joao <joao@client.test>", "Order 99", "[[reply:Shipped today!]]", {
        id: "<c99a@c.test>",
      });
      expect(await pollMail()).toBe(1);
      await settle(server);
      const conv1 = (await convRows(bid))[0];
      if (!conv1) throw new Error("expected conversation");
      expect(mail1.sent).toHaveLength(1);
      expect(mail1.sent[0]).toMatchObject({ from: mail1.user, to: ["joao@client.test"] });
      const auto1 = await parseMail(mail1.sent[0]?.raw ?? "");
      expect(auto1).toMatchObject({
        subject: "Re: Order 99",
        inReplyTo: "<c99a@c.test>",
        references: "<c99a@c.test>",
      });
      expect(auto1.messageId).toMatch(/^<vanr\.ems_.+@workshop\.test>$/);

      // Internal note stays excluded from email auto-reply prompt.
      await t.send(conv1.id, "internal_note", "INTERNAL_VIP_SECRET");
      const prompts: string[] = [];
      const origComplete = server.deps.runtime.complete.bind(server.deps.runtime);
      server.deps.runtime.complete = (async (req) => {
        prompts.push(req.prompt);
        return origComplete(req);
      }) as typeof server.deps.runtime.complete;
      try {
        deliver(mail1, "joao@client.test", "Re: Order 99", "[[reply:Checking!]]", {
          inReplyTo: auto1.messageId,
        });
        expect(await pollMail()).toBe(1);
        await settle(server);
      } finally {
        server.deps.runtime.complete = origComplete;
      }
      expect(prompts[0]).not.toContain("INTERNAL_VIP_SECRET");
      const auto2 = await parseMail(mail1.sent[1]?.raw ?? "");

      // Manual reply preserves Re:, In-Reply-To, References and persists outbound RFC Message-ID.
      await t.patchBr(bid, { autoReplyEnabled: false });
      const manual = await t.send(conv1.id, "outbound", "Tracking BR123.");
      await settle(server);
      const parsedMan = await parseMail(mail1.sent[2]?.raw ?? "");
      expect([parsedMan.subject, parsedMan.inReplyTo]).toEqual(["Re: Order 99", auto2.messageId]);
      expect(parsedMan.references).toContain("<c99a@c.test>");
      const manRow = await msgRow(manual.body.message.id);
      expect([manRow?.deliveryStatus, manRow?.externalMessageId]).toEqual(["sent", parsedMan.messageId]);

      // Customer In-Reply-To (changed subject) + normalized-subject reply thread into conv1; cross-sender spoof isolated!
      deliver(mail1, "joao@client.test", "Different subject", "Got tracking!", {
        inReplyTo: parsedMan.messageId,
      });
      deliver(mail1, "joao@client.test", "Re: Fwd: Enc: Res:   Order 99 ", "By subject!");
      deliver(mail1, "eve@evil.test", "Hijack", "Inject", { inReplyTo: parsedMan.messageId });
      expect(await pollMail()).toBe(3);
      expect(await convRows(bid)).toHaveLength(2);
      const bodies = (await t.msgsOf(conv1.id)).map((m) => m.body);
      expect(bodies).toContain("Got tracking!");
      expect(bodies).toContain("By subject!");
      expect(bodies).not.toContain("Inject");

      // sentOutOf(err) double-send protection: post-SMTP IMAP LIST fails -> marked sent, NEVER retried!
      failList = true;
      const before = mail1.sent.length;
      const postErr = await t.send(conv1.id, "outbound", "Post-accept IMAP fail");
      await settle(server);
      failList = false;
      const postRow = await msgRow(postErr.body.message.id);
      expect([mail1.sent.length - before, postRow?.deliveryStatus, postRow?.deliveryAttempts]).toEqual([
        1,
        "sent",
        1,
      ]);

      // Permanent SMTP 550 rejection fails without retry (1 attempt).
      const refMail = await startMail({ refuse: "refused@client.test" });
      const refAcct = await connectMail(t.me, refMail, "desk-refuse@workshop.test");
      const { body: refBr } = await t.mk({
        platform: "email",
        provider: "email_imap",
        label: "Refuse",
        mailConnectionId: refAcct.id,
      });
      await pollMail();
      deliver(refMail, "refused@client.test", "Bad", "550", { to: "desk-refuse@workshop.test" });
      await pollMail();
      const refConv = (await convRows(refBr.bridge.id))[0];
      if (!refConv) throw new Error("expected refuse conversation");
      const perm = await t.send(refConv.id, "outbound", "Reply 550");
      await settle(server);
      const permRow = await msgRow(perm.body.message.id);
      expect([permRow?.deliveryStatus, permRow?.deliveryAttempts, refMail.sent.length]).toEqual([
        "failed",
        1,
        0,
      ]);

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
      const revRow = await msgRow(pendingId);
      expect(revRow).toMatchObject({
        deliveryStatus: "revoked",
        deliveryError: "mail_connection_unavailable",
      });
      expect(mail2.sent).toHaveLength(0);
      const postDel = await t.send(ep2Conv.id, "outbound", "After disconnect");
      expect([postDel.status, postDel.body.error?.code]).toEqual([409, "desk.mail_connection_unavailable"]);
    },
    SERVER_TEST_MS,
  );
});
