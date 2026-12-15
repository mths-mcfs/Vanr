// Canonical grouping and summary encoding for Markdown `<details><summary>...</summary>` toggle blocks.
// Shared across Milkdown (`milkdown.ts`), server block preservation (`wiki-md.ts`), proposals, and
// synchronous provenance splitting (`provenance.ts`) so every parser sees identical block boundaries.

export interface ToggleOpenMatch {
  /** Decoded plain-text summary. */
  summary: string;
  /** Start offset of `<summary>` relative to the matched raw HTML snippet. */
  summaryTagStart: number;
  /** End offset immediately after `</summary>` relative to the matched raw HTML snippet. */
  summaryTagEnd: number;
  /** Start offset of the summary inner text relative to the matched raw HTML snippet. */
  summaryTextStart: number;
  /** End offset of the summary inner text relative to the matched raw HTML snippet. */
  summaryTextEnd: number;
}

export interface ToggleGroupAdapter<T> {
  /** Returns the raw HTML text when `item` is an HTML block node, or `null` otherwise. */
  htmlOf(item: T): string | null;
  /** Builds a grouped toggle item from its opening HTML node, matched summary metadata, body children, and optional closing HTML node (omitted for single-block empty toggles). */
  createToggle(open: T, match: ToggleOpenMatch, body: T[], close: T | null): T;
}

const SUMMARY_OPEN = "<summary>";
const SUMMARY_CLOSE = "</summary>";

/** Encodes toggle summary text into single-line HTML-safe text inside `<summary>...</summary>`. */
export function encodeToggleSummary(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Decodes HTML-escaped entities produced by `encodeToggleSummary`. */
export function decodeToggleSummary(raw: string): string {
  return raw.replace(/&(lt|gt|amp);/g, (_, entity: string) =>
    entity === "lt" ? "<" : entity === "gt" ? ">" : "&",
  );
}

/**
 * Matches the `<details>\s*<summary>...</summary>` prefix at the start of `raw` (after optional leading
 * horizontal whitespace) and returns the summary match plus the index immediately after `</summary>`.
 */
function matchTogglePrefix(raw: string): { match: ToggleOpenMatch; afterSummary: number } | null {
  let pos = 0;
  while (pos < raw.length && (raw.charCodeAt(pos) === 32 || raw.charCodeAt(pos) === 9)) pos++;
  if (raw.slice(pos, pos + 9).toLowerCase() !== "<details>") return null;
  pos += 9;

  // Allow optional whitespace (including one line break) between `<details>` and `<summary>`.
  let newlines = 0;
  while (pos < raw.length) {
    const ch = raw.charCodeAt(pos);
    if (ch === 32 || ch === 9) {
      pos++;
    } else if (ch === 13) {
      if (newlines > 0) return null;
      pos++;
      if (raw.charCodeAt(pos) === 10) pos++;
      newlines++;
    } else if (ch === 10) {
      if (newlines > 0) return null;
      pos++;
      newlines++;
    } else {
      break;
    }
  }

  const summaryTagStart = pos;
  if (raw.slice(pos, pos + SUMMARY_OPEN.length).toLowerCase() !== SUMMARY_OPEN) return null;
  const summaryTextStart = pos + SUMMARY_OPEN.length;

  // Find `</summary>` on the same line (linear scan, no regex backtracking).
  const lower = raw.toLowerCase();
  const closeIdx = lower.indexOf(SUMMARY_CLOSE, summaryTextStart);
  if (closeIdx < 0) return null;
  const rawSummary = raw.slice(summaryTextStart, closeIdx);
  if (rawSummary.includes("\n") || rawSummary.includes("\r")) return null;

  const summaryTagEnd = closeIdx + SUMMARY_CLOSE.length;
  return {
    match: {
      summary: decodeToggleSummary(rawSummary),
      summaryTagStart,
      summaryTagEnd,
      summaryTextStart,
      summaryTextEnd: closeIdx,
    },
    afterSummary: summaryTagEnd,
  };
}

function isHorizontalWsOnly(s: string, from: number): boolean {
  for (let i = from; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

/** Matches an opening toggle HTML block (`<details><summary>...</summary>`). */
export function parseToggleOpenHtml(raw: string): ToggleOpenMatch | null {
  const prefix = matchTogglePrefix(raw);
  if (!prefix) return null;
  return isHorizontalWsOnly(raw, prefix.afterSummary) ? prefix.match : null;
}

/** Matches a self-contained empty toggle HTML block (`<details><summary>...</summary></details>`). */
export function parseToggleEmptyHtml(raw: string): ToggleOpenMatch | null {
  const prefix = matchTogglePrefix(raw);
  if (!prefix) return null;
  let pos = prefix.afterSummary;
  while (pos < raw.length) {
    const ch = raw.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos++;
    else break;
  }
  if (raw.slice(pos, pos + 10).toLowerCase() !== "</details>") return null;
  return isHorizontalWsOnly(raw, pos + 10) ? prefix.match : null;
}

/** Matches a closing toggle HTML block (`</details>`). */
export function isToggleCloseHtml(raw: string): boolean {
  let pos = 0;
  while (pos < raw.length && (raw.charCodeAt(pos) === 32 || raw.charCodeAt(pos) === 9)) pos++;
  if (raw.slice(pos, pos + 10).toLowerCase() !== "</details>") return false;
  return isHorizontalWsOnly(raw, pos + 10);
}

/**
 * Groups matching `<details><summary>...</summary>`, inner blocks, and `</details>` sequences into
 * single toggle items in one linear pass. Supports nested toggles and leaves unclosed openers intact.
 */
export function groupToggleItems<T>(items: readonly T[], adapter: ToggleGroupAdapter<T>): T[] {
  const stack: { open: T; match: ToggleOpenMatch; body: T[] }[] = [];
  const root: T[] = [];
  const currentTarget = (): T[] => (stack.length > 0 ? (stack[stack.length - 1]?.body ?? root) : root);

  for (const item of items) {
    const html = adapter.htmlOf(item);
    if (html !== null) {
      const emptyMatch = parseToggleEmptyHtml(html);
      if (emptyMatch !== null) {
        currentTarget().push(adapter.createToggle(item, emptyMatch, [], null));
        continue;
      }
      const openMatch = parseToggleOpenHtml(html);
      if (openMatch !== null) {
        stack.push({ open: item, match: openMatch, body: [] });
        continue;
      }
      if (stack.length > 0 && isToggleCloseHtml(html)) {
        const frame = stack.pop();
        if (frame) {
          currentTarget().push(adapter.createToggle(frame.open, frame.match, frame.body, item));
        }
        continue;
      }
    }
    currentTarget().push(item);
  }

  // Unwind any unclosed `<details>` frames in order without losing their children.
  if (stack.length > 0) {
    for (const frame of stack) {
      root.push(frame.open, ...frame.body);
    }
  }

  return root;
}
