import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cssColorToRgb, resolveCssColor } from "./tokens.ts";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-accent");
  document.documentElement.className = "";
  document.documentElement.style.cssText = "";
  document.body.innerHTML = "";
});

describe("resolveCssColor dynamic safety without DOM probe thrashing", () => {
  test("resolves light-dark() custom properties without appending probe spans to document.body", () => {
    document.documentElement.style.setProperty("--vr-accent", "light-dark(#1e201b, #ededed)");
    const el = document.createElement("div");
    document.body.append(el);

    let spanAppends = 0;
    const origAppend = Node.prototype.appendChild;
    Node.prototype.appendChild = function <T extends Node>(node: T): T {
      if (this === document.body && node instanceof HTMLElement && node.tagName === "SPAN") {
        spanAppends += 1;
      }
      return origAppend.call(this, node) as T;
    };

    try {
      expect(resolveCssColor("--vr-accent", el, "light")).toBe("#1e201b");
      expect(resolveCssColor("--vr-accent", el, "dark")).toBe("#ededed");
      expect(resolveCssColor("var(--vr-accent)", el, "dark")).toBe("#ededed");
      expect(spanAppends).toBe(0);
    } finally {
      Node.prototype.appendChild = origAppend;
    }
  });

  test("immediately reflects theme, class, and inline custom property mutations", () => {
    document.documentElement.style.setProperty("--vr-accent", "light-dark(#112233, #ddeeff)");
    const section = document.createElement("section");
    const el = document.createElement("div");
    section.append(el);
    document.body.append(section);

    expect(resolveCssColor("--vr-accent", el)).toBe("#112233");

    // Root data-theme flip
    document.documentElement.dataset.theme = "dark";
    expect(resolveCssColor("--vr-accent", el)).toBe("#ddeeff");

    // Scoped subtree theme overrides root
    section.dataset.theme = "light";
    expect(resolveCssColor("--vr-accent", el)).toBe("#112233");

    // Inline custom property override takes effect immediately
    el.style.setProperty("--vr-accent", "#ff00aa");
    expect(resolveCssColor("--vr-accent", el)).toBe("#ff00aa");
    expect(cssColorToRgb("--vr-accent", "#000000", el)).toEqual([1, 0, 0xaa / 255]);

    // Subsequent inline mutation is never masked by a stale cache
    el.style.setProperty("--vr-accent", "#00aa55");
    expect(resolveCssColor("--vr-accent", el)).toBe("#00aa55");

    // Clearing inline override + toggling <html class="dark">
    el.style.removeProperty("--vr-accent");
    section.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.classList.add("dark");
    expect(resolveCssColor("--vr-accent", el)).toBe("#ddeeff");
  });

  test("honors 'dark only' and 'light only' computed colorScheme tokens", () => {
    document.documentElement.style.setProperty("--vr-accent", "light-dark(#1e201b, #ededed)");
    const el = document.createElement("div");
    document.body.append(el);
    const orig = globalThis.getComputedStyle;
    let fakeScheme = "dark only";
    globalThis.getComputedStyle = ((target: Element, pseudo?: string | null) =>
      new Proxy(orig(target, pseudo), {
        get: (obj, prop) => {
          if (prop === "colorScheme") return fakeScheme;
          const v = Reflect.get(obj, prop);
          return typeof v === "function" ? v.bind(obj) : v;
        },
      })) as typeof getComputedStyle;
    try {
      expect(resolveCssColor("--vr-accent", el, "light")).toBe("#ededed");
      fakeScheme = "light only";
      expect(resolveCssColor("--vr-accent", el, "dark")).toBe("#1e201b");
    } finally {
      globalThis.getComputedStyle = orig;
    }
  });
});
