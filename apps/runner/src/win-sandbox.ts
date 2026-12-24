// Windows sandbox through WSL2: detect `wsl.exe` with `bwrap` and `socat` inside the WSL2 distro,
// translate Windows paths (`C:\...` -> `/mnt/c/...`), and run commands or validation checks in a
// bubblewrap sandbox with its own root (only system dirs and explicitly allowed paths are mounted).
// Unavailable or failed detection always stays `unavailable` with an actionable reason; nothing
// ever falls back to running an agent command unisolated.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { posix } from "node:path";
import { PRODUCT } from "@vanr/product";
import { RunnerError } from "./access";
import type { CommandSandbox, WrapInput, Wrapped } from "./sandbox";

export const WINDOWS_SANDBOX_REASON = "Install WSL2 with bubblewrap (bwrap) and socat for Windows sandbox";
const WSL_ENV = `${PRODUCT.slug.toUpperCase()}_RUNNER_WSL`;

const SYSTEM_FILES = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/alternatives",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
  "/etc/localtime",
];

const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Converts an absolute Windows drive path (`C:\Users\x`) to its WSL mount path (`/mnt/c/Users/x`). */
export function winToWslPath(input: string): string {
  let raw = input;
  if (/^\\\\\?\\[A-Za-z]:/.test(raw)) raw = raw.slice(4);
  else if (/^\/\/\?\/[A-Za-z]:/.test(raw)) raw = raw.slice(4);
  if (raw.startsWith("\\\\") || raw.startsWith("//"))
    throw new Error(`UNC paths are not supported by the Windows sandbox: ${input}`);
  if (raw.startsWith("/")) return posix.normalize(raw);
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(raw);
  if (!drive) throw new Error(`The Windows sandbox needs an absolute drive path: ${input}`);
  const rest = (drive[2] ?? "").replace(/\\/g, "/");
  const stack: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  const leaf = stack.length ? `/${stack.join("/")}` : "";
  return `/mnt/${drive[1]?.toLowerCase() ?? "c"}${leaf}`;
}

const under = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

export interface WslProbeResult {
  ok: boolean;
  bwrap?: string;
  socat?: string;
  error?: string;
}

export interface WindowsSandboxDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnSync?: typeof spawnSync;
  probe?: () => WslProbeResult;
  isDirectory?: (path: string) => boolean;
}

export interface WslSandboxEnvironment {
  available: boolean;
  reason: string | null;
  wsl: string;
  bwrap: string;
  socat: string;
}

const PROBE_SCRIPT = [
  "b=$(command -v bwrap) || exit 1",
  "s=$(command -v socat) || exit 1",
  'case "$(uname -r)" in *[Ww][Ss][Ll]2*) ;; *) exit 2 ;; esac',
  'printf "bwrap=%s\\nsocat=%s\\n" "$b" "$s"',
].join("\n");

function parseProbe(stdout: string): WslProbeResult {
  let bwrap = "";
  let socat = "";
  for (const line of stdout.split(/\r?\n/)) {
    const [key, ...rest] = line.split("=");
    const value = rest.join("=").trim();
    if (!value) continue;
    if (key?.trim() === "bwrap") bwrap = value;
    else if (key?.trim() === "socat") socat = value;
  }
  if (!bwrap || !socat) return { ok: false, error: "WSL2 probe did not report bwrap and socat" };
  return { ok: true, bwrap, socat };
}

function probeWsl(deps: WindowsSandboxDeps): WslProbeResult {
  const env = deps.env ?? process.env;
  const wsl = env[WSL_ENV] || "wsl.exe";
  try {
    const result = (deps.spawnSync ?? spawnSync)(wsl, ["-e", "sh", "-c", PROBE_SCRIPT], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0)
      return { ok: false, error: result.error?.message ?? `probe exited ${result.status}` };
    return parseProbe(String(result.stdout ?? ""));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function detectWindowsSandbox(deps: WindowsSandboxDeps = {}): WslSandboxEnvironment {
  const env = deps.env ?? process.env;
  const wsl = env[WSL_ENV] || "wsl.exe";
  const probe = deps.probe ? deps.probe() : probeWsl(deps);
  if (!probe.ok || !probe.bwrap || !probe.socat) {
    return {
      available: false,
      reason: WINDOWS_SANDBOX_REASON,
      wsl,
      bwrap: "",
      socat: "",
    };
  }
  return {
    available: true,
    reason: null,
    wsl,
    bwrap: probe.bwrap,
    socat: probe.socat,
  };
}

const DEFAULT_IS_DIR = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Shell setup that rebuilds the WSL root with system directories read-only. */
function systemSetupScript(): string {
  return [
    "set -- --unshare-all --unshare-user --disable-userns --die-with-parent --new-session --cap-drop ALL --clearenv --tmpfs /",
    "for d in /usr /bin /sbin /lib /lib32 /lib64 /libx32; do",
    '  if [ -L "$d" ]; then set -- "$@" --symlink "$(readlink "$d")" "$d";',
    '  elif [ -d "$d" ]; then set -- "$@" --ro-bind "$d" "$d"; fi',
    "done",
    `for f in ${SYSTEM_FILES.map(shQuote).join(" ")}; do set -- "$@" --ro-bind-try "$f" "$f"; done`,
    'set -- "$@" --dev /dev --proc /proc --tmpfs /tmp',
  ].join("\n");
}

function mountLines(mounts: MountSpec[]): string[] {
  const lines: string[] = [];
  for (const m of mounts) {
    if (m.flag === "--tmpfs" || m.flag === "--remount-ro") {
      lines.push(`set -- "$@" ${shQuote(m.flag)} ${shQuote(m.dest)}`);
    } else {
      lines.push(`set -- "$@" ${shQuote(m.flag)} ${shQuote(m.source ?? m.dest)} ${shQuote(m.dest)}`);
    }
  }
  return lines;
}

interface MountSpec {
  flag: string;
  dest: string;
  source?: string;
}

function policyMounts(
  fs: {
    allowRead: string[];
    allowWrite: string[];
    denyRead: string[];
    denyWrite: string[];
  },
  isDirectory: (path: string) => boolean,
): MountSpec[] {
  const mounts: MountSpec[] = [];
  const writePaths = [...new Set(fs.allowWrite.map(winToWslPath))];
  const writeSet = new Set(writePaths);
  const readPaths = [...new Set(fs.allowRead.map(winToWslPath))].filter((p) => !writeSet.has(p));
  for (const p of readPaths) mounts.push({ flag: "--ro-bind", dest: p });
  for (const p of writePaths) mounts.push({ flag: "--bind", dest: p });
  const mounted = [...readPaths, ...writePaths];
  const seenDeny = new Set<string>();
  for (const raw of fs.denyRead) {
    const p = winToWslPath(raw);
    if (seenDeny.has(p)) continue;
    seenDeny.add(p);
    if (!mounted.some((m) => under(p, m))) continue;
    if (isDirectory(raw)) mounts.push({ flag: "--tmpfs", dest: p });
    else mounts.push({ flag: "--ro-bind-try", source: "/dev/null", dest: p });
  }
  for (const raw of fs.denyWrite) {
    const p = winToWslPath(raw);
    if (!writePaths.some((m) => under(p, m))) continue;
    mounts.push({ flag: "--remount-ro", dest: p });
  }
  return mounts;
}

/** POSIX shell script executed through `wsl.exe -e sh -c` that runs `input.command` in bwrap. */
export function windowsSandboxScript(
  env: WslSandboxEnvironment,
  input: { command: string; fs: Parameters<typeof policyMounts>[0] },
  deps: WindowsSandboxDeps = {},
): string {
  if (!env.available) throw new RunnerError("sandbox_not_ready", WINDOWS_SANDBOX_REASON);
  const isDirectory = deps.isDirectory ?? DEFAULT_IS_DIR;
  const mounts = policyMounts(input.fs, isDirectory);
  const lines = [
    systemSetupScript(),
    ...mountLines(mounts),
    `set -- "$@" --remount-ro /`,
    `exec ${shQuote(env.bwrap)} "$@" -- /bin/sh -c ${shQuote(input.command)}`,
  ];
  return lines.join("\n");
}

export interface WindowsSandboxOptions {
  disabled: boolean;
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  deps?: WindowsSandboxDeps;
}

/** The Windows `CommandSandbox`: WSL2 bwrap, or `unavailable` with the actionable install message. */
export async function openWindowsSandbox(opts: WindowsSandboxOptions): Promise<CommandSandbox> {
  if (opts.disabled) {
    return {
      status: () => ({ state: "off", engine: null, reason: "Turned off in this environment" }),
      wrap: async () => {
        throw new RunnerError("sandbox_not_ready", "The sandbox is turned off");
      },
      close: async () => {},
    };
  }
  const deps = opts.deps ?? {};
  const env = detectWindowsSandbox({ ...deps, platform: deps.platform ?? opts.platform ?? "win32" });
  const state = env.available
    ? ({ state: "on", engine: "bubblewrap", reason: null } as const)
    : ({ state: "unavailable", engine: null, reason: WINDOWS_SANDBOX_REASON } as const);
  return {
    status: () => ({
      state: state.state,
      engine: state.engine,
      reason: state.reason,
    }),
    wrap: async (input: WrapInput): Promise<Wrapped> => {
      if (input.signal?.aborted) throw new RunnerError("canceled", "Canceled");
      if (!env.available) throw new RunnerError("sandbox_not_ready", WINDOWS_SANDBOX_REASON);
      const script = windowsSandboxScript(env, { command: input.command, fs: input.fs }, deps);
      return {
        command: script,
        // Network is always isolated (`--unshare-all`), so the outer command runs through WSL sh.
        blocked: () => [],
        release: () => {},
      };
    },
    close: async () => {},
  };
}

export interface WindowsValidatorSpawnInput {
  env: WslSandboxEnvironment;
  snapshot: string;
  scratch: string;
  seccomp: string;
  toolDirs: string[];
  innerArgs: string[];
}

/** A spawnable `wsl.exe` invocation that runs `innerArgs` in a read-only snapshot under bwrap. */
export function windowsValidatorSpawn(input: WindowsValidatorSpawnInput): {
  file: string;
  args: string[];
} {
  if (!input.env.available) throw new RunnerError("sandbox_not_ready", WINDOWS_SANDBOX_REASON);
  const snapshot = winToWslPath(input.snapshot);
  const scratch = winToWslPath(input.scratch);
  const seccomp = winToWslPath(input.seccomp);
  const mounts: MountSpec[] = [
    { flag: "--ro-bind", dest: "/work", source: snapshot },
    { flag: "--bind", dest: "/scratch", source: scratch },
    ...input.toolDirs.map((d) => {
      const p = winToWslPath(d);
      return { flag: "--ro-bind", dest: p };
    }),
  ];
  const lines = [
    systemSetupScript(),
    ...mountLines(mounts),
    `set -- "$@" --chdir /work --remount-ro /`,
    `exec 3< ${shQuote(seccomp)}`,
    `exec ${shQuote(input.env.bwrap)} "$@" --seccomp 3 -- ${input.innerArgs.map(shQuote).join(" ")}`,
  ];
  return { file: input.env.wsl, args: ["-e", "sh", "-c", lines.join("\n")] };
}
