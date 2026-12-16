import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  beginDomSnapshotFrame,
  drawDom,
  invalidateDomSnapshotCache,
  resetDomSnapshotSvgProbeForTest,
} from "./dom-snapshot.ts";
import * as engineMod from "./engine.ts";
import { GlassLayer } from "./glass-layer.tsx";
import { GlassLens } from "./glass-lens.tsx";

type RecordedDraw = {
  kind: "fillRect" | "drawImage" | "clearRect" | "fill" | "stroke";
  source?: unknown;
  fillStyle?: string;
};

type FakeCtx2D = {
  canvas: HTMLCanvasElement;
  fillStyle: string;
  strokeStyle: string;
  globalAlpha: number;
  filter: string;
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  lineWidth: number;
  font: string;
  letterSpacing: string;
  direction: string;
  textAlign: string;
  textBaseline: string;
  draws: RecordedDraw[];
  getImageDataCalls: number;
  setTransform: (a?: number, b?: number, c?: number, d?: number, e?: number, f?: number) => void;
  getTransform: () => { a: number; b: number; c: number; d: number; e: number; f: number };
  translate: (x: number, y: number) => void;
  scale: (x: number, y: number) => void;
  save: () => void;
  restore: () => void;
  beginPath: () => void;
  rect: () => void;
  roundRect: () => void;
  clip: () => void;
  fill: () => void;
  stroke: () => void;
  moveTo: () => void;
  lineTo: () => void;
  setLineDash: () => void;
  clearRect: () => void;
  fillRect: () => void;
  drawImage: (source: unknown) => void;
  getImageData: () => { data: Uint8ClampedArray };
  measureText: () => { width: number; fontBoundingBoxAscent: number; fontBoundingBoxDescent: number };
  fillText: () => void;
};

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function createFakeCtx(
  canvas: HTMLCanvasElement,
  opts: {
    taintedSources?: Set<unknown>;
    taintSvg?: boolean;
    onGetImageData?: (source: unknown) => void;
  } = {},
): FakeCtx2D {
  let tx = 0;
  let ty = 0;
  let sx = 1;
  let sy = 1;
  const stack: Array<[number, number, number, number]> = [];
  let lastSource: unknown = null;
  let tainted = false;
  const ctx: FakeCtx2D = {
    canvas,
    fillStyle: "",
    strokeStyle: "",
    globalAlpha: 1,
    filter: "none",
    globalCompositeOperation: "source-over",
    imageSmoothingEnabled: true,
    lineWidth: 1,
    font: "",
    letterSpacing: "0px",
    direction: "ltr",
    textAlign: "left",
    textBaseline: "alphabetic",
    draws: [],
    getImageDataCalls: 0,
    setTransform(a = 1, _b = 0, _c = 0, d = 1, e = 0, f = 0) {
      sx = a;
      sy = d;
      tx = e;
      ty = f;
    },
    getTransform() {
      return { a: sx, b: 0, c: 0, d: sy, e: tx, f: ty };
    },
    translate(x: number, y: number) {
      tx += x * sx;
      ty += y * sy;
    },
    scale(x: number, y: number) {
      sx *= x;
      sy *= y;
    },
    save() {
      stack.push([sx, sy, tx, ty]);
    },
    restore() {
      const prev = stack.pop();
      if (prev) [sx, sy, tx, ty] = prev;
    },
    beginPath() {},
    rect() {},
    roundRect() {},
    clip() {},
    fill() {
      ctx.draws.push({ kind: "fill", fillStyle: ctx.fillStyle });
    },
    stroke() {
      ctx.draws.push({ kind: "stroke" });
    },
    moveTo() {},
    lineTo() {},
    setLineDash() {},
    clearRect() {
      ctx.draws.push({ kind: "clearRect" });
    },
    fillRect() {
      ctx.draws.push({ kind: "fillRect", fillStyle: ctx.fillStyle });
    },
    drawImage(source: unknown) {
      lastSource = source;
      if (opts.taintedSources?.has(source)) tainted = true;
      if (
        opts.taintSvg &&
        source instanceof HTMLImageElement &&
        source.src.startsWith("data:image/svg+xml")
      ) {
        tainted = true;
      }
      ctx.draws.push({ kind: "drawImage", source });
    },
    getImageData() {
      ctx.getImageDataCalls++;
      opts.onGetImageData?.(lastSource);
      if (tainted)
        throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
      return { data: new Uint8ClampedArray(4) };
    },
    measureText() {
      return { width: 10, fontBoundingBoxAscent: 10, fontBoundingBoxDescent: 2 };
    },
    fillText() {},
  };
  return ctx;
}

const CSS_DEFAULTS: Record<string, string> = {
  display: "block",
  position: "static",
  visibility: "visible",
  opacity: "1",
  backgroundColor: "rgba(0, 0, 0, 0)",
  backgroundImage: "none",
  backgroundAttachment: "scroll",
  backgroundClip: "border-box",
  borderWidth: "0px",
  borderTopLeftRadius: "0px",
  borderTopRightRadius: "0px",
  borderBottomRightRadius: "0px",
  borderBottomLeftRadius: "0px",
  overflow: "visible",
  overflowX: "visible",
  overflowY: "visible",
  transform: "none",
  filter: "none",
  backdropFilter: "none",
  isolation: "auto",
  zIndex: "auto",
  animationName: "none",
  clipPath: "none",
  maskImage: "none",
  webkitMaskImage: "none",
  contentVisibility: "visible",
  objectFit: "fill",
  objectPosition: "50% 50%",
  color: "rgb(0, 0, 0)",
  colorScheme: "light",
};

function withCssDefaults(style: CSSStyleDeclaration): CSSStyleDeclaration {
  return new Proxy(style, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value === "function") return value.bind(target);
      if ((value === "" || value === undefined) && typeof prop === "string" && prop in CSS_DEFAULTS) {
        return CSS_DEFAULTS[prop];
      }
      return value;
    },
  });
}

let origWindowGetComputedStyle: typeof window.getComputedStyle;

beforeAll(() => {
  GlobalRegistrator.register();
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  origWindowGetComputedStyle = window.getComputedStyle;
});

afterAll(async () => {
  window.getComputedStyle = origWindowGetComputedStyle;
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.innerHTML = "";
  resetDomSnapshotSvgProbeForTest();
  window.getComputedStyle = ((el: Element, pseudo?: string | null) =>
    withCssDefaults(origWindowGetComputedStyle.call(window, el, pseudo))) as typeof window.getComputedStyle;
});

afterEach(() => {
  window.getComputedStyle = origWindowGetComputedStyle;
});

describe("dom-snapshot isClean readback avoidance and Phase 3 taint guard", () => {
  let origGetContext: typeof HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    origGetContext = HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = origGetContext;
  });

  test("skips getImageData for data-glass-clean canvases while probing external canvases, images, and videos", () => {
    const taintedSources = new Set<unknown>();
    const probeCalls: unknown[] = [];

    const ctxMap = new WeakMap<HTMLCanvasElement, FakeCtx2D>();
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type !== "2d") return null;
      let ctx = ctxMap.get(this);
      if (!ctx) {
        ctx = createFakeCtx(this, {
          taintedSources,
          onGetImageData: (src) => probeCalls.push(src),
        });
        ctxMap.set(this, ctx);
      }
      return ctx as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;

    const container = document.createElement("div");
    container.getBoundingClientRect = () => makeRect(0, 0, 400, 400);
    document.body.append(container);

    // 1. Liquid Glass's own canvas marked data-glass-clean=""
    const ownCanvas = document.createElement("canvas");
    ownCanvas.width = 40;
    ownCanvas.height = 40;
    ownCanvas.setAttribute("data-glass-clean", "");
    ownCanvas.getBoundingClientRect = () => makeRect(10, 10, 40, 40);

    // 2. External clean canvas (no data-glass-clean)
    const extCleanCanvas = document.createElement("canvas");
    extCleanCanvas.width = 40;
    extCleanCanvas.height = 40;
    extCleanCanvas.getBoundingClientRect = () => makeRect(60, 10, 40, 40);

    // 3. External tainted canvas (no data-glass-clean, throws SecurityError on probe)
    const extTaintedCanvas = document.createElement("canvas");
    extTaintedCanvas.width = 40;
    extTaintedCanvas.height = 40;
    extTaintedCanvas.getBoundingClientRect = () => makeRect(110, 10, 40, 40);
    taintedSources.add(extTaintedCanvas);

    // 4. Cross-origin tainted <img> (even if data-glass-clean were set on <img>, MUST still probe!)
    const taintedImg = document.createElement("img");
    taintedImg.setAttribute("data-glass-clean", "");
    Object.defineProperties(taintedImg, {
      complete: { value: true, configurable: true },
      naturalWidth: { value: 32, configurable: true },
      naturalHeight: { value: 32, configurable: true },
      currentSrc: { value: "https://third-party.example/no-cors.png", configurable: true },
    });
    taintedImg.getBoundingClientRect = () => makeRect(160, 10, 32, 32);
    taintedSources.add(taintedImg);

    // 5. Same-origin / CORS clean <img>
    const cleanImg = document.createElement("img");
    Object.defineProperties(cleanImg, {
      complete: { value: true, configurable: true },
      naturalWidth: { value: 32, configurable: true },
      naturalHeight: { value: 32, configurable: true },
      currentSrc: { value: "https://same-origin.example/ok.png", configurable: true },
    });
    cleanImg.getBoundingClientRect = () => makeRect(200, 10, 32, 32);

    // 6. Tainted <video>
    const taintedVideo = document.createElement("video");
    Object.defineProperties(taintedVideo, {
      readyState: { value: 4, configurable: true },
      videoWidth: { value: 64, configurable: true },
      videoHeight: { value: 36, configurable: true },
      currentSrc: { value: "https://third-party.example/clip.mp4", configurable: true },
    });
    taintedVideo.getBoundingClientRect = () => makeRect(240, 10, 64, 36);
    taintedSources.add(taintedVideo);

    container.append(ownCanvas, extCleanCanvas, extTaintedCanvas, taintedImg, cleanImg, taintedVideo);

    const outCanvas = document.createElement("canvas");
    outCanvas.width = 400;
    outCanvas.height = 400;
    const outCtx = outCanvas.getContext("2d") as unknown as FakeCtx2D;

    drawDom(outCtx as unknown as CanvasRenderingContext2D, container, {
      origin: { left: 0, top: 0 },
    });

    // Own data-glass-clean canvas bypassed getImageData completely and was drawn.
    expect(probeCalls.includes(ownCanvas)).toBe(false);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === ownCanvas)).toBe(true);

    // External clean canvas & clean img were probed once and drawn.
    expect(probeCalls.filter((s) => s === extCleanCanvas).length).toBe(1);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === extCleanCanvas)).toBe(true);
    expect(probeCalls.filter((s) => s === cleanImg).length).toBe(1);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === cleanImg)).toBe(true);

    // Tainted external canvas, tainted <img> (despite data-glass-clean attr), and tainted <video>
    // all ran the first isClean probe and were NOT drawn onto the snapshot canvas!
    expect(probeCalls.filter((s) => s === extTaintedCanvas).length).toBe(1);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === extTaintedCanvas)).toBe(false);

    expect(probeCalls.filter((s) => s === taintedImg).length).toBe(1);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === taintedImg)).toBe(false);

    expect(probeCalls.filter((s) => s === taintedVideo).length).toBe(1);
    expect(outCtx.draws.some((d) => d.kind === "drawImage" && d.source === taintedVideo)).toBe(false);

    // Snapshot output canvas stayed untainted.
    expect(() => outCtx.getImageData()).not.toThrow();

    // Second pass reuses WeakMap verdicts without re-probing external media.
    const countBefore = probeCalls.length;
    drawDom(outCtx as unknown as CanvasRenderingContext2D, container, {
      origin: { left: 0, top: 0 },
    });
    expect(probeCalls.length).toBe(countBefore);
  });

  test("probes inline SVG taint capability once per session (svgClean) instead of per SVG element", () => {
    let svgProbeCount = 0;
    let taintSvg = false;
    const ctxMap = new WeakMap<HTMLCanvasElement, FakeCtx2D>();
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type !== "2d") return null;
      let ctx = ctxMap.get(this);
      if (!ctx) {
        ctx = createFakeCtx(this, {
          taintSvg,
          onGetImageData: (src) => {
            if (src instanceof HTMLImageElement && src.src.startsWith("data:image/svg+xml")) {
              svgProbeCount++;
            }
          },
        });
        ctxMap.set(this, ctx);
      }
      return ctx as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;

    // Make newly created SVG data-URL Images immediately loaded in happy-dom.
    const origImage = globalThis.Image;
    class InstantSvgImage extends origImage {
      override get complete() {
        return true;
      }
      override get naturalWidth() {
        return 16;
      }
      override get naturalHeight() {
        return 16;
      }
    }
    globalThis.Image = InstantSvgImage as unknown as typeof Image;

    try {
      const container = document.createElement("div");
      container.getBoundingClientRect = () => makeRect(0, 0, 200, 100);
      document.body.append(container);

      for (let i = 0; i < 4; i++) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.getBoundingClientRect = () => makeRect(i * 24, 10, 16, 16);
        container.append(svg);
      }

      const outCanvas = document.createElement("canvas");
      const outCtx = outCanvas.getContext("2d") as unknown as FakeCtx2D;
      drawDom(outCtx as unknown as CanvasRenderingContext2D, container, {
        origin: { left: 0, top: 0 },
      });

      // 4 distinct inline SVGs drawn, but only 1 session-level getImageData probe.
      expect(svgProbeCount).toBe(1);
      expect(outCtx.draws.filter((d) => d.kind === "drawImage").length).toBe(4);

      // Now verify tainted-SVG browser behavior with fresh SVGs: probes once, caches false, skips all SVGs.
      resetDomSnapshotSvgProbeForTest();
      svgProbeCount = 0;
      taintSvg = true;
      outCtx.draws.length = 0;
      const taintedContainer = document.createElement("div");
      taintedContainer.getBoundingClientRect = () => makeRect(0, 0, 200, 100);
      document.body.append(taintedContainer);
      for (let i = 0; i < 3; i++) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.getBoundingClientRect = () => makeRect(i * 24, 10, 16, 16);
        taintedContainer.append(svg);
      }
      drawDom(outCtx as unknown as CanvasRenderingContext2D, taintedContainer, {
        origin: { left: 0, top: 0 },
      });
      expect(svgProbeCount).toBe(1);
      expect(outCtx.draws.filter((d) => d.kind === "drawImage").length).toBe(0);
    } finally {
      globalThis.Image = origImage;
    }
  });
});

describe("dom-snapshot skip ordering and frame-scoped style/rect cache invalidation", () => {
  test("checks skip(el) before calling getComputedStyle or getBoundingClientRect in drawChildren", () => {
    const container = document.createElement("div");
    container.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
    const skipped = document.createElement("div");
    skipped.setAttribute("data-glass-skip", "");
    const kept = document.createElement("div");
    kept.style.backgroundColor = "rgb(255, 0, 0)";
    container.append(skipped, kept);
    document.body.append(container);

    let skippedStyleReads = 0;
    let skippedRectReads = 0;
    skipped.getBoundingClientRect = () => {
      skippedRectReads++;
      return makeRect(10, 10, 50, 50);
    };
    kept.getBoundingClientRect = () => makeRect(80, 10, 50, 50);

    const origGcs = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      if (el === skipped) skippedStyleReads++;
      return origGcs.call(window, el, pseudo);
    }) as typeof window.getComputedStyle;

    try {
      const canvas = document.createElement("canvas");
      const ctx = createFakeCtx(canvas);
      drawDom(ctx as unknown as CanvasRenderingContext2D, container, {
        origin: { left: 0, top: 0 },
        skip: (el) => el.hasAttribute("data-glass-skip"),
      });
      expect(skippedStyleReads).toBe(0);
      expect(skippedRectReads).toBe(0);
    } finally {
      window.getComputedStyle = origGcs;
    }
  });

  test("reuses frame-scoped style/rect cache across passes and invalidates when data-glass-ready toggles", () => {
    const container = document.createElement("div");
    container.getBoundingClientRect = () => makeRect(0, 0, 300, 200);
    const host = document.createElement("div");
    host.setAttribute("data-glass-host", "");
    host.style.backgroundColor = "rgb(200, 100, 50)";
    let hostRectReads = 0;
    let hostStyleReads = 0;
    host.getBoundingClientRect = () => {
      hostRectReads++;
      return makeRect(20, 20, 100, 40);
    };
    container.append(host);
    document.body.append(container);

    const origGcs = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const style = origGcs.call(window, el, pseudo);
      if (el === host) {
        hostStyleReads++;
        // Emulate `[data-glass-host][data-glass-ready] { background: transparent !important }`
        if (host.hasAttribute("data-glass-ready")) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === "backgroundColor") return "rgba(0, 0, 0, 0)";
              const v = Reflect.get(target, prop);
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
        }
      }
      return style;
    }) as typeof window.getComputedStyle;

    const endFrame = beginDomSnapshotFrame();
    try {
      const canvas = document.createElement("canvas");
      const ctx1 = createFakeCtx(canvas);
      const ctx2 = createFakeCtx(canvas);
      const ctx3 = createFakeCtx(canvas);

      // Pass 1 populates the frame cache and paints host's solid background.
      drawDom(ctx1 as unknown as CanvasRenderingContext2D, container, { origin: { left: 0, top: 0 } });
      expect(hostStyleReads).toBe(1);
      expect(hostRectReads).toBe(1);
      expect(ctx1.draws.some((d) => d.kind === "fill" && d.fillStyle === "rgb(200, 100, 50)")).toBe(true);

      // Pass 2 in the same frame hits the cache without re-reading style or rect.
      drawDom(ctx2 as unknown as CanvasRenderingContext2D, container, { origin: { left: 0, top: 0 } });
      expect(hostStyleReads).toBe(1);
      expect(hostRectReads).toBe(1);
      expect(ctx2.draws.some((d) => d.kind === "fill" && d.fillStyle === "rgb(200, 100, 50)")).toBe(true);

      // Toggle data-glass-ready and invalidate cache: Pass 3 must observe transparent background.
      host.dataset.glassReady = "";
      invalidateDomSnapshotCache();
      drawDom(ctx3 as unknown as CanvasRenderingContext2D, container, { origin: { left: 0, top: 0 } });
      expect(hostStyleReads).toBe(2);
      expect(hostRectReads).toBe(2);
      expect(ctx3.draws.some((d) => d.kind === "fill" && d.fillStyle === "rgb(200, 100, 50)")).toBe(false);
    } finally {
      endFrame();
      window.getComputedStyle = origGcs;
    }
  });
});

describe("GlassLayer scrollbox riding, unchanged backdrop skip, and IntersectionObserver re-entry", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
  let origIO: typeof globalThis.IntersectionObserver;
  let origRO: typeof globalThis.ResizeObserver;
  let engineSpy: ReturnType<typeof spyOn> | null = null;

  const views: engineMod.GlassView[] = [];
  const ioTargets = new Map<Element, (entries: IntersectionObserverEntry[]) => void>();
  const roTargets = new Map<Element, Set<() => void>>();

  beforeEach(() => {
    views.length = 0;
    ioTargets.clear();
    roTargets.clear();

    origGetContext = HTMLCanvasElement.prototype.getContext;
    origIO = globalThis.IntersectionObserver;
    origRO = globalThis.ResizeObserver;

    const ctxMap = new WeakMap<HTMLCanvasElement, FakeCtx2D>();
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type !== "2d") return null;
      let ctx = ctxMap.get(this);
      if (!ctx) {
        ctx = createFakeCtx(this);
        ctxMap.set(this, ctx);
      }
      return ctx as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext;

    globalThis.IntersectionObserver = class MockIO {
      private cb: (entries: IntersectionObserverEntry[]) => void;
      constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
        this.cb = cb;
      }
      observe(el: Element) {
        ioTargets.set(el, this.cb);
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    } as unknown as typeof IntersectionObserver;

    globalThis.ResizeObserver = class MockRO {
      private cb: () => void;
      private watched = new Set<Element>();
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.watched.add(el);
        let set = roTargets.get(el);
        if (!set) roTargets.set(el, (set = new Set()));
        set.add(this.cb);
      }
      disconnect() {
        for (const el of this.watched) roTargets.get(el)?.delete(this.cb);
        this.watched.clear();
      }
      unobserve(el: Element) {
        this.watched.delete(el);
        roTargets.get(el)?.delete(this.cb);
      }
    } as unknown as typeof ResizeObserver;

    engineSpy = spyOn(engineMod, "getGlassEngine").mockImplementation(
      () =>
        ({
          add: (v: engineMod.GlassView) => views.push(v),
          remove: (v: engineMod.GlassView) => {
            const idx = views.indexOf(v);
            if (idx >= 0) views.splice(idx, 1);
          },
          wake: () => {},
          resolveColor: (css: string) => engineMod.parseAbsoluteRgba(css) ?? [1, 1, 1, 1],
          light: () => {},
          lit: () => false,
          drive: () => {},
          invalidate: () => {},
        }) as unknown as ReturnType<typeof engineMod.getGlassEngine>,
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    engineSpy?.mockRestore();
    engineSpy = null;
    HTMLCanvasElement.prototype.getContext = origGetContext;
    globalThis.IntersectionObserver = origIO;
    globalThis.ResizeObserver = origRO;
  });

  function triggerIO(el: Element, isIntersecting: boolean) {
    const cb = ioTargets.get(el);
    expect(cb).toBeDefined();
    cb!([{ isIntersecting, target: el } as unknown as IntersectionObserverEntry]);
  }

  function triggerRO(el: Element) {
    const cbs = roTargets.get(el);
    expect(cbs && cbs.size > 0).toBe(true);
    for (const cb of cbs!) cb();
  }

  function setupScrollboxGeometry(
    scrollbox: HTMLElement,
    host: HTMLElement,
    state: { scrollTop: number; hostBaseTop: number },
  ) {
    Object.defineProperties(scrollbox, {
      clientWidth: { value: 400, configurable: true },
      clientHeight: { value: 300, configurable: true },
      scrollWidth: { value: 400, configurable: true },
      scrollHeight: { value: 1200, configurable: true },
      scrollLeft: { value: 0, configurable: true, writable: true },
      scrollTop: {
        get: () => state.scrollTop,
        set: (v: number) => {
          state.scrollTop = v;
        },
        configurable: true,
      },
    });
    scrollbox.getBoundingClientRect = () => makeRect(0, 0, 400, 300);
    Object.defineProperties(host, {
      offsetWidth: { value: 120, configurable: true },
      offsetHeight: { value: 40, configurable: true },
    });
    host.getBoundingClientRect = () => makeRect(40, state.hostBaseTop - state.scrollTop, 120, 40);
  }

  function makeBackTarget(w = 160, h = 100) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d") as unknown as FakeCtx2D;
    return { canvas, ctx };
  }

  test("marks GlassLayer and GlassLens canvases with data-glass-clean", async () => {
    await act(async () => {
      root!.render(
        React.createElement(
          "div",
          null,
          React.createElement(
            "button",
            { type: "button", "data-glass-host": "", id: "btn-host" },
            React.createElement(GlassLayer, { material: "clear" }),
          ),
          React.createElement(
            "div",
            { "data-glass-host": "", id: "lens-host", role: "radiogroup" },
            React.createElement(GlassLens, { value: "a" }),
          ),
        ),
      );
    });

    const layerCanvas = document.querySelector("#btn-host canvas");
    const lensCanvas = document.querySelector("#lens-host canvas");
    expect(layerCanvas?.hasAttribute("data-glass-clean")).toBe(true);
    expect(lensCanvas?.hasAttribute("data-glass-clean")).toBe(true);
  });

  test("rides opaque scrollbox without drawDom or redundant back.fillRect/drawImage, and invalidates on resize, mutation, and overlay", async () => {
    const state = { scrollTop: 0, hostBaseTop: 120 };
    await act(async () => {
      root!.render(
        React.createElement(
          "div",
          {
            id: "scrollbox",
            style: { overflowY: "auto", backgroundColor: "rgb(255, 255, 255)", opacity: "1" },
          },
          React.createElement("div", { id: "card", style: { backgroundColor: "rgb(240, 200, 120)" } }),
          React.createElement(
            "button",
            { type: "button", id: "host", "data-glass-host": "" },
            React.createElement(GlassLayer, { material: "clear" }),
          ),
        ),
      );
    });

    const scrollbox = document.getElementById("scrollbox") as HTMLElement;
    const host = document.getElementById("host") as HTMLElement;
    const card = document.getElementById("card") as HTMLElement;
    card.getBoundingClientRect = () => makeRect(20, 100 - state.scrollTop, 200, 80);
    setupScrollboxGeometry(scrollbox, host, state);

    expect(views.length).toBe(1);
    const view = views[0]!;
    view.canvas.width = 160;
    view.canvas.height = 100;

    // Initial IO entry: sampled is false -> sets dirty = true.
    triggerIO(host, true);
    expect(view.visible).toBe(true);
    expect(view.dirty).toBe(true);
    view.dirty = false;

    const back = makeBackTarget();
    const lens1 = view.lens(true)!;
    expect(lens1.refraction).toBeDefined();

    // First capture draws DOM and copies into back.
    const changed1 = lens1.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    expect(changed1).toBe(true);
    expect(back.ctx.draws.filter((d) => d.kind === "fillRect").length).toBe(1);
    expect(back.ctx.draws.filter((d) => d.kind === "drawImage").length).toBe(1);
    view.drawn?.();
    expect(host.hasAttribute("data-glass-ready")).toBe(true);

    // Scroll opaque scrollbox by +60px: host moves up by -60px -> rides!
    back.ctx.draws.length = 0;
    state.scrollTop = 60;
    scrollbox.dispatchEvent(new Event("scroll"));
    expect(view.repaint).toBe(true);
    expect(view.dirty).toBe(false);
    view.repaint = false;

    const lens2 = view.lens(false)!;
    const changed2 = lens2.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    expect(changed2).toBe(false);
    // Unchanged backdrop frame skipped both back.fillRect and back.drawImage!
    expect(back.ctx.draws.filter((d) => d.kind === "fillRect").length).toBe(0);
    expect(back.ctx.draws.filter((d) => d.kind === "drawImage").length).toBe(0);

    // IntersectionObserver exit and re-entry after sampled === true: sets repaint (NOT dirty!).
    triggerIO(host, false);
    expect(view.visible).toBe(false);
    expect(view.dirty).toBe(false);

    view.repaint = false;
    triggerIO(host, true);
    expect(view.visible).toBe(true);
    expect(view.repaint).toBe(true);
    expect(view.dirty).toBe(false);
    view.repaint = false;

    // On re-entry, backdrop still rides with 0 fillRect / 0 drawImage.
    back.ctx.draws.length = 0;
    const lensReentry = view.lens(false)!;
    const changedReentry = lensReentry.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    expect(changedReentry).toBe(false);
    expect(back.ctx.draws.length).toBe(0);

    // ResizeObserver invalidation on scrollbox forces recapture on next paint.
    triggerRO(scrollbox);
    back.ctx.draws.length = 0;
    state.scrollTop = 80;
    scrollbox.dispatchEvent(new Event("scroll"));
    const lensAfterResize = view.lens(false)!;
    const changedAfterResize = lensAfterResize.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    expect(changedAfterResize).toBe(true);
    expect(back.ctx.draws.filter((d) => d.kind === "fillRect").length).toBe(1);
    expect(back.ctx.draws.filter((d) => d.kind === "drawImage").length).toBe(1);

    // DOM content mutation inside scrollbox invalidates snapshot.
    const added = document.createElement("div");
    added.textContent = "new item";
    scrollbox.append(added);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    back.ctx.draws.length = 0;
    state.scrollTop = 90;
    scrollbox.dispatchEvent(new Event("scroll"));
    const lensAfterMutation = view.lens(false)!;
    const changedAfterMutation = lensAfterMutation.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    expect(changedAfterMutation).toBe(true);

    // Fixed/sticky overlay intersecting region invalidates riding and forces recapture.
    const overlay = document.createElement("div");
    overlay.style.position = "fixed";
    overlay.style.backgroundColor = "rgb(20, 40, 200)";
    overlay.getBoundingClientRect = () => makeRect(0, 0, 400, 120);
    document.body.append(overlay);
    // Host is now at top = 120 - 90 = 30, overlapping the fixed overlay [0..120].
    back.ctx.draws.length = 0;
    state.scrollTop = 95;
    scrollbox.dispatchEvent(new Event("scroll"));
    const lensUnderOverlay = view.lens(false)!;
    // Wait: re-capture once so overlay is inspected, then scroll again while still overlapping overlay.
    lensUnderOverlay.refraction!.paint(
      back.ctx as unknown as CanvasRenderingContext2D,
      back.ctx as unknown as CanvasRenderingContext2D,
    );
    back.ctx.draws.length = 0;
    state.scrollTop = 100;
    scrollbox.dispatchEvent(new Event("scroll"));
    const changedUnderOverlay = view
      .lens(false)!
      .refraction!.paint(
        back.ctx as unknown as CanvasRenderingContext2D,
        back.ctx as unknown as CanvasRenderingContext2D,
      );
    expect(changedUnderOverlay).toBe(true);
    expect(back.ctx.draws.filter((d) => d.kind === "fillRect").length).toBe(1);
  });

  test("falls back to normal drawDom recapture for non-opaque/transparent scrollboxes", async () => {
    const state = { scrollTop: 0, hostBaseTop: 120 };
    await act(async () => {
      root!.render(
        React.createElement(
          "div",
          {
            id: "transparent-scrollbox",
            style: { overflowY: "auto", backgroundColor: "rgba(255, 255, 255, 0.4)" },
          },
          React.createElement(
            "button",
            { type: "button", id: "host", "data-glass-host": "" },
            React.createElement(GlassLayer, { material: "clear" }),
          ),
        ),
      );
    });

    const scrollbox = document.getElementById("transparent-scrollbox") as HTMLElement;
    const host = document.getElementById("host") as HTMLElement;
    setupScrollboxGeometry(scrollbox, host, state);

    const view = views[0]!;
    view.canvas.width = 160;
    view.canvas.height = 100;
    triggerIO(host, true);
    view.dirty = false;

    const back = makeBackTarget();
    const changed1 = view
      .lens(true)!
      .refraction!.paint(
        back.ctx as unknown as CanvasRenderingContext2D,
        back.ctx as unknown as CanvasRenderingContext2D,
      );
    expect(changed1).toBe(true);

    // Scrolling a non-opaque scrollbox must NOT ride: it recaptures on every scroll frame.
    back.ctx.draws.length = 0;
    state.scrollTop = 40;
    scrollbox.dispatchEvent(new Event("scroll"));
    const changed2 = view
      .lens(false)!
      .refraction!.paint(
        back.ctx as unknown as CanvasRenderingContext2D,
        back.ctx as unknown as CanvasRenderingContext2D,
      );
    expect(changed2).toBe(true);
    expect(back.ctx.draws.filter((d) => d.kind === "fillRect").length).toBe(1);
    expect(back.ctx.draws.filter((d) => d.kind === "drawImage").length).toBe(1);
  });
});
