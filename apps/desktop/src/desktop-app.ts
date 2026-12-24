// Desktop shell controller wiring the single native Vanr BrowserWindow (sandboxed with strict
// navigation rules), bundled first-run setup & explicit pairing view (`views://setup/index.html`),
// live AtWork system tray with WebSocket realtime & Pause/Resume controls, global quick-open
// hotkey, native notifications, embedded vanr-runner supervisor, and synchronous `before-quit`
// veto ensuring runner cleanup completes before exiting.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PRODUCT } from "@vanr/product";
import {
  type AtWorkClient,
  type AtWorkFetchLike,
  type AtWorkSnapshot,
  type AtWorkTransition,
  AtWorkTrayController,
  formatCookieHeader,
  HttpAtWorkClient,
  type RealtimeSocketFactory,
} from "./at-work-tray.ts";
import {
  type DesktopConfig,
  type DesktopConfigInput,
  embeddedRunnerHome,
  isSameTrustedOrigin,
  loadDesktopConfig,
  parseDesktopConfig,
  parseWindowBounds,
  resolveDesktopConfigDir,
  validateServerUrl,
  type WindowBounds,
  writeDesktopConfig,
} from "./config.ts";
import type { DesktopRuntime, DesktopTray, DesktopWindow, TitleBarStyle } from "./electrobun-adapter.ts";
import { QuickOpenHotkeyManager } from "./hotkeys.ts";
import { type LogEntry, LogRingBuffer } from "./log-buffer.ts";
import { NotificationBridge, type NotificationRequest, type NotificationResult } from "./notifications.ts";
import {
  type AutostartSyncResult,
  acquireSingleInstanceLock,
  type ParsedDeepLink,
  parseDeepLinkUrl,
  SingleInstanceLockError,
  type SingleInstanceLockHandle,
} from "./os-lifecycle.ts";
import {
  type PairPromptInfo,
  type PairRequest,
  type PairResult,
  RunnerPairError,
  type RunnerStatus,
  RunnerSupervisor,
} from "./runner-supervisor.ts";
import {
  buildSetupViewState,
  createSetupRpcHandlers,
  type SaveConnectionParams,
  type SetupActionResult,
  type SetupHostController,
  type SetupPairingStatus,
  type SetupViewState,
  type StartPairingParams,
} from "./setup-rpc.ts";
import {
  buildDesktopPreloadScript,
  buildQuickOpenDispatchScript,
  buildWebviewNavigationRules,
  isAllowedExternalUrl,
  isTrustedBridgeUrl,
  SETUP_VIEW_NAVIGATION_RULES,
  SETUP_VIEW_URL,
} from "./shell-bridge.ts";

export interface DesktopAppOptions {
  readonly runtime: DesktopRuntime;
  readonly configDir?: string;
  readonly initialConfig?: DesktopConfig;
  readonly persistConfig?: boolean;
  readonly appVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly titleBarStyle?: TitleBarStyle;
  readonly hideOnClose?: boolean;
  readonly runnerEntry?: string;
  readonly runnerExecPath?: string;
  readonly runnerExtraEnv?: Record<string, string>;
  readonly gracefulStopTimeoutMs?: number;
  readonly pairCancelGraceMs?: number;
  readonly atWorkClient?: AtWorkClient | null;
  readonly getAuthHeaders?: () => Record<string, string>;
  readonly fetch?: AtWorkFetchLike;
  readonly createWebSocket?: RealtimeSocketFactory;
  readonly realtimeWebSocket?: boolean;
  readonly ssePath?: string;
  readonly onPairRequested?: () => void;
  readonly onAtWorkTransition?: (transition: AtWorkTransition) => void;
  /** Debounce delay for persisting resized/moved window bounds (default 300ms). */
  readonly boundsSaveDebounceMs?: number;
  /** Enforce single-instance PID lock in `configDir` (defaults to `persistConfig`). */
  readonly singleInstance?: boolean;
  /** Optional OS autostart sync callback invoked when `launchAtLogin` changes. */
  readonly syncAutostart?: (enabled: boolean) => AutostartSyncResult;
}

export interface DesktopAppSnapshot {
  readonly started: boolean;
  readonly shuttingDown: boolean;
  readonly config: DesktopConfig;
  readonly windowUrl: string | null;
  readonly setupWindowOpen: boolean;
  readonly quickOpenHotkey: string | null;
  readonly runner: RunnerStatus;
  readonly atWork: AtWorkSnapshot | null;
  readonly pairingPrompt: PairPromptInfo | null;
}

/** Resolves the initial URL loaded inside the sandboxed Vanr workspace BrowserWindow. */
export function resolveWorkspaceWindowUrl(config: DesktopConfig): string {
  if (!config.serverUrl) return SETUP_VIEW_URL;
  if (config.workspaceId) {
    return `${config.serverUrl}/workspace/${encodeURIComponent(config.workspaceId)}`;
  }
  return config.serverUrl;
}

const sectorIdRe = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * A page inside the configured workspace (`/workspace/<id>/<section>`), on the configured server's origin.
 * Without a workspace it falls back to the workspace window URL (the setup view when no server is set).
 */
function resolveWorkspaceSectionUrl(config: DesktopConfig, section: string): string {
  if (!config.serverUrl || !config.workspaceId) return resolveWorkspaceWindowUrl(config);
  let server: string;
  try {
    server = validateServerUrl(config.serverUrl);
  } catch {
    return SETUP_VIEW_URL;
  }
  const url = `${server}/workspace/${encodeURIComponent(config.workspaceId)}/${section}`;
  return isSameTrustedOrigin(url, server) ? url : resolveWorkspaceWindowUrl(config);
}

/** The workspace's decision queue: `/workspace/<id>/decisions`. */
export function resolveWorkspaceDecisionsUrl(config: DesktopConfig): string {
  return resolveWorkspaceSectionUrl(config, "decisions");
}

/** The workspace's sectors hub: `/workspace/<id>/sectors`. */
export function resolveWorkspaceSectorsUrl(config: DesktopConfig): string {
  return resolveWorkspaceSectionUrl(config, "sectors");
}

/** One sector: `/workspace/<id>/sectors/<sectorId>`; an invalid sector id falls back to the sectors hub. */
export function resolveWorkspaceSectorUrl(config: DesktopConfig, sectorId: string): string {
  if (!sectorIdRe.test(sectorId)) return resolveWorkspaceSectorsUrl(config);
  return resolveWorkspaceSectionUrl(config, `sectors/${encodeURIComponent(sectorId)}`);
}

/** Resolves the bundled tray icon path (packaged `app/assets/tray.png`, or dev `assets/tray.png`). */
export function resolveTrayIconPath(resourcesDir?: string | null): string | undefined {
  if (!resourcesDir) return undefined;
  const packaged = join(resourcesDir, "app", "assets", "tray.png");
  if (existsSync(packaged)) return packaged;
  const fallback = join(resourcesDir, "assets", "tray.png");
  return existsSync(fallback) ? fallback : undefined;
}

function sameWindowBounds(a: WindowBounds, b: WindowBounds): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function resolveDeepLinkTargetUrl(
  config: DesktopConfig,
  link: Extract<ParsedDeepLink, { kind: "open" }>,
): string {
  const effectiveConfig: DesktopConfig = link.workspaceId
    ? { ...config, workspaceId: link.workspaceId }
    : config;
  if (link.route === "decisions") return resolveWorkspaceDecisionsUrl(effectiveConfig);
  if (link.route === "sectors") return resolveWorkspaceSectorsUrl(effectiveConfig);
  if (link.route === "sector" && link.sectorId) {
    return resolveWorkspaceSectorUrl(effectiveConfig, link.sectorId);
  }
  return resolveWorkspaceWindowUrl(effectiveConfig);
}

export class DesktopApp {
  readonly runtime: DesktopRuntime;
  readonly configDir: string;
  readonly runnerHome: string;
  readonly logBuffer: LogRingBuffer;
  readonly supervisor: RunnerSupervisor;
  readonly notifications: NotificationBridge;
  readonly hotkeys: QuickOpenHotkeyManager;

  private readonly persistConfig: boolean;
  private readonly appVersion: string;
  private readonly platform: NodeJS.Platform;
  private readonly titleBarStyle: TitleBarStyle;
  private readonly hideOnClose: boolean;
  private readonly explicitAtWorkClient?: AtWorkClient | null;
  private readonly getAuthHeaders?: () => Record<string, string>;
  private readonly fetchImpl?: AtWorkFetchLike;
  private readonly createWebSocket?: RealtimeSocketFactory;
  private readonly realtimeWebSocket: boolean;
  private readonly ssePath?: string;
  private readonly onPairRequested?: () => void;
  private readonly onAtWorkTransition?: (transition: AtWorkTransition) => void;
  private readonly boundsSaveDebounceMs: number;
  private readonly singleInstance: boolean;
  private readonly syncAutostartFn?: (enabled: boolean) => AutostartSyncResult;

  private config: DesktopConfig;
  private window: DesktopWindow | null = null;
  private setupWindow: DesktopWindow | null = null;
  private tray: DesktopTray | null = null;
  private trayController: AtWorkTrayController | null = null;
  private instanceLock: SingleInstanceLockHandle | null = null;
  private pendingBounds: WindowBounds | null = null;
  private boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private shuttingDown = false;
  private shutdownCompleted = false;
  private startPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private pairingPrompt: PairPromptInfo | null = null;
  private pairingInProgress = false;
  private pairingStatus: SetupPairingStatus = "idle";
  private pairingError: string | null = null;
  private activePairingTask: Promise<SetupActionResult> | null = null;
  private beforeQuitUnsub: (() => void) | null = null;
  private readonly cleanups: (() => void)[] = [];

  constructor(options: DesktopAppOptions) {
    this.runtime = options.runtime;
    this.configDir = options.configDir ?? resolveDesktopConfigDir();
    this.runnerHome = embeddedRunnerHome(this.configDir);
    this.persistConfig = options.persistConfig ?? true;
    this.appVersion = options.appVersion ?? "0.1.0";
    this.platform = options.platform ?? process.platform;
    this.titleBarStyle = options.titleBarStyle ?? (this.platform === "darwin" ? "hiddenInset" : "default");
    this.hideOnClose = options.hideOnClose ?? false;
    this.explicitAtWorkClient = options.atWorkClient;
    this.getAuthHeaders = options.getAuthHeaders;
    this.fetchImpl = options.fetch;
    this.createWebSocket = options.createWebSocket;
    this.realtimeWebSocket = options.realtimeWebSocket ?? true;
    this.ssePath = options.ssePath;
    this.onPairRequested = options.onPairRequested;
    this.onAtWorkTransition = options.onAtWorkTransition;
    this.boundsSaveDebounceMs = options.boundsSaveDebounceMs ?? 300;
    this.singleInstance = options.singleInstance ?? this.persistConfig;
    this.syncAutostartFn = options.syncAutostart;

    this.config = options.initialConfig ?? loadDesktopConfig(this.configDir);
    this.logBuffer = new LogRingBuffer();
    this.notifications = new NotificationBridge(this.runtime.notifications, {
      enabled: this.config.notificationsEnabled,
    });
    this.hotkeys = new QuickOpenHotkeyManager(this.runtime.shortcuts);
    this.supervisor = new RunnerSupervisor({
      runnerHome: this.runnerHome,
      runnerEntry: options.runnerEntry,
      resourcesDir: this.runtime.resourcesDir,
      execPath: options.runnerExecPath,
      extraEnv: options.runnerExtraEnv,
      logBuffer: this.logBuffer,
      autoUpdate: this.config.runnerAutoUpdate,
      gracefulStopTimeoutMs: options.gracefulStopTimeoutMs,
      pairCancelGraceMs: options.pairCancelGraceMs,
    });
  }

  get currentConfig(): DesktopConfig {
    return this.config;
  }

  get activeWindow(): DesktopWindow | null {
    return this.window;
  }

  get activeSetupWindow(): DesktopWindow | null {
    return this.setupWindow;
  }

  get activeTray(): DesktopTray | null {
    return this.tray;
  }

  get activeTrayController(): AtWorkTrayController | null {
    return this.trayController;
  }

  /** Boots the native window (workspace or first-run setup), tray, hotkey, and paired runner. */
  start(): Promise<void> {
    if (this.shutdownPromise) {
      throw new Error("DesktopApp has already shut down");
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  /** Focuses and reveals the main Vanr workspace window, or the setup view if unconfigured. */
  showWindow(): DesktopWindow | null {
    if (this.shuttingDown) return null;
    if (!this.config.serverUrl) {
      return this.openSetupWindow();
    }
    if (!this.window) {
      this.window = this.createMainWindow(this.config.serverUrl);
    }
    this.window.show();
    this.window.focus();
    return this.window;
  }

  /**
   * Shows the main window on a page of the configured server (a tray deep link). A URL off the server's
   * origin is refused and the window just comes forward; with no server configured the setup view opens.
   */
  navigateMainWindow(url: string): DesktopWindow | null {
    if (this.shuttingDown) return null;
    const serverUrl = this.config.serverUrl;
    if (!serverUrl) return this.openSetupWindow();
    if (!isSameTrustedOrigin(url, serverUrl)) {
      this.logBuffer.push("system", "Blocked tray navigation outside the configured server origin");
      return this.showWindow();
    }
    if (this.window) {
      // Always load on a tray deep-link click: SPA pushState/replaceState navigations can move the page away
      // from the last URL reported to the native adapter, making a getUrl() equality skip land on the wrong screen.
      this.window.loadUrl(url);
    } else {
      this.window = this.createMainWindow(serverUrl, url);
    }
    this.window.show();
    this.window.focus();
    return this.window;
  }

  /** Opens or focuses the bundled local `views://setup/index.html` setup & explicit pairing window. */
  openSetupWindow(): DesktopWindow | null {
    if (this.shuttingDown) return null;
    if (!this.setupWindow) {
      this.setupWindow = this.createSetupWindow();
    }
    this.setupWindow.show();
    this.setupWindow.focus();
    this.pushSetupState();
    return this.setupWindow;
  }

  /**
   * Brings Vanr to the foreground and dispatches quick-open inside the workspace webview only when
   * the active page matches the configured trusted server origin.
   */
  async triggerQuickOpen(): Promise<boolean> {
    if (this.shuttingDown) return false;
    if (!this.config.serverUrl) {
      this.openSetupWindow();
      return false;
    }
    const win = this.showWindow();
    if (!win) return false;

    const currentUrl = win.getUrl();
    if (!isTrustedBridgeUrl(currentUrl, this.config.serverUrl)) {
      this.logBuffer.push("system", "Blocked quick-open dispatch on untrusted origin");
      return false;
    }

    const script = buildQuickOpenDispatchScript({
      serverUrl: this.config.serverUrl,
      platform: this.platform,
    });
    await win.executeJavaScript(script);
    return true;
  }

  /**
   * Validates and handles an incoming `vanr://` deep link. Open routes focus and navigate strictly
   * on the configured server origin; pairing links only reveal Setup (never auto-pair or overwrite
   * a configured server silently — D5-5).
   */
  handleDeepLink(rawUrl: string): boolean {
    if (this.shuttingDown) return false;
    const parsed = parseDeepLinkUrl(rawUrl);
    if (!parsed) {
      this.logBuffer.push("system", "Blocked invalid deep link");
      return false;
    }

    if (parsed.kind === "pair") {
      if (
        parsed.serverUrl &&
        this.config.serverUrl &&
        !isSameTrustedOrigin(parsed.serverUrl, this.config.serverUrl)
      ) {
        this.logBuffer.push("system", "Ignored deep-link pairing server mismatch");
      }
      this.openSetupWindow();
      return true;
    }

    if (!this.config.serverUrl) {
      this.openSetupWindow();
      return true;
    }
    const targetUrl = resolveDeepLinkTargetUrl(this.config, parsed);
    this.navigateMainWindow(targetUrl);
    return true;
  }

  /** Updates desktop preferences, applies live side effects (hotkey, nav rules, tray), and persists them. */
  updatePreferences(patch: Partial<DesktopConfigInput>): DesktopConfig {
    const candidate = parseDesktopConfig({ ...this.config, ...patch });
    const prevHotkey = this.config.quickOpenHotkey;
    const prevServer = this.config.serverUrl;
    const prevWorkspace = this.config.workspaceId;
    const prevPoll = this.config.trayPollIntervalMs;
    const prevLaunchAtLogin = this.config.launchAtLogin;

    if (candidate.launchAtLogin !== prevLaunchAtLogin && this.syncAutostartFn) {
      const syncRes = this.runSyncAutostart(candidate.launchAtLogin);
      if (!syncRes.ok) {
        const message = `Failed to sync autostart preference: ${syncRes.error}`;
        this.logBuffer.push("system", message);
        throw new Error(message);
      }
    }

    let next: DesktopConfig;
    try {
      next = this.persistConfig ? writeDesktopConfig(this.configDir, candidate) : candidate;
    } catch (err) {
      if (candidate.launchAtLogin !== prevLaunchAtLogin && this.syncAutostartFn) {
        const rollback = this.runSyncAutostart(prevLaunchAtLogin);
        if (!rollback.ok) {
          this.logBuffer.push("system", `Failed to roll back autostart preference: ${rollback.error}`);
        }
      }
      throw err;
    }

    this.config = next;

    this.notifications.setEnabled(next.notificationsEnabled);
    this.trayController?.setNotificationsEnabled(next.notificationsEnabled);

    if (this.started && next.quickOpenHotkey !== prevHotkey) {
      this.hotkeys.register(next.quickOpenHotkey, () => {
        void this.triggerQuickOpen();
      });
    }

    if (
      this.started &&
      (next.serverUrl !== prevServer ||
        next.workspaceId !== prevWorkspace ||
        next.trayPollIntervalMs !== prevPoll)
    ) {
      this.trayController?.reconfigure({
        client: this.createAtWorkClient(next),
        pollIntervalMs: next.trayPollIntervalMs,
      });

      if (next.serverUrl && (next.serverUrl !== prevServer || next.workspaceId !== prevWorkspace)) {
        const nextUrl = resolveWorkspaceWindowUrl(next);
        const nextRules = buildWebviewNavigationRules({ serverUrl: next.serverUrl });
        if (this.window) {
          this.window.setNavigationRules(nextRules);
          this.window.loadUrl(nextUrl);
        } else {
          this.window = this.createMainWindow(next.serverUrl);
        }
      }
    }

    this.pushSetupState();
    return next;
  }

  setNotificationsEnabled(enabled: boolean): DesktopConfig {
    return this.updatePreferences({ notificationsEnabled: enabled });
  }

  sendNotification(request: NotificationRequest): NotificationResult {
    return this.notifications.notify(request);
  }

  startRunner(): Promise<RunnerStatus> {
    return this.supervisor.start();
  }

  stopRunner(): Promise<RunnerStatus> {
    return this.supervisor.stop();
  }

  restartRunner(): Promise<RunnerStatus> {
    return this.supervisor.restart();
  }

  pauseRunner(): Promise<RunnerStatus> {
    return this.supervisor.pause();
  }

  resumeRunner(): Promise<RunnerStatus> {
    return this.supervisor.resume();
  }

  pairRunner(request: PairRequest): Promise<PairResult> {
    return this.supervisor.pair(request);
  }

  /**
   * Starts the explicit device-confirmation pairing flow asynchronously and returns immediately
   * with `{ ok: true, started: true, state }` so Setup RPC never hits Electrobun's 1-second
   * request deadline while the runner waits for human approval. Progress and final outcome are
   * pushed via `stateChanged` messages (and readable via `getSetupState()`).
   */
  beginInteractivePairing(params: StartPairingParams = {}): SetupActionResult {
    if (this.shuttingDown) {
      return {
        ok: false,
        started: false,
        error: "Desktop app is shutting down.",
        state: this.getSetupState(),
      };
    }

    if (this.pairingInProgress && this.activePairingTask) {
      return { ok: true, started: true, state: this.getSetupState() };
    }

    const rawServer = params.serverUrl?.trim() || this.config.serverUrl || "";
    if (!rawServer) {
      this.pairingStatus = "error";
      this.pairingError = "Configure a Vanr server URL before pairing the embedded runner.";
      this.pushSetupState();
      return { ok: false, started: false, error: this.pairingError, state: this.getSetupState() };
    }

    let validatedServer: string;
    try {
      validatedServer = validateServerUrl(rawServer);
    } catch (err) {
      this.pairingStatus = "error";
      this.pairingError = err instanceof Error ? err.message : "Invalid server URL";
      this.pushSetupState();
      return { ok: false, started: false, error: this.pairingError, state: this.getSetupState() };
    }

    if (!this.config.serverUrl) {
      this.updatePreferences({ serverUrl: validatedServer });
    }

    this.pairingInProgress = true;
    this.pairingStatus = "pairing";
    this.pairingError = null;
    this.pairingPrompt = null;
    this.pushSetupState();

    const task = this.runInteractivePairingTask(validatedServer, params);
    this.activePairingTask = task;
    void task.finally(() => {
      if (this.activePairingTask === task) {
        this.activePairingTask = null;
      }
    });

    return { ok: true, started: true, state: this.getSetupState() };
  }

  /**
   * Starts explicit device-confirmation pairing and awaits its completion.
   * For RPC handlers subject to short request timeouts, use `beginInteractivePairing()`.
   */
  async startInteractivePairing(params: StartPairingParams = {}): Promise<SetupActionResult> {
    const started = this.beginInteractivePairing(params);
    if (!started.ok || !this.activePairingTask) {
      return started;
    }
    return await this.activePairingTask;
  }

  async cancelInteractivePairing(): Promise<SetupActionResult> {
    await this.supervisor.cancelPairing();
    if (this.activePairingTask) {
      await this.activePairingTask.catch(() => {});
    }
    return { ok: true, state: this.getSetupState() };
  }

  private async runInteractivePairingTask(
    validatedServer: string,
    params: StartPairingParams,
  ): Promise<SetupActionResult> {
    let openedApproval = false;
    try {
      const result = await this.supervisor.pair({
        serverUrl: validatedServer,
        name: params.name,
        workDir: params.workDir,
        exec: params.exec,
        fresh: params.fresh,
        onPrompt: (prompt) => {
          if (this.shuttingDown) return;
          this.pairingPrompt = prompt;
          this.pushSetupState();
          if (
            !openedApproval &&
            prompt.verificationUrl &&
            isSameTrustedOriginForApproval(prompt.verificationUrl, validatedServer)
          ) {
            openedApproval = true;
            this.openTrustedApprovalUrl(prompt.verificationUrl, validatedServer);
          }
        },
      });

      this.pairingInProgress = false;
      this.pairingPrompt = null;
      this.pairingError = null;
      this.pairingStatus = "paired";

      if (!this.shuttingDown) {
        if (result.workspaceId && !this.config.workspaceId) {
          this.updatePreferences({ workspaceId: result.workspaceId });
        }
        if (this.config.autoStartRunner) {
          await this.supervisor.start();
        }
        this.pushSetupState();
      }
      return { ok: true, state: this.getSetupState() };
    } catch (err) {
      this.pairingInProgress = false;
      this.pairingPrompt = null;
      if (err instanceof RunnerPairError && err.code === "cancelled") {
        this.pairingStatus = "cancelled";
        this.pairingError = null;
        if (!this.shuttingDown) this.pushSetupState();
        return { ok: false, error: err.message, state: this.getSetupState() };
      }
      this.pairingStatus = "error";
      this.pairingError = err instanceof Error ? err.message : String(err);
      if (!this.shuttingDown) this.pushSetupState();
      return { ok: false, error: this.pairingError, state: this.getSetupState() };
    }
  }

  getSetupState(): SetupViewState {
    return buildSetupViewState({
      config: this.config,
      runner: this.supervisor.status(),
      pairingStatus: this.pairingStatus,
      pairingPrompt: this.pairingPrompt,
      pairingInProgress: this.pairingInProgress,
      pairingError: this.pairingError,
    });
  }

  logs(limit?: number): LogEntry[] {
    return this.logBuffer.entries(limit);
  }

  getSnapshot(): DesktopAppSnapshot {
    return {
      started: this.started,
      shuttingDown: this.shuttingDown,
      config: this.config,
      windowUrl: this.window?.getUrl() ?? this.setupWindow?.getUrl() ?? null,
      setupWindowOpen: this.setupWindow !== null,
      quickOpenHotkey: this.hotkeys.currentAccelerator,
      runner: this.supervisor.status(),
      atWork: this.trayController?.getSnapshot() ?? null,
      pairingPrompt: this.pairingPrompt,
    };
  }

  /**
   * Deterministic, idempotent clean shutdown: unregisters global hotkeys, aborts AtWork polling
   * and WebSocket/SSE streams, destroys the tray, closes windows, and awaits full embedded runner
   * process-tree reap before marking `shutdownCompleted = true`.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.started = false;

    this.shutdownPromise = (async () => {
      this.hotkeys.dispose();
      this.trayController?.stop();
      this.tray?.destroy();

      for (const cleanup of this.cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // Continue teardown even if one listener cleanup fails.
        }
      }

      const setupWin = this.setupWindow;
      this.setupWindow = null;
      setupWin?.close();

      const mainWin = this.window;
      this.window = null;
      const finalBounds = mainWin?.getBounds?.();
      if (finalBounds) {
        this.captureBounds(finalBounds);
      }
      this.flushPendingBounds();
      mainWin?.close();

      await this.supervisor.dispose();
      if (this.activePairingTask) {
        await this.activePairingTask.catch(() => {});
      }
      this.instanceLock?.release();
      this.instanceLock = null;
      this.shutdownCompleted = true;
      if (this.beforeQuitUnsub) {
        try {
          this.beforeQuitUnsub();
        } catch {
          // Best-effort cleanup.
        }
        this.beforeQuitUnsub = null;
      }
      this.logBuffer.push("system", "Desktop app shutdown complete");
    })();

    return this.shutdownPromise;
  }

  private async startInternal(): Promise<void> {
    if (this.singleInstance) {
      const lockRes = acquireSingleInstanceLock(this.configDir);
      if (!lockRes.acquired) {
        throw new SingleInstanceLockError(lockRes.reason, lockRes.existingPid, lockRes.message);
      }
      this.instanceLock = lockRes.lock;
    }

    this.started = true;

    // Electrobun dispatches `before-quit` synchronously and inspects `event.response = { allow: false }`.
    // Keep this veto active throughout async shutdown so a second quit during runner teardown is also
    // vetoed until `supervisor.dispose()` finishes, then re-issue `runtime.quit()`.
    this.beforeQuitUnsub = this.runtime.onBeforeQuit((event) => {
      if (this.shutdownCompleted) return;
      event.response = { allow: false };
      void this.shutdown().then(() => {
        this.runtime.quit();
      });
    });

    const openUrlUnsub = this.runtime.onOpenUrl?.((url) => {
      this.handleDeepLink(url);
    });
    if (openUrlUnsub) this.cleanups.push(openUrlUnsub);

    if (this.config.serverUrl) {
      this.window = this.createMainWindow(this.config.serverUrl);
    } else {
      this.setupWindow = this.createSetupWindow();
    }

    const hotkeyOk = this.hotkeys.register(this.config.quickOpenHotkey, () => {
      void this.triggerQuickOpen();
    });
    if (!hotkeyOk) {
      this.logBuffer.push("system", `Could not register quick-open hotkey "${this.config.quickOpenHotkey}"`);
    }

    const trayImage = resolveTrayIconPath(this.runtime.resourcesDir);
    this.tray = this.runtime.createTray({
      title: PRODUCT.name,
      tooltip: `${PRODUCT.name}: Idle`,
      ...(trayImage ? { image: trayImage } : {}),
    });
    const trayActionUnsub = this.tray.onAction((actionId) => {
      this.handleTrayAction(actionId);
    });
    this.cleanups.push(trayActionUnsub);

    this.trayController = new AtWorkTrayController({
      tray: this.tray,
      client: this.createAtWorkClient(this.config),
      runnerStatus: this.supervisor.status(),
      notificationsEnabled: this.config.notificationsEnabled,
      pollIntervalMs: this.config.trayPollIntervalMs,
      notifications: this.notifications,
      onTransition: this.onAtWorkTransition,
    });

    const runnerUnsub = this.supervisor.subscribe((status) => {
      this.trayController?.updateRunnerStatus(status);
      this.pushSetupState();
    });
    this.cleanups.push(runnerUnsub);

    if (this.syncAutostartFn) {
      const syncRes = this.runSyncAutostart(this.config.launchAtLogin);
      if (!syncRes.ok) {
        this.logBuffer.push("system", `Failed to reconcile autostart on startup: ${syncRes.error}`);
      }
    }

    this.trayController.start();

    // D5-5: autoStartRunner only starts if the embedded runner is ALREADY explicitly paired.
    if (this.config.autoStartRunner) {
      await this.supervisor.start();
    }
  }

  private runSyncAutostart(enabled: boolean): { ok: true } | { ok: false; error: string } {
    if (!this.syncAutostartFn) return { ok: true };
    try {
      const res = this.syncAutostartFn(enabled);
      if (res.ok) return { ok: true };
      return { ok: false, error: res.error?.trim() || "unknown error" };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private createMainWindow(
    serverUrl: string,
    initialUrl = resolveWorkspaceWindowUrl(this.config),
  ): DesktopWindow {
    const preloadScript = buildDesktopPreloadScript({
      serverUrl,
      version: this.appVersion,
      platform: this.platform,
    });
    const navigationRules = buildWebviewNavigationRules({ serverUrl });

    const win = this.runtime.createWindow({
      title: PRODUCT.name,
      url: initialUrl,
      frame: this.config.windowBounds,
      titleBarStyle: this.titleBarStyle,
      preloadScript,
      sandbox: true,
      allowedProtocols: { views: false, appData: false },
      navigationRules,
    });

    const boundsUnsub = win.onBoundsChanged?.((bounds) => {
      if (this.shuttingDown) return;
      this.scheduleBoundsSave(bounds);
    });
    if (boundsUnsub) this.cleanups.push(boundsUnsub);

    const closeUnsub = win.onClose(() => {
      if (this.shuttingDown) return;
      const currentBounds = win.getBounds?.();
      if (currentBounds) {
        this.captureBounds(currentBounds);
      }
      this.flushPendingBounds();
      if (this.hideOnClose) {
        win.hide();
        return;
      }
      this.window = null;
      if (!this.setupWindow) {
        void this.shutdown().then(() => {
          this.runtime.quit();
        });
      }
    });
    this.cleanups.push(closeUnsub);

    const navUnsub = win.onNavigate((nextUrl) => {
      if (this.shuttingDown || !this.config.serverUrl) return;
      if (!isTrustedBridgeUrl(nextUrl, this.config.serverUrl)) return;

      // Capture workspaceId from `/workspace/<id>` navigations when none was set yet.
      const workspaceMatch = /^\/workspace\/([a-zA-Z0-9_-]{1,128})(?:\/|$)/.exec(new URL(nextUrl).pathname);
      if (workspaceMatch?.[1] && !this.config.workspaceId) {
        this.updatePreferences({ workspaceId: workspaceMatch[1] });
      } else if (this.trayController?.getSnapshot().status === "auth_required") {
        // User may have just signed in inside the webview; refresh authenticated AtWork immediately.
        void this.trayController.refreshNow();
      }

      const script = buildDesktopPreloadScript({
        serverUrl: this.config.serverUrl,
        version: this.appVersion,
        platform: this.platform,
      });
      void win.executeJavaScript(script).catch(() => {});
    });
    this.cleanups.push(navUnsub);

    const newWinUnsub = win.onNewWindow((targetUrl) => {
      if (this.shuttingDown) return;
      if (this.config.serverUrl && isTrustedBridgeUrl(targetUrl, this.config.serverUrl)) {
        win.loadUrl(targetUrl);
        return;
      }
      if (isAllowedExternalUrl(targetUrl)) {
        this.runtime.openExternal(targetUrl);
      }
    });
    this.cleanups.push(newWinUnsub);

    return win;
  }

  private createSetupWindow(): DesktopWindow {
    const controller: SetupHostController = {
      getState: () => this.getSetupState(),
      saveConnection: (params: SaveConnectionParams) => this.handleSaveConnection(params),
      startPairing: (params?: StartPairingParams) => this.beginInteractivePairing(params),
      cancelPairing: () => this.cancelInteractivePairing(),
      openVerificationUrl: async () => {
        const url = this.pairingPrompt?.verificationUrl;
        if (!url || !isAllowedExternalUrl(url)) {
          return { ok: false, error: "No valid verification URL is active." };
        }
        const opened = this.runtime.openExternal(url);
        return opened ? { ok: true } : { ok: false, error: "Could not open approval URL in browser." };
      },
      openWorkspace: async () => {
        if (!this.config.serverUrl) {
          return { ok: false, error: "Configure a server URL first." };
        }
        this.showWindow();
        return { ok: true };
      },
      startRunner: async () => {
        await this.startRunner();
        return { ok: true, state: this.getSetupState() };
      },
      stopRunner: async () => {
        await this.stopRunner();
        return { ok: true, state: this.getSetupState() };
      },
      pauseRunner: async () => {
        await this.pauseRunner();
        return { ok: true, state: this.getSetupState() };
      },
      resumeRunner: async () => {
        await this.resumeRunner();
        return { ok: true, state: this.getSetupState() };
      },
    };

    const win = this.runtime.createWindow({
      title: `${PRODUCT.name} Setup`,
      url: SETUP_VIEW_URL,
      frame: { width: 640, height: 680 },
      titleBarStyle: "default",
      sandbox: false,
      allowedProtocols: { views: true, appData: false },
      navigationRules: SETUP_VIEW_NAVIGATION_RULES,
      rpcHandlers: createSetupRpcHandlers(controller),
    });

    const closeUnsub = win.onClose(() => {
      if (this.shuttingDown) return;
      this.setupWindow = null;
      if (!this.window && !this.hideOnClose) {
        void this.shutdown().then(() => {
          this.runtime.quit();
        });
      }
    });
    this.cleanups.push(closeUnsub);

    const newWinUnsub = win.onNewWindow((targetUrl) => {
      if (isAllowedExternalUrl(targetUrl)) {
        this.runtime.openExternal(targetUrl);
      }
    });
    this.cleanups.push(newWinUnsub);

    return win;
  }

  private async handleSaveConnection(params: SaveConnectionParams): Promise<SetupActionResult> {
    try {
      const workspaceId = params.workspaceId?.trim() || null;
      this.updatePreferences({
        serverUrl: params.serverUrl,
        workspaceId,
      });
      this.showWindow();
      return { ok: true, state: this.getSetupState() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        state: this.getSetupState(),
      };
    }
  }

  private openTrustedApprovalUrl(verificationUrl: string, trustedServerUrl: string): void {
    if (!isTrustedBridgeUrl(verificationUrl, trustedServerUrl)) return;
    if (this.window) {
      this.window.loadUrl(verificationUrl);
      this.window.show();
      this.window.focus();
      return;
    }
    if (isAllowedExternalUrl(verificationUrl)) {
      this.runtime.openExternal(verificationUrl);
    }
  }

  private captureBounds(bounds: WindowBounds): boolean {
    const parsed = parseWindowBounds(bounds);
    if (!parsed) return false;
    const baseline = this.pendingBounds ?? this.config.windowBounds;
    if (sameWindowBounds(parsed, baseline)) return false;
    this.pendingBounds = parsed;
    return true;
  }

  private scheduleBoundsSave(bounds: WindowBounds): void {
    if (!this.captureBounds(bounds)) return;
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = setTimeout(() => {
      this.boundsSaveTimer = null;
      this.flushPendingBounds();
    }, this.boundsSaveDebounceMs);
    this.boundsSaveTimer.unref?.();
  }

  private flushPendingBounds(): void {
    if (this.boundsSaveTimer) {
      clearTimeout(this.boundsSaveTimer);
      this.boundsSaveTimer = null;
    }
    const nextBounds = this.pendingBounds;
    this.pendingBounds = null;
    if (!nextBounds || sameWindowBounds(nextBounds, this.config.windowBounds)) return;
    try {
      this.config = this.persistConfig
        ? writeDesktopConfig(this.configDir, { ...this.config, windowBounds: nextBounds })
        : parseDesktopConfig({ ...this.config, windowBounds: nextBounds });
    } catch (err) {
      this.logBuffer.push(
        "system",
        `Failed to persist window bounds: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private pushSetupState(): void {
    this.setupWindow?.sendRpcMessage("stateChanged", this.getSetupState());
  }

  private createAtWorkClient(config: DesktopConfig): AtWorkClient | null {
    if (this.explicitAtWorkClient !== undefined) {
      return this.explicitAtWorkClient;
    }
    if (!config.serverUrl || !config.workspaceId) {
      return null;
    }
    const targetServer = config.serverUrl;
    const getAuthHeaders = (): Record<string, string> => {
      const headers: Record<string, string> = {};
      const cookies = this.runtime.getSessionCookies?.(targetServer);
      if (cookies && cookies.length > 0) {
        const cookieHeader = formatCookieHeader(cookies, targetServer);
        if (cookieHeader) headers.cookie = cookieHeader;
      }
      const extra = this.getAuthHeaders?.();
      if (extra) Object.assign(headers, extra);
      return headers;
    };

    return new HttpAtWorkClient({
      serverUrl: targetServer,
      workspaceId: config.workspaceId,
      getAuthHeaders,
      fetch: this.fetchImpl,
      createWebSocket: this.createWebSocket,
      realtimeWebSocket: this.realtimeWebSocket,
      ssePath: this.ssePath,
    });
  }

  private handleTrayAction(actionId: string): void {
    if (this.shuttingDown) return;

    if (actionId === "window.open" || actionId.startsWith("agent:")) {
      this.showWindow();
      return;
    }
    if (actionId === "decisions.open") {
      this.navigateMainWindow(resolveWorkspaceDecisionsUrl(this.config));
      return;
    }
    if (actionId === "sectors.open") {
      this.navigateMainWindow(resolveWorkspaceSectorsUrl(this.config));
      return;
    }
    if (actionId.startsWith("sector:")) {
      this.navigateMainWindow(resolveWorkspaceSectorUrl(this.config, actionId.slice("sector:".length)));
      return;
    }
    if (actionId === "window.quick_open") {
      void this.triggerQuickOpen();
      return;
    }
    if (actionId === "app.setup") {
      this.openSetupWindow();
      return;
    }
    if (actionId === "runner.start") {
      void this.startRunner();
      return;
    }
    if (actionId === "runner.pause") {
      void this.pauseRunner();
      return;
    }
    if (actionId === "runner.resume") {
      void this.resumeRunner();
      return;
    }
    if (actionId === "runner.stop") {
      void this.stopRunner();
      return;
    }
    if (actionId === "runner.restart") {
      void this.restartRunner();
      return;
    }
    if (actionId === "runner.pair") {
      // Explicit pairing only (D5-5): open the setup/pairing UI so the user confirms pairing.
      this.openSetupWindow();
      this.onPairRequested?.();
      if (this.config.serverUrl && !this.pairingInProgress) {
        this.beginInteractivePairing({ serverUrl: this.config.serverUrl });
      }
      return;
    }
    if (actionId === "notifications.toggle") {
      this.setNotificationsEnabled(!this.config.notificationsEnabled);
      return;
    }
    if (actionId === "app.quit") {
      // Routes through the same synchronous before-quit veto -> awaited shutdown -> final quit path.
      this.runtime.quit();
    }
  }
}

function isSameTrustedOriginForApproval(candidate: string, serverUrl: string): boolean {
  return isTrustedBridgeUrl(candidate, serverUrl) && isAllowedExternalUrl(candidate);
}
