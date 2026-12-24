// Composio mailboxes wired through the workspace consumers: agent tools, sector mail and the Desk email bridge.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { createSealer } from "@vanr/engine/seal";
import { eq } from "drizzle-orm";
import type { ChannelRow } from "../src/channels";
import { channelInWorkspace } from "../src/channels";
import type { AppDeps } from "../src/context";
import { configureDeskLimitsForTest, pollDeskEmailBridges } from "../src/integrations/desk-bridges";
import { bindDeskRuntime, resetDeskRuntimeForTest } from "../src/integrations/desk-compiler";
import { setAgentMailbox } from "../src/integrations/mail";
import {
  listFolders,
  moveMessage,
  parseComposioCursor,
  planComposioContinuation,
  pollComposioFolder,
  resolveFolderTarget,
  searchMessages,
  sendMessage,
} from "../src/integrations/mail-composio";
import { advanceComposioCursor, cursorWithMeta } from "../src/integrations/mail-composio-wire";
import { mailToolsFor, visible } from "../src/integrations/mail-tools";
import {
  pollComposio,
  pollEmailRoutines,
  revalidateRoutineMailAccess,
  routineFireSnapshot,
  routineSnapshotWhere,
} from "../src/integrations/mail-trigger";
import { buildMail, parseMail } from "../src/integrations/mime";
import { runSectorMail, sectorMailbox } from "../src/integrations/sector-mail";
import { MailSendUncertainError } from "../src/integrations/smtp";
import { fireRoutine, startRoutineRun, toRun } from "../src/routines";
import type { RunningServer } from "../src/server";
import { type ScriptedDesk, scriptedDesk, seedDeskSector } from "./desk-kit";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { toolRun } from "./integration-run";
import { call, seedAgent, ws } from "./route-calls";
import { seedChannel, seedWorkspace } from "./seed";

const TEST_PROXY_CRED = "composio-test-credential-value";
let server: RunningServer;
let model: ScriptedDesk;
let n = 0;

interface FakeMessage {
  id: string;
  raw: string;
  labelIds: string[];
  threadId: string;
  internalDate?: string;
}

const gmail = {
  messages: [] as FakeMessage[],
  sent: [] as string[],
  sentBodies: [] as { raw: string; threadId?: string }[],
  drafts: [] as string[],
  failNextSendStatus: null as number | null,
  failNextReadId: null as string | null,
  failMetadataIds: new Set<string>(),
  onReadMessage: null as ((id: string) => void | Promise<void>) | null,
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
    if (url.pathname.endsWith("/profile")) {
      return Response.json({ status: 200, data: { emailAddress: "ana@gmail.com", historyId: "100" } });
    }
    if (url.pathname.endsWith("/history")) {
      return Response.json({
        status: 200,
        data: {
          historyId: "100",
          history: gmail.messages.map((m) => ({
            messagesAdded: [{ message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } }],
          })),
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
      const format = url.searchParams.get("format");
      if (format === "metadata" && gmail.failMetadataIds.has(id)) {
        return new Response("metadata boom", { status: 500 });
      }
      if (gmail.failNextReadId === id) {
        gmail.failNextReadId = null;
        return new Response("read boom", { status: 500 });
      }
      if (format === "raw" && gmail.onReadMessage) await gmail.onReadMessage(id);
      const msg = gmail.messages.find((m) => m.id === id);
      if (!msg) return new Response("missing", { status: 404 });
      return Response.json({
        status: 200,
        data: {
          id: msg.id,
          threadId: msg.threadId,
          labelIds: msg.labelIds,
          ...(msg.internalDate ? { internalDate: msg.internalDate } : {}),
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
  gmail.failMetadataIds.clear();
  gmail.onReadMessage = null;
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
    "module parity (non-Principal archived fixture per S8): mail-tools list, search, read and reply with threadId",
    async () => {
      const t = await team();
      const address = `agent${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        policy: { recipientAllowlist: ["@partner.test"], sendsPerDay: 5 },
      });
      // `agents_principal_chk` forbids an active non-Principal row; swapping Principal produces an archived
      // non-Principal row strictly for testing `mail-tools.ts` parity with IMAP (`mail-tools.test.ts`).
      // Module parity (`mail-tools.ts` non-Principal archived fixture per S8; mirrors `mail-tools.test.ts`).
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
      const payload = queued?.payload as { raw?: string; threadId?: string } | undefined;
      expect(payload?.raw).toBeDefined();
      expect(payload?.threadId).toBe("t1");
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
    "active Principal Agent (S8) receives no Composio tools or routine fires, while /mail/accounts/:id/folders works",
    async () => {
      const t = await team();
      const address = `principal${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read_write",
        policy: { recipientAllowlist: ["@partner.test"], sendsPerDay: 5 },
      });
      // `t.agent` is the active Principal Agent (`isPrimary = true`, `archivedAt = null`).
      const run = toolRun(server.deps, t.agent, t.channel, { decide: () => "approved" });
      expect(await mailToolsFor(run.ctx)).toEqual([]);

      const foldersRes = await call(
        t.admin,
        "GET",
        `${ws(t.workspaceId)}/mail/accounts/${account.id}/folders`,
      );
      expect(foldersRes.status).toBe(200);
      expect(foldersRes.body.folders.map((f: { name: string }) => f.name)).toContain("INBOX");

      const routineId = newId("rtn");
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "Principal mail watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const [routineRow] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!routineRow) throw new Error("routine missing");
      const parsed = await parseMail(
        rawFrom({
          from: "buyer@partner.test",
          to: address,
          subject: "S8",
          text: "Hi",
          messageId: "<s8@p.test>",
        }),
      );
      expect(
        await revalidateRoutineMailAccess(server.deps, routineRow, t.agent.id, account.id, "INBOX", parsed),
      ).toBe(false);
      expect(await pollEmailRoutines(server.deps)).toBe(0);
      expect(
        await server.deps.db
          .select()
          .from(schema.routineExecutions)
          .where(eq(schema.routineExecutions.routineId, routineId)),
      ).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );

  test(
    "localized Graph Trash (no wellKnownName), strict sendMail, B3 search leak fix, SF2 history continuation, and Gmail move labels",
    async () => {
      const proxyJson = (data: unknown, status = 200) => Response.json({ status, data });
      const makeDeps = (fn: (c: { method: string; endpoint: string; body: unknown }) => Response): AppDeps =>
        ({
          ...server.deps,
          fetchExternal: Object.assign(
            async (_u: string | URL | Request, init?: RequestInit) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                method: string;
                endpoint: string;
                body: unknown;
              };
              return fn(req);
            },
            { preconnect: () => {} },
          ) as typeof fetch,
        }) as AppDeps;

      const t = await team();
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, `loc${++n}@outlook.com`, "outlook");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `loc${++n}@gmail.com`, "gmail");
      const locDeps = makeDeps((c) => {
        const p = new URL(c.endpoint).pathname;
        if (p.endsWith("/mailFolders/deleteditems"))
          return proxyJson({ id: "opaque-del", displayName: "Itens Excluídos" });
        if (p.endsWith("/mailFolders/inbox"))
          return proxyJson({ id: "opaque-in", displayName: "Caixa de Entrada" });
        if (p.endsWith("/mailFolders")) {
          return proxyJson({
            value: [
              { id: "opaque-in", displayName: "Caixa de Entrada" },
              { id: "opaque-del", displayName: "Itens Excluídos" },
              { id: "opaque-c", displayName: "Clientes" },
            ],
          });
        }
        if (p.endsWith("/sendMail")) return proxyJson({ error: { message: "boom" } }, 200);
        return proxyJson({ error: { code: "ErrorItemNotFound" } }, 404);
      });
      expect(await listFolders(locDeps, outlook)).toEqual([
        { name: "INBOX", special: "inbox", roles: ["inbox"] },
        { name: "Trash", special: "trash", roles: ["trash"] },
        { name: "Clientes", special: null, roles: [] },
      ]);
      expect(await resolveFolderTarget(locDeps, outlook, "opaque-del")).toMatchObject({
        id: "opaque-del",
        isTrash: true,
        canonicalName: "Trash",
      });
      expect(await resolveFolderTarget(locDeps, outlook, "Itens Excluídos")).toMatchObject({
        id: "opaque-del",
        isTrash: true,
      });
      expect(await resolveFolderTarget(locDeps, outlook, "INBOX")).toMatchObject({
        id: "opaque-in",
        isTrash: false,
        canonicalName: "INBOX",
      });
      // Module parity (`mail_organize.plan` against localized Graph Trash opaque id requires K3 delete permission).
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, outlook, {
        level: "read_write",
        deletable: false,
        policy: { folders: [], recipientAllowlist: [], sendsPerDay: 5 },
      });
      // Module parity (`mail-tools.ts` non-Principal archived fixture per S8; mirrors `mail-tools.test.ts`).
      await seedAgent(server, t.workspaceId, t.admin, `kai${n}`, []);
      const run = toolRun(locDeps, t.agent, t.channel, { decide: () => "approved" });
      const organize = (await mailToolsFor(run.ctx)).find((tool) => tool.name === "mail_organize");
      await expect(
        organize?.plan?.(run.ctx, {
          account: outlook.address,
          folder: "INBOX",
          uid: "g1",
          moveTo: "opaque-del",
        }),
      ).rejects.toThrow(/can't delete/i);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, outlook, {
        level: "read_write",
        deletable: true,
        policy: { folders: [], recipientAllowlist: [], sendsPerDay: 5 },
      });
      expect(
        await organize?.plan?.(run.ctx, {
          account: outlook.address,
          folder: "INBOX",
          uid: "g1",
          moveTo: "opaque-del",
        }),
      ).toMatchObject({ effect: "K3", policy: "ask" });

      // Graph /sendMail 200 with non-empty error body must fail as MailSendUncertainError.
      const sendErr = await sendMessage(locDeps, outlook, {
        from: outlook.address,
        to: ["a@b.test"],
        subject: "s",
        text: "b",
      }).catch((e: unknown) => e);
      expect(sendErr).toBeInstanceOf(MailSendUncertainError);

      // B3: Gmail searchMessages with omitted folder enforces INBOX and never leaks raw.
      const searchDeps = makeDeps((c) => {
        const p = new URL(c.endpoint).pathname;
        if (p.endsWith("/messages")) return proxyJson({ messages: [{ id: "m_in" }, { id: "m_sent" }] });
        const id = p.split("/").at(-1) ?? "";
        return proxyJson({
          id,
          labelIds: id === "m_in" ? ["INBOX"] : ["SENT"],
          raw: Buffer.from(
            rawFrom({
              from: "a@b.test",
              to: gmailAcct.address,
              subject: "Hit",
              text: "needle",
              messageId: `<${id}@b.test>`,
            }),
          ).toString("base64url"),
        });
      });
      const found = await searchMessages(searchDeps, gmailAcct, { text: "needle", limit: 10 });
      expect(found.map((m) => m.id)).toEqual(["m_in"]);
      expect("raw" in (found[0] ?? {})).toBe(false);

      // SF2: Gmail truncated history burst drains 100% across consecutive polls without stalling.
      const burstDeps = makeDeps((c) => {
        const url = new URL(c.endpoint);
        if (url.pathname.endsWith("/history")) {
          const tok = url.searchParams.get("pageToken");
          const ids = tok === "t2" ? ["h4", "h5", "h6"] : ["h1", "h2", "h3"];
          return proxyJson({
            historyId: "200",
            history: [{ messagesAdded: ids.map((id) => ({ message: { id } })) }],
            ...(tok === "t2" ? {} : { nextPageToken: "t2" }),
          });
        }
        const id = url.pathname.split("/").at(-1) ?? "";
        return proxyJson({
          id,
          labelIds: ["INBOX"],
          historyId: "999",
          payload: {
            headers: [
              { name: "From", value: "a@b.test" },
              { name: "Subject", value: id },
              { name: "Date", value: "2026-11-14T12:05:00Z" },
            ],
          },
        });
      });
      const c1 = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: 1,
        watermarkMs: 1,
        seenAtWatermark: [],
        historyId: "100",
      };
      const b1 = await pollComposioFolder(burstDeps, gmailAcct, "INBOX", c1, { maxItems: 2 });
      expect(b1.items.map((m) => m.id)).toEqual(["h1", "h2"]);
      expect(b1.overflowIds).toEqual(["h3"]);
      expect(b1.historyPageToken).toBe("t2");
      expect(b1.historyId).toBe("100");
      const b2 = await pollComposioFolder(
        burstDeps,
        gmailAcct,
        "INBOX",
        {
          ...c1,
          historyStartId: b1.historyStartId,
          historyPageToken: b1.historyPageToken,
          historyTargetId: b1.historyTargetId,
          pendingIds: b1.overflowIds,
        },
        { maxItems: 4 },
      );
      expect(b2.items.map((m) => m.id)).toEqual(["h3", "h4", "h5", "h6"]);
      expect(b2.historyId).toBe("200");
      expect(b2.historyPageToken).toBeNull();

      // Gmail move removes only authorized source label and treats same-folder move as no-op.
      const modifies: unknown[] = [];
      const moveDeps = makeDeps((c) => {
        const p = new URL(c.endpoint).pathname;
        if (p.endsWith("/labels")) {
          return proxyJson({
            labels: [
              { id: "INBOX", name: "INBOX", type: "system" },
              { id: "Label_A", name: "FolderA", type: "user" },
              { id: "Label_B", name: "FolderB", type: "user" },
            ],
          });
        }
        if (p.endsWith("/modify")) {
          modifies.push(c.body);
          return proxyJson({ id: "mv" });
        }
        const id = p.split("/").at(-1) ?? "";
        return proxyJson({
          id,
          labelIds: id === "m_in" ? ["INBOX"] : ["Label_A"],
          raw: Buffer.from(
            rawFrom({
              from: "a@b.test",
              to: gmailAcct.address,
              subject: "Move",
              text: "x",
              messageId: `<${id}@b.test>`,
            }),
          ).toString("base64url"),
        });
      });
      await moveMessage(moveDeps, gmailAcct, "m_a", "FolderB", { folder: "FolderA" });
      await moveMessage(moveDeps, gmailAcct, "m_a", "INBOX", { folder: "FolderA" });
      await moveMessage(moveDeps, gmailAcct, "m_in", "INBOX", { folder: "INBOX" });
      expect(modifies).toEqual([
        { addLabelIds: ["Label_B"], removeLabelIds: ["Label_A"] },
        { addLabelIds: ["INBOX"], removeLabelIds: ["Label_A"] },
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "B8 transactional routine snapshot guard and claim check abort concurrent edits while preserving cursor",
    async () => {
      const t = await team();
      const address = `race${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const otherChannelId = await seedChannel(server, t.workspaceId, {
        name: `dest${++n}`,
        members: [t.admin],
      });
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
        name: "Race watch",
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
      const [row] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!row) throw new Error("routine missing");

      // Direct fireRoutine with expectSnapshot rejects atomically after concurrent edit.
      const snap = routineFireSnapshot(row);
      await server.deps.db
        .update(schema.routines)
        .set({ version: 2, target: { kind: "channel", channelId: otherChannelId } })
        .where(eq(schema.routines.id, routineId));
      const aborted = await fireRoutine(server.deps, routineId, {
        trigger: "email",
        key: `email:${account.id}:INBOX:-:race1`,
        expectSnapshot: snap,
        context: { untrusted: "email", text: "hello" },
      });
      expect(aborted.run).toBeNull();
      expect(
        await server.deps.db
          .select()
          .from(schema.routineExecutions)
          .where(eq(schema.routineExecutions.routineId, routineId)),
      ).toHaveLength(0);

      // Concurrent edit during pollComposio fetch aborts before inserting execution and preserves cursor.
      await server.deps.db
        .update(schema.routines)
        .set({ version: 1, target: { kind: "channel", channelId: t.general }, cursor: startCursor })
        .where(eq(schema.routines.id, routineId));
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      gmail.messages = [
        {
          id: "m_race",
          threadId: "t_race",
          labelIds: ["INBOX"],
          raw: rawFrom({
            from: "buyer@partner.test",
            to: address,
            subject: "Race",
            text: "Hi",
            messageId: "<race@partner.test>",
          }),
        },
      ];
      gmail.onReadMessage = async () => {
        await server.deps.db
          .update(schema.routines)
          .set({ version: 3, target: { kind: "channel", channelId: otherChannelId } })
          .where(eq(schema.routines.id, routineId));
      };
      // Module-test double projects agentMailboxes as non-Principal without altering S8 or agents_principal_chk.
      // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle query builder for module-layer test
      const wrapMailboxes = (db: any): any =>
        new Proxy(db, {
          get(target, prop) {
            if (prop === "transaction") {
              return (fn: (tx: unknown) => Promise<unknown>) =>
                target.transaction((tx: unknown) => fn(wrapMailboxes(tx)));
            }
            if (prop !== "select") return Reflect.get(target, prop, target);
            // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle select builder
            return (fields: any) => {
              const query = target.select(fields);
              return {
                // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle from builder
                from(table: any) {
                  const q = query.from(table);
                  if (table !== schema.agentMailboxes) return q;
                  return {
                    // biome-ignore lint/suspicious/noExplicitAny: wraps innerJoin builder
                    innerJoin: (...j: any[]) => ({
                      // biome-ignore lint/suspicious/noExplicitAny: wraps where execution
                      where: async (...w: any[]) =>
                        (await q.innerJoin(...j).where(...w)).map((r: Record<string, unknown>) => ({
                          ...r,
                          isPrimary: false,
                        })),
                    }),
                  };
                },
              };
            };
          },
        });
      const raceDeps = { ...server.deps, db: wrapMailboxes(server.deps.db) } as AppDeps;
      await pollComposio(raceDeps, row, t.agent.id, account, trigger, {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      });
      await settle(server);
      expect(
        await server.deps.db
          .select()
          .from(schema.routineExecutions)
          .where(eq(schema.routineExecutions.routineId, routineId)),
      ).toHaveLength(0);
      const [afterRace] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      expect(afterRace?.cursor).toEqual(startCursor);

      // Claim-time guard skips an email execution if routine version changed after insert.
      const pendingId = newId("rrun");
      await server.deps.db.insert(schema.routineExecutions).values({
        id: pendingId,
        routineId,
        at: new Date(),
        status: "pending",
        trigger: "email",
        dedupeKey: `email:${account.id}:INBOX:-:claim_race`,
        channelId: t.general,
        version: 1,
        payload: { untrusted: "email", text: "stale" },
      });
      const [pending] = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.id, pendingId));
      if (!pending) throw new Error("pending execution missing");
      const claimed = await startRoutineRun(server.deps, pending);
      expect(claimed).toMatchObject({ status: "skipped", reason: "changed" });
    },
    SERVER_TEST_MS,
  );

  test(
    "SF1/SF3 failed older metadata is held in pendingIds and delivered after recovery in mail-trigger and desk-email",
    async () => {
      const t = await team();
      const address = `retry${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const tOld = Date.parse("2026-11-14T10:00:00Z");
      const tNew = Date.parse("2026-11-14T11:00:00Z");
      gmail.messages = [
        {
          id: "m_old",
          threadId: "th_old",
          labelIds: ["INBOX"],
          internalDate: String(tOld),
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: address,
            subject: "Older ticket",
            text: "First",
            messageId: "<old@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
        {
          id: "m_new",
          threadId: "th_new",
          labelIds: ["INBOX"],
          internalDate: String(tNew),
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: address,
            subject: "Newer ticket",
            text: "Second",
            messageId: "<new@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
      ];

      // Desk email bridge: poll 1 fails m_old metadata while m_new succeeds; poll 2 recovers m_old cleanly.
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "RetryDesk",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const baseCursor = {
        accountId: account.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: Date.parse("2026-11-14T09:00:00Z"),
        watermarkMs: Date.parse("2026-11-14T09:00:00Z"),
        seenAtWatermark: [] as string[],
      };
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: baseCursor })
        .where(eq(schema.externalBridges.id, bridgeId));

      gmail.failMetadataIds.add("m_old");
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(1);
      const [bAfter1] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      expect((bAfter1?.mailCursorJson as { pendingIds?: string[] })?.pendingIds).toContain("m_old");
      expect((bAfter1?.mailCursorJson as { watermarkMs?: number })?.watermarkMs).toBe(baseCursor.watermarkMs);

      gmail.failMetadataIds.clear();
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(1);
      const convs = await server.deps.db
        .select()
        .from(schema.externalConversations)
        .where(eq(schema.externalConversations.bridgeId, bridgeId));
      expect(convs.map((c) => c.subject).sort()).toEqual(["Newer ticket", "Older ticket"]);
      const [bAfter2] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      expect((bAfter2?.mailCursorJson as { pendingIds?: string[] })?.pendingIds ?? []).toEqual([]);

      // mail-trigger (pollComposio): poll 1 fails m_old metadata while m_new drops; poll 2 recovers m_old and delivers it.
      const routineId = newId("rtn");
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "Retry watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: baseCursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const [r1] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!r1) throw new Error("routine missing");
      const filterTrigger = { ...trigger, filter: { subject: "Older" } };
      await server.deps.db
        .update(schema.routines)
        .set({ trigger: filterTrigger })
        .where(eq(schema.routines.id, routineId));
      const [r1f] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!r1f) throw new Error("routine missing");

      gmail.failMetadataIds.add("m_old");
      expect(await pollComposio(server.deps, r1f, t.agent.id, account, filterTrigger, policy)).toBe(0);
      const [rAfter1] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      expect((rAfter1?.cursor as { pendingIds?: string[] })?.pendingIds).toContain("m_old");
      expect((rAfter1?.cursor as { watermarkMs?: number })?.watermarkMs).toBe(baseCursor.watermarkMs);

      gmail.failMetadataIds.clear();
      if (!rAfter1) throw new Error("routine missing");
      // Module-test double projects agentMailboxes as non-Principal without altering S8 or agents_principal_chk.
      // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle query builder for module-layer test
      const wrapMailboxes = (db: any): any =>
        new Proxy(db, {
          get(target, prop) {
            if (prop === "transaction") {
              return (fn: (tx: unknown) => Promise<unknown>) =>
                target.transaction((tx: unknown) => fn(wrapMailboxes(tx)));
            }
            if (prop !== "select") return Reflect.get(target, prop, target);
            // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle select builder
            return (fields: any) => {
              const query = target.select(fields);
              return {
                // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle from builder
                from(table: any) {
                  const q = query.from(table);
                  if (table !== schema.agentMailboxes) return q;
                  return {
                    // biome-ignore lint/suspicious/noExplicitAny: wraps innerJoin builder
                    innerJoin: (...j: any[]) => ({
                      // biome-ignore lint/suspicious/noExplicitAny: wraps where execution
                      where: async (...w: any[]) =>
                        (await q.innerJoin(...j).where(...w)).map((r: Record<string, unknown>) => ({
                          ...r,
                          isPrimary: false,
                        })),
                    }),
                  };
                },
              };
            };
          },
        });
      const retryDeps = { ...server.deps, db: wrapMailboxes(server.deps.db) } as AppDeps;
      expect(await pollComposio(retryDeps, rAfter1, t.agent.id, account, filterTrigger, policy)).toBe(1);
      await settle(server);
      const runs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(runs.map((r) => r.dedupeKey)).toEqual([`email:${account.id}:INBOX:-:m_old`]);
      const [rAfter2] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      expect((rAfter2?.cursor as { pendingIds?: string[] })?.pendingIds ?? []).toEqual([]);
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
      // Module parity (`mail-tools.ts` non-Principal archived fixture per S8; mirrors `mail-tools.test.ts`).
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

  // Module-test double projects agentMailboxes as non-Principal without altering S8 or agents_principal_chk.
  // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle query builder for module-layer test
  const wrapMailboxes = (db: any): any =>
    new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return (fn: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx: unknown) => fn(wrapMailboxes(tx)));
        }
        if (prop !== "select") return Reflect.get(target, prop, target);
        // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle select builder
        return (fields: any) => {
          const query = target.select(fields);
          return {
            // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle from builder
            from(table: any) {
              const q = query.from(table);
              if (table !== schema.agentMailboxes) return q;
              return {
                // biome-ignore lint/suspicious/noExplicitAny: wraps innerJoin builder
                innerJoin: (...j: any[]) => ({
                  // biome-ignore lint/suspicious/noExplicitAny: wraps where execution
                  where: async (...w: any[]) =>
                    (await q.innerJoin(...j).where(...w)).map((r: Record<string, unknown>) => ({
                      ...r,
                      isPrimary: false,
                    })),
                }),
              };
            },
          };
        };
      },
    });

  const graphMsgObj = (id: string, to: string, receivedDateTime: string, subject: string) => ({
    id,
    conversationId: `conv_${id}`,
    parentFolderId: "f-inbox",
    subject,
    from: { emailAddress: { name: "Joao", address: "joao@client.test" } },
    toRecipients: [{ emailAddress: { address: to } }],
    receivedDateTime,
    sentDateTime: receivedDateTime,
    isRead: false,
    internetMessageId: `<${id}@client.test>`,
    internetMessageHeaders: [
      {
        name: "Authentication-Results",
        value: "mx.outlook.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
      },
    ],
    body: { contentType: "Text", content: `Body ${id}` },
    bodyPreview: `Body ${id}`,
  });

  test(
    "R3 B1: drains deferred Graph pendingIds across Desk poller and mail-trigger before consolidating deltaLink",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 10, mailPollMs: 60_000 });
      const t = await team();
      const address = `graph11-${++n}@outlook.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address, "outlook");
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "Graph11",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const d0 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d0";
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const eleven = Array.from({ length: 11 }, (_, i) =>
        graphMsgObj(`g${i + 1}`, address, new Date(baseMs + (i + 1) * 1000).toISOString(), `Ticket ${i + 1}`),
      );
      let deltaActive = false;
      let deskDeltaEmitted = false;
      let triggerDeltaEmitted = false;
      const graphFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.includes("/messages/delta")) {
            if (!deltaActive)
              return Response.json({ status: 200, data: { value: [], "@odata.deltaLink": d0 } });
            const emitted =
              url.searchParams.get("$deltatoken") === d0.split("=")[1]
                ? deskDeltaEmitted
                : triggerDeltaEmitted;
            if (!emitted) {
              if (url.searchParams.get("$deltatoken") === d0.split("=")[1]) deskDeltaEmitted = true;
              else triggerDeltaEmitted = true;
              return Response.json({ status: 200, data: { value: eleven, "@odata.deltaLink": d1 } });
            }
            return Response.json({ status: 200, data: { value: [], "@odata.deltaLink": d1 } });
          }
          const msgId = url.pathname.split("/").at(-1) ?? "";
          const hit = eleven.find((m) => m.id === msgId);
          if (hit) return Response.json({ status: 200, data: hit });
          return new Response(`unexpected ${callBody.endpoint}`, { status: 404 });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: graphFetch } as AppDeps;

      // Baseline empty folder -> records deltaLink d0.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(0);
      deltaActive = true;

      // Poll 1: processes 10 messages, keeps 11th in pendingIds, holds deltaLink at d0.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(10);
      const [bAfter1] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      const c1 = bAfter1?.mailCursorJson as { pendingIds?: string[]; deltaLink?: string | null };
      expect(c1?.pendingIds).toEqual(["g11"]);
      expect(c1?.deltaLink).toBe(d0);

      // Poll 2: drains g11 first, ingests the 11th message, consolidates deltaLink to d1 with 0 pending.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      const [bAfter2] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      const c2 = bAfter2?.mailCursorJson as { pendingIds?: string[]; deltaLink?: string | null };
      expect(c2?.pendingIds ?? []).toEqual([]);
      expect(c2?.deltaLink).toBe(d1);
      const inbound = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(new Set(inbound.map((m) => m.externalMessageId)).size).toBe(11);

      // Same 11-message Graph scenario through mail-trigger.ts (MAX_PER_POLL = 5 -> 3 polls: 5 + 5 + 1).
      const d0Rt = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d0rt";
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "Graph 11 watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: {
          accountId: account.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d0Rt,
        } as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      const rtDeps = {
        ...server.deps,
        fetchExternal: graphFetch,
        db: wrapMailboxes(server.deps.db),
      } as AppDeps;
      const readRoutine = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, routineId));
        if (!r) throw new Error("routine missing");
        return r;
      };
      expect(await pollComposio(rtDeps, await readRoutine(), t.agent.id, account, trigger, policy)).toBe(5);
      await settle(server);
      const rc1 = (await readRoutine()).cursor as { pendingIds?: string[]; deltaLink?: string | null };
      expect(rc1?.pendingIds).toHaveLength(6);
      expect(rc1?.deltaLink).toBe(d0Rt);

      expect(await pollComposio(rtDeps, await readRoutine(), t.agent.id, account, trigger, policy)).toBe(5);
      await settle(server);
      const rc2 = (await readRoutine()).cursor as { pendingIds?: string[]; deltaLink?: string | null };
      expect(rc2?.pendingIds).toEqual(["g11"]);
      expect(rc2?.deltaLink).toBe(d0Rt);

      expect(await pollComposio(rtDeps, await readRoutine(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      const rc3 = (await readRoutine()).cursor as { pendingIds?: string[]; deltaLink?: string | null };
      expect(rc3?.pendingIds ?? []).toEqual([]);
      expect(rc3?.deltaLink).toBe(d1);
      const execs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(new Set(execs.map((e) => e.dedupeKey)).size).toBe(11);
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 B2: Gmail history pagination stops before MAX_PENDING_IDS so 600 messages across 6 pages lose 0",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 10, mailPollMs: 60_000 });
      const t = await team();
      const address = `gmail600-${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "Gmail600",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const all = Array.from({ length: 600 }, (_, i) => {
        const id = `h_${String(i + 1).padStart(3, "0")}`;
        const ts = baseMs + (i + 1) * 1000;
        const raw = buildMail({
          from: "Joao <joao@client.test>",
          to: [address],
          subject: `Burst ${id}`,
          text: `Msg ${id}`,
          date: new Date(ts),
          messageId: `<${id}@client.test>`,
        });
        return {
          id,
          ts,
          raw: [
            "Authentication-Results: mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
            raw,
          ].join("\r\n"),
        };
      });
      const byId = new Map(all.map((m) => [m.id, m]));
      let historyCalls = 0;
      const burstFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/labels")) {
            return Response.json({
              status: 200,
              data: { labels: [{ id: "INBOX", name: "INBOX", type: "system" }] },
            });
          }
          if (url.pathname.endsWith("/history")) {
            historyCalls++;
            const page = Number(url.searchParams.get("pageToken") ?? "0");
            const slice = all.slice(page * 100, (page + 1) * 100);
            const nextPageToken = (page + 1) * 100 < all.length ? String(page + 1) : undefined;
            return Response.json({
              status: 200,
              data: {
                historyId: "900",
                history: slice.map((m) => ({
                  messagesAdded: [{ message: { id: m.id, threadId: `th_${m.id}`, labelIds: ["INBOX"] } }],
                })),
                ...(nextPageToken ? { nextPageToken } : {}),
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const msg = byId.get(id);
          if (!msg) return new Response("missing", { status: 404 });
          return Response.json({
            status: 200,
            data: {
              id: msg.id,
              threadId: `th_${msg.id}`,
              labelIds: ["INBOX"],
              historyId: "900",
              internalDate: String(msg.ts),
              raw: Buffer.from(msg.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      await server.deps.db
        .update(schema.externalBridges)
        .set({
          mailCursorJson: {
            accountId: account.id,
            folder: "INBOX",
            uidValidity: null,
            lastUid: baseMs,
            watermarkMs: baseMs,
            seenAtWatermark: [],
            historyId: "100",
          },
        })
        .where(eq(schema.externalBridges.id, bridgeId));

      const bDeps = { ...server.deps, fetchExternal: burstFetch } as AppDeps;
      // With maxPerPoll=10 passed to pollComposioFolder, poll 1 stops after page 0 (90 pending + pageToken=1);
      // poll 2 drains pendingIds without calling history.list again (80 pending + pageToken=1).
      let total = await pollDeskEmailBridges(bDeps, { force: true });
      const [brP1] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      const cP1 = brP1?.mailCursorJson as {
        pendingIds?: string[];
        historyId?: string | null;
        historyPageToken?: string | null;
      };
      expect(total).toBe(10);
      expect(historyCalls).toBe(1);
      expect(cP1?.pendingIds).toHaveLength(90);
      expect(cP1?.historyId).toBe("100");
      expect(cP1?.historyPageToken).toBe("1");

      total += await pollDeskEmailBridges(bDeps, { force: true });
      const [brP2] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      const cP2 = brP2?.mailCursorJson as {
        pendingIds?: string[];
        historyId?: string | null;
        historyPageToken?: string | null;
      };
      expect(total).toBe(20);
      expect(historyCalls).toBe(1);
      expect(cP2?.pendingIds).toHaveLength(80);
      expect(cP2?.historyId).toBe("100");
      expect(cP2?.historyPageToken).toBe("1");

      // Finish draining the remaining 580 messages in batches of 100 without losing a single one.
      configureDeskLimitsForTest({ mailMaxPerPoll: 100, mailPollMs: 60_000 });
      for (let poll = 0; poll < 10; poll++) {
        total += await pollDeskEmailBridges(bDeps, { force: true });
        const [br] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        const cur = br?.mailCursorJson as {
          pendingIds?: string[];
          historyId?: string | null;
          historyPageToken?: string | null;
        };
        expect((cur?.pendingIds ?? []).length).toBeLessThanOrEqual(500);
        if (total === 600 && (cur?.pendingIds ?? []).length === 0) {
          expect(cur?.historyId).toBe("900");
          expect(cur?.historyPageToken ?? null).toBeNull();
          break;
        }
      }
      expect(total).toBe(600);
      const stored = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(new Set(stored.map((m) => m.externalMessageId)).size).toBe(600);
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 B3: email-originated retries carry full binding and skip fail-closed when routine or agent changes",
    async () => {
      const t = await team();
      const otherAgent = await seedAgent(server, t.workspaceId, t.admin, `alt${++n}`, [t.general]);
      const otherChannelId = await seedChannel(server, t.workspaceId, {
        name: `redir${++n}`,
        members: [t.admin],
      });
      const address = `b8retry-${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "B8 retry watch",
        prompt: "Handle",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        policy: { retries: 2 },
        version: 1,
        createdBy: t.admin.user.id,
      });
      const rtDeps = { ...server.deps, db: wrapMailboxes(server.deps.db) } as AppDeps;

      // 1) Target/channel edit before retry claim -> skipped/changed, never delivered to new channel.
      const first = await fireRoutine(rtDeps, routineId, {
        trigger: "email",
        key: `email:${account.id}:INBOX:-:m_retry_1`,
        context: { untrusted: "email", text: "sensitive-email-body" },
      });
      expect(first.run).not.toBeNull();
      if (!first.run) throw new Error("email run missing");
      expect(typeof first.run.summaryVars?.emailBinding).toBe("string");
      expect(toRun(first.run).summaryVars).not.toHaveProperty("emailBinding");

      const retry1Id = newId("rrun");
      await server.deps.db.insert(schema.routineExecutions).values({
        id: retry1Id,
        routineId,
        at: new Date(),
        status: "queued",
        trigger: "retry",
        dedupeKey: `retry:${first.run.id}:2`,
        retryOf: first.run.id,
        attempt: 2,
        payload: first.run.payload,
        summaryVars: { emailBinding: String(first.run.summaryVars?.emailBinding) },
        channelId: t.general,
        version: first.run.version,
      });
      await server.deps.db
        .update(schema.routines)
        .set({ version: 2, target: { kind: "channel", channelId: otherChannelId } })
        .where(eq(schema.routines.id, routineId));
      const [retry1] = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.id, retry1Id));
      if (!retry1) throw new Error("retry1 missing");
      const res1 = await startRoutineRun(rtDeps, retry1);
      expect(res1).toMatchObject({ status: "skipped", reason: "changed" });
      const msgsInOther = await server.deps.db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.channelId, otherChannelId));
      expect(msgsInOther).toHaveLength(0);

      // 2) Agent edit without touching target channel -> skipped/changed.
      const retry2Id = newId("rrun");
      await server.deps.db.insert(schema.routineExecutions).values({
        id: retry2Id,
        routineId,
        at: new Date(),
        status: "queued",
        trigger: "retry",
        dedupeKey: `retry:${first.run.id}:3`,
        retryOf: first.run.id,
        attempt: 3,
        payload: first.run.payload,
        summaryVars: null,
        channelId: t.general,
        version: null,
      });
      await server.deps.db
        .update(schema.routines)
        .set({ version: 1, target: { kind: "channel", channelId: t.general }, agentId: otherAgent.id })
        .where(eq(schema.routines.id, routineId));
      const [retry2] = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.id, retry2Id));
      if (!retry2) throw new Error("retry2 missing");
      const res2 = await startRoutineRun(rtDeps, retry2);
      expect(res2).toMatchObject({ status: "skipped", reason: "changed" });
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 SF4/SF6/SF7: Graph multi-page snapshot watermark, listFolders deleteditems 404 fail-closed, Gmail Trash->Trash no-op",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, `sf-${++n}@outlook.com`, "outlook");
      const d0 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d0";
      const p2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$skiptoken=p2";
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const sf4Fetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.searchParams.get("$skiptoken") === "p2") {
            return Response.json({
              status: 200,
              data: {
                value: [
                  graphMsgObj("g_older", outlook.address, new Date(baseMs + 500).toISOString(), "Older"),
                ],
                "@odata.deltaLink": d1,
              },
            });
          }
          return Response.json({
            status: 200,
            data: {
              value: [
                graphMsgObj("g_newer", outlook.address, new Date(baseMs + 1000).toISOString(), "Newer"),
              ],
              "@odata.nextLink": p2,
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const sf4Deps = { ...server.deps, fetchExternal: sf4Fetch } as AppDeps;
      const full = await pollComposioFolder(sf4Deps, outlook, "INBOX", {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [],
        deltaLink: d0,
      });
      expect(full.items.map((m) => m.id)).toEqual(["g_older", "g_newer"]);
      // Split across two polls: page 1 advances local watermarkMs to +1000 while pinning deltaSnapshotWatermarkMs.
      const step1 = await pollComposioFolder(
        sf4Deps,
        outlook,
        "INBOX",
        {
          accountId: outlook.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d0,
        },
        { maxItems: 1 },
      );
      expect(step1.items.map((m) => m.id)).toEqual(["g_newer"]);
      expect(step1.deltaSnapshotWatermarkMs).toBe(baseMs);
      const step2 = await pollComposioFolder(sf4Deps, outlook, "INBOX", {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs + 1000,
        watermarkMs: baseMs + 1000,
        seenAtWatermark: ["g_newer"],
        deltaNextLink: step1.deltaNextLink,
        deltaSnapshotWatermarkMs: step1.deltaSnapshotWatermarkMs,
      });
      expect(step2.items.map((m) => m.id)).toEqual(["g_older"]);
      expect(step2.deltaSnapshotWatermarkMs).toBeNull();

      // SF6: listFolders fails closed when Graph deleteditems returns 404.
      const missingDeletedFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders")) {
            return Response.json({
              status: 200,
              data: { value: [{ id: "f-trash-pt", displayName: "Itens Excluídos" }] },
            });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 404, data: {} });
          }
          return Response.json({ status: 404, data: {} });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      await expect(
        listFolders({ ...server.deps, fetchExternal: missingDeletedFetch } as AppDeps, outlook),
      ).rejects.toThrow(/deleteditems/i);

      // SF7: Gmail Trash -> Trash move is a no-op with 0 mutation calls.
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `tr-${++n}@gmail.com`, "gmail");
      const mutations: string[] = [];
      const trashFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { method?: string; endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (callBody.method === "POST") {
            mutations.push(url.pathname);
            return Response.json({ status: 200, data: { id: "m_tr" } });
          }
          if (url.pathname.endsWith("/messages/m_tr")) {
            return Response.json({
              status: 200,
              data: {
                id: "m_tr",
                threadId: "th_tr",
                labelIds: ["TRASH"],
                raw: Buffer.from(
                  rawFrom({
                    from: "a@b.test",
                    to: gmailAcct.address,
                    subject: "T",
                    text: "x",
                    messageId: "<t@b.test>",
                  }),
                ).toString("base64url"),
              },
            });
          }
          return new Response("unexpected", { status: 404 });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      await moveMessage(
        { ...server.deps, fetchExternal: trashFetch } as AppDeps,
        gmailAcct,
        "m_tr",
        "TRASH",
        {
          folder: "Trash",
        },
      );
      expect(mutations).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 SF5: partial metadata failure on initial baseline anchors cursor so later arrivals are ingested",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 10, mailPollMs: 60_000 });
      const t = await team();
      const address = `basefail-${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
      const tOld = Date.parse("2026-11-14T10:00:00Z");
      const tFail = Date.parse("2026-11-14T10:01:00Z");
      const tNew = Date.parse("2026-11-14T10:05:00Z");
      const mkMsg = (id: string, ts: number, subject: string): FakeMessage => ({
        id,
        threadId: `th_${id}`,
        labelIds: ["INBOX"],
        internalDate: String(ts),
        raw: buildMail({
          from: "Joao <joao@client.test>",
          to: [address],
          subject,
          text: subject,
          date: new Date(ts),
          messageId: `<${id}@client.test>`,
        }),
      });
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "BaseFail",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      gmail.messages = [mkMsg("m_ex_1", tOld, "Old 1"), mkMsg("m_ex_2", tFail, "Old 2")];
      gmail.failMetadataIds.add("m_ex_2");
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(0);
      const [br1] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      expect(br1?.mailCursorJson).toMatchObject({ watermarkMs: tOld, ignoredIds: ["m_ex_2"] });

      gmail.failMetadataIds.clear();
      gmail.messages.push(mkMsg("m_new", tNew, "Arrived after baseline"));
      expect(await pollDeskEmailBridges(server.deps, { force: true })).toBe(1);
      const deskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(deskMsgs.map((m) => m.externalMessageId)).toEqual([`email:${account.id}:-:m_new`]);

      // Same scenario in mail-trigger.ts: baseline partial failure does not swallow m_new.
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "Baseline fail watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: null,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      const rtDeps = { ...server.deps, db: wrapMailboxes(server.deps.db) } as AppDeps;
      const readR = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, routineId));
        if (!r) throw new Error("routine missing");
        return r;
      };
      gmail.messages = [mkMsg("m_ex_1", tOld, "Old 1"), mkMsg("m_ex_2", tFail, "Old 2")];
      gmail.failMetadataIds.add("m_ex_2");
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(0);
      expect((await readR()).cursor).toMatchObject({ watermarkMs: tOld, ignoredIds: ["m_ex_2"] });

      gmail.failMetadataIds.clear();
      gmail.messages.push(mkMsg("m_new", tNew, "Arrived after baseline"));
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      const execs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(execs.map((e) => e.dedupeKey)).toEqual([`email:${account.id}:INBOX:-:m_new`]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 B1: Graph terminal-page replay with overflow uses deltaPendingLink and never re-calls D1",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const address = `r4b1-${++n}@outlook.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address, "outlook");
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R4B1",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const d2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d2";
      const d3 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d3";
      const six = Array.from({ length: 6 }, (_, i) =>
        graphMsgObj(`g${i + 1}`, address, new Date(baseMs + (i + 1) * 1000).toISOString(), `Item ${i + 1}`),
      );
      const g7 = graphMsgObj("g7", address, new Date(baseMs + 7000).toISOString(), "Item 7");
      const byId = new Map([...six, g7].map((m) => [m.id, m]));
      const deltaCalls: string[] = [];
      const graphFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.includes("/messages/delta")) {
            const tok = url.searchParams.get("$deltatoken") ?? "boot";
            deltaCalls.push(tok);
            // D1 ALWAYS replays the same 6-message terminal page + deltaLink D2.
            if (tok === "d1") {
              return Response.json({ status: 200, data: { value: six, "@odata.deltaLink": d2 } });
            }
            if (tok === "d2") {
              return Response.json({ status: 200, data: { value: [g7], "@odata.deltaLink": d3 } });
            }
            return Response.json({ status: 200, data: { value: [], "@odata.deltaLink": d3 } });
          }
          const msgId = url.pathname.split("/").at(-1) ?? "";
          const hit = byId.get(msgId);
          if (hit) return Response.json({ status: 200, data: hit });
          return new Response(`unexpected ${callBody.endpoint}`, { status: 404 });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: graphFetch } as AppDeps;

      // Desk poller with maxPerPoll = 5 seeded at deltaLink = D1.
      await server.deps.db
        .update(schema.externalBridges)
        .set({
          mailCursorJson: {
            accountId: account.id,
            folder: "INBOX",
            uidValidity: null,
            lastUid: baseMs,
            watermarkMs: baseMs,
            seenAtWatermark: [],
            deltaLink: d1,
          },
        })
        .where(eq(schema.externalBridges.id, bridgeId));
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(5);
      expect(deltaCalls).toEqual(["d1"]);
      const [db1] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      expect(db1?.mailCursorJson).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        pendingIds: ["g6"],
      });
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(deltaCalls).toEqual(["d1"]);
      const [db2] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, bridgeId));
      expect(db2?.mailCursorJson).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect((db2?.mailCursorJson as { pendingIds?: string[] })?.pendingIds ?? []).toEqual([]);
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(deltaCalls).toEqual(["d1", "d2"]);
      const deskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(new Set(deskMsgs.map((m) => m.externalMessageId)).size).toBe(7);

      // Routine trigger (mail-trigger.ts, MAX_PER_POLL = 5) on the exact same replaying D1.
      deltaCalls.length = 0;
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "R4B1 watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: {
          accountId: account.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d1,
        } as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      const rtDeps = {
        ...server.deps,
        fetchExternal: graphFetch,
        db: wrapMailboxes(server.deps.db),
      } as AppDeps;
      const readR = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, routineId));
        if (!r) throw new Error("routine missing");
        return r;
      };
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(5);
      await settle(server);
      expect(deltaCalls).toEqual(["d1"]);
      expect((await readR()).cursor).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        pendingIds: ["g6"],
      });
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      expect(deltaCalls).toEqual(["d1"]);
      expect((await readR()).cursor).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      expect(deltaCalls).toEqual(["d1", "d2"]);
      const execs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(new Set(execs.map((e) => e.dedupeKey)).size).toBe(7);

      // Caller-slice defense in planComposioContinuation: deferred item retains deltaLink as deltaPendingLink.
      const existingCur = parseComposioCursor(
        {
          accountId: account.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d1,
        },
        account.id,
        "INBOX",
      );
      const slicedPlan = planComposioContinuation(existingCur, {
        items: six.map((m, i) => ({
          id: m.id,
          uid: m.id,
          threadId: null,
          from: "joao@client.test",
          fromAddress: "joao@client.test",
          subject: m.subject,
          date: m.receivedDateTime,
          unread: true,
          timestampMs: baseMs + (i + 1) * 1000,
        })),
        failedIds: [],
        overflowIds: [],
        truncated: false,
        historyId: null,
        historyStartId: null,
        historyPageToken: null,
        historyPageOffset: 0,
        historyTargetId: null,
        historyPendingTargetId: null,
        historyDrainOnly: false,
        listPageToken: null,
        listPageOffset: 0,
        listMaxHistoryId: null,
        listPendingTargetId: null,
        snapshotWatermarkMs: null,
        snapshotSeenAtWatermark: [],
        recentDeliveredIds: [],
        deltaLink: d2,
        deltaPendingLink: null,
        deltaNextLink: null,
        deltaPageOffset: 0,
        deltaSnapshotWatermarkMs: null,
        gmailMode: null,
      });
      expect(
        slicedPlan.metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: ["g6"],
        }),
      ).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        deltaNextLink: null,
        deltaSnapshotWatermarkMs: baseMs,
        pendingIds: ["g6"],
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 B2: provider 404 discards deleted pendingId terminally while 503 retries until recovery",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, `r4b2-${++n}@outlook.com`, "outlook");
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const d2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d2";
      const freshMsg = graphMsgObj("g-new", outlook.address, new Date(baseMs + 2000).toISOString(), "New");
      const transientMsg = graphMsgObj(
        "transient-msg",
        outlook.address,
        new Date(baseMs + 1000).toISOString(),
        "Recovered",
      );
      let transientStatus = 503;
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.endsWith("/messages/deleted-msg")) {
            return Response.json({ status: 404, data: { error: { code: "ErrorItemNotFound" } } });
          }
          if (url.pathname.endsWith("/messages/transient-msg")) {
            return transientStatus === 200
              ? Response.json({ status: 200, data: transientMsg })
              : Response.json({ status: transientStatus, data: {} });
          }
          if (url.pathname.includes("/messages/delta")) {
            return Response.json({ status: 200, data: { value: [freshMsg], "@odata.deltaLink": d2 } });
          }
          return new Response("unexpected", { status: 404 });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: gFetch } as AppDeps;

      // (a) Deleted pending message (provider 404) is dropped and never blocks delta polling.
      const after404 = await pollComposioFolder(gDeps, outlook, "INBOX", {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [],
        deltaLink: d1,
        pendingIds: ["deleted-msg"],
      });
      expect(after404.failedIds).toEqual([]);
      expect(after404.overflowIds).toEqual([]);
      expect(after404.items.map((m) => m.id)).toEqual(["g-new"]);
      expect(after404.deltaLink).toBe(d2);

      // (b) Transient 503 stays pending and delivers once the provider recovers to 200.
      const on503 = await pollComposioFolder(gDeps, outlook, "INBOX", {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [],
        deltaLink: d1,
        pendingIds: ["transient-msg"],
      });
      expect(on503.failedIds).toEqual(["transient-msg"]);
      expect(on503.items).toEqual([]);
      expect(on503.deltaLink).toBe(d1);

      transientStatus = 200;
      const on200 = await pollComposioFolder(gDeps, outlook, "INBOX", {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [],
        deltaLink: d1,
        pendingIds: on503.failedIds,
      });
      expect(on200.failedIds).toEqual([]);
      expect(on200.items.map((m) => m.id)).toEqual(["transient-msg", "g-new"]);
      expect(on200.deltaLink).toBe(d2);
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 B3: Gmail 600-msg fallback list and out-of-order history pages deliver 100% with frozen snapshot",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r4b3-${++n}@gmail.com`, "gmail");
      const drivePolls = async (
        deps: AppDeps,
        initial: NonNullable<ReturnType<typeof parseComposioCursor>>,
        maxItems: number,
      ) => {
        let cur = initial;
        const delivered: string[] = [];
        for (let step = 0; step < 250; step++) {
          const batch = await pollComposioFolder(deps, gmailAcct, "INBOX", cur, { maxItems });
          const plan = planComposioContinuation(cur, batch);
          const deferred = [...batch.overflowIds];
          if (batch.items.length === 0) {
            cur = cursorWithMeta(
              cur,
              gmailAcct.id,
              "INBOX",
              plan.metaFor({
                hasPendingFailures: batch.failedIds.length > 0,
                hasPendingCarry: deferred.length > 0,
                isFinalStep: true,
                pendingIds: [...new Set([...batch.failedIds, ...deferred])],
              }),
            );
          } else {
            const carry = new Set(deferred);
            for (let i = 0; i < batch.items.length; i++) {
              const item = batch.items[i] as (typeof batch.items)[number];
              delivered.push(item.id);
              carry.delete(item.id);
              cur = advanceComposioCursor(
                cur,
                gmailAcct.id,
                "INBOX",
                { id: item.id, timestampMs: item.timestampMs ?? 0 },
                plan.metaFor({
                  hasPendingFailures: batch.failedIds.length > 0,
                  hasPendingCarry: carry.size > 0,
                  isFinalStep: i === batch.items.length - 1,
                  pendingIds: [...new Set([...batch.failedIds, ...carry])],
                }),
              );
            }
          }
          if (
            (cur.pendingIds?.length ?? 0) === 0 &&
            !cur.listPageToken &&
            !cur.historyStartId &&
            !cur.historyPendingTargetId &&
            !cur.listPendingTargetId &&
            !cur.historyPageOffset &&
            !cur.listPageOffset
          ) {
            return { delivered, cursor: cur };
          }
        }
        throw new Error("Gmail poll did not converge");
      };

      // (a) Fallback messages.list: 600 messages across 6 pages newest-first, maxItems = 5.
      const listAll = Array.from({ length: 600 }, (_, i) => ({
        id: `fl_${String(600 - i).padStart(3, "0")}`,
        ts: baseMs + (600 - i) * 1000,
        historyId: String(300 + (600 - i)),
      }));
      const listById = new Map(listAll.map((m) => [m.id, m]));
      const listQueries: string[] = [];
      const listFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "900" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            listQueries.push(url.searchParams.get("q") ?? "");
            const page = Number(url.searchParams.get("pageToken") ?? "0");
            const slice = listAll.slice(page * 100, (page + 1) * 100);
            const nextPageToken = (page + 1) * 100 < listAll.length ? String(page + 1) : undefined;
            return Response.json({
              status: 200,
              data: {
                messages: slice.map((m) => ({ id: m.id })),
                ...(nextPageToken ? { nextPageToken } : {}),
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = listById.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: m.historyId,
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const listRes = await drivePolls(
        { ...server.deps, fetchExternal: listFetch } as AppDeps,
        {
          accountId: gmailAcct.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          historyId: null,
        },
        5,
      );
      expect(new Set(listRes.delivered).size).toBe(600);
      expect(listRes.delivered).toHaveLength(600);
      expect(listRes.cursor.historyId).toBe("900");
      expect(listRes.cursor.listPageToken).toBeNull();
      expect(listRes.cursor.snapshotWatermarkMs).toBeUndefined();
      // Every fallback list page must query with the frozen initial watermark, never the advanced one.
      expect(new Set(listQueries)).toEqual(new Set([`after:${Math.floor(baseMs / 1000) - 1}`]));

      // (b) History pagination: 200 messages where page 2 has timestamps older than page 1.
      const histAll = [
        ...Array.from({ length: 100 }, (_, i) => ({
          id: `hp1_${i}`,
          ts: baseMs + 20_000 + i * 100,
        })),
        ...Array.from({ length: 100 }, (_, i) => ({
          id: `hp2_${i}`,
          ts: baseMs + 1_000 + i * 50,
        })),
      ];
      const histById = new Map(histAll.map((m) => [m.id, m]));
      const histFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/history")) {
            const page = Number(url.searchParams.get("pageToken") ?? "0");
            const slice = histAll.slice(page * 100, (page + 1) * 100);
            return Response.json({
              status: 200,
              data: {
                historyId: "900",
                history: [{ messagesAdded: slice.map((m) => ({ message: { id: m.id } })) }],
                ...(page === 0 ? { nextPageToken: "1" } : {}),
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = histById.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "900",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const histRes = await drivePolls(
        { ...server.deps, fetchExternal: histFetch } as AppDeps,
        {
          accountId: gmailAcct.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          historyId: "100",
        },
        100,
      );
      expect(new Set(histRes.delivered).size).toBe(200);
      expect(histRes.delivered).toHaveLength(200);
      expect(histRes.cursor.historyId).toBe("900");
      expect(histRes.cursor.snapshotWatermarkMs).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 SF1: oversized single first Gmail history page (501 msgs > MAX_PENDING_IDS) converges via historyPageOffset",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r4sf1-${++n}@gmail.com`, "gmail");
      const all501 = Array.from({ length: 501 }, (_, i) => ({
        id: `ov_${String(i + 1).padStart(3, "0")}`,
        ts: baseMs + (i + 1) * 1000,
      }));
      const byId = new Map(all501.map((m) => [m.id, m]));
      const fetch501 = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/history")) {
            return Response.json({
              status: 200,
              data: {
                historyId: "900",
                history: [{ messagesAdded: all501.map((m) => ({ message: { id: m.id } })) }],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "900",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps501 = { ...server.deps, fetchExternal: fetch501 } as AppDeps;

      const p1 = await pollComposioFolder(
        deps501,
        gmailAcct,
        "INBOX",
        {
          accountId: gmailAcct.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          historyId: "100",
        },
        { maxItems: 500 },
      );
      expect(p1.items).toHaveLength(500);
      expect(p1.historyStartId).toBe("100");
      expect(p1.historyPageOffset).toBe(500);
      expect(p1.historyId).toBe("100");

      const p2 = await pollComposioFolder(
        deps501,
        gmailAcct,
        "INBOX",
        {
          accountId: gmailAcct.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs + 500_000,
          watermarkMs: baseMs + 500_000,
          seenAtWatermark: ["ov_500"],
          historyId: p1.historyId,
          historyStartId: p1.historyStartId,
          historyPageToken: p1.historyPageToken,
          historyPageOffset: p1.historyPageOffset,
          historyTargetId: p1.historyTargetId,
          snapshotWatermarkMs: p1.snapshotWatermarkMs,
          snapshotSeenAtWatermark: p1.snapshotSeenAtWatermark,
        },
        { maxItems: 500 },
      );
      expect(p2.items.map((m) => m.id)).toEqual(["ov_501"]);
      expect(p2.historyPageOffset).toBe(0);
      expect(p2.historyStartId).toBeNull();
      expect(p2.historyId).toBe("900");
      expect(new Set([...p1.items, ...p2.items].map((m) => m.id)).size).toBe(501);
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 B1: Gmail terminal fallback page with overflow drains via listPendingTargetId without replaying messages.list",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r5b1-${++n}@gmail.com`, "gmail");
      const six = Array.from({ length: 6 }, (_, i) => ({
        id: `tb_${i + 1}`,
        ts: baseMs + (i + 1) * 1000,
      }));
      const byId = new Map(six.map((m) => [m.id, m]));
      let listCalls = 0;
      let profileCalls = 0;
      const historyStarts: string[] = [];
      const fbFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "100" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            // Always replays the exact same 6-message terminal page if called again.
            return Response.json({ status: 200, data: { messages: six.map((m) => ({ id: m.id })) } });
          }
          if (url.pathname.endsWith("/history")) {
            historyStarts.push(url.searchParams.get("startHistoryId") ?? "");
            return Response.json({ status: 200, data: { historyId: "100", history: [] } });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "100",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsFb = { ...server.deps, fetchExternal: fbFetch } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: null,
      };
      const p1 = await pollComposioFolder(depsFb, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      expect(p1.items.map((m) => m.id)).toEqual(["tb_1", "tb_2", "tb_3", "tb_4", "tb_5"]);
      expect(p1.overflowIds).toEqual(["tb_6"]);
      expect(p1.listPendingTargetId).toBe("100");
      expect(p1.listPageToken).toBeNull();
      expect(p1.listMaxHistoryId).toBeNull();
      expect(p1.historyId).toBeNull();
      expect(listCalls).toBe(1);
      expect(profileCalls).toBe(1);

      const plan1 = planComposioContinuation(startCur, p1);
      const curAfter1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "tb_5", timestampMs: baseMs + 5000 },
        plan1.metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: p1.overflowIds,
        }),
      );
      expect(curAfter1).toMatchObject({
        historyId: null,
        listPendingTargetId: "100",
        pendingIds: ["tb_6"],
      });

      const p2 = await pollComposioFolder(depsFb, gmailAcct, "INBOX", curAfter1, { maxItems: 5 });
      expect(p2.items.map((m) => m.id)).toEqual(["tb_6"]);
      expect(p2.overflowIds).toEqual([]);
      expect(p2.listPendingTargetId).toBeNull();
      expect(p2.historyId).toBe("100");
      expect(listCalls).toBe(1);
      expect(profileCalls).toBe(1);
      expect(historyStarts).toEqual([]);

      const plan2 = planComposioContinuation(curAfter1, p2);
      const curAfter2 = advanceComposioCursor(
        curAfter1,
        gmailAcct.id,
        "INBOX",
        { id: "tb_6", timestampMs: baseMs + 6000 },
        plan2.metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(curAfter2.historyId).toBe("100");
      expect(curAfter2.listPendingTargetId).toBeNull();

      const p3 = await pollComposioFolder(depsFb, gmailAcct, "INBOX", curAfter2, { maxItems: 5 });
      expect(p3.items).toEqual([]);
      expect(listCalls).toBe(1);
      expect(historyStarts).toEqual(["100"]);
      const delivered = [...p1.items, ...p2.items, ...p3.items].map((m) => m.id);
      expect(delivered).toHaveLength(6);
      expect(new Set(delivered).size).toBe(6);
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 B2: full-message provider 404 discards terminally in desk-email and mail-trigger while 503 retries",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const address = `r5b2-${++n}@outlook.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address, "outlook");
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const d2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d2";
      const d3 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d3";
      const g1 = graphMsgObj("g1", address, new Date(baseMs + 1000).toISOString(), "Gone or transient");
      const g2 = graphMsgObj("g2", address, new Date(baseMs + 2000).toISOString(), "Next item");
      let g1FullStatus = 404;
      const deltaCalls: string[] = [];
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.includes("/messages/delta")) {
            const tok = url.searchParams.get("$deltatoken") ?? "boot";
            deltaCalls.push(tok);
            if (tok === "d1") {
              return Response.json({ status: 200, data: { value: [g1], "@odata.deltaLink": d2 } });
            }
            if (tok === "d2") {
              return Response.json({ status: 200, data: { value: [g2], "@odata.deltaLink": d3 } });
            }
            return Response.json({ status: 200, data: { value: [], "@odata.deltaLink": d3 } });
          }
          const isFullRead = url.searchParams.get("$select")?.includes("internetMessageHeaders") ?? false;
          if (url.pathname.endsWith("/messages/g1")) {
            if (isFullRead && g1FullStatus !== 200) {
              return Response.json({ status: g1FullStatus, data: { error: { code: "ErrorItemNotFound" } } });
            }
            return Response.json({ status: 200, data: g1 });
          }
          if (url.pathname.endsWith("/messages/g2")) {
            return Response.json({ status: 200, data: g2 });
          }
          return new Response(`unexpected ${callBody.endpoint}`, { status: 404 });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: gFetch } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R5B2Desk",
        mailConnectionId: account.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const resetBridge = () =>
        server.deps.db
          .update(schema.externalBridges)
          .set({
            mailCursorJson: {
              accountId: account.id,
              folder: "INBOX",
              uidValidity: null,
              lastUid: baseMs,
              watermarkMs: baseMs,
              seenAtWatermark: [],
              deltaLink: d1,
            },
          })
          .where(eq(schema.externalBridges.id, bridgeId));
      const readBridgeCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as { deltaLink?: string | null; pendingIds?: string[] } | null;
      };

      // (a) Desk: 404 on full read discards g1 terminally and advances D1 -> D2; poll 2 fetches D2 and ingests g2.
      await resetBridge();
      g1FullStatus = 404;
      deltaCalls.length = 0;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(0);
      expect(deltaCalls).toEqual(["d1"]);
      expect(await readBridgeCur()).toMatchObject({ deltaLink: d2 });
      expect((await readBridgeCur())?.pendingIds ?? []).toEqual([]);
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(deltaCalls).toEqual(["d1", "d2"]);

      // (b) Desk sibling: 503 on full read retains g1 and holds D1 until 200.
      await resetBridge();
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      await server.deps.db
        .delete(schema.externalConversations)
        .where(eq(schema.externalConversations.bridgeId, bridgeId));
      g1FullStatus = 503;
      deltaCalls.length = 0;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(0);
      expect(await readBridgeCur()).toMatchObject({ deltaLink: d1, pendingIds: ["g1"] });
      g1FullStatus = 200;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(await readBridgeCur()).toMatchObject({ deltaLink: d2 });
      expect((await readBridgeCur())?.pendingIds ?? []).toEqual([]);

      // (c) mail-trigger: 404 on full read discards g1 terminally and advances D1 -> D2; poll 2 fires g2.
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: account.id, folder: "INBOX" };
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle query builder for module-layer test
      const wrapMailboxes = (db: any): any =>
        new Proxy(db, {
          get(target, prop) {
            if (prop === "transaction") {
              return (fn: (tx: unknown) => Promise<unknown>) =>
                target.transaction((tx: unknown) => fn(wrapMailboxes(tx)));
            }
            if (prop !== "select") return Reflect.get(target, prop, target);
            // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle select builder
            return (fields: any) => {
              const query = target.select(fields);
              return {
                // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle from builder
                from(table: any) {
                  const q = query.from(table);
                  if (table !== schema.agentMailboxes) return q;
                  return {
                    // biome-ignore lint/suspicious/noExplicitAny: wraps innerJoin builder
                    innerJoin: (...j: any[]) => ({
                      // biome-ignore lint/suspicious/noExplicitAny: wraps where execution
                      where: async (...w: any[]) =>
                        (await q.innerJoin(...j).where(...w)).map((r: Record<string, unknown>) => ({
                          ...r,
                          isPrimary: false,
                        })),
                    }),
                  };
                },
              };
            };
          },
        });
      const rtDeps = {
        ...server.deps,
        fetchExternal: gFetch,
        db: wrapMailboxes(server.deps.db),
      } as AppDeps;
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "R5B2 watch",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: {
          accountId: account.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d1,
        } as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const readR = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, routineId));
        if (!r) throw new Error("routine missing");
        return r;
      };
      g1FullStatus = 404;
      deltaCalls.length = 0;
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(0);
      expect(deltaCalls).toEqual(["d1"]);
      expect((await readR()).cursor).toMatchObject({ deltaLink: d2 });
      expect(((await readR()).cursor as { pendingIds?: string[] })?.pendingIds ?? []).toEqual([]);
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      expect(deltaCalls).toEqual(["d1", "d2"]);

      // (d) mail-trigger sibling: 503 on full read retains g1 and holds D1 until 200.
      const rt503Id = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: rt503Id,
        workspaceId: t.workspaceId,
        name: "R5B2 retry",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: {
          accountId: account.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          deltaLink: d1,
        } as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const readR503 = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, rt503Id));
        if (!r) throw new Error("routine missing");
        return r;
      };
      g1FullStatus = 503;
      expect(await pollComposio(rtDeps, await readR503(), t.agent.id, account, trigger, policy)).toBe(0);
      expect((await readR503()).cursor).toMatchObject({ deltaLink: d1, pendingIds: ["g1"] });
      g1FullStatus = 200;
      expect(await pollComposio(rtDeps, await readR503(), t.agent.id, account, trigger, policy)).toBe(1);
      await settle(server);
      expect((await readR503()).cursor).toMatchObject({ deltaLink: d2 });
      expect(((await readR503()).cursor as { pendingIds?: string[] })?.pendingIds ?? []).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 B3: Gmail fallback pins /profile historyId before messages.list and ignores higher message historyId",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r5b3-${++n}@gmail.com`, "gmail");
      const ten = Array.from({ length: 10 }, (_, i) => ({
        id: `b3_${String(i + 1).padStart(2, "0")}`,
        ts: baseMs + (i + 1) * 1000,
        historyId: "100",
      }));
      const m11 = { id: "m11", ts: baseMs + 11_000, historyId: "101" };
      const byId = new Map([...ten, m11].map((m) => [m.id, m]));
      const callOrder: string[] = [];
      const historyStarts: string[] = [];
      const b3Fetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            callOrder.push("profile");
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "100" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            callOrder.push("messages.list");
            return Response.json({ status: 200, data: { messages: ten.map((m) => ({ id: m.id })) } });
          }
          if (url.pathname.endsWith("/history")) {
            const start = url.searchParams.get("startHistoryId") ?? "";
            historyStarts.push(start);
            return Response.json({
              status: 200,
              data: {
                historyId: "102",
                history: start === "100" ? [{ messagesAdded: [{ message: { id: "m11" } }] }] : [],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: m.historyId,
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsB3 = { ...server.deps, fetchExternal: b3Fetch } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: null,
      };
      const p1 = await pollComposioFolder(depsB3, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      expect(callOrder.slice(0, 2)).toEqual(["profile", "messages.list"]);
      expect(p1.items).toHaveLength(5);
      expect(p1.listPendingTargetId).toBe("100");
      expect(p1.historyId).toBeNull();

      // Between Poll 1 and Poll 2: m11 arrives at historyId 101; a pending item mutates to historyId 102.
      const mutatedPending = byId.get("b3_08");
      if (mutatedPending) mutatedPending.historyId = "102";
      const cur1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "b3_05", timestampMs: baseMs + 5000 },
        planComposioContinuation(startCur, p1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: p1.overflowIds,
        }),
      );
      const p2 = await pollComposioFolder(depsB3, gmailAcct, "INBOX", cur1, { maxItems: 5 });
      expect(p2.items).toHaveLength(5);
      expect(p2.historyId).toBe("100");
      expect(p2.listPendingTargetId).toBeNull();

      const cur2 = advanceComposioCursor(
        cur1,
        gmailAcct.id,
        "INBOX",
        { id: "b3_10", timestampMs: baseMs + 10_000 },
        planComposioContinuation(cur1, p2).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(cur2.historyId).toBe("100");
      const p3 = await pollComposioFolder(depsB3, gmailAcct, "INBOX", cur2, { maxItems: 5 });
      expect(historyStarts).toEqual(["100"]);
      expect(p3.items.map((m) => m.id)).toEqual(["m11"]);

      // Baseline (!existing) also calls /profile before messages.list and pins historyId.
      callOrder.length = 0;
      const baseBatch = await pollComposioFolder(depsB3, gmailAcct, "INBOX", null);
      expect(callOrder.slice(0, 2)).toEqual(["profile", "messages.list"]);
      expect(baseBatch.historyId).toBe("100");
    },
    SERVER_TEST_MS,
  );

  test(
    "R6 B1: transient 503 on m6/g6 full read preserves frozen snapshot and pending checkpoint so deferred m1/g1 are delivered",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAddr = `r6b1-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      // 6 messages returned newest-first [m6, m5, m4, m3, m2, m1]; maxItems=5 picks m2..m6 and defers m1.
      const sixNewestFirst = Array.from({ length: 6 }, (_, i) => {
        const idx = 6 - i;
        return {
          id: `m${idx}`,
          threadId: `th_m${idx}`,
          ts: baseMs + idx * 1000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: `Item ${idx}`,
            text: `Body ${idx}`,
            messageId: `<m${idx}@client.test>`,
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        };
      });
      const byId = new Map(sixNewestFirst.map((m) => [m.id, m]));
      let failM6Full = true;
      let failM6Meta = false;
      let listCalls = 0;
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "100" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({
              status: 200,
              data: { messages: sixNewestFirst.map((m) => ({ id: m.id })) },
            });
          }
          if (url.pathname.endsWith("/history")) {
            return Response.json({ status: 200, data: { historyId: "100", history: [] } });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          const format = url.searchParams.get("format");
          if (format === "metadata") {
            if (id === "m6" && failM6Meta) {
              return Response.json({ status: 503, data: { error: { code: 503 } } });
            }
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "100",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: `Item ${m.id}` },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          if (id === "m6" && failM6Full) {
            failM6Full = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: gFetch } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R6B1Desk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const seedBridge = (cur: Record<string, unknown>) =>
        server.deps.db
          .update(schema.externalBridges)
          .set({ mailCursorJson: cur })
          .where(eq(schema.externalBridges.id, bridgeId));
      const readBridgeCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };
      const baseCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: null,
      };

      // (a) Desk: m2..m5 succeed (advancing watermarkMs to t5), readMessage(m6) fails 503 once while m1 is deferred.
      await seedBridge(baseCur);
      failM6Full = true;
      failM6Meta = false;
      listCalls = 0;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(4);
      const after503 = await readBridgeCur();
      expect(after503).toMatchObject({
        historyId: null,
        listPendingTargetId: "100",
        snapshotWatermarkMs: baseMs,
        watermarkMs: baseMs + 5000,
        pendingIds: ["m6", "m1"],
      });
      expect(listCalls).toBe(1);
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(2);
      const afterRecover = await readBridgeCur();
      expect(afterRecover).toMatchObject({ historyId: "100", listPendingTargetId: null });
      expect(afterRecover?.snapshotWatermarkMs).toBeUndefined();
      expect(afterRecover?.pendingIds ?? []).toEqual([]);
      expect(listCalls).toBe(1);
      const deskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(new Set(deskMsgs.map((m) => m.externalMessageId))).toEqual(
        new Set(["m1", "m2", "m3", "m4", "m5", "m6"].map((id) => `email:${gmailAcct.id}:-:${id}`)),
      );
      // Subsequent poll transitions cleanly to history.list without replaying messages.list.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(0);
      expect(listCalls).toBe(1);

      // (a2) Desk metadata-503 on m6 with m1 deferred also preserves snapshotWatermarkMs & listPendingTargetId.
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      await server.deps.db
        .delete(schema.externalConversations)
        .where(eq(schema.externalConversations.bridgeId, bridgeId));
      await seedBridge(baseCur);
      failM6Full = false;
      failM6Meta = true;
      listCalls = 0;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(4);
      expect(await readBridgeCur()).toMatchObject({
        historyId: null,
        listPendingTargetId: "100",
        snapshotWatermarkMs: baseMs,
        watermarkMs: baseMs,
        pendingIds: ["m6", "m1"],
      });
      failM6Meta = false;
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(2);
      expect(await readBridgeCur()).toMatchObject({ historyId: "100", listPendingTargetId: null });
      expect(listCalls).toBe(1);
      const deskMsgsA2 = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(new Set(deskMsgsA2.map((m) => m.externalMessageId))).toEqual(
        new Set(["m1", "m2", "m3", "m4", "m5", "m6"].map((id) => `email:${gmailAcct.id}:-:${id}`)),
      );

      // (b) mail-trigger: exact same 6 newest-first Gmail fallback scenario with transient 503 on readMessage(m6).
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, gmailAcct, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const trigger = { kind: "email" as const, accountId: gmailAcct.id, folder: "INBOX" };
      const policy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };
      const rtDeps = {
        ...server.deps,
        fetchExternal: gFetch,
        db: wrapMailboxes(server.deps.db),
      } as AppDeps;
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId: t.workspaceId,
        name: "R6B1 Gmail",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger,
        extraTriggers: [],
        active: true,
        cursor: baseCur as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const readR = async () => {
        const [r] = await server.deps.db
          .select()
          .from(schema.routines)
          .where(eq(schema.routines.id, routineId));
        if (!r) throw new Error("routine missing");
        return r;
      };
      failM6Full = true;
      failM6Meta = false;
      listCalls = 0;
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, gmailAcct, trigger, policy)).toBe(4);
      await settle(server);
      expect((await readR()).cursor).toMatchObject({
        historyId: null,
        listPendingTargetId: "100",
        snapshotWatermarkMs: baseMs,
        pendingIds: ["m6", "m1"],
      });
      expect(await pollComposio(rtDeps, await readR(), t.agent.id, gmailAcct, trigger, policy)).toBe(2);
      await settle(server);
      expect((await readR()).cursor).toMatchObject({ historyId: "100", listPendingTargetId: null });
      expect(((await readR()).cursor as Record<string, unknown>)?.pendingIds ?? []).toEqual([]);
      expect(listCalls).toBe(1);
      const execs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, routineId));
      expect(execs).toHaveLength(6);

      // (c) Symmetric Graph Desk case: d1 returns [g6..g2] + nextLink n2, n2 returns older [g1] + deltaLink d2.
      // Disable the Gmail bridge before polling with the Graph mock fetch.
      await server.deps.db
        .update(schema.externalBridges)
        .set({ enabled: false })
        .where(eq(schema.externalBridges.id, bridgeId));
      const outlookAddr = `r6b1-${++n}@outlook.com`;
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, outlookAddr, "outlook");
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const n2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$skiptoken=n2";
      const d2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d2";
      const gSix = Array.from({ length: 6 }, (_, i) => {
        const idx = 6 - i;
        return graphMsgObj(`g${idx}`, outlookAddr, new Date(baseMs + idx * 1000).toISOString(), `G${idx}`);
      });
      const gById = new Map(gSix.map((m) => [m.id, m]));
      const g1 = gById.get("g1") as (typeof gSix)[number];
      let failG6Full = true;
      let failG5Full = false;
      let deltaCalls = 0;
      const oFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.includes("/messages/delta")) {
            deltaCalls++;
            const tok = url.searchParams.get("$deltatoken");
            const skip = url.searchParams.get("$skiptoken");
            if (tok === "d1") {
              return Response.json({
                status: 200,
                data: {
                  value: failG5Full ? gSix : gSix.slice(0, 5),
                  ...(failG5Full ? { "@odata.deltaLink": d2 } : { "@odata.nextLink": n2 }),
                },
              });
            }
            if (skip === "n2") {
              return Response.json({ status: 200, data: { value: [g1], "@odata.deltaLink": d2 } });
            }
            return Response.json({ status: 200, data: { value: [], "@odata.deltaLink": d2 } });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = gById.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          const isFull = url.searchParams.get("$select")?.includes("internetMessageHeaders") ?? false;
          if (isFull && id === "g6" && failG6Full) {
            failG6Full = false;
            return Response.json({ status: 503, data: { error: { code: "ServiceUnavailable" } } });
          }
          if (isFull && id === "g5" && failG5Full) {
            failG5Full = false;
            return Response.json({ status: 503, data: { error: { code: "ServiceUnavailable" } } });
          }
          return Response.json({ status: 200, data: m });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const oDeps = { ...server.deps, fetchExternal: oFetch } as AppDeps;
      const oBridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R6B1Graph",
        mailConnectionId: outlook.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const oBridgeId: string = oBridgeRes.body.bridge.id;
      const graphBaseCur = {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        deltaLink: d1,
      };
      const readOBridgeCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, oBridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: graphBaseCur })
        .where(eq(schema.externalBridges.id, oBridgeId));
      expect(await pollDeskEmailBridges(oDeps, { force: true })).toBe(4);
      expect(await readOBridgeCur()).toMatchObject({
        deltaLink: d1,
        deltaNextLink: n2,
        deltaSnapshotWatermarkMs: baseMs,
        watermarkMs: baseMs + 5000,
        pendingIds: ["g6"],
      });
      expect(await pollDeskEmailBridges(oDeps, { force: true })).toBe(2);
      expect(await readOBridgeCur()).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect((await readOBridgeCur())?.deltaSnapshotWatermarkMs).toBeUndefined();
      expect((await readOBridgeCur())?.pendingIds ?? []).toEqual([]);
      const oMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, oBridgeId));
      expect(new Set(oMsgs.map((m) => m.externalMessageId))).toEqual(
        new Set(["g1", "g2", "g3", "g4", "g5", "g6"].map((id) => `email:${outlook.id}:-:${id}`)),
      );

      // (c2) Graph terminal-page 503 on g5 with g6 deferred preserves deltaPendingLink & deltaSnapshotWatermarkMs.
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, oBridgeId));
      await server.deps.db
        .delete(schema.externalConversations)
        .where(eq(schema.externalConversations.bridgeId, oBridgeId));
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: graphBaseCur })
        .where(eq(schema.externalBridges.id, oBridgeId));
      failG5Full = true;
      deltaCalls = 0;
      expect(await pollDeskEmailBridges(oDeps, { force: true })).toBe(4);
      expect(await readOBridgeCur()).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        deltaSnapshotWatermarkMs: baseMs,
        watermarkMs: baseMs + 4000,
        pendingIds: ["g5", "g6"],
      });
      expect(deltaCalls).toBe(1);
      expect(await pollDeskEmailBridges(oDeps, { force: true })).toBe(2);
      expect(await readOBridgeCur()).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect((await readOBridgeCur())?.deltaSnapshotWatermarkMs).toBeUndefined();
      expect(deltaCalls).toBe(1);
      const oMsgs2 = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, oBridgeId));
      expect(new Set(oMsgs2.map((m) => m.externalMessageId))).toEqual(
        new Set(["g1", "g2", "g3", "g4", "g5", "g6"].map((id) => `email:${outlook.id}:-:${id}`)),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "R6 B2: concurrent Gmail arrival with timestamp older than watermarkMs is delivered in first history.list catch-up without duplicating fallback items",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r6b2-${++n}@gmail.com`, "gmail");
      const ten = Array.from({ length: 10 }, (_, i) => ({
        id: `b3_${String(i + 1).padStart(2, "0")}`,
        ts: baseMs + (i + 1) * 1000,
        historyId: "100",
      }));
      // m11 arrives at historyId 101 with timestamp strictly BEFORE watermarkMs (baseMs + 9_500 < baseMs + 10_000).
      const m11 = { id: "m11", ts: baseMs + 9_500, historyId: "101" };
      const byId = new Map([...ten, m11].map((m) => [m.id, m]));
      let includeOverlap = false;
      const historyStarts: string[] = [];
      const b2Fetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "100" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            return Response.json({ status: 200, data: { messages: ten.map((m) => ({ id: m.id })) } });
          }
          if (url.pathname.endsWith("/history")) {
            const start = url.searchParams.get("startHistoryId") ?? "";
            historyStarts.push(start);
            const added = includeOverlap
              ? [{ message: { id: "b3_09" } }, { message: { id: "b3_10" } }, { message: { id: "m11" } }]
              : [{ message: { id: "m11" } }];
            return Response.json({
              status: 200,
              data: {
                historyId: "102",
                history: start === "100" ? [{ messagesAdded: added }] : [],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: m.historyId,
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsB2 = { ...server.deps, fetchExternal: b2Fetch } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: null,
      };
      const p1 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      const cur1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "b3_05", timestampMs: baseMs + 5000 },
        planComposioContinuation(startCur, p1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: p1.overflowIds,
        }),
      );
      const p2 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur1, { maxItems: 5 });
      const cur2 = advanceComposioCursor(
        cur1,
        gmailAcct.id,
        "INBOX",
        { id: "b3_10", timestampMs: baseMs + 10_000 },
        planComposioContinuation(cur1, p2).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(cur2.historyId).toBe("100");
      expect(cur2.watermarkMs).toBe(baseMs + 10_000);
      expect(cur2.recentDeliveredIds).toHaveLength(10);

      // (a) Out-of-order arrival m11 (baseMs + 9_500 < baseMs + 10_000) is accepted and promotes historyId to 102.
      const p3a = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur2, { maxItems: 5 });
      expect(historyStarts).toEqual(["100"]);
      expect(p3a.items.map((m) => m.id)).toEqual(["m11"]);
      expect(p3a.historyId).toBe("102");
      expect(p3a.recentDeliveredIds).toEqual([]);

      // (b) If b3_09 (older than watermarkMs) and b3_10 (at watermarkMs) also appear in history.list(100),
      // neither is duplicated while m11 IS delivered, and recentDeliveredIds clears afterwards.
      includeOverlap = true;
      const p3b = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur2, { maxItems: 5 });
      expect(p3b.items.map((m) => m.id)).toEqual(["m11"]);
      expect(p3b.historyId).toBe("102");
      expect(p3b.recentDeliveredIds).toEqual([]);
      const cur3 = advanceComposioCursor(
        cur2,
        gmailAcct.id,
        "INBOX",
        { id: "m11", timestampMs: m11.ts },
        planComposioContinuation(cur2, p3b).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(cur3.historyId).toBe("102");
      expect(cur3.recentDeliveredIds).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 SF1: deferred overflow IDs in Gmail batch 2 respect frozen snapshotSeenAtWatermark",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r5sf1-${++n}@gmail.com`, "gmail");
      // Index 7 (sf_08) sits exactly at watermarkMs and is already in seenAtWatermark.
      const ten = Array.from({ length: 10 }, (_, i) => ({
        id: `sf_${String(i + 1).padStart(2, "0")}`,
        ts: i === 7 ? baseMs : i === 8 ? baseMs + 2000 : baseMs + (i + 1) * 1000,
      }));
      const byId = new Map(ten.map((m) => [m.id, m]));
      const sfFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "200" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            return Response.json({ status: 200, data: { messages: ten.map((m) => ({ id: m.id })) } });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "200",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsSf = { ...server.deps, fetchExternal: sfFetch } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: ["sf_08"],
        historyId: null,
      };
      const p1 = await pollComposioFolder(depsSf, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      expect(p1.items.map((m) => m.id)).toEqual(["sf_01", "sf_02", "sf_03", "sf_04", "sf_05"]);
      expect(p1.overflowIds).toContain("sf_08");
      const cur1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "sf_05", timestampMs: baseMs + 5000 },
        planComposioContinuation(startCur, p1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: p1.overflowIds,
        }),
      );
      expect(cur1.snapshotSeenAtWatermark).toEqual(["sf_08"]);
      const p2 = await pollComposioFolder(depsSf, gmailAcct, "INBOX", cur1, { maxItems: 5 });
      expect(p2.items.map((m) => m.id)).toEqual(["sf_09", "sf_06", "sf_07", "sf_10"]);
      const delivered = [...p1.items, ...p2.items].map((m) => m.id);
      expect(delivered).toHaveLength(9);
      expect(delivered).not.toContain("sf_08");
      // Message sf_09 (baseMs + 2000 < cur1.watermarkMs = baseMs + 5000) IS delivered via frozen snapshot.
      expect(delivered).toContain("sf_09");
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 SF2: proxy HTTP 404/410 throws unreachable while provider envelope 404/410 triggers fallback/resync",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-14T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r5sf2g-${++n}@gmail.com`, "gmail");
      let listCalls = 0;
      let providerMode = false;
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/history")) {
            return providerMode
              ? Response.json({ status: 404, data: { error: { code: 404 } } })
              : new Response("proxy route missing", { status: 404 });
          }
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "500" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({ status: 200, data: { messages: [{ id: "fb_1" }] } });
          }
          return Response.json({
            status: 200,
            data: {
              id: "fb_1",
              labelIds: ["INBOX"],
              historyId: "500",
              internalDate: String(baseMs + 1000),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: "Fallback" },
                  { name: "Date", value: new Date(baseMs + 1000).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: gFetch } as AppDeps;
      const gCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: "123",
      };
      // (a) Proxy HTTP 404 -> throws 502 mail.unreachable, never falls back to messages.list.
      await expect(pollComposioFolder(gDeps, gmailAcct, "INBOX", gCur)).rejects.toMatchObject({
        status: 502,
        code: "mail.unreachable",
      });
      expect(listCalls).toBe(0);
      // (b) Provider envelope 404 -> falls back cleanly to messages.list and commits profile historyId.
      providerMode = true;
      const fb = await pollComposioFolder(gDeps, gmailAcct, "INBOX", gCur);
      expect(listCalls).toBe(1);
      expect(fb.items.map((m) => m.id)).toEqual(["fb_1"]);
      expect(fb.historyId).toBe("500");

      // Graph: proxy HTTP 410 -> throws 502 mail.unreachable; provider envelope 410 -> resyncs via bootstrap.
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, `r5sf2o-${++n}@outlook.com`, "outlook");
      const oldDelta =
        "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=old";
      const freshDelta =
        "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=fresh";
      let bootCalls = 0;
      let graphProvider410 = false;
      const oFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.searchParams.get("$deltatoken") === "old") {
            return graphProvider410
              ? Response.json({ status: 410, data: { error: { code: "ResyncRequired" } } })
              : new Response("proxy gone", { status: 410 });
          }
          bootCalls++;
          return Response.json({
            status: 200,
            data: {
              value: [graphMsgObj("o_1", outlook.address, new Date(baseMs + 1000).toISOString(), "Resynced")],
              "@odata.deltaLink": freshDelta,
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const oDeps = { ...server.deps, fetchExternal: oFetch } as AppDeps;
      const oCur = {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        deltaLink: oldDelta,
      };
      await expect(pollComposioFolder(oDeps, outlook, "INBOX", oCur)).rejects.toMatchObject({
        status: 502,
        code: "mail.unreachable",
      });
      expect(bootCalls).toBe(0);
      graphProvider410 = true;
      const oFb = await pollComposioFolder(oDeps, outlook, "INBOX", oCur);
      expect(bootCalls).toBe(1);
      expect(oFb.items.map((m) => m.id)).toEqual(["o_1"]);
      expect(oFb.deltaLink).toBe(freshDelta);
    },
    SERVER_TEST_MS,
  );

  test(
    "R7 B1: interrupted batch persists unprocessed tail in pendingIds for Gmail and Graph across Desk and mail-trigger",
    async () => {
      const crashAfterFirstCursorSave = (baseDb: AppDeps["db"], table: unknown) => {
        let tripped = false;
        const dbProxy = new Proxy(baseDb, {
          get(target, prop, receiver) {
            if (prop !== "update") return Reflect.get(target, prop, receiver);
            return (t: unknown) => {
              const qb = target.update(t as Parameters<typeof target.update>[0]);
              if (t !== table || tripped) return qb;
              return new Proxy(qb, {
                get(qTarget, qProp, qReceiver) {
                  if (qProp !== "set") return Reflect.get(qTarget, qProp, qReceiver);
                  return (vals: unknown) => {
                    const setQb = qTarget.set(vals as Parameters<typeof qTarget.set>[0]);
                    if (
                      !(vals && typeof vals === "object" && ("mailCursorJson" in vals || "cursor" in vals))
                    ) {
                      return setQb;
                    }
                    return new Proxy(setQb, {
                      get(sTarget, sProp, sReceiver) {
                        if (sProp !== "where") return Reflect.get(sTarget, sProp, sReceiver);
                        return (cond: unknown) => {
                          const wQb = sTarget.where(cond as Parameters<typeof sTarget.where>[0]);
                          const fail = () => {
                            tripped = true;
                            throw new Error("simulated crash after m1 cursor save");
                          };
                          return new Proxy(wQb, {
                            get(wTarget, wProp, wReceiver) {
                              if (wProp === "returning") {
                                return async (...args: unknown[]) => {
                                  await (wTarget.returning as (...a: unknown[]) => Promise<unknown[]>)(
                                    ...args,
                                  );
                                  return fail();
                                };
                              }
                              if (wProp === "then") {
                                return (
                                  onFulfilled?: (v: unknown) => unknown,
                                  onRejected?: (e: unknown) => unknown,
                                ) =>
                                  wTarget
                                    .then(async () => {
                                      fail();
                                    }, onRejected)
                                    .then(onFulfilled, onRejected);
                              }
                              return Reflect.get(wTarget, wProp, wReceiver);
                            },
                          });
                        };
                      },
                    });
                  };
                },
              });
            };
          },
        });
        return { db: dbProxy as AppDeps["db"], wasTripped: () => tripped };
      };
      const isCrash = (err: unknown) =>
        err instanceof Error && err.message === "simulated crash after m1 cursor save";

      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const triggerPolicy = {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      };

      // --- Gmail: terminal history.list returns [m1, m2] -> historyId 102 ---
      const gmailAddr = `r7b1g-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const gMsgs = [1, 2].map((idx) => ({
        id: `gm${idx}`,
        threadId: `th_gm${idx}`,
        ts: baseMs + idx * 1000,
        raw: rawFrom({
          from: "Joao <joao@client.test>",
          to: gmailAddr,
          subject: `GM ${idx}`,
          text: `Body ${idx}`,
          messageId: `<gm${idx}@client.test>`,
          auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
        }),
      }));
      const gById = new Map(gMsgs.map((m) => [m.id, m]));
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/history")) {
            return Response.json({
              status: 200,
              data: {
                historyId: "102",
                history: [{ messagesAdded: gMsgs.map((m) => ({ message: { id: m.id } })) }],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = gById.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          if (url.searchParams.get("format") === "metadata") {
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "102",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: `GM ${m.id}` },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gBaseCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: "100",
      };

      // (1) Desk + Gmail
      const gBridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R7B1GmailDesk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const gBridgeId: string = gBridgeRes.body.bridge.id;
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: gBaseCur })
        .where(eq(schema.externalBridges.id, gBridgeId));
      const gCrash = crashAfterFirstCursorSave(server.deps.db, schema.externalBridges);
      await pollDeskEmailBridges({ ...server.deps, db: gCrash.db, fetchExternal: gFetch } as AppDeps, {
        force: true,
      }).catch((err) => {
        if (!isCrash(err)) throw err;
      });
      expect(gCrash.wasTripped()).toBe(true);
      const [gMid] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, gBridgeId));
      expect(gMid?.mailCursorJson).toMatchObject({
        historyId: "100",
        historyPendingTargetId: "102",
        pendingIds: ["gm2"],
      });
      expect(
        await pollDeskEmailBridges({ ...server.deps, fetchExternal: gFetch } as AppDeps, { force: true }),
      ).toBe(1);
      const [gDone] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, gBridgeId));
      expect(gDone?.mailCursorJson).toMatchObject({ historyId: "102", historyPendingTargetId: null });
      expect((gDone?.mailCursorJson as Record<string, unknown>)?.pendingIds ?? []).toEqual([]);
      const gDeskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, gBridgeId));
      expect(new Set(gDeskMsgs.map((m) => m.externalMessageId))).toEqual(
        new Set([`email:${gmailAcct.id}:-:gm1`, `email:${gmailAcct.id}:-:gm2`]),
      );
      await server.deps.db
        .update(schema.externalBridges)
        .set({ enabled: false })
        .where(eq(schema.externalBridges.id, gBridgeId));

      // (2) mail-trigger + Gmail
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, gmailAcct, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const gTrigger = { kind: "email" as const, accountId: gmailAcct.id, folder: "INBOX" };
      const gRtnId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: gRtnId,
        workspaceId: t.workspaceId,
        name: "R7B1 Gmail",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger: gTrigger,
        extraTriggers: [],
        active: true,
        cursor: gBaseCur as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const readRtn = async (id: string) => {
        const [r] = await server.deps.db.select().from(schema.routines).where(eq(schema.routines.id, id));
        if (!r) throw new Error("routine missing");
        return r;
      };
      const gRtnCrash = crashAfterFirstCursorSave(wrapMailboxes(server.deps.db), schema.routines);
      const trackedG: Promise<unknown>[] = [];
      const gRtCrashDeps = {
        ...server.deps,
        db: gRtnCrash.db,
        fetchExternal: gFetch,
        runtime: {
          ...server.deps.runtime,
          track: (p: Promise<unknown>) => {
            const safe = p.catch((err) => {
              if (!isCrash(err)) throw err;
            });
            trackedG.push(safe);
            return safe;
          },
        },
      } as AppDeps;
      expect(
        await pollComposio(
          gRtCrashDeps,
          await readRtn(gRtnId),
          t.agent.id,
          gmailAcct,
          gTrigger,
          triggerPolicy,
        ),
      ).toBe(2);
      await Promise.all(trackedG);
      await settle(server);
      expect(gRtnCrash.wasTripped()).toBe(true);
      expect((await readRtn(gRtnId)).cursor).toMatchObject({
        historyId: "100",
        historyPendingTargetId: "102",
        pendingIds: ["gm2"],
      });
      const gRtDeps = { ...server.deps, db: wrapMailboxes(server.deps.db), fetchExternal: gFetch } as AppDeps;
      expect(
        await pollComposio(gRtDeps, await readRtn(gRtnId), t.agent.id, gmailAcct, gTrigger, triggerPolicy),
      ).toBe(1);
      await settle(server);
      expect((await readRtn(gRtnId)).cursor).toMatchObject({
        historyId: "102",
        historyPendingTargetId: null,
      });
      expect(((await readRtn(gRtnId)).cursor as Record<string, unknown>)?.pendingIds ?? []).toEqual([]);
      const gExecs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, gRtnId));
      expect(gExecs).toHaveLength(2);

      // --- Graph: terminal delta page returns [om1, om2] -> d2 ---
      const outlookAddr = `r7b1o-${++n}@outlook.com`;
      const outlook = await accountOf(t.workspaceId, t.admin.user.id, outlookAddr, "outlook");
      const d1 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d1";
      const d2 = "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=d2";
      const oMsgs = [1, 2].map((idx) =>
        graphMsgObj(`om${idx}`, outlookAddr, new Date(baseMs + idx * 1000).toISOString(), `OM ${idx}`),
      );
      const oById = new Map(oMsgs.map((m) => [m.id, m]));
      const oFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/mailFolders/inbox")) {
            return Response.json({ status: 200, data: { id: "f-inbox", displayName: "Inbox" } });
          }
          if (url.pathname.endsWith("/mailFolders/deleteditems")) {
            return Response.json({ status: 200, data: { id: "f-trash", displayName: "Deleted Items" } });
          }
          if (url.pathname.includes("/messages/delta")) {
            return Response.json({
              status: 200,
              data: { value: oMsgs, "@odata.deltaLink": d2 },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = oById.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({ status: 200, data: m });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const oBaseCur = {
        accountId: outlook.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        deltaLink: d1,
      };

      // (3) Desk + Graph
      const oBridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R7B1GraphDesk",
        mailConnectionId: outlook.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const oBridgeId: string = oBridgeRes.body.bridge.id;
      await server.deps.db
        .update(schema.externalBridges)
        .set({ mailCursorJson: oBaseCur })
        .where(eq(schema.externalBridges.id, oBridgeId));
      const oCrash = crashAfterFirstCursorSave(server.deps.db, schema.externalBridges);
      await pollDeskEmailBridges({ ...server.deps, db: oCrash.db, fetchExternal: oFetch } as AppDeps, {
        force: true,
      }).catch((err) => {
        if (!isCrash(err)) throw err;
      });
      expect(oCrash.wasTripped()).toBe(true);
      const [oMid] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, oBridgeId));
      expect(oMid?.mailCursorJson).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        pendingIds: ["om2"],
      });
      expect(
        await pollDeskEmailBridges({ ...server.deps, fetchExternal: oFetch } as AppDeps, { force: true }),
      ).toBe(1);
      const [oDone] = await server.deps.db
        .select()
        .from(schema.externalBridges)
        .where(eq(schema.externalBridges.id, oBridgeId));
      expect(oDone?.mailCursorJson).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect((oDone?.mailCursorJson as Record<string, unknown>)?.pendingIds ?? []).toEqual([]);
      const oDeskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, oBridgeId));
      expect(new Set(oDeskMsgs.map((m) => m.externalMessageId))).toEqual(
        new Set([`email:${outlook.id}:-:om1`, `email:${outlook.id}:-:om2`]),
      );

      // (4) mail-trigger + Graph
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, outlook, {
        level: "read",
        policy: { folders: ["INBOX"] },
      });
      const oTrigger = { kind: "email" as const, accountId: outlook.id, folder: "INBOX" };
      const oRtnId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: oRtnId,
        workspaceId: t.workspaceId,
        name: "R7B1 Graph",
        prompt: "Check",
        agentId: t.agent.id,
        target: { kind: "channel", channelId: t.general },
        trigger: oTrigger,
        extraTriggers: [],
        active: true,
        cursor: oBaseCur as typeof schema.routines.$inferInsert.cursor,
        policy: {},
        version: 1,
        createdBy: t.admin.user.id,
      });
      const oRtnCrash = crashAfterFirstCursorSave(wrapMailboxes(server.deps.db), schema.routines);
      const trackedO: Promise<unknown>[] = [];
      const oRtCrashDeps = {
        ...server.deps,
        db: oRtnCrash.db,
        fetchExternal: oFetch,
        runtime: {
          ...server.deps.runtime,
          track: (p: Promise<unknown>) => {
            const safe = p.catch((err) => {
              if (!isCrash(err)) throw err;
            });
            trackedO.push(safe);
            return safe;
          },
        },
      } as AppDeps;
      expect(
        await pollComposio(oRtCrashDeps, await readRtn(oRtnId), t.agent.id, outlook, oTrigger, triggerPolicy),
      ).toBe(2);
      await Promise.all(trackedO);
      await settle(server);
      expect(oRtnCrash.wasTripped()).toBe(true);
      expect((await readRtn(oRtnId)).cursor).toMatchObject({
        deltaLink: d1,
        deltaPendingLink: d2,
        pendingIds: ["om2"],
      });
      const oRtDeps = { ...server.deps, db: wrapMailboxes(server.deps.db), fetchExternal: oFetch } as AppDeps;
      expect(
        await pollComposio(oRtDeps, await readRtn(oRtnId), t.agent.id, outlook, oTrigger, triggerPolicy),
      ).toBe(1);
      await settle(server);
      expect((await readRtn(oRtnId)).cursor).toMatchObject({ deltaLink: d2, deltaPendingLink: null });
      expect(((await readRtn(oRtnId)).cursor as Record<string, unknown>)?.pendingIds ?? []).toEqual([]);
      const oExecs = await server.deps.db
        .select()
        .from(schema.routineExecutions)
        .where(eq(schema.routineExecutions.routineId, oRtnId));
      expect(oExecs).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "R7 B2: Gmail usedHistory rejects recentDeliveredIds even when ID is in prevPending",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r7b2-${++n}@gmail.com`, "gmail");
      const ten = Array.from({ length: 10 }, (_, i) => ({
        id: `m${i + 1}`,
        ts: baseMs + (i + 1) * 1000,
      }));
      const m11 = { id: "m11", ts: baseMs + 9500 };
      const byId = new Map([...ten, m11].map((m) => [m.id, m]));
      let failM1MetaOnce = false;
      let histMode: "a" | "b" = "a";
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "100" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            return Response.json({ status: 200, data: { messages: ten.map((m) => ({ id: m.id })) } });
          }
          if (url.pathname.endsWith("/history")) {
            const added = histMode === "a" ? ["m1", "m2", "m3", "m4", "m11", "m9"] : ["m1"];
            return Response.json({
              status: 200,
              data: {
                historyId: histMode === "a" ? "102" : "101",
                history: [{ messagesAdded: added.map((id) => ({ message: { id } })) }],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          if (id === "m1" && failM1MetaOnce) {
            failM1MetaOnce = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "100",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsB2 = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: null,
      };
      const fb1 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      const cur1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "m5", timestampMs: baseMs + 5000 },
        planComposioContinuation(startCur, fb1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: fb1.overflowIds,
        }),
      );
      const fb2 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur1, { maxItems: 5 });
      const cur2 = advanceComposioCursor(
        cur1,
        gmailAcct.id,
        "INBOX",
        { id: "m10", timestampMs: baseMs + 10_000 },
        planComposioContinuation(cur1, fb2).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(cur2.historyId).toBe("100");
      expect(cur2.recentDeliveredIds).toHaveLength(10);

      // (a) [m1, m2, m3, m4, m11, m9] with maxItems=5 -> Poll 1 emits m11 and defers m9; Poll 2 rejects m9.
      histMode = "a";
      const h1 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur2, { maxItems: 5 });
      expect(h1.items.map((m) => m.id)).toEqual(["m11"]);
      expect(h1.overflowIds).toEqual(["m9"]);
      expect(h1.historyPendingTargetId).toBe("102");
      const hCur1 = advanceComposioCursor(
        cur2,
        gmailAcct.id,
        "INBOX",
        { id: "m11", timestampMs: m11.ts },
        planComposioContinuation(cur2, h1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: true,
          pendingIds: h1.overflowIds,
        }),
      );
      const h2 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", hCur1, { maxItems: 5 });
      expect(h2.items).toEqual([]);
      expect(h2.historyId).toBe("102");
      expect(h2.recentDeliveredIds).toEqual([]);

      // (b) Baseline message m1 hits transient 503 during 1st catch-up -> enters prevPending -> still rejected on 200.
      histMode = "b";
      failM1MetaOnce = true;
      const b1 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", cur2, { maxItems: 5 });
      expect(b1.items).toEqual([]);
      expect(b1.failedIds).toEqual(["m1"]);
      const bCur1 = cursorWithMeta(
        cur2,
        gmailAcct.id,
        "INBOX",
        planComposioContinuation(cur2, b1).metaFor({
          hasPendingFailures: true,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: b1.failedIds,
        }),
      );
      expect(bCur1.pendingIds).toEqual(["m1"]);
      expect(bCur1.recentDeliveredIds).toContain("m1");
      const b2 = await pollComposioFolder(depsB2, gmailAcct, "INBOX", bCur1, { maxItems: 5 });
      expect(b2.items).toEqual([]);
      expect(b2.historyId).toBe("101");
      expect(b2.recentDeliveredIds).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R7 SF1: terminal Gmail fallback retry parks target in listPendingTargetId and keeps recentDeliveredIds until real history.list",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r7sf1-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const msgs = [1, 2, 3].map((idx) => ({
        id: `f${idx}`,
        threadId: `th_f${idx}`,
        ts: baseMs + (idx === 3 ? 1500 : idx * 1000),
        raw: rawFrom({
          from: "Joao <joao@client.test>",
          to: gmailAddr,
          subject: `F ${idx}`,
          text: `Body ${idx}`,
          messageId: `<f${idx}@client.test>`,
          auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
        }),
      }));
      const byId = new Map(msgs.map((m) => [m.id, m]));
      let failF2Full = true;
      let listCalls = 0;
      let historyCalls = 0;
      const gFetch = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "100" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({ status: 200, data: { messages: [{ id: "f1" }, { id: "f2" }] } });
          }
          if (url.pathname.endsWith("/history")) {
            historyCalls++;
            return Response.json({
              status: 200,
              data: {
                historyId: "101",
                history: [{ messagesAdded: [{ message: { id: "f1" } }, { message: { id: "f3" } }] }],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          if (url.searchParams.get("format") === "metadata") {
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "100",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: `F ${m.id}` },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          if (id === "f2" && failF2Full) {
            failF2Full = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const gDeps = { ...server.deps, fetchExternal: gFetch } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R7SF1Desk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      await server.deps.db
        .update(schema.externalBridges)
        .set({
          mailCursorJson: {
            accountId: gmailAcct.id,
            folder: "INBOX",
            uidValidity: null,
            lastUid: baseMs,
            watermarkMs: baseMs,
            seenAtWatermark: [] as string[],
            historyId: null,
          },
        })
        .where(eq(schema.externalBridges.id, bridgeId));
      const readCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };

      // Poll 1: fallback returns [f1, f2] without overflow; f1 delivered, readMessage(f2) fails 503 once.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(await readCur()).toMatchObject({
        historyId: null,
        listPendingTargetId: "100",
        historyPendingTargetId: null,
        pendingIds: ["f2"],
        recentDeliveredIds: ["f1"],
      });
      expect(listCalls).toBe(1);
      expect(historyCalls).toBe(0);

      // Poll 2: f2 recovers; historyId promotes to 100 while recentDeliveredIds stays intact until history.list runs.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(await readCur()).toMatchObject({
        historyId: "100",
        listPendingTargetId: null,
        recentDeliveredIds: ["f1", "f2"],
      });
      expect(historyCalls).toBe(0);

      // Poll 3: real history.list returns [f1, f3]; f1 is NOT duplicated, only f3 is delivered, and recentDeliveredIds clears.
      expect(await pollDeskEmailBridges(gDeps, { force: true })).toBe(1);
      expect(historyCalls).toBe(1);
      const afterHist = await readCur();
      expect(afterHist).toMatchObject({ historyId: "101" });
      expect(afterHist?.recentDeliveredIds).toBeUndefined();
      const deskMsgs = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(deskMsgs.map((m) => m.externalMessageId).sort()).toEqual(
        ["f1", "f2", "f3"].map((id) => `email:${gmailAcct.id}:-:${id}`),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "R7 SF2: 600-message newest-first Gmail fallback keeps page-1 overlap IDs in recentDeliveredIds",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, `r7sf2-${++n}@gmail.com`, "gmail");
      const all = Array.from({ length: 600 }, (_, i) => {
        const idx = 600 - i;
        return { id: `n${idx}`, ts: baseMs + idx * 1000 };
      });
      const n601 = { id: "n601", ts: baseMs + 599_500 };
      const byId = new Map([...all, n601].map((m) => [m.id, m]));
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            return Response.json({
              status: 200,
              data: { emailAddress: gmailAcct.address, historyId: "100" },
            });
          }
          if (url.pathname.endsWith("/messages")) {
            const page = Number(url.searchParams.get("pageToken") ?? "0");
            const start = page * 100;
            const slice = all.slice(start, start + 100);
            const nextPageToken = start + 100 < all.length ? String(page + 1) : undefined;
            return Response.json({
              status: 200,
              data: {
                messages: slice.map((m) => ({ id: m.id })),
                ...(nextPageToken ? { nextPageToken } : {}),
              },
            });
          }
          if (url.pathname.endsWith("/history")) {
            return Response.json({
              status: 200,
              data: {
                historyId: "101",
                history: [
                  {
                    messagesAdded: [
                      { message: { id: "n599" } },
                      { message: { id: "n600" } },
                      { message: { id: "n601" } },
                    ],
                  },
                ],
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "100",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const depsSf2 = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      let cur = parseComposioCursor(
        {
          accountId: gmailAcct.id,
          folder: "INBOX",
          uidValidity: null,
          lastUid: baseMs,
          watermarkMs: baseMs,
          seenAtWatermark: [],
          historyId: null,
        },
        gmailAcct.id,
        "INBOX",
      );
      let delivered = 0;
      for (let page = 0; page < 6; page++) {
        if (!cur) throw new Error("cursor missing");
        const batch = await pollComposioFolder(depsSf2, gmailAcct, "INBOX", cur, {
          maxItems: 100,
          maxPages: 1,
        });
        delivered += batch.items.length;
        const last = batch.items.at(-1);
        if (!last) throw new Error(`expected items on page ${page}`);
        const rawCur = advanceComposioCursor(
          cur,
          gmailAcct.id,
          "INBOX",
          { id: last.id, timestampMs: last.timestampMs ?? 0 },
          planComposioContinuation(cur, batch).metaFor({
            hasPendingFailures: false,
            hasPendingCarry: false,
            isFinalStep: true,
            pendingIds: [],
          }),
        );
        // Round-trip through parseComposioCursor to verify wire persistence keeps all 600 IDs.
        cur = parseComposioCursor(rawCur as unknown as Record<string, unknown>, gmailAcct.id, "INBOX");
      }
      expect(delivered).toBe(600);
      expect(cur?.historyId).toBe("100");
      expect(cur?.recentDeliveredIds).toHaveLength(600);
      expect(cur?.recentDeliveredIds).toContain("n599");
      expect(cur?.recentDeliveredIds).toContain("n600");

      if (!cur) throw new Error("cursor missing before history catch-up");
      const catchUp = await pollComposioFolder(depsSf2, gmailAcct, "INBOX", cur, { maxItems: 100 });
      expect(catchUp.items.map((m) => m.id)).toEqual(["n601"]);
      expect(catchUp.historyId).toBe("101");
      expect(catchUp.recentDeliveredIds).toEqual([]);
      const finalCur = advanceComposioCursor(
        cur,
        gmailAcct.id,
        "INBOX",
        { id: "n601", timestampMs: n601.ts },
        planComposioContinuation(cur, catchUp).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      expect(finalCur.historyId).toBe("101");
      expect(finalCur.recentDeliveredIds).toBeUndefined();
    },
    SERVER_TEST_MS,
  );

  test(
    "R8 B1a: expired history pageToken 404 while draining pendingIds keeps history mode and delivers older mail before fallback",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r8b1a-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const msgs = [1, 2].map((idx) => ({
        id: `r8a_m${idx}`,
        ts: baseMs - (5 - idx) * 1000,
      }));
      const byId = new Map(msgs.map((m) => [m.id, m]));
      let listCalls = 0;
      let profileCalls = 0;
      let p2Hits = 0;
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "200" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({ status: 200, data: { messages: [] } });
          }
          if (url.pathname.endsWith("/history")) {
            if (url.searchParams.get("pageToken") === "p2") {
              p2Hits++;
              return Response.json({ status: 404, data: { error: { code: 404 } } });
            }
            return Response.json({
              status: 200,
              data: {
                historyId: "105",
                history: [{ messagesAdded: msgs.map((m) => ({ message: { id: m.id } })) }],
                nextPageToken: "p2",
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "105",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: [] as string[],
        historyId: "100",
      };

      // Poll 1: history.list returns [m1, m2] older than watermark + p2; simulate interruption after saving m1.
      const b1 = await pollComposioFolder(deps, gmailAcct, "INBOX", startCur, { maxItems: 2 });
      expect(b1.items.map((m) => m.id)).toEqual(["r8a_m1", "r8a_m2"]);
      expect(b1.historyPageToken).toBe("p2");
      const curAfterM1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "r8a_m1", timestampMs: msgs[0]!.ts },
        planComposioContinuation(startCur, b1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: true,
          isFinalStep: false,
          pendingIds: ["r8a_m2"],
        }),
      );
      expect(curAfterM1).toMatchObject({
        pendingIds: ["r8a_m2"],
        historyStartId: "100",
        historyPageToken: "p2",
      });

      // Poll 2: p2 returns provider 404 while draining m2; must NOT fall back on this poll and MUST deliver m2.
      const b2 = await pollComposioFolder(deps, gmailAcct, "INBOX", curAfterM1, { maxItems: 2 });
      expect(p2Hits).toBe(1);
      expect(listCalls).toBe(0);
      expect(profileCalls).toBe(0);
      expect(b2.gmailMode).toBe("history");
      expect(b2.items.map((m) => m.id)).toEqual(["r8a_m2"]);
      expect(b2.historyId).toBeNull();
      expect(b2.historyStartId).toBeNull();
      expect(b2.historyPageToken).toBeNull();
      expect(b2.historyDrainOnly).toBe(true);

      const rawCurAfterM2 = advanceComposioCursor(
        curAfterM1,
        gmailAcct.id,
        "INBOX",
        { id: "r8a_m2", timestampMs: msgs[1]!.ts },
        planComposioContinuation(curAfterM1, b2).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      const curAfterM2 = parseComposioCursor(
        rawCurAfterM2 as unknown as Record<string, unknown>,
        gmailAcct.id,
        "INBOX",
      );
      expect(curAfterM2?.historyId).toBeNull();
      expect(curAfterM2?.pendingIds ?? []).toEqual([]);
      expect(curAfterM2?.historyDrainOnly).toBeUndefined();

      // Poll 3: with pendingIds empty, enters clean fallback messages.list and commits new historyId 200.
      if (!curAfterM2) throw new Error("cursor missing");
      const b3 = await pollComposioFolder(deps, gmailAcct, "INBOX", curAfterM2, { maxItems: 2 });
      expect(b3.gmailMode).toBe("list");
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(b3.items).toEqual([]);
      expect(b3.historyId).toBe("200");
    },
    SERVER_TEST_MS,
  );

  test(
    "R8 B1b: page 2 404 after page 1 plus transient 503 on metadata or full read preserves historyDrainOnly until m2 delivers",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r8b1b-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const msgs = [1, 2].map((idx) => ({
        id: `r8b_m${idx}`,
        threadId: `th_r8b_${idx}`,
        ts: baseMs - (5 - idx) * 1000,
        raw: rawFrom({
          from: "Joao <joao@client.test>",
          to: gmailAddr,
          subject: `R8B ${idx}`,
          text: `Body ${idx}`,
          messageId: `<r8b_m${idx}@client.test>`,
          auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
        }),
      }));
      const byId = new Map(msgs.map((m) => [m.id, m]));
      let failM2MetaOnce = true;
      let failM2FullOnce = false;
      let historyCalls = 0;
      let listCalls = 0;
      let profileCalls = 0;
      const fullReads: string[] = [];
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "200" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({ status: 200, data: { messages: [] } });
          }
          if (url.pathname.endsWith("/history")) {
            historyCalls++;
            if (url.searchParams.get("pageToken") === "p2") {
              return Response.json({ status: 404, data: { error: { code: 404 } } });
            }
            return Response.json({
              status: 200,
              data: {
                historyId: "105",
                history: [{ messagesAdded: msgs.map((m) => ({ message: { id: m.id } })) }],
                nextPageToken: "p2",
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          if (url.searchParams.get("format") === "metadata") {
            if (id === "r8b_m2" && failM2MetaOnce) {
              failM2MetaOnce = false;
              return Response.json({ status: 503, data: { error: { code: 503 } } });
            }
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "105",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: m.id },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          if (id === "r8b_m2" && failM2FullOnce) {
            failM2FullOnce = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R8B1bDesk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const resetBridge = () =>
        server.deps.db
          .update(schema.externalBridges)
          .set({
            mailCursorJson: {
              accountId: gmailAcct.id,
              folder: "INBOX",
              uidValidity: null,
              lastUid: baseMs,
              watermarkMs: baseMs,
              seenAtWatermark: [] as string[],
              historyId: "100",
            },
          })
          .where(eq(schema.externalBridges.id, bridgeId));
      const readCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };

      // Sub-case 1: metadata 503 on m2 right after page 2 404.
      await resetBridge();
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(2);
      expect(listCalls).toBe(0);
      expect(profileCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: null,
        historyStartId: null,
        historyPageToken: null,
        historyDrainOnly: true,
        pendingIds: ["r8b_m2"],
      });

      // Poll 2: drains m2 strictly under historyDrainOnly without touching history.list or messages.list.
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(2);
      expect(listCalls).toBe(0);
      const afterMetaDrain = await readCur();
      expect(afterMetaDrain?.historyId).toBeNull();
      expect(afterMetaDrain?.historyDrainOnly).toBeUndefined();
      expect(afterMetaDrain?.pendingIds ?? []).toEqual([]);

      // Poll 3: enters fallback cleanly and commits new historyId 200.
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(await readCur()).toMatchObject({ historyId: "200" });

      // Sub-case 2: full readMessage 503 on m2 right after page 2 404 (metadata succeeded for both).
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      await resetBridge();
      failM2MetaOnce = false;
      failM2FullOnce = true;
      historyCalls = 0;
      listCalls = 0;
      profileCalls = 0;
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(listCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: null,
        historyDrainOnly: true,
        pendingIds: ["r8b_m2"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(2);
      expect(listCalls).toBe(0);
      expect((await readCur())?.historyDrainOnly).toBeUndefined();
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(await readCur()).toMatchObject({ historyId: "200" });
      const delivered = await server.deps.db
        .select()
        .from(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      expect(delivered.map((m) => m.externalMessageId).sort()).toEqual(
        msgs.map((m) => `email:${gmailAcct.id}:-:${m.id}`),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "R9 B1: historyDrainOnly preserves frozen snapshot watermark and seenAtWatermark into fallback messages.list",
    async () => {
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r9b1-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const msgs = [
        { id: "r9b1_s0", ts: baseMs },
        { id: "r9b1_a", ts: baseMs + 10_000 },
        { id: "r9b1_b", ts: baseMs + 5_000 },
      ];
      const byId = new Map(msgs.map((m) => [m.id, m]));
      const listQueries: string[] = [];
      let profileCalls = 0;
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "200" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listQueries.push(url.searchParams.get("q") ?? "");
            return Response.json({
              status: 200,
              data: { messages: [{ id: "r9b1_s0" }, { id: "r9b1_a" }, { id: "r9b1_b" }] },
            });
          }
          if (url.pathname.endsWith("/history")) {
            if (url.searchParams.get("pageToken") === "p2") {
              return Response.json({ status: 404, data: { error: { code: 404 } } });
            }
            return Response.json({
              status: 200,
              data: {
                historyId: "105",
                history: [{ messagesAdded: [{ message: { id: "r9b1_a" } }] }],
                nextPageToken: "p2",
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = byId.get(id);
          if (!m) return Response.json({ status: 404, data: {} });
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              labelIds: ["INBOX"],
              historyId: "105",
              internalDate: String(m.ts),
              payload: {
                headers: [
                  { name: "From", value: "a@b.test" },
                  { name: "Subject", value: m.id },
                  { name: "Date", value: new Date(m.ts).toUTCString() },
                ],
              },
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const startCur = {
        accountId: gmailAcct.id,
        folder: "INBOX",
        uidValidity: null,
        lastUid: baseMs,
        watermarkMs: baseMs,
        seenAtWatermark: ["r9b1_s0"],
        historyId: "100",
      };

      // Poll 1: history p1 returns A (T + 10s), p2 returns 404 -> A drained, snapshot T and seen S preserved.
      const delivered: string[] = [];
      const b1 = await pollComposioFolder(deps, gmailAcct, "INBOX", startCur, { maxItems: 5 });
      expect(b1.gmailMode).toBe("history");
      expect(b1.historyDrainOnly).toBe(true);
      expect(b1.items.map((m) => m.id)).toEqual(["r9b1_a"]);
      expect(b1.snapshotWatermarkMs).toBe(baseMs);
      expect(b1.snapshotSeenAtWatermark).toEqual(["r9b1_s0"]);
      expect(b1.recentDeliveredIds).toEqual(["r9b1_a"]);
      delivered.push(...b1.items.map((m) => m.id));
      const rawCur1 = advanceComposioCursor(
        startCur,
        gmailAcct.id,
        "INBOX",
        { id: "r9b1_a", timestampMs: baseMs + 10_000 },
        planComposioContinuation(startCur, b1).metaFor({
          hasPendingFailures: false,
          hasPendingCarry: false,
          isFinalStep: true,
          pendingIds: [],
        }),
      );
      const cur1 = parseComposioCursor(rawCur1 as unknown as Record<string, unknown>, gmailAcct.id, "INBOX");
      if (!cur1) throw new Error("cursor missing after historyDrainOnly");
      expect(cur1).toMatchObject({
        historyId: null,
        watermarkMs: baseMs + 10_000,
        snapshotWatermarkMs: baseMs,
        snapshotSeenAtWatermark: ["r9b1_s0"],
        recentDeliveredIds: ["r9b1_a"],
      });
      expect(cur1.historyDrainOnly).toBeUndefined();

      // Poll 2: fallback queries from frozen T, skips s0 (seenAtWatermark) and A (recentDeliveredIds), delivers B (T + 5s).
      const b2 = await pollComposioFolder(deps, gmailAcct, "INBOX", cur1, { maxItems: 5 });
      expect(profileCalls).toBe(1);
      expect(b2.gmailMode).toBe("list");
      expect(listQueries).toEqual([`after:${Math.floor(baseMs / 1000) - 1}`]);
      expect(b2.items.map((m) => m.id)).toEqual(["r9b1_b"]);
      expect(b2.historyId).toBe("200");
      expect(b2.snapshotWatermarkMs).toBeNull();
      expect(b2.snapshotSeenAtWatermark).toEqual([]);
      expect(b2.recentDeliveredIds).toEqual(["r9b1_a", "r9b1_b"]);
      delivered.push(...b2.items.map((m) => m.id));
      expect(delivered).toEqual(["r9b1_a", "r9b1_b"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "R9 SF1: historyDrainOnly tracks delivered IDs into fallback so A is never duplicated on metadata or readMessage 503",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 5, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r9sf1-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      let msgs = [
        {
          id: "r9s_a",
          threadId: "th_r9s_a",
          ts: baseMs + 10_000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: "R9S A",
            text: "Body A",
            messageId: "<r9s_a@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
        {
          id: "r9s_b",
          threadId: "th_r9s_b",
          ts: baseMs + 5_000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: "R9S B",
            text: "Body B",
            messageId: "<r9s_b@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
      ];
      let failBMetaOnce = true;
      let failBFullOnce = false;
      let historyCalls = 0;
      let listCalls = 0;
      let profileCalls = 0;
      const fullReads: string[] = [];
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "200" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            return Response.json({
              status: 200,
              data: { messages: msgs.map((m) => ({ id: m.id })) },
            });
          }
          if (url.pathname.endsWith("/history")) {
            historyCalls++;
            if (url.searchParams.get("pageToken") === "p2") {
              return Response.json({ status: 404, data: { error: { code: 404 } } });
            }
            return Response.json({
              status: 200,
              data: {
                historyId: "105",
                history: [{ messagesAdded: msgs.map((m) => ({ message: { id: m.id } })) }],
                nextPageToken: "p2",
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = msgs.find((row) => row.id === id);
          if (!m) return Response.json({ status: 404, data: {} });
          if (url.searchParams.get("format") === "metadata") {
            if (id === "r9s_b" && failBMetaOnce) {
              failBMetaOnce = false;
              return Response.json({ status: 503, data: { error: { code: 503 } } });
            }
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "105",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: m.id },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          if (id === "r9s_b" && failBFullOnce) {
            failBFullOnce = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          fullReads.push(id);
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R9SF1Desk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const resetBridge = () =>
        server.deps.db
          .update(schema.externalBridges)
          .set({
            mailCursorJson: {
              accountId: gmailAcct.id,
              folder: "INBOX",
              uidValidity: null,
              lastUid: baseMs,
              watermarkMs: baseMs,
              seenAtWatermark: [] as string[],
              historyId: "100",
            },
          })
          .where(eq(schema.externalBridges.id, bridgeId));
      const readCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };
      const deliveredIds = async () => {
        const rows = await server.deps.db
          .select()
          .from(schema.externalMessages)
          .where(eq(schema.externalMessages.bridgeId, bridgeId));
        return rows.map((m) => m.externalMessageId);
      };

      // Sub-case 1: A (T + 10s), B (T + 5s); metadata of B fails 503 once while A succeeds.
      await resetBridge();
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(2);
      expect(listCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: null,
        historyDrainOnly: true,
        snapshotWatermarkMs: baseMs,
        pendingIds: ["r9s_b"],
        recentDeliveredIds: ["r9s_a"],
      });
      // Poll 2: B recovers, advancing watermark to T + 5s while preserving snapshot T and recentDeliveredIds [A, B].
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(listCalls).toBe(0);
      const afterMetaDrain = await readCur();
      expect(afterMetaDrain).toMatchObject({
        historyId: null,
        watermarkMs: baseMs + 5_000,
        snapshotWatermarkMs: baseMs,
        recentDeliveredIds: ["r9s_a", "r9s_b"],
      });
      expect(afterMetaDrain?.historyDrainOnly).toBeUndefined();
      // Poll 3: fallback returns [A, B]; both are excluded -> exact [A, B] delivered, zero duplicates or re-reads.
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      const afterMetaFallback = await readCur();
      expect(afterMetaFallback).toMatchObject({
        historyId: "200",
        recentDeliveredIds: ["r9s_a", "r9s_b"],
      });
      expect(afterMetaFallback?.snapshotWatermarkMs).toBeUndefined();
      expect(fullReads).toEqual(["r9s_a", "r9s_b"]);
      expect((await deliveredIds()).sort()).toEqual(
        ["r9s_a", "r9s_b"].map((id) => `email:${gmailAcct.id}:-:${id}`),
      );

      // Sub-case 2: A (T + 5s) delivers while readMessage(B) (T + 10s) fails 503 once -> B must NOT enter recentDeliveredIds early.
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      msgs = [
        { ...msgs[0]!, ts: baseMs + 5_000 },
        { ...msgs[1]!, ts: baseMs + 10_000 },
      ];
      await resetBridge();
      failBMetaOnce = false;
      failBFullOnce = true;
      historyCalls = 0;
      listCalls = 0;
      profileCalls = 0;
      fullReads.length = 0;
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(await readCur()).toMatchObject({
        historyId: null,
        historyDrainOnly: true,
        snapshotWatermarkMs: baseMs,
        pendingIds: ["r9s_b"],
        recentDeliveredIds: ["r9s_a"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(listCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: null,
        snapshotWatermarkMs: baseMs,
        recentDeliveredIds: ["r9s_a", "r9s_b"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      const afterFullFallback = await readCur();
      expect(afterFullFallback).toMatchObject({
        historyId: "200",
        recentDeliveredIds: ["r9s_a", "r9s_b"],
      });
      expect(afterFullFallback?.snapshotWatermarkMs).toBeUndefined();
      expect(fullReads).toEqual(["r9s_a", "r9s_b"]);
      expect((await deliveredIds()).sort()).toEqual(
        ["r9s_a", "r9s_b"].map((id) => `email:${gmailAcct.id}:-:${id}`),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "R10 SF1: multi-page history.list preserves recentDeliveredIds and snapshotWatermarkMs across 404 fallback",
    async () => {
      configureDeskLimitsForTest({ mailMaxPerPoll: 2, mailPollMs: 60_000 });
      const t = await team();
      const baseMs = Date.parse("2026-11-15T10:00:00Z");
      const gmailAddr = `r10sf1-${++n}@gmail.com`;
      const gmailAcct = await accountOf(t.workspaceId, t.admin.user.id, gmailAddr, "gmail");
      const msgs = [
        {
          id: "r10_a",
          threadId: "th_r10_a",
          ts: baseMs + 5_000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: "R10 A",
            text: "Body A",
            messageId: "<r10_a@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
        {
          id: "r10_b",
          threadId: "th_r10_b",
          ts: baseMs + 10_000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: "R10 B",
            text: "Body B",
            messageId: "<r10_b@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
        {
          id: "r10_c",
          threadId: "th_r10_c",
          ts: baseMs + 7_000,
          raw: rawFrom({
            from: "Joao <joao@client.test>",
            to: gmailAddr,
            subject: "R10 C",
            text: "Body C",
            messageId: "<r10_c@client.test>",
            auth: "mx.google.com; dmarc=pass header.from=client.test; dkim=pass header.d=client.test",
          }),
        },
      ];
      let failBFullOnce = true;
      let historyCalls = 0;
      let listCalls = 0;
      let profileCalls = 0;
      const listQueries: string[] = [];
      const fullReads: string[] = [];
      const fetchFn = Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const callBody = JSON.parse(String(init?.body ?? "{}")) as { endpoint?: string };
          const url = new URL(callBody.endpoint ?? "");
          if (url.pathname.endsWith("/profile")) {
            profileCalls++;
            return Response.json({ status: 200, data: { emailAddress: gmailAddr, historyId: "200" } });
          }
          if (url.pathname.endsWith("/messages")) {
            listCalls++;
            listQueries.push(url.searchParams.get("q") ?? "");
            return Response.json({
              status: 200,
              data: { messages: msgs.map((m) => ({ id: m.id })) },
            });
          }
          if (url.pathname.endsWith("/history")) {
            historyCalls++;
            if (url.searchParams.get("pageToken") === "p2") {
              return Response.json({ status: 404, data: { error: { code: 404 } } });
            }
            return Response.json({
              status: 200,
              data: {
                historyId: "105",
                history: [{ messagesAdded: [{ message: { id: "r10_a" } }, { message: { id: "r10_b" } }] }],
                nextPageToken: "p2",
              },
            });
          }
          const id = url.pathname.split("/").at(-1) ?? "";
          const m = msgs.find((row) => row.id === id);
          if (!m) return Response.json({ status: 404, data: {} });
          if (url.searchParams.get("format") === "metadata") {
            return Response.json({
              status: 200,
              data: {
                id: m.id,
                labelIds: ["INBOX"],
                historyId: "105",
                internalDate: String(m.ts),
                payload: {
                  headers: [
                    { name: "From", value: "joao@client.test" },
                    { name: "Subject", value: m.id },
                    { name: "Date", value: new Date(m.ts).toUTCString() },
                  ],
                },
              },
            });
          }
          if (id === "r10_b" && failBFullOnce) {
            failBFullOnce = false;
            return Response.json({ status: 503, data: { error: { code: 503 } } });
          }
          fullReads.push(id);
          return Response.json({
            status: 200,
            data: {
              id: m.id,
              threadId: m.threadId,
              labelIds: ["INBOX"],
              internalDate: String(m.ts),
              raw: Buffer.from(m.raw).toString("base64url"),
            },
          });
        },
        { preconnect: () => {} },
      ) as typeof fetch;
      const deps = { ...server.deps, fetchExternal: fetchFn } as AppDeps;
      const deskSector = await seedDeskSector(server, t.workspaceId);
      const bridgeRes = await call(t.admin, "POST", `${ws(t.workspaceId)}/desk/bridges`, {
        platform: "email",
        provider: "email_imap",
        label: "R10SF1Desk",
        mailConnectionId: gmailAcct.id,
        sectorId: deskSector,
        autoReplyEnabled: false,
        allowlist: ["joao@client.test"],
        deskConfig: { debounceMs: 0 },
      });
      const bridgeId: string = bridgeRes.body.bridge.id;
      const resetBridge = () =>
        server.deps.db
          .update(schema.externalBridges)
          .set({
            mailCursorJson: {
              accountId: gmailAcct.id,
              folder: "INBOX",
              uidValidity: null,
              lastUid: baseMs,
              watermarkMs: baseMs,
              seenAtWatermark: [] as string[],
              historyId: "100",
            },
          })
          .where(eq(schema.externalBridges.id, bridgeId));
      const readCur = async () => {
        const [b] = await server.deps.db
          .select()
          .from(schema.externalBridges)
          .where(eq(schema.externalBridges.id, bridgeId));
        return b?.mailCursorJson as Record<string, unknown> | null;
      };
      const deliveredIds = async () => {
        const rows = await server.deps.db
          .select()
          .from(schema.externalMessages)
          .where(eq(schema.externalMessages.bridgeId, bridgeId));
        return rows.map((m) => m.externalMessageId);
      };

      // (a) Transient failure: p1 returns [A, B] + p2; A delivers, readMessage(B) 503;
      // Poll 2 p2 returns 404 and B recovers; Poll 3 fallback returns [A, B, C] -> only C delivers.
      await resetBridge();
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(1);
      expect(listCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: "100",
        historyStartId: "100",
        historyPageToken: "p2",
        snapshotWatermarkMs: baseMs,
        pendingIds: ["r10_b"],
        recentDeliveredIds: ["r10_a"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(historyCalls).toBe(2);
      expect(listCalls).toBe(0);
      const afterDrainA = await readCur();
      expect(afterDrainA).toMatchObject({
        historyId: null,
        snapshotWatermarkMs: baseMs,
        recentDeliveredIds: ["r10_a", "r10_b"],
      });
      expect(afterDrainA?.historyDrainOnly).toBeUndefined();
      // Poll 3 enters fallback [A, B, C]: skips A and B, overflows C (maxItems = 2); Poll 4 delivers C.
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(listQueries).toEqual([`after:${Math.floor(baseMs / 1000) - 1}`]);
      expect(await readCur()).toMatchObject({
        historyId: null,
        listPendingTargetId: "200",
        snapshotWatermarkMs: baseMs,
        pendingIds: ["r10_c"],
        recentDeliveredIds: ["r10_a", "r10_b"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(listCalls).toBe(1);
      const afterFallbackA = await readCur();
      expect(afterFallbackA).toMatchObject({
        historyId: "200",
        recentDeliveredIds: ["r10_a", "r10_b", "r10_c"],
      });
      expect(afterFallbackA?.snapshotWatermarkMs).toBeUndefined();
      expect(fullReads).toEqual(["r10_a", "r10_b", "r10_c"]);
      expect((await deliveredIds()).sort()).toEqual(
        ["r10_a", "r10_b", "r10_c"].map((id) => `email:${gmailAcct.id}:-:${id}`),
      );

      // (b) No transient failure: p1 returns [A, B] + p2, both deliver on Poll 1;
      // Poll 2 p2 returns 404 and fallback returns [A, B, C] -> only C delivers (never [A, B, A, B]).
      await server.deps.db
        .delete(schema.externalMessages)
        .where(eq(schema.externalMessages.bridgeId, bridgeId));
      await resetBridge();
      failBFullOnce = false;
      historyCalls = 0;
      listCalls = 0;
      profileCalls = 0;
      listQueries.length = 0;
      fullReads.length = 0;
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(2);
      expect(historyCalls).toBe(1);
      expect(listCalls).toBe(0);
      expect(await readCur()).toMatchObject({
        historyId: "100",
        historyStartId: "100",
        historyPageToken: "p2",
        snapshotWatermarkMs: baseMs,
        recentDeliveredIds: ["r10_a", "r10_b"],
      });
      // Poll 2: p2 returns 404 with ids=[], preserves [A, B] and snapshot T into fallback [A, B, C].
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(0);
      expect(historyCalls).toBe(2);
      expect(profileCalls).toBe(1);
      expect(listCalls).toBe(1);
      expect(listQueries).toEqual([`after:${Math.floor(baseMs / 1000) - 1}`]);
      expect(await readCur()).toMatchObject({
        historyId: null,
        listPendingTargetId: "200",
        snapshotWatermarkMs: baseMs,
        pendingIds: ["r10_c"],
        recentDeliveredIds: ["r10_a", "r10_b"],
      });
      expect(await pollDeskEmailBridges(deps, { force: true })).toBe(1);
      expect(listCalls).toBe(1);
      const afterFallbackB = await readCur();
      expect(afterFallbackB).toMatchObject({
        historyId: "200",
        recentDeliveredIds: ["r10_a", "r10_b", "r10_c"],
      });
      expect(afterFallbackB?.snapshotWatermarkMs).toBeUndefined();
      expect(fullReads).toEqual(["r10_a", "r10_b", "r10_c"]);
      expect((await deliveredIds()).sort()).toEqual(
        ["r10_a", "r10_b", "r10_c"].map((id) => `email:${gmailAcct.id}:-:${id}`),
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "B3 (#65): enabling senderAllowlist before fireRoutine revalidation blocks unsigned Composio message",
    async () => {
      const t = await team();
      const address = `b3-${++n}@gmail.com`;
      const account = await accountOf(t.workspaceId, t.admin.user.id, address);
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
        name: "B3 Auth Watch",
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
      await setAgentMailbox(server.deps, t.workspaceId, t.agent.id, account, {
        level: "read",
        policy: { folders: ["INBOX"], senderAllowlist: [] },
      });
      const [row] = await server.deps.db
        .select()
        .from(schema.routines)
        .where(eq(schema.routines.id, routineId));
      if (!row) throw new Error("routine missing");
      gmail.messages = [
        {
          id: "m_unsigned_b3",
          threadId: "t_unsigned_b3",
          labelIds: ["INBOX"],
          raw: rawFrom({
            from: "buyer@partner.test",
            to: address,
            subject: "Unsigned",
            text: "No auth header",
            messageId: "<b3@partner.test>",
          }),
        },
      ];
      // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle query builder for deterministic tx interleaving test
      const wrapDb = (db: any, inTx: boolean): any =>
        new Proxy(db, {
          get(target, prop) {
            if (prop === "transaction") {
              return (fn: (tx: unknown) => Promise<unknown>) =>
                target.transaction((tx: unknown) => fn(wrapDb(tx, true)));
            }
            if (prop !== "select") return Reflect.get(target, prop, target);
            // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle select builder
            return (fields: any) => {
              const query = target.select(fields);
              return {
                // biome-ignore lint/suspicious/noExplicitAny: wraps drizzle from builder
                from(table: any) {
                  const q = query.from(table);
                  if (table !== schema.agentMailboxes) return q;
                  return {
                    // biome-ignore lint/suspicious/noExplicitAny: wraps innerJoin builder
                    innerJoin: (...j: any[]) => ({
                      // biome-ignore lint/suspicious/noExplicitAny: wraps where execution
                      where: async (...w: any[]) =>
                        (await q.innerJoin(...j).where(...w)).map(
                          (r: { box: { policy: Record<string, unknown> } }) => ({
                            ...r,
                            isPrimary: false,
                            box: inTx
                              ? {
                                  ...r.box,
                                  policy: { ...r.box.policy, senderAllowlist: ["buyer@partner.test"] },
                                }
                              : r.box,
                          }),
                        ),
                    }),
                  };
                },
              };
            };
          },
        });
      const testDeps = { ...server.deps, db: wrapDb(server.deps.db, false) } as AppDeps;
      await pollComposio(testDeps, row, t.agent.id, account, trigger, {
        folders: ["INBOX"],
        senderAllowlist: [],
        lookbackDays: null,
        recipientAllowlist: [],
        sendsPerDay: 5,
        autoSend: false,
        senderAddress: null,
      });
      await settle(server);
      expect(
        await server.deps.db
          .select()
          .from(schema.routineExecutions)
          .where(eq(schema.routineExecutions.routineId, routineId)),
      ).toHaveLength(0);
    },
    SERVER_TEST_MS,
  );
});
