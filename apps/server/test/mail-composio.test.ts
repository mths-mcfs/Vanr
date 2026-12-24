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
import { mailToolsFor, visible } from "../src/integrations/mail-tools";
import {
  pollComposio,
  revalidateRoutineMailAccess,
  routineSnapshotWhere,
} from "../src/integrations/mail-trigger";
import { buildMail, parseMail } from "../src/integrations/mime";
import { runSectorMail, sectorMailbox } from "../src/integrations/sector-mail";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { toolRun } from "./integration-run";
import { call, seedAgent, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

const TEST_PROXY_CRED = "composio-test-credential-value";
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
  sentBodies: [] as { raw: string; threadId?: string }[],
  drafts: [] as string[],
  failNextSendStatus: null as number | null,
  failNextReadId: null as string | null,
};

const proxyFetch = Object.assign(
  async (_input: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("x-api-key")).toBe(TEST_PROXY_CRED);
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
      if (gmail.failNextSendStatus !== null) {
        const status = gmail.failNextSendStatus;
        gmail.failNextSendStatus = null;
        return new Response("upstream failure", { status });
      }
      const raw = Buffer.from(String(body.body?.raw ?? ""), "base64url").toString("utf8");
      gmail.sent.push(raw);
      gmail.sentBodies.push({
        raw,
        ...(typeof body.body?.threadId === "string" ? { threadId: body.body.threadId } : {}),
      });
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
      if (gmail.failNextReadId === id) {
        gmail.failNextReadId = null;
        return new Response("read boom", { status: 500 });
      }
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
      COMPOSIO_API_KEY: TEST_PROXY_CRED,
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

beforeEach(async () => {
  gmail.messages = [];
  gmail.sent = [];
  gmail.sentBodies = [];
  gmail.drafts = [];
  gmail.failNextSendStatus = null;
  gmail.failNextReadId = null;
  await server.deps.db.update(schema.externalBridges).set({ enabled: false });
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
      expect(gmail.sentBodies[0]?.threadId).toBe("th-in1");
      expect(gmail.sent[0]).toContain("Auto-Submitted: auto-replied");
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

  test(
    "enforces trash K3 aliases, folder restriction, bare address check, reply isolation, uncertain sends, and routine lookback/revalidation",
    async () => {
      const t = await team();
      const address = `guard${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        deletable: false,
        policy: {
          folders: ["INBOX"],
          recipientAllowlist: ["@partner.test"],
          sendsPerDay: 5,
          lookbackDays: 7,
        },
      });
      await seedAgent(server, t.workspaceId, t.admin, `kai${n}`, []);
      gmail.messages.push({
        id: "m_in",
        threadId: "t_in",
        labelIds: ["INBOX"],
        raw: rawFrom({
          from: "buyer@partner.test",
          to: address,
          subject: "Fresh",
          text: "Hello",
          messageId: "<m_in@partner.test>",
        }),
      });
      gmail.messages.push({
        id: "m_sent_only",
        threadId: "t_s",
        labelIds: ["SENT"],
        raw: rawFrom({
          from: "buyer@partner.test",
          to: address,
          subject: "Secret",
          text: "Sent only",
          messageId: "<m_s@partner.test>",
        }),
      });
      const run = toolRun(server.deps, t.agent, t.channel, { decide: () => "approved" });
      const tools = await mailToolsFor(run.ctx);
      const byName = new Map(tools.map((tool) => [tool.name, tool]));

      // Folder restriction: reading a SENT-only message via folder=INBOX fails closed.
      await expect(
        byName.get("mail_read")?.run(run.ctx, { account: address, folder: "INBOX", uid: "m_sent_only" }),
      ).rejects.toThrow();

      // Move to Trash aliases must require K3 delete permission even with whitespace/case/Graph alias
      // (with open folders so folderAllowed doesn't mask the trash K3 check).
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        deletable: false,
        policy: { folders: [], recipientAllowlist: ["@partner.test"], sendsPerDay: 5, lookbackDays: 7 },
      });
      for (const trashAlias of [" Trash ", "TRASH", "Deleted Items", "deleteditems"]) {
        await expect(
          byName.get("mail_organize")?.plan?.(run.ctx, {
            account: address,
            folder: "INBOX",
            uid: "m_in",
            moveTo: trashAlias,
          }),
        ).rejects.toThrow(/can't delete/i);
      }
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        deletable: true,
        policy: { folders: [], recipientAllowlist: ["@partner.test"], sendsPerDay: 5, lookbackDays: 7 },
      });
      for (const trashAlias of [" Trash ", "TRASH", "Deleted Items", "deleteditems"]) {
        const plan = await byName.get("mail_organize")?.plan?.(run.ctx, {
          account: address,
          folder: "INBOX",
          uid: "m_in",
          moveTo: trashAlias,
        });
        expect(plan).toMatchObject({ effect: "K3", policy: "ask" });
      }
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        deletable: false,
        policy: {
          folders: ["INBOX"],
          recipientAllowlist: ["@partner.test"],
          sendsPerDay: 5,
          lookbackDays: 7,
        },
      });

      // Ambiguous group address rejected before approval/send (even on an allowed domain).
      const badSend = await run.run(tools, "mail_send", {
        account: address,
        to: ["team:buyer@partner.test"],
        subject: "X",
        text: "Y",
      });
      expect(badSend.isError).toBe(true);
      expect(JSON.stringify(badSend)).toContain("Use a full email address");

      // Sector mail: independent reply disablement, strict schema, pre-send refusal vs uncertain send.
      const sectorId = newId("sec");
      await server.deps.db.insert(schema.sectors).values({
        id: sectorId,
        workspaceId: t.workspaceId,
        name: "Ops",
        slug: `ops-${sectorId.slice(-6).toLowerCase()}`,
      });
      const policy = {
        folders: [],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: ["@partner.test"],
        sendsPerDay: 2,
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
      const where = { workspaceId: t.workspaceId, sectorId };
      await server.deps.db
        .update(schema.mailConnections)
        .set({ disabledActions: ["reply"] })
        .where(eq(schema.mailConnections.id, account.id));
      const boxReplyOff = await sectorMailbox(server.deps.db, where, account.id);
      if ("refused" in boxReplyOff) throw new Error(boxReplyOff.refused);
      const replyOff = await runSectorMail(server.deps, where, boxReplyOff, "reply", {
        uid: "m_in",
        to: ["buyer@partner.test"],
        text: "Blocked",
      });
      expect(replyOff.ok).toBe(false);
      if (!replyOff.ok) expect(replyOff.error).toContain('"reply" is off');
      // `send` still works when only `reply` is disabled, and `send` rejects `uid`.
      const sendWithUid = await runSectorMail(server.deps, where, boxReplyOff, "send", {
        uid: "m_in",
        to: ["buyer@partner.test"],
        subject: "X",
        text: "No",
      });
      expect(sendWithUid.ok).toBe(false);
      const sendOk = await runSectorMail(server.deps, where, boxReplyOff, "send", {
        to: ["buyer@partner.test"],
        subject: "Allowed",
        text: "Ok",
      });
      expect(sendOk.ok).toBe(true);

      // Re-enable reply: pre-send read failure returns ok:false with zero extra quota consumed.
      await server.deps.db
        .update(schema.mailConnections)
        .set({ disabledActions: [] })
        .where(eq(schema.mailConnections.id, account.id));
      const box = await sectorMailbox(server.deps.db, where, account.id);
      if ("refused" in box) throw new Error(box.refused);
      gmail.failNextReadId = "m_in";
      const readFailed = await runSectorMail(server.deps, where, box, "reply", {
        uid: "m_in",
        to: ["buyer@partner.test"],
        text: "Hi",
      });
      expect(readFailed.ok).toBe(false);
      const usageAfterReadFail = await server.deps.db
        .select()
        .from(schema.integrationUsage)
        .where(eq(schema.integrationUsage.sectorId, sectorId));
      expect(usageAfterReadFail).toHaveLength(1);

      // Ambiguous Composio send (HTTP 500) retains quota unit and throws.
      gmail.failNextSendStatus = 500;
      await expect(
        runSectorMail(server.deps, where, box, "reply", {
          uid: "m_in",
          to: ["buyer@partner.test"],
          text: "Maybe sent",
        }),
      ).rejects.toThrow();
      const usageAfterUncertain = await server.deps.db
        .select()
        .from(schema.integrationUsage)
        .where(eq(schema.integrationUsage.sectorId, sectorId));
      expect(usageAfterUncertain).toHaveLength(2);

      // Desk ambiguous Composio send marks delivery ambiguous without auto-retry.
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "DeskMail",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: true,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      await pollDeskEmailBridges(server.deps, { force: true });
      gmail.failNextSendStatus = 500;
      gmail.messages.push({
        id: "in_amb",
        threadId: "th-amb",
        labelIds: ["INBOX"],
        raw: rawFrom({
          from: "Joao <joao@client.test>",
          to: address,
          subject: "Order Amb",
          text: "Ping",
          messageId: "<in_amb@client.test>",
          auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
        }),
      });
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(1);
      await settle(server);
      const outbound = (
        await server.deps.db
          .select()
          .from(schema.externalMessages)
          .where(eq(schema.externalMessages.bridgeId, bridgeId))
      ).find((m) => m.direction === "outbound");
      expect(outbound?.deliveryStatus).toBe("ambiguous");

      // Routine polling: lookbackDays fails closed on missing Date, and snapshot WHERE prevents stale cursor overwrite.
      const routineId = newId("rtn");
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const startCursor = {
        accountId: account.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: Date.parse("2026-11-14T00:00:00Z"),
        watermarkMs: Date.parse("2026-11-14T00:00:00Z"),
        seenAtWatermark: [] as string[],
      };
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "Mail watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: startCursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const [routineRow] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!routineRow) throw new Error("routine insert failed");
      const lookbackPolicy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: 7,
        recipientAllowlist: ["@partner.test"],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      const noDateParsed = await parseMail(
        `From: buyer@partner.test\r\nTo: ${address}\r\nSubject: NoDate\r\n\r\nNo date header`,
      );
      expect(visible(lookbackPolicy, noDateParsed, new Date())).toBe(false);
      gmail.messages = [
        {
          id: "m_nodate",
          threadId: "t_nd",
          labelIds: ["INBOX"],
          raw: `From: buyer@partner.test\r\nTo: ${address}\r\nSubject: NoDate\r\n\r\nNo date header`,
        },
      ];
      expect(await pollComposio(server.deps, routineRow, t.agent.id, account, trigger, lookbackPolicy)).toBe(
        0,
      );

      // Revalidation: archived agent fails closed; changing routine version mid-poll prevents cursor overwrite.
      const freshParsed = await parseMail(
        rawFrom({
          from: "buyer@partner.test",
          to: address,
          subject: "Fresh",
          text: "Hello",
          messageId: "<f1@partner.test>",
        }),
      );
      expect(
        await revalidateRoutineMailAccess(
          server.deps,
          routineRow,
          t.agent.id,
          account.id,
          "INBOX",
          freshParsed,
        ),
      ).toBe(false);

      const newCursor = {
        accountId: account.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: Date.parse("2026-12-01T00:00:00Z"),
      };
      await server.deps.db
        .update(schema.routines)
        .set({ version: 2, cursor: newCursor })
        .where(eq(schema.routines.id, routineId));
      const staleWrite = await server.deps.db
        .update(schema.routines)
        .set({ cursor: startCursor })
        .where(routineSnapshotWhere(routineRow, t.agent.id, account.id, "INBOX"))
        .returning({ id: schema.routines.id });
      expect(staleWrite).toHaveLength(0);
      const [afterRoutine] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      expect(afterRoutine?.cursor).toEqual(newCursor);
      const executions = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(executions).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );
});
