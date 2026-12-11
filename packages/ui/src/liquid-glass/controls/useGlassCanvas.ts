"use client";

// Registers a canvas with the shared glass renderer. Exits silently when WebGL2 is unavailable
// or `data-glass="off"` is active so the CSS fallback stays intact with zero warnings.
// MIT — https://github.com/bilalgursen/liquid-glass (commit 81a9f3aa)

import { useCallback, useEffect, useRef } from "react";
import { useGlassEnabled } from "../index.ts";
import type { GlassViewHandle, GlassViewSpec, GlassViewStats } from "./runtime.ts";

let webgl2Available: boolean | null = null;

function supportsWebGL2(): boolean {
  if (typeof document === "undefined") return false;
  if (webgl2Available !== null) return webgl2Available;
  try {
    const probe = document.createElement("canvas");
    const gl = probe.getContext("webgl2");
    webgl2Available = gl !== null;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    webgl2Available = false;
  }
  return webgl2Available;
}

export type UseGlassCanvasSpec = GlassViewSpec & {
  disabled?: boolean;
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
      handle.current?.dispose();
      handle.current = null;
    };
  }, [effectiveDisabled]);

  // Any React render (new props, theme, size) repaints once.
  useEffect(() => {
    handle.current?.invalidate();
  });

  const invalidate = useCallback(() => handle.current?.invalidate(), []);
  /** Running totals of GPU passes for this canvas (zero until the renderer is up). */
  const stats = useCallback((): GlassViewStats => handle.current?.stats() ?? { renders: 0, ms: 0 }, []);
  return { canvasRef, invalidate, stats };
}
