import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, render } from "@testing-library/react";
import { memoryStore, STORAGE_KEYS } from "../platform/storage.ts";
import { APPEARANCE, AppearanceProvider, choiceOf, readAppearance } from "./theme.tsx";

const ALL_ATTRIBUTES = ["theme", "accent", "depth", "grain", "shape", "motion", "glass"] as const;
const root = document.documentElement;

async function loadPrePaintScript(): Promise<string> {
  const html = await Bun.file(new URL("../../index.html", import.meta.url)).text();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  if (script.trim() === "") throw new Error("index.html inline pre-paint script is missing");
  return script;
}

function clearAppearanceAttributes() {
  for (const name of ALL_ATTRIBUTES) root.removeAttribute(`data-${name}`);
}

function snapshotAttributes() {
  return Object.fromEntries(ALL_ATTRIBUTES.map((name) => [name, root.getAttribute(`data-${name}`)]));
}

beforeEach(() => {
  localStorage.clear();
  clearAppearanceAttributes();
});

afterEach(() => {
  localStorage.clear();
  clearAppearanceAttributes();
});

describe("index.html pre-paint appearance script", () => {
  test("applies glass=off, motion=off and both shape choices before React mounts", async () => {
    const run = new Function(await loadPrePaintScript());

    localStorage.setItem(
      STORAGE_KEYS.appearance,
      JSON.stringify({ glass: "off", motion: "off", shape: "round" }),
    );
    run();
    expect(root.getAttribute("data-glass")).toBe("off");
    expect(root.getAttribute("data-motion")).toBe("off");
    expect(root.getAttribute("data-shape")).toBe("round");

    clearAppearanceAttributes();
    localStorage.setItem(STORAGE_KEYS.appearance, JSON.stringify({ shape: "square" }));
    run();
    expect(root.getAttribute("data-shape")).toBe("square");
    expect(root.getAttribute("data-glass")).toBeNull();
    expect(root.getAttribute("data-motion")).toBeNull();
  });

  test("ignores invalid, default and malformed values", async () => {
    const run = new Function(await loadPrePaintScript());
    const empty = Object.fromEntries(ALL_ATTRIBUTES.map((name) => [name, null]));

    localStorage.setItem(STORAGE_KEYS.theme, JSON.stringify("sepia"));
    localStorage.setItem(
      STORAGE_KEYS.appearance,
      JSON.stringify({
        accent: "neon",
        depth: "deep",
        grain: "heavy",
        shape: "triangle",
        motion: "slow",
        glass: "frosted",
      }),
    );
    run();
    expect(snapshotAttributes()).toEqual(empty);

    localStorage.setItem(STORAGE_KEYS.theme, JSON.stringify("system"));
    localStorage.setItem(
      STORAGE_KEYS.appearance,
      JSON.stringify({
        accent: "mono",
        depth: "subtle",
        grain: "on",
        shape: "mixed",
        motion: "on",
        glass: "on",
      }),
    );
    run();
    expect(snapshotAttributes()).toEqual(empty);

    localStorage.setItem(STORAGE_KEYS.theme, "not json");
    localStorage.setItem(STORAGE_KEYS.appearance, "{broken");
    expect(() => run()).not.toThrow();
    expect(snapshotAttributes()).toEqual(empty);
  });

  test("matches AppearanceProvider for all 7 attributes across valid combinations", async () => {
    const run = new Function(await loadPrePaintScript());
    const maxChoices = Math.max(...ALL_ATTRIBUTES.map((name) => APPEARANCE[name].length));

    for (let turn = 0; turn < maxChoices; turn++) {
      const chosen = Object.fromEntries(
        ALL_ATTRIBUTES.map((name) => [name, APPEARANCE[name][turn % APPEARANCE[name].length]]),
      );
      const { theme, ...rest } = chosen;
      localStorage.setItem(STORAGE_KEYS.theme, JSON.stringify(theme));
      localStorage.setItem(STORAGE_KEYS.appearance, JSON.stringify(rest));

      clearAppearanceAttributes();
      run();
      const before = snapshotAttributes();

      clearAppearanceAttributes();
      let unmount!: () => void;
      await act(async () => {
        ({ unmount } = render(<AppearanceProvider store={localStorage}>{null}</AppearanceProvider>));
      });
      const after = snapshotAttributes();
      unmount();

      expect(before).toEqual(after);
    }
  });
});

describe("readAppearance and choiceOf", () => {
  test("falls back per field on invalid entries and rejects unknown choices", () => {
    const store = memoryStore();
    store.setItem(STORAGE_KEYS.theme, JSON.stringify("invalid"));
    store.setItem(
      STORAGE_KEYS.appearance,
      JSON.stringify({ shape: "diamond", motion: "off", glass: "frosted" }),
    );
    expect(readAppearance(store)).toMatchObject({
      theme: "system",
      shape: "mixed",
      motion: "off",
      glass: "on",
    });
    expect(choiceOf("glass", "off")).toBe("off");
    expect(choiceOf("glass", "frosted")).toBeUndefined();
    expect(choiceOf("shape", "round")).toBe("round");
    expect(choiceOf("shape", "hexagon")).toBeUndefined();
  });
});
