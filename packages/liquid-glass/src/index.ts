import { useSyncExternalStore } from "react";

const glassListeners = new Set<() => void>();
let glassObserver: MutationObserver | null = null;

function readGlassEnabled(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.dataset.glass !== "off";
}

function getServerGlassEnabled(): boolean {
  return true;
}

function subscribeGlassEnabled(listener: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  glassListeners.add(listener);
  if (!glassObserver) {
    glassObserver = new MutationObserver(() => {
      for (const notify of glassListeners) notify();
    });
    glassObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-glass"],
    });
  }
  return () => {
    glassListeners.delete(listener);
    if (glassListeners.size === 0 && glassObserver) {
      glassObserver.disconnect();
      glassObserver = null;
    }
  };
}

/** Tracks `data-glass` on `<html>`. Defaults to enabled unless `data-glass="off"`. */
export function useGlassEnabled(): boolean {
  return useSyncExternalStore(subscribeGlassEnabled, readGlassEnabled, getServerGlassEnabled);
}

export {
  type GlassDroplet,
  GlassLayer,
  type GlassLayerProps,
  type GlassMaterial,
  type GlassOptics,
  GlassStyles,
} from "./glass-layer.tsx";
export { GlassLens, type GlassLensProps } from "./glass-lens.tsx";
