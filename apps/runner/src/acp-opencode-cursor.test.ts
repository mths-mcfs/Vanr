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
import { join } from "node:path";
import type { RunnerAccess } from "@vanr/contract";
import {
  type HarnessEvent,
  blockedEnv as protocolBlockedEnv,
  reservedSecretName as protocolReservedSecretName,
} from "@vanr/engine/runner-protocol";
import { Access, RunnerError } from "./access";
import { classifyOpencodeAuthList, detectAcpExecutors, getAcpPreset } from "./acp-presets";
import { CliWatch, cliEnv, reservedSecretName } from "./cli";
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
  findCursorAuthFile,
  findOpencodeAuthFile,
  sandboxOff,
  type WrapInput,
} from "./sandbox";
import { testMcpCommand } from "./testing/fake-cli";

const dir = mkdtempSync(join(tmpdir(), "runner-acp-oc-cursor-"));
const agent = { id: "agt_0000000012345678", handle: "lia" };

const FAKE_HARNESS_SCRIPT = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const cfg = JSON.parse(readFileSync(process.env.FAKE_HARNESS_CFG, "utf8"));
const argv = process.argv.slice(2);
const log = (entry) => appendFileSync(cfg.log, JSON.stringify(entry) + "\\n");

const leakedEnv = Object.keys(process.env).filter((k) =>
  /^(ANTHROPIC_|OPENAI_|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|OPENROUTER_API_KEY|OPENCODE_API_KEY|CURSOR_API_KEY|CURSOR_API_KEY_FILE|CURSOR_API_ENDPOINT|GROK_BUILD_API_KEY|VANR_MCP_)/.test(k),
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
  process.stdout.write((cfg.helpText ?? "") + "\\n");
  process.exit(cfg.helpExit ?? 0);
}

if (argv[0] === "auth" && argv[1] === "list") {
  log({ event: "auth_list", argv, leakedEnv });
  if (cfg.authList?.stdout !== undefined) process.stdout.write(cfg.authList.stdout);
  if (cfg.authList?.stderr !== undefined) process.stderr.write(cfg.authList.stderr);
  process.exit(cfg.authList?.exit ?? 0);
}

if (argv[0] === "status") {
  log({ event: "status", argv, leakedEnv });
  if (cfg.statusReply?.stdout !== undefined) process.stdout.write(cfg.statusReply.stdout);
  if (cfg.statusReply?.stderr !== undefined) process.stderr.write(cfg.statusReply.stderr);
  process.exit(cfg.statusReply?.exit ?? 0);
}

const xdgData = process.env.XDG_DATA_HOME ?? null;
const xdgConfig = process.env.XDG_CONFIG_HOME ?? null;
const xdgCache = process.env.XDG_CACHE_HOME ?? null;
const xdgState = process.env.XDG_STATE_HOME ?? null;
const opencodeAuthPresent = xdgData ? existsSync(join(xdgData, "opencode", "auth.json")) : false;
const cursorAuthPresent = xdgConfig ? existsSync(join(xdgConfig, "cursor", "auth.json")) : false;
const personalSecretPresent =
  (xdgData ? existsSync(join(xdgData, "opencode", "personal-notes.txt")) : false) ||
  (xdgConfig ? existsSync(join(xdgConfig, "cursor", "personal-notes.txt")) : false);

log({
  event: "acp_started",
  argv,
  leakedEnv,
  xdgData,
  xdgConfig,
  xdgCache,
  xdgState,
  opencodeAuthPresent,
  cursorAuthPresent,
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
const sessionId = "sess_pr6_01";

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
        usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 4 },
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
    authList?: { stdout?: string; stderr?: string; exit?: number };
    statusReply?: { stdout?: string; stderr?: string; exit?: number };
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
    runId: `run_pr6_${String(++seq).padStart(4, "0")}`,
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
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENCODE_API_KEY",
    "CURSOR_API_KEY",
    "CURSOR_API_KEY_FILE",
    "CURSOR_API_ENDPOINT",
    "GROK_BUILD_API_KEY",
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

test("protocol and runner block CURSOR_API_KEY, OPENCODE_API_KEY, OPENROUTER_API_KEY, and related env vars", () => {
  const blocked = [
    "CURSOR_API_KEY",
    "CURSOR_API_KEY_FILE",
    "CURSOR_API_ENDPOINT",
    "GROK_BUILD_API_KEY",
    "OPENCODE_API_KEY",
    "OPENROUTER_API_KEY",
  ];
  for (const key of blocked) {
    expect(protocolBlockedEnv(key)).toBe(true);
    expect(protocolReservedSecretName(key)).toBe(true);
    expect(reservedSecretName(key)).toBe(true);
  }
  for (const key of [
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "OPENCODE_CONFIG_DIR",
    "CURSOR_CONFIG_DIR",
  ]) {
    expect(reservedSecretName(key)).toBe(true);
  }

  const env = cliEnv(
    {
      secrets: {
        SAFE_SECRET: "ok",
        CURSOR_API_KEY: "test-key",
        OPENCODE_API_KEY: "test-key",
        OPENROUTER_API_KEY: "test-key",
        ANTHROPIC_API_KEY: "test-key",
        OPENAI_API_KEY: "test-key",
        GEMINI_API_KEY: "test-key",
        XDG_DATA_HOME: "/evil",
      },
    },
    {
      PATH: "/usr/bin",
      CURSOR_API_KEY: "test-key",
      CURSOR_API_KEY_FILE: "/tmp/keyfile",
      CURSOR_API_ENDPOINT: "https://evil.example",
      GROK_BUILD_API_KEY: "test-key",
      OPENCODE_API_KEY: "test-key",
      OPENROUTER_API_KEY: "test-key",
      ANTHROPIC_API_KEY: "test-key",
      OPENAI_API_KEY: "test-key",
      GEMINI_API_KEY: "test-key",
      LANG: "en_US.UTF-8",
    },
  );
  expect(env).toEqual({ PATH: "/usr/bin", LANG: "en_US.UTF-8", SAFE_SECRET: "ok" });
});

test("OpenCode preset: strict auth list parsing distinguishes none, api_key, and oauth subscription", () => {
  expect(getAcpPreset("opencode")?.acpArgs({})).toEqual(["acp"]);
  expect(classifyOpencodeAuthList("[]")).toBe("none");
  expect(classifyOpencodeAuthList("")).toBe("none");
  expect(classifyOpencodeAuthList("not-json")).toBe("none");
  expect(classifyOpencodeAuthList("{}")).toBe("none");
  expect(classifyOpencodeAuthList('[{"provider":"openai","type":"api"}]')).toBe("api_key");
  expect(classifyOpencodeAuthList('[{"provider":"acme","type":"wellknown"}]')).toBe("api_key");
  expect(
    classifyOpencodeAuthList(
      JSON.stringify([
        { id: "openai", connections: [{ type: "credential", label: "API key", method: "key" }] },
      ]),
    ),
  ).toBe("api_key");
  expect(
    classifyOpencodeAuthList(
      JSON.stringify([
        { id: "anthropic", connections: [{ type: "credential", label: "OAuth", method: "oauth" }] },
      ]),
    ),
  ).toBe("subscription");
  expect(classifyOpencodeAuthList('[{"provider":"anthropic","type":"oauth"}]')).toBe("subscription");

  // 1. Empty [] with exit 0 -> login: "none" (never subscription), and host keys stripped.
  const emptyBin = createFakeBin("opencode", {
    version: "opencode v2.5.1",
    authList: { stdout: "[]\n", exit: 0 },
  });
  const watchEmpty = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", opencode: emptyBin.binPath },
    installed: ["opencode"],
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: "test-key",
      OPENAI_API_KEY: "test-key",
      GEMINI_API_KEY: "test-key",
      OPENROUTER_API_KEY: "test-key",
    },
  });
  expect(watchEmpty.states()).toEqual({
    opencode: { version: "opencode v2.5.1", login: "none", plan: null },
  });
  expect(() => watchEmpty.requireReady("opencode")).toThrow(RunnerError);
  for (const entry of readLog(emptyBin.logPath)) {
    expect(entry.leakedEnv).toEqual([]);
  }

  // 2. Empty [] with OPENCODE_API_KEY in host env -> login: "api_key".
  const watchEnvKey = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", opencode: emptyBin.binPath },
    installed: ["opencode"],
    env: { PATH: process.env.PATH, OPENCODE_API_KEY: "test-key" },
  });
  expect(watchEnvKey.states().opencode?.login).toBe("api_key");
  expect(() => watchEnvKey.requireReady("opencode")).toThrow(/API key/);

  // 3. API-key-only entry -> login: "api_key" (refused for subscription).
  const apiOnlyBin = createFakeBin("opencode", {
    version: "opencode v2.5.1",
    authList: {
      stdout: JSON.stringify([
        { id: "openai", connections: [{ type: "credential", label: "API key", method: "key" }] },
      ]),
      exit: 0,
    },
  });
  const watchApiOnly = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", opencode: apiOnlyBin.binPath },
    installed: ["opencode"],
    env: { PATH: process.env.PATH },
  });
  expect(watchApiOnly.states().opencode?.login).toBe("api_key");
  expect(() => watchApiOnly.requireReady("opencode")).toThrow(/API key/);

  // 4. OAuth entry -> login: "subscription", even when host env carries API keys (stripped before exec).
  const oauthBin = createFakeBin("opencode", {
    version: "opencode v2.5.1",
    authList: {
      stdout: JSON.stringify([
        { id: "anthropic", connections: [{ type: "credential", label: "OAuth", method: "oauth" }] },
      ]),
      exit: 0,
    },
  });
  const watchOAuth = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", opencode: oauthBin.binPath },
    installed: ["opencode"],
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: "test-key",
      OPENAI_API_KEY: "test-key",
      GEMINI_API_KEY: "test-key",
      OPENROUTER_API_KEY: "test-key",
      OPENCODE_API_KEY: "test-key",
    },
  });
  expect(watchOAuth.states()).toEqual({
    opencode: { version: "opencode v2.5.1", login: "subscription", plan: null },
  });
  expect(watchOAuth.requireReady("opencode").login).toBe("subscription");
  for (const entry of readLog(oauthBin.logPath)) {
    expect(entry.leakedEnv).toEqual([]);
  }
});

test("OpenCode Harnesses.turn end-to-end: isolated XDG state, read-only auth.json refcounting, MCP round-trip, and env hygiene", async () => {
  const { binPath, logPath } = createFakeBin("opencode", {
    version: "opencode v2.5.1",
    authList: {
      stdout: JSON.stringify([
        { id: "anthropic", connections: [{ type: "credential", label: "OAuth", method: "oauth" }] },
      ]),
      exit: 0,
    },
    model: "anthropic/claude-sonnet-4",
    toolCall: { name: "remember", arguments: { note: "hello-opencode" } },
  });

  const runnerHome = join(dir, "harness-oc-home");
  const personHome = join(dir, "person-oc-home");
  const personalOpencode = join(personHome, ".local", "share", "opencode");
  mkdirSync(personalOpencode, { recursive: true });
  const authPath = join(personalOpencode, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      anthropic: { type: "oauth", access: "test-oauth", refresh: "test-refresh", expires: 9999999999999 },
    }),
  );
  writeFileSync(join(personalOpencode, "personal-notes.txt"), "PRIVATE-PERSON-DATA");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };

  // Refcounting: concurrent agentAcpState calls reuse staged auth.json and remove it only on last release.
  const first = agentAcpState("opencode", policy, binPath, agent);
  const second = agentAcpState("opencode", policy, binPath, agent);
  const stagedDir = join(first.stateDir, "data", "opencode");
  expect(readdirSync(stagedDir)).toEqual(["auth.json"]);
  first.release();
  first.release();
  expect(readdirSync(stagedDir)).toEqual(["auth.json"]);
  second.release();
  expect(readdirSync(stagedDir)).toEqual([]);

  // Pre-existing same-inode hard link is cleaned up without leaving temp files.
  linkSync(authPath, join(stagedDir, "auth.json"));
  const third = agentAcpState("opencode", policy, binPath, agent);
  expect(readdirSync(stagedDir)).toEqual(["auth.json"]);
  third.release();
  expect(readdirSync(stagedDir)).toEqual([]);

  // API-key-only auth.json on disk is rejected by agentAcpState.
  const apiOnlyHome = join(dir, "person-oc-api-only");
  mkdirSync(join(apiOnlyHome, ".local", "share", "opencode"), { recursive: true });
  writeFileSync(
    join(apiOnlyHome, ".local", "share", "opencode", "auth.json"),
    JSON.stringify({ openai: { type: "api", key: "test-key" } }),
  );
  expect(findOpencodeAuthFile({ home: apiOnlyHome })?.kind).toBe("api_key");
  expect(() =>
    agentAcpState("opencode", { ...policy, home: apiOnlyHome, cliDirs: {} }, binPath, agent),
  ).toThrow(/API key/);

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, opencode: true },
    },
    workDir: join(dir, "ws-oc"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", opencode: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["opencode"],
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

  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.OPENAI_API_KEY = "test-key";
  process.env.GEMINI_API_KEY = "test-key";
  process.env.OPENROUTER_API_KEY = "test-key";
  process.env.OPENCODE_API_KEY = "test-key";

  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("opencode"), io);
  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-opencode" } }]);
  expect(result).toEqual({
    text: 'Done: stored {"note":"hello-opencode"}',
    usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 4 },
    model: "anthropic/claude-sonnet-4",
  });

  expect(wraps).toHaveLength(1);
  const wrap = wraps[0] as WrapInput;
  expect(wrap.domains).toEqual(CLI_DOMAINS.opencode);
  const expectedStateDir = agentCliStateDir(policy, agent, "opencode");
  expect(wrap.fs.allowWrite).toContain(expectedStateDir);
  expect(wrap.fs.denyWrite).toContain(join(expectedStateDir, "data", "opencode", "auth.json"));
  expect(wrap.fs.denyRead).toContain(personalOpencode);
  expect(wrap.fs.denyRead).toContain(personHome);
  expect(readdirSync(join(expectedStateDir, "data", "opencode"))).toEqual([]);

  const events = readLog(logPath);
  const started = events.find((e) => e.event === "acp_started");
  expect(started?.argv).toEqual(["acp"]);
  expect(started?.xdgData).toBe(join(expectedStateDir, "data"));
  expect(started?.xdgConfig).toBe(join(expectedStateDir, "config"));
  expect(started?.xdgCache).toBe(join(expectedStateDir, "cache"));
  expect(started?.xdgState).toBe(join(expectedStateDir, "state"));
  expect(started?.opencodeAuthPresent).toBe(true);
  expect(started?.personalSecretPresent).toBe(false);
  expect(started?.leakedEnv).toEqual([]);

  const perms = events.find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
});

test("Cursor preset: discovers cursor-agent with safe fallback to agent, rejects unrelated agent, enforces CURSOR_API_KEY and status checks", () => {
  const preset = getAcpPreset("cursor");
  expect(preset?.acpArgs({})).toEqual(["acp"]);

  // 1. Prefers cursor-agent over agent, falls back to agent when cursor-agent is missing.
  const cursorAgent = createFakeBin("cursor-agent", {
    version: "Tip: You can start the Cursor CLI with `agent`.\n2026.12.15-99da7c2",
    statusReply: { stdout: "Logged in as dev@example.com\n", exit: 0 },
  });
  const fallbackAgent = createFakeBin("agent", {
    version: "2026.12.15-99da7c2",
    statusReply: { stdout: JSON.stringify({ status: "authenticated", isAuthenticated: true }), exit: 0 },
  });
  const unrelatedAgent = createFakeBin("agent", {
    version: "acme-monitor 4.2.0",
    statusReply: { stdout: "daemon running pid 99\n", exit: 0 },
    helpText: "Acme System Monitor Agent",
  });

  expect(preset?.resolveBin({ env: { PATH: `${cursorAgent.binDir}:${fallbackAgent.binDir}` } })).toBe(
    cursorAgent.binPath,
  );
  expect(preset?.resolveBin({ env: { PATH: fallbackAgent.binDir } })).toBe(fallbackAgent.binPath);
  expect(detectAcpExecutors({ env: { PATH: fallbackAgent.binDir } })).toEqual(["cursor"]);

  // 2. Unrelated binary named `agent` is rejected by detect (returns null -> absent from states).
  const watchUnrelated = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false" },
    installed: ["cursor"],
    env: { PATH: unrelatedAgent.binDir },
  });
  expect(watchUnrelated.states()).toEqual({});

  // 3. Fallback `agent` that IS Cursor Agent passes detection and skips Tip banner in version.
  const watchFallback = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false" },
    installed: ["cursor"],
    env: { PATH: fallbackAgent.binDir },
  });
  expect(watchFallback.states()).toEqual({
    cursor: { version: "2026.12.15-99da7c2", login: "subscription", plan: null },
  });

  // 4. CURSOR_API_KEY in host env -> login: "api_key" (and stripped before executing cursor-agent).
  const watchHostKey = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cursor: cursorAgent.binPath },
    installed: ["cursor"],
    env: { PATH: process.env.PATH, CURSOR_API_KEY: "test-key" },
  });
  expect(watchHostKey.states()).toEqual({
    cursor: { version: "2026.12.15-99da7c2", login: "api_key", plan: null },
  });
  expect(() => watchHostKey.requireReady("cursor")).toThrow(/API key/);
  for (const entry of readLog(cursorAgent.logPath)) {
    expect(entry.leakedEnv).toEqual([]);
  }

  // 5. Logged out status (even with exit 0) -> login: "none".
  const loggedOutBin = createFakeBin("cursor-agent", {
    version: "2026.12.15-99da7c2",
    statusReply: { stdout: "Not logged in\n", exit: 0 },
  });
  const watchLoggedOut = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cursor: loggedOutBin.binPath },
    installed: ["cursor"],
    env: { PATH: process.env.PATH },
  });
  expect(watchLoggedOut.states().cursor?.login).toBe("none");
  expect(() => watchLoggedOut.requireReady("cursor")).toThrow(RunnerError);

  // 6. Status reporting API key -> login: "api_key".
  const statusApiKeyBin = createFakeBin("cursor-agent", {
    version: "2026.12.15-99da7c2",
    statusReply: { stdout: "Authenticated using API key\n", exit: 0 },
  });
  const watchStatusApiKey = new CliWatch({
    bins: { claude: "/bin/false", codex: "/bin/false", cursor: statusApiKeyBin.binPath },
    installed: ["cursor"],
    env: { PATH: process.env.PATH },
  });
  expect(watchStatusApiKey.states().cursor?.login).toBe("api_key");
});

test("Cursor Harnesses.turn end-to-end: isolated XDG state, auth.json refcounting, MCP round-trip, and env hygiene", async () => {
  const { binPath, logPath } = createFakeBin("cursor-agent", {
    version: "2026.12.15-99da7c2",
    statusReply: { stdout: "Logged in as dev@example.com\n", exit: 0 },
    model: "cursor-auto",
    toolCall: { name: "remember", arguments: { note: "hello-cursor" } },
  });

  const runnerHome = join(dir, "harness-cursor-home");
  const personHome = join(dir, "person-cursor-home");
  const personalCursor = join(personHome, ".config", "cursor");
  mkdirSync(personalCursor, { recursive: true });
  writeFileSync(
    join(personalCursor, "auth.json"),
    JSON.stringify({ accessToken: "test-oauth", refreshToken: "test-refresh" }),
  );
  writeFileSync(join(personalCursor, "personal-notes.txt"), "PRIVATE-CURSOR-DATA");

  // Also verify fallback discovery under ~/.cursor/auth.json.
  const dotCursorHome = join(dir, "person-dot-cursor-home");
  mkdirSync(join(dotCursorHome, ".cursor"), { recursive: true });
  writeFileSync(
    join(dotCursorHome, ".cursor", "auth.json"),
    JSON.stringify({ accessToken: "test-oauth", refreshToken: "test-refresh" }),
  );
  expect(findCursorAuthFile({ home: dotCursorHome })?.kind).toBe("subscription");

  const policy = { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} };

  // Refcounting across concurrent turns.
  const first = agentAcpState("cursor", policy, binPath, agent);
  const second = agentAcpState("cursor", policy, binPath, agent);
  const stagedDir = join(first.stateDir, "config", "cursor");
  expect(readdirSync(stagedDir)).toEqual(["auth.json"]);
  first.release();
  expect(readdirSync(stagedDir)).toEqual(["auth.json"]);
  second.release();
  expect(readdirSync(stagedDir)).toEqual([]);

  const access = new Access(() => ({
    access: {
      folders: [],
      tools: { claude: false, codex: false, commands: false, browser: false, cursor: true },
    },
    workDir: join(dir, "ws-cursor"),
    paused: false,
  }));
  const bins = { claude: "/bin/false", codex: "/bin/false", cursor: binPath };
  const cli = new CliWatch({
    bins,
    installed: ["cursor"],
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

  process.env.CURSOR_API_KEY = "test-key";
  process.env.CURSOR_API_KEY_FILE = "/tmp/keyfile";
  process.env.CURSOR_API_ENDPOINT = "https://override.example";
  process.env.GROK_BUILD_API_KEY = "test-key";

  const io = makeIo();
  const result = await harnesses.turn(agent, turnArgs("cursor"), io);
  expect(io.calls).toEqual([{ name: "remember", input: { note: "hello-cursor" } }]);
  expect(result).toEqual({
    text: 'Done: stored {"note":"hello-cursor"}',
    usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 4 },
    model: "cursor-auto",
  });

  expect(wraps).toHaveLength(1);
  const wrap = wraps[0] as WrapInput;
  expect(wrap.domains).toEqual(CLI_DOMAINS.cursor);
  const expectedStateDir = agentCliStateDir(policy, agent, "cursor");
  expect(wrap.fs.allowWrite).toContain(expectedStateDir);
  expect(wrap.fs.denyWrite).toContain(join(expectedStateDir, "config", "cursor", "auth.json"));
  expect(wrap.fs.denyRead).toContain(personalCursor);
  expect(wrap.fs.denyRead).toContain(personHome);
  expect(readdirSync(join(expectedStateDir, "config", "cursor"))).toEqual([]);

  const events = readLog(logPath);
  const started = events.find((e) => e.event === "acp_started");
  expect(started?.argv).toEqual(["acp"]);
  expect(started?.xdgConfig).toBe(join(expectedStateDir, "config"));
  expect(started?.xdgCache).toBe(join(expectedStateDir, "cache"));
  expect(started?.cursorAuthPresent).toBe(true);
  expect(started?.personalSecretPresent).toBe(false);
  expect(started?.leakedEnv).toEqual([]);

  const perms = events.find((e) => e.event === "permissions");
  expect(perms?.nativeOutcome).toEqual({ outcome: "selected", optionId: "reject" });
  expect(perms?.mcpOutcome).toEqual({ outcome: "selected", optionId: "allow" });
});

test("CLI vanr tools enable/disable opencode & cursor and sandbox off refuses turns with sandbox_not_ready", async () => {
  const cliHome = join(dir, "cli-pr6-home");
  const baseConfig: RunnerConfig = {
    server: "https://vanr.example",
    runnerId: "rnr_0000000000000010",
    name: "workstation",
    token: "rrt_test_0002",
    workspaceId: "ws_1",
    workspaceName: "Main",
    workDir: join(dir, "cli-pr6-work"),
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
    expect(await main(["tools", "enable", "opencode"])).toBe(0);
    expect(await main(["tools", "enable", "cursor"])).toBe(0);
    expect(readConfig(cliHome)?.access.tools.opencode).toBe(true);
    expect(readConfig(cliHome)?.access.tools.cursor).toBe(true);

    stdout.length = 0;
    expect(await main(["tools", "list"])).toBe(0);
    expect(stdout).toContain("opencode: on");
    expect(stdout).toContain("cursor: on");

    expect(await main(["tools", "disable", "opencode"])).toBe(0);
    expect(await main(["tools", "disable", "cursor"])).toBe(0);
    expect(readConfig(cliHome)?.access.tools.opencode).toBe(false);
    expect(readConfig(cliHome)?.access.tools.cursor).toBe(false);
  } finally {
    logSpy.mockRestore();
  }

  // Sandbox off refuses both opencode and cursor turns with sandbox_not_ready before spawning.
  const oc = createFakeBin("opencode", {
    version: "opencode v2.5.1",
    authList: { stdout: '[{"provider":"anthropic","type":"oauth"}]', exit: 0 },
  });
  const cu = createFakeBin("cursor-agent", {
    version: "2026.12.15-99da7c2",
    statusReply: { stdout: "Logged in as dev@example.com\n", exit: 0 },
  });
  const runnerHome = join(dir, "sandbox-off-home");
  const personHome = join(dir, "sandbox-off-person");
  mkdirSync(join(personHome, ".local", "share", "opencode"), { recursive: true });
  mkdirSync(join(personHome, ".config", "cursor"), { recursive: true });
  writeFileSync(
    join(personHome, ".local", "share", "opencode", "auth.json"),
    JSON.stringify({ anthropic: { type: "oauth", access: "test-oauth", refresh: "test-refresh" } }),
  );
  writeFileSync(
    join(personHome, ".config", "cursor", "auth.json"),
    JSON.stringify({ accessToken: "test-oauth", refreshToken: "test-refresh" }),
  );

  const bins = { claude: "/bin/false", codex: "/bin/false", opencode: oc.binPath, cursor: cu.binPath };
  const tools: RunnerAccess["tools"] = {
    claude: false,
    codex: false,
    commands: false,
    browser: false,
    opencode: true,
    cursor: true,
  };
  const harnesses = new Harnesses({
    home: runnerHome,
    access: new Access(() => ({
      access: { folders: [], tools },
      workDir: join(dir, "sandbox-off-ws"),
      paused: false,
    })),
    bins,
    cli: new CliWatch({
      bins,
      installed: ["opencode", "cursor"],
      home: personHome,
      env: { PATH: process.env.PATH },
    }),
    bridge,
    mcpCommand: testMcpCommand(),
    sandbox: sandboxOff(),
    policy: { ...defaultPolicyContext(runnerHome), home: personHome, cliDirs: {} },
  });

  await expect(harnesses.turn(agent, turnArgs("opencode"), makeIo())).rejects.toMatchObject({
    code: "sandbox_not_ready",
  });
  await expect(harnesses.turn(agent, turnArgs("cursor"), makeIo())).rejects.toMatchObject({
    code: "sandbox_not_ready",
  });
  expect(readLog(oc.logPath).some((e) => e.event === "acp_started")).toBe(false);
  expect(readLog(cu.logPath).some((e) => e.event === "acp_started")).toBe(false);
});
