// Strongly typed desktop runtime contracts with an Electrobun 2.0.8 adapter (fed statically by
// `electrobun-entry.ts` in packaged builds, or dynamically for loader tests) and a headless
// in-memory runtime mirroring Electrobun's synchronous `before-quit` veto semantics for CI/tests.
import { parseWindowBounds, type WindowBounds } from "./config.ts";
import type { ShortcutBackend } from "./hotkeys.ts";
import type { NotificationBackend, NotificationPayload } from "./notifications.ts";
import { isAllowedExternalUrl } from "./shell-bridge.ts";

export type TitleBarStyle = "default" | "hidden" | "hiddenInset";

export interface AllowedProtocols {
  readonly views?: boolean;
  readonly appData?: boolean;
}

export interface WindowRpcConfig {
  readonly requests?: Record<string, (params?: unknown) => unknown>;
  readonly messages?: Record<string, (payload?: unknown) => void>;
}

export interface WindowOptions {
  readonly title: string;
  readonly url: string;
  readonly frame: WindowBounds;
  readonly titleBarStyle?: TitleBarStyle;
  readonly preloadScript?: string;
  /** Native Electrobun webview sandbox (defaults to `true` for remote content). */
  readonly sandbox?: boolean;
  readonly allowedProtocols?: AllowedProtocols;
  /** Native Electrobun last-match navigation rules (e.g. `["^*", "https://app.vanr.dev/*"]`). */
  readonly navigationRules?: readonly string[] | null;
  /** Host-side RPC handlers (only active on local trusted views with `sandbox: false`). */
  readonly rpcHandlers?: WindowRpcConfig;
}

export interface DesktopWindow {
  show(): void;
  focus(): void;
  hide(): void;
  close(): void;
  loadUrl(url: string): void;
  getUrl(): string;
  setTitle(title: string): void;
  setNavigationRules(rules: readonly string[]): void;
  executeJavaScript(script: string): Promise<void>;
  sendRpcMessage(name: string, payload?: unknown): void;
  getBounds?(): WindowBounds | null;
  onBoundsChanged?(handler: (bounds: WindowBounds) => void): () => void;
  onClose(handler: () => void): () => void;
  onNavigate(handler: (url: string) => void): () => void;
  onNewWindow(handler: (url: string) => void): () => void;
}

export type TrayMenuItem =
  | {
      readonly type: "normal";
      readonly id: string;
      readonly label: string;
      readonly enabled?: boolean;
      readonly checked?: boolean;
    }
  | {
      readonly type: "divider";
    };

export interface TrayOptions {
  readonly title: string;
  readonly tooltip?: string;
  readonly image?: string;
}

export interface DesktopTray {
  setTitle(title: string): void;
  setTooltip(tooltip: string): void;
  setMenu(items: readonly TrayMenuItem[]): void;
  onAction(handler: (actionId: string) => void): () => void;
  destroy(): void;
}

export interface DesktopShortcutManager extends ShortcutBackend {
  unregisterAll(): void;
  isRegistered(accelerator: string): boolean;
}

export type DesktopNotifier = NotificationBackend;

export interface DesktopCookie {
  readonly name: string;
  readonly value: string;
  readonly domain?: string;
  readonly path?: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly expirationDate?: number;
}

/** Matches Electrobun 2.0.8's synchronous `before-quit` event veto (`event.response = { allow: false }`). */
export interface BeforeQuitEvent {
  response?: { allow: boolean };
}

export interface DesktopRuntime {
  readonly kind: "electrobun" | "headless";
  /** Packaged Electrobun `Resources/` folder when running inside an app bundle. */
  readonly resourcesDir?: string | null;
  createWindow(options: WindowOptions): DesktopWindow;
  createTray(options: TrayOptions): DesktopTray;
  readonly shortcuts: DesktopShortcutManager;
  readonly notifications: DesktopNotifier;
  /** Opens a validated `https:` (or loopback `http:`) URL in the OS default browser. */
  openExternal(url: string): boolean;
  /** Reads in-memory session cookies for the given trusted URL (never written to desktop config). */
  getSessionCookies?(url: string): readonly DesktopCookie[];
  /** Registers a synchronous `before-quit` handler; set `event.response = { allow: false }` to veto. */
  onBeforeQuit(handler: (event: BeforeQuitEvent) => void): () => void;
  /** Subscribes to OS deep-link events (e.g. `vanr://...`). */
  onOpenUrl?(handler: (url: string) => void): () => void;
  /** Requests application quit (returns `false` if vetoed by a `before-quit` handler). */
  quit(): boolean;
}

export class ElectrobunUnavailableError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ElectrobunUnavailableError";
  }
}

interface RawElectrobunRPC {
  send?: Record<string, (payload?: unknown) => void>;
}

interface RawElectrobunWebview {
  id?: number;
  rpc?: RawElectrobunRPC;
  loadURL?(url: string): void;
  setNavigationRules?(rules: string[]): void;
  executeJavascript?(script: string): unknown;
  executeJavaScript?(script: string): unknown;
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
}

interface RawElectrobunBrowserViewStatic {
  defineRPC?(config: { handlers: WindowRpcConfig }): RawElectrobunRPC;
}

interface RawElectrobunWindow {
  id?: number;
  webviewId?: number;
  webview?: RawElectrobunWebview;
  show?(): void;
  activate?(): void;
  focus?(): void;
  hide?(): void;
  minimize?(): void;
  close?(): void;
  setTitle?(title: string): void;
  getFrame?(): { x?: number; y?: number; width: number; height: number };
  getBounds?(): { x?: number; y?: number; width: number; height: number };
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
}

interface RawElectrobunTray {
  id?: number;
  setTitle?(title: string): void;
  setTooltip?(tooltip: string): void;
  setMenu?(
    items: (
      | { type: "divider" }
      | {
          type: "normal";
          label: string;
          action?: string;
          enabled?: boolean;
          checked?: boolean;
        }
    )[],
  ): void;
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
  remove?(): void;
  destroy?(): void;
}

interface RawElectrobunGlobalShortcut {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): unknown;
  unregisterAll?(): void;
  isRegistered?(accelerator: string): boolean;
}

interface RawElectrobunUtils {
  openExternal?(url: string): boolean;
  showNotification?(payload: { title: string; subtitle?: string; body?: string }): unknown;
  quit?(code?: number): boolean;
}

interface RawElectrobunSession {
  defaultSession?: {
    cookies?: {
      get?(filter?: { url?: string }): DesktopCookie[];
    };
  };
}

interface RawElectrobunPaths {
  RESOURCES_FOLDER?: string;
  VIEWS_FOLDER?: string;
}

interface RawElectrobunEvents {
  on?(event: string, listener: (ev: BeforeQuitEvent | unknown) => void): void;
  off?(event: string, listener: (ev: BeforeQuitEvent | unknown) => void): void;
}

export interface RawElectrobunModule {
  BrowserWindow?: new (options: Record<string, unknown>) => RawElectrobunWindow;
  BrowserView?: RawElectrobunBrowserViewStatic;
  Tray?: new (options: Record<string, unknown>) => RawElectrobunTray;
  GlobalShortcut?: RawElectrobunGlobalShortcut;
  Utils?: RawElectrobunUtils;
  Session?: RawElectrobunSession;
  PATHS?: RawElectrobunPaths;
  default?: { events?: RawElectrobunEvents } & Partial<RawElectrobunModule>;
  events?: RawElectrobunEvents;
}

export type ModuleImporter = (specifier: string) => Promise<unknown>;

function extractNavigationUrl(event: unknown): string | null {
  if (typeof event === "string") return event;
  if (!event || typeof event !== "object") return null;
  const obj = event as Record<string, unknown>;
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.detail === "string") return obj.detail;
  const data = obj.data;
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const dataObj = data as Record<string, unknown>;
    if (typeof dataObj.url === "string") return dataObj.url;
    if (typeof dataObj.detail === "string") return dataObj.detail;
    if (
      dataObj.detail &&
      typeof dataObj.detail === "object" &&
      typeof (dataObj.detail as Record<string, unknown>).url === "string"
    ) {
      return (dataObj.detail as Record<string, unknown>).url as string;
    }
  }
  return null;
}

function extractWindowBounds(event: unknown, fallback: WindowBounds): WindowBounds | null {
  let obj: Record<string, unknown> | null = null;
  if (event && typeof event === "object") {
    const raw = event as Record<string, unknown>;
    const nested =
      raw.data && typeof raw.data === "object"
        ? (raw.data as Record<string, unknown>)
        : raw.frame && typeof raw.frame === "object"
          ? (raw.frame as Record<string, unknown>)
          : raw;
    obj =
      nested.frame && typeof nested.frame === "object" ? (nested.frame as Record<string, unknown>) : nested;
  }
  if (!obj) return null;
  return parseWindowBounds({
    x: typeof obj.x === "number" ? obj.x : fallback.x,
    y: typeof obj.y === "number" ? obj.y : fallback.y,
    width: typeof obj.width === "number" ? obj.width : fallback.width,
    height: typeof obj.height === "number" ? obj.height : fallback.height,
  });
}

function extractTrayAction(event: unknown): string | null {
  if (typeof event === "string") return event;
  if (!event || typeof event !== "object") return null;
  const obj = event as Record<string, unknown>;
  if (typeof obj.action === "string") return obj.action;
  const data = obj.data;
  if (data && typeof data === "object" && typeof (data as Record<string, unknown>).action === "string") {
    return (data as Record<string, unknown>).action as string;
  }
  return null;
}

/**
 * Builds a `DesktopRuntime` adapter directly from an Electrobun 2.0.8 main module.
 * Used statically by `electrobun-entry.ts` inside packaged Electrobun builds (so the bundler
 * resolves `electrobun/main` at build time) and by tests verifying adapter behavior.
 */
export function createElectrobunRuntimeFromModule(mod: RawElectrobunModule): DesktopRuntime {
  const BrowserWindowCtor = mod.BrowserWindow ?? mod.default?.BrowserWindow;
  const BrowserViewStatic = mod.BrowserView ?? mod.default?.BrowserView;
  const TrayCtor = mod.Tray ?? mod.default?.Tray;
  const GlobalShortcut = mod.GlobalShortcut ?? mod.default?.GlobalShortcut;
  const Utils = mod.Utils ?? mod.default?.Utils;
  const Session = mod.Session ?? mod.default?.Session;
  const Paths = mod.PATHS ?? mod.default?.PATHS;
  const events = mod.events ?? mod.default?.events;

  if (typeof BrowserWindowCtor !== "function") {
    throw new ElectrobunUnavailableError(
      "Electrobun native BrowserWindow binding is unavailable; run through `electrobun dev` or `electrobun build`.",
    );
  }

  const registeredShortcuts = new Set<string>();

  const shortcuts: DesktopShortcutManager = {
    register(accelerator: string, callback: () => void): boolean {
      if (!GlobalShortcut) return false;
      const ok = Boolean(GlobalShortcut.register(accelerator, callback));
      if (ok) registeredShortcuts.add(accelerator);
      return ok;
    },
    unregister(accelerator: string): void {
      registeredShortcuts.delete(accelerator);
      GlobalShortcut?.unregister(accelerator);
    },
    unregisterAll(): void {
      if (GlobalShortcut?.unregisterAll) {
        GlobalShortcut.unregisterAll();
      } else {
        for (const acc of registeredShortcuts) {
          GlobalShortcut?.unregister(acc);
        }
      }
      registeredShortcuts.clear();
    },
    isRegistered(accelerator: string): boolean {
      if (GlobalShortcut?.isRegistered) {
        return Boolean(GlobalShortcut.isRegistered(accelerator));
      }
      return registeredShortcuts.has(accelerator);
    },
  };

  const notifications: DesktopNotifier = {
    show(payload: NotificationPayload): void {
      Utils?.showNotification?.({
        title: payload.title,
        ...(payload.subtitle ? { subtitle: payload.subtitle } : {}),
        body: payload.body,
      });
    },
  };

  return {
    kind: "electrobun",
    resourcesDir: Paths?.RESOURCES_FOLDER ?? null,

    createWindow(options: WindowOptions): DesktopWindow {
      let currentUrl = options.url;
      let closed = false;
      const sandbox = options.sandbox ?? true;
      const allowedProtocols = {
        views: options.allowedProtocols?.views ?? false,
        appData: options.allowedProtocols?.appData ?? false,
      };
      const closeHandlers = new Set<() => void>();
      const navigateHandlers = new Set<(url: string) => void>();
      const newWindowHandlers = new Set<(url: string) => void>();
      const boundsHandlers = new Set<(bounds: WindowBounds) => void>();
      let lastBounds: WindowBounds = { ...options.frame };

      const rpc =
        !sandbox && options.rpcHandlers && typeof BrowserViewStatic?.defineRPC === "function"
          ? BrowserViewStatic.defineRPC({ handlers: options.rpcHandlers })
          : undefined;

      const rawWin = new BrowserWindowCtor({
        title: options.title,
        url: options.url,
        frame: {
          ...(options.frame.x !== undefined ? { x: options.frame.x } : {}),
          ...(options.frame.y !== undefined ? { y: options.frame.y } : {}),
          width: options.frame.width,
          height: options.frame.height,
        },
        ...(options.titleBarStyle ? { titleBarStyle: options.titleBarStyle } : {}),
        ...(options.preloadScript ? { preload: options.preloadScript } : {}),
        sandbox,
        allowedProtocols,
        ...(options.navigationRules !== undefined
          ? { navigationRules: options.navigationRules ? JSON.stringify(options.navigationRules) : null }
          : {}),
        ...(rpc ? { rpc } : {}),
      });

      const runJs = async (script: string): Promise<void> => {
        const exec = rawWin.webview?.executeJavascript ?? rawWin.webview?.executeJavaScript;
        if (typeof exec === "function") {
          await exec.call(rawWin.webview, script);
        }
      };

      const webviewId = rawWin.webview?.id ?? rawWin.webviewId;
      const newWindowEventName = typeof webviewId === "number" ? `new-window-open-${webviewId}` : null;

      const onNewWindowEvent = (ev?: unknown) => {
        if (closed) return;
        const targetUrl = extractNavigationUrl(ev);
        if (!targetUrl) return;
        for (const handler of newWindowHandlers) handler(targetUrl);
      };

      if (newWindowEventName) {
        events?.on?.(newWindowEventName, onNewWindowEvent);
      }

      const onBoundsEvent = (ev?: unknown) => {
        if (closed) return;
        const fromNative = rawWin.getFrame?.() ?? rawWin.getBounds?.();
        const next =
          (fromNative ? parseWindowBounds(fromNative) : null) ?? extractWindowBounds(ev, lastBounds);
        if (!next) return;
        lastBounds = next;
        for (const handler of boundsHandlers) handler(next);
      };
      rawWin.on?.("resize", onBoundsEvent);
      rawWin.on?.("move", onBoundsEvent);

      const onCloseEvent = () => {
        if (closed) return;
        closed = true;
        rawWin.off?.("resize", onBoundsEvent);
        rawWin.off?.("move", onBoundsEvent);
        if (newWindowEventName) {
          events?.off?.(newWindowEventName, onNewWindowEvent);
        }
        for (const handler of closeHandlers) handler();
      };
      rawWin.on?.("close", onCloseEvent);

      const onNavEvent = (ev?: unknown) => {
        if (closed) return;
        const nextUrl = extractNavigationUrl(ev);
        if (nextUrl) {
          currentUrl = nextUrl;
          for (const handler of navigateHandlers) handler(nextUrl);
        }
        if (options.preloadScript) {
          void runJs(options.preloadScript).catch(() => {});
        }
      };
      rawWin.webview?.on?.("dom-ready", () => {
        if (closed) return;
        if (options.preloadScript) {
          void runJs(options.preloadScript).catch(() => {});
        }
      });
      rawWin.webview?.on?.("did-navigate", onNavEvent);
      rawWin.webview?.on?.("did-navigate-in-page", onNavEvent);

      return {
        show(): void {
          rawWin.show?.();
        },
        focus(): void {
          if (typeof rawWin.activate === "function") rawWin.activate();
          else rawWin.focus?.();
        },
        hide(): void {
          if (typeof rawWin.hide === "function") rawWin.hide();
          else rawWin.minimize?.();
        },
        close(): void {
          if (closed) return;
          rawWin.close?.();
        },
        loadUrl(url: string): void {
          currentUrl = url;
          rawWin.webview?.loadURL?.(url);
        },
        getUrl(): string {
          return currentUrl;
        },
        setTitle(title: string): void {
          rawWin.setTitle?.(title);
        },
        setNavigationRules(rules: readonly string[]): void {
          rawWin.webview?.setNavigationRules?.([...rules]);
        },
        executeJavaScript: runJs,
        sendRpcMessage(name: string, payload?: unknown): void {
          const activeRpc = rawWin.webview?.rpc ?? rpc;
          const sender = activeRpc?.send?.[name];
          if (typeof sender === "function") {
            sender(payload);
          }
        },
        getBounds(): WindowBounds | null {
          const fromNative = rawWin.getFrame?.() ?? rawWin.getBounds?.();
          const parsed = fromNative ? parseWindowBounds(fromNative) : null;
          if (parsed) {
            lastBounds = parsed;
            return parsed;
          }
          return parseWindowBounds(lastBounds);
        },
        onBoundsChanged(handler: (bounds: WindowBounds) => void): () => void {
          boundsHandlers.add(handler);
          return () => {
            boundsHandlers.delete(handler);
          };
        },
        onClose(handler: () => void): () => void {
          closeHandlers.add(handler);
          return () => {
            closeHandlers.delete(handler);
          };
        },
        onNavigate(handler: (url: string) => void): () => void {
          navigateHandlers.add(handler);
          return () => {
            navigateHandlers.delete(handler);
          };
        },
        onNewWindow(handler: (url: string) => void): () => void {
          newWindowHandlers.add(handler);
          return () => {
            newWindowHandlers.delete(handler);
          };
        },
      };
    },

    createTray(options: TrayOptions): DesktopTray {
      if (typeof TrayCtor !== "function") {
        throw new ElectrobunUnavailableError("Electrobun native Tray binding is unavailable.");
      }
      const actionHandlers = new Set<(actionId: string) => void>();
      let lastMenuSignature = "";
      let destroyed = false;

      const rawTray = new TrayCtor({
        title: options.title,
        ...(options.image ? { image: options.image } : {}),
        ...(options.tooltip ? { tooltip: options.tooltip } : {}),
      });

      const onTrayClick = (ev?: unknown) => {
        if (destroyed) return;
        const actionId = extractTrayAction(ev);
        if (!actionId) return;
        for (const handler of actionHandlers) handler(actionId);
      };
      rawTray.on?.("tray-clicked", onTrayClick);

      return {
        setTitle(title: string): void {
          if (destroyed) return;
          rawTray.setTitle?.(title);
        },
        setTooltip(tooltip: string): void {
          if (destroyed) return;
          rawTray.setTooltip?.(tooltip);
        },
        setMenu(items: readonly TrayMenuItem[]): void {
          if (destroyed) return;
          const signature = JSON.stringify(items);
          if (signature === lastMenuSignature) return;
          lastMenuSignature = signature;
          rawTray.setMenu?.(
            items.map((item) =>
              item.type === "divider"
                ? { type: "divider" }
                : {
                    type: "normal",
                    label: item.label,
                    action: item.id,
                    ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
                    ...(item.checked !== undefined ? { checked: item.checked } : {}),
                  },
            ),
          );
        },
        onAction(handler: (actionId: string) => void): () => void {
          actionHandlers.add(handler);
          return () => {
            actionHandlers.delete(handler);
          };
        },
        destroy(): void {
          if (destroyed) return;
          destroyed = true;
          actionHandlers.clear();
          rawTray.off?.("tray-clicked", onTrayClick);
          if (typeof rawTray.remove === "function") rawTray.remove();
          else rawTray.destroy?.();
        },
      };
    },

    shortcuts,
    notifications,

    openExternal(url: string): boolean {
      if (!isAllowedExternalUrl(url)) return false;
      return Boolean(Utils?.openExternal?.(url));
    },

    getSessionCookies(url: string): readonly DesktopCookie[] {
      try {
        const list = Session?.defaultSession?.cookies?.get?.({ url });
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    },

    onBeforeQuit(handler: (event: BeforeQuitEvent) => void): () => void {
      const listener = (ev: unknown) => {
        if (ev && typeof ev === "object") {
          handler(ev as BeforeQuitEvent);
        }
      };
      events?.on?.("before-quit", listener);
      return () => {
        events?.off?.("before-quit", listener);
      };
    },

    onOpenUrl(handler: (url: string) => void): () => void {
      const listener = (ev: unknown) => {
        const url = extractNavigationUrl(ev);
        if (url) handler(url);
      };
      events?.on?.("open-url", listener);
      return () => {
        events?.off?.("open-url", listener);
      };
    },

    quit(): boolean {
      if (typeof Utils?.quit === "function") {
        return Boolean(Utils.quit(0));
      }
      process.exit(0);
    },
  };
}

/**
 * Dynamically loads the Electrobun 2.x main-process runtime (`electrobun/main`, fallback `electrobun/bun`).
 * Packaged builds use static imports in `electrobun-entry.ts`; this loader supports dynamic invocation
 * and adapter tests.
 */
export async function loadElectrobunRuntime(options?: {
  readonly importer?: ModuleImporter;
}): Promise<DesktopRuntime> {
  const importer: ModuleImporter = options?.importer ?? ((specifier: string) => import(specifier));
  const specifiers = ["electrobun/main", "electrobun/bun"] as const;
  let lastError: unknown;

  for (const specifier of specifiers) {
    try {
      const mod = (await importer(specifier)) as RawElectrobunModule | null | undefined;
      if (mod && typeof mod === "object") {
        return createElectrobunRuntimeFromModule(mod);
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw new ElectrobunUnavailableError(
    "Could not load Electrobun 2.x native runtime (`electrobun/main` or `electrobun/bun`). Run via `electrobun dev` / `electrobun build` or use `createHeadlessDesktopRuntime()` in tests.",
    lastError,
  );
}

// ---- Headless / Test Desktop Runtime ----

export interface HeadlessDesktopWindow extends DesktopWindow {
  readonly options: WindowOptions;
  readonly sandbox: boolean;
  readonly allowedProtocols: AllowedProtocols;
  navigationRules: string[] | null;
  title: string;
  visible: boolean;
  focused: boolean;
  closed: boolean;
  bounds: WindowBounds;
  readonly executedScripts: string[];
  readonly loadedUrls: string[];
  readonly sentRpcMessages: { name: string; payload: unknown }[];
  invokeRpcRequest<T = unknown>(method: string, params?: unknown): Promise<T>;
  simulateNavigate(url: string): void;
  simulateNewWindow(url: string): void;
  simulateBoundsChange(bounds: WindowBounds): void;
  simulateClose(): void;
}

export interface HeadlessDesktopTray extends DesktopTray {
  title: string;
  tooltip: string;
  image: string | null;
  menu: TrayMenuItem[];
  setMenuCalls: number;
  destroyed: boolean;
  simulateAction(actionId: string): void;
}

export interface HeadlessDesktopRuntime extends DesktopRuntime {
  readonly kind: "headless";
  resourcesDir: string | null;
  createWindow(options: WindowOptions): HeadlessDesktopWindow;
  createTray(options: TrayOptions): HeadlessDesktopTray;
  readonly windows: HeadlessDesktopWindow[];
  readonly trays: HeadlessDesktopTray[];
  readonly registeredShortcuts: Map<string, () => void>;
  readonly notificationsShown: NotificationPayload[];
  readonly openedExternalUrls: string[];
  sessionCookies: DesktopCookie[];
  quitCalled: boolean;
  quitAttempts: number;
  quitVetoCount: number;
  rejectShortcutRegistration: boolean;
  triggerShortcut(accelerator: string): boolean;
  /** Mirrors Electrobun's OS `open-url` deep-link dispatch. */
  simulateOpenUrl(url: string): void;
  /** Mirrors Electrobun's synchronous `before-quit` dispatch; returns `false` if vetoed. */
  triggerBeforeQuit(): boolean;
}

export function createHeadlessDesktopRuntime(): HeadlessDesktopRuntime {
  const windows: HeadlessDesktopWindow[] = [];
  const trays: HeadlessDesktopTray[] = [];
  const registeredShortcuts = new Map<string, () => void>();
  const notificationsShown: NotificationPayload[] = [];
  const openedExternalUrls: string[] = [];
  const beforeQuitHandlers = new Set<(event: BeforeQuitEvent) => void>();
  const openUrlHandlers = new Set<(url: string) => void>();

  const dispatchBeforeQuit = (): boolean => {
    const event: BeforeQuitEvent = {};
    for (const handler of [...beforeQuitHandlers]) {
      handler(event);
    }
    if (event.response?.allow === false) {
      runtime.quitVetoCount++;
      return false;
    }
    return true;
  };

  const runtime: HeadlessDesktopRuntime = {
    kind: "headless",
    resourcesDir: null,
    windows,
    trays,
    registeredShortcuts,
    notificationsShown,
    openedExternalUrls,
    sessionCookies: [],
    quitCalled: false,
    quitAttempts: 0,
    quitVetoCount: 0,
    rejectShortcutRegistration: false,

    createWindow(options: WindowOptions): HeadlessDesktopWindow {
      let currentUrl = options.url;
      const closeHandlers = new Set<() => void>();
      const navigateHandlers = new Set<(url: string) => void>();
      const newWindowHandlers = new Set<(url: string) => void>();
      const boundsHandlers = new Set<(bounds: WindowBounds) => void>();

      const win: HeadlessDesktopWindow = {
        options,
        sandbox: options.sandbox ?? true,
        allowedProtocols: {
          views: options.allowedProtocols?.views ?? false,
          appData: options.allowedProtocols?.appData ?? false,
        },
        navigationRules: options.navigationRules ? [...options.navigationRules] : null,
        title: options.title,
        visible: true,
        focused: true,
        closed: false,
        bounds: { ...options.frame },
        executedScripts: [],
        loadedUrls: [options.url],
        sentRpcMessages: [],
        show(): void {
          if (!win.closed) win.visible = true;
        },
        focus(): void {
          if (!win.closed) {
            win.visible = true;
            win.focused = true;
          }
        },
        hide(): void {
          win.visible = false;
          win.focused = false;
        },
        close(): void {
          if (win.closed) return;
          win.closed = true;
          win.visible = false;
          win.focused = false;
          for (const handler of closeHandlers) handler();
        },
        loadUrl(url: string): void {
          currentUrl = url;
          win.loadedUrls.push(url);
        },
        getUrl(): string {
          return currentUrl;
        },
        setTitle(title: string): void {
          win.title = title;
        },
        setNavigationRules(rules: readonly string[]): void {
          win.navigationRules = [...rules];
        },
        async executeJavaScript(script: string): Promise<void> {
          win.executedScripts.push(script);
        },
        sendRpcMessage(name: string, payload?: unknown): void {
          win.sentRpcMessages.push({ name, payload });
        },
        getBounds(): WindowBounds {
          return { ...win.bounds };
        },
        onBoundsChanged(handler: (bounds: WindowBounds) => void): () => void {
          boundsHandlers.add(handler);
          return () => {
            boundsHandlers.delete(handler);
          };
        },
        async invokeRpcRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
          if (win.sandbox) {
            throw new Error("RPC is disabled on sandboxed windows");
          }
          const handler = options.rpcHandlers?.requests?.[method];
          if (!handler) {
            throw new Error(`Unknown RPC request method: ${method}`);
          }
          return (await handler(params)) as T;
        },
        onClose(handler: () => void): () => void {
          closeHandlers.add(handler);
          return () => {
            closeHandlers.delete(handler);
          };
        },
        onNavigate(handler: (url: string) => void): () => void {
          navigateHandlers.add(handler);
          return () => {
            navigateHandlers.delete(handler);
          };
        },
        onNewWindow(handler: (url: string) => void): () => void {
          newWindowHandlers.add(handler);
          return () => {
            newWindowHandlers.delete(handler);
          };
        },
        simulateNavigate(url: string): void {
          currentUrl = url;
          for (const handler of navigateHandlers) handler(url);
        },
        simulateNewWindow(url: string): void {
          for (const handler of newWindowHandlers) handler(url);
        },
        simulateBoundsChange(bounds: WindowBounds): void {
          win.bounds = { ...bounds };
          for (const handler of boundsHandlers) handler({ ...bounds });
        },
        simulateClose(): void {
          win.close();
        },
      };

      windows.push(win);
      return win;
    },

    createTray(options: TrayOptions): HeadlessDesktopTray {
      const actionHandlers = new Set<(actionId: string) => void>();
      let lastMenuSignature = "";

      const tray: HeadlessDesktopTray = {
        title: options.title,
        tooltip: options.tooltip ?? "",
        image: options.image ?? null,
        menu: [],
        setMenuCalls: 0,
        destroyed: false,
        setTitle(title: string): void {
          if (!tray.destroyed) tray.title = title;
        },
        setTooltip(tooltip: string): void {
          if (!tray.destroyed) tray.tooltip = tooltip;
        },
        setMenu(items: readonly TrayMenuItem[]): void {
          if (tray.destroyed) return;
          const signature = JSON.stringify(items);
          if (signature === lastMenuSignature) return;
          lastMenuSignature = signature;
          tray.setMenuCalls++;
          tray.menu = items.map((item) => ({ ...item }));
        },
        onAction(handler: (actionId: string) => void): () => void {
          actionHandlers.add(handler);
          return () => {
            actionHandlers.delete(handler);
          };
        },
        destroy(): void {
          tray.destroyed = true;
          actionHandlers.clear();
        },
        simulateAction(actionId: string): void {
          if (tray.destroyed) return;
          for (const handler of actionHandlers) handler(actionId);
        },
      };

      trays.push(tray);
      return tray;
    },

    shortcuts: {
      register(accelerator: string, callback: () => void): boolean {
        if (runtime.rejectShortcutRegistration) return false;
        registeredShortcuts.set(accelerator, callback);
        return true;
      },
      unregister(accelerator: string): void {
        registeredShortcuts.delete(accelerator);
      },
      unregisterAll(): void {
        registeredShortcuts.clear();
      },
      isRegistered(accelerator: string): boolean {
        return registeredShortcuts.has(accelerator);
      },
    },

    notifications: {
      show(payload: NotificationPayload): void {
        notificationsShown.push({ ...payload });
      },
    },

    openExternal(url: string): boolean {
      if (!isAllowedExternalUrl(url)) return false;
      openedExternalUrls.push(url);
      return true;
    },

    getSessionCookies(): readonly DesktopCookie[] {
      return [...runtime.sessionCookies];
    },

    onBeforeQuit(handler: (event: BeforeQuitEvent) => void): () => void {
      beforeQuitHandlers.add(handler);
      return () => {
        beforeQuitHandlers.delete(handler);
      };
    },

    onOpenUrl(handler: (url: string) => void): () => void {
      openUrlHandlers.add(handler);
      return () => {
        openUrlHandlers.delete(handler);
      };
    },

    quit(): boolean {
      runtime.quitAttempts++;
      if (!dispatchBeforeQuit()) return false;
      runtime.quitCalled = true;
      return true;
    },

    triggerShortcut(accelerator: string): boolean {
      const handler = registeredShortcuts.get(accelerator);
      if (!handler) return false;
      handler();
      return true;
    },

    simulateOpenUrl(url: string): void {
      for (const handler of openUrlHandlers) handler(url);
    },

    triggerBeforeQuit(): boolean {
      return runtime.quit();
    },
  };

  return runtime;
}
