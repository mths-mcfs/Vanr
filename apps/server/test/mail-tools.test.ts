// Email end to end: an IMAP/SMTP account on a real fake server (local TCP) and the account and mailbox routes. The
// agent's own mailbox tools left with the Principal Agent's mail (S8, #287): a sector's process sends mail now.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { createSealer } from "@vanr/engine/seal";
import { eq } from "drizzle-orm";
import type { AgentRow } from "../src/agents";
import { type ChannelRow, channelInWorkspace } from "../src/channels";
import type { AppDeps } from "../src/context";
import { mailToolsFor } from "../src/integrations/mail-tools";
import { postMessage } from "../src/messages";
import { deliverDue } from "../src/outbox";
import type { ApprovalOutcome, ApprovalRequest, ToolDef } from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { toolRun } from "./integration-run";
import { call, patchRules, putSetting, seedAgent, ws } from "./route-calls";
import { memberOf, seedChannel, seedWorkspace } from "./seed";

let mail: FakeMailServer;
let server: RunningServer;
beforeAll(async () => {
  mail = await startFakeMail();
  server = await startTestServer({ env: { ALLOW_PRIVATE_NETWORKS: "true" } });
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
  mail.stop();
}, SERVER_TEST_MS);

const { reversibleActions, agentChannelAccess } = schema;
let n = 0;
const email = (who: string) => `${who}${++n}@mail-tools.test`;

const clear = () => {
  for (const box of mail.folders.values()) box.messages.length = 0;
  mail.sent.length = 0;
};

/** The runtime with a silent wake-up (the test delivers with `deliverDue`). */
const withWakeAt = (): AppDeps => ({ ...server.deps, runtime: { ...server.deps.runtime, wakeAt: () => {} } });

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(server, workspaceId, ana, `lia${n}`, [general]);
  const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
  if (!channel) throw new Error("no channel");
  const url = (path: string) => `${ws(workspaceId)}${path}`;
  const connect = () =>
    call(ana, "POST", url("/mail/accounts/imap"), {
      preset: "other",
      address: mail.user,
      password: mail.password,
      imapHost: mail.host,
      imapPort: mail.imapPort,
      smtpHost: mail.host,
      smtpPort: mail.smtpPort,
    });
  /**
   * A run of Lia in `where` (#general by default). The receipt of a queued send goes on an agent message, as
   * runtime/tools records it; `decide` answers the approvals.
   */
  const runOf = async (
    opts: {
      decide?: (req: ApprovalRequest) => ApprovalOutcome["decision"] | Promise<ApprovalOutcome["decision"]>;
      deps?: AppDeps;
      where?: ChannelRow;
      agent?: AgentRow;
      /** Runs after the gate decided and before the tool runs (the gate's telemetry hook). */
      betweenPlanAndRun?: () => void;
    } = {},
  ) => {
    const where = opts.where ?? channel;
    const agent = opts.agent ?? lia;
    const { message: reply } = await postMessage(server.deps, {
      workspaceId,
      channel: where,
      author: { type: "agent", id: agent.id },
      body: "On it.",
      clientId: null,
    });
    const run = toolRun(opts.deps ?? withWakeAt(), agent, where, {
      decide: opts.decide,
      ...(opts.betweenPlanAndRun ? { recordDecision: async () => opts.betweenPlanAndRun?.() } : {}),
      async recordAction(action, tx) {
        await (tx ?? server.deps.db).insert(reversibleActions).values({
          id: newId("act"),
          workspaceId,
          agentId: agent.id,
          messageId: reply.id,
          requesterUserId: beto.user.id,
          kind: action.kind,
          target: action.target,
          params: action.params ?? {},
          revertibleUntil: action.revertibleUntil ?? new Date(Date.now() + 24 * 3600_000),
        });
      },
    });
    const tools = await mailToolsFor(run.ctx);
    return { ...run, tools, ask: (tool: string, input: unknown) => run.run(tools, tool, input) };
  };
  return { workspaceId, general, channel, ana, beto, lia, url, connect, runOf };
}

const names = (tools: readonly ToolDef<unknown>[]) => tools.map((t) => t.name);

async function channelRow(id: string): Promise<ChannelRow> {
  const [row] = await server.deps.db.select().from(schema.channels).where(eq(schema.channels.id, id));
  if (!row) throw new Error("no channel");
  return row;
}

describe("mail accounts", () => {
  test(
    "providers, connecting with a password check, folders, updating and disconnecting",
    async () => {
      const { ana, beto, url, connect } = await team();
      const providers = (await call(beto, "GET", url("/mail/providers"))).body;
      expect(providers.imap).toBe(true);
      expect(providers.composio).toEqual([]);
      expect(providers.presets.find((p: { id: string }) => p.id === "gmail")).toMatchObject({
        host: "imap.gmail.com",
        port: 993,
      });
      expect(
        (await call(ana, "POST", url("/mail/accounts/composio"), { provider: "gmail" })).body.error.code,
      ).toBe("mail.composio_unavailable");

      const bad = await call(ana, "POST", url("/mail/accounts/imap"), {
        preset: "other",
        address: mail.user,
        password: "wrong",
        imapHost: mail.host,
        imapPort: mail.imapPort,
        smtpHost: mail.host,
        smtpPort: mail.smtpPort,
      });
      expect(bad.body.error.code).toBe("mail.auth");
      expect(JSON.stringify(bad.body)).not.toContain(mail.password);
      expect(
        (
          await call(beto, "POST", url("/mail/accounts/imap"), {
            preset: "gmail",
            address: "a@b.co",
            password: "x",
          })
        ).status,
      ).toBe(403);

      const created = await connect();
      expect(created.status).toBe(201);
      const account = created.body.account;
      expect(account).toMatchObject({ address: mail.user, via: "imap", status: "active", agents: [] });
      expect(JSON.stringify(created.body)).not.toContain(mail.password);
      expect((await connect()).body.error.code).toBe("mail.exists");
      expect(
        (await call(beto, "GET", url("/mail/accounts"))).body.accounts.map(
          (a: { address: string }) => a.address,
        ),
      ).toEqual([mail.user]);

      const folders = (await call(beto, "GET", url(`/mail/accounts/${account.id}/folders`))).body.folders;
      expect(folders.map((f: { name: string; role: string }) => [f.name, f.role])).toEqual([
        ["INBOX", "inbox"],
        ["Sent", "sent"],
        ["Drafts", "drafts"],
        ["Trash", "trash"],
        ["Archive", "archive"],
      ]);

      const updated = await patchRules(ana, url(`/mail/accounts/${account.id}`), {
        label: "Support",
        disabledActions: ["delete"],
        confirmActions: ["organize"],
      });
      expect(updated.body.account).toMatchObject({
        label: "Support",
        disabledActions: ["delete"],
        confirmActions: ["organize"],
      });
      expect(
        (await call(ana, "PATCH", url(`/mail/accounts/${account.id}`), { password: "wrong" })).body.error
          .code,
      ).toBe("mail.auth");
      expect(
        (await call(ana, "PATCH", url(`/mail/accounts/${account.id}`), { password: mail.password })).body
          .account.status,
      ).toBe("active");

      expect((await call(ana, "DELETE", url(`/mail/accounts/${account.id}`))).status).toBe(204);
      expect((await call(ana, "GET", url("/mail/accounts"))).body.accounts).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "another workspace's account and agent are 404 on every mail route",
    async () => {
      const one = await team();
      const two = await team();
      const account = (await one.connect()).body.account;
      const probes: [string, string, unknown?][] = [
        ["PATCH", `/mail/accounts/${account.id}`, { label: "Mine" }],
        ["DELETE", `/mail/accounts/${account.id}`],
        ["GET", `/mail/accounts/${account.id}/folders`],
        ["PUT", `/agents/${two.lia.id}/mail/${account.id}`, { level: "read" }],
        ["PUT", `/agents/${one.lia.id}/mail/${account.id}`, { level: "read" }],
        ["GET", `/agents/${one.lia.id}/mail`],
      ];
      for (const [method, path, payload] of probes) {
        const res = await call(two.ana, method, two.url(path), payload);
        expect([method, path, res.status]).toEqual([method, path, 404]);
      }
      expect((await call(one.ana, "GET", one.url("/mail/accounts"))).body.accounts).toHaveLength(1);
      await call(one.ana, "DELETE", one.url(`/mail/accounts/${account.id}`));
    },
    SERVER_TEST_MS,
  );
});

describe("whose mailbox and which channel", () => {
  test(
    "only the agent's own mailbox of its workspace; a channel rule turns it off, leaves it read-only or makes writes ask",
    async () => {
      clear();
      const t = await team();
      const account = (await t.connect()).body.account;
      await putSetting(t.ana, t.url(`/agents/${t.lia.id}/mail/${account.id}`), {
        level: "read_write",
        policy: { recipientAllowlist: ["@client.test"], autoSend: true, sendsPerDay: 5 },
      });
      // Another agent of the same workspace has no mailbox.
      const kai = await seedAgent(server, t.workspaceId, t.ana, `kai${n}`, [t.general]);
      expect((await t.runOf({ agent: kai })).tools).toEqual([]);
      // Another workspace's agent with a link written by hand to this account: nothing.
      const other = await team();
      await server.deps.db.insert(schema.agentMailboxes).values({
        agentId: other.lia.id,
        accountId: account.id,
        workspaceId: other.workspaceId,
        level: "read_write",
        policy: {
          folders: [],
          senderAllowlist: [],
          lookbackDays: null,
          recipientAllowlist: [],
          sendsPerDay: 5,
          autoSend: false,
          senderAddress: null,
        },
      });
      expect((await other.runOf()).tools).toEqual([]);

      const rule = async (level: "off" | "read" | "approval") => {
        await server.deps.db.delete(agentChannelAccess).where(eq(agentChannelAccess.agentId, t.lia.id));
        await server.deps.db.insert(agentChannelAccess).values({
          agentId: t.lia.id,
          workspaceId: t.workspaceId,
          channelId: t.general,
          connectionId: level === "off" ? "*" : account.id,
          level,
        });
      };
      await rule("off");
      expect((await t.runOf()).tools).toEqual([]);
      const elsewhere = await channelRow(
        await seedChannel(server, t.workspaceId, { name: `other${n}`, members: [t.ana] }),
      );
      expect(names((await t.runOf({ where: elsewhere })).tools)).toContain("mail_send");
      await rule("read");
      expect(names((await t.runOf()).tools)).toEqual(["mail_folders", "mail_search", "mail_read"]);
      await rule("approval");
      const asks = await t.runOf();
      const sent = await asks.ask("mail_send", {
        account: mail.user,
        to: ["joao@client.test"],
        subject: "A",
        text: "B",
      });
      expect(sent.isError).toBe(true);
      expect(asks.approvals.map((a) => [a.tool, a.gateReason])).toEqual([["mail_send", "policy"]]);
      await asks.ask("mail_draft", { account: mail.user, to: ["joao@client.test"], subject: "A", text: "B" });
      expect(asks.approvals.map((a) => a.tool)).toEqual(["mail_send", "mail_draft"]);
      expect(mail.folders.get("Drafts")?.messages ?? []).toEqual([]);
      await deliverDue(server.deps);
      expect(mail.sent).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
describe("Composio mailboxes", () => {
  test(
    "an active Composio account gives the agent the mail tools like an IMAP account",
    async () => {
      const t = await team();
      const address = `composio${n}@gmail.com`;
      const id = newId("mail");
      const now = new Date();
      const secret = createSealer(server.deps.config.authSecret, "mail").seal(
        JSON.stringify({ via: "composio", connectedAccountId: "ca_tools" }),
      );
      await server.deps.db.insert(schema.mailConnections).values({
        id,
        workspaceId: t.workspaceId,
        provider: "gmail",
        preset: null,
        via: "composio",
        address,
        label: "Composio Gmail",
        status: "active",
        secret,
        createdBy: t.ana.user.id,
        createdAt: now,
        updatedAt: now,
      });
      const saved = await putSetting(t.ana, t.url(`/agents/${t.lia.id}/mail/${id}`), {
        level: "read_write",
        policy: { recipientAllowlist: ["@partner.test"], sendsPerDay: 5 },
      });
      expect(saved.status).toBe(200);
      // The fixture's first agent becomes non-Principal when another exists; only then does it own a mailbox.
      await seedAgent(server, t.workspaceId, t.ana, `kai${n}`, []);
      const tools = names((await t.runOf()).tools);
      expect(tools).toEqual(
        expect.arrayContaining(["mail_folders", "mail_search", "mail_read", "mail_send", "mail_reply"]),
      );
    },
    SERVER_TEST_MS,
  );
});
