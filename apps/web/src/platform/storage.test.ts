import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PRODUCT } from "@vanr/product";
import { browserStore, STORAGE_KEYS } from "./storage.ts";

const originalLocalStorage = globalThis.localStorage;

afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: originalLocalStorage,
  });
});

describe("storage keys SSOT (@vanr/product)", () => {
  test("every STORAGE_KEYS entry derives from PRODUCT.storagePrefix", () => {
    const values = Object.values(STORAGE_KEYS);
    expect(values.length).toBeGreaterThan(0);
    for (const key of values) {
      expect(key.startsWith(PRODUCT.storagePrefix)).toBe(true);
    }
    expect(STORAGE_KEYS.appearance).toBe(`${PRODUCT.storagePrefix}appearance`);
    expect(STORAGE_KEYS.theme).toBe(`${PRODUCT.storagePrefix}theme`);
  });

  test("browserStore probes using PRODUCT.storagePrefix and falls back on error", () => {
    const calls: string[] = [];
    const probeStorage: Storage = {
      length: 0,
      clear: () => undefined,
      key: () => null,
      getItem: () => null,
      setItem: (key: string) => {
        calls.push(`set:${key}`);
      },
      removeItem: (key: string) => {
        calls.push(`remove:${key}`);
      },
    };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: probeStorage });
    expect(browserStore("localStorage")).toBe(probeStorage);
    expect(calls).toEqual([`set:${PRODUCT.storagePrefix}probe`, `remove:${PRODUCT.storagePrefix}probe`]);

    const blocked = {
      getItem: () => null,
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => undefined,
    };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: blocked });
    const fallback = browserStore("localStorage");
    fallback.setItem("k", "v");
    expect(fallback.getItem("k")).toBe("v");
  });

  test("storage.ts does not hardcode product prefix literals", () => {
    const source = readFileSync(new URL("./storage.ts", import.meta.url), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(code).toContain('from "@vanr/product"');
    expect(code).not.toMatch(/["'`]vanr\./);
  });
});
