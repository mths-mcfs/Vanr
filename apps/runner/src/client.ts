import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import type { HarnessExecutor, RunnerAccess } from "@vanr/contract";
import {
  type AgentRef,
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_GUARD_FEATURE,
  type CliStates,
  CODE_MODE_FEATURE,
  connectUrl,
  HEARTBEAT_MS,
  IDEMPOTENT_OPS,
  INTERACTIVE_TERMINAL_FEATURE,
  opArgs,
  type RejectReason,
  RUNNER_PROTOCOL,
  type RunnerError as RunnerErrorBody,
  type RunnerFrame,
  type RunnerOp,
  type RunnerTool,
  SECTOR_PRINCIPAL_OPS,
  type ServerFrame,
  serverFrame,
} from "@vanr/core/runner-protocol";
import { compareVersions } from "@vanr/engine/runner-update";
import { z } from "zod";
import { Access, type Principal, RunnerError, reduceRunnerAccess, scopeKey, sectorPrincipal } from "./access";
import { detectAcpExecutors } from "./acp-presets";
import type { BrowserDriver } from "./browser";
import { CdpBrowser, type CdpBrowserOptions, sentHook } from "./cdp";
import { BROWSER_NO_SANDBOX_ENV, findChrome } from "./chrome";
import { type CliBins, CliWatch } from "./cli";
import {
  configMtime,
  RUNNER_VERSION,
  type RunnerConfig,
  readConfig,
  writeConfig,
  writePrivate,
} from "./config";
import { Harnesses } from "./harness";
import { InferenceQueue } from "./inference-queue";
import { Jobs, which } from "./jobs";
import { McpBridge, type ToolOutcome } from "./mcp";
import { type LedgerRun, OpLedger } from "./op-ledger";
import {
  codeEvalOp,
  codeModeOp,
  execOp,
  type InteractiveTerminalHandle,
  listOp,
  type OpContext,
  ptyAvailable,
  readOp,
  stagingCreateOp,
  stagingDiffOp,
  stagingDiscardOp,
  stagingPromoteOp,
  stagingWriteOp,
  validateRunOp,
  writeOp,
} from "./ops";
import {
  assemble,
  Flows,
  HELLO_JOBS_BYTES,
  HELLO_JOBS_MAX,
  type Masks,
  neutralHello,
  prepare,
  serialize,
} from "./outbound";
import { type CommandSandbox, defaultPolicyContext, openSandbox, type PolicyContext } from "./sandbox";
import { maskSecrets, SecretStore } from "./secrets";
import { claimSlot, hasSlotFor, RUNNER_BASE_FEATURES, RUNNER_SECTOR_OPS } from "./slot-pools";
import { runningBundle, UpdateError, update } from "./update";
import { openValidator, type Validator } from "./validate-run";

export type ExitReason = "stopped" | "updated" | RejectReason;

type Sent = { ws: WebSocket; run: () => void };

/** Hook fires only if sent frame matches (not replaced by too_large). */
function carried(frame: RunnerFrame, out: RunnerFrame): boolean {
  if (frame.type !== "result") return true;
  return out.type === "result" && out.ok === frame.ok;
}

function mergeMasks(masks: Masks, all: Masks | null): Masks {
  if (!all?.length) return masks;
  if (!masks.length) return all;
  return [...masks, ...all];
}

export interface RunnerClientOptions {
  home: string;
  executors?: HarnessExecutor[];
  browser?: BrowserDriver | null;
  browserTest?: Pick<CdpBrowserOptions, "resolve" | "insecureTls">;
  log?: (line: string) => void;
  bins?: Partial<CliBins>;
  backoffBaseMs?: number;
  mcpCommand?: string[];
  sandbox?: CommandSandbox;
  updatePublicKey?: string;
  bundlePath?: string | null;
  version?: string;
  codeMode?: boolean;
  validator?: Validator;
}

const SECTOR_OPS = RUNNER_SECTOR_OPS;
const SECTOR_SELF_OPS: ReadonlySet<string> = new Set(SECTOR_PRINCIPAL_OPS);
const IDEMPOTENT: ReadonlySet<string> = new Set(IDEMPOTENT_OPS);
export const featuresOf = (hasBrowser: boolean, codeMode = true) => [
  ...(hasBrowser ? [BROWSER_GUARD_FEATURE, BROWSER_FILL_EXPECT_FEATURE] : []),
  ...RUNNER_BASE_FEATURES,
  ...(codeMode ? [CODE_MODE_FEATURE] : []),
  ...(ptyAvailable() ? [INTERACTIVE_TERMINAL_FEATURE] : []),
];

const UPDATE_RETRY_MS = 30 * 60_000;

/** unknown blocks outside text; masks only grow across reconnections. */
type MaskState =
  | { kind: "unknown" }
  | { kind: "empty" }
  | { kind: "known"; byAgent: ReadonlyMap<string, Masks>; all: Masks };

const heldKey = (frame: RunnerFrame) =>
  frame.type === "job.done"
    ? `job:${frame.job.jobId}`
    : frame.type === "inference.done"
      ? `inf:${frame.requestId}`
      : frame.type === "cli.changed"
        ? "cli"
        : null;

const SECRETS_UNREAD = "The runner could not read its secrets yet; try again in a moment";

const CLI_CHECK_MS = 10 * 60_000;

type WsLike = WebSocket;

const sessionAnswer = z.object({
  session: z.string().optional(),
  credential: z.string().optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
});

const PRE_WELCOME: ReadonlySet<ServerFrame["type"]> = new Set(["welcome", "ping", "rejected"]);

export class RunnerClient {
  private config: RunnerConfig;
  private ws: WsLike | null = null;
  private stopped = false;
  private attempt = 0;
  private hadWelcome = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private heartbeatMs = HEARTBEAT_MS;
  private mtime = 0;
  private readonly inflight = new Map<string, AbortController>();
  private readonly terminals = new Map<string, InteractiveTerminalHandle>();
  private exit!: (r: ExitReason) => void;
  readonly exited: Promise<ExitReason>;
  readonly access: Access;
  readonly secrets: SecretStore;
  readonly jobs: Jobs;
  readonly inference: InferenceQueue;
  readonly cli: CliWatch;
  private readonly bridge: McpBridge;
  private readonly harnesses: Harnesses;
  private readonly toolCalls = new Map<string, (out: ToolOutcome) => void>();
  private cliSent = "";
  private cliCheckedAt = 0;
  agents: { id: string; handle: string; name: string }[] = [];
  private maskState: MaskState = { kind: "unknown" };
  private reading: Promise<void> | null = null;
  private readRetry: ReturnType<typeof setTimeout> | null = null;
  private readFailures = 0;
  private heldFrames: { frame: RunnerFrame; masks: Masks; sent?: Sent }[] = [];
  private helloNeutral = false;
  private welcomeWaiters: (() => void)[] = [];
  private readonly executors: HarnessExecutor[] | null;
  private readonly browser: BrowserDriver | null;
  private sandbox: CommandSandbox;
  private readonly policy: PolicyContext;
  private sandboxReady: Promise<void>;
  private pendingUpdate: string | null = null;
  private get version() {
    return this.opts.version ?? RUNNER_VERSION;
  }
  private get codeModeEnabled() {
    return this.opts.codeMode !== false;
  }
  private updating = false;
  private lastUpdateTry = 0;
  private readonly ledger: OpLedger;
  private validator: Promise<Validator> | null = null;

  constructor(private readonly opts: RunnerClientOptions) {
    const cfg = readConfig(opts.home);
    if (!cfg) throw new Error("Not paired yet");
    this.config = cfg;
    this.mtime = configMtime(opts.home);
    this.exited = new Promise((r) => {
      this.exit = r;
    });
    this.access = new Access(() => this.config);
    this.ledger = new OpLedger(join(opts.home, "ops"));
    if (opts.validator) this.validator = Promise.resolve(opts.validator);
    this.secrets = new SecretStore(opts.home, (line) => this.log(line));
    this.policy = defaultPolicyContext(opts.home);
    this.sandbox = {
      status: () => ({ state: "unavailable", engine: null, reason: "Starting" }),
      wrap: async () => {
        throw new RunnerError("sandbox_not_ready", "The sandbox is starting");
      },
      close: async () => {},
    };
    this.sandboxReady = this.openSandbox();
    const bins: CliBins = {
      claude: opts.bins?.claude ?? which("claude") ?? "claude",
      codex: opts.bins?.codex ?? which("codex") ?? "codex",
      ...(opts.bins?.antigravity ? { antigravity: opts.bins.antigravity } : {}),
      ...(opts.bins?.acp ? { acp: opts.bins.acp } : {}),
      ...(opts.bins?.opencode ? { opencode: opts.bins.opencode } : {}),
      ...(opts.bins?.cursor ? { cursor: opts.bins.cursor } : {}),
      ...(opts.bins?.cline ? { cline: opts.bins.cline } : {}),
      ...(opts.bins?.copilot ? { copilot: opts.bins.copilot } : {}),
      ...(opts.bins?.hermes ? { hermes: opts.bins.hermes } : {}),
    };
    this.executors = opts.executors ?? null;
    const chrome = opts.browser === undefined ? findChrome() : null;
    this.browser =
      opts.browser !== undefined
        ? opts.browser
        : chrome
          ? new CdpBrowser({
              chrome,
              home: opts.home,
              access: this.access,
              secrets: this.secrets,
              noSandbox: process.env[BROWSER_NO_SANDBOX_ENV] === "1",
              backlog: () => this.ws?.bufferedAmount ?? 0,
              ...opts.browserTest,
            })
          : null;
    this.cli = new CliWatch({
      bins,
      installed: () => this.currentExecutors(),
      acp: () => this.config.acp,
    });
    const client = this;
    this.jobs = new Jobs({
      home: opts.home,
      access: this.access,
      secrets: this.secrets,
      cli: this.cli,
      maxConcurrent: () => this.config.maxConcurrentJobs,
      maxSeconds: () => this.config.jobMaxSeconds,
      send: (event) => this.send(event),
      knownMasks: (agentId) => this.masksOf(agentId),
      bins,
      get sandbox() {
        return client.sandbox;
      },
      policy: this.policy,
    });
    this.bridge = new McpBridge(opts.home);
    this.harnesses = new Harnesses({
      home: opts.home,
      access: this.access,
      bins,
      cli: this.cli,
      bridge: this.bridge,
      mcpCommand: opts.mcpCommand ?? [process.execPath, "mcp"],
      get sandbox() {
        return client.sandbox;
      },
      policy: this.policy,
      acp: () => this.config.acp,
    });
    this.inference = new InferenceQueue({
      home: opts.home,
      pairingKey: () => `${this.config.server}|${this.config.workspaceId}|${this.config.runnerId}`,
      send: (frame, masks) => this.send(frame, masks),
      isConnected: () => this.connected,
      knownMasks: (agentId) => this.masksOf(agentId),
      allMasks: () => this.allMasks() ?? [],
      onError: (err) =>
        this.log(`inference journal error: ${err instanceof Error ? err.message : String(err)}`),
      runTurn: (agent, turnArgs, io) => this.harnesses.turn(agent, turnArgs, io),
    });
  }

  private currentExecutors(): HarnessExecutor[] {
    if (this.executors) return this.executors;
    return [
      ...(which("claude") ? (["claude_code"] as const) : []),
      ...(which("codex") ? (["codex"] as const) : []),
      ...detectAcpExecutors({ bins: this.opts.bins, acp: this.config.acp }),
    ];
  }

  private announcedExecutors(cli: CliStates, known: boolean): HarnessExecutor[] {
    if (this.executors) return this.executors;
    const candidates = this.currentExecutors();
    if (!known) return candidates;
    return candidates.filter((executor) => {
      if (executor === "claude_code" || executor === "codex") return true;
      return cli[executor] !== undefined;
    });
  }

  private async openSandbox(): Promise<void> {
    this.sandbox =
      this.opts.sandbox ?? (await openSandbox({ disabled: !this.config.sandbox, log: (l) => this.log(l) }));
    const s = this.sandbox.status();
    if (s.state === "unavailable") this.log(`sandbox unavailable: ${s.reason}; commands will be rejected`);
    if (s.state === "off") this.log("sandbox turned off in this environment: commands run without isolation");
  }

  private log(line: string) {
    const state = this.maskState;
    this.opts.log?.(state?.kind === "known" ? maskSecrets(line, state.all) : line);
  }

  get runnerId() {
    return this.config.runnerId;
  }

  get connected() {
    return this.hadWelcome && this.ws?.readyState === WebSocket.OPEN;
  }

  private get settled() {
    return this.connected && !this.helloNeutral && this.maskState.kind !== "unknown";
  }

  ready(): Promise<void> {
    if (this.settled) return Promise.resolve();
    return new Promise((r) => this.welcomeWaiters.push(r));
  }

  start(): void {
    this.poller = setInterval(() => {
      this.reloadConfig();
      this.recheckCli();
      if (this.pendingUpdate) void this.tryUpdate();
    }, 1000);
    void this.sandboxReady.then(() => this.connect());
  }

  async stop(reason: ExitReason = "stopped"): Promise<void> {
    this.stopped = true;
    if (this.poller) clearInterval(this.poller);
    if (this.retry) clearTimeout(this.retry);
    if (this.readRetry) clearTimeout(this.readRetry);
    if (this.watchdog) clearTimeout(this.watchdog);
    for (const c of this.inflight.values()) c.abort();
    this.terminals?.clear();
    this.jobs.stopAll();
    this.inference?.stopAll();
    this.harnesses.close();
    this.bridge.close();
    await this.browser?.close().catch(() => {});
    this.secrets.lock();
    this.ws?.close(1000, "stopped");
    this.exit(reason);
  }

  private send(frame: RunnerFrame, masks: Masks = [], onSent?: (() => void) | Sent): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const sent = typeof onSent === "function" ? { ws: this.ws, run: onSent } : onSent;
    const all = this.allMasks();
    if (all === null) {
      if (frame.type === "hello") {
        const hello = assemble(frame, []);
        if (hello?.type !== "hello") return false;
        this.helloNeutral = true;
        return this.write(serialize(neutralHello(hello, featuresOf(true, this.codeModeEnabled)), []), frame);
      }
      if (frame.type !== "pong") {
        this.hold(frame, masks, sent);
        return true;
      }
    }
    const prepared = prepare(frame, mergeMasks(masks, all));
    const written = this.write(prepared?.json ?? null, frame);
    if (written && sent?.ws === this.ws && prepared !== null && carried(frame, prepared.frame)) sent.run();
    return written;
  }

  /** Keep latest frame per job/CLI while held, preserving first-arrival order. */
  private hold(frame: RunnerFrame, masks: Masks, sent?: Sent) {
    const key = heldKey(frame);
    const at = key === null ? -1 : this.heldFrames.findIndex((h) => heldKey(h.frame) === key);
    if (at >= 0) this.heldFrames[at] = { frame, masks, sent };
    else this.heldFrames.push({ frame, masks, sent });
  }

  private write(json: string | null, frame: RunnerFrame): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (json === null) {
      this.log(`did not send an invalid ${frame.type} frame`);
      if (frame.type === "cli.changed") this.cliSent = "";
      return false;
    }
    this.ws.send(json);
    return true;
  }

  private retryLater() {
    if (this.stopped) return;
    if (this.hadWelcome) this.attempt = 0;
    const base = this.opts.backoffBaseMs ?? 1000;
    const delay = Math.min(base * 2 ** this.attempt, 60_000) * (0.8 + Math.random() * 0.4);
    this.attempt += 1;
    this.log(`disconnected; trying again in ${Math.round(delay / 1000)} s`);
    this.retry = setTimeout(() => this.connect(), delay);
  }

  private rejected(reason: RejectReason, message: string) {
    this.log(`the server rejected this runner: ${message}`);
    if (reason === "outdated") {
      void this.tryUpdate(true).then((updated) => {
        if (!updated) this.finish(reason);
      });
      return;
    }
    this.finish(reason);
  }

  private finish(reason: RejectReason) {
    this.ws?.close(1000, "rejected");
    void this.stop(reason);
  }

  /** Persist rotated credential before using session so write failure keeps old token. */
  private async openSession(): Promise<{ session: string } | { reject: RejectReason; message: string }> {
    const res = await fetch(`${this.config.server}/api/v1/runners/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        runnerId: this.config.runnerId,
        protocol: RUNNER_PROTOCOL,
        version: this.version,
      }),
    });
    const body = sessionAnswer.safeParse(await res.json().catch(() => ({}))).data ?? {};
    const code = body.error?.code ?? "";
    const message = body.error?.message ?? `The server answered ${res.status}`;
    if (res.status === 426) return { reject: "outdated", message };
    if (res.status === 401) return { reject: "invalid_token", message };
    if (res.status === 403 || code === "runner.revoked") return { reject: "revoked", message };
    if (!res.ok || !body.session || !body.credential) throw new Error(message);
    this.saveConfig({ token: body.credential });
    return { session: body.session };
  }

  private connect() {
    if (this.stopped) return;
    this.openSession().then(
      (out) => {
        if (this.stopped) return;
        if ("reject" in out) return this.rejected(out.reject, out.message);
        this.openSocket(out.session);
      },
      (err) => {
        this.log(`could not open a session: ${err instanceof Error ? err.message : String(err)}`);
        this.retryLater();
      },
    );
  }

  private openSocket(session: string) {
    if (this.stopped) return;
    const url = connectUrl(this.config.server);
    const ws = new WebSocket(url);
    this.ws = ws;
    this.hadWelcome = false;
    this.armWatchdog();
    ws.onopen = () => {
      const known = this.maskState.kind !== "unknown";
      const cli = known ? this.cli.states(true) : {};
      this.cliSent = known ? JSON.stringify(cli) : "";
      this.cliCheckedAt = known ? Date.now() : 0;
      this.send({
        type: "hello",
        session,
        version: this.version,
        protocol: RUNNER_PROTOCOL,
        os: process.platform,
        arch: process.arch,
        hostname: hostname(),
        workDir: this.config.workDir,
        paused: this.config.paused,
        access: this.config.access,
        browser: !!this.browser,
        executors: this.announcedExecutors(cli, known),
        cli,
        jobs: known ? this.helloJobs() : [],
        sandbox: this.sandbox.status(),
        ...(this.codeModeEnabled ? { codeMode: true } : {}),
        features: featuresOf(!!this.browser, this.codeModeEnabled),
      });
    };
    // Only welcome, ping, and rejected are accepted before THIS connection is welcomed.
    let welcomed = false;
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.armWatchdog();
      let frame: ServerFrame | null = null;
      try {
        frame = serverFrame.parse(JSON.parse(String(ev.data)));
      } catch {
        frame = null;
      }
      if (!welcomed && !(frame && PRE_WELCOME.has(frame.type))) {
        this.log(
          `the server sent ${frame ? frame.type : "an unknown frame"} before the welcome; reconnecting`,
        );
        ws.close(4001, "frame before welcome");
        return;
      }
      if (!frame) {
        this.log("ignored a frame the runner does not understand");
        return;
      }
      if (frame.type === "welcome") welcomed = true;
      void this.onFrame(frame, ws).catch((err) => this.log(`frame failed: ${String(err)}`));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.secrets.lock();
      for (const c of this.inflight.values()) c.abort();
      this.terminals?.clear();
      this.failToolCalls();
      this.inference?.onDisconnect();
      if (this.watchdog) clearTimeout(this.watchdog);
      if (this.stopped) return;
      this.retryLater();
    };
    ws.onerror = () => {};
  }

  private armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.log("no word from the server; reconnecting");
      this.ws?.close(4000, "watchdog");
    }, this.heartbeatMs * 2);
  }

  private async onFrame(frame: ServerFrame, ws?: WsLike) {
    switch (frame.type) {
      case "welcome": {
        const socket = ws ?? this.ws;
        this.heartbeatMs = frame.heartbeatMs;
        this.saveAgents(frame.agents);
        await this.secrets.unlock(frame.storeKey, frame.runnerId);
        if (!socket || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        this.hadWelcome = true;
        await this.refreshMasks();
        if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        if (frame.name !== this.config.name) this.saveConfig({ name: frame.name });
        this.log(`connected as ${frame.name}`);
        this.jobs.redeliver();
        this.inference?.onReconnect();
        if (this.cliSent === "") this.recheckCli();
        if (this.settled) for (const w of this.welcomeWaiters.splice(0)) w();
        if (frame.update && this.config.autoUpdate && newer(frame.update.version, this.version)) {
          this.pendingUpdate = frame.update.version;
          void this.tryUpdate();
        }
        return;
      }
      case "agents":
        this.saveAgents(frame.agents);
        await this.refreshMasks();
        return;
      case "ping":
        this.send({ type: "pong", at: frame.at });
        return;
      case "rejected":
        this.stopped = true;
        this.rejected(frame.reason, frame.message);
        return;
      case "cancel":
        this.terminals?.delete(frame.id);
        this.inflight.get(frame.id)?.abort();
        return;
      case "terminal.input": {
        if (!this.inflight.has(frame.requestId)) return;
        this.terminals?.get(frame.requestId)?.write(frame.data);
        return;
      }
      case "terminal.resize": {
        if (!this.inflight.has(frame.requestId)) return;
        this.terminals?.get(frame.requestId)?.resize(frame.cols, frame.rows);
        return;
      }
      case "job.ack":
        this.jobs.ack(frame.jobId);
        return;
      case "inference.ack":
        this.inference?.ack(frame.requestId);
        return;
      case "harness.tool_result": {
        if (
          this.inference?.onToolResult(frame.id, frame.callId, {
            content: frame.content,
            isError: frame.isError,
          })
        )
          return;
        const done = this.toolCalls.get(frame.callId);
        this.toolCalls.delete(frame.callId);
        done?.({ content: frame.content, isError: frame.isError });
        return;
      }
      case "request":
        await this.onRequest(frame);
        return;
    }
  }

  private fail(id: string, error: RunnerErrorBody, masks: Masks = []) {
    this.send({ type: "result", id, ok: false, error }, masks);
  }

  private async onRequest(frame: Extract<ServerFrame, { type: "request" }>) {
    const { id, op } = frame;
    if (!Object.hasOwn(opArgs, op))
      return this.fail(id, { code: "bad_request", message: `Unknown op ${op}` });
    if (this.updating) return this.fail(id, { code: "internal", message: "Updating; retry shortly" });
    if (this.inflight.has(id))
      return this.fail(id, { code: "bad_request", message: "Request id already in use" });
    const runnerOp = op as RunnerOp;
    if (!hasSlotFor(this.inflight, runnerOp)) return this.fail(id, { code: "no_slot", message: "busy" });
    const schema = opArgs[runnerOp];
    const parsed = schema.safeParse(frame.args);
    if (!parsed.success)
      return this.fail(id, { code: "bad_request", message: parsed.error.issues[0]?.message ?? "" });
    if (frame.idempotencyKey && !IDEMPOTENT.has(op))
      return this.fail(id, { code: "bad_request", message: `${op} takes no idempotency key` });
    const { scope } = frame;
    if (scope) {
      if (!frame.agent && !SECTOR_SELF_OPS.has(op))
        return this.fail(id, { code: "bad_request", message: `A sector request for ${op} needs an agent` });
      if (!SECTOR_OPS.has(op))
        return this.fail(id, { code: "not_allowed", message: `${op} does not run for a sector yet` });
      if (scope.workspaceId !== this.config.workspaceId)
        return this.fail(id, { code: "not_allowed", message: "This environment is not in that workspace" });
    }
    // Agent IDs stay plain names so they never collide with sector: ledger keys.
    if (frame.agent && !/^[a-zA-Z0-9_-]+$/.test(frame.agent.id))
      return this.fail(id, { code: "bad_request", message: "Invalid agent identity" });
    const principal: Principal | null = scope
      ? frame.agent
        ? { ...frame.agent, scope }
        : sectorPrincipal(scope)
      : frame.agent;
    const controller = claimSlot(this.inflight, id, runnerOp);
    // Wait for initial mask read before running so outside text never leaves unmasked.
    if (this.maskState.kind === "unknown") await this.reading;
    if (controller.signal.aborted) {
      this.inflight.delete(id);
      return;
    }
    if (this.maskState.kind === "unknown") {
      this.inflight.delete(id);
      return this.write(
        serialize(
          { type: "result", id, ok: false, error: { code: "internal", message: SECRETS_UNREAD } },
          [],
        ),
        { type: "result", id, ok: false, error: { code: "internal", message: SECRETS_UNREAD } },
      );
    }
    const agentRef = frame.agent;
    const masks = agentRef ? await this.secrets.masks(agentRef).catch(() => this.masksOf(agentRef.id)) : [];
    // Aborted requests must have no effect and send no reply; recheck before effects.
    if (controller.signal.aborted) {
      this.inflight.delete(id);
      return;
    }
    const flows = new Flows(() => mergeMasks(masks, this.allMasks()));
    const piece = (key: string, text: string) => flows.push(key, text);
    const flushOutputStream = (key: "stdout" | "stderr") => {
      const tail = flows.end(key);
      if (tail) this.send({ type: "output", id, stream: key, chunk: tail }, masks);
    };
    const flush = () => {
      for (const key of flows.keys()) {
        const tail = flows.end(key);
        if (!tail) continue;
        if (key === "text")
          this.send({ type: "harness.event", id, event: { kind: "text", text: tail } }, masks);
        else if (key === "stdout" || key === "stderr")
          this.send({ type: "output", id, stream: key, chunk: tail }, masks);
      }
    };
    const ctx: OpContext = {
      access: this.access,
      secrets: this.secrets,
      sandbox: this.sandbox,
      policy: this.policy,
      agent: principal,
      signal: controller.signal,
      ...(frame.stream
        ? {
            onOutput: (stream, chunk) => {
              const safe = piece(stream, chunk);
              if (safe) this.send({ type: "output", id, stream, chunk: safe }, masks);
            },
          }
        : {}),
      ...(op === "exec"
        ? {
            onTerminal: (handle, state) => {
              if (controller.signal.aborted) {
                this.terminals?.delete(id);
                return;
              }
              if (handle && state.state === "ready" && state.interactive) {
                this.terminals?.set(id, handle);
              } else {
                this.terminals?.delete(id);
                // Flush StreamMasker tail before closing terminal so SSE gets final bytes before EOF.
                flushOutputStream("stdout");
                flushOutputStream("stderr");
              }
              this.send({ type: "output", id, stream: "stdout", chunk: "", terminal: state }, masks);
            },
          }
        : {}),
    };
    try {
      const data =
        op === "harness.turn"
          ? await this.harnesses.turn(this.needAgent(ctx.agent), parsed.data as never, {
              signal: controller.signal,
              emit: (event) => {
                const text = piece("text", event.text);
                if (text) this.send({ type: "harness.event", id, event: { ...event, text } }, masks);
              },
              callTool: (name, input) => this.callTool(id, name, input, masks),
            })
          : frame.idempotencyKey && principal
            ? await this.ledger.once(
                { scope: scopeKey(scope), agentId: principal.id, op, key: frame.idempotencyKey },
                parsed.data,
                controller.signal,
                (shared) =>
                  this.run(op as RunnerOp, parsed.data, { ...ctx, signal: shared.signal }, masks, shared),
              )
            : await this.run(op as RunnerOp, parsed.data, ctx, masks);
      if (controller.signal.aborted) return;
      flush();
      this.send({ type: "result", id, ok: true, data }, masks, sentHook(data));
      if (op === "secret.store" || op === "secret.remove") await this.refreshMasks();
    } catch (err) {
      if (controller.signal.aborted) return;
      flush();
      if (err instanceof RunnerError) this.fail(id, { code: err.code, message: err.message }, masks);
      else
        this.fail(id, { code: "internal", message: err instanceof Error ? err.message : String(err) }, masks);
    } finally {
      this.terminals?.delete(id);
      this.inflight.delete(id);
    }
  }

  private callTool(id: string, name: string, input: unknown, masks: Masks): Promise<ToolOutcome> {
    const callId = randomUUID();
    return new Promise((resolve) => {
      this.toolCalls.set(callId, resolve);
      if (!this.send({ type: "harness.tool", id, callId, name, input }, masks)) {
        this.toolCalls.delete(callId);
        resolve({ content: "The server is not reachable right now", isError: true });
      }
    });
  }

  private failToolCalls() {
    for (const done of this.toolCalls.values())
      done({ content: "The connection to the server dropped", isError: true });
    this.toolCalls.clear();
  }

  private recheckCli() {
    if (!this.connected || Date.now() - this.cliCheckedAt < CLI_CHECK_MS) return;
    this.cliCheckedAt = Date.now();
    const cli: CliStates = this.cli.states(true);
    const json = JSON.stringify(cli);
    if (json === this.cliSent) return;
    this.cliSent = json;
    this.send({ type: "cli.changed", cli });
  }

  private needAgent<A extends AgentRef>(agent: A | null): A {
    if (!agent) throw new RunnerError("bad_request", "This op needs an agent");
    return agent;
  }

  private async run(
    op: RunnerOp,
    // biome-ignore lint/suspicious/noExplicitAny: each op validates its own args with the schema before getting here
    args: any,
    ctx: OpContext,
    masks: Masks,
    keyed?: LedgerRun,
  ): Promise<unknown> {
    switch (op) {
      case "exec":
        return execOp(ctx, args);
      case "code.eval":
        return codeEvalOp(ctx, args, () => [...masks, ...(this.allMasks() ?? [])]);
      case "code.mode":
        return codeModeOp(ctx, args, () => [...masks, ...(this.allMasks() ?? [])]);
      case "read":
        return readOp(ctx, args);
      case "write":
        return writeOp(ctx, args);
      case "list":
        return listOp(ctx, args);
      case "job.start":
        return this.jobs.start(this.needAgent(ctx.agent), args, ctx.signal);
      case "job.status":
        return this.jobs.status(args.jobId, ctx.agent?.scope);
      case "job.cancel":
        return this.jobs.cancel(args.jobId, ctx.agent?.scope);
      case "job.output":
        return this.jobs.output(args.jobId, args.tail, ctx.agent?.scope);
      case "secret.prepare":
        this.needAgent(ctx.agent);
        return this.secrets.prepare(args.requestId, ctx.signal);
      case "secret.store":
        return this.secrets.store(this.needAgent(ctx.agent), args, ctx.signal);
      case "secret.list":
        return { secrets: this.secrets.list(this.needAgent(ctx.agent)) };
      case "secret.remove": {
        const agent = this.needAgent(ctx.agent);
        return agent.scope
          ? this.secrets.remove(agent, args.name)
          : this.secrets.removeEverywhere(agent, args.name);
      }
      case "access.reduce":
        return { access: this.reduceAccess(args) };
      case "harness.turn":
        throw new RunnerError("bad_request", "harness.turn is handled before run()");
      case "inference.start":
        return this.inference.start(this.needAgent(ctx.agent), args, masks);
      case "inference.status":
        return this.inference.status(this.needAgent(ctx.agent), args.requestId);
      case "inference.cancel":
        return this.inference.cancel(this.needAgent(ctx.agent), args.requestId);
      case "validate.run":
        return validateRunOp(ctx, args, {
          home: this.opts.home,
          validator: () => {
            this.validator ??= openValidator();
            return this.validator;
          },
          masks: [...masks, ...(this.allMasks() ?? [])],
        });
      case "staging.create":
        return stagingCreateOp(ctx, args, this.opts.home);
      case "staging.write":
        return stagingWriteOp(ctx, args, this.opts.home);
      case "staging.diff":
        return stagingDiffOp(ctx, args, this.opts.home, [...masks, ...(this.allMasks() ?? [])]);
      case "staging.promote":
        return stagingPromoteOp(ctx, args, this.opts.home, keyed);
      case "staging.discard":
        return stagingDiscardOp(ctx, args, this.opts.home, keyed);
      case "browser.open":
      case "browser.act":
      case "browser.inspect":
      case "browser.close":
      case "live_view.start":
      case "live_view.stop":
      case "browser.policy":
      case "live_view.input": {
        const driver = this.browser;
        if (!driver) throw new RunnerError("browser_not_running", "No browser in this environment");
        this.access.requireTool("browser");
        return driver.handle(
          op,
          this.needAgent(ctx.agent),
          args,
          (frame) => this.send(frame, masks),
          ctx.signal,
        );
      }
    }
  }

  /** Running jobs first; overflow ended jobs arrive as job.done after welcome. */
  private helloJobs() {
    const pending = this.jobs.pending();
    const ordered = [
      ...pending.filter((j) => j.status === "running"),
      ...pending.filter((j) => j.status !== "running"),
    ];
    const out: typeof pending = [];
    let size = 0;
    for (const job of ordered) {
      size += Buffer.byteLength(JSON.stringify(job));
      if (out.length >= HELLO_JOBS_MAX || size > HELLO_JOBS_BYTES) break;
      out.push(job);
    }
    return out;
  }

  private refreshMasks(): Promise<void> {
    const run = async () => {
      const read = new Map<string, Masks>();
      try {
        if (this.secrets.locked === true) throw new Error("the secret store is locked");
        for (const agent of this.agents) read.set(agent.id, await this.secrets.masks(agent));
      } catch (err) {
        this.readFailures += 1;
        this.log(
          `could not read the secrets (${err instanceof Error ? err.message : String(err)}); trying again`,
        );
        this.retryRead();
        return;
      }
      this.readFailures = 0;
      this.learn(read);
    };
    const reading = run().finally(() => {
      if (this.reading === reading) this.reading = null;
    });
    this.reading = reading;
    return reading;
  }

  /** Union masks in place (never pre-await snapshot) so out-of-order reads only grow. */
  private learn(read: ReadonlyMap<string, Masks>) {
    const before = this.maskState;
    const next = new Map(before.kind === "known" ? before.byAgent : []);
    for (const [agentId, masks] of read) {
      const had = next.get(agentId) ?? [];
      const added = masks.filter(([v]) => !had.some(([b]) => b === v));
      if (added.length) next.set(agentId, [...had, ...added]);
    }
    this.maskState = next.size
      ? { kind: "known", byAgent: next, all: [...next.values()].flat() }
      : { kind: "empty" };
    if (before.kind === "unknown") this.firstRead();
  }

  private retryRead() {
    if (this.readRetry) clearTimeout(this.readRetry);
    const base = this.opts?.backoffBaseMs ?? 1000;
    const delay = Math.min(base * 2 ** (this.readFailures - 1), 60_000);
    this.readRetry = setTimeout(() => {
      this.readRetry = null;
      if (this.connected) void this.refreshMasks();
    }, delay);
    this.readRetry.unref?.();
  }

  private firstRead() {
    for (const { frame, masks, sent } of this.heldFrames.splice(0)) this.send(frame, masks, sent);
    if (this.cliSent === "") {
      this.cliCheckedAt = 0;
      this.recheckCli();
    }
    if (this.helloNeutral && this.ws?.readyState === WebSocket.OPEN) {
      this.helloNeutral = false;
      this.log("reconnecting to send the hello with the real state");
      this.ws.close(4006, "real hello");
    }
  }

  masksOf(agentId: string): Masks {
    return this.maskState.kind === "known" ? (this.maskState.byAgent.get(agentId) ?? []) : [];
  }

  private allMasks(): Masks | null {
    if (this.maskState.kind === "unknown") return null;
    return this.maskState.kind === "known" ? this.maskState.all : [];
  }

  private saveAgents(agents: { id: string; handle: string; name: string }[]) {
    this.agents = agents;
    writePrivate(join(this.opts.home, "agents.json"), JSON.stringify(agents));
  }

  private saveConfig(patch: Partial<RunnerConfig>) {
    this.reloadConfig();
    this.config = { ...(readConfig(this.opts.home) ?? this.config), ...patch };
    writeConfig(this.opts.home, this.config);
    this.mtime = configMtime(this.opts.home);
  }

  private reduceAccess(
    input: { removeFolder: { path: string; agentId?: string } } | { disableTool: RunnerTool },
  ): RunnerAccess {
    this.reloadConfig();
    const access = reduceRunnerAccess(this.config.access, input);
    this.saveConfig({ access });
    this.send({ type: "access.changed", access });
    return access;
  }

  private reloadConfig() {
    const m = configMtime(this.opts.home);
    if (m === this.mtime) return;
    this.mtime = m;
    const next = readConfig(this.opts.home);
    if (!next) return;
    const prev = this.config;
    this.config = next;
    if (JSON.stringify(prev.access) !== JSON.stringify(next.access))
      this.send({ type: "access.changed", access: next.access });
    if (JSON.stringify(prev.acp ?? null) !== JSON.stringify(next.acp ?? null)) {
      this.cliCheckedAt = 0;
      this.recheckCli();
    }
    if (prev.paused !== next.paused) this.send({ type: "runner.state", paused: next.paused });
    if (prev.sandbox !== next.sandbox && !this.opts.sandbox)
      void openSandbox({ disabled: !next.sandbox, log: (l) => this.log(l) }).then((sandbox) => {
        this.sandbox = sandbox;
        this.send({ type: "sandbox.changed", sandbox: sandbox.status() });
      });
  }

  private idle(): boolean {
    return (
      this.inflight.size === 0 &&
      this.jobs.runningCount() === 0 &&
      (this.inference?.runningCount() ?? 0) === 0
    );
  }

  /** now=true skips idle wait when the server rejected this runner version. */
  private async tryUpdate(now = false): Promise<boolean> {
    if (this.updating || (!now && !this.idle())) return false;
    if (!now && Date.now() - this.lastUpdateTry < UPDATE_RETRY_MS) return false;
    this.updating = true;
    this.lastUpdateTry = Date.now();
    try {
      const version = await update({
        server: this.config.server,
        bundlePath: this.opts.bundlePath !== undefined ? this.opts.bundlePath : runningBundle(),
        current: this.version,
        ...(this.opts.updatePublicKey ? { publicKey: this.opts.updatePublicKey } : {}),
      });
      this.pendingUpdate = null;
      if (!version) return false;
      this.log(`updated to ${version}; restarting`);
      await this.stop("updated");
      return true;
    } catch (err) {
      this.pendingUpdate = null;
      this.log(
        `update rejected: ${err instanceof UpdateError ? `${err.code}: ${err.message}` : String(err)}`,
      );
      return false;
    } finally {
      this.updating = false;
    }
  }
}

const newer = (version: string, current: string) => {
  try {
    return compareVersions(version, current) > 0;
  } catch {
    return false;
  }
};
