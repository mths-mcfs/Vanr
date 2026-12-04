// Fenced code blocks for chat messages: crisp plain-text fallback immediately, lazy per-language
// highlighting with @shikijs/core mapped strictly to #193 CSS tokens, semantic unified diff rendering,
// and an accessible copy button. Everything becomes React elements; no HTML string is ever injected.
import type { HighlighterCore, LanguageInput, ThemedToken } from "@shikijs/core";
import { Icon } from "@vanr/ui";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const THEME_NAME = "vanr";
const MAX_HIGHLIGHT_CHARS = 50_000;
const MAX_DIFF_CHARS = 100_000;
export const MAX_DIFF_LINES = 1_500;
const MAX_CACHE_ENTRIES = 200;
const COPIED_RESET_MS = 2000;

function withinDiffBounds(code: string): boolean {
  if (code.length > MAX_DIFF_CHARS) return false;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 && ++lines > MAX_DIFF_LINES) return false;
  }
  return true;
}

// Shiki FontStyle bitmask (see @shikijs/types).
const FONT_ITALIC = 1;
const FONT_BOLD = 2;
const FONT_UNDERLINE = 4;

export type CodeBlockLabels = {
  copy: string;
  copied: string;
  copyFailed: string;
  copyLabel: string;
  copiedLabel: string;
  plain: string;
  diff: string;
};

export const DEFAULT_CODE_LABELS: CodeBlockLabels = {
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Couldn't copy",
  copyLabel: "Copy code",
  copiedLabel: "Code copied",
  plain: "Plain text",
  diff: "Diff",
};

export type DiffLineKind = "add" | "del" | "hunk" | "meta" | "context";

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

/** Maps a raw fence language tag to a supported canonical name ("diff" or a Shiki lang), or null. */
export function normalizeLanguage(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "") return null;
  const canonical = LANG_ALIASES[cleaned] ?? cleaned;
  if (canonical === "diff" || canonical in LANG_LOADERS) return canonical;
  return null;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Map<string, Promise<void>>();
const tokenCache = new Map<string, readonly (readonly ThemedToken[])[]>();

function getHighlighter(): Promise<HighlighterCore> {
  if (highlighterPromise === null) {
    highlighterPromise = Promise.all([import("@shikijs/core"), import("@shikijs/engine-javascript")]).then(
      ([{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }]) =>
        createHighlighterCore({
          themes: [
            createCssVariablesTheme({
              name: THEME_NAME,
              variablePrefix: "--chat-shiki-",
              variableDefaults: {},
              fontStyle: true,
            }),
          ],
          langs: [],
          engine: createJavaScriptRegexEngine(),
        }),
    );
    highlighterPromise.catch(() => {
      highlighterPromise = null;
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

function cacheKey(lang: string, code: string): string {
  return `${lang}\0${code}`;
}

function rememberTokens(key: string, lines: readonly (readonly ThemedToken[])[]): void {
  if (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, lines);
}

/** Synchronously reads previously tokenized output so virtualized re-mounts avoid flashing. */
export function cachedTokensFor(
  code: string,
  lang: string | null,
): readonly (readonly ThemedToken[])[] | null {
  if (lang === null || lang === "diff") return null;
  return tokenCache.get(cacheKey(lang, code)) ?? null;
}

/** Lazily loads @shikijs/core and the requested grammar, returning CSS-variable-colored token lines. */
export async function highlightCode(
  code: string,
  lang: string,
): Promise<readonly (readonly ThemedToken[])[] | null> {
  if (lang === "diff" || !(lang in LANG_LOADERS) || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const key = cacheKey(lang, code);
  const hit = tokenCache.get(key);
  if (hit !== undefined) return hit;
  try {
    const hl = await getHighlighter();
    await ensureLanguage(hl, lang);
    const { tokens } = hl.codeToTokens(code, { lang, theme: THEME_NAME });
    rememberTokens(key, tokens);
    return tokens;
  } catch {
    return null;
  }
}

async function writeClipboard(text: string): Promise<boolean> {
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

export function CodeBlock({
  code,
  lang,
  labels = DEFAULT_CODE_LABELS,
}: {
  code: string;
  lang?: string;
  labels?: CodeBlockLabels;
}) {
  const canonical = normalizeLanguage(lang);
  const isDiff = canonical === "diff";
  const renderDiff = isDiff && withinDiffBounds(code);
  const [tokens, setTokens] = useState<readonly (readonly ThemedToken[])[] | null>(() =>
    cachedTokensFor(code, canonical),
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (canonical === null || canonical === "diff" || code.length > MAX_HIGHLIGHT_CHARS) {
      setTokens(null);
      return;
    }
    const cached = cachedTokensFor(code, canonical);
    if (cached !== null) {
      setTokens(cached);
      return;
    }
    let active = true;
    setTokens(null);
    void highlightCode(code, canonical).then((result) => {
      if (active && result !== null) setTokens(result);
    });
    return () => {
      active = false;
    };
  }, [code, canonical]);

  useEffect(() => {
    return () => {
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    };
  }, []);

  const onCopy = async () => {
    const ok = await writeClipboard(code);
    setCopyState(ok ? "copied" : "failed");
    if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => {
      setCopyState("idle");
      resetTimer.current = null;
    }, COPIED_RESET_MS);
  };

  const displayLang = isDiff ? labels.diff : lang?.trim() || labels.plain;
  const copyText =
    copyState === "copied" ? labels.copied : copyState === "failed" ? labels.copyFailed : labels.copy;
  const copyAriaLabel = copyState === "copied" ? labels.copiedLabel : labels.copyLabel;
  const copyStatus =
    copyState === "copied" ? labels.copiedLabel : copyState === "failed" ? labels.copyFailed : "";

  return (
    <div
      className="chat-code"
      data-lang={canonical ?? (lang?.trim().toLowerCase() || "plain")}
      data-highlighted={renderDiff || tokens !== null ? "true" : "false"}
    >
      <div className="chat-code__bar">
        <span className="chat-code__lang">{displayLang}</span>
        <button
          type="button"
          className="chat-code__copy"
          aria-label={copyAriaLabel}
          data-copied={copyState === "copied" || undefined}
          data-failed={copyState === "failed" || undefined}
          onClick={() => void onCopy()}
        >
          <Icon icon={copyState === "copied" ? Check : Copy} size="sm" />
          <span>{copyText}</span>
        </button>
        <span className="vr-visually-hidden" role="status" aria-live="polite" aria-atomic="true">
          {copyStatus}
        </span>
      </div>
      {renderDiff ? (
        <pre className="chat-code__pre chat-code__pre--diff">
          <code>
            {classifyDiffLines(code).map(({ line, kind }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: diff lines of a message never reorder.
              <span key={index} className="chat-diff__line" data-diff={kind}>
                {line}
              </span>
            ))}
          </code>
        </pre>
      ) : tokens !== null ? (
        <pre className="chat-code__pre">
          <code>
            {tokens.map((line, lineIndex) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: highlighted lines of a message never reorder.
              <span key={lineIndex} className="chat-code__line">
                {line.map((token, tokenIndex) => {
                  const style = token.fontStyle ?? 0;
                  return (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: tokens within a line never reorder.
                      key={tokenIndex}
                      className="chat-code__token"
                      style={token.color ? { color: token.color } : undefined}
                      data-italic={(style & FONT_ITALIC) !== 0 || undefined}
                      data-bold={(style & FONT_BOLD) !== 0 || undefined}
                      data-underline={(style & FONT_UNDERLINE) !== 0 || undefined}
                    >
                      {token.content}
                    </span>
                  );
                })}
              </span>
            ))}
          </code>
        </pre>
      ) : (
        <pre className="chat-code__pre">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}
