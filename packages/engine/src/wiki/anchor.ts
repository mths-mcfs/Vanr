// Contextual TextQuoteSelector anchor resolution shared between the server and the web editor.
// Locates a quoted passage by its surrounding prefix and suffix (and optional stored position hint),
// resolving unique matches directly, disambiguating repeated occurrences deterministically, and
// returning null when the passage is gone or ambiguous.
import type { WikiAnchor } from "@vanr/contract";

export const CONTEXT = 32;
/** Occurrences of the quote checked one by one when the whole context does not appear. */
export const LOCATE_CANDIDATES = 500;
/**
 * When the whole context isn't in the text, the occurrence that keeps the most of it is the candidate, and it
 * takes the comment only if it keeps this share of the context the anchor stored (before and after, added),
 * or one whole side of it at least `MIN_SIDE` long. Otherwise the comment is an orphan: the same words
 * elsewhere, among other text, are not the passage, and in doubt the comment is not moved.
 */
export const MIN_CONTEXT_SHARE = 0.6;
export const MIN_SIDE = 8;

export interface LocateStats {
  checked: number;
}

export interface LocateOptions {
  /** Occurrences scored (lets tests prove the candidate ceiling by count rather than wall clock). */
  stats?: LocateStats;
  /**
   * When true, ties between multiple equally good occurrences return `null` instead of guessing the
   * first one. Inline highlights use this so uncertain anchors stay silent rather than marking the
   * wrong passage.
   */
  requireUnique?: boolean;
  /**
   * Optional filter rejecting candidate ranges `[start, end)` that fail structural checks
   * (such as matching inside an inline atom or across incompatible formatting marks).
   */
  isValidCandidate?: (start: number, end: number) => boolean;
}

export interface TextQuoteRange {
  start: number;
  end: number;
}

/** The anchor of a passage that starts at `at` in the text. */
export function anchorAt(text: string, at: number, length: number): WikiAnchor {
  return {
    quote: text.slice(at, at + length),
    prefix: text.slice(Math.max(0, at - CONTEXT), at),
    suffix: text.slice(at + length, at + length + CONTEXT),
    position: at,
  };
}

/** How many characters before `end` in the text match the end of `prefix` (without copying the text). */
const tailMatch = (text: string, end: number, prefix: string) => {
  let n = 0;
  while (n < prefix.length && end - 1 - n >= 0 && text[end - 1 - n] === prefix[prefix.length - 1 - n]) n++;
  return n;
};

const headMatch = (text: string, start: number, suffix: string) => {
  let n = 0;
  while (n < suffix.length && start + n < text.length && text[start + n] === suffix[n]) n++;
  return n;
};

/**
 * Where the anchor is in the text. First the whole context (before + quote + after): at the stored `position`
 * if it's still there, else the unique occurrence or the one nearest `position` over every occurrence.
 * If the text around it changed, the occurrence of the quote that keeps the most context, looking at most at
 * `LOCATE_CANDIDATES` of them, nearest `position` on a tie, and only if it keeps enough of it
 * (`MIN_CONTEXT_SHARE`, `MIN_SIDE`). When `requireUnique` is true, ties without a closer `position` return
 * `null`. The search is literal (`indexOf`): the quote's characters are never a pattern.
 */
export function locateAnchor(text: string, anchor: WikiAnchor, options?: LocateOptions): number | null {
  const { quote, prefix, suffix, position } = anchor;
  if (!quote) return null;
  const stats = options?.stats;
  const requireUnique = options?.requireUnique === true;
  const isValidCandidate = options?.isValidCandidate;
  const valid = (start: number) =>
    isValidCandidate === undefined || isValidCandidate(start, start + quote.length);

  const whole = prefix + quote + suffix;
  if (
    position !== undefined &&
    position >= prefix.length &&
    text.startsWith(whole, position - prefix.length) &&
    valid(position)
  ) {
    return position;
  }

  let firstValid: number | null = null;
  let bestAt = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  let wholeCount = 0;
  let wholeTied = false;
  // One linear pass over the page (at most MAX_BODY): no ceiling, so the passage is never cut off.
  for (let at = text.indexOf(whole); at !== -1; at = text.indexOf(whole, at + 1)) {
    const candidate = at + prefix.length;
    if (position !== undefined && firstValid !== null && candidate - position > bestDist) {
      break;
    }
    if (!valid(candidate)) continue;
    wholeCount++;
    if (firstValid === null) {
      if (position === undefined && !requireUnique) return candidate;
      firstValid = candidate;
      bestAt = candidate;
      bestDist = position !== undefined ? Math.abs(candidate - position) : 0;
    } else if (position === undefined) {
      // Unique mode without a position hint: 2 valid whole-context matches already prove ambiguity.
      return null;
    } else {
      const dist = Math.abs(candidate - position);
      if (dist < bestDist) {
        bestAt = candidate;
        bestDist = dist;
        wholeTied = false;
      } else if (dist === bestDist) {
        wholeTied = true;
      }
    }
  }
  if (wholeCount === 1 && firstValid !== null) return firstValid;
  if (wholeCount > 1) {
    if (position === undefined) return requireUnique ? null : firstValid;
    return requireUnique && wholeTied ? null : bestAt;
  }
  if (prefix.length === 0 && suffix.length === 0) return null;

  let best: { at: number; before: number; after: number } | null = null;
  let tied = false;
  let seen = 0;
  let at = text.indexOf(quote);
  for (; at !== -1 && seen < LOCATE_CANDIDATES; seen++) {
    if (stats) stats.checked++;
    const before = tailMatch(text, at, prefix);
    const after = headMatch(text, at + quote.length, suffix);
    const score = before + after;
    const top = best ? best.before + best.after : -1;
    if (score > top) {
      if (valid(at)) {
        best = { at, before, after };
        tied = false;
      }
    } else if (best && score === top) {
      if (position !== undefined) {
        const dist = Math.abs(at - position);
        const bestDist = Math.abs(best.at - position);
        if (dist < bestDist) {
          if (valid(at)) {
            best = { at, before, after };
            tied = false;
          }
        } else if (dist === bestDist && !tied && valid(at)) {
          tied = true;
        }
      } else if (!tied && valid(at)) {
        tied = true;
      }
    }
    at = text.indexOf(quote, at + 1);
  }
  const truncated = at !== -1;
  if (!best) return null;
  const kept =
    best.before + best.after >= MIN_CONTEXT_SHARE * (prefix.length + suffix.length) ||
    (best.before === prefix.length && best.before >= MIN_SIDE) ||
    (best.after === suffix.length && best.after >= MIN_SIDE);
  if (!kept) return null;
  if (requireUnique && (tied || truncated)) return null;
  return best.at;
}

/** Server-compatible anchor lookup returning the UTF-16 start offset or `null` when orphaned. */
export function locate(text: string, anchor: WikiAnchor, stats?: LocateStats): number | null {
  return locateAnchor(text, anchor, { stats, requireUnique: false });
}

/**
 * Unambiguous TextQuoteSelector lookup returning `{ start, end }` UTF-16 offsets, or `null` when the
 * quote is missing, lacks sufficient context, or ties ambiguously across multiple occurrences.
 */
export function locateTextQuote(
  text: string,
  anchor: WikiAnchor,
  stats?: LocateStats,
): TextQuoteRange | null {
  const start = locateAnchor(text, anchor, { stats, requireUnique: true });
  if (start === null) return null;
  return { start, end: start + anchor.quote.length };
}
