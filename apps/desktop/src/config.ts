// Desktop app-data storage and strict non-secret configuration.
// Enforces 0700 dirs, 0600 files, atomic temp+rename writes, ancestor-wide symlink refusal,
// FD-anchored directory identity verification (`O_DIRECTORY | O_NOFOLLOW`, `fchmodSync`, dev/ino
// checks), strict server URL validation, and Zod strict schema validation so runner tokens or
// session cookies are never written to desktop config.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, parse, relative, resolve, sep } from "node:path";
import { PRODUCT } from "@vanr/product";
import { z } from "zod";
import { DEFAULT_QUICK_OPEN_HOTKEY, validateAccelerator } from "./hotkeys.ts";

export const DESKTOP_CONFIG_DIR_ENV = `${PRODUCT.slug.toUpperCase()}_DESKTOP_CONFIG_DIR`;
export const DESKTOP_CONFIG_FILENAME = "desktop.json";
export const MAX_CONFIG_FILE_BYTES = 64 * 1024;

export type DesktopConfigErrorCode =
  | "invalid_url"
  | "symlink_rejected"
  | "invalid_path"
  | "invalid_config"
  | "config_too_large";

export class DesktopConfigError extends Error {
  constructor(
    readonly code: DesktopConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DesktopConfigError";
  }
}

export interface WindowBounds {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

export interface DesktopConfig {
  readonly version: 1;
  readonly serverUrl: string | null;
  readonly workspaceId: string | null;
  readonly quickOpenHotkey: string;
  readonly notificationsEnabled: boolean;
  /** Starts the embedded runner on launch ONLY when it is already explicitly paired (D5-5). */
  readonly autoStartRunner: boolean;
  /** Runner self-update preference; defaults off with no paid desktop auto-updater backend (D5-5). */
  readonly runnerAutoUpdate: boolean;
  readonly windowBounds: WindowBounds;
  readonly trayPollIntervalMs: number;
}

export interface ResolveConfigDirOptions {
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Exact loopback check for plain HTTP allowances (`localhost`, `127.0.0.1`, `[::1]`). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Validates and normalizes a Vanr server base URL.
 * Requires `https:` for all non-loopback hosts, allows `http:` only for exact loopback hosts,
 * and rejects embedded credentials, non-HTTP(S) schemes, query strings, fragments, and control chars.
 */
export function validateServerUrl(input: string): string {
  if (typeof input !== "string") {
    throw new DesktopConfigError("invalid_url", "Server URL must be a string");
  }
  if (hasControlChars(input)) {
    throw new DesktopConfigError(
      "invalid_url",
      "Server URL must not be empty or contain whitespace/control chars",
    );
  }
  const trimmed = input.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    throw new DesktopConfigError(
      "invalid_url",
      "Server URL must not be empty or contain whitespace/control chars",
    );
  }

  // Reject any raw userinfo marker (`@`) inside the authority, including empty `http://:@host`.
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd > 0) {
    const afterScheme = trimmed.slice(schemeEnd + 3);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const authority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (authority.includes("@")) {
      throw new DesktopConfigError("invalid_url", "Server URL must not contain embedded credentials");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DesktopConfigError("invalid_url", "Server URL is not a valid URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new DesktopConfigError(
      "invalid_url",
      `Unsupported server URL scheme "${parsed.protocol}"; use https: (or http: for loopback)`,
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new DesktopConfigError("invalid_url", "Server URL must not contain embedded credentials");
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw new DesktopConfigError("invalid_url", "Server URL must not contain query parameters or fragments");
  }

  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new DesktopConfigError(
      "invalid_url",
      `Plain http: is only allowed for loopback hosts; use https: for "${parsed.hostname}"`,
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/** Returns true only when `candidateUrl` is HTTP(S) without credentials and matches `trustedServerUrl`'s exact origin. */
export function isSameTrustedOrigin(candidateUrl: string, trustedServerUrl: string): boolean {
  let trustedOrigin: string;
  try {
    trustedOrigin = new URL(validateServerUrl(trustedServerUrl)).origin;
  } catch {
    return false;
  }
  if (typeof candidateUrl !== "string" || candidateUrl.trim() === "" || hasControlChars(candidateUrl)) {
    return false;
  }
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return parsed.origin === trustedOrigin;
  } catch {
    return false;
  }
}

/**
 * Resolves the OS-appropriate application data directory for Vanr Desktop.
 * Supports `VANR_DESKTOP_CONFIG_DIR` override for tests and portable installations.
 */
export function resolveDesktopConfigDir(options: ResolveConfigDirOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env[DESKTOP_CONFIG_DIR_ENV]?.trim();
  if (override) {
    if (override.includes("\0")) {
      throw new DesktopConfigError("invalid_path", `${DESKTOP_CONFIG_DIR_ENV} contains a NUL byte`);
    }
    return resolve(override);
  }

  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();

  if (platform === "darwin") {
    return join(home, "Library", "Application Support", PRODUCT.name);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData && !appData.includes("\0")) {
      return join(appData, PRODUCT.name);
    }
    return join(home, "AppData", "Roaming", PRODUCT.name);
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && !xdg.includes("\0") ? xdg : join(home, ".config");
  return join(base, `${PRODUCT.slug}-desktop`);
}

export const desktopConfigPath = (configDir: string): string => join(configDir, DESKTOP_CONFIG_FILENAME);
export const embeddedRunnerHome = (configDir: string): string => join(configDir, "runner");

const workspaceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, "Workspace ID must contain only letters, digits, underscores, or hyphens");

const serverUrlSchema = z.string().transform((value, ctx) => {
  try {
    return validateServerUrl(value);
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid server URL",
    });
    return z.NEVER;
  }
});

const hotkeySchema = z.string().transform((value, ctx) => {
  try {
    return validateAccelerator(value);
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : "Invalid quick-open hotkey",
    });
    return z.NEVER;
  }
});

const windowBoundsSchema = z
  .object({
    x: z.number().int().min(-16_384).max(16_384).optional(),
    y: z.number().int().min(-16_384).max(16_384).optional(),
    width: z.number().int().min(480).max(8_192),
    height: z.number().int().min(360).max(8_192),
  })
  .strict();

/**
 * Strict schema for non-secret desktop preferences.
 * Unknown properties (such as `token`, `cookie`, `apiKey`, or `password`) are rejected.
 */
export const DesktopConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    serverUrl: serverUrlSchema.nullable().default(null),
    workspaceId: workspaceIdSchema.nullable().default(null),
    quickOpenHotkey: hotkeySchema.default(DEFAULT_QUICK_OPEN_HOTKEY),
    notificationsEnabled: z.boolean().default(true),
    autoStartRunner: z.boolean().default(true),
    runnerAutoUpdate: z.boolean().default(false),
    windowBounds: windowBoundsSchema.default({ width: 1280, height: 840 }),
    trayPollIntervalMs: z.number().int().min(2_000).max(300_000).default(15_000),
  })
  .strict();

export type DesktopConfigInput = z.input<typeof DesktopConfigSchema>;

export function createDefaultDesktopConfig(): DesktopConfig {
  return DesktopConfigSchema.parse({});
}

export function parseDesktopConfig(raw: unknown): DesktopConfig {
  const result = DesktopConfigSchema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path.length ? `${first.path.join(".")}: ` : "";
    throw new DesktopConfigError(
      "invalid_config",
      `Invalid desktop config: ${path}${first?.message ?? "schema mismatch"}`,
    );
  }
  return result.data;
}

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function isDarwinSystemRootSymlink(fullPath: string, depth: number): boolean {
  return process.platform === "darwin" && depth === 0 && (fullPath === "/var" || fullPath === "/tmp");
}

/**
 * Walks every path component from filesystem root down to `dirPath`, refusing any symlinked
 * ancestor or leaf component. When `createMissing` is true, creates missing segments one at a
 * time with 0700 mode rather than following intermediate symlinks.
 */
function walkVerifiedDirectory(dirPath: string, createMissing: boolean): string | null {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    throw new DesktopConfigError("invalid_path", "Directory path is invalid");
  }
  const absDir = resolve(dirPath);
  const { root } = parse(absDir);
  const rel = relative(root, absDir);
  const segments = rel ? rel.split(sep).filter(Boolean) : [];

  let cursor = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    cursor = join(cursor, seg);
    const stat = lstatOrNull(cursor);

    if (stat) {
      if (stat.isSymbolicLink()) {
        if (isDarwinSystemRootSymlink(cursor, i)) {
          continue;
        }
        throw new DesktopConfigError("symlink_rejected", `Refusing symlinked path component: ${cursor}`);
      }
      if (!stat.isDirectory()) {
        throw new DesktopConfigError("invalid_path", `Expected directory at path component: ${cursor}`);
      }
      continue;
    }

    if (!createMissing) {
      return null;
    }

    try {
      mkdirSync(cursor, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
    }
    const after = lstatOrNull(cursor);
    if (!after || after.isSymbolicLink() || !after.isDirectory()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked directory: ${cursor}`);
    }
  }

  return absDir;
}

interface VerifiedDirHandle {
  readonly absDir: string;
  readonly fd: number | null;
  readonly dev: number;
  readonly ino: number;
}

function openVerifiedDirHandle(dirPath: string, createMissing: boolean): VerifiedDirHandle | null {
  const absDir = walkVerifiedDirectory(dirPath, createMissing);
  if (absDir === null) return null;

  if (process.platform === "win32") {
    const stat = lstatOrNull(absDir);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked directory: ${absDir}`);
    }
    return { absDir, fd: null, dev: stat.dev, ino: stat.ino };
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(absDir, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked directory: ${absDir}`);
    }
    if (code === "ENOTDIR") {
      throw new DesktopConfigError("invalid_path", `Expected directory at: ${absDir}`);
    }
    if (code === "ENOENT" && !createMissing) return null;
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory()) {
      throw new DesktopConfigError("invalid_path", `Expected directory at: ${absDir}`);
    }
    return { absDir, fd, dev: stat.dev, ino: stat.ino };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function closeDirHandle(handle: VerifiedDirHandle): void {
  if (handle.fd !== null) {
    try {
      closeSync(handle.fd);
    } catch {
      // Best-effort close.
    }
  }
}

/** Re-verifies every ancestor and checks the directory's device/inode matches the held handle. */
function assertDirHandleStable(handle: VerifiedDirHandle): void {
  const checked = walkVerifiedDirectory(handle.absDir, false);
  if (checked !== handle.absDir) {
    throw new DesktopConfigError("invalid_path", `Directory disappeared during operation: ${handle.absDir}`);
  }
  const current = lstatOrNull(handle.absDir);
  if (!current || current.isSymbolicLink() || !current.isDirectory()) {
    throw new DesktopConfigError("symlink_rejected", `Directory replaced by symlink: ${handle.absDir}`);
  }
  if (process.platform !== "win32" && (current.dev !== handle.dev || current.ino !== handle.ino)) {
    throw new DesktopConfigError(
      "symlink_rejected",
      `Directory identity changed during private file operation: ${handle.absDir}`,
    );
  }
}

function assertLeafInsideDir(absDir: string, filePath: string): string {
  const absFile = resolve(filePath);
  const name = basename(absFile);
  if (!name || name === "." || name === ".." || join(absDir, name) !== absFile) {
    throw new DesktopConfigError(
      "invalid_path",
      `Target file must be a direct child of verified directory: ${absDir}`,
    );
  }
  return absFile;
}

/**
 * Ensures a directory exists with 0700 permissions (applied via `fchmodSync` on an FD opened with
 * `O_DIRECTORY | O_NOFOLLOW`) and refuses symlinks along the entire ancestor path.
 */
export function ensurePrivateDir(dirPath: string): void {
  const handle = openVerifiedDirHandle(dirPath, true);
  if (!handle) {
    throw new DesktopConfigError("invalid_path", `Could not create private directory: ${dirPath}`);
  }
  try {
    if (handle.fd !== null) {
      fchmodSync(handle.fd, 0o700);
    }
    assertDirHandleStable(handle);
  } finally {
    closeDirHandle(handle);
  }
}

/**
 * Reads a private UTF-8 file after verifying all ancestor directories, holding an FD anchor on the
 * directory, opening the file with `O_NOFOLLOW`, and enforcing an upper byte bound.
 */
export function readPrivateFile(
  dirPath: string,
  filePath: string,
  maxBytes: number = MAX_CONFIG_FILE_BYTES,
): string | null {
  const handle = openVerifiedDirHandle(dirPath, false);
  if (!handle) return null;

  let fileFd: number | null = null;
  try {
    const absFile = assertLeafInsideDir(handle.absDir, filePath);
    const fileStat = lstatOrNull(absFile);
    if (!fileStat) return null;
    if (fileStat.isSymbolicLink()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${absFile}`);
    }
    if (!fileStat.isFile()) {
      throw new DesktopConfigError("invalid_path", `Expected regular file: ${absFile}`);
    }

    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    try {
      fileFd = openSync(absFile, fsConstants.O_RDONLY | noFollow);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") {
        throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${absFile}`);
      }
      if (code === "ENOENT") return null;
      throw err;
    }

    assertDirHandleStable(handle);

    const stat = fstatSync(fileFd);
    if (!stat.isFile()) {
      throw new DesktopConfigError("invalid_path", `Expected regular file: ${absFile}`);
    }
    if (stat.size > maxBytes) {
      throw new DesktopConfigError(
        "config_too_large",
        `File exceeds maximum size of ${maxBytes} bytes: ${absFile}`,
      );
    }
    return readFileSync(fileFd, "utf8");
  } finally {
    if (fileFd !== null) {
      try {
        closeSync(fileFd);
      } catch {
        // Best-effort close.
      }
    }
    closeDirHandle(handle);
  }
}

/**
 * Atomically writes a 0600 private file inside an ancestor-verified, FD-anchored 0700 directory,
 * refusing symlinks on every ancestor component and the leaf file.
 */
export function writePrivateFileAtomic(dirPath: string, filePath: string, data: string): void {
  const handle = openVerifiedDirHandle(dirPath, true);
  if (!handle) {
    throw new DesktopConfigError("invalid_path", `Could not open private directory: ${dirPath}`);
  }

  const absFile = assertLeafInsideDir(handle.absDir, filePath);
  const tmpName = `.${basename(absFile)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(handle.absDir, tmpName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;

  let tmpFd: number | null = null;
  try {
    if (handle.fd !== null) {
      fchmodSync(handle.fd, 0o700);
    }

    const existing = lstatOrNull(absFile);
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${absFile}`);
      }
      if (!existing.isFile()) {
        throw new DesktopConfigError("invalid_path", `Expected regular file: ${absFile}`);
      }
    }

    assertDirHandleStable(handle);
    tmpFd = openSync(tmpPath, flags, 0o600);
    const bytes = Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(tmpFd, bytes, offset, bytes.byteLength - offset);
    }
    if (process.platform !== "win32") {
      fchmodSync(tmpFd, 0o600);
    }
    fsyncSync(tmpFd);
    closeSync(tmpFd);
    tmpFd = null;

    // Re-verify directory identity and target non-symlink status right before rename.
    assertDirHandleStable(handle);
    const preRename = lstatOrNull(absFile);
    if (preRename?.isSymbolicLink()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${absFile}`);
    }
    renameSync(tmpPath, absFile);

    if (handle.fd !== null) {
      try {
        fsyncSync(handle.fd);
      } catch {
        // Some filesystems disallow fsync on directory FDs; file data was already fsynced.
      }
    }
  } catch (err) {
    if (tmpFd !== null) {
      try {
        closeSync(tmpFd);
      } catch {
        // Best-effort close on failure path.
      }
    }
    rmSync(tmpPath, { force: true });
    throw err;
  } finally {
    closeDirHandle(handle);
  }
}

/** Reads and validates `desktop.json`, returning `null` if it does not exist yet. */
export function readDesktopConfig(configDir: string): DesktopConfig | null {
  const path = desktopConfigPath(configDir);
  const rawText = readPrivateFile(configDir, path, MAX_CONFIG_FILE_BYTES);
  if (rawText === null) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new DesktopConfigError("invalid_config", `Desktop config is not valid JSON: ${path}`);
  }
  return parseDesktopConfig(parsedJson);
}

/** Loads `desktop.json` or returns validated default preferences when none exists yet. */
export function loadDesktopConfig(configDir: string): DesktopConfig {
  return readDesktopConfig(configDir) ?? createDefaultDesktopConfig();
}

/** Validates and atomically persists non-secret desktop preferences with 0700/0600 permissions. */
export function writeDesktopConfig(configDir: string, config: DesktopConfigInput): DesktopConfig {
  const validated = parseDesktopConfig(config);
  const path = desktopConfigPath(configDir);
  writePrivateFileAtomic(configDir, path, `${JSON.stringify(validated, null, 2)}\n`);
  return validated;
}

/** Applies a validated partial update to the persisted desktop configuration. */
export function updateDesktopConfig(configDir: string, patch: Partial<DesktopConfigInput>): DesktopConfig {
  const current = loadDesktopConfig(configDir);
  return writeDesktopConfig(configDir, { ...current, ...patch });
}
