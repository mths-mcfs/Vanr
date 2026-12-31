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
  writeFileSync(path: string, data: string, options: { encoding: "utf8" | "utf16le"; mode?: number }): void;
  rmSync(path: string, options?: { force?: boolean }): void;
  chmodSync?(path: string, mode: number): void;
}

export interface ServiceOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  runnerHome?: string;
  runnerName?: string;
  command?: readonly string[];
  path?: string;
  user?: string;
  uid?: number;
  exec?: ExecFn;
  fs?: ServiceFs;
  isPaired?: (home: string) => boolean;
  sleepMs?: (ms: number) => void;
}

export interface ServiceManifest {
  platform: ServicePlatform;
  name: string;
  path: string;
  content: string;
  logsDir?: string;
  taskXml?: string;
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
  pathEnv?: string;
  windowsUser?: string;
  uid: number;
  exec: ExecFn;
  fs: ServiceFs;
  isPaired: (home: string) => boolean;
  sleepMs: (ms: number) => void;
}

const DEFAULT_FS: ServiceFs = {
  existsSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
};

const LINUX_INACTIVE_STATES = new Set(["inactive", "failed", "unknown"]);
const LINUX_ENABLED_STATES = new Set(["enabled", "enabled-runtime", "static", "alias"]);

function defaultExec(cmd: string, args: readonly string[]): ExecResult {
  const res = spawnSync(cmd, [...args], { encoding: "utf8", timeout: 15_000 });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function defaultSleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

function resolveWindowsUser(opts: ServiceOptions): string | undefined {
  if (opts.user !== undefined) return assertSafe(opts.user, "Windows user");
  const username = process.env.USERNAME?.trim();
  if (!username) return undefined;
  const domain = process.env.USERDOMAIN?.trim();
  return assertSafe(domain ? `${domain}\\${username}` : username, "Windows user");
}

function resolveContext(opts: ServiceOptions = {}): ResolvedContext {
  const platform = validatePlatform(opts.platform ?? process.platform);
  const p = platform === "win32" ? win32 : posix;
  const homeDir = assertSafe(
    opts.homeDir ??
      (platform === "win32" ? process.env.USERPROFILE || homedir() : process.env.HOME || homedir()),
    "homeDir",
  );
  if (!p.isAbsolute(homeDir)) {
    throw new Error(`homeDir must be an absolute path: ${homeDir}`);
  }
  const defaultHome = p.join(homeDir, PRODUCT.runnerDir);
  const runnerHome = assertSafe(
    opts.runnerHome ?? (opts.homeDir !== undefined ? defaultHome : resolveRunnerHome()),
    "runnerHome",
  );
  if (!p.isAbsolute(runnerHome)) {
    throw new Error(`runnerHome must be an absolute path: ${runnerHome}`);
  }
  const runnerName = assertSafeName(opts.runnerName ?? PRODUCT.runnerName);
  const rawCommand = opts.command ?? defaultCommand(platform);
  if (rawCommand.length === 0) {
    throw new Error("command must contain at least one element");
  }
  const command = rawCommand.map((arg) => assertSafe(arg, "command argument"));
  const rawPath = opts.path !== undefined ? opts.path : process.env.PATH;
  const pathEnv = rawPath ? assertSafe(rawPath, "PATH") : undefined;
  const windowsUser = platform === "win32" ? resolveWindowsUser(opts) : undefined;
  return {
    platform,
    homeDir,
    runnerHome,
    customHome: p.resolve(runnerHome) !== p.resolve(defaultHome),
    runnerName,
    command,
    ...(pathEnv ? { pathEnv } : {}),
    ...(windowsUser ? { windowsUser } : {}),
    uid: opts.uid ?? process.getuid?.() ?? 0,
    exec: opts.exec ?? defaultExec,
    fs: opts.fs ?? DEFAULT_FS,
    isPaired: opts.isPaired ?? ((home) => readConfig(home) !== null),
    sleepMs: opts.sleepMs ?? defaultSleepMs,
  };
}

function escapeSystemdArg(arg: string, isExecutable: boolean): string {
  const safe = assertSafe(arg, "command argument");
  const base = safe.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  const escaped = isExecutable ? base : base.replaceAll("$", () => "$$");
  return /^[A-Za-z0-9._/:=-]+$/.test(safe) ? safe : `"${escaped}"`;
}

function escapeSystemdEnvValue(value: string): string {
  return assertSafe(value, "environment value")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%");
}

function escapeXml(value: string): string {
  return assertSafe(value, "xml value")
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

function validateWindowsWrapperPath(path: string): string {
  const safe = assertSafe(path, "wrapper path");
  if (safe.includes('"')) {
    throw new Error("wrapper path must not contain double quotes on Windows");
  }
  if (safe.includes("%")) {
    throw new Error("wrapper path must not contain % on Windows");
  }
  return safe;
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
  const envLines = [
    ...(ctx.customHome ? [`Environment="${HOME_ENV}=${escapeSystemdEnvValue(ctx.runnerHome)}"`] : []),
    ...(ctx.pathEnv ? [`Environment="PATH=${escapeSystemdEnvValue(ctx.pathEnv)}"`] : []),
  ];
  const lines = [
    "[Unit]",
    `Description=${ctx.runnerName}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${ctx.command.map((arg, index) => escapeSystemdArg(arg, index === 0)).join(" ")}`,
    "Restart=always",
    "RestartSec=5",
    ...envLines,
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
  const envEntries = [
    ...(ctx.customHome
      ? [`    <key>${escapeXml(HOME_ENV)}</key>`, `    <string>${escapeXml(ctx.runnerHome)}</string>`]
      : []),
    ...(ctx.pathEnv ? ["    <key>PATH</key>", `    <string>${escapeXml(ctx.pathEnv)}</string>`] : []),
  ];
  const envBlock = envEntries.length
    ? ["  <key>EnvironmentVariables</key>", "  <dict>", ...envEntries, "  </dict>"]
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

function renderWindowsTaskXml(wrapperPath: string, userId: string): string {
  const safeWrapper = validateWindowsWrapperPath(wrapperPath);
  const safeUser = assertSafe(userId, "Windows user");
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    `      <UserId>${escapeXml(safeUser)}</UserId>`,
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${escapeXml(safeUser)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Enabled>true</Enabled>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    "      <Command>cmd.exe</Command>",
    `      <Arguments>${escapeXml(`/d /s /c ""${safeWrapper}""`)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

function renderWindowsManifest(ctx: ResolvedContext): ServiceManifest {
  const name = windowsTaskName(ctx.runnerName);
  const path = validateWindowsWrapperPath(win32.join(ctx.runnerHome, `${ctx.runnerName}-service.cmd`));
  const args = ctx.command.map((arg) => `"${escapeCmdQuoted(arg, "command argument", true)}"`).join(" ");
  const lines = [
    "@echo off",
    "setlocal",
    "chcp 65001 >nul",
    ...(ctx.customHome ? [`set "${HOME_ENV}=${escapeCmdQuoted(ctx.runnerHome, "runnerHome")}"`] : []),
    ":loop",
    args,
    'set "EXIT_CODE=%ERRORLEVEL%"',
    'if "%EXIT_CODE%"=="0" exit /b 0',
    'if "%EXIT_CODE%"=="2" exit /b %EXIT_CODE%',
    'if "%EXIT_CODE%"=="75" goto loop',
    "ping -n 6 127.0.0.1 >nul",
    "goto loop",
    "",
  ];
  const taskXml = ctx.windowsUser ? renderWindowsTaskXml(path, ctx.windowsUser) : undefined;
  return {
    platform: "win32",
    name,
    path,
    content: lines.join("\r\n"),
    ...(taskXml ? { taskXml } : {}),
  };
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

function isLinuxActive(res: ExecResult): boolean {
  return res.status === 0 && res.stdout.trim() === "active";
}

function darwinRunningState(ctx: ResolvedContext, label: string): ServiceState {
  const printRes = ctx.exec("launchctl", ["print", `gui/${ctx.uid}/${label}`]);
  if (printRes.status === 0) {
    return /^\s*state\s*=\s*running\s*$/m.test(printRes.stdout) ? "running" : "stopped";
  }
  const listRes = ctx.exec("launchctl", ["list", label]);
  return listRes.status === 0 && /"PID"\s*=\s*\d+/.test(listRes.stdout) ? "running" : "stopped";
}

function queryWindowsTaskState(ctx: ResolvedContext, taskName: string): string | null {
  const escapedName = taskName.replaceAll("'", "''");
  const script = `$t = Get-ScheduledTask -TaskName '${escapedName}' -ErrorAction SilentlyContinue; if (-not $t) { exit 3 }; [Console]::Out.Write($t.State.ToString())`;
  const res = ctx.exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
  if (res.status !== 0) return null;
  const state = res.stdout.trim();
  return state || null;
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
    execOrThrow(ctx.exec, "systemctl", ["--user", "enable", manifest.name]);
    execOrThrow(ctx.exec, "systemctl", ["--user", "restart", manifest.name]);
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
    let loaded = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const boot = ctx.exec("launchctl", ["bootstrap", domain, manifest.path]);
      if (boot.status === 0) {
        loaded = true;
        break;
      }
      if (attempt < 2) ctx.sleepMs(200);
    }
    if (!loaded) {
      execOrThrow(ctx.exec, "launchctl", ["load", "-w", manifest.path]);
    }
    execOrThrow(ctx.exec, "launchctl", ["print", `${domain}/${manifest.name}`]);
    return manifest;
  }
  if (!manifest.taskXml) {
    throw new Error("Could not determine current Windows user for scheduled task registration");
  }
  const existingState = queryWindowsTaskState(ctx, manifest.name);
  if (existingState?.toLowerCase() === "running") {
    ctx.exec("schtasks", ["/End", "/TN", manifest.name]);
    let stopped = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const state = queryWindowsTaskState(ctx, manifest.name);
      if (state === null || state.toLowerCase() !== "running") {
        stopped = true;
        break;
      }
      if (attempt < 9) ctx.sleepMs(200);
    }
    if (!stopped) {
      throw new Error(`Failed to stop ${manifest.name} before reinstalling: task is still running`);
    }
  }
  const xmlPath = win32.join(ctx.runnerHome, `${ctx.runnerName}-task.xml`);
  ctx.fs.mkdirSync(win32.dirname(manifest.path), { recursive: true, mode: 0o700 });
  ctx.fs.writeFileSync(manifest.path, manifest.content, { encoding: "utf8", mode: 0o700 });
  ctx.fs.writeFileSync(xmlPath, `\uFEFF${manifest.taskXml}`, { encoding: "utf16le", mode: 0o600 });
  try {
    execOrThrow(ctx.exec, "schtasks", ["/Create", "/TN", manifest.name, "/XML", xmlPath, "/F"]);
  } finally {
    ctx.fs.rmSync(xmlPath, { force: true });
  }
  execOrThrow(ctx.exec, "schtasks", ["/Run", "/TN", manifest.name]);
  return manifest;
}

export function uninstallService(opts: ServiceOptions = {}): ServiceUninstallResult {
  const ctx = resolveContext(opts);
  const manifest = manifestForContext(ctx);
  if (ctx.platform === "linux") {
    const existed = ctx.fs.existsSync(manifest.path);
    const disableRes = ctx.exec("systemctl", ["--user", "disable", "--now", manifest.name]);
    if (existed && disableRes.status !== 0) {
      const activeRes = ctx.exec("systemctl", ["--user", "is-active", manifest.name]);
      const state = activeRes.stdout.trim();
      if (isLinuxActive(activeRes) || (activeRes.status !== 0 && !LINUX_INACTIVE_STATES.has(state))) {
        const detail =
          disableRes.stderr.trim() ||
          activeRes.stderr.trim() ||
          state ||
          `exit ${disableRes.status ?? activeRes.status}`;
        throw new Error(`Failed to stop ${manifest.name} before uninstalling: ${detail}`);
      }
    }
    ctx.fs.rmSync(manifest.path, { force: true });
    ctx.exec("systemctl", ["--user", "daemon-reload"]);
    return { platform: "linux", name: manifest.name, path: manifest.path, removed: existed };
  }
  if (ctx.platform === "darwin") {
    const existed = ctx.fs.existsSync(manifest.path);
    const domain = `gui/${ctx.uid}`;
    const bootout = ctx.exec("launchctl", ["bootout", domain, manifest.path]);
    if (bootout.status !== 0) {
      const unload = ctx.exec("launchctl", ["unload", "-w", manifest.path]);
      if (existed && unload.status !== 0 && darwinRunningState(ctx, manifest.name) === "running") {
        const detail = unload.stderr.trim() || bootout.stderr.trim() || `exit ${unload.status}`;
        throw new Error(`Failed to stop ${manifest.name} before uninstalling: ${detail}`);
      }
    }
    ctx.fs.rmSync(manifest.path, { force: true });
    return { platform: "darwin", name: manifest.name, path: manifest.path, removed: existed };
  }
  const wrapperExisted = ctx.fs.existsSync(manifest.path);
  const taskState = queryWindowsTaskState(ctx, manifest.name);
  if (taskState !== null) {
    ctx.exec("schtasks", ["/End", "/TN", manifest.name]);
    execOrThrow(ctx.exec, "schtasks", ["/Delete", "/TN", manifest.name, "/F"]);
  }
  ctx.fs.rmSync(manifest.path, { force: true });
  return {
    platform: "win32",
    name: manifest.name,
    path: manifest.path,
    removed: taskState !== null || wrapperExisted,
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
    const state: ServiceState = isLinuxActive(activeRes) ? "running" : "stopped";
    const enabled = enabledRes.status === 0 && LINUX_ENABLED_STATES.has(enabledRes.stdout.trim());
    return { platform: "linux", name: manifest.name, path: manifest.path, state, enabled };
  }
  if (ctx.platform === "darwin") {
    if (!ctx.fs.existsSync(manifest.path)) {
      return { platform: "darwin", name: manifest.name, path: manifest.path, state: "not_installed" };
    }
    return {
      platform: "darwin",
      name: manifest.name,
      path: manifest.path,
      state: darwinRunningState(ctx, manifest.name),
    };
  }
  const rawStatus = queryWindowsTaskState(ctx, manifest.name);
  if (rawStatus === null) {
    return { platform: "win32", name: manifest.name, path: manifest.path, state: "not_installed" };
  }
  const lower = rawStatus.toLowerCase();
  return {
    platform: "win32",
    name: manifest.name,
    path: manifest.path,
    state: lower === "running" ? "running" : "stopped",
    enabled: lower !== "disabled",
  };
}
