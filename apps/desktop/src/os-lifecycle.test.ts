import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveElectrobunConfig } from "../electrobun.config.ts";
import {
  type AutostartFs,
  acquireSingleInstanceLock,
  buildWindowsRegistryArgs,
  generateLinuxAutostartDesktop,
  generateMacosLaunchAgentPlist,
  generateWindowsStartupCmd,
  INSTANCE_LOCK_FILENAME,
  parseDeepLinkUrl,
  resolveAutostartPath,
  syncAutostart,
} from "./os-lifecycle.ts";

describe("single-instance lock", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vanr-desktop-lock-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("acquires lock with 0600 permissions, refuses live duplicate PID, and releases idempotently", () => {
    const configDir = join(root, "cfg");
    const first = acquireSingleInstanceLock(configDir, {
      pid: 1111,
      isProcessAlive: (p) => p === 1111,
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    const lockPath = join(configDir, INSTANCE_LOCK_FILENAME);
    expect(existsSync(lockPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(configDir).mode & 0o777).toBe(0o700);
      expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    }

    const second = acquireSingleInstanceLock(configDir, {
      pid: 2222,
      isProcessAlive: (p) => p === 1111,
    });
    expect(second).toMatchObject({
      acquired: false,
      reason: "already_running",
      existingPid: 1111,
    });

    first.lock.release();
    first.lock.release();
    expect(existsSync(lockPath)).toBe(false);

    const third = acquireSingleInstanceLock(configDir, {
      pid: 2222,
      isProcessAlive: (p) => p === 2222,
    });
    expect(third.acquired).toBe(true);
    if (third.acquired) {
      // Old handle releasing again must never unlink the new owner's lock.
      first.lock.release();
      expect(existsSync(lockPath)).toBe(true);
      third.lock.release();
    }
  });

  test("reclaims orphaned lock when recorded PID is dead", () => {
    const configDir = join(root, "orphan");
    const first = acquireSingleInstanceLock(configDir, {
      pid: 4242,
      isProcessAlive: () => false,
    });
    expect(first.acquired).toBe(true);

    // Simulate crash leaving lock behind without calling release().
    const reclaimed = acquireSingleInstanceLock(configDir, {
      pid: 5151,
      isProcessAlive: (p) => p === 5151,
    });
    expect(reclaimed.acquired).toBe(true);
    if (reclaimed.acquired) {
      const record = JSON.parse(readFileSync(reclaimed.lock.lockPath, "utf8")) as { pid: number };
      expect(record.pid).toBe(5151);
      reclaimed.lock.release();
    }
  });

  test("fails closed on corrupt lock files and symlinked lock paths", () => {
    const corruptDir = join(root, "corrupt");
    const first = acquireSingleInstanceLock(corruptDir, { pid: 1111, isProcessAlive: () => false });
    expect(first.acquired).toBe(true);
    const corruptLockPath = join(corruptDir, INSTANCE_LOCK_FILENAME);
    writeFileSync(corruptLockPath, "{not-valid-json");

    const denied = acquireSingleInstanceLock(corruptDir, { pid: 2222, isProcessAlive: () => false });
    expect(denied).toMatchObject({ acquired: false, reason: "invalid_lock", existingPid: null });
    expect(readFileSync(corruptLockPath, "utf8")).toBe("{not-valid-json");

    const symlinkDir = join(root, "sym");
    const setup = acquireSingleInstanceLock(symlinkDir, { pid: 1111, isProcessAlive: () => false });
    expect(setup.acquired).toBe(true);
    if (setup.acquired) setup.lock.release();
    const decoy = join(root, "decoy");
    writeFileSync(decoy, JSON.stringify({ pid: 999999 }));
    symlinkSync(decoy, join(symlinkDir, INSTANCE_LOCK_FILENAME));

    const symRes = acquireSingleInstanceLock(symlinkDir, { pid: 2222, isProcessAlive: () => false });
    expect(symRes).toMatchObject({ acquired: false, reason: "symlink_rejected", existingPid: null });
  });
});

describe("OS autostart generators and sync", () => {
  function createMemoryFs() {
    const files = new Map<string, string>();
    const dirs = new Set<string>();
    const symlinks = new Set<string>();
    const enoent = (path: string) =>
      Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), { code: "ENOENT" });
    const fs: AutostartFs = {
      mkdirSync(path) {
        dirs.add(path);
      },
      writeFileSync(path, content) {
        files.set(path, content);
      },
      unlinkSync(path) {
        files.delete(path);
        symlinks.delete(path);
      },
      existsSync(path) {
        return files.has(path);
      },
      lstatSync(path) {
        if (symlinks.has(path)) {
          return { isSymbolicLink: () => true, isDirectory: () => false };
        }
        if (dirs.has(path)) {
          return { isSymbolicLink: () => false, isDirectory: () => true };
        }
        if (files.has(path)) {
          return { isSymbolicLink: () => false, isDirectory: () => false };
        }
        throw enoent(path);
      },
    };
    return { fs, files, dirs, symlinks };
  }

  test("resolves OS-specific autostart paths", () => {
    expect(resolveAutostartPath({ platform: "linux", homeDir: "/home/ada", env: {} })).toBe(
      "/home/ada/.config/autostart/vanr.desktop",
    );
    expect(
      resolveAutostartPath({
        platform: "linux",
        homeDir: "/home/ada",
        env: { XDG_CONFIG_HOME: "/xdg" },
      }),
    ).toBe("/xdg/autostart/vanr.desktop");
    expect(resolveAutostartPath({ platform: "darwin", homeDir: "/Users/ada", env: {} })).toBe(
      "/Users/ada/Library/LaunchAgents/dev.vanr.desktop.plist",
    );
    expect(
      resolveAutostartPath({
        platform: "win32",
        homeDir: "C:\\Users\\ada",
        env: { APPDATA: "C:\\Users\\ada\\AppData\\Roaming" },
      }),
    ).toBe(
      join(
        "C:\\Users\\ada\\AppData\\Roaming",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
        "Startup",
        "Vanr.cmd",
      ),
    );
  });

  test("generates escaped entries for Linux, macOS, and Windows and syncs enable/disable cleanly", () => {
    const linux = generateLinuxAutostartDesktop({ execPath: "/opt/Vanr App/vanr", args: ["--hidden"] });
    expect(linux).toContain("[Desktop Entry]");
    expect(linux).toContain('Exec="/opt/Vanr App/vanr" --hidden');
    expect(linux).toContain("X-GNOME-Autostart-enabled=true");

    const linuxPercent = generateLinuxAutostartDesktop({ execPath: "/opt/Vanr%1/vanr", args: ["--flag=%u"] });
    expect(linuxPercent).toContain("Exec=/opt/Vanr%%1/vanr --flag=%%u");

    const linuxQuote = generateLinuxAutostartDesktop({ execPath: "/opt/Vanr's/vanr", args: ["--label=a'b"] });
    expect(linuxQuote).toContain('Exec="/opt/Vanr\'s/vanr" "--label=a\'b"');

    const mac = generateMacosLaunchAgentPlist({
      execPath: "/Applications/Vanr & Co/Vanr",
      args: ["--login"],
    });
    expect(mac).toContain("<string>dev.vanr.desktop</string>");
    expect(mac).toContain("<string>/Applications/Vanr &amp; Co/Vanr</string>");
    expect(mac).toContain("<key>RunAtLoad</key>");

    const winCmd = generateWindowsStartupCmd({ execPath: "C:\\Vanr %1\\vanr.exe", args: ["--tray"] });
    expect(winCmd).toContain("@echo off\r\n");
    expect(winCmd).toContain('start "" "C:\\Vanr %%1\\vanr.exe" "--tray"');

    expect(buildWindowsRegistryArgs({ execPath: "C:\\Vanr\\vanr.exe", enabled: true })).toEqual([
      "add",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "/v",
      "Vanr",
      "/t",
      "REG_SZ",
      "/d",
      '"C:\\Vanr\\vanr.exe"',
      "/f",
    ]);
    expect(buildWindowsRegistryArgs({ execPath: "C:\\Vanr\\vanr.exe", enabled: false })).toEqual([
      "delete",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
      "/v",
      "Vanr",
      "/f",
    ]);

    const mem = createMemoryFs();
    const enabled = syncAutostart({
      enabled: true,
      platform: "linux",
      homeDir: "/home/ada",
      env: {},
      execPath: "/usr/bin/vanr",
      fs: mem.fs,
    });
    expect(enabled.ok).toBe(true);
    expect(enabled.method).toBe("desktop-file");
    expect(mem.files.has("/home/ada/.config/autostart/vanr.desktop")).toBe(true);

    const disabled = syncAutostart({
      enabled: false,
      platform: "linux",
      homeDir: "/home/ada",
      env: {},
      execPath: "/usr/bin/vanr",
      fs: mem.fs,
    });
    expect(disabled.ok).toBe(true);
    expect(mem.files.has("/home/ada/.config/autostart/vanr.desktop")).toBe(false);

    const calls: { cmd: string; args: readonly string[] }[] = [];
    const regRes = syncAutostart({
      enabled: true,
      platform: "win32",
      windowsStrategy: "registry",
      execPath: "C:\\Vanr\\vanr.exe",
      exec(cmd, args) {
        calls.push({ cmd, args });
        return { ok: true };
      },
    });
    expect(regRes.ok).toBe(true);
    expect(regRes.method).toBe("registry");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe("reg");

    const bad = syncAutostart({
      enabled: true,
      platform: "linux",
      homeDir: "/home/ada",
      env: {},
      execPath: "/usr/bin/vanr\nExec=evil",
      fs: mem.fs,
    });
    expect(bad.ok).toBe(false);
  });

  test("rejects symlinks on enable, removes active and broken symlinks on disable, and catches Windows reg throws", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "vanr-autostart-sym-"));
    try {
      const autostartDir = join(tmpRoot, ".config", "autostart");
      const targetPath = join(autostartDir, "vanr.desktop");
      const decoyPath = join(tmpRoot, "decoy.txt");
      writeFileSync(decoyPath, "keep-me");

      // Active symlink: enable fails closed without overwriting target; disable removes link only.
      const memActive = createMemoryFs();
      memActive.dirs.add(autostartDir);
      memActive.symlinks.add(targetPath);
      memActive.files.set(targetPath, "decoy");
      const enableActive = syncAutostart({
        enabled: true,
        platform: "linux",
        homeDir: tmpRoot,
        env: {},
        execPath: "/usr/bin/vanr",
        fs: memActive.fs,
      });
      expect(enableActive.ok).toBe(false);
      expect(enableActive.error).toContain("symlink");
      expect(memActive.files.get(targetPath)).toBe("decoy");

      const disableActive = syncAutostart({
        enabled: false,
        platform: "linux",
        homeDir: tmpRoot,
        env: {},
        execPath: "/usr/bin/vanr",
        fs: memActive.fs,
      });
      expect(disableActive.ok).toBe(true);
      expect(memActive.symlinks.has(targetPath)).toBe(false);

      // Real broken symlink: existsSync returns false, lstat detects and removes it safely.
      mkdirSync(autostartDir, { recursive: true });
      symlinkSync(join(tmpRoot, "does-not-exist"), targetPath);
      expect(existsSync(targetPath)).toBe(false);

      const enableBroken = syncAutostart({
        enabled: true,
        platform: "linux",
        homeDir: tmpRoot,
        env: {},
        execPath: "/usr/bin/vanr",
      });
      expect(enableBroken.ok).toBe(false);
      expect(enableBroken.error).toContain("symlink");

      const disableBroken = syncAutostart({
        enabled: false,
        platform: "linux",
        homeDir: tmpRoot,
        env: {},
        execPath: "/usr/bin/vanr",
      });
      expect(disableBroken.ok).toBe(true);
      expect(() => lstatSync(targetPath)).toThrow();

      // Real active symlink: target decoy file remains untouched after disable.
      symlinkSync(decoyPath, targetPath);
      expect(
        syncAutostart({
          enabled: false,
          platform: "linux",
          homeDir: tmpRoot,
          env: {},
          execPath: "/usr/bin/vanr",
        }).ok,
      ).toBe(true);
      expect(() => lstatSync(targetPath)).toThrow();
      expect(readFileSync(decoyPath, "utf8")).toBe("keep-me");

      // Symlinked parent directory fails closed on both enable and disable.
      const realDir = join(tmpRoot, "real-autostart");
      const symParentHome = join(tmpRoot, "sym-home");
      mkdirSync(realDir, { recursive: true });
      mkdirSync(join(symParentHome, ".config"), { recursive: true });
      symlinkSync(realDir, join(symParentHome, ".config", "autostart"));
      expect(
        syncAutostart({
          enabled: true,
          platform: "linux",
          homeDir: symParentHome,
          env: {},
          execPath: "/usr/bin/vanr",
        }),
      ).toMatchObject({ ok: false });
      expect(
        syncAutostart({
          enabled: false,
          platform: "linux",
          homeDir: symParentHome,
          env: {},
          execPath: "/usr/bin/vanr",
        }),
      ).toMatchObject({ ok: false });

      // Windows registry exec throwing is converted to { ok: false, error }.
      const threw = syncAutostart({
        enabled: true,
        platform: "win32",
        windowsStrategy: "registry",
        execPath: "C:\\Vanr\\vanr.exe",
        exec() {
          throw new Error("reg.exe spawn failed");
        },
      });
      expect(threw).toMatchObject({
        ok: false,
        platform: "win32",
        method: "registry",
        error: "reg.exe spawn failed",
      });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("parseDeepLinkUrl fail-closed validation", () => {
  test("accepts only known safe vanr://open and vanr://pair routes", () => {
    expect(parseDeepLinkUrl("vanr://open")).toEqual({ kind: "open", route: "home" });
    expect(parseDeepLinkUrl("vanr://open/")).toEqual({ kind: "open", route: "home" });
    expect(parseDeepLinkUrl("vanr://open/decisions")).toEqual({ kind: "open", route: "decisions" });
    expect(parseDeepLinkUrl("vanr://open/sectors")).toEqual({ kind: "open", route: "sectors" });
    expect(parseDeepLinkUrl("vanr://open/sectors/sec_fin-1")).toEqual({
      kind: "open",
      route: "sector",
      sectorId: "sec_fin-1",
    });
    expect(parseDeepLinkUrl("vanr://open/workspace/ws_1/decisions")).toEqual({
      kind: "open",
      route: "decisions",
      workspaceId: "ws_1",
    });
    expect(parseDeepLinkUrl("vanr://open/workspace/ws_1/sectors/sec_2")).toEqual({
      kind: "open",
      route: "sector",
      workspaceId: "ws_1",
      sectorId: "sec_2",
    });
    expect(parseDeepLinkUrl("vanr://pair?code=JKL456&server=https%3A%2F%2Fapp.vanr.dev%2F")).toEqual({
      kind: "pair",
      code: "JKL456",
      serverUrl: "https://app.vanr.dev",
    });
    expect(parseDeepLinkUrl("vanr://pair?code=ABCD-1234")).toEqual({
      kind: "pair",
      code: "ABCD-1234",
    });
  });

  test("rejects XSS, open redirects, unknown schemes/hosts, traversal, and extra query params", () => {
    const bad = [
      "",
      "   ",
      "https://app.vanr.dev/workspace/ws_1",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vanr:open/decisions",
      "vanr://evil/decisions",
      "vanr://open:8080/decisions",
      "vanr://user@open/decisions",
      "vanr://open//evil.com",
      "vanr://open/https://evil.com",
      "vanr://open/decisions?redirect=https://evil.com",
      "vanr://open/decisions#frag",
      "vanr://open/workspace/../admin",
      "vanr://open/workspace/%2e%2e/admin",
      "vanr://open/sectors/<script>alert(1)</script>",
      "vanr://open/unknown-route",
      "vanr://open/sectors/a\\b",
      "vanr://pair/extra",
      "vanr://pair?redirect=https://evil.com",
      "vanr://pair?server=javascript:alert(1)",
      "vanr://pair?server=http://evil.example",
      "vanr://pair?server=https://user:pass@app.vanr.dev",
      "vanr://pair?code=JKL456&code=XYZ999",
      "vanr://pair?code=<script>",
      "vanr://open/decisions\nfoo",
      "vanr://open/decisions\n",
      " vanr://open/decisions",
      "vanr://open/decisions#",
      "vanr://pair?code=JKL456\t",
      `vanr://open/sectors/${"a".repeat(2_050)}`,
    ];
    for (const candidate of bad) {
      expect(parseDeepLinkUrl(candidate)).toBeNull();
    }
  });
});

describe("resolveElectrobunConfig environment overrides", () => {
  test("defaults to unsigned local-dev config with updateAuthority none and no baseUrl", () => {
    const cfg = resolveElectrobunConfig({});
    expect(cfg.app.urlSchemes).toEqual(["vanr"]);
    expect(cfg.build.mac.codesign).toBe(false);
    expect(cfg.build.mac.notarize).toBe(false);
    expect(cfg.build.linux.icon).toBe("assets/icon.png");
    expect(cfg.build.win.icon).toBe("assets/icon.ico");
    expect(cfg.release.updateAuthority).toBe("none");
    expect(cfg.release.baseUrl).toBeUndefined();
    expect("baseUrl" in cfg.release).toBe(false);
    expect(cfg.build.copy["assets/icon.png"]).toBe("assets/icon.png");
    expect(cfg.build.copy["assets/tray.png"]).toBe("assets/tray.png");
    expect(cfg.build.copy["assets/icon.ico"]).toBe("assets/icon.ico");
  });

  test("enables codesign, notarize, baseUrl, and updateAuthority only via valid env vars", () => {
    const cfg = resolveElectrobunConfig({
      VANR_DESKTOP_CODESIGN: "1",
      VANR_DESKTOP_NOTARIZE: "1",
      VANR_DESKTOP_UPDATE_URL: "https://updates.vanr.dev/desktop/",
    });
    expect(cfg.build.mac.codesign).toBe(true);
    expect(cfg.build.mac.notarize).toBe(true);
    expect(cfg.release.updateAuthority).toBe("direct");
    expect(cfg.release.baseUrl).toBe("https://updates.vanr.dev/desktop");

    // Explicit updateAuthority override works for external/none/direct.
    const external = resolveElectrobunConfig({
      VANR_DESKTOP_UPDATE_AUTHORITY: "external",
    });
    expect(external.release.updateAuthority).toBe("external");
    expect(external.release.baseUrl).toBeUndefined();

    expect(() =>
      resolveElectrobunConfig({ VANR_DESKTOP_UPDATE_AUTHORITY: "https://updates.vanr.dev" }),
    ).toThrow(/VANR_DESKTOP_UPDATE_AUTHORITY/);

    // Notarize without codesign fails closed.
    expect(() => resolveElectrobunConfig({ VANR_DESKTOP_NOTARIZE: "1" })).toThrow(/VANR_DESKTOP_CODESIGN=1/);
    expect(() => resolveElectrobunConfig({ VANR_DESKTOP_CODESIGN: "0", VANR_DESKTOP_NOTARIZE: "1" })).toThrow(
      /VANR_DESKTOP_CODESIGN=1/,
    );

    // Non-"1" values keep signing disabled.
    const disabled = resolveElectrobunConfig({
      VANR_DESKTOP_CODESIGN: "true",
      VANR_DESKTOP_NOTARIZE: "0",
    });
    expect(disabled.build.mac.codesign).toBe(false);
    expect(disabled.build.mac.notarize).toBe(false);

    // Invalid update URLs fail closed.
    for (const badUrl of [
      "http://updates.vanr.dev",
      "https://user:pass@updates.vanr.dev",
      "https://updates.vanr.dev?token=1",
      "javascript:alert(1)",
    ]) {
      expect(() => resolveElectrobunConfig({ VANR_DESKTOP_UPDATE_URL: badUrl })).toThrow();
    }
  });
});
