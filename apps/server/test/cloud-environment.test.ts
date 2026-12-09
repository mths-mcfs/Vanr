// The cloud environment behind the ComputerProvider, with the fake provider and the test's clock: the machine
// opens on first use, pauses by itself after the idle time and comes back with its files; the minutes count per
// day, and the day's limit and the month's budget refuse before anything runs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { and, asc, eq } from "drizzle-orm";
import { createAssignment, wake } from "../src/assignments/engine";
import { cloudCall, cloudUsageOf } from "../src/runners/cloud";
import { cloudProviderFor } from "../src/runners/cloud-provider";
import { cloudToolsFor } from "../src/runners/cloud-tools";
import type { RunningServer } from "../src/server";
import { FakeCloud } from "./fake-cloud";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { racing, seedAgent, toolRun } from "./tool-run";

const { agentEnvironments, assignmentCommands, cloudUsage, effectKeys, messageDispatches, runEvents, runs } =
  schema;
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
    "locked off until #180: with E2B_API_KEY set, no provider, no cloud choice, and an old cloud row gives no cloud",
    async () => {
      const locked = await startTestServer({
        env: { E2B_API_KEY: "e2b_test_key" },
        now: () => new Date(clock),
      });
      try {
        expect(locked.deps.config.cloud?.apiKey).toBe("e2b_test_key");
        expect(await cloudProviderFor(locked.deps.config)).toBeNull();
        expect(locked.deps.cloud).toBeNull();
        const t = await setup(locked);
        expect((await t.settings()).body.available).toBe(false);
        const chose = await t.toCloud();
        expect({ status: chose.status, code: chose.body.error?.code }).toEqual({
          status: 409,
          code: "sandbox.not_set_up",
        });
        // A row left from before the lock still says cloud: the run gets no cloud tools and no cloud computer, so a
        // member's message joins the owner's run as on an agent with no environment.
        await locked.deps.db
          .insert(agentEnvironments)
          .values({ agentId: t.lia.id, workspaceId: t.workspaceId, cloud: true })
          .onConflictDoUpdate({ target: agentEnvironments.agentId, set: { cloud: true } });
        const ran = await t.ask("execute_code", { command: "echo hi" });
        expect(ran).toEqual({ result: expect.stringContaining("Unknown tool execute_code"), isError: true });
        const runOf = async (messageId: string) =>
          (
            await locked.deps.db
              .select({ runId: messageDispatches.runId })
              .from(messageDispatches)
              .where(eq(messageDispatches.messageId, messageId))
          )[0]?.runId;
        const long = await t.say(`@${t.lia.handle} [[slow:300]] tell me a long story about bread`, false);
        await waitFor(async () => locked.deps.runtime.isBusy(t.lia.id));
        const joined = await t.say(`@${t.lia.handle} and about butter`, false, t.beto);
        await settle(locked);
        expect(await runOf(joined)).toBe(await runOf(long));
      } finally {
        await locked.stop();
      }
    },
    SERVER_TEST_MS,
  );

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
