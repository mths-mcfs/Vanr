import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HARNESS_EXECUTORS,
  type HarnessExecutor,
  type Runner,
  type RunnerAccess,
  type RunnerCli,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  ACP_HARNESS_FEATURE,
  opArgs,
  RUNNER_PROTOCOL,
  RUNNER_TOOLS,
  runnerFrame,
} from "@vanr/engine/runner-protocol";
import { Access, RunnerError } from "@vanr/runner/access";
import { CliWatch } from "@vanr/runner/cli";
import { Harnesses } from "@vanr/runner/harness";
import { McpBridge } from "@vanr/runner/mcp";
import { defaultPolicyContext, sandboxOff } from "@vanr/runner/sandbox";
import { eq } from "drizzle-orm";
import { executorsOf } from "../src/assignments/core";
import { createAssignment, runAgentJob } from "../src/assignments/engine";
import {
  EXECUTOR_MODELS,
  EXECUTOR_SPECS,
  executorModelOk,
  executorProblem,
  HARNESS_MODEL_ID_RE,
  harnessView,
  runHarnessFor,
} from "../src/runners/plans";
import { remoteProvider } from "../src/runtime/remote-harness";
import { ToolInputError } from "../src/runtime/tools";
import type { RunningServer } from "../src/server";
import { type Browser, body, SERVER_TEST_MS, signedIn, startTestServer } from "./harness";
import { principalIn, seedWorkspace } from "./seed";

let server: RunningServer;
const openSockets: WebSocket[] = [];
const tempDirs: string[] = [];

beforeAll(async () => {
  server = await startTestServer();
}, SERVER_TEST_MS);

afterAll(async () => {
  for (const ws of openSockets) ws.close();
  await server.stop();
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
}, SERVER_TEST_MS);

let seq = 0;
const nextEmail = (tag: string) => `${tag}${++seq}@acp-contract.test`;

async function api(browser: Browser, method: string, path: string, payload?: unknown) {
  const res = await browser.json(path, method, payload);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: asserted by callers in tests
  const parsed: any = text ? JSON.parse(text) : null;
  return { status: res.status, body: parsed };
}

interface FakeWsRunner {
  runnerId: string;
  ws: WebSocket;
  received: Record<string, unknown>[];
  nextRequest: () => Promise<{ id: string; op: string; args: Record<string, unknown> }>;
  sendResult: (id: string, data: unknown) => void;
  sendHarnessEvent: (id: string, text: string) => void;
  close: () => Promise<void>;
}

async function connectFakeRunner(
  browser: Browser,
  workspaceId: string,
  hello: {
    name?: string;
    executors: HarnessExecutor[];
    access: RunnerAccess;
    cli: Partial<Record<HarnessExecutor, RunnerCli>>;
    features?: string[];
  },
): Promise<FakeWsRunner> {
  const pairRes = await body(
    await fetch(`${server.url}/api/v1/runner-pairings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        os: "linux",
        arch: "x64",
        hostname: hello.name ?? `acp-host-${++seq}`,
        version: "0.5.0",
      }),
    }),
  );
  const confirm = await api(
    browser,
    "POST",
    `/api/v1/workspaces/${workspaceId}/runner-pairings/${pairRes.userCode}/confirm`,
    { name: hello.name ?? "ACP Host" },
  );
  expect(confirm.status).toBe(200);
  const tokenRes = await body(
    await fetch(`${server.url}/api/v1/runner-pairings/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: pairRes.deviceCode }),
    }),
  );
  const runnerId = tokenRes.runnerId as string;
  const sessionRes = await body(
    await fetch(`${server.url}/api/v1/runners/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokenRes.token}`,
      },
      body: JSON.stringify({ runnerId, protocol: RUNNER_PROTOCOL, version: "0.5.0" }),
    }),
  );
  const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/api/v1/runners/connect`);
  openSockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
  });
  const received: Record<string, unknown>[] = [];
  const requestWaiters: ((req: { id: string; op: string; args: Record<string, unknown> }) => void)[] = [];
  const pendingRequests: { id: string; op: string; args: Record<string, unknown> }[] = [];
  let closedCode: number | null = null;
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (ev) => {
      closedCode = ev.code;
      resolve(ev.code);
    });
  });
  const welcomed = new Promise<void>((resolve, reject) => {
    ws.addEventListener("message", (ev) => {
      const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
      received.push(frame);
      if (frame.type === "welcome") resolve();
      if (frame.type === "rejected") reject(new Error(`rejected: ${JSON.stringify(frame)}`));
      if (frame.type === "request") {
        const req = {
          id: String(frame.id),
          op: String(frame.op),
          args: (frame.args ?? {}) as Record<string, unknown>,
        };
        const waiter = requestWaiters.shift();
        if (waiter) waiter(req);
        else pendingRequests.push(req);
      }
    });
    ws.addEventListener("close", (ev) => {
      if (ev.code !== 1000) reject(new Error(`closed before welcome: ${ev.code} ${ev.reason}`));
    });
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      session: sessionRes.session,
      version: "0.5.0",
      protocol: RUNNER_PROTOCOL,
      os: "linux",
      arch: "x64",
      hostname: hello.name ?? "acp-host",
      workDir: "/tmp/work",
      paused: false,
      access: hello.access,
      browser: false,
      executors: hello.executors,
      cli: hello.cli,
      jobs: [],
      sandbox: { state: "on", engine: "bubblewrap", reason: null },
      ...(hello.features !== undefined ? { features: hello.features } : {}),
    }),
  );
  await welcomed;
  expect(closedCode).toBeNull();
  return {
    runnerId,
    ws,
    received,
    nextRequest: () =>
      new Promise((resolve) => {
        const queued = pendingRequests.shift();
        if (queued) resolve(queued);
        else requestWaiters.push(resolve);
      }),
    sendResult: (id, data) => ws.send(JSON.stringify({ type: "result", id, ok: true, data })),
    sendHarnessEvent: (id, text) =>
      ws.send(JSON.stringify({ type: "harness.event", id, event: { kind: "text", text } })),
    close: async () => {
      ws.close(1000, "done");
      await closed;
      await server.deps.runners.settled();
    },
  };
}

const ALL_TOOLS_ON: RunnerAccess["tools"] = {
  browser: false,
  claude: true,
  codex: true,
  commands: true,
  antigravity: true,
  acp: true,
  opencode: true,
  cursor: true,
  cline: true,
  copilot: true,
  hermes: true,
};

const ALL_CLI_READY: Partial<Record<HarnessExecutor, RunnerCli>> = {
  claude_code: { version: "2.1.0", login: "subscription", plan: "max" },
  codex: { version: "0.162.0", login: "subscription", plan: "chatgpt" },
  antigravity: { version: "1.0.0", login: "subscription", plan: "pro" },
  acp: { version: "0.1.0", login: "configured", plan: null },
  opencode: { version: "2.4.3", login: "subscription", plan: null },
  cursor: { version: "1.2.0", login: "subscription", plan: "pro" },
  cline: { version: "3.0.0", login: "subscription", plan: null },
  copilot: { version: "1.0.0", login: "subscription", plan: "pro" },
  hermes: { version: "0.9.0", login: "configured", plan: null },
};

describe("runner protocol ACP contract and backwards compatibility", () => {
  test("helloFrame accepts all 9 executors simultaneously and also accepts a legacy runner payload", () => {
    const fullHello = {
      type: "hello",
      session: `rst_${"a".repeat(24)}`,
      version: "0.5.0",
      protocol: RUNNER_PROTOCOL,
      os: "linux",
      arch: "x64",
      hostname: "full-box",
      workDir: "/tmp/work",
      paused: false,
      access: { folders: [], tools: ALL_TOOLS_ON },
      browser: false,
      executors: [...HARNESS_EXECUTORS],
      cli: ALL_CLI_READY,
      jobs: [],
      sandbox: { state: "on", engine: "bubblewrap", reason: null },
      features: [ACP_HARNESS_FEATURE],
    };
    const parsedFull = runnerFrame.safeParse(fullHello);
    expect(parsedFull.success).toBe(true);
    if (parsedFull.success && parsedFull.data.type === "hello") {
      expect(parsedFull.data.executors).toEqual([...HARNESS_EXECUTORS]);
      expect(parsedFull.data.cli.acp?.login).toBe("configured");
      expect(parsedFull.data.cli.hermes?.login).toBe("configured");
      expect(parsedFull.data.features).toContain(ACP_HARNESS_FEATURE);
    }

    // Legacy protocol 2 runner: only 2 executors, only 4 tool booleans, no features field.
    const legacyHello = {
      type: "hello",
      session: `rst_${"b".repeat(24)}`,
      version: "0.3.0",
      protocol: RUNNER_PROTOCOL,
      os: "linux",
      arch: "x64",
      hostname: "legacy-box",
      workDir: "/tmp/work",
      paused: false,
      access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: false } },
      browser: false,
      executors: ["claude_code", "codex"],
      cli: { claude_code: { version: "2.0.0", login: "subscription", plan: "pro" } },
      jobs: [],
    };
    const parsedLegacy = runnerFrame.safeParse(legacyHello);
    expect(parsedLegacy.success).toBe(true);
    if (parsedLegacy.success && parsedLegacy.data.type === "hello") {
      expect(parsedLegacy.data.executors).toEqual(["claude_code", "codex"]);
      expect(parsedLegacy.data.features).toEqual([]);
      expect(parsedLegacy.data.access.tools.antigravity).toBeUndefined();
      expect(parsedLegacy.data.access.tools.acp).toBeUndefined();
    }
  });

  test("harness.turn accepts all 9 executors while job.start stays restricted to claude_code, codex, and shell", () => {
    for (const executor of HARNESS_EXECUTORS) {
      expect(
        opArgs["harness.turn"].safeParse({
          runId: "run_12345678",
          executor,
          system: "You are an agent.",
          prompt: "Hello",
          tools: [],
        }).success,
      ).toBe(true);
    }
    for (const allowed of ["claude_code", "codex", "shell"] as const) {
      expect(
        opArgs["job.start"].safeParse({
          jobId: "job_1",
          executor: allowed,
          title: "Work",
          prompt: "Do work",
        }).success,
      ).toBe(true);
    }
    for (const acpExecutor of ["antigravity", "acp", "opencode", "cursor", "cline", "copilot", "hermes"]) {
      expect(
        opArgs["job.start"].safeParse({
          jobId: "job_1",
          executor: acpExecutor,
          title: "Work",
          prompt: "Do work",
        }).success,
      ).toBe(false);
    }
    for (const tool of RUNNER_TOOLS) {
      expect(opArgs["access.reduce"].safeParse({ disableTool: tool }).success).toBe(true);
    }
    expect(
      runnerFrame.safeParse({
        type: "result",
        id: "rq_1",
        ok: false,
        error: { code: "unsupported", message: "ACP not implemented yet" },
      }).success,
    ).toBe(true);
  });

  test("runner Harnesses.turn rejects all disabled registered ACP executors with not_allowed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-guard-"));
    tempDirs.push(dir);
    const bridge = new McpBridge(join(dir, "home"));
    try {
      const access = new Access(() => ({
        access: { folders: [], tools: { claude: false, codex: false, commands: false, browser: false } },
        workDir: join(dir, "work"),
        paused: false,
      }));
      const cli = new CliWatch({ bins: { claude: "/bin/false", codex: "/bin/false" }, installed: [] });
      const harnesses = new Harnesses({
        home: join(dir, "home"),
        access,
        bins: { claude: "/bin/false", codex: "/bin/false" },
        cli,
        bridge,
        mcpCommand: [process.execPath, "-e", ""],
        sandbox: sandboxOff(),
        policy: defaultPolicyContext(join(dir, "home")),
      });
      const expected = [
        ["antigravity", "not_allowed"],
        ["acp", "not_allowed"],
        ["opencode", "not_allowed"],
        ["cursor", "not_allowed"],
        ["cline", "not_allowed"],
        ["copilot", "not_allowed"],
        ["hermes", "not_allowed"],
      ] as const;
      for (const [executor, code] of expected) {
        const err = await harnesses
          .turn(
            { id: "agt_0000000012345678", handle: "lia" },
            {
              runId: "run_00000001",
              executor,
              system: "System",
              prompt: "Hi",
              tools: [],
            },
            {
              signal: new AbortController().signal,
              emit: () => {},
              callTool: async () => ({ content: "", isError: false }),
            },
          )
          .catch((e) => e);
        expect(err).toBeInstanceOf(RunnerError);
        expect((err as RunnerError).code).toBe(code);
      }
    } finally {
      bridge.close();
    }
  });
});

describe("ACP feature gate, login semantics, routing, access reduction, assignments, and Principal Agent lock", () => {
  test(
    "rolling-deploy compat: GET and PUT /runtime omit ACP options for legacy runners while still returning runner_old on explicit ACP requests",
    async () => {
      const ana = await signedIn(server, "Ana", nextEmail("ana-legacy-rt"));
      const { workspaceId } = await seedWorkspace(server, ana, "LegacyRuntime");
      const principal = await principalIn(server, workspaceId);
      const runtimePath = `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`;

      // Without any runner: only legacy options appear, and explicit ACP switch reports no_environment.
      const noRunnerGet = await api(ana.browser, "GET", runtimePath);
      expect(noRunnerGet.status).toBe(200);
      expect((noRunnerGet.body.options as { kind: string }[]).map((o) => o.kind)).toEqual([
        "model",
        "claude_code",
        "codex",
      ]);
      const noRunnerAcp = await api(ana.browser, "PUT", runtimePath, {
        harness: "antigravity",
        agreeToPlanTerms: true,
      });
      expect(noRunnerAcp.status).toBe(409);
      expect(noRunnerAcp.body.error.code).toBe("harness.unavailable");
      expect(noRunnerAcp.body.error.params.reason).toBe("no_environment");

      const legacyRunner = await connectFakeRunner(ana.browser, workspaceId, {
        name: "Protocol 2 Legacy",
        executors: ["claude_code", "codex"],
        access: { folders: [], tools: { browser: false, claude: true, codex: true, commands: true } },
        cli: {
          claude_code: { version: "2.0.0", login: "subscription", plan: "pro" },
          codex: { version: "0.162.0", login: "subscription", plan: "chatgpt" },
        },
      });
      try {
        await server.deps.db
          .update(schema.agents)
          .set({ environmentId: legacyRunner.runnerId })
          .where(eq(schema.agents.id, principal.id));

        const legacyGet = await api(ana.browser, "GET", runtimePath);
        expect(legacyGet.status).toBe(200);
        expect((legacyGet.body.options as { kind: string }[]).map((o) => o.kind)).toEqual([
          "model",
          "claude_code",
          "codex",
        ]);
        expect(
          (legacyGet.body.runners as { runnerId: string; options: { kind: string }[] }[])
            .find((r) => r.runnerId === legacyRunner.runnerId)
            ?.options.map((o) => o.kind),
        ).toEqual(["claude_code", "codex"]);

        const legacyPut = await api(ana.browser, "PUT", runtimePath, {
          harness: "model",
          model: principal.model,
        });
        expect(legacyPut.status).toBe(200);
        expect((legacyPut.body.options as { kind: string }[]).map((o) => o.kind)).toEqual([
          "model",
          "claude_code",
          "codex",
        ]);
        expect(
          (legacyPut.body.runners as { runnerId: string; options: { kind: string }[] }[])
            .find((r) => r.runnerId === legacyRunner.runnerId)
            ?.options.map((o) => o.kind),
        ).toEqual(["claude_code", "codex"]);

        for (const harness of ["antigravity", "acp"] as const) {
          const denied = await api(ana.browser, "PUT", runtimePath, {
            harness,
            agreeToPlanTerms: true,
          });
          expect(denied.status).toBe(409);
          expect(denied.body.error.code).toBe("harness.unavailable");
          expect(denied.body.error.params.reason).toBe("runner_old");
        }

        // Once an ACP-capable runner connects, GET /runtime exposes all ACP options for it while keeping the legacy runner filtered.
        const acpRunner = await connectFakeRunner(ana.browser, workspaceId, {
          name: "ACP Ready",
          executors: [...HARNESS_EXECUTORS],
          access: { folders: [], tools: ALL_TOOLS_ON },
          cli: ALL_CLI_READY,
          features: [ACP_HARNESS_FEATURE],
        });
        try {
          await server.deps.db
            .update(schema.agents)
            .set({ environmentId: acpRunner.runnerId })
            .where(eq(schema.agents.id, principal.id));
          const acpGet = await api(ana.browser, "GET", runtimePath);
          expect(acpGet.status).toBe(200);
          expect((acpGet.body.options as { kind: string }[]).map((o) => o.kind)).toEqual([
            "model",
            ...HARNESS_EXECUTORS,
          ]);
          const runnersList = acpGet.body.runners as { runnerId: string; options: { kind: string }[] }[];
          expect(
            runnersList.find((r) => r.runnerId === legacyRunner.runnerId)?.options.map((o) => o.kind),
          ).toEqual(["claude_code", "codex"]);
          expect(
            runnersList.find((r) => r.runnerId === acpRunner.runnerId)?.options.map((o) => o.kind),
          ).toEqual([...HARNESS_EXECUTORS]);
        } finally {
          await acpRunner.close();
        }
      } finally {
        await legacyRunner.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "connected runner without harness.acp.1 returns runner_old across executorProblem, harnessView, and runHarnessFor",
    async () => {
      const ana = await signedIn(server, "Ana", nextEmail("ana-old"));
      const { workspaceId } = await seedWorkspace(server, ana, "OldRunner");
      const principal = await principalIn(server, workspaceId);
      const nonPrimary = { ...principal, isPrimary: false };

      const oldRunner = await connectFakeRunner(ana.browser, workspaceId, {
        name: "Legacy Laptop",
        executors: ["claude_code", "antigravity", "acp"],
        access: { folders: [], tools: ALL_TOOLS_ON },
        cli: ALL_CLI_READY,
        features: [],
      });
      try {
        await server.deps.db
          .update(schema.agents)
          .set({ environmentId: oldRunner.runnerId })
          .where(eq(schema.agents.id, principal.id));
        const [runnerRow] = await server.deps.db
          .select()
          .from(schema.runners)
          .where(eq(schema.runners.id, oldRunner.runnerId));
        if (!runnerRow) throw new Error("missing runner row");
        const hasFeature = (f: string) => server.deps.runners.has(oldRunner.runnerId, f);

        expect(executorProblem(runnerRow, "claude_code", hasFeature)).toBeNull();
        expect(executorProblem(runnerRow, "antigravity", hasFeature)).toBe("runner_old");
        expect(executorProblem(runnerRow, "acp", hasFeature)).toBe("runner_old");
        // Without a feature checker callback (or offline), ACP executors consistently report runner_old.
        expect(executorProblem(runnerRow, "antigravity")).toBe("runner_old");
        expect(executorProblem(runnerRow, "acp")).toBe("runner_old");

        const agentWithEnv = { ...nonPrimary, environmentId: oldRunner.runnerId };
        const view = await harnessView(server.deps, agentWithEnv, ana.user.id);
        expect(view.options.find((o) => o.kind === "claude_code")).toMatchObject({
          available: true,
          reason: null,
        });
        expect(view.options.find((o) => o.kind === "antigravity")).toMatchObject({
          available: false,
          reason: "runner_old",
        });
        expect(view.options.find((o) => o.kind === "acp")).toMatchObject({
          available: false,
          reason: "runner_old",
        });

        expect(
          await runHarnessFor(server.deps, { ...agentWithEnv, harnessKind: "antigravity" }, ana.user.id),
        ).toMatchObject({
          kind: "unavailable",
          executor: "antigravity",
          code: "runner_old",
        });
        expect(
          await runHarnessFor(server.deps, { ...agentWithEnv, harnessKind: "acp" }, ana.user.id),
        ).toMatchObject({
          kind: "unavailable",
          executor: "acp",
          code: "runner_old",
        });

        const denied = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "antigravity", agreeToPlanTerms: true },
        );
        expect(denied.status).toBe(409);
        expect(denied.body.error.code).toBe("harness.unavailable");
        expect(denied.body.error.params.reason).toBe("runner_old");
      } finally {
        await oldRunner.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "connected runner with harness.acp.1 enforces subscription vs configured logins, routes ACP turns, and supports disableTool",
    async () => {
      const ana = await signedIn(server, "Ana", nextEmail("ana-acp"));
      const { workspaceId } = await seedWorkspace(server, ana, "AcpRunner");
      const principal = await principalIn(server, workspaceId);

      const acpRunner = await connectFakeRunner(ana.browser, workspaceId, {
        name: "ACP Workstation",
        executors: [...HARNESS_EXECUTORS],
        access: { folders: [], tools: ALL_TOOLS_ON },
        cli: ALL_CLI_READY,
        features: [ACP_HARNESS_FEATURE],
      });
      try {
        await server.deps.db
          .update(schema.agents)
          .set({ environmentId: acpRunner.runnerId })
          .where(eq(schema.agents.id, principal.id));

        // GET /runners returns all 9 executors and the reported CLI login/config states.
        const listed = await api(ana.browser, "GET", `/api/v1/workspaces/${workspaceId}/runners`);
        expect(listed.status).toBe(200);
        const runnerDto = (listed.body.runners as Runner[]).find((r) => r.id === acpRunner.runnerId);
        expect(runnerDto).toBeDefined();
        expect(runnerDto?.executors).toEqual([...HARNESS_EXECUTORS]);
        expect(runnerDto?.cli.acp?.login).toBe("configured");
        expect(runnerDto?.cli.hermes?.login).toBe("configured");
        expect(runnerDto?.cli.antigravity?.login).toBe("subscription");

        const [runnerRow] = await server.deps.db
          .select()
          .from(schema.runners)
          .where(eq(schema.runners.id, acpRunner.runnerId));
        if (!runnerRow) throw new Error("missing runner row");
        const hasFeature = (f: string) => server.deps.runners.has(acpRunner.runnerId, f);

        // Subscription executors: antigravity requires "subscription" and rejects api_key, configured, none.
        expect(executorProblem(runnerRow, "antigravity", hasFeature)).toBeNull();
        for (const badLogin of ["api_key", "configured", "none", "unknown"] as const) {
          const mutated = {
            ...runnerRow,
            cli: { ...runnerRow.cli, antigravity: { version: "1.0.0", login: badLogin, plan: null } },
          };
          expect(executorProblem(mutated, "antigravity", hasFeature)).toBe("not_logged_in");
        }

        // Configured executors: acp and hermes accept "configured" and reject none, api_key, unknown, subscription.
        for (const configuredExec of ["acp", "hermes"] as const) {
          expect(EXECUTOR_SPECS[configuredExec].acceptedLogins).toEqual(["configured"]);
          expect(executorProblem(runnerRow, configuredExec, hasFeature)).toBeNull();
          for (const badLogin of ["none", "api_key", "unknown", "subscription"] as const) {
            const mutated = {
              ...runnerRow,
              cli: { ...runnerRow.cli, [configuredExec]: { version: "1.0.0", login: badLogin, plan: null } },
            };
            expect(executorProblem(mutated, configuredExec, hasFeature)).toBe("not_logged_in");
          }
        }

        // PUT /runtime accepts antigravity and acp on the ready runner.
        const toAntigravity = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "antigravity", agreeToPlanTerms: true },
        );
        expect(toAntigravity.status).toBe(200);
        expect(toAntigravity.body.harness).toBe("antigravity");

        const toAcp = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "acp", agreeToPlanTerms: true },
        );
        expect(toAcp.status).toBe(200);
        expect(toAcp.body.harness).toBe("acp");

        // PUT /runtime accepts a valid custom model ID and rejects flag injection on ACP harnesses.
        const customModelOk = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "acp", model: "anthropic/claude-sonnet-4-5" },
        );
        expect(customModelOk.status).toBe(200);
        expect(customModelOk.body.resolvedModel).toBe("anthropic/claude-sonnet-4-5");

        const injectedModel = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "acp", model: "--evil" },
        );
        expect(injectedModel.status).toBe(400);

        // Principal Agent (isPrimary: true) stays locked to model even when its row has an ACP harness!
        const [savedPrincipal] = await server.deps.db
          .select()
          .from(schema.agents)
          .where(eq(schema.agents.id, principal.id));
        if (!savedPrincipal) throw new Error("missing principal");
        expect(savedPrincipal.isPrimary).toBe(true);
        expect(savedPrincipal.harnessKind).toBe("acp");
        expect(await runHarnessFor(server.deps, savedPrincipal, ana.user.id)).toEqual({ kind: "model" });
        expect(
          await runHarnessFor(server.deps, { ...savedPrincipal, harnessKind: "antigravity" }, ana.user.id),
        ).toEqual({ kind: "model" });

        // Custom remote harness model falls back to its ID as modelLabel instead of null.
        const toCodexCustom = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "codex", model: "gpt-5.3-codex", agreeToPlanTerms: true },
        );
        expect(toCodexCustom.status).toBe(200);
        const agentsAfterCustom = await api(ana.browser, "GET", `/api/v1/workspaces/${workspaceId}/agents`);
        expect(agentsAfterCustom.status).toBe(200);
        type ListedAgent = {
          id: string;
          harness: { kind: string; model: string; modelLabel: string | null };
        };
        const agentWithCustom = (agentsAfterCustom.body.agents as ListedAgent[]).find(
          (a) => a.id === principal.id,
        );
        expect(agentWithCustom?.harness).toMatchObject({
          kind: "codex",
          model: "gpt-5.3-codex",
          modelLabel: "gpt-5.3-codex",
        });

        const toCodexDefault = await api(
          ana.browser,
          "PUT",
          `/api/v1/workspaces/${workspaceId}/agents/${principal.id}/runtime`,
          { harness: "codex", model: "", agreeToPlanTerms: true },
        );
        expect(toCodexDefault.status).toBe(200);
        const agentsAfterDefault = await api(ana.browser, "GET", `/api/v1/workspaces/${workspaceId}/agents`);
        const agentWithDefault = (agentsAfterDefault.body.agents as ListedAgent[]).find(
          (a) => a.id === principal.id,
        );
        expect(agentWithDefault?.harness).toMatchObject({
          kind: "codex",
          model: "",
          modelLabel: null,
        });

        // Non-primary agent routes to remoteProvider with executor: "antigravity" and "acp".
        for (const executor of ["antigravity", "acp"] as const) {
          const picked = await runHarnessFor(
            server.deps,
            { ...savedPrincipal, isPrimary: false, harnessKind: executor },
            ana.user.id,
          );
          expect(picked.kind).toBe("remote");
          if (picked.kind !== "remote") throw new Error("expected remote harness");
          expect(picked.executor).toBe(executor);

          const provider = remoteProvider(server.deps, {
            runId: `run_live_${executor}`,
            agent: { id: principal.id, handle: principal.handle },
            sectorId: null,
            harness: picked,
            invoke: async () => ({ content: "", isError: false }),
          });
          const events: unknown[] = [];
          const streamPromise = (async () => {
            for await (const ev of provider.stream({
              model: "claude-haiku-5-5",
              system: "You are helpful.",
              messages: [{ role: "user", content: [{ type: "text", text: `Ping ${executor}` }] }],
              tools: [],
              maxTokens: 1000,
              signal: new AbortController().signal,
            })) {
              events.push(ev);
            }
          })();
          const req = await acpRunner.nextRequest();
          expect(req.op).toBe("harness.turn");
          expect(req.args.executor).toBe(executor);
          acpRunner.sendHarnessEvent(req.id, `Reply via ${executor}`);
          acpRunner.sendResult(req.id, {
            text: `Reply via ${executor}`,
            usage: { inputTokens: 12, outputTokens: 4, cachedTokens: 0 },
            model: null,
          });
          await streamPromise;
          expect(events).toEqual([
            { type: "text", text: `Reply via ${executor}` },
            {
              type: "turn",
              content: [{ type: "text", text: `Reply via ${executor}` }],
              raw: null,
              stop: "end_turn",
              usage: { inputTokens: 12, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 4 },
            },
          ]);
        }

        // POST /runners/:runnerId/access/reduce supports disableTool: "acp" and "antigravity".
        let currentAccess: RunnerAccess = { folders: [], tools: { ...ALL_TOOLS_ON } };
        for (const tool of ["acp", "antigravity"] as const) {
          const reducePromise = api(
            ana.browser,
            "POST",
            `/api/v1/workspaces/${workspaceId}/runners/${acpRunner.runnerId}/access/reduce`,
            { disableTool: tool },
          );
          const req = await acpRunner.nextRequest();
          expect(req.op).toBe("access.reduce");
          expect(req.args).toEqual({ disableTool: tool });
          currentAccess = {
            ...currentAccess,
            tools: { ...currentAccess.tools, [tool]: false },
          };
          acpRunner.sendResult(req.id, { access: currentAccess });
          const reduced = await reducePromise;
          expect(reduced.status).toBe(200);
          expect(reduced.body.access.tools[tool]).toBe(false);
        }

        const afterReduce = await api(ana.browser, "GET", `/api/v1/workspaces/${workspaceId}/runners`);
        const updatedRunner = (afterReduce.body.runners as Runner[]).find((r) => r.id === acpRunner.runnerId);
        expect(updatedRunner?.executors).not.toContain("acp");
        expect(updatedRunner?.executors).not.toContain("antigravity");
        expect(updatedRunner?.executors).toContain("hermes");
      } finally {
        await acpRunner.close();
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "assignments ignore ACP executors and always pick codex (never antigravity) for job.start",
    async () => {
      const ana = await signedIn(server, "Ana", nextEmail("ana-asg"));
      const { workspaceId, general } = await seedWorkspace(server, ana, "AssignmentsAcp");
      const principal = await principalIn(server, workspaceId);

      // Direct executorsOf check: antigravity listed before codex, both tools enabled -> only codex survives.
      expect(
        executorsOf({
          executors: ["antigravity", "acp", "codex"],
          access: { tools: { claude: false, codex: true } },
        }),
      ).toEqual(["codex"]);
      expect(
        executorsOf({
          executors: ["antigravity", "acp", "hermes"],
          access: { tools: { claude: true, codex: true } },
        }),
      ).toEqual([]);

      const mixedRunner = await connectFakeRunner(ana.browser, workspaceId, {
        name: "Mixed Runner",
        executors: ["antigravity", "codex"],
        access: {
          folders: [],
          tools: {
            browser: false,
            claude: false,
            codex: true,
            commands: true,
            antigravity: true,
          },
        },
        cli: {
          antigravity: { version: "1.0.0", login: "subscription", plan: "pro" },
          codex: { version: "0.162.0", login: "subscription", plan: "chatgpt" },
        },
        features: [ACP_HARNESS_FEATURE],
      });
      try {
        const assignment = await createAssignment(server.deps, {
          workspaceId,
          agentId: principal.id,
          agentHandle: principal.handle,
          channelId: general,
          ownerId: ana.user.id,
          title: "Run tests",
          goal: "Verify codex is chosen over antigravity",
          executor: "agent",
          runnerId: mixedRunner.runnerId,
          commandPolicy: "never",
        });
        await server.deps.db
          .update(schema.assignments)
          .set({ status: "active" })
          .where(eq(schema.assignments.id, assignment.id));
        const [activeRow] = await server.deps.db
          .select()
          .from(schema.assignments)
          .where(eq(schema.assignments.id, assignment.id));
        if (!activeRow) throw new Error("missing assignment");

        // GET /assignments/:id reports only ["agent", "codex"] — never "antigravity".
        const viewed = await api(
          ana.browser,
          "GET",
          `/api/v1/workspaces/${workspaceId}/assignments/${assignment.id}`,
        );
        expect(viewed.status).toBe(200);
        expect(viewed.body.runner.executors).toEqual(["agent", "codex"]);

        // runAgentJob sends job.start with executor: "codex" (never "antigravity").
        const jobPromise = runAgentJob(
          {
            deps: server.deps,
            workspaceId,
            agent: principal,
            runId: "run_asg_1",
            channelId: general,
            threadId: activeRow.threadId,
            signal: new AbortController().signal,
            postCard: async () => "msg_card",
          } as unknown as Parameters<typeof runAgentJob>[0],
          activeRow,
          { title: "Check repo", prompt: "Inspect status" },
        );
        const startReq = await mixedRunner.nextRequest();
        expect(startReq.op).toBe("job.start");
        expect(startReq.args.executor).toBe("codex");
        mixedRunner.sendResult(startReq.id, { startedAt: new Date().toISOString() });
        const summary = await jobPromise;
        expect(summary).toContain("Started job");

        // A runner with only ACP executors cannot start an agent job.
        const acpOnlyRunner = await connectFakeRunner(ana.browser, workspaceId, {
          name: "ACP Only Runner",
          executors: ["antigravity", "acp"],
          access: {
            folders: [],
            tools: {
              browser: false,
              claude: false,
              codex: false,
              commands: true,
              antigravity: true,
              acp: true,
            },
          },
          cli: {
            antigravity: { version: "1.0.0", login: "subscription", plan: "pro" },
            acp: { version: "0.1.0", login: "configured", plan: null },
          },
          features: [ACP_HARNESS_FEATURE],
        });
        try {
          const acpOnlyAssignment = { ...activeRow, runnerId: acpOnlyRunner.runnerId };
          await expect(
            runAgentJob(
              {
                deps: server.deps,
                workspaceId,
                agent: principal,
                runId: "run_asg_2",
                channelId: general,
                threadId: activeRow.threadId,
                signal: new AbortController().signal,
                postCard: async () => "msg_card",
              } as unknown as Parameters<typeof runAgentJob>[0],
              acpOnlyAssignment,
              { title: "Should fail", prompt: "No job executor" },
            ),
          ).rejects.toBeInstanceOf(ToolInputError);
        } finally {
          await acpOnlyRunner.close();
        }
      } finally {
        await mixedRunner.close();
      }
    },
    SERVER_TEST_MS,
  );

  test("codex and ACP executors expose curated models and validate custom model IDs fail-closed", () => {
    const nonClaude = HARNESS_EXECUTORS.filter((exec) => exec !== "claude_code");
    expect(nonClaude).toEqual([
      "codex",
      "antigravity",
      "acp",
      "opencode",
      "cursor",
      "cline",
      "copilot",
      "hermes",
    ]);
    for (const exec of nonClaude) {
      const models = EXECUTOR_MODELS[exec];
      expect(models[0]).toEqual({ value: "", label: "Default", recommended: true });
      expect(models.length).toBeGreaterThan(1);
      expect(executorModelOk(exec, "")).toBe(true);
      expect(executorModelOk(exec, models[1]?.value ?? "")).toBe(true);
      for (const validCustom of [
        "gpt-5.3-codex",
        "gemini-2.5-pro",
        "anthropic/claude-sonnet-4-5",
        "llama3.2:8b",
      ]) {
        expect(HARNESS_MODEL_ID_RE.test(validCustom)).toBe(true);
        expect(executorModelOk(exec, validCustom)).toBe(true);
      }
      for (const rejected of [
        "--evil",
        "-m",
        "gpt-5; id",
        "gpt-5\n--evil",
        "gpt-5 $(id)",
        "gpt-5`id`",
        " gpt-5",
        "gpt-5 ",
        "gpt-5\0",
        "a".repeat(121),
      ]) {
        expect(executorModelOk(exec, rejected)).toBe(false);
      }
    }
    expect(executorModelOk("claude_code", "custom-model")).toBe(false);
    expect(executorModelOk("claude_code", "--evil")).toBe(false);
    expect(executorModelOk("claude_code", "opus")).toBe(true);
  });
});
