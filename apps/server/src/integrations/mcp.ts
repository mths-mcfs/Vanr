// Remote MCP client ("streamable" HTTP transport): JSON-RPC over POST and the reply in JSON or SSE. Only what the
// product uses: listing and calling tools, and long tasks.
//
// Two modes. 2026-07-28 (no session): `server/discover` first and, on every request, the client's version and
// capabilities in `_meta`; the result says what it is in `resultType` (`complete`, `input_required` with questions
// and a `requestState`, or `task` with the Tasks extension's handle). The older one (2025-06-18): `initialize` and
// the session in the Mcp-Session-Id header. A server that doesn't know `server/discover` (400, 404 or 405 without a
// modern error, or an unknown method) gets the older mode.

import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import { HttpError } from "../http";
import { guardedFetch, type NetPolicy } from "./net";

export const MCP_PROTOCOL = "2025-06-18";
export const MCP_MODERN = "2026-07-28";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
const CLIENT_INFO = { name: `${PRODUCT.slug}-server`, version: "1.0.0" };
/** What this client fulfils: form questions (they become a card) and long tasks. */
const CLIENT_CAPABILITIES = { elicitation: { form: {} }, extensions: { [TASKS_EXTENSION]: {} } };
const META = {
  "io.modelcontextprotocol/protocolVersion": MCP_MODERN,
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
  "io.modelcontextprotocol/clientCapabilities": CLIENT_CAPABILITIES,
};
/** Without `ttlMs` in the discover, the mode found holds for 10 minutes for the same address. */
const MODE_TTL_MS = 10 * 60_000;
const MODE_CACHE_MAX = 500;
export type McpMode = "modern" | "legacy";
const modeCache = new Map<string, { mode: McpMode; until: number }>();

/**
 * The server asked for authorization (401). `resourceMetadata` and `scope` come from WWW-Authenticate, when
 * present; the challenge's `scope` is the initial scope to request.
 */
export class McpAuthRequired extends Error {
  constructor(
    readonly resourceMetadata: string | null,
    readonly scope: string | null = null,
  ) {
    super("MCP server requires authorization");
  }
}

/**
 * The token is valid but lacks the operation's scope (403 with `error="insufficient_scope"`, RFC 6750
 * §3.1). `scope` is what the server says it needs; the step-up requests the union with what was there before.
 */
export class McpInsufficientScope extends Error {
  constructor(
    readonly scope: string | null,
    readonly resourceMetadata: string | null,
  ) {
    super("MCP server needs more permission for this operation");
  }
}

export class McpError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

/** The server didn't answer within the request's time: it may still be working, or have acted. */
export class McpTimeout extends McpError {}

const toolSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: z
    .object({ title: z.string().optional(), readOnlyHint: z.boolean().optional() })
    .passthrough()
    .optional(),
});
export type McpTool = z.infer<typeof toolSchema>;

const listSchema = z.object({ tools: z.array(toolSchema), nextCursor: z.string().optional() });
const callSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).default([]),
  isError: z.boolean().optional(),
});
export interface McpCallResult {
  kind: "complete";
  text: string;
  isError: boolean;
}

/** A request from the server to the client inside `inputRequests` (MRTR). Only the form is fulfilled. */
const inputRequestSchema = z.object({ method: z.string(), params: z.unknown().optional() });
const inputRequestsSchema = z.record(z.string().max(200), inputRequestSchema);
export type McpInputRequests = z.infer<typeof inputRequestsSchema>;
/** The answer to each request, under the same key (`ElicitResult`: accept with content, decline or cancel). */
export type McpInputResponses = Record<
  string,
  { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" }
>;

const TASK_STATUSES = ["working", "input_required", "completed", "cancelled", "failed"] as const;
export type McpTaskStatus = (typeof TASK_STATUSES)[number];
const taskSchema = z.object({
  taskId: z.string().min(1).max(500),
  status: z.enum(TASK_STATUSES),
  statusMessage: z.string().optional(),
  createdAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
  ttlMs: z.number().int().nonnegative().nullable().optional(),
  pollIntervalMs: z.number().int().nonnegative().optional(),
  inputRequests: inputRequestsSchema.optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
/** A task's state (the Tasks extension), with the final result already read when it ended. */
export interface McpTask {
  taskId: string;
  status: McpTaskStatus;
  statusMessage: string | null;
  ttlMs: number | null;
  pollIntervalMs: number | null;
  inputRequests: McpInputRequests | null;
  result: McpCallResult | null;
  error: string | null;
}

/** What a `tools/call` returns: the result, questions for the person, or a long task. */
export type McpCallOutcome =
  | McpCallResult
  | { kind: "input_required"; inputRequests: McpInputRequests; requestState: string | null }
  | { kind: "task"; task: McpTask };

/** A request repeated after the answers (MRTR): the `requestState` goes back exactly as it came. */
export interface McpRetry {
  inputResponses: McpInputResponses;
  requestState: string | null;
}

const rpcResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).nullable().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
});

const discoverSchema = z.object({
  supportedVersions: z.array(z.string()),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  ttlMs: z.number().int().nonnegative().optional(),
});

export interface McpClientOptions {
  url: string;
  fetch: typeof fetch;
  /**
   * Where the requests may go: every request and every redirect passes `guardedFetch` (the address checked
   * after resolving the name, the connection to that IP, https unless plain text is allowed).
   */
  policy: NetPolicy;
  /** E.g. Authorization: Bearer <key or token>. */
  headers?: Record<string, string>;
  /** Time a request may take, its body included (default 20 s). */
  timeoutMs?: number;
  /** Bytes a response body may hold (default `MCP_MAX_RESPONSE_BYTES`). */
  maxResponseBytes?: number;
  /** Forces a mode (tests); without it, the client probes `server/discover`. */
  mode?: McpMode;
}

/** Forgets the modes found (tests). */
export function resetMcpModes(): void {
  modeCache.clear();
}

const resultTypeOf = (raw: unknown): string =>
  raw && typeof raw === "object" && typeof (raw as { resultType?: unknown }).resultType === "string"
    ? (raw as { resultType: string }).resultType
    : "complete";

function toCallResult(raw: unknown): McpCallResult {
  const parsed = callSchema.safeParse(raw);
  if (!parsed.success) throw new McpError("MCP server sent an invalid tool result");
  const text = parsed.data.content
    .map((c) => (c.type === "text" && c.text ? c.text : `[${c.type}]`))
    .join("\n");
  return { kind: "complete", text, isError: parsed.data.isError === true };
}

function toTask(raw: unknown): McpTask {
  const parsed = taskSchema.safeParse(raw);
  if (!parsed.success) throw new McpError("MCP server sent an invalid task");
  const t = parsed.data;
  return {
    taskId: t.taskId,
    status: t.status,
    statusMessage: t.statusMessage ?? null,
    ttlMs: t.ttlMs ?? null,
    pollIntervalMs: t.pollIntervalMs ?? null,
    inputRequests: t.status === "input_required" ? (t.inputRequests ?? {}) : null,
    result: t.status === "completed" ? toCallResult(t.result ?? {}) : null,
    error: t.status === "failed" ? (t.error?.message ?? t.statusMessage ?? "failed") : null,
  };
}

/** A tool list or a tool result above 8 MiB is a server misbehaving: the client stops reading. */
export const MCP_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Reads `resource_metadata="…"` from WWW-Authenticate (RFC 9728). */
export function resourceMetadataFrom(header: string | null): string | null {
  return challengeParam(header, "resource_metadata");
}

/** One parameter of the `Bearer` (or `DPoP`) challenge of WWW-Authenticate, quoted or not. */
export function challengeParam(header: string | null, name: string): string | null {
  if (!header) return null;
  const re = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,]+))`, "i");
  const m = re.exec(header);
  if (!m) return null;
  return (m[1] ?? m[2] ?? "").replace(/\\(.)/g, "$1");
}

/** Joins the `data:` lines of each SSE event and returns the ones that are JSON. */
export function parseSse(text: string): unknown[] {
  const out: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // an event that is not JSON-RPC (ping, comment): ignore it
    }
  }
  return out;
}

/** The body field each method's `Mcp-Name` mirrors (2026-07-28 Streamable HTTP, with the Tasks binding). */
const NAME_SOURCE: Record<string, string> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
  "tasks/get": "taskId",
  "tasks/update": "taskId",
  "tasks/cancel": "taskId",
};

/**
 * A header value as is when it is plain visible ASCII; otherwise the spec's Base64 sentinel. A plain value shaped
 * like the sentinel goes encoded too: the server would decode it.
 */
export const headerValue = (v: string) =>
  /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v) && !(v.startsWith("=?base64?") && v.endsWith("?="))
    ? v
    : `=?base64?${Buffer.from(v).toString("base64")}?=`;

/** An argument as its header carries it: strings as they are, numbers in decimal, booleans as words. */
function headerPrimitive(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)))
    return String(v);
  return undefined;
}

const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The `Mcp-Param-<Name>` headers of a `tools/call` (2026-07-28): each argument whose property in the tool's input
 * schema says `"x-mcp-header": "<Name>"`, reached from the root by a chain of `properties`, goes in a header too.
 */
export function paramHeaders(inputSchema: unknown, args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (node: unknown, value: unknown, root: boolean) => {
    if (!node || typeof node !== "object") return;
    const schema = node as Record<string, unknown>;
    const name = schema["x-mcp-header"];
    const carried = headerPrimitive(value);
    if (!root && typeof name === "string" && HEADER_TOKEN.test(name) && carried !== undefined)
      out[`mcp-param-${name.toLowerCase()}`] = headerValue(carried);
    const properties = schema.properties;
    if (!properties || typeof properties !== "object" || !value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(properties))
      if (Object.hasOwn(value, key)) visit(child, (value as Record<string, unknown>)[key], false);
  };
  visit(inputSchema, args, true);
  return out;
}

/** The modern mode's routing headers: `Mcp-Method` on every request, `Mcp-Name` where the method names one. */
function routingHeaders(method: string, params: Record<string, unknown>): Record<string, string> {
  const field = Object.hasOwn(NAME_SOURCE, method) ? NAME_SOURCE[method] : undefined;
  const name = field ? params[field] : undefined;
  return { "mcp-method": method, ...(typeof name === "string" ? { "mcp-name": headerValue(name) } : {}) };
}

export class McpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private ready: Promise<McpMode> | null = null;
  private mode: McpMode | null = null;
  private readonly fetch: typeof fetch;

  constructor(private readonly opts: McpClientOptions) {
    const { allowPrivate, allowPlaintext, resolve } = opts.policy;
    this.fetch = guardedFetch(opts.fetch, allowPrivate, resolve, allowPlaintext);
  }

  /**
   * The body as text within the byte cap and the request's deadline; past either, the read stops (a server
   * that trickles or never ends the stream holds nothing).
   */
  private async text(res: Response, deadline: number): Promise<string> {
    const max = this.opts.maxResponseBytes ?? MCP_MAX_RESPONSE_BYTES;
    if (Number(res.headers.get("content-length") ?? 0) > max)
      throw new McpError("MCP server sent a response that is too large");
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), Math.max(0, deadline - Date.now()));
    });
    try {
      for (;;) {
        const next = await Promise.race([reader.read(), late]);
        if (next === "late") throw new McpTimeout("MCP server did not answer in time");
        if (next.done) break;
        size += next.value.byteLength;
        if (size > max) throw new McpError("MCP server sent a response that is too large");
        chunks.push(next.value);
      }
    } catch (err) {
      if (err instanceof McpError) throw err;
      // The request's own timeout can land while the body is read: a missed answer, as at `post`.
      if (err instanceof Error && err.name === "TimeoutError")
        throw new McpTimeout("MCP server did not answer in time");
      throw new McpError(
        `Could not read the MCP server's answer: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, size).toString("utf8");
  }

  private async post(
    body: unknown,
    version: string,
    routing: Record<string, string> = {},
  ): Promise<{ res: Response; deadline: number }> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      ...routing,
      ...this.opts.headers,
    };
    if (this.sessionId && version === MCP_PROTOCOL) headers["mcp-session-id"] = this.sessionId;
    let res: Response;
    const timeoutMs = this.opts.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeoutMs;
    try {
      res = await this.fetch(this.opts.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // The address the guard rejected keeps its code (`blocked_host`, `invalid_url`, `unreachable`).
      if (err instanceof HttpError) throw err;
      if (err instanceof Error && err.name === "TimeoutError")
        throw new McpTimeout("MCP server did not answer in time");
      throw new McpError(
        `Could not reach the MCP server: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const challenge = res.headers.get("www-authenticate");
    if (res.status === 401)
      throw new McpAuthRequired(resourceMetadataFrom(challenge), challengeParam(challenge, "scope"));
    if (res.status === 403 && challengeParam(challenge, "error") === "insufficient_scope")
      throw new McpInsufficientScope(challengeParam(challenge, "scope"), resourceMetadataFrom(challenge));
    if (!res.ok && res.status !== 202) {
      // A JSON-RPC error in a 4xx (the modern mode answers a refused version this way): its code counts.
      const said = await this.text(res, deadline).catch(() => "");
      let raw: unknown = null;
      try {
        raw = JSON.parse(said);
      } catch {
        // not JSON: only the status says what happened
      }
      const rpc = rpcResponse.safeParse(raw);
      if (rpc.success && rpc.data.error)
        throw new McpError(rpc.data.error.message, res.status, rpc.data.error.code);
      throw new McpError(`MCP server answered ${res.status}`, res.status);
    }
    return { res, deadline };
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    mode: McpMode,
    extra: Record<string, string> = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    const modern = mode === "modern";
    const body = { jsonrpc: "2.0", id, method, params: modern ? { ...params, _meta: META } : params };
    const { res, deadline } = await this.post(
      body,
      modern ? MCP_MODERN : MCP_PROTOCOL,
      modern ? { ...extra, ...routingHeaders(method, params) } : {},
    );
    const session = res.headers.get("mcp-session-id");
    if (session && !modern) this.sessionId = session;
    const type = res.headers.get("content-type") ?? "";
    const text = await this.text(res, deadline);
    let messages: unknown[];
    if (type.includes("text/event-stream")) messages = parseSse(text);
    else {
      try {
        messages = [JSON.parse(text)];
      } catch {
        throw new McpError("MCP server sent a response that is not JSON");
      }
    }
    for (const raw of messages.flat()) {
      const parsed = rpcResponse.safeParse(raw);
      if (!parsed.success || parsed.data.id !== id) continue;
      if (parsed.data.error) throw new McpError(parsed.data.error.message, null, parsed.data.error.code);
      return parsed.data.result;
    }
    throw new McpError(`MCP server did not answer ${method}`);
  }

  /** Probes `server/discover`; `legacy` when the server doesn't know the new mode. */
  private async discover(): Promise<{ mode: McpMode; ttlMs: number }> {
    try {
      const raw = await this.request("server/discover", {}, "modern");
      const parsed = discoverSchema.safeParse(raw);
      if (parsed.success && parsed.data.supportedVersions.includes(MCP_MODERN))
        return { mode: "modern", ttlMs: parsed.data.ttlMs ?? MODE_TTL_MS };
      return { mode: "legacy", ttlMs: MODE_TTL_MS };
    } catch (err) {
      if (!(err instanceof McpError)) throw err;
      // A refused version (-32022), an unknown method (-32601), headers the server can't match (-32020: a server
      // that speaks both versions may still take `initialize`) or HTTP 400/404/405 without a modern error.
      const modernError = err.code === -32021;
      const fallback =
        err.code === -32022 ||
        err.code === -32601 ||
        err.code === -32020 ||
        (!modernError && err.status !== null && [400, 404, 405].includes(err.status));
      if (fallback) return { mode: "legacy", ttlMs: MODE_TTL_MS };
      throw err;
    }
  }

  /**
   * Agrees on the mode once (and opens the session with `initialize` in the older one); a caller can await it to
   * tell a failure before any tool call.
   */
  init(): Promise<McpMode> {
    this.ready ??= (async (): Promise<McpMode> => {
      const cached = modeCache.get(this.opts.url);
      let mode = this.opts.mode ?? (cached && cached.until > Date.now() ? cached.mode : null);
      if (!mode) {
        const found = await this.discover();
        mode = found.mode;
        if (modeCache.size >= MODE_CACHE_MAX) modeCache.clear();
        modeCache.set(this.opts.url, { mode, until: Date.now() + Math.min(found.ttlMs, 3_600_000) });
      }
      if (mode === "legacy") {
        await this.request(
          "initialize",
          { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO },
          "legacy",
        );
        const { res } = await this.post(
          { jsonrpc: "2.0", method: "notifications/initialized" },
          MCP_PROTOCOL,
        );
        await res.body?.cancel().catch(() => {});
      }
      this.mode = mode;
      return mode;
    })().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  /** The mode agreed with the server (after the first call). */
  get protocol(): McpMode | null {
    return this.mode;
  }

  async listTools(): Promise<McpTool[]> {
    const mode = await this.init();
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const raw = await this.request("tools/list", cursor ? { cursor } : {}, mode);
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) throw new McpError("MCP server sent an invalid tool list");
      tools.push(...parsed.data.tools);
      cursor = parsed.data.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /**
   * Calls a tool. In the 2026-07-28 mode the server may ask the person for data (`input_required`) or return a
   * long task (`task`); `retry` repeats the call with the answers.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts: { retry?: McpRetry; inputSchema?: unknown } = {},
  ): Promise<McpCallOutcome> {
    const mode = await this.init();
    const params: Record<string, unknown> = { name, arguments: args };
    const { retry } = opts;
    if (retry && mode === "modern") {
      params.inputResponses = retry.inputResponses;
      if (retry.requestState !== null) params.requestState = retry.requestState;
    }
    const raw = await this.request("tools/call", params, mode, paramHeaders(opts.inputSchema, args));
    if (mode === "legacy") return toCallResult(raw);
    const type = resultTypeOf(raw);
    if (type === "complete") return toCallResult(raw);
    if (type === "input_required") {
      const r = raw as { inputRequests?: unknown; requestState?: unknown };
      const requests = inputRequestsSchema.safeParse(r.inputRequests ?? {});
      if (!requests.success) throw new McpError("MCP server sent invalid input requests");
      if (r.requestState !== undefined && typeof r.requestState !== "string")
        throw new McpError("MCP server sent an invalid request state");
      if (Object.keys(requests.data).length === 0 && r.requestState === undefined)
        throw new McpError("MCP server asked for input without saying what");
      return { kind: "input_required", inputRequests: requests.data, requestState: r.requestState ?? null };
    }
    if (type === "task") return { kind: "task", task: toTask(raw) };
    throw new McpError(`MCP server sent an unknown result type: ${type.slice(0, 40)}`);
  }

  async getTask(taskId: string): Promise<McpTask> {
    const mode = await this.init();
    return toTask(await this.request("tasks/get", { taskId }, mode));
  }

  /** Answers the questions of a task stopped in `input_required`. */
  async updateTask(taskId: string, inputResponses: McpInputResponses): Promise<void> {
    const mode = await this.init();
    await this.request("tasks/update", { taskId, inputResponses }, mode);
  }

  async cancelTask(taskId: string): Promise<void> {
    const mode = await this.init();
    await this.request("tasks/cancel", { taskId }, mode);
  }
}
