// Origin-checked desktop webview bridge scripts, native Electrobun navigation rules, and
// external-link URL validation.
// Remote Vanr workspace pages run sandboxed with strict last-match navigation rules locked to the
// exact trusted Vanr origin; local setup/pairing views are locked to `views://setup/*`.
import { isLoopbackHost, isSameTrustedOrigin, validateServerUrl } from "./config.ts";

export type DesktopHostPlatform = "macos" | "linux" | "windows";

export const SETUP_VIEW_URL = "views://setup/index.html";
export const SETUP_VIEW_NAVIGATION_RULES: readonly string[] = ["^*", "views://setup/*"];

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
 * Validates whether a URL is safe to hand to the OS default browser (`Utils.openExternal`).
 * Permits only `https:` (or exact loopback `http:`) without embedded credentials or control chars.
 */
export function isAllowedExternalUrl(candidateUrl: string): boolean {
  if (typeof candidateUrl !== "string") return false;
  for (let i = 0; i < candidateUrl.length; i++) {
    const code = candidateUrl.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const trimmed = candidateUrl.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) return false;

  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd > 0) {
    const after = trimmed.slice(schemeEnd + 3);
    const authorityEnd = after.search(/[/?#]/);
    const authority = authorityEnd >= 0 ? after.slice(0, authorityEnd) : after;
    if (authority.includes("@")) return false;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") return isLoopbackHost(parsed.hostname);
    return false;
  } catch {
    return false;
  }
}

/**
 * Builds native Electrobun 2.x last-match navigation rules (`["^*", ...]`) restricting a remote
 * workspace webview strictly to the configured trusted Vanr origin (and optional explicit origins).
 */
export function buildWebviewNavigationRules(options: {
  readonly serverUrl: string;
  readonly extraAllowedOrigins?: readonly string[];
}): string[] {
  const origins = new Set<string>();
  origins.add(new URL(validateServerUrl(options.serverUrl)).origin);

  for (const extra of options.extraAllowedOrigins ?? []) {
    origins.add(new URL(validateServerUrl(extra)).origin);
  }

  // Deny everything by default (`^*`), then allow only exact origin forms (no suffix spoofing).
  const rules: string[] = ["^*"];
  for (const origin of origins) {
    rules.push(origin, `${origin}/*`, `${origin}?*`, `${origin}#*`);
  }
  return rules;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Evaluates Electrobun's last-match navigation rule dialect (`^` negation + `*` wildcard). */
export function matchesNavigationRules(url: string, rules: readonly string[]): boolean {
  if (rules.length === 0) return true;
  let allowed = true;
  for (const rule of rules) {
    const negated = rule.startsWith("^");
    const pattern = negated ? rule.slice(1) : rule;
    if (wildcardToRegExp(pattern).test(url)) {
      allowed = !negated;
    }
  }
  return allowed;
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
