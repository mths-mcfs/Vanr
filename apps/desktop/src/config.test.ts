import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultDesktopConfig,
  DESKTOP_CONFIG_DIR_ENV,
  DesktopConfigError,
  desktopConfigPath,
  embeddedRunnerHome,
  isLoopbackHost,
  isSameTrustedOrigin,
  loadDesktopConfig,
  parseDesktopConfig,
  parseWindowBounds,
  readDesktopConfig,
  resolveDesktopConfigDir,
  updateDesktopConfig,
  validateServerUrl,
  writeDesktopConfig,
} from "./config.ts";

describe("desktop config", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vanr-desktop-cfg-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("resolves OS-specific app-data paths and VANR_DESKTOP_CONFIG_DIR override", () => {
    expect(
      resolveDesktopConfigDir({
        env: { [DESKTOP_CONFIG_DIR_ENV]: join(root, "custom") },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe(join(root, "custom"));

    expect(
      resolveDesktopConfigDir({
        env: { XDG_CONFIG_HOME: "/xdg/cfg" },
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe("/xdg/cfg/vanr-desktop");

    expect(
      resolveDesktopConfigDir({
        env: {},
        platform: "linux",
        homeDir: "/home/alice",
      }),
    ).toBe("/home/alice/.config/vanr-desktop");

    expect(
      resolveDesktopConfigDir({
        env: {},
        platform: "darwin",
        homeDir: "/Users/alice",
      }),
    ).toBe("/Users/alice/Library/Application Support/Vanr");

    expect(
      resolveDesktopConfigDir({
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
        platform: "win32",
        homeDir: "C:\\Users\\alice",
      }),
    ).toBe(join("C:\\Users\\alice\\AppData\\Roaming", "Vanr"));

    expect(embeddedRunnerHome("/tmp/vanr-desktop")).toBe("/tmp/vanr-desktop/runner");
  });

  test("validates server URLs strictly (https or exact loopback http only)", () => {
    expect(validateServerUrl("https://app.vanr.dev/")).toBe("https://app.vanr.dev");
    expect(validateServerUrl("https://vanr.example/sub/path///")).toBe("https://vanr.example/sub/path");
    expect(validateServerUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(validateServerUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(validateServerUrl("http://[::1]:4000/")).toBe("http://[::1]:4000");

    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(false);
    expect(isLoopbackHost("localhost.evil.com")).toBe(false);

    const credPrefix = ["user", "demo"].join(":");
    const rejected = [
      "",
      "   ",
      "not-a-url",
      "http://app.vanr.dev",
      "http://192.168.1.10:3000",
      "http://10.0.0.1:3000",
      "http://169.254.169.254",
      "http://127.0.0.2:3000",
      "http://0.0.0.0:3000",
      "http://localhost.evil.com",
      `https://${credPrefix}@app.vanr.dev`,
      `http://${credPrefix}@localhost:3000`,
      "https://:@app.vanr.dev",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "ws://localhost:3000",
      "https://app.vanr.dev?q=1",
      "https://app.vanr.dev#hash",
      "https://app.vanr.dev/\nfoo",
    ];
    for (const candidate of rejected) {
      expect(() => validateServerUrl(candidate)).toThrow(DesktopConfigError);
    }
  });

  test("checks exact trusted origin without prefix spoofing", () => {
    expect(isSameTrustedOrigin("https://app.vanr.dev/workspace/ws_1", "https://app.vanr.dev")).toBe(true);
    expect(isSameTrustedOrigin("https://app.vanr.dev.evil.com/x", "https://app.vanr.dev")).toBe(false);
    expect(isSameTrustedOrigin("http://app.vanr.dev/x", "https://app.vanr.dev")).toBe(false);
    expect(isSameTrustedOrigin("https://app.vanr.dev:8443/x", "https://app.vanr.dev")).toBe(false);
    expect(isSameTrustedOrigin("about:blank", "https://app.vanr.dev")).toBe(false);
  });

  test("persists config atomically with 0700 dir and 0600 file permissions", () => {
    const configDir = join(root, "vanr-desktop");
    expect(readDesktopConfig(configDir)).toBeNull();
    const defaults = loadDesktopConfig(configDir);
    expect(defaults.runnerAutoUpdate).toBe(false);
    expect(defaults.autoStartRunner).toBe(true);
    expect(defaults.launchAtLogin).toBe(false);
    expect(defaults.serverUrl).toBeNull();

    const written = writeDesktopConfig(configDir, {
      serverUrl: "https://app.vanr.dev/",
      workspaceId: "ws_alpha-1",
      quickOpenHotkey: "cmdorctrl+shift+space",
      notificationsEnabled: false,
      autoStartRunner: true,
      windowBounds: { x: 100, y: 120, width: 1440, height: 900 },
      trayPollIntervalMs: 10_000,
    });

    expect(written.serverUrl).toBe("https://app.vanr.dev");
    expect(written.quickOpenHotkey).toBe("CommandOrControl+Shift+Space");
    expect(written.runnerAutoUpdate).toBe(false);

    if (process.platform !== "win32") {
      expect(statSync(configDir).mode & 0o777).toBe(0o700);
      expect(statSync(desktopConfigPath(configDir)).mode & 0o777).toBe(0o600);
    }

    // No temp files remain after atomic rename.
    expect(readdirSync(configDir)).toEqual(["desktop.json"]);

    const loaded = readDesktopConfig(configDir);
    expect(loaded).toEqual(written);

    const updated = updateDesktopConfig(configDir, { notificationsEnabled: true });
    expect(updated.notificationsEnabled).toBe(true);
    expect(updated.serverUrl).toBe("https://app.vanr.dev");
  });

  test("refuses symlinked config directory and symlinked config file", () => {
    const realDir = join(root, "real-dir");
    writeDesktopConfig(realDir, createDefaultDesktopConfig());

    const linkDir = join(root, "link-dir");
    symlinkSync(realDir, linkDir);

    expect(() => readDesktopConfig(linkDir)).toThrow(DesktopConfigError);
    expect(() => writeDesktopConfig(linkDir, createDefaultDesktopConfig())).toThrow(DesktopConfigError);
    try {
      readDesktopConfig(linkDir);
    } catch (err) {
      expect(err).toBeInstanceOf(DesktopConfigError);
      expect((err as DesktopConfigError).code).toBe("symlink_rejected");
    }

    const dirWithFileLink = join(root, "file-link-dir");
    writeDesktopConfig(dirWithFileLink, createDefaultDesktopConfig());
    const decoyTarget = join(root, "decoy.json");
    writeFileSync(decoyTarget, JSON.stringify(createDefaultDesktopConfig()));
    rmSync(desktopConfigPath(dirWithFileLink));
    symlinkSync(decoyTarget, desktopConfigPath(dirWithFileLink));

    expect(() => readDesktopConfig(dirWithFileLink)).toThrow(DesktopConfigError);
    expect(() => writeDesktopConfig(dirWithFileLink, createDefaultDesktopConfig())).toThrow(
      DesktopConfigError,
    );

    // Ancestor symlink component above the target config dir is also refused on read and write.
    const realAncestor = join(root, "real-ancestor");
    const realNested = join(realAncestor, "nested", "vanr-desktop");
    writeDesktopConfig(realNested, createDefaultDesktopConfig());
    const linkedAncestor = join(root, "linked-ancestor");
    symlinkSync(realAncestor, linkedAncestor);
    const viaAncestorLink = join(linkedAncestor, "nested", "vanr-desktop");

    for (const op of [
      () => readDesktopConfig(viaAncestorLink),
      () => writeDesktopConfig(viaAncestorLink, createDefaultDesktopConfig()),
    ]) {
      let caught: unknown;
      try {
        op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DesktopConfigError);
      expect((caught as DesktopConfigError).code).toBe("symlink_rejected");
    }
  });

  test("rejects secret fields and invalid schema values strictly", () => {
    const synthToken = ["tok", "secret", "demo"].join("_");
    expect(() =>
      parseDesktopConfig({
        serverUrl: "https://app.vanr.dev",
        token: synthToken,
      }),
    ).toThrow(DesktopConfigError);

    expect(() =>
      parseDesktopConfig({
        serverUrl: "https://app.vanr.dev",
        sessionCookie: ["sess", "val"].join("="),
      }),
    ).toThrow(DesktopConfigError);

    expect(() => parseDesktopConfig({ workspaceId: "../escape" })).toThrow(DesktopConfigError);
    expect(() => parseDesktopConfig({ quickOpenHotkey: "K" })).toThrow(DesktopConfigError);
    expect(() => parseDesktopConfig({ trayPollIntervalMs: 500 })).toThrow(DesktopConfigError);
    expect(() => parseDesktopConfig({ windowBounds: { width: 200, height: 200 } })).toThrow(
      DesktopConfigError,
    );
  });

  test("validates and rounds windowBounds via parseWindowBounds", () => {
    expect(parseWindowBounds({ x: 10.4, y: -20.6, width: 1280.2, height: 840.8 })).toEqual({
      x: 10,
      y: -21,
      width: 1280,
      height: 841,
    });
    expect(parseWindowBounds({ width: 0, height: 0 })).toBeNull();
    expect(parseWindowBounds({ width: 320, height: 600 })).toBeNull();
    expect(parseWindowBounds({ width: Number.NaN, height: 600 })).toBeNull();
    expect(parseWindowBounds(null)).toBeNull();
  });
});
