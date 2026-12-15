// Agent memory: memory tool paths, limits and when a write goes to the review queue. Pure: no database
// dependency; the server keeps the items in Postgres.
//
// The tree the model sees lives under /memories, with three stores:
//   /memories/agent/…      the agent's (read and write)
//   /memories/you/…        the person who started the run (read and write; only they see it on screen)
//   /memories/workspace/…  the workspace's (read only; changes by proposal or by an admin)
// Sector and process precedents are stored memories too, but the model never sees them as a folder.
import type { MemoryScope } from "@vanr/contract";
import type { RiskTracker, RunRisk } from "./effects";

/** The stores the memory tool shows as folders. */
export type VirtualMemoryScope = Extract<MemoryScope, "agent" | "person" | "workspace">;

export const MEMORY_ROOT = "/memories";
const STORE_DIRS = { agent: "agent", person: "you", workspace: "workspace" } as const satisfies Record<
  VirtualMemoryScope,
  string
>;

/** Maximum size of an item (like the memory stores: 100 kB). */
export const MEMORY_ITEM_MAX_BYTES = 100_000;
/** Items per store. */
export const MEMORY_STORE_MAX_ITEMS = 10_000;
export const MEMORY_PATH_MAX = 300;
const SEGMENT_MAX = 100;
const DEPTH_MAX = 8;
/** Letters, digits, space, dot, hyphen, underscore, parentheses and `@`. No `/` inside a segment. */
const SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N} ._()@-]*$/u;

export type MemoryPath =
  /** `/memories` (`view` only). */
  | { kind: "root" }
  /** A store's folder or a folder inside it (empty `path` = the store's root). */
  | { kind: "store"; scope: VirtualMemoryScope; path: string };

export class MemoryPathError extends Error {}

/**
 * Reads a memory tool path. Rejects anything that is not `/memories/<store>/<segments>` with simple
 * segments: `..`, `.`, double slashes, backslash, `%`, control bytes, a relative path, another root. It is
 * the path traversal defense the memory tool docs ask for.
 */
export function parseMemoryPath(raw: string): MemoryPath {
  if (typeof raw !== "string" || raw.length === 0) throw new MemoryPathError("The path is empty");
  if (raw.length > MEMORY_PATH_MAX) throw new MemoryPathError("The path is too long");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control bytes is the point
  if (/[\u0000-\u001f\u007f\\%]/.test(raw)) throw new MemoryPathError(`Invalid path ${raw}`);
  const trimmed = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (trimmed === MEMORY_ROOT) return { kind: "root" };
  if (!trimmed.startsWith(`${MEMORY_ROOT}/`))
    throw new MemoryPathError(`The path ${raw} must be inside ${MEMORY_ROOT}`);
  const parts = trimmed.slice(MEMORY_ROOT.length + 1).split("/");
  const [dir, ...rest] = parts;
  const scope = (Object.keys(STORE_DIRS) as VirtualMemoryScope[]).find((s) => STORE_DIRS[s] === dir);
  if (!scope)
    throw new MemoryPathError(
      `The path ${raw} must start with ${MEMORY_ROOT}/agent, ${MEMORY_ROOT}/you or ${MEMORY_ROOT}/workspace`,
    );
  if (rest.length > DEPTH_MAX) throw new MemoryPathError("The path is too deep");
  for (const seg of rest) {
    if (seg === "" || seg === "." || seg === ".." || seg.length > SEGMENT_MAX || !SEGMENT.test(seg))
      throw new MemoryPathError(`Invalid path ${raw}`);
  }
  return { kind: "store", scope, path: rest.join("/") };
}

export const isVirtualMemoryScope = (scope: MemoryScope): scope is VirtualMemoryScope => scope in STORE_DIRS;

/** Path the model sees for a store item. Sector and process stores have none: asking for one throws. */
export function virtualPath(scope: MemoryScope, path: string): string {
  if (!isVirtualMemoryScope(scope))
    throw new MemoryPathError(`The ${scope} store has no path in ${MEMORY_ROOT}`);
  return path ? `${MEMORY_ROOT}/${STORE_DIRS[scope]}/${path}` : `${MEMORY_ROOT}/${STORE_DIRS[scope]}`;
}

/** Short note from `remember` (no file): shows in the tree as `remembered/<id>.md`. */
export const rememberedPath = (id: string) => `remembered/${id}.md`;

/** Is the item inside the folder (empty `dir` = the whole store)? */
export const isUnder = (path: string, dir: string) =>
  dir === "" || path === dir || path.startsWith(`${dir}/`);

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** SHA-256 (hex) of the text: precondition against concurrent writes (like the stores' `content_sha256`). */
export function contentSha256(text: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  return hasher.digest("hex");
}

/**
 * A memory write by a run with flag A (it read an email, page, connector or outside message) is not valid on
 * its own: it goes to the review queue. Memory is what the next sessions read as trusted, and the attack
 * (MemGhost, Jul 2026) is exactly an email that makes the agent store a lie.
 */
export function memoryWriteNeedsReview(risk: RunRisk): boolean {
  return risk.flags.has("A");
}

/** The sources that raised A, for the item's origin and the queue card. */
export function untrustedSources(risk: RiskTracker | RunRisk): string[] {
  return risk.reasons.filter((r) => r.flag === "A").map((r) => r.source);
}

/** Numbered lines as the memory tool shows them (`view`): a 6-column number, a tab, the line. */
export function numberLines(text: string, range?: readonly [number, number]): string {
  const lines = text.split("\n");
  const start = range ? Math.max(1, range[0]) : 1;
  const end = range && range[1] !== -1 ? Math.min(lines.length, range[1]) : lines.length;
  const out: string[] = [];
  for (let i = start; i <= end; i++) out.push(`${String(i).padStart(6, " ")}\t${lines[i - 1] ?? ""}`);
  return out.join("\n");
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: testing pure-ASCII range 0x00-0x7f
const NON_ASCII_RE = /[^\x00-\x7f]/;
const ASCII_NON_SPACE_WS_RE = /[\t\n\r\f\v]/;
const ASCII_UPPER_RE = /[A-Z]/;

function normalizeMemoryTextInternal(text: string, ascii: boolean): string {
  const trimmed = (ascii ? text : text.normalize("NFKC")).trim();
  const collapsed = ascii
    ? trimmed.indexOf("  ") !== -1 || ASCII_NON_SPACE_WS_RE.test(trimmed)
      ? trimmed.replace(/\s+/g, " ")
      : trimmed
    : trimmed.replace(/\s{2,}|[^\S ]/g, " ");
  let end = collapsed.length;
  while (end > 0) {
    const ch = collapsed[end - 1];
    if (ch === " " || ch === "." || ch === "!" || ch === "?") end--;
    else break;
  }
  const sliced = end === collapsed.length ? collapsed : collapsed.slice(0, end);
  if (ascii) return ASCII_UPPER_RE.test(sliced) ? sliced.toLocaleLowerCase() : sliced;
  return sliced.toLocaleLowerCase();
}

/** Normalized text for deterministic duplicate detection and contradiction comparison. */
export function normalizeMemoryText(text: string): string {
  return normalizeMemoryTextInternal(text, !NON_ASCII_RE.test(text));
}

/** Normalized subject (`about` or path stem) for matching memories on the same topic. */
export function normalizeMemorySubject(subject: string | null | undefined): string | null {
  if (!subject) return null;
  const cleaned = subject
    .normalize("NFKC")
    .trim()
    .replace(/^[@#]+/, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
  return cleaned || null;
}

const NEGATION_PATTERN =
  /(?<![\p{L}\p{N}_])(?:not|never|no\s+longer|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot|shouldn['’]t|mustn['’]t|avoid|disabled|disallowed|forbidden|off|false|não|nao|nunca|jamais|evitar|evite|desativad[oa]|desabilitad[oa]|proibid[oa]|sem)(?![\p{L}\p{N}_])/iu;

const NEGATION_ASCII_PATTERN =
  /\b(?:not|never|no longer|don't|doesn't|didn't|won't|can't|cannot|shouldn't|mustn't|avoid|disabled|disallowed|forbidden|off|false|nao|nunca|jamais|evitar|evite|desativad[oa]|desabilitad[oa]|proibid[oa]|sem)\b/;

const AFFIRMATION_OPPOSITE_PATTERN =
  /(?<![\p{L}\p{N}_])(?:always|enabled|allowed|on|true|sempre|ativad[oa]|habilitad[oa]|permitid[oa])(?![\p{L}\p{N}_])/iu;

const AFFIRMATION_OPPOSITE_ASCII_PATTERN =
  /\b(?:always|enabled|allowed|on|true|sempre|ativad[oa]|habilitad[oa]|permitid[oa])\b/;

const NEGATION_STRIP =
  /(?<![\p{L}\p{N}_])(?:not|never|no\s+longer|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot|shouldn['’]t|mustn['’]t|always|avoid|não|nao|nunca|jamais|sempre|evitar|evite)(?![\p{L}\p{N}_])/giu;

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "by",
  "with",
  "from",
  "that",
  "this",
  "it",
  "as",
  "and",
  "or",
  "do",
  "does",
  "did",
  "o",
  "os",
  "as",
  "um",
  "uma",
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "no",
  "na",
  "nos",
  "nas",
  "para",
  "por",
  "com",
  "que",
  "é",
  "são",
  "e",
  "ou",
]);

/**
 * Extracts `<key/predicate>` + `<value>` from single-valued declarative statements (e.g. "Office opens at 9",
 * "Billing currency is USD", "Moeda de cobrança é real", "Language: English"). Uses Unicode letter/digit
 * boundaries instead of ASCII `\b` so accented Portuguese separators like `é` and `às` match reliably.
 * Multi-valued verbs (`uses`, `supports`, `runs on`) are excluded so compatible facts never trigger conflicts.
 */
const PREDICATE_SEP_RE =
  /(?::|=|(?<![\p{L}\p{N}_])(?:is|was|opens at|closes at|prefers?|lives in|works at|costs?|defaults? to|set to|orders?|é|era|abre às|abre as|fecha às|fecha as|prefere|mora em|trabalha em|fica em|custa|definid[oa] como)(?![\p{L}\p{N}_])) /giu;

const PREDICATE_SEP_NO_ORDERS_RE =
  /(?::|=|(?<![\p{L}\p{N}_])(?:is|was|opens at|closes at|prefers?|lives in|works at|costs?|defaults? to|set to|é|era|abre às|abre as|fecha às|fecha as|prefere|mora em|trabalha em|fica em|custa|definid[oa] como)(?![\p{L}\p{N}_])) /giu;

const PREDICATE_SEP_ASCII_RE =
  /(?::|=|\b(?:is|was|opens at|closes at|prefers?|lives in|works at|costs?|defaults? to|set to|orders?|era|abre as|fecha as|prefere|mora em|trabalha em|fica em|custa|definid[oa] como)\b) /g;

const PREDICATE_SEP_NO_ORDERS_ASCII_RE =
  /(?::|=|\b(?:is|was|opens at|closes at|prefers?|lives in|works at|costs?|defaults? to|set to|era|abre as|fecha as|prefere|mora em|trabalha em|fica em|custa|definid[oa] como)\b) /g;

const MAX_FIXED_SEP_LEN = 14;

const EXCLUSIVITY_OR_REPLACEMENT_FIXED_RE =
  /(?<![\p{L}\p{N}_])(?:only|just|solely|exclusively|instead\s+of|rather\s+than|no\s+longer|replaced|(?:switched|migrated|moved|changed)\s+to|apenas|somente|exclusivamente|em\s+vez\s+de|ao\s+inv[eé]s\s+de|n[aã]o\s+mais|(?:trocou|mudou|migrou)\s+para|substituiu)(?![\p{L}\p{N}_])/iu;

const REPLACEMENT_MARKER_FIXED_RE =
  /(?<![\p{L}\p{N}_])(?:instead\s+of|rather\s+than|(?:switched|migrated|moved|changed)\s+to|no\s+longer\s+\p{L}+|now\s+(?:uses?|is|runs|opens|closes|prefers?|supports?|only)|em\s+vez\s+de|ao\s+inv[eé]s\s+de|(?:trocou|mudou|migrou)\s+para|n[aã]o\s+\p{L}+\s+mais|agora\s+(?:usa|é|e|abre|fecha|prefere|apenas|somente))(?![\p{L}\p{N}_])/iu;

const SIGNAL_ASCII_GATE_RE =
  /\b(?:not|never|no longer|don't|doesn't|didn't|won't|can't|cannot|shouldn't|mustn't|avoid|disabled|disallowed|forbidden|off|false|nao|nunca|jamais|evitar|evite|desativad[oa]|desabilitad[oa]|proibid[oa]|sem|instead of|rather than|(?:switched|migrated|moved|changed) (?:from|to)|replaced|now (?:uses?|is|runs|opens|closes|prefers?|supports?|only)|em vez de|ao inves de|(?:trocou|mudou|migrou) (?:de|para)|substituiu|nao [a-z]+ mais|agora (?:usa|e|abre|fecha|prefere|apenas|somente))\b/;

const REPLACEMENT_MARKER_FIXED_ASCII_RE =
  /\b(?:instead of|rather than|(?:switched|migrated|moved|changed) to|no longer [a-z]+|now (?:uses?|is|runs|opens|closes|prefers?|supports?|only)|em vez de|ao inves de|(?:trocou|mudou|migrou) para|nao [a-z]+ mais|agora (?:usa|e|abre|fecha|prefere|apenas|somente))\b/;

const EN_SHIFT_FROM_RE = /(?<![\p{L}\p{N}_])(?:switched|migrated|moved|changed)\s+from(\s+)/giu;
const EN_TO_TAIL_RE = /(?<!\s)(\s+)to(?![\p{L}\p{N}_])/giu;
const PT_SHIFT_DE_RE = /(?<![\p{L}\p{N}_])(?:trocou|mudou|migrou)\s+de(\s+)/giu;
const PT_PARA_TAIL_RE = /(?<!\s)(\s+)para(?![\p{L}\p{N}_])/giu;
const EN_REPLACED_RE = /(?<![\p{L}\p{N}_])replaced(\s+)/giu;
const EN_WITH_TAIL_RE = /(?<!\s)(\s+)with(?![\p{L}\p{N}_])/giu;
const PT_SUBSTITUIU_RE = /(?<![\p{L}\p{N}_])substituiu(\s+)/giu;
const PT_POR_TAIL_RE = /(?<!\s)(\s+)por(?![\p{L}\p{N}_])/giu;

const EN_SHIFT_FROM_ASCII_RE = /\b(?:switched|migrated|moved|changed)\s+from(\s+)/gi;
const EN_TO_TAIL_ASCII_RE = /(?<!\s)(\s+)to\b/gi;
const PT_SHIFT_DE_ASCII_RE = /\b(?:trocou|mudou|migrou)\s+de(\s+)/gi;
const PT_PARA_TAIL_ASCII_RE = /(?<!\s)(\s+)para\b/gi;
const EN_REPLACED_ASCII_RE = /\breplaced(\s+)/gi;
const EN_WITH_TAIL_ASCII_RE = /(?<!\s)(\s+)with\b/gi;
const PT_SUBSTITUIU_ASCII_RE = /\bsubstituiu(\s+)/gi;
const PT_POR_TAIL_ASCII_RE = /(?<!\s)(\s+)por\b/gi;

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function hasLineSpanPair(text: string, headRe: RegExp, tailRe: RegExp): boolean {
  headRe.lastIndex = 0;
  let head = headRe.exec(text);
  if (!head) return false;
  tailRe.lastIndex = head.index + head[0].length - (head[1]?.length ?? 0);
  let tail = tailRe.exec(text);
  if (!tail) return false;

  let ltCursor = 0;
  let lastLt = -1;

  while (head && tail) {
    const headEnd = head.index + head[0].length - (head[1]?.length ?? 0);
    const wsEnd = head.index + head[0].length;
    const wsStart = tail.index;
    const tailStart = tail.index + (tail[1]?.length ?? 0);

    if (wsStart < headEnd) {
      if (tailRe.lastIndex < headEnd) tailRe.lastIndex = headEnd;
      tail = tailRe.exec(text);
      continue;
    }

    if (wsStart === headEnd) {
      for (let k = headEnd + 1; k <= tailStart - 2; k++) {
        if (!isLineTerminator(text.charCodeAt(k))) return true;
      }
      tail = tailRe.exec(text);
      continue;
    }

    while (ltCursor < wsStart) {
      if (isLineTerminator(text.charCodeAt(ltCursor))) lastLt = ltCursor;
      ltCursor++;
    }
    if (lastLt < wsEnd) return true;
    head = headRe.exec(text);
  }
  return false;
}

function hasExclusivityOrReplacement(text: string): boolean {
  return (
    EXCLUSIVITY_OR_REPLACEMENT_FIXED_RE.test(text) ||
    hasLineSpanPair(text, EN_SHIFT_FROM_RE, EN_TO_TAIL_RE) ||
    hasLineSpanPair(text, PT_SHIFT_DE_RE, PT_PARA_TAIL_RE)
  );
}

function hasReplacementMarker(raw: string, norm: string, ascii: boolean): boolean {
  if (ascii) {
    return (
      REPLACEMENT_MARKER_FIXED_ASCII_RE.test(norm) ||
      hasLineSpanPair(raw, EN_SHIFT_FROM_ASCII_RE, EN_TO_TAIL_ASCII_RE) ||
      hasLineSpanPair(raw, PT_SHIFT_DE_ASCII_RE, PT_PARA_TAIL_ASCII_RE) ||
      hasLineSpanPair(raw, EN_REPLACED_ASCII_RE, EN_WITH_TAIL_ASCII_RE) ||
      hasLineSpanPair(raw, PT_SUBSTITUIU_ASCII_RE, PT_POR_TAIL_ASCII_RE)
    );
  }
  return (
    REPLACEMENT_MARKER_FIXED_RE.test(raw) ||
    hasLineSpanPair(raw, EN_SHIFT_FROM_RE, EN_TO_TAIL_RE) ||
    hasLineSpanPair(raw, PT_SHIFT_DE_RE, PT_PARA_TAIL_RE) ||
    hasLineSpanPair(raw, EN_REPLACED_RE, EN_WITH_TAIL_RE) ||
    hasLineSpanPair(raw, PT_SUBSTITUIU_RE, PT_POR_TAIL_RE)
  );
}

// Require a whitespace or punctuation boundary between an additive connector and the preserved value so
// identifiers like `E123` vs `123` are never mistaken for Portuguese `e` ("and") + `123`.
const ADDITIVE_RAW_TAIL_RE =
  /^(?:\s*[,&+]\s*|\s+(?:and|plus|also|as\s+well\s+as|e|tamb[eé]m|al[eé]m\s+de)(?:\s+|(?=[,&+])))(?=\S)/iu;
const ADDITIVE_RAW_HEAD_RE =
  /(?<=\S)(?:\s*[,&+]\s*|\s+(?:and|plus|also|as\s+well\s+as|e|tamb[eé]m|al[eé]m\s+de)\s+)$/iu;

function isAdditiveExtension(valueA: string, valueB: string): boolean {
  if (hasExclusivityOrReplacement(valueA) || hasExclusivityOrReplacement(valueB)) {
    return false;
  }
  const [shorter, longer] = valueA.length <= valueB.length ? [valueA, valueB] : [valueB, valueA];
  if (!shorter || shorter === longer) return false;
  if (longer.startsWith(shorter)) {
    const rawTail = longer.slice(shorter.length);
    if (ADDITIVE_RAW_TAIL_RE.test(rawTail)) return true;
  }
  if (longer.endsWith(shorter)) {
    const rawHead = longer.slice(0, longer.length - shorter.length);
    if (ADDITIVE_RAW_HEAD_RE.test(rawHead)) return true;
  }
  return false;
}

function contentTokensFromNormalized(norm: string): string[] {
  const stripped = norm.replace(NEGATION_STRIP, " ");
  return (stripped.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function splitPredicateValueNormalized(
  norm: string,
  ascii: boolean,
  maxPredLen?: number,
): { predicate: string; value: string } | null {
  if (norm.length < 3) return null;
  if (maxPredLen !== undefined && norm.length <= maxPredLen) return null;
  const scanTarget =
    maxPredLen !== undefined && norm.length > maxPredLen + MAX_FIXED_SEP_LEN
      ? norm.slice(0, maxPredLen + MAX_FIXED_SEP_LEN)
      : norm;
  let re = ascii ? PREDICATE_SEP_ASCII_RE : PREDICATE_SEP_RE;
  const noOrdersRe = ascii ? PREDICATE_SEP_NO_ORDERS_ASCII_RE : PREDICATE_SEP_NO_ORDERS_RE;
  re.lastIndex = 0;
  for (let match = re.exec(scanTarget); match !== null; match = re.exec(scanTarget)) {
    const sepStart = match.index;
    if (sepStart === 0) continue;
    if (maxPredLen !== undefined && sepStart >= maxPredLen) return null;
    const rawSep = match[0].slice(0, -1);
    let sepEnd = sepStart + rawSep.length;
    if (rawSep === "order" || rawSep === "orders") {
      const onIdx = norm.indexOf(" on ", sepEnd + 2);
      if (onIdx === -1) {
        const nextIdx = re.lastIndex;
        re = noOrdersRe;
        re.lastIndex = nextIdx;
        continue;
      }
      sepEnd = onIdx + 3;
    }
    if (maxPredLen !== undefined && sepEnd > maxPredLen) return null;
    const left = norm.slice(0, sepStart).trim();
    const verb = norm.slice(sepStart, sepEnd);
    const value = norm.slice(sepEnd + 1);
    if (!left || !verb || !value) continue;
    return { predicate: `${left} ${verb}`, value };
  }
  return null;
}

function hasNegation(raw: string, norm: string, ascii: boolean): boolean {
  return ascii ? NEGATION_ASCII_PATTERN.test(norm) : NEGATION_PATTERN.test(raw);
}

function hasAffirmationOpposite(raw: string, norm: string, ascii: boolean): boolean {
  return ascii ? AFFIRMATION_OPPOSITE_ASCII_PATTERN.test(norm) : AFFIRMATION_OPPOSITE_PATTERN.test(raw);
}

function sharedTokenRatio(a: readonly string[], b: readonly string[]): { shared: number; ratio: number } {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 || setB.size === 0) return { shared: 0, ratio: 0 };
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared++;
  const union = setA.size + setB.size - shared;
  return { shared, ratio: union === 0 ? 0 : shared / union };
}

export interface ContradictionCandidate {
  text: string;
  about?: string | null;
  path?: string | null;
  kind?: string;
}

export interface ContradictionMatch {
  contradicts: boolean;
  detail: string;
}

/**
 * Deterministic contradiction check between two memories in the same store and channel visibility.
 * Identical normalized text is a duplicate, not a contradiction. Flags opposing polarity or conflicting
 * values on the same subject (`about`, `path`, or matching declarative predicate).
 */
export function detectMemoryContradiction(
  existing: ContradictionCandidate,
  candidate: ContradictionCandidate,
): ContradictionMatch {
  const asciiA = !NON_ASCII_RE.test(existing.text);
  const asciiB = !NON_ASCII_RE.test(candidate.text);
  const normA = normalizeMemoryTextInternal(existing.text, asciiA);
  const normB = normalizeMemoryTextInternal(candidate.text, asciiB);
  if (!normA || !normB || normA === normB) return { contradicts: false, detail: "" };

  const aboutA = normalizeMemorySubject(existing.about);
  const aboutB = normalizeMemorySubject(candidate.about);
  const pathA = normalizeMemorySubject(existing.path);
  const pathB = normalizeMemorySubject(candidate.path);
  const sameAbout = aboutA !== null && aboutB !== null && aboutA === aboutB;
  const samePath = pathA !== null && pathB !== null && pathA === pathB;
  const sameSubject = sameAbout || samePath;

  const aShorter = normA.length <= normB.length;
  const predShort = aShorter
    ? splitPredicateValueNormalized(normA, asciiA)
    : splitPredicateValueNormalized(normB, asciiB);
  const predLong = predShort
    ? aShorter
      ? splitPredicateValueNormalized(normB, asciiB, predShort.predicate.length)
      : splitPredicateValueNormalized(normA, asciiA, predShort.predicate.length)
    : null;
  const predA = aShorter ? predShort : predLong;
  const predB = aShorter ? predLong : predShort;

  // 1. Same single-valued declarative predicate/key with an incompatible replacement value.
  if (
    predA &&
    predB &&
    predA.predicate === predB.predicate &&
    predA.value !== predB.value &&
    !isAdditiveExtension(predA.value, predB.value)
  ) {
    return {
      contradicts: true,
      detail: `conflicting value for "${predA.predicate}"`,
    };
  }

  // 2. Polarity opposition (negation vs affirmation) on matching subject or strongly overlapping statement.
  const maybeSignalA = !asciiA || SIGNAL_ASCII_GATE_RE.test(normA);
  const maybeSignalB = !asciiB || SIGNAL_ASCII_GATE_RE.test(normB);
  if (!maybeSignalA && !maybeSignalB) {
    return { contradicts: false, detail: "" };
  }

  const negA = maybeSignalA && hasNegation(existing.text, normA, asciiA);
  const negB = maybeSignalB && hasNegation(candidate.text, normB, asciiB);
  const opposingPolarity =
    negA !== negB ||
    (negB && hasAffirmationOpposite(existing.text, normA, asciiA)) ||
    (negA && hasAffirmationOpposite(candidate.text, normB, asciiB));
  const hasReplacement = opposingPolarity
    ? false
    : (maybeSignalB && hasReplacementMarker(candidate.text, normB, asciiB)) ||
      (maybeSignalA && hasReplacementMarker(existing.text, normA, asciiA));

  if (!opposingPolarity && !hasReplacement) {
    return { contradicts: false, detail: "" };
  }

  const tokensA = contentTokensFromNormalized(normA);
  const tokensB = contentTokensFromNormalized(normB);
  const { shared, ratio } = sharedTokenRatio(tokensA, tokensB);
  const subjectTokens = new Set([
    ...(sameAbout && aboutA ? contentTokensFromNormalized(aboutA) : []),
    ...(samePath && pathA ? contentTokensFromNormalized(pathA) : []),
  ]);
  const setB = new Set(tokensB);
  let nonSubjectShared = 0;
  for (const token of new Set(tokensA)) {
    if (setB.has(token) && !subjectTokens.has(token)) nonSubjectShared++;
  }

  if (opposingPolarity) {
    const matchesSameSubject = sameSubject && nonSubjectShared >= 1 && ratio >= 0.35;
    const matchesOverlap = shared >= 2 && ratio >= 0.5;
    if (matchesSameSubject || matchesOverlap) {
      return {
        contradicts: true,
        detail: sameAbout
          ? `opposing polarity about "${aboutA}"`
          : samePath
            ? `opposing polarity for "${pathA}"`
            : "opposing polarity on matching statement",
      };
    }
  }

  // 3. Explicit replacement / supersession markers (EN + PT-BR) referencing an overlapping fact.
  if (
    hasReplacement ||
    (opposingPolarity &&
      ((maybeSignalB && hasReplacementMarker(candidate.text, normB, asciiB)) ||
        (maybeSignalA && hasReplacementMarker(existing.text, normA, asciiA))))
  ) {
    const matchesSameSubject = sameSubject && nonSubjectShared >= 1;
    const matchesOverlap = shared >= 2 && ratio >= 0.25;
    if (matchesSameSubject || matchesOverlap) {
      return {
        contradicts: true,
        detail: sameAbout
          ? `explicit replacement about "${aboutA}"`
          : samePath
            ? `explicit replacement for "${pathA}"`
            : "explicit replacement on matching statement",
      };
    }
  }

  return { contradicts: false, detail: "" };
}
