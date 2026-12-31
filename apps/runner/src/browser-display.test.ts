import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerError } from "./access";
import { assertHeadedDisplay, type DisplayDetectDeps, detectDisplay } from "./browser-display";

const socketSet = (paths: readonly string[]) => {
  const set = new Set(paths);
  return (p: string) => set.has(p);
};

const tempDir = mkdtempSync(join(tmpdir(), "browser-display-test-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

describe("detectDisplay", () => {
  test.each([
    {
      name: "macOS reports quartz display available",
      deps: { platform: "darwin", env: {}, isSocket: () => false } as DisplayDetectDeps,
      expected: { available: true, kind: "macos", display: "quartz", headlessOnly: false, reason: null },
    },
    {
      name: "Windows reports win32 display available",
      deps: { platform: "win32", env: {}, isSocket: () => false } as DisplayDetectDeps,
      expected: { available: true, kind: "windows", display: "win32", headlessOnly: false, reason: null },
    },
    {
      name: "Linux Wayland with valid socket under XDG_RUNTIME_DIR",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000" },
        isSocket: socketSet(["/run/user/1000/wayland-0"]),
      } as DisplayDetectDeps,
      expected: { available: true, kind: "wayland", display: "wayland-0", headlessOnly: false, reason: null },
    },
    {
      name: "Linux Wayland with absolute socket path",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "/run/user/1000/wayland-1" },
        isSocket: socketSet(["/run/user/1000/wayland-1"]),
      } as DisplayDetectDeps,
      expected: {
        available: true,
        kind: "wayland",
        display: "/run/user/1000/wayland-1",
        headlessOnly: false,
        reason: null,
      },
    },
    {
      name: "Linux X11 local :0 display with socket",
      deps: {
        platform: "linux",
        env: { DISPLAY: ":0" },
        isSocket: socketSet(["/tmp/.X11-unix/X0"]),
      } as DisplayDetectDeps,
      expected: { available: true, kind: "x11", display: ":0", headlessOnly: false, reason: null },
    },
    {
      name: "Linux X11 unix:10.0 display with socket",
      deps: {
        platform: "linux",
        env: { DISPLAY: "unix:10.0" },
        isSocket: socketSet(["/tmp/.X11-unix/X10"]),
      } as DisplayDetectDeps,
      expected: { available: true, kind: "x11", display: "unix:10.0", headlessOnly: false, reason: null },
    },
    {
      name: "Linux Wayland missing socket falls back to available X11",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000", DISPLAY: ":1" },
        isSocket: socketSet(["/tmp/.X11-unix/X1"]),
      } as DisplayDetectDeps,
      expected: { available: true, kind: "x11", display: ":1", headlessOnly: false, reason: null },
    },
    {
      name: "Linux X11 remote TCP display",
      deps: {
        platform: "linux",
        env: { DISPLAY: "localhost:10.0" },
        isSocket: () => false,
      } as DisplayDetectDeps,
      expected: {
        available: true,
        kind: "x11",
        display: "localhost:10.0",
        headlessOnly: false,
        reason: null,
      },
    },
    {
      name: "Linux X11 absolute socket path",
      deps: {
        platform: "linux",
        env: { DISPLAY: "/tmp/xquartz.sock" },
        isSocket: socketSet(["/tmp/xquartz.sock"]),
      } as DisplayDetectDeps,
      expected: {
        available: true,
        kind: "x11",
        display: "/tmp/xquartz.sock",
        headlessOnly: false,
        reason: null,
      },
    },
  ])("$name", ({ deps, expected }) => {
    expect(detectDisplay(deps)).toEqual(expected);
  });

  test.each([
    {
      name: "Linux headless with no display env vars",
      deps: { platform: "linux", env: {}, isSocket: () => false } as DisplayDetectDeps,
      reasonMatch: /WAYLAND_DISPLAY.*DISPLAY/,
    },
    {
      name: "Linux Wayland without XDG_RUNTIME_DIR",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-0" },
        isSocket: () => true,
      } as DisplayDetectDeps,
      reasonMatch: /XDG_RUNTIME_DIR/,
    },
    {
      name: "Linux Wayland with missing socket",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000" },
        isSocket: () => false,
      } as DisplayDetectDeps,
      reasonMatch: /\/run\/user\/1000\/wayland-0/,
    },
    {
      name: "Linux X11 with missing local socket",
      deps: { platform: "linux", env: { DISPLAY: ":99" }, isSocket: () => false } as DisplayDetectDeps,
      reasonMatch: /\/tmp\/\.X11-unix\/X99/,
    },
    {
      name: "Linux malformed DISPLAY value",
      deps: { platform: "linux", env: { DISPLAY: "not-valid" }, isSocket: () => true } as DisplayDetectDeps,
      reasonMatch: /Invalid DISPLAY/,
    },
    {
      name: "Linux Wayland traversal value rejected",
      deps: {
        platform: "linux",
        env: { WAYLAND_DISPLAY: "../escape", XDG_RUNTIME_DIR: "/run/user/1000" },
        isSocket: () => true,
      } as DisplayDetectDeps,
      reasonMatch: /Invalid WAYLAND_DISPLAY/,
    },
  ])("headless-only: $name", ({ deps, reasonMatch }) => {
    const status = detectDisplay(deps);
    expect(status.available).toBe(false);
    expect(status.kind).toBe("none");
    expect(status.display).toBeNull();
    expect(status.headlessOnly).toBe(true);
    expect(status.reason).toMatch(reasonMatch);
  });

  test("default detectDisplay rejects /dev/null, regular files, and directories", () => {
    const regularFile = join(tempDir, "wayland-file");
    writeFileSync(regularFile, "not a socket");
    const subDir = mkdtempSync(join(tempDir, "display-dir-"));

    for (const candidate of ["/dev/null", regularFile, subDir]) {
      const waylandStatus = detectDisplay({
        platform: "linux",
        env: { WAYLAND_DISPLAY: candidate },
      });
      expect(waylandStatus.available).toBe(false);
      expect(waylandStatus.headlessOnly).toBe(true);

      const x11Status = detectDisplay({
        platform: "linux",
        env: { DISPLAY: candidate },
      });
      expect(x11Status.available).toBe(false);
      expect(x11Status.headlessOnly).toBe(true);
    }
  });
});

test("assertHeadedDisplay returns status when available and throws unsupported when unavailable", () => {
  const ok = assertHeadedDisplay({
    platform: "linux",
    env: { DISPLAY: ":0" },
    isSocket: socketSet(["/tmp/.X11-unix/X0"]),
  });
  expect(ok.available).toBe(true);

  let caught: unknown;
  try {
    assertHeadedDisplay({ platform: "linux", env: {}, isSocket: () => false });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RunnerError);
  expect((caught as RunnerError).code).toBe("unsupported");
  expect((caught as RunnerError).message).toMatch(/WAYLAND_DISPLAY.*DISPLAY/);
});
