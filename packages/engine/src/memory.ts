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

/** Normalized text for deterministic duplicate detection and contradiction comparison. */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\s.!?]+$/g, "")
    .trim()
    .toLocaleLowerCase();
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

const AFFIRMATION_OPPOSITE_PATTERN =
  /(?<![\p{L}\p{N}_])(?:always|enabled|allowed|on|true|sempre|ativad[oa]|habilitad[oa]|permitid[oa])(?![\p{L}\p{N}_])/iu;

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
const PREDICATE_VALUE_RE =
  /^(.+?)\s*(?::|=|(?<![\p{L}\p{N}_])(?:is|was|opens\s+at|closes\s+at|prefers?|lives\s+in|works\s+at|costs?|defaults?\s+to|set\s+to|orders?\s+.+?\s+on|é|era|abre\s+às|abre\s+as|fecha\s+às|fecha\s+as|prefere|mora\s+em|trabalha\s+em|fica\s+em|custa|definid[oa]\s+como)(?![\p{L}\p{N}_]))\s+(.+)$/iu;

const EXCLUSIVITY_OR_REPLACEMENT_RE =
  /(?<![\p{L}\p{N}_])(?:only|just|solely|exclusively|instead\s+of|rather\s+than|no\s+longer|replaced|switched\s+(?:from\s+.+?\s+)?to|migrated\s+(?:from\s+.+?\s+)?to|moved\s+(?:from\s+.+?\s+)?to|changed\s+(?:from\s+.+?\s+)?to|apenas|somente|exclusivamente|em\s+vez\s+de|ao\s+inv[eé]s\s+de|n[aã]o\s+mais|trocou\s+(?:de\s+.+?\s+)?para|mudou\s+(?:de\s+.+?\s+)?para|migrou\s+(?:de\s+.+?\s+)?para|substituiu)(?![\p{L}\p{N}_])/iu;

const REPLACEMENT_MARKER_RE =
  /(?<![\p{L}\p{N}_])(?:instead\s+of|rather\s+than|switched\s+(?:from\s+.+?\s+)?to|migrated\s+(?:from\s+.+?\s+)?to|moved\s+(?:from\s+.+?\s+)?to|changed\s+(?:from\s+.+?\s+)?to|replaced\s+.+?\s+with|no\s+longer\s+\p{L}+|now\s+(?:uses?|is|runs|opens|closes|prefers?|supports?|only)|em\s+vez\s+de|ao\s+inv[eé]s\s+de|trocou\s+(?:de\s+.+?\s+)?para|mudou\s+(?:de\s+.+?\s+)?para|migrou\s+(?:de\s+.+?\s+)?para|substituiu\s+.+?\s+por|n[aã]o\s+\p{L}+\s+mais|agora\s+(?:usa|é|e|abre|fecha|prefere|apenas|somente))(?![\p{L}\p{N}_])/iu;

// Require a whitespace or punctuation boundary between an additive connector and the preserved value so
// identifiers like `E123` vs `123` are never mistaken for Portuguese `e` ("and") + `123`.
const ADDITIVE_RAW_TAIL_RE =
  /^(?:\s*[,&+]\s*|\s+(?:and|plus|also|as\s+well\s+as|e|tamb[eé]m|al[eé]m\s+de)(?:\s+|(?=[,&+])))(?=\S)/iu;
const ADDITIVE_RAW_HEAD_RE =
  /(?<=\S)(?:\s*[,&+]\s*|\s+(?:and|plus|also|as\s+well\s+as|e|tamb[eé]m|al[eé]m\s+de)\s+)$/iu;

function isAdditiveExtension(valueA: string, valueB: string): boolean {
  if (EXCLUSIVITY_OR_REPLACEMENT_RE.test(valueA) || EXCLUSIVITY_OR_REPLACEMENT_RE.test(valueB)) {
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

function contentTokens(text: string): string[] {
  const stripped = normalizeMemoryText(text).replace(NEGATION_STRIP, " ");
  return (stripped.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

function splitPredicateValue(text: string): { predicate: string; value: string } | null {
  const norm = normalizeMemoryText(text);
  const match = PREDICATE_VALUE_RE.exec(norm);
  if (!match?.[1] || !match[2]) return null;
  const verbSlice = norm.slice(match[1].length, norm.length - match[2].length).trim();
  const predicate = `${match[1].trim()} ${verbSlice}`.replace(/\s+/g, " ").trim();
  const value = match[2].trim();
  if (!predicate || !value) return null;
  return { predicate, value };
}

function hasNegation(text: string): boolean {
  return NEGATION_PATTERN.test(text);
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
  const normA = normalizeMemoryText(existing.text);
  const normB = normalizeMemoryText(candidate.text);
  if (!normA || !normB || normA === normB) return { contradicts: false, detail: "" };

  const aboutA = normalizeMemorySubject(existing.about);
  const aboutB = normalizeMemorySubject(candidate.about);
  const pathA = normalizeMemorySubject(existing.path);
  const pathB = normalizeMemorySubject(candidate.path);
  const sameAbout = aboutA !== null && aboutB !== null && aboutA === aboutB;
  const samePath = pathA !== null && pathB !== null && pathA === pathB;
  const sameSubject = sameAbout || samePath;

  const predA = splitPredicateValue(existing.text);
  const predB = splitPredicateValue(candidate.text);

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
  const negA = hasNegation(existing.text);
  const negB = hasNegation(candidate.text);
  const tokensA = contentTokens(existing.text);
  const tokensB = contentTokens(candidate.text);
  const { shared, ratio } = sharedTokenRatio(tokensA, tokensB);
  const subjectTokens = new Set([
    ...(sameAbout && aboutA ? contentTokens(aboutA) : []),
    ...(samePath && pathA ? contentTokens(pathA) : []),
  ]);
  const setB = new Set(tokensB);
  let nonSubjectShared = 0;
  for (const token of new Set(tokensA)) {
    if (setB.has(token) && !subjectTokens.has(token)) nonSubjectShared++;
  }
  const opposingPolarity =
    negA !== negB ||
    (AFFIRMATION_OPPOSITE_PATTERN.test(existing.text) && negB) ||
    (AFFIRMATION_OPPOSITE_PATTERN.test(candidate.text) && negA);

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
  if (REPLACEMENT_MARKER_RE.test(candidate.text) || REPLACEMENT_MARKER_RE.test(existing.text)) {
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
