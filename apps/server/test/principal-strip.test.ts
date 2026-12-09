// The Principal Agent never acts through a connector, a mailbox, an account of its own, a runner, the cloud or an
// external database. Whatever is stored for it, it gets none of them: not on the tool list (`toolsFor`), not on a
// queued connector continuation (`toolAccess`) and not on the readers outside the tools (`mailboxesOf`, `grantsOf`,
// `agentConnections`). What is stored stays, unused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { eq } from "drizzle-orm";
import type { AgentRow } from "../src/agents";
import { channelInWorkspace } from "../src/channels";
import { agentConnections, grantsOf, replaceGrants } from "../src/integrations/access";
import { mailboxesOf } from "../src/integrations/mail";
import { toolAccess, toolsFor } from "../src/integrations/tools";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { seedWorkspace } from "./seed";
import { seedAgent } from "./tool-run";

const { agentMailboxes, connections, mailConnections } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@principal-strip.test`;

describe("the Principal Agent's credential strip", () => {
  test(
    "the Principal Agent stored with a mailbox, an own account and connector scopes gets none of them",
    async () => {
      const { db } = server.deps;
      const ana = await signedIn(server, "Ana", email("ana"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
      const channel = await channelInWorkspace(db, workspaceId, general);
      if (!channel) throw new Error("no #general");
      const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general] });
      // A workspace account granted by scope, an account of Lia's own, and a mailbox.
      const shared = newId("conn");
      const own = newId("conn");
      await db.insert(connections).values([
        {
          id: shared,
          workspaceId,
          connector: "github",
          label: "Shared",
          authKind: "api_key",
          tools: [
            {
              name: "list_issues",
              description: "",
              label: "",
              access: "read",
              proposedAccess: "read",
              readOnlyHint: true,
              inputSchema: { type: "object" },
              confirmed: true,
            },
          ],
        },
        { id: own, workspaceId, connector: "linear", label: "Lia's", authKind: "api_key", agentId: lia.id },
      ]);
      await replaceGrants(db, workspaceId, lia.id, [
        { connectionId: "", scope: "*" },
        { connectionId: "", scope: "deny:search" },
        { connectionId: shared, scope: "connector:*" },
      ]);
      const account = newId("mail");
      await db.insert(mailConnections).values({
        id: account,
        workspaceId,
        provider: "other",
        via: "imap",
        address: `lia${n}@bakery.test`,
        label: "Inbox",
      });
      await db.insert(agentMailboxes).values({
        agentId: lia.id,
        accountId: account,
        workspaceId,
        level: "read_write",
        policy: {
          folders: [],
          senderAllowlist: [],
          lookbackDays: null,
          recipientAllowlist: [],
          sendsPerDay: 10,
          autoSend: false,
          senderAddress: null,
        },
      });

      const names = async (agent: AgentRow) =>
        (await toolsFor(server.deps, agent, { channel, threadId: null, cloud: true })).map((t) => t.name);
      expect(lia.isPrimary).toBe(true);
      const tools = await names(lia);
      expect(tools.filter((t) => t.startsWith("mail_"))).toEqual([]);
      expect(tools).toContain("list_sectors_status");
      expect(await mailboxesOf(db, lia.id)).toEqual([]);
      expect(await agentConnections(db, lia.id)).toEqual([]);
      const grants = await grantsOf(db, lia.id);
      expect(grants.every((g) => g.connectionId === "" && g.scope !== "*")).toBe(true);
      // The workspace's own tools stay, as do the scopes that name a tool.
      expect(grants.map((g) => g.scope)).toContain("wiki:write");
      expect(grants.map((g) => g.scope)).toContain("deny:search");
      const queued = {
        agentId: lia.id,
        channelId: channel.id,
        connectionId: shared,
        tool: "list_issues",
        access: "read" as const,
        asks: false,
      };
      expect(await toolAccess(server.deps, queued)).toEqual({ ok: false, why: "off" });
      // What was stored stays in the database, unused.
      expect(
        (await db.select().from(agentMailboxes).where(eq(agentMailboxes.agentId, lia.id))).map(
          (m) => m.accountId,
        ),
      ).toEqual([account]);
    },
    SERVER_TEST_MS,
  );
});
