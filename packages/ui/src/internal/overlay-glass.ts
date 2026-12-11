import type { GlassOptics } from "../liquid-glass/index.ts";

/**
 * Shared frosted glass optics for floating overlays (Dialog, Popover, Menu, Select, Toast,
 * floating Drawer, FloatingPanel). Keeps `light: 0`, `mirror: 0`, and `shadow: 0` so overlays
 * rely on Vanr's own CSS drop shadows and avoid per-frame surroundings captures.
 */
export const OVERLAY_GLASS_OPTICS: GlassOptics = {
  bendMode: "radial",
  tintColor: "var(--vr-bg-overlay)",
  borderColor: "var(--vr-line)",
  borderAlpha: 0.72,
  borderWidth: 1,
  frostMix: 0.89,
  frostEdge: 1.15,
  saturation: 1.4,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0.06,
  magnify: 0,
  light: 0,
  mirror: 0,
  cursorLight: false,
  shadow: 0,
  dark: {
    tint: 0.84,
    tintColor: "var(--vr-bg-overlay)",
    borderColor: "#ffffff",
    borderAlpha: 0.22,
  },
};
