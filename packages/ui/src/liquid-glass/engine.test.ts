import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { parseColorSchemeMode } from "./controls/tokens.ts";
import {
  COHESION,
  type CohesionCandidate,
  clamp,
  cohesionSoftness,
  parseAbsoluteRgba,
  selectCohesionNeighbors,
  smooth,
} from "./engine.ts";

beforeAll(() => {
  GlobalRegistrator.register();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.innerHTML = "";
});

function referenceCohesion<T extends CohesionCandidate>(pool: readonly T[]) {
  const layerOf = (el: Element) =>
    el.parentElement?.closest('[role="dialog"], [role="alertdialog"], [data-glass-host]') ?? null;
  return pool.map((a) => {
    const layerA = layerOf(a.host);
    const found: { b: T; gap: number; k: number; join: number }[] = [];
    for (const b of pool) {
      if (b === a || a.host.contains(b.host) || b.host.contains(a.host)) continue;
      if (layerA !== layerOf(b.host)) continue;
      const soft = cohesionSoftness(Math.min(a.rest, b.rest));
      if (soft <= 0) continue;
      const gap = Math.max(Math.abs(b.x - a.x) - a.hx - b.hx, Math.abs(b.y - a.y) - a.hy - b.hy);
      const k = soft * (1 - smooth(0.5, 1, gap / soft));
      if (k > 0.05) {
        found.push({ b, gap, k, join: (1 - smooth(soft / 4, soft / 2, gap)) * clamp(COHESION.light) });
      }
    }
    found.sort((p, q) => p.gap - q.gap);
    return found;
  });
}

describe("selectCohesionNeighbors", () => {
  test("matches reference neighbor selection, tie-breaking, layer isolation, and nested hosts", () => {
    const container = document.createElement("div");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const outerHost = document.createElement("div");
    outerHost.setAttribute("data-glass-host", "");
    document.body.append(container, dialog, outerHost);

    type Item = CohesionCandidate & { id: string };
    const pool: Item[] = [];

    // 10x10 grid of buttons with 2px gaps (within cohesion reach) and equal-gap ties.
    for (let row = 0; row < 10; row++) {
      for (let col = 0; col < 10; col++) {
        const btn = document.createElement("button");
        btn.setAttribute("data-glass-host", "");
        // Place some buttons inside dialog and nested host to test layer boundaries.
        const parent = row === 9 && col < 3 ? dialog : row === 8 && col === 0 ? outerHost : container;
        parent.append(btn);
        pool.push({
          id: `b-${row}-${col}`,
          host: btn,
          x: col * 52 + 25,
          y: row * 34 + 16,
          hx: 25,
          hy: 16,
          rest: row % 3 === 0 ? 28 : 36,
        });
      }
    }

    // Add a nested child button directly inside pool[0].host to verify contains() exclusion.
    const nested = document.createElement("button");
    pool[0]!.host.append(nested);
    pool.push({
      id: "nested",
      host: nested,
      x: pool[0]!.x + 1,
      y: pool[0]!.y,
      hx: 10,
      hy: 10,
      rest: 28,
    });

    const expected = referenceCohesion(pool);
    const actual = selectCohesionNeighbors(pool);

    expect(actual.length).toBe(expected.length);
    for (let i = 0; i < pool.length; i++) {
      expect(actual[i]!.map((m) => m.b.id)).toEqual(expected[i]!.map((m) => m.b.id));
      for (let j = 0; j < actual[i]!.length; j++) {
        expect(actual[i]![j]!.gap).toBeCloseTo(expected[i]![j]!.gap, 10);
        expect(actual[i]![j]!.k).toBeCloseTo(expected[i]![j]!.k, 10);
        expect(actual[i]![j]!.join).toBeCloseTo(expected[i]![j]!.join, 10);
      }
    }
  });

  test("preserves exact pool-order tie-breaking when neighbors share identical gap", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const mk = (id: string, x: number, y: number) => {
      const host = document.createElement("button");
      root.append(host);
      return { id, host, x, y, hx: 20, hy: 20, rest: 40 };
    };
    // Center button at (100, 100); four equidistant neighbors at gap = 2px in specific pool order.
    const pool = [
      mk("center", 100, 100),
      mk("right", 142, 100),
      mk("left", 58, 100),
      mk("bottom", 100, 142),
      mk("top", 100, 58),
    ];
    const [centerMatches] = selectCohesionNeighbors(pool);
    expect(centerMatches!.map((m) => m.b.id)).toEqual(["right", "left", "bottom", "top"]);
  });

  test("computes layerOf once per button and skips contains() for distant pairs", () => {
    const root = document.createElement("div");
    document.body.append(root);

    let closestCalls = 0;
    let containsCalls = 0;
    const origClosest = Element.prototype.closest;
    const origContains = Node.prototype.contains;
    Element.prototype.closest = function (selector: string) {
      if (selector.includes("data-glass-host")) closestCalls += 1;
      return origClosest.call(this, selector);
    };
    Node.prototype.contains = function (other: Node | null) {
      containsCalls += 1;
      return origContains.call(this, other);
    };

    try {
      const pool: CohesionCandidate[] = [];
      for (let i = 0; i < 60; i++) {
        const host = document.createElement("button");
        root.append(host);
        pool.push({
          host,
          x: i * 100,
          y: 0,
          hx: 20,
          hy: 16,
          rest: 32,
        });
      }
      const matches = selectCohesionNeighbors(pool);
      expect(matches.every((m) => m.length === 0)).toBe(true);
      expect(closestCalls).toBe(60);
      expect(containsCalls).toBe(0);
    } finally {
      Element.prototype.closest = origClosest;
      Node.prototype.contains = origContains;
    }
  });
});

describe("parseAbsoluteRgba", () => {
  test("parses hex, rgb/rgba, CSS4 space-slash syntax, and basic keywords", () => {
    expect(parseAbsoluteRgba("transparent")).toEqual([0, 0, 0, 0]);
    expect(parseAbsoluteRgba("black")).toEqual([0, 0, 0, 1]);
    expect(parseAbsoluteRgba("white")).toEqual([1, 1, 1, 1]);
    expect(parseAbsoluteRgba("#f08")).toEqual([1, 0, 0x88 / 255, 1]);
    expect(parseAbsoluteRgba("#1e201b")).toEqual([30 / 255, 32 / 255, 27 / 255, 1]);
    expect(parseAbsoluteRgba("#00ff0080")).toEqual([0, 1, 0, 128 / 255]);
    expect(parseAbsoluteRgba("rgb(10, 20, 30)")).toEqual([10 / 255, 20 / 255, 30 / 255, 1]);
    expect(parseAbsoluteRgba("rgba(10, 20, 30, 0.5)")).toEqual([10 / 255, 20 / 255, 30 / 255, 128 / 255]);
    expect(parseAbsoluteRgba("rgb(100% 0% 50% / 50%)")).toEqual([1, 0, 128 / 255, 128 / 255]);
  });

  test("returns null for dynamic expressions and invalid mixed syntax so browser fallback runs", () => {
    expect(parseAbsoluteRgba("var(--vr-accent)")).toBeNull();
    expect(parseAbsoluteRgba("light-dark(#fff, #000)")).toBeNull();
    expect(parseAbsoluteRgba("color-mix(in srgb, red, blue)")).toBeNull();
    expect(parseAbsoluteRgba("rgb(255, 0, 0 / 0.5)")).toBeNull();
    expect(parseAbsoluteRgba("")).toBeNull();
  });
});

describe("parseColorSchemeMode", () => {
  test("recognizes single schemes with or without 'only', dual schemes, empty, and unknown values", () => {
    expect(parseColorSchemeMode("dark")).toBe("dark");
    expect(parseColorSchemeMode("dark only")).toBe("dark");
    expect(parseColorSchemeMode("only dark")).toBe("dark");
    expect(parseColorSchemeMode("light")).toBe("light");
    expect(parseColorSchemeMode("light only")).toBe("light");
    expect(parseColorSchemeMode("only light")).toBe("light");
    expect(parseColorSchemeMode("light dark")).toBe("both");
    expect(parseColorSchemeMode("dark light")).toBe("both");
    expect(parseColorSchemeMode("")).toBe("empty");
    expect(parseColorSchemeMode("normal")).toBe("unknown");
  });
});
