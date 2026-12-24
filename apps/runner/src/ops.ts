// File and command ops the server asks for. Each one gets the agent (to find its folder and its
// secrets) and returns the protocol result; an error becomes a RunnerError with the code.
import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type ApprovalPolicyFrame,
  type CodeEvalResult,
  type CodeModeResult,
  type ExecResult,
  type ListResult,
  type NetworkPolicyFrame,
  type ReadResult,
  type StagingManifestEntry,
  type StagingPromoteResult,
  TERMINAL_COLS_MAX,
  TERMINAL_COLS_MIN,
  TERMINAL_ROWS_MAX,
  TERMINAL_ROWS_MIN,
  type TerminalState,
  VALIDATE_RUN_DEFAULT_SECONDS,
  type ValidateRunResult,
} from "@vanr/engine/runner-protocol";
import { plainTerminal } from "@vanr/engine/terminal";
import {
  type Access,
  agentDir,
  inside,
  type Principal,
  protectedPath,
  RunnerError,
  real,
  WALK_MAX,
} from "./access";
import { cliEnv, noPlanEnv } from "./cli";
import { evaluate } from "./code-eval";
import { type CodeModeExtraOptions, runCodeMode } from "./code-mode";
import type { LedgerRun } from "./op-ledger";
import { killProcessTreeResult, type ProcessTreeKillResult, processGroupAlive } from "./process-tree";
import {
  type CommandSandbox,
  fsPolicy,
  isolated,
  type PolicyContext,
  SESSION_ENV,
  type Wrapped,
} from "./sandbox";
import { maskBytesPrefix, maskSecrets, type SecretStore, StreamMasker } from "./secrets";
import { StagingWorkspace } from "./staging";
import type { ValidateAssertion, Validator } from "./validate-run";

const OUTPUT_MAX = 2_000_000;
const STREAM_EVERY_MS = 100;
const STREAM_MAX = 1_000_000;
const READ_MAX = 5_000_000;
const LIST_MAX = 5000;

export interface InteractiveTerminalHandle {
  write(data: string): boolean;
  resize(cols: number, rows: number): boolean;
}

export interface OpContext {
  access: Access;
  secrets: SecretStore;
  sandbox: CommandSandbox;
  policy: PolicyContext;
  /** With `scope`: a sector request (see `Principal`). */
  agent: Principal | null;
  signal: AbortSignal;
  /** A chunk of streamed output (only when the server asked for it). */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Registers or clears an interactive PTY handle alongside its protocol acknowledgement state. */
  onTerminal?: (handle: InteractiveTerminalHandle | null, state: TerminalState) => void;
}

/**
 * Collects output up to the cap, keeping half from the start and half from the end. It masks before it
 * cuts: a secret that crosses the cap is replaced whole, never left half visible.
 */
class Capture {
  private head = "";
  private tail = "";
  private readonly mask: StreamMasker;
  cut = false;
  constructor(masks: [string, string][]) {
    this.mask = new StreamMasker(masks);
  }
  push(raw: string) {
    this.add(this.mask.push(raw));
  }
  private add(s: string) {
    if (!this.cut && this.head.length + s.length <= OUTPUT_MAX) {
      this.head += s;
      return;
    }
    if (!this.cut) {
      const room = OUTPUT_MAX / 2 - this.head.length;
      if (room > 0) this.head += s.slice(0, room);
      this.head = this.head.slice(0, OUTPUT_MAX / 2);
      this.cut = true;
    }
    this.tail = (this.tail + s).slice(-OUTPUT_MAX / 2);
  }
  /** The masked output, with what the mask still held. Call once, at the end. */
  text() {
    this.add(this.mask.end());
    return this.cut ? `${this.head}\n[… cut …]\n${this.tail}` : this.head;
  }
}

function blockedSecretFile(ctx: Pick<OpContext, "access" | "secrets" | "agent">, path: string) {
  if (!ctx.agent) return;
  const files = ctx.secrets.secretFiles(ctx.agent, ctx.access.agentRoot(ctx.agent));
  if (files.includes(path)) throw new RunnerError("bad_request", "Secret files are not readable by agents");
}

/**
 * The one check before any file leaves the agent's folders (read_file, the browser's upload): the path is
 * resolved to its real path (a symlink counts by its target) inside the agent's folder or one allowed for it,
 * is not one of the agent's secret files and is a file. Returns the real path to read.
 */
export function readableFile(
  ctx: Pick<OpContext, "access" | "secrets" | "agent">,
  requested: string,
): { path: string; size: number } {
  const path = ctx.access.resolve(ctx.agent, requested);
  blockedSecretFile(ctx, path);
  if (!existsSync(path)) throw new RunnerError("not_found", `${requested} does not exist`);
  const st = statSync(path);
  if (!st.isFile()) throw new RunnerError("bad_request", `${requested} is not a file`);
  return { path, size: st.size };
}

/** Without a policy from the server, no network. */
const NO_NETWORK: NetworkPolicyFrame = { mode: "off", domains: [] };

/** Domains the process takes to the proxy: none with the network off. */
export const domainsFor = (network: NetworkPolicyFrame) => (network.mode === "off" ? [] : network.domains);

/**
 * Starts an agent process inside the sandbox (or outside, if the person turned it off in this environment).
 * Returns the shell line and the wrapper, which reports the blocked hosts and releases the network list at the end.
 */
export async function sandboxed(
  ctx: Pick<OpContext, "sandbox" | "policy">,
  input: {
    command: string;
    readable: string[];
    writable: string[];
    liberated?: string[];
    denyRead?: string[];
    denyWrite?: string[];
    runnerInner?: { read: string[]; write: string[] };
    domains: string[];
    network: NetworkPolicyFrame;
    signal?: AbortSignal;
    /** Fail closed even when the environment configured `sandbox: off`. */
    requireSandbox?: boolean;
  },
): Promise<Wrapped | null> {
  const status = ctx.sandbox.status();
  if (status.state === "off") {
    if (input.requireSandbox)
      throw new RunnerError("sandbox_not_ready", status.reason ?? "Live OS sandbox is required");
    return null;
  }
  if (!isolated(status))
    throw new RunnerError("sandbox_not_ready", status.reason ?? "No sandbox in this environment");
  const { unchecked, ...fs } = fsPolicy(ctx.policy, input);
  const wrapped = await ctx.sandbox.wrap({
    command: input.command,
    fs,
    domains: input.domains,
    mode: input.network.mode,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return unchecked.length ? { ...wrapped, unchecked } : wrapped;
}

/** A note on stderr when a folder became read-only for having too many files to check. */
const uncheckedNote = (paths: readonly string[] = []) =>
  paths.length
    ? `[sandbox] ${paths.join(", ")} has more than ${WALK_MAX} entries, too many to check for git hooks and config; it is read-only for this command. Remove files you no longer need.\n`
    : "";

/**
 * Environment of an agent process: without the API keys or the Claude Code/Codex login of whoever
 * paired, without the sockets of the person's session (SSH key agent, D-Bus, X11) and with a TMPDIR in the
 * agent's folder (/tmp is read-only in the sandbox).
 */
export function agentEnv(
  root: string,
  add: { secrets?: Record<string, string>; internal?: Record<string, string>; tmpDir?: string },
): Record<string, string> {
  const tmp = add.tmpDir ?? join(root, ".tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const env = cliEnv({ secrets: add.secrets, internal: { TMPDIR: tmp, ...add.internal } });
  for (const k of SESSION_ENV) delete env[k];
  return env;
}

/** Bun's PTY (POSIX only): the command believes it is in a terminal and sends color and progress. */
export const ptyAvailable = () =>
  process.platform !== "win32" && typeof Bun !== "undefined" && "Terminal" in Bun;

export async function execOp(
  ctx: OpContext,
  args: {
    command: string;
    cwd?: string;
    timeoutSeconds?: number;
    network?: NetworkPolicyFrame;
    /** Live terminal: runs in a PTY of this size; without a PTY on the system, through pipes. */
    pty?: { cols: number; rows: number };
    /** Opt-in interactive PTY: keeps stdin open for keyboard takeover when no secrets are materialized. */
    interactive?: boolean;
    /** Grace window between SIGTERM and SIGKILL on timeout/abort (defaults to 3000 ms). */
    killGraceMs?: number;
    /** Require live OS sandbox isolation even if `sandbox: off` is set in the environment. */
    requireSandbox?: boolean;
    /** Extra readable directories to mount into the sandbox (e.g. isolated Code Mode scratchDir). */
    extraReadable?: string[];
    /** Explicit writable directories overriding the default workspace folders. */
    writable?: string[];
    /** Additional read-denied paths enforced by the OS sandbox. */
    denyRead?: string[];
    /** Additional write-denied paths enforced by the OS sandbox. */
    denyWrite?: string[];
    /** Explicit TMPDIR override (avoids touching `<agentRoot>/.tmp` when isolated scratch is used). */
    tmpDir?: string;
  },
): Promise<ExecResult> {
  ctx.access.requireTool("commands");
  // Every sector command runs in the live sandbox, even where the person turned it off.
  const requireSandbox = args.requireSandbox === true || !!ctx.agent?.scope;
  const root = ctx.access.agentRoot(ctx.agent);
  const extraReadable = (args.extraReadable ?? []).map((p) => real(p));
  let cwd = root;
  if (args.cwd) {
    const candidate = real(args.cwd);
    if (extraReadable.some((dir) => inside(candidate, dir))) cwd = candidate;
    else cwd = ctx.access.resolve(ctx.agent, args.cwd);
  }
  if (!existsSync(cwd)) throw new RunnerError("not_found", `${args.cwd} does not exist`);
  if (!statSync(cwd).isDirectory()) throw new RunnerError("bad_request", `${args.cwd} is not a folder`);
  const network = args.network ?? NO_NETWORK;
  const folders = [root, ...ctx.access.foldersFor(ctx.agent)];
  const wrapped = await sandboxed(ctx, {
    command: args.command,
    readable: [...folders, ...extraReadable],
    writable: args.writable ?? folders,
    liberated: folders.slice(1),
    // Without an agent the root is the work folder itself, already the whole reach.
    denyRead: [...(args.denyRead ?? []), ...(ctx.agent ? [ctx.access.workRoot()] : [])],
    denyWrite: args.denyWrite,
    domains: domainsFor(network),
    network,
    signal: ctx.signal,
    requireSandbox,
  });
  const secrets = ctx.agent
    ? await ctx.secrets.materialize(ctx.agent, root, ctx.signal).catch((err) => {
        wrapped?.release();
        throw err;
      })
    : { env: {}, masks: [] as [string, string][], release: () => {} };
  // Aborted while preparing (the sandbox, the secrets): no process starts.
  if (ctx.signal.aborted) {
    secrets.release();
    wrapped?.release();
    throw new RunnerError("canceled", "Canceled");
  }
  const started = Date.now();
  const timeoutMs = (args.timeoutSeconds ?? 60) * 1000;
  try {
    return await new Promise<ExecResult>((resolve) => {
      const env = agentEnv(root, {
        secrets: secrets.env,
        internal: noPlanEnv(root),
        tmpDir: args.tmpDir,
      });
      // With secrets, no PTY: colors in a terminal can split a secret with escape sequences, which the live masking
      // reads as plain text and wouldn't recognize. Piped, programs print it whole and the masking holds.
      const pty = args.pty && ptyAvailable() && secrets.masks.length === 0 ? args.pty : null;
      const interactive = Boolean(args.interactive && pty && secrets.masks.length === 0);
      let terminalOpen = false;
      let inputOpen = false;
      const closeTerminal = (reason: TerminalState["reason"] = "exited") => {
        inputOpen = false;
        if (!terminalOpen) return;
        terminalOpen = false;
        ctx.onTerminal?.(null, { state: "closed", interactive: false, reason });
      };
      if (args.interactive && !interactive) {
        const reason: TerminalState["reason"] =
          secrets.masks.length > 0 ? "secrets" : !ptyAvailable() ? "unsupported" : "pipe";
        ctx.onTerminal?.(null, { state: "closed", interactive: false, reason });
      }
      const out = new Capture(secrets.masks);
      const err = new Capture(secrets.masks);
      let streamed = 0;
      let pending: { stream: "stdout" | "stderr"; chunk: string }[] = [];
      // One mask per stream: a secret cut between two pieces of the same stream is held, not sent.
      const live = { stdout: new StreamMasker(secrets.masks), stderr: new StreamMasker(secrets.masks) };
      const emit = (stream: "stdout" | "stderr", masked: string) => {
        if (!ctx.onOutput || !masked || streamed >= STREAM_MAX) return;
        const chunk = masked.slice(0, STREAM_MAX - streamed);
        streamed += chunk.length;
        ctx.onOutput(stream, chunk);
      };
      let timedOut = false;
      let canceled = false;
      const flush = () => {
        if (!ctx.onOutput || pending.length === 0) return;
        for (const p of pending) emit(p.stream, live[p.stream].push(p.chunk));
        pending = [];
      };
      const flusher = setInterval(flush, STREAM_EVERY_MS);
      let pid: number | undefined;
      let killOne: (signal: NodeJS.Signals) => void = () => {};
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const kill = (signal: NodeJS.Signals): ProcessTreeKillResult => {
        try {
          if (!pid) return { delivered: false, terminal: false };
          const result = killProcessTreeResult(pid, signal);
          if (!result.delivered) {
            killOne(signal);
            return { delivered: true, terminal: process.platform === "win32" || signal === "SIGKILL" };
          }
          return result;
        } catch {
          // already exited
          return { delivered: false, terminal: false };
        }
      };
      const stop = () => {
        const result = kill("SIGTERM");
        if (result.terminal || process.platform === "win32" || killTimer) return;
        killTimer = setTimeout(() => {
          killTimer = null;
          kill("SIGKILL");
        }, args.killGraceMs ?? 3000);
        killTimer.unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        inputOpen = false;
        closeTerminal("timeout");
        stop();
      }, timeoutMs);
      const onAbort = () => {
        canceled = true;
        closeTerminal("exited");
        stop();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const data = (stream: "stdout" | "stderr", s: string) => {
        (stream === "stdout" ? out : err).push(s);
        if (ctx.onOutput) pending.push({ stream, chunk: s });
      };
      const close = (code: number | null) => {
        inputOpen = false;
        clearTimeout(timer);
        if (killTimer && (pid === undefined || !processGroupAlive(pid))) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        clearInterval(flusher);
        ctx.signal.removeEventListener("abort", onAbort);
        flush();
        // What the masks still held goes out at the end, masked, BEFORE closing the terminal stream
        // so live interactive subscribers receive the final PTY output tail before SSE EOF.
        emit("stdout", live.stdout.end());
        emit("stderr", live.stderr.end());
        closeTerminal(timedOut ? "timeout" : "exited");
        const stdout = out.text();
        resolve({
          exitCode: timedOut ? 124 : canceled ? 130 : code,
          // In a PTY the output comes with color and `\r`: the model reads the clean version, masked again
          // (a secret split by an escape sequence only shows once the sequence is gone); the person saw the raw.
          stdout: pty ? maskSecrets(plainTerminal(stdout), secrets.masks) : stdout,
          stderr: uncheckedNote(wrapped?.unchecked) + err.text(),
          truncated: out.cut || err.cut,
          timedOut,
          durationMs: Date.now() - started,
          blocked: network.mode === "allowlist" ? (wrapped?.blocked() ?? []).slice(0, 50) : [],
        });
      };
      if (pty) {
        // Non-interactive commands close stdin (`</dev/null`), as with pipes: what asks a question gets EOF
        // instead of waiting for the timeout. Opted-in interactive commands keep PTY stdin open for takeover
        // and disable PTY line-discipline echo before advertising readiness so typed keystrokes never echo
        // into runner output streams or persisted run_events.
        const PTY_READY_MARKER = "\x1b_vanr:pty-ready\x1b\\";
        const shellCommand = interactive
          ? `stty -echo 2>/dev/null || true; printf '\\033_vanr:pty-ready\\033\\\\'; ${wrapped?.command ?? args.command}`
          : `exec </dev/null; ${wrapped?.command ?? args.command}`;
        const decoder = new TextDecoder();
        let drained = () => {};
        const ended = new Promise<void>((r) => {
          drained = r;
        });
        let readySeen = !interactive;
        let readyNotified = false;
        let readyBuf = "";
        let pendingHandle: InteractiveTerminalHandle | null = null;
        const notifyReadyIfPossible = () => {
          if (!interactive || !readySeen || readyNotified || !pendingHandle || !terminalOpen) return;
          readyNotified = true;
          ctx.onTerminal?.(pendingHandle, { state: "ready", interactive: true, reason: "pty" });
        };
        const pushPtyChunk = (chunk: string) => {
          if (!chunk) return;
          if (!readySeen) {
            readyBuf += chunk;
            const idx = readyBuf.indexOf(PTY_READY_MARKER);
            if (idx === -1) return;
            const before = readyBuf.slice(0, idx);
            const after = readyBuf.slice(idx + PTY_READY_MARKER.length);
            readyBuf = "";
            readySeen = true;
            notifyReadyIfPossible();
            if (before) data("stdout", before);
            if (after) data("stdout", after);
            return;
          }
          data("stdout", chunk);
        };
        let proc: Bun.Subprocess;
        try {
          proc = Bun.spawn(["/bin/sh", "-c", shellCommand], {
            cwd,
            env: { ...env, TERM: "xterm-256color", COLUMNS: String(pty.cols), LINES: String(pty.rows) },
            terminal: {
              cols: pty.cols,
              rows: pty.rows,
              data: (_t, bytes) => pushPtyChunk(decoder.decode(bytes, { stream: true })),
              exit: () => drained(),
            },
          });
        } catch (e) {
          if (interactive) ctx.onTerminal?.(null, { state: "closed", interactive: false, reason: "pipe" });
          err.push(String(e));
          close(null);
          return;
        }
        pid = proc.pid;
        killOne = (signal) => proc.kill(signal);
        if (interactive) {
          const term = proc.terminal;
          if (term) {
            terminalOpen = true;
            inputOpen = true;
            pendingHandle = {
              write(chunk) {
                if (
                  !inputOpen ||
                  !terminalOpen ||
                  !readySeen ||
                  ctx.signal.aborted ||
                  secrets.masks.length > 0
                )
                  return false;
                try {
                  term.write(chunk);
                  return true;
                } catch {
                  return false;
                }
              },
              resize(cols, rows) {
                if (
                  !inputOpen ||
                  !terminalOpen ||
                  !readySeen ||
                  ctx.signal.aborted ||
                  secrets.masks.length > 0
                )
                  return false;
                const clampedCols = Math.max(
                  TERMINAL_COLS_MIN,
                  Math.min(TERMINAL_COLS_MAX, Math.trunc(cols)),
                );
                const clampedRows = Math.max(
                  TERMINAL_ROWS_MIN,
                  Math.min(TERMINAL_ROWS_MAX, Math.trunc(rows)),
                );
                try {
                  term.resize(clampedCols, clampedRows);
                  return true;
                } catch {
                  return false;
                }
              },
            };
            notifyReadyIfPossible();
          } else {
            ctx.onTerminal?.(null, { state: "closed", interactive: false, reason: "pipe" });
          }
        }
        void proc.exited.then(async (code) => {
          // Stop accepting stdin/resize immediately on exit, but keep the terminal state open until
          // all buffered PTY output is drained and flushed to the server.
          inputOpen = false;
          // What the terminal still had buffered arrives before the end; a background process that holds the
          // terminal doesn't hold the result.
          await Promise.race([ended, new Promise<void>((resolve) => setTimeout(resolve, 200))]);
          const rest = decoder.decode();
          if (rest) pushPtyChunk(rest);
          if (!readySeen && readyBuf) {
            const flushed = readyBuf.replaceAll(PTY_READY_MARKER, "");
            readyBuf = "";
            readySeen = true;
            if (flushed) data("stdout", flushed);
          }
          proc.terminal?.close();
          close(proc.signalCode ? null : code);
        });
        return;
      }
      const plan = wrapped
        ? { file: "/bin/sh", args: ["-c", wrapped.command], detached: true }
        : process.platform === "win32"
          ? {
              file: process.env.ComSpec || "cmd.exe",
              args: ["/d", "/s", "/c", args.command],
              detached: false,
            }
          : { file: "/bin/sh", args: ["-c", args.command], detached: true };
      const child = spawn(plan.file, plan.args, {
        cwd,
        env,
        detached: plan.detached,
        stdio: ["ignore", "pipe", "pipe"],
      });
      pid = child.pid;
      killOne = (signal) => child.kill(signal);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (s: string) => data("stdout", s));
      child.stderr.on("data", (s: string) => data("stderr", s));
      child.on("close", close);
      child.on("error", (e) => {
        err.push(String(e));
      });
    });
  } finally {
    secrets.release();
    wrapped?.release();
  }
}

const looksBinary = (buf: Buffer) => {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
};

/** The masks of the agent's secrets (none without an agent, or while the secrets are locked). */
const masksOf = (ctx: OpContext) => (ctx.agent ? ctx.secrets.masks(ctx.agent) : Promise.resolve([]));

export async function codeEvalOp(
  ctx: OpContext,
  args: { code: string; timeoutSeconds: number },
  masks: () => [string, string][],
): Promise<CodeEvalResult> {
  ctx.access.requireTool("commands");
  return evaluate({
    code: args.code,
    timeoutMs: args.timeoutSeconds * 1000,
    masks,
    signal: ctx.signal,
  });
}

export async function codeModeOp(
  ctx: OpContext,
  args: {
    code: string;
    timeoutSeconds: number;
    policy?: ApprovalPolicyFrame;
    network?: NetworkPolicyFrame;
    maxCalls?: number;
  },
  masks: () => [string, string][],
  extra?: CodeModeExtraOptions,
): Promise<CodeModeResult> {
  return runCodeMode(ctx, args, masks, extra);
}

export async function readOp(ctx: OpContext, args: { path: string; maxBytes?: number }): Promise<ReadResult> {
  ctx.access.requireActive();
  const { path, size } = readableFile(ctx, args.path);
  const max = Math.min(args.maxBytes ?? READ_MAX, READ_MAX);
  const all = readFileSync(path);
  // Masked before the cut, in every byte form of a secret (UTF-8 and its escaped forms, UTF-16, Latin-1):
  // what comes back is the start of the mask of the whole file, so a cut never leaves part of a secret.
  // Text and binary alike: a real binary that holds a secret comes back changed.
  const { bytes: buf, truncated } = maskBytesPrefix(all, await masksOf(ctx), max);
  const binary = looksBinary(buf);
  return {
    path: args.path,
    content: binary ? buf.toString("base64") : buf.toString("utf8"),
    encoding: binary ? "base64" : "utf8",
    size,
    truncated,
  };
}

export function writeOp(
  ctx: OpContext,
  args: { path: string; content: string; encoding: "utf8" | "base64"; append: boolean },
): { path: string; bytes: number } {
  ctx.access.requireActive();
  const path = ctx.access.resolve(ctx.agent, args.path);
  blockedSecretFile(ctx, path);
  if (path === ctx.access.agentRoot(ctx.agent))
    throw new RunnerError("bad_request", "Cannot write the folder itself");
  // The same rule as the sandbox: git hook, shell rc, config of a tool that runs outside it.
  const escalation = protectedPath(path, ctx.access.foldersFor(ctx.agent));
  if (escalation)
    throw new RunnerError("not_allowed", `${args.path} is protected (${escalation}); agents cannot write it`);
  if (existsSync(path) && statSync(path).isDirectory())
    throw new RunnerError("bad_request", `${args.path} is a folder`);
  const data =
    args.encoding === "base64" ? Buffer.from(args.content, "base64") : Buffer.from(args.content, "utf8");
  if (data.byteLength > READ_MAX) throw new RunnerError("too_large", "File is larger than 5 MB");
  mkdirSync(dirname(path), { recursive: true });
  // Aborted: nothing is written. The resolved file keeps its mode and owner.
  if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");
  // Node writes the whole buffer or throws (a size limit, a full disk, a quota): a short write is an error,
  // never a success, and the error says the file may be cut.
  try {
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        (args.append ? constants.O_APPEND : constants.O_TRUNC),
    );
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    const code = err instanceof Error && "code" in err ? String(err.code) : "error";
    if (code === "EACCES" || code === "EPERM") throw err;
    throw new RunnerError("internal", `${args.path} could not be written whole (${code}); it may be cut`);
  }
  return { path: args.path, bytes: data.byteLength };
}

export async function listOp(ctx: OpContext, args: { path: string }): Promise<ListResult> {
  ctx.access.requireActive();
  const path = ctx.access.resolve(ctx.agent, args.path);
  if (!existsSync(path)) throw new RunnerError("not_found", `${args.path} does not exist`);
  if (!statSync(path).isDirectory()) throw new RunnerError("bad_request", `${args.path} is not a folder`);
  const hidden = new Set(
    ctx.agent ? ctx.secrets.secretFiles(ctx.agent, ctx.access.agentRoot(ctx.agent)) : [],
  );
  const names = readdirSync(path).sort();
  // A file name can carry a secret's value too (`touch "$TOKEN"`).
  const masks = await masksOf(ctx);
  const entries: ListResult["entries"] = [];
  for (const name of names) {
    if (entries.length >= LIST_MAX) break;
    const full = join(path, name);
    if (hidden.has(full)) continue;
    const st = lstatSync(full);
    entries.push({
      name: maskSecrets(name, masks),
      kind: st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
      size: st.isFile() ? st.size : 0,
    });
  }
  return { path: args.path, entries, truncated: names.length > entries.length + hidden.size };
}

// ---- validate.run and staging ----

const DIFF_MAX = 200_000;

function needAgent(ctx: Pick<OpContext, "agent">): Principal {
  if (!ctx.agent) throw new RunnerError("bad_request", "This op needs an agent");
  return ctx.agent;
}

/** The folder a validation or a staging works on: the agent's own, or `path`, one of its folders. */
function workFolder(ctx: OpContext, path?: string): string {
  const dir = path ? ctx.access.resolve(ctx.agent, path) : ctx.access.agentRoot(ctx.agent);
  if (!existsSync(dir)) throw new RunnerError("not_found", `${path} does not exist`);
  if (!statSync(dir).isDirectory()) throw new RunnerError("bad_request", `${path} is not a folder`);
  return dir;
}

export async function validateRunOp(
  ctx: OpContext,
  args: {
    argv: string[];
    path?: string;
    env?: Record<string, string>;
    assertions?: ValidateAssertion[];
    timeoutSeconds?: number;
  },
  run: { home: string; validator: () => Promise<Validator>; masks: [string, string][] },
): Promise<ValidateRunResult> {
  ctx.access.requireTool("commands");
  const agent = needAgent(ctx);
  const root = workFolder(ctx, args.path);
  const validator = await run.validator();
  const r = await validator.run({
    root,
    argv: args.argv,
    // Outside every work folder, and one per agent and sector.
    workDir: join(run.home, "validate", agentDir(agent)),
    secretPaths: ctx.secrets.secretFiles(agent, ctx.access.agentRoot(agent)),
    secretMasks: run.masks,
    env: args.env,
    assertions: args.assertions,
    timeoutMs: (args.timeoutSeconds ?? VALIDATE_RUN_DEFAULT_SECONDS) * 1000,
    signal: ctx.signal,
  });
  const { sha256, files, bytes, intact, excluded } = r.snapshot;
  return {
    ...r,
    assertions: r.assertions.map((a) => ({ kind: a.kind, passed: a.passed })),
    snapshot: { sha256, files, bytes, intact, excluded: excluded.length },
  };
}

/** The agent's stagings for this scope, in the runner folder: another sector's id finds nothing here. */
const stagingsOf = (home: string, agent: Principal) => join(home, "staging", agentDir(agent));

export function stagingCreateOp(
  ctx: OpContext,
  args: { path?: string },
  home: string,
): { stagingId: string } {
  ctx.access.requireActive();
  const agent = needAgent(ctx);
  const target = workFolder(ctx, args.path);
  const staging = StagingWorkspace.create({ target, parent: stagingsOf(home, agent) });
  return { stagingId: basename(staging.dir) };
}

/** Opens one of the agent's stagings; its folder must still be one the agent may use. */
function openStaging(ctx: OpContext, home: string, stagingId: string): StagingWorkspace {
  const staging = StagingWorkspace.open(join(stagingsOf(home, needAgent(ctx)), stagingId));
  ctx.access.resolve(ctx.agent, staging.target);
  return staging;
}

/**
 * The same checks as `write` for the live path a staged file lands on: inside the agent's folders, not one of
 * its secret files, not a path that runs outside the sandbox (git hooks, shell rc, tool config).
 */
function stageable(ctx: OpContext, staging: StagingWorkspace, rel: string): void {
  const lexical = join(staging.target, rel);
  if (!inside(lexical, staging.target))
    throw new RunnerError("outside_work_dir", `${rel} leaves the staging's folder`);
  const live = ctx.access.resolve(ctx.agent, lexical);
  blockedSecretFile(ctx, live);
  const folders = ctx.access.foldersFor(ctx.agent);
  const escalation = protectedPath(lexical, folders) ?? protectedPath(live, folders);
  if (escalation)
    throw new RunnerError("not_allowed", `${rel} is protected (${escalation}); agents cannot write it`);
}

export function stagingWriteOp(
  ctx: OpContext,
  args: { stagingId: string; path: string; content: string | null; encoding: "utf8" | "base64" },
  home: string,
): { path: string; staged: true } {
  ctx.access.requireActive();
  const staging = openStaging(ctx, home, args.stagingId);
  stageable(ctx, staging, args.path);
  if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");
  if (args.content === null) staging.remove(args.path);
  else staging.write(args.path, Buffer.from(args.content, args.encoding));
  return { path: args.path, staged: true };
}

export function stagingDiffOp(
  ctx: OpContext,
  args: { stagingId: string },
  home: string,
  masks: [string, string][],
): { manifest: StagingManifestEntry[]; diff: string; truncated: boolean } {
  ctx.access.requireActive();
  const staging = openStaging(ctx, home, args.stagingId);
  const diff = staging.diff(masks);
  return {
    manifest: staging.manifest(masks),
    diff: diff.slice(0, DIFF_MAX),
    truncated: diff.length > DIFF_MAX,
  };
}

/** A keyed request's part in the ledger (see `OpLedger`); none for a request without a key. */
type Keyed = Pick<LedgerRun, "key" | "resumed" | "mutating">;

/**
 * Finishes a promote the runner was stopped in the middle of; when that undid it (or there was none), promotes.
 * Every staged path is checked again first: the work folder may have changed since it was staged. A keyed retry
 * whose first run may have completed without its answer being kept gets back that run's answer, from the commit
 * journal begun under its key.
 */
export function stagingPromoteOp(
  ctx: OpContext,
  args: { stagingId: string },
  home: string,
  keyed?: Keyed,
): StagingPromoteResult {
  ctx.access.requireActive();
  const staging = openStaging(ctx, home, args.stagingId);
  const done = keyed?.resumed ? staging.committed(keyed.key) : null;
  if (done) return done;
  const recovered = staging.recover();
  if (recovered && recovered.status !== "rolled_back") return recovered;
  for (const entry of staging.manifest()) stageable(ctx, staging, entry.path);
  if (ctx.signal.aborted) throw new RunnerError("canceled", "Canceled");
  keyed?.mutating();
  return staging.promote({ signal: ctx.signal, ...(keyed ? { key: keyed.key } : {}) });
}

/**
 * A keyed retry whose first run got as far as removing the staging finds it gone: then it is discarded. A discard
 * removes only the staging's own folder in the runner's home and never touches the work folder, so it does not
 * need the staging's folder to still be one the principal may use: a sector whose folder grant was revoked, or
 * whose server-side cleanup scope opens no folder, still drops what it staged.
 */
export function stagingDiscardOp(
  ctx: OpContext,
  args: { stagingId: string },
  home: string,
  keyed?: Keyed,
): { discarded: true } {
  ctx.access.requireActive();
  let staging: StagingWorkspace;
  try {
    staging = StagingWorkspace.open(join(stagingsOf(home, needAgent(ctx)), args.stagingId));
  } catch (err) {
    if (keyed?.resumed && err instanceof RunnerError && err.code === "not_found") return { discarded: true };
    throw err;
  }
  keyed?.mutating();
  staging.discard();
  return { discarded: true };
}
