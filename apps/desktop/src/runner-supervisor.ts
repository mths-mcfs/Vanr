// Embedded vanr-runner process supervisor.
// Enforces explicit pairing (D5-5: never silently auto-pairs), real runner config contract
// validation (server + runnerId + token + typed access/update fields), ancestor-verified storage
// I/O, packaged app resource resolution, isolated allowlisted env, serialized lifecycle mutations,
// full process-tree / descendant cleanup on stop AND unexpected exit, pairing-prompt log isolation,
// and persisted `autoUpdate` policy enforcement directly in `runnerHome/config.json`.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import {
  DesktopConfigError,
  ensurePrivateDir,
  readPrivateFile,
  validateServerUrl,
  writePrivateFileAtomic,
} from "./config.ts";
import { type LogEntry, LogRingBuffer, sanitizeLogLine } from "./log-buffer.ts";
import { LINUX_SUBREAPER_SCRIPT, SUBREAPER_GRACE_MS_ENV, SUPERVISOR_TREE_ID_ENV } from "./subreaper.ts";

export const RUNNER_HOME_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_HOME`;

export const RUNNER_EXIT_OK = 0;
export const RUNNER_EXIT_AUTH_REQUIRED = 2;
export const RUNNER_EXIT_OUTDATED = 3;
export const RUNNER_EXIT_UPDATED = 75;

const MAX_RUNNER_CONFIG_BYTES = 128 * 1024;
const MAX_LINE_BUFFER_CHARS = 64 * 1024;
const DEFAULT_GRACEFUL_STOP_MS = 5_000;
const DEFAULT_PAIR_CANCEL_GRACE_MS = 250;
const DEFAULT_PAIR_TIMEOUT_MS = 120_000;
const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const DEFAULT_UPDATED_RESTART_DELAY_MS = 50;
const DEFAULT_STABLE_RUN_MS = 30_000;
const DEFAULT_MAX_CRASH_RESTARTS = 5;
const TREE_POLL_INTERVAL_MS = 15;
const HARD_KILL_WAIT_CAP_MS = 5_000;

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
  readonly runnerId: string;
  readonly runnerName: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly paused: boolean;
  readonly autoUpdate: boolean;
}

export interface RunnerPairingInspection {
  readonly paired: boolean;
  readonly reason: "ok" | "missing" | "invalid" | "symlink_rejected";
  readonly summary: RunnerPairingSummary | null;
}

export interface RunnerStatus {
  readonly state: RunnerState;
  readonly paired: boolean;
  readonly paused: boolean;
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

/** Matches `apps/runner/src/main.ts` (`vanr-runner pair --server <url> [--name] [--dir] [--no-exec] [--new]`). */
export interface PairRequest {
  readonly serverUrl: string;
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
  readonly runnerId: string;
  readonly runnerName: string | null;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly userCode: string | null;
  readonly verificationUrl: string | null;
}

export type RunnerPairErrorCode = "invalid_input" | "timeout" | "cancelled" | "failed" | "unpaired";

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
  /** Packaged Electrobun `Resources/` directory so packaged apps locate `Resources/app/runner/vanr-runner.mjs`. */
  readonly resourcesDir?: string | null;
  readonly execPath?: string;
  readonly logBuffer?: LogRingBuffer;
  /** Desired runner `autoUpdate` flag persisted into `runnerHome/config.json` (D5-5 default: `false`). */
  readonly autoUpdate?: boolean;
  readonly gracefulStopTimeoutMs?: number;
  /** Dedicated bounded termination grace for cancelling/reaping pending pairing processes (default 250 ms). */
  readonly pairCancelGraceMs?: number;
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

/** Mirrors `apps/runner/src/config.ts` config schema so desktop & runner CLI agree on valid configs. */
const runnerAccessSchema = z.object({
  folders: z.array(z.object({ path: z.string(), agents: z.array(z.string()) })),
  tools: z.object({
    claude: z.boolean(),
    codex: z.boolean(),
    commands: z.boolean(),
    browser: z.boolean(),
  }),
});

const runnerConfigFileSchema = z
  .object({
    server: z.string().trim().min(1),
    runnerId: z.string().trim().min(1),
    token: z.string().trim().min(1),
    name: z.string().optional(),
    workspaceId: z.string().optional(),
    workspaceName: z.string().optional(),
    workDir: z.string().optional(),
    access: runnerAccessSchema.optional(),
    paused: z.boolean().optional(),
    maxConcurrentJobs: z.number().int().min(1).optional(),
    jobMaxSeconds: z.number().min(1).optional(),
    sandbox: z.boolean().optional(),
    autoUpdate: z.boolean().optional(),
  })
  .passthrough();

type ParsedRunnerConfigFile = z.infer<typeof runnerConfigFileSchema>;

interface ManagedExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly spawnError: Error | null;
}

interface ManagedChild {
  readonly child: ChildProcess;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly detached: boolean;
  readonly treeId: string;
  readonly stopGraceMs: number;
  readonly startedAt: number;
  readonly exited: Promise<ManagedExit>;
  readonly streamsDone: Promise<void>;
  readonly trackedGroups: Set<number>;
  readonly trackedPids: Set<number>;
  isExited(): boolean;
}

interface ActivePairingHandle {
  child: ManagedChild | null;
  cancelled: boolean;
  cancelPromise: Promise<void> | null;
  onCancel: () => void;
}

function isBunRuntimeExec(execPath: string): boolean {
  if (typeof Bun !== "undefined" && execPath === process.execPath) return true;
  const base = basename(execPath).toLowerCase();
  return base === "bun" || base === "bun.exe";
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function readParsedRunnerConfig(
  runnerHome: string,
):
  | { ok: true; data: ParsedRunnerConfigFile; serverUrl: string }
  | { ok: false; reason: "missing" | "invalid" | "symlink_rejected" } {
  let rawText: string | null;
  try {
    rawText = readPrivateFile(runnerHome, join(runnerHome, "config.json"), MAX_RUNNER_CONFIG_BYTES);
  } catch (err) {
    if (err instanceof DesktopConfigError && err.code === "symlink_rejected") {
      return { ok: false, reason: "symlink_rejected" };
    }
    return { ok: false, reason: "invalid" };
  }

  if (rawText === null) {
    return { ok: false, reason: "missing" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "invalid" };
  }

  const parsed = runnerConfigFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { ok: false, reason: "invalid" };
  }

  let serverUrl: string;
  try {
    serverUrl = validateServerUrl(parsed.data.server);
  } catch {
    return { ok: false, reason: "invalid" };
  }

  return { ok: true, data: parsed.data, serverUrl };
}

/**
 * Inspects `runnerHome/config.json` via ancestor-verified private I/O using the exact runner CLI
 * contract (`server` + `runnerId` + `token` + typed fields), never returning `token`.
 */
export function inspectRunnerPairing(runnerHome: string): RunnerPairingInspection {
  const result = readParsedRunnerConfig(runnerHome);
  if (!result.ok) {
    return { paired: false, reason: result.reason, summary: null };
  }

  const { data, serverUrl } = result;
  return {
    paired: true,
    reason: "ok",
    summary: {
      serverUrl,
      runnerId: data.runnerId,
      runnerName: data.name?.trim() || null,
      workspaceId: data.workspaceId?.trim() || null,
      workspaceName: data.workspaceName?.trim() || null,
      paused: data.paused === true,
      autoUpdate: data.autoUpdate !== false,
    },
  };
}

/**
 * Atomically updates non-secret runner policy fields (`autoUpdate`, `paused`) directly inside
 * `runnerHome/config.json` (which the runner CLI reads and hot-reloads) using ancestor-safe I/O.
 */
export function updateRunnerConfigPolicy(
  runnerHome: string,
  patch: { readonly autoUpdate?: boolean; readonly paused?: boolean },
): RunnerPairingSummary | null {
  const current = readParsedRunnerConfig(runnerHome);
  if (!current.ok) return null;

  const nextAutoUpdate =
    patch.autoUpdate !== undefined ? patch.autoUpdate : current.data.autoUpdate !== false;
  const nextPaused = patch.paused !== undefined ? patch.paused : current.data.paused === true;

  const needsWrite =
    (patch.autoUpdate !== undefined && current.data.autoUpdate !== nextAutoUpdate) ||
    (patch.paused !== undefined && current.data.paused !== nextPaused);

  if (needsWrite) {
    const updated: ParsedRunnerConfigFile = {
      ...current.data,
      autoUpdate: nextAutoUpdate,
      paused: nextPaused,
    };
    writePrivateFileAtomic(
      runnerHome,
      join(runnerHome, "config.json"),
      `${JSON.stringify(updated, null, 2)}\n`,
    );
  }

  return {
    serverUrl: current.serverUrl,
    runnerId: current.data.runnerId,
    runnerName: current.data.name?.trim() || null,
    workspaceId: current.data.workspaceId?.trim() || null,
    workspaceName: current.data.workspaceName?.trim() || null,
    paused: nextPaused,
    autoUpdate: nextAutoUpdate,
  };
}

/** Builds a clean allowlisted environment for the embedded runner process without leaking host secrets. */
export function buildRunnerEnv(options: {
  readonly runnerHome: string;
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
  return env;
}

/**
 * Resolves the embedded runner entrypoint in priority order:
 * 1. Explicit override (tests / custom path)
 * 2. Packaged Electrobun app resource (`Resources/app/runner/vanr-runner.mjs` or sibling `../runner/vanr-runner.mjs`)
 * 3. User runner home bundle (`<runnerHome>/vanr-runner.mjs`)
 * 4. Monorepo dev fallbacks (`apps/runner/dist/vanr-runner.mjs`, `apps/runner/src/main.ts`)
 */
export function resolveRunnerEntry(
  runnerHome: string,
  options?: string | { readonly explicitEntry?: string; readonly resourcesDir?: string | null },
): string {
  const opts = typeof options === "string" ? { explicitEntry: options } : (options ?? {});
  if (opts.explicitEntry) return resolve(opts.explicitEntry);

  const bundleName = `${PRODUCT.runnerName}.mjs`;
  const candidates: string[] = [];

  if (opts.resourcesDir) {
    candidates.push(join(resolve(opts.resourcesDir), "app", "runner", bundleName));
    candidates.push(join(resolve(opts.resourcesDir), "runner", bundleName));
  }

  // Packaged Electrobun Bun worker lives in `Resources/app/bun/index.js` -> `../runner/vanr-runner.mjs`.
  candidates.push(resolve(import.meta.dir, "..", "runner", bundleName));
  candidates.push(resolve(import.meta.dir, "runner", bundleName));
  candidates.push(join(resolve(runnerHome), bundleName));
  candidates.push(resolve(import.meta.dir, "../../runner/dist", bundleName));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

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

function isPosixGroupAlive(pgid: number): boolean {
  if (pgid <= 1 || pgid === process.pid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== "ESRCH";
  }
}

function isPosixPidAlive(pid: number): boolean {
  if (pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== "ESRCH";
  }
}

/**
 * On Linux, scans `/proc/<pid>/stat` to collect live descendant PIDs and their process groups
 * (including detached job process groups spawned by `apps/runner/src/jobs.ts`).
 */
function snapshotLinuxTree(child: ManagedChild): void {
  if (process.platform !== "linux" || child.pid === null) return;

  interface ProcRow {
    readonly pid: number;
    readonly ppid: number;
    readonly pgrp: number;
    readonly zombie: boolean;
  }

  const rows: ProcRow[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid) continue;
    try {
      const raw = readFileSync(`/proc/${entry}/stat`, "utf8");
      const closeParen = raw.lastIndexOf(")");
      if (closeParen < 0) continue;
      const fields = raw
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/);
      const state = fields[0];
      const ppid = Number(fields[1]);
      const pgrp = Number(fields[2]);
      if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) continue;
      rows.push({ pid, ppid, pgrp, zombie: state === "Z" });
    } catch {
      // Process exited while scanning.
    }
  }

  const childrenByParent = new Map<number, ProcRow[]>();
  for (const row of rows) {
    let list = childrenByParent.get(row.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const myUid = typeof process.getuid === "function" ? process.getuid() : -1;
  const hasTreeTag = (pid: number): boolean => {
    if (!child.treeId) return false;
    try {
      if (myUid >= 0 && statSync(`/proc/${pid}`).uid !== myUid) return false;
      const envRaw = readFileSync(`/proc/${pid}/environ`, "utf8");
      const needle = `${SUPERVISOR_TREE_ID_ENV}=${child.treeId}`;
      return (
        envRaw.startsWith(`${needle}\0`) || envRaw.includes(`\0${needle}\0`) || envRaw.endsWith(`\0${needle}`)
      );
    } catch {
      return false;
    }
  };

  const queue: number[] = [child.pid, ...child.trackedPids];
  for (const row of rows) {
    if (row.zombie) continue;
    if (child.trackedGroups.has(row.pgrp) || hasTreeTag(row.pid)) {
      if (row.pid !== child.pid) {
        child.trackedPids.add(row.pid);
      }
      if (row.pgrp > 1 && row.pgrp !== process.pid && row.pgrp !== process.ppid) {
        child.trackedGroups.add(row.pgrp);
      }
      queue.push(row.pid);
    }
  }

  const visited = new Set<number>();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined || visited.has(cur) || cur <= 1 || cur === process.pid) continue;
    visited.add(cur);
    if (cur !== child.pid) {
      child.trackedPids.add(cur);
    }
    for (const sub of childrenByParent.get(cur) ?? []) {
      if (sub.zombie || sub.pid === process.pid) continue;
      child.trackedPids.add(sub.pid);
      if (sub.pgrp > 1 && sub.pgrp !== process.pid && sub.pgrp !== process.ppid) {
        child.trackedGroups.add(sub.pgrp);
      }
      queue.push(sub.pid);
    }
  }
}

function signalTrackedTreePosix(child: ManagedChild, signal: NodeJS.Signals): void {
  snapshotLinuxTree(child);

  for (const pgid of child.trackedGroups) {
    if (pgid <= 1 || pgid === process.pid) continue;
    try {
      process.kill(-pgid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") {
        // Ignore EPERM on already-transitioning processes.
      }
    }
  }

  for (const pid of child.trackedPids) {
    if (pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Already dead.
    }
  }

  if (!child.isExited() && child.pid && child.pid > 1) {
    try {
      child.child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

function hasLiveTreeMembersPosix(child: ManagedChild): boolean {
  if (!child.isExited()) return true;
  snapshotLinuxTree(child);

  for (const pgid of [...child.trackedGroups]) {
    if (isPosixGroupAlive(pgid)) return true;
  }
  for (const pid of [...child.trackedPids]) {
    if (isPosixPidAlive(pid)) return true;
    child.trackedPids.delete(pid);
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function validatePairInput(input: PairRequest): {
  serverUrl: string;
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

  return { serverUrl, name, workDir, timeoutMs };
}

export class RunnerSupervisor {
  readonly runnerHome: string;
  readonly logBuffer: LogRingBuffer;

  private readonly execPath: string;
  private readonly explicitRunnerEntry?: string;
  private readonly resourcesDir?: string | null;
  private readonly autoUpdate: boolean;
  private readonly gracefulStopTimeoutMs: number;
  private readonly pairCancelGraceMs: number;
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
  private activePairing: ActivePairingHandle | null = null;
  private pendingPairCancel = false;
  private disposed = false;
  private opQueue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveCrashes = 0;
  private readonly listeners = new Set<(status: RunnerStatus) => void>();
  private currentStatus: RunnerStatus;

  constructor(options: RunnerSupervisorOptions) {
    this.runnerHome = resolve(options.runnerHome);
    this.explicitRunnerEntry = options.runnerEntry;
    this.resourcesDir = options.resourcesDir;
    this.execPath = options.execPath ?? process.execPath;
    this.logBuffer = options.logBuffer ?? new LogRingBuffer();
    this.autoUpdate = options.autoUpdate ?? false;
    this.gracefulStopTimeoutMs = Math.max(20, options.gracefulStopTimeoutMs ?? DEFAULT_GRACEFUL_STOP_MS);
    this.pairCancelGraceMs = Math.max(
      20,
      Math.min(5_000, options.pairCancelGraceMs ?? DEFAULT_PAIR_CANCEL_GRACE_MS),
    );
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
      paused: initial.summary?.paused ?? false,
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
   * explicit pairing matching the real runner config contract. Never silently auto-pairs (D5-5).
   */
  start(): Promise<RunnerStatus> {
    return this.enqueue(() => this.startInternal(true));
  }

  /**
   * Cleanly terminates and reaps the embedded runner and its entire process tree (`SIGTERM` ->
   * grace wait until every process/group returns `ESRCH` -> `SIGKILL` -> await full tree reap).
   */
  stop(): Promise<RunnerStatus> {
    return this.enqueue(() => this.stopInternal());
  }

  /** Stops any active runner process tree and starts a fresh instance, serialized cleanly. */
  restart(): Promise<RunnerStatus> {
    return this.enqueue(async () => {
      await this.stopInternal();
      return this.startInternal(true);
    });
  }

  /** Sets `paused: true` in `runnerHome/config.json` (matching `vanr-runner pause` hot-reload). */
  pause(): Promise<RunnerStatus> {
    return this.enqueue(() => this.setPausedInternal(true));
  }

  /** Sets `paused: false` in `runnerHome/config.json` (matching `vanr-runner resume` hot-reload). */
  resume(): Promise<RunnerStatus> {
    return this.enqueue(() => this.setPausedInternal(false));
  }

  /**
   * Immediately cancels and reaps any in-flight pairing child process WITHOUT waiting behind
   * `opQueue`. Safe to call multiple times or when no pairing is active.
   */
  async cancelPairing(): Promise<void> {
    const active = this.activePairing;
    if (!active) {
      if (this.currentStatus.state === "pairing") {
        this.pendingPairCancel = true;
      }
      return;
    }

    active.cancelled = true;
    active.onCancel();

    if (active.child) {
      if (!active.cancelPromise) {
        const target = active.child;
        active.cancelPromise = this.terminateManagedTree(target, this.pairCancelGraceMs).then(
          () => undefined,
        );
      }
      await active.cancelPromise;
    }
  }

  /**
   * Runs the explicit runner pairing CLI flow (`vanr-runner pair --server=... [--name] [--dir] [--no-exec] [--new]`),
   * keeping confirmation codes and verification URLs out of `LogRingBuffer` and enforcing D5-5
   * `autoUpdate` preference directly in `runnerHome/config.json`.
   */
  async pair(request: PairRequest): Promise<PairResult> {
    const validated = validatePairInput(request);
    if (this.disposed) {
      throw new RunnerPairError("cancelled", "Runner supervisor is shutting down");
    }

    return this.enqueue(async () => {
      if (this.disposed || this.pendingPairCancel) {
        this.pendingPairCancel = false;
        throw new RunnerPairError("cancelled", "Runner pairing cancelled");
      }

      await this.stopInternal();
      if (this.disposed || this.pendingPairCancel) {
        this.pendingPairCancel = false;
        throw new RunnerPairError("cancelled", "Runner pairing cancelled");
      }

      const pairGeneration = ++this.generation;
      this.clearRestartTimer();

      const entry = resolveRunnerEntry(this.runnerHome, {
        explicitEntry: this.explicitRunnerEntry,
        resourcesDir: this.resourcesDir,
      });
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
        this.transition({ state: "unpaired", paired: false, paused: false, lastError: message });
        throw new RunnerPairError("failed", message);
      }

      this.transition({
        state: "pairing",
        pid: null,
        serverUrl: validated.serverUrl,
        lastError: null,
        nextRestartAt: null,
      });

      let resolveCancelled!: () => void;
      const cancelledPromise = new Promise<"cancelled">((res) => {
        resolveCancelled = () => res("cancelled");
      });
      const pairingHandle: ActivePairingHandle = {
        child: null,
        cancelled: false,
        cancelPromise: null,
        onCancel: resolveCancelled,
      };
      this.activePairing = pairingHandle;

      const args = [entry, "pair", `--server=${validated.serverUrl}`];
      if (validated.name) args.push(`--name=${validated.name}`);
      if (validated.workDir) args.push(`--dir=${validated.workDir}`);
      if (request.exec === false) args.push("--no-exec");
      if (request.fresh) args.push("--new");

      let userCode: string | null = null;
      let verificationUrl: string | null = null;
      let promptLogged = false;
      let lastStderrLine: string | null = null;
      const pairingSecrets = new Set<string>();

      const recordPairingSecret = (value: string) => {
        const trimmed = value.trim();
        if (trimmed.length >= 4) {
          pairingSecrets.add(trimmed);
          this.logBuffer.registerSecret(trimmed);
        }
      };

      try {
        const child = this.spawnManaged(
          args,
          (stream, line) => {
            const trimmed = line.trim();
            if (stream === "stderr" && trimmed.length > 0) {
              lastStderrLine = sanitizeLogLine(line, {
                maxLineLength: 400,
                extraSecrets: pairingSecrets,
              }).text;
              return true;
            }
            if (stream === "stdout") {
              const codeMatch = /^Code:\s*(\S+)/i.exec(trimmed);
              if (codeMatch?.[1]) {
                userCode = codeMatch[1];
                recordPairingSecret(userCode);
                const compactCode = userCode.replace(/[·-]/g, "");
                if (compactCode.length >= 4) recordPairingSecret(compactCode);
                if (!promptLogged) {
                  promptLogged = true;
                  this.logBuffer.push(
                    "system",
                    "Runner pairing prompt displayed (awaiting user confirmation)",
                  );
                }
                request.onPrompt?.({ userCode, ...(verificationUrl ? { verificationUrl } : {}) });
                // Never log confirmation codes into LogRingBuffer.
                return false;
              }

              const urlMatch = /^Open\s+(https?:\/\/\S+)/i.exec(trimmed);
              if (urlMatch?.[1]) {
                verificationUrl = urlMatch[1];
                recordPairingSecret(verificationUrl);
                try {
                  const parsed = new URL(verificationUrl);
                  for (const val of parsed.searchParams.values()) {
                    recordPairingSecret(val);
                  }
                } catch {
                  // Ignore non-URL prompt text.
                }
                if (!promptLogged) {
                  promptLogged = true;
                  this.logBuffer.push(
                    "system",
                    "Runner pairing prompt displayed (awaiting user confirmation)",
                  );
                }
                request.onPrompt?.({ ...(userCode ? { userCode } : {}), verificationUrl });
                // Never log pairing verification URLs into LogRingBuffer.
                return false;
              }
            }
            return true;
          },
          { stopGraceMs: this.pairCancelGraceMs },
        );

        pairingHandle.child = child;
        this.transition({ pid: child.pid });

        if (pairingHandle.cancelled || this.disposed) {
          pairingHandle.cancelled = true;
          pairingHandle.onCancel();
        }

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
          cancelledPromise.then(() => ({ kind: "cancelled" as const })),
        ]);
        if (timeoutHandle) clearTimeout(timeoutHandle);

        if (race.kind === "cancelled" || pairingHandle.cancelled) {
          if (!pairingHandle.cancelPromise) {
            pairingHandle.cancelPromise = this.terminateManagedTree(child, this.pairCancelGraceMs).then(
              () => undefined,
            );
          }
          await pairingHandle.cancelPromise;
          if (pairGeneration === this.generation) {
            const after = inspectRunnerPairing(this.runnerHome);
            this.applyPairingInspection(after, after.paired ? "stopped" : "unpaired", null);
          }
          throw new RunnerPairError("cancelled", "Runner pairing cancelled");
        }

        if (race.kind === "timeout" || timedOut) {
          await this.terminateManagedTree(child, this.pairCancelGraceMs);
          if (pairGeneration === this.generation) {
            const after = inspectRunnerPairing(this.runnerHome);
            this.applyPairingInspection(after, after.paired ? "stopped" : "unpaired", "Pairing timed out");
          }
          throw new RunnerPairError("timeout", `Runner pairing timed out after ${validated.timeoutMs} ms`);
        }

        // Ensure no stray descendants outlived the pairing CLI before inspecting config.
        await this.terminateManagedTree(child);
        const { code, signal, spawnError } = race.result;

        if (spawnError || code !== 0) {
          const rawErr = spawnError
            ? spawnError.message
            : (lastStderrLine ?? `Pairing exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}`);
          const safeErr = sanitizeLogLine(rawErr, {
            maxLineLength: 400,
            extraSecrets: pairingSecrets,
          }).text;
          const after = inspectRunnerPairing(this.runnerHome);
          this.applyPairingInspection(after, after.paired ? "stopped" : "unpaired", safeErr);
          throw new RunnerPairError("failed", safeErr);
        }

        // Enforce desktop's D5-5 autoUpdate preference directly in runnerHome/config.json.
        const enforced = updateRunnerConfigPolicy(this.runnerHome, { autoUpdate: this.autoUpdate });
        const inspection = inspectRunnerPairing(this.runnerHome);
        if (!enforced || !inspection.paired || !inspection.summary) {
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
          `Paired embedded runner ${inspection.summary.runnerName ?? inspection.summary.runnerId}`.trim(),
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
      } finally {
        if (this.activePairing === pairingHandle) {
          this.activePairing = null;
        }
      }
    });
  }

  /**
   * Immediately cancels any in-flight pairing child, stops the embedded runner (reaping all
   * descendants), and detaches all status listeners.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearRestartTimer();
    await this.cancelPairing();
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
      paused: inspection.summary?.paused ?? false,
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

  private async setPausedInternal(paused: boolean): Promise<RunnerStatus> {
    const updated = updateRunnerConfigPolicy(this.runnerHome, { paused });
    if (!updated) {
      const inspection = inspectRunnerPairing(this.runnerHome);
      this.applyPairingInspection(inspection, "unpaired", "Cannot pause or resume an unpaired runner");
      return this.status();
    }
    this.logBuffer.push("system", paused ? "Paused embedded runner" : "Resumed embedded runner");
    this.transition({
      paired: true,
      paused: updated.paused,
      serverUrl: updated.serverUrl,
      runnerId: updated.runnerId,
      runnerName: updated.runnerName,
      workspaceId: updated.workspaceId,
      workspaceName: updated.workspaceName,
    });
    return this.status();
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

    // Ensure `autoUpdate` preference in runnerHome/config.json matches desktop policy before spawning.
    const enforced = updateRunnerConfigPolicy(this.runnerHome, { autoUpdate: this.autoUpdate });
    const summary = enforced ?? inspection.summary;

    const entry = resolveRunnerEntry(this.runnerHome, {
      explicitEntry: this.explicitRunnerEntry,
      resourcesDir: this.resourcesDir,
    });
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
      paused: summary.paused,
      pid: null,
      serverUrl: summary.serverUrl,
      runnerId: summary.runnerId,
      runnerName: summary.runnerName,
      workspaceId: summary.workspaceId,
      workspaceName: summary.workspaceName,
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
      void this.handleUnexpectedExit(runGeneration, child, exit);
    });

    return this.status();
  }

  private async stopInternal(): Promise<RunnerStatus> {
    this.generation++;
    this.clearRestartTimer();

    const current = this.active;
    this.active = null;
    this.consecutiveCrashes = 0;

    if (!current) {
      const inspection = inspectRunnerPairing(this.runnerHome);
      this.applyPairingInspection(inspection, inspection.paired ? "stopped" : "unpaired", null);
      return this.status();
    }

    this.transition({ state: "stopping", nextRestartAt: null });
    const exit = await this.terminateManagedTree(current);
    this.logBuffer.push(
      "system",
      `Stopped embedded runner (pid ${current.pid ?? "unknown"}, code ${exit.code ?? "null"}, signal ${exit.signal ?? "none"})`,
    );

    const inspection = inspectRunnerPairing(this.runnerHome);
    this.transition({
      state: inspection.paired ? "stopped" : "unpaired",
      paired: inspection.paired,
      paused: inspection.summary?.paused ?? false,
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

  private async handleUnexpectedExit(
    runGeneration: number,
    child: ManagedChild,
    exit: ManagedExit,
  ): Promise<void> {
    if (runGeneration !== this.generation) return;

    // Always reap any surviving process-group or descendant processes even when the direct child
    // exited on its own (exit 0, crash, auth_required, or updated restart).
    await this.terminateManagedTree(child);
    if (runGeneration !== this.generation) return;

    if (this.active === child) {
      this.active = null;
    }

    const uptimeMs = this.now() - child.startedAt;
    const { code, signal, spawnError } = exit;

    if (spawnError) {
      const msg = sanitizeLogLine(`Runner spawn failed: ${spawnError.message}`, {
        maxLineLength: 400,
      }).text;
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
    /** Return `false` to suppress writing the line to `LogRingBuffer` (used for pairing prompts). */
    onLine?: (stream: "stdout" | "stderr", line: string) => boolean,
    options?: { readonly stopGraceMs?: number },
  ): ManagedChild {
    const detached = process.platform !== "win32";
    const treeId = randomUUID();
    const stopGraceMs = Math.max(20, options?.stopGraceMs ?? this.gracefulStopTimeoutMs);
    const env = buildRunnerEnv({
      runnerHome: this.runnerHome,
      baseEnv: this.baseEnv,
      extraEnv: this.extraEnv,
    });
    if (process.platform !== "win32") {
      env[SUPERVISOR_TREE_ID_ENV] = treeId;
    }

    const useLinuxSubreaper = process.platform === "linux" && isBunRuntimeExec(this.execPath);
    const spawnArgs = useLinuxSubreaper
      ? ["-e", LINUX_SUBREAPER_SCRIPT, "--", this.execPath, ...args]
      : [...args];
    if (useLinuxSubreaper) {
      env[SUBREAPER_GRACE_MS_ENV] = String(Math.max(20, Math.floor(stopGraceMs * 0.75)));
    }

    const child = spawn(this.execPath, spawnArgs, {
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
      const pushStreamLine = this.logBuffer.createStreamPusher(streamName);
      return new Promise((done) => {
        let remainder = "";
        let discardingOversized = false;

        const emitCompleteLine = (rawLine: string) => {
          const shouldStore = onLine ? onLine(streamName, rawLine) : true;
          if (shouldStore) {
            pushStreamLine(rawLine);
          }
        };

        stream.on("data", (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

          let offset = 0;
          while (offset < normalized.length) {
            const nl = normalized.indexOf("\n", offset);
            if (discardingOversized) {
              if (nl < 0) return;
              discardingOversized = false;
              offset = nl + 1;
              continue;
            }

            if (nl >= 0) {
              remainder += normalized.slice(offset, nl);
              emitCompleteLine(remainder);
              remainder = "";
              offset = nl + 1;
              continue;
            }

            const piece = normalized.slice(offset);
            if (remainder.length + piece.length > MAX_LINE_BUFFER_CHARS) {
              // Redact and store the prefix once, then discard the rest until the next newline so
              // an oversized secret tail is never emitted as a separate uncontexted fragment.
              const head = `${remainder}${piece}`.slice(0, MAX_LINE_BUFFER_CHARS);
              emitCompleteLine(`${head}… [truncated]`);
              remainder = "";
              discardingOversized = true;
              return;
            }

            remainder += piece;
            return;
          }
        });

        const end = () => {
          if (!discardingOversized && remainder.length > 0) {
            emitCompleteLine(remainder);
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

    const pid = child.pid ?? null;
    const pgid = detached && pid !== null ? pid : null;
    const trackedGroups = new Set<number>();
    if (pgid !== null && pgid > 1) trackedGroups.add(pgid);

    return {
      child,
      pid,
      pgid,
      detached,
      treeId,
      stopGraceMs,
      startedAt: this.now(),
      exited,
      streamsDone,
      trackedGroups,
      trackedPids: new Set<number>(),
      isExited: () => settled,
    };
  }

  /**
   * Terminates and reaps the direct child AND every process in its process group and tracked
   * descendant tree. Never returns early when the direct child exits if same-group or detached
   * descendants are still alive.
   */
  private async terminateManagedTree(child: ManagedChild, graceOverrideMs?: number): Promise<ManagedExit> {
    const graceMs = Math.max(20, graceOverrideMs ?? child.stopGraceMs);
    if (process.platform === "win32") {
      if (!child.isExited() && child.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            timeout: graceMs,
          });
        } catch {
          try {
            child.child.kill("SIGKILL");
          } catch {
            // Best effort.
          }
        }
      }
      const exit = await child.exited;
      child.child.stdout?.destroy();
      child.child.stderr?.destroy();
      await Promise.race([child.streamsDone, sleep(100)]);
      return exit;
    }

    // POSIX: capture descendant tree BEFORE signaling so detached runner jobs are included.
    if (hasLiveTreeMembersPosix(child)) {
      signalTrackedTreePosix(child, "SIGTERM");

      const graceDeadline = Date.now() + graceMs;
      while (hasLiveTreeMembersPosix(child) && Date.now() < graceDeadline) {
        await Promise.race([
          child.isExited() ? sleep(TREE_POLL_INTERVAL_MS) : child.exited,
          sleep(TREE_POLL_INTERVAL_MS),
        ]);
      }

      if (hasLiveTreeMembersPosix(child)) {
        signalTrackedTreePosix(child, "SIGKILL");
        const killDeadline = Date.now() + HARD_KILL_WAIT_CAP_MS;
        while (hasLiveTreeMembersPosix(child) && Date.now() < killDeadline) {
          await Promise.race([
            child.isExited() ? sleep(TREE_POLL_INTERVAL_MS) : child.exited,
            sleep(TREE_POLL_INTERVAL_MS),
          ]);
        }
      }
    }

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
