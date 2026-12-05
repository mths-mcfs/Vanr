// Desktop shell controller wiring the single native Vanr BrowserWindow, live AtWork system tray,
// global quick-open hotkey, native notification bridge, and embedded vanr-runner supervisor.
import { PRODUCT } from "@vanr/product";
import {
  type AtWorkClient,
  type AtWorkFetchLike,
  type AtWorkSnapshot,
  type AtWorkTransition,
  AtWorkTrayController,
  HttpAtWorkClient,
} from "./at-work-tray.ts";
import {
  type DesktopConfig,
  type DesktopConfigInput,
  embeddedRunnerHome,
  loadDesktopConfig,
  parseDesktopConfig,
  resolveDesktopConfigDir,
  writeDesktopConfig,
} from "./config.ts";
import type { DesktopRuntime, DesktopTray, DesktopWindow, TitleBarStyle } from "./electrobun-adapter.ts";
import { QuickOpenHotkeyManager } from "./hotkeys.ts";
import { type LogEntry, LogRingBuffer } from "./log-buffer.ts";
import { NotificationBridge, type NotificationRequest, type NotificationResult } from "./notifications.ts";
import {
  type PairRequest,
  type PairResult,
  type RunnerStatus,
  RunnerSupervisor,
} from "./runner-supervisor.ts";
import {
  buildDesktopPreloadScript,
  buildQuickOpenDispatchScript,
  isTrustedBridgeUrl,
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
  readonly atWorkClient?: AtWorkClient | null;
  readonly getAuthHeaders?: () => Record<string, string>;
  readonly fetch?: AtWorkFetchLike;
  readonly ssePath?: string;
  readonly onPairRequested?: () => void;
  readonly onAtWorkTransition?: (transition: AtWorkTransition) => void;
}

export interface DesktopAppSnapshot {
  readonly started: boolean;
  readonly shuttingDown: boolean;
  readonly config: DesktopConfig;
  readonly windowUrl: string | null;
  readonly quickOpenHotkey: string | null;
  readonly runner: RunnerStatus;
  readonly atWork: AtWorkSnapshot | null;
}

/** Resolves the initial URL loaded inside the single native Vanr BrowserWindow. */
export function resolveWorkspaceWindowUrl(config: DesktopConfig): string {
  if (!config.serverUrl) return "about:blank";
  if (config.workspaceId) {
    return `${config.serverUrl}/workspace/${encodeURIComponent(config.workspaceId)}`;
  }
  return config.serverUrl;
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
  private readonly ssePath?: string;
  private readonly onPairRequested?: () => void;
  private readonly onAtWorkTransition?: (transition: AtWorkTransition) => void;

  private config: DesktopConfig;
  private window: DesktopWindow | null = null;
  private tray: DesktopTray | null = null;
  private trayController: AtWorkTrayController | null = null;
  private started = false;
  private shuttingDown = false;
  private startPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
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
    this.ssePath = options.ssePath;
    this.onPairRequested = options.onPairRequested;
    this.onAtWorkTransition = options.onAtWorkTransition;

    this.config = options.initialConfig ?? loadDesktopConfig(this.configDir);
    this.logBuffer = new LogRingBuffer();
    this.notifications = new NotificationBridge(this.runtime.notifications, {
      enabled: this.config.notificationsEnabled,
    });
    this.hotkeys = new QuickOpenHotkeyManager(this.runtime.shortcuts);
    this.supervisor = new RunnerSupervisor({
      runnerHome: this.runnerHome,
      runnerEntry: options.runnerEntry,
      execPath: options.runnerExecPath,
      extraEnv: options.runnerExtraEnv,
      logBuffer: this.logBuffer,
      autoUpdate: this.config.runnerAutoUpdate,
      gracefulStopTimeoutMs: options.gracefulStopTimeoutMs,
    });
  }

  get currentConfig(): DesktopConfig {
    return this.config;
  }

  get activeWindow(): DesktopWindow | null {
    return this.window;
  }

  get activeTray(): DesktopTray | null {
    return this.tray;
  }

  get activeTrayController(): AtWorkTrayController | null {
    return this.trayController;
  }

  /** Boots the single native window, system tray, quick-open shortcut, and (if paired) embedded runner. */
  start(): Promise<void> {
    if (this.shutdownPromise) {
      throw new Error("DesktopApp has already shut down");
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  /** Focuses and reveals the single native Vanr window. */
  showWindow(): DesktopWindow | null {
    if (this.shuttingDown) return null;
    if (!this.window) {
      this.window = this.createMainWindow();
    }
    this.window.show();
    this.window.focus();
    return this.window;
  }

  /**
   * Brings Vanr to the foreground and dispatches quick-open inside the webview only if the active
   * page matches the configured trusted server origin.
   */
  async triggerQuickOpen(): Promise<boolean> {
    if (this.shuttingDown) return false;
    const win = this.showWindow();
    if (!win || !this.config.serverUrl) return false;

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

  /** Updates desktop preferences, applies live side effects (hotkey, notifications, tray), and persists them. */
  updatePreferences(patch: Partial<DesktopConfigInput>): DesktopConfig {
    const next = this.persistConfig
      ? writeDesktopConfig(this.configDir, { ...this.config, ...patch })
      : parseDesktopConfig({ ...this.config, ...patch });

    const prevHotkey = this.config.quickOpenHotkey;
    const prevServer = this.config.serverUrl;
    const prevWorkspace = this.config.workspaceId;
    const prevPoll = this.config.trayPollIntervalMs;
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
      if (this.window && (next.serverUrl !== prevServer || next.workspaceId !== prevWorkspace)) {
        this.window.loadUrl(resolveWorkspaceWindowUrl(next));
      }
    }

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

  pairRunner(request: PairRequest): Promise<PairResult> {
    return this.supervisor.pair(request);
  }

  logs(limit?: number): LogEntry[] {
    return this.logBuffer.entries(limit);
  }

  getSnapshot(): DesktopAppSnapshot {
    return {
      started: this.started,
      shuttingDown: this.shuttingDown,
      config: this.config,
      windowUrl: this.window?.getUrl() ?? null,
      quickOpenHotkey: this.hotkeys.currentAccelerator,
      runner: this.supervisor.status(),
      atWork: this.trayController?.getSnapshot() ?? null,
    };
  }

  /**
   * Deterministic, idempotent clean shutdown: unregisters global hotkeys, aborts AtWork polling,
   * destroys the tray, closes the window, and awaits full embedded runner PID reap.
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

      const win = this.window;
      this.window = null;
      win?.close();

      await this.supervisor.dispose();
      this.logBuffer.push("system", "Desktop app shutdown complete");
    })();

    return this.shutdownPromise;
  }

  private async startInternal(): Promise<void> {
    this.started = true;

    const beforeQuitUnsub = this.runtime.onBeforeQuit(() => this.shutdown());
    this.cleanups.push(beforeQuitUnsub);

    this.window = this.createMainWindow();

    const hotkeyOk = this.hotkeys.register(this.config.quickOpenHotkey, () => {
      void this.triggerQuickOpen();
    });
    if (!hotkeyOk) {
      this.logBuffer.push("system", `Could not register quick-open hotkey "${this.config.quickOpenHotkey}"`);
    }

    this.tray = this.runtime.createTray({
      title: PRODUCT.name,
      tooltip: `${PRODUCT.name}: Idle`,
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
    });
    this.cleanups.push(runnerUnsub);

    this.trayController.start();

    // D5-5: autoStartRunner only starts if the embedded runner is ALREADY explicitly paired.
    if (this.config.autoStartRunner) {
      await this.supervisor.start();
    }
  }

  private createMainWindow(): DesktopWindow {
    const initialUrl = resolveWorkspaceWindowUrl(this.config);
    const preloadScript = this.config.serverUrl
      ? buildDesktopPreloadScript({
          serverUrl: this.config.serverUrl,
          version: this.appVersion,
          platform: this.platform,
        })
      : undefined;

    const win = this.runtime.createWindow({
      title: PRODUCT.name,
      url: initialUrl,
      frame: this.config.windowBounds,
      titleBarStyle: this.titleBarStyle,
      preloadScript,
    });

    const closeUnsub = win.onClose(() => {
      if (this.shuttingDown) return;
      if (this.hideOnClose) {
        win.hide();
        return;
      }
      this.window = null;
      void this.shutdown();
    });
    this.cleanups.push(closeUnsub);

    const navUnsub = win.onNavigate((nextUrl) => {
      if (this.shuttingDown || !this.config.serverUrl) return;
      if (!isTrustedBridgeUrl(nextUrl, this.config.serverUrl)) return;
      const script = buildDesktopPreloadScript({
        serverUrl: this.config.serverUrl,
        version: this.appVersion,
        platform: this.platform,
      });
      void win.executeJavaScript(script).catch(() => {});
    });
    this.cleanups.push(navUnsub);

    return win;
  }

  private createAtWorkClient(config: DesktopConfig): AtWorkClient | null {
    if (this.explicitAtWorkClient !== undefined) {
      return this.explicitAtWorkClient;
    }
    if (!config.serverUrl || !config.workspaceId) {
      return null;
    }
    return new HttpAtWorkClient({
      serverUrl: config.serverUrl,
      workspaceId: config.workspaceId,
      getAuthHeaders: this.getAuthHeaders,
      fetch: this.fetchImpl,
      ssePath: this.ssePath,
    });
  }

  private handleTrayAction(actionId: string): void {
    if (this.shuttingDown) return;

    if (actionId === "window.open" || actionId.startsWith("agent:")) {
      this.showWindow();
      return;
    }
    if (actionId === "window.quick_open") {
      void this.triggerQuickOpen();
      return;
    }
    if (actionId === "runner.start") {
      void this.startRunner();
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
      // Explicit pairing only (D5-5): focus window and let the user initiate pairing.
      this.showWindow();
      this.onPairRequested?.();
      return;
    }
    if (actionId === "notifications.toggle") {
      this.setNotificationsEnabled(!this.config.notificationsEnabled);
      return;
    }
    if (actionId === "app.quit") {
      void this.shutdown().then(() => {
        this.runtime.quit();
      });
    }
  }
}
