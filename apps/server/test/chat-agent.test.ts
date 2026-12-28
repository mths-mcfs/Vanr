import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { channelInWorkspace } from "../src/channels";
import { postMessage } from "../src/messages";
import type { RunningServer } from "../src/server";
import { type ChatRuntime, chatRuntime } from "./chat-runtime";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { gate, wrapQuery } from "./lock-double";
import { addToChannel, call, seedAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";

let server: RunningServer;
let runtime: ChatRuntime;
beforeAll(async () => {
  runtime = chatRuntime();
  server = await startTestServer({
    env: { ALLOW_PRIVATE_NETWORKS: "true" },
    fetchExternal: fetch,
    runtime: (port) => runtime.port(port),
  });
}, SERVER_TEST_MS);
afterAll(() => server?.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@chat-agent.test`;

async function team() {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Team");
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(server, workspaceId, ana, `lia${n}`, [general]);
  return { workspaceId, w: ws(workspaceId), general, ana, beto, lia };
}

const post = (who: Person, w: string, channelId: string, body: string, clientId: string) =>
  call(who, "POST", `${w}/channels/${channelId}/messages`, { body, clientId });

describe("a conversation with an agent", () => {
  test(
    "a member of another workspace gets 404 on the conversation, as for an id that doesn't exist",
    async () => {
      const { w, general, ana, lia } = await team();
      const { body: root } = await post(ana, w, general, "a plan", "own-1");
      const outsider = await signedIn(server, "Zed", email("zed"));
      const other = await seedWorkspace(server, outsider, "Other");
      const ow = ws(other.workspaceId);
      const missingIds = (text: string) => text.replace(/(ch|msg|agt)_[a-z0-9]+/g, "$1_missing");
      const asMissing = async (path: string, method = "GET", payload?: unknown) => {
        const real = await call(outsider, method, path, payload);
        const missing = await call(
          outsider,
          method,
          missingIds(path),
          payload === undefined ? undefined : JSON.parse(missingIds(JSON.stringify(payload))),
        );
        expect([real.status, real.body?.error?.code]).toEqual([404, "not_found"]);
        expect([missing.status, missing.body]).toEqual([404, real.body]);
      };
      await asMissing(`${ow}/channels/${general}/messages`);
      await asMissing(`${ow}/channels/${general}/messages`, "POST", { body: "hi", clientId: "x-1" });
      await asMissing(`${ow}/channels/${general}/directory`);
      await asMissing(`${ow}/channels/${general}/members`);
      await asMissing(`${ow}/channels/${general}/pinned-messages`);
      await asMissing(`${ow}/channels/${general}/join`, "POST");
      await asMissing(`${ow}/channels/${general}/active-runs`);
      await asMissing(`${ow}/messages/${root.id}/reactions`);
      await asMissing(`${ow}/messages/${root.id}/reactions`, "POST", { reaction: "x" });
      await asMissing(`${ow}/threads/${root.id}/follow`, "PUT");
      await asMissing(`${ow}/dms`, "POST", { agentId: lia.id });
      const notMember = await call(outsider, "GET", `${w}/channels/${general}/messages`);
      expect(notMember.status).toBe(404);
      const rows = await server.deps.db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.channelId, general));
      expect(rows.map((r) => r.id)).toEqual([root.id]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a message of a channel the person doesn't read answers exactly like a missing one",
    async () => {
      const { workspaceId, w, general, ana, beto } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const { body: secret } = await post(ana, w, board, "board only", "secret-1");
      const same = async (method: string, path: (id: string) => string, payload?: unknown) => {
        const hidden = await call(beto, method, path(secret.id), payload);
        const missing = await call(beto, method, path("msg_missing"), payload);
        expect([hidden.status, hidden.body]).toEqual([missing.status, missing.body]);
        expect(hidden.status).toBe(404);
        return hidden.body.error.message as string;
      };
      expect(await same("GET", (id) => `${w}/messages/${id}/reactions`)).toBe("Message not found");
      await same("POST", (id) => `${w}/messages/${id}/reactions`, { reaction: "x" });
      await same("DELETE", (id) => `${w}/messages/${id}/reactions?reaction=x`);
      expect(await same("PUT", (id) => `${w}/threads/${id}/follow`)).toBe("Thread not found");
      await same("DELETE", (id) => `${w}/threads/${id}/follow`);
      await same("POST", (id) => `${w}/channels/${general}/pinned-messages/${id}`);
    },
    SERVER_TEST_MS,
  );

  test(
    "forced: a double submit while the first post is still routing waits for it, gives the same message and routes once",
    async () => {
      const { w, general, ana, lia } = await team();
      let entered!: () => void;
      let release!: () => void;
      const inRoute = new Promise<void>((r) => {
        entered = r;
      });
      const held = new Promise<void>((r) => {
        release = r;
      });
      runtime.before = async () => {
        runtime.before = undefined;
        entered();
        await held;
      };
      const routedBefore = runtime.routed.length;
      const first = post(ana, w, general, `@${lia.handle} once`, "dup-1");
      let second: Awaited<ReturnType<typeof post>>;
      try {
        await Promise.race([
          inRoute,
          first.then(() => {
            throw new Error("the first post ended without reaching the runtime");
          }),
        ]);
        const looked = gate();
        const real = server.deps.db;
        server.deps.db = new Proxy(real, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop !== "select") return typeof value === "function" ? value.bind(target) : value;
            return (...args: Parameters<typeof real.select>) =>
              wrapQuery(target.select(...args), async (q) => {
                if (q.toSQL().sql.includes('"client_id"')) looked.open();
              });
          },
        });
        const resend = post(ana, w, general, `@${lia.handle} once`, "dup-1");
        try {
          await looked.opened;
        } finally {
          server.deps.db = real;
        }
        release();
        second = await resend;
      } finally {
        runtime.before = undefined;
        release();
      }
      const done = await first;
      expect([done.status, second.status]).toEqual([201, 200]);
      expect(second.body.id).toBe(done.body.id);
      const burst = await Promise.all(
        Array.from({ length: 6 }, () => post(ana, w, general, `@${lia.handle} once`, "dup-1")),
      );
      expect(burst.map((r) => [r.status, r.body.id])).toEqual(burst.map(() => [200, done.body.id]));
      await settle(server);
      expect(runtime.routed.slice(routedBefore)).toEqual([done.body.id]);
      expect(await answeredBy(server, done.body.id)).toEqual([lia.id]);
    },
    SERVER_TEST_MS,
  );
});

describe("live runs show only where the person may see the run", () => {
  test(
    "a run of a private channel, of a delegation from one or of a debate still anonymous doesn't show",
    async () => {
      const { workspaceId, w, general, ana, beto, lia } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const debateId = newId("deb");
      await server.deps.db.insert(schema.debates).values({
        id: debateId,
        workspaceId,
        title: "Price",
        goal: "Pick the price",
        channelId: general,
        createdBy: { type: "person", id: ana.user.id },
      });
      const live = async (
        what: string,
        at: { channelId: string; sourceChannelId?: string; debateId?: string },
      ) => {
        const runId = newId("run");
        await server.deps.db.insert(schema.runs).values({
          id: runId,
          workspaceId,
          agentId: lia.id,
          channelId: at.channelId,
          sourceChannelId: at.sourceChannelId ?? null,
          debateId: at.debateId ?? null,
          status: "running",
          what,
          model: "claude-haiku-5-5",
        });
        runtime.live.push({
          workspaceId,
          runId,
          agentId: lia.id,
          channelId: at.channelId,
          threadId: null,
          status: "running",
          startedAt: new Date().toISOString(),
          lastPingAt: new Date().toISOString(),
          initiatedBy: ana.user.id,
          sourceMessageId: null,
          browser: false,
        });
        return runId;
      };
      const open = await live("open work", { channelId: general });
      const secret = await live("board work", { channelId: board });
      const delegated = await live("asked from the board", { channelId: general, sourceChannelId: board });
      const anonymous = await live("a debate turn", { channelId: general, debateId });
      try {
        const runsOf = async (who: Person, path: string) =>
          (await call(who, "GET", path)).body.runs.map((r: { runId: string }) => r.runId).sort();
        expect(await runsOf(beto, `${w}/active-runs`)).toEqual([open]);
        expect(await runsOf(beto, `${w}/channels/${general}/active-runs`)).toEqual([open]);
        expect(await runsOf(ana, `${w}/active-runs`)).toEqual([open, secret, delegated].sort());
        expect(await runsOf(ana, `${w}/channels/${general}/active-runs`)).toEqual([open, delegated].sort());
        expect(anonymous).toBeString();
      } finally {
        runtime.live.length = 0;
      }
    },
    SERVER_TEST_MS,
  );
});

async function answeredBy(on: RunningServer, messageId: string) {
  const rows = await on.deps.db
    .select({ agentId: schema.runs.agentId })
    .from(schema.runs)
    .where(eq(schema.runs.sourceMessageId, messageId));
  return rows.map((r) => r.agentId);
}

describe("who answers a post", () => {
  async function bareTeam() {
    const ana = await signedIn(server, "Ana", email("ana"));
    const { workspaceId, general } = await seedWorkspace(server, ana, "Bare");
    const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
    const people = await seedChannel(server, workspaceId, { name: "people", members: [ana, beto] });
    const lia = await seedAgent(server, workspaceId, ana, `lia${n}`, [general]);
    const w = ws(workspaceId);
    const send = (who: Person, channelId: string, body: string, extra: Record<string, unknown> = {}) =>
      call(who, "POST", `${w}/channels/${channelId}/messages`, { body, clientId: `c${++n}`, ...extra });
    const answered = async (
      who: Person,
      channelId: string,
      body: string,
      extra: Record<string, unknown> = {},
    ) => {
      const res = await send(who, channelId, body, extra);
      expect(res.status).toBe(201);
      await settle(server);
      return { id: res.body.id as string, by: await answeredBy(server, res.body.id) };
    };
    return { workspaceId, w, general, people, ana, beto, lia, send, answered };
  }
  const notices: { target: string; messageId: unknown; reason: unknown }[] = [];
  beforeAll(() => {
    server.deps.hub.onPublish((target, event) => {
      if (event.type === "run.agent_unavailable")
        notices.push({ target, messageId: event.messageId, reason: event.reason });
    });
  });
  const noticeOf = (messageId: string) => notices.filter((x) => x.messageId === messageId);

  test(
    "a mention, auto answer, a DM or a thread the agent spoke in reach it; a mention it can't take tells the author why",
    async () => {
      const { workspaceId, w, general, people, ana, beto, lia, answered } = await bareTeam();
      expect((await answered(ana, general, "Quick update for the team")).by).toEqual([]);
      expect((await answered(ana, general, `@${lia.handle} are you there?`)).by).toEqual([lia.id]);
      const outside = await answered(ana, people, `@${lia.handle} see this`);
      expect(outside.by).toEqual([]);
      expect(noticeOf(outside.id)).toEqual([
        { target: `user:${workspaceId}:${ana.user.id}`, messageId: outside.id, reason: "not_in_channel" },
      ]);
      await server.deps.db
        .update(schema.agents)
        .set({ visibilityMode: "owner" })
        .where(eq(schema.agents.id, lia.id));
      const blocked = await answered(beto, general, `@${lia.handle} take a look`);
      expect(blocked.by).toEqual([]);
      expect(noticeOf(blocked.id).map((x) => [x.target, x.reason])).toEqual([
        [`user:${workspaceId}:${beto.user.id}`, "audience"],
      ]);
      await server.deps.db
        .update(schema.agents)
        .set({ visibilityMode: "everyone" })
        .where(eq(schema.agents.id, lia.id));

      const spoke = (await answered(ana, general, "Plan for Monday")).id;
      const quiet = (await answered(ana, general, "Plan for Tuesday")).id;
      const channel = await channelInWorkspace(server.deps.db, workspaceId, general);
      if (!channel) throw new Error("no channel");
      await postMessage(server.deps, {
        workspaceId,
        channel,
        author: { type: "agent", id: lia.id },
        body: "On it",
        clientId: null,
        threadId: spoke,
      });
      expect((await answered(beto, general, "and the budget?", { threadId: spoke })).by).toEqual([lia.id]);
      expect((await answered(beto, general, "and the room?", { threadId: quiet })).by).toEqual([]);

      await server.deps.db
        .update(schema.channelMemberships)
        .set({ replyMode: "auto" })
        .where(eq(schema.channelMemberships.memberId, lia.id));
      const anyone = await answered(ana, general, "Anyone?");
      expect(anyone.by).toEqual([lia.id]);
      const [run] = await server.deps.db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.sourceMessageId, anyone.id));
      const [joined] = await server.deps.db
        .select({ meta: schema.messages.meta })
        .from(schema.messages)
        .where(and(eq(schema.messages.runId, run?.id ?? ""), eq(schema.messages.authorId, lia.id)));
      expect(joined?.meta.joined).toBe(true);

      const dm = (await call(ana, "POST", `${w}/dms`, { agentId: lia.id })).body.channelId as string;
      expect((await answered(ana, dm, "hello")).by).toEqual([lia.id]);

      await server.deps.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, lia.id));
      expect((await answered(ana, general, `@${lia.handle} still there?`)).by).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a resend of an accepted post answers it and doesn't route again; a bad attachment doesn't make anyone a member",
    async () => {
      const { workspaceId, w, ana, beto, lia, send } = await bareTeam();
      const open = await seedChannel(server, workspaceId, { name: "open", members: [ana] });
      const accepted = await call(beto, "POST", `${w}/channels/${open}/messages`, {
        body: "hi all",
        clientId: "r-1",
      });
      expect(accepted.status).toBe(201);
      await addToChannel(server, open, { type: "agent", id: lia.id });
      await server.deps.db
        .update(schema.channelMemberships)
        .set({ replyMode: "auto" })
        .where(eq(schema.channelMemberships.memberId, lia.id));
      const again = await call(beto, "POST", `${w}/channels/${open}/messages`, {
        body: "hi all",
        clientId: "r-1",
      });
      expect([again.status, again.body.id]).toEqual([200, accepted.body.id]);
      await settle(server);
      expect(await answeredBy(server, accepted.body.id)).toEqual([]);
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(eq(schema.channelMemberships.memberId, beto.user.id));
      await server.deps.db
        .update(schema.messages)
        .set({ effectsPending: true })
        .where(eq(schema.messages.id, accepted.body.id));
      const resent = await call(beto, "POST", `${w}/channels/${open}/messages`, {
        body: "hi all",
        clientId: "r-1",
      });
      expect(resent.status).toBe(200);
      const joined = (await call(ana, "GET", `${w}/channels/${open}/members`)).body.members;
      expect(joined.map((m: { id: string }) => m.id)).toContain(beto.user.id);
      await settle(server);
      expect(await answeredBy(server, accepted.body.id)).toEqual([lia.id]);

      const other = await seedChannel(server, workspaceId, { name: "other", members: [ana] });
      const caio = await memberOf(server, workspaceId, "Caio", email("caio"));
      const bad = await send(caio, other, "with a file", { attachments: ["file_missing"] });
      expect(bad.status).toBe(404);
      const { members } = (await call(ana, "GET", `${w}/channels/${other}/members`)).body;
      expect(members.map((m: { id: string }) => m.id)).toEqual([ana.user.id]);
      const page = await ana.browser.fetch(`${w}/channels/${other}/messages`);
      expect(page.headers.get("cache-control")).toBe("private, no-store");
    },
    SERVER_TEST_MS,
  );

  test(
    "a post in a public channel makes the person a member and the agent they mention answers it",
    async () => {
      const { workspaceId, w, ana, beto, lia } = await bareTeam();
      const open = await seedChannel(server, workspaceId, { name: "open", members: [ana] });
      await addToChannel(server, open, { type: "agent", id: lia.id });
      const res = await call(beto, "POST", `${w}/channels/${open}/messages`, {
        body: `@${lia.handle} hi`,
        clientId: "j-1",
      });
      expect(res.status).toBe(201);
      await settle(server);
      expect(await answeredBy(server, res.body.id)).toEqual([lia.id]);
      const { members } = (await call(ana, "GET", `${w}/channels/${open}/members`)).body;
      expect(members.map((m: { id: string }) => m.id)).toContain(beto.user.id);
    },
    SERVER_TEST_MS,
  );
});
