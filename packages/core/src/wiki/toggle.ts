// Shared `<details><summary>` grouping matching Milkdown, server, and provenance boundaries.

export interface ToggleOpenMatch {
  summary: string;
  summaryTagStart: number;
  summaryTagEnd: number;
  summaryTextStart: number;
  summaryTextEnd: number;
}

export interface ToggleGroupAdapter<T> {
  htmlOf(item: T): string | null;
  createToggle(open: T, match: ToggleOpenMatch, body: T[], close: T | null): T;
}

const SUMMARY_OPEN = "<summary>";
const SUMMARY_CLOSE = "</summary>";

/** Caps nesting so pathological input cannot overflow Yjs/ProseMirror recursion. */
export const MAX_TOGGLE_DEPTH = 16;

/** ASCII-only case-insensitive prefix match at `at` without shifting UTF-16 offsets (e.g. `İ`). */
export function matchesAsciiIgnoreCase(str: string, at: number, lowerAscii: string): boolean {
  if (at < 0 || at + lowerAscii.length > str.length) return false;
  for (let i = 0; i < lowerAscii.length; i++) {
    let c = str.charCodeAt(at + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lowerAscii.charCodeAt(i)) return false;
  }
  return true;
}

/** ASCII-only case-insensitive search without `.toLowerCase()` length expansion (e.g. `İ` -> `i\u0307`). */
export function indexOfAsciiIgnoreCase(str: string, lowerAscii: string, from = 0): number {
  const end = str.length - lowerAscii.length;
  for (let i = Math.max(0, from); i <= end; i++) {
    if (matchesAsciiIgnoreCase(str, i, lowerAscii)) return i;
  }
  return -1;
}

export function encodeToggleSummary(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function decodeToggleSummary(raw: string): string {
  return raw.replace(/&(lt|gt|amp);/g, (_, entity: string) =>
    entity === "lt" ? "<" : entity === "gt" ? ">" : "&",
  );
}

function matchTogglePrefix(raw: string): { match: ToggleOpenMatch; afterSummary: number } | null {
  let pos = 0;
  while (pos < raw.length && (raw.charCodeAt(pos) === 32 || raw.charCodeAt(pos) === 9)) pos++;
  if (!matchesAsciiIgnoreCase(raw, pos, "<details>")) return null;
  pos += 9;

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
  if (!matchesAsciiIgnoreCase(raw, pos, SUMMARY_OPEN)) return null;
  const summaryTextStart = pos + SUMMARY_OPEN.length;

  // Find `</summary>` on the same line without `.toLowerCase()` so Unicode case folding cannot shift offsets.
  const closeIdx = indexOfAsciiIgnoreCase(raw, SUMMARY_CLOSE, summaryTextStart);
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

function isHtmlTagBoundary(code: number): boolean {
  return (
    Number.isNaN(code) ||
    code === 62 ||
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 12
  );
}

function scanDetailsBalance(raw: string): { opens: number; closes: number } {
  let opens = 0;
  let closes = 0;
  let i = raw.indexOf("<");
  while (i >= 0) {
    if (raw.startsWith("<!--", i)) {
      const end = raw.indexOf("-->", i + 4);
      if (end < 0) break;
      i = raw.indexOf("<", end + 3);
      continue;
    }
    if (matchesAsciiIgnoreCase(raw, i, "<details") && isHtmlTagBoundary(raw.charCodeAt(i + 8))) {
      opens++;
      i = raw.indexOf("<", i + 8);
      continue;
    }
    if (matchesAsciiIgnoreCase(raw, i, "</details")) {
      let j = i + 9;
      while (
        j < raw.length &&
        (raw.charCodeAt(j) === 32 ||
          raw.charCodeAt(j) === 9 ||
          raw.charCodeAt(j) === 10 ||
          raw.charCodeAt(j) === 13)
      ) {
        j++;
      }
      if (j < raw.length && raw.charCodeAt(j) === 62) {
        if (opens > 0) opens--;
        else closes++;
        i = raw.indexOf("<", j + 1);
        continue;
      }
    }
    i = raw.indexOf("<", i + 1);
  }
  return { opens, closes };
}

export function parseToggleOpenHtml(raw: string): ToggleOpenMatch | null {
  const prefix = matchTogglePrefix(raw);
  if (!prefix) return null;
  return isHorizontalWsOnly(raw, prefix.afterSummary) ? prefix.match : null;
}

export function parseToggleEmptyHtml(raw: string): ToggleOpenMatch | null {
  const prefix = matchTogglePrefix(raw);
  if (!prefix) return null;
  let pos = prefix.afterSummary;
  while (pos < raw.length) {
    const ch = raw.charCodeAt(pos);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) pos++;
    else break;
  }
  if (!matchesAsciiIgnoreCase(raw, pos, "</details>")) return null;
  return isHorizontalWsOnly(raw, pos + 10) ? prefix.match : null;
}

export function isToggleCloseHtml(raw: string): boolean {
  let pos = 0;
  while (pos < raw.length && (raw.charCodeAt(pos) === 32 || raw.charCodeAt(pos) === 9)) pos++;
  if (!matchesAsciiIgnoreCase(raw, pos, "</details>")) return false;
  return isHorizontalWsOnly(raw, pos + 10);
}

/** Linear-pass toggle grouper balancing non-canonical `<details>` inside outer toggles. */
export function groupToggleItems<T>(
  items: readonly T[],
  adapter: ToggleGroupAdapter<T>,
  maxDepth = MAX_TOGGLE_DEPTH,
): T[] {
  const stack: { open: T; match: ToggleOpenMatch; body: T[]; rawDepth: number }[] = [];
  const root: T[] = [];
  let rootRawDepth = 0;
  const currentTarget = (): T[] => (stack.length > 0 ? (stack[stack.length - 1]?.body ?? root) : root);
  const currentRawDepth = (): number =>
    stack.length > 0 ? (stack[stack.length - 1]?.rawDepth ?? 0) : rootRawDepth;
  const setCurrentRawDepth = (depth: number): void => {
    const top = stack[stack.length - 1];
    if (top) top.rawDepth = depth;
    else rootRawDepth = depth;
  };

  for (const item of items) {
    const html = adapter.htmlOf(item);
    if (html !== null) {
      const rawDepth = currentRawDepth();
      if (rawDepth === 0) {
        const emptyMatch = parseToggleEmptyHtml(html);
        if (emptyMatch !== null) {
          if (stack.length < maxDepth) {
            currentTarget().push(adapter.createToggle(item, emptyMatch, [], null));
          } else {
            currentTarget().push(item);
          }
          continue;
        }
        const openMatch = parseToggleOpenHtml(html);
        if (openMatch !== null) {
          if (stack.length < maxDepth) {
            stack.push({ open: item, match: openMatch, body: [], rawDepth: 0 });
          } else {
            setCurrentRawDepth(1);
            currentTarget().push(item);
          }
          continue;
        }
        if (stack.length > 0 && isToggleCloseHtml(html)) {
          const frame = stack.pop();
          if (frame) {
            currentTarget().push(adapter.createToggle(frame.open, frame.match, frame.body, item));
          }
          continue;
        }
      } else {
        if (isToggleCloseHtml(html)) {
          setCurrentRawDepth(rawDepth - 1);
          currentTarget().push(item);
          continue;
        }
        if (parseToggleEmptyHtml(html) !== null) {
          currentTarget().push(item);
          continue;
        }
        if (parseToggleOpenHtml(html) !== null) {
          setCurrentRawDepth(rawDepth + 1);
          currentTarget().push(item);
          continue;
        }
      }

      // Track non-canonical `<details>` balance so inner closes never close outer toggles.
      const { opens, closes } = scanDetailsBalance(html);
      if (opens > 0 || closes > 0) {
        let nextDepth = rawDepth;
        if (closes > 0) nextDepth = Math.max(0, nextDepth - closes);
        if (opens > 0) nextDepth += opens;
        setCurrentRawDepth(nextDepth);
      }
      currentTarget().push(item);
      continue;
    }
    currentTarget().push(item);
  }

  // Unwind any unclosed `<details>` frames in order without losing their children or overflowing spread args.
  if (stack.length > 0) {
    for (const frame of stack) {
      root.push(frame.open);
      for (const child of frame.body) root.push(child);
    }
  }

  return root;
}
