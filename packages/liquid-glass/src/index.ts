import { useSyncExternalStore } from "react";

type RootSubscription = {
  listeners: Set<() => void>;
  observer: MutationObserver;
};

const glassRoots = new WeakMap<Element, RootSubscription>();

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
  const root = document.documentElement;
  let entry = glassRoots.get(root);
  if (!entry) {
    const listeners = new Set<() => void>();
    const observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-glass"],
    });
    entry = { listeners, observer };
    glassRoots.set(root, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.observer.disconnect();
      glassRoots.delete(root);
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
