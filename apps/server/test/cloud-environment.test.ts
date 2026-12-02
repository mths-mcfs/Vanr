// The cloud environment behind the ComputerProvider, with the fake provider and the test's clock: the machine
// opens on first use, pauses by itself after the idle time and comes back with its files; the minutes count per
// day, and the day's limit and the month's budget refuse before anything runs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { COMPUTER_HALTED, COMPUTER_TOOLSET } from "@vanr/engine/models/computer";
import { fakeProvider } from "@vanr/engine/models/fake";
import type { ModelContent, ModelProvider, ModelRequest } from "@vanr/engine/models/types";
import { and, asc, eq } from "drizzle-orm";
import { createAssignment, wake } from "../src/assignments/engine";
import { postMessage } from "../src/messages";
import { cloudCall, cloudUsageOf } from "../src/runners/cloud";
import { cloudProviderFor, pngSize } from "../src/runners/cloud-provider";
import { cloudToolsFor } from "../src/runners/cloud-tools";
import type { RunningServer } from "../src/server";
import { FakeCloud } from "./fake-cloud";
import { SERVER_TEST_MS, settle, signedIn, startTestServer, waitFor } from "./harness";
import { call, ws } from "./route-calls";
import { memberOf, type Person, seedChannel, seedWorkspace } from "./seed";
import { channelRow, racing, seedAgent, toolRun } from "./tool-run";

const {
  agentEnvironments,
  assignmentCommands,
  cloudUsage,
  effectKeys,
  messageDispatches,
  messages,
  runEvents,
  runs,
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
    "commands and files on the machine; idle pauses it and counts the minutes; coming back starts it with the files",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10, network: "off" });
      await t.toCloud();
      expect((await t.usage()).state).toBe("none");

      // In Auto, the machine counts as sandboxed: it runs without asking a person.
      const ran = await t.ask("execute_code", { command: "echo cloud > a.txt && cat a.txt && pwd" });
      expect(ran).toEqual({ result: expect.stringContaining("cloud"), isError: false });
      const id = await machineOf(t.lia.id);
      expect(cloud.vms.get(id)?.network).toEqual({ mode: "off", domains: [] });
      expect(cloud.vms.get(id)?.metadata).toEqual({ workspaceId: t.workspaceId, agentId: t.lia.id });
      expect((await t.ask("write_file", { path: "notes/b.md", content: "# B" })).isError).toBe(false);
      expect(readFileSync(cloud.local(id, "notes/b.md"), "utf8")).toBe("# B");
      expect((await t.ask("read_file", { path: "notes/b.md" })).result).toContain("# B");
      expect((await t.ask("list_files", { path: "." })).result).toContain("notes");
      expect((await t.ask("environment_status", {})).result).toContain("a cloud machine");

      // 30 minutes still: the machine paused at 10; the session counts 10 minutes.
      clock += 30 * MIN;
      expect(await t.usage()).toMatchObject({
        state: "paused",
        usedMonthMinutes: 10,
        usedTodayMinutes: 10,
        idleMinutes: 10,
      });
      expect(cloud.stateOf(id)).toBe("paused");

      expect((await t.ask("execute_code", { command: "cat a.txt" })).result).toContain("cloud");
      expect(cloud.log.filter((l) => l.endsWith(id) && /^(create|resume)/.test(l))).toEqual([
        `create ${id}`,
        `resume ${id}`,
      ]);

      // Stopping pauses it now and stops counting.
      clock += 2 * MIN;
      expect((await t.ask("environment_stop", {})).result).toBe("Your environment is stopped.");
      expect(cloud.stateOf(id)).toBe("paused");
      clock += 60 * MIN;
      expect((await t.usage()).usedMonthMinutes).toBe(12);
      expect((await t.ask("execute_code", { command: "ls" })).result).toContain("environment_start");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack on the wallet: the agent's month budget and the day's limit refuse before running",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10, minutesPerDay: 120 });
      await t.toCloud();
      expect((await call(t.beto, "PUT", `${t.env}/cloud`, { monthlyMinutes: 999 })).status).toBe(403);
      expect((await call(t.ana, "PUT", `${t.env}/cloud`, { monthlyMinutes: 15 })).body).toMatchObject({
        monthlyMinutes: 15,
        agentMonthlyMinutes: 15,
      });
      expect((await t.ask("execute_code", { command: "echo one" })).isError).toBe(false);
      const id = await machineOf(t.lia.id);
      // A command every 5 minutes keeps the machine on. At 10, with less left than the idle time, the machine
      // pauses when the command ends, and a command that runs through the last 5 minutes uses them up.
      for (let i = 0; i < 2; i++) {
        clock += 5 * MIN;
        await t.ask("execute_code", { command: "true" });
      }
      expect(cloud.stateOf(id)).toBe("paused");
      const before = execCount();
      const last = t.ask("execute_code", { command: "sleep 0.5" });
      await execStarted(before);
      clock += 5 * MIN;
      await last;
      const out = await t.ask("execute_code", { command: "echo no > x.txt" });
      expect(out).toEqual({ result: expect.stringContaining("this month's 15 minutes"), isError: true });
      expect(existsSync(cloud.local(id, "x.txt"))).toBe(false);
      expect(cloud.stateOf(id)).toBe("paused");

      // Back to the workspace's default (600): it runs again. A day's limit of 20: refused for the day, back tomorrow.
      await call(t.ana, "PUT", `${t.env}/cloud`, { monthlyMinutes: null });
      await t.settings({ minutesPerDay: 20 });
      const twoBefore = execCount();
      const two = t.ask("execute_code", { command: "sleep 0.5; echo two" });
      await execStarted(twoBefore);
      clock += 6 * MIN;
      expect((await two).isError).toBe(false);
      expect((await t.ask("execute_code", { command: "echo three" })).result).toContain("today's 20 minutes");
      clock = Date.parse("2026-10-24T08:00:00.000Z");
      expect((await t.ask("execute_code", { command: "echo four" })).result).toContain("four");
      expect((await t.usage()).usedTodayMinutes).toBe(0);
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

  test(
    "a machine the provider lost is made again with a note; swapping it for nothing deletes the machine",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await t.ask("execute_code", { command: "echo x > a.txt" });
      const first = await machineOf(t.lia.id);
      await t.ask("environment_stop", {});
      await t.ask("environment_start", {});
      cloud.lose(first);
      const again = await t.ask("execute_code", { command: "ls a.txt || echo gone" });
      expect(again.result).toContain("made again: the files from before are gone");
      expect(again.result).toContain("gone");
      const second = await machineOf(t.lia.id);
      expect(second).not.toBe(first);

      expect((await call(t.ana, "DELETE", t.env)).status).toBe(204);
      expect(cloud.log).toContain(`kill ${second}`);
      expect((await call(t.ana, "GET", t.env)).body.target).toBeNull();
      expect((await t.ask("execute_code", { command: "ls" })).result).toContain("Unknown tool execute_code");
    },
    SERVER_TEST_MS,
  );
});

describe("who uses the agent's cloud computer (card A15)", () => {
  test(
    "a member who talks to the agent but doesn't edit it gets no cloud: they can't read what the owner left there from a private channel",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const board = await seedChannel(server, t.workspaceId, {
        name: "board",
        visibility: "private",
        members: [t.ana],
      });
      const placed = await call(t.ana, "PUT", `${t.w}/agents/${t.lia.id}/channels`, {
        channels: [t.general, board].map((channelId) => ({ channelId, replyMode: "mention" })),
      });
      expect(placed.status).toBe(200);
      const wrote = await t.ask(
        "write_file",
        { path: "owner-notes.txt", content: "owner-only-content" },
        t.ana,
        board,
      );
      expect(wrote.isError).toBe(false);
      // Beto isn't in the private channel, and doesn't edit Lia: the cloud refuses him every way.
      for (const [tool, input] of [
        ["read_file", { path: "owner-notes.txt" }],
        ["execute_code", { command: "cat owner-notes.txt" }],
        ["list_files", { path: "." }],
        ["environment_start", {}],
      ] as const) {
        const out = await t.ask(tool, input, t.beto);
        expect({ tool, out }).toEqual({
          tool,
          out: { result: expect.stringContaining("may not use your cloud computer"), isError: true },
        });
        expect(out.result).not.toContain("owner-only-content");
      }
      // Ana, who owns Lia, reads it from the general channel, as on a paired runner she may use.
      expect((await t.ask("read_file", { path: "owner-notes.txt" })).result).toContain("owner-only-content");
    },
    SERVER_TEST_MS,
  );

  test(
    "a member who posts into the owner's live run doesn't reach the cloud through it: their message opens its own run, checked for them",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      expect(
        (await t.ask("write_file", { path: "owner-notes.txt", content: "owner-only-content" })).isError,
      ).toBe(false);
      expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(200);
      const runOf = async (messageId: string) =>
        (await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId)))[0];
      const long = await t.say(`@${t.lia.handle} [[slow:300]] tell me a long story about bread`, false);
      await waitFor(async () => server.deps.runtime.isBusy(t.lia.id));
      const own = await t.say(
        `@${t.lia.handle} [[tool:environment_start {}]] [[tool:read_file {"path":"owner-notes.txt"}]]`,
        false,
        t.beto,
      );
      await settle(server);
      const results = async (messageId: string) =>
        (await t.eventsOf(messageId))
          .filter((e) => e.kind === "tool_result")
          .map((e) => String(e.data.content));
      expect(await results(long)).toEqual([]);
      expect((await runOf(own))?.id).not.toBe((await runOf(long))?.id);
      expect(await results(own)).toEqual([
        expect.stringContaining("may not use your cloud computer"),
        expect.stringContaining("may not use your cloud computer"),
      ]);
      // The owner's stop holds: Beto's start, posted into her run, didn't lift it.
      expect((await call(t.ana, "GET", t.env)).body.status).toBe("stopped");
    },
    SERVER_TEST_MS,
  );

  test(
    "round 12: a run keeps the cloud it started with: switching the cloud off and on mid-run doesn't let a member's message into the owner's run",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      const board = await seedChannel(server, t.workspaceId, {
        name: "board",
        visibility: "private",
        members: [t.ana],
      });
      const placed = await call(t.ana, "PUT", `${t.w}/agents/${t.lia.id}/channels`, {
        channels: [t.general, board].map((channelId) => ({ channelId, replyMode: "mention" })),
      });
      expect(placed.status).toBe(200);
      const runOf = async (messageId: string) =>
        (await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, messageId)))[0];
      // The owner's run starts with the cloud chosen, so it loads the cloud tools.
      const long = await t.say(`@${t.lia.handle} [[slow:400]] tell me a long story about bread`, false);
      await waitFor(async () => server.deps.runtime.isBusy(t.lia.id));
      expect((await call(t.ana, "PUT", `${t.env}/target`, { runnerId: null })).status).toBe(200);
      const own = await t.say(
        `@${t.lia.handle} [[tool:read_file {"path":"owner-notes.txt"}]] [[tool:execute_code {"command":"echo member-was-here > member.txt"}]]`,
        false,
        t.beto,
      );
      expect((await t.toCloud()).status).toBe(200);
      const wrote = await t.ask(
        "write_file",
        { path: "owner-notes.txt", content: "owner-only-content" },
        t.ana,
        board,
      );
      expect(wrote.isError).toBe(false);
      await settle(server);
      const results = async (messageId: string) =>
        (await t.eventsOf(messageId))
          .filter((e) => e.kind === "tool_result")
          .map((e) => ({ content: String(e.data.content), isError: e.data.isError === true }));
      expect(await results(long)).toEqual([]);
      expect((await runOf(own))?.id).not.toBe((await runOf(long))?.id);
      const refused = { content: expect.stringContaining("may not use your cloud computer"), isError: true };
      expect(await results(own)).toEqual([refused, refused]);
    },
    SERVER_TEST_MS,
  );

  test(
    "a stop by the owner holds: her own routine or assignment turn, posting as her, can't start the computer again, and she can",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      expect((await t.ask("execute_code", { command: "true" })).isError).toBe(false);
      expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(200);
      const base = `${t.w}/routines`;
      const routine = (
        await call(t.ana, "POST", base, {
          agentId: t.lia.id,
          prompt: "[[tool:environment_start {}]]",
          target: { kind: "channel", channelId: t.general },
          trigger: { kind: "webhook" },
        })
      ).body;
      const runIds = async () =>
        (await server.deps.db.select({ id: runs.id }).from(runs).where(eq(runs.agentId, t.lia.id))).map(
          (r) => r.id,
        );
      const fire = async () => {
        const before = await runIds();
        expect((await call(t.ana, "POST", `${base}/${routine.id}/run`, {})).status).toBe(200);
        await settle(server);
        const [run] = (await runIds()).filter((id) => !before.includes(id));
        const events = await server.deps.db
          .select()
          .from(runEvents)
          .where(eq(runEvents.runId, run ?? ""))
          .orderBy(asc(runEvents.seq));
        return events.findLast((e) => e.kind === "tool_result")?.data;
      };
      // The routine's message is Ana's, but no person asked: environment_start is refused, the stop holds.
      expect(await fire()).toMatchObject({
        isError: true,
        content: expect.stringContaining("only your owner or an admin"),
      });
      expect((await call(t.ana, "GET", t.env)).body.status).toBe("stopped");
      // An assignment's turn posts as its owner, Ana, the way the motor does: no person asked either.
      const channel = await channelRow(server, t.general);
      const { message } = await postMessage(server.deps, {
        workspaceId: t.workspaceId,
        channel,
        author: { type: "person", id: t.ana.user.id },
        body: "[[tool:environment_start {}]]",
        clientId: newId("c"),
        meta: { assignmentTurn: { assignmentId: "a1", itemId: "", n: 1 } },
      });
      const [trigger] = await server.deps.db.select().from(messages).where(eq(messages.id, message.id));
      if (!trigger) throw new Error("no trigger");
      const turn = await server.deps.runtime.runFor({ agent: t.lia, channel, trigger });
      if (!turn.ok) throw new Error(turn.code);
      await turn.done;
      const turnEvents = await server.deps.db.select().from(runEvents).where(eq(runEvents.runId, turn.runId));
      expect(turnEvents.findLast((e) => e.kind === "tool_result")?.data).toMatchObject({
        isError: true,
        content: expect.stringContaining("only your owner or an admin"),
      });
      expect((await call(t.ana, "GET", t.env)).body.status).toBe("stopped");
      // Ana asking herself starts it; after the agent stops itself (no person's stop), the routine starts it.
      expect((await t.ask("environment_start", {})).result).toContain("ready");
      expect((await t.ask("environment_stop", {})).isError).toBe(false);
      expect(await fire()).toMatchObject({ isError: false });
      expect((await call(t.ana, "GET", t.env)).body.status).toBe("running");
      // An editor choosing the target again starts it clean: Ana's earlier stop no longer holds it.
      expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(200);
      expect((await t.toCloud()).status).toBe(200);
      expect((await t.ask("environment_stop", {})).isError).toBe(false);
      expect(await fire()).toMatchObject({ isError: false });
    },
    SERVER_TEST_MS,
  );
});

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
    "a provider that refuses to delete keeps the machine's id, and the next swap deletes it",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await t.ask("execute_code", { command: "true" });
      const id = await machineOf(t.lia.id);
      cloud.refusing.add("kill");
      try {
        const refused = await call(t.ana, "DELETE", t.env);
        expect(refused.status).toBe(502);
        expect(refused.body).toMatchObject({ error: { code: "sandbox.not_closed" } });
      } finally {
        cloud.refusing.delete("kill");
      }
      expect(await machineOf(t.lia.id)).toBe(id);
      expect(cloud.log).not.toContain(`kill ${id}`);
      await call(t.ana, "DELETE", t.env);
      expect(cloud.log).toContain(`kill ${id}`);
      expect(await machineOf(t.lia.id)).toBe("");
    },
    SERVER_TEST_MS,
  );

  test(
    "a pause the provider refused keeps the session counting until the machine's own idle pause",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true, cloudIdleMinutes: 10 });
      await t.toCloud();
      await t.ask("execute_code", { command: "true" });
      cloud.refusing.add("pause");
      try {
        clock += 2 * MIN;
        // Stopped all the same (no op starts), but the answer says the pause didn't happen.
        expect((await call(t.ana, "POST", `${t.env}/stop`)).status).toBe(502);
      } finally {
        cloud.refusing.delete("pause");
      }
      // The machine stays on until its own idle pause (10 minutes after the last use), and so does the count.
      clock += 30 * MIN;
      expect((await t.usage()).usedMonthMinutes).toBe(10);
    },
    SERVER_TEST_MS,
  );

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
    "a deny rule on the machine's folder also refuses the same path written relative",
    async () => {
      const t = await setup();
      await t.settings({ enabled: true });
      await t.toCloud();
      await call(t.ana, "PUT", `${t.env}/approval`, {
        mode: "auto",
        rules: [{ kind: "path", prefix: "/home/user/private", action: "deny" }],
      });
      const out = await t.ask("write_file", { path: "private/notes.md", content: "x" });
      expect(out).toEqual({ result: expect.stringContaining("Not written"), isError: true });
      // Refused in the plan: the machine wasn't even opened.
      expect(await machineOf(t.lia.id)).toBe("");
    },
    SERVER_TEST_MS,
  );
});

type Result = Extract<ModelContent, { type: "tool_result" }>;
/** The tool results of the last request that took results to the model. */
const lastResults = (): Result[] =>
  (
    requests
      .findLast((r) => r.messages.at(-1)?.content.some((c) => c.type === "tool_result"))
      ?.messages.at(-1)?.content ?? []
  ).filter((c): c is Result => c.type === "tool_result");

describe("the cloud environment's screen", () => {
  async function onCloud() {
    const t = await setup();
    await t.settings({ enabled: true });
    await t.toCloud();
    return t;
  }

  test(
    "only with the workspace turning it on: the toolset goes to the model, the actions run on the machine and the shot comes back as an image",
    async () => {
      const t = await onCloud();
      // Off (the default): no toolset in the request, the action is a tool that doesn't exist.
      expect((await t.ask("screenshot", {})).result).toContain("Unknown tool screenshot");
      expect(requests.at(-1)?.tools.some((x) => x.builtin === COMPUTER_TOOLSET)).toBe(false);
      expect((await call(t.beto, "PUT", `${t.w}/sandbox-settings`, { cloudScreen: true })).status).toBe(403);
      expect((await t.settings({ cloudScreen: true })).body).toMatchObject({
        cloudScreen: true,
        screenAvailable: true,
      });

      // One turn with four actions, as the API sends them: each one with the "computer" toolset.
      const message = await t.say(
        `@${t.lia.handle} [[tool:screenshot {}]] [[tool:left_click {"coordinate":[100,200]}]] [[tool:type {"text":"olá"}]] [[tool:key {"text":"Return"}]]`,
      );
      expect(requests.at(-1)?.tools.filter((x) => x.builtin === COMPUTER_TOOLSET)).toHaveLength(1);
      const results = lastResults();
      expect(results.map((r) => [r.toolset, r.isError, r.content])).toEqual([
        ["computer", false, "Screenshot 1280x800"],
        ["computer", false, "OK"],
        ["computer", false, "OK"],
        ["computer", false, "OK"],
      ]);
      const image = results[0]?.images?.[0];
      expect(image?.mediaType).toBe("image/png");
      expect(pngSize(new Uint8Array(Buffer.from(image?.data ?? "", "base64")))).toEqual({
        width: 1280,
        height: 800,
      });
      expect(results[1]?.images).toBeUndefined();
      expect(cloud.screenOf(await machineOf(t.lia.id))).toMatchObject({
        clicks: ["left_click 100,200"],
        typed: "olá",
        keys: ["Return"],
      });

      // In the run's steps the action shows as `computer`, and the image doesn't go into the database.
      const events = await t.eventsOf(message);
      const calls = events.filter((x) => x.kind === "tool_call").map((x) => x.data);
      expect(calls.map((d) => [d.name, (d.input as { action: string }).action])).toEqual([
        ["computer", "screenshot"],
        ["computer", "left_click"],
        ["computer", "type"],
        ["computer", "key"],
      ]);
      expect(JSON.stringify(events.map((x) => x.data))).not.toContain(image?.data.slice(0, 40) ?? "-");
    },
    SERVER_TEST_MS,
  );

  test(
    "the batch stops at the first action that fails: the next ones come back as not done and don't touch the screen",
    async () => {
      const t = await onCloud();
      await t.settings({ cloudScreen: true });
      await t.say(`@${t.lia.handle} [[tool:left_click {"coordinate":[5000,1]}]] [[tool:type {"text":"no"}]]`);
      expect(lastResults().map((r) => [r.toolset, r.isError, r.content])).toEqual([
        ["computer", true, expect.stringContaining("outside the 1280x800 screen")],
        ["computer", true, COMPUTER_HALTED],
      ]);
      cloud.badKeys.add("nokey");
      await t.say(
        `@${t.lia.handle} [[tool:type {"text":"one"}]] [[tool:key {"text":"nokey"}]] [[tool:type {"text":"two"}]]`,
      );
      const r = lastResults();
      expect(r.map((x) => x.isError)).toEqual([false, true, true]);
      expect(r[1]?.content).toContain("no such key nokey");
      expect(r[2]?.content).toBe(COMPUTER_HALTED);
      expect(cloud.screenOf(await machineOf(t.lia.id)).typed).toBe("one");
    },
    SERVER_TEST_MS,
  );

  test(
    "manual approval: looking runs by itself; touching the screen waits for a person, and 'remember' frees the rest",
    async () => {
      const t = await onCloud();
      await t.settings({ cloudScreen: true });
      expect((await call(t.ana, "PUT", `${t.env}/approval`, { mode: "manual", rules: [] })).status).toBe(200);
      const pending = async () =>
        (await call(t.ana, "GET", `${t.w}/approvals?status=pending`)).body.approvals as {
          id: string;
          tool: string;
          rememberLabel: string | null;
          payloadHash: string | null;
        }[];
      expect(await t.ask("screenshot", {})).toEqual({ result: "Screenshot 1280x800", isError: false });
      expect(await pending()).toEqual([]);
      const id = await machineOf(t.lia.id);

      await t.say(`@${t.lia.handle} [[tool:type {"text":"hunter2"}]]`, false);
      await waitFor(async () => (await pending()).length > 0);
      const [req] = await pending();
      expect(req).toMatchObject({
        tool: "computer",
        rememberLabel: "Control the screen of the cloud environment",
      });
      // Nothing was typed while nobody decides.
      expect(cloud.screenOf(id).typed).toBe("");
      expect(
        (
          await call(t.ana, "POST", `${t.w}/approvals/${req?.id}/approve`, {
            payloadHash: String(req?.payloadHash),
            remember: true,
          })
        ).status,
      ).toBe(200);
      await settle(server);
      expect(cloud.screenOf(id).typed).toBe("hunter2");
      expect(await t.ask("left_click", { coordinate: [1, 1] })).toEqual({ result: "OK", isError: false });
      expect(await pending()).toEqual([]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an action approved after the workspace turned the screen off doesn't run",
    async () => {
      const t = await onCloud();
      await t.settings({ cloudScreen: true });
      expect((await call(t.ana, "PUT", `${t.env}/approval`, { mode: "manual", rules: [] })).status).toBe(200);
      await t.ask("screenshot", {});
      const id = await machineOf(t.lia.id);
      await t.say(`@${t.lia.handle} [[tool:type {"text":"late"}]]`, false);
      await waitFor(
        async () => (await call(t.ana, "GET", `${t.w}/approvals?status=pending`)).body.approvals.length > 0,
      );
      const [req] = (await call(t.ana, "GET", `${t.w}/approvals?status=pending`)).body.approvals;
      await t.settings({ cloudScreen: false });
      await call(t.ana, "POST", `${t.w}/approvals/${req.id}/approve`, {
        payloadHash: String(req.payloadHash),
      });
      await settle(server);
      expect(cloud.screenOf(id).typed).toBe("");
      expect(lastResults().at(-1)?.content).toContain("Screen control is turned off");
    },
    SERVER_TEST_MS,
  );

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
