// Strongly typed desktop runtime contracts with a dynamic Electrobun 2.x loader and a headless
// in-memory runtime for CI and unit tests.
// Avoids static top-level imports of "electrobun" or "electrobun/main" so typecheck and headless
// bun test pass cleanly before Hutch projects .hutch/devkit.
import type { WindowBounds } from "./config.ts";
import type { ShortcutBackend } from "./hotkeys.ts";
import type { NotificationBackend, NotificationPayload } from "./notifications.ts";

export type TitleBarStyle = "default" | "hidden" | "hiddenInset";

export interface WindowOptions {
  readonly title: string;
  readonly url: string;
  readonly frame: WindowBounds;
  readonly titleBarStyle?: TitleBarStyle;
  readonly preloadScript?: string;
}

export interface DesktopWindow {
  show(): void;
  focus(): void;
  hide(): void;
  close(): void;
  loadUrl(url: string): void;
  getUrl(): string;
  setTitle(title: string): void;
  executeJavaScript(script: string): Promise<void>;
  onClose(handler: () => void): () => void;
  onNavigate(handler: (url: string) => void): () => void;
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

export interface DesktopRuntime {
  readonly kind: "electrobun" | "headless";
  createWindow(options: WindowOptions): DesktopWindow;
  createTray(options: TrayOptions): DesktopTray;
  readonly shortcuts: DesktopShortcutManager;
  readonly notifications: DesktopNotifier;
  onBeforeQuit(handler: () => void | Promise<void>): () => void;
  quit(): void;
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

interface RawElectrobunWebview {
  loadURL?(url: string): void;
  executeJavascript?(script: string): unknown;
  executeJavaScript?(script: string): unknown;
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
}

interface RawElectrobunWindow {
  webview?: RawElectrobunWebview;
  show?(): void;
  focus?(): void;
  hide?(): void;
  minimize?(): void;
  close?(): void;
  setTitle?(title: string): void;
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
}

interface RawElectrobunTray {
  setTitle?(title: string): void;
  setTooltip?(tooltip: string): void;
  setMenu?(
    items: readonly {
      type: "normal" | "divider";
      label?: string;
      action?: string;
      enabled?: boolean;
      checked?: boolean;
    }[],
  ): void;
  on?(event: string, listener: (ev?: unknown) => void): void;
  off?(event: string, listener: (ev?: unknown) => void): void;
  remove?(): void;
  destroy?(): void;
}

interface RawElectrobunGlobalShortcut {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  unregisterAll?(): void;
  isRegistered?(accelerator: string): boolean;
}

interface RawElectrobunUtils {
  showNotification?(payload: { title: string; subtitle?: string; body?: string }): void;
  quit?(): void;
}

interface RawElectrobunEvents {
  on?(event: string, listener: () => void | Promise<void>): void;
  off?(event: string, listener: () => void | Promise<void>): void;
}

export interface RawElectrobunModule {
  BrowserWindow?: new (options: Record<string, unknown>) => RawElectrobunWindow;
  Tray?: new (options: Record<string, unknown>) => RawElectrobunTray;
  GlobalShortcut?: RawElectrobunGlobalShortcut;
  Utils?: RawElectrobunUtils;
  default?: { events?: RawElectrobunEvents } & Partial<RawElectrobunModule>;
  events?: RawElectrobunEvents;
}

export type ModuleImporter = (specifier: string) => Promise<unknown>;

function extractNavigationUrl(event: unknown): string | null {
  if (typeof event === "string") return event;
  if (!event || typeof event !== "object") return null;
  const obj = event as Record<string, unknown>;
  if (typeof obj.url === "string") return obj.url;
  const data = obj.data;
  if (typeof data === "string") return data;
  if (data && typeof data === "object" && typeof (data as Record<string, unknown>).url === "string") {
    return (data as Record<string, unknown>).url as string;
  }
  return null;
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

function createElectrobunAdapter(mod: RawElectrobunModule): DesktopRuntime {
  const BrowserWindowCtor = mod.BrowserWindow ?? mod.default?.BrowserWindow;
  const TrayCtor = mod.Tray ?? mod.default?.Tray;
  const GlobalShortcut = mod.GlobalShortcut ?? mod.default?.GlobalShortcut;
  const Utils = mod.Utils ?? mod.default?.Utils;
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
    createWindow(options: WindowOptions): DesktopWindow {
      let currentUrl = options.url;
      const closeHandlers = new Set<() => void>();
      const navigateHandlers = new Set<(url: string) => void>();

      const rawWin = new BrowserWindowCtor({
        title: options.title,
        url: options.url,
        frame: {
          x: options.frame.x ?? 120,
          y: options.frame.y ?? 80,
          width: options.frame.width,
          height: options.frame.height,
        },
        ...(options.titleBarStyle ? { titleBarStyle: options.titleBarStyle } : {}),
      });

      const runJs = async (script: string): Promise<void> => {
        const exec = rawWin.webview?.executeJavascript ?? rawWin.webview?.executeJavaScript;
        if (typeof exec === "function") {
          await exec.call(rawWin.webview, script);
        }
      };

      const onCloseEvent = () => {
        for (const handler of closeHandlers) handler();
      };
      rawWin.on?.("close", onCloseEvent);

      const onNavEvent = (ev?: unknown) => {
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
        if (options.preloadScript) {
          void runJs(options.preloadScript).catch(() => {});
        }
      });
      rawWin.webview?.on?.("did-navigate", onNavEvent);

      return {
        show(): void {
          rawWin.show?.();
        },
        focus(): void {
          rawWin.focus?.();
        },
        hide(): void {
          if (typeof rawWin.hide === "function") rawWin.hide();
          else rawWin.minimize?.();
        },
        close(): void {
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
        executeJavaScript: runJs,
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

    onBeforeQuit(handler: () => void | Promise<void>): () => void {
      events?.on?.("before-quit", handler);
      return () => {
        events?.off?.("before-quit", handler);
      };
    },

    quit(): void {
      if (typeof Utils?.quit === "function") {
        Utils.quit();
      } else {
        process.exit(0);
      }
    },
  };
}

/**
 * Dynamically loads the Electrobun 2.x main-process runtime (`electrobun/main`, fallback `electrobun/bun`).
 * Uses a runtime specifier variable so static TypeScript analysis and headless CI tests do not fail
 * when `.hutch/devkit` has not been projected yet.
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
        return createElectrobunAdapter(mod);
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
  title: string;
  visible: boolean;
  focused: boolean;
  closed: boolean;
  readonly executedScripts: string[];
  simulateNavigate(url: string): void;
  simulateClose(): void;
}

export interface HeadlessDesktopTray extends DesktopTray {
  title: string;
  tooltip: string;
  menu: TrayMenuItem[];
  setMenuCalls: number;
  destroyed: boolean;
  simulateAction(actionId: string): void;
}

export interface HeadlessDesktopRuntime extends DesktopRuntime {
  readonly kind: "headless";
  createWindow(options: WindowOptions): HeadlessDesktopWindow;
  createTray(options: TrayOptions): HeadlessDesktopTray;
  readonly windows: HeadlessDesktopWindow[];
  readonly trays: HeadlessDesktopTray[];
  readonly registeredShortcuts: Map<string, () => void>;
  readonly notificationsShown: NotificationPayload[];
  quitCalled: boolean;
  rejectShortcutRegistration: boolean;
  triggerShortcut(accelerator: string): boolean;
  triggerBeforeQuit(): Promise<void>;
}

export function createHeadlessDesktopRuntime(): HeadlessDesktopRuntime {
  const windows: HeadlessDesktopWindow[] = [];
  const trays: HeadlessDesktopTray[] = [];
  const registeredShortcuts = new Map<string, () => void>();
  const notificationsShown: NotificationPayload[] = [];
  const beforeQuitHandlers = new Set<() => void | Promise<void>>();

  const runtime: HeadlessDesktopRuntime = {
    kind: "headless",
    windows,
    trays,
    registeredShortcuts,
    notificationsShown,
    quitCalled: false,
    rejectShortcutRegistration: false,

    createWindow(options: WindowOptions): HeadlessDesktopWindow {
      let currentUrl = options.url;
      const closeHandlers = new Set<() => void>();
      const navigateHandlers = new Set<(url: string) => void>();

      const win: HeadlessDesktopWindow = {
        options,
        title: options.title,
        visible: true,
        focused: true,
        closed: false,
        executedScripts: [],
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
        },
        getUrl(): string {
          return currentUrl;
        },
        setTitle(title: string): void {
          win.title = title;
        },
        async executeJavaScript(script: string): Promise<void> {
          win.executedScripts.push(script);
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
        simulateNavigate(url: string): void {
          currentUrl = url;
          for (const handler of navigateHandlers) handler(url);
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

    onBeforeQuit(handler: () => void | Promise<void>): () => void {
      beforeQuitHandlers.add(handler);
      return () => {
        beforeQuitHandlers.delete(handler);
      };
    },

    quit(): void {
      runtime.quitCalled = true;
    },

    triggerShortcut(accelerator: string): boolean {
      const handler = registeredShortcuts.get(accelerator);
      if (!handler) return false;
      handler();
      return true;
    },

    async triggerBeforeQuit(): Promise<void> {
      for (const handler of [...beforeQuitHandlers]) {
        await handler();
      }
    },
  };

  return runtime;
}
