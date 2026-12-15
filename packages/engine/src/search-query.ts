// The search query: Slack-style operators, splitting text into chunks, and the snippet around the term.
// Pure (no database): the server, the in-memory reference and the front end share it.
import type { SourceKind } from "./search";
import { fold } from "./text";

/** Facets `has:` knows. The indexer tags every chunk with the ones that apply to it. */
const HAS_FACETS = ["link", "file", "image", "code", "mention"] as const;
export type HasFacet = (typeof HAS_FACETS)[number];

/** State `is:` values (the other `is:` values pick the source kind). */
const IS_FACETS = ["thread", "dm", "pinned", "agent", "mine"] as const;
export type IsFacet = (typeof IS_FACETS)[number];

/**
 * `is:` and `type:` words that pick the source kind, by interface language. People type them in the
 * search box, so they are interface text: each language adds its own words for the same kinds.
 */
const KIND_WORDS_BY_LANGUAGE: Readonly<Record<"en" | "pt-BR", Readonly<Record<string, SourceKind>>>> = {
  en: {
    message: "message",
    messages: "message",
    wiki: "wiki",
    page: "wiki",
    file: "file",
    files: "file",
    issue: "issue",
    issues: "issue",
    debate: "debate",
    row: "db_row",
    event: "event",
  },
  "pt-BR": {
    mensagem: "message",
    mensagens: "message",
    pagina: "wiki",
    arquivo: "file",
    arquivos: "file",
    tarefa: "issue",
    tarefas: "issue",
    topico: "debate",
    linha: "db_row",
    evento: "event",
    eventos: "event",
  },
};

/**
 * Every language's words at once: the query is read the same whatever the interface language. A `Map`,
 * so a word typed in the query only finds the table's own entries (`constructor` is not a kind).
 */
const KIND_WORDS: ReadonlyMap<string, SourceKind> = new Map(
  Object.values(KIND_WORDS_BY_LANGUAGE).flatMap((words) => Object.entries(words)),
);

/** The query as read: free text (words, phrases and exclusions) and the operators still to resolve. */
export interface ParsedQuery {
  /** Loose words (folded: no accents, lowercase). */
  terms: string[];
  /** Quoted phrases (folded). */
  phrases: string[];
  /** Words and phrases with a leading `-`. */
  exclude: string[];
  /** `from:` handles (without `@`); `me` is whoever searches. */
  from: string[];
  /** `in:` channel names (without `#`) or the `@handle` of the DM. */
  in: string[];
  has: HasFacet[];
  is: IsFacet[];
  kinds: SourceKind[];
  /** `before:`/`after:` as ISO dates (YYYY-MM-DD), exclusive as in Slack. */
  before: string | null;
  after: string | null;
  /** A loose `@handle`: a source written by the handle or mentioning it. */
  mentions: string[];
  /** Operators that could not be read (invalid date, unknown `has:`). The screen shows them. */
  warnings: string[];
}

/** The free text back, in the format `search()` reads (words, "phrases" and -exclusions). */
export function textOf(q: Pick<ParsedQuery, "terms" | "phrases" | "exclude">): string {
  const quote = (s: string) => (s.includes(" ") ? `"${s}"` : s);
  return [...q.terms, ...q.phrases.map((p) => `"${p}"`), ...q.exclude.map((e) => `-${quote(e)}`)].join(" ");
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar date that Postgres and `after:` (+1 day) can take: year 0 and 9999 used to be a 500. */
function isoDate(v: string): string | null {
  if (!DATE_RE.test(v) || v < "0001-01-01" || v > "9998-12-31") return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v ? null : v;
}

/** Splits into pieces, honoring quotes: `a "b c" -"d e" from:x` → a, "b c", -"d e", from:x. */
function tokens(input: string): string[] {
  const out: string[] = [];
  const re = /(-?)"([^"]*)"?|(\S+)/g;
  for (let m = re.exec(input); m; m = re.exec(input)) {
    if (m[3] !== undefined) out.push(m[3]);
    else out.push(`${m[1]}"${m[2]}"`);
  }
  return out;
}

/** Only letters and digits: what becomes a lexeme. Everything else separates words. */
export function words(text: string): string[] {
  return fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const MAX_PARTS = 32;

export function parseQuery(input: string): ParsedQuery {
  const q: ParsedQuery = {
    terms: [],
    phrases: [],
    exclude: [],
    from: [],
    in: [],
    has: [],
    is: [],
    kinds: [],
    before: null,
    after: null,
    mentions: [],
    warnings: [],
  };
  for (const tok of tokens(input.slice(0, 500)).slice(0, MAX_PARTS)) {
    const neg = tok.startsWith("-") && tok.length > 1;
    const body = neg ? tok.slice(1) : tok;
    if (body.startsWith('"')) {
      const phrase = words(body.slice(1, -1)).join(" ");
      if (!phrase) continue;
      if (neg) q.exclude.push(phrase);
      else if (phrase.includes(" ")) q.phrases.push(phrase);
      else q.terms.push(phrase);
      continue;
    }
    const op = /^([a-z]+):(.+)$/i.exec(body);
    if (op && !neg) {
      const name = (op[1] as string).toLowerCase();
      const value = (op[2] as string).trim();
      const v = fold(value);
      if (name === "from") {
        q.from.push(v.replace(/^@/, ""));
        continue;
      }
      if (name === "in") {
        q.in.push(v.replace(/^#/, ""));
        continue;
      }
      if (name === "has") {
        if ((HAS_FACETS as readonly string[]).includes(v)) q.has.push(v as HasFacet);
        else q.warnings.push(`has:${value}`);
        continue;
      }
      if (name === "is" || name === "type") {
        const kind = KIND_WORDS.get(v);
        if (kind) q.kinds.push(kind);
        else if (name === "is" && (IS_FACETS as readonly string[]).includes(v)) q.is.push(v as IsFacet);
        else q.warnings.push(`${name}:${value}`);
        continue;
      }
      if (name === "before" || name === "after") {
        const d = isoDate(value);
        if (d) q[name] = d;
        else q.warnings.push(`${name}:${value}`);
        continue;
      }
      // An unknown operator (the `http:` of a URL, `note:x`) is text.
    }
    if (!neg && /^@[\p{L}\p{N}_-]{2,32}$/u.test(body)) {
      q.mentions.push(fold(body.slice(1)));
      continue;
    }
    const ws = words(body);
    if (!ws.length) continue;
    if (neg) q.exclude.push(ws.join(" "));
    else q.terms.push(...ws);
  }
  q.terms = [...new Set(q.terms)];
  q.kinds = [...new Set(q.kinds)];
  return q;
}

/** Only the free text (no operators): what `SearchIndex.search` receives as the query. */
export interface TextQuery {
  terms: string[];
  phrases: string[];
  exclude: string[];
}

export function parseText(input: string): TextQuery {
  const { terms, phrases, exclude } = parseQuery(input);
  return { terms, phrases, exclude };
}

/**
 * The chunk matches the query (the in-memory reference uses this; Postgres does it in SQL): every word
 * and phrase as whole words, no exclusion, and `prefix` as the start of some word.
 */
export function matchesText(
  q: TextQuery,
  haystack: string,
  prefix?: string,
  match: "all" | "any" = "all",
): boolean {
  if (!q.terms.length && !q.phrases.length && !prefix) return false;
  const ws = words(haystack);
  const hay = ` ${ws.join(" ")} `;
  const has = (w: string) => hay.includes(` ${w} `);
  if (q.exclude.some(has)) return false;
  const wanted = [...q.terms, ...q.phrases].map(has);
  const pre = prefix ? [ws.some((w) => w.startsWith(prefix))] : [];
  const all = [...wanted, ...pre];
  return match === "any" ? all.some(Boolean) : all.every(Boolean);
}

// ---- Chunks ----

/** Target size of a chunk (~800 tokens of Portuguese). */
const CHUNK_CHARS = 3000;
const CHUNK_OVERLAP = 200;
/** A source never becomes more chunks than this (a 2 MB file gives ~700). */
export const MAX_CHUNKS = 1000;

export interface TextPart {
  text: string;
  /** Page (PDF, slide, spreadsheet), when the source has one. */
  page?: number;
}

const HEADING_LINE_RE = /^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const CODE_BOUNDARY_RE =
  /^ {0,4}(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\b|enum\b|const\s+\w+\s*=\s*(?:async\s*)?\()|(?:async\s+)?def\s+|func\s+|(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\b|module\s+|class\s+)/;

type Block =
  | { kind: "heading"; text: string; ancestors: readonly string[]; headings: readonly string[] }
  | {
      kind: "code";
      text: string;
      openLine: string;
      closeLine: string;
      lines: readonly string[];
      headings: readonly string[];
    }
  | { kind: "prose"; text: string; headings: readonly string[] };

/** Scans Markdown into heading, fenced-code and prose blocks while tracking active heading breadcrumbs. */
function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  const stack: { level: number; text: string }[] = [];
  let prose: string[] = [];

  const currentHeadings = () => stack.map((h) => h.text);
  const flushProse = () => {
    const joined = prose.join("\n").trim();
    if (joined) blocks.push({ kind: "prose", text: joined, headings: currentHeadings() });
    prose = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      const ch = marker[0] as "`" | "~";
      const info = fence[2] ?? "";
      // CommonMark: backtick info strings cannot contain backticks.
      if (!(ch === "`" && info.includes("`"))) {
        flushProse();
        const openLine = line;
        const inner: string[] = [];
        let closeLine = ch.repeat(marker.length);
        i++;
        while (i < lines.length) {
          const cur = lines[i] as string;
          const close = FENCE_OPEN_RE.exec(cur);
          if (
            close &&
            (close[1] as string)[0] === ch &&
            (close[1] as string).length >= marker.length &&
            (close[2] ?? "").trim() === ""
          ) {
            closeLine = cur;
            i++;
            break;
          }
          inner.push(cur);
          i++;
        }
        const full = inner.length
          ? `${openLine}\n${inner.join("\n")}\n${closeLine}`
          : `${openLine}\n${closeLine}`;
        blocks.push({
          kind: "code",
          text: full,
          openLine,
          closeLine,
          lines: inner,
          headings: currentHeadings(),
        });
        continue;
      }
    }

    const heading = HEADING_LINE_RE.exec(line);
    if (heading) {
      flushProse();
      const level = (heading[1] as string).length;
      const title = (heading[2] as string).trim();
      while (stack.length && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
      const ancestors = currentHeadings();
      stack.push({ level, text: title });
      blocks.push({ kind: "heading", text: line.trim(), ancestors, headings: currentHeadings() });
      i++;
      continue;
    }

    if (line.trim() === "") {
      flushProse();
      i++;
      continue;
    }

    prose.push(line);
    i++;
  }
  flushProse();
  return blocks;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Adjusts an exclusive end index so `[start, end)` never splits a UTF-16 surrogate pair. */
function safeSliceEnd(text: string, start: number, end: number): number {
  if (end <= start || end >= text.length) return end;
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1 > start ? end - 1 : end + 1;
  }
  return end;
}

/** Adjusts a start index so a slice never begins on a trailing UTF-16 low surrogate. */
function safeSliceStart(text: string, pos: number, minPos = 0): number {
  if (pos <= minPos || pos >= text.length) return pos;
  if (isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
    return pos - 1 >= minPos ? pos - 1 : pos + 1;
  }
  return pos;
}

function formatBreadcrumb(headings: readonly string[], maxPrefix: number): string {
  if (!headings.length || maxPrefix < 4) return "";
  const innerMax = maxPrefix - 2;
  const full = headings.join(" > ");
  if (full.length <= innerMax) return `# ${full}`;
  // Keep the most specific trailing heading when the full path is long.
  const tail = headings.at(-1) ?? full;
  if (tail.length <= innerMax) return `# ${tail}`;
  if (innerMax < 2) return "";
  let cut = innerMax - 1;
  if (
    cut > 0 &&
    cut < tail.length &&
    isHighSurrogate(tail.charCodeAt(cut - 1)) &&
    isLowSurrogate(tail.charCodeAt(cut))
  ) {
    cut--;
  }
  if (cut <= 0) return "";
  return `# ${tail.slice(0, cut)}…`;
}

/** Picks a breadcrumb prefix and remaining body budget such that `prefix + sep + body <= cap`. */
function fitPrefix(
  headings: readonly string[],
  cap: number,
  sepLen: number,
  minBody: number,
): { prefix: string; budget: number } {
  const maxPrefix = Math.max(0, Math.min(Math.floor(cap / 3), cap - minBody - sepLen));
  const prefix = formatBreadcrumb(headings, maxPrefix);
  const cost = prefix ? prefix.length + sepLen : 0;
  return { prefix, budget: cap - cost };
}

/** Finds the best cut point within `budget` characters of `text` starting at `at`. */
function proseCutEnd(text: string, at: number, budget: number): number {
  const safeBudget = Math.max(1, budget);
  let end = safeSliceEnd(text, at, Math.min(text.length, at + safeBudget));
  if (end < text.length) {
    const win = text.slice(at, end);
    const cut = Math.max(win.lastIndexOf("\n\n"), win.lastIndexOf(". "), win.lastIndexOf("\n"));
    const space = win.lastIndexOf(" ");
    const best = cut > safeBudget / 2 ? cut + 1 : space > safeBudget / 2 ? space : -1;
    if (best > 0) end = safeSliceEnd(text, at, at + best);
  }
  return end;
}

/** Advances `at` after emitting `text.slice(at, end)` with bounded overlap aligned to a word start. */
function proseNextAt(text: string, at: number, end: number, budget: number): number {
  const overlap = Math.min(CHUNK_OVERLAP, Math.floor(Math.max(1, budget) / 4));
  let nextAt = safeSliceStart(text, Math.max(at + 1, end - overlap), at + 1);
  const sp = text.indexOf(" ", nextAt);
  if (sp > 0 && sp < end) nextAt = safeSliceStart(text, sp + 1, at + 1);
  return nextAt > at && nextAt < end ? nextAt : end;
}

/** Splits a single prose block that exceeds the available budget, cutting at paragraph/sentence/line/word. */
function splitProse(text: string, budget: number): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (at < text.length) {
    const end = proseCutEnd(text, at, budget);
    const piece = text.slice(at, end).trim();
    if (piece) pieces.push(piece);
    if (end >= text.length) break;
    at = proseNextAt(text, at, end, budget);
  }
  return pieces;
}

/** Longest contiguous run of `ch` anywhere inside `lines`. */
function maxCharRun(lines: readonly string[], ch: "`" | "~"): number {
  let max = 0;
  for (const line of lines) {
    let run = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === ch) {
        run++;
        if (run > max) max = run;
      } else {
        run = 0;
      }
    }
  }
  return max;
}

/**
 * Chooses opening and closing fence lines that cannot be prematurely closed by any sliced line in
 * `lines` while leaving at least 1 character of inner budget inside `budget`. Returns `null` if no
 * safe fence wrapper fits within `budget`.
 */
function chooseSafeFence(
  openLine: string,
  closeLine: string,
  lines: readonly string[],
  budget: number,
): { open: string; close: string } | null {
  const parsed = FENCE_OPEN_RE.exec(openLine);
  const origMarker = parsed?.[1] ?? "```";
  const origCh = (origMarker[0] === "~" ? "~" : "`") as "`" | "~";
  const origInfo = (parsed?.[2] ?? "").trim();

  const minBtLen = Math.max(3, maxCharRun(lines, "`") + 1);
  const minTildeLen = Math.max(3, maxCharRun(lines, "~") + 1);
  const minOrigLen = origCh === "`" ? minBtLen : minTildeLen;

  // Leave at least 2 code units inside the fence so even a UTF-16 surrogate pair fits within `budget`.
  const maxWrapperForKeep = Math.min(budget - 2, Math.floor(budget / 2));
  const keepLen = Math.max(origMarker.length, minOrigLen);
  if (keepLen <= 16) {
    const keepMarker = origCh.repeat(keepLen);
    const keepOpen =
      keepLen === origMarker.length ? openLine : origInfo ? `${keepMarker} ${origInfo}` : keepMarker;
    const trimmedClose = closeLine.trim();
    const keepClose =
      keepLen === origMarker.length && trimmedClose === keepMarker ? trimmedClose : keepMarker;
    if (keepOpen.length + keepClose.length + 2 <= maxWrapperForKeep) {
      return { open: keepOpen, close: keepClose };
    }
  }

  // Pathological fence markers (e.g. 700+/1500+ backticks in the fence or body): pick whichever
  // delimiter needs the shorter safe run, preserving info metadata when valid and within budget.
  const altCh: "`" | "~" = minBtLen <= minTildeLen ? "`" : "~";
  const altLen = Math.min(minBtLen, minTildeLen);
  const altMarker = altCh.repeat(altLen);
  const canKeepInfo = origInfo !== "" && !(altCh === "`" && origInfo.includes("`"));
  if (canKeepInfo) {
    const altOpen = `${altMarker} ${origInfo}`;
    if (altOpen.length + altMarker.length + 2 <= budget - 2) {
      return { open: altOpen, close: altMarker };
    }
  }
  if (altMarker.length * 2 + 2 <= budget - 2) {
    return { open: altMarker, close: altMarker };
  }
  return null;
}

/**
 * Splits an oversized fenced code block into balanced fenced chunks within `budget`, preferring
 * function/class boundaries, then blank lines, then line boundaries.
 */
function splitCodeBlock(
  openLine: string,
  closeLine: string,
  lines: readonly string[],
  budget: number,
  maxChunks = MAX_CHUNKS,
): string[] | null {
  const fence = chooseSafeFence(openLine, closeLine, lines, budget);
  if (!fence) return null;
  const { open, close } = fence;
  const wrapperLen = open.length + close.length + 2;
  const innerBudget = budget - wrapperLen;
  if (innerBudget < 2) return null;
  const out: string[] = [];
  let start = 0;

  while (start < lines.length && out.length < maxChunks) {
    // Expand until adding the next line would overflow innerBudget.
    let len = 0;
    let end = start;
    while (end < lines.length) {
      const lineLen = (lines[end] as string).length + (end > start ? 1 : 0);
      if (end > start && len + lineLen > innerBudget) break;
      len += lineLen;
      end++;
      if (len >= innerBudget) break;
    }

    // Single line longer than innerBudget: slice it cleanly on UTF-16 boundaries with balanced safe fences.
    if (end === start + 1 && (lines[start] as string).length > innerBudget) {
      const longLine = lines[start] as string;
      let k = 0;
      while (k < longLine.length && out.length < maxChunks) {
        const nextK = safeSliceEnd(longLine, k, Math.min(longLine.length, k + innerBudget));
        out.push(`${open}\n${longLine.slice(k, nextK)}\n${close}`);
        k = nextK;
      }
      start = end;
      continue;
    }

    // If more code follows, look back for a function/class declaration or blank line in the trailing 70%.
    if (end < lines.length && end - start > 1) {
      let bestFunc = -1;
      let bestBlank = -1;
      let acc = 0;
      const minChars = Math.floor(innerBudget * 0.3);
      for (let k = start; k < end; k++) {
        if (k > start && acc >= minChars) {
          const cur = lines[k] as string;
          if (CODE_BOUNDARY_RE.test(cur)) bestFunc = k;
          else if (cur.trim() === "") bestBlank = k + 1;
        }
        acc += (lines[k] as string).length + (k > start ? 1 : 0);
      }
      if (bestFunc > start) end = bestFunc;
      else if (bestBlank > start && bestBlank < end) end = bestBlank;
    }

    const body = lines
      .slice(start, end)
      .join("\n")
      .replace(/^\n+|\n+$/g, "");
    if (body) out.push(`${open}\n${body}\n${close}`);
    start = end;
  }

  return out.length ? out : [`${open}\n${close}`];
}

/**
 * Splits into chunks of up to `max` UTF-16 code units, preserving Markdown heading breadcrumbs on splits,
 * keeping fenced code blocks intact whenever they fit under `max`, and breaking oversized code blocks
 * on function/class or blank-line boundaries. Every page becomes at least one chunk of its own.
 *
 * UTF-16 surrogate pairs are never split across chunks: every chunk has length `<= max` (for `max >= 1`),
 * except when `max === 1` and a single non-BMP character (2 UTF-16 code units) cannot fit in 1 code unit,
 * in which case that single code point is emitted intact (length 2) rather than emitting a lone surrogate
 * or dropping text.
 */
export function chunkText(parts: readonly TextPart[], max = CHUNK_CHARS): TextPart[] {
  const cap = Math.max(1, Math.floor(Number.isFinite(max) ? max : CHUNK_CHARS));
  const minBody = Math.max(1, Math.min(16, Math.floor(cap / 2)));
  const out: TextPart[] = [];

  for (const part of parts) {
    const text = part.text.replace(/\r\n?/g, "\n").trim();
    if (!text) continue;
    const emit = (chunk: string) => {
      const trimmed = chunk.trim();
      if (!trimmed || out.length >= MAX_CHUNKS) return;
      out.push(part.page === undefined ? { text: trimmed } : { text: trimmed, page: part.page });
    };

    const blocks = parseBlocks(text);
    let current = "";
    let currentIsHeadingOnly = false;
    let pendingHeadings: string[] = [];
    const flush = () => {
      if (current.trim()) emit(current);
      current = "";
      currentIsHeadingOnly = false;
      pendingHeadings = [];
    };

    const startChunk = (prefix: string, body: string) => {
      current = prefix ? `${prefix}\n\n${body}` : body;
      currentIsHeadingOnly = false;
      pendingHeadings = [];
    };

    for (const block of blocks) {
      if (out.length >= MAX_CHUNKS) break;

      if (block.kind === "heading") {
        // If current chunk cannot also hold this heading, start a fresh chunk at the heading.
        if (current && current.length + 2 + block.text.length > cap) {
          flush();
        }
        const headingTitle = block.headings.at(-1) ?? "";
        if (current) {
          current = `${current}\n\n${block.text}`;
          if (currentIsHeadingOnly) pendingHeadings.push(headingTitle);
          continue;
        }
        const { prefix: ancestorPrefix, budget: headingBudget } = fitPrefix(block.ancestors, cap, 1, minBody);
        if (block.text.length <= headingBudget) {
          current = ancestorPrefix ? `${ancestorPrefix}\n${block.text}` : block.text;
          currentIsHeadingOnly = true;
          pendingHeadings = [headingTitle];
          continue;
        }
        for (const piece of splitProse(block.text, headingBudget)) {
          if (out.length >= MAX_CHUNKS) break;
          emit(ancestorPrefix ? `${ancestorPrefix}\n${piece}` : piece);
        }
        continue;
      }

      const { prefix, budget: bodyBudget } = fitPrefix(block.headings, cap, 2, minBody);

      if (block.kind === "code") {
        // Under the chunk cap: never split a code fence. Flush current chunk first if needed.
        if (block.text.length <= bodyBudget) {
          if (current && current.length + 2 + block.text.length > cap) flush();
          if (!current) startChunk(prefix, block.text);
          else {
            current = `${current}\n\n${block.text}`;
            currentIsHeadingOnly = false;
            pendingHeadings = [];
          }
          continue;
        }
        // Fits intact within cap without breadcrumb: preserve the code fence whole before splitting.
        if (block.text.length <= cap) {
          flush();
          emit(block.text);
          continue;
        }
        // Oversized code block (> cap): split on function/blank-line boundaries with balanced fences.
        const remaining = MAX_CHUNKS - out.length;
        const withPrefix = splitCodeBlock(
          block.openLine,
          block.closeLine,
          block.lines,
          bodyBudget,
          remaining,
        );
        if (withPrefix) {
          // Only discard pending heading-only text when `prefix` preserves every pending heading untruncated.
          const represented =
            prefix && prefix === `# ${block.headings.join(" > ")}`
              ? block.headings
              : prefix && prefix === `# ${block.headings.at(-1) ?? ""}`
                ? [block.headings.at(-1) ?? ""]
                : [];
          if (
            currentIsHeadingOnly &&
            pendingHeadings.length > 0 &&
            pendingHeadings.every((h) => represented.includes(h))
          ) {
            current = "";
            currentIsHeadingOnly = false;
            pendingHeadings = [];
          } else {
            flush();
          }
          for (const sub of withPrefix) {
            if (out.length >= MAX_CHUNKS) break;
            emit(prefix ? `${prefix}\n\n${sub}` : sub);
          }
          continue;
        }
        flush();
        const withoutPrefix = prefix
          ? splitCodeBlock(block.openLine, block.closeLine, block.lines, cap, MAX_CHUNKS - out.length)
          : null;
        if (withoutPrefix) {
          for (const sub of withoutPrefix) {
            if (out.length >= MAX_CHUNKS) break;
            emit(sub);
          }
          continue;
        }
        for (const piece of splitProse(block.text, cap)) {
          if (out.length >= MAX_CHUNKS) break;
          emit(piece);
        }
        continue;
      }

      // Prose block.
      if (block.text.length <= bodyBudget) {
        if (!current) {
          startChunk(prefix, block.text);
          continue;
        }
        if (current.length + 2 + block.text.length <= cap) {
          current = `${current}\n\n${block.text}`;
          currentIsHeadingOnly = false;
          pendingHeadings = [];
          continue;
        }
        if (!currentIsHeadingOnly || cap - current.length - 2 < minBody) {
          flush();
          startChunk(prefix, block.text);
          continue;
        }
      }

      // Oversized prose block (or paragraph immediately following a pending heading that overflows cap):
      // pack the first slice into the remaining space of `current` (avoiding heading-only chunks) and
      // keep a short final slice in `current` so subsequent sections pack cleanly without hitting MAX_CHUNKS.
      let at = 0;
      if (current && cap - current.length - 2 >= minBody) {
        const firstBudget = cap - current.length - 2;
        const end = proseCutEnd(block.text, 0, firstBudget);
        const piece = block.text.slice(0, end).trim();
        if (piece) emit(`${current}\n\n${piece}`);
        current = "";
        currentIsHeadingOnly = false;
        pendingHeadings = [];
        if (end >= block.text.length) continue;
        at = proseNextAt(block.text, 0, end, firstBudget);
      } else {
        flush();
      }
      while (at < block.text.length && out.length < MAX_CHUNKS) {
        const end = proseCutEnd(block.text, at, bodyBudget);
        const piece = block.text.slice(at, end).trim();
        const isLast = end >= block.text.length;
        if (piece) {
          const formatted = prefix ? `${prefix}\n\n${piece}` : piece;
          if (isLast && formatted.length < cap) {
            current = formatted;
            currentIsHeadingOnly = false;
          } else {
            emit(formatted);
          }
        }
        if (isLast) break;
        at = proseNextAt(block.text, at, end, bodyBudget);
      }
    }
    flush();
  }
  return out;
}

/** A snippet of up to `size` characters around the first query word that appears in the text. */
export function snippetFor(text: string, q: TextQuery, size = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= size) return flat;
  const folded = fold(flat);
  let at = -1;
  for (const w of [...q.phrases, ...q.terms]) {
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u");
    const m = re.exec(folded);
    if (m) {
      const i = m.index + (m[1] as string).length;
      if (at < 0 || i < at) at = i;
    }
  }
  if (at < 0) at = 0;
  // The position is in the folded text; `mapIndex` brings it back to the original (NFD changes the length).
  const rawStart = Math.max(0, mapIndex(flat, at) - Math.floor(size / 3));
  const start = safeSliceStart(flat, rawStart, 0);
  const end = safeSliceEnd(flat, start, Math.min(flat.length, start + size));
  const cut = flat.slice(start, end);
  return `${start > 0 ? "…" : ""}${cut}${end < flat.length ? "…" : ""}`;
}

/** Position in the original text that matches position `i` of the folded text. */
function mapIndex(original: string, i: number): number {
  let folded = 0;
  for (let k = 0; k < original.length; k++) {
    if (folded >= i) return k;
    const code = original.charCodeAt(k);
    if (code < 128) {
      if (code !== 94 && code !== 96) folded++;
    } else {
      folded += fold(original[k] as string).length;
    }
  }
  return original.length;
}

/** `has:` facets of a markdown text (link, code, mention). File and image come from the source. */
export function textFacets(text: string): HasFacet[] {
  const out = new Set<HasFacet>();
  if (/https?:\/\/\S+/i.test(text)) out.add("link");
  if (/```|`[^`\n]+`/.test(text)) out.add("code");
  if (/(^|\s)@[\p{L}\p{N}_-]{2,32}/u.test(text)) out.add("mention");
  return [...out];
}
