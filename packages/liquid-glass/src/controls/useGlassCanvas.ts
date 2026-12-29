"use client";

// Registers a canvas with the shared glass renderer. Exits silently when WebGL2 is unavailable
// or `data-glass="off"` is active so the CSS fallback stays intact with zero warnings.
// MIT — https://github.com/bilalgursen/liquid-glass (commit 81a9f3aa)

import { useCallback, useEffect, useRef } from "react";
import { useGlassEnabled } from "../index.ts";
import type { GlassViewHandle, GlassViewSpec, GlassViewStats } from "./runtime.ts";

let webgl2Probe: { getContext: typeof HTMLCanvasElement.prototype.getContext; ok: boolean } | null = null;
const rootStyleRoots = new WeakMap<Element, { listeners: Set<() => void>; observer: MutationObserver }>();

function subscribeRootStyle(listener: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const root = document.documentElement;
  let entry = rootStyleRoots.get(root);
  if (!entry) {
    const listeners = new Set<() => void>();
    const observer = new MutationObserver(() => {
      for (const fn of listeners) fn();
    });
    observer.observe(root, { attributes: true, attributeFilter: ["style"] });
    entry = { listeners, observer };
    rootStyleRoots.set(root, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.observer.disconnect();
      rootStyleRoots.delete(root);
    }
  };
}

function supportsWebGL2(): boolean {
  if (typeof document === "undefined") return false;
  const getContext = HTMLCanvasElement.prototype.getContext;
  if (webgl2Probe && webgl2Probe.getContext === getContext) return webgl2Probe.ok;
  let ok = false;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2");
    ok = gl !== null;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    ok = false;
  }
  webgl2Probe = { getContext, ok };
  return ok;
}

export type UseGlassCanvasSpec = GlassViewSpec & {
  disabled?: boolean;
  /**
   * Reactive values read by `step`/`draw` that should trigger a repaint when they change
   * (for example checked, indeterminate, or invalid state). Omitting `deps` repaints on
   * every render so callers that do not declare dependencies stay safe.
   */
  deps?: readonly unknown[];
};

/**
 * Registers a canvas with the shared glass renderer. The spec is read fresh every
 * frame, so callers keep animation state in refs and simply return a new spec.
 */
export function useGlassCanvas(spec: UseGlassCanvasSpec) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const specRef = useRef(spec);
  specRef.current = spec;
  const handle = useRef<GlassViewHandle | null>(null);
  const glassEnabled = useGlassEnabled();
  const effectiveDisabled = spec.disabled === true || !glassEnabled;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || effectiveDisabled || !supportsWebGL2()) return;
    let disposed = false;
    const unsubscribeRootStyle = subscribeRootStyle(() => {
      handle.current?.invalidate();
    });
    // The renderer loads lazily: it is the control's own chunk, fetched when one is on the page.
    import("./runtime.ts")
      .then(({ getGlassRuntime }) => getGlassRuntime())
      .then((runtime) => (runtime ? runtime.createView(canvas, () => specRef.current) : null))
      .then((view) => {
        if (!view) return;
        if (disposed) view.dispose();
        else handle.current = view;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unsubscribeRootStyle();
      handle.current?.dispose();
      handle.current = null;
    };
  }, [effectiveDisabled]);

  const deps = spec.deps;
  const depsVersion = useRef(0);
  const prevDeps = useRef<readonly unknown[] | undefined>(undefined);
  const prev = prevDeps.current;
  if (!deps || !prev || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]))) {
    depsVersion.current += 1;
    prevDeps.current = deps;
  }

  const version = depsVersion.current;
  const paintKey = `${spec.width}|${spec.height}|${spec.unit}|${spec.fgUnderLens}|${spec.cursorLight}|${spec.alwaysRender}|${effectiveDisabled}|${version}`;
  const prevPaintKey = useRef<string | null>(null);
  useEffect(() => {
    if (prevPaintKey.current === paintKey) return;
    prevPaintKey.current = paintKey;
    handle.current?.invalidate();
  }, [paintKey]);

  const invalidate = useCallback(() => handle.current?.invalidate(), []);
  /** Running totals of GPU passes for this canvas (zero until the renderer is up). */
  const stats = useCallback((): GlassViewStats => handle.current?.stats() ?? { renders: 0, ms: 0 }, []);
  return { canvasRef, invalidate, stats };
}
