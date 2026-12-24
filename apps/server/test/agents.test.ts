// The agent routes (routes/agents.ts): the registry (create, the @ shared with people, edit, who may change what,
// archive), the agent's channels, its harness and the models, the sealed credentials, importing instructions from
// GitHub, the advisor pair, the appearance checked against the contract's lists, and the access boundary: a member
// of another workspace finds no agent by id, and a run of a channel the person doesn't read stays hidden.
// The run scenarios of the origin's file (a mention runs the agent, stop, budget...) wait for the runtime (P16) and
// the chat routes; see the ledger.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type Agent,
  type AgentAppearance,
  type AgentChannel,
  type AgentDetail,
  type AgentInbox,
  OFFERED_AGENT_BODIES,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import { loadConfig } from "../src/config";
import { createProviderLookup, testModelCheck } from "../src/models";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { wrapQuery } from "./lock-double";
import { call, principalAgent, ws } from "./route-calls";
import { memberOf, type Person, seedChannel } from "./seed";

// A fake GitHub: only the URLs the tests use answer.
const GITHUB: Record<string, string> = {
  "https://raw.githubusercontent.com/acme/agents/HEAD/AGENTS.md": "# Rules\nAnswer briefly.",
};
let githubCalls = 0;
const fakeGithub: typeof fetch = Object.assign(
  async (input: string | URL | Request) => {
    githubCalls++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const text = GITHUB[url];
    return text === undefined ? new Response("nope", { status: 404 }) : new Response(text);
  },
  { preconnect: () => {} },
);

let server: RunningServer;
beforeAll(async () => {
  server = await startTestServer({ fetchExternal: fakeGithub });
}, SERVER_TEST_MS);
afterAll(() => server.stop(), SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@agents.test`;

/** The body of a call that must succeed with `status`. */
async function ok<T>(pending: ReturnType<typeof call>, status = 200): Promise<T> {
  const res = await pending;
  if (res.status !== status)
    throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/** A workspace with Ana (owner), Beto (member) and the agent Lia in #general. */
async function team(opts: { budget?: number } = {}) {
  const ana = await signedIn(server, "Ana", email("ana"));
  const created = await ok<{ workspace: { id: string }; defaultChannelId: string }>(
    call(ana, "POST", "/api/v1/workspaces", { name: "Workshop" }),
    201,
  );
  const workspaceId = created.workspace.id;
  const general = created.defaultChannelId;
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await principalAgent(ana, workspaceId, {
    name: "Lia",
    instructions: "Serves the workshop's customers. Answers briefly.",
    channelIds: [general],
    ...(opts.budget !== undefined ? { budgetPerMonthUsd: opts.budget } : {}),
  });
  return { workspaceId, general, ana, beto, lia };
}

/** The database for one request: `between` runs once, right before the request's first UPDATE of the agents table. */
function beforeAgentUpdate(db: Db, between: () => Promise<unknown>): Db {
  let armed = true;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "update") return typeof value === "function" ? value.bind(target) : value;
      return (table: unknown) => {
        const query = target.update(table as typeof schema.agents);
        if (!armed || table !== schema.agents) return query;
        armed = false;
        return wrapBefore(query, between);
      };
    },
  });
}

/** A query builder (and every builder it chains to) that runs `first` before it is sent. */
// biome-ignore lint/suspicious/noExplicitAny: wraps drizzle's builders, whatever their type
function wrapBefore(q: any, first: () => Promise<unknown>): any {
  return new Proxy(q, {
    get(target, prop) {
      if (prop === "then")
        return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) =>
          first().then(() => target.then(ok, fail), fail);
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args);
        return out && typeof out === "object" ? wrapBefore(out, first) : out;
      };
    },
  });
}

/**
 * The database for one save: the first transaction runs `between` right after its read of the agent's links (a
 * select over channel_memberships) resolves, before anything else. PGlite runs one transaction at a time, so the
 * other person's write goes through the same transaction, at the point it would have committed.
 */
function afterLinksRead(db: Db, between: (tx: Db) => Promise<unknown>): Db {
  let armed = true;
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target);
      return (fn: (tx: Db) => Promise<unknown>) =>
        target.transaction(async (tx) => {
          if (!armed) return fn(tx);
          armed = false;
          let fired = false;
          const proxied = new Proxy(tx, {
            get(t, p) {
              const value = Reflect.get(t, p, t);
              if (p !== "select") return typeof value === "function" ? value.bind(t) : value;
              return (...args: unknown[]) =>
                wrapQuery(value.apply(t, args), async (query: { toSQL(): { sql: string } }) => {
                  if (fired || !query.toSQL().sql.includes('"channel_memberships"')) return;
                  fired = true;
                  await between(tx as unknown as Db);
                });
            },
          });
          return fn(proxied as unknown as Db);
        });
    },
  });
}

const agentPath = (workspaceId: string, agentId: string) => `${ws(workspaceId)}/agents/${agentId}`;

describe("agent registry", () => {
  test(
    "no second agent, edit, permissions, and the Principal Agent isn't archived",
    async () => {
      const { workspaceId, general, ana, beto, lia } = await team();
      expect(lia).toMatchObject({
        name: "Lia",
        handle: "principal",
        role: "assistant",
        model: "claude-haiku-5-5",
        ownerUserId: ana.user.id,
        audience: { mode: "everyone", userIds: [] },
        reachable: true,
        busy: false,
        archivedAt: null,
      });
      // The workspace has its Principal Agent, so it takes no other; a bad body is still a 400 first.
      const create = (who: Person, body: Record<string, unknown>) =>
        call(who, "POST", `${ws(workspaceId)}/agents`, body);
      const second = await create(ana, { name: "X", handle: "xavier", role: "custom" });
      expect([second.status, second.body.error.code]).toEqual([409, "agent.singleton"]);
      expect((await create(ana, { name: "Z", handle: "a", role: "custom" })).status).toBe(400);
      expect((await create(ana, { name: "Z", handle: "zeca", role: "custom", model: "gpt-9" })).status).toBe(
        400,
      );
      expect((await create(beto, { name: "B", handle: "bia", role: "custom" })).status).toBe(403);

      const list = await ok<{ agents: Agent[] }>(call(beto, "GET", `${ws(workspaceId)}/agents`));
      expect(list.agents.map((a) => a.handle)).toEqual(["principal"]);
      // Spend and budget follow GET /usage: a member without view_usage gets nulls.
      expect(await ok<AgentDetail>(call(beto, "GET", agentPath(workspaceId, lia.id)))).toMatchObject({
        budgetPerMonthUsd: null,
        inheritedBudgetUsd: null,
        budgetInherited: true,
        channels: [{ id: general, replyMode: "mention", draftFirst: false }],
        monthRuns: null,
        costThisMonthUsd: null,
      });
      const detail = await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)));
      expect(detail).toMatchObject({
        budgetPerMonthUsd: 20,
        inheritedBudgetUsd: 20,
        budgetInherited: true,
        channels: [{ id: general, replyMode: "mention", draftFirst: false }],
        monthRuns: 0,
        costThisMonthUsd: 0,
      });

      const update = (who: Person, body: Record<string, unknown>) =>
        call(who, "PATCH", agentPath(workspaceId, lia.id), body);
      expect((await update(beto, { name: "Lia 2" })).status).toBe(403);
      const edited = await ok<Agent>(
        update(ana, {
          name: "Lia Souza",
          audience: { mode: "people", userIds: [beto.user.id] },
          budgetPerMonthUsd: 5,
          appearance: { color: "amber", eyes: "wide", adornment: "cap" },
        }),
      );
      expect(edited).toMatchObject({
        name: "Lia Souza",
        audience: { mode: "people", userIds: [beto.user.id] },
      });
      expect((await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)))).budgetInherited).toBe(
        false,
      );
      // Beto is in the audience; the conversation open to him shows in his `reachable`.
      expect(
        (await ok<{ agents: Agent[] }>(call(beto, "GET", `${ws(workspaceId)}/agents`))).agents[0]?.reachable,
      ).toBe(true);

      // An owner without the admin role: the appearance yes; the Principal Agent's audience, name, model and
      // budget no.
      await ok(update(ana, { ownerUserId: beto.user.id }));
      const look = { color: "teal", eyes: "sleepy", adornment: "none" };
      expect(await ok<Agent>(update(beto, { appearance: look }))).toMatchObject({ appearance: look });
      for (const patch of [
        { audience: { mode: "owner", userIds: [] } },
        { name: "Lia 3" },
        { budgetPerMonthUsd: 50 },
        { instructions: "x" },
      ]) {
        expect((await update(beto, patch)).status).toBe(403);
      }
      await ok(update(ana, { ownerUserId: ana.user.id, audience: { mode: "everyone", userIds: [] } }));

      expect((await call(beto, "DELETE", agentPath(workspaceId, lia.id))).status).toBe(403);
      const archive = await call(ana, "DELETE", agentPath(workspaceId, lia.id));
      expect([archive.status, archive.body.error.code]).toEqual([409, "agent.principal"]);
      expect((await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)))).archivedAt).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "the agent's channels and reply modes",
    async () => {
      const { workspaceId, general, ana, lia } = await team();
      const sales = await seedChannel(server, workspaceId, { name: "sales", members: [ana] });
      const set = await ok<{ channels: { id: string; replyMode: string }[] }>(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
          channels: [
            { channelId: sales, replyMode: "auto" },
            { channelId: general, replyMode: "mention" },
          ],
        }),
      );
      expect(set.channels).toEqual(
        expect.arrayContaining([
          { id: sales, replyMode: "auto", draftFirst: false },
          { id: general, replyMode: "mention", draftFirst: false },
        ]),
      );
      const listed = await ok<{ channels: unknown[] }>(
        call(ana, "GET", `${agentPath(workspaceId, lia.id)}/channels`),
      );
      expect(listed.channels).toHaveLength(2);
      // The list is replaced whole: a channel left out leaves.
      const only = await ok<{ channels: AgentChannel[] }>(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
          channels: [{ channelId: general, replyMode: "auto" }],
        }),
      );
      expect(only.channels).toEqual([{ id: general, replyMode: "auto", draftFirst: false }]);
      const bad = await call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
        channels: [{ channelId: "ch_nope", replyMode: "auto" }],
      });
      expect(bad.status).toBe(400);
    },
    SERVER_TEST_MS,
  );

  test(
    "the Principal Agent's channels take the admin role: its owner without it changes none; an admin adds any",
    async () => {
      const { workspaceId, general, ana, beto, lia } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const put = (who: Person, channels: { channelId: string; replyMode: string }[]) =>
        call(who, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, { channels });
      const ids = async () =>
        (
          await ok<{ channels: AgentChannel[] }>(
            call(ana, "GET", `${agentPath(workspaceId, lia.id)}/channels`),
          )
        ).channels
          .map((ch) => ch.id)
          .sort();
      await ok(call(ana, "PATCH", agentPath(workspaceId, lia.id), { ownerUserId: beto.user.id }));
      const outside = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      const inside = await seedChannel(server, workspaceId, {
        name: "support",
        visibility: "private",
        members: [ana, beto],
      });
      // Beto owns Lia without the role: not even a private channel he is in, nor a removal.
      for (const channels of [
        [
          { channelId: general, replyMode: "mention" },
          { channelId: inside, replyMode: "auto" },
        ],
        [],
      ]) {
        const denied = await put(beto, channels);
        expect([denied.status, denied.body.error.code]).toEqual([403, "forbidden"]);
      }
      expect(await ids()).toEqual([general]);
      // An admin adds any channel of the workspace, #board included.
      await ok(
        put(carla, [
          { channelId: general, replyMode: "mention" },
          { channelId: outside, replyMode: "mention" },
        ]),
      );
      expect(await ids()).toEqual([general, outside].sort());
    },
    SERVER_TEST_MS,
  );

  test(
    "a link removed between the save's read and its write is not brought back",
    async () => {
      const { workspaceId, general, ana, lia } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      const support = await seedChannel(server, workspaceId, {
        name: "support",
        visibility: "private",
        members: [ana, carla],
      });
      await ok(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
          channels: [
            { channelId: general, replyMode: "mention" },
            { channelId: support, replyMode: "mention" },
          ],
        }),
      );
      // Ana removes Lia from #support right after Carla's save read the links, before it writes.
      const db = server.deps.db;
      server.deps.db = afterLinksRead(db, (tx) =>
        tx
          .delete(schema.channelMemberships)
          .where(
            and(
              eq(schema.channelMemberships.channelId, support),
              eq(schema.channelMemberships.memberType, "agent"),
              eq(schema.channelMemberships.memberId, lia.id),
            ),
          ),
      );
      try {
        const saved = await call(carla, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
          channels: [
            { channelId: general, replyMode: "auto" },
            { channelId: support, replyMode: "auto" },
          ],
        });
        expect(saved.status).toBe(200);
      } finally {
        server.deps.db = db;
      }
      const links = await db
        .select()
        .from(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.memberType, "agent"),
            eq(schema.channelMemberships.memberId, lia.id),
          ),
        );
      expect(links.map((l) => [l.channelId, l.replyMode])).toEqual([[general, "auto"]]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a private channel the viewer doesn't read is left out of the agent's channels",
    async () => {
      const { workspaceId, general, ana, beto, lia } = await team();
      const board = await seedChannel(server, workspaceId, {
        name: "board",
        visibility: "private",
        members: [ana],
      });
      await ok(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/channels`, {
          channels: [
            { channelId: general, replyMode: "mention" },
            { channelId: board, replyMode: "mention" },
          ],
        }),
      );
      const seen = async (who: Person) => ({
        list: (
          await ok<{ channels: AgentChannel[] }>(
            call(who, "GET", `${agentPath(workspaceId, lia.id)}/channels`),
          )
        ).channels
          .map((ch) => ch.id)
          .sort(),
        detail: (await ok<AgentDetail>(call(who, "GET", agentPath(workspaceId, lia.id)))).channels
          .map((ch) => ch.id)
          .sort(),
      });
      expect(await seen(beto)).toEqual({ list: [general], detail: [general] });
      // Whoever manages agents sees every link.
      expect(await seen(ana)).toEqual({ list: [general, board].sort(), detail: [general, board].sort() });
    },
    SERVER_TEST_MS,
  );

  test(
    "an owner without the role changes neither the model nor the harness through /runtime; an admin does",
    async () => {
      const { workspaceId, ana, beto, lia } = await team();
      const carla = await memberOf(server, workspaceId, "Carla", email("carla"), "admin");
      await ok(call(ana, "PATCH", agentPath(workspaceId, lia.id), { ownerUserId: beto.user.id }));
      const runtime = `${agentPath(workspaceId, lia.id)}/runtime`;
      const model = async () => (await ok<Agent>(call(ana, "GET", agentPath(workspaceId, lia.id)))).model;
      const denied = await call(beto, "PUT", runtime, { harness: "model", model: "claude-sonnet-5-5" });
      expect([denied.status, denied.body.error.code]).toEqual([403, "forbidden"]);
      expect(
        (await call(beto, "PUT", runtime, { harness: "claude_code", agreeToPlanTerms: true })).status,
      ).toBe(403);
      expect(await model()).toBe("claude-haiku-5-5");
      // The fallback, and the model it already has, stay open to him.
      await ok(call(beto, "PUT", runtime, { harness: "model", model: "claude-haiku-5-5", fallback: false }));
      expect(
        (
          await ok<{ resolvedModel: string }>(
            call(carla, "PUT", runtime, { harness: "model", model: "claude-sonnet-5-5" }),
          )
        ).resolvedModel,
      ).toBe("claude-sonnet-5-5");
      expect(await model()).toBe("claude-sonnet-5-5");
    },
    SERVER_TEST_MS,
  );

  test(
    "switching to another executor without a model leaves the previous executor's model behind",
    async () => {
      const { workspaceId, ana, lia } = await team();
      // Ana paired a runner with Claude Code and Codex, both logged in on her plan.
      const runnerId = newId("run");
      await server.deps.db.insert(schema.runners).values({
        id: runnerId,
        workspaceId,
        name: "ana-laptop",
        tokenHash: newId("h"),
        storeKey: "k",
        pairedByUserId: ana.user.id,
        executors: ["claude_code", "codex"],
        access: { folders: [], tools: { claude: true, codex: true, commands: false, browser: false } },
        cli: {
          claude_code: { login: "subscription", plan: null, version: "1" },
          codex: { login: "subscription", plan: null, version: "1" },
        },
      });
      await server.deps.db
        .update(schema.agents)
        .set({ harnessKind: "claude_code", harnessModel: "opus", environmentId: runnerId })
        .where(eq(schema.agents.id, lia.id));
      const set = await ok<{ harness: string; resolvedModel: string }>(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/runtime`, {
          harness: "codex",
          agreeToPlanTerms: true,
        }),
      );
      expect(set).toMatchObject({ harness: "codex", resolvedModel: "" });
      const [row] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      expect([row?.harnessKind, row?.harnessModel]).toEqual(["codex", null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "the agent's inbox drops the person's runs of a private channel they no longer read",
    async () => {
      const { workspaceId, ana, beto, lia } = await team();
      const support = await seedChannel(server, workspaceId, {
        name: "support",
        visibility: "private",
        members: [ana, beto],
      });
      const messageId = newId("msg");
      await server.deps.db.insert(schema.messages).values({
        id: messageId,
        workspaceId,
        channelId: support,
        authorKind: "person",
        authorId: beto.user.id,
        body: "@lia the refund for order 42",
      });
      const runId = newId("run");
      await server.deps.db.insert(schema.runs).values({
        id: runId,
        workspaceId,
        agentId: lia.id,
        channelId: support,
        sourceMessageId: messageId,
        status: "done",
        what: "Refund for order 42",
        model: "claude-haiku-5-5",
      });
      const inbox = async () =>
        (await ok<AgentInbox>(call(beto, "GET", `${agentPath(workspaceId, lia.id)}/inbox`))).recent.map(
          (r) => r.runId,
        );
      expect(await inbox()).toEqual([runId]);
      // Beto leaves #support: his old run there no longer shows, as in GET /runs.
      await server.deps.db
        .delete(schema.channelMemberships)
        .where(
          and(
            eq(schema.channelMemberships.channelId, support),
            eq(schema.channelMemberships.memberType, "person"),
            eq(schema.channelMemberships.memberId, beto.user.id),
          ),
        );
      expect(await inbox()).toEqual([]);
      expect(
        (await ok<{ runs: { id: string }[] }>(call(beto, "GET", `${ws(workspaceId)}/runs`))).runs.map(
          (r) => r.id,
        ),
      ).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a model switch through /runtime turns off an advisor that no longer holds, as PATCH does",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const agent = agentPath(workspaceId, lia.id);
      expect(
        (await ok<Agent>(call(ana, "PATCH", agent, { advisor: { model: "claude-opus-5-5", maxUses: 2 } })))
          .advisor,
      ).toEqual({ model: "claude-opus-5-5", maxUses: 2 });
      await ok(call(ana, "PUT", `${agent}/runtime`, { harness: "model", model: "claude-sonnet-5-5" }));
      expect(await ok<Agent>(call(ana, "GET", agent))).toMatchObject({
        model: "claude-sonnet-5-5",
        advisor: null,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "an owner's fallback save keeps the harness and the model an admin switched in between",
    async () => {
      const { workspaceId, ana, beto, lia } = await team();
      await ok(call(ana, "PATCH", agentPath(workspaceId, lia.id), { ownerUserId: beto.user.id }));
      // The admin's switch lands after Beto's save read the agent and before it writes.
      const db = server.deps.db;
      server.deps.db = beforeAgentUpdate(db, () =>
        db
          .update(schema.agents)
          .set({ harnessKind: "claude_code", harnessModel: "opus", model: "claude-sonnet-5-5" })
          .where(eq(schema.agents.id, lia.id)),
      );
      try {
        await ok(
          call(beto, "PUT", `${agentPath(workspaceId, lia.id)}/runtime`, {
            harness: "model",
            fallback: false,
          }),
        );
      } finally {
        server.deps.db = db;
      }
      const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      expect([row?.harnessKind, row?.harnessModel, row?.model, row?.harnessFallback]).toEqual([
        "claude_code",
        "opus",
        "claude-sonnet-5-5",
        false,
      ]);
    },
    SERVER_TEST_MS,
  );

  test(
    "harness, models and the platform key",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const { models, defaultModel } = await ok<{ models: { id: string }[]; defaultModel: string }>(
        call(ana, "GET", "/api/v1/models"),
      );
      expect(defaultModel).toBe("claude-haiku-5-5");
      expect(models.map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
      expect(models.find((m) => m.id === "claude-opus-5-5")).toMatchObject({
        inputPricePerMillion: 4,
        outputPricePerMillion: 20,
      });
      expect(
        (await ok<{ available: boolean }>(call(ana, "GET", `${ws(workspaceId)}/credentials/platform`)))
          .available,
      ).toBe(false);
      const harness = await ok<{
        harness: string;
        resolvedModel: string;
        environment: null;
        options: unknown[];
      }>(call(ana, "GET", `${agentPath(workspaceId, lia.id)}/runtime`));
      expect(harness).toMatchObject({
        harness: "model",
        resolvedModel: "claude-haiku-5-5",
        environment: null,
      });
      expect(harness.options.find((o) => (o as { kind: string }).kind === "claude_code")).toMatchObject({
        available: false,
        reason: "no_environment",
      });
      const set = await ok<{ resolvedModel: string }>(
        call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/runtime`, {
          harness: "model",
          model: "claude-sonnet-5-5",
        }),
      );
      expect(set.resolvedModel).toBe("claude-sonnet-5-5");
      const local = await call(ana, "PUT", `${agentPath(workspaceId, lia.id)}/runtime`, {
        harness: "claude_code",
      });
      expect([local.status, local.body.error.code]).toEqual([409, "harness.unavailable"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "sealed credentials: add, rotate, revoke, delete",
    async () => {
      const { workspaceId, ana, beto, lia } = await team();
      const creds = `${ws(workspaceId)}/credentials`;
      expect((await call(beto, "GET", creds)).status).toBe(403);
      const cred = await ok<{ id: string; keyPreview: string }>(
        call(ana, "POST", creds, {
          label: "Workshop account",
          provider: "anthropic",
          apiKey: "sk-ant-api03-test-secret-1234",
        }),
        201,
      );
      expect(cred).toMatchObject({ provider: "anthropic", keyPreview: "sk-ant-…1234", revokedAt: null });
      expect(JSON.stringify((await call(ana, "GET", creds)).body)).not.toContain("secret");
      const [row] = await server.deps.db
        .select()
        .from(schema.credentials)
        .where(eq(schema.credentials.id, cred.id));
      expect(row?.secret).not.toContain("secret");
      expect(server.deps.sealer.open(row?.secret ?? "")).toBe("sk-ant-api03-test-secret-1234");

      await ok(call(ana, "PATCH", agentPath(workspaceId, lia.id), { credentialId: cred.id }));
      expect((await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)))).credentialId).toBe(
        cred.id,
      );
      // With the key the agent uses Anthropic; with MODEL_PROVIDER=fake (dev and E2E) it never goes out.
      const [liaRow] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      if (!liaRow) throw new Error("agent row missing");
      const env = { DATA_DIR: "memory", PORT: "0", WEB_DIST: "/nonexistent" };
      const lookup = (extra: Record<string, string>) =>
        createProviderLookup({ ...server.deps, config: loadConfig({ ...env, ...extra }) }, {});
      expect(await lookup({})(liaRow)).toMatchObject({ kind: "anthropic" });
      expect(await lookup({ MODEL_PROVIDER: "fake" })(liaRow)).toMatchObject({ kind: "fake" });
      // The screen says "test model" by the same rule.
      const answersWithTest = async (extra: Record<string, string>, agent = liaRow, forceFake = false) =>
        (
          await testModelCheck(
            { ...server.deps, config: loadConfig({ ...env, ...extra }) },
            workspaceId,
            forceFake,
          )
        )(agent);
      expect(await answersWithTest({})).toBe(false);
      expect(await answersWithTest({}, { ...liaRow, credentialId: null })).toBe(true);
      expect(await answersWithTest({ MODEL_PROVIDER: "fake" })).toBe(true);
      expect(await answersWithTest({}, liaRow, true)).toBe(true);
      expect(
        await answersWithTest(
          { ANTHROPIC_API_KEY: "sk-ant-platform-1234" },
          { ...liaRow, credentialId: null },
        ),
      ).toBe(false);
      // Whoever thinks on the environment doesn't go through the provider.
      expect(await answersWithTest({}, { ...liaRow, credentialId: null, harnessKind: "claude_code" })).toBe(
        false,
      );
      // The test server forces the fake provider: the API says so.
      expect((await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)))).testModel).toBe(true);
      // The workspace's primary key only takes a credential of its own, still valid.
      const settings = `${ws(workspaceId)}/settings`;
      expect((await call(ana, "PATCH", settings, { primaryCredentialId: "nope" })).status).toBe(400);
      await ok(call(ana, "PATCH", settings, { primaryCredentialId: cred.id }));
      expect(await answersWithTest({}, { ...liaRow, credentialId: null })).toBe(false);
      const evicted: string[] = [];
      const prevEvict = server.deps.evictCredential;
      server.deps.evictCredential = (id) => {
        evicted.push(id);
        prevEvict?.(id);
      };
      try {
        const rotated = await ok<{ keyPreview: string }>(
          call(ana, "POST", `${creds}/${cred.id}/rotate`, { apiKey: "sk-ant-api03-new-9876" }),
        );
        expect(rotated.keyPreview).toBe("sk-ant-…9876");
        expect(evicted).toEqual([cred.id]);

        const customCred = await ok<{ id: string }>(
          call(ana, "POST", creds, {
            label: "Local vLLM",
            provider: "custom",
            apiKey: "custom-key-1",
            baseUrl: "http://127.0.0.1:9/v1",
            customModels: [{ id: "m1", label: "M1" }],
          }),
          201,
        );
        await ok(
          call(ana, "POST", `${creds}/${customCred.id}/rotate`, {
            customModels: [{ id: "m2", label: "M2" }],
          }),
        );
        expect(evicted).toEqual([cred.id, customCred.id]);

        expect((await call(ana, "DELETE", `${creds}/${cred.id}`)).status).toBe(204);
        expect(evicted).toEqual([cred.id, customCred.id, cred.id]);
        expect(
          (await ok<{ credentials: { revokedAt: string | null }[] }>(call(ana, "GET", creds))).credentials[0]
            ?.revokedAt,
        ).not.toBeNull();
        // Whoever used the credential goes back to the primary one, and the workspace is left without one.
        expect(
          (await ok<AgentDetail>(call(ana, "GET", agentPath(workspaceId, lia.id)))).credentialId,
        ).toBeNull();
        expect(
          (await ok<{ primaryCredentialId: string | null }>(call(ana, "GET", settings))).primaryCredentialId,
        ).toBeNull();
        expect(await answersWithTest({})).toBe(true);
        expect(
          (await call(ana, "PATCH", agentPath(workspaceId, lia.id), { credentialId: cred.id })).status,
        ).toBe(400);
        expect((await call(ana, "DELETE", `${creds}/${cred.id}?purge=true`)).status).toBe(204);
        expect(evicted).toEqual([cred.id, customCred.id, cred.id, cred.id]);
        expect(
          (await ok<{ credentials: { id: string }[] }>(call(ana, "GET", creds))).credentials.map((c) => c.id),
        ).toEqual([customCred.id]);
        // A payer that still names the purged key stops; it never falls back to the platform's key.
        expect(await lookup({ ANTHROPIC_API_KEY: "sk-ant-platform" })(liaRow)).toEqual({
          error: "no_credential",
        });
      } finally {
        server.deps.evictCredential = prevEvict;
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "provider lookup evicts cached decrypted keys on explicit evict, rotation, revocation, purge and LRU cap",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const creds = `${ws(workspaceId)}/credentials`;
      const makeCred = async (label: string, key: string) =>
        ok<{ id: string }>(call(ana, "POST", creds, { label, provider: "anthropic", apiKey: key }), 201);
      const c1 = await makeCred("C1", "sk-ant-api03-key-one-1111");
      const c2 = await makeCred("C2", "sk-ant-api03-key-two-2222");
      const c3 = await makeCred("C3", "sk-ant-api03-key-three-3333");
      const [liaRow] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      if (!liaRow) throw new Error("agent row missing");
      let opens = 0;
      const countingSealer = {
        ...server.deps.sealer,
        open: (sealed: string) => {
          opens++;
          return server.deps.sealer.open(sealed);
        },
      };
      const lookup = createProviderLookup(
        {
          ...server.deps,
          sealer: countingSealer,
          config: loadConfig({ DATA_DIR: "memory", PORT: "0", WEB_DIST: "/nonexistent" }),
        },
        { maxEntries: 2 },
      );

      // Hit reuses cached entry; explicit evict forces decrypt on next lookup.
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(1);
      lookup.evict(c1.id);
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(2);

      // Revocation drops cached entry so re-activating the same secret decrypts again.
      const [c1Row] = await server.deps.db
        .select()
        .from(schema.credentials)
        .where(eq(schema.credentials.id, c1.id));
      await server.deps.db
        .update(schema.credentials)
        .set({ revokedAt: new Date() })
        .where(eq(schema.credentials.id, c1.id));
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toEqual({ error: "no_credential" });
      await server.deps.db
        .update(schema.credentials)
        .set({ revokedAt: null })
        .where(eq(schema.credentials.id, c1.id));
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(3);

      // Rotation replaces entry when fingerprint changes.
      await server.deps.db
        .update(schema.credentials)
        .set({ secret: server.deps.sealer.seal("sk-ant-api03-key-one-rotated") })
        .where(eq(schema.credentials.id, c1.id));
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(4);
      // Restore original secret to verify LRU eviction cleanly.
      await server.deps.db
        .update(schema.credentials)
        .set({ secret: c1Row?.secret ?? "" })
        .where(eq(schema.credentials.id, c1.id));
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(5);

      // LRU cap = 2: load c2 -> [c1, c2]; hit c1 -> [c2, c1]; load c3 -> evicts c2 -> [c1, c3].
      await lookup({ ...liaRow, credentialId: c2.id });
      expect(opens).toBe(6);
      await lookup({ ...liaRow, credentialId: c1.id });
      expect(opens).toBe(6);
      await lookup({ ...liaRow, credentialId: c3.id });
      expect(opens).toBe(7);
      await lookup({ ...liaRow, credentialId: c1.id });
      expect(opens).toBe(7);
      await lookup({ ...liaRow, credentialId: c2.id });
      expect(opens).toBe(8);

      // Purged credential evicts cached entry.
      await server.deps.db.delete(schema.credentials).where(eq(schema.credentials.id, c2.id));
      expect(await lookup({ ...liaRow, credentialId: c2.id })).toEqual({ error: "no_credential" });
    },
    SERVER_TEST_MS,
  );

  test(
    "provider lookup does not re-cache a credential read that was in flight across evict()",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const creds = `${ws(workspaceId)}/credentials`;
      const c1 = await ok<{ id: string }>(
        call(ana, "POST", creds, { label: "Race", provider: "anthropic", apiKey: "sk-ant-api03-race-1111" }),
        201,
      );
      const [liaRow] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      if (!liaRow) throw new Error("agent row missing");
      let opens = 0;
      const countingSealer = {
        ...server.deps.sealer,
        open: (sealed: string) => {
          opens++;
          return server.deps.sealer.open(sealed);
        },
      };
      let holdNextRead = true;
      let signalReadStarted!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        signalReadStarted = resolve;
      });
      let releaseRead!: () => void;
      const canFinish = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const delayedDb = Object.create(server.deps.db) as typeof server.deps.db;
      delayedDb.select = ((...args: Parameters<typeof server.deps.db.select>) => {
        const q = server.deps.db.select(...args);
        if (!holdNextRead) return q;
        holdNextRead = false;
        const origFrom = q.from.bind(q);
        q.from = ((...fromArgs: Parameters<typeof origFrom>) => {
          const fq = origFrom(...fromArgs);
          const origWhere = fq.where.bind(fq);
          fq.where = ((...whereArgs: Parameters<typeof origWhere>) =>
            origWhere(...whereArgs).then(async (rows) => {
              signalReadStarted();
              await canFinish;
              return rows;
            })) as unknown as typeof fq.where;
          return fq;
        }) as unknown as typeof q.from;
        return q;
      }) as typeof server.deps.db.select;

      const lookup = createProviderLookup(
        {
          ...server.deps,
          db: delayedDb,
          sealer: countingSealer,
          config: loadConfig({ DATA_DIR: "memory", PORT: "0", WEB_DIST: "/nonexistent" }),
        },
        {},
      );

      // Start DB read before evict(), pause after reading row, then evict while in flight.
      const inFlight = lookup({ ...liaRow, credentialId: c1.id });
      await readStarted;
      lookup.evict(c1.id);
      releaseRead();
      expect(await inFlight).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(1);

      // Stale read must not have re-inserted c1 into the cache.
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(2);
      // Fresh read at the current generation caches normally.
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "stale revoked read does not evict a freshly rotated and cached credential",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const creds = `${ws(workspaceId)}/credentials`;
      const c1 = await ok<{ id: string }>(
        call(ana, "POST", creds, {
          label: "RevokedRace",
          provider: "anthropic",
          apiKey: "sk-ant-api03-rev-1111",
        }),
        201,
      );
      const [liaRow] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
      if (!liaRow) throw new Error("agent row missing");
      await server.deps.db
        .update(schema.credentials)
        .set({ revokedAt: new Date() })
        .where(eq(schema.credentials.id, c1.id));

      let opens = 0;
      const countingSealer = {
        ...server.deps.sealer,
        open: (sealed: string) => {
          opens++;
          return server.deps.sealer.open(sealed);
        },
      };
      let holdNextRead = true;
      let signalReadStarted!: () => void;
      const readStarted = new Promise<void>((resolve) => {
        signalReadStarted = resolve;
      });
      let releaseRead!: () => void;
      const canFinish = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const delayedDb = Object.create(server.deps.db) as typeof server.deps.db;
      delayedDb.select = ((...args: Parameters<typeof server.deps.db.select>) => {
        const q = server.deps.db.select(...args);
        if (!holdNextRead) return q;
        holdNextRead = false;
        const origFrom = q.from.bind(q);
        q.from = ((...fromArgs: Parameters<typeof origFrom>) => {
          const fq = origFrom(...fromArgs);
          const origWhere = fq.where.bind(fq);
          fq.where = ((...whereArgs: Parameters<typeof origWhere>) =>
            origWhere(...whereArgs).then(async (rows) => {
              signalReadStarted();
              await canFinish;
              return rows;
            })) as unknown as typeof fq.where;
          return fq;
        }) as unknown as typeof q.from;
        return q;
      }) as typeof server.deps.db.select;

      const lookup = createProviderLookup(
        {
          ...server.deps,
          db: delayedDb,
          sealer: countingSealer,
          config: loadConfig({ DATA_DIR: "memory", PORT: "0", WEB_DIST: "/nonexistent" }),
        },
        {},
      );

      // Start a lookup while the credential is revoked and hold it after reading the revoked row.
      const staleRevoked = lookup({ ...liaRow, credentialId: c1.id });
      await readStarted;

      // Rotate/reactivate the credential, evict, and populate the cache with the fresh provider.
      await server.deps.db
        .update(schema.credentials)
        .set({ revokedAt: null })
        .where(eq(schema.credentials.id, c1.id));
      lookup.evict(c1.id);
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(1);

      // Now let the stale revoked lookup finish: it must return no_credential WITHOUT evicting the fresh entry.
      releaseRead();
      expect(await staleRevoked).toEqual({ error: "no_credential" });
      expect(await lookup({ ...liaRow, credentialId: c1.id })).toMatchObject({ kind: "anthropic" });
      expect(opens).toBe(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "import instructions from GitHub (github.com only)",
    async () => {
      const { workspaceId, ana, beto } = await team();
      const path = `${ws(workspaceId)}/agent-imports/github`;
      const { files } = await ok<{ files: unknown[] }>(
        call(ana, "POST", path, { url: "https://github.com/acme/agents" }),
      );
      expect(files).toEqual([{ path: "AGENTS.md", text: "# Rules\nAnswer briefly." }]);
      const before = githubCalls;
      const ssrf = await call(ana, "POST", path, { url: "http://169.254.169.254/latest" });
      expect(ssrf.status).toBe(400);
      expect((await call(beto, "POST", path, { url: "https://github.com/acme/agents" })).status).toBe(403);
      expect(githubCalls).toBe(before);
    },
    SERVER_TEST_MS,
  );
});

describe("advisor", () => {
  test(
    "an invalid pair is rejected; switching to Opus turns the advisor off",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const update = (body: Record<string, unknown>) =>
        call(ana, "PATCH", agentPath(workspaceId, lia.id), body);
      const err = await update({
        model: "claude-opus-5-5",
        advisor: { model: "claude-opus-5-5", maxUses: 1 },
      });
      expect(err.status).toBe(400);
      expect(err.body.error.params?.field).toBe("advisor");
      const sonnetAdvisingHaiku = await update({
        model: "claude-sonnet-5-5",
        advisor: { model: "claude-haiku-5-5", maxUses: 1 },
      });
      expect(sonnetAdvisingHaiku.status).toBe(400);
      expect((await update({ advisor: { model: "claude-opus-5-5", maxUses: 9 } })).status).toBe(400);

      await ok(update({ advisor: { model: "claude-opus-5-5", maxUses: 3 } }));
      const opus = await ok<Agent>(update({ model: "claude-opus-5-5" }));
      expect(opus.advisor).toBeNull();
      // In Vanr's catalog only Haiku takes an advisor (Opus): Sonnet with Opus is rejected too, and Haiku with
      // Opus holds again.
      expect(
        (await update({ model: "claude-sonnet-5-5", advisor: { model: "claude-opus-5-5", maxUses: 1 } }))
          .status,
      ).toBe(400);
      const haiku = await ok<Agent>(
        update({ model: "claude-haiku-5-5", advisor: { model: "claude-opus-5-5", maxUses: 1 } }),
      );
      expect(haiku.advisor).toEqual({ model: "claude-opus-5-5", maxUses: 1 });
    },
    SERVER_TEST_MS,
  );
});

describe("appearance", () => {
  test(
    "body, ink, mouth and extra take only the contract's lists on edit; nothing is saved on a 400",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const base = { color: "teal", eyes: "dots", adornment: "none" };
      const patch = (appearance: unknown) =>
        call(ana, "PATCH", agentPath(workspaceId, lia.id), { appearance });
      for (const bad of [
        { ...base, body: "triangle" },
        { ...base, ink: "blue" },
        { ...base, mouth: "fangs" },
        { ...base, extra: "crown" },
        { ...base, body: null },
        { ...base, accessory: "cap" },
      ]) {
        const res = await patch(bad);
        expect([res.status, res.body.error.code]).toEqual([400, "invalid_request"]);
      }
      // None of the rejected ones was saved.
      expect((await ok<Agent>(call(ana, "GET", agentPath(workspaceId, lia.id)))).appearance).toEqual(base);
      const full: AgentAppearance = { ...base, body: "cloud", mouth: "grin", extra: "scarf" };
      expect((await ok<Agent>(patch(full))).appearance).toEqual(full);
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent takes every offered body, and an edit of the ink alone is there on the next read",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const path = agentPath(workspaceId, lia.id);
      const base = { color: "lavanda", eyes: "oval", adornment: "none" };
      for (const body of OFFERED_AGENT_BODIES) {
        const sent = call(ana, "PATCH", path, { appearance: { ...base, body } });
        expect((await ok<Agent>(sent)).appearance).toEqual({ ...base, body });
      }
      const light: AgentAppearance = { ...base, body: "peek", ink: "light" };
      await ok(call(ana, "PATCH", path, { appearance: light }));
      expect((await ok<Agent>(call(ana, "GET", path))).appearance).toEqual(light);
      const list = await ok<{ agents: Agent[] }>(call(ana, "GET", `${ws(workspaceId)}/agents`));
      expect(list.agents[0]?.appearance).toEqual(light);
    },
    SERVER_TEST_MS,
  );

  test(
    "a stored value outside the lists (or null) is left out on read, in the list, the detail and the team",
    async () => {
      const { workspaceId, ana, lia } = await team();
      await server.deps.db
        .update(schema.agents)
        .set({
          appearance: JSON.parse(
            '{"color":"teal","eyes":"dots","adornment":"none","body":"triangle","ink":"blue","mouth":null,"extra":"tie"}',
          ),
        })
        .where(eq(schema.agents.id, lia.id));
      const want: AgentAppearance = { color: "teal", eyes: "dots", adornment: "none", extra: "tie" };
      const list = await ok<{ agents: Agent[] }>(call(ana, "GET", `${ws(workspaceId)}/agents`));
      expect(list.agents[0]?.appearance).toEqual(want);
      expect((await ok<Agent>(call(ana, "GET", agentPath(workspaceId, lia.id)))).appearance).toEqual(want);
      const teamView = await ok<{ agents: { appearance: unknown }[] }>(
        call(ana, "GET", `${ws(workspaceId)}/team`),
      );
      expect(teamView.agents[0]?.appearance).toEqual(want);
    },
    SERVER_TEST_MS,
  );
});

describe("access", () => {
  test(
    "a member of another workspace gets 404 on every route of the agent, and their own id doesn't reach it",
    async () => {
      const { workspaceId, ana, lia } = await team();
      const eva = await signedIn(server, "Eva", email("eva"));
      const theirs = await ok<{ workspace: { id: string } }>(
        call(eva, "POST", "/api/v1/workspaces", { name: "Elsewhere" }),
        201,
      );
      const here = agentPath(workspaceId, lia.id);
      const probes: [string, string, unknown?][] = [
        ["GET", here],
        ["PATCH", here, { name: "Eva's" }],
        ["DELETE", here],
        ["GET", `${here}/channels`],
        ["PUT", `${here}/channels`, { channels: [] }],
        ["GET", `${here}/runtime`],
        ["PUT", `${here}/runtime`, { harness: "model" }],
        ["GET", `${here}/instruction-versions`],
        ["GET", `${here}/inbox`],
        ["GET", `${here}/skills`],
        ["PUT", `${here}/skills`, { skills: [] }],
        ["GET", `${here}/test-cases`],
        ["POST", `${here}/test-cases`, { input: "hi" }],
        ["GET", `${here}/evals`],
        ["GET", `${here}/memory-consolidations`],
        ["GET", `${ws(workspaceId)}/agents`],
        ["GET", `${ws(workspaceId)}/team`],
        ["GET", `${ws(workspaceId)}/runs`],
        ["GET", `${ws(workspaceId)}/active-runs`],
      ];
      for (const [method, path, payload] of probes) {
        const res = await call(eva, method, path, payload);
        // The route is there (the app's fallback answers route_not_found): the 404 is the access rule's.
        expect([method, path, res.status, res.body.error.code]).toEqual([method, path, 404, "not_found"]);
      }
      // Through her own workspace, the agent's id is not found either.
      const mine = agentPath(theirs.workspace.id, lia.id);
      for (const [method, path, payload] of [
        ["GET", mine],
        ["PATCH", mine, { name: "Eva's" }],
        ["DELETE", mine],
        ["GET", `${mine}/test-cases`],
        ["POST", `${mine}/builder`, { description: "x" }],
      ] as [string, string, unknown?][]) {
        const res = await call(eva, method, path, payload);
        // The route is there (the app's fallback answers route_not_found): the 404 is the access rule's.
        expect([method, path, res.status, res.body.error.code]).toEqual([method, path, 404, "not_found"]);
      }
      // Nothing changed.
      const after = await ok<Agent>(call(ana, "GET", here));
      expect([after.name, after.archivedAt]).toEqual(["Lia", null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a run of a private channel stays out of the list and its detail answers 404 for whoever doesn't read it",
    async () => {
      const { workspaceId, general, ana, beto, lia } = await team();
      const secret = await seedChannel(server, workspaceId, {
        name: "secret",
        visibility: "private",
        members: [ana],
      });
      const run = async (channelId: string) => {
        const id = newId("run");
        await server.deps.db.insert(schema.runs).values({
          id,
          workspaceId,
          agentId: lia.id,
          channelId,
          status: "done",
          what: "Answered",
          model: "claude-haiku-5-5",
        });
        return id;
      };
      const open = await run(general);
      const hidden = await run(secret);
      const runs = `${ws(workspaceId)}/runs`;
      const ids = (body: { runs: { id: string }[] }) => body.runs.map((r) => r.id).sort();
      expect(ids(await ok(call(ana, "GET", runs)))).toEqual([open, hidden].sort());
      expect(ids(await ok(call(beto, "GET", runs)))).toEqual([open]);
      expect((await call(beto, "GET", `${runs}/${hidden}`)).status).toBe(404);
      expect((await call(beto, "POST", `${runs}/${hidden}/cancel`)).status).toBe(404);
      expect((await ok<{ run: { id: string } }>(call(beto, "GET", `${runs}/${open}`))).run.id).toBe(open);
      // Without the runtime no run is live: stopping one answers that it already ended.
      const stop = await call(ana, "POST", `${runs}/${open}/cancel`);
      expect([stop.status, stop.body.error.code]).toEqual([409, "run.already_ended"]);
      expect(
        (await ok<{ runs: unknown[] }>(call(beto, "GET", `${ws(workspaceId)}/active-runs`))).runs,
      ).toEqual([]);
      // The usage report is for whoever may see spending.
      expect((await call(beto, "GET", `${ws(workspaceId)}/usage`)).status).toBe(403);
      expect((await call(ana, "GET", `${ws(workspaceId)}/usage`)).status).toBe(200);
    },
    SERVER_TEST_MS,
  );
});
