// First-party asset enforcement for Excalidraw 0.18.1:
// 1. Build/dev Vite transform strips Excalidraw's hardcoded `https://esm.sh/...` ASSETS_FALLBACK_URL
//    from ExcalidrawFontFace so a failed local font load NEVER falls back to a third-party CDN.
// 2. Runtime FontFace guard (defense-in-depth) ensures only same-origin or data: font sources
//    can ever be passed to `new FontFace(...)` even outside Vite.

import { PRODUCT } from "@vanr/product";

export const EXCALIDRAW_ASSET_URL_PREFIX = "/assets/excalidraw/";

/**
 * Finds the closing backtick index (inclusive) for a JS template literal starting at `openIdx`,
 * properly tracking nested `${...}` expressions (including nested template literals and strings).
 */
function findTemplateLiteralEnd(code: string, openIdx: number): number {
  let i = openIdx + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i;
    if (ch === "$" && code[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < code.length && depth > 0) {
        const c = code[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "`") {
          const nestedEnd = findTemplateLiteralEnd(code, i);
          if (nestedEnd < 0) return -1;
          i = nestedEnd + 1;
          continue;
        }
        if (c === '"' || c === "'") {
          const quote = c;
          i += 1;
          while (i < code.length) {
            if (code[i] === "\\") {
              i += 2;
              continue;
            }
            if (code[i] === quote) {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (c === "{") depth += 1;
        else if (c === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return -1;
}

function replaceTemplateLiteralsStartingWith(code: string, prefix: string, replacement: string): string {
  const needle = `\`${prefix}`;
  let out = "";
  let cursor = 0;
  while (cursor < code.length) {
    const start = code.indexOf(needle, cursor);
    if (start < 0) {
      out += code.slice(cursor);
      break;
    }
    const end = findTemplateLiteralEnd(code, start);
    if (end < 0) {
      out += code.slice(cursor);
      break;
    }
    out += code.slice(cursor, start) + replacement;
    cursor = end + 1;
  }
  return out;
}

/**
 * Strips Excalidraw's third-party `https://esm.sh/...` fallback from ExcalidrawFontFace
 * (supporting both Excalidraw 0.18.1 minified prod chunks and unminified dev chunks).
 */
export function stripExcalidrawExternalFallback(code: string): string {
  if (!code.includes("ASSETS_FALLBACK_URL") && !code.includes("esm.sh")) {
    return code;
  }
  const localFallbackLiteral = JSON.stringify(EXCALIDRAW_ASSET_URL_PREFIX);
  let out = replaceTemplateLiteralsStartingWith(code, "https://esm.sh/", localFallbackLiteral);

  // Also replace any single/double-quoted `https://esm.sh/...` literals.
  out = out.replace(/["']https:\/\/esm\.sh\/[^"']*["']/g, localFallbackLiteral);

  // Prod minified pattern:
  //   return r.push(new URL(n,jn.ASSETS_FALLBACK_URL)),r
  // Only push local fallback when no EXCALIDRAW_ASSET_PATH URL was added, and normalize against origin.
  out = out.replace(
    /return\s+(\w+)\.push\(new URL\((\w+),(\w+)\.ASSETS_FALLBACK_URL\)\),(\1)/g,
    "return $1.length===0&&$1.push(new URL($2,this.normalizeBaseUrl($3.ASSETS_FALLBACK_URL))),$1",
  );

  // Dev unminified pattern:
  //   urls.push(new URL(assetUrl, _ExcalidrawFontFace.ASSETS_FALLBACK_URL));
  out = out.replace(
    /(\w+)\.push\(new URL\((\w+),\s*(\w+)\.ASSETS_FALLBACK_URL\)\);/g,
    "if ($1.length === 0) { $1.push(new URL($2, this.normalizeBaseUrl($3.ASSETS_FALLBACK_URL))); }",
  );

  return out;
}

const FONT_URL_TOKEN_RE = /url\(\s*(['"]?)([^)'"]+)\1\s*\)(?:\s*format\([^)]*\))?/gi;

/**
 * Filters a CSS `@font-face` `src` string so only same-origin (`origin`) or `data:` font URLs remain.
 * Any third-party URL (such as `https://esm.sh/...`) is dropped before `FontFace` can request it.
 */
export function filterFirstPartyFontSource(source: string, origin: string): string {
  if (!source.includes("url(")) return source;
  const cleanOrigin = origin && origin !== "null" ? origin : "";
  const kept: string[] = [];
  for (const match of source.matchAll(FONT_URL_TOKEN_RE)) {
    const rawUrl = (match[2] ?? "").trim();
    if (rawUrl.startsWith("data:")) {
      kept.push(match[0]);
      continue;
    }
    try {
      if (cleanOrigin) {
        const resolved = new URL(rawUrl, cleanOrigin);
        if (resolved.origin === cleanOrigin) {
          kept.push(match[0]);
        }
      } else if (!rawUrl.startsWith("//") && !/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) {
        kept.push(match[0]);
      }
    } catch {
      // Drop malformed URLs.
    }
  }
  return kept.join(", ");
}

const GUARDED_FONT_FACE = Symbol.for(`${PRODUCT.storagePrefix}firstPartyFontFaceGuard`);

function currentOrigin(): string {
  const fromGlobal = typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "";
  if (fromGlobal && fromGlobal !== "null") return fromGlobal;
  const fromWindow =
    typeof window !== "undefined" && typeof window.location?.origin === "string"
      ? window.location.origin
      : "";
  return fromWindow && fromWindow !== "null" ? fromWindow : "";
}

/** Installs an idempotent same-origin guard on `globalThis.FontFace` as runtime defense-in-depth. */
export function installFirstPartyFontFaceGuard(): void {
  if (typeof globalThis === "undefined") return;
  const OriginalFontFace = globalThis.FontFace;
  if (typeof OriginalFontFace !== "function") return;
  if (Reflect.get(OriginalFontFace, GUARDED_FONT_FACE) === true) return;

  const GuardedFontFace = function FontFace(
    this: FontFace,
    family: string,
    source: string | BufferSource,
    descriptors?: FontFaceDescriptors,
  ) {
    const safeSource =
      typeof source === "string" ? filterFirstPartyFontSource(source, currentOrigin()) : source;
    return new OriginalFontFace(family, safeSource, descriptors);
  } as unknown as typeof FontFace;

  GuardedFontFace.prototype = OriginalFontFace.prototype;
  Object.defineProperty(GuardedFontFace, GUARDED_FONT_FACE, { value: true });
  globalThis.FontFace = GuardedFontFace;
}
