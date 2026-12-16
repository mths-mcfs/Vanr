// Fenced code blocks for chat messages: crisp plain-text fallback immediately, lazy per-language
// highlighting with @shikijs/core mapped strictly to #193 CSS tokens, semantic unified diff rendering,
// and an accessible copy button. Everything becomes React elements; no HTML string is ever injected.
import { Icon } from "@vanr/ui";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  cachedTokensFor,
  classifyDiffLine,
  classifyDiffLines,
  type DiffLineKind,
  FONT_BOLD,
  FONT_ITALIC,
  FONT_UNDERLINE,
  highlightCode,
  MAX_DIFF_LINES,
  MAX_HIGHLIGHT_CHARS,
  normalizeLanguage,
  SHIKI_THEME_CHAT,
  type ThemedToken,
  withinDiffBounds,
  writeClipboard,
} from "../../lib/shiki.ts";

export {
  cachedTokensFor,
  classifyDiffLine,
  classifyDiffLines,
  type DiffLineKind,
  highlightCode,
  MAX_DIFF_LINES,
  normalizeLanguage,
};

const COPIED_RESET_MS = 2000;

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
    cachedTokensFor(code, canonical, SHIKI_THEME_CHAT),
  );
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (canonical === null || canonical === "diff" || code.length > MAX_HIGHLIGHT_CHARS) {
      setTokens(null);
      return;
    }
    const cached = cachedTokensFor(code, canonical, SHIKI_THEME_CHAT);
    if (cached !== null) {
      setTokens(cached);
      return;
    }
    let active = true;
    setTokens(null);
    void highlightCode(code, canonical, SHIKI_THEME_CHAT).then((result) => {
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
