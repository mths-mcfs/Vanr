// Desktop app-data storage and strict non-secret configuration.
// Enforces 0700 dirs, 0600 files, atomic temp+rename writes, symlink refusal (lstat + O_NOFOLLOW),
// strict server URL validation (https or exact loopback http), and Zod strict schema validation so
// runner tokens or session cookies are never written to desktop config.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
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
import { basename, join, resolve } from "node:path";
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

/** Ensures a directory exists with 0700 permissions and refuses symlinks or non-directory targets. */
export function ensurePrivateDir(dirPath: string): void {
  const existing = lstatOrNull(dirPath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked directory: ${dirPath}`);
    }
    if (!existing.isDirectory()) {
      throw new DesktopConfigError("invalid_path", `Expected directory at: ${dirPath}`);
    }
  } else {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const created = lstatOrNull(dirPath);
    if (!created || created.isSymbolicLink() || !created.isDirectory()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked directory: ${dirPath}`);
    }
  }
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
}

/**
 * Reads a private UTF-8 file without following symlinks on either directory or file,
 * enforcing an upper byte limit to avoid unbounded memory reads.
 */
export function readPrivateFile(
  dirPath: string,
  filePath: string,
  maxBytes: number = MAX_CONFIG_FILE_BYTES,
): string | null {
  const dirStat = lstatOrNull(dirPath);
  if (!dirStat) return null;
  if (dirStat.isSymbolicLink()) {
    throw new DesktopConfigError("symlink_rejected", `Refusing symlinked config directory: ${dirPath}`);
  }
  if (!dirStat.isDirectory()) {
    throw new DesktopConfigError("invalid_path", `Config directory is not a directory: ${dirPath}`);
  }

  const fileStat = lstatOrNull(filePath);
  if (!fileStat) return null;
  if (fileStat.isSymbolicLink()) {
    throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${filePath}`);
  }
  if (!fileStat.isFile()) {
    throw new DesktopConfigError("invalid_path", `Expected regular file: ${filePath}`);
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${filePath}`);
    }
    if (code === "ENOENT") return null;
    throw err;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new DesktopConfigError("invalid_path", `Expected regular file: ${filePath}`);
    }
    if (stat.size > maxBytes) {
      throw new DesktopConfigError(
        "config_too_large",
        `File exceeds maximum size of ${maxBytes} bytes: ${filePath}`,
      );
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Atomically writes a 0600 private file inside a 0700 directory, refusing symlinks. */
export function writePrivateFileAtomic(dirPath: string, filePath: string, data: string): void {
  ensurePrivateDir(dirPath);

  const existing = lstatOrNull(filePath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${filePath}`);
    }
    if (!existing.isFile()) {
      throw new DesktopConfigError("invalid_path", `Expected regular file: ${filePath}`);
    }
  }

  const tmpName = `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(dirPath, tmpName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;

  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    const bytes = Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    }
    if (process.platform !== "win32") {
      fchmodSync(fd, 0o600);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    // Re-check right before rename so a concurrent symlink swap fails cleanly.
    const preRename = lstatOrNull(filePath);
    if (preRename?.isSymbolicLink()) {
      throw new DesktopConfigError("symlink_rejected", `Refusing symlinked file: ${filePath}`);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close on failure path.
      }
    }
    rmSync(tmpPath, { force: true });
    throw err;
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
