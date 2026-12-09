// Ported from the origin's email tests: the routine fired by email (integrations/mail-trigger), against a real
// IMAP server on a local port (fake-mail.ts). The check is the runtime's tick; the tests call `pollEmailRoutines`
// the way the tick does. An agent's routine reads no mailbox now that the Principal Agent has none (S8, #287); what
// stays is that an archived agent's routine opens nothing.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import type { WorkspaceMember } from "../src/context";
import { connectImap, setAgentMailbox } from "../src/integrations/mail";
import { pollEmailRoutines } from "../src/integrations/mail-trigger";
import { buildMail } from "../src/integrations/mime";
import type { RunningServer } from "../src/server";
import { type FakeMailServer, startFakeMail } from "./fake-mail";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { call, seedAgent, ws } from "./route-calls";
import { seedWorkspace } from "./seed";

let mail: FakeMailServer;
let server: RunningServer;
let skewMs = 0;
beforeAll(async () => {
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true" },
    now: () => new Date(Date.now() + skewMs),
  });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);
// Each test reads its own mailbox.
beforeEach(async () => {
  mail = await startFakeMail();
});
afterEach(async () => {
  mail.stop();
  // The routines of a test read a mailbox that is gone now: the next test's checks leave them out.
  await server.deps.db.update(schema.routines).set({ active: false });
});

let n = 0;
const email = (who: string) => `${who}${++n}@mail.test`;
let msgSeq = 0;

function incoming(from: string, subject: string, text: string) {
  return buildMail({
    from,
    to: [mail.user],
    subject,
    text,
    date: new Date(),
    messageId: `<m${++msgSeq}@client.test>`,
  });
}

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const lia = await seedAgent(server, workspaceId, ana, "lia", [general]);
  const me: WorkspaceMember = { workspaceId, userId: ana.user.id, role: "owner", handle: "ana" };
  // routes/integrations (slice S5) connects the account and gives the agent its mailbox; here, the same calls.
  const connect = () =>
    connectImap(server.deps, me, {
      preset: "other",
      address: mail.user,
      username: mail.user,
      password: mail.password,
      imapHost: mail.host,
      imapPort: mail.imapPort,
      smtpHost: mail.host,
      smtpPort: mail.smtpPort,
    });
  const debateTarget = { kind: "debate" as const, agentIds: [lia.id], roundLimit: 1 };
  return { workspaceId, general, ana, lia, connect, debateTarget };
}

/** One check, past the minute between checks, and the fires it queued. */
async function poll() {
  skewMs += 61_000;
  await pollEmailRoutines(server.deps);
  await server.deps.runtime.settle();
}

const executions = (routineId: string) =>
  server.deps.db
    .select()
    .from(schema.routineExecutions)
    .where(eq(schema.routineExecutions.routineId, routineId));

describe("routine by email", () => {
  test(
    "an agent archived after the check listed its routine doesn't get its mailbox opened",
    async () => {
      const { workspaceId, ana, lia, connect, debateTarget } = await team();
      const account = await connect();
      await setAgentMailbox(server.deps, workspaceId, lia.id, account, { level: "read" });
      const routine = (
        await call(ana, "POST", `${ws(workspaceId)}/routines`, {
          active: true,
          agentId: lia.id,
          prompt: "Summarize the order",
          target: debateTarget,
          trigger: { kind: "email" as const, accountId: account.id, folder: "INBOX" },
        })
      ).body;
      await poll();
      mail.deliver("INBOX", incoming("joao@client.test", "Order 80", "Four nuts"));
      skewMs += 61_000;
      // The check lists the routines first; the archive commits right after, before its mailbox is read.
      const check = pollEmailRoutines(server.deps);
      await server.deps.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, lia.id));
      await check;
      await server.deps.runtime.settle();
      expect(await executions(routine.id)).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an archived agent's routine reads its mailbox no more and records no fire",
    async () => {
      const { workspaceId, ana, lia, connect, debateTarget } = await team();
      const account = await connect();
      await setAgentMailbox(server.deps, workspaceId, lia.id, account, { level: "read" });
      const routine = (
        await call(ana, "POST", `${ws(workspaceId)}/routines`, {
          active: true,
          agentId: lia.id,
          prompt: "Summarize the order",
          target: debateTarget,
          trigger: { kind: "email" as const, accountId: account.id, folder: "INBOX" },
        })
      ).body;
      await poll();
      await server.deps.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, lia.id));
      mail.deliver("INBOX", incoming("joao@client.test", "Order 79", "Three bolts"));
      await poll();
      expect(await executions(routine.id)).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

describe("routine by email without loss", () => {});
