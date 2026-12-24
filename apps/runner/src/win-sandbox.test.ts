import { describe, expect, test } from "bun:test";
import { RunnerError } from "./access";
import { openSandbox } from "./sandbox";
import { openValidator } from "./validate-run";
import {
  detectWindowsSandbox,
  openWindowsSandbox,
  WINDOWS_SANDBOX_REASON,
  type WslSandboxEnvironment,
  windowsValidatorSpawn,
  winToWslPath,
} from "./win-sandbox";

const okProbe = () => ({ ok: true, bwrap: "/usr/bin/bwrap", socat: "/usr/bin/socat" });
const envOk: WslSandboxEnvironment = {
  available: true,
  reason: null,
  wsl: "wsl.exe",
  bwrap: "/usr/bin/bwrap",
  socat: "/usr/bin/socat",
};

describe("win-sandbox path translation", () => {
  test("translates drive paths to /mnt/<drive>/... and rejects UNC/relative paths", () => {
    expect(winToWslPath("C:\\Users\\Ada\\My Work")).toBe("/mnt/c/Users/Ada/My Work");
    expect(winToWslPath("d:/data/project")).toBe("/mnt/d/data/project");
    expect(winToWslPath("C:\\")).toBe("/mnt/c");
    expect(winToWslPath("C:\\Users\\Ada\\..\\Public")).toBe("/mnt/c/Users/Public");
    expect(winToWslPath("\\\\?\\C:\\work")).toBe("/mnt/c/work");
    expect(winToWslPath("/already/wsl")).toBe("/already/wsl");
    expect(() => winToWslPath("\\\\server\\share")).toThrow(/UNC/);
    expect(() => winToWslPath("relative\\path")).toThrow(/absolute/);
  });
});

describe("win-sandbox detection", () => {
  test("missing WSL2/bwrap/socat stays unavailable with the actionable message", () => {
    expect(detectWindowsSandbox({ probe: () => ({ ok: false }) })).toMatchObject({
      available: false,
      reason: WINDOWS_SANDBOX_REASON,
    });
    expect(detectWindowsSandbox({ probe: () => ({ ok: true, bwrap: "/usr/bin/bwrap" }) })).toMatchObject({
      available: false,
      reason: "Install WSL2 with bubblewrap (bwrap) and socat for Windows sandbox",
    });
  });

  test("probes wsl.exe and reports availability only when bwrap and socat are present", () => {
    const calls: { file: string; args: string[] }[] = [];
    const found = detectWindowsSandbox({
      env: { VANR_RUNNER_WSL: "C:\\Windows\\System32\\wsl.exe" },
      spawnSync: ((file: string, args: readonly unknown[]) => {
        calls.push({ file, args: args.map(String) });
        return { status: 0, stdout: "bwrap=/usr/bin/bwrap\nsocat=/usr/bin/socat\n" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(found).toMatchObject({
      available: true,
      wsl: "C:\\Windows\\System32\\wsl.exe",
      bwrap: "/usr/bin/bwrap",
      socat: "/usr/bin/socat",
    });
    expect(calls[0]?.file).toBe("C:\\Windows\\System32\\wsl.exe");
    expect(calls[0]?.args.slice(0, 2)).toEqual(["-e", "sh"]);
    const failed = detectWindowsSandbox({
      spawnSync: (() => ({
        status: 1,
        stdout: "",
      })) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(failed.available).toBe(false);
    expect(failed.reason).toBe(WINDOWS_SANDBOX_REASON);
  });
});

describe("Windows CommandSandbox", () => {
  test("unavailable stays fail-closed and never pretends to be on", async () => {
    const sb = await openSandbox({
      disabled: false,
      platform: "win32",
      win: { probe: () => ({ ok: false }) },
    });
    expect(sb.status()).toEqual({
      state: "unavailable",
      engine: null,
      reason: WINDOWS_SANDBOX_REASON,
    });
    const err = await sb
      .wrap({
        command: "echo hi",
        fs: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
        domains: [],
        mode: "off",
      })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(RunnerError);
    expect((err as RunnerError).code).toBe("sandbox_not_ready");
    expect((err as RunnerError).message).toBe(WINDOWS_SANDBOX_REASON);
  });

  test("available wraps the command in a WSL2 bwrap script with translated mounts and denies", async () => {
    const sb = await openWindowsSandbox({
      disabled: false,
      platform: "win32",
      deps: {
        probe: okProbe,
        isDirectory: (p) => p === "C:\\work\\.git" || p === "C:\\work\\secret",
      },
    });
    expect(sb.status()).toEqual({ state: "on", engine: "bubblewrap", reason: null });
    const wrapped = await sb.wrap({
      command: "echo 'hello'",
      fs: {
        allowRead: ["C:\\read"],
        allowWrite: ["C:\\work"],
        denyRead: ["C:\\work\\.git"],
        denyWrite: ["C:\\work\\secret"],
      },
      domains: [],
      mode: "off",
    });
    expect(wrapped.command).toContain("/usr/bin/bwrap");
    expect(wrapped.command).toContain("--unshare-all");
    expect(wrapped.command).toContain("'/mnt/c/read'");
    expect(wrapped.command).toContain("'--bind' '/mnt/c/work' '/mnt/c/work'");
    expect(wrapped.command).toContain("'--tmpfs' '/mnt/c/work/.git'");
    expect(wrapped.command).toContain("'--remount-ro' '/mnt/c/work/secret'");
    expect(wrapped.command).toContain("-- /bin/sh -c");
    expect(wrapped.command).toContain("/bin/sh -c 'echo '\\''hello'\\'''");
    expect(wrapped.blocked()).toEqual([]);
    wrapped.release();
  });

  test("the validator engine is unavailable on win32 without WSL2", async () => {
    const validator = await openValidator({
      platform: "win32",
      win: { probe: () => ({ ok: false }) },
    });
    expect(validator.status()).toEqual({
      state: "unavailable",
      engine: null,
      reason: WINDOWS_SANDBOX_REASON,
    });
  });

  test("windowsValidatorSpawn translates the snapshot, scratch, tools and seccomp fd into WSL", () => {
    const spawnable = windowsValidatorSpawn({
      env: envOk,
      snapshot: "C:\\work\\run\\snapshot",
      scratch: "C:\\work\\run\\scratch",
      seccomp: "C:\\work\\run\\seccomp.bpf",
      toolDirs: ["C:\\Tools\\node"],
      innerArgs: ["/usr/bin/perl", "-e", "exec 'it''s'"],
    });
    expect(spawnable.file).toBe("wsl.exe");
    expect(spawnable.args.slice(0, 2)).toEqual(["-e", "sh"]);
    expect(spawnable.args[2]).toBe("-c");
    const script = spawnable.args[3] ?? "";
    expect(script).toContain("'--ro-bind' '/mnt/c/work/run/snapshot' '/work'");
    expect(script).toContain("'--bind' '/mnt/c/work/run/scratch' '/scratch'");
    expect(script).toContain("'--ro-bind' '/mnt/c/Tools/node' '/mnt/c/Tools/node'");
    expect(script).toContain("--chdir /work");
    expect(script).toContain("exec 3< '/mnt/c/work/run/seccomp.bpf'");
    expect(script).toContain("--seccomp 3");
    expect(script).toContain("'/usr/bin/perl'");
  });
});
