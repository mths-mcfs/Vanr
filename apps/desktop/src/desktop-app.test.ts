import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electrobunConfig from "../electrobun.config.ts";
import { readDesktopConfig, writeDesktopConfig } from "./config.ts";
import { DesktopApp, resolveWorkspaceWindowUrl } from "./desktop-app.ts";
import {
  createHeadlessDesktopRuntime,
  ElectrobunUnavailableError,
  loadElectrobunRuntime,
  type RawElectrobunModule,
} from "./electrobun-adapter.ts";
import { DEFAULT_QUICK_OPEN_HOTKEY } from "./hotkeys.ts";
import { bootstrapDesktopApp } from "./index.ts";
import {
  buildDesktopPreloadScript,
  buildQuickOpenDispatchScript,
  isTrustedBridgeUrl,
} from "./shell-bridge.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs} ms`);
}

function runBridgeScriptInSandbox(script: string, origin: string) {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Set<(ev?: unknown) => void>>();
  const dispatched: { type: string; key?: string; metaKey?: boolean; ctrlKey?: boolean }[] = [];

  const mockWindow: Record<string, unknown> = {
    location: { origin },
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev?: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string; key?: string; metaKey?: boolean; ctrlKey?: boolean }) {
      dispatched.push(ev);
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
  };

  const mockDocument = {
    documentElement: {
      setAttribute(name: string, val: string) {
        attrs.set(name, val);
      },
    },
  };

  class MockCustomEvent {
    constructor(readonly type: string) {}
  }
  class MockKeyboardEvent {
    readonly key?: string;
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    constructor(
      readonly type: string,
      init?: { key?: string; metaKey?: boolean; ctrlKey?: boolean },
    ) {
      this.key = init?.key;
      this.metaKey = init?.metaKey;
      this.ctrlKey = init?.ctrlKey;
    }
  }

  const fn = new Function("window", "document", "CustomEvent", "KeyboardEvent", script);
  fn(mockWindow, mockDocument, MockCustomEvent, MockKeyboardEvent);
  return { mockWindow, attrs, dispatched };
}

describe("Electrobun adapter, shell bridge, and DesktopApp integration", () => {
  let root: string;
  const apps: DesktopApp[] = [];
  const servers: { stop(closeActiveConnections?: boolean): void }[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vanr-desktop-app-"));
  });

  afterEach(async () => {
    while (apps.length > 0) await apps.pop()?.shutdown();
    while (servers.length > 0) servers.pop()?.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("electrobun.config.ts defines valid OSS Vanr desktop metadata with no paid auto-updater", () => {
    expect(electrobunConfig.app).toEqual({
      name: "Vanr",
      identifier: "dev.vanr.desktop",
      version: "0.1.0",
    });
    expect(electrobunConfig.build.bun.entrypoint).toBe("src/index.ts");
    expect("release" in electrobunConfig).toBe(false);
  });

  test("loadElectrobunRuntime dynamically loads electrobun/main with fallback to electrobun/bun and fails cleanly when unavailable", async () => {
    let menuUpdates = 0;
    let trayClickHandler: ((ev?: unknown) => void) | undefined;
    let shownTitle = "";
    const registered = new Set<string>();

    const mockModule: RawElectrobunModule = {
      BrowserWindow: class {
        webview = {
          on() {},
          executeJavascript() {},
          loadURL() {},
        };
        on() {}
        show() {}
        focus() {}
        close() {}
      },
      Tray: class {
        setTitle() {}
        setTooltip() {}
        setMenu() {
          menuUpdates++;
        }
        on(event: string, listener: (ev?: unknown) => void) {
          if (event === "tray-clicked") trayClickHandler = listener;
        }
        off() {}
        remove() {}
      },
      GlobalShortcut: {
        register(acc) {
          registered.add(acc);
          return true;
        },
        unregister(acc) {
          registered.delete(acc);
        },
      },
      Utils: {
        showNotification(p) {
          shownTitle = p.title;
        },
      },
    };

    const tried: string[] = [];
    const runtime = await loadElectrobunRuntime({
      async importer(specifier) {
        tried.push(specifier);
        if (specifier === "electrobun/main") throw new Error("not projected");
        return mockModule;
      },
    });

    expect(tried).toEqual(["electrobun/main", "electrobun/bun"]);
    expect(runtime.kind).toBe("electrobun");

    const tray = runtime.createTray({ title: "Vanr" });
    const actions: string[] = [];
    tray.onAction((id) => actions.push(id));
    tray.setMenu([{ type: "normal", id: "window.open", label: "Open Vanr" }]);
    // Identical menu does not trigger redundant native setMenu calls.
    tray.setMenu([{ type: "normal", id: "window.open", label: "Open Vanr" }]);
    expect(menuUpdates).toBe(1);

    trayClickHandler?.({ data: { action: "window.open" } });
    expect(actions).toEqual(["window.open"]);

    runtime.notifications.show({ title: "Ready", body: "Desktop active" });
    expect(shownTitle).toBe("Ready");
    expect(runtime.shortcuts.register("CommandOrControl+Shift+Space", () => {})).toBe(true);
    runtime.shortcuts.unregisterAll();
    expect(registered.size).toBe(0);
    tray.destroy();

    await expect(
      loadElectrobunRuntime({
        async importer() {
          return {};
        },
      }),
    ).rejects.toThrow(ElectrobunUnavailableError);
  });

  test("origin-checked desktop bridge exposes safe host API ONLY on trusted origin", () => {
    const trustedServer = "https://app.vanr.dev";
    const preload = buildDesktopPreloadScript({
      serverUrl: trustedServer,
      version: "0.1.0",
      platform: "darwin",
    });
    const quickOpen = buildQuickOpenDispatchScript({
      serverUrl: trustedServer,
      platform: "darwin",
    });

    expect(isTrustedBridgeUrl("https://app.vanr.dev/workspace/ws_1", trustedServer)).toBe(true);
    expect(isTrustedBridgeUrl("https://app.vanr.dev.evil.com/x", trustedServer)).toBe(false);
    expect(isTrustedBridgeUrl("http://app.vanr.dev/workspace/ws_1", trustedServer)).toBe(false);

    // Trusted origin sets data-vanr-desktop="1" and frozen window.__VANR_DESKTOP__.
    const trusted = runBridgeScriptInSandbox(preload, "https://app.vanr.dev");
    expect(trusted.attrs.get("data-vanr-desktop")).toBe("1");
    expect(trusted.attrs.get("data-vanr-platform")).toBe("macos");
    const bridge = trusted.mockWindow.__VANR_DESKTOP__ as {
      isDesktop: boolean;
      version: string;
      capabilities: readonly string[];
      onQuickOpen: (fn: () => void) => () => void;
    };
    expect(bridge.isDesktop).toBe(true);
    expect(bridge.version).toBe("0.1.0");
    expect(Object.isFrozen(bridge)).toBe(true);
    expect("token" in bridge).toBe(false);
    expect("fs" in bridge).toBe(false);

    let quickOpenEvents = 0;
    bridge.onQuickOpen(() => quickOpenEvents++);
    const dispatchOnTrusted = new Function("window", "CustomEvent", "KeyboardEvent", quickOpen);
    dispatchOnTrusted(
      trusted.mockWindow,
      class {
        constructor(readonly type: string) {}
      },
      class {
        constructor(
          readonly type: string,
          readonly init?: Record<string, unknown>,
        ) {}
      },
    );
    expect(quickOpenEvents).toBe(1);
    expect(trusted.dispatched.some((e) => e.type === "keydown")).toBe(true);

    // Untrusted origins receive NOTHING.
    for (const badOrigin of [
      "https://evil.example",
      "https://app.vanr.dev.evil.com",
      "http://app.vanr.dev",
      "null",
    ]) {
      const untrusted = runBridgeScriptInSandbox(preload, badOrigin);
      expect(untrusted.attrs.size).toBe(0);
      expect(untrusted.mockWindow.__VANR_DESKTOP__).toBeUndefined();

      const untrustedQuick = runBridgeScriptInSandbox(quickOpen, badOrigin);
      expect(untrustedQuick.dispatched).toHaveLength(0);
    }
  });

  test("full DesktopApp lifecycle: live AtWork + paired embedded runner + quick-open + tray actions + clean shutdown reaping PID", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/v1/workspaces/ws_main/agents") {
          return Response.json({
            agents: [{ id: "a1", name: "Ada", handle: "ada", archivedAt: null }],
          });
        }
        if (url.pathname === "/api/v1/workspaces/ws_main/active-runs") {
          return Response.json({
            runs: [{ agentId: "a1", runId: "r1", status: "running" }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);

    const serverUrl = `http://127.0.0.1:${server.port}`;
    const configDir = join(root, "desktop-cfg");
    const runnerHome = join(configDir, "runner");
    mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(runnerHome, "config.json"),
      JSON.stringify({
        server: serverUrl,
        runnerId: "runner_desktop_1",
        name: "My Laptop",
        token: ["vanr", "desktop", "tok1"].join("_"),
        workspaceId: "ws_main",
      }),
      { mode: 0o600 },
    );

    const runnerStub = join(root, "desktop-runner-stub.ts");
    writeFileSync(
      runnerStub,
      `
console.log("embedded-runner-online");
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const initialConfig = writeDesktopConfig(configDir, {
      serverUrl,
      workspaceId: "ws_main",
      quickOpenHotkey: DEFAULT_QUICK_OPEN_HOTKEY,
      notificationsEnabled: true,
      autoStartRunner: true,
      trayPollIntervalMs: 30_000,
    });
    expect(resolveWorkspaceWindowUrl(initialConfig)).toBe(`${serverUrl}/workspace/ws_main`);

    const runtime = createHeadlessDesktopRuntime();
    let pairRequested = 0;
    const app = new DesktopApp({
      runtime,
      configDir,
      runnerEntry: runnerStub,
      gracefulStopTimeoutMs: 500,
      onPairRequested: () => pairRequested++,
    });
    apps.push(app);

    await app.start();

    // Single native window opened on workspace URL; embedded runner started; live AtWork hydrated.
    expect(runtime.windows).toHaveLength(1);
    const win = runtime.windows[0];
    if (!win) throw new Error("Expected main window");
    expect(win.getUrl()).toBe(`${serverUrl}/workspace/ws_main`);
    expect(runtime.registeredShortcuts.has(DEFAULT_QUICK_OPEN_HOTKEY)).toBe(true);

    const runnerPid = app.supervisor.status().pid as number;
    expect(runnerPid).toBeGreaterThan(0);
    expect(isPidAlive(runnerPid)).toBe(true);

    await waitFor(() => app.activeTrayController?.getSnapshot().status === "ok");
    expect(runtime.trays[0]?.title).toBe("Vanr (1)");

    // Global quick-open hotkey shows/focuses window and executes quick-open script on trusted origin.
    win.hide();
    expect(win.visible).toBe(false);
    expect(runtime.triggerShortcut(DEFAULT_QUICK_OPEN_HOTKEY)).toBe(true);
    await waitFor(() => win.executedScripts.length === 1);
    expect(win.visible).toBe(true);
    expect(win.focused).toBe(true);

    // Navigating to an untrusted origin blocks quick-open script dispatch.
    win.simulateNavigate("https://external.example/oauth");
    expect(await app.triggerQuickOpen()).toBe(false);
    expect(win.executedScripts).toHaveLength(1);

    // Tray notification toggle persists non-secret preference cleanly.
    runtime.trays[0]?.simulateAction("notifications.toggle");
    expect(app.currentConfig.notificationsEnabled).toBe(false);
    expect(readDesktopConfig(configDir)?.notificationsEnabled).toBe(false);

    // Tray pair action invokes explicit callback rather than silent auto-pair.
    runtime.trays[0]?.simulateAction("runner.pair");
    expect(pairRequested).toBe(1);

    // Shutdown via app.quit tray action reaps embedded runner PID, unregisters hotkey, and destroys tray.
    runtime.trays[0]?.simulateAction("app.quit");
    await waitFor(() => runtime.quitCalled);
    expect(isPidAlive(runnerPid)).toBe(false);
    expect(runtime.registeredShortcuts.size).toBe(0);
    expect(runtime.trays[0]?.destroyed).toBe(true);
    expect(win.closed).toBe(true);
  });

  test("D5-5: bootstrapDesktopApp with unpaired runner stays unpaired and cleans up signals on shutdown", async () => {
    const configDir = join(root, "unpaired-cfg");
    const runtime = createHeadlessDesktopRuntime();
    const beforeSigint = process.listenerCount("SIGINT");
    const beforeSigterm = process.listenerCount("SIGTERM");

    const { app, shutdown } = await bootstrapDesktopApp({
      runtime,
      configDir,
      registerSignals: true,
    });

    expect(process.listenerCount("SIGINT")).toBe(beforeSigint + 1);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);
    expect(app.supervisor.status().state).toBe("unpaired");
    expect(app.supervisor.status().pid).toBeNull();
    expect(runtime.windows).toHaveLength(1);

    await shutdown();
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    expect(runtime.registeredShortcuts.size).toBe(0);
  });
});
