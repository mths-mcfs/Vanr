// Threads with the workspace's Principal Agent (`/agents/principal/threads`): starting one posts its first message in the
// person's DM with the agent, the thread lists at once (before the agent wrote in it) and the agent answers inside it.
// The list holds only the person's own DM threads: one where the Principal Agent answered in a channel, or someone
// else's thread with it, never shows. A resend with the same clientId answers the same thread.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { channelInWorkspace } from "../src/channels";
import { ensureThread, postMessage } from "../src/messages";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, principalIn, seedWorkspace } from "./seed";

const { messages } = schema;

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@principal-threads.test`;

function threadsOf(who: Person, workspaceId: string) {
  const base = `/api/v1/workspaces/${workspaceId}/agents/principal/threads`;
  return {
    start: (text: string, clientId = `c${++n}`, more: Record<string, unknown> = {}) =>
      who.browser.json(base, "POST", { body: text, clientId, ...more }),
    list: async (): Promise<{ id: string; channelId: string; title: string }[]> => {
      const res = await who.browser.json(base, "GET");
      expect(res.status).toBe(200);
      return (await body(res)).threads;
    },
  };
}

describe("threads with the Principal Agent", () => {
  async function team() {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    const principal = await principalIn(server, workspaceId);
    return { ana, beto, workspaceId, general, principal };
  }

  test(
    "a new thread lists at once, the agent answers inside it, and a resend answers the same thread",
    async () => {
      const { ana, workspaceId, principal } = await team();
      const mine = threadsOf(ana, workspaceId);
      expect(await mine.list()).toEqual([]);

      const res = await mine.start("Which sectors are paused?", "first", { title: "Paused sectors" });
      expect(res.status).toBe(201);
      const thread = await body(res);
      expect(thread).toMatchObject({ title: "Paused sectors" });
      // Listed before the agent wrote anything in it.
      const listed = await mine.list();
      expect(listed.map((t) => t.id)).toEqual([thread.id]);
      const dm = await channelInWorkspace(server.deps.db, workspaceId, thread.channelId);
      expect(dm?.kind).toBe("dm");

      await server.deps.runtime.settle();
      const replies = await server.deps.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(and(eq(messages.authorKind, "agent"), eq(messages.authorId, principal.id)));
      expect(replies.length).toBeGreaterThan(0);
      for (const r of replies) expect(r.threadId).toBe(thread.id);

      // The same clientId: the same thread, nothing new posted.
      const again = await mine.start("Which sectors are paused?", "first");
      expect(again.status).toBe(200);
      expect((await body(again)).id).toBe(thread.id);
      expect((await mine.list()).map((t) => t.id)).toEqual([thread.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a channel thread the agent answered in and another person's thread with it never list",
    async () => {
      const { ana, beto, workspaceId, general, principal } = await team();
      // The Principal Agent answers inside a #general thread Ana is in.
      const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
      if (!channel) throw new Error("no #general");
      const { message: root } = await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "person", id: ana.user.id },
        body: "Team question",
        clientId: null,
      });
      const [rootRow] = await server.deps.db.select().from(messages).where(eq(messages.id, root.id));
      if (!rootRow) throw new Error("no root");
      await ensureThread(server.deps.db, {
        root: rootRow,
        by: { type: "person", id: ana.user.id },
        at: new Date(),
      });
      await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "agent", id: principal.id },
        body: "An answer in the channel",
        clientId: null,
        threadId: root.id,
      });
      // Beto starts his own thread with it.
      const betos = await threadsOf(beto, workspaceId).start("My own question");
      expect(betos.status).toBe(201);
      await server.deps.runtime.settle();

      expect(await threadsOf(ana, workspaceId).list()).toEqual([]);
      const anas = await body(await threadsOf(ana, workspaceId).start("Mine"));
      await server.deps.runtime.settle();
      expect((await threadsOf(ana, workspaceId).list()).map((t) => t.id)).toEqual([anas.id]);
      expect((await threadsOf(beto, workspaceId).list()).map((t) => t.id)).toEqual([(await body(betos)).id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an empty message is refused, and a workspace without a Principal Agent answers 404",
    async () => {
      const { ana, workspaceId, principal } = await team();
      const mine = threadsOf(ana, workspaceId);
      expect((await mine.start("   ")).status).toBe(400);
      await server.deps.db
        .update(schema.agents)
        .set({ isPrimary: false, archivedAt: new Date() })
        .where(eq(schema.agents.id, principal.id));
      expect((await mine.start("Hello")).status).toBe(404);
      expect(
        (await ana.browser.json(`/api/v1/workspaces/${workspaceId}/agents/principal/threads`, "GET")).status,
      ).toBe(404);
    },
    SERVER_TEST_MS,
  );
});
