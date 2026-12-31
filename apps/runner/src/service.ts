import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { PRODUCT } from "@vanr/product";
import { HOME_ENV, readConfig, runnerHome as resolveRunnerHome } from "./config";

export type ServicePlatform = "linux" | "darwin" | "win32";
export type ServiceState = "running" | "stopped" | "not_installed";

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type ExecFn = (cmd: string, args: readonly string[]) => ExecResult;

export interface ServiceFs {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options: { recursive: true; mode?: number }): void;
  writeFileSync(path: string, data: string, options: { encoding: "utf8"; mode?: number }): void;
  rmSync(path: string, options?: { force?: boolean }): void;
  chmodSync?(path: string, mode: number): void;
}

export interface ServiceOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  runnerHome?: string;
  runnerName?: string;
  command?: readonly string[];
  uid?: number;
  exec?: ExecFn;
  fs?: ServiceFs;
  isPaired?: (home: string) => boolean;
}

export interface ServiceManifest {
  platform: ServicePlatform;
  name: string;
  path: string;
  content: string;
  logsDir?: string;
}

export interface ServiceStatus {
  platform: ServicePlatform;
  name: string;
  path: string;
  state: ServiceState;
  enabled?: boolean;
}

export interface ServiceUninstallResult {
  platform: ServicePlatform;
  name: string;
  path: string;
  removed: boolean;
}

interface ResolvedContext {
  platform: ServicePlatform;
  homeDir: string;
  runnerHome: string;
  customHome: boolean;
  runnerName: string;
  command: string[];
  uid: number;
  exec: ExecFn;
  fs: ServiceFs;
  isPaired: (home: string) => boolean;
}

const DEFAULT_FS: ServiceFs = {
  existsSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
};

function defaultExec(cmd: string, args: readonly string[]): ExecResult {
  const res = spawnSync(cmd, [...args], { encoding: "utf8", timeout: 15_000 });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function assertSafe(value: string, label: string): string {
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

function assertSafeName(name: string): string {
  const safe = assertSafe(name, "runner name");
  if (safe === "." || safe === ".." || !/^[A-Za-z0-9._-]+$/.test(safe)) {
    throw new Error(`Invalid runner name: ${safe}`);
  }
  return safe;
}

function validatePlatform(platform: NodeJS.Platform): ServicePlatform {
  if (platform === "linux" || platform === "darwin" || platform === "win32") return platform;
  throw new Error(`Unsupported platform for service management: ${platform}`);
}

function defaultCommand(platform: ServicePlatform): string[] {
  const p = platform === "win32" ? win32 : posix;
  const script = process.argv[1];
  return script && /\.(m?js|ts)$/.test(script)
    ? [process.execPath, p.resolve(script), "start"]
    : [process.execPath, "start"];
}

function resolveContext(opts: ServiceOptions = {}): ResolvedContext {
  const platform = validatePlatform(opts.platform ?? process.platform);
  const p = platform === "win32" ? win32 : posix;
  const homeDir = assertSafe(
    opts.homeDir ??
      (platform === "win32" ? process.env.USERPROFILE || homedir() : process.env.HOME || homedir()),
    "homeDir",
  );
  const defaultHome = p.join(homeDir, PRODUCT.runnerDir);
  const runnerHome = assertSafe(
    opts.runnerHome ?? (opts.homeDir !== undefined ? defaultHome : resolveRunnerHome()),
    "runnerHome",
  );
  const runnerName = assertSafeName(opts.runnerName ?? PRODUCT.runnerName);
  const rawCommand = opts.command ?? defaultCommand(platform);
  if (rawCommand.length === 0) {
    throw new Error("command must contain at least one element");
  }
  const command = rawCommand.map((arg) => assertSafe(arg, "command argument"));
  return {
    platform,
    homeDir,
    runnerHome,
    customHome: p.resolve(runnerHome) !== p.resolve(defaultHome),
    runnerName,
    command,
    uid: opts.uid ?? process.getuid?.() ?? 0,
    exec: opts.exec ?? defaultExec,
    fs: opts.fs ?? DEFAULT_FS,
    isPaired: opts.isPaired ?? ((home) => readConfig(home) !== null),
  };
}

function escapeSystemdArg(arg: string): string {
  const safe = assertSafe(arg, "command argument");
  const escaped = safe
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$");
  return /^[A-Za-z0-9._/:=-]+$/.test(safe) ? safe : `"${escaped}"`;
}

function escapeSystemdEnvValue(value: string): string {
  return assertSafe(value, "environment value")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%");
}

function escapeXml(value: string): string {
  return assertSafe(value, "plist value")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeCmdQuoted(value: string, label: string, doubleTrailingBackslash = false): string {
  const safe = assertSafe(value, label);
  if (safe.includes('"')) {
    throw new Error(`${label} must not contain double quotes on Windows`);
  }
  const escaped = safe.replaceAll("%", "%%");
  return doubleTrailingBackslash ? escaped.replace(/\\+$/, (m) => `${m}${m}`) : escaped;
}

function windowsTaskName(runnerName: string): string {
  if (runnerName === PRODUCT.runnerName) return "VanrRunner";
  const parts = runnerName
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`);
  return parts.join("") || "VanrRunner";
}

function renderLinuxManifest(ctx: ResolvedContext): ServiceManifest {
  const name = `${ctx.runnerName}.service`;
  const path = posix.join(ctx.homeDir, ".config", "systemd", "user", name);
  const lines = [
    "[Unit]",
    `Description=${ctx.runnerName}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${ctx.command.map(escapeSystemdArg).join(" ")}`,
    "Restart=always",
    "RestartSec=5",
    ...(ctx.customHome ? [`Environment="${HOME_ENV}=${escapeSystemdEnvValue(ctx.runnerHome)}"`] : []),
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return { platform: "linux", name, path, content: lines.join("\n") };
}

function renderDarwinManifest(ctx: ResolvedContext): ServiceManifest {
  const label = `io.${PRODUCT.slug}.${ctx.runnerName}`;
  const path = posix.join(ctx.homeDir, "Library", "LaunchAgents", `${label}.plist`);
  const logsDir = posix.join(ctx.runnerHome, "logs");
  const outPath = posix.join(logsDir, `${ctx.runnerName}.out.log`);
  const errPath = posix.join(logsDir, `${ctx.runnerName}.err.log`);
  const argLines = ctx.command.map((arg) => `    <string>${escapeXml(arg)}</string>`);
  const envBlock = ctx.customHome
    ? [
        "  <key>EnvironmentVariables</key>",
        "  <dict>",
        `    <key>${escapeXml(HOME_ENV)}</key>`,
        `    <string>${escapeXml(ctx.runnerHome)}</string>`,
        "  </dict>",
      ]
    : [];
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...argLines,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    ...envBlock,
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(outPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(errPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ];
  return { platform: "darwin", name: label, path, logsDir, content: lines.join("\n") };
}

function renderWindowsManifest(ctx: ResolvedContext): ServiceManifest {
  const name = windowsTaskName(ctx.runnerName);
  const path = win32.join(ctx.runnerHome, `${ctx.runnerName}-service.cmd`);
  const args = ctx.command.map((arg) => `"${escapeCmdQuoted(arg, "command argument", true)}"`).join(" ");
  const lines = [
    "@echo off",
    "setlocal",
    ...(ctx.customHome ? [`set "${HOME_ENV}=${escapeCmdQuoted(ctx.runnerHome, "runnerHome")}"`] : []),
    args,
    "exit /b %ERRORLEVEL%",
    "",
  ];
  return { platform: "win32", name, path, content: lines.join("\r\n") };
}

function manifestForContext(ctx: ResolvedContext): ServiceManifest {
  if (ctx.platform === "linux") return renderLinuxManifest(ctx);
  if (ctx.platform === "darwin") return renderDarwinManifest(ctx);
  return renderWindowsManifest(ctx);
}

function execOrThrow(exec: ExecFn, cmd: string, args: readonly string[]): ExecResult {
  const res = exec(cmd, args);
  if (res.status !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || res.error?.message || `exit ${res.status}`;
    throw new Error(`${cmd} ${args.join(" ")} failed: ${detail}`);
  }
  return res;
}

function parseWindowsCsvStatus(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const match = firstLine.match(/^"(?:[^"]|"")*","(?:[^"]|"")*","((?:[^"]|"")*)"/);
  return match ? (match[1] ?? "").replaceAll('""', '"') : null;
}

export function renderServiceManifest(opts: ServiceOptions = {}): ServiceManifest {
  return manifestForContext(resolveContext(opts));
}

export function installService(opts: ServiceOptions = {}): ServiceManifest {
  const ctx = resolveContext(opts);
  if (!ctx.isPaired(ctx.runnerHome)) {
    throw new Error(`Not paired yet. Run: ${ctx.runnerName} pair --server <url>`);
  }
  const manifest = manifestForContext(ctx);
  if (ctx.platform === "linux") {
    ctx.fs.mkdirSync(posix.dirname(manifest.path), { recursive: true, mode: 0o755 });
    ctx.fs.writeFileSync(manifest.path, manifest.content, { encoding: "utf8", mode: 0o644 });
    execOrThrow(ctx.exec, "systemctl", ["--user", "daemon-reload"]);
    execOrThrow(ctx.exec, "systemctl", ["--user", "enable", "--now", manifest.name]);
    return manifest;
  }
  if (ctx.platform === "darwin") {
    if (manifest.logsDir) {
      ctx.fs.mkdirSync(manifest.logsDir, { recursive: true, mode: 0o700 });
      ctx.fs.chmodSync?.(manifest.logsDir, 0o700);
    }
    ctx.fs.mkdirSync(posix.dirname(manifest.path), { recursive: true, mode: 0o755 });
    ctx.fs.writeFileSync(manifest.path, manifest.content, { encoding: "utf8", mode: 0o644 });
    const domain = `gui/${ctx.uid}`;
    ctx.exec("launchctl", ["bootout", domain, manifest.path]);
    const boot = ctx.exec("launchctl", ["bootstrap", domain, manifest.path]);
    if (boot.status !== 0) {
      execOrThrow(ctx.exec, "launchctl", ["load", "-w", manifest.path]);
    }
    return manifest;
  }
  const safeWrapper = escapeCmdQuoted(manifest.path, "wrapper path");
  ctx.fs.mkdirSync(win32.dirname(manifest.path), { recursive: true, mode: 0o700 });
  ctx.fs.writeFileSync(manifest.path, manifest.content, { encoding: "utf8", mode: 0o700 });
  execOrThrow(ctx.exec, "schtasks", [
    "/Create",
    "/TN",
    manifest.name,
    "/TR",
    `cmd.exe /d /c "${safeWrapper}"`,
    "/SC",
    "ONLOGON",
    "/F",
  ]);
  execOrThrow(ctx.exec, "schtasks", ["/Run", "/TN", manifest.name]);
  return manifest;
}

export function uninstallService(opts: ServiceOptions = {}): ServiceUninstallResult {
  const ctx = resolveContext(opts);
  const manifest = manifestForContext(ctx);
  if (ctx.platform === "linux") {
    const existed = ctx.fs.existsSync(manifest.path);
    ctx.exec("systemctl", ["--user", "disable", "--now", manifest.name]);
    ctx.fs.rmSync(manifest.path, { force: true });
    ctx.exec("systemctl", ["--user", "daemon-reload"]);
    return { platform: "linux", name: manifest.name, path: manifest.path, removed: existed };
  }
  if (ctx.platform === "darwin") {
    const existed = ctx.fs.existsSync(manifest.path);
    const bootout = ctx.exec("launchctl", ["bootout", `gui/${ctx.uid}`, manifest.path]);
    if (bootout.status !== 0) {
      ctx.exec("launchctl", ["unload", "-w", manifest.path]);
    }
    ctx.fs.rmSync(manifest.path, { force: true });
    return { platform: "darwin", name: manifest.name, path: manifest.path, removed: existed };
  }
  const wrapperExisted = ctx.fs.existsSync(manifest.path);
  const query = ctx.exec("schtasks", ["/Query", "/TN", manifest.name, "/FO", "CSV", "/NH"]);
  if (query.status === 0) {
    ctx.exec("schtasks", ["/End", "/TN", manifest.name]);
    execOrThrow(ctx.exec, "schtasks", ["/Delete", "/TN", manifest.name, "/F"]);
  }
  ctx.fs.rmSync(manifest.path, { force: true });
  return {
    platform: "win32",
    name: manifest.name,
    path: manifest.path,
    removed: query.status === 0 || wrapperExisted,
  };
}

export function serviceStatus(opts: ServiceOptions = {}): ServiceStatus {
  const ctx = resolveContext(opts);
  const manifest = manifestForContext(ctx);
  if (ctx.platform === "linux") {
    if (!ctx.fs.existsSync(manifest.path)) {
      return { platform: "linux", name: manifest.name, path: manifest.path, state: "not_installed" };
    }
    const activeRes = ctx.exec("systemctl", ["--user", "is-active", manifest.name]);
    const enabledRes = ctx.exec("systemctl", ["--user", "is-enabled", manifest.name]);
    const state: ServiceState =
      activeRes.status === 0 && activeRes.stdout.trim() === "active" ? "running" : "stopped";
    const enabled =
      enabledRes.status === 0 &&
      ["enabled", "enabled-runtime", "static", "alias"].includes(enabledRes.stdout.trim());
    return { platform: "linux", name: manifest.name, path: manifest.path, state, enabled };
  }
  if (ctx.platform === "darwin") {
    if (!ctx.fs.existsSync(manifest.path)) {
      return { platform: "darwin", name: manifest.name, path: manifest.path, state: "not_installed" };
    }
    const printRes = ctx.exec("launchctl", ["print", `gui/${ctx.uid}/${manifest.name}`]);
    if (printRes.status === 0) {
      const state: ServiceState = /^\s*state\s*=\s*running\s*$/m.test(printRes.stdout)
        ? "running"
        : "stopped";
      return { platform: "darwin", name: manifest.name, path: manifest.path, state };
    }
    const listRes = ctx.exec("launchctl", ["list", manifest.name]);
    const state: ServiceState =
      listRes.status === 0 && /"PID"\s*=\s*\d+/.test(listRes.stdout) ? "running" : "stopped";
    return { platform: "darwin", name: manifest.name, path: manifest.path, state };
  }
  const query = ctx.exec("schtasks", ["/Query", "/TN", manifest.name, "/FO", "CSV", "/NH"]);
  if (query.status !== 0) {
    return { platform: "win32", name: manifest.name, path: manifest.path, state: "not_installed" };
  }
  const rawStatus = parseWindowsCsvStatus(query.stdout);
  const state: ServiceState = rawStatus?.toLowerCase() === "running" ? "running" : "stopped";
  const enabled = rawStatus === null ? undefined : rawStatus.toLowerCase() !== "disabled";
  return {
    platform: "win32",
    name: manifest.name,
    path: manifest.path,
    state,
    ...(enabled === undefined ? {} : { enabled }),
  };
}
