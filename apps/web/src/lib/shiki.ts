// Shared lazy @shikijs/core highlighter, language registry, diff classifier, and clipboard helper
// used by both chat code blocks and the wiki editor. Every token color maps to CSS variables
// (--chat-shiki-* or --wiki-shiki-*) backed by --vr-* design tokens, so light and dark themes
// adapt automatically without raw colors or re-tokenization.
import type { HighlighterCore, LanguageInput, ThemedToken } from "@shikijs/core";

export type { ThemedToken } from "@shikijs/core";

export const SHIKI_THEME_CHAT = "vanr" as const;
export const SHIKI_THEME_WIKI = "vanr-wiki" as const;
export type ShikiThemeName = typeof SHIKI_THEME_CHAT | typeof SHIKI_THEME_WIKI;

export const MAX_HIGHLIGHT_CHARS = 50_000;
export const MAX_DIFF_CHARS = 100_000;
export const MAX_DIFF_LINES = 1_500;
const MAX_CACHE_ENTRIES = 200;

// Shiki FontStyle bitmask (see @shikijs/types).
export const FONT_ITALIC = 1;
export const FONT_BOLD = 2;
export const FONT_UNDERLINE = 4;

export type DiffLineKind = "add" | "del" | "hunk" | "meta" | "context";

export function withinDiffBounds(code: string): boolean {
  if (code.length > MAX_DIFF_CHARS) return false;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 && ++lines > MAX_DIFF_LINES) return false;
  }
  return true;
}

/** Classifies a single line of a unified diff fence for semantic token styling. */
export function classifyDiffLine(line: string, inHunk = false): DiffLineKind {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("diff --git ")) return "meta";
  if (!inHunk && (line.startsWith("+++") || line.startsWith("---") || line.startsWith("index "))) {
    return "meta";
  }
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Classifies all lines of a unified diff, tracking hunk line counts so multi-file headers stay `meta`. */
export function classifyDiffLines(code: string): { line: string; kind: DiffLineKind }[] {
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  return code.split("\n").map((line) => {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      oldLeft = 0;
      newLeft = 0;
      return { line, kind: "meta" };
    }
    if (line.startsWith("@@")) {
      const match = HUNK_HEADER.exec(line);
      if (match !== null) {
        oldLeft = match[2] === undefined ? 1 : Number(match[2]);
        newLeft = match[4] === undefined ? 1 : Number(match[4]);
        inHunk = oldLeft > 0 || newLeft > 0;
      } else {
        oldLeft = Number.POSITIVE_INFINITY;
        newLeft = Number.POSITIVE_INFINITY;
        inHunk = true;
      }
      return { line, kind: "hunk" };
    }
    const kind = classifyDiffLine(line, inHunk);
    if (inHunk && !line.startsWith("\\ ")) {
      if (kind === "del") oldLeft = Math.max(0, oldLeft - 1);
      else if (kind === "add") newLeft = Math.max(0, newLeft - 1);
      else {
        oldLeft = Math.max(0, oldLeft - 1);
        newLeft = Math.max(0, newLeft - 1);
      }
      if (oldLeft === 0 && newLeft === 0) inHunk = false;
    }
    return { line, kind };
  });
}

// Curated fine-grained dynamic imports: Vite splits each grammar into its own tiny lazy chunk
// instead of bundling the full all-languages Shiki payload.
const LANG_LOADERS: Record<string, () => Promise<LanguageInput>> = {
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  elixir: () => import("@shikijs/langs/elixir"),
  go: () => import("@shikijs/langs/go"),
  graphql: () => import("@shikijs/langs/graphql"),
  hcl: () => import("@shikijs/langs/hcl"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  lua: () => import("@shikijs/langs/lua"),
  markdown: () => import("@shikijs/langs/markdown"),
  php: () => import("@shikijs/langs/php"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  sql: () => import("@shikijs/langs/sql"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
  zig: () => import("@shikijs/langs/zig"),
};

const LANG_ALIASES: Record<string, string> = {
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  cxx: "cpp",
  diff: "diff",
  docker: "dockerfile",
  dotenv: "ini",
  env: "ini",
  ex: "elixir",
  exs: "elixir",
  golang: "go",
  gql: "graphql",
  hpp: "cpp",
  htm: "html",
  js: "javascript",
  kt: "kotlin",
  md: "markdown",
  mjs: "javascript",
  patch: "diff",
  postgres: "sql",
  postgresql: "sql",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  svg: "xml",
  terraform: "hcl",
  tf: "hcl",
  ts: "typescript",
  yml: "yaml",
  zsh: "bash",
};

export const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  bash: "Bash",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  diff: "Diff",
  dockerfile: "Dockerfile",
  elixir: "Elixir",
  go: "Go",
  graphql: "GraphQL",
  hcl: "HCL",
  html: "HTML",
  ini: "INI",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  jsonc: "JSONC",
  jsx: "JSX",
  kotlin: "Kotlin",
  lua: "Lua",
  markdown: "Markdown",
  php: "PHP",
  python: "Python",
  ruby: "Ruby",
  rust: "Rust",
  sql: "SQL",
  swift: "Swift",
  toml: "TOML",
  tsx: "TSX",
  typescript: "TypeScript",
  xml: "XML",
  yaml: "YAML",
  zig: "Zig",
};

export const SELECTABLE_LANGUAGES: readonly { value: string; label: string }[] = Object.entries(
  LANGUAGE_LABELS,
)
  .map(([value, label]) => ({ value, label }))
  .sort((a, b) => a.label.localeCompare(b.label));

/** Maps a raw fence language tag to a supported canonical name ("diff" or a Shiki lang), or null. */
export function normalizeLanguage(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "") return null;
  const canonical = Object.hasOwn(LANG_ALIASES, cleaned) ? (LANG_ALIASES[cleaned] ?? cleaned) : cleaned;
  if (canonical === "diff" || Object.hasOwn(LANG_LOADERS, canonical)) return canonical;
  return null;
}

/** Whether `lang` is a canonical grammar supported by Shiki highlighting (excluding unified `diff`). */
export function isHighlightableLanguage(lang: string | null): lang is string {
  return lang !== null && lang !== "diff" && Object.hasOwn(LANG_LOADERS, lang);
}

/** Escapes raw text for safe HTML fallback when needed. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

let highlighterInstance: HighlighterCore | null = null;
let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Map<string, Promise<void>>();
const tokenCache = new Map<string, readonly (readonly ThemedToken[])[]>();

function getHighlighter(): Promise<HighlighterCore> {
  if (highlighterPromise === null) {
    highlighterPromise = Promise.all([import("@shikijs/core"), import("@shikijs/engine-javascript")]).then(
      async ([{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }]) => {
        const hl = await createHighlighterCore({
          themes: [
            createCssVariablesTheme({
              name: SHIKI_THEME_CHAT,
              variablePrefix: "--chat-shiki-",
              variableDefaults: {},
              fontStyle: true,
            }),
            createCssVariablesTheme({
              name: SHIKI_THEME_WIKI,
              variablePrefix: "--wiki-shiki-",
              variableDefaults: {},
              fontStyle: true,
            }),
          ],
          langs: [],
          engine: createJavaScriptRegexEngine(),
        });
        highlighterInstance = hl;
        return hl;
      },
    );
    highlighterPromise.catch(() => {
      highlighterPromise = null;
      highlighterInstance = null;
    });
  }
  return highlighterPromise;
}

async function ensureLanguage(hl: HighlighterCore, lang: string): Promise<void> {
  if (hl.getLoadedLanguages().includes(lang)) return;
  let pending = loadedLangs.get(lang);
  if (pending === undefined) {
    const load = LANG_LOADERS[lang];
    if (load === undefined) return;
    pending = load()
      .then((grammar) => hl.loadLanguage(grammar))
      .catch((error) => {
        loadedLangs.delete(lang);
        throw error;
      });
    loadedLangs.set(lang, pending);
  }
  await pending;
}

function cacheKey(theme: ShikiThemeName, lang: string, code: string): string {
  return `${theme}\0${lang}\0${code}`;
}

function rememberTokens(key: string, lines: readonly (readonly ThemedToken[])[]): void {
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, lines);
}

/** Synchronously reads previously tokenized output so re-mounts avoid flashing plain text. */
export function cachedTokensFor(
  code: string,
  lang: string | null,
  theme: ShikiThemeName = SHIKI_THEME_CHAT,
): readonly (readonly ThemedToken[])[] | null {
  if (!isHighlightableLanguage(lang)) return null;
  return tokenCache.get(cacheKey(theme, lang, code)) ?? null;
}

/**
 * Synchronously tokenizes `code` when both Shiki and the grammar for `lang` are already loaded.
 * Returns null if either is still unloaded so callers can fall back to `highlightCode`.
 */
export function tokenizeIfLoaded(
  code: string,
  lang: string | null,
  theme: ShikiThemeName = SHIKI_THEME_CHAT,
): readonly (readonly ThemedToken[])[] | null {
  if (!isHighlightableLanguage(lang) || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const key = cacheKey(theme, lang, code);
  const hit = tokenCache.get(key);
  if (hit !== undefined) return hit;
  if (highlighterInstance === null || !highlighterInstance.getLoadedLanguages().includes(lang)) return null;
  try {
    const { tokens } = highlighterInstance.codeToTokens(code, { lang, theme });
    rememberTokens(key, tokens);
    return tokens;
  } catch {
    return null;
  }
}

/** Lazily loads @shikijs/core and the grammar for `lang` so subsequent calls can tokenize synchronously. */
export async function loadLanguage(lang: string): Promise<boolean> {
  if (!isHighlightableLanguage(lang)) return false;
  try {
    const hl = await getHighlighter();
    await ensureLanguage(hl, lang);
    return true;
  } catch {
    return false;
  }
}

/** Lazily loads @shikijs/core and the requested grammar, returning CSS-variable-colored token lines. */
export async function highlightCode(
  code: string,
  lang: string,
  theme: ShikiThemeName = SHIKI_THEME_CHAT,
): Promise<readonly (readonly ThemedToken[])[] | null> {
  if (!isHighlightableLanguage(lang) || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const key = cacheKey(theme, lang, code);
  const hit = tokenCache.get(key);
  if (hit !== undefined) return hit;
  try {
    const hl = await getHighlighter();
    await ensureLanguage(hl, lang);
    const { tokens } = hl.codeToTokens(code, { lang, theme });
    rememberTokens(key, tokens);
    return tokens;
  } catch {
    return null;
  }
}

/** Copies text to the clipboard without throwing on rejected permissions or missing APIs. */
export async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the selection-based fallback below.
    }
  }
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}
