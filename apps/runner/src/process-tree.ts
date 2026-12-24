// Kills a child and its descendants: process groups on POSIX, `taskkill /T /F` on Windows.
// `deps` lets tests observe or stub the spawner without touching real processes.
import { spawnSync } from "node:child_process";

export interface ProcessTreeDeps {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => boolean;
  spawnSync?: (
    file: string,
    args: string[],
    opts: { stdio: "ignore"; windowsHide?: boolean },
  ) => { status: number | null; error?: Error };
}

export interface ProcessTreeKillResult {
  /** A kill signal reached the process or its tree. */
  delivered: boolean;
  /** The kill is already terminal: no follow-up escalation timer should be scheduled. */
  terminal: boolean;
}

export function processTreeAlive(pid: number, deps: ProcessTreeDeps = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = deps.platform ?? process.platform;
  const signalPid = platform === "win32" ? pid : -pid;
  try {
    (deps.kill ?? process.kill)(signalPid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the POSIX process group still has a live member; Windows `taskkill /T /F` already ended the tree. */
export function processGroupAlive(pid: number, deps: ProcessTreeDeps = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return false;
  try {
    (deps.kill ?? process.kill)(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Kills the tree and reports whether the kill was delivered and whether it is already terminal. */
export function killProcessTreeResult(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  deps: ProcessTreeDeps = {},
): ProcessTreeKillResult {
  if (!Number.isInteger(pid) || pid <= 0) return { delivered: false, terminal: false };
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const result = (deps.spawnSync ?? spawnSync)("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (result.status === 0) return { delivered: true, terminal: true };
    } catch {
      // fall through to the direct kill
    }
    try {
      (deps.kill ?? process.kill)(pid, signal);
      return { delivered: true, terminal: true };
    } catch {
      return { delivered: false, terminal: false };
    }
  }
  try {
    (deps.kill ?? process.kill)(-pid, signal);
    return { delivered: true, terminal: signal === "SIGKILL" };
  } catch {
    return { delivered: false, terminal: false };
  }
}

/** Returns `true` when the kill was delivered; callers fall back to `child.kill` otherwise. */
export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  deps: ProcessTreeDeps = {},
): boolean {
  return killProcessTreeResult(pid, signal, deps).delivered;
}
