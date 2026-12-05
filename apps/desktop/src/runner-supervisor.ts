// Embedded vanr-runner process supervisor.
// Enforces explicit pairing (D5-5: never silently auto-pairs), isolated allowlisted env,
// serialized lifecycle mutations (zero race / zero duplicate child spawns), runner exit-code
// semantics (0, 2, 3, 75, bounded crash backoff with circuit breaker), secret-redacted ring
// logging, and zero-orphan SIGTERM -> SIGKILL + awaited exit reap shutdown.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import { DesktopConfigError, ensurePrivateDir, readPrivateFile, validateServerUrl } from "./config.ts";
import { type LogEntry, LogRingBuffer, sanitizeLogLine } from "./log-buffer.ts";

export const RUNNER_HOME_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_HOME`;
export const RUNNER_AUTO_UPDATE_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_AUTO_UPDATE`;

export const RUNNER_EXIT_OK = 0;
export const RUNNER_EXIT_AUTH_REQUIRED = 2;
export const RUNNER_EXIT_OUTDATED = 3;
export const RUNNER_EXIT_UPDATED = 75;

const MAX_RUNNER_CONFIG_BYTES = 128 * 1024;
const DEFAULT_GRACEFUL_STOP_MS = 5_000;
const DEFAULT_PAIR_TIMEOUT_MS = 120_000;
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const DEFAULT_UPDATED_RESTART_DELAY_MS = 50;
const DEFAULT_STABLE_RUN_MS = 30_000;
const DEFAULT_MAX_CRASH_RESTARTS = 5;

const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SystemRoot",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "PATHEXT",
  "WINDIR",
];

export type RunnerState =
  | "stopped"
  | "unpaired"
  | "pairing"
  | "starting"
  | "running"
  | "restarting"
  | "stopping"
  | "auth_required"
  | "outdated"
  | "failed";

export interface RunnerPairingSummary {
  readonly serverUrl: string;
  readonly runnerId: string | null;
  readonly runnerName: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
}

export interface RunnerPairingInspection {
  readonly paired: boolean;
  readonly reason: "ok" | "missing" | "invalid" | "symlink_rejected";
  readonly summary: RunnerPairingSummary | null;
}

export interface RunnerStatus {
  readonly state: RunnerState;
  readonly paired: boolean;
  readonly pid: number | null;
  readonly serverUrl: string | null;
  readonly runnerId: string | null;
  readonly runnerName: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly lastExitCode: number | null;
  readonly lastSignal: string | null;
  readonly restartAttempt: number;
  readonly nextRestartAt: string | null;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

export interface PairPromptInfo {
  readonly userCode?: string;
  readonly verificationUrl?: string;
}

export interface PairRequest {
  readonly serverUrl: string;
  readonly code?: string;
  readonly name?: string;
  readonly workDir?: string;
  readonly exec?: boolean;
  readonly fresh?: boolean;
  readonly timeoutMs?: number;
  readonly onPrompt?: (info: PairPromptInfo) => void;
}

export interface PairResult {
  readonly paired: true;
  readonly serverUrl: string;
  readonly runnerId: string | null;
  readonly runnerName: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly userCode: string | null;
  readonly verificationUrl: string | null;
}

export type RunnerPairErrorCode = "invalid_input" | "timeout" | "failed" | "unpaired";

export class RunnerPairError extends Error {
  constructor(
    readonly code: RunnerPairErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RunnerPairError";
  }
}

export interface RunnerSupervisorOptions {
  readonly runnerHome: string;
  readonly runnerEntry?: string;
  readonly execPath?: string;
  readonly logBuffer?: LogRingBuffer;
  readonly autoUpdate?: boolean;
  readonly gracefulStopTimeoutMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly updatedRestartDelayMs?: number;
  readonly stableRunMs?: number;
  readonly maxCrashRestarts?: number;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly extraEnv?: Record<string, string>;
  readonly random?: () => number;
  readonly now?: () => number;
}

const runnerConfigFileSchema = z
  .object({
    server: z.string().trim().min(1).optional(),
    token: z.string().trim().min(1).optional(),
    runnerId: z.string().trim().min(1).optional(),
    name: z.string().optional(),
    workspaceId: z.string().optional(),
    workspaceName: z.string().optional(),
  })
  .passthrough();

interface ManagedExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError: Error | null;
}

interface ManagedChild {
  readonly child: ChildProcess;
  readonly pid: number | null;
  readonly detached: boolean;
  readonly startedAt: number;
  readonly exited: Promise<ManagedExit>;
  readonly streamsDone: Promise<void>;
  isExited(): boolean;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Inspects `runnerHome/config.json` without following symlinks and without returning secrets.
 * Requires a valid `server` URL and non-empty `token` to report `paired: true`.
 */
export function inspectRunnerPairing(runnerHome: string): RunnerPairingInspection {
  let rawText: string | null;
  try {
    rawText = readPrivateFile(runnerHome, join(runnerHome, "config.json"), MAX_RUNNER_CONFIG_BYTES);
  } catch (err) {
    if (err instanceof DesktopConfigError && err.code === "symlink_rejected") {
      return { paired: false, reason: "symlink_rejected", summary: null };
    }
    return { paired: false, reason: "invalid", summary: null };
  }

  if (rawText === null) {
    return { paired: false, reason: "missing", summary: null };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { paired: false, reason: "invalid", summary: null };
  }

  const parsed = runnerConfigFileSchema.safeParse(parsedJson);
  if (!parsed.success || !parsed.data.server || !parsed.data.token) {
    return { paired: false, reason: "invalid", summary: null };
  }

  let serverUrl: string;
  try {
    serverUrl = validateServerUrl(parsed.data.server);
  } catch {
    return { paired: false, reason: "invalid", summary: null };
  }

  return {
    paired: true,
    reason: "ok",
    summary: {
      serverUrl,
      runnerId: parsed.data.runnerId ?? null,
      runnerName: parsed.data.name?.trim() || null,
      workspaceId: parsed.data.workspaceId?.trim() || null,
      workspaceName: parsed.data.workspaceName?.trim() || null,
    },
  };
}

/** Builds a clean allowlisted environment for the embedded runner process without leaking arbitrary host secrets. */
export function buildRunnerEnv(options: {
  readonly runnerHome: string;
  readonly autoUpdate?: boolean;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly extraEnv?: Record<string, string>;
}): Record<string, string> {
  const source = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const val = source[key];
    if (typeof val === "string") {
      env[key] = val;
    }
  }
  if (options.extraEnv) {
    for (const [key, val] of Object.entries(options.extraEnv)) {
      if (typeof val === "string") env[key] = val;
    }
  }
  env[RUNNER_HOME_ENV] = options.runnerHome;
  env[RUNNER_AUTO_UPDATE_ENV] = options.autoUpdate ? "1" : "0";
  return env;
}

/** Resolves the runner entrypoint: explicit override, installed bundle, workspace bundle, or monorepo source. */
export function resolveRunnerEntry(runnerHome: string, explicitEntry?: string): string {
  if (explicitEntry) return resolve(explicitEntry);

  const installedBundle = join(runnerHome, `${PRODUCT.runnerName}.mjs`);
  if (existsSync(installedBundle)) return installedBundle;

  const monorepoDistBundle = resolve(import.meta.dir, "../../runner/dist", `${PRODUCT.runnerName}.mjs`);
  if (existsSync(monorepoDistBundle)) return monorepoDistBundle;

  return resolve(import.meta.dir, "../../runner/src/main.ts");
}

/** Computes bounded exponential backoff with ±20% jitter. */
export function computeCrashBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exp = Math.max(0, attempt - 1);
  const raw = Math.min(baseMs * 2 ** Math.min(exp, 20), maxMs);
  const clampedRand = Math.min(1, Math.max(0, random()));
  const factor = 0.8 + clampedRand * 0.4;
  return Math.max(10, Math.round(raw * factor));
}

function sendSignal(child: ManagedChild, signal: NodeJS.Signals): void {
  if (child.isExited()) return;
  const pid = child.pid;
  if (pid && child.detached && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return;
    }
  }
  try {
    child.child.kill(signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
      // Fallback if pid already exited between checks.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function validatePairInput(input: PairRequest): {
  serverUrl: string;
  code?: string;
  name?: string;
  workDir?: string;
  timeoutMs: number;
} {
  let serverUrl: string;
  try {
    serverUrl = validateServerUrl(input.serverUrl);
  } catch (err) {
    throw new RunnerPairError(
      "invalid_input",
      err instanceof Error ? err.message : "Invalid pairing server URL",
    );
  }

  let code: string | undefined;
  if (input.code !== undefined) {
    const trimmed = input.code.trim();
    if (
      trimmed.length < 4 ||
      trimmed.length > 64 ||
      trimmed.startsWith("-") ||
      hasControlChars(trimmed) ||
      !/^[A-Za-z0-9._·-]+$/.test(trimmed)
    ) {
      throw new RunnerPairError("invalid_input", "Pairing code contains invalid characters or length");
    }
    code = trimmed;
  }

  let name: string | undefined;
  if (input.name !== undefined) {
    const trimmed = input.name.trim();
    if (trimmed.length === 0 || trimmed.length > 80 || hasControlChars(trimmed)) {
      throw new RunnerPairError("invalid_input", "Runner name must be 1 to 80 printable characters");
    }
    name = trimmed;
  }

  let workDir: string | undefined;
  if (input.workDir !== undefined) {
    const trimmed = input.workDir.trim();
    if (trimmed.length === 0 || trimmed.includes("\0") || hasControlChars(trimmed)) {
      throw new RunnerPairError("invalid_input", "Work directory must be a valid non-empty path");
    }
    workDir = resolve(trimmed);
  }

  const rawTimeout = input.timeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(100, Math.min(600_000, Math.floor(rawTimeout)))
    : DEFAULT_PAIR_TIMEOUT_MS;

  return { serverUrl, code, name, workDir, timeoutMs };
}

export class RunnerSupervisor {
  readonly runnerHome: string;
  readonly logBuffer: LogRingBuffer;

  private readonly execPath: string;
  private readonly explicitRunnerEntry?: string;
  private readonly autoUpdate: boolean;
  private readonly gracefulStopTimeoutMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly updatedRestartDelayMs: number;
  private readonly stableRunMs: number;
  private readonly maxCrashRestarts: number;
  private readonly baseEnv?: Record<string, string | undefined>;
  private readonly extraEnv?: Record<string, string>;
  private readonly random: () => number;
  private readonly now: () => number;

  private active: ManagedChild | null = null;
  private opQueue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveCrashes = 0;
  private readonly listeners = new Set<(status: RunnerStatus) => void>();
  private currentStatus: RunnerStatus;

  constructor(options: RunnerSupervisorOptions) {
    this.runnerHome = resolve(options.runnerHome);
    this.explicitRunnerEntry = options.runnerEntry;
    this.execPath = options.execPath ?? process.execPath;
    this.logBuffer = options.logBuffer ?? new LogRingBuffer();
    this.autoUpdate = options.autoUpdate ?? false;
    this.gracefulStopTimeoutMs = Math.max(20, options.gracefulStopTimeoutMs ?? DEFAULT_GRACEFUL_STOP_MS);
    this.backoffBaseMs = Math.max(10, options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS);
    this.updatedRestartDelayMs = Math.max(
      0,
      options.updatedRestartDelayMs ?? DEFAULT_UPDATED_RESTART_DELAY_MS,
    );
    this.stableRunMs = Math.max(50, options.stableRunMs ?? DEFAULT_STABLE_RUN_MS);
    this.maxCrashRestarts = Math.max(1, options.maxCrashRestarts ?? DEFAULT_MAX_CRASH_RESTARTS);
    this.baseEnv = options.baseEnv;
    this.extraEnv = options.extraEnv;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());

    const initial = inspectRunnerPairing(this.runnerHome);
    this.currentStatus = {
      state: initial.paired ? "stopped" : "unpaired",
      paired: initial.paired,
      pid: null,
      serverUrl: initial.summary?.serverUrl ?? null,
      runnerId: initial.summary?.runnerId ?? null,
      runnerName: initial.summary?.runnerName ?? null,
      workspaceId: initial.summary?.workspaceId ?? null,
      workspaceName: initial.summary?.workspaceName ?? null,
      lastExitCode: null,
      lastSignal: null,
      restartAttempt: 0,
      nextRestartAt: null,
      lastError: null,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  status(): RunnerStatus {
    return { ...this.currentStatus };
  }

  logs(limit?: number): LogEntry[] {
    return this.logBuffer.entries(limit);
  }

  subscribe(listener: (status: RunnerStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Starts the embedded runner if and only if `runnerHome/config.json` already holds a valid
   * explicit pairing. Never silently auto-pairs (D5-5). Serialized against concurrent lifecycle calls.
   */
  start(): Promise<RunnerStatus> {
    return this.enqueue(() => this.startInternal(true));
  }

  /**
   * Cleanly terminates and reaps the embedded runner child process (`SIGTERM` -> grace timeout ->
   * `SIGKILL` -> awaited `exited`), cancelling any pending restart timer. Leaves zero orphans.
   */
  stop(): Promise<RunnerStatus> {
    return this.enqueue(() => this.stopInternal());
  }

  /** Stops any active runner process and starts a fresh instance, serialized cleanly. */
  restart(): Promise<RunnerStatus> {
    return this.enqueue(async () => {
      await this.stopInternal();
      return this.startInternal(true);
    });
  }

  /**
   * Runs the explicit runner pairing CLI flow (`vanr-runner pair --server=...`) with strict input
   * validation, clean environment, bounded timeout, and redacted logging.
   */
  async pair(request: PairRequest): Promise<PairResult> {
    const validated = validatePairInput(request);
    if (validated.code) {
      this.logBuffer.registerSecret(validated.code);
    }

    return this.enqueue(async () => {
      await this.stopInternal();

      const pairGeneration = ++this.generation;
      this.clearRestartTimer();

      const entry = resolveRunnerEntry(this.runnerHome, this.explicitRunnerEntry);
      if (!existsSync(entry)) {
        this.transition({
          state: "failed",
          lastError: `Runner entrypoint not found: ${entry}`,
        });
        throw new RunnerPairError("failed", `Runner entrypoint not found: ${entry}`);
      }

      try {
        ensurePrivateDir(this.runnerHome);
      } catch (err) {
        const message = sanitizeLogLine(err instanceof Error ? err.message : String(err)).text;
        this.transition({ state: "unpaired", paired: false, lastError: message });
        throw new RunnerPairError("failed", message);
      }

      this.transition({
        state: "pairing",
        pid: null,
        serverUrl: validated.serverUrl,
        lastError: null,
        nextRestartAt: null,
      });

      const args = [entry, "pair", `--server=${validated.serverUrl}`];
      if (validated.code) args.push(`--code=${validated.code}`);
      if (validated.name) args.push(`--name=${validated.name}`);
      if (validated.workDir) args.push(`--dir=${validated.workDir}`);
      if (request.exec === false) args.push("--no-exec");
      if (request.fresh) args.push("--new");

      let userCode: string | null = null;
      let verificationUrl: string | null = null;
      let lastStderrLine: string | null = null;

      const child = this.spawnManaged(args, (stream, line) => {
        if (stream === "stderr" && line.trim().length > 0) {
          lastStderrLine = sanitizeLogLine(line, { maxLineLength: 400 }).text;
        }
        if (stream === "stdout") {
          const codeMatch = /^Code:\s*(\S+)/.exec(line.trim());
          if (codeMatch?.[1]) {
            userCode = codeMatch[1];
            request.onPrompt?.({ userCode, ...(verificationUrl ? { verificationUrl } : {}) });
          }
          const urlMatch = /^Open\s+(https?:\/\/\S+)/.exec(line.trim());
          if (urlMatch?.[1]) {
            verificationUrl = urlMatch[1];
            request.onPrompt?.({ ...(userCode ? { userCode } : {}), verificationUrl });
          }
        }
      });

      this.transition({ pid: child.pid });

      let timedOut = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<"timeout">((resolveTimeout) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          resolveTimeout("timeout");
        }, validated.timeoutMs);
        timeoutHandle.unref?.();
      });

      const race = await Promise.race([
        child.exited.then((result) => ({ kind: "exited" as const, result })),
        timeoutPromise.then(() => ({ kind: "timeout" as const })),
      ]);
      if (timeoutHandle) clearTimeout(timeoutHandle);

      if (race.kind === "timeout" || timedOut) {
        await this.terminateManaged(child);
        if (pairGeneration === this.generation) {
          const after = inspectRunnerPairing(this.runnerHome);
          this.applyPairingInspection(after, after.paired ? "stopped" : "unpaired", "Pairing timed out");
        }
        throw new RunnerPairError("timeout", `Runner pairing timed out after ${validated.timeoutMs} ms`);
      }

      await Promise.race([child.streamsDone, sleep(100)]);
      const { code, signal, spawnError } = race.result;

      if (spawnError || code !== 0) {
        const rawErr = spawnError
          ? spawnError.message
          : (lastStderrLine ?? `Pairing exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}`);
        const safeErr = sanitizeLogLine(rawErr, { maxLineLength: 400 }).text;
        const after = inspectRunnerPairing(this.runnerHome);
        this.applyPairingInspection(after, after.paired ? "stopped" : "unpaired", safeErr);
        throw new RunnerPairError("failed", safeErr);
      }

      const inspection = inspectRunnerPairing(this.runnerHome);
      if (!inspection.paired || !inspection.summary) {
        this.applyPairingInspection(
          inspection,
          "unpaired",
          "Pairing completed without writing a valid runner config",
        );
        throw new RunnerPairError("unpaired", "Pairing completed without writing a valid runner config");
      }

      this.applyPairingInspection(inspection, "stopped", null);
      this.logBuffer.push(
        "system",
        `Paired embedded runner ${inspection.summary.runnerName ?? inspection.summary.runnerId ?? ""}`.trim(),
      );

      return {
        paired: true,
        serverUrl: inspection.summary.serverUrl,
        runnerId: inspection.summary.runnerId,
        runnerName: inspection.summary.runnerName,
        workspaceId: inspection.summary.workspaceId,
        workspaceName: inspection.summary.workspaceName,
        userCode,
        verificationUrl,
      };
    });
  }

  /** Stops the embedded runner and detaches all status listeners. */
  async dispose(): Promise<void> {
    await this.stop();
    this.listeners.clear();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(task, task);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private applyPairingInspection(
    inspection: RunnerPairingInspection,
    state: RunnerState,
    lastError: string | null,
  ): void {
    this.transition({
      state,
      paired: inspection.paired,
      pid: null,
      serverUrl: inspection.summary?.serverUrl ?? null,
      runnerId: inspection.summary?.runnerId ?? null,
      runnerName: inspection.summary?.runnerName ?? null,
      workspaceId: inspection.summary?.workspaceId ?? null,
      workspaceName: inspection.summary?.workspaceName ?? null,
      nextRestartAt: null,
      lastError,
    });
  }

  private async startInternal(resetBackoff: boolean): Promise<RunnerStatus> {
    this.clearRestartTimer();

    if (this.active && !this.active.isExited()) {
      return this.status();
    }

    const inspection = inspectRunnerPairing(this.runnerHome);
    if (!inspection.paired || !inspection.summary) {
      const reasonMsg =
        inspection.reason === "symlink_rejected"
          ? "Refused symlinked runner directory or config"
          : "Embedded runner is not paired; explicit pairing is required";
      this.logBuffer.push("system", reasonMsg);
      this.applyPairingInspection(inspection, "unpaired", null);
      return this.status();
    }

    const entry = resolveRunnerEntry(this.runnerHome, this.explicitRunnerEntry);
    if (!existsSync(entry)) {
      const errMsg = `Runner entrypoint not found: ${entry}`;
      this.logBuffer.push("system", errMsg);
      this.applyPairingInspection(inspection, "failed", errMsg);
      return this.status();
    }

    if (resetBackoff) {
      this.consecutiveCrashes = 0;
    }

    const runGeneration = ++this.generation;
    this.transition({
      state: "starting",
      paired: true,
      pid: null,
      serverUrl: inspection.summary.serverUrl,
      runnerId: inspection.summary.runnerId,
      runnerName: inspection.summary.runnerName,
      workspaceId: inspection.summary.workspaceId,
      workspaceName: inspection.summary.workspaceName,
      restartAttempt: this.consecutiveCrashes,
      nextRestartAt: null,
      lastError: null,
    });

    const child = this.spawnManaged([entry, "start"]);
    this.active = child;

    if (child.pid !== null) {
      this.transition({ state: "running", pid: child.pid });
      this.logBuffer.push("system", `Started embedded runner (pid ${child.pid})`);
    }

    void child.exited.then((exit) => {
      this.handleUnexpectedExit(runGeneration, child, exit);
    });

    return this.status();
  }

  private async stopInternal(): Promise<RunnerStatus> {
    this.generation++;
    this.clearRestartTimer();

    const current = this.active;
    this.active = null;
    this.consecutiveCrashes = 0;

    if (!current || current.isExited()) {
      const inspection = inspectRunnerPairing(this.runnerHome);
      this.applyPairingInspection(inspection, inspection.paired ? "stopped" : "unpaired", null);
      return this.status();
    }

    this.transition({ state: "stopping", nextRestartAt: null });
    const exit = await this.terminateManaged(current);
    this.logBuffer.push(
      "system",
      `Stopped embedded runner (pid ${current.pid ?? "unknown"}, code ${exit.code ?? "null"}, signal ${exit.signal ?? "none"})`,
    );

    const inspection = inspectRunnerPairing(this.runnerHome);
    this.transition({
      state: inspection.paired ? "stopped" : "unpaired",
      paired: inspection.paired,
      pid: null,
      serverUrl: inspection.summary?.serverUrl ?? null,
      runnerId: inspection.summary?.runnerId ?? null,
      runnerName: inspection.summary?.runnerName ?? null,
      workspaceId: inspection.summary?.workspaceId ?? null,
      workspaceName: inspection.summary?.workspaceName ?? null,
      lastExitCode: exit.code,
      lastSignal: exit.signal,
      restartAttempt: 0,
      nextRestartAt: null,
      lastError: null,
    });
    return this.status();
  }

  private handleUnexpectedExit(runGeneration: number, child: ManagedChild, exit: ManagedExit): void {
    if (runGeneration !== this.generation) return;
    if (this.active === child) {
      this.active = null;
    }

    const uptimeMs = this.now() - child.startedAt;
    const { code, signal, spawnError } = exit;

    if (spawnError) {
      const msg = sanitizeLogLine(`Runner spawn failed: ${spawnError.message}`, { maxLineLength: 400 }).text;
      this.logBuffer.push("system", msg);
      this.transition({
        state: "failed",
        pid: null,
        lastExitCode: code,
        lastSignal: signal,
        nextRestartAt: null,
        lastError: msg,
      });
      return;
    }

    if (code === RUNNER_EXIT_OK && !signal) {
      this.consecutiveCrashes = 0;
      this.logBuffer.push("system", "Embedded runner exited cleanly (code 0)");
      this.transition({
        state: "stopped",
        pid: null,
        lastExitCode: 0,
        lastSignal: null,
        restartAttempt: 0,
        nextRestartAt: null,
        lastError: null,
      });
      return;
    }

    if (code === RUNNER_EXIT_AUTH_REQUIRED) {
      this.consecutiveCrashes = 0;
      const msg = "Runner credential rejected or revoked (exit 2); re-pair to reconnect.";
      this.logBuffer.push("system", msg);
      this.transition({
        state: "auth_required",
        pid: null,
        lastExitCode: code,
        lastSignal: signal,
        restartAttempt: 0,
        nextRestartAt: null,
        lastError: msg,
      });
      return;
    }

    if (code === RUNNER_EXIT_OUTDATED) {
      this.consecutiveCrashes = 0;
      const msg = "Embedded runner is outdated (exit 3) and requires an update.";
      this.logBuffer.push("system", msg);
      this.transition({
        state: "outdated",
        pid: null,
        lastExitCode: code,
        lastSignal: signal,
        restartAttempt: 0,
        nextRestartAt: null,
        lastError: msg,
      });
      return;
    }

    if (code === RUNNER_EXIT_UPDATED) {
      this.consecutiveCrashes = 0;
      const delayMs = this.updatedRestartDelayMs;
      const nextAt = new Date(this.now() + delayMs).toISOString();
      this.logBuffer.push("system", `Embedded runner updated (exit 75); restarting in ${delayMs} ms`);
      this.transition({
        state: "restarting",
        pid: null,
        lastExitCode: code,
        lastSignal: signal,
        restartAttempt: 0,
        nextRestartAt: nextAt,
        lastError: null,
      });
      this.scheduleRestart(runGeneration, delayMs, true);
      return;
    }

    // Unexpected crash: reset counter if the runner stayed healthy long enough.
    if (uptimeMs >= this.stableRunMs) {
      this.consecutiveCrashes = 0;
    }
    this.consecutiveCrashes++;

    if (this.consecutiveCrashes >= this.maxCrashRestarts) {
      const msg = `Embedded runner crashed ${this.consecutiveCrashes} times (last exit ${code ?? "null"}${signal ? `/${signal}` : ""}); automatic restarts paused.`;
      this.logBuffer.push("system", msg);
      this.transition({
        state: "failed",
        pid: null,
        lastExitCode: code,
        lastSignal: signal,
        restartAttempt: this.consecutiveCrashes,
        nextRestartAt: null,
        lastError: msg,
      });
      return;
    }

    const delayMs = computeCrashBackoffMs(
      this.consecutiveCrashes,
      this.backoffBaseMs,
      this.backoffMaxMs,
      this.random,
    );
    const nextAt = new Date(this.now() + delayMs).toISOString();
    const errMsg = `Embedded runner exited unexpectedly (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}); retrying in ${delayMs} ms`;
    this.logBuffer.push("system", errMsg);
    this.transition({
      state: "restarting",
      pid: null,
      lastExitCode: code,
      lastSignal: signal,
      restartAttempt: this.consecutiveCrashes,
      nextRestartAt: nextAt,
      lastError: errMsg,
    });
    this.scheduleRestart(runGeneration, delayMs, false);
  }

  private scheduleRestart(expectedGeneration: number, delayMs: number, resetBackoff: boolean): void {
    this.clearRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (expectedGeneration !== this.generation) return;
      void this.enqueue(async () => {
        if (expectedGeneration !== this.generation) return;
        await this.startInternal(resetBackoff);
      });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private spawnManaged(
    args: readonly string[],
    onLine?: (stream: "stdout" | "stderr", line: string) => void,
  ): ManagedChild {
    const detached = process.platform !== "win32";
    const env = buildRunnerEnv({
      runnerHome: this.runnerHome,
      autoUpdate: this.autoUpdate,
      baseEnv: this.baseEnv,
      extraEnv: this.extraEnv,
    });

    const child = spawn(this.execPath, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });

    let settled = false;
    let resolveExited!: (result: ManagedExit) => void;
    const exited = new Promise<ManagedExit>((res) => {
      resolveExited = res;
    });

    const finishExit = (result: ManagedExit) => {
      if (settled) return;
      settled = true;
      resolveExited(result);
    };

    child.once("error", (err) => {
      finishExit({ code: null, signal: null, spawnError: err });
    });
    child.once("exit", (code, signal) => {
      finishExit({ code, signal, spawnError: null });
    });

    const pipeStream = (
      streamName: "stdout" | "stderr",
      stream: NodeJS.ReadableStream | null,
    ): Promise<void> => {
      if (!stream) return Promise.resolve();
      return new Promise((done) => {
        let remainder = "";
        const maxPartial = this.logBuffer.maxLineLength * 2;
        const flushLine = (rawLine: string) => {
          onLine?.(streamName, rawLine);
          this.logBuffer.push(streamName, rawLine);
        };

        stream.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          remainder += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
          let nl = remainder.indexOf("\n");
          while (nl >= 0) {
            flushLine(remainder.slice(0, nl));
            remainder = remainder.slice(nl + 1);
            nl = remainder.indexOf("\n");
          }
          if (remainder.length > maxPartial) {
            flushLine(remainder);
            remainder = "";
          }
        });

        const end = () => {
          if (remainder.length > 0) {
            flushLine(remainder);
            remainder = "";
          }
          done();
        };
        stream.once("end", end);
        stream.once("close", end);
        stream.once("error", end);
      });
    };

    const streamsDone = Promise.all([
      pipeStream("stdout", child.stdout),
      pipeStream("stderr", child.stderr),
    ]).then(() => undefined);

    return {
      child,
      pid: child.pid ?? null,
      detached,
      startedAt: this.now(),
      exited,
      streamsDone,
      isExited: () => settled,
    };
  }

  private async terminateManaged(child: ManagedChild): Promise<ManagedExit> {
    if (!child.isExited()) {
      sendSignal(child, "SIGTERM");

      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      const graceful = await Promise.race([
        child.exited.then(() => true),
        new Promise<boolean>((resolveGrace) => {
          graceTimer = setTimeout(() => resolveGrace(false), this.gracefulStopTimeoutMs);
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);

      if (!graceful && !child.isExited()) {
        sendSignal(child, "SIGKILL");
      }
    }

    // Always await actual process exit so the PID is fully reaped before resolving (zero orphans).
    const exit = await child.exited;
    child.child.stdout?.destroy();
    child.child.stderr?.destroy();
    await Promise.race([child.streamsDone, sleep(100)]);
    return exit;
  }

  private transition(patch: Partial<RunnerStatus>): void {
    this.currentStatus = {
      ...this.currentStatus,
      ...patch,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const snapshot = this.status();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber failures from supervisor state transitions.
      }
    }
  }
}
