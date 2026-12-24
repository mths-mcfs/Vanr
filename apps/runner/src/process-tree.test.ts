import { describe, expect, test } from "bun:test";
import { killProcessTree, killProcessTreeResult, processGroupAlive, processTreeAlive } from "./process-tree";

describe("process tree", () => {
  test("POSIX kills the whole process group and probes it with signal 0", () => {
    const calls: [number, NodeJS.Signals | 0][] = [];
    const kill = (pid: number, signal: NodeJS.Signals | 0) => {
      calls.push([pid, signal]);
      return true;
    };
    expect(killProcessTree(4321, "SIGTERM", { platform: "linux", kill })).toBe(true);
    expect(killProcessTree(4321, "SIGKILL", { platform: "darwin", kill })).toBe(true);
    expect(processTreeAlive(4321, { platform: "linux", kill })).toBe(true);
    expect(calls).toEqual([
      [-4321, "SIGTERM"],
      [-4321, "SIGKILL"],
      [-4321, 0],
    ]);
  });

  test("POSIX EPERM still counts as alive and a failed kill returns false", () => {
    const kill = () => {
      const err = new Error("denied") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    };
    expect(processTreeAlive(99, { platform: "linux", kill })).toBe(true);
    expect(killProcessTree(99, "SIGTERM", { platform: "linux", kill })).toBe(false);
  });

  test("processGroupAlive probes the POSIX group, treats ESRCH as dead and EPERM as alive, and is false on Windows", () => {
    const calls: [number, NodeJS.Signals | 0][] = [];
    const alive = processGroupAlive(4321, {
      platform: "linux",
      kill: (pid, signal) => {
        calls.push([pid, signal]);
        return true;
      },
    });
    expect(alive).toBe(true);
    expect(calls).toEqual([[-4321, 0]]);
    expect(
      processGroupAlive(4321, {
        platform: "darwin",
        kill: () => {
          const err = new Error("gone") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        },
      }),
    ).toBe(false);
    expect(
      processGroupAlive(4321, {
        platform: "linux",
        kill: () => {
          const err = new Error("denied") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
    ).toBe(true);
    expect(
      processGroupAlive(4321, {
        platform: "win32",
        kill: () => {
          throw new Error("Windows must not probe a POSIX group");
        },
      }),
    ).toBe(false);
  });

  test("Windows uses taskkill /PID <pid> /T /F instead of a negative pid", () => {
    const spawned: { file: string; args: string[] }[] = [];
    const kills: [number, NodeJS.Signals | 0][] = [];
    const ok = killProcessTree(1234, "SIGTERM", {
      platform: "win32",
      spawnSync: (file, args) => {
        spawned.push({ file, args });
        return { status: 0 };
      },
      kill: (pid, signal) => {
        kills.push([pid, signal]);
        return true;
      },
    });
    expect(ok).toBe(true);
    expect(spawned).toEqual([{ file: "taskkill", args: ["/PID", "1234", "/T", "/F"] }]);
    expect(kills).toEqual([]);
  });

  test("Windows taskkill /T /F is terminal, so callers do not schedule a late SIGKILL; POSIX SIGTERM still escalates", () => {
    expect(
      killProcessTreeResult(1234, "SIGTERM", {
        platform: "win32",
        spawnSync: () => ({ status: 0 }),
        kill: () => true,
      }),
    ).toEqual({ delivered: true, terminal: true });
    expect(
      killProcessTreeResult(1234, "SIGTERM", {
        platform: "win32",
        spawnSync: () => ({ status: 1 }),
        kill: () => true,
      }),
    ).toEqual({ delivered: true, terminal: true });
    expect(killProcessTreeResult(4321, "SIGTERM", { platform: "linux", kill: () => true })).toEqual({
      delivered: true,
      terminal: false,
    });
    expect(killProcessTreeResult(4321, "SIGKILL", { platform: "linux", kill: () => true })).toEqual({
      delivered: true,
      terminal: true,
    });
  });

  test("Windows falls back to the direct pid when taskkill fails, and probes alive positively", () => {
    const kills: [number, NodeJS.Signals | 0][] = [];
    const kill = (pid: number, signal: NodeJS.Signals | 0) => {
      kills.push([pid, signal]);
      return true;
    };
    expect(
      killProcessTree(55, "SIGKILL", {
        platform: "win32",
        spawnSync: () => ({ status: 1 }),
        kill,
      }),
    ).toBe(true);
    expect(processTreeAlive(55, { platform: "win32", kill })).toBe(true);
    expect(kills).toEqual([
      [55, "SIGKILL"],
      [55, 0],
    ]);
  });
});
