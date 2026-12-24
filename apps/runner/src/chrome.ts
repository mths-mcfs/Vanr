// Where the agent's browser comes from: the system's Chrome or Edge, or a Chromium Playwright downloaded.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";
import { PRODUCT } from "@vanr/product";
import { which } from "./jobs";

/** `1` starts Chrome without its sandbox (Ubuntu 23.10+ with Playwright's Chromium, containers). */
export const BROWSER_NO_SANDBOX_ENV = `${PRODUCT.slug.toUpperCase()}_BROWSER_NO_SANDBOX`;

export interface ChromeFindDeps {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  readdir?: (path: string) => string[];
  which?: (bin: string) => string | null;
  homedir?: () => string;
}

const CHROMIUM_DIR = /^chromium-\d+$/;

function playwrightChromium(
  cache: string,
  rels: readonly string[],
  exists: (path: string) => boolean,
  readdir: (path: string) => string[],
  pathJoin: (...parts: string[]) => string = join,
): string | null {
  if (!exists(cache)) return null;
  let dirs: string[];
  try {
    dirs = readdir(cache).filter((d) => CHROMIUM_DIR.test(d));
  } catch {
    return null;
  }
  dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const d of dirs)
    for (const rel of rels) {
      const p = pathJoin(cache, d, ...rel.split("/"));
      if (exists(p)) return p;
    }
  return null;
}

function findWindowsChrome(
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
  readdir: (path: string) => string[],
  home: string,
): string | null {
  const bases = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
    (b): b is string => !!b,
  );
  for (const base of bases) {
    const p = win32.join(base, "Google", "Chrome", "Application", "chrome.exe");
    if (exists(p)) return p;
  }
  for (const base of bases) {
    const p = win32.join(base, "Microsoft", "Edge", "Application", "msedge.exe");
    if (exists(p)) return p;
  }
  const caches = [
    ...(env.LOCALAPPDATA ? [win32.join(env.LOCALAPPDATA, "ms-playwright")] : []),
    win32.join(home, "AppData", "Local", "ms-playwright"),
  ];
  const rels = ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"];
  for (const cache of caches) {
    const found = playwrightChromium(cache, rels, exists, readdir, (...parts) => win32.join(...parts));
    if (found) return found;
  }
  return null;
}

/** The system's Chrome, or the Chromium Playwright downloaded. */
export function findChrome(deps: ChromeFindDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const readdir = deps.readdir ?? readdirSync;
  const whichFn = deps.which ?? which;
  const home = (deps.homedir ?? homedir)();
  const envChrome = env.CHROME_PATH;
  if (envChrome && exists(envChrome)) return envChrome;
  if (platform === "win32") return findWindowsChrome(env, exists, readdir, home);
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"]) {
    const p = whichFn(name);
    if (p) return p;
  }
  for (const app of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ])
    if (exists(app)) return app;
  for (const cache of [join(home, ".cache/ms-playwright"), join(home, "Library/Caches/ms-playwright")]) {
    const found = playwrightChromium(
      cache,
      [
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
        "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      ],
      exists,
      readdir,
    );
    if (found) return found;
  }
  return null;
}
