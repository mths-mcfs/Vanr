// Ambient TypeScript declarations for Electrobun 2.0.8 main and browser SDKs.
// Mirrors `.hutch/devkit/api/sdks/main/index.ts` and `.hutch/devkit/api/browser/index.ts`
// so `bun run typecheck` and headless CI pass cleanly without projecting `.hutch/devkit`.

declare module "electrobun/main" {
  export interface ElectrobunEvent<DataType = unknown, ResponseType = unknown> {
    name: string;
    data: DataType;
    response: ResponseType | undefined;
    responseWasSet: boolean;
  }

  export interface Cookie {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: "no_restriction" | "lax" | "strict";
    expirationDate?: number;
  }

  export interface CookieFilter {
    url?: string;
    name?: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    session?: boolean;
  }

  export type MenuItemConfig =
    | { type: "divider" | "separator" }
    | {
        type?: "normal";
        label: string;
        action?: string;
        data?: unknown;
        enabled?: boolean;
        checked?: boolean;
        hidden?: boolean;
        tooltip?: string;
        submenu?: MenuItemConfig[];
      };

  export interface NotificationOptions {
    title: string;
    body?: string;
    subtitle?: string;
    silent?: boolean;
  }

  export interface ElectrobunRPCInstance {
    send?: Record<string, (payload?: unknown) => void>;
    request?: Record<string, (params?: unknown) => Promise<unknown>>;
    setTransport(transport: unknown): void;
  }

  export class BrowserView {
    id: number;
    url: string | null;
    navigationRules: string | null;
    sandbox: boolean;
    rpc: ElectrobunRPCInstance | undefined;
    loadURL(url: string): void;
    executeJavascript(js: string): void;
    setNavigationRules(rules: string[]): void;
    on(name: string, handler: (event: ElectrobunEvent<{ detail: unknown }>) => void): void;
    static defineRPC(config: {
      handlers: {
        requests?: Record<string, (params?: unknown) => unknown>;
        messages?: Record<string, (payload?: unknown) => void>;
      };
    }): ElectrobunRPCInstance;
  }

  export class BrowserWindow {
    id: number;
    title: string;
    url: string | null;
    webviewId: number;
    readonly webview: BrowserView | undefined;
    constructor(options?: Record<string, unknown>);
    setTitle(title: string): void;
    close(): void;
    show(): void;
    hide(): void;
    activate(): void;
    focus(): void;
    minimize(): void;
    getFrame?(): { x?: number; y?: number; width: number; height: number };
    getBounds?(): { x?: number; y?: number; width: number; height: number };
    on(name: string, handler: (event: ElectrobunEvent) => void): void;
    off?(name: string, handler: (event: ElectrobunEvent) => void): void;
  }

  export class Tray {
    id: number;
    title: string;
    constructor(options?: {
      title?: string;
      image?: string;
      template?: boolean;
      width?: number;
      height?: number;
    });
    setTitle(title: string): void;
    setImage(imgPath: string): void;
    setMenu(menu: MenuItemConfig[]): void;
    on(name: "tray-clicked", handler: (event: ElectrobunEvent<{ action?: string }>) => void): void;
    remove(): void;
  }

  export const GlobalShortcut: {
    register(accelerator: string, callback: () => void): boolean;
    unregister(accelerator: string): boolean;
    unregisterAll(): void;
    isRegistered(accelerator: string): boolean;
  };

  export const Utils: {
    openExternal(url: string): boolean;
    showNotification(options: NotificationOptions): string;
    quit(code?: number): boolean;
  };

  export const Session: {
    readonly defaultSession: {
      readonly partition: string;
      readonly cookies: {
        get(filter?: CookieFilter): Cookie[];
      };
    };
  };

  export const PATHS: {
    readonly RESOURCES_FOLDER: string;
    readonly VIEWS_FOLDER: string;
  };

  export interface ElectrobunEventEmitterLike {
    on(event: string, listener: (ev: ElectrobunEvent) => void): void;
    off(event: string, listener: (ev: ElectrobunEvent) => void): void;
  }

  const Electrobun: {
    BrowserWindow: typeof BrowserWindow;
    BrowserView: typeof BrowserView;
    Tray: typeof Tray;
    GlobalShortcut: typeof GlobalShortcut;
    Utils: typeof Utils;
    Session: typeof Session;
    PATHS: typeof PATHS;
    events: ElectrobunEventEmitterLike;
  };

  export default Electrobun;
}

declare module "electrobun/view" {
  export interface WebviewRPCInstance {
    send: Record<string, (payload?: unknown) => void>;
    request: Record<string, (params?: unknown) => Promise<unknown>>;
    setTransport(transport: unknown): void;
  }

  export class Electroview {
    rpc?: WebviewRPCInstance;
    constructor(config: { rpc: WebviewRPCInstance });
    static defineRPC(config: {
      handlers: {
        requests?: Record<string, (params?: unknown) => unknown>;
        messages?: Record<string, (payload?: unknown) => void>;
      };
    }): WebviewRPCInstance;
  }

  const ElectrobunBrowser: {
    Electroview: typeof Electroview;
  };

  export default ElectrobunBrowser;
}
