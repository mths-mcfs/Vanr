import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as engineMod from "./engine.ts";
import { GlassLens } from "./glass-lens.tsx";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
let origIO: typeof IntersectionObserver;
let origRO: typeof ResizeObserver;
let engineSpy: ReturnType<typeof spyOn> | null = null;

beforeAll(() => {
  GlobalRegistrator.register();
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  origGetContext = HTMLCanvasElement.prototype.getContext;
  origIO = globalThis.IntersectionObserver;
  origRO = globalThis.ResizeObserver;

  globalThis.IntersectionObserver = class {
    #cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.#cb = cb;
    }
    observe(target: Element) {
      this.#cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never);
    }
    disconnect() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
    root = null;
    rootMargin = "";
    thresholds = [];
  } as unknown as typeof IntersectionObserver;

  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;

  HTMLCanvasElement.prototype.getContext = (() => ({
    clearRect: () => {},
    drawImage: () => {},
    fillRect: () => {},
    setTransform: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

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

function mockRect(el: Element, left: number, top: number, width: number, height: number) {
  el.getBoundingClientRect = () =>
    ({
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe("GlassLens S3 highlight fade deferred until drawn()", () => {
  test("keeps highlight at opacity 1 while compiling or after async link failure, and fades only once drawn() confirms a frame", async () => {
    let registeredView: engineMod.GlassView | null = null;
    let wakeCalls = 0;
    const fakeEngine: engineMod.GlassEngine = {
      add: (v) => {
        registeredView = v;
      },
      remove: () => {
        registeredView = null;
      },
      wake: () => {
        wakeCalls++;
      },
      drive: () => () => {},
      light: () => {},
      lit: () => false,
      resolveColor: () => [1, 1, 1, 1],
    };
    engineSpy = spyOn(engineMod, "getGlassEngine").mockReturnValue(fakeEngine);

    await act(async () => {
      root!.render(
        <div role="tablist" data-glass-host="" style={{ position: "relative", width: 200, height: 40 }}>
          <GlassLens value="a" />
          <button type="button" role="tab" aria-selected="true" data-opt="a">
            <span data-glass-highlight="" style={{ opacity: 1, backgroundColor: "rgb(255, 255, 255)" }} />
            <span>A</span>
          </button>
          <button type="button" role="tab" aria-selected="false" data-opt="b">
            <span>B</span>
          </button>
        </div>,
      );
    });

    const group = container!.querySelector<HTMLElement>('[role="tablist"]')!;
    const optA = container!.querySelector<HTMLElement>('[data-opt="a"]')!;
    const optB = container!.querySelector<HTMLElement>('[data-opt="b"]')!;
    const hl = container!.querySelector<HTMLElement>("[data-glass-highlight]")!;
    mockRect(group, 0, 0, 200, 40);
    mockRect(optA, 0, 0, 100, 40);
    mockRect(optB, 100, 0, 100, 40);

    // Re-sync target measurements now that geometry is mocked.
    await act(async () => {
      root!.render(
        <div role="tablist" data-glass-host="" style={{ position: "relative", width: 200, height: 40 }}>
          <GlassLens value="a" orientation="horizontal" />
          <button type="button" role="tab" aria-selected="true" data-opt="a">
            <span data-glass-highlight="" style={{ opacity: 1, backgroundColor: "rgb(255, 255, 255)" }} />
            <span>A</span>
          </button>
          <button type="button" role="tab" aria-selected="false" data-opt="b">
            <span>B</span>
          </button>
        </div>,
      );
    });
    expect(registeredView).not.toBeNull();

    let animateCalls = 0;
    let cancelled = 0;
    let reversed = 0;
    hl.animate = (() => {
      animateCalls++;
      return {
        cancel: () => {
          cancelled++;
        },
        reverse: () => {
          reversed++;
        },
      };
    }) as unknown as typeof hl.animate;

    // 1. Press and hold option B while shader is still compiling (drawn() does NOT fire):
    //    appear() runs after HOLD (100 ms), yet highlight must NOT fade!
    optB.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 140));
    expect(wakeCalls).toBeGreaterThan(0);
    expect(animateCalls).toBe(0);
    expect("glassMoving" in group.dataset).toBe(false);

    // 2. Release BEFORE drawn() fires -> even if drawn() arrives 10 ms later (inside the 80 ms GRACE window),
    //    highlight must stay strictly at opacity 1 with no data-glass-moving flash.
    window.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 10));
    registeredView!.drawn?.();
    expect(animateCalls).toBe(0);
    expect("glassMoving" in group.dataset).toBe(false);
    // Still clean after GRACE (80 ms) elapses.
    await new Promise((r) => setTimeout(r, 100));
    registeredView!.drawn?.();
    expect(animateCalls).toBe(0);
    expect("glassMoving" in group.dataset).toBe(false);

    // 3. Press and hold option B again; while still held, compilation completes and drawn() fires -> triggers 140 ms fade!
    optB.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 140));
    expect(animateCalls).toBe(0);
    registeredView!.drawn?.();
    expect(animateCalls).toBe(1);
    expect("glassMoving" in group.dataset).toBe(true);

    // Release -> leave() reverses the active fade cleanly.
    window.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 2, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(reversed).toBe(1);

    // 4. Async link failure calls lost() -> subsequent press-and-hold on option B never fades highlight and cleans up on release.
    registeredView!.lost();
    expect(cancelled).toBeGreaterThan(0);
    animateCalls = 0;
    optB.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 3, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 140));
    expect(animateCalls).toBe(0);
    expect("glassMoving" in group.dataset).toBe(false);

    window.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 3, clientX: 150, clientY: 20 }),
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(animateCalls).toBe(0);
    expect("glassMoving" in group.dataset).toBe(false);
  });
});
