// OS lifecycle helpers for Vanr Desktop: single-instance PID lock anchored to a verified
// dirfd (`posix-fs.ts`), opt-in login autostart generators/sync (Linux, macOS, Windows) with
// injectable FS/exec, and fail-closed `vanr://` deep-link parsing.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PRODUCT } from "@vanr/product";
import { DesktopConfigError, ensurePrivateDir, validateServerUrl } from "./config.ts";
import { getPosixDirOps, POSIX_ERRNO } from "./posix-fs.ts";

export const INSTANCE_LOCK_FILENAME = "instance.lock";
const MAX_LOCK_FILE_BYTES = 4_096;
const MAX_LOCK_ATTEMPTS = 3;
const MAX_DEEP_LINK_LENGTH = 2_048;

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const PAIR_CODE_RE = /^[A-Za-z0-9-]{4,32}$/;

// ---- Single-instance lock ----

export type SingleInstanceLockFailureReason =
  | "already_running"
  | "invalid_lock"
  | "symlink_rejected"
  | "io_error";

export class SingleInstanceLockError extends Error {
  constructor(
    readonly reason: SingleInstanceLockFailureReason,
    readonly existingPid: number | null,
    message: string,
  ) {
    super(message);
    this.name = "SingleInstanceLockError";
  }
}

export interface SingleInstanceLockHandle {
  readonly lockPath: string;
  readonly pid: number;
  release(): void;
}

export type SingleInstanceLockResult =
  | { readonly acquired: true; readonly lock: SingleInstanceLockHandle }
  | {
      readonly acquired: false;
      readonly reason: SingleInstanceLockFailureReason;
      readonly existingPid: number | null;
      readonly message: string;
    };

export interface SingleInstanceLockOptions {
  readonly pid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
}

interface LockRecord {
  readonly pid: number;
  readonly token?: string;
}

/** Returns true when `pid` refers to a live process (`EPERM` counts as alive: fail-closed). */
export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function safeCloseFd(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Best-effort close.
  }
}

function readBoundedUtf8(fd: number, maxBytes: number): string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const remaining = maxBytes + 1 - total;
    const buf = Buffer.allocUnsafe(remaining);
    const n = readSync(fd, buf, 0, buf.byteLength, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(n === buf.byteLength ? buf : buf.subarray(0, n));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseLockRecord(rawText: string): LockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const pid = obj.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (obj.token !== undefined && (typeof obj.token !== "string" || obj.token.length === 0)) return null;
  return {
    pid,
    ...(typeof obj.token === "string" ? { token: obj.token } : {}),
  };
}

function openVerifiedLockDir(configDir: string): {
  absDir: string;
  dirFd: number | null;
  ops: ReturnType<typeof getPosixDirOps>;
} {
  ensurePrivateDir(configDir);
  const absDir = resolve(configDir);
  const ops = getPosixDirOps();
  if (process.platform === "win32") {
    const st = lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked lock directory: ${absDir}`);
    }
    return { absDir, dirFd: null, ops: null };
  }
  const dirFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_DIRECTORY ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (ops?.cloexecFlag ?? 0);
  const dirFd = openSync(absDir, dirFlags);
  try {
    if (!fstatSync(dirFd).isDirectory()) {
      throw new DesktopConfigError("invalid_path", `Expected directory at: ${absDir}`);
    }
  } catch (err) {
    safeCloseFd(dirFd);
    throw err;
  }
  return { absDir, dirFd, ops };
}

function readExistingLock(
  lockPath: string,
  dirFd: number | null,
  ops: ReturnType<typeof getPosixDirOps>,
): { kind: "ok"; record: LockRecord } | { kind: "missing" | "symlink" | "invalid" } {
  let fd: number | null = null;
  try {
    if (ops && dirFd !== null) {
      const readFlags =
        fsConstants.O_RDONLY |
        (fsConstants.O_NONBLOCK ?? 0) |
        (fsConstants.O_NOFOLLOW ?? 0) |
        ops.cloexecFlag;
      const res = ops.openat(dirFd, INSTANCE_LOCK_FILENAME, readFlags, 0);
      if (res.fd < 0) {
        if (res.errno === POSIX_ERRNO.ENOENT) return { kind: "missing" };
        if (res.errno === POSIX_ERRNO.ELOOP) return { kind: "symlink" };
        return { kind: "invalid" };
      }
      fd = res.fd;
    } else {
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(lockPath);
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "invalid" };
      }
      if (st.isSymbolicLink()) return { kind: "symlink" };
      if (!st.isFile()) return { kind: "invalid" };
      fd = openSync(lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    }

    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_LOCK_FILE_BYTES) return { kind: "invalid" };
    const text = readBoundedUtf8(fd, MAX_LOCK_FILE_BYTES);
    if (text === null) return { kind: "invalid" };
    const record = parseLockRecord(text);
    return record ? { kind: "ok", record } : { kind: "invalid" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "symlink" };
    return { kind: "invalid" };
  } finally {
    if (fd !== null) safeCloseFd(fd);
  }
}

function unlinkLock(lockPath: string, dirFd: number | null, ops: ReturnType<typeof getPosixDirOps>): boolean {
  if (ops && dirFd !== null) {
    const res = ops.unlinkat(dirFd, INSTANCE_LOCK_FILENAME, 0);
    return res.ok || res.errno === POSIX_ERRNO.ENOENT;
  }
  try {
    unlinkSync(lockPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT";
  }
}

/**
 * Acquires a fail-closed single-instance PID lock (`<configDir>/instance.lock`).
 * Refuses duplicate instances while the recorded PID is alive and rejects symlinked paths or
 * corrupt lock files instead of silently stealing them. Removes confirmed-orphan locks and retries
 * atomic `O_CREAT | O_EXCL | O_NOFOLLOW` creation.
 */
export function acquireSingleInstanceLock(
  configDir: string,
  options: SingleInstanceLockOptions = {},
): SingleInstanceLockResult {
  const pid = options.pid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const token = randomBytes(12).toString("hex");
  const lockPath = join(resolve(configDir), INSTANCE_LOCK_FILENAME);
  const fail = (
    reason: SingleInstanceLockFailureReason,
    message: string,
    existingPid: number | null = null,
  ): SingleInstanceLockResult => ({ acquired: false, reason, existingPid, message });

  let handle: ReturnType<typeof openVerifiedLockDir>;
  try {
    handle = openVerifiedLockDir(configDir);
  } catch (err) {
    const reason: SingleInstanceLockFailureReason =
      err instanceof DesktopConfigError && err.code === "symlink_rejected" ? "symlink_rejected" : "io_error";
    return fail(reason, err instanceof Error ? err.message : String(err));
  }

  try {
    const createFlags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

    for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt++) {
      let fd = -1;
      let errnoCode = 0;
      let fsCode: string | undefined;

      if (handle.ops && handle.dirFd !== null && handle.ops.canCreateViaOpenat) {
        const res = handle.ops.openat(
          handle.dirFd,
          INSTANCE_LOCK_FILENAME,
          createFlags | handle.ops.cloexecFlag,
          0o600,
        );
        fd = res.fd;
        errnoCode = res.errno;
      } else {
        try {
          fd = openSync(lockPath, createFlags, 0o600);
        } catch (err) {
          fsCode = (err as NodeJS.ErrnoException)?.code;
        }
      }

      if (fd >= 0) {
        try {
          const payload = Buffer.from(`${JSON.stringify({ pid, token, createdAt: Date.now() })}\n`, "utf8");
          let offset = 0;
          while (offset < payload.byteLength) {
            offset += writeSync(fd, payload, offset, payload.byteLength - offset);
          }
          if (process.platform !== "win32") fchmodSync(fd, 0o600);
          fsyncSync(fd);
        } catch (err) {
          safeCloseFd(fd);
          unlinkLock(lockPath, handle.dirFd, handle.ops);
          return fail("io_error", err instanceof Error ? err.message : String(err));
        }
        safeCloseFd(fd);

        let released = false;
        return {
          acquired: true,
          lock: {
            lockPath,
            pid,
            release(): void {
              if (released) return;
              released = true;
              let relHandle: ReturnType<typeof openVerifiedLockDir> | null = null;
              try {
                relHandle = openVerifiedLockDir(configDir);
                const current = readExistingLock(lockPath, relHandle.dirFd, relHandle.ops);
                if (current.kind === "ok" && current.record.pid === pid && current.record.token === token) {
                  unlinkLock(lockPath, relHandle.dirFd, relHandle.ops);
                }
              } catch {
                // Never throw during shutdown cleanup.
              } finally {
                if (relHandle?.dirFd !== null && relHandle?.dirFd !== undefined) {
                  safeCloseFd(relHandle.dirFd);
                }
              }
            },
          },
        };
      }

      if (errnoCode === POSIX_ERRNO.ELOOP || fsCode === "ELOOP") {
        return fail("symlink_rejected", `Refusing symlinked instance lock: ${lockPath}`);
      }
      if (errnoCode !== POSIX_ERRNO.EEXIST && fsCode !== "EEXIST") {
        return fail("io_error", `Could not create instance lock: ${lockPath}`);
      }

      const existing = readExistingLock(lockPath, handle.dirFd, handle.ops);
      if (existing.kind !== "ok") {
        if (existing.kind === "missing") continue;
        return existing.kind === "symlink"
          ? fail("symlink_rejected", `Refusing symlinked instance lock: ${lockPath}`)
          : fail("invalid_lock", `Existing instance lock is unreadable or invalid: ${lockPath}`);
      }
      if (isProcessAlive(existing.record.pid)) {
        return fail(
          "already_running",
          `${PRODUCT.name} is already running (pid ${existing.record.pid})`,
          existing.record.pid,
        );
      }
      // Confirmed orphan from a dead PID: remove and retry atomic creation.
      unlinkLock(lockPath, handle.dirFd, handle.ops);
    }

    return fail(
      "io_error",
      `Could not acquire instance lock after ${MAX_LOCK_ATTEMPTS} attempts: ${lockPath}`,
    );
  } finally {
    if (handle.dirFd !== null) safeCloseFd(handle.dirFd);
  }
}

// ---- OS Autostart (Linux, macOS, Windows) ----

export interface AutostartEntryOptions {
  readonly execPath: string;
  readonly args?: readonly string[];
  readonly name?: string;
  readonly identifier?: string;
}

export interface ResolveAutostartPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly env?: Record<string, string | undefined>;
}

export interface AutostartStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

export interface AutostartFs {
  mkdirSync(path: string, options: { recursive: true }): void;
  writeFileSync(path: string, content: string, options: { encoding: "utf8"; mode: number }): void;
  unlinkSync(path: string): void;
  existsSync(path: string): boolean;
  lstatSync(path: string): AutostartStat;
}

export type AutostartExec = (command: string, args: readonly string[]) => { ok: boolean; error?: string };

export interface SyncAutostartOptions extends AutostartEntryOptions, ResolveAutostartPathOptions {
  readonly enabled: boolean;
  readonly windowsStrategy?: "startup" | "registry";
  readonly fs?: AutostartFs;
  readonly exec?: AutostartExec;
}

export interface AutostartSyncResult {
  readonly ok: boolean;
  readonly platform: NodeJS.Platform;
  readonly targetPath: string;
  readonly method: "desktop-file" | "launch-agent" | "startup-cmd" | "registry";
  readonly error?: string;
}

const DEFAULT_IDENTIFIER = "dev.vanr.desktop";
const WINDOWS_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function assertSafeValue(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`${label} must not contain control characters`);
    }
  }
  return value;
}

function escapeDesktopExecArg(arg: string): string {
  const safe = assertSafeValue(arg, "autostart arg");
  const fieldEscaped = safe.replaceAll("%", "%%");
  const escaped = fieldEscaped.replace(/([\\"`$])/g, "\\$1");
  return /[\s\\"`$'<>~|&;()*?#!]/.test(safe) ? `"${escaped}"` : escaped;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeCmdArg(value: string): string {
  const safe = assertSafeValue(value, "autostart arg");
  return `"${safe.replaceAll("%", "%%").replaceAll('"', '""')}"`;
}

export function resolveAutostartPath(options: ResolveAutostartPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (platform === "darwin") {
    return join(home, "Library", "LaunchAgents", `${DEFAULT_IDENTIFIER}.plist`);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", `${PRODUCT.name}.cmd`);
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdg, "autostart", `${PRODUCT.slug}.desktop`);
}

export function generateLinuxAutostartDesktop(options: AutostartEntryOptions): string {
  const name = assertSafeValue(options.name ?? PRODUCT.name, "autostart name");
  const execTokens = [
    escapeDesktopExecArg(assertSafeValue(options.execPath, "execPath")),
    ...(options.args ?? []).map(escapeDesktopExecArg),
  ];
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${name}`,
    `Exec=${execTokens.join(" ")}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

export function generateMacosLaunchAgentPlist(options: AutostartEntryOptions): string {
  const label = assertSafeValue(options.identifier ?? DEFAULT_IDENTIFIER, "autostart identifier");
  const programArgs = [
    assertSafeValue(options.execPath, "execPath"),
    ...(options.args ?? []).map((a) => assertSafeValue(a, "autostart arg")),
  ];
  const argLines = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argLines,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function generateWindowsStartupCmd(options: AutostartEntryOptions): string {
  const execCmd = escapeCmdArg(assertSafeValue(options.execPath, "execPath"));
  const argCmd = (options.args ?? []).map(escapeCmdArg).join(" ");
  const launch = argCmd ? `start "" ${execCmd} ${argCmd}` : `start "" ${execCmd}`;
  return `@echo off\r\n${launch}\r\n`;
}

export function buildWindowsRegistryArgs(
  options: AutostartEntryOptions & { readonly enabled: boolean },
): readonly string[] {
  const valueName = assertSafeValue(options.name ?? PRODUCT.name, "autostart name");
  if (!options.enabled) {
    return ["delete", WINDOWS_RUN_KEY, "/v", valueName, "/f"];
  }
  const command = [
    `"${assertSafeValue(options.execPath, "execPath").replaceAll('"', '\\"')}"`,
    ...(options.args ?? []).map((a) => `"${assertSafeValue(a, "autostart arg").replaceAll('"', '\\"')}"`),
  ].join(" ");
  return ["add", WINDOWS_RUN_KEY, "/v", valueName, "/t", "REG_SZ", "/d", command, "/f"];
}

const defaultAutostartFs: AutostartFs = {
  mkdirSync: (path, options) => mkdirSync(path, options),
  writeFileSync: (path, content, options) => {
    const flags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(path, flags, options.mode);
    try {
      const payload = Buffer.from(content, options.encoding);
      let offset = 0;
      while (offset < payload.byteLength) {
        offset += writeSync(fd, payload, offset, payload.byteLength - offset);
      }
    } finally {
      safeCloseFd(fd);
    }
  },
  unlinkSync: (path) => unlinkSync(path),
  existsSync: (path) => existsSync(path),
  lstatSync: (path) => lstatSync(path),
};

function tryLstatAutostart(fs: AutostartFs, path: string): AutostartStat | null {
  try {
    return fs.lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** Enables or disables OS login autostart using injectable FS/exec adapters for deterministic tests. */
export function syncAutostart(options: SyncAutostartOptions): AutostartSyncResult {
  const platform = options.platform ?? process.platform;
  const fs = options.fs ?? defaultAutostartFs;
  const targetPath = resolveAutostartPath({
    platform,
    homeDir: options.homeDir,
    env: options.env,
  });

  if (platform === "win32" && options.windowsStrategy === "registry") {
    const exec = options.exec;
    if (!exec) {
      return {
        ok: false,
        platform,
        targetPath: WINDOWS_RUN_KEY,
        method: "registry",
        error: "Windows registry autostart requires an exec adapter",
      };
    }
    try {
      const res = exec("reg", buildWindowsRegistryArgs(options));
      return {
        ok: res.ok,
        platform,
        targetPath: WINDOWS_RUN_KEY,
        method: "registry",
        ...(res.error ? { error: res.error } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        platform,
        targetPath: WINDOWS_RUN_KEY,
        method: "registry",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const method =
    platform === "darwin" ? "launch-agent" : platform === "win32" ? "startup-cmd" : "desktop-file";

  try {
    const parentDir = dirname(targetPath);
    if (!options.enabled) {
      const parentStat = tryLstatAutostart(fs, parentDir);
      if (!parentStat) return { ok: true, platform, targetPath, method };
      if (parentStat.isSymbolicLink()) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Refusing symlinked autostart directory: ${parentDir}`,
        };
      }
      if (!parentStat.isDirectory()) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Autostart parent path is not a directory: ${parentDir}`,
        };
      }
      const existing = tryLstatAutostart(fs, targetPath);
      if (!existing) return { ok: true, platform, targetPath, method };
      if (existing.isDirectory()) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Refusing to remove directory at autostart path: ${targetPath}`,
        };
      }
      // Safe for both regular files and symlinks (including broken/dangling symlinks).
      fs.unlinkSync(targetPath);
      return { ok: true, platform, targetPath, method };
    }
    const content =
      platform === "darwin"
        ? generateMacosLaunchAgentPlist(options)
        : platform === "win32"
          ? generateWindowsStartupCmd(options)
          : generateLinuxAutostartDesktop(options);
    const parentStat = tryLstatAutostart(fs, parentDir);
    if (parentStat) {
      if (parentStat.isSymbolicLink()) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Refusing symlinked autostart directory: ${parentDir}`,
        };
      }
      if (!parentStat.isDirectory()) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Autostart parent path is not a directory: ${parentDir}`,
        };
      }
    } else {
      fs.mkdirSync(parentDir, { recursive: true });
      const createdParent = tryLstatAutostart(fs, parentDir);
      if (createdParent && (createdParent.isSymbolicLink() || !createdParent.isDirectory())) {
        return {
          ok: false,
          platform,
          targetPath,
          method,
          error: `Refusing invalid autostart directory: ${parentDir}`,
        };
      }
    }
    const existing = tryLstatAutostart(fs, targetPath);
    if (existing?.isSymbolicLink()) {
      return {
        ok: false,
        platform,
        targetPath,
        method,
        error: `Refusing symlinked autostart entry: ${targetPath}`,
      };
    }
    if (existing?.isDirectory()) {
      return {
        ok: false,
        platform,
        targetPath,
        method,
        error: `Refusing directory at autostart entry: ${targetPath}`,
      };
    }
    fs.writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o644 });
    return { ok: true, platform, targetPath, method };
  } catch (err) {
    return {
      ok: false,
      platform,
      targetPath,
      method,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---- Deep-link `vanr://` fail-closed parser ----

export type ParsedDeepLink =
  | {
      readonly kind: "open";
      readonly route: "home" | "decisions" | "sectors" | "sector";
      readonly workspaceId?: string;
      readonly sectorId?: string;
    }
  | {
      readonly kind: "pair";
      readonly code?: string;
      readonly serverUrl?: string;
    };

function hasUnsafeDeepLinkChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  if (/[\s\\#<>'"`]/.test(raw)) return true;
  if (/%00/i.test(raw)) return true;
  const queryStart = raw.indexOf("?");
  const preQuery = queryStart >= 0 ? raw.slice(0, queryStart) : raw;
  return /%(?:2e|2f|5c)/i.test(preQuery);
}

/**
 * Parses and validates an incoming `vanr://` deep link strictly (fail-closed).
 * Accepts only known safe routes: `vanr://open[/workspace/<id>][/decisions|/sectors[ /<sectorId>]]`
 * and `vanr://pair[?code=<CODE>&server=<HTTPS_OR_LOOPBACK_URL>]`.
 */
export function parseDeepLinkUrl(raw: string): ParsedDeepLink | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_DEEP_LINK_LENGTH) return null;
  if (!/^vanr:\/\//i.test(raw)) return null;
  if (hasUnsafeDeepLinkChars(raw)) return null;

  const afterScheme = raw.slice("vanr://".length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
  if (!authority || authority.includes("@") || authority.includes(":")) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (parsed.protocol !== "vanr:") return null;
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "" || parsed.hash !== "") {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "open") {
    if (parsed.search !== "") return null;
    if (parsed.pathname.includes("//")) return null;

    const trimmedPath = parsed.pathname.replace(/\/+$/, "");
    if (trimmedPath === "") return { kind: "open", route: "home" };

    const segments = trimmedPath.slice(1).split("/");
    let workspaceId: string | undefined;
    let rest = segments;

    if (segments[0] === "workspace") {
      const wsId = segments[1];
      if (!wsId || !ID_RE.test(wsId)) return null;
      workspaceId = wsId;
      rest = segments.slice(2);
    }

    if (rest.length === 0) {
      return { kind: "open", route: "home", ...(workspaceId ? { workspaceId } : {}) };
    }
    if (rest.length === 1 && rest[0] === "decisions") {
      return { kind: "open", route: "decisions", ...(workspaceId ? { workspaceId } : {}) };
    }
    if (rest.length === 1 && rest[0] === "sectors") {
      return { kind: "open", route: "sectors", ...(workspaceId ? { workspaceId } : {}) };
    }
    if (rest.length === 2 && rest[0] === "sectors" && rest[1] && ID_RE.test(rest[1])) {
      return {
        kind: "open",
        route: "sector",
        ...(workspaceId ? { workspaceId } : {}),
        sectorId: rest[1],
      };
    }
    return null;
  }

  if (host === "pair") {
    if (parsed.pathname !== "" && parsed.pathname !== "/") return null;
    const seen = new Set<string>();
    let code: string | undefined;
    let serverUrl: string | undefined;

    for (const [key, value] of parsed.searchParams.entries()) {
      if (seen.has(key)) return null;
      seen.add(key);

      if (key === "code") {
        if (!PAIR_CODE_RE.test(value)) return null;
        code = value;
        continue;
      }
      if (key === "server") {
        try {
          serverUrl = validateServerUrl(value);
        } catch {
          return null;
        }
        continue;
      }
      return null;
    }

    return {
      kind: "pair",
      ...(code ? { code } : {}),
      ...(serverUrl ? { serverUrl } : {}),
    };
  }

  return null;
}
