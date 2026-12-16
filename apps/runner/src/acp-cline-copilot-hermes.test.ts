import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import {
  type HarnessEvent,
  blockedEnv as protocolBlockedEnv,
  reservedSecretName as protocolReservedSecretName,
  type RunnerFrame,
  runnerFrame,
  serverFrame,
} from "@vanr/engine/runner-protocol";
import { Access, RunnerError } from "./access";
import { detectAcpExecutors, getAcpPreset } from "./acp-presets";
import { CliWatch, cliEnv, createCliRun, reservedSecretName } from "./cli";
import { RunnerClient } from "./client";
import { type RunnerConfig, readConfig, writeConfig } from "./config";
import { Harnesses, type HarnessTurnArgs } from "./harness";
import { main } from "./main";
import { McpBridge } from "./mcp";
import {
  agentAcpState,
  agentCliStateDir,
  CLI_DOMAINS,
  type CommandSandbox,
  defaultPolicyContext,
  findClineAuthFile,
  findCopilotAuthFiles,
  findHermesConfigFiles,
  sandboxOff,
  type WrapInput,
} from "./sandbox";
import { testMcpCommand } from "./testing/fake-cli";

const dir = mkdtempSync(join(tmpdir(), "runner-acp-pr7-"));
const agent = { id: "agt_0000000012345678", handle: "lia" };

const FAKE_HARNESS_SCRIPT = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cfg = JSON.parse(readFileSync(process.env.FAKE_HARNESS_CFG, "utf8"));
const argv = process.argv.slice(2);
const log = (entry) => appendFileSync(cfg.log, JSON.stringify(entry) + "\\n");

const leakedEnv = Object.keys(process.env).filter((k) =>
  /^(ANTHROPIC_|OPENAI_|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|OPENROUTER_API_KEY|CLINE_API_KEY|CLINE_API_KEY_FILE|COPILOT_GITHUB_TOKEN|GITHUB_COPILOT_TOKEN|COPILOT_PROVIDER_|GH_TOKEN|GITHUB_TOKEN|VANR_MCP_)/.test(k),
);

if (argv[0] === "--version") {
  log({ event: "version", argv, leakedEnv });
  if (cfg.versionExit && cfg.versionExit !== 0) {
    process.stderr.write("unsupported\\n");
    process.exit(cfg.versionExit);
  }
  process.stdout.write((cfg.version ?? "1.0.0") + "\\n");
  process.exit(0);
}

if (argv[0] === "--help") {
  log({ event: "help", argv, leakedEnv });
  if (cfg.helpText !== undefined) process.stdout.write(cfg.helpText + "\\n");
  process.exit(cfg.helpExit ?? 0);
}

if (argv[0] === "auth" && argv[1] === "status") {
  log({ event: "auth_status", argv, leakedEnv });
  if (cfg.authStatus?.stdout !== undefined) process.stdout.write(cfg.authStatus.stdout);
  if (cfg.authStatus?.stderr !== undefined) process.stderr.write(cfg.authStatus.stderr);
  process.exit(cfg.authStatus?.exit ?? 0);
}

const clineDir = process.env.CLINE_DIR ?? null;
const copilotHome = process.env.COPILOT_HOME ?? null;
const hermesHome = process.env.HERMES_HOME ?? null;
const xdgConfig = process.env.XDG_CONFIG_HOME ?? null;
const xdgData = process.env.XDG_DATA_HOME ?? null;
const xdgState = process.env.XDG_STATE_HOME ?? null;

const clineSecretsPath = clineDir ? join(clineDir, "data", "secrets.json") : null;
const clineSecretsPresent = clineSecretsPath ? existsSync(clineSecretsPath) : false;
const clineSecretsText = clineSecretsPresent ? readFileSync(clineSecretsPath, "utf8") : null;
const clineProvidersPath = clineDir ? join(clineDir, "data", "settings", "providers.json") : null;
const clineProvidersPresent = clineProvidersPath ? existsSync(clineProvidersPath) : false;
const clineProvidersText = clineProvidersPresent ? readFileSync(clineProvidersPath, "utf8") : null;
const clineCacheFile = clineDir ? join(clineDir, "turn-cache.txt") : null;
const clinePrevCachePresent = clineCacheFile ? existsSync(clineCacheFile) : false;
if (cfg.writeTurnCache && clineCacheFile) writeFileSync(clineCacheFile, "cached-cline-turn");

const copilotHostsPath = copilotHome ? join(copilotHome, "hosts.json") : null;
const copilotHostsPresent = copilotHostsPath ? existsSync(copilotHostsPath) : false;
const copilotHostsText = copilotHostsPresent ? readFileSync(copilotHostsPath, "utf8") : null;
const copilotXdgPresent = xdgConfig ? existsSync(join(xdgConfig, "github-copilot", "hosts.json")) : false;
const copilotCacheFile = copilotHome ? join(copilotHome, "turn-cache.txt") : null;
const copilotPrevCachePresent = copilotCacheFile ? existsSync(copilotCacheFile) : false;
if (cfg.writeTurnCache && copilotCacheFile) writeFileSync(copilotCacheFile, "cached-copilot-turn");

const hermesConfigPath = hermesHome ? join(hermesHome, "config.yaml") : null;
const hermesConfigPresent = hermesConfigPath ? existsSync(hermesConfigPath) : false;
const hermesConfigText = hermesConfigPresent ? readFileSync(hermesConfigPath, "utf8") : null;
if (cfg.writeHermesRuntime && hermesHome) {
  writeFileSync(join(hermesHome, "runtime-state.txt"), "turn-runtime-only");
}

const personalSecretPresent =
  (clineDir ? existsSync(join(clineDir, "personal-notes.txt")) : false) ||
  (copilotHome ? existsSync(join(copilotHome, "personal-notes.txt")) : false) ||
  (hermesHome ? existsSync(join(hermesHome, "personal-history.log")) : false);

log({
  event: "acp_started",
  argv,
  leakedEnv,
  clineDir,
  copilotHome,
  hermesHome,
  xdgConfig,
  xdgData,
  xdgState,
  clineSecretsPresent,
  clineSecretsText,
  clineProvidersPresent,
  clineProvidersText,
  clinePrevCachePresent,
  copilotHostsPresent,
  copilotHostsText,
  copilotXdgPresent,
  copilotPrevCachePresent,
  hermesConfigPresent,
  hermesConfigText,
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
    const env = { ...process.env };
    for (const pair of server.env ?? []) env[pair.name] = pair.value;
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
const sessionId = "sess_pr7_01";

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
      mcpServerName: mcpServer?.name,
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: { currentModelId: cfg.model ?? "default-model" },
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
          content: { type: "text", text: toolText ? "Done: " + toolText : "Done" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        model: cfg.model ?? "default-model",
        usage: { inputTokens: 25, outputTokens: 10, cachedTokens: 2 },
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
    helpText?: string;
    helpExit?: number;
    authStatus?: { stdout?: string; stderr?: string; exit?: number };
    writeTurnCache?: boolean;
    writeHermesRuntime?: boolean;
    model?: string;
    toolCall?: { name: string; arguments: Record<string, unknown> };
  } = {},
) {
  const id = ++seq;
  const binDir = join(dir, `bin-${id}`);
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "fake-harness.mjs");
  const cfgPath = join(binDir, "cfg.json");
  const logPath = join(binDir, "log.jsonl");
  const binPath = join(binDir, name);
  writeFileSync(scriptPath, FAKE_HARNESS_SCRIPT);
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, log: logPath }));
  writeFileSync(
    binPath,
    `#!/bin/sh\nFAKE_HARNESS_CFG='${cfgPath}' exec '${process.execPath}' '${scriptPath}' "$@"\n`,
  );
  chmodSync(binPath, 0o755);
  return { binDir, binPath, logPath };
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
    runId: `run_pr7_${String(++seq).padStart(4, "0")}`,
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
    "CLINE_API_KEY",
    "CLINE_API_KEY_FILE",
    "CLINE_DIR",
    "COPILOT_GITHUB_TOKEN",
    "GITHUB_COPILOT_TOKEN",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_BEARER_TOKEN",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_PROVIDER_WIRE_API",
    "COPILOT_HOME",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "HERMES_HOME",
    "ANTHROPIC_API_KEY",
    "OPENROUTER_API_KEY",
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

test("protocol blocks Cline/Copilot keys and COPILOT_PROVIDER_* globally while keeping GH_TOKEN/GITHUB_TOKEN scoped to copilot preset only", () => {
  for (const key of [
    "CLINE_API_KEY",
    "CLINE_API_KEY_FILE",
    "COPILOT_GITHUB_TOKEN",
    "GITHUB_COPILOT_TOKEN",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_BEARER_TOKEN",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_PROVIDER_WIRE_API",
  ]) {
    expect(protocolBlockedEnv(key)).toBe(true);
    expect(protocolReservedSecretName(key)).toBe(true);
    expect(reservedSecretName(key)).toBe(true);
  }
  for (const key of ["CLINE_DIR", "COPILOT_HOME", "HERMES_HOME"]) {
    expect(reservedSecretName(key)).toBe(true);
  }

  // Ordinary agents must still be allowed to store and use GH_TOKEN / GITHUB_TOKEN secrets.
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    expect(protocolBlockedEnv(key)).toBe(false);
    expect(protocolReservedSecretName(key)).toBe(false);
    expect(reservedSecretName(key)).toBe(false);
  }

  const normalEnv = cliEnv(
    {
      secrets: {
        SAFE_SECRET: "ok",
        GITHUB_TOKEN: "test-token",
        GH_TOKEN: "test-token",
        CLINE_API_KEY: "test-key",
        COPILOT_GITHUB_TOKEN: "test-token",
        COPILOT_PROVIDER_API_KEY: "test-key",
        COPILOT_PROVIDER_BASE_URL: "https://byok.example",
        CLINE_DIR: "/evil",
        COPILOT_HOME: "/evil",
        HERMES_HOME: "/evil",
      },
    },
    {
      PATH: "/usr/bin",
      CLINE_API_KEY: "test-key",
      CLINE_API_KEY_FILE: "/tmp/keyfile",
      COPILOT_GITHUB_TOKEN: "test-token",
      GITHUB_COPILOT_TOKEN: "test-token",
      COPILOT_PROVIDER_API_KEY: "test-key",
      COPILOT_PROVIDER_BASE_URL: "https://byok.example",
      COPILOT_PROVIDER_BEARER_TOKEN: "test-token",
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "responses",
      LANG: "en_US.UTF-8",
    },
  );
  expect(normalEnv).toEqual({
    PATH: "/usr/bin",
    LANG: "en_US.UTF-8",
    SAFE_SECRET: "ok",
    GITHUB_TOKEN: "test-token",
    GH_TOKEN: "test-token",
  });

  // Copilot preset strips GH_TOKEN, GITHUB_TOKEN, and COPILOT_PROVIDER_* from both host env and secrets.
  const copilotPreset = getAcpPreset("copilot");
  expect(copilotPreset?.blockedEnv).toEqual([
    "COPILOT_GITHUB_TOKEN",
    "GITHUB_COPILOT_TOKEN",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_BEARER_TOKEN",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_PROVIDER_WIRE_API",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]);
  const copilotEnv = cliEnv(
    {
      secrets: {
        SAFE_SECRET: "ok",
        GITHUB_TOKEN: "test-token",
        GH_TOKEN: "test-token",
        COPILOT_GITHUB_TOKEN: "test-token",
        GITHUB_COPILOT_TOKEN: "test-token",
        COPILOT_PROVIDER_API_KEY: "test-key",
        COPILOT_PROVIDER_BASE_URL: "https://byok.example",
      },
      blocked: copilotPreset?.blockedEnv,
    },
    {
      PATH: "/usr/bin",
      GITHUB_TOKEN: "test-token",
      GH_TOKEN: "test-token",
      COPILOT_GITHUB_TOKEN: "test-token",
      GITHUB_COPILOT_TOKEN: "test-token",
      COPILOT_PROVIDER_API_KEY: "test-key",
      COPILOT_PROVIDER_BASE_URL: "https://byok.example",
    },
  );
  expect(copilotEnv).toEqual({ PATH: "/usr/bin", SAFE_SECRET: "ok" });

  // S5: explicit opts.env passed to createCliRun still passes through global + preset blockedEnv filters.
  const probeBin = createFakeBin("cline", { version: "cline 3.2.0" });
  const runner = createCliRun({ PATH: process.env.PATH }, copilotPreset?.blockedEnv);
  const res = runner(probeBin.binPath, ["--version"], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin",
      CLINE_API_KEY: "test-key",
      CLINE_API_KEY_FILE: "/tmp/keyfile",
      COPILOT_PROVIDER_API_KEY: "test-key",
      COPILOT_PROVIDER_BASE_URL: "https://byok.example",
      GH_TOKEN: "test-token",
      GITHUB_TOKEN: "test-token",
    },
  });
  expect(res.status).toBe(0);
  const probeLog = readLog(probeBin.logPath);
  expect(probeLog).toHaveLength(1);
  expect(probeLog[0]?.leakedEnv).toEqual([]);
});

test("Cline preset: detects subscription vs none vs api_key, strips API keys on detect, and rejects invalid binary", () => {
  expect(getAcpPreset("cline")?.acpArgs({})).toEqual(["--acp"]);

  // 1. Failing --version returns null.
  const broken = createFakeBin("cline", { versionExit: 1 });
  const watchBroken = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: broken.binPath },
    installed: ["cline"],
    home: join(dir, "cline-broken-home"),
    env: { PATH: process.env.PATH },
  });
  expect(watchBroken.states()).toEqual({});

  // 2. Clean home with "Not logged in" status (even exit 0) -> login: "none".
  const loggedOut = createFakeBin("cline", {
    version: "cline 3.2.0",
    authStatus: { stdout: "Not logged in\n", exit: 0 },
  });
  const emptyHome = join(dir, "cline-empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const watchNone = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedOut.binPath },
    installed: ["cline"],
    home: emptyHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchNone.states()).toEqual({
    cline: { version: "cline 3.2.0", login: "none", plan: null },
  });
  expect(() => watchNone.requireReady("cline")).toThrow(RunnerError);

  // 3. CLINE_API_KEY in host env -> login: "api_key" (and stripped before executing cline).
  const watchEnvKey = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedOut.binPath },
    installed: ["cline"],
    home: emptyHome,
    env: {
      PATH: process.env.PATH,
      CLINE_API_KEY: "test-key",
      CLINE_API_KEY_FILE: "/tmp/key",
      OPENROUTER_API_KEY: "test-key",
      ANTHROPIC_API_KEY: "test-key",
    },
  });
  expect(watchEnvKey.states().cline?.login).toBe("api_key");
  expect(() => watchEnvKey.requireReady("cline")).toThrow(/API key/);
  for (const entry of readLog(loggedOut.logPath)) {
    expect(entry.leakedEnv).toEqual([]);
  }

  // 4. API-key-only secrets.json -> login: "api_key".
  const apiHome = join(dir, "cline-api-home");
  mkdirSync(join(apiHome, ".cline", "data"), { recursive: true });
  writeFileSync(
    join(apiHome, ".cline", "data", "secrets.json"),
    JSON.stringify({ openRouterApiKey: "test-val", anthropicApiKey: "test-val", clineApiKey: "test-val" }),
  );
  expect(findClineAuthFile({ home: apiHome })?.kind).toBe("api_key");
  const watchApiFile = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedOut.binPath },
    installed: ["cline"],
    home: apiHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchApiFile.states().cline?.login).toBe("api_key");
  expect(() => watchApiFile.requireReady("cline")).toThrow(/API key/);

  // 5. S2: auth status reporting logged in WITHOUT a local file -> login: "none" (parity with turn).
  const loggedInStatus = createFakeBin("cline", {
    version: "cline 3.2.0",
    authStatus: { stdout: "Logged in as dev@example.com\n", exit: 0 },
  });
  const watchNoFile = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedInStatus.binPath },
    installed: ["cline"],
    home: emptyHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchNoFile.states()).toEqual({
    cline: { version: "cline 3.2.0", login: "none", plan: null },
  });
  expect(() => watchNoFile.requireReady("cline")).toThrow(RunnerError);

  // 6. Cline OAuth account in secrets.json -> login: "subscription" (and auth status "Not logged in" contradicts it).
  const subHome = join(dir, "cline-sub-home");
  mkdirSync(join(subHome, ".cline", "data"), { recursive: true });
  writeFileSync(
    join(subHome, ".cline", "data", "secrets.json"),
    JSON.stringify({ clineAccountId: "test-oauth", openRouterApiKey: "test-val" }),
  );
  const watchSub = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedInStatus.binPath },
    installed: ["cline"],
    home: subHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchSub.states()).toEqual({
    cline: { version: "cline 3.2.0", login: "subscription", plan: null },
  });
  expect(watchSub.requireReady("cline").login).toBe("subscription");

  const watchContradicted = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: loggedOut.binPath },
    installed: ["cline"],
    home: subHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchContradicted.states().cline?.login).toBe("none");

  // 7. S4: spoofed binary ("OtherTool 1.2.3") is rejected immediately without calling auth status.
  const spoofedCline = createFakeBin("cline", {
    version: "OtherTool 1.2.3",
    authStatus: { stdout: "Logged in as dev@example.com\n", exit: 0 },
  });
  const watchSpoofed = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cline: spoofedCline.binPath },
    installed: ["cline"],
    home: subHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchSpoofed.states()).toEqual({});
  expect(readLog(spoofedCline.logPath).some((e) => e.event === "auth_status")).toBe(false);

  // Bare semver requires --help confirmation.
  const bareGoodCline = createFakeBin("cline", {
    version: "3.2.0",
    helpText: "Usage: cline [options]",
    authStatus: { stdout: "Logged in\n", exit: 0 },
  });
  expect(
    new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", cline: bareGoodCline.binPath },
      installed: ["cline"],
      home: subHome,
      env: { PATH: process.env.PATH },
    }).states().cline,
  ).toEqual({ version: "3.2.0", login: "subscription", plan: null });

  const bareBadCline = createFakeBin("cline", {
    version: "3.2.0",
    helpText: "Usage: othertool [options]",
    authStatus: { stdout: "Logged in\n", exit: 0 },
  });
  expect(
    new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", cline: bareBadCline.binPath },
      installed: ["cline"],
      home: subHome,
      env: { PATH: process.env.PATH },
    }).states(),
  ).toEqual({});
  expect(readLog(bareBadCline.logPath).some((e) => e.event === "auth_status")).toBe(false);
}, 15_000);

test("S1: Cline data/settings/providers.json OAuth detection, sanitization, and Harnesses.turn round-trip", async () => {
  const { binPath, logPath } = createFakeBin("cline", {
    version: "cline 3.2.0",
    model: "cline-providers",
    toolCall: { name: "remember", arguments: { note: "hello-cline-providers" } },
  });

  const runnerHome = join(dir, "harness-cline-providers-home");
  const personHome = join(dir, "person-cline-providers-home");
  const settingsDir = join(personHome, ".cline", "data", "settings");
  mkdirSync(settingsDir, { recursive: true });
  const providersPath = join(settingsDir, "providers.json");
  writeFileSync(
    providersPath,
    JSON.stringify({
      providers: {
        cline: {
          settings: {
            auth: {
              accessToken: "test-oauth",
              refreshToken: "test-refresh",
              accountId: "acct_1",
            },
            apiKey: "test-api-val-nested",
          },
        },
        openrouter: {
          settings: {
            apiKey: "test-api-val",
          },
        },
      },
    }),
  );

  const found = findClineAuthFile({ home: personHome });
  expect(found?.kind).toBe("subscription");
  expect(found?.relPath).toBe("data/settings/providers.json");
  expect(found?.sanitizedContent).toBeDefined();
  expect(JSON.parse(found?.sanitizedContent ?? "{}")).toEqual({
    providers: {
      cline: {
        settings: {
          auth: {
            accessToken: "test-oauth",
            refreshToken: "test-refresh",
            accountId: "acct_1",
          },
        },
      },
    },
  });
  expect(found?.sanitizedContent).not.toContain("test-api-val");
  expect(found?.sanitizedContent).not.toContain("openrouter");

  // providers.json with only an API-key provider classifies as api_key (never subscription).
  const apiProvidersHome = join(dir, "person-cline-providers-api-only");
  mkdirSync(join(apiProvidersHome, ".cline", "data", "settings"), { recursive: true });
  writeFileSync(
    join(apiProvidersHome, ".cline", "data", "settings", "providers.json"),
    JSON.stringify({
      providers: {
        openrouter: { settings: { apiKey: "test-api-val" } },
      },
    }),
  );
  expect(findClineAuthFile({ home: apiProvidersHome })?.kind).toBe("api_key");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const baseStateDir = agentCliStateDir(policy, agent, "cline");
  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, cline: true },
    },
    workDir: join(dir, "ws-cline-providers"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", cline: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["cline"],
    home: personHome,
    env: { PATH: process.env.PATH },
  });
  expect(cli.states().cline?.login).toBe("subscription");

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

  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("cline"), io);
  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-cline-providers" } }]);
  expect(result.text).toBe('Done: stored {"note":"hello-cline-providers"}');

  expect(wraps).toHaveLength(1);
  const wrap = wraps[0] as WrapInput;
  const turnDir = wrap.fs.allowWrite.find((p) => p.startsWith(`${baseStateDir}/turn-`));
  expect(turnDir).toBeDefined();
  expect(wrap.fs.denyWrite).toContain(join(turnDir as string, "cline", "data", "settings", "providers.json"));
  expect(existsSync(turnDir as string)).toBe(false);

  const started = readLog(logPath).find((e) => e.event === "acp_started");
  expect(started?.clineProvidersPresent).toBe(true);
  expect(JSON.parse(String(started?.clineProvidersText))).toEqual({
    providers: {
      cline: {
        settings: {
          auth: {
            accessToken: "test-oauth",
            refreshToken: "test-refresh",
            accountId: "acct_1",
          },
        },
      },
    },
  });
  expect(String(started?.clineProvidersText)).not.toContain("test-api-val");
  expect(String(started?.clineProvidersText)).not.toContain("openrouter");
}, 15_000);

test("Cline Harnesses.turn end-to-end: sanitized OAuth-only secrets, concurrent & sequential login switching, and MCP round-trip", async () => {
  const { binPath, logPath } = createFakeBin("cline", {
    version: "cline 3.2.0",
    writeTurnCache: true,
    model: "cline-default",
    toolCall: { name: "remember", arguments: { note: "hello-cline" } },
  });

  const runnerHome = join(dir, "harness-cline-home");
  const personHome = join(dir, "person-cline-home");
  const personalCline = join(personHome, ".cline");
  mkdirSync(join(personalCline, "data"), { recursive: true });
  const secretsPath = join(personalCline, "data", "secrets.json");
  // Mixed file: Cline OAuth + third-party API keys. Only Cline OAuth may enter the turn sandbox.
  writeFileSync(
    secretsPath,
    JSON.stringify({
      clineAccountId: "test-oauth",
      openRouterApiKey: "test-api-val",
      anthropicApiKey: "test-api-val-2",
      clineApiKey: "test-api-val-3",
    }),
  );
  writeFileSync(join(personalCline, "personal-notes.txt"), "PRIVATE-CLINE-DATA");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const baseStateDir = agentCliStateDir(policy, agent, "cline");

  // Concurrent turns get independent per-turn dirs and sanitized 0600 OAuth-only secrets.json.
  const first = agentAcpState("cline", policy, binPath, agent);
  const second = agentAcpState("cline", policy, binPath, agent);
  expect(first.stateDir).not.toBe(second.stateDir);
  expect(first.stateDir.startsWith(baseStateDir)).toBe(true);
  expect(second.stateDir.startsWith(baseStateDir)).toBe(true);

  const firstSecrets = join(first.stateDir, "cline", "data", "secrets.json");
  const secondSecrets = join(second.stateDir, "cline", "data", "secrets.json");
  expect(statSync(firstSecrets).mode & 0o777).toBe(0o600);
  const firstRaw = readFileSync(firstSecrets, "utf8");
  expect(JSON.parse(firstRaw)).toEqual({ clineAccountId: "test-oauth" });
  expect(firstRaw).not.toContain("test-api-val");
  expect(firstRaw).not.toContain("openRouterApiKey");
  expect(firstRaw).not.toContain("anthropicApiKey");
  expect(firstRaw).not.toContain("clineApiKey");

  first.release();
  first.release();
  expect(existsSync(first.stateDir)).toBe(false);
  expect(existsSync(secondSecrets)).toBe(true);
  second.release();
  expect(existsSync(second.stateDir)).toBe(false);
  expect(readdirSync(baseStateDir)).toEqual([]);

  // API-key-only file on disk fails closed without leaving any turn directory.
  const apiOnlyHome = join(dir, "person-cline-api-only");
  mkdirSync(join(apiOnlyHome, ".cline", "data"), { recursive: true });
  writeFileSync(
    join(apiOnlyHome, ".cline", "data", "secrets.json"),
    JSON.stringify({ openRouterApiKey: "test-val" }),
  );
  expect(() => agentAcpState("cline", { ...policy, home: apiOnlyHome, cliDirs: {} }, binPath, agent)).toThrow(
    /API key/,
  );
  expect(readdirSync(baseStateDir)).toEqual([]);

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, cline: true },
    },
    workDir: join(dir, "ws-cline"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", cline: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["cline"],
    home: personHome,
    env: { PATH: process.env.PATH },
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

  process.env.CLINE_API_KEY = "test-key";
  process.env.CLINE_API_KEY_FILE = "/tmp/cline-key";
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.ANTHROPIC_API_KEY = "test-key";

  // Turn 1
  const io1 = makeIo();
  const res1 = await harnesses.turn(agent, turnArgs("cline"), io1);
  expect(io1.calls).toEqual([{ name: "remember", input: { note: "hello-cline" } }]);
  expect(res1).toEqual({
    text: 'Done: stored {"note":"hello-cline"}',
    usage: { inputTokens: 25, outputTokens: 10, cachedTokens: 2 },
    model: "cline-default",
  });

  expect(wraps).toHaveLength(1);
  const wrap1 = wraps[0] as WrapInput;
  expect(wrap1.domains).toEqual(CLI_DOMAINS.cline);
  const turn1Dir = wrap1.fs.allowWrite.find((p) => p.startsWith(`${baseStateDir}/turn-`));
  expect(turn1Dir).toBeDefined();
  expect(wrap1.fs.denyWrite).toContain(join(turn1Dir as string, "cline", "data", "secrets.json"));
  expect(wrap1.fs.denyRead).toContain(personalCline);
  expect(wrap1.fs.denyRead).toContain(personHome);
  expect(existsSync(turn1Dir as string)).toBe(false);
  expect(readdirSync(baseStateDir)).toEqual([]);

  // Switch login before Turn 2: fresh per-turn dir picks up new OAuth account and no stale cache.
  writeFileSync(
    secretsPath,
    JSON.stringify({ clineAccountId: "test-oauth-2", openRouterApiKey: "test-val" }),
  );
  const io2 = makeIo();
  await harnesses.turn(agent, turnArgs("cline"), io2);
  expect(readdirSync(baseStateDir)).toEqual([]);

  const startedEvents = readLog(logPath).filter((e) => e.event === "acp_started");
  expect(startedEvents).toHaveLength(2);
  const [started1, started2] = startedEvents;
  expect(started1?.argv).toEqual(["--acp"]);
  expect(started1?.clineDir).toBe(join(turn1Dir as string, "cline"));
  expect(started1?.clineSecretsPresent).toBe(true);
  expect(started1?.clinePrevCachePresent).toBe(false);
  expect(started1?.personalSecretPresent).toBe(false);
  expect(started1?.leakedEnv).toEqual([]);
  expect(JSON.parse(String(started1?.clineSecretsText))).toEqual({ clineAccountId: "test-oauth" });
  expect(String(started1?.clineSecretsText)).not.toContain("test-api-val");

  expect(started2?.clineDir).not.toBe(started1?.clineDir);
  expect(started2?.clinePrevCachePresent).toBe(false);
  expect(JSON.parse(String(started2?.clineSecretsText))).toEqual({ clineAccountId: "test-oauth-2" });

  const perms = readLog(logPath).find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
}, 15_000);

test("Copilot preset: detects subscription vs none vs api_key, strips tokens on detect, and rejects invalid binary", () => {
  expect(getAcpPreset("copilot")?.acpArgs({})).toEqual(["--acp"]);

  // 1. Failing --version returns null.
  const broken = createFakeBin("copilot", { versionExit: 1 });
  const watchBroken = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: broken.binPath },
    installed: ["copilot"],
    home: join(dir, "copilot-broken-home"),
    env: { PATH: process.env.PATH },
  });
  expect(watchBroken.states()).toEqual({});

  // 2. Empty home + "Not logged in" (even exit 0) -> login: "none".
  const loggedOut = createFakeBin("copilot", {
    version: "copilot 1.4.0",
    authStatus: { stdout: "Not logged in to GitHub Copilot\n", exit: 0 },
  });
  const emptyHome = join(dir, "copilot-empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const watchNone = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedOut.binPath },
    installed: ["copilot"],
    home: emptyHome,
    env: { PATH: process.env.PATH, GH_TOKEN: "test-token", GITHUB_TOKEN: "test-token" },
  });
  expect(watchNone.states()).toEqual({
    copilot: { version: "copilot 1.4.0", login: "none", plan: null },
  });
  expect(() => watchNone.requireReady("copilot")).toThrow(RunnerError);
  for (const entry of readLog(loggedOut.logPath)) {
    expect(entry.leakedEnv).toEqual([]);
  }

  // 3. COPILOT_GITHUB_TOKEN without local login -> login: "api_key" (never accepted as subscription).
  const watchEnvToken = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedOut.binPath },
    installed: ["copilot"],
    home: emptyHome,
    env: { PATH: process.env.PATH, COPILOT_GITHUB_TOKEN: "test-token" },
  });
  expect(watchEnvToken.states().copilot?.login).toBe("api_key");
  expect(() => watchEnvToken.requireReady("copilot")).toThrow(/API key/);

  // 4. S2: auth status / gh hosts.yml without valid ~/.copilot files -> login: "none" (parity with turn).
  const loggedInCopilot = createFakeBin("copilot", {
    version: "copilot 1.4.0",
    authStatus: { stdout: "Logged in to GitHub Copilot\n", exit: 0 },
  });
  const ghOnlyHome = join(dir, "copilot-gh-only-home");
  mkdirSync(join(ghOnlyHome, ".config", "gh"), { recursive: true });
  writeFileSync(join(ghOnlyHome, ".config", "gh", "hosts.yml"), "github.com:\n  user: octocat\n");
  const watchGhOnly = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedInCopilot.binPath },
    installed: ["copilot"],
    home: ghOnlyHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchGhOnly.states()).toEqual({
    copilot: { version: "copilot 1.4.0", login: "none", plan: null },
  });

  // S2: config.json with last_logged_in_user and empty logged_in_users: [] -> NOT subscription ("none").
  const loggedOutConfigHome = join(dir, "copilot-last-user-only-home");
  mkdirSync(join(loggedOutConfigHome, ".copilot"), { recursive: true });
  writeFileSync(
    join(loggedOutConfigHome, ".copilot", "config.json"),
    JSON.stringify({ last_logged_in_user: { login: "octocat" }, logged_in_users: [] }),
  );
  expect(findCopilotAuthFiles({ home: loggedOutConfigHome })).toBeNull();
  const watchLoggedOutConfig = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedInCopilot.binPath },
    installed: ["copilot"],
    home: loggedOutConfigHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchLoggedOutConfig.states().copilot?.login).toBe("none");

  // 5. Local ~/.copilot/hosts.json -> login: "subscription", and ~/.config/github-copilot/apps.json also works.
  const subHome = join(dir, "copilot-sub-home");
  mkdirSync(join(subHome, ".copilot"), { recursive: true });
  writeFileSync(
    join(subHome, ".copilot", "hosts.json"),
    JSON.stringify({ "github.com": { user: "dev", oauth_token: "test-oauth" } }),
  );
  const watchSub = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedInCopilot.binPath },
    installed: ["copilot"],
    home: subHome,
    env: {
      PATH: process.env.PATH,
      COPILOT_GITHUB_TOKEN: "test-token",
      GITHUB_COPILOT_TOKEN: "test-token",
      GH_TOKEN: "test-token",
      GITHUB_TOKEN: "test-token",
    },
  });
  expect(watchSub.states()).toEqual({
    copilot: { version: "copilot 1.4.0", login: "subscription", plan: null },
  });
  expect(watchSub.requireReady("copilot").login).toBe("subscription");

  // S3: COPILOT_PROVIDER_BASE_URL / COPILOT_PROVIDER_API_KEY / COPILOT_PROVIDER_BEARER_TOKEN in host env -> api_key even with hosts.json.
  for (const override of [
    { COPILOT_PROVIDER_BASE_URL: "https://byok.example" },
    { COPILOT_PROVIDER_API_KEY: "test-key" },
    { COPILOT_PROVIDER_BEARER_TOKEN: "test-token" },
  ]) {
    const watchByok = new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", copilot: loggedInCopilot.binPath },
      installed: ["copilot"],
      home: subHome,
      env: { PATH: process.env.PATH, ...override },
    });
    expect(watchByok.states().copilot?.login).toBe("api_key");
    expect(() => watchByok.requireReady("copilot")).toThrow(/API key/);
  }

  // S4: spoofed binary ("OtherTool 1.2.3") is rejected immediately without calling auth status.
  const spoofedCopilot = createFakeBin("copilot", {
    version: "OtherTool 1.2.3",
    authStatus: { stdout: "Logged in to GitHub Copilot\n", exit: 0 },
  });
  expect(
    new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", copilot: spoofedCopilot.binPath },
      installed: ["copilot"],
      home: subHome,
      env: { PATH: process.env.PATH },
    }).states(),
  ).toEqual({});
  expect(readLog(spoofedCopilot.logPath).some((e) => e.event === "auth_status")).toBe(false);

  const xdgCopilotHome = join(dir, "copilot-xdg-home");
  mkdirSync(join(xdgCopilotHome, ".config", "github-copilot"), { recursive: true });
  writeFileSync(
    join(xdgCopilotHome, ".config", "github-copilot", "apps.json"),
    JSON.stringify({ "github.com:app1": { user: "dev", oauth_token: "test-oauth" } }),
  );
  expect(findCopilotAuthFiles({ home: xdgCopilotHome })?.kind).toBe("subscription");

  const configOnlyHome = join(dir, "copilot-config-only-home");
  mkdirSync(join(configOnlyHome, ".copilot"), { recursive: true });
  writeFileSync(
    join(configOnlyHome, ".copilot", "config.json"),
    JSON.stringify({ logged_in_users: [{ host: "https://github.com", login: "dev" }] }),
  );
  expect(findCopilotAuthFiles({ home: configOnlyHome })?.kind).toBe("subscription");
}, 15_000);

test("Copilot Harnesses.turn end-to-end: per-turn isolated ~/.copilot, token env stripping, concurrent & sequential turns, and MCP round-trip", async () => {
  const { binPath, logPath } = createFakeBin("copilot", {
    version: "copilot 1.4.0",
    writeTurnCache: true,
    model: "copilot-gpt-5",
    toolCall: { name: "remember", arguments: { note: "hello-copilot" } },
  });

  const runnerHome = join(dir, "harness-copilot-home");
  const personHome = join(dir, "person-copilot-home");
  const personalCopilot = join(personHome, ".copilot");
  const personalGhCopilot = join(personHome, ".config", "github-copilot");
  mkdirSync(personalCopilot, { recursive: true });
  mkdirSync(personalGhCopilot, { recursive: true });
  const hostsPath = join(personalCopilot, "hosts.json");
  writeFileSync(hostsPath, JSON.stringify({ "github.com": { user: "dev1", oauth_token: "test-oauth" } }));
  writeFileSync(join(personalCopilot, "personal-notes.txt"), "PRIVATE-COPILOT-DATA");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const baseStateDir = agentCliStateDir(policy, agent, "copilot");

  // Concurrent turns get independent per-turn dirs and 0600 auth files in COPILOT_HOME and XDG_CONFIG_HOME.
  const first = agentAcpState("copilot", policy, binPath, agent);
  const second = agentAcpState("copilot", policy, binPath, agent);
  expect(first.stateDir).not.toBe(second.stateDir);
  const firstHosts = join(first.stateDir, "copilot", "hosts.json");
  const firstXdgHosts = join(first.stateDir, "config", "github-copilot", "hosts.json");
  expect(statSync(firstHosts).mode & 0o777).toBe(0o600);
  expect(statSync(firstXdgHosts).mode & 0o777).toBe(0o600);
  expect(first.denyWrite).toContain(firstHosts);
  expect(first.denyWrite).toContain(firstXdgHosts);
  first.release();
  expect(existsSync(first.stateDir)).toBe(false);
  expect(existsSync(join(second.stateDir, "copilot", "hosts.json"))).toBe(true);
  second.release();
  expect(readdirSync(baseStateDir)).toEqual([]);

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, copilot: true },
    },
    workDir: join(dir, "ws-copilot"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", copilot: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["copilot"],
    home: personHome,
    env: { PATH: process.env.PATH },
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

  // Inject all GitHub/Copilot token & BYOK provider vars into process.env: none may reach the copilot ACP child.
  process.env.COPILOT_GITHUB_TOKEN = "test-token";
  process.env.GITHUB_COPILOT_TOKEN = "test-token";
  process.env.COPILOT_PROVIDER_API_KEY = "test-key";
  process.env.COPILOT_PROVIDER_BASE_URL = "https://byok.example";
  process.env.COPILOT_PROVIDER_BEARER_TOKEN = "test-token";
  process.env.COPILOT_PROVIDER_TYPE = "openai";
  process.env.COPILOT_PROVIDER_WIRE_API = "responses";
  process.env.GH_TOKEN = "test-token";
  process.env.GITHUB_TOKEN = "test-token";

  const io1 = makeIo();
  const res1 = await harnesses.turn(agent, turnArgs("copilot"), io1);
  expect(io1.calls).toEqual([{ name: "remember", input: { note: "hello-copilot" } }]);
  expect(res1).toEqual({
    text: 'Done: stored {"note":"hello-copilot"}',
    usage: { inputTokens: 25, outputTokens: 10, cachedTokens: 2 },
    model: "copilot-gpt-5",
  });

  expect(wraps).toHaveLength(1);
  const wrap1 = wraps[0] as WrapInput;
  expect(wrap1.domains).toEqual(CLI_DOMAINS.copilot);
  const turn1Dir = wrap1.fs.allowWrite.find((p) => p.startsWith(`${baseStateDir}/turn-`));
  expect(turn1Dir).toBeDefined();
  expect(wrap1.fs.denyWrite).toContain(join(turn1Dir as string, "copilot", "hosts.json"));
  expect(wrap1.fs.denyWrite).toContain(join(turn1Dir as string, "config", "github-copilot", "hosts.json"));
  expect(wrap1.fs.denyRead).toContain(personalCopilot);
  expect(wrap1.fs.denyRead).toContain(personalGhCopilot);
  expect(wrap1.fs.denyRead).toContain(personHome);
  expect(existsSync(turn1Dir as string)).toBe(false);
  expect(readdirSync(baseStateDir)).toEqual([]);

  // Switch login before Turn 2.
  writeFileSync(hostsPath, JSON.stringify({ "github.com": { user: "dev2", oauth_token: "test-oauth-2" } }));
  await harnesses.turn(agent, turnArgs("copilot"), makeIo());
  expect(readdirSync(baseStateDir)).toEqual([]);

  const startedEvents = readLog(logPath).filter((e) => e.event === "acp_started");
  expect(startedEvents).toHaveLength(2);
  const [started1, started2] = startedEvents;
  expect(started1?.argv).toEqual(["--acp"]);
  expect(started1?.copilotHome).toBe(join(turn1Dir as string, "copilot"));
  expect(started1?.xdgConfig).toBe(join(turn1Dir as string, "config"));
  expect(started1?.xdgData).toBe(join(turn1Dir as string, "data"));
  expect(started1?.xdgState).toBe(join(turn1Dir as string, "state"));
  expect(started1?.copilotHostsPresent).toBe(true);
  expect(started1?.copilotXdgPresent).toBe(true);
  expect(started1?.copilotPrevCachePresent).toBe(false);
  expect(started1?.personalSecretPresent).toBe(false);
  expect(started1?.leakedEnv).toEqual([]);
  expect(JSON.parse(String(started1?.copilotHostsText))).toEqual({
    "github.com": { user: "dev1", oauth_token: "test-oauth" },
  });

  expect(started2?.copilotHome).not.toBe(started1?.copilotHome);
  expect(started2?.copilotPrevCachePresent).toBe(false);
  expect(started2?.leakedEnv).toEqual([]);
  expect(JSON.parse(String(started2?.copilotHostsText))).toEqual({
    "github.com": { user: "dev2", oauth_token: "test-oauth-2" },
  });

  const perms = readLog(logPath).find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
}, 15_000);

test("Hermes preset & Harnesses.turn end-to-end: configured vs none, read-only per-turn HERMES_HOME isolation, and MCP round-trip", async () => {
  expect(getAcpPreset("hermes")?.acpArgs({})).toEqual(["acp"]);
  expect(getAcpPreset("hermes")?.authMode).toBe("configured");

  const { binPath, logPath } = createFakeBin("hermes", {
    version: "hermes 0.8.0",
    writeHermesRuntime: true,
    model: "nous/hermes-4",
    toolCall: { name: "remember", arguments: { note: "hello-hermes" } },
  });

  // 1. Failing --version or spoofed product name ("OtherTool 1.2.3") returns null.
  const broken = createFakeBin("hermes", { versionExit: 1 });
  const watchBroken = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", hermes: broken.binPath },
    installed: ["hermes"],
    home: join(dir, "hermes-broken-home"),
    env: { PATH: process.env.PATH },
  });
  expect(watchBroken.states()).toEqual({});

  const spoofedHermes = createFakeBin("hermes", { version: "OtherTool 1.2.3" });
  const spoofedHermesHome = join(dir, "hermes-spoofed-home");
  mkdirSync(join(spoofedHermesHome, ".hermes"), { recursive: true });
  writeFileSync(join(spoofedHermesHome, ".hermes", "config.yaml"), "model: nous/hermes-4\n");
  expect(
    new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", hermes: spoofedHermes.binPath },
      installed: ["hermes"],
      home: spoofedHermesHome,
      env: { PATH: process.env.PATH },
    }).states(),
  ).toEqual({});

  // 2. Missing or comment-only ~/.hermes/config.yaml -> login: "none".
  const emptyHome = join(dir, "hermes-empty-home");
  mkdirSync(join(emptyHome, ".hermes"), { recursive: true });
  writeFileSync(join(emptyHome, ".hermes", "config.yaml"), "# comment only\n   \n");
  expect(findHermesConfigFiles({ home: emptyHome })).toBeNull();
  const watchNone = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", hermes: binPath },
    installed: ["hermes"],
    home: emptyHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchNone.states()).toEqual({
    hermes: { version: "hermes 0.8.0", login: "none", plan: null },
  });
  expect(() => watchNone.requireReady("hermes")).toThrow(/not configured/);

  // 3. Valid ~/.hermes/config.yaml -> login: "configured".
  const runnerHome = join(dir, "harness-hermes-home");
  const personHome = join(dir, "person-hermes-home");
  const personalHermes = join(personHome, ".hermes");
  mkdirSync(personalHermes, { recursive: true });
  const hostConfigYaml = "model: nous/hermes-4\nprovider: nous\n";
  writeFileSync(join(personalHermes, "config.yaml"), hostConfigYaml);
  writeFileSync(join(personalHermes, "personal-history.log"), "PRIVATE-HERMES-HISTORY");

  const watchConfigured = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", hermes: binPath },
    installed: ["hermes"],
    home: personHome,
    env: { PATH: process.env.PATH },
  });
  expect(watchConfigured.states()).toEqual({
    hermes: { version: "hermes 0.8.0", login: "configured", plan: null },
  });
  expect(watchConfigured.requireReady("hermes").login).toBe("configured");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };
  const baseStateDir = agentCliStateDir(policy, agent, "hermes");

  // Concurrent turns get independent per-turn HERMES_HOME dirs with 0600 read-only config.yaml.
  const first = agentAcpState("hermes", policy, binPath, agent);
  const second = agentAcpState("hermes", policy, binPath, agent);
  expect(first.stateDir).not.toBe(second.stateDir);
  const firstCfg = join(first.stateDir, "hermes", "config.yaml");
  expect(statSync(firstCfg).mode & 0o777).toBe(0o600);
  expect(first.denyWrite).toContain(firstCfg);
  expect(first.env).toEqual({ HERMES_HOME: join(first.stateDir, "hermes") });
  first.release();
  expect(existsSync(first.stateDir)).toBe(false);
  expect(existsSync(join(second.stateDir, "hermes", "config.yaml"))).toBe(true);
  second.release();
  expect(readdirSync(baseStateDir)).toEqual([]);

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, hermes: true },
    },
    workDir: join(dir, "ws-hermes"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", hermes: binPath };
  const { sandbox, wraps } = recordingSandbox();
  const harnesses = new Harnesses({
    home: runnerHome,
    access,
    bins,
    cli: watchConfigured,
    bridge,
    mcpCommand: testMcpCommand(),
    sandbox,
    policy,
  });

  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("hermes"), io);
  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-hermes" } }]);
  expect(result).toEqual({
    text: 'Done: stored {"note":"hello-hermes"}',
    usage: { inputTokens: 25, outputTokens: 10, cachedTokens: 2 },
    model: "nous/hermes-4",
  });

  expect(wraps).toHaveLength(1);
  const wrap = wraps[0] as WrapInput;
  expect(wrap.domains).toEqual(CLI_DOMAINS.hermes);
  const turnDir = wrap.fs.allowWrite.find((p) => p.startsWith(`${baseStateDir}/turn-`));
  expect(turnDir).toBeDefined();
  expect(wrap.fs.denyWrite).toContain(join(turnDir as string, "hermes", "config.yaml"));
  expect(wrap.fs.denyRead).toContain(personalHermes);
  expect(wrap.fs.denyRead).toContain(personHome);
  // Turn directory cleaned up and host ~/.hermes was never written to.
  expect(existsSync(turnDir as string)).toBe(false);
  expect(readdirSync(baseStateDir)).toEqual([]);
  expect(existsSync(join(personalHermes, "runtime-state.txt"))).toBe(false);
  expect(readFileSync(join(personalHermes, "config.yaml"), "utf8")).toBe(hostConfigYaml);

  const started = readLog(logPath).find((e) => e.event === "acp_started");
  expect(started?.argv).toEqual(["acp"]);
  expect(started?.hermesHome).toBe(join(turnDir as string, "hermes"));
  expect(started?.hermesConfigPresent).toBe(true);
  expect(started?.hermesConfigText).toBe(hostConfigYaml);
  expect(started?.personalSecretPresent).toBe(false);

  const perms = readLog(logPath).find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
}, 15_000);

test("CLI vanr tools enable/disable cline|copilot|hermes, sandbox off refusal, and hello.executors filtering", async () => {
  const cliHome = join(dir, "cli-pr7-home");
  const baseConfig: RunnerConfig = {
    server: "https://vanr.example",
    runnerId: "rnr_0000000000000017",
    name: "workstation",
    token: "rrt_test_0007",
    workspaceId: "ws_1",
    workspaceName: "Main",
    workDir: join(dir, "cli-pr7-work"),
    access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: false } },
    paused: false,
    maxConcurrentJobs: 3,
    jobMaxSeconds: 3600,
    sandbox: true,
    autoUpdate: true,
  };
  writeConfig(cliHome, baseConfig);
  process.env.VANR_RUNNER_HOME = cliHome;

  const stdout: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    stdout.push(a.map(String).join(" "));
  });
  try {
    for (const tool of ["cline", "copilot", "hermes"] as const) {
      expect(await main(["tools", "enable", tool])).toBe(0);
      expect(readConfig(cliHome)?.access.tools[tool]).toBe(true);
    }
    stdout.length = 0;
    expect(await main(["tools", "list"])).toBe(0);
    expect(stdout).toContain("cline: on");
    expect(stdout).toContain("copilot: on");
    expect(stdout).toContain("hermes: on");

    for (const tool of ["cline", "copilot", "hermes"] as const) {
      expect(await main(["tools", "disable", tool])).toBe(0);
      expect(readConfig(cliHome)?.access.tools[tool]).toBe(false);
    }
  } finally {
    logSpy.mockRestore();
  }

  // Sandbox off refuses cline, copilot, and hermes with sandbox_not_ready before spawning.
  const clineBin = createFakeBin("cline", { version: "cline 3.2.0" });
  const copilotBin = createFakeBin("copilot", { version: "copilot 1.4.0" });
  const hermesBin = createFakeBin("hermes", { version: "hermes 0.8.0" });
  const runnerHome = join(dir, "sandbox-off-pr7-home");
  const personHome = join(dir, "sandbox-off-pr7-person");
  mkdirSync(join(personHome, ".cline", "data"), { recursive: true });
  mkdirSync(join(personHome, ".copilot"), { recursive: true });
  mkdirSync(join(personHome, ".hermes"), { recursive: true });
  writeFileSync(
    join(personHome, ".cline", "data", "secrets.json"),
    JSON.stringify({ clineAccountId: "test-oauth" }),
  );
  writeFileSync(
    join(personHome, ".copilot", "hosts.json"),
    JSON.stringify({ "github.com": { user: "dev", oauth_token: "test-oauth" } }),
  );
  writeFileSync(join(personHome, ".hermes", "config.yaml"), "model: nous/hermes-4\n");

  const bins = {
    claude: "/bin/false",
    codex: "/bin/false",
    cline: clineBin.binPath,
    copilot: copilotBin.binPath,
    hermes: hermesBin.binPath,
  };
  expect(detectAcpExecutors({ bins, which: () => null })).toEqual(["cline", "copilot", "hermes"]);

  const tools: RunnerAccess["tools"] = {
    claude: false,
    codex: false,
    commands: false,
    browser: false,
    cline: true,
    copilot: true,
    hermes: true,
  };
  const harnesses = new Harnesses({
    home: runnerHome,
    access: new Access(() => ({
      access: { folders: [], tools },
      workDir: join(dir, "sandbox-off-pr7-ws"),
      paused: false,
    })),
    bins,
    cli: new CliWatch({
      bins,
      installed: ["cline", "copilot", "hermes"],
      home: personHome,
      env: { PATH: process.env.PATH },
    }),
    bridge,
    mcpCommand: testMcpCommand(),
    sandbox: sandboxOff(),
    policy: { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} },
  });

  for (const executor of ["cline", "copilot", "hermes"] as const) {
    await expect(harnesses.turn(agent, turnArgs(executor), makeIo())).rejects.toMatchObject({
      code: "sandbox_not_ready",
    });
  }
  expect(readLog(clineBin.logPath).some((e) => e.event === "acp_started")).toBe(false);
  expect(readLog(copilotBin.logPath).some((e) => e.event === "acp_started")).toBe(false);
  expect(readLog(hermesBin.logPath).some((e) => e.event === "acp_started")).toBe(false);

  // RunnerClient hello.executors omits any of the 3 whose binary fails identity check ("OtherTool 1.2.3") or --version.
  const badCline = createFakeBin("cline", {
    version: "OtherTool 1.2.3",
    authStatus: { stdout: "Logged in\n", exit: 0 },
  });
  const badCopilot = createFakeBin("copilot", {
    version: "OtherTool 1.2.3",
    authStatus: { stdout: "Logged in\n", exit: 0 },
  });
  const badHermes = createFakeBin("hermes", { version: "OtherTool 1.2.3" });
  const validHermes = createFakeBin("hermes", { version: "hermes 0.8.0" });

  // Verify badHermes is also omitted when passed as hermes bin (S4 across all 3).
  expect(
    new CliWatch({
      bins: { claude: "/bin/false", codex: "/bin/false", hermes: badHermes.binPath },
      installed: ["hermes"],
      home: personHome,
      env: { PATH: process.env.PATH },
    }).states(),
  ).toEqual({});

  const hellos: Extract<RunnerFrame, { type: "hello" }>[] = [];
  const realHelloSeen = Promise.withResolvers<void>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/runners/session")
        return Response.json({ session: `rst_${"d".repeat(24)}`, credential: "rrt_rotated_0007" });
      if (path === "/api/v1/runners/connect" && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const parsed = runnerFrame.parse(JSON.parse(String(raw)));
        if (parsed.type === "hello") {
          hellos.push(parsed);
          ws.send(
            JSON.stringify(
              serverFrame.parse({
                type: "welcome",
                runnerId: "rnr_pr7_hello",
                name: "pr7-host",
                heartbeatMs: 25_000,
                storeKey: Buffer.alloc(32, 7).toString("base64"),
                agents: [{ ...agent, name: "Lia" }],
              }),
            ),
          );
          if (parsed.hostname !== "unknown") realHelloSeen.resolve();
        }
      },
    },
  });

  const clientHome = join(dir, "client-pr7-hello");
  writeConfig(clientHome, {
    server: `http://127.0.0.1:${server.port}`,
    runnerId: "rnr_pr7_hello",
    name: "pr7-host",
    token: "rrt_initial_0007",
    workspaceId: "workspace_1",
    workspaceName: "Workspace",
    workDir: join(dir, "work-pr7-hello"),
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false },
    },
    paused: false,
    maxConcurrentJobs: 3,
    jobMaxSeconds: 3600,
    sandbox: false,
    autoUpdate: false,
  });

  const prevClineKey = process.env.CLINE_API_KEY;
  const prevClineKeyFile = process.env.CLINE_API_KEY_FILE;
  const prevHermesHome = process.env.HERMES_HOME;
  delete process.env.CLINE_API_KEY;
  delete process.env.CLINE_API_KEY_FILE;
  process.env.HERMES_HOME = join(personHome, ".hermes");

  const client = new RunnerClient({
    home: clientHome,
    bins: {
      claude: "/bin/false",
      codex: "/bin/false",
      antigravity: "/bin/false",
      opencode: "/bin/false",
      cursor: "/bin/false",
      cline: badCline.binPath,
      copilot: badCopilot.binPath,
      hermes: validHermes.binPath,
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
    expect(realHello?.executors).not.toContain("cline");
    expect(realHello?.executors).not.toContain("copilot");
    expect(realHello?.executors).toContain("hermes");
    expect(realHello?.cli.cline).toBeUndefined();
    expect(realHello?.cli.copilot).toBeUndefined();
    expect(readLog(badCline.logPath).some((e) => e.event === "auth_status")).toBe(false);
    expect(readLog(badCopilot.logPath).some((e) => e.event === "auth_status")).toBe(false);
    expect(realHello?.cli.hermes).toEqual({
      version: "hermes 0.8.0",
      login: "configured",
      plan: null,
    });
  } finally {
    await client.stop();
    server.stop(true);
    if (prevClineKey === undefined) delete process.env.CLINE_API_KEY;
    else process.env.CLINE_API_KEY = prevClineKey;
    if (prevClineKeyFile === undefined) delete process.env.CLINE_API_KEY_FILE;
    else process.env.CLINE_API_KEY_FILE = prevClineKeyFile;
    if (prevHermesHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = prevHermesHome;
  }
}, 20_000);
