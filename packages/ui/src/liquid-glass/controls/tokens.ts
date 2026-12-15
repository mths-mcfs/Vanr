// Theme colors shared by every canvas glass control; light/dark match the hero slider.
// MIT — https://github.com/bilalgursen/liquid-glass (commit 81a9f3aa)

export type GlassThemeName = "light" | "dark";

export type GlassTokens = {
  /** Page color the glass refracts where nothing is drawn beneath it. */
  surface: string;
  track: string;
  accent: string;
  accentDeep: string;
  frostCenter: string;
  frostEdge: string;
  text: string;
  textMuted: string;
  well: string;
};

export const glassTokens: Record<GlassThemeName, GlassTokens> = {
  light: {
    surface: "#dedfe2",
    track: "#c6c5c9",
    accent: "#3291FF",
    accentDeep: "#02458f",
    frostCenter: "#f9fafc",
    frostEdge: "#e2e4e9",
    text: "#1d1d1f",
    textMuted: "#6e6e75",
    well: "rgba(0, 0, 0, 0.055)",
  },
  dark: {
    surface: "#17181c",
    track: "#34353b",
    accent: "#3291FF",
    accentDeep: "#02458f",
    frostCenter: "#2a2c31",
    frostEdge: "#1c1d21",
    text: "#f5f5f7",
    textMuted: "#8d8d95",
    well: "rgba(255, 255, 255, 0.06)",
  },
};

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const n = Number.parseInt(h.length === 3 ? h.replace(/./g, "$&$&") : h.slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_RE =
  /^rgba?\(\s*([\d.]+)(%?)\s*[,\s]\s*([\d.]+)(%?)\s*[,\s]\s*([\d.]+)(%?)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/i;
const LIGHT_DARK_RE = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/i;

/** Parses hex or computed `rgb(...)` / `rgba(...)` strings into 0..1 RGB channels. */
export function parseCssRgb(css: string): [number, number, number] | null {
  const value = css.trim();
  if (!value) return null;
  if (HEX_RE.test(value)) {
    const h = value.slice(1);
    if (h.length === 8 && Number.parseInt(h.slice(6, 8), 16) === 0) return null;
    return hexToRgb(value);
  }
  const m = value.match(RGB_RE);
  if (!m) return null;
  if (m[7] !== undefined) {
    const alpha = m[8] === "%" ? Number.parseFloat(m[7]) / 100 : Number.parseFloat(m[7]);
    if (Number.isNaN(alpha) || alpha <= 0) return null;
  }
  const ch = (raw: string | undefined, pct: string | undefined) => {
    const n = Number.parseFloat(raw ?? "0");
    if (Number.isNaN(n)) return 0;
    return Math.max(0, Math.min(1, pct === "%" ? n / 100 : n / 255));
  };
  return [ch(m[1], m[2]), ch(m[3], m[4]), ch(m[5], m[6])];
}

function unwrapLightDark(css: string, theme: GlassThemeName): string {
  const match = css.trim().match(LIGHT_DARK_RE);
  if (!match) return css.trim();
  return (theme === "dark" ? match[2] : match[1])?.trim() ?? "";
}

function activeThemeFor(contextEl: Element | null | undefined, fallback?: GlassThemeName): GlassThemeName {
  const scoped = contextEl?.closest("[data-theme]")?.getAttribute("data-theme");
  if (scoped === "dark" || scoped === "light") return scoped;
  if (typeof document !== "undefined") {
    const rootTheme = document.documentElement.getAttribute("data-theme");
    if (rootTheme === "dark" || rootTheme === "light") return rootTheme;
    if (document.documentElement.classList.contains("dark")) return "dark";
    if (contextEl?.isConnected) {
      const scheme = getComputedStyle(contextEl).colorScheme.trim();
      if (scheme === "dark" || scheme === "light") return scheme;
    }
  }
  if (fallback !== undefined) return fallback;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/**
 * Resolves any CSS color or custom property (including `--vr-*` tokens using `light-dark(...)`)
 * via computed styles, avoiding DOM probe mutations when the token already resolves to hex/rgb
 * or a direct `light-dark(...)` pair.
 */
export function resolveCssColor(value: string, contextEl?: Element | null, theme?: GlassThemeName): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (parseCssRgb(trimmed)) return trimmed;

  const isVarName = trimmed.startsWith("--");
  const varMatch = isVarName ? trimmed : trimmed.match(/^var\(\s*(--[\w-]+)\s*\)$/)?.[1];

  if (typeof document !== "undefined") {
    if (varMatch) {
      const elRaw = contextEl ? getComputedStyle(contextEl).getPropertyValue(varMatch).trim() : "";
      const raw =
        elRaw ||
        (!contextEl || contextEl.isConnected
          ? getComputedStyle(document.documentElement).getPropertyValue(varMatch).trim()
          : "");
      if (raw) {
        if (parseCssRgb(raw)) return raw;
        if (LIGHT_DARK_RE.test(raw)) {
          const unwrapped = unwrapLightDark(raw, activeThemeFor(contextEl, theme));
          if (parseCssRgb(unwrapped)) return unwrapped;
        }
      }
    } else if (LIGHT_DARK_RE.test(trimmed)) {
      const unwrapped = unwrapLightDark(trimmed, activeThemeFor(contextEl, theme));
      if (parseCssRgb(unwrapped)) return unwrapped;
    }
  }

  const cssExpr = isVarName ? `var(${trimmed})` : trimmed;

  if (typeof document !== "undefined" && document.body) {
    const probe = document.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText =
      "position:fixed;width:0;height:0;visibility:hidden;pointer-events:none;background-color:transparent;";
    const scopedTheme = contextEl?.closest("[data-theme]")?.getAttribute("data-theme");
    if (scopedTheme) probe.setAttribute("data-theme", scopedTheme);
    const scopedAccent = contextEl?.closest("[data-accent]")?.getAttribute("data-accent");
    if (scopedAccent) probe.setAttribute("data-accent", scopedAccent);
    probe.style.backgroundColor = cssExpr;
    document.body.appendChild(probe);
    const computed = getComputedStyle(probe).backgroundColor.trim();
    probe.remove();

    if (computed && parseCssRgb(computed)) return computed;
    if (computed && LIGHT_DARK_RE.test(computed)) {
      const unwrapped = unwrapLightDark(computed, activeThemeFor(contextEl, theme));
      if (parseCssRgb(unwrapped)) return unwrapped;
    }

    // Environments without native `light-dark()` resolution (e.g. Happy DOM): read the custom property
    // and pick the active branch rather than falling back to black.
    if (varMatch) {
      const raw =
        (contextEl ? getComputedStyle(contextEl).getPropertyValue(varMatch).trim() : "") ||
        getComputedStyle(document.documentElement).getPropertyValue(varMatch).trim();
      if (raw) {
        const unwrapped = unwrapLightDark(raw, activeThemeFor(contextEl, theme));
        if (parseCssRgb(unwrapped)) return unwrapped;
      }
    }
  }

  if (LIGHT_DARK_RE.test(trimmed)) {
    const unwrapped = unwrapLightDark(trimmed, theme ?? "light");
    if (parseCssRgb(unwrapped)) return unwrapped;
  }

  return "";
}

/** Resolves a CSS color or `--vr-*` token to 0..1 RGB channels, falling back safely without turning black. */
export function cssColorToRgb(
  value: string,
  fallback: string,
  contextEl?: Element | null,
  theme: GlassThemeName = "light",
): [number, number, number] {
  const direct = parseCssRgb(value);
  if (direct) return direct;
  const resolved = resolveCssColor(value, contextEl, theme);
  const parsed = parseCssRgb(resolved);
  if (parsed) return parsed;
  return parseCssRgb(fallback) ?? hexToRgb(fallback);
}
