// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Server Code Mode:
// - Spawns a fresh Bun subprocess (`process.execPath`, `--no-env-file`) without Node's `allowedNodeEnvironmentFlags` check.
// - Resolves child entry and QuickJS-ng WASM binary explicitly via `fileURLToPath` / `createRequire` (never `URL.pathname`), failing closed if missing.
// - Awaits full OS child reap and in-flight host call settlement on every exit.
// - Enforces aggregate per-run and process-wide admission concurrency limits.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CallReply,
  errorMessage,
  type LogLevel,
  MAX_CODE_CHARS,
  MAX_ERROR_CHARS,
  MAX_ERROR_NAME_CHARS,
  MAX_WIRE_ERROR_CHARS,
  MAX_WIRE_ERROR_NAME_CHARS,
  maxWireLogLineChars,
  OMITTED_LOG_SENTINEL,
  type ParentMessage,
  type SandboxLimits,
  type SandboxOutcome,
  type ToolSummary,
} from "./protocol";
import { ChildSession, killedOutcome } from "./session";
import { BoundedWriter } from "./writer";

/** Default QuickJS WASM memory ceiling (64 MiB). */
export const DEFAULT_SANDBOX_MEMORY_BYTES = 64 * 1024 * 1024;
/** Default QuickJS stack cap (128 KiB). */
export const DEFAULT_SANDBOX_STACK_BYTES = 128 * 1024;

/** Per-run and process-wide concurrency limiter for `code_run` subprocesses. */
export class CodeRunAdmission {
  readonly #maxGlobal: number;
  readonly #maxPerRun: number;
  #activeGlobal = 0;
  readonly #activeByRun = new Map<string, number>();

  constructor(opts: { maxGlobal?: number; maxPerRun?: number } = {}) {
    this.#maxGlobal = positive(opts.maxGlobal, 8);
    this.#maxPerRun = positive(opts.maxPerRun, 1);
  }

  get activeGlobal(): number {
    return this.#activeGlobal;
  }

  activeForRun(runId: string): number {
    return this.#activeByRun.get(runId) ?? 0;
  }

  tryAcquire(runId: string): { ok: true; release: () => void } | { ok: false; reason: string } {
    if (this.#activeGlobal >= this.#maxGlobal) {
      return {
        ok: false,
        reason: `Too many code_run sandboxes are active concurrently (limit ${this.#maxGlobal}); try again shortly`,
      };
    }
    const forRun = this.#activeByRun.get(runId) ?? 0;
    if (forRun >= this.#maxPerRun) {
      return {
        ok: false,
        reason: `This run already has ${forRun} active code_run execution(s) (limit ${this.#maxPerRun})`,
      };
    }
    this.#activeGlobal++;
    this.#activeByRun.set(runId, forRun + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.#activeGlobal = Math.max(0, this.#activeGlobal - 1);
        const cur = (this.#activeByRun.get(runId) ?? 1) - 1;
        if (cur <= 0) this.#activeByRun.delete(runId);
        else this.#activeByRun.set(runId, cur);
      },
    };
  }
}

/** Shared server-wide admission limiter for `code_run` subprocesses. */
export const defaultCodeRunAdmission = new CodeRunAdmission({ maxGlobal: 8, maxPerRun: 1 });

/** Limits and process settings of `QuickJsSandbox`. Every field has a default. */
export interface QuickJsSandboxOptions {
  /** Maximum binding calls per run (counted before enqueueing, including refused calls). Default 50. */
  readonly maxCalls?: number;
  /** Maximum `describeTool(name)` lookups per run. Default 64. */
  readonly maxDescribeCalls?: number;
  /** Maximum console bytes per run. Default 64 KiB. */
  readonly maxLogBytes?: number;
  /** Maximum characters of one console line. Default 4,000. */
  readonly maxLogLineChars?: number;
  /** Maximum characters of the JSON return value. Default 64 KiB. */
  readonly maxResultChars?: number;
  /** Maximum characters of the JSON arguments of one call. Default 256 KiB. */
  readonly maxArgsChars?: number;
  /** QuickJS stack limit. Default 128 KiB. */
  readonly stackBytes?: number;
  /** Most bytes of binding results that may wait for the child to read them. Default 4 MiB. */
  readonly maxPendingReplyBytes?: number;
  /** Most bytes of binding results sent to the child in one run. Default 16 MiB. */
  readonly maxReplyBytes?: number;
  /** Override child entry path (for tests). */
  readonly childEntry?: string;
  /** Override QuickJS WASM artifact path (for missing-artifact tests). */
  readonly wasmPath?: string;
  /** Override QuickJS WASM path resolver (called lazily inside `run()`, for tests). */
  readonly resolveWasmPath?: () => string;
  /** Optional concurrency admission limiter. */
  readonly admission?: CodeRunAdmission;
  /** Called with the pid of each child process (tests use it to check the child is gone). */
  readonly onSpawn?: (pid: number) => void;
}

export interface SandboxRunOptions {
  readonly runId?: string;
  readonly timeoutMs: number;
  readonly memoryBytes?: number;
  readonly signal: AbortSignal;
  readonly tools?: readonly ToolSummary[];
  /** Optional redactor run on console logs and errors on the parent BEFORE display truncation. */
  readonly redact?: (text: string) => string;
  readonly onCall: (tool: string, args: unknown, signal: AbortSignal) => Promise<CallReply>;
  readonly onDescribe?: (tool: string) => CallReply;
  readonly onLog: (level: LogLevel, text: string) => void;
}

const DEFAULTS = {
  maxCalls: 50,
  maxDescribeCalls: 64,
  maxLogBytes: 64 * 1024,
  maxLogLineChars: 4_000,
  maxResultChars: 64 * 1024,
  maxArgsChars: 256 * 1024,
  stackBytes: DEFAULT_SANDBOX_STACK_BYTES,
  maxPendingReplyBytes: 4 * 1024 * 1024,
  maxReplyBytes: 16 * 1024 * 1024,
} as const;

/** Most bytes the child may send in one run (calls, logs and the outcome), unless one frame needs more. */
const MAX_CHILD_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * Upper bound on characters in a child `done` error frame (`name` <= 4,096, `message` <= 65,536, `stack` <= 65,536)
 * so small `maxArgsChars`/`maxResultChars`/`maxLogLineChars` still deliver unclipped script errors for parent redaction.
 */
const MAX_DONE_ERROR_CHARS = MAX_WIRE_ERROR_NAME_CHARS + 2 * MAX_WIRE_ERROR_CHARS;
/** Largest `start` message: the longest accepted script, JSON-escaped, plus tool summaries and limits. */
export const MAX_START_BYTES = 6 * MAX_CODE_CHARS + 128 * 1024;

// Always use `fileURLToPath(import.meta.url)` — NEVER `URL.pathname`, which leaves percent-encoding on accented paths.
const here = dirname(fileURLToPath(import.meta.url));
const moduleRequire = createRequire(fileURLToPath(import.meta.url));

/** The child entry: compiled `child.js` next to this file, or `child.ts` when running from source. */
export function childEntryPath(): string {
  const compiled = join(here, "child.js");
  return existsSync(compiled) ? compiled : join(here, "child.ts");
}

/** Explicitly resolves the matching QuickJS-ng WASM binary on disk without using `URL.pathname`. */
export function resolveQuickJsWasmPath(): string {
  return moduleRequire.resolve("@jitl/quickjs-ng-wasmfile-release-sync/wasm");
}

/**
 * Stripped minimal environment for the Bun child process: only safe locale (and Windows `SystemRoot` when on win32).
 * Never inherits `process.env` secrets such as API keys or `DATABASE_URL`.
 */
export function childEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  if (platform === "win32") {
    for (const key of ["SystemRoot", "SYSTEMROOT"]) {
      const value = parentEnv[key];
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

/** Bun CLI flags for launching the isolated sandbox child process. */
export function bunChildArgv(entry: string): string[] {
  return ["--no-env-file", entry];
}

function isRegularFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

/**
 * Isolated QuickJS-ng WASM sandbox running in a fresh Bun subprocess per invocation.
 * The child receives no server environment variables, dotenv loading is disabled (`--no-env-file`),
 * stdio is bounded with backpressure (`BoundedWriter`), calls execute strictly FIFO, and every exit
 * kills the child and awaits both full OS process reap and settlement of any in-flight host binding.
 */
export class QuickJsSandbox {
  readonly #options: QuickJsSandboxOptions;

  constructor(options: QuickJsSandboxOptions = {}) {
    this.#options = options;
  }

  async run(code: string, opts: SandboxRunOptions): Promise<SandboxOutcome> {
    const startedAt = performance.now();
    if (opts.signal.aborted) return killedOutcome("the run was stopped before the script started");

    // Resolve entry and QuickJS-ng WASM artifact lazily inside `run()` so a missing artifact
    // never breaks server startup or module import, and fails closed as `SandboxUnavailable`.
    const entry = this.#options.childEntry ?? childEntryPath();
    if (!isRegularFile(entry)) {
      return {
        ok: false,
        kind: "killed",
        error: {
          name: "SandboxUnavailable",
          message: `QuickJS sandbox child entry not found at ${entry}`,
        },
      };
    }
    let wasmPath: string;
    try {
      wasmPath = this.#options.wasmPath ?? (this.#options.resolveWasmPath ?? resolveQuickJsWasmPath)();
    } catch (err) {
      return {
        ok: false,
        kind: "killed",
        error: {
          name: "SandboxUnavailable",
          message: `QuickJS WASM artifact could not be resolved: ${errorMessage(err)}`,
        },
      };
    }
    if (!isRegularFile(wasmPath)) {
      return {
        ok: false,
        kind: "killed",
        error: {
          name: "SandboxUnavailable",
          message: `QuickJS WASM artifact not found at ${wasmPath}`,
        },
      };
    }

    const admission = this.#options.admission;
    const slot = admission ? admission.tryAcquire(opts.runId ?? "default") : null;
    if (slot && !slot.ok) {
      return {
        ok: false,
        kind: "killed",
        error: { name: "SandboxBusy", message: slot.reason },
      };
    }

    try {
      return await this.#runWithSlot(code, opts, startedAt, entry, wasmPath);
    } finally {
      slot?.release();
    }
  }

  async #runWithSlot(
    code: string,
    opts: SandboxRunOptions,
    startedAt: number,
    entry: string,
    wasmPath: string,
  ): Promise<SandboxOutcome> {
    const o = this.#options;
    const redact = opts.redact ?? ((s: string) => s);
    const limits: SandboxLimits = {
      memoryBytes: positive(opts.memoryBytes, DEFAULT_SANDBOX_MEMORY_BYTES),
      stackBytes: positive(o.stackBytes, DEFAULTS.stackBytes),
      maxCalls: positive(o.maxCalls, DEFAULTS.maxCalls),
      maxDescribeCalls: positive(o.maxDescribeCalls, DEFAULTS.maxDescribeCalls),
      maxLogBytes: positive(o.maxLogBytes, DEFAULTS.maxLogBytes),
      maxLogLineChars: positive(o.maxLogLineChars, DEFAULTS.maxLogLineChars),
      maxResultChars: positive(o.maxResultChars, DEFAULTS.maxResultChars),
      maxArgsChars: positive(o.maxArgsChars, DEFAULTS.maxArgsChars),
    };
    const timeoutMs = positive(opts.timeoutMs, 1);
    const deadline = startedAt + timeoutMs;
    // Each string field is bounded in characters; JSON escaping turns one character into at most 6 bytes.
    // Include wire log and error caps so tiny display limits still deliver full frames for parent-side redaction.
    const wireLogLineChars = maxWireLogLineChars(limits.maxLogLineChars);
    const maxFrameBytes =
      6 * Math.max(limits.maxArgsChars, limits.maxResultChars, wireLogLineChars, MAX_DONE_ERROR_CHARS) +
      64 * 1024;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, bunChildArgv(entry), {
        env: childEnv(),
        cwd: here,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      return killedOutcome(`could not start the sandbox process: ${errorMessage(err)}`);
    }

    let childClosed = false;
    let resolveReaped!: () => void;
    const childReaped = new Promise<void>((resolve) => {
      resolveReaped = () => {
        childClosed = true;
        resolve();
      };
    });
    child.once("close", resolveReaped);
    child.once("error", () => {
      // Only treat `error` as reaped when the process never spawned (`pid === undefined`); if it did spawn,
      // wait for `close` so `SIGKILL` still runs and the admission slot is never released while alive.
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        resolveReaped();
      }
    });

    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await childReaped;
      return killedOutcome("the sandbox process has no stdio pipes");
    }

    let session: ChildSession | undefined;
    const writer = new BoundedWriter(stdin, {
      maxPendingBytes: positive(o.maxPendingReplyBytes, DEFAULTS.maxPendingReplyBytes),
      maxTotalBytes: positive(o.maxReplyBytes, DEFAULTS.maxReplyBytes),
      deadline,
      onExpired: () => session?.timeOut(),
      onOverflow: (message) =>
        session?.finish({ ok: false, kind: "oom", error: { name: "ReplyBufferFull", message } }),
    });
    let displayLogBytes = 0;
    let displayLogCapped = false;
    const active = new ChildSession({
      limits,
      maxFrameBytes,
      maxTotalBytes: Math.max(MAX_CHILD_OUTPUT_BYTES, 2 * maxFrameBytes),
      deadline,
      timeoutMs,
      hooks: {
        onCall: (tool, args, callSignal) => {
          if (opts.signal.aborted || callSignal.aborted) {
            active.kill("the run was stopped");
            return Promise.resolve({
              ok: false,
              error: { name: "ToolError", code: "cancelled", message: "the run was stopped" },
            });
          }
          return opts.onCall(tool, args, callSignal);
        },
        onDescribe: opts.onDescribe,
        onLog: (level, rawText) => {
          if (displayLogCapped) return;
          // Redact BEFORE applying display line/byte truncation so no secret straddling a boundary survives.
          const redacted = redact(rawText);
          const text =
            redacted === OMITTED_LOG_SENTINEL
              ? redacted
              : redacted.length > limits.maxLogLineChars
                ? `${redacted.slice(0, limits.maxLogLineChars)}... [truncated]`
                : redacted;
          const bytes = Buffer.byteLength(text, "utf8") + 1;
          if (displayLogBytes + bytes > limits.maxLogBytes) {
            displayLogCapped = true;
            opts.onLog(
              "warn",
              `[console output truncated: the limit of ${limits.maxLogBytes} bytes was reached]`,
            );
            return;
          }
          displayLogBytes += bytes;
          opts.onLog(level, text);
        },
        send: (message) => void writer.writeJson(message),
        kill: () => {
          writer.close();
          stdin.destroy();
          if (!childClosed && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Child may already be gone.
            }
          }
        },
      },
    });
    session = active;

    // Listen for abort before any callback runs, then re-check: an abort during `onSpawn` must stop the run.
    const onAbort = (): void => active.kill("the run was stopped");
    opts.signal.addEventListener("abort", onAbort, { once: true });
    if (child.pid !== undefined) {
      try {
        o.onSpawn?.(child.pid);
      } catch (err) {
        active.kill(`onSpawn failed: ${errorMessage(err)}`);
      }
    }
    if (opts.signal.aborted) active.kill("the run was stopped before the script started");

    stdout.on("data", (chunk: Buffer) => active.feed(chunk));
    stderr.on("data", (chunk: Buffer) => active.stderr(chunk));
    stdin.on("error", () => undefined);
    child.on("error", (err) => active.kill(`sandbox process error: ${errorMessage(err)}`));
    child.on("close", (exitCode, signal) => active.exited(exitCode, signal));

    const timer = setTimeout(() => active.timeOut(), Math.max(0, deadline - performance.now()));
    if (!active.finished && !active.expired()) {
      const startPayload: ParentMessage = {
        type: "start",
        code,
        timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
        wasmPath,
        tools: opts.tools ?? [],
        limits,
      };
      const start = Buffer.from(`${JSON.stringify(startPayload)}\n`, "utf8");
      if (start.length > MAX_START_BYTES) active.kill(`the script is larger than ${MAX_START_BYTES} bytes`);
      else writer.writeStart(start);
    }

    try {
      const outcome = await active.outcome;
      // Ensure child is killed if not already exited, then AWAIT both OS child reap AND settlement of any in-flight call.
      if (!childClosed && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      await Promise.allSettled([childReaped, active.settleInFlight()]);
      if (outcome.ok) return outcome;
      // Redact error fields on the parent BEFORE applying display truncation (`MAX_ERROR_NAME_CHARS` / `MAX_ERROR_CHARS`).
      const name = redact(outcome.error.name).slice(0, MAX_ERROR_NAME_CHARS);
      const message = redact(outcome.error.message).slice(0, MAX_ERROR_CHARS);
      const stack =
        outcome.error.stack === undefined ? undefined : redact(outcome.error.stack).slice(0, MAX_ERROR_CHARS);
      return {
        ok: false,
        kind: outcome.kind,
        error: stack === undefined ? { name, message } : { name, message, stack },
      };
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
    }
  }
}
