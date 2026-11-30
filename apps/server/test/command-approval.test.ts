// When the agent's commands and file writes wait for a person, apart from the sandbox, end to end with a real
// runner: Manual and Auto, prefix rules, deleting that always asks a person (K3, no "remember"), and the
// "deny" rule that also holds in a job's Claude Code. Each call goes through `runTool` with the tools the runtime
// would pick (`environmentToolsFor`); the approval card is the request the gate builds.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@vanr/engine/db";
import { RunnerClient } from "@vanr/runner/client";
import { executorCommand } from "@vanr/runner/jobs";
import { type DeviceStart, pair } from "@vanr/runner/pair";
import { type CommandSandbox, sandboxOff } from "@vanr/runner/sandbox";
import { asc, eq } from "drizzle-orm";
import { environmentToolsFor } from "../src/runners/agent-tools";
import { startJob } from "../src/runners/jobs";
import type { ApprovalOutcome, ApprovalRequest } from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { body, SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";
import { seedAgent, toolRun } from "./tool-run";

let server: RunningServer;
const clients: RunnerClient[] = [];
const homes: string[] = [];
beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);
afterAll(async () => {
  for (const c of clients) await c.stop();
  await server.stop();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
}, SERVER_TEST_MS);

let n = 0;
const email = (who: string) => `${who}${++n}@command-approval.test`;

async function api(who: Person, method: string, path: string, payload?: unknown) {
  const res = await who.browser.json(path, method, payload);
  return { status: res.status, body: res.status === 204 ? null : await body(res) };
}

/** A sandbox that says "on" and runs the command as it came: what matters here is the state the runner reports. */
const sandboxOn = (): CommandSandbox => ({
  status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
  wrap: async (input) => ({ command: input.command, blocked: () => [], release: () => {} }),
  close: async () => {},
});

type Rule = { kind: "command" | "path"; prefix: string; action: "allow" | "ask" | "deny" };

/** Ana owns the workspace and pairs a runner with the given sandbox; Beto is a member; Lia is Ana's agent on it. */
async function setup(sandbox: CommandSandbox) {
  const ana = await signedIn(server, "Ana", email("ana"));
  const { workspaceId, general } = await seedWorkspace(server, ana, "Workshop");
  const ws = `/api/v1/workspaces/${workspaceId}`;
  const beto = await memberOf(server, workspaceId, "Beto", email("beto"));
  const lia = await seedAgent(server, workspaceId, ana, { name: "Lia", channels: [general] });
  const home = mkdtempSync(join(tmpdir(), "runner-"));
  homes.push(home);
  let confirmed: Promise<unknown> = Promise.resolve();
  const config = await pair({
    server: server.url,
    home,
    workDir: join(home, "work"),
    print: () => {},
    onCode: (start: DeviceStart) => {
      confirmed = api(ana, "POST", `${ws}/runner-pairings/${start.userCode}/confirm`, {});
    },
    sleep: async () => {
      await confirmed;
    },
  });
  const runner = new RunnerClient({ sandbox, home, executors: [], browser: null, backoffBaseMs: 50 });
  clients.push(runner);
  runner.start();
  await runner.ready();
  expect(
    (await api(ana, "PUT", `${ws}/agents/${lia.id}/environment/target`, { runnerId: config.runnerId }))
      .status,
  ).toBe(200);
  const root = join(home, "work", `${lia.handle}-${lia.id.slice(-8)}`);
  mkdirSync(root, { recursive: true });

  const asked: ApprovalRequest[] = [];
  /** Ana asks Lia for one tool; a person `decision`s what the gate asks (by default, refuses). */
  const ask = async (tool: string, input: unknown, decision: ApprovalOutcome["decision"] = "rejected") => {
    const [agent] = await server.deps.db.select().from(schema.agents).where(eq(schema.agents.id, lia.id));
    if (!agent) throw new Error("agent gone");
    const tools = await environmentToolsFor({ deps: server.deps, agent });
    const run = await toolRun(server, { workspaceId, agent, channelId: general, asker: ana, tools });
    const out = await run.call(tool, input, {
      requestApproval: async (req) => {
        asked.push(req);
        return {
          id: `apv_${asked.length}`,
          decision,
          reason: "no",
          byName: "Ana",
          payloadHash: req.payloadHash,
        };
      },
    });
    return { result: out.content, isError: out.isError };
  };
  const policy = async (mode: "manual" | "auto", rules: Rule[] = []) => {
    const res = await api(ana, "PUT", `${ws}/agents/${lia.id}/environment/approval`, { mode, rules });
    expect(res.status).toBe(200);
    return res.body;
  };
  return { workspaceId, ws, general, ana, beto, lia, root, config, ask, asked, policy };
}

describe("the agent's command approval", () => {
  test(
    "the screen: Auto by default, only whoever edits the agent changes it, a repeated rule stays once, bad input is refused",
    async () => {
      const t = await setup(sandboxOn());
      const path = `${t.ws}/agents/${t.lia.id}/environment/approval`;
      expect((await api(t.beto, "GET", path)).body).toMatchObject({
        mode: "auto",
        rules: [],
        workspaceRequires: false,
        sandbox: "on",
        updatedBy: null,
      });
      expect((await api(t.beto, "PUT", path, { mode: "manual", rules: [] })).status).toBe(403);
      // Skip isn't offered: the API refuses it, and a row that still holds it reads and runs as Auto.
      expect((await api(t.ana, "PUT", path, { mode: "skip", rules: [] })).status).toBe(400);
      await server.deps.db
        .insert(schema.agentCommandPolicies)
        .values({ agentId: t.lia.id, workspaceId: t.workspaceId, mode: "skip" as "auto" });
      expect((await api(t.ana, "GET", path)).body.mode).toBe("auto");
      expect(await t.ask("execute_code", { command: "echo stored-skip" })).toEqual({
        result: expect.stringContaining("stored-skip"),
        isError: false,
      });
      await t.ask("execute_code", { command: "rm -f data.txt" });
      expect(t.asked.map((r) => r.effect)).toEqual(["K3"]);
      t.asked.length = 0;
      // The same command twice (its spacing doesn't count) stays once; an allow and a deny for the same start both
      // stay (deny wins); a path's spaces are part of its name.
      const saved = await t.policy("manual", [
        { kind: "command", prefix: "npm test", action: "allow" },
        { kind: "command", prefix: "npm  test", action: "allow" },
        { kind: "command", prefix: "npm  test", action: "deny" },
        { kind: "path", prefix: "secrets", action: "deny" },
        { kind: "path", prefix: "q  1", action: "deny" },
        { kind: "path", prefix: "q 1", action: "deny" },
      ]);
      expect(saved.mode).toBe("manual");
      expect(saved.rules).toEqual([
        { kind: "command", prefix: "npm test", action: "allow" },
        { kind: "command", prefix: "npm  test", action: "deny" },
        { kind: "path", prefix: "secrets", action: "deny" },
        { kind: "path", prefix: "q  1", action: "deny" },
        { kind: "path", prefix: "q 1", action: "deny" },
      ]);
      expect((await t.ask("execute_code", { command: "npm test" })).result).toContain("Not run");
      expect(saved.updatedBy).toBe(t.ana.user.id);
      const tooMany = Array.from({ length: 101 }, (_, i) => ({
        kind: "command",
        prefix: `c${i}`,
        action: "allow",
      }));
      expect((await api(t.ana, "PUT", path, { mode: "auto", rules: tooMany })).status).toBe(400);
      expect(
        (
          await api(t.ana, "PUT", path, {
            mode: "auto",
            rules: [{ kind: "command", prefix: "ls\nrm -rf /", action: "allow" }],
          })
        ).status,
      ).toBe(400);
      // A workspace that requires approval shows on the screen and puts the agent in manual.
      expect((await api(t.ana, "PUT", `${t.ws}/sandbox-settings`, { requireApproval: true })).status).toBe(
        200,
      );
      expect((await api(t.ana, "GET", path)).body.workspaceRequires).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "Auto runs alone with the sandbox on; without a sandbox it asks a person",
    async () => {
      const on = await setup(sandboxOn());
      expect(await on.ask("execute_code", { command: "echo auto-ok" })).toEqual({
        result: expect.stringContaining("auto-ok"),
        isError: false,
      });
      expect(on.asked).toEqual([]);

      const off = await setup(sandboxOff());
      expect(
        (await api(off.ana, "GET", `${off.ws}/agents/${off.lia.id}/environment/approval`)).body.sandbox,
      ).toBe("off");
      const ran = await off.ask("execute_code", { command: "echo no-sandbox" }, "approved");
      const [req] = off.asked;
      expect(req?.card.params?.commandPolicy).toEqual({ why: ["unsandboxed"], deletes: [], opaque: [] });
      expect(req?.rule?.label).toBe("echo no-sandbox");
      expect(ran.result).toContain("no-sandbox");
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a delete disguised in sh -c, sudo and xargs asks a person even with an allow rule, with no 'remember' and nothing run before",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [{ kind: "command", prefix: "rm", action: "allow" }]);
      writeFileSync(join(t.root, "data.txt"), "important\n");
      const refused = await t.ask("execute_code", { command: "echo ok && sh -c 'sudo rm -f data.txt'" });
      expect(refused.isError).toBe(true);
      const [req] = t.asked;
      expect(req).toMatchObject({ effect: "K3", rule: null });
      expect(req?.card.params?.commandPolicy).toEqual({ why: ["delete"], deletes: ["rm"], opaque: [] });
      expect(existsSync(join(t.root, "data.txt"))).toBe(true);

      // Other ways to delete also become K3.
      for (const command of ["ls | xargs rm -f", "git clean -fdx", "find . -name '*.txt' -delete"]) {
        await t.ask("execute_code", { command });
        expect({ command, effect: t.asked.at(-1)?.effect }).toEqual({ command, effect: "K3" });
      }
      expect(existsSync(join(t.root, "data.txt"))).toBe(true);
    },
    SERVER_TEST_MS,
  );

  test(
    "attack: a deny rule holds inside bash -c, sudo and with the binary's path, without opening a request",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [{ kind: "command", prefix: "git push", action: "deny" }]);
      for (const command of ["git push origin main", "bash -c 'git push'", "sudo /usr/bin/git push -f"]) {
        const r = await t.ask("execute_code", { command });
        expect({ command, r }).toEqual({
          command,
          r: {
            result: expect.stringContaining('refuses commands that start with "git push"'),
            isError: true,
          },
        });
      }
      expect(t.asked).toEqual([]);
      expect((await t.ask("execute_code", { command: "echo git push" })).result).toContain("git push");
    },
    SERVER_TEST_MS,
  );

  test(
    "Manual asks for everything but what a rule allows; the workspace's requirement beats Auto",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("manual", [{ kind: "command", prefix: "echo", action: "allow" }]);
      expect((await t.ask("execute_code", { command: "echo allowed" })).result).toContain("allowed");
      expect(t.asked).toEqual([]);
      await t.ask("execute_code", { command: "ls" });
      expect(t.asked[0]?.card.params?.commandPolicy).toEqual({ why: ["manual"], deletes: [], opaque: [] });

      await t.policy("auto");
      expect((await t.ask("execute_code", { command: "ls" })).isError).toBe(false);
      expect(t.asked).toHaveLength(1);
      expect((await api(t.ana, "PUT", `${t.ws}/sandbox-settings`, { requireApproval: true })).status).toBe(
        200,
      );
      await t.ask("execute_code", { command: "ls -a" });
      expect(t.asked[1]?.card.params?.commandPolicy).toEqual({ why: ["manual"], deletes: [], opaque: [] });
    },
    SERVER_TEST_MS,
  );

  test(
    "write_file and import_file follow the path rules; an absolute path doesn't escape a relative rule",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [
        { kind: "path", prefix: "secrets", action: "deny" },
        { kind: "path", prefix: "deploy", action: "ask" },
      ]);
      expect(await t.ask("write_file", { path: "a/../secrets/key.txt", content: "x" })).toEqual({
        result: expect.stringContaining('refuses writing under "secrets"'),
        isError: true,
      });
      expect(existsSync(join(t.root, "secrets"))).toBe(false);

      expect((await t.ask("write_file", { path: "notes/ok.md", content: "ok" })).isError).toBe(false);
      expect(existsSync(join(t.root, "notes/ok.md"))).toBe(true);

      await t.ask("write_file", { path: "deploy/run.sh", content: "echo" });
      expect(t.asked[0]?.card.params).toMatchObject({
        path: "deploy/run.sh",
        commandPolicy: { why: ["rule"] },
      });

      await t.ask("write_file", { path: join(t.root, "secrets/key.txt"), content: "x" });
      expect(t.asked[1]?.card.params?.commandPolicy).toMatchObject({ why: ["rule"] });
      expect(existsSync(join(t.root, "secrets"))).toBe(false);

      await t.ask("import_file", { fileId: "file_none", path: "secrets/k" });
      expect(t.asked).toHaveLength(2);
    },
    SERVER_TEST_MS,
  );

  test(
    "the live terminal: a PTY on the runner, raw output to the screen in order and clean text to the model, kept on the step",
    async () => {
      const t = await setup(sandboxOn());
      // Here only the terminal matters.
      await t.policy("auto");
      const sent = spyOn(server.deps.hub, "toChannel");
      try {
        const command =
          "[ -t 1 ] && printf '\\033[32mgreen\\033[0m\\n'; printf 'loading 10%%\\rloading 100%%\\n'; stty size <&1; read x; echo \"input=[$x]\"";
        const posted = await api(t.ana, "POST", `${t.ws}/channels/${t.general}/messages`, {
          body: `@${t.lia.handle} [[tool:execute_code ${JSON.stringify({ command })}]]`,
          clientId: "terminal",
        });
        await settle(server);
        const [run] = await server.deps.db
          .select()
          .from(schema.runs)
          .where(eq(schema.runs.sourceMessageId, posted.body.id));
        const events = await server.deps.db
          .select()
          .from(schema.runEvents)
          .where(eq(schema.runEvents.runId, run?.id ?? ""))
          .orderBy(asc(schema.runEvents.seq));
        const result = events.find((e) => e.kind === "tool_result")?.data ?? {};
        // The model reads clean text: no escapes, the `\r` applied, and the input closed (it doesn't wait).
        expect(result.isError).toBe(false);
        expect(String(result.content)).toContain("green\nloading 100%\n30 120\ninput=[]");
        expect(String(result.content)).not.toContain("\x1b");
        expect(String(result.content)).not.toContain("loading 10%");
        // The screen gets the raw output, in pieces, each with its position.
        const chunks = sent.mock.calls
          .map(([, e]) => e as { type: string; chunk?: string; offset?: number })
          .filter((e) => e.type === "run.tool_terminal");
        expect(chunks.length).toBeGreaterThan(0);
        let at = 0;
        for (const c of chunks) {
          expect(c.offset).toBe(at);
          at += c.chunk?.length ?? 0;
        }
        const raw = chunks.map((c) => c.chunk).join("");
        expect(raw).toContain("\x1b[32mgreen\x1b[0m\r\n");
        // And it stays on the step, for the run's steps later.
        expect(result.terminal).toBe(raw);
        expect(result.terminalCut).toBe(false);
      } finally {
        sent.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a workspace that requires approval asks even where the agent's allow rule would run",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [{ kind: "command", prefix: "npm test", action: "allow" }]);
      expect((await api(t.ana, "PUT", `${t.ws}/sandbox-settings`, { requireApproval: true })).status).toBe(
        200,
      );
      await t.ask("execute_code", { command: "npm test" });
      expect(t.asked).toHaveLength(1);
      expect(t.asked[0]?.card.params?.commandPolicy).toMatchObject({ why: ["manual"] });
    },
    SERVER_TEST_MS,
  );

  test(
    "a runner that doesn't say it keeps deny rules gets no job with them",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [{ kind: "command", prefix: "git push", action: "deny" }]);
      const has = spyOn(server.deps.runners, "has").mockReturnValue(false);
      const call = spyOn(server.deps.runners, "call");
      try {
        await expect(
          startJob(server.deps, {
            workspaceId: t.workspaceId,
            runnerId: t.config.runnerId,
            agent: { id: t.lia.id, handle: t.lia.handle },
            executor: "claude_code",
            title: "Job",
            prompt: "do it",
          }),
        ).rejects.toThrow("too old");
        expect(call.mock.calls.filter(([, op]) => op === "job.start")).toEqual([]);
      } finally {
        has.mockRestore();
        call.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a Codex or shell job, which can't keep a deny rule, isn't started for an agent with one",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [{ kind: "command", prefix: "git push", action: "deny" }]);
      const call = spyOn(server.deps.runners, "call");
      try {
        for (const executor of ["codex", "shell"] as const)
          await expect(
            startJob(server.deps, {
              workspaceId: t.workspaceId,
              runnerId: t.config.runnerId,
              agent: { id: t.lia.id, handle: t.lia.handle },
              executor,
              title: "Job",
              prompt: "do it",
            }),
          ).rejects.toThrow("can't keep it");
        expect(call.mock.calls.filter(([, op]) => op === "job.start")).toEqual([]);
      } finally {
        call.mockRestore();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "a deny rule goes in job.start and becomes --disallowedTools for Claude Code",
    async () => {
      const t = await setup(sandboxOn());
      await t.policy("auto", [
        { kind: "command", prefix: "git push", action: "deny" },
        { kind: "command", prefix: "npm test", action: "allow" },
        { kind: "path", prefix: "secrets", action: "deny" },
      ]);
      const call = spyOn(server.deps.runners, "call").mockImplementation((async () => ({
        startedAt: new Date().toISOString(),
      })) as never);
      try {
        await startJob(server.deps, {
          workspaceId: t.workspaceId,
          runnerId: t.config.runnerId,
          agent: { id: t.lia.id, handle: t.lia.handle },
          executor: "claude_code",
          title: "Job",
          prompt: "do it",
        });
        const [, op, payload] = call.mock.calls[0] as unknown as [string, string, { deny?: string[] }];
        expect(op).toBe("job.start");
        expect(payload.deny).toEqual(["git push"]);
      } finally {
        call.mockRestore();
      }
      const { args } = executorCommand(
        "claude_code",
        { prompt: "x", cwd: "/w", deny: ["git push"] },
        { claude: "claude", codex: "codex" },
        "own",
      );
      const at = args.indexOf("--disallowedTools");
      expect(args.slice(at, at + 2)).toEqual(["--disallowedTools", "Bash(git push),Bash(git push:*)"]);
    },
    SERVER_TEST_MS,
  );
});
