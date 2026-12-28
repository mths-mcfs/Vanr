import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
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
beforeEach(async () => {
  mail = await startFakeMail();
});
afterEach(async () => {
  mail.stop();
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

describe("routine by email without loss", () => {
  test(
    "enabling senderAllowlist before fireRoutine revalidation blocks unsigned IMAP message (#65)",
    async () => {
      const { workspaceId, ana, lia, connect, debateTarget } = await team();
      const account = await connect();
      await server.deps.db
        .update(schema.mailConnections)
        .set({ preset: "gmail" })
        .where(eq(schema.mailConnections.id, account.id));
      await setAgentMailbox(server.deps, workspaceId, lia.id, account, {
        level: "read",
        policy: { folders: ["INBOX"], senderAllowlist: [] },
      });
      const routineId = newId("rtn");
      await server.deps.db.insert(schema.routines).values({
        id: routineId,
        workspaceId,
        name: "IMAP B3 Watch",
        prompt: "Summarize the order",
        agentId: lia.id,
        target: debateTarget,
        trigger: { kind: "email", accountId: account.id, folder: "INBOX" },
        extraTriggers: [],
        active: true,
        policy: {},
        version: 1,
        createdBy: ana.user.id,
      });
      const routine = { id: routineId };
      mail.deliver("INBOX", incoming("baseline@acme.test", "Baseline", "Before allowlist"));
      let flipAllowlist = false;
      let sawTxCheck = false;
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
                            box:
                              inTx && flipAllowlist
                                ? (() => {
                                    sawTxCheck = true;
                                    return {
                                      ...r.box,
                                      policy: { ...r.box.policy, senderAllowlist: ["boss@acme.test"] },
                                    };
                                  })()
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
      const wrappedDeps = { ...server.deps, db: wrapDb(server.deps.db, false) };
      skewMs += 61_000;
      await pollEmailRoutines(wrappedDeps);
      await server.deps.runtime.settle();
      mail.deliver("INBOX", incoming("boss@acme.test", "Order 81", "No auth header"));
      flipAllowlist = true;
      skewMs += 61_000;
      await pollEmailRoutines(wrappedDeps);
      await server.deps.runtime.settle();
      expect(sawTxCheck).toBe(true);
      expect(await executions(routine.id)).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});
