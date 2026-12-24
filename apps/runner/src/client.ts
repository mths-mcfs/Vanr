// The runner's connection to the server. Before each connection it trades the device credential for a
// short single-use session (`POST /api/v1/runners/session`), which also returns the new credential (the
// old one stops working once the new one is used). It opens the WebSocket, authenticates in `hello` with the session,
// answers pings, reconnects with a growing wait (1 s to 60 s, ±20%) and serves the requests
// (`request`) with the ops. A rejection (`rejected`) ends it for good: invalid credential, runner removed
// or revoked, or another connection in place of this one. An old version (`outdated`) or a hint of a new version in
// `welcome`: the runner updates itself with the signed bundle and exits with `updated` to start the new one.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import type { HarnessExecutor, RunnerAccess } from "@vanr/contract";
import {
  ACP_HARNESS_FEATURE,
  type AgentRef,
  BROWSER_FILL_EXPECT_FEATURE,
  BROWSER_GUARD_FEATURE,
  type CliStates,
  CODE_EVAL_FEATURE,
  CODE_MODE_FEATURE,
  connectUrl,
  HEARTBEAT_MS,
  IDEMPOTENT_OPS,
  INTERACTIVE_TERMINAL_FEATURE,
  JOB_DENY_FEATURE,
  MAX_INFLIGHT,
  opArgs,
  type RejectReason,
  RUNNER_PROTOCOL,
  type RunnerError as RunnerErrorBody,
  type RunnerFrame,
  type RunnerOp,
  type RunnerTool,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_PRINCIPAL_OPS,
  SECTOR_SCOPE_FEATURE,
  type ServerFrame,
  STAGING_OVERLAY_FEATURE,
  serverFrame,
  VALIDATE_RUN_FEATURE,
} from "@vanr/engine/runner-protocol";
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
import { runningBundle, UpdateError, update } from "./update";
import { openValidator, type Validator } from "./validate-run";

export type ExitReason = "stopped" | "updated" | RejectReason;

/** A frame's hook for when it is written, bound to the connection it was meant for. */
type Sent = { ws: WebSocket; run: () => void };

/**
 * What was written is still the frame the hook belongs to: a result over the size limit goes out as a
 * `too_large` error instead, and the success it replaced never reached the server.
 */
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
  /** Installed executors; without it, looks for `claude`, `codex`, and registered ACP presets. */
  executors?: HarnessExecutor[];
  /** The agent's browser; without it, uses the Chrome/Chromium of this environment if it finds one. */
  browser?: BrowserDriver | null;
  /** For tests: name resolver of the browser proxy and an accepted self-signed certificate. */
  browserTest?: Pick<CdpBrowserOptions, "resolve" | "insecureTls">;
  log?: (line: string) => void;
  /** For tests: CLI executables (a fake in place of the real one). */
  bins?: Partial<CliBins>;
  /** For tests: base wait of the backoff. */
  backoffBaseMs?: number;
  /** How to start this runner's MCP server (the harness CLI starts that command). */
  mcpCommand?: string[];
  /** Sandbox of the agent's processes; without it, opens `srt` (or the off one, if the config asks). */
  sandbox?: CommandSandbox;
  /** For tests: the updater's public key, the bundle that would be swapped and the version this runner claims. */
  updatePublicKey?: string;
  bundlePath?: string | null;
  version?: string;
  /** Advertise opt-in `codeMode: true` local Code Mode capability (default true on 0.3.0). */
  codeMode?: boolean;
  /** For tests: the `validate.run` sandbox; without it, opens this environment's on first use. */
  validator?: Validator;
}

/** What every runner of this version does beyond the protocol; browser, codeMode and PTY depend on config/host. */
const FEATURES = [
  JOB_DENY_FEATURE,
  CODE_EVAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  VALIDATE_RUN_FEATURE,
  STAGING_OVERLAY_FEATURE,
  ACP_HARNESS_FEATURE,
];

/**
 * The ops a sector request may carry. The rest (the harness, which has no sector state yet, and `access.reduce`,
 * which is the environment's) refuse a sector rather than run outside it.
 */
const SECTOR_OPS: ReadonlySet<string> = new Set<RunnerOp>([
  "exec",
  "code.eval",
  "code.mode",
  "read",
  "write",
  "list",
  "job.start",
  "job.status",
  "job.cancel",
  "job.output",
  "secret.prepare",
  "secret.store",
  "secret.list",
  "secret.remove",
  "browser.open",
  "browser.act",
  "browser.inspect",
  "browser.close",
  "browser.policy",
  "live_view.start",
  "live_view.stop",
  "live_view.input",
  "validate.run",
  "staging.create",
  "staging.write",
  "staging.diff",
  "staging.promote",
  "staging.discard",
]);
/** The ops a sector runs as itself, with no agent on the request. */
const SECTOR_SELF_OPS: ReadonlySet<string> = new Set(SECTOR_PRINCIPAL_OPS);
const IDEMPOTENT: ReadonlySet<string> = new Set(IDEMPOTENT_OPS);
export const featuresOf = (hasBrowser: boolean, codeMode = true) => [
  ...(hasBrowser ? [BROWSER_GUARD_FEATURE, BROWSER_FILL_EXPECT_FEATURE] : []),
  ...FEATURES,
  ...(codeMode ? [CODE_MODE_FEATURE] : []),
  ...(ptyAvailable() ? [INTERACTIVE_TERMINAL_FEATURE] : []),
];

/** A runner without an installed update asks again only after this. */
const UPDATE_RETRY_MS = 30 * 60_000;

/** How often the runner checks the Claude Code and Codex login again. */
/**
 * What the runner knows of its secrets. `unknown`: it has not read them yet, or every read failed, or the read
 * is in progress; no text from outside goes. `empty`: read, and no agent has a secret. `known`: read, with the
 * masks of each agent (they only grow while the process lives, across reconnections).
 */
type MaskState =
  | { kind: "unknown" }
  | { kind: "empty" }
  | { kind: "known"; byAgent: ReadonlyMap<string, Masks>; all: Masks };

const heldKey = (frame: RunnerFrame) =>
  frame.type === "job.done" ? `job:${frame.job.jobId}` : frame.type === "cli.changed" ? "cli" : null;

const SECRETS_UNREAD = "The runner could not read its secrets yet; try again in a moment";

const CLI_CHECK_MS = 10 * 60_000;

type WsLike = WebSocket;

/** `POST /api/v1/runners/session`: the session and the new credential, or the error. */
const sessionAnswer = z.object({
  session: z.string().optional(),
  credential: z.string().optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
});

/** The only frames a connection takes before its welcome. */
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
  readonly cli: CliWatch;
  private readonly bridge: McpBridge;
  private readonly harnesses: Harnesses;
  private readonly toolCalls = new Map<string, (out: ToolOutcome) => void>();
  private cliSent = "";
  private cliCheckedAt = 0;
  agents: { id: string; handle: string; name: string }[] = [];
  /** What the runner knows of its secrets: the masks of every frame come from here (see MaskState). */
  private maskState: MaskState = { kind: "unknown" };
  /** The read of the masks in progress, which a request waits for before it runs. */
  private reading: Promise<void> | null = null;
  private readRetry: ReturnType<typeof setTimeout> | null = null;
  private readFailures = 0;
  /**
   * Frames that carry text from outside, held while the runner does not know its secrets, in order. `sent` is
   * the frame's hook for when it is written, kept only for the connection it was meant for (`ws`).
   */
  private heldFrames: { frame: RunnerFrame; masks: Masks; sent?: Sent }[] = [];
  /** This connection's hello went neutral: the real one goes on a new connection once the secrets are read. */
  private helloNeutral = false;
  private welcomeWaiters: (() => void)[] = [];
  private readonly executors: HarnessExecutor[] | null;
  private readonly browser: BrowserDriver | null;
  private sandbox: CommandSandbox;
  private readonly policy: PolicyContext;
  private sandboxReady: Promise<void>;
  /** A new version offered and not installed yet (it waits for the environment to have no work). */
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
    // Until the sandbox opens, nothing runs: the off one rejects `wrap` and the `unavailable` state does too.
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
    // Getter: the sandbox may reopen (the person turns it on or off in the CLI) without recreating jobs and harnesses.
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
  }

  private currentExecutors(): HarnessExecutor[] {
    if (this.executors) return this.executors;
    return [
      ...(which("claude") ? (["claude_code"] as const) : []),
      ...(which("codex") ? (["codex"] as const) : []),
      ...detectAcpExecutors({ bins: this.opts.bins, acp: this.config.acp }),
    ];
  }

  /**
   * Executors announced in `hello.executors`: keeps explicit test overrides, and otherwise omits ACP
   * executors whose binary failed product-identity detection (`cli[executor]` is absent).
   */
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

  /**
   * Every line the runner logs goes out masked with the secrets it knows (a path, a command, a server or
   * system message can carry a value); not knowing them yet, the line goes as the runner wrote it.
   */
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

  /**
   * Settled: the server accepted the connection whose hello carried the real state (not the neutral hello of a
   * runner that had not read its secrets yet, which the runner replaces with a new connection), and the
   * masks are read. What the server knows of this runner is then what the runner is.
   */
  private get settled() {
    return this.connected && !this.helloNeutral && this.maskState.kind !== "unknown";
  }

  /** For tests and for the CLI: resolves once the runner is settled with the server (see `settled`). */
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
    this.harnesses.close();
    this.bridge.close();
    await this.browser?.close().catch(() => {});
    this.secrets.lock();
    this.ws?.close(1000, "stopped");
    this.exit(reason);
  }

  /**
   * The one way out to the server: the frame is assembled in outbound.ts (every string masked with `masks`
   * and the secrets of every agent, cut to the schema, validated); a frame that cannot be made valid goes in
   * its minimal form, or not at all. `onSent` runs once the frame was written to this connection's socket: never
   * for a frame that did not go out, nor for a held one that goes out on another connection.
   */
  private send(frame: RunnerFrame, masks: Masks = [], onSent?: (() => void) | Sent): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const sent = typeof onSent === "function" ? { ws: this.ws, run: onSent } : onSent;
    const all = this.allMasks();
    if (all === null) {
      // Not knowing the secrets, no text from outside goes: a hello goes neutral, a pong as it is, the rest
      // waits for the read, in order.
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

  /**
   * Holds a frame until the secrets are read. Invariant: at most one held copy per job (a job.done) and one
   * CLI state (a cli.changed), however many times the runner reconnects and redelivers; a newer copy takes
   * the place of the older one, so the order of first arrival is kept.
   */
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

  /** Final rejection: stops trying and exits with the reason. */
  private rejected(reason: RejectReason, message: string) {
    this.log(`the server rejected this runner: ${message}`);
    if (reason === "outdated") {
      // Old version: tries the signed update; without it, exits asking to install again.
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

  /**
   * Trades the device credential for a single-use session. The answer carries the new credential,
   * written before the session is used: if the write fails, the old one still works on the next try.
   */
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
      // A runner that has not read its masks yet (it just started) sends no text from outside in the hello:
      // the CLI states and the pending jobs go after the welcome, masked (cli.changed, redeliver).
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
        // The rest of the pending jobs goes as job.done after the welcome (redeliver), in the journal's order.
        jobs: known ? this.helloJobs() : [],
        sandbox: this.sandbox.status(),
        ...(this.codeModeEnabled ? { codeMode: true } : {}),
        features: featuresOf(!!this.browser, this.codeModeEnabled),
      });
    };
    // Until the welcome of THIS connection the server has not proven who it is: only the welcome, a ping and a
    // rejection are taken; any other frame ends the connection without running anything.
    let welcomed = false;
    ws.onmessage = (ev) => {
      // A socket that is no longer the current one (a reconnection replaced it) runs nothing.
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
      void this.onFrame(frame).catch((err) => this.log(`frame failed: ${String(err)}`));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.secrets.lock();
      for (const c of this.inflight.values()) c.abort();
      this.terminals?.clear();
      this.failToolCalls();
      if (this.watchdog) clearTimeout(this.watchdog);
      if (this.stopped) return;
      this.retryLater();
    };
    ws.onerror = () => {
      // the close comes right after
    };
  }

  private armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.log("no word from the server; reconnecting");
      this.ws?.close(4000, "watchdog");
    }, this.heartbeatMs * 2);
  }

  private async onFrame(frame: ServerFrame) {
    switch (frame.type) {
      case "welcome":
        this.heartbeatMs = frame.heartbeatMs;
        this.saveAgents(frame.agents);
        await this.secrets.unlock(frame.storeKey, frame.runnerId);
        this.hadWelcome = true;
        await this.refreshMasks();
        if (frame.name !== this.config.name) this.saveConfig({ name: frame.name });
        this.log(`connected as ${frame.name}`);
        this.jobs.redeliver();
        // A hello sent without the CLI states (before any mask): they go now.
        if (this.cliSent === "") this.recheckCli();
        if (this.settled) for (const w of this.welcomeWaiters.splice(0)) w();
        if (frame.update && this.config.autoUpdate && newer(frame.update.version, this.version)) {
          this.pendingUpdate = frame.update.version;
          void this.tryUpdate();
        }
        return;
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
      case "harness.tool_result": {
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
    if (this.inflight.size >= MAX_INFLIGHT) return this.fail(id, { code: "internal", message: "busy" });
    const schema = opArgs[op as RunnerOp];
    const parsed = schema.safeParse(frame.args);
    if (!parsed.success)
      return this.fail(id, { code: "bad_request", message: parsed.error.issues[0]?.message ?? "" });
    if (frame.idempotencyKey && !IDEMPOTENT.has(op))
      return this.fail(id, { code: "bad_request", message: `${op} takes no idempotency key` });
    // A sector request runs only as what the server authorized: an agent of this runner's workspace, in an op
    // that keeps the sector's partition, or the sector itself (no agent) in a validation or a staging.
    const { scope } = frame;
    if (scope) {
      if (!frame.agent && !SECTOR_SELF_OPS.has(op))
        return this.fail(id, { code: "bad_request", message: `A sector request for ${op} needs an agent` });
      if (!SECTOR_OPS.has(op))
        return this.fail(id, { code: "not_allowed", message: `${op} does not run for a sector yet` });
      if (scope.workspaceId !== this.config.workspaceId)
        return this.fail(id, { code: "not_allowed", message: "This environment is not in that workspace" });
    }
    // An agent's id is a plain name (as its folder needs), never a `sector:` one: the ledger keys on it before any
    // folder is made, and must not hand an agent the sector's answers.
    if (frame.agent && !/^[a-zA-Z0-9_-]+$/.test(frame.agent.id))
      return this.fail(id, { code: "bad_request", message: "Invalid agent identity" });
    const principal: Principal | null = scope
      ? frame.agent
        ? { ...frame.agent, scope }
        : sectorPrincipal(scope)
      : frame.agent;
    const controller = new AbortController();
    this.inflight.set(id, controller);
    // The agent's secrets, for every frame this request sends.
    // Not knowing the secrets yet: the request waits for the read in progress, and is rejected if it fails.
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
    // The agent's secrets, for every frame this request sends (the last ones read if this read fails).
    const agentRef = frame.agent;
    const masks = agentRef ? await this.secrets.masks(agentRef).catch(() => this.masksOf(agentRef.id)) : [];
    // Invariant: a request aborted (the connection dropped, the server canceled) has no effect and gets no
    // answer. Checked here, after the last await before the op, and by each op before its own effect.
    if (controller.signal.aborted) {
      this.inflight.delete(id);
      return;
    }
    // The pieces of one text (a command's output, a harness turn's text) go through one flow each.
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
                // Drain any bytes buffered by the outbound StreamMasker strictly before closing the
                // terminal so live SSE subscribers receive the final tail prior to EOF.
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
      // The op's effects that only count once the server has the result (the browser's new numbers).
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

  /** An agent tool asked for by the harness: it runs on the server, which returns `harness.tool_result`. */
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

  /** The Claude Code/Codex login changed (logged in, logged out, switched to an API key): tells the server. */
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
        // Without a scope, the server's own stop (a kill switch, a canceled assignment) reaches any job.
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
        // Without a scope, the server's own delete takes the name out of every vault of the agent.
        const agent = this.needAgent(ctx.agent);
        return agent.scope
          ? this.secrets.remove(agent, args.name)
          : this.secrets.removeEverywhere(agent, args.name);
      }
      case "access.reduce":
        return { access: this.reduceAccess(args) };
      case "harness.turn":
        throw new RunnerError("bad_request", "harness.turn is handled before run()");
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

  /**
   * The running jobs first (only the hello reports them), then the ended ones, in the journal's order, while
   * they fit the hello's count and byte budget. The server finishes a task from the hello's snapshot, so a job
   * goes whole or not at all; the rest goes as job.done after the welcome.
   */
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

  /**
   * Reads the masks of every known agent's secrets (at the welcome, when a secret changes, again after a
   * failure) and adds them to what the runner knows. A read that fails leaves the state as it was: not
   * knowing stays not knowing (nothing from outside goes), knowing keeps the last list that was read; it is
   * tried again with a growing wait. The first read that works lets the held frames go, in order, and, when
   * this connection's hello went neutral, opens a new connection for the real one.
   */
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

  /**
   * The one place the masks change. Invariant: the list only grows while the process lives; a read joins what
   * is known (a union taken now, not from a copy made before the read's awaits), so reads that end out of
   * order never take a mask out, and a secret removed from the store stays masked until a restart.
   */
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

  /** The secrets are known for the first time: the held frames go, then the real hello on a new connection. */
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

  /** The masks of one agent the runner knows (for the jobs, which read them at each line). */
  masksOf(agentId: string): Masks {
    return this.maskState.kind === "known" ? (this.maskState.byAgent.get(agentId) ?? []) : [];
  }

  /** Every mask the runner knows; `null` while it does not know them. */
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

  /** The server only reduces (removing a folder or an agent, turning a tool off); allowing happens here in the environment. */
  private reduceAccess(
    input: { removeFolder: { path: string; agentId?: string } } | { disableTool: RunnerTool },
  ): RunnerAccess {
    this.reloadConfig();
    const access = reduceRunnerAccess(this.config.access, input);
    this.saveConfig({ access });
    this.send({ type: "access.changed", access });
    return access;
  }

  /** The CLI (`folders`, `tools`, `acp`, `pause`) changes the config on disk; the runner notices and tells the server. */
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

  /** No job, harness or request running: the bundle can be swapped and the runner restarted. */
  private idle(): boolean {
    return this.inflight.size === 0 && this.jobs.runningCount() === 0;
  }

  /**
   * Installs the offered version, if the signature and the version check out. `now`: the server rejected this
   * version, so it does not wait for the environment to be free (no work is coming anyway).
   */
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
