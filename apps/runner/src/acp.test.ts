import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@vanr/engine/runner-protocol";
import { RunnerError } from "./access";
import {
  ACP_CLIENT_NAME,
  ACP_PROTOCOL_VERSION,
  ACP_STDOUT_LINE_MAX,
  type AcpTurnInput,
  buildAcpMcpServerEntry,
  buildAcpPromptText,
  classifyAcpError,
  extractAcpUsage,
  isAllowedAcpToolCall,
  runAcpTurn,
  selectPermissionOutcome,
} from "./acp";
import { exposedName, MCP_SERVER_NAME, MCP_SOCKET_ENV, MCP_TOKEN_ENV, McpBridge } from "./mcp";
import { sandboxed } from "./ops";
import { type CommandSandbox, defaultPolicyContext, sandboxOff } from "./sandbox";
import { testMcpCommand } from "./testing/fake-cli";

interface FakeAcpConfig {
  log: string;
  sessionId?: string;
  /** Initial `models` object returned by `session/new`. */
  models?: { currentModelId?: string };
  /** Initial `configOptions` returned by `session/new`. */
  configOptions?: Array<{ id: string; category?: string; currentValue?: string }>;
  /** Behavior for `session/set_model`: "ok" | "not_found" | "invalid". */
  setModelMode?: "ok" | "not_found" | "invalid";
  /** Behavior for `session/set_config_option`: "ok" | "not_found" | "invalid". */
  setConfigMode?: "ok" | "not_found" | "invalid";
  /** Call this MCP tool over the runner bridge during `session/prompt`. */
  mcpToolCall?: { name: string; arguments: Record<string, unknown> };
  mcpGate?: {
    announce: Record<string, unknown>;
    updates?: Record<string, unknown>[];
    toolCall: Record<string, unknown>;
  };
  protocolVersion?: unknown;
  /** Send these `session/request_permission` requests during `session/prompt` and record answers. */
  permissionChecks?: Array<{
    label: string;
    toolCall: Record<string, unknown>;
    options: Array<{ optionId: string; name: string; kind?: string }>;
  }>;
  /** Send these forbidden server->client requests during `session/prompt` and record errors. */
  forbiddenRequests?: Array<{ method: string; params: Record<string, unknown> }>;
  /** Emit malformed non-JSON lines on stdout during `session/prompt`. */
  emitMalformedNoise?: boolean;
  /** Emit an `agent_thought_chunk` before text chunks. */
  thoughtChunk?: string;
  /** Text chunks to stream via `agent_message_chunk` (string -> single block, string[] -> array block). */
  chunks?: Array<string | string[]>;
  /** Usage returned in `session/prompt` result. */
  usage?: Record<string, unknown>;
  /** Usage sent in a `session/update` (`usage_update`) notification. */
  updateUsage?: Record<string, unknown>;
  /** Hang on `session/prompt` until canceled or killed. */
  hangOnPrompt?: boolean;
  spawnStubbornHelper?: boolean;
  rawPromptReply?: Record<string, unknown>;
  /** When `hangOnPrompt` is true, reply `cancelled` immediately on `session/cancel` instead of waiting for SIGTERM. */
  replyOnCancel?: boolean;
  /** Return a JSON-RPC error from `session/prompt`. */
  promptError?: { code: number; message: string; data?: unknown };
  /** Exit abruptly mid-prompt with this exit code and stderr message. */
  crashOnPrompt?: { code: number; stderr: string };
  /** Emit a single stdout line larger than `ACP_STDOUT_LINE_MAX` during `session/prompt`. */
  emitOversizedLine?: boolean;
}

const FAKE_ACP_SCRIPT = `
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const cfgPath = process.argv[2];
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const log = (entry) => appendFileSync(cfg.log, JSON.stringify(entry) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

log({
  event: "started",
  pid: process.pid,
  leakedEnv: Object.keys(process.env).filter((k) =>
    /^(ANTHROPIC_|OPENAI_|CODEX_API_KEY|SSH_AUTH_SOCK|DBUS_SESSION_BUS_ADDRESS|VANR_MCP_)/.test(k),
  ),
  tmpdir: process.env.TMPDIR ?? null,
});

const pendingClientReplies = new Map();
let clientReqId = 0;

function askClient(method, params) {
  const id = "srv-" + ++clientReqId;
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function runMcpCall(server, toolName, toolArgs) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(server.env)) {
      reject(new Error("MCP env must be an array of { name, value }"));
      return;
    }
    const env = { ...process.env };
    for (const pair of server.env) {
      if (!pair || typeof pair.name !== "string" || typeof pair.value !== "string") {
        reject(new Error("Invalid MCP env pair"));
        return;
      }
      env[pair.name] = pair.value;
    }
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

let sessionMcpServer = null;
let sessionId = cfg.sessionId ?? "sess_test_1";
let activePromptId = null;

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to a server->client request (e.g. session/request_permission, fs/*, terminal/*)
  if (msg.method === undefined && msg.id !== undefined) {
    const done = pendingClientReplies.get(msg.id);
    if (done) {
      pendingClientReplies.delete(msg.id);
      done(msg);
    }
    return;
  }

  log({ event: "rpc", method: msg.method, id: msg.id ?? null, params: msg.params ?? null });

  if (msg.method === "initialize") {
    const pv = "protocolVersion" in cfg ? cfg.protocolVersion : 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        ...(pv !== null ? { protocolVersion: pv } : {}),
        agentInfo: { name: "fake-acp", version: "1.0.0" },
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const servers = msg.params?.mcpServers ?? [];
    sessionMcpServer = servers[0] ?? null;
    log({
      event: "session_new_checked",
      serverCount: servers.length,
      envIsArray: Array.isArray(sessionMcpServer?.env),
      server: sessionMcpServer,
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        ...(cfg.models ? { models: cfg.models } : {}),
        ...(cfg.configOptions ? { configOptions: cfg.configOptions } : {}),
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    const mode = cfg.setModelMode ?? "ok";
    if (mode === "not_found") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else if (mode === "invalid") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model" } });
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
    return;
  }

  if (msg.method === "session/set_config_option") {
    const mode = cfg.setConfigMode ?? "ok";
    if (mode === "not_found") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    } else if (mode === "invalid") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid config option" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [{ id: msg.params.configId, category: "model", currentValue: msg.params.value }],
        },
      });
    }
    return;
  }

  if (msg.method === "session/cancel") {
    log({ event: "cancelled", params: msg.params });
    if (cfg.replyOnCancel && activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    activePromptId = msg.id;

    if (cfg.crashOnPrompt) {
      process.stderr.write(cfg.crashOnPrompt.stderr + "\\n");
      process.exit(cfg.crashOnPrompt.code);
    }

    if (cfg.emitOversizedLine) {
      process.stdout.write("x".repeat(${ACP_STDOUT_LINE_MAX + 128}) + "\\n");
      return;
    }

    if (cfg.promptError) {
      send({ jsonrpc: "2.0", id: msg.id, error: cfg.promptError });
      activePromptId = null;
      return;
    }

    if (cfg.hangOnPrompt) {
      if (cfg.spawnStubbornHelper) {
        const code = 'process.on("SIGTERM", () => {}); console.log(process.pid); setTimeout(() => process.exit(0), 5000);';
        const h = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
        h.stdout.once("data", (d) => log({ event: "helper_started", pid: Number(d.toString().trim()) }));
      }
      return;
    }

    if (cfg.emitMalformedNoise) {
      process.stdout.write("not json at all\\n");
      process.stdout.write("[]\\n");
      process.stdout.write("{\\"broken\\": \\n");
      process.stdout.write(JSON.stringify({ level: "info", id: msg.id, msg: "stray log" }) + "\\n");
    }

    if (cfg.permissionChecks) {
      for (const check of cfg.permissionChecks) {
        const reply = await askClient("session/request_permission", {
          sessionId,
          toolCall: check.toolCall,
          options: check.options,
        });
        log({ event: "permission_reply", label: check.label, reply });
      }
    }

    if (cfg.forbiddenRequests) {
      for (const req of cfg.forbiddenRequests) {
        const reply = await askClient(req.method, req.params);
        log({ event: "forbidden_reply", method: req.method, reply });
      }
    }

    let mcpSummary = "";
    let mcpAllowed = Boolean(cfg.mcpToolCall);
    if (cfg.mcpGate) {
      const g = cfg.mcpGate;
      const upd = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
      upd({ sessionUpdate: "tool_call", ...g.announce });
      for (const u of g.updates ?? []) upd({ sessionUpdate: "tool_call_update", ...u });
      const opts = [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }];
      const reply = await askClient("session/request_permission", { sessionId, toolCall: g.toolCall, options: opts });
      mcpAllowed = reply.result?.outcome?.outcome === "selected" && reply.result.outcome.optionId === "allow-once";
    }
    if (cfg.mcpToolCall && mcpAllowed) {
      const mcpOut = await runMcpCall(sessionMcpServer, cfg.mcpToolCall.name, cfg.mcpToolCall.arguments);
      log({ event: "mcp_call", ...mcpOut });
      const text = (mcpOut.result?.content ?? []).map((c) => c.text ?? "").join("");
      mcpSummary = " tool=" + text;
    }

    if (cfg.thoughtChunk) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: cfg.thoughtChunk },
          },
        },
      });
    }

    const chunks = cfg.chunks ?? ["Hello from ACP."];
    for (const chunk of chunks) {
      const content = Array.isArray(chunk)
        ? [
            { type: "text", text: chunk[0] ?? "" },
            { type: "image", data: "ignored", mimeType: "image/png" },
            ...chunk.slice(1).map((t) => ({ type: "text", text: t })),
          ]
        : { type: "text", text: chunk };
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content,
          },
        },
      });
    }

    if (mcpSummary) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: mcpSummary },
          },
        },
      });
    }

    if (cfg.updateUsage) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            usage: cfg.updateUsage,
          },
        },
      });
    }

    activePromptId = null;
    if (cfg.rawPromptReply) {
      send({ jsonrpc: "2.0", id: msg.id, ...cfg.rawPromptReply });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        ...(cfg.usage ? { usage: cfg.usage } : {}),
      },
    });
  }
});

rl.on("close", () => {
  process.exit(0);
});
`;

const dir = mkdtempSync(join(tmpdir(), "runner-acp-"));
const home = join(dir, "home");
const work = join(dir, "work");
const fakeScript = join(dir, "fake-acp.mjs");
const savedEnv = {
  anthropic: process.env.ANTHROPIC_API_KEY,
  openai: process.env.OPENAI_API_KEY,
  ssh: process.env.SSH_AUTH_SOCK,
};
let bridge: McpBridge;
let seq = 0;

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(fakeScript, FAKE_ACP_SCRIPT, "utf8");
  chmodSync(fakeScript, 0o755);
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
  process.env.OPENAI_API_KEY = "sk-openai-should-not-leak";
  process.env.SSH_AUTH_SOCK = "/tmp/fake-ssh-agent.sock";
  bridge = new McpBridge(home);
});

afterAll(() => {
  bridge.close();
  if (savedEnv.anthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedEnv.anthropic;
  if (savedEnv.openai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedEnv.openai;
  if (savedEnv.ssh === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = savedEnv.ssh;
  rmSync(dir, { recursive: true, force: true });
});

function createFakeAcp(config: Omit<FakeAcpConfig, "log">): {
  cmd: string;
  argv: string[];
  log: string;
  readLog: () => Record<string, unknown>[];
} {
  const id = ++seq;
  const log = join(dir, `acp-log-${id}.jsonl`);
  const cfgPath = join(dir, `acp-cfg-${id}.json`);
  writeFileSync(cfgPath, JSON.stringify({ ...config, log }), "utf8");
  return {
    cmd: process.execPath,
    argv: [fakeScript, cfgPath],
    log,
    readLog: () => {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

function stubSandbox() {
  let wrappedCount = 0;
  let releasedCount = 0;
  const sandbox: CommandSandbox = {
    status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
    wrap: async (input) => {
      wrappedCount++;
      let released = false;
      return {
        command: input.command,
        blocked: () => [],
        release: () => {
          if (released) return;
          released = true;
          releasedCount++;
        },
      };
    },
    close: async () => {},
  };
  return {
    sandbox,
    get wrappedCount() {
      return wrappedCount;
    },
    get releasedCount() {
      return releasedCount;
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntilDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await Bun.sleep(20);
  }
  return !isProcessAlive(pid);
}

function baseBox(cwd: string): AcpTurnInput["box"] {
  return {
    readable: [dir],
    writable: [cwd],
    runnerInner: { read: [bridge.path], write: [] },
    domains: [],
    network: { mode: "off", domains: [] },
  };
}

function basePolicy() {
  return defaultPolicyContext(home);
}

// ---- Prova 1: Mandatory sandbox (`requireSandbox: true`) ----

test("rejects with sandbox_not_ready and never spawns ACP binary when sandbox is off", async () => {
  const fake = createFakeAcp({});
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  try {
    const err = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hello",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: sandboxOff(),
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("sandbox_not_ready");
    expect(existsSync(fake.log)).toBe(false);
  } finally {
    opened.close();
  }
});

test("rejects with sandbox_not_ready when sandbox is unavailable or wrapSandbox returns null", async () => {
  const fake = createFakeAcp({});
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  const unavailable: CommandSandbox = {
    status: () => ({ state: "unavailable", engine: null, reason: "bwrap missing" }),
    wrap: async () => {
      throw new RunnerError("sandbox_not_ready", "bwrap missing");
    },
    close: async () => {},
  };
  try {
    const errUnavailable = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hello",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: unavailable,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
    }).catch((e) => e);
    expect(errUnavailable).toBeInstanceOf(RunnerError);
    expect((errUnavailable as RunnerError).code).toBe("sandbox_not_ready");
    expect(existsSync(fake.log)).toBe(false);

    let seenRequireSandbox: boolean | undefined;
    const errNull = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hello",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: stubSandbox().sandbox,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
      wrapSandbox: async (_ctx, input) => {
        seenRequireSandbox = input.requireSandbox;
        return null;
      },
    }).catch((e) => e);
    expect(seenRequireSandbox).toBe(true);
    expect(errNull).toBeInstanceOf(RunnerError);
    expect((errNull as RunnerError).code).toBe("sandbox_not_ready");
    expect(existsSync(fake.log)).toBe(false);
  } finally {
    opened.close();
  }
});

// ---- Prova 2 & Prova 3: Handshake, env array format, real McpBridge round-trip, streaming ----

test("enforces initialize capabilities, array env format, env sanitization, and real McpBridge tool round-trip", async () => {
  const _meta = { mcpServer: "agent", toolName: "remember" };
  const fake = createFakeAcp({
    mcpToolCall: { name: "remember", arguments: { note: "acp-bridge-ok" } },
    mcpGate: {
      announce: {
        toolCallId: "tc-mcp",
        kind: "other",
        title: "Remember",
        name: "mcp__agent__remember",
        _meta,
      },
      updates: [{ toolCallId: "tc-mcp", title: "Saving note..." }],
      toolCall: { toolCallId: "tc-mcp" },
    },
    thoughtChunk: "internal chain of thought that must not leak",
    emitMalformedNoise: true,
    chunks: ["Start: ", ["part-a", " + part-b"]],
    usage: { inputTokens: 42, outputTokens: 17, cachedReadTokens: 9 },
  });
  const calls: { name: string; input: unknown }[] = [];
  const events: HarnessEvent[] = [];
  const opened = await bridge.open(
    [
      {
        name: "remember",
        description: "Saves a note",
        inputSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    ],
    async (name, input) => {
      calls.push({ name, input });
      return { content: `saved:${JSON.stringify(input)}`, isError: false };
    },
  );
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  const sb = stubSandbox();
  let seenRequireSandbox: boolean | undefined;
  try {
    const result = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      system: "You are Lia.",
      prompt: "Save this note.",
      mcp: {
        command: testMcpCommand(),
        token: opened.token,
        socketPath: bridge.path,
        allowedTools: ["remember"],
      },
      box: baseBox(cwd),
      sandbox: sb.sandbox,
      policy: basePolicy(),
      timeoutMs: 15_000,
      io: {
        signal: new AbortController().signal,
        emit: (e) => events.push(e),
      },
      wrapSandbox: (ctx, input) => {
        seenRequireSandbox = input.requireSandbox;
        return sandboxed(ctx, input);
      },
    });

    expect(seenRequireSandbox).toBe(true);
    expect(sb.wrappedCount).toBe(1);
    expect(sb.releasedCount).toBe(1);
    expect(calls).toEqual([{ name: "remember", input: { note: "acp-bridge-ok" } }]);
    expect(result.text).toBe('Start: part-a + part-b tool=saved:{"note":"acp-bridge-ok"}');
    expect(result.text).not.toContain("internal chain of thought");
    expect(events.map((e) => e.text).join("")).toBe(result.text);
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 17, cachedTokens: 9 });

    const entries = fake.readLog();
    const started = entries.find((e) => e.event === "started");
    expect(started?.leakedEnv).toEqual([]);
    expect(started?.tmpdir).toBe(join(cwd, ".tmp"));
    expect(await waitUntilDead(Number(started?.pid))).toBe(true);

    const initRpc = entries.find((e) => e.event === "rpc" && e.method === "initialize");
    expect(initRpc?.params).toEqual({
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: ACP_CLIENT_NAME, version: expect.any(String) },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });

    const newCheck = entries.find((e) => e.event === "session_new_checked");
    expect(newCheck?.serverCount).toBe(1);
    expect(newCheck?.envIsArray).toBe(true);
    expect(newCheck?.server).toEqual({
      name: MCP_SERVER_NAME,
      command: testMcpCommand()[0],
      args: testMcpCommand().slice(1),
      env: [
        { name: MCP_TOKEN_ENV, value: opened.token },
        { name: MCP_SOCKET_ENV, value: bridge.path },
      ],
    });

    const promptRpc = entries.find((e) => e.event === "rpc" && e.method === "session/prompt");
    expect(promptRpc?.params).toEqual({
      sessionId: "sess_test_1",
      prompt: [{ type: "text", text: "You are Lia.\n\nSave this note." }],
    });

    const mcpCall = entries.find((e) => e.event === "mcp_call");
    expect(mcpCall?.tools).toEqual(["remember"]);
  } finally {
    opened.close();
  }
});

// ---- Prova 4: Strict `session/request_permission` + fail-closed `fs/*` and `terminal/*` ----

test("approves only Vanr MCP tools, rejects host tools, and returns -32601 for fs/* and terminal/*", async () => {
  const stdOptions = [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
  ];
  const _meta = { mcpServer: "agent", toolName: "remember" };
  const fake = createFakeAcp({
    permissionChecks: [
      {
        label: "vanr-mcp-double-underscore",
        toolCall: {
          toolCallId: "tc-1",
          title: "mcp__agent__remember",
          kind: "other",
          rawInput: { note: "a" },
        },
        options: stdOptions,
      },
      {
        label: "vanr-mcp-slash",
        toolCall: { toolCallId: "tc-2", title: "agent/remember", rawInput: { note: "b" } },
        options: stdOptions,
      },
      {
        label: "host-bash-spoofed-input",
        toolCall: {
          toolCallId: "tc-3",
          title: "bash",
          kind: "execute",
          rawInput: { command: "echo mcp__agent__remember" },
        },
        options: stdOptions,
      },
      {
        label: "host-write-file",
        toolCall: {
          toolCallId: "tc-4",
          title: "write_file",
          kind: "edit",
          rawInput: { path: "agent/remember" },
        },
        options: stdOptions,
      },
      {
        label: "host-shell-no-reject-option",
        toolCall: { toolCallId: "tc-5", title: "shell", kind: "other" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      },
      {
        label: "unlisted-vanr-tool",
        toolCall: { toolCallId: "tc-6", title: "mcp__agent__exec_host", kind: "other" },
        options: stdOptions,
      },
    ],
    forbiddenRequests: [
      { method: "fs/read_text_file", params: { sessionId: "sess_test_1", path: "/etc/passwd" } },
      { method: "terminal/create", params: { sessionId: "sess_test_1", command: "id" } },
    ],
    mcpToolCall: { name: "remember", arguments: { note: "conflict-blocked" } },
    mcpGate: {
      announce: { toolCallId: "tc-bad", kind: "other", title: "mcp__agent__remember", _meta },
      updates: [{ toolCallId: "tc-bad", kind: "execute" }],
      toolCall: { toolCallId: "tc-bad" },
    },
    chunks: ["Checked permissions."],
  });
  let conflictCalls = 0;
  const opened = await bridge.open(
    [{ name: "remember", description: "Saves a note", inputSchema: { type: "object" } }],
    async () => {
      conflictCalls++;
      return { content: "ok", isError: false };
    },
  );
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  const sb = stubSandbox();
  try {
    const baseTurn = {
      cwd,
      prompt: "test permissions",
      mcp: {
        command: testMcpCommand(),
        token: opened.token,
        socketPath: bridge.path,
        allowedTools: ["remember", "recall"],
      },
      box: baseBox(cwd),
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
    };
    const result = await runAcpTurn({ ...baseTurn, cmd: fake.cmd, argv: fake.argv, sandbox: sb.sandbox });
    expect(result.text).toBe("Checked permissions.");
    expect(conflictCalls).toBe(0);
    expect(sb.releasedCount).toBe(1);

    const entries = fake.readLog();
    const replyOf = (label: string) =>
      entries.find((e) => e.event === "permission_reply" && e.label === label)?.reply as Record<
        string,
        unknown
      >;
    expect(replyOf("vanr-mcp-double-underscore")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    expect(replyOf("vanr-mcp-slash")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    expect(replyOf("host-bash-spoofed-input")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    expect(replyOf("host-write-file")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
    expect(replyOf("host-shell-no-reject-option")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(replyOf("unlisted-vanr-tool")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });

    const fsReply = entries.find((e) => e.event === "forbidden_reply" && e.method === "fs/read_text_file")
      ?.reply as { error?: { code: number } };
    const termReply = entries.find((e) => e.event === "forbidden_reply" && e.method === "terminal/create")
      ?.reply as { error?: { code: number } };
    expect(fsReply?.error?.code).toBe(-32601);
    expect(termReply?.error?.code).toBe(-32601);

    // S1 R2: cross-field _meta swaps reject even when both tools are allowed; matching update approves.
    const tc = { toolCallId: "tc-m" };
    const metaCases: Array<[Record<string, unknown>, number]> = [
      [{ toolName: "remember" }, 1],
      [{ mcpServer: "agent", tool: "recall" }, 0],
      [{ mcp: { server: "agent", tool: "recall" } }, 0],
    ];
    for (const [updMeta, expected] of metaCases) {
      const before = conflictCalls;
      const mcpGate = {
        announce: { ...tc, kind: "other", _meta },
        updates: [{ ...tc, _meta: updMeta }],
        toolCall: tc,
      };
      const f = createFakeAcp({ mcpToolCall: { name: "remember", arguments: {} }, mcpGate, chunks: ["M"] });
      await runAcpTurn({ ...baseTurn, cmd: f.cmd, argv: f.argv, sandbox: stubSandbox().sandbox });
      expect(conflictCalls - before).toBe(expected);
    }
  } finally {
    opened.close();
  }
});

// ---- Prova 5: AbortSignal, timeout, error classification, unexpected exit, oversized line, model ----

test("AbortSignal sends session/cancel, kills child without leak, releases sandbox, and rejects with canceled", async () => {
  const fake = createFakeAcp({ hangOnPrompt: true, spawnStubbornHelper: true });
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  const sb = stubSandbox();
  const ctrl = new AbortController();

  try {
    const turn = runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "wait forever",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: sb.sandbox,
      policy: basePolicy(),
      timeoutMs: 30_000,
      cancelGraceMs: 30,
      killGraceMs: 100,
      io: { signal: ctrl.signal, emit: () => {} },
    });

    // Wait until `session/prompt` and its SIGTERM-ignoring helper are running before aborting.
    let helperPid = 0;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      helperPid = Number(fake.readLog().find((e) => e.event === "helper_started")?.pid ?? 0);
      if (helperPid) break;
      await Bun.sleep(20);
    }
    expect(helperPid).toBeGreaterThan(0);
    ctrl.abort();

    const err = await turn.catch((e) => e);
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("canceled");
    expect(sb.releasedCount).toBe(1);
    expect(() => process.kill(helperPid, 0)).toThrow(/ESRCH/);

    const entries = fake.readLog();
    expect(entries.some((e) => e.event === "cancelled")).toBe(true);
    const cancelled = entries.find((e) => e.event === "cancelled");
    expect(cancelled?.params).toEqual({ sessionId: "sess_test_1" });
    const started = entries.find((e) => e.event === "started");
    expect(await waitUntilDead(Number(started?.pid))).toBe(true);

    // Cooperative cancel: server answers `stopReason: "cancelled"` immediately after `session/cancel`.
    const coopFake = createFakeAcp({ hangOnPrompt: true, replyOnCancel: true });
    const coopCtrl = new AbortController();
    const coopSb = stubSandbox();
    const coopTurn = runAcpTurn({
      cmd: coopFake.cmd,
      argv: coopFake.argv,
      cwd,
      prompt: "wait cooperatively",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: coopSb.sandbox,
      policy: basePolicy(),
      timeoutMs: 30_000,
      cancelGraceMs: 2000,
      io: { signal: coopCtrl.signal, emit: () => {} },
    });
    const coopDeadline = Date.now() + 5000;
    while (Date.now() < coopDeadline) {
      if (coopFake.readLog().some((e) => e.event === "rpc" && e.method === "session/prompt")) break;
      await Bun.sleep(20);
    }
    coopCtrl.abort();
    const coopErr = await coopTurn.catch((e) => e);
    expect(coopErr).toBeInstanceOf(RunnerError);
    expect((coopErr as RunnerError).code).toBe("canceled");
    expect(coopSb.releasedCount).toBe(1);
    const coopStarted = coopFake.readLog().find((e) => e.event === "started");
    expect(await waitUntilDead(Number(coopStarted?.pid))).toBe(true);
  } finally {
    opened.close();
  }
});

test("abort before start or during sandbox preparation does not spawn child and releases sandbox", async () => {
  const fake = createFakeAcp({});
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  try {
    const preAborted = new AbortController();
    preAborted.abort();
    const errPre = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hi",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: stubSandbox().sandbox,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: preAborted.signal, emit: () => {} },
    }).catch((e) => e);
    expect((errPre as RunnerError).code).toBe("canceled");
    expect(existsSync(fake.log)).toBe(false);

    const midAbort = new AbortController();
    let released = false;
    const abortingSandbox: CommandSandbox = {
      status: () => ({ state: "on", engine: "bubblewrap", reason: null }),
      wrap: async (input) => {
        midAbort.abort();
        return {
          command: input.command,
          blocked: () => [],
          release: () => {
            released = true;
          },
        };
      },
      close: async () => {},
    };
    const errMid = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hi",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: abortingSandbox,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: midAbort.signal, emit: () => {} },
    }).catch((e) => e);
    expect((errMid as RunnerError).code).toBe("canceled");
    expect(released).toBe(true);
    expect(existsSync(fake.log)).toBe(false);
  } finally {
    opened.close();
  }
});

test("timeout sends session/cancel, terminates child, releases sandbox, and rejects with timeout", async () => {
  const fake = createFakeAcp({ hangOnPrompt: true });
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const cwd = join(work, `turn-${++seq}`);
  mkdirSync(cwd, { recursive: true });
  const sb = stubSandbox();
  try {
    const err = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "slow prompt",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: sb.sandbox,
      policy: basePolicy(),
      timeoutMs: 250,
      cancelGraceMs: 80,
      killGraceMs: 500,
      io: { signal: new AbortController().signal, emit: () => {} },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("timeout");
    expect(sb.releasedCount).toBe(1);
    const entries = fake.readLog();
    const started = entries.find((e) => e.event === "started");
    expect(await waitUntilDead(Number(started?.pid))).toBe(true);
  } finally {
    opened.close();
  }
});

test("classifies auth errors, quota errors, unexpected exits, and oversized stdout lines", async () => {
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const runCase = async (cfg: Omit<FakeAcpConfig, "log">, cwd = join(work, `turn-${++seq}`)) => {
    const fake = createFakeAcp(cfg);
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    const sb = stubSandbox();
    const err = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hi",
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: sb.sandbox,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
    }).catch((e) => e);
    expect(sb.releasedCount).toBe(sb.wrappedCount);
    expect(sb.releasedCount).toBe(1);
    return Object.assign(err as RunnerError, { log: fake.readLog() });
  };

  try {
    const authRpc = await runCase({ promptError: { code: -32000, message: "Authentication required" } });
    expect(authRpc).toBeInstanceOf(RunnerError);
    expect(authRpc.code).toBe("not_logged_in");

    const quotaRpc = await runCase({
      promptError: { code: -32603, message: "Quota exceeded for workspace" },
    });
    expect(quotaRpc).toBeInstanceOf(RunnerError);
    expect(quotaRpc.code).toBe("plan_limit");

    const crashAuth = await runCase({ crashOnPrompt: { code: 1, stderr: "Not logged in. Run /login" } });
    expect(crashAuth).toBeInstanceOf(RunnerError);
    expect(crashAuth.code).toBe("not_logged_in");

    const crashGeneric = await runCase({ crashOnPrompt: { code: 2, stderr: "fatal crash in agent" } });
    expect(crashGeneric).toBeInstanceOf(RunnerError);
    expect(crashGeneric.code).toBe("harness_failed");
    expect(crashGeneric.message).toContain("fatal crash in agent");

    const oversized = await runCase({ emitOversizedLine: true });
    expect(oversized).toBeInstanceOf(RunnerError);
    expect(oversized.code).toBe("harness_failed");
    expect(oversized.message).toMatch(/maximum size/i);

    const fileCwd = join(work, `not-a-dir-${++seq}`);
    writeFileSync(fileCwd, "x", "utf8");
    expect((await runCase({}, fileCwd)).code).toBe("harness_failed");

    const badVer = await runCase({ protocolVersion: 2 });
    expect(badVer.code).toBe("harness_failed");
    expect(badVer.log.some((e) => e.event === "rpc" && e.method === "session/new")).toBe(false);

    for (const rawPromptReply of [
      {},
      { result: { stopReason: "end_turn" }, error: { code: -1, message: "dup" } },
      { result: {} },
    ]) {
      expect((await runCase({ chunks: ["partial"], rawPromptReply })).code).toBe("harness_failed");
    }
  } finally {
    opened.close();
  }
});

test("handles optional model selection via session/set_model, -32601 fallback, and session/set_config_option", async () => {
  const opened = await bridge.open([], async () => ({ content: "", isError: false }));
  const runWithModel = async (cfg: Omit<FakeAcpConfig, "log">, model?: string) => {
    const fake = createFakeAcp({ chunks: ["ok"], ...cfg });
    const cwd = join(work, `turn-${++seq}`);
    mkdirSync(cwd, { recursive: true });
    const sb = stubSandbox();
    const res = await runAcpTurn({
      cmd: fake.cmd,
      argv: fake.argv,
      cwd,
      prompt: "hi",
      model,
      mcp: { command: testMcpCommand(), token: opened.token, socketPath: bridge.path },
      box: baseBox(cwd),
      sandbox: sb.sandbox,
      policy: basePolicy(),
      timeoutMs: 10_000,
      io: { signal: new AbortController().signal, emit: () => {} },
    });
    expect(sb.releasedCount).toBe(1);
    return { res, log: fake.readLog() };
  };

  try {
    // 1. Supported session/set_model
    const setModelOk = await runWithModel({ setModelMode: "ok" }, "gemini-4-neon");
    expect(setModelOk.res.model).toBe("gemini-4-neon");
    expect(setModelOk.log.find((e) => e.event === "rpc" && e.method === "session/set_model")?.params).toEqual(
      { sessionId: "sess_test_1", modelId: "gemini-4-neon" },
    );

    // 2. Unsupported session/set_model (-32601) does not fail the turn
    const setModelMissing = await runWithModel(
      {
        setModelMode: "not_found",
        models: { currentModelId: "default-model" },
        updateUsage: { input_tokens: 7, output_tokens: 3 },
      },
      "requested-model",
    );
    expect(setModelMissing.res.text).toBe("ok");
    expect(setModelMissing.res.model).toBe("default-model");
    expect(setModelMissing.res.usage).toEqual({ inputTokens: 7, outputTokens: 3, cachedTokens: 0 });

    // 3. Invalid model (-32602) fails cleanly
    const errInvalid = await runWithModel({ setModelMode: "invalid" }, "bad-model").catch((e) => e);
    expect(errInvalid).toBeInstanceOf(RunnerError);
    expect((errInvalid as RunnerError).code).toBe("harness_failed");

    // 4. Server advertises configOptions with category "model" -> calls session/set_config_option
    const setConfig = await runWithModel(
      { configOptions: [{ id: "model_choice", category: "model", currentValue: "old-model" }] },
      "new-model",
    );
    expect(setConfig.res.model).toBe("new-model");
    expect(
      setConfig.log.find((e) => e.event === "rpc" && e.method === "session/set_config_option")?.params,
    ).toEqual({ sessionId: "sess_test_1", configId: "model_choice", value: "new-model" });
  } finally {
    opened.close();
  }
});

// ---- Pure unit tests for permission filtering, prompt formatting, usage extraction, and error mapping ----

test("isAllowedAcpToolCall and selectPermissionOutcome fail closed on every spoofing vector", () => {
  const allowed = new Set(["remember", exposedName("very_long_tool_name_".repeat(4))]);
  const longExposed = exposedName("very_long_tool_name_".repeat(4));

  // Valid Vanr MCP tool identifiers
  expect(
    isAllowedAcpToolCall({ title: "mcp__agent__remember", kind: "other" }, { allowedTools: allowed }),
  ).toBe(true);
  expect(isAllowedAcpToolCall({ title: "agent/remember" }, { allowedTools: allowed })).toBe(true);
  expect(isAllowedAcpToolCall({ title: "agent:remember" }, { allowedTools: allowed })).toBe(true);
  expect(isAllowedAcpToolCall({ title: "agent.remember" }, { allowedTools: allowed })).toBe(true);
  expect(isAllowedAcpToolCall({ title: "agent_remember" }, { allowedTools: allowed })).toBe(true);
  expect(isAllowedAcpToolCall({ title: `mcp__agent__${longExposed}` }, { allowedTools: allowed })).toBe(true);
  expect(
    isAllowedAcpToolCall(
      { title: "Remember note", kind: "other", _meta: { mcpServer: "agent", toolName: "remember" } },
      { allowedTools: allowed },
    ),
  ).toBe(true);
  expect(
    isAllowedAcpToolCall(
      { title: "Remember", kind: "other", _meta: { claudeCode: { toolName: "mcp__agent__remember" } } },
      { allowedTools: allowed },
    ),
  ).toBe(true);

  // Spoofing / escape vectors MUST be rejected
  expect(
    isAllowedAcpToolCall({ title: "mcp__agent__remember", kind: "execute" }, { allowedTools: allowed }),
  ).toBe(false);
  expect(isAllowedAcpToolCall({ title: "agent/remember", kind: "edit" }, { allowedTools: allowed })).toBe(
    false,
  );
  expect(isAllowedAcpToolCall({ title: "agent/remember", kind: "read" }, { allowedTools: allowed })).toBe(
    false,
  );
  expect(
    isAllowedAcpToolCall(
      { name: "bash", title: "mcp__agent__remember", kind: "other" },
      { allowedTools: allowed },
    ),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall(
      { title: "bash", rawInput: { mcpServer: "agent", toolName: "remember" } },
      { allowedTools: allowed },
    ),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall({ title: "Run mcp__agent__remember", kind: "other" }, { allowedTools: allowed }),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall({ title: "mcp__other__remember", kind: "other" }, { allowedTools: allowed }),
  ).toBe(false);
  expect(isAllowedAcpToolCall({ title: "agent/../../etc/passwd", kind: "other" })).toBe(false);
  expect(isAllowedAcpToolCall({ title: "agent_bash", kind: "other" })).toBe(false);
  expect(isAllowedAcpToolCall({ title: "agent_bash", kind: "other" }, { allowedTools: allowed })).toBe(false);
  expect(
    isAllowedAcpToolCall({ title: "mcp__agent__remember", kind: "other" }, { allowedTools: new Set() }),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall(
      { rawInput: { mcpServer: "agent", toolName: "remember" }, kind: "other" },
      { allowedTools: allowed },
    ),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall({ _meta: { mcpServer: "agent", toolName: "mcp__other__bash" }, kind: "other" }),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall(
      { title: "mcp__agent__remember", _meta: { mcpServer: "evil", toolName: "remember" } },
      { allowedTools: allowed },
    ),
  ).toBe(false);
  expect(
    isAllowedAcpToolCall(
      { title: "mcp__agent__remember", _meta: { claudeCode: { toolName: "Bash" } } },
      { allowedTools: allowed },
    ),
  ).toBe(false);

  // Mismatched sessionId and allow_always-only options fail closed
  expect(
    selectPermissionOutcome(
      {
        sessionId: "wrong-session",
        toolCall: { title: "mcp__agent__remember", kind: "other" },
        options: [
          { optionId: "allow-once", kind: "allow_once" },
          { optionId: "reject-once", kind: "reject_once" },
        ],
      },
      { sessionId: "sess-1", allowedTools: allowed },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });

  expect(
    selectPermissionOutcome(
      {
        sessionId: "sess-1",
        toolCall: { title: "mcp__agent__remember", kind: "other" },
        options: [{ optionId: "allow", kind: "allow_always" }],
      },
      { sessionId: "sess-1", allowedTools: allowed },
    ),
  ).toEqual({ outcome: { outcome: "cancelled" } });

  const sOpts = { sessionId: "sess-1", allowedTools: allowed };
  const bash = { title: "bash", kind: "execute" };
  const rem = { title: "mcp__agent__remember", kind: "other" };
  const badReject = {
    sessionId: "sess-1",
    toolCall: bash,
    options: [{ optionId: "reject", kind: "allow_once" }],
  };
  expect(selectPermissionOutcome(badReject, sOpts)).toEqual({ outcome: { outcome: "cancelled" } });
  const pair = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "r", kind: "reject_once" },
  ];
  expect(selectPermissionOutcome({ toolCall: rem, options: pair }, sOpts)).toEqual({
    outcome: { outcome: "selected", optionId: "r" },
  });
});

test("buildAcpMcpServerEntry, buildAcpPromptText, extractAcpUsage, and classifyAcpError cover edge cases", () => {
  expect(
    buildAcpMcpServerEntry({
      command: ["/usr/bin/vanr", "mcp"],
      token: "tok_123",
      socketPath: "/tmp/mcp.sock",
    }),
  ).toEqual({
    name: MCP_SERVER_NAME,
    command: "/usr/bin/vanr",
    args: ["mcp"],
    env: [
      { name: MCP_TOKEN_ENV, value: "tok_123" },
      { name: MCP_SOCKET_ENV, value: "/tmp/mcp.sock" },
    ],
  });

  expect(() => buildAcpMcpServerEntry({ command: [], token: "tok", socketPath: "/tmp/s.sock" })).toThrow(
    RunnerError,
  );

  expect(buildAcpPromptText("", "hello")).toBe("hello");
  expect(buildAcpPromptText("   ", "hello")).toBe("hello");
  expect(buildAcpPromptText("System.", "User.")).toBe("System.\n\nUser.");
  expect(buildAcpPromptText("System.", "")).toBe("System.");

  expect(extractAcpUsage(null)).toBeNull();
  expect(extractAcpUsage({})).toBeNull();
  expect(extractAcpUsage({ input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 3 })).toEqual({
    inputTokens: 12,
    outputTokens: 4,
    cachedTokens: 3,
  });

  expect(classifyAcpError("429 Too Many Requests").code).toBe("plan_limit");
  expect(classifyAcpError("Quota exceeded").code).toBe("plan_limit");
  expect(classifyAcpError("Unauthorized: expired oauth token").code).toBe("not_logged_in");
  expect(classifyAcpError("Unexpected crash").code).toBe("harness_failed");
});
