// Origin-checked desktop webview bridge scripts.
// Exposes only safe desktop host detection (`data-vanr-desktop="1"`, `window.__VANR_DESKTOP__`)
// and quick-open dispatch to the exact trusted Vanr origin, never leaking tokens or host APIs to
// untrusted origins.
import { isSameTrustedOrigin, validateServerUrl } from "./config.ts";

export type DesktopHostPlatform = "macos" | "linux" | "windows";

export interface DesktopBridgeScriptOptions {
  readonly serverUrl: string;
  readonly version: string;
  readonly platform?: NodeJS.Platform;
}

export function normalizeDesktopPlatform(platform: NodeJS.Platform = process.platform): DesktopHostPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/** Verifies whether `currentUrl` belongs to the exact trusted origin configured for the desktop shell. */
export function isTrustedBridgeUrl(currentUrl: string, trustedServerUrl: string): boolean {
  return isSameTrustedOrigin(currentUrl, trustedServerUrl);
}

/**
 * Generates an origin-guarded preload script for the native BrowserWindow.
 * On the trusted origin, marks `<html data-vanr-desktop="1" data-vanr-platform="...">` so Vanr's
 * tabbed workspace shell recognizes the native host and attaches a frozen `window.__VANR_DESKTOP__`
 * helper with zero host filesystem or secret access. On any other origin, does nothing.
 */
export function buildDesktopPreloadScript(options: DesktopBridgeScriptOptions): string {
  const normalizedServer = validateServerUrl(options.serverUrl);
  const trustedOrigin = new URL(normalizedServer).origin;
  const hostPlatform = normalizeDesktopPlatform(options.platform);
  const version = options.version.replace(/[\r\n]/g, "").slice(0, 64);

  return `(() => {
  const TRUSTED_ORIGIN = ${JSON.stringify(trustedOrigin)};
  if (typeof window === "undefined" || !window.location || window.location.origin !== TRUSTED_ORIGIN) {
    return;
  }
  const applyHostAttributes = () => {
    const root = typeof document !== "undefined" ? document.documentElement : null;
    if (!root) return false;
    root.setAttribute("data-vanr-desktop", "1");
    root.setAttribute("data-vanr-platform", ${JSON.stringify(hostPlatform)});
    return true;
  };
  if (!applyHostAttributes() && typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("DOMContentLoaded", applyHostAttributes, { once: true });
  }
  const capabilities = Object.freeze(["quick-open", "tray", "notifications", "embedded-runner"]);
  const bridge = Object.freeze({
    isDesktop: true,
    version: ${JSON.stringify(version)},
    platform: ${JSON.stringify(hostPlatform)},
    capabilities,
    onQuickOpen(listener) {
      if (typeof listener !== "function" || typeof window.addEventListener !== "function") {
        return () => {};
      }
      const handler = () => listener();
      window.addEventListener("vanr:desktop-quick-open", handler);
      return () => window.removeEventListener("vanr:desktop-quick-open", handler);
    },
  });
  Object.defineProperty(window, "__VANR_DESKTOP__", {
    value: bridge,
    writable: false,
    configurable: false,
    enumerable: true,
  });
})();`;
}

/**
 * Generates an origin-guarded script that opens Vanr's quick-open command palette inside the active window.
 * Emits both the `vanr:desktop-quick-open` custom event and a standard `Mod+K` keydown event so Vanr's
 * workspace frame command palette responds without extra web-app coupling.
 */
export function buildQuickOpenDispatchScript(options: {
  readonly serverUrl: string;
  readonly platform?: NodeJS.Platform;
}): string {
  const normalizedServer = validateServerUrl(options.serverUrl);
  const trustedOrigin = new URL(normalizedServer).origin;
  const isMac = normalizeDesktopPlatform(options.platform) === "macos";

  return `(() => {
  const TRUSTED_ORIGIN = ${JSON.stringify(trustedOrigin)};
  if (typeof window === "undefined" || !window.location || window.location.origin !== TRUSTED_ORIGIN) {
    return;
  }
  if (typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("vanr:desktop-quick-open"));
  }
  if (typeof KeyboardEvent === "function" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      metaKey: ${JSON.stringify(isMac)},
      ctrlKey: ${JSON.stringify(!isMac)},
      bubbles: true,
      cancelable: true,
    }));
  }
})();`;
}
