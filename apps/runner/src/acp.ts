// Generic Agent Client Protocol (ACP) client over line-delimited JSON-RPC 2.0 stdio.
// Runs every ACP binary inside the live OS sandbox (`requireSandbox: true`) with a sanitized
// environment, bridges Vanr agent tools through `McpBridge` over Unix socket, disables host
// filesystem and terminal capabilities, and enforces fail-closed permission filtering.
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import type { HarnessEvent, HarnessTurnResult } from "@vanr/engine/runner-protocol";
import { z } from "zod";
import { RunnerError } from "./access";
import { cliEnv } from "./cli";
import { ensureDir, RUNNER_VERSION } from "./config";
import { classifyHarnessError } from "./harness";
import { maybe, parseLine } from "./lines";
import { exposedName, MCP_SERVER_NAME, MCP_SOCKET_ENV, MCP_TOKEN_ENV } from "./mcp";
import { sandboxed } from "./ops";
import { killProcessTreeResult, type ProcessTreeKillResult, processTreeAlive } from "./process-tree";
import {
  type CommandSandbox,
  type PolicyContext,
  SESSION_ENV,
  shellLine,
  WINDOWS_SANDBOX_REASON,
} from "./sandbox";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_CLIENT_NAME = "vanr-runner";
/** Maximum characters buffered for a single JSON-RPC line on stdout before failing the turn. */
export const ACP_STDOUT_LINE_MAX = 2 * 1024 * 1024;

const ACP_FINAL_TEXT_MAX = 2 * 1024 * 1024;
const ACP_EMIT_CHUNK_MAX = 100_000;
const ACP_TRACKED_TOOL_CALLS_MAX = 1024;
const STDERR_KEEP = 4000;
const DEFAULT_CANCEL_GRACE_MS = 200;
const DEFAULT_SHUTDOWN_GRACE_MS = 200;
const DEFAULT_KILL_GRACE_MS = 5000;
const GROUP_KILL_WAIT_MAX_MS = 2000;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_AUTH_REQUIRED = -32000;

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export interface AcpEnvVar {
  name: string;
  value: string;
}

export interface AcpMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: AcpEnvVar[];
}

export interface AcpMcpConfig {
  /** Runner MCP stdio command (`[runtime, script, "mcp"]` or `[binary, "mcp"]`). */
  command: string[];
  /** Per-turn bridge token passed via `MCP_TOKEN_ENV`. */
  token: string;
  /** Runner Unix socket path passed via `MCP_SOCKET_ENV`. */
  socketPath: string;
  /** MCP server identifier announced in `session/new` (defaults to `MCP_SERVER_NAME`). */
  serverName?: string;
  /**
   * Optional list of Vanr tool names exposed on the bridge for this turn.
   * When provided, `session/request_permission` only approves tools present in this set.
   */
  allowedTools?: readonly string[];
}

export type AcpPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export type TrackedToolCall = {
  kind?: string;
  name?: string;
  title?: string;
  _meta?: Record<string, unknown>;
  confirmedTool?: string;
  conflict?: boolean;
};

export interface AcpTurnInput {
  /** ACP executable path or name. */
  cmd: string;
  /** Arguments passed to the ACP executable (e.g. `["acp", "--stdio"]`). */
  argv: string[];
  /** Isolated working directory for the turn and `session/new.cwd`. */
  cwd: string;
  /** Optional system instructions prepended deterministically to the prompt. */
  system?: string;
  /** Turn prompt sent in `session/prompt`. */
  prompt: string;
  /** Optional model identifier applied via `session/set_config_option` or `session/set_model`. */
  model?: string;
  /** Optional runner-controlled environment variables (e.g. isolated CLI state folder). */
  env?: Record<string, string>;
  /** Optional preset-scoped environment variable names stripped from the ACP child process. */
  blockedEnv?: readonly string[];
  /** MCP bridge configuration injected into `session/new.mcpServers`. */
  mcp: AcpMcpConfig;
  /** Sandbox filesystem and network policy; always wrapped with `requireSandbox: true`. */
  box: Omit<Parameters<typeof sandboxed>[1], "command" | "requireSandbox" | "signal">;
  /** Runner sandbox instance (`state: "off"` or `"unavailable"` fails with `sandbox_not_ready`). */
  sandbox: CommandSandbox;
  /** Runner sandbox policy context. */
  policy: PolicyContext;
  /** Maximum duration of the turn in milliseconds. */
  timeoutMs: number;
  /** Streaming text sink and abort signal. */
  io: {
    signal: AbortSignal;
    emit: (event: HarnessEvent) => void;
  };
  /** Client version reported in `initialize.clientInfo.version` (defaults to `RUNNER_VERSION`). */
  clientVersion?: string;
  /** Grace window in milliseconds after `session/cancel` before `SIGTERM` (defaults to 200). */
  cancelGraceMs?: number;
  /** Grace window in milliseconds between `SIGTERM` and `SIGKILL` (defaults to 5000). */
  killGraceMs?: number;
  /** Optional override for `sandboxed` used by tests; production callers omit this. */
  wrapSandbox?: typeof sandboxed;
}

const rpcErrorSchema = z.object({
  code: maybe.number,
  message: maybe.text,
  data: z.unknown().optional(),
});

const rpcMessageSchema = z.looseObject({ jsonrpc: z.literal("2.0") });

const contentBlockSchema = z.object({
  type: maybe.string,
  text: maybe.text,
});

const sessionUpdateParamsSchema = z.object({
  sessionId: maybe.string,
  update: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

const permissionOptionSchema = z.object({
  optionId: z.string().min(1),
  kind: maybe.string,
  name: maybe.string,
});

const requestPermissionParamsSchema = z.object({
  sessionId: maybe.string,
  toolCall: z.record(z.string(), z.unknown()).optional().catch(undefined),
  options: z.array(permissionOptionSchema).optional().catch(undefined),
});

const configOptionSchema = z.object({
  id: z.string().min(1),
  category: maybe.string,
  currentValue: maybe.string,
});

const sessionNewResultSchema = z.object({
  sessionId: z.string().min(1),
  models: z
    .object({
      currentModelId: maybe.string,
    })
    .optional()
    .catch(undefined),
  configOptions: z.array(configOptionSchema).optional().catch(undefined),
});

const setConfigResultSchema = z.object({
  configOptions: z.array(configOptionSchema).optional().catch(undefined),
});

const promptResultSchema = z.object({
  stopReason: z.enum(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]),
  model: maybe.string,
  usage: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function firstInt(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const n = nonNegInt(obj[key]);
    if (n !== null) return n;
  }
  return null;
}

/** Extracts normalized token usage from an ACP result or update payload, or `null` when absent. */
export function extractAcpUsage(raw: unknown): HarnessTurnResult["usage"] | null {
  if (!isPlainObject(raw)) return null;
  const inputTokens = firstInt(raw, ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
  const outputTokens = firstInt(raw, [
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  ]);
  const cachedTokens = firstInt(raw, [
    "cachedTokens",
    "cachedReadTokens",
    "cached_tokens",
    "cached_input_tokens",
    "cache_read_input_tokens",
  ]);
  if (inputTokens === null && outputTokens === null && cachedTokens === null) return null;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cachedTokens: cachedTokens ?? 0,
  };
}

function extractTextContent(content: unknown): string {
  if (Array.isArray(content)) {
    let out = "";
    for (const item of content) {
      const parsed = contentBlockSchema.safeParse(item);
      if (parsed.success && parsed.data.type === "text" && parsed.data.text) {
        out += parsed.data.text;
      }
    }
    return out;
  }
  const parsed = contentBlockSchema.safeParse(content);
  return parsed.success && parsed.data.type === "text" ? parsed.data.text : "";
}

/** Builds the stdio MCP server descriptor required by ACP `session/new.mcpServers`. */
export function buildAcpMcpServerEntry(mcp: AcpMcpConfig): AcpMcpServerStdio {
  const serverName = mcp.serverName ?? MCP_SERVER_NAME;
  if (!SERVER_NAME_RE.test(serverName)) {
    throw new RunnerError("bad_request", `Invalid MCP server name: ${serverName}`);
  }
  const [command, ...args] = mcp.command;
  if (!command) {
    throw new RunnerError("internal", "Missing MCP server command");
  }
  if (!mcp.token || !mcp.socketPath) {
    throw new RunnerError("internal", "Missing MCP bridge configuration");
  }
  return {
    name: serverName,
    command,
    args,
    env: [
      { name: MCP_TOKEN_ENV, value: mcp.token },
      { name: MCP_SOCKET_ENV, value: mcp.socketPath },
    ],
  };
}

/** Deterministically combines optional system instructions with the user prompt. */
export function buildAcpPromptText(system: string | undefined, prompt: string): string {
  const sys = system ?? "";
  if (!sys.trim()) return prompt;
  if (!prompt) return sys;
  return `${sys}\n\n${prompt}`;
}

function extractServerTool(
  rawIdentifier: string,
  serverName: string,
  allowUnderscorePrefix: boolean,
): string | null {
  const trimmed = rawIdentifier.trim();
  if (!trimmed || trimmed.includes("..")) return null;
  const prefixes = [
    `mcp__${serverName}__`,
    `mcp_${serverName}_`,
    `${serverName}/`,
    `${serverName}:`,
    `${serverName}.`,
    ...(allowUnderscorePrefix ? [`${serverName}_`] : []),
  ];
  for (const prefix of prefixes) {
    if (!trimmed.startsWith(prefix)) continue;
    const tool = trimmed.slice(prefix.length);
    if (TOOL_NAME_RE.test(tool)) return tool;
  }
  return null;
}

function toolPermitted(tool: string, allowedTools?: ReadonlySet<string>): boolean {
  if (!TOOL_NAME_RE.test(tool) || tool.includes("..")) return false;
  return allowedTools ? allowedTools.has(tool) : true;
}

function normalizeMetaTool(
  rawTool: string,
  serverName: string,
  allowUnderscorePrefix: boolean,
): string | null {
  const extracted = extractServerTool(rawTool, serverName, allowUnderscorePrefix);
  if (extracted !== null) return extracted;
  const trimmed = rawTool.trim();
  if (/^mcp__|^mcp_/i.test(trimmed)) return null;
  return trimmed;
}

/**
 * Strictly checks whether an ACP `session/request_permission` tool call belongs to Vanr's MCP server.
 * Fail-closed: rejects native tool kinds (`execute`, `edit`, `read`, etc.), unknown tools, mismatched
 * servers, and model-controlled `rawInput` values.
 */
export function isAllowedAcpToolCall(
  toolCall: unknown,
  opts: { serverName?: string; allowedTools?: ReadonlySet<string> } = {},
): boolean {
  return resolveAllowedAcpTool(toolCall, opts).tool !== null;
}

function inspectAcpMeta(meta: Record<string, unknown>, srv: string, under: boolean) {
  const mcp = isPlainObject(meta.mcp) ? meta.mcp : null;
  const claude = isPlainObject(meta.claudeCode) ? meta.claudeCode : null;
  let bad = (meta.mcp != null && !mcp) || (meta.claudeCode != null && !claude);
  let hasServer = false;
  const srvs = [meta.mcpServer, meta.serverName, meta.mcp_server, meta.server, mcp?.server, mcp?.serverName];
  for (const v of srvs) {
    if (v == null) continue;
    if (nonEmptyString(v) === srv) hasServer = true;
    else bad = true;
  }
  const tools = new Set<string>();
  const add = (raw: unknown, fn: typeof normalizeMetaTool) => {
    if (raw == null) return false;
    const s = nonEmptyString(raw);
    const res = s ? fn(s, srv, under) : null;
    if (res) tools.add(res);
    else bad = true;
    return res !== null;
  };
  for (const v of [meta.toolName, meta.tool, meta.name, mcp?.tool, mcp?.toolName]) add(v, normalizeMetaTool);
  const hasClaude = add(claude?.toolName, extractServerTool);
  const tool = tools.size === 1 ? ([...tools][0] ?? null) : null;
  return { bad: bad || tools.size > 1, hasServer, hasClaude, tool };
}

function resolveAllowedAcpTool(
  toolCall: unknown,
  opts: { serverName?: string; allowedTools?: ReadonlySet<string> } = {},
): { tool: string | null; bad?: boolean } {
  if (!isPlainObject(toolCall)) return { tool: null };
  const serverName = opts.serverName ?? MCP_SERVER_NAME;
  if (!SERVER_NAME_RE.test(serverName)) return { tool: null, bad: true };
  const allowedTools = opts.allowedTools;
  if (allowedTools && allowedTools.size === 0) return { tool: null };
  const allowUnderscorePrefix = allowedTools !== undefined;

  if (toolCall.kind != null && toolCall.kind !== "other") return { tool: null, bad: true };
  const titleStr = nonEmptyString(toolCall.title);
  const titleExt = titleStr ? extractServerTool(titleStr, serverName, allowUnderscorePrefix) : null;
  const ok = (tool: string | null) =>
    tool === null || !toolPermitted(tool, allowedTools) || (titleExt && titleExt !== tool)
      ? { tool: null, bad: true }
      : { tool };
  if (
    titleStr &&
    ((titleExt && !toolPermitted(titleExt, allowedTools)) || (!titleExt && /^mcp__|^mcp_/i.test(titleStr)))
  ) {
    return ok(null);
  }

  const meta = isPlainObject(toolCall._meta) ? toolCall._meta : null;
  let metaTool: string | null = null;
  if (meta) {
    const m = inspectAcpMeta(meta, serverName, allowUnderscorePrefix);
    if (m.bad) return ok(null);
    const explicit = nonEmptyString(toolCall.name);
    if (m.hasServer) {
      if (m.tool !== null) {
        if (explicit && normalizeMetaTool(explicit, serverName, allowUnderscorePrefix) !== m.tool)
          return ok(null);
        return ok(m.tool);
      }
      if (explicit) return ok(normalizeMetaTool(explicit, serverName, allowUnderscorePrefix));
      if (!titleStr) return { tool: null };
      const normalized = normalizeMetaTool(titleStr, serverName, allowUnderscorePrefix);
      return normalized && toolPermitted(normalized, allowedTools) ? { tool: normalized } : { tool: null };
    }
    if (m.hasClaude) {
      if (explicit && extractServerTool(explicit, serverName, allowUnderscorePrefix) !== m.tool)
        return ok(null);
      return ok(m.tool);
    }
    metaTool = m.tool;
  }

  const explicitName = nonEmptyString(toolCall.name);
  if (explicitName !== null) {
    const ext = extractServerTool(explicitName, serverName, allowUnderscorePrefix);
    return metaTool && ext !== metaTool ? ok(null) : ok(ext);
  }
  return titleExt !== null ? (metaTool && titleExt !== metaTool ? ok(null) : ok(titleExt)) : { tool: null };
}

function mergeTrackedToolCall(
  prev: TrackedToolCall | undefined,
  raw: unknown,
  opts: { serverName?: string; allowedTools?: ReadonlySet<string> } = {},
): TrackedToolCall | null {
  if (!isPlainObject(raw)) return null;
  let conflict = prev?.conflict ?? false;
  if (raw.kind != null && raw.kind !== "other") conflict = true;
  const kind = raw.kind === "other" ? "other" : prev?.kind;
  let meta = prev?._meta;
  if (raw._meta != null) {
    if (!isPlainObject(raw._meta)) conflict = true;
    else {
      const srv = opts.serverName ?? MCP_SERVER_NAME;
      const inc = inspectAcpMeta(raw._meta, srv, opts.allowedTools !== undefined);
      const badTool =
        inc.tool !== null &&
        (!toolPermitted(inc.tool, opts.allowedTools) ||
          (prev?.confirmedTool && inc.tool !== prev.confirmedTool));
      if (inc.bad || badTool) conflict = true;
      const pMcp = meta && isPlainObject(meta.mcp) ? meta.mcp : null;
      const nMcp = isPlainObject(raw._meta.mcp) ? raw._meta.mcp : null;
      meta = { ...meta, ...raw._meta, ...(pMcp && nMcp ? { mcp: { ...pMcp, ...nMcp } } : {}) };
    }
  }
  let name = prev?.name;
  if (raw.name != null) {
    const explicit = nonEmptyString(raw.name);
    if (!explicit || (prev?.name && prev.name !== explicit)) conflict = true;
    else name = explicit;
  }
  let title = prev?.title;
  if (raw.title != null) {
    if (typeof raw.title !== "string") conflict = true;
    else if (raw.title.trim()) {
      const next = raw.title.trim();
      const check = resolveAllowedAcpTool({ kind, name, title: next, _meta: meta }, opts);
      if (check.bad || (prev?.confirmedTool && check.tool && check.tool !== prev.confirmedTool))
        conflict = true;
      else if (!prev?.confirmedTool || check.tool === prev.confirmedTool) title = next;
    }
  }
  const merged = { kind, name, title, _meta: meta };
  const res = conflict ? { tool: null, bad: true } : resolveAllowedAcpTool(merged, opts);
  if (res.bad || (prev?.confirmedTool && res.tool !== prev.confirmedTool)) conflict = true;
  const confirmedTool = conflict ? undefined : (res.tool ?? undefined);
  return { kind, name, title, _meta: meta, confirmedTool, conflict };
}

/** Chooses the fail-closed ACP `session/request_permission` response payload. */
export function selectPermissionOutcome(
  params: unknown,
  opts: {
    sessionId: string | null;
    serverName?: string;
    allowedTools?: ReadonlySet<string>;
    trackedToolCalls?: ReadonlyMap<string, TrackedToolCall>;
  },
): { outcome: AcpPermissionOutcome } {
  const parsed = requestPermissionParamsSchema.safeParse(params);
  if (!parsed.success) return { outcome: { outcome: "cancelled" } };
  const { sessionId, toolCall, options = [] } = parsed.data;
  const sessionMatches = opts.sessionId !== null && sessionId === opts.sessionId;
  const toolCallId = toolCall ? nonEmptyString(toolCall.toolCallId) : null;
  const tracked = sessionMatches && toolCallId ? opts.trackedToolCalls?.get(toolCallId) : undefined;
  const merged = sessionMatches ? mergeTrackedToolCall(tracked, toolCall, opts) : null;
  const allowed = merged !== null && !merged.conflict && merged.confirmedTool !== undefined;

  if (allowed) {
    const allowOpt = options.find((o) => o.kind === "allow_once");
    return allowOpt
      ? { outcome: { outcome: "selected", optionId: allowOpt.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  const rejectOpt =
    options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
  return rejectOpt
    ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/** Classifies an ACP error string into `plan_limit`, `not_logged_in`, or `harness_failed`. */
export function classifyAcpError(message: string, authFailed = false): RunnerError {
  const text = message.trim().slice(-2000) || "The ACP harness stopped without an answer";
  if (/quota|too many requests|\b429\b/i.test(text)) {
    return new RunnerError("plan_limit", text);
  }
  return classifyHarnessError(text, authFailed);
}

function rpcErrorDetail(err: AcpRpcError): string {
  const parts: string[] = [];
  if (err.message.trim()) parts.push(err.message.trim());
  if (typeof err.data === "string" && err.data.trim()) {
    parts.push(err.data.trim());
  } else if (isPlainObject(err.data)) {
    const detail =
      nonEmptyString(err.data.details) ?? nonEmptyString(err.data.message) ?? nonEmptyString(err.data.error);
    if (detail) parts.push(detail);
  }
  return parts.join(": ") || `ACP error ${err.code}`;
}

function classifyRpcError(err: AcpRpcError): RunnerError {
  const text = rpcErrorDetail(err);
  const authFailed =
    err.code === RPC_AUTH_REQUIRED &&
    (!err.message.trim() || /auth|login|sign.?in|credential|token/i.test(text));
  return classifyAcpError(text, authFailed);
}

function acpEnv(
  cwd: string,
  internal?: Record<string, string>,
  extraBlocked?: readonly string[],
): Record<string, string> {
  const tmp = join(cwd, ".tmp");
  ensureDir(tmp);
  const env = cliEnv({ blocked: extraBlocked, internal: { TMPDIR: tmp, ...internal } });
  for (const key of SESSION_ENV) delete env[key];
  if (!internal || !(MCP_TOKEN_ENV in internal)) delete env[MCP_TOKEN_ENV];
  if (!internal || !(MCP_SOCKET_ENV in internal)) delete env[MCP_SOCKET_ENV];
  return env;
}

/**
 * Executes a single turn against an ACP stdio binary inside the mandatory OS sandbox.
 * Connects the agent exclusively to Vanr's `McpBridge` and rejects all non-MCP tool requests.
 */
export async function runAcpTurn(input: AcpTurnInput): Promise<HarnessTurnResult> {
  if (input.io.signal.aborted) throw new RunnerError("canceled", "Canceled");
  if (process.platform === "win32") {
    throw new RunnerError("sandbox_not_ready", WINDOWS_SANDBOX_REASON);
  }

  const mcpServer = buildAcpMcpServerEntry(input.mcp);
  const allowedTools =
    input.mcp.allowedTools !== undefined
      ? new Set(input.mcp.allowedTools.map((name) => exposedName(name)))
      : undefined;

  const wrap = input.wrapSandbox ?? sandboxed;
  const wrapped = await wrap(
    { sandbox: input.sandbox, policy: input.policy },
    {
      ...input.box,
      command: shellLine(input.cmd, input.argv),
      signal: input.io.signal,
      requireSandbox: true,
    },
  );
  if (!wrapped) {
    throw new RunnerError("sandbox_not_ready", "Live OS sandbox is required for ACP harnesses");
  }

  if (input.io.signal.aborted) {
    wrapped.release();
    throw new RunnerError("canceled", "Canceled");
  }

  const cancelGraceMs = Math.max(0, input.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS);
  const killGraceMs = Math.max(50, input.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  const timeoutMs = Math.max(1, input.timeoutMs);

  let child: ChildProcess;
  try {
    const env = acpEnv(input.cwd, input.env, input.blockedEnv);
    child = spawn("/bin/sh", ["-c", wrapped.command], {
      cwd: input.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
  } catch (err) {
    wrapped.release();
    throw new RunnerError(
      "harness_failed",
      `ACP harness could not start: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const pgid = child.pid ?? null;
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  const toolCalls = new Map<string, TrackedToolCall>();
  let activeSessionId: string | null = null;
  let terminalError: RunnerError | null = null;
  let stderr = "";
  let stdoutBuf = "";
  let finalText = "";
  let usage: HarnessTurnResult["usage"] = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  let reportedModel: string | null = null;
  let exited = false;
  let stopping = false;
  let termSentAt: number | null = null;
  let sigkillSent = false;
  let cancelTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
  let turnTimer: ReturnType<typeof setTimeout> | null = null;

  let resolveClosed = () => {};
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });

  const groupAlive = (): boolean => {
    if (pgid === null) return false;
    return processTreeAlive(pgid);
  };

  const markExited = () => {
    if (exited) return;
    exited = true;
    if (cancelTimer) clearTimeout(cancelTimer);
    if (killTimer) clearTimeout(killTimer);
    if (shutdownTimer) clearTimeout(shutdownTimer);
    cancelTimer = null;
    killTimer = null;
    shutdownTimer = null;
    resolveClosed();
  };

  const killGroup = (signal: NodeJS.Signals): ProcessTreeKillResult => {
    if (exited && !pgid) return { delivered: false, terminal: false };
    const result = pgid ? killProcessTreeResult(pgid, signal) : { delivered: false, terminal: false };
    if (!result.delivered) {
      try {
        child.kill(signal);
        return { delivered: true, terminal: process.platform === "win32" || signal === "SIGKILL" };
      } catch {
        // already exited
        return { delivered: false, terminal: false };
      }
    }
    return result;
  };

  const writeJson = (payload: unknown): boolean => {
    if (exited || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const rejectAllPending = (err: Error) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  const forceStop = (err?: RunnerError) => {
    if (err && !terminalError) terminalError = err;
    if (cancelTimer) {
      clearTimeout(cancelTimer);
      cancelTimer = null;
    }
    if (!stopping) {
      stopping = true;
      try {
        child.stdin?.end();
      } catch {
        // ignore closed stdin
      }
      termSentAt = Date.now();
      const result = killGroup("SIGTERM");
      if (!result.terminal && process.platform !== "win32") {
        killTimer = setTimeout(() => {
          killTimer = null;
          sigkillSent = true;
          killGroup("SIGKILL");
        }, killGraceMs);
        killTimer.unref();
      }
    }
    if (terminalError) rejectAllPending(terminalError);
  };

  const cancelAndStop = (err: RunnerError) => {
    if (!terminalError) terminalError = err;
    if (turnTimer) {
      clearTimeout(turnTimer);
      turnTimer = null;
    }
    if (exited) {
      rejectAllPending(terminalError);
      return;
    }
    if (
      activeSessionId &&
      !stopping &&
      writeJson({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: activeSessionId },
      })
    ) {
      if (!cancelTimer) {
        cancelTimer = setTimeout(() => {
          cancelTimer = null;
          forceStop();
        }, cancelGraceMs);
        cancelTimer.unref();
      }
      return;
    }
    forceStop();
  };

  const emitText = (text: string) => {
    if (!text) return;
    if (finalText.length < ACP_FINAL_TEXT_MAX) {
      finalText += text.slice(0, ACP_FINAL_TEXT_MAX - finalText.length);
    }
    for (let offset = 0; offset < text.length; offset += ACP_EMIT_CHUNK_MAX) {
      input.io.emit({ kind: "text", text: text.slice(offset, offset + ACP_EMIT_CHUNK_MAX) });
    }
  };

  const recordToolCall = (raw: unknown) => {
    const id = isPlainObject(raw) ? nonEmptyString(raw.toolCallId) : null;
    if (!id) return;
    const prev = toolCalls.get(id);
    const merged = mergeTrackedToolCall(prev, raw, { serverName: mcpServer.name, allowedTools });
    if (!merged) return;
    if (!prev && toolCalls.size >= ACP_TRACKED_TOOL_CALLS_MAX) {
      const oldest = toolCalls.keys().next().value;
      if (oldest !== undefined) toolCalls.delete(oldest);
    }
    toolCalls.set(id, merged);
  };

  const handleNotification = (method: string, params: unknown) => {
    if (terminalError || method !== "session/update") return;
    const parsed = sessionUpdateParamsSchema.safeParse(params);
    if (!parsed.success || !parsed.data.update) return;
    if (activeSessionId === null || parsed.data.sessionId !== activeSessionId) return;
    const update = parsed.data.update;
    const kind = nonEmptyString(update.sessionUpdate);
    if (kind === "tool_call" || kind === "tool_call_update") recordToolCall(update);
    if (kind === "agent_message_chunk") {
      emitText(extractTextContent(update.content));
    }
    if (kind === "agent_thought_chunk") return;
    const reported = extractAcpUsage(update.usage ?? (kind === "usage_update" ? update : null));
    if (reported) usage = reported;
  };

  const handleServerRequest = (id: string | number, method: string, params: unknown) => {
    if (method === "session/request_permission") {
      const result = terminalError
        ? { outcome: { outcome: "cancelled" } }
        : selectPermissionOutcome(params, {
            sessionId: activeSessionId,
            serverName: mcpServer.name,
            allowedTools,
            trackedToolCalls: toolCalls,
          });
      const p = !terminalError && activeSessionId && isPlainObject(params) ? params : null;
      if (p?.sessionId === activeSessionId) recordToolCall(p.toolCall);
      writeJson({ jsonrpc: "2.0", id, result });
      return;
    }
    writeJson({
      jsonrpc: "2.0",
      id,
      error: { code: RPC_METHOD_NOT_FOUND, message: "Method not found" },
    });
  };

  const handleLine = (line: string) => {
    const msg = parseLine(rpcMessageSchema, line);
    if (!msg) return;
    if (typeof msg.method === "string") {
      if (typeof msg.id === "string" || typeof msg.id === "number") {
        handleServerRequest(msg.id, msg.method, msg.params);
      } else if (msg.id === undefined) handleNotification(msg.method, msg.params);
      return;
    }
    if (typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      const hasResult = "result" in msg && msg.result !== undefined;
      const hasError = "error" in msg && msg.error !== undefined;
      if (hasResult === hasError) {
        entry.reject(new RunnerError("harness_failed", "ACP returned an invalid JSON-RPC response"));
      } else if (hasError) {
        const err = rpcErrorSchema.safeParse(msg.error);
        entry.reject(
          err.success
            ? new AcpRpcError(err.data.code, err.data.message, err.data.data)
            : new RunnerError("harness_failed", "ACP returned an invalid JSON-RPC error response"),
        );
      } else entry.resolve(msg.result);
    }
  };

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (terminalError) return Promise.reject(terminalError);
    if (exited) return Promise.reject(classifyAcpError(stderr || "The ACP process closed unexpectedly"));
    const id = ++nextId;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      if (!writeJson({ jsonrpc: "2.0", id, method, params })) {
        pending.delete(id);
        reject(terminalError ?? classifyAcpError(stderr || "Failed to write to ACP stdin"));
      }
    });
  };

  const onAbort = () => cancelAndStop(new RunnerError("canceled", "Canceled"));
  input.io.signal.addEventListener("abort", onAbort, { once: true });

  turnTimer = setTimeout(() => {
    turnTimer = null;
    cancelAndStop(new RunnerError("timeout", "The ACP harness took too long"));
  }, timeoutMs);
  turnTimer.unref();

  child.stdin?.on("error", () => {});

  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    if (terminalError && stopping) return;
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.length > ACP_STDOUT_LINE_MAX) {
        stdoutBuf = "";
        forceStop(new RunnerError("harness_failed", "ACP stdout line exceeded maximum size"));
        return;
      }
      if (line) handleLine(line);
      if (terminalError && stopping) return;
      nl = stdoutBuf.indexOf("\n");
    }
    if (stdoutBuf.length > ACP_STDOUT_LINE_MAX) {
      stdoutBuf = "";
      forceStop(new RunnerError("harness_failed", "ACP stdout line exceeded maximum size"));
    }
  });

  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_KEEP);
  });

  child.on("error", (err) => {
    if (!terminalError) {
      terminalError = new RunnerError("harness_failed", `ACP harness could not start: ${err.message}`);
    }
    rejectAllPending(terminalError);
    if (!child.pid) markExited();
  });

  child.on("close", (code, signal) => {
    if (!(terminalError && stopping) && stdoutBuf.trim()) {
      if (stdoutBuf.length <= ACP_STDOUT_LINE_MAX) handleLine(stdoutBuf.trim());
      stdoutBuf = "";
    }
    markExited();
    const closeErr =
      terminalError ??
      classifyAcpError(
        stderr.trim() ||
          (code !== null
            ? `The ACP process exited with ${code}`
            : signal
              ? `The ACP process exited with signal ${signal}`
              : "The ACP process closed unexpectedly"),
      );
    rejectAllPending(closeErr);
  });

  const waitForGroupExit = async () => {
    if (killTimer) clearTimeout(killTimer);
    killTimer = null;
    if (!groupAlive()) return;
    if (termSentAt === null) {
      termSentAt = Date.now();
      killGroup("SIGTERM");
    }
    let deadline = sigkillSent ? Date.now() + GROUP_KILL_WAIT_MAX_MS : 0;
    while (groupAlive()) {
      if (!sigkillSent && Date.now() >= termSentAt + killGraceMs) {
        sigkillSent = true;
        deadline = Date.now() + GROUP_KILL_WAIT_MAX_MS;
      }
      if (sigkillSent) {
        if (Date.now() >= deadline) break;
        killGroup("SIGKILL");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  };

  const shutdownChild = async () => {
    if (turnTimer) {
      clearTimeout(turnTimer);
      turnTimer = null;
    }
    input.io.signal.removeEventListener("abort", onAbort);
    if (!exited) {
      if (cancelTimer) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
      if (terminalError) {
        forceStop();
      } else {
        try {
          child.stdin?.end();
        } catch {
          // ignore closed stdin
        }
        shutdownTimer = setTimeout(() => {
          shutdownTimer = null;
          forceStop();
        }, DEFAULT_SHUTDOWN_GRACE_MS);
        shutdownTimer.unref();
      }
      await closed;
    }
    await waitForGroupExit();
    wrapped.release();
  };

  try {
    const rawInit = await request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: ACP_CLIENT_NAME, version: input.clientVersion ?? RUNNER_VERSION },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    if (terminalError) throw terminalError;
    if (!isPlainObject(rawInit) || rawInit.protocolVersion !== ACP_PROTOCOL_VERSION) {
      const got = isPlainObject(rawInit) ? String(rawInit.protocolVersion) : "missing";
      const err = new RunnerError("harness_failed", `Unsupported ACP protocolVersion: ${got}`);
      forceStop(err);
      throw err;
    }

    const rawSession = await request("session/new", {
      cwd: input.cwd,
      mcpServers: [mcpServer],
    });
    const sessionParsed = sessionNewResultSchema.safeParse(rawSession);
    if (!sessionParsed.success) {
      throw new RunnerError("harness_failed", "ACP session/new did not return a valid sessionId");
    }
    const session = sessionParsed.data;
    activeSessionId = session.sessionId;
    if (session.models?.currentModelId) {
      reportedModel = session.models.currentModelId.slice(0, 100);
    } else {
      const modelOpt = session.configOptions?.find((opt) => opt.category === "model" || opt.id === "model");
      if (modelOpt?.currentValue) reportedModel = modelOpt.currentValue.slice(0, 100);
    }
    if (terminalError) throw terminalError;

    if (input.model) {
      const modelOpt = session.configOptions?.find((opt) => opt.category === "model" || opt.id === "model");
      let modelApplied = false;
      if (modelOpt) {
        if (modelOpt.currentValue === input.model) {
          reportedModel = input.model.slice(0, 100);
          modelApplied = true;
        } else {
          try {
            const rawUpdated = await request("session/set_config_option", {
              sessionId: activeSessionId,
              configId: modelOpt.id,
              value: input.model,
            });
            const updatedParsed = setConfigResultSchema.safeParse(rawUpdated);
            const nextVal = updatedParsed.success
              ? updatedParsed.data.configOptions?.find((opt) => opt.id === modelOpt.id)?.currentValue
              : undefined;
            reportedModel = (nextVal ?? input.model).slice(0, 100);
            modelApplied = true;
          } catch (err) {
            if (!(err instanceof AcpRpcError && err.code === RPC_METHOD_NOT_FOUND)) throw err;
          }
        }
      }
      if (!modelApplied && session.models?.currentModelId !== input.model) {
        try {
          await request("session/set_model", { sessionId: activeSessionId, modelId: input.model });
          reportedModel = input.model.slice(0, 100);
        } catch (err) {
          if (!(err instanceof AcpRpcError && err.code === RPC_METHOD_NOT_FOUND)) throw err;
        }
      }
      if (terminalError) throw terminalError;
    }

    const rawPrompt = await request("session/prompt", {
      sessionId: activeSessionId,
      prompt: [{ type: "text", text: buildAcpPromptText(input.system, input.prompt) }],
    });
    if (terminalError) throw terminalError;

    const promptParsed = promptResultSchema.safeParse(rawPrompt);
    if (promptParsed.success) {
      if (promptParsed.data.stopReason === "cancelled") {
        throw new RunnerError("canceled", "Canceled");
      }
      if (promptParsed.data.model) reportedModel = promptParsed.data.model.slice(0, 100);
      const resultUsage = extractAcpUsage(promptParsed.data.usage ?? promptParsed.data._meta?.usage);
      if (resultUsage) usage = resultUsage;
    } else {
      throw new RunnerError("harness_failed", "ACP session/prompt did not return a valid stopReason");
    }

    return { text: finalText, usage, model: reportedModel };
  } catch (err) {
    if (terminalError) throw terminalError;
    if (err instanceof RunnerError) throw err;
    if (err instanceof AcpRpcError) throw classifyRpcError(err);
    throw classifyAcpError(err instanceof Error ? err.message : String(err));
  } finally {
    await shutdownChild();
  }
}
