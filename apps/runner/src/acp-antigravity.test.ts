import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import {
  ACP_HARNESS_FEATURE,
  type HarnessEvent,
  type RunnerFrame,
  runnerFrame,
  serverFrame,
} from "@vanr/engine/runner-protocol";
import { Access, isToolEnabled, RunnerError, reduceRunnerAccess } from "./access";
import { ACP_PRESETS, detectAcpExecutors, getAcpPreset } from "./acp-presets";
import { CliWatch, cliEnv, reservedSecretName } from "./cli";
import { featuresOf, RunnerClient } from "./client";
import { type AcpConfig, type RunnerConfig, readConfig, writeConfig } from "./config";
import { Harnesses, type HarnessTurnArgs } from "./harness";
import { main } from "./main";
import { McpBridge } from "./mcp";
import {
  agentAcpState,
  agentCliStateDir,
  CLI_DOMAINS,
  type CommandSandbox,
  defaultPolicyContext,
  sandboxOff,
  type WrapInput,
} from "./sandbox";
import { testMcpCommand } from "./testing/fake-cli";

const dir = mkdtempSync(join(tmpdir(), "runner-acp-agy-"));
const agent = { id: "agt_0000000012345678", handle: "lia" };

const FAKE_ACP_BIN_SCRIPT = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cfg = JSON.parse(readFileSync(process.env.FAKE_ACP_CFG, "utf8"));
const argv = process.argv.slice(2);
const log = (entry) => appendFileSync(cfg.log, JSON.stringify(entry) + "\\n");

const leakedEnv = Object.keys(process.env).filter((k) =>
  /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|ANTHROPIC_|OPENAI_|CODEX_API_KEY|VANR_MCP_)/.test(k),
);

if (argv[0] === "--version") {
  log({ event: "version", argv, leakedEnv });
  if (cfg.versionExit && cfg.versionExit !== 0) {
    process.stderr.write("unsupported flag\\n");
    process.exit(cfg.versionExit);
  }
  process.stdout.write((cfg.version ?? "1.5.30") + "\\n");
  process.exit(0);
}

if (argv[0] === "login" && argv[1] === "--status") {
  log({ event: "login_status", argv, leakedEnv });
  if (cfg.loginStatus) {
    if (cfg.loginStatus.stdout) process.stdout.write(cfg.loginStatus.stdout + "\\n");
    if (cfg.loginStatus.stderr) process.stderr.write(cfg.loginStatus.stderr + "\\n");
    process.exit(cfg.loginStatus.exit ?? 1);
  }
  process.stderr.write("Error: not signed in\\n");
  process.exit(1);
}

const geminiDirIdx = argv.indexOf("--gemini-dir");
const geminiDirFlag = geminiDirIdx >= 0 ? argv[geminiDirIdx + 1] : null;
const appDataIdx = argv.indexOf("--app-data-dir");
const appDataFlag = appDataIdx >= 0 ? argv[appDataIdx + 1] : null;
const appDataEnv = process.env.ANTIGRAVITY_APP_DATA_DIR ?? null;
const resolvedDataDir = geminiDirFlag && appDataFlag ? join(geminiDirFlag, appDataFlag) : appDataEnv;
const tokenPresent = resolvedDataDir
  ? existsSync(join(resolvedDataDir, "acp_token.json")) || existsSync(join(resolvedDataDir, "antigravity-oauth-token"))
  : false;
const personalSecretPresent = resolvedDataDir
  ? existsSync(join(resolvedDataDir, "personal-notes.txt")) ||
    (geminiDirFlag ? existsSync(join(geminiDirFlag, "personal-notes.txt")) : false)
  : false;

log({
  event: "acp_started",
  argv,
  leakedEnv,
  geminiDirFlag,
  appDataFlag,
  appDataEnv,
  tokenPresent,
  personalSecretPresent,
  cwd: process.cwd(),
});

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const pendingReplies = new Map();
let reqSeq = 0;

function askClient(method, params) {
  const id = "srv-" + ++reqSeq;
  return new Promise((resolve) => {
    pendingReplies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function callMcp(server, toolName, toolArgs) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(server.env)) {
      reject(new Error("mcpServers[].env must be an array of { name, value }"));
      return;
    }
    const env = { ...process.env };
    for (const pair of server.env) env[pair.name] = pair.value;
    const child = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map();
    let seq = 0;
    let errText = "";
    child.stderr.setEncoding("utf8").on("data", (d) => {
      errText += d;
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line);
      const done = pending.get(Number(msg.id));
      if (done) {
        pending.delete(Number(msg.id));
        done(msg);
      }
    });
    const ask = (method, params = {}) =>
      new Promise((res) => {
        const id = ++seq;
        pending.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
      });
    child.on("error", reject);
    (async () => {
      await ask("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fake-acp" },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
      const list = await ask("tools/list");
      const tools = (list.result?.tools ?? []).map((t) => t.name);
      const call = await ask("tools/call", { name: toolName, arguments: toolArgs });
      child.stdin.end();
      await new Promise((r) => child.once("close", r));
      resolve({ tools, result: call.result });
    })().catch((err) => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error(err.message + (errText ? " stderr=" + errText : "")));
    });
  });
}

let mcpServer = null;
const sessionId = "sess_acp_01";

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const done = pendingReplies.get(msg.id);
    if (done) {
      pendingReplies.delete(msg.id);
      done(msg);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    mcpServer = msg.params?.mcpServers?.[0] ?? null;
    log({
      event: "session_new",
      cwd: msg.params?.cwd,
      mcpEnvIsArray: Array.isArray(mcpServer?.env),
      mcpServerName: mcpServer?.name,
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: { currentModelId: cfg.model ?? "gemini-2.5-pro" },
      },
    });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const nativePerm = await askClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc_native", kind: "execute", title: "Run shell" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    const mcpPerm = await askClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc_mcp", kind: "other", title: "mcp__agent__remember" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    log({
      event: "permissions",
      nativeOutcome: nativePerm.result?.outcome,
      mcpOutcome: mcpPerm.result?.outcome,
    });
    let toolText = "";
    if (mcpServer && cfg.toolCall) {
      const res = await callMcp(mcpServer, cfg.toolCall.name, cfg.toolCall.arguments);
      log({ event: "mcp_called", tools: res.tools, result: res.result });
      toolText = res.result?.content?.[0]?.text ?? "";
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: toolText ? "from ACP: " + toolText : "from ACP" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        model: cfg.model ?? "gemini-2.5-pro",
        usage: { inputTokens: 42, outputTokens: 17, cachedTokens: 8 },
      },
    });
  }
});
`;

let seq = 0;
let bridge: McpBridge;
const savedEnv: Record<string, string | undefined> = {};

function createFakeBin(
  name: string,
  cfg: {
    version?: string;
    versionExit?: number;
    loginStatus?: { stdout?: string; stderr?: string; exit?: number };
    model?: string;
    toolCall?: { name: string; arguments: Record<string, unknown> };
  } = {},
) {
  const id = ++seq;
  const binDir = join(dir, `bin-${id}`);
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "fake-acp.mjs");
  const cfgPath = join(binDir, "cfg.json");
  const logPath = join(binDir, "log.jsonl");
  const binPath = join(binDir, name);
  writeFileSync(scriptPath, FAKE_ACP_BIN_SCRIPT);
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, log: logPath }));
  writeFileSync(
    binPath,
    `#!/bin/sh\nFAKE_ACP_CFG='${cfgPath}' exec '${process.execPath}' '${scriptPath}' "$@"\n`,
  );
  chmodSync(binPath, 0o755);
  return { binPath, logPath };
}

function readLog(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function recordingSandbox(): { sandbox: CommandSandbox; wraps: WrapInput[] } {
  const wraps: WrapInput[] = [];
  return {
    wraps,
    sandbox: {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => {
        wraps.push(input);
        return { command: input.command, blocked: () => [], release: () => {} };
      },
      close: async () => {},
    },
  };
}

function turnArgs(executor: HarnessTurnArgs["executor"]): HarnessTurnArgs {
  return {
    runId: `run_acp_${String(++seq).padStart(4, "0")}`,
    executor,
    system: "You are Lia.",
    prompt: "Save note",
    tools: [
      {
        name: "remember",
        description: "Saves a note",
        inputSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    ],
  };
}

function makeIo() {
  const events: HarnessEvent[] = [];
  const calls: { name: string; input: unknown }[] = [];
  return {
    events,
    calls,
    signal: new AbortController().signal,
    emit: (e: HarnessEvent) => events.push(e),
    callTool: async (name: string, input: unknown) => {
      calls.push({ name, input });
      return { content: `stored ${JSON.stringify(input)}`, isError: false };
    },
  };
}

beforeAll(() => {
  for (const key of [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "ANTIGRAVITY_APP_DATA_DIR",
    "VANR_RUNNER_HOME",
  ]) {
    savedEnv[key] = process.env[key];
  }
  bridge = new McpBridge(join(dir, "bridge-home"));
});

afterAll(() => {
  bridge.close();
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  rmSync(dir, { recursive: true, force: true });
});

test("ACP preset registry exposes all 7 ACP executors and strips Gemini/Google API keys", () => {
  expect(ACP_PRESETS.map((p) => p.executor)).toEqual([
    "antigravity",
    "acp",
    "opencode",
    "cursor",
    "cline",
    "copilot",
    "hermes",
  ]);
  expect(getAcpPreset("antigravity")?.acpArgs({})).toEqual(["acp", "--stdio", "--disable-telemetry"]);
  expect(getAcpPreset("unknown_exec")).toBeNull();

  const env = cliEnv(
    {
      secrets: {
        SAFE_SECRET: "ok",
        GEMINI_API_KEY: "g1",
        GOOGLE_API_KEY: "g2",
        GOOGLE_GENERATIVE_AI_API_KEY: "g3",
        ANTIGRAVITY_APP_DATA_DIR: "/evil",
      },
    },
    {
      PATH: "/usr/bin",
      GEMINI_API_KEY: "host-g1",
      GOOGLE_API_KEY: "host-g2",
      GOOGLE_GENERATIVE_AI_API_KEY: "host-g3",
      LANG: "en_US.UTF-8",
    },
  );
  expect(env).toEqual({ PATH: "/usr/bin", LANG: "en_US.UTF-8", SAFE_SECRET: "ok" });
  for (const key of [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "ANTIGRAVITY_APP_DATA_DIR",
  ]) {
    expect(reservedSecretName(key)).toBe(true);
  }
});

test("CliWatch + antigravity: detects OAuth subscription, refuses missing/api_key login, and strips Google/Gemini env vars", () => {
  const { binPath, logPath } = createFakeBin("agy", { version: "1.5.30" });
  const appData = join(dir, "agy-data-oauth");
  mkdirSync(appData, { recursive: true });
  writeFileSync(
    join(appData, "acp_token.json"),
    JSON.stringify({ access_token: "test-oauth", refresh_token: "test-refresh" }),
  );

  const envWithKeys = {
    ...process.env,
    ANTIGRAVITY_APP_DATA_DIR: appData,
    GEMINI_API_KEY: "test-key",
    GOOGLE_API_KEY: "test-key",
    GOOGLE_GENERATIVE_AI_API_KEY: "test-key",
  };
  const watchOAuth = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", antigravity: binPath },
    installed: ["antigravity"],
    home: join(dir, "empty-home"),
    env: envWithKeys,
  });
  expect(watchOAuth.states()).toEqual({
    antigravity: { version: "1.5.30", login: "subscription", plan: null },
  });
  expect(watchOAuth.requireReady("antigravity").login).toBe("subscription");

  const entries = readLog(logPath);
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry.leakedEnv).toEqual([]);
  }

  // Raw antigravity-oauth-token file also counts as subscription login.
  const rawAppData = join(dir, "agy-data-raw-token");
  mkdirSync(rawAppData, { recursive: true });
  writeFileSync(join(rawAppData, "antigravity-oauth-token"), "test-token");
  const watchRaw = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", antigravity: binPath },
    installed: ["antigravity"],
    home: join(dir, "empty-home"),
    env: { ...envWithKeys, ANTIGRAVITY_APP_DATA_DIR: rawAppData },
  });
  expect(watchRaw.states().antigravity?.login).toBe("subscription");

  // Missing OAuth token -> login: "none" and requireReady throws not_logged_in.
  const emptyAppData = join(dir, "agy-data-empty");
  mkdirSync(emptyAppData, { recursive: true });
  const watchNone = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", antigravity: binPath },
    installed: ["antigravity"],
    home: join(dir, "empty-home"),
    env: { ...envWithKeys, ANTIGRAVITY_APP_DATA_DIR: emptyAppData },
  });
  expect(watchNone.states()).toEqual({
    antigravity: { version: "1.5.30", login: "none", plan: null },
  });
  expect(() => watchNone.requireReady("antigravity")).toThrow(RunnerError);
  try {
    watchNone.requireReady("antigravity");
  } catch (err) {
    expect((err as RunnerError).code).toBe("not_logged_in");
  }

  // API-key-only credential file -> login: "api_key" and requireReady rejects it.
  const apiKeyData = join(dir, "agy-data-apikey");
  mkdirSync(apiKeyData, { recursive: true });
  writeFileSync(join(apiKeyData, "acp_token.json"), JSON.stringify({ api_key: "test-key" }));
  const watchApiKey = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", antigravity: binPath },
    installed: ["antigravity"],
    home: join(dir, "empty-home"),
    env: { ...envWithKeys, ANTIGRAVITY_APP_DATA_DIR: apiKeyData },
  });
  expect(watchApiKey.states().antigravity?.login).toBe("api_key");
  expect(() => watchApiKey.requireReady("antigravity")).toThrow(/API key/);
});

test("CliWatch + acp: absent when unconfigured or missing binary; reports configured without executing the binary on the host", () => {
  const unconfigured = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false" },
    installed: ["acp"],
    acp: null,
  });
  expect(unconfigured.states()).toEqual({});
  expect(() => unconfigured.requireReady("acp")).toThrow(RunnerError);

  const missing = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false" },
    installed: ["acp"],
    acp: { command: join(dir, "does-not-exist"), args: [], domains: [] },
  });
  expect(missing.states()).toEqual({});

  const { binPath: configuredBin, logPath: configuredLog } = createFakeBin("pi-acp", {
    version: "pi-acp 0.9.1",
  });
  const configured = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false" },
    installed: ["acp"],
    acp: { command: configuredBin, args: ["--stdio"], domains: ["api.pi.dev"] },
  });
  expect(configured.states()).toEqual({
    acp: { version: "configured", login: "configured", plan: null },
  });
  expect(configured.requireReady("acp").login).toBe("configured");
  expect(readLog(configuredLog)).toEqual([]);
});

test("agentAcpState reuses active OAuth token links across concurrent turns and leaves data dir empty on release", () => {
  const runnerHome = join(dir, "concurrent-agy-home");
  const personHome = join(dir, "concurrent-person-home");
  const personalAgy = join(personHome, ".gemini", "antigravity-cli");
  mkdirSync(personalAgy, { recursive: true });
  const sourceToken = join(personalAgy, "acp_token.json");
  writeFileSync(sourceToken, JSON.stringify({ access_token: "test-oauth" }));

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const first = agentAcpState("antigravity", policy, null, agent);
  const second = agentAcpState("antigravity", policy, null, agent);
  const dataDir = join(first.stateDir, "data");
  expect(second.stateDir).toBe(first.stateDir);
  expect(readdirSync(dataDir)).toEqual(["acp_token.json"]);

  // Releasing the first turn keeps the token active for the second turn.
  first.release();
  first.release();
  expect(readdirSync(dataDir)).toEqual(["acp_token.json"]);

  // Releasing the final turn removes the token and leaves zero temporary files behind.
  second.release();
  expect(readdirSync(dataDir)).toEqual([]);

  // Even with a pre-existing hard link (same inode) at dest, renameSync no-op temp link is cleaned up.
  linkSync(sourceToken, join(dataDir, "acp_token.json"));
  const third = agentAcpState("antigravity", policy, null, agent);
  expect(readdirSync(dataDir)).toEqual(["acp_token.json"]);
  third.release();
  expect(readdirSync(dataDir)).toEqual([]);
});

test("Harnesses.turn end-to-end with antigravity: isolated OAuth state, sandbox domains, MCP round-trip, and env hygiene", async () => {
  const { binPath, logPath } = createFakeBin("agy", {
    version: "1.5.30",
    model: "gemini-2.5-pro",
    toolCall: { name: "remember", arguments: { note: "hello-agy" } },
  });
  const runnerHome = join(dir, "harness-agy-home");
  const personHome = join(dir, "person-agy-home");
  const personalAgy = join(personHome, ".gemini", "antigravity-cli");
  mkdirSync(personalAgy, { recursive: true });
  writeFileSync(
    join(personalAgy, "acp_token.json"),
    JSON.stringify({ access_token: "test-oauth", refresh_token: "test-refresh" }),
  );
  writeFileSync(join(personalAgy, "personal-notes.txt"), "PRIVATE-PERSON-DATA");

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, antigravity: true },
    },
    workDir: join(dir, "ws-agy"),
    paused: false,
  }));
  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const bins = { claude: "/bin/false", codex: "/bin/false", antigravity: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["antigravity"],
    home: personHome,
    env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: undefined },
  });
  const { sandbox, wraps } = recordingSandbox();
  const harnesses = new Harnesses({
    home: runnerHome,
    access,
    bins,
    cli,
    bridge,
    mcpCommand: testMcpCommand(),
    sandbox,
    policy,
  });

  process.env.GEMINI_API_KEY = "test-key";
  process.env.GOOGLE_API_KEY = "test-key";
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key";
  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("antigravity"), io);

  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-agy" } }]);
  expect(result).toEqual({
    text: 'Hello from ACP: stored {"note":"hello-agy"}',
    usage: { inputTokens: 42, outputTokens: 17, cachedTokens: 8 },
    model: "gemini-2.5-pro",
  });
  expect(io.events.map((e) => e.text).join("")).toBe(result.text);

  // Sandbox received exact Antigravity domains and isolated read-only token mount under data/.
  expect(wraps).toHaveLength(1);
  const wrap = wraps[0] as WrapInput;
  expect(wrap.domains).toEqual(CLI_DOMAINS.antigravity);
  const expectedStateDir = agentCliStateDir(policy, agent, "antigravity");
  const expectedDataDir = join(expectedStateDir, "data");
  expect(wrap.fs.allowWrite).toContain(expectedStateDir);
  expect(wrap.fs.denyWrite).toContain(join(expectedDataDir, "acp_token.json"));
  expect(wrap.fs.denyRead).toContain(personalAgy);
  expect(wrap.fs.denyRead).toContain(personHome);
  expect(wrap.fs.denyRead).toContain(runnerHome);
  // Staged OAuth token and any temp links are cleaned up after turn completion.
  expect(readdirSync(expectedDataDir)).toEqual([]);

  const events = readLog(logPath);
  const started = events.find((e) => e.event === "acp_started");
  expect(started?.argv).toEqual([
    "acp",
    "--stdio",
    "--disable-telemetry",
    "--gemini-dir",
    expectedStateDir,
    "--app-data-dir",
    "data",
  ]);
  expect(typeof started?.geminiDirFlag === "string" && isAbsolute(started.geminiDirFlag)).toBe(true);
  expect(started?.appDataFlag).toBe("data");
  expect(String(started?.appDataFlag ?? "").startsWith("/")).toBe(false);
  expect(started?.appDataEnv).toBe(expectedDataDir);
  expect(started?.tokenPresent).toBe(true);
  expect(started?.personalSecretPresent).toBe(false);
  expect(started?.leakedEnv).toEqual([]);

  const sessionNew = events.find((e) => e.event === "session_new");
  expect(sessionNew?.mcpEnvIsArray).toBe(true);
  expect(sessionNew?.mcpServerName).toBe("agent");

  const perms = events.find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
});

test("Harnesses.turn end-to-end with generic acp: custom args, domains, and MCP round-trip", async () => {
  const { binPath, logPath } = createFakeBin("devin-acp", {
    version: "devin-acp 1.0.0",
    model: "devin-v2",
    toolCall: { name: "remember", arguments: { note: "hello-generic" } },
  });
  const runnerHome = join(dir, "harness-generic-home");
  const acpCfg: AcpConfig = {
    command: binPath,
    args: ["acp", "--stdio"],
    domains: ["api.devin.ai", "*.devin.ai"],
  };
  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, acp: true },
    },
    workDir: join(dir, "ws-generic"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false" };
  const cli = new CliWatch({ bins, installed: ["acp"], acp: acpCfg });
  const { sandbox, wraps } = recordingSandbox();
  const harnesses = new Harnesses({
    home: runnerHome,
    access,
    bins,
    cli,
    bridge,
    mcpCommand: testMcpCommand(),
    sandbox,
    policy: defaultPolicyContext(runnerHome),
    acp: acpCfg,
  });

  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("acp"), io);
  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-generic" } }]);
  expect(result).toEqual({
    text: 'Hello from ACP: stored {"note":"hello-generic"}',
    usage: { inputTokens: 42, outputTokens: 17, cachedTokens: 8 },
    model: "devin-v2",
  });
  expect(wraps).toHaveLength(1);
  expect(wraps[0]?.domains).toEqual(["api.devin.ai", "*.devin.ai"]);
  const started = readLog(logPath).find((e) => e.event === "acp_started");
  expect(started?.argv).toEqual(["acp", "--stdio"]);
});

test("Harnesses.turn enforces fail-closed refusals: tool off, not logged in, sandbox off, and unsupported executors", async () => {
  const { binPath: agyBin, logPath: agyLog } = createFakeBin("agy", { version: "1.5.30" });
  const { binPath: acpBin, logPath: acpLog } = createFakeBin("pi-acp", { version: "1.0.0" });
  const runnerHome = join(dir, "harness-refusal-home");
  const personHome = join(dir, "person-refusal-home");
  const personalAgy = join(personHome, ".gemini", "antigravity-cli");
  mkdirSync(personalAgy, { recursive: true });
  writeFileSync(join(personalAgy, "acp_token.json"), JSON.stringify({ access_token: "test-oauth" }));

  const bins = { claude: "/bin/false", codex: "/bin/false", antigravity: agyBin };
  const acpCfg: AcpConfig = { command: acpBin, args: [], domains: ["api.pi.dev"] };
  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };

  const makeHarnesses = (opts: {
    tools: RunnerAccess["tools"];
    acp?: AcpConfig | null;
    appDataDir?: string;
    sandbox?: CommandSandbox;
  }) => {
    const cli = new CliWatch({
      bins,
      installed: ["antigravity", "acp"],
      acp: opts.acp ?? null,
      home: personHome,
      env: {
        ...process.env,
        ANTIGRAVITY_APP_DATA_DIR: opts.appDataDir,
      },
    });
    return new Harnesses({
      home: runnerHome,
      access: new Access(() => ({
        access: { folders: [], tools: opts.tools },
        workDir: join(dir, "ws-refuse"),
        paused: false,
      })),
      bins,
      cli,
      bridge,
      mcpCommand: testMcpCommand(),
      sandbox: opts.sandbox ?? recordingSandbox().sandbox,
      policy: opts.appDataDir ? { ...policy, cliDirs: { antigravity: opts.appDataDir } } : policy,
      acp: opts.acp ?? null,
    });
  };

  // 1. Tool disabled -> not_allowed (even when optional fields are omitted).
  const disabledTools = { claude: false, codex: false, commands: false, browser: false };
  const hDisabled = makeHarnesses({ tools: disabledTools, acp: acpCfg });
  await expect(hDisabled.turn(agent, turnArgs("antigravity"), makeIo())).rejects.toMatchObject({
    code: "not_allowed",
  });
  await expect(hDisabled.turn(agent, turnArgs("acp"), makeIo())).rejects.toMatchObject({
    code: "not_allowed",
  });

  // 2. Not logged in / unconfigured -> not_logged_in.
  const emptyAgy = join(dir, "empty-agy-refusal");
  mkdirSync(emptyAgy, { recursive: true });
  const enabledTools = {
    claude: false,
    codex: false,
    commands: false,
    browser: false,
    antigravity: true,
    acp: true,
  };
  const hNoAuth = makeHarnesses({ tools: enabledTools, acp: null, appDataDir: emptyAgy });
  await expect(hNoAuth.turn(agent, turnArgs("antigravity"), makeIo())).rejects.toMatchObject({
    code: "not_logged_in",
  });
  await expect(hNoAuth.turn(agent, turnArgs("acp"), makeIo())).rejects.toMatchObject({
    code: "not_logged_in",
  });

  // 3. Sandbox off -> sandbox_not_ready (requireSandbox: true), ACP binary never starts.
  const hSandboxOff = makeHarnesses({ tools: enabledTools, acp: acpCfg, sandbox: sandboxOff() });
  await expect(hSandboxOff.turn(agent, turnArgs("antigravity"), makeIo())).rejects.toMatchObject({
    code: "sandbox_not_ready",
  });
  await expect(hSandboxOff.turn(agent, turnArgs("acp"), makeIo())).rejects.toMatchObject({
    code: "sandbox_not_ready",
  });
  expect(readLog(agyLog).some((e) => e.event === "acp_started")).toBe(false);
  expect(readLog(acpLog)).toEqual([]);

  // 4. Disabled PR-7 executors are registered and fail closed with not_allowed.
  for (const executor of ["cline", "copilot", "hermes"] as const) {
    await expect(hSandboxOff.turn(agent, turnArgs(executor), makeIo())).rejects.toMatchObject({
      code: "not_allowed",
    });
  }
});

test("CLI commands (vanr acp set/show/clear, vanr tools enable/disable) and config/access compatibility", async () => {
  const cliHome = join(dir, "cli-home");
  const baseConfig: RunnerConfig = {
    server: "https://vanr.example",
    runnerId: "rnr_0000000000000009",
    name: "workstation",
    token: "rrt_test_0001",
    workspaceId: "ws_1",
    workspaceName: "Main",
    workDir: join(dir, "cli-work"),
    access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
    paused: false,
    maxConcurrentJobs: 3,
    jobMaxSeconds: 3600,
    sandbox: true,
    autoUpdate: true,
  };
  writeConfig(cliHome, baseConfig);
  process.env.VANR_RUNNER_HOME = cliHome;

  // Legacy config without optional tool fields loads cleanly and defaults fail-closed to false.
  const loaded = readConfig(cliHome);
  if (!loaded) throw new Error("expected config to load");
  expect(loaded.access.tools).toEqual({ claude: false, codex: false, commands: true, browser: false });
  expect(isToolEnabled(loaded.access.tools, "antigravity")).toBe(false);
  expect(isToolEnabled(loaded.access.tools, "acp")).toBe(false);
  expect(loaded.acp).toBeUndefined();

  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    stdout.push(a.map(String).join(" "));
  });
  const errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    stderr.push(a.map(String).join(" "));
  });

  try {
    // Enable and disable antigravity and acp via CLI.
    expect(await main(["tools", "enable", "antigravity"])).toBe(0);
    expect(await main(["tools", "enable", "acp"])).toBe(0);
    expect(readConfig(cliHome)?.access.tools.antigravity).toBe(true);
    expect(readConfig(cliHome)?.access.tools.acp).toBe(true);

    stdout.length = 0;
    expect(await main(["tools", "list"])).toBe(0);
    expect(stdout).toContain("antigravity: on");
    expect(stdout).toContain("acp: on");

    expect(await main(["tools", "disable", "antigravity"])).toBe(0);
    expect(readConfig(cliHome)?.access.tools.antigravity).toBe(false);
    expect(readConfig(cliHome)?.access.tools.acp).toBe(true);

    // reduceRunnerAccess disables optional tools cleanly.
    const afterDisable = readConfig(cliHome);
    if (!afterDisable) throw new Error("expected config after disable");
    const reduced = reduceRunnerAccess(afterDisable.access, { disableTool: "acp" });
    expect(reduced.tools.acp).toBe(false);

    // Configure generic ACP via CLI.
    expect(
      await main([
        "acp",
        "set",
        "devin",
        "--arg",
        "acp",
        "--arg=--stdio",
        "--domain",
        "API.DEVIN.AI",
        "--domain=*.devin.ai",
      ]),
    ).toBe(0);
    expect(readConfig(cliHome)?.acp).toEqual({
      command: "devin",
      args: ["acp", "--stdio"],
      domains: ["api.devin.ai", "*.devin.ai"],
    });

    // Invalid domain fails without clobbering existing config.
    stderr.length = 0;
    expect(await main(["acp", "set", "devin", "--domain", "localhost"])).toBe(1);
    expect(await main(["acp", "set", "devin", "--domain", ""])).toBe(1);
    expect(stderr.length).toBe(2);
    expect(readConfig(cliHome)?.acp?.domains).toEqual(["api.devin.ai", "*.devin.ai"]);

    // Show and clear.
    stdout.length = 0;
    expect(await main(["acp", "show"])).toBe(0);
    expect(JSON.parse(stdout.join("\n"))).toEqual({
      command: "devin",
      args: ["acp", "--stdio"],
      domains: ["api.devin.ai", "*.devin.ai"],
    });

    expect(await main(["acp", "clear"])).toBe(0);
    expect(readConfig(cliHome)?.acp).toBeUndefined();

    stdout.length = 0;
    expect(await main(["acp", "show"])).toBe(0);
    expect(stdout).toEqual(["Not configured."]);

    // Unknown tool names cannot be enabled via CLI.
    expect(await main(["tools", "enable", "unknown-tool"])).toBe(1);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("RunnerClient hello announces ACP_HARNESS_FEATURE, detects antigravity + acp, and never executes generic acp on host during detect or reloadConfig", async () => {
  expect(featuresOf(false)).toContain(ACP_HARNESS_FEATURE);

  const { binPath: agyBin } = createFakeBin("agy", { version: "1.5.30" });
  const { binPath: acpBin, logPath: acpLog } = createFakeBin("pi-acp", { version: "pi-acp 1.2.0" });
  const { binPath: reloadBin, logPath: reloadLog } = createFakeBin("reload-acp", {
    version: "reload-acp 1.0.0",
  });
  const appData = join(dir, "hello-agy-data");
  mkdirSync(appData, { recursive: true });
  writeFileSync(join(appData, "acp_token.json"), JSON.stringify({ access_token: "test-oauth" }));
  process.env.ANTIGRAVITY_APP_DATA_DIR = appData;

  const acpCfg: AcpConfig = { command: acpBin, args: ["--stdio"], domains: ["api.pi.dev"] };
  expect(detectAcpExecutors({ bins: { antigravity: agyBin }, acp: acpCfg, which: () => null })).toEqual([
    "antigravity",
    "acp",
  ]);

  const hellos: Extract<RunnerFrame, { type: "hello" }>[] = [];
  const cliChanged: Extract<RunnerFrame, { type: "cli.changed" }>[] = [];
  const realHelloSeen = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/runners/session")
        return Response.json({ session: `rst_${"a".repeat(24)}`, credential: "rrt_rotated_0001" });
      if (path === "/api/v1/runners/connect" && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const parsed = runnerFrame.parse(JSON.parse(String(raw)));
        if (parsed.type === "cli.changed") cliChanged.push(parsed);
        if (parsed.type === "hello") {
          hellos.push(parsed);
          const welcome = serverFrame.parse({
            type: "welcome",
            runnerId: "rnr_acp_hello_01",
            name: "acp-host",
            heartbeatMs: 25_000,
            storeKey: Buffer.alloc(32, 3).toString("base64"),
            agents: [{ ...agent, name: "Lia" }],
          });
          ws.send(JSON.stringify(welcome));
          if (parsed.hostname !== "unknown") realHelloSeen.resolve();
        }
      },
    },
  });

  const runnerHome = join(dir, "client-hello-home");
  const initialConfig: RunnerConfig = {
    server: `http://127.0.0.1:${server.port}`,
    runnerId: "rnr_acp_hello_01",
    name: "acp-host",
    token: "rrt_initial_0001",
    workspaceId: "workspace_1",
    workspaceName: "Workspace",
    workDir: join(dir, "client-hello-work"),
    access: {
      folders: [],
      tools: {
        claude: false,
        codex: false,
        commands: false,
        browser: false,
        antigravity: true,
        acp: false,
      },
    },
    paused: false,
    maxConcurrentJobs: 3,
    jobMaxSeconds: 3600,
    sandbox: false,
    autoUpdate: false,
    acp: acpCfg,
  };
  writeConfig(runnerHome, initialConfig);

  const client = new RunnerClient({
    home: runnerHome,
    bins: {
      claude: "/bin/false",
      codex: "/bin/false",
      antigravity: agyBin,
      opencode: "/bin/false",
      cursor: "/bin/false",
      cline: "/bin/false",
      copilot: "/bin/false",
      hermes: "/bin/false",
    },
    browser: null,
    mcpCommand: testMcpCommand(),
    sandbox: sandboxOff(),
    backoffBaseMs: 10,
  });

  try {
    client.start();
    await realHelloSeen.promise;
    await client.ready();
    const realHello = hellos.find((h) => h.hostname !== "unknown");
    expect(realHello).toBeDefined();
    expect(realHello?.features).toContain(ACP_HARNESS_FEATURE);
    expect(realHello?.executors).toContain("antigravity");
    expect(realHello?.executors).toContain("acp");
    expect(realHello?.cli.antigravity).toEqual({
      version: "1.5.30",
      login: "subscription",
      plan: null,
    });
    expect(realHello?.cli.acp).toEqual({
      version: "configured",
      login: "configured",
      plan: null,
    });
    expect(readLog(acpLog)).toEqual([]);

    // Updating config.acp while tool is disabled and sandbox is off triggers reloadConfig without running reloadBin.
    const current = readConfig(runnerHome);
    if (!current) throw new Error("expected config for reload test");
    writeConfig(runnerHome, {
      ...current,
      acp: { command: reloadBin, args: ["--stdio"], domains: ["api.reload.test"] },
    });
    // Force a distinct mtime tick and invoke reloadConfig directly.
    Reflect.set(client, "mtime", 0);
    (Reflect.get(client, "reloadConfig") as () => void).call(client);
    expect(client.cli.states(true).acp).toEqual({
      version: "configured",
      login: "configured",
      plan: null,
    });
    expect(readLog(reloadLog)).toEqual([]);
    expect(cliChanged.every((f) => f.cli.acp?.version === "configured")).toBe(true);
  } finally {
    await client.stop();
    server.stop(true);
  }
}, 20_000);
