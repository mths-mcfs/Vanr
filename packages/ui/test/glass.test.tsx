import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { renderToString } from "react-dom/server";
import { GlassLayer, GlassLens } from "../src/index.ts";
import { isReducedMotion, isSoftwareWebGL } from "../src/liquid-glass/engine.ts";
import { GlassStyles, useGlassEnabled } from "../src/liquid-glass/index.ts";

const STYLES = join(import.meta.dir, "..", "src", "styles");

let logged: string[] = [];
const originalConsole = { error: console.error, warn: console.warn };

beforeAll(() => {
  GlobalRegistrator.register();
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  logged = [];
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  document.documentElement.removeAttribute("data-glass");
  document.documentElement.removeAttribute("data-motion");
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

afterEach(() => {
  console.error = originalConsole.error;
  console.warn = originalConsole.warn;
  document.documentElement.removeAttribute("data-glass");
  document.documentElement.removeAttribute("data-motion");
});

describe("Liquid Glass SSR and hydration", () => {
  test("renderToString renders GlassLayer and GlassLens with zero warnings and no injected style tag", () => {
    const html = renderToString(
      <div>
        <button type="button" data-glass-host="">
          <GlassLayer />
          Action
        </button>
        <div role="tablist" data-glass-host="">
          <GlassLens value="one" />
          <button type="button" role="tab" aria-selected="true">
            <span data-glass-highlight="" />
            One
          </button>
        </div>
        <GlassStyles />
      </div>,
    );
    expect(logged).toEqual([]);
    expect(html).toContain("<canvas");
    expect(html).not.toContain("<style");
  });

  test("hydrateRoot hydrates GlassLayer and GlassLens without errors or warnings", async () => {
    const { hydrateRoot } = await import("react-dom/client");
    const tree = (
      <div>
        <button type="button" data-glass-host="">
          <GlassLayer material="clear" />
          Confirm
        </button>
        <div role="tablist" data-glass-host="">
          <GlassLens value="a" />
          <button type="button" role="tab" aria-selected="true">
            <span data-glass-highlight="" />
            Tab A
          </button>
        </div>
      </div>
    );

    const html = renderToString(tree);
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);

    const recoverable: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot> | null = null;
    await act(async () => {
      root = hydrateRoot(container, tree, {
        onRecoverableError: (err) => recoverable.push(err),
      });
    });

    expect(recoverable).toEqual([]);
    expect(logged).toEqual([]);
    expect(container.querySelectorAll("canvas").length).toBe(2);

    await act(async () => {
      root?.unmount();
    });
    container.remove();
  });
});

describe("Liquid Glass fallback and Vanr attributes", () => {
  test("falls back cleanly without WebGL2 and logs no warnings", async () => {
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <div>
          <button type="button" data-glass-host="">
            <GlassLayer />
            Fallback
          </button>
          <div role="tablist" data-glass-host="">
            <GlassLens value="a" />
          </div>
        </div>,
      );
    });

    const host = container.querySelector("button[data-glass-host]");
    expect(host).not.toBeNull();
    expect(host?.hasAttribute("data-glass-ready")).toBe(false);
    expect(logged).toEqual([]);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  test('data-glass="off" toggles useGlassEnabled and blocks WebGL2 registration', async () => {
    const { createRoot } = await import("react-dom/client");
    const states: boolean[] = [];

    function Probe() {
      const enabled = useGlassEnabled();
      states.push(enabled);
      return (
        <div>
          <button type="button" data-glass-host="" data-enabled={String(enabled)}>
            <GlassLayer />
            Glass probe
          </button>
          <div role="tablist" data-glass-host="">
            <GlassLens value="a" />
          </div>
        </div>
      );
    }

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    const requestedContexts: string[] = [];
    HTMLCanvasElement.prototype.getContext = function getContextSpy(
      this: HTMLCanvasElement,
      type: string,
      ...rest: unknown[]
    ) {
      requestedContexts.push(type);
      return originalGetContext.apply(this, [type, ...rest] as Parameters<typeof originalGetContext>);
    } as typeof HTMLCanvasElement.prototype.getContext;

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      // Mounting while data-glass="off" must never request WebGL2.
      document.documentElement.dataset.glass = "off";
      await act(async () => {
        root.render(<Probe />);
      });

      const host = container.querySelector("button[data-glass-host]");
      expect(host?.getAttribute("data-enabled")).toBe("false");
      expect(requestedContexts).not.toContain("webgl2");

      // Re-enabling glass updates the hook immediately.
      await act(async () => {
        document.documentElement.removeAttribute("data-glass");
        await Promise.resolve();
      });
      expect(host?.getAttribute("data-enabled")).toBe("true");

      // Turning glass back off flips the hook back to false immediately.
      await act(async () => {
        document.documentElement.dataset.glass = "off";
        await Promise.resolve();
      });
      expect(host?.getAttribute("data-enabled")).toBe("false");
      expect(states[0]).toBe(false);
      expect(states).toContain(true);
      expect(states.at(-1)).toBe(false);
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  test('data-motion="off" freezes springs alongside prefers-reduced-motion', () => {
    const noReduce = { matches: false } as MediaQueryList;
    const withReduce = { matches: true } as MediaQueryList;

    expect(isReducedMotion(noReduce)).toBe(false);
    expect(isReducedMotion(withReduce)).toBe(true);

    document.documentElement.dataset.motion = "off";
    expect(isReducedMotion(noReduce)).toBe(true);

    document.documentElement.removeAttribute("data-motion");
    expect(isReducedMotion(noReduce)).toBe(false);
  });

  test("isSoftwareWebGL identifies CPU rasterizers without flagging hardware GPUs", () => {
    const fakeGl = (unmasked: string | null, renderer = "WebKit WebGL") =>
      ({
        RENDERER: 0x1f01,
        getExtension: () => (unmasked !== null ? { UNMASKED_RENDERER_WEBGL: 0x9246 } : null),
        getParameter: (param: number) => (param === 0x9246 ? unmasked : renderer),
      }) as unknown as WebGL2RenderingContext;

    expect(
      isSoftwareWebGL(
        fakeGl(
          "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
        ),
      ),
    ).toBe(true);
    expect(isSoftwareWebGL(fakeGl("llvmpipe (LLVM 19.1.7, 256 bits)"))).toBe(true);
    expect(isSoftwareWebGL(fakeGl(null, "Google SwiftShader"))).toBe(true);
    expect(isSoftwareWebGL(fakeGl("ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro)"))).toBe(false);
    expect(isSoftwareWebGL(fakeGl(null, "WebKit WebGL"))).toBe(false);
  });

  test("engine observes all Vanr root attributes", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "liquid-glass", "engine.ts"), "utf8");
    const match = source.match(/attributeFilter:\s*\[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const filter = match?.[1] ?? "";
    for (const attr of [
      "class",
      "data-theme",
      "data-accent",
      "data-depth",
      "data-grain",
      "data-glass",
      "data-motion",
      "style",
    ]) {
      expect(filter).toContain(`"${attr}"`);
    }
  });
});

describe("Liquid Glass CSS layering", () => {
  /** Extracts the body of `@layer vanr.components { ... }` blocks so Happy DOM (which skips `@layer`) can evaluate same-layer specificity. */
  function unwrapVanrComponentsLayer(css: string): string {
    const out: string[] = [];
    let cursor = 0;
    while (cursor < css.length) {
      const idx = css.indexOf("@layer vanr.components", cursor);
      if (idx === -1) break;
      const open = css.indexOf("{", idx);
      if (open === -1) break;
      let depth = 1;
      let i = open + 1;
      while (i < css.length && depth > 0) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}") depth--;
        i++;
      }
      out.push(css.slice(open + 1, i - 1));
      cursor = i;
    }
    return out.join("\n");
  }

  test("glass.css is imported by styles/index.css, lives in @layer vanr.components, and preserves position: fixed", () => {
    const indexCss = readFileSync(join(STYLES, "index.css"), "utf8");
    const glassCss = readFileSync(join(STYLES, "glass.css"), "utf8");
    const overlaysCss = readFileSync(join(STYLES, "components", "overlays.css"), "utf8");

    expect(indexCss).toContain("@layer vanr.reset, vanr.tokens, vanr.base, vanr.components;");
    expect(indexCss).toContain('@import "./glass.css";');
    expect(glassCss).toContain("@layer vanr.components");
    expect(glassCss).not.toMatch(/@layer\s+components\b/);
    expect(glassCss).not.toMatch(/@keyframes|animation:|transition:/);

    // Every `position:` rule in glass.css must stay inside `@layer vanr.components` under `:where([data-glass-host])`.
    const outsideLayer = glassCss.replace(unwrapVanrComponentsLayer(glassCss), "");
    expect(outsideLayer).not.toMatch(/\bposition\s*:/);

    const style = document.createElement("style");
    style.textContent = [unwrapVanrComponentsLayer(overlaysCss), unwrapVanrComponentsLayer(glassCss)].join(
      "\n",
    );
    document.head.append(style);

    const normalHost = document.createElement("div");
    normalHost.setAttribute("data-glass-host", "");
    const fixedDialog = document.createElement("div");
    fixedDialog.className = "vr-dialog";
    fixedDialog.setAttribute("data-glass-host", "");
    const fixedDrawer = document.createElement("div");
    fixedDrawer.className = "vr-drawer";
    fixedDrawer.setAttribute("data-glass-host", "");
    document.body.append(normalHost, fixedDialog, fixedDrawer);

    expect(getComputedStyle(normalHost).position).toBe("relative");
    expect(getComputedStyle(fixedDialog).position).toBe("fixed");
    expect(getComputedStyle(fixedDrawer).position).toBe("fixed");
  });
});
