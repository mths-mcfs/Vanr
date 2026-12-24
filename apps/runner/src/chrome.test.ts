import { describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import { findChrome } from "./chrome";

const baseEnv = {
  PROGRAMFILES: "C:\\Program Files",
  "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local",
};
const winPath = (...parts: string[]) => win32.join(...parts);

describe("findChrome on Windows", () => {
  test("finds Chrome, then Edge, in standard Program Files / LocalAppData locations", () => {
    const chrome = winPath("C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe");
    const edge = winPath("C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe");
    const localChrome = winPath(
      "C:\\Users\\Ada\\AppData\\Local",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    );
    const make = (files: string[]) =>
      findChrome({
        platform: "win32",
        env: baseEnv,
        homedir: () => "C:\\Users\\Ada",
        exists: (p) => files.includes(p),
        readdir: () => [],
        which: () => null,
      });
    expect(make([edge])).toBe(edge);
    expect(make([edge, localChrome])).toBe(localChrome);
    expect(make([edge, chrome])).toBe(chrome);
    expect(make([])).toBeNull();
  });

  test("falls back to Edge in LOCALAPPDATA when Chrome is not installed", () => {
    const edge = winPath("C:\\Users\\Ada\\AppData\\Local", "Microsoft", "Edge", "Application", "msedge.exe");
    const found = findChrome({
      platform: "win32",
      env: baseEnv,
      homedir: () => "C:\\Users\\Ada",
      exists: (p) => p === edge,
      readdir: () => [],
      which: () => null,
    });
    expect(found).toBe(edge);
  });

  test("finds the newest Playwright Chromium under LocalAppData\\ms-playwright (chrome-win64 / chrome-win)", () => {
    const cache = winPath("C:\\Users\\Ada\\AppData\\Local", "ms-playwright");
    const old = winPath(cache, "chromium-1000", "chrome-win", "chrome.exe");
    const newer = winPath(cache, "chromium-1201", "chrome-win64", "chrome.exe");
    const found = findChrome({
      platform: "win32",
      env: baseEnv,
      homedir: () => "C:\\Users\\Ada",
      exists: (p) => p === cache || p === old || p === newer,
      readdir: (p) => (p === cache ? ["chromium-1000", "chromium-1201", "not-chromium"] : []),
      which: () => null,
    });
    expect(found).toBe(newer);
  });

  test("CHROME_PATH still wins when set on Windows", () => {
    const custom = "D:\\Tools\\Chrome\\chrome.exe";
    expect(
      findChrome({
        platform: "win32",
        env: { ...baseEnv, CHROME_PATH: custom },
        exists: (p) => p === custom,
        readdir: () => [],
        which: () => null,
        homedir: () => "C:\\Users\\Ada",
      }),
    ).toBe(custom);
  });
});
