// Composio mailboxes wired through the workspace consumers: agent tools, sector mail and the Desk email bridge.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { createSealer } from "@vanr/engine/seal";
import { eq } from "drizzle-orm";
import type { ChannelRow } from "../src/channels";
import { channelInWorkspace } from "../src/channels";
import { configureDeskLimitsForTest, pollDeskEmailBridges } from "../src/integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import { setAgentMailbox } from "../src/integrations/mail";
import { mailToolsFor } from "../src/integrations/mail-tools";
import { buildMail, parseMail } from "../src/integrations/mime";
import { runSectorMail, sectorMailbox } from "../src/integrations/sector-mail";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { toolRun } from "./integration-run";
import { call, seedAgent, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

const KEY = "composio-int-key";
let server: RunningServer;
let model: ScriptedDesk;
let n = 0;

interface FakeMessage {
  id: string;
  raw: string;
  labelIds: string[];
  threadId: string;
}

const gmail = {
  messages: [] as FakeMessage[],
  sent: [] as string[],
  drafts: [] as string[],
};

const proxyFetch = Object.assign(
  async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("x-api-key")).toBe(KEY);
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      method?: string;
      endpoint?: string;
      body?: Record<string, unknown>;
    };
    const url = new URL(body.endpoint ?? "");
    if (url.pathname.endsWith("/labels")) {
      return Response.json({
        status: 200,
        data: {
          labels: [
            { id: "INBOX", name: "INBOX", type: "system" },
            { id: "SENT", name: "SENT", type: "system" },
            { id: "DRAFT", name: "DRAFT", type: "system" },
            { id: "TRASH", name: "TRASH", type: "system" },
          ],
        },
      });
    }
    if (url.pathname.endsWith("/messages") && body.method === "GET") {
      return Response.json({
        status: 200,
        data: { messages: gmail.messages.map((m) => ({ id: m.id, threadId: m.threadId })) },
      });
    }
    if (url.pathname.endsWith("/messages/send")) {
      const raw = Buffer.from(String(body.body?.raw ?? ""), "base64url").toString("utf8");
      gmail.sent.push(raw);
      return Response.json({ status: 200, data: { id: `sent_${gmail.sent.length}` } });
    }
    if (url.pathname.endsWith("/drafts")) {
      const raw = Buffer.from(
        String((body.body?.message as { raw?: string } | undefined)?.raw ?? ""),
        "base64url",
      ).toString("utf8");
      gmail.drafts.push(raw);
      return Response.json({
        status: 200,
        data: { id: `draft_${gmail.drafts.length}`, message: { id: "d1" } },
      });
    }
    if (url.pathname.includes("/messages/") && url.pathname.endsWith("/modify")) {
      return Response.json({ status: 200, data: { id: "m" } });
    }
    if (url.pathname.includes("/messages/") && url.pathname.endsWith("/trash")) {
      return Response.json({ status: 200, data: { id: "m" } });
    }
    const id = url.pathname.split("/").at(-1) ?? "";
    if (url.pathname.includes("/messages/")) {
      const msg = gmail.messages.find((m) => m.id === id);
      if (!msg) return new Response("missing", { status: 404 });
      return Response.json({
        status: 200,
        data: {
          id: msg.id,
          threadId: msg.threadId,
          labelIds: msg.labelIds,
          raw: Buffer.from(msg.raw).toString("base64url"),
        },
      });
    }
    return new Response(`unexpected ${body.endpoint}`, { status: 404 });
  },
  { preconnect: () => {} },
) as typeof fetch;

beforeAll(async () => {
  server = await startTestServer({
    env: {
      ALLOW_PRIVATE_NETWORKS: "true",
      COMPOSIO_API_KEY: KEY,
      COMPOSIO_API_URL: "https://composio.test",
      COMPOSIO_GMAIL_AUTH_CONFIG: "ac_gmail",
    },
    fetchExternal: proxyFetch,
  });
  model = scriptedDesk({ test: true });
  bindDeskRuntime(server.deps, { model: model.port });
}, SERVER_TEST_MS);

afterAll(async () => {
  resetDeskRuntimeForTest(server.deps);
  await server.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  gmail.messages = [];
  gmail.sent = [];
  gmail.drafts = [];
  configureDeskLimitsForTest({ outboundRetryDelayMs: 0, outboundClaimLeaseMs: 1_000, mailPollMs: 60_000 });
});

let seq = 0;
async function team() {
  const id = ++seq;
  const admin = await signedIn(server, "Ana", `ana${id}@composio.test`);
  const { workspaceId, general } = await seedWorkspace(server, admin, `W${id}`);
  const agent = await seedAgent(server, workspaceId, admin, `lia${id}`, [general]);
  const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
  if (!channel) throw new Error("no channel");
  return { admin, workspaceId, general, agent, channel: channel as ChannelRow };
}

async function accountOf(
  workspaceId: string,
  createdBy: string,
  address: string,
  provider: "gmail" | "outlook" = "gmail",
) {
  const id = newId("mail");
  const now = new Date();
  await server.deps.db.insert(schema.mailConnections).values({
    id,
    workspaceId,
    provider,
    preset: null,
    via: "composio",
    address,
    label: "Composio",
    status: "active",
    secret: createSealer(server.deps.config.authSecret, "mail").seal(
      JSON.stringify({ via: "composio", connectedAccountId: `ca_${id}` }),
    ),
    createdBy,
    createdAt: now,
    updatedAt: now,
  });
  const [row] = await server.deps.db
    .select()
    .from(schema.mailConnections)
    .where(eq(schema.mailConnections.id, id));
  if (!row) throw new Error("account insert failed");
  return row;
}

function rawFrom(o: {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  messageId: string;
  auth?: string;
}) {
  const mail = buildMail({
    from: o.from,
    to: [o.to],
    subject: o.subject,
    text: o.text,
    date: new Date(),
    messageId: o.messageId,
  });
  return [
    ...(o.replyTo ? [`Reply-To: ${o.replyTo}`] : []),
    ...(o.auth ? [`Authentication-Results: ${o.auth}`] : []),
    mail,
  ].join("\r\n");
}

describe("Composio mail runtime", () => {
  test(
    "agent tools list, search, read and reply through a Composio Gmail account",
    async () => {
      const t = await team();
      const address = `agent${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        policy: { recipientAllowlist: ["@partner.test"], sendsPerDay: 5 },
      });
      // Keep the mailbox's agent non-Principal, as the mailbox fixture's owner must be.
      await seedAgent(server, t.workspaceId, t.admin, `kai${n}`, []);
      gmail.messages.push({
        id: "m1",
        threadId: "t1",
        labelIds: ["INBOX", "UNREAD"],
        raw: rawFrom({
          from: "Buyer <buyer@partner.test>",
          to: address,
          subject: "Order 1",
          text: "Need help",
          messageId: "<m1@partner.test>",
        }),
      });
      const run = toolRun(server.deps, t.agent, t.channel, { decide: () => "approved" });
      const tools = await mailToolsFor(run.ctx);
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["mail_search", "mail_read", "mail_reply", "mail_send"]),
      );
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      const found = await byName.get("mail_search")?.run(run.ctx, {
        account: address,
        folder: "INBOX",
        subject: "Order 1",
        unreadOnly: false,
        limit: 10,
      });
      expect(JSON.stringify(found)).toContain("Order 1");
      const read = await byName.get("mail_read")?.run(run.ctx, {
        account: address,
        folder: "INBOX",
        uid: "m1",
      });
      expect(JSON.stringify(read)).toContain("Need help");
      const replied = await byName.get("mail_reply")?.run(run.ctx, {
        account: address,
        folder: "INBOX",
        uid: "m1",
        text: "On it",
        replyAll: false,
      });
      expect(replied).toBeDefined();
      const [queued] = await server.deps.db
        .select()
        .from(schema.outbox)
        .where(eq(schema.outbox.workspaceId, t.workspaceId));
      const payload = queued?.payload as { raw?: string } | undefined;
      expect(payload?.raw).toBeDefined();
      const sent = await parseMail(payload?.raw ?? "");
      expect([sent.to, sent.subject, sent.inReplyTo, sent.text]).toEqual([
        ["buyer@partner.test"],
        "Re: Order 1",
        "<m1@partner.test>",
        "On it",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "sector mail sends and replies through a Composio Gmail mailbox with Reply-To resolution",
    async () => {
      const t = await team();
      const address = `sector${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const sectorId = newId("sec");
      await server.deps.db.insert(schema.sectors).values({
        id: sectorId,
        workspaceId: t.workspaceId,
        name: "Support",
        slug: `support-${sectorId.slice(-6).toLowerCase()}`,
      });
      const policy = {
        folders: [],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: ["@partner.test"],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      await server.deps.db.insert(schema.sectorGrants).values({
        id: newId("sgr"),
        workspaceId: t.workspaceId,
        sectorId,
        resourceKind: "mail_connection",
        resourceId: account.id,
        policy,
        mode: "use",
      });
      const box = await sectorMailbox(server.deps.db, { workspaceId: t.workspaceId, sectorId }, account.id);
      if ("refused" in box) throw new Error(box.refused);
      const where = { workspaceId: t.workspaceId, sectorId };
      const sent = await runSectorMail(server.deps, where, box, "send", {
        to: ["buyer@partner.test"],
        subject: "Quote",
        text: "Here it is",
      });
      expect(sent).toMatchObject({ ok: true, output: { sent: true, to: ["buyer@partner.test"] } });
      expect(gmail.sent).toHaveLength(1);

      gmail.messages.push({
        id: "m2",
        threadId: "t2",
        labelIds: ["INBOX"],
        raw: rawFrom({
          from: "Buyer <buyer@partner.test>",
          to: address,
          replyTo: "support@partner.test",
          subject: "Ticket",
          text: "Help",
          messageId: "<m2@partner.test>",
        }),
      });
      const wrong = await runSectorMail(server.deps, where, box, "reply", {
        uid: "m2",
        to: ["buyer@partner.test"],
        text: "No",
      });
      expect(wrong.ok).toBe(false);
      if (!wrong.ok) expect(wrong.error).toContain("support@partner.test");
      const reply = await runSectorMail(server.deps, where, box, "reply", {
        uid: "m2",
        to: ["support@partner.test"],
        text: "Sure",
      });
      expect(reply).toMatchObject({ ok: true, output: { sent: true, to: ["support@partner.test"] } });
      const raw = await parseMail(gmail.sent.at(-1) ?? "");
      expect([raw.to, raw.subject, raw.inReplyTo, raw.references]).toEqual([
        ["support@partner.test"],
        "Re: Ticket",
        "<m2@partner.test>",
        "<m2@partner.test>",
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "Desk email bridge accepts a Composio account: test, inbound poll, authentication and auto-reply",
    async () => {
      const t = await team();
      const address = `desk${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const sectorId = await seedDeskSector(server, t.workspaceId);
      const created = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "Mail",
        mailConnectionId: account.id,
        sectorId,
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      expect(created.status).toBe(201);
      const bridgeId: string = created.body.bridge.id;
      const tested = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges/${bridgeId}/test`);
      expect(tested.body).toMatchObject({ ok: true, status: 200 });
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(0);
      gmail.messages.push({
        id: "in1",
        threadId: "th-in1",
        labelIds: ["INBOX"],
        raw: rawFrom({
          from: "Joao <joao@client.test>",
          to: address,
          subject: "Order 99",
          text: "Where is my order?",
          messageId: "<in1@client.test>",
          auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
        }),
      });
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(1);
      await settle(server);
      const convs = await server.deps.db
        .select()
        .from(schema.externalConversations)
        .where(eq(schema.externalConversations.bridgeId, bridgeId));
      expect(convs).toHaveLength(1);
      expect(convs[0]).toMatchObject({
        contactHandle: "joao@client.test",
        subject: "Order 99",
      });
      expect(gmail.sent).toHaveLength(1);
      const sent = await parseMail(gmail.sent[0] ?? "");
      expect([sent.to, sent.subject, sent.inReplyTo]).toEqual([
        ["joao@client.test"],
        "Re: Order 99",
        "<in1@client.test>",
      ]);
      expect(sent.text).toContain("Thanks!");
    },
    SERVER_TEST_MS,
  );
});
