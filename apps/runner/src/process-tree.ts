// Kills a child and its descendants: process groups on POSIX, `taskkill /T` on Windows.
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

/** Returns `true` when the kill was delivered; callers fall back to `child.kill` otherwise. */
export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  deps: ProcessTreeDeps = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const result = (deps.spawnSync ?? spawnSync)("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      if (result.status === 0) return true;
    } catch {
      // fall through to the direct kill
    }
    try {
      (deps.kill ?? process.kill)(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
  try {
    (deps.kill ?? process.kill)(-pid, signal);
    return true;
  } catch {
    return false;
  }
}
