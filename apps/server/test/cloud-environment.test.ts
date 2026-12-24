// The cloud environment behind the ComputerProvider, with the fake provider and the test's clock: the machine
// opens on first use, pauses by itself after the idle time and comes back with its files; the minutes count per
// day, and the day's limit and the month's budget refuse before anything runs.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { isStorable } from "@vanr/engine/props";
import { TERMINAL_MAX } from "@vanr/engine/terminal";
import { and, asc, eq, getTableName } from "drizzle-orm";
import { createAssignment, wake } from "../src/assignments/engine";
import { trailEntry } from "../src/control";
import {
  closeCloud,
  cloudCall,
  cloudUsageOf,
  reconcileCloudNetwork,
  resetUncertainNetworkSandboxesForTest,
  splitByDay,
} from "../src/runners/cloud";
import { cloudProviderFor, E2BProvider, type E2BSdk } from "../src/runners/cloud-provider";
import { cloudToolsFor } from "../src/runners/cloud-tools";
import * as runtimeTools from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { FakeCloud } from "./fake-cloud";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "./harness";
import { NO_POSTGRES, TEST_POSTGRES_URL, testDatabaseUrl } from "./postgres";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { racing, seedAgent, toolRun } from "./tool-run";

const {
  agentEnvironments,
  agents,
  approvals,
  assignmentCommands,
  cloudUsage,
  effectKeys,
  messageDispatches,
  networkRequests,
  runEvents,
  runs,
  sandboxPolicies,
} = schema;
const MIN = 60_000;
let clock = Date.parse("2026-10-22T10:00:00.000Z");
const cloud = new FakeCloud(() => clock);
let server: RunningServer;
let bare: RunningServer;

// The usual fake provider, keeping each request (a copy of the history: the runtime keeps changing it).
const requests: ModelRequest[] = [];
const fake = fakeProvider();
const recording: ModelProvider = {
  kind: "fake",
  stream(req) {
    requests.push({ ...req, messages: [...req.messages] });
    return fake.stream(req);
  },
};

beforeAll(async () => {
  server = await startTestServer({ now: () => new Date(clock), cloud, modelProvider: recording });
  bare = await startTestServer();
}, SERVER_TEST_MS);
afterAll(async () => {
  await server.stop();
  await bare.stop();
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@cloud.test`;

/** Ana owns the workspace and Lia and talks to her; Beto is a member who talks to Lia too, without editing her. */
async function setup(on = server) {
  const ana = await signedIn(on, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(on, ana, "Workshop");
  const w = ws(workspaceId);
  const beto = await memberOf(on, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(on, workspaceId, ana, { name: "Lia", channels: [general] });
  const env = `${w}/agents/${lia.id}/environment`;
  let seq = 0;
  /**
   * Ana (or `who`) posts the text as it is, in general or `channel` (several directives = several calls in the same
   * turn); the run it opened.
   */
  const say = async (body: string, wait = true, who: Person = ana, channel = general) => {
    const posted = await call(who, "POST", `${w}/channels/${channel}/messages`, {
      body,
      clientId: `c${++seq}`,
    });
    if (wait) await settle(on);
    return posted.body.id as string;
  };
  const eventsOf = async (messageId: string) => {
    const [run] = await on.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId));
    if (!run) return [];
    return on.deps.db.select().from(runEvents).where(eq(runEvents.runId, run.id)).orderBy(asc(runEvents.seq));
  };
  const ask = async (tool: string, input: unknown, who: Person = ana, channel = general) => {
    const events = await eventsOf(
      await say(`@${lia.handle} [[tool:${tool} ${JSON.stringify(input)}]]`, true, who, channel),
    );
    const step = events.findLast((e) => e.kind === "tool_result");
    return { result: String(step?.data.content ?? ""), isError: step?.data.isError === true };
  };
  const settings = (payload?: object) =>
    payload ? call(ana, "PUT", `${w}/sandbox-settings`, payload) : call(ana, "GET", `${w}/sandbox-settings`);
  const toCloud = () => call(ana, "PUT", `${env}/target`, { runnerId: null, cloud: true });
  const usage = async () => (await call(ana, "GET", `${env}/cloud`)).body;
  return { workspaceId, w, env, ana, beto, lia, general, say, eventsOf, ask, settings, toCloud, usage };
}

/** Waits until the machine's command started, so the clock moves while it runs. */
const execStarted = (before: number) =>
  waitFor(async () => cloud.log.filter((l) => l.startsWith("exec ")).length > before);
const execCount = () => cloud.log.filter((l) => l.startsWith("exec ")).length;

const machineOf = async (agentId: string) =>
  (await server.deps.db.select().from(agentEnvironments).where(eq(agentEnvironments.agentId, agentId)))[0]
    ?.cloudSandboxId ?? "";

describe("the cloud environment", () => {
  test(
    "without E2B_API_KEY, no provider and an old cloud row gives no cloud; with E2B_API_KEY, E2BProvider starts",
    async () => {
      const withoutKey = await startTestServer({ now: () => new Date(clock) });
      try {
        expect(withoutKey.deps.config.cloud).toBeNull();
        expect(await cloudProviderFor(withoutKey.deps.config)).toBeNull();
        expect(withoutKey.deps.cloud).toBeNull();
        const t = await setup(withoutKey);
        expect((await t.settings()).body.available).toBe(false);
        const chose = await t.toCloud();
        expect({ status: chose.status, code: chose.body.error?.code }).toEqual({
          status: 409,
          code: "sandbox.not_set_up",
        });
        // A row left from before with no provider configured still gives no cloud tools and no cloud computer,
        // so a member's message joins the owner's run as on an agent with no environment.
        await withoutKey.deps.db
          .insert(agentEnvironments)
          .values({ agentId: t.lia.id, workspaceId: t.workspaceId, cloud: true })
          .onConflictDoUpdate({ target: agentEnvironments.agentId, set: { cloud: true } });
        const ran = await t.ask("execute_code", { command: "echo hi" });
        expect(ran).toEqual({ result: expect.stringContaining("Unknown tool execute_code"), isError: true });
        const runOf = async (messageId: string) =>
          (
            await withoutKey.deps.db
              .select({ runId: messageDispatches.runId })
              .from(messageDispatches)
              .where(eq(messageDispatches.messageId, messageId))
          )[0]?.runId;
        const long = await t.say(`@${t.lia.handle} [[slow:300]] tell me a long story about bread`, false);
        await waitFor(async () => withoutKey.deps.runtime.isBusy(t.lia.id));
        const joined = await t.say(`@${t.lia.handle} and about butter`, false, t.beto);
        await settle(withoutKey);
        expect(await runOf(joined)).toBe(await runOf(long));
      } finally {
        await withoutKey.stop();
      }

      const withKey = await startTestServer({
        env: { E2B_API_KEY: "e2b_test_key" },
        now: () => new Date(clock),
      });
      try {
        expect(withKey.deps.config.cloud).toEqual({
          provider: "e2b",
          apiKey: "e2b_test_key",
          template: "desktop",
        });
        expect(withKey.deps.cloud).toMatchObject({ name: "e2b", hasScreen: true });
        const t = await setup(withKey);
        expect((await t.settings()).body.available).toBe(true);
      } finally {
        await withKey.stop();
      }
    },
    SERVER_TEST_MS,
  );

  test("cloudProviderFor instantiates E2BProvider with injected SDK, skips load without config, and reports load errors", async () => {
    let loads = 0;
    const calls: { template: string; opts: Record<string, unknown> }[] = [];
    const fakeSdk: E2BSdk = {
      ALL_TRAFFIC: "0.0.0.0/0",
      Sandbox: {
        async create(template, opts) {
          calls.push({ template, opts });
          return {
            sandboxId: "e2b_1",
            commands: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
            files: {
              read: async () => new ReadableStream(),
              getInfo: async () => ({ size: 0 }),
              write: async () => {},
              list: async () => [],
              exists: async () => false,
            },
          } as unknown as Awaited<ReturnType<E2BSdk["Sandbox"]["create"]>>;
        },
        connect: async () => {
          throw new Error("unused");
        },
        setTimeout: async () => {},
        updateNetwork: async () => {},
        betaPause: async () => true,
        kill: async () => true,
      },
    };
    const loadSdk = async () => {
      loads++;
      return fakeSdk;
    };

    expect(await cloudProviderFor({ cloud: null }, loadSdk)).toBeNull();
    expect(loads).toBe(0);

    const desktop = await cloudProviderFor({ cloud: { apiKey: "e2b_abc", template: "desktop" } }, loadSdk);
    expect(desktop).toMatchObject({ name: "e2b", hasScreen: true });
    expect(loads).toBe(1);
    const created = await desktop?.create({
      idleMs: 60_000,
      network: { mode: "off", domains: [] },
      metadata: { agentId: "a1" },
    });
    expect(created).toBe("e2b_1");
    expect(calls[0]).toMatchObject({ template: "desktop", opts: { apiKey: "e2b_abc", timeoutMs: 60_000 } });

    const headless = await cloudProviderFor({ cloud: { apiKey: "e2b_xyz", template: "base" } }, loadSdk);
    expect(headless).toMatchObject({ name: "e2b", hasScreen: false });

    const sentinel = ["provider", "fixture", "value"].join("-");
    const sentinelB64 = Buffer.from(sentinel).toString("base64");
    const sentinelEnc = encodeURIComponent(`key=${sentinel}`);
    const inner = new Error(`nested failure with ${sentinelB64} and ${sentinelEnc}`);
    const boom = new Error(`Cannot find package 'e2b' for ${sentinel}`, { cause: inner });
    const loadErr = await cloudProviderFor({ cloud: { apiKey: sentinel, template: "desktop" } }, async () => {
      throw boom;
    }).catch((e) => e);
    expect(loadErr).toBeInstanceOf(Error);
    expect(loadErr.message).toContain("e2b");
    expect(loadErr.message).not.toContain(sentinel);
    expect(loadErr.message).not.toContain(sentinelB64);
    expect(loadErr.message).not.toContain(encodeURIComponent(sentinel));
    expect(loadErr.stack ?? "").not.toContain(sentinel);
    expect(loadErr.cause).toBeUndefined();
  });

  test(
    "no provider, no cloud; with one, only with the workspace's sandbox on and by whoever edits the agent",
    async () => {
      const off = await setup(bare);
      expect((await off.settings()).body.available).toBe(false);
      expect((await off.toCloud()).body.error.code).toBe("sandbox.not_set_up");

      const t = await setup();
      expect((await t.settings()).body.available).toBe(true);
      expect((await t.toCloud()).body.error.code).toBe("sandbox.disabled");
      await t.settings({ enabled: true });
      expect((await call(t.beto, "PUT", `${t.env}/target`, { runnerId: null, cloud: true })).status).toBe(
        403,
      );
      expect((await t.toCloud()).body).toEqual({ kind: "cloud", runnerId: null, name: null, online: true });
      expect((await call(t.ana, "GET", t.env)).body.target?.kind).toBe("cloud");
      // No secrets and no browser on the cloud: those tools aren't there.
      expect((await t.ask("request_secret", { name: "TOKEN", purpose: "x" })).result).toContain(
        "Unknown tool request_secret",
      );
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: reads and commands at the same time charge the session once and open one machine",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      const exec = () =>
        cloudCall(server.deps, {
          workspaceId: t.workspaceId,
          agentId: t.lia.id,
          op: "exec",
          args: { command: "true" },
        });
      // Two calls with no session open: one machine.
      const creates = () => cloud.log.filter((l) => l.startsWith("create")).length;
      const before = creates();
      await Promise.all([exec(), exec()]);
      expect(creates() - before).toBe(1);

      // 30 minutes still: three reads at the same time close the session once (10 minutes, not 30).
      clock += 30 * MIN;
      const reads = await Promise.all(
        [1, 2, 3].map(() => cloudUsageOf(server.deps, t.workspaceId, t.lia.id)),
      );
      expect(reads.map((r) => r.usedMonthMinutes)).toEqual([10, 10, 10]);
      const [used] = await server.deps.db.select().from(cloudUsage).where(eq(cloudUsage.agentId, t.lia.id));
      expect(used?.seconds).toBe(600);
    },
    SERVER_TEST_MS,
  );
});

describe("who uses the agent's cloud computer (card A15)", () => {});

describe("the cloud environment, review attacks", () => {
  const exec = (t: { workspaceId: string; lia: { id: string } }, command: string, timeoutMs?: number) =>
    cloudCall(server.deps, {
      workspaceId: t.workspaceId,
      agentId: t.lia.id,
      op: "exec",
      args: { command },
      ...(timeoutMs ? { timeoutMs } : {}),
    });

  test(
    "after a stop, an op refuses until a start",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await exec(t, "true");
      await call(t.ana, "POST", `${t.env}/stop`);
      await expect(exec(t, "echo late")).rejects.toThrow("environment_start");
      await call(t.ana, "POST", `${t.env}/start`);
      expect((await exec(t, "echo back")).stdout).toContain("back");
    },
    SERVER_TEST_MS,
  );

  test(
    "a stop that comes while the machine is opening pauses it once it has its id",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      let open = () => {};
      cloud.creating = new Promise((r) => {
        open = r;
      });
      try {
        const op = exec(t, "true");
        await waitFor(async () => cloud.waitingToCreate === 1);
        const stop = call(t.ana, "POST", `${t.env}/stop`);
        // The stop wrote `stopped` and now waits for the machine's id in the agent's turn.
        await waitFor(
          async () =>
            (
              await server.deps.db
                .select()
                .from(agentEnvironments)
                .where(eq(agentEnvironments.agentId, t.lia.id))
            )[0]?.status === "stopped",
        );
        open();
        await Promise.allSettled([op]);
        expect((await stop).status).toBe(200);
      } finally {
        cloud.creating = null;
      }
      const id = await machineOf(t.lia.id);
      expect(cloud.stateOf(id)).toBe("paused");
      expect((await t.usage()).state).toBe("paused");
    },
    SERVER_TEST_MS,
  );

  test(
    "a machine started again whose network couldn't be updated is paused, and the op doesn't run",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await exec(t, "true");
      const id = await machineOf(t.lia.id);
      await call(t.ana, "POST", `${t.env}/stop`);
      await call(t.ana, "POST", `${t.env}/start`);
      const before = execCount();
      cloud.refusing.add("network");
      try {
        await expect(exec(t, "echo stale")).rejects.toThrow("provider unavailable");
      } finally {
        cloud.refusing.delete("network");
      }
      expect(execCount()).toBe(before);
      expect(cloud.stateOf(id)).toBe("paused");
      expect((await t.usage()).state).toBe("paused");
    },
    SERVER_TEST_MS,
  );

  test(
    "an op that ends with less of the budget left than the idle time pauses the machine",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await call(t.ana, "PUT", `${t.env}/cloud`, { monthlyMinutes: 5 });
      await exec(t, "true");
      const id = await machineOf(t.lia.id);
      expect(cloud.stateOf(id)).toBe("paused");
      expect((await t.usage()).state).toBe("paused");
      // The next op starts it again while there is budget.
      expect((await exec(t, "echo again")).stdout).toContain("again");
    },
    SERVER_TEST_MS,
  );

  test(
    "a session open across midnight at the month's end counts only this month's part",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 60 });
      await t.toCloud();
      clock = Date.parse("2026-11-30T23:50:00.000Z");
      await exec(t, "true");
      clock = Date.parse("2026-12-01T00:05:00.000Z");
      expect(await t.usage()).toMatchObject({ usedMonthMinutes: 5, usedTodayMinutes: 5 });
    },
    SERVER_TEST_MS,
  );

  test(
    "the machine's deadline never passes what is left of the budget, nor comes before a long op in progress",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await call(t.ana, "PUT", `${t.env}/cloud`, { monthlyMinutes: 15 });
      const firstBefore = execCount();
      const first = exec(t, "sleep 0.3", 60 * MIN);
      await execStarted(firstBefore);
      const id = await machineOf(t.lia.id);
      // Asked for an hour with 15 minutes left: the machine pauses at the budget's end.
      expect(cloud.vms.get(id)?.pauseAt).toBe(clock + 15 * MIN);
      await first;

      await call(t.ana, "PUT", `${t.env}/cloud`, { monthlyMinutes: null });
      const longBefore = execCount();
      const long = exec(t, "sleep 1", 30 * MIN);
      await execStarted(longBefore);
      await exec(t, "true");
      // The short op that came during the long one didn't move the pause closer.
      expect(cloud.vms.get(id)?.pauseAt).toBeGreaterThanOrEqual(clock + 30 * MIN);
      await long;
    },
    SERVER_TEST_MS,
  );

  test(
    "round 10: a command or a screen action approved in an assignment after the admin turned it off doesn't run",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudScreen: true });
      await t.toCloud();
      const row = await createAssignment(server.deps, {
        workspaceId: t.workspaceId,
        agentId: t.lia.id,
        agentHandle: t.lia.handle,
        channelId: t.general,
        ownerId: t.ana.user.id,
        title: "Tidy up",
        goal: "The house is tidy",
        executor: "agent",
        runnerId: null,
        commandPolicy: "always",
        plan: ["Kitchen"],
      });
      const tools = await cloudToolsFor({ deps: server.deps, agent: t.lia });
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent: t.lia,
        channelId: t.general,
        asker: t.ana,
        tools,
      });
      const seen = new Set<string>();
      /** The tool waits for the assignment's approval; the admin changes the settings; then a person allows it. */
      const allowedAfter = async (tool: string, input: unknown, change: object) => {
        const before = cloud.log.length;
        const out = run.call(tool, input, { threadId: row.threadId });
        let id = "";
        await waitFor(async () => {
          const pending = await server.deps.db
            .select({ id: assignmentCommands.id })
            .from(assignmentCommands)
            .where(and(eq(assignmentCommands.assignmentId, row.id), eq(assignmentCommands.state, "pending")));
          id = pending.find((c) => !seen.has(c.id))?.id ?? "";
          return id !== "";
        });
        seen.add(id);
        expect((await t.settings(change)).status).toBe(200);
        expect(wake(id, "allowed")).toBe(true);
        return { ...(await out), log: cloud.log.slice(before) };
      };
      const screen = await allowedAfter(
        "computer",
        { action: "left_click", coordinate: [10, 20] },
        { cloudScreen: false },
      );
      expect(screen).toMatchObject({
        isError: true,
        content: expect.stringContaining("Screen control is turned off"),
      });
      expect(screen.log.filter((l) => l.startsWith("screen left_click"))).toEqual([]);
      await t.settings({ cloudScreen: true });
      const exec = await allowedAfter("execute_code", { command: "echo ran-after-off" }, { enabled: false });
      expect(exec).toMatchObject({
        isError: true,
        content: expect.stringContaining("Cloud environments are turned off"),
      });
      expect(exec.log.filter((l) => l.startsWith("exec "))).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "round 10: a routine's cloud command that ran and failed keeps its key, so the retry doesn't run it again",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const tools = await cloudToolsFor({ deps: server.deps, agent: t.lia });
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent: t.lia,
        channelId: t.general,
        tools,
      });
      const effectKey = `routine:${newId("rr")}`;
      const input = { command: "echo x >> once.txt; exit 1" };
      const first = await run.call("execute_code", input, { effectKey });
      expect(first).toMatchObject({ isError: true, content: expect.stringContaining("exit code: 1") });
      const before = execCount();
      const retry = await run.call("execute_code", input, { effectKey });
      expect(retry).toMatchObject({ isError: true, content: expect.stringContaining("Not repeated") });
      expect(execCount()).toBe(before);
      const keys = await server.deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.workspaceId, t.workspaceId));
      expect(keys.map((k) => k.status)).toEqual(["failed"]);
    },
    SERVER_TEST_MS,
  );

  test(
    "round 10: a person's stop at the moment the agent starts again holds",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const tools = await cloudToolsFor({ deps: server.deps, agent: t.lia });
      // A run no person asked for (a routine's), after the agent's own stop.
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent: t.lia,
        channelId: t.general,
        tools,
      });
      expect((await run.call("environment_stop", {})).content).toBe("Your environment is stopped.");
      // The person's stop lands right before the start's transaction, after anything the start read outside it.
      const deps = racing(server, async () =>
        expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(200),
      );
      const start = await run.call("environment_start", {}, { deps });
      expect(start).toMatchObject({ isError: true, content: expect.stringContaining("A person stopped") });
      const [state] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect({ status: state?.status, stopped: state?.stoppedBy === t.ana.user.id }).toEqual({
        status: "stopped",
        stopped: true,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "round 10: retrying a swap to a runner whose cloud cleanup failed keeps a person's stop",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await exec(t, "true");
      const id = await machineOf(t.lia.id);
      const runnerId = newId("run");
      await server.deps.db.insert(schema.runners).values({
        id: runnerId,
        workspaceId: t.workspaceId,
        name: "ana-laptop",
        tokenHash: newId("h"),
        storeKey: "k",
        pairedByUserId: t.ana.user.id,
        executors: [],
        access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
        cli: {},
      });
      const swap = () => call(t.ana, "PUT", `${t.env}/target`, { runnerId });
      cloud.refusing.add("kill");
      try {
        expect((await swap()).status).toBe(502);
      } finally {
        cloud.refusing.delete("kill");
      }
      expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(200);
      expect((await swap()).status).toBe(200);
      expect(cloud.log).toContain(`kill ${id}`);
      const [state] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect({ status: state?.status, stopped: state?.stoppedBy === t.ana.user.id }).toEqual({
        status: "stopped",
        stopped: true,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "PR #185 finding 1: choosing cloud revalidates active agent under FOR NO KEY UPDATE and rejects concurrent archive",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      const runnerId = newId("run");
      await server.deps.db.insert(schema.runners).values({
        id: runnerId,
        workspaceId: t.workspaceId,
        name: "prev-runner",
        tokenHash: newId("h"),
        storeKey: "k",
        pairedByUserId: t.ana.user.id,
        executors: [],
        access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
        cli: {},
      });
      expect((await call(t.ana, "PUT", `${t.env}/target`, { runnerId })).status).toBe(200);

      const realDb = server.deps.db;
      const realTx = realDb.transaction.bind(realDb);
      const lockedSql: string[] = [];
      let archived = false;
      const spyTx = ((...args: Parameters<typeof realDb.transaction>) => {
        const [fn, config] = args;
        return (async () => {
          if (!archived) {
            archived = true;
            await realDb
              .update(schema.agents)
              .set({ archivedAt: new Date(clock), isPrimary: false })
              .where(eq(schema.agents.id, t.lia.id));
          }
          return realTx(async (tx) => {
            const wrapped = new Proxy(tx, {
              get(target, prop) {
                if (prop === "select") {
                  return (...selectArgs: Parameters<typeof tx.select>) => {
                    const builder = Reflect.apply(target.select, target, selectArgs) as {
                      from: (...a: unknown[]) => {
                        where: (...b: unknown[]) => { for?: (mode: string) => unknown };
                      };
                    };
                    const origFrom = builder.from.bind(builder);
                    builder.from = (...fromArgs: unknown[]) => {
                      const fromQ = origFrom(...fromArgs);
                      const origWhere = fromQ.where.bind(fromQ);
                      fromQ.where = (...whereArgs: unknown[]) => {
                        const whereQ = origWhere(...whereArgs);
                        const origFor = whereQ.for?.bind(whereQ);
                        if (origFor) {
                          whereQ.for = (mode: string) => {
                            lockedSql.push(mode);
                            return origFor(mode);
                          };
                        }
                        return whereQ;
                      };
                      return fromQ;
                    };
                    return builder;
                  };
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            return fn(wrapped);
          }, config);
        })();
      }) as typeof realDb.transaction;

      server.deps.db = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "transaction") return spyTx;
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      try {
        const res = await t.toCloud();
        expect({ status: res.status, code: res.body.error?.code }).toEqual({
          status: 409,
          code: "agent.archived",
        });
      } finally {
        server.deps.db = realDb;
      }
      expect(archived).toBe(true);
      expect(lockedSql).toContain("no key update");
      const [agentRow] = await realDb.select().from(schema.agents).where(eq(schema.agents.id, t.lia.id));
      expect(agentRow?.environmentId).toBe(runnerId);
      const [envRow] = await realDb
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(envRow?.cloud).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "PR #185 finding 2: cloudUsageOf reads session and usage from one REPEATABLE READ READ ONLY snapshot without double-counting",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await exec(t, "true");
      clock += 5 * MIN;
      // Simulate a stop that already flipped status so closeCloud can pause and bill the open session.
      await server.deps.db
        .update(agentEnvironments)
        .set({ status: "stopped" })
        .where(eq(agentEnvironments.agentId, t.lia.id));

      const realDb = server.deps.db;
      const txConfigs: unknown[] = [];
      const readSnapshotTables = new Set<string>();
      let closedBetweenReads = false;
      const tableNameOf = (table: unknown) => {
        try {
          return getTableName(table as Parameters<typeof getTableName>[0]);
        } catch {
          return "";
        }
      };

      const wrapDb = (target: typeof realDb): typeof realDb =>
        new Proxy(target, {
          get(obj, prop) {
            if (prop === "transaction") {
              return async (
                fn: (tx: Parameters<Parameters<typeof realDb.transaction>[0]>[0]) => Promise<unknown>,
                config?: Parameters<typeof realDb.transaction>[1],
              ) => {
                txConfigs.push(config ?? null);
                const isSnap =
                  config?.isolationLevel === "repeatable read" && config?.accessMode === "read only";
                if (isSnap && !closedBetweenReads) {
                  closedBetweenReads = true;
                  await closeCloud(server.deps, t.lia.id, "pause");
                }
                return realDb.transaction((tx) => {
                  const proxyTx = new Proxy(tx, {
                    get(tObj, tProp) {
                      if (tProp === "select") {
                        return (...args: Parameters<typeof tx.select>) => {
                          const q = Reflect.apply(tObj.select, tObj, args) as {
                            from: (table: unknown, ...a: unknown[]) => unknown;
                          };
                          const origFrom = q.from.bind(q);
                          q.from = (table: unknown, ...rest: unknown[]) => {
                            if (isSnap) readSnapshotTables.add(tableNameOf(table));
                            return origFrom(table, ...rest);
                          };
                          return q;
                        };
                      }
                      const v = Reflect.get(tObj, tProp, tObj);
                      return typeof v === "function" ? v.bind(tObj) : v;
                    },
                  });
                  return fn(proxyTx);
                }, config);
              };
            }
            const val = Reflect.get(obj, prop, obj);
            return typeof val === "function" ? val.bind(obj) : val;
          },
        });

      const view = await cloudUsageOf({ ...server.deps, db: wrapDb(realDb) }, t.workspaceId, t.lia.id);
      expect(closedBetweenReads).toBe(true);
      expect(txConfigs).toContainEqual({ isolationLevel: "repeatable read", accessMode: "read only" });
      expect(readSnapshotTables.has("agent_environments")).toBe(true);
      expect(readSnapshotTables.has("cloud_usage")).toBe(true);
      expect(view).toMatchObject({ state: "paused", usedTodayMinutes: 5, usedMonthMinutes: 5 });
      const [used] = await realDb.select().from(cloudUsage).where(eq(cloudUsage.agentId, t.lia.id));
      expect(used?.seconds).toBe(300);
    },
    SERVER_TEST_MS,
  );

  test(
    "PR #185 finding 3: settle bills up to the deadline actually applied to the provider when cloudIdleMinutes changes",
    async () => {
      // Lowering cloudIdleMinutes from 10 to 2 mid-session: VM stays alive until T0+10m and is billed 10m.
      const lower = await setup();
      await lower.settings({ enabled: true, cloudIdleMinutes: 10 });
      await lower.toCloud();
      await exec(lower, "true");
      const lowerId = await machineOf(lower.lia.id);
      const lowerPauseAt = cloud.vms.get(lowerId)?.pauseAt;
      expect(lowerPauseAt).toBe(clock + 10 * MIN);
      await lower.settings({ cloudIdleMinutes: 2 });
      clock += 3 * MIN;
      expect(await lower.usage()).toMatchObject({ state: "running", usedMonthMinutes: 3 });
      clock += 9 * MIN;
      expect(await lower.usage()).toMatchObject({ state: "paused", usedMonthMinutes: 10 });
      const [lowerUsed] = await server.deps.db
        .select()
        .from(cloudUsage)
        .where(eq(cloudUsage.agentId, lower.lia.id));
      expect(lowerUsed?.seconds).toBe(600);

      // Raising cloudIdleMinutes from 2 to 10 mid-session: VM paused at T0+2m and is billed 2m.
      const raise = await setup();
      await raise.settings({ enabled: true, cloudIdleMinutes: 2 });
      await raise.toCloud();
      await exec(raise, "true");
      const raiseId = await machineOf(raise.lia.id);
      expect(cloud.vms.get(raiseId)?.pauseAt).toBe(clock + 2 * MIN);
      await raise.settings({ cloudIdleMinutes: 10 });
      clock += 5 * MIN;
      expect(await raise.usage()).toMatchObject({ state: "paused", usedMonthMinutes: 2 });
      const [raiseUsed] = await server.deps.db
        .select()
        .from(cloudUsage)
        .where(eq(cloudUsage.agentId, raise.lia.id));
      expect(raiseUsed?.seconds).toBe(120);
    },
    SERVER_TEST_MS,
  );

  test(
    "PR #185 S1: strips NUL bytes before emitting run.tool_terminal and storing run_events.data",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const emitted: { chunk: string; offset: number }[] = [];
      const origToChannel = server.deps.hub.toChannel.bind(server.deps.hub);
      server.deps.hub.toChannel = (channelId, event, opts) => {
        if (event.type === "run.tool_terminal" && typeof event.chunk === "string") {
          emitted.push({ chunk: event.chunk, offset: Number(event.offset) });
        }
        return origToChannel(channelId, event, opts);
      };
      // The Principal Agent does not receive cloudToolsFor in chat turns; invoke the real runtime toolTerminal
      // callback and tool_result persistence path with NUL-bearing binary output.
      const runSpy = spyOn(runtimeTools, "runTool").mockImplementation(async (ctx) => {
        ctx.toolTerminal("hi\0there");
        ctx.toolTerminal("\0\0");
        ctx.toolTerminal("!");
        return { content: "hi\0there!", isError: false };
      });
      let events: (typeof runEvents.$inferSelect)[] = [];
      let messageId = "";
      try {
        messageId = await t.say(`@${t.lia.handle} [[tool:list_bases {}]]`);
        events = await t.eventsOf(messageId);
      } finally {
        runSpy.mockRestore();
        server.deps.hub.toChannel = origToChannel;
      }
      const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId));
      expect(run?.status).toBe("done");
      expect(emitted).toEqual([
        { chunk: "hithere", offset: 0 },
        { chunk: "!", offset: 7 },
      ]);
      const step = events.findLast((e) => e.kind === "tool_result");
      expect(String(step?.data.terminal ?? "")).toBe("hithere!");
      expect(String(step?.data.terminal ?? "").includes("\0")).toBe(false);
      expect(String(step?.data.content ?? "")).toBe("hithere!");
      expect(String(step?.data.content ?? "").includes("\0")).toBe(false);
    },
    SERVER_TEST_MS,
  );

  test(
    "BLOCKER 1: cloudUsageOf serializes behind an in-flight admission keepAlive and never closes the session early",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await exec(t, "true");
      const id = await machineOf(t.lia.id);
      const t0 = clock;
      clock = t0 + 9 * MIN;

      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let blockedOnce = false;
      const origKeepAlive = cloud.keepAlive.bind(cloud);
      const spy = spyOn(cloud, "keepAlive").mockImplementation(async (sbxId, idleMs) => {
        if (!blockedOnce) {
          blockedOnce = true;
          // Apply on provider at T0+9m, then delay the response past T0+10m while `cloudUsageOf` races in.
          const res = await origKeepAlive(sbxId, idleMs);
          entered.resolve();
          await gate.promise;
          return res;
        }
        return origKeepAlive(sbxId, idleMs);
      });
      try {
        const op = exec(t, "echo admitted");
        await entered.promise;
        // Deadline expires while `keepAlive` is still in flight and `inflight` is still 0.
        clock = t0 + 11 * MIN;
        let usageSettled = false;
        const usagePromise = cloudUsageOf(server.deps, t.workspaceId, t.lia.id).then((res) => {
          usageSettled = true;
          return res;
        });
        await Bun.sleep(30);
        // Without `oneAtATime` on `cloudUsageOf`, this settles early and closes the session!
        expect(usageSettled).toBe(false);
        const [midRow] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, t.lia.id));
        expect(midRow?.cloudSince).not.toBeNull();
        expect(
          await server.deps.db.select().from(cloudUsage).where(eq(cloudUsage.agentId, t.lia.id)),
        ).toEqual([]);

        gate.resolve();
        const [opResult, view] = await Promise.all([op, usagePromise]);
        expect(opResult.stdout).toContain("admitted");
        expect(view).toMatchObject({ state: "running", usedMonthMinutes: 11 });
        expect(cloud.stateOf(id)).toBe("running");

        // After the session finally idles out past T0 + 11m + 10m = T0 + 21m, exact minutes are billed once.
        clock = t0 + 25 * MIN;
        expect(await t.usage()).toMatchObject({ state: "paused", usedMonthMinutes: 21 });
        const [used] = await server.deps.db.select().from(cloudUsage).where(eq(cloudUsage.agentId, t.lia.id));
        expect(used?.seconds).toBe(21 * 60);
      } finally {
        gate.resolve();
        spy.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "BLOCKER 2: cloudPauseAt is persisted across fresh deps/restarts when cloudIdleMinutes changes, with legacy null fallback",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      const t0 = clock;
      await exec(t, "true");
      const [afterOpen] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(afterOpen?.cloudPauseAt?.getTime()).toBe(t0 + 10 * MIN);

      // Lower idle minutes mid-session and read through a brand-new deps object (simulating process restart).
      await t.settings({ cloudIdleMinutes: 2 });
      const restartedDeps = { ...server.deps };
      clock = t0 + 3 * MIN;
      expect(await cloudUsageOf(restartedDeps, t.workspaceId, t.lia.id)).toMatchObject({
        state: "running",
        usedMonthMinutes: 3,
      });
      clock = t0 + 12 * MIN;
      expect(await cloudUsageOf(restartedDeps, t.workspaceId, t.lia.id)).toMatchObject({
        state: "paused",
        usedMonthMinutes: 10,
      });
      const [afterClose] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(afterClose?.cloudPauseAt).toBeNull();
      expect(afterClose?.cloudSince).toBeNull();

      // Legacy row with cloudPauseAt = null falls back to cloudSeenAt + idleMs.
      const legacy = await setup();
      await legacy.settings({ enabled: true, cloudIdleMinutes: 4 });
      await legacy.toCloud();
      const legacyStart = clock;
      await exec(legacy, "true");
      await server.deps.db
        .update(agentEnvironments)
        .set({ cloudPauseAt: null, cloudSince: new Date(legacyStart), cloudSeenAt: new Date(legacyStart) })
        .where(eq(agentEnvironments.agentId, legacy.lia.id));
      clock = legacyStart + 5 * MIN;
      expect(await cloudUsageOf({ ...server.deps }, legacy.workspaceId, legacy.lia.id)).toMatchObject({
        state: "paused",
        usedMonthMinutes: 4,
      });
    },
    SERVER_TEST_MS,
  );

  test(
    "BLOCKER 3: E2BProvider never calls Sandbox.connect without an explicit capped timeoutMs",
    async () => {
      const connectCalls: { id: string; opts: Record<string, unknown> }[] = [];
      const setTimeoutCalls: { id: string; ms: number }[] = [];
      const fakeSbx = {
        sandboxId: "sbx_cap",
        commands: {
          run: async () => ({
            exitCode: 0,
            stdout: "X=1\nY=2\n",
            stderr: "",
            disconnect: async () => {},
            kill: async () => true,
            wait: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          }),
        },
        files: {
          read: async () =>
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("ok"));
                controller.close();
              },
            }),
          getInfo: async () => ({ size: 2 }),
          write: async () => {},
          list: async () => [],
          exists: async () => false,
        },
      } as unknown as Awaited<ReturnType<E2BSdk["Sandbox"]["connect"]>>;
      const sdk: E2BSdk = {
        ALL_TRAFFIC: "0.0.0.0/0",
        Sandbox: {
          create: async () => fakeSbx,
          connect: async (id, opts) => {
            connectCalls.push({ id, opts });
            return fakeSbx;
          },
          setTimeout: async (id, ms) => {
            setTimeoutCalls.push({ id, ms });
          },
          updateNetwork: async () => {},
          betaPause: async () => true,
          kill: async () => true,
        },
      };

      // Fresh provider (simulating restart with empty handle cache) and 1 minute remaining budget.
      const p1 = new E2BProvider(sdk, { apiKey: "e2b_cap_key", template: "desktop", now: () => clock });
      await p1.call("sbx_cap", "exec", { command: "echo hi" }, { connectTimeoutMs: 60_000 });
      expect(connectCalls[0]).toEqual({ id: "sbx_cap", opts: { apiKey: "e2b_cap_key", timeoutMs: 60_000 } });
      expect(setTimeoutCalls[0]).toEqual({ id: "sbx_cap", ms: 60_000 });

      // Direct read without connectTimeoutMs still passes an explicit bounded timeoutMs (never undefined).
      const p2 = new E2BProvider(sdk, { apiKey: "e2b_cap_key", template: "desktop", now: () => clock });
      await p2.call("sbx_cap", "read", { path: "a.txt" }, {});
      expect(connectCalls[1]?.opts.timeoutMs).toBe(60_000);

      // Exhausted budget refuses before calling Sandbox.connect.
      const p3 = new E2BProvider(sdk, { apiKey: "e2b_cap_key", template: "desktop", now: () => clock });
      const beforeExhausted = connectCalls.length;
      await expect(
        p3.call(
          "sbx_cap",
          "write",
          { path: "a.txt", content: "x", encoding: "utf8", append: false },
          {
            connectTimeoutMs: 0,
          },
        ),
      ).rejects.toThrow("no time left");
      expect(connectCalls.length).toBe(beforeExhausted);

      // resume also caps an already-running sandbox via setTimeout.
      const p4 = new E2BProvider(sdk, { apiKey: "e2b_cap_key", template: "desktop", now: () => clock });
      expect(await p4.resume("sbx_cap", 45_000)).toBe(true);
      expect(connectCalls.at(-1)?.opts.timeoutMs).toBe(45_000);
      expect(setTimeoutCalls.at(-1)).toEqual({ id: "sbx_cap", ms: 45_000 });
    },
    SERVER_TEST_MS,
  );

  test(
    "BLOCKER 4: tightening network reconciles active sandboxes immediately, kills paused sandboxes on resume, and fails closed even while busy",
    async () => {
      // (a) Running machine in `open` -> workspace switches to `off` -> paused immediately.
      const t = await setup();
      await t.settings({ enabled: true, network: "open" });
      await t.toCloud();
      await exec(t, "echo open-ok");
      const firstId = await machineOf(t.lia.id);
      expect(cloud.stateOf(firstId)).toBe("running");
      expect((await t.settings({ network: "off" })).status).toBe(200);
      expect(cloud.stateOf(firstId)).toBe("paused");
      expect((await t.usage()).state).toBe("paused");

      // (b) Paused machine in `open`, policy is now `off` -> next admission kills & recreates with `off` (never resumes).
      const beforeLog = cloud.log.length;
      const recreated = await exec(t, "echo fresh-off");
      const secondId = await machineOf(t.lia.id);
      expect(secondId).not.toBe(firstId);
      const delta = cloud.log.slice(beforeLog);
      expect(delta).toContain(`kill ${firstId}`);
      expect(delta).not.toContain(`resume ${firstId}`);
      expect(cloud.vms.get(secondId)?.network).toEqual({ mode: "off", domains: [] });
      expect(recreated.stderr).toContain("new network policy");

      // (c) Removing an allowed domain on a running allowlist machine reconciles immediately.
      await t.settings({ network: "allowlist", permittedDomains: [] });
      const nrId = newId("nr");
      await server.deps.db.insert(networkRequests).values({
        id: nrId,
        workspaceId: t.workspaceId,
        agentId: t.lia.id,
        domain: "api.example.com",
        status: "allowed",
        context: "curl",
        decidedBy: t.ana.user.id,
        decidedAt: new Date(clock),
        createdAt: new Date(clock),
      });
      await exec(t, "echo with-domain");
      const allowId = await machineOf(t.lia.id);
      expect(cloud.stateOf(allowId)).toBe("running");
      expect((await call(t.ana, "DELETE", `${t.w}/network-requests/${nrId}`)).status).toBe(200);
      expect(cloud.stateOf(allowId)).toBe("paused");

      // (d) setNetwork failure ALWAYS pauses fail-closed even when another op is in flight (`busy === true`).
      await t.settings({ network: "allowlist", permittedDomains: ["ok.example.com"] });
      const slowBefore = execCount();
      const longOp = exec(t, "sleep 0.2");
      await execStarted(slowBefore);
      const activeId = await machineOf(t.lia.id);
      expect(cloud.stateOf(activeId)).toBe("running");
      cloud.refusing.add("network");
      try {
        await expect(exec(t, "echo must-fail")).rejects.toThrow("provider unavailable");
      } finally {
        cloud.refusing.delete("network");
      }
      expect(cloud.stateOf(activeId)).toBe("paused");
      await Promise.allSettled([longOp]);
    },
    SERVER_TEST_MS,
  );

  test(
    "BLOCKER 5: real execute_code strips NUL bytes before settleEffect and approval persistence without mocking runTool",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const tools = await cloudToolsFor({ deps: server.deps, agent: t.lia });
      const run = await toolRun(server, {
        workspaceId: t.workspaceId,
        agent: t.lia,
        channelId: t.general,
        asker: t.ana,
        tools,
      });

      // Routine persistence (`settleEffect` -> `effect_keys.output`).
      const effectKey = `routine:${newId("rr")}`;
      const routineOut = await run.call("execute_code", { command: "printf 'ok\\0done'" }, { effectKey });
      expect(routineOut.isError).toBe(false);
      expect(routineOut.content).toContain("okdone");
      expect(routineOut.content).not.toContain("\0");
      const [ek] = await server.deps.db
        .select()
        .from(effectKeys)
        .where(eq(effectKeys.workspaceId, t.workspaceId));
      expect(ek?.status).toBe("done");
      expect(ek?.output?.content).toContain("okdone");
      expect(ek?.output?.content).not.toContain("\0");

      // Approval persistence (`approvals.result` + `approvals.trail`).
      await t.settings({ requireApproval: true });
      const runWithApproval = async (command: string) => {
        let apvId = "";
        const res = await run.call(
          "execute_code",
          { command },
          {
            requestApproval: async (req) => {
              apvId = newId("apv");
              await server.deps.db.insert(approvals).values({
                id: apvId,
                workspaceId: t.workspaceId,
                agentId: t.lia.id,
                channelId: t.general,
                threadId: null,
                runId: newId("run"),
                tool: req.tool,
                scope: req.card.scope ?? `tool:${req.tool}`,
                title: req.preview.title,
                detail: req.preview.body ?? "",
                effect: req.effect,
                gateReason: req.gateReason,
                flags: [],
                preview: req.preview,
                input: req.input,
                payloadHash: req.payloadHash,
                editable: req.editable,
                requesterUserId: t.ana.user.id,
                expiresAt: new Date(clock + 60 * MIN),
                trail: [],
              });
              return { id: apvId, decision: "approved" as const, reason: null, byName: t.ana.user.name };
            },
            settleApproval: async (id, result) => {
              const done = new Date(clock);
              const entry = result.ok
                ? trailEntry(done, "executed", "Done")
                : trailEntry(done, "failed", "Failed", { error: result.text.slice(0, 200) });
              await server.deps.db
                .update(approvals)
                .set({ appliedAt: done, result, trail: [entry] })
                .where(eq(approvals.id, id));
            },
          },
        );
        const [row] = await server.deps.db.select().from(approvals).where(eq(approvals.id, apvId));
        return { res, row };
      };

      const okApv = await runWithApproval("printf 'ok\\0approved'");
      expect(okApv.res.isError).toBe(false);
      expect(okApv.row?.result?.text).toContain("okapproved");
      expect(okApv.row?.result?.text).not.toContain("\0");

      const errApv = await runWithApproval("printf 'bad\\0err' >&2; exit 1");
      expect(errApv.res.isError).toBe(true);
      expect(errApv.row?.result?.text).toContain("baderr");
      expect(errApv.row?.result?.text).not.toContain("\0");
      expect(JSON.stringify(errApv.row?.trail ?? [])).not.toContain("\\u0000");
    },
    SERVER_TEST_MS,
  );

  test(
    "SF1 & SF2: admission revalidates snapshot row/signal, cleans deadlines on failure, and bills ambiguous resume worst-case",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();

      // SF1: aborted signal refuses before creating any sandbox.
      const ac = new AbortController();
      ac.abort();
      const beforeCreate = cloud.log.length;
      await expect(
        cloudCall(server.deps, {
          workspaceId: t.workspaceId,
          agentId: t.lia.id,
          op: "exec",
          args: { command: "echo aborted" },
          signal: ac.signal,
        }),
      ).rejects.toThrow("stopped before");
      expect(cloud.log.length).toBe(beforeCreate);

      // SF1: row removed between initial read and usageSnapshot refuses instead of falling back to stale `found`.
      const realDb = server.deps.db;
      let stoppedBetween = false;
      const racingDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "transaction") {
            return async (
              fn: (tx: Parameters<Parameters<typeof realDb.transaction>[0]>[0]) => Promise<unknown>,
              config?: Parameters<typeof realDb.transaction>[1],
            ) => {
              if (
                !stoppedBetween &&
                config?.isolationLevel === "repeatable read" &&
                config?.accessMode === "read only"
              ) {
                stoppedBetween = true;
                await realDb
                  .update(agentEnvironments)
                  .set({ cloud: false })
                  .where(eq(agentEnvironments.agentId, t.lia.id));
              }
              return target.transaction(fn, config);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      await expect(
        cloudCall(
          { ...server.deps, db: racingDb },
          {
            workspaceId: t.workspaceId,
            agentId: t.lia.id,
            op: "exec",
            args: { command: "echo stale" },
          },
        ),
      ).rejects.toThrow("no environment");
      expect(stoppedBetween).toBe(true);
      await realDb
        .update(agentEnvironments)
        .set({ cloud: true })
        .where(eq(agentEnvironments.agentId, t.lia.id));

      // SF2: failed long create cleans up `deadlines`, so a subsequent shorter op gets idleMinutes (not 30m).
      const createSpy = spyOn(cloud, "create").mockRejectedValueOnce(new Error("create boom"));
      try {
        await expect(exec(t, "echo fail-create", 30 * MIN)).rejects.toThrow("create boom");
      } finally {
        createSpy.mockRestore();
      }
      await exec(t, "echo short");
      const id = await machineOf(t.lia.id);
      expect(cloud.vms.get(id)?.pauseAt).toBe(clock + 10 * MIN);

      // SF2: ambiguous resume failure where pause also fails records worst-case billing window.
      await closeCloud(server.deps, t.lia.id, "pause");
      await server.deps.db
        .update(agentEnvironments)
        .set({ cloudSince: null, cloudPauseAt: null })
        .where(eq(agentEnvironments.agentId, t.lia.id));
      const tResume = clock;
      const resumeSpy = spyOn(cloud, "resume").mockRejectedValueOnce(new Error("resume timeout"));
      cloud.refusing.add("pause");
      try {
        await expect(exec(t, "echo ambig", 15 * MIN)).rejects.toThrow("resume timeout");
      } finally {
        cloud.refusing.delete("pause");
        resumeSpy.mockRestore();
      }
      const [ambigRow] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(ambigRow?.cloudSince?.getTime()).toBe(tResume);
      // `cloudCall` adds EXEC_MARGIN_MS (1m) to exec's timeoutMs (15m + 1m = 16m).
      expect(ambigRow?.cloudPauseAt?.getTime()).toBe(tResume + 16 * MIN);
    },
    SERVER_TEST_MS,
  );

  test(
    "SF3: E2BProvider redacts apiKey from SDK errors and nested causes on every operation",
    async () => {
      const sampleVal = ["provider", "redacted", "value"].join("-");
      const sampleB64 = Buffer.from(sampleVal).toString("base64");
      const leaky = () =>
        new Error(`HTTP 500 for ${sampleVal}`, {
          cause: new Error(`bearer ${sampleB64}`),
        });
      const sdk: E2BSdk = {
        ALL_TRAFFIC: "0.0.0.0/0",
        Sandbox: {
          create: async () => {
            throw leaky();
          },
          connect: async () => {
            throw leaky();
          },
          setTimeout: async () => {
            throw leaky();
          },
          updateNetwork: async () => {
            throw leaky();
          },
          betaPause: async () => {
            throw leaky();
          },
          kill: async () => {
            throw leaky();
          },
        },
      };
      const p = new E2BProvider(sdk, { apiKey: sampleVal, template: "desktop" });
      const attempts = [
        p.create({ idleMs: 60_000, network: { mode: "off", domains: [] }, metadata: {} }),
        p.resume("sbx_1", 60_000),
        p.keepAlive("sbx_1", 60_000),
        p.setNetwork("sbx_1", { mode: "off", domains: [] }),
        p.pause("sbx_1"),
        p.kill("sbx_1"),
        p.call("sbx_1", "exec", { command: "true" }, { connectTimeoutMs: 60_000 }),
      ];
      for (const promise of attempts) {
        const err = await promise.catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain("[redacted]");
        expect(err.message).not.toContain(sampleVal);
        expect(err.message).not.toContain(sampleB64);
        expect(err.stack ?? "").not.toContain(sampleVal);
        expect(err.cause).toBeUndefined();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 BLOCKER 1: tightening network while provider.create is blocked reconciles and never executes under old open policy",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, network: "open" });
      await t.toCloud();
      const gate = Promise.withResolvers<void>();
      cloud.creating = gate.promise;
      let createCalls = 0;
      const origCreate = cloud.create.bind(cloud);
      const createSpy = spyOn(cloud, "create").mockImplementation(async (input) => {
        createCalls++;
        if (createCalls === 1) return origCreate(input);
        // Only the first create blocks behind the barrier; the replacement under `off` finishes immediately.
        cloud.creating = null;
        return origCreate(input);
      });
      const beforeLog = cloud.log.length;
      try {
        const opPromise = exec(t, "echo never-open");
        await waitFor(async () => cloud.waitingToCreate === 1);
        let settingsSettled = false;
        const settingsPromise = t.settings({ network: "off" }).then((res) => {
          settingsSettled = true;
          return res;
        });
        // Wait until the workspace policy update commits to DB before releasing the blocked create.
        await waitFor(async () => {
          const [p] = await server.deps.db
            .select({ network: sandboxPolicies.network })
            .from(sandboxPolicies)
            .where(eq(sandboxPolicies.workspaceId, t.workspaceId));
          return p?.network === "off";
        });
        await Bun.sleep(30);
        // reconcileWorkspaceCloudNetwork must include rows with cloudSandboxId IS NULL and wait behind oneAtATime.
        expect(settingsSettled).toBe(false);
        gate.resolve();
        const [opRes, settingsRes] = await Promise.all([opPromise, settingsPromise]);
        expect(settingsRes.status).toBe(200);
        expect(opRes.stdout).toContain("never-open");
        expect(opRes.stderr).toContain("new network policy");
      } finally {
        cloud.creating = null;
        gate.resolve();
        createSpy.mockRestore();
      }
      const delta = cloud.log.slice(beforeLog);
      const createdIds = delta.filter((l) => l.startsWith("create ")).map((l) => l.slice("create ".length));
      expect(createdIds.length).toBe(2);
      const [firstId, secondId] = createdIds as [string, string];
      expect(delta).toContain(`kill ${firstId}`);
      expect(delta).not.toContain(`exec ${firstId}`);
      expect(delta).toContain(`exec ${secondId}`);
      expect(cloud.vms.get(secondId)?.network).toEqual({ mode: "off", domains: [] });
      expect(await machineOf(t.lia.id)).toBe(secondId);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 BLOCKER 2: ambiguous widening invalidates cloudNetwork and legacy null cloudNetwork forces replacement",
    async () => {
      // (a) off -> ambiguous widening to open -> workspace reverts to off -> next exec must kill & recreate.
      const t = await setup();
      await t.settings({ enabled: true, network: "off" });
      await t.toCloud();
      await exec(t, "echo initial-off");
      const firstId = await machineOf(t.lia.id);
      const origSetNetwork = cloud.setNetwork.bind(cloud);
      const setNetSpy = spyOn(cloud, "setNetwork").mockImplementationOnce(async (id, net) => {
        // Simulate the provider applying `open` before the response fails ambiguously.
        await origSetNetwork(id, net);
        throw new Error("network update timed out");
      });
      try {
        await expect(t.settings({ network: "open" })).resolves.toMatchObject({ status: 200 });
      } finally {
        setNetSpy.mockRestore();
      }
      const [afterAmbiguous] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(afterAmbiguous?.cloudNetwork).toBeNull();
      expect(cloud.stateOf(firstId)).toBe("paused");
      expect(cloud.vms.get(firstId)?.network).toEqual({ mode: "open", domains: [] });

      // Revert workspace back to `off`: kills the unknown sandbox immediately and never resumes it.
      const beforeReExec = cloud.log.length;
      expect((await t.settings({ network: "off" })).status).toBe(200);
      expect(cloud.stateOf(firstId)).toBe("gone");
      await exec(t, "echo safe-off");
      const secondId = await machineOf(t.lia.id);
      const delta = cloud.log.slice(beforeReExec);
      expect(secondId).not.toBe(firstId);
      expect(delta).toContain(`kill ${firstId}`);
      expect(delta).not.toContain(`resume ${firstId}`);
      expect(delta).not.toContain(`exec ${firstId}`);
      expect(cloud.vms.get(secondId)?.network).toEqual({ mode: "off", domains: [] });

      // (b) Running legacy machine with cloudNetwork = null under `off` and `allowlist` is replaced, never reused.
      for (const policy of [
        { network: "off" as const, permittedDomains: [] },
        { network: "allowlist" as const, permittedDomains: ["ok.example.com"] },
      ]) {
        const legacy = await setup();
        await legacy.settings({ enabled: true, ...policy });
        await legacy.toCloud();
        await exec(legacy, "echo seed");
        const oldId = await machineOf(legacy.lia.id);
        expect(cloud.stateOf(oldId)).toBe("running");
        await server.deps.db
          .update(agentEnvironments)
          .set({ cloudNetwork: null })
          .where(eq(agentEnvironments.agentId, legacy.lia.id));
        const beforeLegacy = cloud.log.length;
        const keptAlive: string[] = [];
        const origKeepAlive = cloud.keepAlive.bind(cloud);
        const keepSpy = spyOn(cloud, "keepAlive").mockImplementation(async (sbxId, idleMs) => {
          keptAlive.push(sbxId);
          return origKeepAlive(sbxId, idleMs);
        });
        let out: Awaited<ReturnType<typeof exec>>;
        try {
          out = await exec(legacy, "echo recreated");
        } finally {
          keepSpy.mockRestore();
        }
        const newIdVal = await machineOf(legacy.lia.id);
        const legDelta = cloud.log.slice(beforeLegacy);
        expect(newIdVal).not.toBe(oldId);
        expect(keptAlive).not.toContain(oldId);
        expect(legDelta).toContain(`kill ${oldId}`);
        expect(legDelta).not.toContain(`exec ${oldId}`);
        expect(out.stderr).toContain("new network policy");
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 BLOCKER 4: failed DB persist after resume pauses/kills sandbox, and active replacement avoids billing overlap",
    async () => {
      // (a) DB write failure right after provider.resume pauses sandbox (and falls back to kill if pause fails).
      const seedPaused = async () => {
        const t = await setup();
        await t.settings({ enabled: true, cloudIdleMinutes: 10 });
        await t.toCloud();
        await exec(t, "echo seed");
        const id = await machineOf(t.lia.id);
        await server.deps.db
          .update(agentEnvironments)
          .set({ status: "stopped" })
          .where(eq(agentEnvironments.agentId, t.lia.id));
        await closeCloud(server.deps, t.lia.id, "pause");
        await server.deps.db
          .update(agentEnvironments)
          .set({ status: "running" })
          .where(eq(agentEnvironments.agentId, t.lia.id));
        expect(cloud.stateOf(id)).toBe("paused");
        return { t, id };
      };

      const makeFailingDb = () => {
        const realDb = server.deps.db;
        return new Proxy(realDb, {
          get(target, prop) {
            if (prop === "update") {
              return (...args: Parameters<typeof realDb.update>) => {
                const q = Reflect.apply(target.update, target, args) as {
                  set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
                };
                const origSet = q.set.bind(q);
                q.set = (vals: Record<string, unknown>) => {
                  const sQ = origSet(vals);
                  if (vals && "cloudSince" in vals && vals.cloudSince !== null) {
                    sQ.where = async () => {
                      throw new Error("db persist failed after resume");
                    };
                  }
                  return sQ;
                };
                return q;
              };
            }
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      };

      const { t, id } = await seedPaused();
      await expect(
        cloudCall(
          { ...server.deps, db: makeFailingDb() },
          { workspaceId: t.workspaceId, agentId: t.lia.id, op: "exec", args: { command: "echo unbilled" } },
        ),
      ).rejects.toThrow("db persist failed after resume");
      expect(cloud.stateOf(id)).toBe("paused");

      // Fallback to kill when pause refuses after the post-resume DB failure.
      // Use a fresh paused sandbox because the failed attempt above already durably invalidated cloudNetwork.
      const { t: tKill, id: idKill } = await seedPaused();
      cloud.refusing.add("pause");
      try {
        await expect(
          cloudCall(
            { ...server.deps, db: makeFailingDb() },
            {
              workspaceId: tKill.workspaceId,
              agentId: tKill.lia.id,
              op: "exec",
              args: { command: "echo unbilled" },
            },
          ),
        ).rejects.toThrow("db persist failed after resume");
      } finally {
        cloud.refusing.delete("pause");
      }
      expect(cloud.stateOf(idKill)).toBe("gone");

      // (b) Active replacement when clock advances between admission start (t1) and closeNow (t2): zero overlap
      // and remaining budget caps the replacement deadline.
      const r = await setup();
      await r.settings({ enabled: true, cloudIdleMinutes: 10, network: "open" });
      await r.toCloud();
      await call(r.ana, "PUT", `${r.env}/cloud`, { monthlyMinutes: 10 });
      const t0 = clock;
      await exec(r, "echo open");
      const oldId = await machineOf(r.lia.id);
      // Advance to t1 = T0 + 5m and flip DB policy directly to `off` so admission replaces the active sandbox.
      clock = t0 + 5 * MIN;
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "off" })
        .where(eq(sandboxPolicies.workspaceId, r.workspaceId));
      const origKill = cloud.kill.bind(cloud);
      const origCall = cloud.call.bind(cloud);
      let midRow: typeof agentEnvironments.$inferSelect | undefined;
      let midVmPauseAt: number | undefined;
      let midId = "";
      const killSpy = spyOn(cloud, "kill").mockImplementationOnce(async (sbxId) => {
        // Simulate kill taking 2 minutes: t2 = T0 + 7m.
        clock = t0 + 7 * MIN;
        return origKill(sbxId);
      });
      const callSpy = spyOn(cloud, "call").mockImplementationOnce(async (sbxId, op, args, opts) => {
        midId = sbxId;
        [midRow] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, r.lia.id));
        midVmPauseAt = cloud.vms.get(sbxId)?.pauseAt;
        // Let the replacement run for 1 minute (T0 + 7m -> T0 + 8m) before endOp closes it.
        clock = t0 + 8 * MIN;
        return origCall(sbxId, op, args, opts);
      });
      try {
        await exec(r, "echo replaced");
      } finally {
        killSpy.mockRestore();
        callSpy.mockRestore();
      }
      const newIdVal = await machineOf(r.lia.id);
      expect(newIdVal).toBe(midId);
      expect(newIdVal).not.toBe(oldId);
      expect(midRow?.cloudSince?.getTime()).toBe(t0 + 7 * MIN);
      expect(midRow?.cloudPauseAt?.getTime()).toBe(t0 + 10 * MIN);
      expect(midVmPauseAt).toBe(t0 + 10 * MIN);

      // Total billed is [T0, T0+7m] + [T0+7m, T0+8m] = 8 minutes (480s), zero overlap.
      expect(await r.usage()).toMatchObject({ state: "paused", usedMonthMinutes: 8 });
      const [finalUsed] = await server.deps.db
        .select()
        .from(cloudUsage)
        .where(eq(cloudUsage.agentId, r.lia.id));
      expect(finalUsed?.seconds).toBe(8 * 60);
    },
    SERVER_TEST_MS,
  );

  test(
    "R2 Blocker 5: truncating after storableText never leaves a lone surrogate in terminal, approval trail, or cut()",
    async () => {
      // Check cut() when a 4-byte emoji straddles TOOL_OUTPUT_MAX (19999..20000).
      const cutInput = `${"a".repeat(runtimeTools.TOOL_OUTPUT_MAX - 1)}😀tail`;
      const cutOut = runtimeTools.cut(cutInput);
      expect(isStorable(cutOut)).toBe(true);
      expect(cutOut.endsWith("\n[…cut]")).toBe(true);

      // Check real runtime toolTerminal (at TERMINAL_MAX boundary) and settleApproval (at 200-char boundary)
      // persisted into PGlite JSONB columns.
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const apvId = newId("apv");
      await server.deps.db.insert(approvals).values({
        id: apvId,
        workspaceId: t.workspaceId,
        agentId: t.lia.id,
        channelId: t.general,
        threadId: null,
        runId: newId("run"),
        tool: "execute_code",
        scope: "tool:execute_code",
        title: "emoji boundary",
        detail: "",
        effect: "K2",
        gateReason: "policy",
        flags: [],
        preview: { title: "emoji boundary", body: "" },
        input: {},
        payloadHash: "h",
        editable: [],
        requesterUserId: t.ana.user.id,
        expiresAt: new Date(clock + 60 * MIN),
        trail: [],
      });
      const runSpy = spyOn(runtimeTools, "runTool").mockImplementation(async (ctx) => {
        // Place emoji at indices [1, 2] so slice(-TERMINAL_MAX) starts right on the low surrogate at index 2.
        ctx.toolTerminal(`x😀${"a".repeat(TERMINAL_MAX - 1)}`);
        // Place emoji at indices [199, 200] so slice(0, 200) ends right on the high surrogate at index 199.
        await ctx.settleApproval(apvId, { ok: false, text: `${"e".repeat(199)}😀after` });
        return { content: `${"r".repeat(runtimeTools.TOOL_OUTPUT_MAX - 1)}😀end`, isError: false };
      });
      let messageId = "";
      let events: (typeof runEvents.$inferSelect)[] = [];
      try {
        messageId = await t.say(`@${t.lia.handle} [[tool:list_bases {}]]`);
        events = await t.eventsOf(messageId);
      } finally {
        runSpy.mockRestore();
      }
      const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId));
      expect(run?.status).toBe("done");
      const step = events.findLast((e) => e.kind === "tool_result");
      const terminal = String(step?.data.terminal ?? "");
      expect(terminal.length).toBe(TERMINAL_MAX);
      expect(isStorable(terminal)).toBe(true);
      expect(terminal.startsWith("\uFFFD")).toBe(true);
      const [apvRow] = await server.deps.db.select().from(approvals).where(eq(approvals.id, apvId));
      const trailErr = String(
        (apvRow?.trail?.[0] as { params?: { error?: string } } | undefined)?.params?.error ?? "",
      );
      expect(trailErr.length).toBe(200);
      expect(isStorable(trailErr)).toBe(true);
      expect(trailErr.endsWith("\uFFFD")).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 BLOCKER 1: tightening network during provider.setNetwork fails closed, kills sandbox, and never executes under open",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, network: "open" });
      await t.toCloud();
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const origSetNetwork = cloud.setNetwork.bind(cloud);
      const setNetSpy = spyOn(cloud, "setNetwork").mockImplementationOnce(async (id, net) => {
        entered.resolve();
        await gate.promise;
        return origSetNetwork(id, net);
      });
      const beforeLog = cloud.log.length;
      try {
        const opPromise = exec(t, "echo never-open");
        await entered.promise;
        let settingsSettled = false;
        const settingsPromise = t.settings({ network: "off" }).then((res) => {
          settingsSettled = true;
          return res;
        });
        await waitFor(async () => {
          const [p] = await server.deps.db
            .select({ network: sandboxPolicies.network })
            .from(sandboxPolicies)
            .where(eq(sandboxPolicies.workspaceId, t.workspaceId));
          return p?.network === "off";
        });
        await Bun.sleep(30);
        expect(settingsSettled).toBe(false);
        gate.resolve();
        await expect(opPromise).rejects.toThrow("network policy changed");
        expect((await settingsPromise).status).toBe(200);
      } finally {
        gate.resolve();
        setNetSpy.mockRestore();
      }
      const delta = cloud.log.slice(beforeLog);
      const createdId = delta.find((l) => l.startsWith("create "))?.slice("create ".length) ?? "";
      expect(createdId).not.toBe("");
      expect(delta).toContain(`kill ${createdId}`);
      expect(delta).not.toContain(`exec ${createdId}`);
      expect(cloud.stateOf(createdId)).toBe("gone");
      const [row] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(row?.cloudSandboxId).toBeNull();
      expect(row?.cloudNetwork).toBeNull();
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 BLOCKER 2: write-ahead invalidation aborts before setNetwork on DB failure and fails closed on final DB write failure",
    async () => {
      const makeInvalidateFailDb = (times: number) => {
        const realDb = server.deps.db;
        let remaining = times;
        return new Proxy(realDb, {
          get(target, prop) {
            if (prop === "update") {
              return (...args: Parameters<typeof realDb.update>) => {
                const q = Reflect.apply(target.update, target, args) as {
                  set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
                };
                const origSet = q.set.bind(q);
                q.set = (vals: Record<string, unknown>) => {
                  const sQ = origSet(vals);
                  if (
                    remaining > 0 &&
                    vals &&
                    "cloudNetwork" in vals &&
                    vals.cloudNetwork === null &&
                    !("cloudSandboxId" in vals)
                  ) {
                    sQ.where = async () => {
                      remaining--;
                      throw new Error("db invalidate failed");
                    };
                  }
                  return sQ;
                };
                return q;
              };
            }
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      };

      const origSetNet = cloud.setNetwork.bind(cloud);

      // (a) reconcileCloudNetwork: write-ahead DB failure aborts before provider.setNetwork is ever called.
      const t1 = await setup();
      await t1.settings({ enabled: true, network: "off" });
      await t1.toCloud();
      await exec(t1, "echo initial-off");
      const id1 = await machineOf(t1.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t1.workspaceId));
      let setNetCalls1 = 0;
      const spy1 = spyOn(cloud, "setNetwork").mockImplementation(async (id, net) => {
        setNetCalls1++;
        return origSetNet(id, net);
      });
      const before1 = cloud.log.length;
      try {
        expect(
          await reconcileCloudNetwork(
            { ...server.deps, db: makeInvalidateFailDb(1) },
            t1.workspaceId,
            t1.lia.id,
          ),
        ).toBe(false);
      } finally {
        spy1.mockRestore();
      }
      expect(setNetCalls1).toBe(0);
      expect(cloud.log.slice(before1)).toEqual([]);
      expect(cloud.stateOf(id1)).toBe("running");
      expect(cloud.vms.get(id1)?.network).toEqual({ mode: "off", domains: [] });
      const [row1] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t1.lia.id));
      expect(row1?.cloudNetwork).toEqual({ mode: "off", domains: [] });

      // (b) withCloud: write-ahead DB failure aborts before provider.setNetwork is ever called.
      const t2 = await setup();
      await t2.settings({ enabled: true, network: "off" });
      await t2.toCloud();
      await exec(t2, "echo initial-off-2");
      const id2 = await machineOf(t2.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t2.workspaceId));
      let setNetCalls2 = 0;
      const spy2 = spyOn(cloud, "setNetwork").mockImplementation(async (id, net) => {
        setNetCalls2++;
        return origSetNet(id, net);
      });
      const before2 = cloud.log.length;
      try {
        await expect(
          cloudCall(
            { ...server.deps, db: makeInvalidateFailDb(1) },
            { workspaceId: t2.workspaceId, agentId: t2.lia.id, op: "exec", args: { command: "echo risky" } },
          ),
        ).rejects.toThrow("db invalidate failed");
      } finally {
        spy2.mockRestore();
      }
      expect(setNetCalls2).toBe(0);
      expect(cloud.log.slice(before2)).not.toContain(`exec ${id2}`);
      expect(cloud.vms.get(id2)?.network).toEqual({ mode: "off", domains: [] });

      // (c) Final DB write failure after setNetwork succeeds leaves durable cloudNetwork: null and pauses/kills fail-closed.
      const t3 = await setup();
      await t3.settings({ enabled: true, network: "off" });
      await t3.toCloud();
      await exec(t3, "echo initial-off-3");
      const id3 = await machineOf(t3.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t3.workspaceId));
      const realDb = server.deps.db;
      const failFinalWriteDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "update") {
            return (...args: Parameters<typeof realDb.update>) => {
              const q = Reflect.apply(target.update, target, args) as {
                set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
              };
              const origSet = q.set.bind(q);
              q.set = (vals: Record<string, unknown>) => {
                const sQ = origSet(vals);
                if (vals && "cloudNetwork" in vals && vals.cloudNetwork !== null) {
                  sQ.where = async () => {
                    throw new Error("db final write failed");
                  };
                }
                return sQ;
              };
              return q;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      cloud.refusing.add("pause");
      try {
        expect(
          await reconcileCloudNetwork({ ...server.deps, db: failFinalWriteDb }, t3.workspaceId, t3.lia.id),
        ).toBe(true);
      } finally {
        cloud.refusing.delete("pause");
      }
      expect(cloud.stateOf(id3)).toBe("gone");
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 BLOCKER 3: when post-resume DB write and both pause and kill fail, worst-case billing window is persisted",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await exec(t, "echo seed");
      const id = await machineOf(t.lia.id);
      await server.deps.db
        .update(agentEnvironments)
        .set({ status: "stopped" })
        .where(eq(agentEnvironments.agentId, t.lia.id));
      await closeCloud(server.deps, t.lia.id, "pause");
      await server.deps.db
        .update(agentEnvironments)
        .set({ status: "running" })
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(cloud.stateOf(id)).toBe("paused");

      const realDb = server.deps.db;
      let failedOnce = false;
      const failFirstUpdateDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "update") {
            return (...args: Parameters<typeof realDb.update>) => {
              const q = Reflect.apply(target.update, target, args) as {
                set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
              };
              const origSet = q.set.bind(q);
              q.set = (vals: Record<string, unknown>) => {
                const sQ = origSet(vals);
                if (!failedOnce && vals && "cloudSince" in vals && vals.cloudSince !== null) {
                  failedOnce = true;
                  sQ.where = async () => {
                    throw new Error("db persist failed once after resume");
                  };
                }
                return sQ;
              };
              return q;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      const tResume = clock;
      cloud.refusing.add("pause");
      cloud.refusing.add("kill");
      try {
        await expect(
          cloudCall(
            { ...server.deps, db: failFirstUpdateDb },
            {
              workspaceId: t.workspaceId,
              agentId: t.lia.id,
              op: "exec",
              args: { command: "echo running-unbilled" },
              timeoutMs: 15 * MIN,
            },
          ),
        ).rejects.toThrow("db persist failed once after resume");
      } finally {
        cloud.refusing.delete("pause");
        cloud.refusing.delete("kill");
      }
      expect(failedOnce).toBe(true);
      expect(cloud.stateOf(id)).toBe("running");

      const [row] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, t.lia.id));
      expect(row?.cloudSince?.getTime()).toBe(tResume);
      expect(row?.cloudSeenAt?.getTime()).toBe(tResume);
      expect(row?.cloudPauseAt?.getTime()).toBe(tResume + 16 * MIN);
      expect(row?.cloudNetwork).toBeNull();

      clock = tResume + 5 * MIN;
      expect(await t.usage()).toMatchObject({ state: "running", usedMonthMinutes: 5 });
      clock = tResume + 20 * MIN;
      expect(await t.usage()).toMatchObject({ state: "paused", usedMonthMinutes: 16 });
    },
    SERVER_TEST_MS,
  );

  test(
    "R3 SHOULD FIX 4: sandbox replacement recomputes remaining budget after settlement so rounding never exceeds 600s",
    async () => {
      const r = await setup();
      await r.settings({ enabled: true, cloudIdleMinutes: 10, network: "open" });
      await r.toCloud();
      await call(r.ana, "PUT", `${r.env}/cloud`, { monthlyMinutes: 10 });
      const t0 = clock;
      await exec(r, "echo open");
      const oldId = await machineOf(r.lia.id);

      // Start replacement at 300.490s (rounds to 300s open); kill finishes at 300.510s (charges 301s, leaving 299s).
      clock = t0 + 300_490;
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "off" })
        .where(eq(sandboxPolicies.workspaceId, r.workspaceId));
      const origKill = cloud.kill.bind(cloud);
      const origCall = cloud.call.bind(cloud);
      let midRow: typeof agentEnvironments.$inferSelect | undefined;
      let midVmPauseAt: number | undefined;
      const killSpy = spyOn(cloud, "kill").mockImplementationOnce(async (sbxId) => {
        clock = t0 + 300_510;
        return origKill(sbxId);
      });
      const callSpy = spyOn(cloud, "call").mockImplementationOnce(async (sbxId, op, args, opts) => {
        [midRow] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, r.lia.id));
        midVmPauseAt = cloud.vms.get(sbxId)?.pauseAt;
        const res = await origCall(sbxId, op, args, opts);
        // Close at the replacement deadline (capped at 599.510s when fixed; 600.400s reproduces the 601s overrun).
        clock = Math.min(midVmPauseAt ?? t0 + 600_400, t0 + 600_400);
        return res;
      });
      try {
        await exec(r, "echo replaced-round");
      } finally {
        killSpy.mockRestore();
        callSpy.mockRestore();
      }
      const newIdVal = await machineOf(r.lia.id);
      expect(newIdVal).not.toBe(oldId);
      expect(midRow?.cloudSince?.getTime()).toBe(t0 + 300_510);
      expect(midRow?.cloudPauseAt?.getTime()).toBe(t0 + 599_510);
      expect(midVmPauseAt).toBe(t0 + 599_510);

      // Total billed in cloud_usage must be 301 + 299 = 600s (never 601s).
      const [finalUsed] = await server.deps.db
        .select()
        .from(cloudUsage)
        .where(eq(cloudUsage.agentId, r.lia.id));
      expect(finalUsed?.seconds).toBe(600);
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 BLOCKER 2: uncertain setNetwork with refused pause/kill persists cloudNetwork: null via write-ahead and fails closed",
    async () => {
      const origSetNet = cloud.setNetwork.bind(cloud);

      // (a) reconcileCloudNetwork: off -> ambiguous open + pause & kill refused -> DB durably holds null, never stale off.
      const t1 = await setup();
      await t1.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await t1.toCloud();
      await exec(t1, "echo initial-off-r4");
      const id1 = await machineOf(t1.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t1.workspaceId));
      const spy1 = spyOn(cloud, "setNetwork").mockImplementationOnce(async (id, net) => {
        await origSetNet(id, net);
        throw new Error("ambiguous reconcile failure r4");
      });
      cloud.refusing.add("pause");
      cloud.refusing.add("kill");
      try {
        expect(await reconcileCloudNetwork(server.deps, t1.workspaceId, t1.lia.id)).toBe(false);
        const [wal1] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, t1.lia.id));
        expect(wal1?.cloudNetwork).toBeNull();
        expect(cloud.stateOf(id1)).toBe("running");
        expect(cloud.vms.get(id1)?.network).toEqual({ mode: "open", domains: [] });
        // Restoring `off` while kill is still refused must NOT return 200.
        expect((await t1.settings({ network: "off" })).status).toBe(502);
        expect(cloud.stateOf(id1)).toBe("running");
      } finally {
        spy1.mockRestore();
        cloud.refusing.delete("pause");
        cloud.refusing.delete("kill");
      }
      // Once provider recovers, restoring `off` (even after idle expiry) kills the unsafe sandbox.
      clock += 20 * MIN;
      await t1.usage();
      const beforeRestore1 = cloud.log.length;
      expect((await t1.settings({ network: "off" })).status).toBe(200);
      expect(cloud.log.slice(beforeRestore1)).toContain(`kill ${id1}`);
      expect(cloud.stateOf(id1)).toBe("gone");
      const beforeRe1 = cloud.log.length;
      await exec(t1, "echo safe-off-r4");
      const id1Next = await machineOf(t1.lia.id);
      expect(id1Next).not.toBe(id1);
      expect(cloud.log.slice(beforeRe1)).not.toContain(`resume ${id1}`);
      expect(cloud.vms.get(id1Next)?.network).toEqual({ mode: "off", domains: [] });

      // (b) withCloud: off -> ambiguous open + pause & kill refused -> DB durably holds null, never stale off.
      const t2 = await setup();
      await t2.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await t2.toCloud();
      await exec(t2, "echo initial-off-r4-wc");
      const id2 = await machineOf(t2.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t2.workspaceId));
      const spy2 = spyOn(cloud, "setNetwork").mockImplementationOnce(async (id, net) => {
        await origSetNet(id, net);
        throw new Error("ambiguous withCloud failure r4");
      });
      cloud.refusing.add("pause");
      cloud.refusing.add("kill");
      try {
        await expect(
          cloudCall(server.deps, {
            workspaceId: t2.workspaceId,
            agentId: t2.lia.id,
            op: "exec",
            args: { command: "echo blocked" },
          }),
        ).rejects.toThrow("ambiguous withCloud failure r4");
        const [wal2] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, t2.lia.id));
        expect(wal2?.cloudNetwork).toBeNull();
        expect(cloud.stateOf(id2)).toBe("running");
        expect(cloud.vms.get(id2)?.network).toEqual({ mode: "open", domains: [] });
        expect((await t2.settings({ network: "off" })).status).toBe(502);
      } finally {
        spy2.mockRestore();
        cloud.refusing.delete("pause");
        cloud.refusing.delete("kill");
      }
      // After recovery and idle expiry, restoring `off` destroys the unsafe sandbox and never resumes it.
      clock += 20 * MIN;
      await t2.usage();
      const beforeRestore2 = cloud.log.length;
      expect((await t2.settings({ network: "off" })).status).toBe(200);
      expect(cloud.log.slice(beforeRestore2)).toContain(`kill ${id2}`);
      expect(cloud.stateOf(id2)).toBe("gone");
      const beforeRe2 = cloud.log.length;
      await exec(t2, "echo safe-off-r4-wc");
      const id2Next = await machineOf(t2.lia.id);
      expect(id2Next).not.toBe(id2);
      expect(cloud.log.slice(beforeRe2)).not.toContain(`resume ${id2}`);
      expect(cloud.vms.get(id2Next)?.network).toEqual({ mode: "off", domains: [] });

      // (c) withCloud direct admission after idle expiry (no reconcileCloudNetwork call) also kills the stale sandbox.
      const t3 = await setup();
      await t3.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await t3.toCloud();
      await exec(t3, "echo initial-off-r4-direct");
      const id3 = await machineOf(t3.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, t3.workspaceId));
      const spy3 = spyOn(cloud, "setNetwork").mockImplementationOnce(async (id, net) => {
        await origSetNet(id, net);
        throw new Error("ambiguous direct failure r4");
      });
      cloud.refusing.add("pause");
      cloud.refusing.add("kill");
      try {
        await expect(
          cloudCall(server.deps, {
            workspaceId: t3.workspaceId,
            agentId: t3.lia.id,
            op: "exec",
            args: { command: "echo blocked" },
          }),
        ).rejects.toThrow("ambiguous direct failure r4");
      } finally {
        spy3.mockRestore();
        cloud.refusing.delete("pause");
        cloud.refusing.delete("kill");
      }
      clock += 20 * MIN;
      await t3.usage();
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "off" })
        .where(eq(sandboxPolicies.workspaceId, t3.workspaceId));
      const beforeRe3 = cloud.log.length;
      await exec(t3, "echo safe-off-r4-direct");
      const id3Next = await machineOf(t3.lia.id);
      expect(id3Next).not.toBe(id3);
      expect(cloud.log.slice(beforeRe3)).toContain(`kill ${id3}`);
      expect(cloud.log.slice(beforeRe3)).not.toContain(`resume ${id3}`);
      expect(cloud.vms.get(id3Next)?.network).toEqual({ mode: "off", domains: [] });
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 BLOCKER: write-ahead cloudNetwork: null survives simulated restart and aborts before setNetwork on DB failure",
    async () => {
      const origSetNet = cloud.setNetwork.bind(cloud);

      // (a) Running under `off` -> ambiguous widening to `open` (write-ahead writes null BEFORE setNetwork) ->
      // refuse pause & kill -> simulated restart clears in-memory set -> restoring `off` / `allowlist` returns 502
      // until kill succeeds, then destroys the sandbox (even after idle expiry) and never resumes it.
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await t.toCloud();
      await exec(t, "echo seed-r5");
      const id = await machineOf(t.lia.id);
      let dbWhenSetNetworkCalled: unknown = "unset";
      const spy = spyOn(cloud, "setNetwork").mockImplementationOnce(async (sbxId, net) => {
        const [mid] = await server.deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, t.lia.id));
        dbWhenSetNetworkCalled = mid?.cloudNetwork;
        await origSetNet(sbxId, net);
        throw new Error("ambiguous setNetwork r5");
      });
      cloud.refusing.add("pause");
      cloud.refusing.add("kill");
      try {
        expect((await t.settings({ network: "open" })).status).toBe(502);
        expect(dbWhenSetNetworkCalled).toBeNull();
        expect(cloud.stateOf(id)).toBe("running");
        expect(cloud.vms.get(id)?.network).toEqual({ mode: "open", domains: [] });

        // Simulate server restart: wipe in-memory uncertainNetworkSandboxes.
        resetUncertainNetworkSandboxesForTest();

        // Restoring `off` or `allowlist` sees durable `cloudNetwork: null` and refuses 200 while kill fails.
        expect((await t.settings({ network: "off" })).status).toBe(502);
        expect(cloud.stateOf(id)).toBe("running");
        expect(
          (await t.settings({ network: "allowlist", permittedDomains: ["ok.example.com"] })).status,
        ).toBe(502);
        expect(cloud.stateOf(id)).toBe("running");
      } finally {
        spy.mockRestore();
        cloud.refusing.delete("pause");
        cloud.refusing.delete("kill");
      }
      // After idle expiry and provider recovery, restoring `off` kills the unsafe sandbox instead of returning 200.
      clock += 20 * MIN;
      await t.usage();
      const beforeRestore = cloud.log.length;
      expect((await t.settings({ network: "off" })).status).toBe(200);
      expect(cloud.log.slice(beforeRestore)).toContain(`kill ${id}`);
      expect(cloud.stateOf(id)).toBe("gone");
      const beforeRe = cloud.log.length;
      await exec(t, "echo fresh-r5");
      const nextId = await machineOf(t.lia.id);
      expect(nextId).not.toBe(id);
      expect(cloud.log.slice(beforeRe)).not.toContain(`resume ${id}`);
      expect(cloud.vms.get(nextId)?.network).toEqual({ mode: "off", domains: [] });

      // (b) Even when pause succeeds (only kill is refused), after restart restoring `off` forces kill (502 until recovered).
      const tPause = await setup();
      await tPause.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await tPause.toCloud();
      await exec(tPause, "echo seed-r5-pause");
      const idPause = await machineOf(tPause.lia.id);
      const spyPause = spyOn(cloud, "setNetwork").mockImplementationOnce(async (sbxId, net) => {
        await origSetNet(sbxId, net);
        throw new Error("ambiguous setNetwork r5 pause");
      });
      cloud.refusing.add("kill");
      try {
        expect((await tPause.settings({ network: "open" })).status).toBe(200);
        expect(cloud.stateOf(idPause)).toBe("paused");
        resetUncertainNetworkSandboxesForTest();
        expect((await tPause.settings({ network: "off" })).status).toBe(502);
        expect(cloud.stateOf(idPause)).toBe("paused");
      } finally {
        spyPause.mockRestore();
        cloud.refusing.delete("kill");
      }
      expect((await tPause.settings({ network: "off" })).status).toBe(200);
      expect(cloud.stateOf(idPause)).toBe("gone");

      // (c) After restart with durable `cloudNetwork: null` on a running sandbox, `open` safely applies setNetwork and persists `open`.
      const tOpen = await setup();
      await tOpen.settings({ enabled: true, cloudIdleMinutes: 10, network: "open" });
      await tOpen.toCloud();
      await exec(tOpen, "echo seed-r5-open");
      const idOpen = await machineOf(tOpen.lia.id);
      await server.deps.db
        .update(agentEnvironments)
        .set({ cloudNetwork: null })
        .where(eq(agentEnvironments.agentId, tOpen.lia.id));
      resetUncertainNetworkSandboxesForTest();
      expect(await reconcileCloudNetwork(server.deps, tOpen.workspaceId, tOpen.lia.id)).toBe(true);
      expect(cloud.stateOf(idOpen)).toBe("running");
      const [openRow] = await server.deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, tOpen.lia.id));
      expect(openRow?.cloudNetwork).toEqual({ mode: "open", domains: [] });

      // (d) Write-ahead DB failure aborts immediately before provider.setNetwork (setNetworkCalls === 0).
      const tFail = await setup();
      await tFail.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await tFail.toCloud();
      await exec(tFail, "echo seed-r5-wal-fail");
      const idFail = await machineOf(tFail.lia.id);
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "open" })
        .where(eq(sandboxPolicies.workspaceId, tFail.workspaceId));
      const realDb = server.deps.db;
      const failWalDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "update") {
            return (...args: Parameters<typeof realDb.update>) => {
              const q = Reflect.apply(target.update, target, args) as {
                set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
              };
              const origSet = q.set.bind(q);
              q.set = (vals: Record<string, unknown>) => {
                const sQ = origSet(vals);
                if (vals && "cloudNetwork" in vals && vals.cloudNetwork === null) {
                  sQ.where = async () => {
                    throw new Error("wal write failed");
                  };
                }
                return sQ;
              };
              return q;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      let setNetworkCalls = 0;
      const spyNoCall = spyOn(cloud, "setNetwork").mockImplementation(async (sbxId, net) => {
        setNetworkCalls++;
        return origSetNet(sbxId, net);
      });
      try {
        expect(
          await reconcileCloudNetwork({ ...server.deps, db: failWalDb }, tFail.workspaceId, tFail.lia.id),
        ).toBe(false);
        await expect(
          cloudCall(
            { ...server.deps, db: failWalDb },
            {
              workspaceId: tFail.workspaceId,
              agentId: tFail.lia.id,
              op: "exec",
              args: { command: "echo no" },
            },
          ),
        ).rejects.toThrow("wal write failed");
      } finally {
        spyNoCall.mockRestore();
      }
      expect(setNetworkCalls).toBe(0);
      expect(cloud.vms.get(idFail)?.network).toEqual({ mode: "off", domains: [] });
    },
    SERVER_TEST_MS,
  );

  test(
    "R5 SHOULD FIX: endOp never calls keepAlive on a sandbox with uncertain network and attempts kill",
    async () => {
      const origSetNet = cloud.setNetwork.bind(cloud);
      const origKeepAlive = cloud.keepAlive.bind(cloud);
      const origCall = cloud.call.bind(cloud);

      const runScenario = async (recoverKillBeforeEnd: boolean) => {
        const t = await setup();
        await t.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
        await t.toCloud();
        const t0 = clock;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const keptAlive: string[] = [];
        const killAttempts: string[] = [];
        const origKill = cloud.kill.bind(cloud);
        const callSpy = spyOn(cloud, "call").mockImplementationOnce(async (sbxId, op, args, opts) => {
          entered.resolve();
          await release.promise;
          return origCall(sbxId, op, args, opts);
        });
        const keepSpy = spyOn(cloud, "keepAlive").mockImplementation(async (sbxId, idleMs) => {
          keptAlive.push(sbxId);
          return origKeepAlive(sbxId, idleMs);
        });
        const killSpy = spyOn(cloud, "kill").mockImplementation(async (sbxId) => {
          killAttempts.push(sbxId);
          return origKill(sbxId);
        });
        const opPromise = exec(t, "true", 10 * MIN);
        await entered.promise;
        const id = await machineOf(t.lia.id);
        const deadlineBefore = cloud.vms.get(id)?.pauseAt;
        const setNetSpy = spyOn(cloud, "setNetwork").mockImplementationOnce(async (sbxId, net) => {
          await origSetNet(sbxId, net);
          throw new Error("ambiguous widening during long op");
        });
        cloud.refusing.add("pause");
        cloud.refusing.add("kill");
        try {
          expect((await t.settings({ network: "open" })).status).toBe(502);
          expect((await t.settings({ network: "off" })).status).toBe(502);
          expect(cloud.stateOf(id)).toBe("running");
          expect(cloud.vms.get(id)?.network).toEqual({ mode: "open", domains: [] });
          if (recoverKillBeforeEnd) cloud.refusing.delete("kill");
          clock = t0 + 5 * MIN;
          keptAlive.length = 0;
          killAttempts.length = 0;
          release.resolve();
          await opPromise;
        } finally {
          release.resolve();
          setNetSpy.mockRestore();
          callSpy.mockRestore();
          keepSpy.mockRestore();
          killSpy.mockRestore();
          cloud.refusing.delete("pause");
          cloud.refusing.delete("kill");
        }
        expect(keptAlive).not.toContain(id);
        expect(killAttempts).toContain(id);
        if (recoverKillBeforeEnd) {
          expect(cloud.stateOf(id)).toBe("gone");
          expect(await machineOf(t.lia.id)).toBe("");
        } else {
          expect(cloud.stateOf(id)).toBe("running");
          expect(cloud.vms.get(id)?.pauseAt).toBe(deadlineBefore);
          const [row] = await server.deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, t.lia.id));
          expect(row?.cloudPauseAt?.getTime()).toBe(deadlineBefore);
        }
      };

      await runScenario(false);
      await runScenario(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "R6 BLOCKER: failed delete retaining cloudSandboxId with cloud=false is still reconciled and killed",
    async () => {
      const origSetNet = cloud.setNetwork.bind(cloud);
      const origKill = cloud.kill.bind(cloud);

      const runScenario = async (restoreSettings: Record<string, unknown>, afterIdleExpiry: boolean) => {
        const t = await setup();
        await t.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
        await t.toCloud();
        await exec(t, "echo seed-r6-delete");
        const id = await machineOf(t.lia.id);
        const killAttempts: string[] = [];
        const setNetSpy = spyOn(cloud, "setNetwork").mockImplementationOnce(async (sbxId, net) => {
          await origSetNet(sbxId, net);
          throw new Error("ambiguous widening before delete");
        });
        const killSpy = spyOn(cloud, "kill").mockImplementation(async (sbxId) => {
          killAttempts.push(sbxId);
          return origKill(sbxId);
        });
        cloud.refusing.add("pause");
        cloud.refusing.add("kill");
        try {
          expect((await t.settings({ network: "open" })).status).toBe(502);
          expect(cloud.vms.get(id)?.network).toEqual({ mode: "open", domains: [] });
          resetUncertainNetworkSandboxesForTest();
          expect((await call(t.ana, "DELETE", t.env)).status).toBe(502);
          const [retained] = await server.deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, t.lia.id));
          expect({
            cloud: retained?.cloud,
            cloudSandboxId: retained?.cloudSandboxId,
            cloudNetwork: retained?.cloudNetwork,
          }).toEqual({
            cloud: false,
            cloudSandboxId: id,
            cloudNetwork: null,
          });
          if (afterIdleExpiry) {
            clock += 20 * MIN;
            await t.usage();
          }
          killAttempts.length = 0;
          expect((await t.settings(restoreSettings)).status).toBe(502);
          expect(killAttempts).toContain(id);
          expect(cloud.stateOf(id)).not.toBe("gone");
          cloud.refusing.delete("pause");
          cloud.refusing.delete("kill");
          killAttempts.length = 0;
          expect((await t.settings(restoreSettings)).status).toBe(200);
          expect(killAttempts).toContain(id);
          expect(cloud.stateOf(id)).toBe("gone");
          const [cleared] = await server.deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, t.lia.id));
          expect({
            cloud: cleared?.cloud,
            cloudSandboxId: cleared?.cloudSandboxId,
            cloudNetwork: cleared?.cloudNetwork,
          }).toEqual({
            cloud: false,
            cloudSandboxId: null,
            cloudNetwork: null,
          });
        } finally {
          setNetSpy.mockRestore();
          killSpy.mockRestore();
          cloud.refusing.delete("pause");
          cloud.refusing.delete("kill");
        }
      };

      await runScenario({ network: "off" }, false);
      await runScenario({ network: "allowlist", permittedDomains: ["example.com"] }, false);
      await runScenario({ network: "off" }, true);
    },
    SERVER_TEST_MS,
  );

  test(
    "R6 SHOULD FIX: withCloud write-ahead DB failure aborts before keepAlive (active 5m) and resume (paused 20m)",
    async () => {
      const origKeepAlive = cloud.keepAlive.bind(cloud);
      const origResume = cloud.resume.bind(cloud);
      const origSetNet = cloud.setNetwork.bind(cloud);
      const realDb = server.deps.db;
      const failWalDb = new Proxy(realDb, {
        get(target, prop) {
          if (prop === "update") {
            return (...args: Parameters<typeof realDb.update>) => {
              const q = Reflect.apply(target.update, target, args) as {
                set: (vals: Record<string, unknown>) => { where: (...w: unknown[]) => Promise<unknown> };
              };
              const origSet = q.set.bind(q);
              q.set = (vals: Record<string, unknown>) => {
                const sQ = origSet(vals);
                if (vals && "cloudNetwork" in vals && vals.cloudNetwork === null) {
                  sQ.where = async () => {
                    throw new Error("wal write failed before lifecycle");
                  };
                }
                return sQ;
              };
              return q;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });

      let keepAliveCalls = 0;
      let resumeCalls = 0;
      let setNetworkCalls = 0;
      const keepSpy = spyOn(cloud, "keepAlive").mockImplementation(async (sbxId, idleMs) => {
        keepAliveCalls++;
        return origKeepAlive(sbxId, idleMs);
      });
      const resumeSpy = spyOn(cloud, "resume").mockImplementation(async (sbxId, idleMs) => {
        resumeCalls++;
        return origResume(sbxId, idleMs);
      });
      const setNetSpy = spyOn(cloud, "setNetwork").mockImplementation(async (sbxId, net) => {
        setNetworkCalls++;
        return origSetNet(sbxId, net);
      });
      try {
        // (a) Active machine after 5 min: pre-write failure aborts before keepAlive and setNetwork.
        const tActive = await setup();
        await tActive.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
        await tActive.toCloud();
        await exec(tActive, "echo seed-r6-active");
        const idActive = await machineOf(tActive.lia.id);
        const deadlineBefore = cloud.vms.get(idActive)?.pauseAt;
        const [activeBefore] = await realDb
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, tActive.lia.id));
        clock += 5 * MIN;
        keepAliveCalls = 0;
        resumeCalls = 0;
        setNetworkCalls = 0;
        await expect(
          cloudCall(
            { ...server.deps, db: failWalDb },
            {
              workspaceId: tActive.workspaceId,
              agentId: tActive.lia.id,
              op: "exec",
              args: { command: "echo no-active" },
            },
          ),
        ).rejects.toThrow("wal write failed before lifecycle");
        expect({ keepAliveCalls, resumeCalls, setNetworkCalls }).toEqual({
          keepAliveCalls: 0,
          resumeCalls: 0,
          setNetworkCalls: 0,
        });
        expect(cloud.vms.get(idActive)?.pauseAt).toBe(deadlineBefore);
        const [activeAfter] = await realDb
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, tActive.lia.id));
        expect(activeAfter?.cloudPauseAt?.getTime()).toBe(activeBefore?.cloudPauseAt?.getTime());
        expect(activeAfter?.cloudNetwork).toEqual({ mode: "off", domains: [] });

        // (b) Paused machine after 20 min: pre-write failure aborts before resume and setNetwork.
        const tPaused = await setup();
        await tPaused.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
        await tPaused.toCloud();
        await exec(tPaused, "echo seed-r6-paused");
        const idPaused = await machineOf(tPaused.lia.id);
        clock += 20 * MIN;
        await tPaused.usage();
        expect(cloud.stateOf(idPaused)).toBe("paused");
        keepAliveCalls = 0;
        resumeCalls = 0;
        setNetworkCalls = 0;
        await expect(
          cloudCall(
            { ...server.deps, db: failWalDb },
            {
              workspaceId: tPaused.workspaceId,
              agentId: tPaused.lia.id,
              op: "exec",
              args: { command: "echo no-paused" },
            },
          ),
        ).rejects.toThrow("wal write failed before lifecycle");
        expect({ keepAliveCalls, resumeCalls, setNetworkCalls }).toEqual({
          keepAliveCalls: 0,
          resumeCalls: 0,
          setNetworkCalls: 0,
        });
        expect(cloud.stateOf(idPaused)).toBe("paused");
        const [pausedAfter] = await realDb
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, tPaused.lia.id));
        expect(pausedAfter?.cloudSince).toBeNull();
        expect(pausedAfter?.cloudNetwork).toEqual({ mode: "off", domains: [] });
      } finally {
        keepSpy.mockRestore();
        resumeSpy.mockRestore();
        setNetSpy.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "R4 SHOULD FIX 4: splitByDay uses largest-remainder rounding so crossing UTC midnight sums to exactly 600s",
    async () => {
      // Pure helper check on the exact Codex boundary (149.5s + 150.5s = 300.0s -> 150 + 150, never 150 + 151).
      expect(splitByDay(new Date("2026-10-22T23:57:30.500Z"), new Date("2026-10-23T00:02:30.500Z"))).toEqual([
        { day: "2026-10-22", seconds: 150 },
        { day: "2026-10-23", seconds: 150 },
      ]);
      // Sub-second ties break toward the earlier UTC day.
      expect(splitByDay(new Date("2026-10-22T23:59:59.700Z"), new Date("2026-10-23T00:00:00.300Z"))).toEqual([
        { day: "2026-10-22", seconds: 1 },
      ]);

      // Full flow: 600s budget, start at 23:52:30.500Z, replace after 300s, close at replacement deadline 00:02:30.500Z.
      const r = await setup();
      await r.settings({ enabled: true, cloudIdleMinutes: 10, network: "open" });
      await r.toCloud();
      await call(r.ana, "PUT", `${r.env}/cloud`, { monthlyMinutes: 10 });
      const t0 = Date.parse("2026-10-22T23:52:30.500Z");
      clock = t0;
      await exec(r, "echo day-one");
      const oldId = await machineOf(r.lia.id);

      clock = t0 + 300_000; // 2026-10-22T23:57:30.500Z
      await server.deps.db
        .update(sandboxPolicies)
        .set({ network: "off" })
        .where(eq(sandboxPolicies.workspaceId, r.workspaceId));
      const origCall = cloud.call.bind(cloud);
      let midVmPauseAt: number | undefined;
      const callSpy = spyOn(cloud, "call").mockImplementationOnce(async (sbxId, op, args, opts) => {
        midVmPauseAt = cloud.vms.get(sbxId)?.pauseAt;
        const res = await origCall(sbxId, op, args, opts);
        clock = midVmPauseAt ?? t0 + 600_000; // 2026-10-23T00:02:30.500Z
        return res;
      });
      try {
        await exec(r, "echo cross-midnight");
      } finally {
        callSpy.mockRestore();
      }
      expect(await machineOf(r.lia.id)).not.toBe(oldId);
      expect(midVmPauseAt).toBe(Date.parse("2026-10-23T00:02:30.500Z"));
      const rows = await server.deps.db
        .select()
        .from(cloudUsage)
        .where(eq(cloudUsage.agentId, r.lia.id))
        .orderBy(asc(cloudUsage.day));
      expect(rows.map((row) => ({ day: row.day, seconds: row.seconds }))).toEqual([
        { day: "2026-10-22", seconds: 450 },
        { day: "2026-10-23", seconds: 150 },
      ]);
      expect(rows.reduce((sum, row) => sum + row.seconds, 0)).toBe(600);
    },
    SERVER_TEST_MS,
  );
});

const onPostgres = (name: string) => (TEST_POSTGRES_URL ? name : `${name} (skipped: ${NO_POSTGRES})`);

describe.skipIf(!TEST_POSTGRES_URL)(onPostgres("cloud concurrency on real Postgres"), () => {
  test(
    "SF4: REPEATABLE READ snapshot resists concurrent closeSession and setAgentRunner waits for archive lock",
    async () => {
      const pgServer = await startTestServer({
        env: { DATABASE_URL: await testDatabaseUrl("cloud") },
        now: () => new Date(clock),
        cloud,
      });
      try {
        const t = await setup(pgServer);
        await t.settings({ enabled: true, cloudIdleMinutes: 10 });
        await t.toCloud();
        await cloudCall(pgServer.deps, {
          workspaceId: t.workspaceId,
          agentId: t.lia.id,
          op: "exec",
          args: { command: "true" },
        });
        clock += 5 * MIN;
        await pgServer.deps.db
          .update(agentEnvironments)
          .set({ status: "stopped" })
          .where(eq(agentEnvironments.agentId, t.lia.id));

        // 2-connection barrier: open REPEATABLE READ READ ONLY snapshot, read agent_environments,
        // commit closeCloud on another connection, then finish reading cloud_usage -> zero double-count.
        const realDb = pgServer.deps.db;
        const snapEntered = Promise.withResolvers<void>();
        const releaseSnap = Promise.withResolvers<void>();
        let intercepted = false;
        const wrappedDb = new Proxy(realDb, {
          get(target, prop) {
            if (prop === "transaction") {
              return async (
                fn: (tx: Parameters<Parameters<typeof realDb.transaction>[0]>[0]) => Promise<unknown>,
                config?: Parameters<typeof realDb.transaction>[1],
              ) => {
                if (
                  !intercepted &&
                  config?.isolationLevel === "repeatable read" &&
                  config?.accessMode === "read only"
                ) {
                  intercepted = true;
                  return realDb.transaction(async (tx) => {
                    const proxyTx = new Proxy(tx, {
                      get(tObj, tProp) {
                        if (tProp === "select") {
                          return (...args: Parameters<typeof tx.select>) => {
                            const q = Reflect.apply(tObj.select, tObj, args) as {
                              from: (
                                table: unknown,
                                ...a: unknown[]
                              ) => {
                                where: (...w: unknown[]) => Promise<unknown>;
                              };
                            };
                            const origFrom = q.from.bind(q);
                            q.from = (table: unknown, ...rest: unknown[]) => {
                              let tbl = "";
                              try {
                                tbl = getTableName(table as Parameters<typeof getTableName>[0]);
                              } catch {}
                              const fromQ = origFrom(table, ...rest);
                              const origWhere = fromQ.where.bind(fromQ);
                              fromQ.where = async (...wArgs: unknown[]) => {
                                const res = await origWhere(...wArgs);
                                if (tbl === "agent_environments") {
                                  snapEntered.resolve();
                                  await releaseSnap.promise;
                                }
                                return res;
                              };
                              return fromQ;
                            };
                            return q;
                          };
                        }
                        const v = Reflect.get(tObj, tProp, tObj);
                        return typeof v === "function" ? v.bind(tObj) : v;
                      },
                    });
                    return fn(proxyTx);
                  }, config);
                }
                return target.transaction(fn, config);
              };
            }
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
        const usagePromise = cloudUsageOf({ ...pgServer.deps, db: wrappedDb }, t.workspaceId, t.lia.id);
        await snapEntered.promise;
        expect(await closeCloud(pgServer.deps, t.lia.id, "pause")).toBe(true);
        releaseSnap.resolve();
        const view = await usagePromise;
        expect(view).toMatchObject({ usedTodayMinutes: 5, usedMonthMinutes: 5 });

        // 2-connection barrier: setAgentRunner waits behind archive FOR UPDATE and rejects with 409 agent.archived.
        const t2 = await setup(pgServer);
        await t2.settings({ enabled: true });
        const lockHeld = Promise.withResolvers<void>();
        const releaseArchive = Promise.withResolvers<void>();
        const archiveTx = pgServer.deps.db.transaction(async (tx) => {
          await tx.select().from(agents).where(eq(agents.id, t2.lia.id)).for("update");
          lockHeld.resolve();
          await releaseArchive.promise;
          await tx
            .update(agents)
            .set({ archivedAt: new Date(clock), isPrimary: false })
            .where(eq(agents.id, t2.lia.id));
        });
        await lockHeld.promise;
        let targetDone = false;
        const chooseCloud = t2.toCloud().then((res) => {
          targetDone = true;
          return res;
        });
        await Bun.sleep(50);
        expect(targetDone).toBe(false);
        releaseArchive.resolve();
        const [, choseRes] = await Promise.all([archiveTx, chooseCloud]);
        expect({ status: choseRes.status, code: choseRes.body.error?.code }).toEqual({
          status: 409,
          code: "agent.archived",
        });
      } finally {
        await pgServer.stop();
      }
    },
    SERVER_TEST_MS,
  );
});

describe("the cloud environment's screen", () => {
  async function onCloud() {
    const t = await setup();
    await t.settings({ enabled: true });
    await t.toCloud();
    return t;
  }

  test(
    "a provider without a screen doesn't offer the toolset, even with the workspace turning it on",
    async () => {
      const t = await onCloud();
      await t.settings({ cloudScreen: true });
      cloud.hasScreen = false;
      try {
        expect((await t.settings()).body.screenAvailable).toBe(false);
        expect((await t.ask("screenshot", {})).result).toContain("Unknown tool screenshot");
      } finally {
        cloud.hasScreen = true;
      }
    },
    SERVER_TEST_MS,
  );
});
