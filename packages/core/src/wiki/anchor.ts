import type { WikiAnchor } from "@vanr/contract";

export const CONTEXT = 32;
export const LOCATE_CANDIDATES = 500;
/** Minimum context share (or one `MIN_SIDE` side) before treating anchor as orphaned. */
export const MIN_CONTEXT_SHARE = 0.6;
export const MIN_SIDE = 8;

export interface LocateStats {
  checked: number;
}

export interface LocateOptions {
  stats?: LocateStats;
  /** Returns null on equally good ties instead of picking the first match. */
  requireUnique?: boolean;
  /** Rejects candidate ranges failing structural checks (e.g. inside inline atoms). */
  isValidCandidate?: (start: number, end: number) => boolean;
}

export interface TextQuoteRange {
  start: number;
  end: number;
}

export function anchorAt(text: string, at: number, length: number): WikiAnchor {
  return {
    quote: text.slice(at, at + length),
    prefix: text.slice(Math.max(0, at - CONTEXT), at),
    suffix: text.slice(at + length, at + length + CONTEXT),
    position: at,
  };
}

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

/** Exact whole-context scan first, then fuzzy match capped at `LOCATE_CANDIDATES` via literal `indexOf`. */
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

export function locate(text: string, anchor: WikiAnchor, stats?: LocateStats): number | null {
  return locateAnchor(text, anchor, { stats, requireUnique: false });
}

export function locateTextQuote(
  text: string,
  anchor: WikiAnchor,
  stats?: LocateStats,
): TextQuoteRange | null {
  const start = locateAnchor(text, anchor, { stats, requireUnique: true });
  if (start === null) return null;
  return { start, end: start + anchor.quote.length };
}
