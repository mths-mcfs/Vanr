// Verifies Finding 10: Excalidraw's built-in `https://esm.sh/...` font fallback is stripped cleanly
// from the real installed Excalidraw 0.18.1 bundles, and even when a local `/assets/excalidraw/fonts/`
// request returns 404, ZERO third-party requests are passed to `FontFace` or `fetch`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXCALIDRAW_ASSET_URL_PREFIX,
  filterFirstPartyFontSource,
  installFirstPartyFontFaceGuard,
  stripExcalidrawExternalFallback,
} from "./first-party-assets.ts";

describe("First-party-only Excalidraw font assets (Finding 10)", () => {
  test("strips every esm.sh fallback from the real installed Excalidraw 0.18.1 prod and dev chunks", () => {
    const prodPath = join(
      import.meta.dir,
      "../../../../node_modules/@excalidraw/excalidraw/dist/prod/chunk-K2UTITRG.js",
    );
    const devPath = join(
      import.meta.dir,
      "../../../../node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js",
    );

    const prodRaw = readFileSync(prodPath, "utf8");
    const devRaw = readFileSync(devPath, "utf8");
    expect(prodRaw).toContain("esm.sh");
    expect(devRaw).toContain("esm.sh");

    const prodPatched = stripExcalidrawExternalFallback(prodRaw);
    const devPatched = stripExcalidrawExternalFallback(devRaw);
    expect(prodPatched).not.toContain("esm.sh");
    expect(prodPatched).not.toContain("unpkg.com");
    expect(devPatched).not.toContain("esm.sh");
    expect(devPatched).not.toContain("unpkg.com");
  });

  test("transformed real ExcalidrawFontFace makes ZERO third-party requests even when local font returns 404", async () => {
    const devPath = join(
      import.meta.dir,
      "../../../../node_modules/@excalidraw/excalidraw/dist/dev/chunk-4FTI6OG3.js",
    );
    const devPatched = stripExcalidrawExternalFallback(readFileSync(devPath, "utf8"));
    const classStart = devPatched.indexOf("class _ExcalidrawFontFace");
    const classEnd = devPatched.indexOf("var ExcalidrawFontFace = _ExcalidrawFontFace;");
    expect(classStart).toBeGreaterThan(0);
    expect(classEnd).toBeGreaterThan(classStart);

    const snippet = devPatched.slice(
      classStart,
      classEnd + "var ExcalidrawFontFace = _ExcalidrawFontFace;".length,
    );
    const requestedUrls: string[] = [];
    const fontFaceSources: string[] = [];

    class RecordingFontFace {
      family: string;
      source: string;
      unicodeRange = "U+0020-007F";
      constructor(family: string, source: string) {
        this.family = family;
        this.source = source;
        fontFaceSources.push(source);
      }
    }

    const fakeFetch = async (url: URL | string) => {
      requestedUrls.push(String(url));
      // Simulate missing local font (404) to verify NO fallback to esm.sh is attempted!
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    };

    const buildClass = new Function(
      "__publicField",
      "FontFace",
      "fetch",
      "promiseTry",
      "LOCAL_FONT_PROTOCOL",
      "window",
      `${snippet}\nreturn ExcalidrawFontFace;`,
    );

    const ExcalidrawFontFace = buildClass(
      (obj: Record<string, unknown>, key: string, value: unknown) => {
        obj[key] = value;
      },
      RecordingFontFace,
      fakeFetch,
      (fn: () => Promise<unknown>) => Promise.resolve().then(fn),
      "local:",
      {
        location: { origin: "https://vanr.test" },
        EXCALIDRAW_ASSET_PATH: EXCALIDRAW_ASSET_URL_PREFIX,
      },
    ) as new (
      family: string,
      uri: string,
    ) => { urls: URL[]; getContent: (cp: number[]) => Promise<string> };

    const face = new ExcalidrawFontFace("Excalifont", "./fonts/Excalifont/Excalifont-Regular-missing.woff2");
    expect(face.urls.map(String)).toEqual([
      "https://vanr.test/assets/excalidraw/fonts/Excalifont/Excalifont-Regular-missing.woff2",
    ]);
    expect(fontFaceSources[0]).toContain("https://vanr.test/assets/excalidraw/fonts/");
    expect(fontFaceSources[0]).not.toContain("esm.sh");

    await face.getContent([65]);
    expect(requestedUrls).toEqual([
      "https://vanr.test/assets/excalidraw/fonts/Excalifont/Excalifont-Regular-missing.woff2",
    ]);
    expect(requestedUrls.some((u) => !u.startsWith("https://vanr.test/"))).toBe(false);
  });

  test("runtime FontFace guard strips third-party URLs while preserving same-origin and data: URLs", () => {
    const filtered = filterFirstPartyFontSource(
      [
        "url(https://vanr.test/assets/excalidraw/fonts/a.woff2) format('woff2')",
        "url(/assets/excalidraw/fonts/rel.woff2) format('woff2')",
        "url(https://esm.sh/@excalidraw/excalidraw/dist/prod/fonts/a.woff2) format('woff2')",
        "url(//esm.sh/proto-rel.woff2) format('woff2')",
        "url(http://evil.test/x.woff2) format('woff2')",
        "url(data:font/woff2;base64,AAAA)",
      ].join(", "),
      "https://vanr.test",
    );
    expect(filtered).toContain("https://vanr.test/assets/excalidraw/fonts/a.woff2");
    expect(filtered).toContain("/assets/excalidraw/fonts/rel.woff2");
    expect(filtered).toContain("data:font/woff2;base64,AAAA");
    expect(filtered).not.toContain("esm.sh");
    expect(filtered).not.toContain("evil.test");

    // Opaque / empty origin still permits relative and data: URLs while blocking protocol-relative and third-party URLs.
    const opaqueFiltered = filterFirstPartyFontSource(
      "url(/assets/excalidraw/fonts/rel.woff2), url(//esm.sh/a.woff2), url(https://esm.sh/a.woff2), url(data:font/woff2;base64,BBBB)",
      "null",
    );
    expect(opaqueFiltered).toContain("/assets/excalidraw/fonts/rel.woff2");
    expect(opaqueFiltered).toContain("data:font/woff2;base64,BBBB");
    expect(opaqueFiltered).not.toContain("esm.sh");

    const prev = globalThis.FontFace;
    const seen: string[] = [];
    try {
      globalThis.FontFace = class FakeFontFace {
        constructor(_family: string, source: string | BufferSource) {
          if (typeof source === "string") seen.push(source);
        }
      } as unknown as typeof FontFace;
      installFirstPartyFontFaceGuard();

      const activeOrigin =
        typeof globalThis.location?.origin === "string" && globalThis.location.origin !== "null"
          ? globalThis.location.origin
          : "";
      const sameOriginFont = activeOrigin
        ? `${activeOrigin}/assets/excalidraw/fonts/v.woff2`
        : "/assets/excalidraw/fonts/v.woff2";
      new globalThis.FontFace(
        "Virgil",
        [
          `url(${sameOriginFont}) format('woff2')`,
          "url(/assets/excalidraw/fonts/rel.woff2) format('woff2')",
          "url(data:font/woff2;base64,CCCC)",
          "url(https://esm.sh/v.woff2) format('woff2')",
          "url(http://evil.test/v.woff2) format('woff2')",
          "url(//esm.sh/v.woff2) format('woff2')",
        ].join(", "),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain(sameOriginFont);
      expect(seen[0]).toContain("/assets/excalidraw/fonts/rel.woff2");
      expect(seen[0]).toContain("data:font/woff2;base64,CCCC");
      expect(seen[0]).not.toContain("esm.sh");
      expect(seen[0]).not.toContain("evil.test");
    } finally {
      globalThis.FontFace = prev;
    }
  });
});
