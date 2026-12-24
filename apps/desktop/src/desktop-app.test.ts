import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electrobunConfig from "../electrobun.config.ts";
import type { AtWorkClient } from "./at-work-tray.ts";
import { type DesktopConfig, parseDesktopConfig, readDesktopConfig, writeDesktopConfig } from "./config.ts";
import {
  DesktopApp,
  resolveTrayIconPath,
  resolveWorkspaceDecisionsUrl,
  resolveWorkspaceSectorsUrl,
  resolveWorkspaceSectorUrl,
  resolveWorkspaceWindowUrl,
} from "./desktop-app.ts";
import {
  createHeadlessDesktopRuntime,
  ElectrobunUnavailableError,
  loadElectrobunRuntime,
  type RawElectrobunModule,
} from "./electrobun-adapter.ts";
import { DEFAULT_QUICK_OPEN_HOTKEY } from "./hotkeys.ts";
import { bootstrapDesktopApp } from "./index.ts";
import { SingleInstanceLockError } from "./os-lifecycle.ts";
import type { SetupActionResult } from "./setup-rpc.ts";
import {
  buildDesktopPreloadScript,
  buildQuickOpenDispatchScript,
  buildWebviewNavigationRules,
  isAllowedExternalUrl,
  isTrustedBridgeUrl,
  matchesNavigationRules,
  SETUP_VIEW_NAVIGATION_RULES,
  SETUP_VIEW_URL,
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

describe("Electrobun adapter, webview sandboxing, setup/pairing UI, and DesktopApp integration", () => {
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

  test("electrobun.config.ts defines dedicated worker entry, bundled setup view, embedded runner copy, disabled last-window auto-exit, and no updater", () => {
    expect(electrobunConfig.app).toEqual({
      name: "Vanr",
      identifier: "dev.vanr.desktop",
      version: "0.1.0",
      urlSchemes: ["vanr"],
    });
    expect(electrobunConfig.build.bun.entrypoint).toBe("src/electrobun-entry.ts");
    expect(electrobunConfig.build.views.setup?.entrypoint).toBe("src/views/setup/index.ts");
    expect(electrobunConfig.build.copy["src/views/setup/index.html"]).toBe("views/setup/index.html");
    expect(electrobunConfig.build.copy["../runner/dist/vanr-runner.mjs"]).toBe("runner/vanr-runner.mjs");
    expect(electrobunConfig.build.copy["assets/icon.svg"]).toBe("assets/icon.svg");
    expect(electrobunConfig.build.copy["assets/icon.png"]).toBe("assets/icon.png");
    expect(electrobunConfig.build.copy["assets/icon.ico"]).toBe("assets/icon.ico");
    expect(electrobunConfig.build.copy["assets/tray.svg"]).toBe("assets/tray.svg");
    expect(electrobunConfig.build.copy["assets/tray.png"]).toBe("assets/tray.png");
    expect(electrobunConfig.build.linux.icon).toBe("assets/icon.png");
    expect(electrobunConfig.build.win.icon).toBe("assets/icon.ico");
    expect(electrobunConfig.runtime.exitOnLastWindowClosed).toBe(false);
    expect(electrobunConfig.build.mac.codesign).toBe(false);
    expect(electrobunConfig.build.mac.notarize).toBe(false);
    expect(electrobunConfig.release.updateAuthority).toBe("none");
    expect(electrobunConfig.release.baseUrl).toBeUndefined();
  });

  test("native navigationRules and external URL guards enforce strict origin boundaries", () => {
    const rules = buildWebviewNavigationRules({ serverUrl: "https://app.vanr.dev" });
    expect(rules[0]).toBe("^*");
    expect(matchesNavigationRules("https://app.vanr.dev", rules)).toBe(true);
    expect(matchesNavigationRules("https://app.vanr.dev/workspace/ws_1", rules)).toBe(true);
    expect(matchesNavigationRules("https://app.vanr.dev?next=/home", rules)).toBe(true);
    expect(matchesNavigationRules("https://app.vanr.dev.evil.com/phish", rules)).toBe(false);
    expect(matchesNavigationRules("http://app.vanr.dev/workspace/ws_1", rules)).toBe(false);
    expect(matchesNavigationRules("https://evil.example/", rules)).toBe(false);
    expect(matchesNavigationRules("views://setup/index.html", rules)).toBe(false);
    expect(matchesNavigationRules("file:///etc/passwd", rules)).toBe(false);

    expect(matchesNavigationRules(SETUP_VIEW_URL, SETUP_VIEW_NAVIGATION_RULES)).toBe(true);
    expect(matchesNavigationRules("https://evil.example", SETUP_VIEW_NAVIGATION_RULES)).toBe(false);

    expect(isAllowedExternalUrl("https://docs.vanr.dev/guide")).toBe(true);
    expect(isAllowedExternalUrl("http://127.0.0.1:3000/pair")).toBe(true);
    expect(isAllowedExternalUrl("http://evil.example/phish")).toBe(false);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("data:text/html,hi")).toBe(false);
  });

  test("loadElectrobunRuntime passes sandbox, navigationRules, Session cookies, openExternal, and synchronous before-quit veto", async () => {
    let capturedWindowOpts: Record<string, unknown> | null = null;
    let menuUpdates = 0;
    let trayClickHandler: ((ev?: unknown) => void) | undefined;
    let shownTitle = "";
    const openedUrls: string[] = [];
    const registered = new Set<string>();
    const cookieTok = ["electrobun", "sess", "tok"].join("_");

    const mockModule: RawElectrobunModule = {
      BrowserWindow: class {
        webviewId = 7;
        webview = {
          id: 7,
          on() {},
          executeJavascript() {},
          loadURL() {},
          setNavigationRules() {},
        };
        constructor(opts: Record<string, unknown>) {
          capturedWindowOpts = opts;
        }
        on() {}
        show() {}
        activate() {}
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
        openExternal(url) {
          openedUrls.push(url);
          return true;
        },
        quit() {
          return true;
        },
      },
      Session: {
        defaultSession: {
          cookies: {
            get() {
              return [{ name: "vanr.session_token", value: cookieTok }];
            },
          },
        },
      },
      PATHS: {
        RESOURCES_FOLDER: "/opt/Vanr/Resources",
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
    expect(runtime.resourcesDir).toBe("/opt/Vanr/Resources");
    expect(runtime.getSessionCookies?.("https://app.vanr.dev")?.[0]?.value).toBe(cookieTok);

    const rules = buildWebviewNavigationRules({ serverUrl: "https://app.vanr.dev" });
    runtime.createWindow({
      title: "Vanr",
      url: "https://app.vanr.dev",
      frame: { width: 1200, height: 800 },
      sandbox: true,
      allowedProtocols: { views: false, appData: false },
      navigationRules: rules,
    });
    expect(capturedWindowOpts).not.toBeNull();
    expect((capturedWindowOpts as unknown as Record<string, unknown>).sandbox).toBe(true);
    expect((capturedWindowOpts as unknown as Record<string, unknown>).navigationRules).toBe(
      JSON.stringify(rules),
    );
    expect((capturedWindowOpts as unknown as Record<string, unknown>).allowedProtocols).toEqual({
      views: false,
      appData: false,
    });

    expect(runtime.openExternal("https://docs.vanr.dev")).toBe(true);
    expect(runtime.openExternal("file:///etc/passwd")).toBe(false);
    expect(openedUrls).toEqual(["https://docs.vanr.dev"]);

    const tray = runtime.createTray({ title: "Vanr" });
    const actions: string[] = [];
    tray.onAction((id) => actions.push(id));
    tray.setMenu([{ type: "normal", id: "window.open", label: "Open Vanr" }]);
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

    const trusted = runBridgeScriptInSandbox(preload, "https://app.vanr.dev");
    expect(trusted.attrs.get("data-vanr-desktop")).toBe("1");
    expect(trusted.attrs.get("data-vanr-platform")).toBe("macos");
    const bridge = trusted.mockWindow.__VANR_DESKTOP__ as {
      isDesktop: boolean;
      onQuickOpen: (fn: () => void) => () => void;
    };
    expect(bridge.isDesktop).toBe(true);
    expect(Object.isFrozen(bridge)).toBe(true);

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

  test("first-run setup & explicit pairing flow: clean profile opens setup view, saves server, and pairs real runner via RPC + tray", async () => {
    const devCode = ["setup", "dev", "code", "1"].join("_");
    const issuedTok = ["vanr", "setup", "tok", "1"].join("_");
    let pairingHits = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings") {
          pairingHits++;
          return Response.json({
            deviceCode: devCode,
            userCode: "JKL456",
            verificationUrl: `${url.origin}/pair?code=JKL456`,
            expiresIn: 30,
            interval: 0.05,
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings/token") {
          return Response.json({
            token: issuedTok,
            runnerId: "runner_setup_1",
            name: "First Run Runner",
            workspace: { id: "ws_first", name: "First Workspace" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runners/session") {
          return Response.json({ error: { code: "runner.revoked" } }, { status: 401 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);

    const serverUrl = `http://127.0.0.1:${server.port}`;
    const configDir = join(root, "clean-first-run");
    const runtime = createHeadlessDesktopRuntime();

    const app = new DesktopApp({
      runtime,
      configDir,
      gracefulStopTimeoutMs: 500,
    });
    apps.push(app);

    await app.start();

    // Clean profile opens bundled views://setup/index.html (NOT about:blank) and stays unpaired (D5-5).
    expect(runtime.windows).toHaveLength(1);
    const setupWin = runtime.windows[0];
    if (!setupWin) throw new Error("Expected setup window");
    expect(setupWin.getUrl()).toBe(SETUP_VIEW_URL);
    expect(setupWin.sandbox).toBe(false);
    expect(setupWin.navigationRules).toEqual([...SETUP_VIEW_NAVIGATION_RULES]);
    expect(app.supervisor.status().state).toBe("unpaired");
    expect(pairingHits).toBe(0);

    // User saves server URL through setup RPC -> persists config and opens sandboxed workspace window.
    const saved = await setupWin.invokeRpcRequest<SetupActionResult>("saveConnection", {
      serverUrl,
      workspaceId: null,
    });
    expect(saved.ok).toBe(true);
    expect(readDesktopConfig(configDir)?.serverUrl).toBe(serverUrl);
    expect(runtime.windows).toHaveLength(2);

    const mainWin = runtime.windows[1];
    if (!mainWin) throw new Error("Expected workspace window");
    expect(mainWin.sandbox).toBe(true);
    expect(mainWin.allowedProtocols).toEqual({ views: false, appData: false });
    expect(mainWin.navigationRules).toEqual(buildWebviewNavigationRules({ serverUrl }));

    // User explicitly triggers pairing via setup RPC (using real apps/runner/src/main.ts CLI!).
    // startPairing MUST return immediately (<200ms) so Electrobun's 1s RPC deadline is never hit.
    const t0 = Date.now();
    const pairStarted = await setupWin.invokeRpcRequest<SetupActionResult>("startPairing", {
      name: "First Run Runner",
      exec: false,
    });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(pairStarted.ok).toBe(true);
    expect(pairStarted.started).toBe(true);
    expect(pairStarted.state.pairingInProgress).toBe(true);
    expect(pairStarted.state.pairingStatus).toBe("pairing");

    await waitFor(() => app.getSetupState().pairingStatus === "paired", 6_000);
    expect(app.getSetupState().pairingInProgress).toBe(false);
    expect(pairingHits).toBe(1);
    expect(app.currentConfig.workspaceId).toBe("ws_first");
    // Approval link opened inside the signed-in workspace window during pairing, then moved to the paired workspace.
    expect(mainWin.loadedUrls.some((url) => url.includes("/pair?code=JKL456"))).toBe(true);
    expect(mainWin.getUrl()).toBe(`${serverUrl}/workspace/ws_first`);
    expect(
      setupWin.sentRpcMessages.some((m) => {
        const payload = m.payload as { pairingPrompt?: { userCode?: string; verificationUrl?: string } };
        return (
          m.name === "stateChanged" &&
          payload?.pairingPrompt?.userCode === "JKL·456" &&
          payload?.pairingPrompt?.verificationUrl === `${serverUrl}/pair?code=JKL456`
        );
      }),
    ).toBe(true);
    expect(
      setupWin.sentRpcMessages.some((m) => {
        const payload = m.payload as { pairingStatus?: string; pairingInProgress?: boolean };
        return (
          m.name === "stateChanged" &&
          payload?.pairingStatus === "paired" &&
          payload?.pairingInProgress === false
        );
      }),
    ).toBe(true);

    const runnerCfg = JSON.parse(readFileSync(join(configDir, "runner", "config.json"), "utf8")) as {
      autoUpdate: boolean;
      runnerId: string;
    };
    expect(runnerCfg.runnerId).toBe("runner_setup_1");
    expect(runnerCfg.autoUpdate).toBe(false);

    // Tray "Pair Embedded Runner..." action also triggers real explicit pairing (not a no-op).
    runtime.trays[0]?.simulateAction("runner.pair");
    await waitFor(() => pairingHits >= 2, 4_000);
    expect(pairingHits).toBe(2);
  });

  test("authenticated AtWork via Session cookies + tray Pause/Resume + synchronous before-quit veto awaiting delayed runner reap", async () => {
    const sessToken = ["desktop", "sess", "tok", "99"].join("_");
    const expectedCookie = `vanr.session_token=${sessToken}`;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (req.headers.get("cookie") !== expectedCookie) {
          return new Response("unauthorized", { status: 401 });
        }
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
        paused: false,
      }),
      { mode: 0o600 },
    );

    // Delayed-exit runner child (takes ~120ms to exit on SIGTERM) to prove synchronous before-quit veto!
    const runnerStub = join(root, "delayed-runner-stub.ts");
    writeFileSync(
      runnerStub,
      `
console.log("embedded-runner-online");
process.on("SIGTERM", () => {
  setTimeout(() => process.exit(0), 120);
});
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
    // Provide signed-in session cookie in memory (never written to desktop.json).
    runtime.sessionCookies = [{ name: "vanr.session_token", value: sessToken, domain: "127.0.0.1" }];

    const app = new DesktopApp({
      runtime,
      configDir,
      runnerEntry: runnerStub,
      gracefulStopTimeoutMs: 1_000,
      realtimeWebSocket: false,
    });
    apps.push(app);

    await app.start();

    expect(runtime.windows).toHaveLength(1);
    const win = runtime.windows[0];
    if (!win) throw new Error("Expected main window");
    expect(win.sandbox).toBe(true);
    expect(win.getUrl()).toBe(`${serverUrl}/workspace/ws_main`);

    // External new-window-open opens https: in OS browser and ignores file:/javascript:.
    win.simulateNewWindow("https://docs.vanr.dev");
    win.simulateNewWindow("file:///etc/passwd");
    expect(runtime.openedExternalUrls).toEqual(["https://docs.vanr.dev"]);

    const runnerPid = app.supervisor.status().pid as number;
    expect(runnerPid).toBeGreaterThan(0);
    await waitFor(() => app.supervisor.logs().some((l) => l.message.includes("embedded-runner-online")));

    // Authenticated AtWork succeeded via in-memory Session cookie without persisting cookie to disk.
    await waitFor(() => app.activeTrayController?.getSnapshot().status === "ok");
    expect(runtime.trays[0]?.title).toBe("Vanr (1)");
    expect(readFileSync(join(configDir, "desktop.json"), "utf8")).not.toContain(sessToken);

    // Tray Pause & Resume actions toggle runner paused state.
    runtime.trays[0]?.simulateAction("runner.pause");
    await waitFor(() => app.supervisor.status().paused === true);
    expect(runtime.trays[0]?.tooltip).toContain("Runner: running (paused)");

    runtime.trays[0]?.simulateAction("runner.resume");
    await waitFor(() => app.supervisor.status().paused === false);

    // Triggering quit MUST synchronously veto until delayed runner PID is fully reaped!
    const firstQuitResult = runtime.quit();
    expect(firstQuitResult).toBe(false);
    expect(runtime.quitCalled).toBe(false);
    expect(runtime.quitVetoCount).toBe(1);
    expect(isPidAlive(runnerPid)).toBe(true);

    // A second quit while teardown is mid-flight is ALSO vetoed.
    expect(runtime.quit()).toBe(false);
    expect(runtime.quitCalled).toBe(false);
    expect(runtime.quitVetoCount).toBe(2);

    // Once delayed runner finishes exiting and is reaped, shutdown re-issues quit() and succeeds!
    await waitFor(() => runtime.quitCalled, 3_000);
    expect(isPidAlive(runnerPid)).toBe(false);
    expect(runtime.registeredShortcuts.size).toBe(0);
    expect(runtime.trays[0]?.destroyed).toBe(true);
    expect(win.closed).toBe(true);
  });

  test("D5-5: bootstrapDesktopApp with unpaired runner opens setup view, stays unpaired, and cleans up signals on shutdown", async () => {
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
    expect(runtime.windows[0]?.getUrl()).toBe(SETUP_VIEW_URL);

    await shutdown();
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    expect(runtime.registeredShortcuts.size).toBe(0);
  });

  test("non-blocking startPairing RPC resolves immediately during a 3s+ approval delay and later pushes paired state", async () => {
    const devCode = ["dev", "slow", "code", "1"].join("_");
    const issuedTok = ["vanr", "slow", "tok", "1"].join("_");
    let tokenPolls = 0;
    const approveAt = Date.now() + 1_300;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings") {
          return Response.json({
            deviceCode: devCode,
            userCode: "DLY321",
            verificationUrl: `${url.origin}/pair?code=DLY321`,
            expiresIn: 60,
            interval: 1.5,
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runner-pairings/token") {
          tokenPolls++;
          if (Date.now() < approveAt) {
            return Response.json({ error: { code: "authorization_pending" } }, { status: 400 });
          }
          return Response.json({
            token: issuedTok,
            runnerId: "runner_delayed_1",
            name: "Delayed Approval Runner",
            workspace: { id: "ws_delayed", name: "Delayed Workspace" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/v1/runners/session") {
          return Response.json({ error: { code: "runner.revoked" } }, { status: 401 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(server);

    const serverUrl = `http://127.0.0.1:${server.port}`;
    const configDir = join(root, "delayed-pair-cfg");
    const runtime = createHeadlessDesktopRuntime();
    const app = new DesktopApp({
      runtime,
      configDir,
      gracefulStopTimeoutMs: 500,
    });
    apps.push(app);
    await app.start();

    const setupWin = runtime.windows[0];
    if (!setupWin) throw new Error("Expected setup window");

    // Start pairing via RPC: MUST return well under 200ms (never hitting Electrobun's 1s RPC deadline).
    const t0 = Date.now();
    const started = await setupWin.invokeRpcRequest<SetupActionResult>("startPairing", {
      serverUrl,
      name: "Delayed Approval Runner",
      exec: false,
    });
    const rpcDurationMs = Date.now() - t0;
    expect(rpcDurationMs).toBeLessThan(200);
    expect(started.ok).toBe(true);
    expect(started.started).toBe(true);
    expect(started.state.pairingInProgress).toBe(true);
    expect(started.state.pairingStatus).toBe("pairing");

    // Prompt arrives while approval is still pending (>1s later).
    await waitFor(() => app.getSetupState().pairingPrompt?.userCode === "DLY·321", 4_000);
    expect(app.getSetupState().pairingInProgress).toBe(true);
    expect(app.getSetupState().pairingError).toBeNull();

    // After the delayed approval succeeds, setup state transitions cleanly to paired.
    await waitFor(() => app.getSetupState().pairingStatus === "paired", 6_000);
    expect(tokenPolls).toBeGreaterThanOrEqual(1);
    expect(app.getSetupState().pairingInProgress).toBe(false);
    expect(app.getSetupState().pairingError).toBeNull();
    expect(app.getSetupState().runner.paired).toBe(true);
    expect(app.getSetupState().runner.runnerId).toBe("runner_delayed_1");
  });

  test("before-quit during an active pending pairing immediately cancels and reaps a SIGTERM-ignoring pairing tree under DEFAULT app options (<1s)", async () => {
    const pidsFile = join(root, "quit-during-pair-tree.json");
    const grandScript = join(root, "pair-grandchild.ts");
    const pendingPairStub = join(root, "pending-pair-stub.ts");
    writeFileSync(grandScript, `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    writeFileSync(
      pendingPairStub,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const detachedChild = spawn(process.execPath, [${JSON.stringify(grandScript)}], {
  stdio: "ignore",
  detached: true,
});
detachedChild.unref();
writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({
  pairPid: process.pid,
  detachedChildPid: detachedChild.pid,
}));
console.log("Code: QUT·111");
console.log("Open http://127.0.0.1:4123/pair?code=QUT111");
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
    );

    const configDir = join(root, "quit-pair-cfg");
    const runtime = createHeadlessDesktopRuntime();
    // Deliberately use DEFAULT DesktopApp/RunnerSupervisor options (no gracefulStopTimeoutMs or pairCancelGraceMs override!).
    const app = new DesktopApp({
      runtime,
      configDir,
      runnerEntry: pendingPairStub,
    });
    apps.push(app);
    await app.start();

    const setupWin = runtime.windows[0];
    if (!setupWin) throw new Error("Expected setup window");

    const started = await setupWin.invokeRpcRequest<SetupActionResult>("startPairing", {
      serverUrl: "http://127.0.0.1:4123",
    });
    expect(started.ok).toBe(true);
    expect(started.started).toBe(true);

    await waitFor(
      () => app.getSetupState().pairingPrompt?.userCode === "QUT·111" && Bun.file(pidsFile).size > 0,
      4_000,
    );
    const { pairPid, detachedChildPid } = JSON.parse(readFileSync(pidsFile, "utf8")) as {
      pairPid: number;
      detachedChildPid: number;
    };
    const subreaperPid = app.supervisor.status().pid as number;
    expect(isPidAlive(pairPid)).toBe(true);
    expect(isPidAlive(detachedChildPid)).toBe(true);

    const t0 = Date.now();
    // Synchronous before-quit veto initiates async shutdown which MUST cancel & reap the pairing tree in <1s under defaults.
    expect(runtime.quit()).toBe(false);
    expect(runtime.quitCalled).toBe(false);

    await waitFor(() => runtime.quitCalled, 2_000);
    const quitDurationMs = Date.now() - t0;
    expect(quitDurationMs).toBeLessThan(1_000);
    expect(isPidAlive(pairPid)).toBe(false);
    expect(isPidAlive(detachedChildPid)).toBe(false);
    expect(isPidAlive(subreaperPid)).toBe(false);
  });
});

describe("tray deep links into the workspace's decisions and sectors", () => {
  const server = "https://vanr.example.com";
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  const config = (patch: Partial<DesktopConfig> = {}): DesktopConfig => ({
    ...parseDesktopConfig({ serverUrl: server, workspaceId: "ws_main" }),
    ...patch,
  });

  test("builds workspace-qualified URLs, never bare /decisions or /sectors", () => {
    expect(resolveWorkspaceDecisionsUrl(config())).toBe(`${server}/workspace/ws_main/decisions`);
    expect(resolveWorkspaceSectorsUrl(config())).toBe(`${server}/workspace/ws_main/sectors`);
    expect(resolveWorkspaceSectorUrl(config(), "sec_1")).toBe(`${server}/workspace/ws_main/sectors/sec_1`);
  });

  test("encodes the workspace id inside its path segment and rejects bad sector ids", () => {
    const odd = config({ workspaceId: "ws/../admin?x=1#y" });
    expect(resolveWorkspaceDecisionsUrl(odd)).toBe(
      `${server}/workspace/ws%2F..%2Fadmin%3Fx%3D1%23y/decisions`,
    );
    for (const bad of ["../admin", "s 1", "s1?x", "", "a".repeat(129)]) {
      expect(resolveWorkspaceSectorUrl(config(), bad)).toBe(`${server}/workspace/ws_main/sectors`);
    }
  });

  test("falls back to the workspace window without a workspace, and to setup without a server", () => {
    expect(resolveWorkspaceDecisionsUrl(config({ workspaceId: null }))).toBe(server);
    expect(resolveWorkspaceSectorUrl(config({ workspaceId: null }), "sec_1")).toBe(server);
    expect(resolveWorkspaceSectorsUrl(config({ serverUrl: null, workspaceId: null }))).toBe(SETUP_VIEW_URL);
    expect(resolveWorkspaceDecisionsUrl(config({ serverUrl: null }))).toBe(SETUP_VIEW_URL);
  });

  const operationsClient: AtWorkClient = {
    async fetchAtWork() {
      return {
        agents: [],
        runs: [],
        operations: {
          decisions: { count: 2, atLeast: false },
          sectors: [{ id: "sec_fin", name: "Finance", status: "paused", runningProcessRuns: 0 }],
          runningProcessRuns: 0,
          processRunsTruncated: false,
        },
      };
    },
  };

  const startApp = async (cfg: DesktopConfig) => {
    const runtime = createHeadlessDesktopRuntime();
    const configDir = mkdtempSync(join(tmpdir(), "vanr-desktop-links-"));
    dirs.push(configDir);
    const app = new DesktopApp({
      runtime,
      configDir,
      initialConfig: cfg,
      persistConfig: false,
      atWorkClient: operationsClient,
      realtimeWebSocket: false,
    });
    await app.start();
    return { runtime, app };
  };

  test("tray Decisions, Sectors and sector items open the main window on the workspace pages", async () => {
    const { runtime, app } = await startApp(config());
    try {
      const tray = runtime.trays[0];
      const win = runtime.windows[0];
      if (!tray || !win) throw new Error("Expected tray and main window");
      await waitFor(() => tray.menu.some((item) => item.type !== "divider" && item.id === "sector:sec_fin"));
      expect(tray.title).toBe("Vanr · 2 to decide");

      win.hide();
      tray.simulateAction("decisions.open");
      expect(win.getUrl()).toBe(`${server}/workspace/ws_main/decisions`);
      expect(win.visible && win.focused).toBe(true);
      const loadsAfterFirstDecisions = win.loadedUrls.length;
      // Clicking Decisions again still navigates even if the native adapter's last reported URL stayed on Decisions
      // across in-app SPA history changes.
      tray.simulateAction("decisions.open");
      expect(win.loadedUrls).toHaveLength(loadsAfterFirstDecisions + 1);
      expect(win.loadedUrls.at(-1)).toBe(`${server}/workspace/ws_main/decisions`);

      tray.simulateAction("sector:sec_fin");
      expect(win.getUrl()).toBe(`${server}/workspace/ws_main/sectors/sec_fin`);

      tray.simulateAction("sectors.open");
      expect(win.getUrl()).toBe(`${server}/workspace/ws_main/sectors`);

      // A crafted sector id never leaves the sectors hub.
      tray.simulateAction("sector:../../evil");
      expect(win.getUrl()).toBe(`${server}/workspace/ws_main/sectors`);

      // Window-only actions still just bring the window forward.
      const loads = win.loadedUrls.length;
      tray.simulateAction("window.open");
      tray.simulateAction("agent:a1");
      expect(win.loadedUrls).toHaveLength(loads);
      expect(runtime.windows).toHaveLength(1);
    } finally {
      await app.shutdown();
    }
  });

  test("a closed main window reopens straight on the deep link; off-origin URLs are refused", async () => {
    const { runtime, app } = await startApp(config());
    try {
      const first = runtime.windows[0];
      if (!first) throw new Error("Expected main window");
      // Drop the main window without quitting: the setup window keeps the app alive.
      app.openSetupWindow();
      first.simulateClose();
      expect(app.activeWindow).toBeNull();

      runtime.trays[0]?.simulateAction("decisions.open");
      const reopened = app.activeWindow;
      expect(reopened).not.toBeNull();
      expect(reopened?.getUrl()).toBe(`${server}/workspace/ws_main/decisions`);
      // Created on the deep link, not on the workspace home and then reloaded.
      expect(runtime.windows.at(-1)?.loadedUrls).toEqual([`${server}/workspace/ws_main/decisions`]);

      expect(app.navigateMainWindow("https://evil.example/workspace/ws_main/decisions")).toBe(reopened);
      expect(app.navigateMainWindow(`${server.replace("https", "http")}/workspace/ws_main`)).toBe(reopened);
      expect(reopened?.getUrl()).toBe(`${server}/workspace/ws_main/decisions`);
      expect(app.logs().some((entry) => entry.message.includes("Blocked tray navigation"))).toBe(true);
    } finally {
      await app.shutdown();
    }
  });

  test("without a server the Decisions item opens setup", async () => {
    const { runtime, app } = await startApp(config({ serverUrl: null, workspaceId: null }));
    try {
      runtime.trays[0]?.simulateAction("decisions.open");
      expect(runtime.windows).toHaveLength(1);
      expect(runtime.windows[0]?.getUrl()).toBe(SETUP_VIEW_URL);
      expect(app.activeWindow).toBeNull();
    } finally {
      await app.shutdown();
    }
  });
});

describe("tray icon resolution, window bounds persistence, single-instance lock, autostart & deep links", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  test("resolves packaged app/assets/tray.png before dev assets/tray.png fallback and handles missing icon", async () => {
    const resourcesDir = mkdtempSync(join(tmpdir(), "vanr-res-"));
    dirs.push(resourcesDir);
    expect(resolveTrayIconPath(null)).toBeUndefined();
    expect(resolveTrayIconPath(resourcesDir)).toBeUndefined();

    // Dev layout fallback (`Resources/assets/tray.png`).
    const devAssetsDir = join(resourcesDir, "assets");
    mkdirSync(devAssetsDir, { recursive: true });
    const devTrayIcon = join(devAssetsDir, "tray.png");
    writeFileSync(devTrayIcon, "dev-png");
    expect(resolveTrayIconPath(resourcesDir)).toBe(devTrayIcon);

    // Packaged Electrobun layout (`Resources/app/assets/tray.png`) takes precedence.
    const packagedAssetsDir = join(resourcesDir, "app", "assets");
    mkdirSync(packagedAssetsDir, { recursive: true });
    const packagedTrayIcon = join(packagedAssetsDir, "tray.png");
    writeFileSync(packagedTrayIcon, "packaged-png");
    expect(resolveTrayIconPath(resourcesDir)).toBe(packagedTrayIcon);

    const configDir = mkdtempSync(join(tmpdir(), "vanr-tray-cfg-"));
    dirs.push(configDir);
    const runtime = createHeadlessDesktopRuntime();
    runtime.resourcesDir = resourcesDir;
    const app = new DesktopApp({
      runtime,
      configDir,
      persistConfig: false,
      initialConfig: parseDesktopConfig({ serverUrl: null }),
    });
    await app.start();
    try {
      expect(runtime.trays[0]?.image).toBe(packagedTrayIcon);
    } finally {
      await app.shutdown();
    }
  });

  test("persists validated windowBounds with debounce and flushes latest bounds on close/shutdown", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "vanr-bounds-cfg-"));
    dirs.push(configDir);
    writeDesktopConfig(configDir, {
      serverUrl: "https://vanr.example.com",
      workspaceId: "ws_main",
      autoStartRunner: false,
      windowBounds: { width: 1200, height: 800 },
    });

    const runtime = createHeadlessDesktopRuntime();
    const app = new DesktopApp({
      runtime,
      configDir,
      boundsSaveDebounceMs: 30,
      atWorkClient: null,
      realtimeWebSocket: false,
    });
    await app.start();
    const win = runtime.windows[0];
    if (!win) throw new Error("Expected main window");

    win.simulateBoundsChange({ x: 80, y: 60, width: 1440, height: 920 });
    // Before debounce elapses, disk still has old bounds.
    expect(readDesktopConfig(configDir)?.windowBounds).toEqual({ width: 1200, height: 800 });

    await waitFor(() => readDesktopConfig(configDir)?.windowBounds.width === 1440, 1_000);
    expect(readDesktopConfig(configDir)?.windowBounds).toEqual({
      x: 80,
      y: 60,
      width: 1440,
      height: 920,
    });

    // Invalid minimized bounds are ignored instead of corrupting desktop.json.
    win.simulateBoundsChange({ x: 0, y: 0, width: 0, height: 0 });
    // Closing main window while setup keeps app alive flushes latest bounds immediately.
    app.openSetupWindow();
    win.bounds = { x: 100, y: 70, width: 1500, height: 950 };
    win.simulateClose();
    expect(readDesktopConfig(configDir)?.windowBounds).toEqual({
      x: 100,
      y: 70,
      width: 1500,
      height: 950,
    });
    await app.shutdown();
  });

  test("refuses a second DesktopApp instance sharing the same configDir while first is alive", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "vanr-single-cfg-"));
    dirs.push(configDir);
    const first = new DesktopApp({
      runtime: createHeadlessDesktopRuntime(),
      configDir,
      atWorkClient: null,
      realtimeWebSocket: false,
    });
    await first.start();

    const second = new DesktopApp({
      runtime: createHeadlessDesktopRuntime(),
      configDir,
      atWorkClient: null,
      realtimeWebSocket: false,
    });
    try {
      await expect(second.start()).rejects.toThrow(SingleInstanceLockError);
    } finally {
      await second.shutdown();
      await first.shutdown();
    }

    // After first releases the lock, a new instance starts cleanly.
    const third = new DesktopApp({
      runtime: createHeadlessDesktopRuntime(),
      configDir,
      atWorkClient: null,
      realtimeWebSocket: false,
    });
    await third.start();
    await third.shutdown();
  });

  test("handles vanr:// deep links safely, blocks malicious links, and syncs launchAtLogin via callback", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "vanr-dl-cfg-"));
    dirs.push(configDir);
    const autostartCalls: boolean[] = [];
    const runtime = createHeadlessDesktopRuntime();
    const app = new DesktopApp({
      runtime,
      configDir,
      initialConfig: parseDesktopConfig({
        serverUrl: "https://vanr.example.com",
        workspaceId: "ws_main",
        autoStartRunner: false,
      }),
      atWorkClient: null,
      realtimeWebSocket: false,
      syncAutostart(enabled) {
        autostartCalls.push(enabled);
        return { ok: true, platform: "linux", targetPath: "/tmp/vanr.desktop", method: "desktop-file" };
      },
    });
    await app.start();
    try {
      const mainWin = runtime.windows[0];
      if (!mainWin) throw new Error("Expected main window");
      mainWin.hide();

      runtime.simulateOpenUrl("vanr://open/decisions");
      expect(mainWin.getUrl()).toBe("https://vanr.example.com/workspace/ws_main/decisions");
      expect(mainWin.visible && mainWin.focused).toBe(true);

      // Invalid / malicious deep links are blocked without changing URL.
      expect(app.handleDeepLink("javascript:alert(1)")).toBe(false);
      expect(app.handleDeepLink("vanr://open/decisions?redirect=https://evil.com")).toBe(false);
      expect(mainWin.getUrl()).toBe("https://vanr.example.com/workspace/ws_main/decisions");

      // Pairing deep link only reveals Setup (never auto-pairs or overwrites serverUrl — D5-5).
      expect(app.handleDeepLink("vanr://pair?code=ABC123&server=https%3A%2F%2Fattacker.example")).toBe(true);
      expect(app.activeSetupWindow).not.toBeNull();
      expect(app.currentConfig.serverUrl).toBe("https://vanr.example.com");
      expect(app.supervisor.status().state).toBe("unpaired");

      app.updatePreferences({ launchAtLogin: true });
      app.updatePreferences({ launchAtLogin: false });
      expect(autostartCalls).toEqual([false, true, false]);
    } finally {
      await app.shutdown();
    }
  });

  test("reconciles launchAtLogin on startup and refuses persistence when syncAutostart fails or throws", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "vanr-autostart-fail-"));
    dirs.push(configDir);
    writeDesktopConfig(configDir, {
      serverUrl: "https://vanr.example.com",
      workspaceId: "ws_main",
      autoStartRunner: false,
      launchAtLogin: false,
    });

    let mode: "ok" | "fail" | "throw" = "ok";
    const calls: boolean[] = [];
    const app = new DesktopApp({
      runtime: createHeadlessDesktopRuntime(),
      configDir,
      atWorkClient: null,
      realtimeWebSocket: false,
      syncAutostart(enabled) {
        calls.push(enabled);
        if (mode === "fail") {
          return {
            ok: false,
            platform: "linux",
            targetPath: "/tmp/vanr.desktop",
            method: "desktop-file",
            error: "permission denied",
          };
        }
        if (mode === "throw") {
          throw new Error("autostart boom");
        }
        return { ok: true, platform: "linux", targetPath: "/tmp/vanr.desktop", method: "desktop-file" };
      },
    });
    await app.start();
    try {
      // Startup reconciliation ran with the loaded config value (false).
      expect(calls).toEqual([false]);

      // Failure result: throws and leaves both memory and disk at false.
      mode = "fail";
      expect(() => app.updatePreferences({ launchAtLogin: true })).toThrow(/permission denied/);
      expect(app.currentConfig.launchAtLogin).toBe(false);
      expect(readDesktopConfig(configDir)?.launchAtLogin).toBe(false);

      // Thrown exception: throws and leaves both memory and disk at false.
      mode = "throw";
      expect(() => app.updatePreferences({ launchAtLogin: true })).toThrow(/autostart boom/);
      expect(app.currentConfig.launchAtLogin).toBe(false);
      expect(readDesktopConfig(configDir)?.launchAtLogin).toBe(false);

      // Recovery works once syncAutostart succeeds.
      mode = "ok";
      expect(app.updatePreferences({ launchAtLogin: true }).launchAtLogin).toBe(true);
      expect(readDesktopConfig(configDir)?.launchAtLogin).toBe(true);
    } finally {
      await app.shutdown();
    }

    // Startup reconciliation logs (without crashing) if syncAutostart fails for saved true config.
    const app2 = new DesktopApp({
      runtime: createHeadlessDesktopRuntime(),
      configDir,
      atWorkClient: null,
      realtimeWebSocket: false,
      syncAutostart(enabled) {
        calls.push(enabled);
        return {
          ok: false,
          platform: "linux",
          targetPath: "/tmp/vanr.desktop",
          method: "desktop-file",
          error: "read-only fs",
        };
      },
    });
    await app2.start();
    try {
      expect(calls.at(-1)).toBe(true);
      expect(app2.logs().some((entry) => entry.message.includes("read-only fs"))).toBe(true);
    } finally {
      await app2.shutdown();
    }
  });
});
