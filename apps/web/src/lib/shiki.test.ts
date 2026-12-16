import { describe, expect, test } from "bun:test";
import {
  cachedTokensFor,
  escapeHtml,
  highlightCode,
  isHighlightableLanguage,
  MAX_HIGHLIGHT_CHARS,
  normalizeLanguage,
  SHIKI_THEME_CHAT,
  SHIKI_THEME_WIKI,
  tokenizeIfLoaded,
  writeClipboard,
} from "./shiki.ts";

describe("shared Shiki helper", () => {
  test("normalizes aliases, rejects unknown languages, and escapes fallback HTML", () => {
    expect(normalizeLanguage("TS")).toBe("typescript");
    expect(normalizeLanguage("py")).toBe("python");
    expect(normalizeLanguage("yml")).toBe("yaml");
    expect(normalizeLanguage("patch")).toBe("diff");
    expect(normalizeLanguage("mermaid")).toBeNull();
    expect(normalizeLanguage("not-a-lang")).toBeNull();
    expect(normalizeLanguage("")).toBeNull();

    expect(isHighlightableLanguage("typescript")).toBe(true);
    expect(isHighlightableLanguage("diff")).toBe(false);
    expect(isHighlightableLanguage(null)).toBe(false);

    expect(escapeHtml("<script>alert(\"x\") & 'y'</script>")).toBe(
      "&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;",
    );
  });

  test("highlights lazily with CSS-variable themes for chat and wiki, caches tokens, and supports sync re-tokenization", async () => {
    const code = 'const title: string = "Vanr";';
    const wikiTokens = await highlightCode(code, "typescript", SHIKI_THEME_WIKI);
    expect(wikiTokens).not.toBeNull();
    const flatWiki = wikiTokens?.flat() ?? [];
    expect(flatWiki.length).toBeGreaterThan(2);

    const literalColor = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla|oklch)\(/i;
    for (const token of flatWiki) {
      if (token.color) {
        expect(literalColor.test(token.color)).toBe(false);
        expect(token.color.startsWith("var(--wiki-shiki-")).toBe(true);
      }
    }

    expect(cachedTokensFor(code, "typescript", SHIKI_THEME_WIKI)).toBe(wikiTokens);

    // Chat theme stays isolated under `--chat-shiki-`.
    const chatTokens = await highlightCode(code, "typescript", SHIKI_THEME_CHAT);
    expect(chatTokens).not.toBeNull();
    for (const token of chatTokens?.flat() ?? []) {
      if (token.color) expect(token.color.startsWith("var(--chat-shiki-")).toBe(true);
    }

    // Once the typescript grammar is loaded, new snippets tokenize synchronously.
    const nextTokens = tokenizeIfLoaded("export const n = 123;", "typescript", SHIKI_THEME_WIKI);
    expect(nextTokens).not.toBeNull();
    expect(nextTokens?.flat().some((t) => t.content === "export")).toBe(true);
  });

  test("returns null cleanly for unsupported languages, diff, and oversized snippets", async () => {
    expect(await highlightCode("hello", "unknownlang", SHIKI_THEME_WIKI)).toBeNull();
    expect(await highlightCode("+added", "diff", SHIKI_THEME_WIKI)).toBeNull();
    expect(
      await highlightCode("x".repeat(MAX_HIGHLIGHT_CHARS + 1), "typescript", SHIKI_THEME_WIKI),
    ).toBeNull();
  });

  test("writeClipboard handles success and rejected clipboard permissions without throwing", async () => {
    const original = navigator.clipboard;
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    try {
      expect(await writeClipboard("alpha")).toBe(true);
      expect(copied).toBe("alpha");

      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error("Permission denied");
          },
        },
      });
      const origExec = document.execCommand;
      document.execCommand = () => false;
      try {
        expect(await writeClipboard("beta")).toBe(false);
      } finally {
        document.execCommand = origExec;
      }
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: original });
    }
  });
});
