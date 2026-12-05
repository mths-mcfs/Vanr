// Copyright 2026 The agent-code-mode authors
// Licensed under the Apache License, Version 2.0 (see LICENSE-APACHE-2.0 and NOTICE).
//
// MODIFIED by the Vanr authors for Vanr Runner Local Code Mode:
// - Spawns a stripped-env isolated child running either unbundled `child.ts` (Bun) or the single-file bundle (`dist/vanr-runner.mjs` under Node 22+ or Bun), resolved strictly via `fileURLToPath`.
// - Awaits full OS child PID reap and settlement of any in-flight host call (including `bash` child processes) on every exit.
// - Applies runner `StreamMasker` masking on logs and errors BEFORE display truncation.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CODE_MODE_LOGS } from "@vanr/engine/runner-protocol";
// Side-effect import ensures Bun.build includes child.ts and the embedded QuickJS singlefile variant in the bundle.
import "./child";
import {
  type CallReply,
  CODE_MODE_CHILD_FLAG,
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
  type RunnerCodeTool,
  type SandboxLimits,
  type SandboxOutcome,
} from "./protocol";
import { ChildSession, killedOutcome } from "./session";
import { BoundedWriter } from "./writer";

export const DEFAULT_SANDBOX_MEMORY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SANDBOX_STACK_BYTES = 256 * 1024;
export const MAX_ALLOWED_CALLS = 200;

export interface RunnerCodeSandboxOptions {
  readonly maxCalls?: number;
  readonly maxLogBytes?: number;
  readonly maxLogEntries?: number;
  readonly maxLogLineChars?: number;
  readonly maxResultChars?: number;
  readonly maxArgsChars?: number;
  readonly stackBytes?: number;
  readonly maxPendingReplyBytes?: number;
  readonly maxReplyBytes?: number;
  readonly childEntry?: string;
  readonly onSpawn?: (pid: number) => void;
}

export interface RunnerCodeRunOptions {
  readonly timeoutMs: number;
  readonly memoryBytes?: number;
  readonly maxCalls?: number;
  readonly scratchDir: string;
  readonly cwd?: string;
  readonly signal: AbortSignal;
  readonly mask: (text: string) => string;
  readonly onCall: (tool: RunnerCodeTool, args: unknown, signal: AbortSignal) => Promise<CallReply>;
  readonly onLog: (level: LogLevel, text: string) => void;
}

export interface RunnerCodeRunOutcome {
  readonly outcome: SandboxOutcome;
  readonly calls: number;
  readonly truncated: boolean;
}

const DEFAULTS = {
  maxCalls: 64,
  maxLogBytes: 64 * 1024,
  maxLogEntries: MAX_CODE_MODE_LOGS,
  maxLogLineChars: 4_000,
  maxResultChars: 128 * 1024,
  maxArgsChars: 512 * 1024,
  stackBytes: DEFAULT_SANDBOX_STACK_BYTES,
  maxPendingReplyBytes: 4 * 1024 * 1024,
  maxReplyBytes: 16 * 1024 * 1024,
} as const;

const MAX_CHILD_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_DONE_ERROR_CHARS = MAX_WIRE_ERROR_NAME_CHARS + 2 * MAX_WIRE_ERROR_CHARS;
const MAX_START_BYTES = 6 * MAX_CODE_CHARS + 64 * 1024;

// Always use `fileURLToPath(import.meta.url)` — never `URL.pathname`, which breaks on accented or `%`-encoded paths.
const hereFile = fileURLToPath(import.meta.url);
const hereDir = dirname(hereFile);

/** Child script path: `child.ts` when running from source, or the single-file `.mjs` bundle itself. */
export function childEntryPath(): string {
  if (hereFile.endsWith(".ts")) return join(hereDir, "child.ts");
  return hereFile;
}

/** Minimal environment for the isolated QuickJS child process: never inherits host or runner secrets. */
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

/** Runtime-appropriate argv for launching the child under either Bun (`--no-env-file`) or Node 22+. */
export function childArgv(entry: string, isBun = typeof Bun !== "undefined"): string[] {
  return isBun ? ["--no-env-file", entry, CODE_MODE_CHILD_FLAG] : [entry, CODE_MODE_CHILD_FLAG];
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
 * Isolated QuickJS WASM sandbox running in a fresh child process per execution (Node 22+ or Bun).
 * Enforces memory/stack/call/byte/timeout caps, FIFO host execution, secret masking before truncation,
 * and awaited OS child PID reaping on every exit path.
 */
export class RunnerCodeSandbox {
  readonly #options: RunnerCodeSandboxOptions;

  constructor(options: RunnerCodeSandboxOptions = {}) {
    this.#options = options;
  }

  async run(code: string, opts: RunnerCodeRunOptions): Promise<RunnerCodeRunOutcome> {
    const startedAt = performance.now();
    if (opts.signal.aborted) {
      return {
        outcome: killedOutcome("the run was stopped before the script started"),
        calls: 0,
        truncated: false,
      };
    }

    const entry = this.#options.childEntry ?? childEntryPath();
    if (!isRegularFile(entry)) {
      return {
        outcome: {
          ok: false,
          kind: "killed",
          error: {
            name: "SandboxUnavailable",
            message: `QuickJS sandbox child entry not found at ${entry}`,
          },
        },
        calls: 0,
        truncated: false,
      };
    }

    const o = this.#options;
    const maxCalls = Math.min(MAX_ALLOWED_CALLS, positive(opts.maxCalls ?? o.maxCalls, DEFAULTS.maxCalls));
    const limits: SandboxLimits = {
      memoryBytes: positive(opts.memoryBytes, DEFAULT_SANDBOX_MEMORY_BYTES),
      stackBytes: positive(o.stackBytes, DEFAULTS.stackBytes),
      maxCalls,
      maxLogBytes: positive(o.maxLogBytes, DEFAULTS.maxLogBytes),
      maxLogLineChars: positive(o.maxLogLineChars, DEFAULTS.maxLogLineChars),
      maxResultChars: positive(o.maxResultChars, DEFAULTS.maxResultChars),
      maxArgsChars: positive(o.maxArgsChars, DEFAULTS.maxArgsChars),
    };
    const timeoutMs = positive(opts.timeoutMs, 1);
    const deadline = startedAt + timeoutMs;
    const wireLogLineChars = maxWireLogLineChars(limits.maxLogLineChars);
    const maxFrameBytes =
      6 * Math.max(limits.maxArgsChars, limits.maxResultChars, wireLogLineChars, MAX_DONE_ERROR_CHARS) +
      64 * 1024;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, childArgv(entry), {
        env: childEnv(),
        cwd: opts.cwd ?? hereDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      return {
        outcome: killedOutcome(`could not start the sandbox process: ${opts.mask(errorMessage(err))}`),
        calls: 0,
        truncated: false,
      };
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
      return {
        outcome: killedOutcome("the sandbox process has no stdio pipes"),
        calls: 0,
        truncated: false,
      };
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

    const maxLogEntries = Math.min(MAX_CODE_MODE_LOGS, positive(o.maxLogEntries, DEFAULTS.maxLogEntries));
    let displayLogBytes = 0;
    let displayLogEntries = 0;
    let displayLogCapped = false;
    let truncated = false;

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
        onLog: (level, rawText) => {
          if (displayLogCapped) return;
          // Enforce wire log-entry count cap before storing so the runner never violates `codeModeResult`.
          if (displayLogEntries >= maxLogEntries) {
            displayLogCapped = true;
            truncated = true;
            opts.onLog(
              "warn",
              `[console output truncated: the limit of ${maxLogEntries} log entries was reached]`,
            );
            return;
          }
          // Mask secrets BEFORE applying display line/byte truncation so no secret fragment survives a cut.
          const masked = opts.mask(rawText);
          let text = masked;
          if (masked === OMITTED_LOG_SENTINEL) {
            truncated = true;
          } else if (masked.length > limits.maxLogLineChars) {
            truncated = true;
            text = `${masked.slice(0, limits.maxLogLineChars)}... [truncated]`;
          }
          const bytes = Buffer.byteLength(text, "utf8") + 1;
          if (displayLogBytes + bytes > limits.maxLogBytes) {
            displayLogCapped = true;
            truncated = true;
            opts.onLog(
              "warn",
              `[console output truncated: the limit of ${limits.maxLogBytes} bytes was reached]`,
            );
            return;
          }
          displayLogBytes += bytes;
          displayLogEntries += 1;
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
        scratchDir: opts.scratchDir,
        limits,
      };
      const start = Buffer.from(`${JSON.stringify(startPayload)}\n`, "utf8");
      if (start.length > MAX_START_BYTES) active.kill(`the script is larger than ${MAX_START_BYTES} bytes`);
      else writer.writeStart(start);
    }

    try {
      const outcome = await active.outcome;
      if (!childClosed && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      await Promise.allSettled([childReaped, active.settleInFlight()]);
      if (outcome.ok) return { outcome, calls: active.callCount, truncated };
      const rawName = opts.mask(outcome.error.name);
      const rawMsg = opts.mask(outcome.error.message);
      const rawStack = outcome.error.stack === undefined ? undefined : opts.mask(outcome.error.stack);
      const name = rawName.slice(0, MAX_ERROR_NAME_CHARS);
      const message = rawMsg.slice(0, MAX_ERROR_CHARS);
      const stack = rawStack?.slice(0, MAX_ERROR_CHARS);
      if (
        name.length < rawName.length ||
        message.length < rawMsg.length ||
        (rawStack !== undefined && stack !== undefined && stack.length < rawStack.length)
      ) {
        truncated = true;
      }
      return {
        outcome: {
          ok: false,
          kind: outcome.kind,
          error: stack === undefined ? { name, message } : { name, message, stack },
        },
        calls: active.callCount,
        truncated,
      };
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
    }
  }
}
