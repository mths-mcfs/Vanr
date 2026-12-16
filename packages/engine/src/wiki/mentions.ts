// Opaque inline entity mentions `@(vanr:<kind>:<id>)` for wiki Markdown.
// Entity titles are never persisted in Markdown so restricted titles cannot leak to unauthorized readers.
import { codeRanges } from "./links";

export const WIKI_MENTION_KINDS = ["person", "agent", "sector", "base", "row", "issue"] as const;
export type WikiMentionKind = (typeof WIKI_MENTION_KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set(WIKI_MENTION_KINDS);
const MENTION_PREFIX = "@(vanr:";
const MAX_MENTION_ID_LEN = 128;

export interface WikiMention {
  kind: WikiMentionKind;
  id: string;
}

export interface WikiMentionMatch extends WikiMention {
  raw: string;
  start: number;
  end: number;
}

export function isWikiMentionKind(value: string): value is WikiMentionKind {
  return KIND_SET.has(value);
}

function isMentionIdChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 46 || // .
    code === 58 || // :
    code === 45 // -
  );
}

export function isValidMentionId(id: string): boolean {
  if (id.length === 0 || id.length > MAX_MENTION_ID_LEN) return false;
  for (let i = 0; i < id.length; i++) {
    if (!isMentionIdChar(id.charCodeAt(i))) return false;
  }
  return true;
}

/** Formats a validated entity mention as `@(vanr:<kind>:<id>)`. */
export function formatWikiMention(mention: WikiMention): string {
  if (!isWikiMentionKind(mention.kind)) {
    throw new RangeError(`Invalid wiki mention kind: ${String(mention.kind)}`);
  }
  if (!isValidMentionId(mention.id)) {
    throw new RangeError(`Invalid wiki mention id: ${mention.id}`);
  }
  return `@(vanr:${mention.kind}:${mention.id})`;
}

/** Matches an opaque `@(vanr:<kind>:<id>)` mention starting exactly at `pos` in `text`. */
export function matchWikiMentionAt(text: string, pos: number): WikiMentionMatch | null {
  if (!text.startsWith(MENTION_PREFIX, pos)) return null;
  const kindStart = pos + MENTION_PREFIX.length;
  const colon = text.indexOf(":", kindStart);
  if (colon <= kindStart || colon - kindStart > 16) return null;
  const kind = text.slice(kindStart, colon);
  if (!isWikiMentionKind(kind)) return null;
  const idStart = colon + 1;
  let i = idStart;
  const maxEnd = Math.min(text.length, idStart + MAX_MENTION_ID_LEN);
  while (i < maxEnd && isMentionIdChar(text.charCodeAt(i))) i++;
  if (i === idStart || i >= text.length || text.charCodeAt(i) !== 41) return null; // ')'
  const id = text.slice(idStart, i);
  const end = i + 1;
  return { kind, id, raw: text.slice(pos, end), start: pos, end };
}

/** Parses an exact `@(vanr:<kind>:<id>)` mention string, returning `null` if invalid. */
export function parseWikiMention(raw: string): WikiMention | null {
  const match = matchWikiMentionAt(raw, 0);
  if (!match || match.end !== raw.length) return null;
  return { kind: match.kind, id: match.id };
}

function isEscaped(text: string, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && text.charCodeAt(i) === 92; i--) slashes++;
  return (slashes & 1) === 1;
}

/** Extracts all opaque `@(vanr:<kind>:<id>)` mentions from Markdown, skipping code spans/fences and escapes. */
export function extractWikiMentions(markdown: string): WikiMentionMatch[] {
  if (!markdown.includes(MENTION_PREFIX)) return [];
  const ranges = codeRanges(markdown);
  const out: WikiMentionMatch[] = [];
  let rangeIdx = 0;
  for (let pos = markdown.indexOf(MENTION_PREFIX); pos >= 0; ) {
    while (rangeIdx < ranges.length && (ranges[rangeIdx]?.[1] ?? 0) <= pos) rangeIdx++;
    const current = ranges[rangeIdx];
    if (current && pos >= current[0] && pos < current[1]) {
      pos = markdown.indexOf(MENTION_PREFIX, current[1]);
      continue;
    }
    if (!isEscaped(markdown, pos)) {
      const match = matchWikiMentionAt(markdown, pos);
      if (match) {
        out.push(match);
        pos = markdown.indexOf(MENTION_PREFIX, match.end);
        continue;
      }
    }
    pos = markdown.indexOf(MENTION_PREFIX, pos + 1);
  }
  return out;
}

/** Replaces opaque `@(vanr:<kind>:<id>)` mentions in plain text (for safe excerpts and exports). */
export function stripWikiMentions(text: string, replacement = " "): string {
  if (!text.includes(MENTION_PREFIX)) return text;
  let out = "";
  let last = 0;
  for (let pos = text.indexOf(MENTION_PREFIX); pos >= 0; ) {
    const match = matchWikiMentionAt(text, pos);
    if (match) {
      out += text.slice(last, pos) + replacement;
      last = match.end;
      pos = text.indexOf(MENTION_PREFIX, match.end);
    } else {
      pos = text.indexOf(MENTION_PREFIX, pos + 1);
    }
  }
  return last === 0 ? text : out + text.slice(last);
}
