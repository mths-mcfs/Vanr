// Per-line and per-block authorship provenance for wiki pages, derived from revision history
// (page_revisions) and optional live Hocuspocus session steps.
import type {
  ActorRef,
  WikiPageProvenance,
  WikiProvenanceBlock,
  WikiProvenanceBlockType,
  WikiProvenanceLine,
} from "@vanr/contract";
import { diffLines } from "diff";
import { matchWikiMentionAt } from "./mentions";
import { normalizeProvenanceText, provenanceBlockHash } from "./provenance-hash";
import { groupToggleItems, MAX_TOGGLE_DEPTH } from "./toggle";

export { normalizeProvenanceText, provenanceBlockHash };

export type ProvenanceAuthor = ActorRef & { actingFor?: string };

export interface RevisionSnapshot {
  version: number;
  body: string;
  author: ProvenanceAuthor;
  createdAt: string;
  /** Optional ordered intermediate author steps from a multi-author published collaborative draft. */
  subSteps?: readonly LiveProvenanceStep[];
}

export interface LiveProvenanceStep {
  body: string;
  author: ProvenanceAuthor;
  at: string;
}

interface LineStamp {
  author: ProvenanceAuthor;
  updatedAt: string;
  version: number | null;
  source: "revision" | "live";
}

export interface BlockRange {
  blockIndex: number;
  blockType: WikiProvenanceBlockType;
  startLine: number;
  endLine: number;
  textHash: string;
}

const normalizeEol = (text: string) => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);
const toDiffLines = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));
const stripEol = (line: string) => (line.endsWith("\n") ? line.slice(0, -1) : line);
function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12) {
      if (c < 128) return false;
      return line.trim() === "";
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Pure-JS, synchronous, browser-safe CommonMark + GFM + wikiSyntax parser
// matching Milkdown's block boundaries, types, and normalized text hashes.
// ---------------------------------------------------------------------------

interface LineCursor {
  text: string;
  pos: number;
  col: number;
  virtSpaces: number;
  indent: number;
  blank: boolean;
  nextPos: number;
}

function makeCursor(text: string): LineCursor {
  const cur: LineCursor = { text, pos: 0, col: 0, virtSpaces: 0, indent: 0, blank: true, nextPos: 0 };
  scanIndent(cur);
  return cur;
}

function scanIndent(cur: LineCursor): void {
  let indent = cur.virtSpaces;
  let col = cur.col + cur.virtSpaces;
  let pos = cur.pos;
  const s = cur.text;
  const len = s.length;
  while (pos < len) {
    const ch = s.charCodeAt(pos);
    if (ch === 32) {
      indent++;
      col++;
      pos++;
    } else if (ch === 9) {
      const step = 4 - (col & 3);
      indent += step;
      col += step;
      pos++;
    } else {
      cur.indent = indent;
      cur.blank = false;
      cur.nextPos = pos;
      return;
    }
  }
  cur.indent = indent;
  cur.blank = true;
  cur.nextPos = pos;
}

function advanceCols(cur: LineCursor, maxCols: number): void {
  let rem = maxCols;
  if (cur.virtSpaces > 0) {
    const take = cur.virtSpaces < rem ? cur.virtSpaces : rem;
    cur.virtSpaces -= take;
    cur.col += take;
    rem -= take;
  }
  const s = cur.text;
  const len = s.length;
  while (rem > 0 && cur.pos < len) {
    const ch = s.charCodeAt(cur.pos);
    if (ch === 32) {
      cur.pos++;
      cur.col++;
      rem--;
    } else if (ch === 9) {
      const step = 4 - (cur.col & 3);
      cur.pos++;
      if (step <= rem) {
        cur.col += step;
        rem -= step;
      } else {
        cur.col += rem;
        cur.virtSpaces = step - rem;
        rem = 0;
      }
    } else {
      break;
    }
  }
  scanIndent(cur);
}

function restOfLine(cur: LineCursor): string {
  if (cur.virtSpaces === 0) return cur.pos === 0 ? cur.text : cur.text.slice(cur.pos);
  return " ".repeat(cur.virtSpaces) + cur.text.slice(cur.pos);
}

function trimAsciiWs(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && (s.charCodeAt(a) === 32 || s.charCodeAt(a) === 9)) a++;
  while (b > a && (s.charCodeAt(b - 1) === 32 || s.charCodeAt(b - 1) === 9)) b--;
  return a === 0 && b === s.length ? s : s.slice(a, b);
}

type BlockNode =
  | { kind: "doc"; children: BlockNode[]; startLine: number; endLine: number }
  | { kind: "blockquote"; children: BlockNode[]; startLine: number; endLine: number }
  | {
      kind: "list";
      ordered: boolean;
      delimiter: string;
      children: BlockNode[];
      startLine: number;
      endLine: number;
    }
  | {
      kind: "list_item";
      contentIndent: number;
      children: BlockNode[];
      startLine: number;
      endLine: number;
    }
  | {
      kind: "footnote_definition";
      label: string;
      children: BlockNode[];
      startLine: number;
      endLine: number;
    }
  | {
      kind: "paragraph";
      lines: string[];
      startLine: number;
      endLine: number;
    }
  | { kind: "heading"; text: string; startLine: number; endLine: number }
  | {
      kind: "fenced_code";
      fenceChar: "`" | "~";
      fenceLen: number;
      fenceIndent: number;
      lines: string[];
      startLine: number;
      endLine: number;
    }
  | {
      kind: "indented_code";
      lines: string[];
      lastContentLine: number;
      startLine: number;
      endLine: number;
    }
  | {
      kind: "html_block";
      htmlType: 1 | 2 | 3 | 4 | 5 | 6 | 7;
      lines: string[];
      startLine: number;
      endLine: number;
    }
  | { kind: "thematic_break"; startLine: number; endLine: number }
  | { kind: "table"; rows: string[][]; colCount: number; startLine: number; endLine: number }
  | { kind: "definition"; raw: string; startLine: number; endLine: number }
  | { kind: "toggle"; summary: string; children: BlockNode[]; startLine: number; endLine: number };

type ContainerNode = Extract<
  BlockNode,
  { kind: "doc" | "blockquote" | "list" | "list_item" | "footnote_definition" | "toggle" }
>;

function isContainer(node: BlockNode): node is ContainerNode {
  return (
    node.kind === "doc" ||
    node.kind === "blockquote" ||
    node.kind === "list" ||
    node.kind === "list_item" ||
    node.kind === "footnote_definition" ||
    node.kind === "toggle"
  );
}

const HTML_BLOCK_TYPE6_TAGS = new Set(
  "address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul".split(
    " ",
  ),
);

const HTML_TYPE1_START = /^<(?:pre|script|style|textarea)(?:[\t >]|$)/i;
const HTML_TYPE1_END = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE6_START = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\t >]|\/?>|$)/;
const HTML_ATTR_RE = `(?:[ \\t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \\t]*=[ \\t]*(?:[^ \\t"'=<>\`]+|'[^']*'|\\"[^\\"]*\\"))?)`;
const HTML_TYPE7_OPEN = new RegExp(`^<[A-Za-z][A-Za-z0-9-]*${HTML_ATTR_RE}*[ \\t]*/?>[ \\t]*$`);
const HTML_TYPE7_CLOSE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;

function detectHtmlBlockStart(s: string, canInterruptParagraph: boolean): 1 | 2 | 3 | 4 | 5 | 6 | 7 | 0 {
  if (s.charCodeAt(0) !== 60) return 0; // '<'
  if (HTML_TYPE1_START.test(s)) return 1;
  if (s.startsWith("<!--")) return 2;
  if (s.startsWith("<?")) return 3;
  if (/^<![A-Za-z]/.test(s)) return 4;
  if (s.startsWith("<![CDATA[")) return 5;
  const m6 = HTML_TYPE6_START.exec(s);
  if (m6?.[1] && HTML_BLOCK_TYPE6_TAGS.has(m6[1].toLowerCase())) return 6;
  if (!canInterruptParagraph && (HTML_TYPE7_OPEN.test(s) || HTML_TYPE7_CLOSE.test(s))) return 7;
  return 0;
}

function htmlBlockEndsOnLine(htmlType: 1 | 2 | 3 | 4 | 5 | 6 | 7, s: string): boolean {
  switch (htmlType) {
    case 1:
      return HTML_TYPE1_END.test(s);
    case 2:
      return s.includes("-->");
    case 3:
      return s.includes("?>");
    case 4:
      return s.includes(">");
    case 5:
      return s.includes("]]>");
    default:
      return false;
  }
}

function isThematicBreak(s: string): boolean {
  const first = s.charCodeAt(0);
  if (first !== 45 && first !== 42 && first !== 95) return false; // '-', '*', '_'
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === first) count++;
    else if (c !== 32 && c !== 9) return false;
  }
  return count >= 3;
}

function parseAtxHeading(s: string): string | null {
  if (s.charCodeAt(0) !== 35) return null; // '#'
  let hashes = 0;
  while (hashes < s.length && s.charCodeAt(hashes) === 35) hashes++;
  if (hashes < 1 || hashes > 6) return null;
  if (hashes < s.length) {
    const after = s.charCodeAt(hashes);
    if (after !== 32 && after !== 9) return null;
  }
  let content = s.slice(hashes).replace(/^[ \t]+|[ \t]+$/g, "");
  // Strip optional closing sequence of `#` preceded by space/tab (or covering entire content).
  let end = content.length;
  while (end > 0 && content.charCodeAt(end - 1) === 35) end--;
  if (end < content.length) {
    if (end === 0) {
      content = "";
    } else {
      const before = content.charCodeAt(end - 1);
      if (before === 32 || before === 9) {
        content = content.slice(0, end).replace(/[ \t]+$/, "");
      }
    }
  }
  return content;
}

function parseFencedCodeStart(s: string): { fenceChar: "`" | "~"; fenceLen: number } | null {
  const ch = s.charCodeAt(0);
  if (ch !== 96 && ch !== 126) return null; // '`' or '~'
  let len = 0;
  while (len < s.length && s.charCodeAt(len) === ch) len++;
  if (len < 3) return null;
  if (ch === 96 && s.indexOf("`", len) >= 0) return null;
  return { fenceChar: ch === 96 ? "`" : "~", fenceLen: len };
}

function isFencedCodeClose(s: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const code = fenceChar.charCodeAt(0);
  let len = 0;
  while (len < s.length && s.charCodeAt(len) === code) len++;
  if (len < fenceLen) return false;
  for (let i = len; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

function isSetextUnderline(s: string): boolean {
  const ch = s.charCodeAt(0);
  if (ch !== 61 && ch !== 45) return false; // '=' or '-'
  let i = 0;
  while (i < s.length && s.charCodeAt(i) === ch) i++;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
    i++;
  }
  return true;
}

function parseListMarker(
  s: string,
): { ordered: boolean; delimiter: string; markerLen: number; startNum: number } | null {
  const c0 = s.charCodeAt(0);
  if (c0 === 45 || c0 === 42 || c0 === 43) {
    // '-', '*', '+'
    if (s.length === 1 || s.charCodeAt(1) === 32 || s.charCodeAt(1) === 9) {
      return { ordered: false, delimiter: s[0] as string, markerLen: 1, startNum: 1 };
    }
    return null;
  }
  if (c0 >= 48 && c0 <= 57) {
    let i = 0;
    while (i < s.length && i < 9 && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) i++;
    if (i === 0 || i >= s.length) return null;
    const delim = s.charCodeAt(i);
    if (delim !== 46 && delim !== 41) return null; // '.' or ')'
    if (i + 1 < s.length && s.charCodeAt(i + 1) !== 32 && s.charCodeAt(i + 1) !== 9) return null;
    return {
      ordered: true,
      delimiter: s[i] as string,
      markerLen: i + 1,
      startNum: Number.parseInt(s.slice(0, i), 10),
    };
  }
  return null;
}

function parseFootnoteDefStart(s: string): { label: string; afterPos: number } | null {
  if (s.charCodeAt(0) !== 91 || s.charCodeAt(1) !== 94) return null; // "[^"
  let i = 2;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 93) break; // ']'
    if (c === 91 || c === 32 || c === 9 || c === 10 || c === 13) return null;
    i++;
  }
  if (i === 2 || i + 1 >= s.length || s.charCodeAt(i) !== 93 || s.charCodeAt(i + 1) !== 58) return null;
  return { label: s.slice(2, i).toLowerCase(), afterPos: i + 2 };
}

/** Splits a GFM table row into raw cell strings (preserving escapes for later `\|` unescaping). */
function splitTableRow(line: string): { cells: string[]; hasPipe: boolean } {
  const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, "");
  let start = 0;
  let end = trimmed.length;
  let hasPipe = false;
  if (trimmed.charCodeAt(0) === 124) {
    start = 1;
    hasPipe = true;
  }
  // Trailing unescaped pipe
  if (end > start && trimmed.charCodeAt(end - 1) === 124) {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed.charCodeAt(k) === 92; k--) slashes++;
    if (slashes % 2 === 0) {
      end--;
      hasPipe = true;
    }
  }
  const cells: string[] = [];
  let cellStart = start;
  for (let i = start; i < end; i++) {
    const c = trimmed.charCodeAt(i);
    if (c === 92 && i + 1 < end) {
      i++;
      continue;
    }
    if (c === 124) {
      hasPipe = true;
      cells.push(trimmed.slice(cellStart, i).trim());
      cellStart = i + 1;
    }
  }
  if (cellStart < end || cells.length > 0 || trimmed.length > 0) {
    // Only add trailing empty cell if we didn't have empty string between outer pipes
    if (end > start) {
      cells.push(trimmed.slice(cellStart, end).trim());
    }
  }
  return { cells, hasPipe };
}

function parseTableDelimiterRow(line: string): number {
  if (!line.includes("|")) return 0;
  const trimmed = trimAsciiWs(line);
  // A line starting with `- ` (single hyphen + space, no leading `|` or `:`) is a bullet list item in GFM.
  if (
    trimmed.length >= 2 &&
    trimmed.charCodeAt(0) === 45 &&
    (trimmed.charCodeAt(1) === 32 || trimmed.charCodeAt(1) === 9)
  ) {
    return 0;
  }
  const { cells, hasPipe } = splitTableRow(trimmed);
  if (!hasPipe || cells.length === 0) return 0;
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return 0;
  }
  return cells.length;
}

function normalizeRefLabel(label: string): string {
  return label
    .trim()
    .replace(/[ \t\r\n]+/g, " ")
    .toLowerCase();
}

/**
 * Peels zero or more leading CommonMark link reference definitions (`[label]: dest [title]`)
 * from a paragraph's lines, returning the peeled definitions and remaining lines.
 */
function peelLinkDefinitions(
  lines: readonly string[],
  startLine: number,
  refDefs: Set<string>,
): {
  defs: { raw: string; startLine: number; endLine: number }[];
  rest: string[];
  restStartLine: number;
} | null {
  // Fast exit: link definitions always start with 0..3 spaces and '[' (not '[[' or '[!').
  const first = lines[0] ?? "";
  let lead = 0;
  while (lead < first.length && lead < 4 && first.charCodeAt(lead) === 32) lead++;
  if (lead >= 4 || first.charCodeAt(lead) !== 91) return null;
  const second = first.charCodeAt(lead + 1);
  if (second === 91 || second === 33) return null;

  const joined = lines.length === 1 ? first : lines.join("\n");
  const defs: { raw: string; startLine: number; endLine: number }[] = [];
  let lineIdx = 0;
  let offset = 0;

  while (lineIdx < lines.length && offset < joined.length) {
    const parsed = tryParseLinkDefinitionAt(joined, offset);
    if (!parsed) break;
    refDefs.add(parsed.label);
    const endLineIdx = lineIdx + parsed.lineBreaks;
    defs.push({
      raw: parsed.raw,
      startLine: startLine + lineIdx,
      endLine: startLine + endLineIdx,
    });
    lineIdx = endLineIdx + 1;
    offset = parsed.nextOffset;
  }

  if (defs.length === 0) return null;
  return {
    defs,
    rest: lines.slice(lineIdx),
    restStartLine: startLine + lineIdx,
  };
}

function skipDefWs(joined: string, from: number): number {
  const n = joined.length;
  let p = from;
  let nl = 0;
  while (p < n) {
    const c = joined.charCodeAt(p);
    if (c === 32 || c === 9) p++;
    else if (c === 10 && nl === 0) {
      nl++;
      p++;
    } else break;
  }
  return p;
}

function scanDefToEol(joined: string, from: number): number {
  const n = joined.length;
  let p = from;
  while (p < n && (joined.charCodeAt(p) === 32 || joined.charCodeAt(p) === 9)) p++;
  if (p === n || joined.charCodeAt(p) === 10) return p;
  return -1;
}

function tryParseLinkDefinitionAt(
  joined: string,
  startOffset: number,
): { label: string; raw: string; lineBreaks: number; nextOffset: number } | null {
  const n = joined.length;
  // Leading 0..3 spaces on the starting line
  let lead = startOffset;
  while (lead < n && lead - startOffset < 4 && joined.charCodeAt(lead) === 32) lead++;
  if (lead - startOffset >= 4 || lead >= n || joined.charCodeAt(lead) !== 91) return null; // '['

  let pos = lead + 1;

  // 1. Parse link label (1..999 chars, at least one non-whitespace, no unescaped `[` or `]`).
  const labelStart = pos;
  let hasNonWs = false;
  let labelLen = 0;
  while (pos < n) {
    const c = joined.charCodeAt(pos);
    if (c === 92 && pos + 1 < n) {
      hasNonWs = true;
      pos += 2;
      labelLen += 2;
      if (labelLen > 999) return null;
      continue;
    }
    if (c === 91) return null; // unescaped '['
    if (c === 93) break; // ']'
    if (c !== 32 && c !== 9 && c !== 10) hasNonWs = true;
    pos++;
    labelLen++;
    if (labelLen > 999) return null;
  }
  if (!hasNonWs || pos + 1 >= n || joined.charCodeAt(pos) !== 93 || joined.charCodeAt(pos + 1) !== 58) {
    return null;
  }
  const rawLabel = joined.slice(labelStart, pos);
  pos += 2; // past ']:'

  // 2. Skip optional whitespace (at most one newline).
  pos = skipDefWs(joined, pos);
  if (pos >= n || joined.charCodeAt(pos) === 10) return null;

  // 3. Parse link destination.
  if (joined.charCodeAt(pos) === 60) {
    // '<...>'
    pos++;
    while (pos < n) {
      const c = joined.charCodeAt(pos);
      if (c === 92 && pos + 1 < n) {
        pos += 2;
        continue;
      }
      if (c === 60 || c === 10) return null;
      if (c === 62) {
        pos++;
        break;
      }
      pos++;
    }
    if (joined.charCodeAt(pos - 1) !== 62) return null;
  } else {
    const destStart = pos;
    let parens = 0;
    while (pos < n) {
      const c = joined.charCodeAt(pos);
      if (c <= 32 || c === 127) break;
      if (c === 92 && pos + 1 < n) {
        pos += 2;
        continue;
      }
      if (c === 40) parens++;
      else if (c === 41) {
        if (parens === 0) return null;
        parens--;
      }
      pos++;
    }
    if (pos === destStart || parens !== 0) return null;
  }

  const destEnd = pos;
  const destEol = scanDefToEol(joined, destEnd);

  // 4. Optional title (must be preceded by at least one whitespace char).
  const beforeTitlePos = skipDefWs(joined, destEnd);
  let defEnd = -1;
  let endEol = -1;
  if (beforeTitlePos > destEnd && beforeTitlePos < n) {
    const q = joined.charCodeAt(beforeTitlePos);
    if (q === 34 || q === 39 || q === 40) {
      const closeCh = q === 40 ? 41 : q;
      let tp = beforeTitlePos + 1;
      let validTitle = false;
      while (tp < n) {
        const c = joined.charCodeAt(tp);
        if (c === 92 && tp + 1 < n) {
          tp += 2;
          continue;
        }
        if (q === 40 && c === 40) break; // unescaped '(' inside '(...)'
        if (c === closeCh) {
          tp++;
          validTitle = true;
          break;
        }
        tp++;
      }
      if (validTitle) {
        const titleEol = scanDefToEol(joined, tp);
        if (titleEol >= 0) {
          defEnd = tp;
          endEol = titleEol;
        }
      }
    }
  }

  if (defEnd < 0) {
    // No valid title; only valid if destination ended cleanly at EOL.
    if (destEol < 0) return null;
    defEnd = destEnd;
    endEol = destEol;
  }

  let lineBreaks = 0;
  for (let i = startOffset; i < defEnd; i++) {
    if (joined.charCodeAt(i) === 10) lineBreaks++;
  }

  return {
    label: normalizeRefLabel(rawLabel),
    raw: joined.slice(lead, defEnd),
    lineBreaks,
    nextOffset: endEol < n ? endEol + 1 : n,
  };
}

/** Exact copy of `isBlockRaw` from `milkdown.ts` (zero Milkdown dependency). */
function isBlockRaw(text: string): boolean {
  const trimmed = text.trimEnd();
  for (const fence of ["$$", "%%"]) {
    if (trimmed.length >= 4 && trimmed.startsWith(fence) && trimmed.endsWith(fence)) return true;
  }
  const word = /[\w-]/;
  for (let i = text.indexOf("<"); i >= 0; ) {
    let j = i + 1;
    if (!/[A-Za-z]/.test(text[j] ?? "")) {
      i = text.indexOf("<", j);
      continue;
    }
    j++;
    while (j < text.length && word.test(text[j] as string)) j++;
    if (!/\s/.test(text[j] ?? "")) {
      i = text.indexOf("<", j);
      continue;
    }
    let broken = false;
    for (j++; j < text.length && text[j] !== "<" && text[j] !== ">"; j++) {
      if (text[j] === "\n") broken = true;
    }
    if (text[j] === ">" && broken) return true;
    i = text.indexOf("<", j);
  }
  return false;
}

/**
 * CommonMark + GFM open-block stack machine (O(N) single pass over lines).
 */
function parseDocumentBlocks(rawLines: readonly string[]): {
  doc: Extract<BlockNode, { kind: "doc" }>;
  refDefs: Set<string>;
  footnoteDefs: Set<string>;
} {
  const doc: Extract<BlockNode, { kind: "doc" }> = {
    kind: "doc",
    children: [],
    startLine: 1,
    endLine: rawLines.length,
  };
  const refDefs = new Set<string>();
  const footnoteDefs = new Set<string>();
  const stack: BlockNode[] = [doc];
  let hasHtmlBlock = false;

  const finalizeNode = (node: BlockNode, parent: ContainerNode) => {
    if (node.kind === "paragraph") {
      // Peel any leading link reference definitions into standalone definition blocks.
      const peeled = peelLinkDefinitions(node.lines, node.startLine, refDefs);
      if (peeled !== null) {
        const children = parent.children;
        const idx = children.lastIndexOf(node);
        if (idx >= 0) {
          const tail = idx < children.length - 1 ? children.slice(idx + 1) : null;
          children.length = idx;
          for (const d of peeled.defs) {
            children.push({
              kind: "definition",
              raw: d.raw,
              startLine: d.startLine,
              endLine: d.endLine,
            });
          }
          if (peeled.rest.length > 0) {
            children.push({
              kind: "paragraph",
              lines: peeled.rest,
              startLine: peeled.restStartLine,
              endLine: node.endLine,
            });
          }
          if (tail) {
            for (const t of tail) children.push(t);
          }
        }
      }
      return;
    }
    if (node.kind === "indented_code") {
      // Strip trailing blank lines from code content; keep lastContentLine as endLine.
      while (node.lines.length > 0 && isBlank(node.lines[node.lines.length - 1] ?? "")) {
        node.lines.pop();
      }
      node.endLine = node.lastContentLine;
      return;
    }
    if (isContainer(node) && node.children.length > 0) {
      const lastChild = node.children[node.children.length - 1];
      if (lastChild && lastChild.endLine > node.endLine) {
        node.endLine = lastChild.endLine;
      }
    }
  };

  const closeFrom = (depth: number) => {
    while (stack.length > depth) {
      const popped = stack.pop();
      const parent = stack[stack.length - 1];
      if (popped && parent && isContainer(parent)) {
        finalizeNode(popped, parent);
      }
    }
  };

  const pushNode = (node: BlockNode) => {
    const parent = stack[stack.length - 1];
    if (parent && isContainer(parent)) {
      parent.children.push(node);
    }
    stack.push(node);
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    const cur = makeCursor(rawLines[lineIdx] ?? "");

    // Phase 1a: Match open blocks from root down the stack.
    let matched = 1; // doc always matches
    let lineConsumed = false;

    for (let i = 1; i < stack.length; i++) {
      const node = stack[i] as BlockNode;

      if (node.kind === "blockquote") {
        if (!cur.blank && cur.indent <= 3 && cur.text.charCodeAt(cur.nextPos) === 62) {
          advanceCols(cur, cur.indent);
          cur.pos++; // '>'
          cur.col++;
          scanIndent(cur);
          if (cur.indent > 0) advanceCols(cur, 1);
          node.endLine = lineNum;
          matched++;
          continue;
        }
        break;
      }

      if (node.kind === "list") {
        matched++;
        continue;
      }

      if (node.kind === "list_item") {
        if (cur.blank) {
          if (node.children.length === 0 && lineNum > node.startLine) break;
          matched++;
          continue;
        }
        if (cur.indent >= node.contentIndent) {
          advanceCols(cur, node.contentIndent);
          matched++;
          continue;
        }
        break;
      }

      if (node.kind === "footnote_definition") {
        if (cur.blank) {
          matched++;
          continue;
        }
        if (cur.indent >= 4) {
          advanceCols(cur, 4);
          matched++;
          continue;
        }
        break;
      }

      if (node.kind === "fenced_code") {
        if (!cur.blank && cur.indent <= 3) {
          const trimmedStart = cur.nextPos === 0 ? cur.text : cur.text.slice(cur.nextPos);
          if (isFencedCodeClose(trimmedStart, node.fenceChar, node.fenceLen)) {
            node.endLine = lineNum;
            closeFrom(i);
            lineConsumed = true;
            break;
          }
        }
        advanceCols(cur, node.fenceIndent);
        node.lines.push(restOfLine(cur));
        node.endLine = lineNum;
        matched++;
        lineConsumed = true;
        break;
      }

      if (node.kind === "indented_code") {
        if (cur.blank) {
          const prevIndent = cur.indent;
          advanceCols(cur, prevIndent < 4 ? prevIndent : 4);
          node.lines.push(restOfLine(cur));
          if (prevIndent >= 4) {
            node.lastContentLine = lineNum;
          }
          matched++;
          lineConsumed = true;
          break;
        }
        if (cur.indent >= 4) {
          advanceCols(cur, 4);
          node.lines.push(restOfLine(cur));
          node.lastContentLine = lineNum;
          node.endLine = lineNum;
          matched++;
          lineConsumed = true;
          break;
        }
        break;
      }

      if (node.kind === "html_block") {
        if (cur.blank && (node.htmlType === 6 || node.htmlType === 7)) {
          break;
        }
        const rest = restOfLine(cur);
        node.lines.push(rest);
        node.endLine = lineNum;
        if (htmlBlockEndsOnLine(node.htmlType, rest)) {
          closeFrom(i);
        } else {
          matched++;
        }
        lineConsumed = true;
        break;
      }

      if (node.kind === "table" || node.kind === "paragraph") {
        if (cur.blank) break;
        matched++;
        continue;
      }

      break;
    }

    if (lineConsumed) continue;

    let allMatched = matched === stack.length;
    let tip = stack[stack.length - 1] as BlockNode;

    // Handle blank line: close unmatched blocks and any paragraph/table at tip.
    if (cur.blank) {
      closeFrom(matched);
      continue;
    }

    // Check setext heading underline or GFM table delimiter row if tip is an open matched paragraph.
    if (allMatched && tip.kind === "paragraph" && cur.indent <= 3) {
      const rem = cur.nextPos === 0 ? cur.text : cur.text.slice(cur.nextPos);
      // 1. Setext heading underline (`===` or `---`)
      if (isSetextUnderline(rem)) {
        const parent = stack[stack.length - 2] as ContainerNode;
        const peeled = peelLinkDefinitions(tip.lines, tip.startLine, refDefs);
        const restLines = peeled ? peeled.rest : tip.lines;
        if (restLines.length > 0) {
          const idx = parent.children.lastIndexOf(tip);
          const headingText =
            restLines.length === 1 ? trimAsciiWs(restLines[0] ?? "") : restLines.map(trimAsciiWs).join("\n");
          if (peeled) {
            if (idx >= 0) {
              const children = parent.children;
              const tail = idx < children.length - 1 ? children.slice(idx + 1) : null;
              children.length = idx;
              for (const d of peeled.defs) {
                children.push({
                  kind: "definition",
                  raw: d.raw,
                  startLine: d.startLine,
                  endLine: d.endLine,
                });
              }
              children.push({
                kind: "heading",
                text: headingText,
                startLine: tip.startLine,
                endLine: lineNum,
              });
              if (tail) {
                for (const t of tail) children.push(t);
              }
            }
          } else if (idx >= 0) {
            parent.children[idx] = {
              kind: "heading",
              text: headingText,
              startLine: tip.startLine,
              endLine: lineNum,
            };
          }
          stack.pop();
          continue;
        }
        // Only link reference definitions existed before `---`/`===`; finalize them and refresh tip/matched!
        closeFrom(stack.length - 1);
        matched = stack.length;
        allMatched = true;
        tip = stack[stack.length - 1] as BlockNode;
      } else {
        // 2. GFM table delimiter row
        const delimCols = parseTableDelimiterRow(rem);
        if (delimCols > 0) {
          const headerLine = tip.lines[tip.lines.length - 1] ?? "";
          const header = splitTableRow(headerLine);
          if (header.cells.length === delimCols) {
            const parent = stack[stack.length - 2] as ContainerNode;
            const tableStartLine = tip.startLine + tip.lines.length - 1;
            const tableNode: Extract<BlockNode, { kind: "table" }> = {
              kind: "table",
              rows: [header.cells],
              colCount: delimCols,
              startLine: tableStartLine,
              endLine: lineNum,
            };
            if (tip.lines.length > 1) {
              tip.lines.pop();
              tip.endLine = tableStartLine - 1;
              stack.pop();
              finalizeNode(tip, parent);
            } else {
              const idx = parent.children.lastIndexOf(tip);
              if (idx >= 0) parent.children.splice(idx, 1);
              stack.pop();
            }
            pushNode(tableNode);
            continue;
          }
        }
      }
    }

    // Phase 1b: Try to open new blocks on the remaining line.
    let closedUnmatched = false;
    const ensureClosedUnmatched = () => {
      if (!closedUnmatched) {
        let depth = matched;
        while (depth > 1 && stack[depth - 1]?.kind === "list") depth--;
        closeFrom(depth);
        closedUnmatched = true;
      } else {
        while (stack.length > 1 && stack[stack.length - 1]?.kind === "list") {
          closeFrom(stack.length - 1);
        }
      }
    };
    const closeOpenLeaf = () => {
      const top = stack[stack.length - 1];
      if (top?.kind === "paragraph" || top?.kind === "table") {
        closeFrom(stack.length - 1);
      }
    };

    let currentTip = stack[stack.length - 1] as BlockNode;
    let openedLeaf = false;

    while (true) {
      if (cur.blank) {
        ensureClosedUnmatched();
        openedLeaf = true;
        break;
      }

      const activePara = !closedUnmatched && currentTip.kind === "paragraph";
      const activeTable = !closedUnmatched && allMatched && currentTip.kind === "table";

      // 1. Indented code (cannot interrupt paragraph or table)
      if (cur.indent >= 4 && !activePara && !activeTable) {
        ensureClosedUnmatched();
        advanceCols(cur, 4);
        pushNode({
          kind: "indented_code",
          lines: [restOfLine(cur)],
          lastContentLine: lineNum,
          startLine: lineNum,
          endLine: lineNum,
        });
        openedLeaf = true;
        break;
      }

      if (cur.indent <= 3) {
        const c0 = cur.text.charCodeAt(cur.nextPos);

        // 2. Blockquote (handled before slicing so deep `>>>>...` stays O(N))
        if (c0 === 62) {
          ensureClosedUnmatched();
          closeOpenLeaf();
          advanceCols(cur, cur.indent);
          cur.pos++; // '>'
          cur.col++;
          scanIndent(cur);
          if (cur.indent > 0) advanceCols(cur, 1);
          pushNode({ kind: "blockquote", children: [], startLine: lineNum, endLine: lineNum });
          currentTip = stack[stack.length - 1] as BlockNode;
          continue;
        }

        if (
          c0 === 35 ||
          c0 === 96 ||
          c0 === 126 ||
          c0 === 60 ||
          c0 === 45 ||
          c0 === 42 ||
          c0 === 95 ||
          c0 === 43 ||
          c0 === 91 ||
          (c0 >= 48 && c0 <= 57)
        ) {
          const s = cur.nextPos === 0 ? cur.text : cur.text.slice(cur.nextPos);

          // 3. ATX Heading
          if (c0 === 35) {
            const atx = parseAtxHeading(s);
            if (atx !== null) {
              ensureClosedUnmatched();
              closeOpenLeaf();
              pushNode({ kind: "heading", text: atx, startLine: lineNum, endLine: lineNum });
              stack.pop();
              openedLeaf = true;
              break;
            }
          }

          // 4. Fenced code
          if (c0 === 96 || c0 === 126) {
            const fence = parseFencedCodeStart(s);
            if (fence !== null) {
              ensureClosedUnmatched();
              closeOpenLeaf();
              pushNode({
                kind: "fenced_code",
                fenceChar: fence.fenceChar,
                fenceLen: fence.fenceLen,
                fenceIndent: cur.indent,
                lines: [],
                startLine: lineNum,
                endLine: lineNum,
              });
              openedLeaf = true;
              break;
            }
          }

          // 5. HTML block types 1..7 (type 7 cannot interrupt a paragraph or table)
          if (c0 === 60) {
            const htmlType = detectHtmlBlockStart(s, activePara || activeTable);
            if (htmlType !== 0) {
              ensureClosedUnmatched();
              closeOpenLeaf();
              const fullLine = restOfLine(cur);
              const htmlNode: Extract<BlockNode, { kind: "html_block" }> = {
                kind: "html_block",
                htmlType,
                lines: [fullLine],
                startLine: lineNum,
                endLine: lineNum,
              };
              hasHtmlBlock = true;
              pushNode(htmlNode);
              if (htmlBlockEndsOnLine(htmlType, fullLine)) {
                stack.pop();
              }
              openedLeaf = true;
              break;
            }
          }

          // 6. Thematic break (checked BEFORE list item so `- ---` is a thematic break!)
          if ((c0 === 45 || c0 === 42 || c0 === 95) && isThematicBreak(s)) {
            ensureClosedUnmatched();
            closeOpenLeaf();
            pushNode({ kind: "thematic_break", startLine: lineNum, endLine: lineNum });
            stack.pop();
            openedLeaf = true;
            break;
          }

          // 7. GFM Footnote definition (`[^label]:`)
          if (c0 === 91) {
            const fnDef = parseFootnoteDefStart(s);
            if (fnDef !== null) {
              ensureClosedUnmatched();
              closeOpenLeaf();
              footnoteDefs.add(fnDef.label);
              advanceCols(cur, cur.indent);
              cur.pos += fnDef.afterPos;
              cur.col += fnDef.afterPos;
              scanIndent(cur);
              if (!cur.blank && cur.indent > 0) {
                advanceCols(cur, cur.indent < 4 ? cur.indent : 4);
              }
              pushNode({
                kind: "footnote_definition",
                label: fnDef.label,
                children: [],
                startLine: lineNum,
                endLine: lineNum,
              });
              currentTip = stack[stack.length - 1] as BlockNode;
              continue;
            }
          }

          // 8. List item
          if (c0 === 45 || c0 === 42 || c0 === 43 || (c0 >= 48 && c0 <= 57)) {
            const listMarker = parseListMarker(s);
            if (listMarker !== null) {
              const afterMarkerStr = s.slice(listMarker.markerLen);
              const markerHasContent = !isBlank(afterMarkerStr);
              const interruptingPara = allMatched && activePara;
              const canInterrupt =
                !interruptingPara || (markerHasContent && (!listMarker.ordered || listMarker.startNum === 1));
              if (canInterrupt) {
                let closeDepth = matched;
                if (activeTable || activePara) {
                  closeDepth = Math.min(closeDepth, stack.length - 1);
                }
                if (!closedUnmatched && closeDepth > 1 && stack[closeDepth - 1]?.kind === "list") {
                  const existingList = stack[closeDepth - 1] as Extract<BlockNode, { kind: "list" }>;
                  if (
                    existingList.ordered !== listMarker.ordered ||
                    existingList.delimiter !== listMarker.delimiter
                  ) {
                    closeDepth--;
                  }
                }
                if (!closedUnmatched) {
                  closeFrom(closeDepth);
                  closedUnmatched = true;
                }
                closeOpenLeaf();
                const topAfter = stack[stack.length - 1];
                if (
                  topAfter?.kind === "list" &&
                  (topAfter.ordered !== listMarker.ordered || topAfter.delimiter !== listMarker.delimiter)
                ) {
                  closeFrom(stack.length - 1);
                }
                if (stack[stack.length - 1]?.kind !== "list") {
                  pushNode({
                    kind: "list",
                    ordered: listMarker.ordered,
                    delimiter: listMarker.delimiter,
                    children: [],
                    startLine: lineNum,
                    endLine: lineNum,
                  });
                }

                const markerIndent = cur.indent;
                advanceCols(cur, markerIndent);
                cur.pos += listMarker.markerLen;
                cur.col += listMarker.markerLen;
                scanIndent(cur);
                let padding: number;
                if (cur.blank || cur.indent >= 5) {
                  padding = 1;
                  if (cur.indent > 0) advanceCols(cur, 1);
                } else {
                  padding = cur.indent > 0 ? cur.indent : 1;
                  if (cur.indent > 0) advanceCols(cur, cur.indent);
                }
                const contentIndent = markerIndent + listMarker.markerLen + padding;

                pushNode({
                  kind: "list_item",
                  contentIndent,
                  children: [],
                  startLine: lineNum,
                  endLine: lineNum,
                });
                currentTip = stack[stack.length - 1] as BlockNode;
                continue;
              }
            }
          }
        }
      }

      break;
    }

    if (openedLeaf) continue;

    // Phase 1c: Continuation of open table (only when enclosing containers matched) or paragraph, or new paragraph.
    if (!closedUnmatched && allMatched && tip.kind === "table") {
      const row = splitTableRow(restOfLine(cur));
      tip.rows.push(row.cells);
      tip.endLine = lineNum;
      continue;
    }

    if (!closedUnmatched && tip.kind === "paragraph") {
      tip.lines.push(restOfLine(cur));
      tip.endLine = lineNum;
      continue;
    }

    ensureClosedUnmatched();
    const parentNow = stack[stack.length - 1] as BlockNode;
    if (parentNow.kind === "paragraph") {
      parentNow.lines.push(restOfLine(cur));
      parentNow.endLine = lineNum;
    } else if (parentNow.kind === "table") {
      parentNow.rows.push(splitTableRow(restOfLine(cur)).cells);
      parentNow.endLine = lineNum;
    } else {
      pushNode({
        kind: "paragraph",
        lines: [restOfLine(cur)],
        startLine: lineNum,
        endLine: lineNum,
      });
    }
  }

  closeFrom(1);
  if (hasHtmlBlock) groupTogglesInContainer(doc);
  return { doc, refDefs, footnoteDefs };
}

function groupTogglesInContainer(root: ContainerNode): void {
  const work: { node: ContainerNode; toggleDepth: number }[] = [{ node: root, toggleDepth: 0 }];
  while (work.length > 0) {
    const current = work.pop();
    if (!current) break;
    const { node: container, toggleDepth } = current;
    const flow =
      container.kind === "doc" || container.kind === "blockquote" || container.kind === "list_item";
    if (flow && container.children.some((item) => item.kind === "html_block")) {
      container.children = groupToggleItems(
        container.children,
        {
          htmlOf: (item) =>
            item.kind === "html_block"
              ? item.lines.length === 1
                ? (item.lines[0] ?? "")
                : item.lines.join("\n")
              : null,
          createToggle: (open, match, body, close) => ({
            kind: "toggle",
            summary: match.summary,
            children: body,
            startLine: open.startLine,
            endLine: (close ?? open).endLine,
          }),
        },
        Math.max(0, MAX_TOGGLE_DEPTH - toggleDepth),
      );
    }
    for (const child of container.children) {
      if (isContainer(child)) {
        work.push({
          node: child,
          toggleDepth: child.kind === "toggle" ? toggleDepth + 1 : toggleDepth,
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Inline text extractor (CommonMark 6.2 emphasis + GFM + wikiSyntax)
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bull: "\u2022",
  middot: "\u00b7",
  times: "\u00d7",
  divide: "\u00f7",
  plusmn: "\u00b1",
  deg: "\u00b0",
  sect: "\u00a7",
  para: "\u00b6",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  infin: "\u221e",
  check: "\u2713",
  cross: "\u2717",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  shy: "\u00ad",
};

function decodeEntity(s: string, start: number): { value: string; end: number } | null {
  const semi = s.indexOf(";", start + 1);
  if (semi < 0 || semi - start > 32) return null;
  const body = s.slice(start + 1, semi);
  if (body.length === 0) return null;
  if (body.charCodeAt(0) === 35) {
    // Numeric character reference
    let cp: number;
    if (body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88) {
      if (!/^#[xX][0-9a-fA-F]{1,6}$/.test(body)) return null;
      cp = Number.parseInt(body.slice(2), 16);
    } else {
      if (!/^#\d{1,7}$/.test(body)) return null;
      cp = Number.parseInt(body.slice(1), 10);
    }
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return { value: "\ufffd", end: semi + 1 };
    }
    return { value: String.fromCodePoint(cp), end: semi + 1 };
  }
  if (Object.hasOwn(NAMED_ENTITIES, body)) {
    const named = NAMED_ENTITIES[body];
    if (named !== undefined) return { value: named, end: semi + 1 };
  }
  return null;
}

const ASCII_PUNCT_TABLE = new Uint8Array(128);
for (const ch of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") {
  ASCII_PUNCT_TABLE[ch.charCodeAt(0)] = 1;
}

const INLINE_SPECIAL_TABLE = new Uint8Array(128);
for (const code of [10, 33, 36, 37, 38, 42, 60, 61, 64, 91, 92, 93, 95, 96, 126]) {
  INLINE_SPECIAL_TABLE[code] = 1;
}

const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const UNICODE_WS_RE = /\s/;

function classifyFlankChar(s: string, index: number, isBefore: boolean): { ws: boolean; punct: boolean } {
  if (index < 0 || index >= s.length) return { ws: true, punct: false };
  const code = s.charCodeAt(index);
  if (code < 128) {
    return {
      ws: code === 32 || code === 9 || code === 10 || code === 13 || code === 12,
      punct: ASCII_PUNCT_TABLE[code] === 1,
    };
  }
  // Handle UTF-16 surrogate pairs for non-ASCII code points.
  let ch: string;
  if (isBefore && code >= 0xdc00 && code <= 0xdfff && index > 0) {
    ch = s.slice(index - 1, index + 1);
  } else if (!isBefore && code >= 0xd800 && code <= 0xdbff && index + 1 < s.length) {
    ch = s.slice(index, index + 2);
  } else {
    ch = s[index] as string;
  }
  return { ws: UNICODE_WS_RE.test(ch), punct: UNICODE_PUNCT_RE.test(ch) };
}

const INLINE_HTML_OPEN_RE =
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y;
const INLINE_HTML_CLOSE_RE = /<\/[A-Za-z][A-Za-z0-9-]*\s*>/y;
const AUTOLINK_EMAIL_RE =
  /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;

/** Matches a CommonMark URI autolink `<scheme:path>` starting at `pos`. Returns index after `>` or -1. */
function matchAutolinkUri(s: string, pos: number): number {
  const n = s.length;
  let i = pos + 1;
  if (i >= n) return -1;
  const first = s.charCodeAt(i);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return -1;
  i++;
  while (i < n && i - (pos + 1) < 32) {
    const c = s.charCodeAt(i);
    if (
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 46 ||
      c === 45
    ) {
      i++;
    } else {
      break;
    }
  }
  const schemeLen = i - (pos + 1);
  if (schemeLen < 2 || schemeLen > 32 || i >= n || s.charCodeAt(i) !== 58) return -1; // ':'
  i++;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 62) return i + 1; // '>'
    if (c <= 32 || c === 60) return -1; // control, space, or '<'
    i++;
  }
  return -1;
}

function matchInlineHtml(s: string, pos: number): number {
  const c1 = s.charCodeAt(pos + 1);
  if (c1 === 33) {
    // '<!'
    if (s.startsWith("<!--", pos)) {
      if (s.startsWith("<!-->", pos) || s.startsWith("<!--->", pos)) return -1;
      const end = s.indexOf("-->", pos + 4);
      return end >= 0 ? end + 3 : -1;
    }
    if (s.startsWith("<![CDATA[", pos)) {
      const end = s.indexOf("]]>", pos + 9);
      return end >= 0 ? end + 3 : -1;
    }
    const c2 = s.charCodeAt(pos + 2);
    if ((c2 >= 65 && c2 <= 90) || (c2 >= 97 && c2 <= 122)) {
      const end = s.indexOf(">", pos + 2);
      return end >= 0 ? end + 1 : -1;
    }
    return -1;
  }
  if (c1 === 63) {
    // '<?'
    const end = s.indexOf("?>", pos + 2);
    return end >= 0 ? end + 2 : -1;
  }
  if (c1 === 47) {
    // '</'
    INLINE_HTML_CLOSE_RE.lastIndex = pos;
    const close = INLINE_HTML_CLOSE_RE.exec(s);
    return close ? pos + close[0].length : -1;
  }
  if ((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122)) {
    INLINE_HTML_OPEN_RE.lastIndex = pos;
    const open = INLINE_HTML_OPEN_RE.exec(s);
    return open ? pos + open[0].length : -1;
  }
  return -1;
}

/** Matches `remarkWikiSyntax`'s inline atoms (`[[...]]`, `![[...]]`, `\[[...]]`, `%%...%%`, `==...==`, `[!callout]`, `$...$`). */
function matchWikiInlineAtom(s: string, pos: number): { text: string; end: number } | null {
  const c = s.charCodeAt(pos);

  // `\[[...]]` -> wikiRaw verbatim
  if (c === 92 && s.charCodeAt(pos + 1) === 91 && s.charCodeAt(pos + 2) === 91) {
    let i = pos + 3;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 10) return null;
      if (ch === 91 && s.charCodeAt(i - 1) === 91 && i > pos + 3) return null;
      if (ch === 93 && s.charCodeAt(i + 1) === 93) {
        if (i === pos + 3) return null;
        return { text: s.slice(pos, i + 2), end: i + 2 };
      }
      i++;
    }
    return null;
  }

  // `![[...]]` or `[[...]]` -> wikiLink (extract alias after first `|` or inner)
  const isEmbed = c === 33 && s.charCodeAt(pos + 1) === 91 && s.charCodeAt(pos + 2) === 91;
  const isLink = c === 91 && s.charCodeAt(pos + 1) === 91;
  if (isEmbed || isLink) {
    const bodyStart = pos + (isEmbed ? 3 : 2);
    let i = bodyStart;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 10) return null;
      if (ch === 91 && i > bodyStart && s.charCodeAt(i - 1) === 91) return null;
      if (ch === 93 && s.charCodeAt(i + 1) === 93) {
        if (i === bodyStart) return null; // `[[]]` or `![[]]`
        const inner = s.slice(bodyStart, i);
        // Must match `[^\]\n]+?` (no `]` before `]]`, except `[[a[b]]]` where `i` stops at first `]]` — wait: `a[b]` has single `]` before `]]`!).
        // Check `INLINE_RAW` regex: `!?\[\[[^\]\n]+?\]\]` forbids `]` inside `inner` unless `]` is followed by `]]`!
        // Actually in `[[a[b]]]`: `a[b` ends at first `]`, followed by `]]`! So `inner` = `a[b`, then trailing `]` stays outside!
        // Let's match exact `remarkWikiSyntax` behavior: stop at FIRST `]]`, then check `!inner.includes("]")`?
        // Wait: earlier probe showed `[[a[b]]]` -> `a[b]`! Why? Because `a[b` + `]` + `]]`: `inner` was `a[b` (no `]`), closing was `]]` at `b]]`, leaving final `]` as literal text -> `a[b` + `]` = `a[b]`!!
        if (inner.includes("]")) return null;
        const pipe = inner.indexOf("|");
        const label = pipe >= 0 ? inner.slice(pipe + 1) : inner;
        return { text: label, end: i + 2 };
      }
      i++;
    }
    return null;
  }

  // `[!callout][+-]?` -> wikiRaw verbatim
  if (c === 91 && s.charCodeAt(pos + 1) === 33) {
    let i = pos + 2;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 45) i++;
      else break;
    }
    if (i > pos + 2 && s.charCodeAt(i) === 93) {
      let end = i + 1;
      const tail = s.charCodeAt(end);
      if (tail === 43 || tail === 45) end++;
      return { text: s.slice(pos, end), end };
    }
    return null;
  }

  // `%%...%%` (single line) -> wikiRaw verbatim
  if (c === 37 && s.charCodeAt(pos + 1) === 37) {
    const nl = s.indexOf("\n", pos + 2);
    const close = s.indexOf("%%", pos + 2);
    if (close >= 0 && (nl < 0 || close < nl)) {
      return { text: s.slice(pos, close + 2), end: close + 2 };
    }
    return null;
  }

  // `$...$` (`$(?=\S)[^$\n]*?\S$(?!\d)`) -> wikiRaw verbatim
  if (c === 36 && pos + 2 < s.length) {
    const nextCh = s.charCodeAt(pos + 1);
    if (nextCh === 32 || nextCh === 9 || nextCh === 10 || nextCh === 36) return null;
    let i = pos + 1;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch === 10) return null;
      if (ch === 36) {
        const prev = s.charCodeAt(i - 1);
        const after = s.charCodeAt(i + 1);
        if (prev !== 32 && prev !== 9 && !(after >= 48 && after <= 57)) {
          return { text: s.slice(pos, i + 1), end: i + 1 };
        }
        return null;
      }
      i++;
    }
    return null;
  }

  return null;
}

/** Parses an inline link destination + optional title starting right after `](`. Returns index after `)` or -1. */
function matchInlineLinkTail(s: string, start: number): number {
  const n = s.length;
  let pos = start;
  while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9 || s.charCodeAt(pos) === 10)) pos++;
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1; // empty `()`

  // Destination
  if (s.charCodeAt(pos) === 60) {
    pos++;
    while (pos < n) {
      const c = s.charCodeAt(pos);
      if (c === 92 && pos + 1 < n) {
        pos += 2;
        continue;
      }
      if (c === 60 || c === 10) return -1;
      if (c === 62) {
        pos++;
        break;
      }
      pos++;
    }
    if (s.charCodeAt(pos - 1) !== 62) return -1;
  } else {
    let parens = 0;
    while (pos < n) {
      const c = s.charCodeAt(pos);
      if (c <= 32 || c === 127) break;
      if (c === 92 && pos + 1 < n) {
        pos += 2;
        continue;
      }
      if (c === 40) parens++;
      else if (c === 41) {
        if (parens === 0) break;
        parens--;
      }
      pos++;
    }
    if (parens !== 0) return -1;
  }

  const afterDest = pos;
  while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9 || s.charCodeAt(pos) === 10)) pos++;
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;

  // Optional title (must have whitespace between dest and title)
  if (pos > afterDest && pos < n) {
    const q = s.charCodeAt(pos);
    if (q === 34 || q === 39 || q === 40) {
      const closeCh = q === 40 ? 41 : q;
      pos++;
      let closed = false;
      while (pos < n) {
        const c = s.charCodeAt(pos);
        if (c === 92 && pos + 1 < n) {
          pos += 2;
          continue;
        }
        if (q === 40 && c === 40) return -1;
        if (c === closeCh) {
          pos++;
          closed = true;
          break;
        }
        pos++;
      }
      if (!closed) return -1;
      while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9 || s.charCodeAt(pos) === 10))
        pos++;
      if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;
    }
  }
  return -1;
}

/** Matches a reference label `[...]` starting at `pos`. Returns `{ label, end }` or null. */
function matchRefLabel(s: string, pos: number): { label: string; end: number } | null {
  if (s.charCodeAt(pos) !== 91) return null;
  let i = pos + 1;
  let hasNonWs = false;
  let len = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 92 && i + 1 < s.length) {
      hasNonWs = true;
      i += 2;
      len += 2;
      if (len > 999) return null;
      continue;
    }
    if (c === 91) return null;
    if (c === 93) {
      if (!hasNonWs) return null;
      return { label: normalizeRefLabel(s.slice(pos + 1, i)), end: i + 1 };
    }
    if (c !== 32 && c !== 9 && c !== 10) hasNonWs = true;
    i++;
    len++;
    if (len > 999) return null;
  }
  return null;
}

interface DelimToken {
  char: "*" | "_" | "~" | "=";
  origLen: number;
  remLen: number;
  canOpen: boolean;
  canClose: boolean;
  srcStart: number;
  srcEnd: number;
  remAfter?: boolean;
}

type InlineToken = string | DelimToken;
type AtomKind = "atom" | "mention";

interface InlineAtomTracker {
  atoms: number[];
  mentions: number[];
  tagHighlights: number[];
  tagCandidates: number[];
  nonText: Set<number> | null;
}

interface BracketEntry {
  tokenIdx: number;
  srcPos: number;
  isImage: boolean;
  active: boolean;
  delimBottom: number;
}

const INLINE_TEXT_ATOM_RE = /(?:^|\s)#[\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*|\s\^[A-Za-z0-9-]+(?=\s*$)/u;

function lowerBound(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((arr[mid] as number) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hasInOpenRange(arr: number[], lo: number, hi: number): boolean {
  if (arr.length === 0 || (arr[arr.length - 1] as number) <= lo) return false;
  const idx = lowerBound(arr, lo + 1);
  return idx < arr.length && (arr[idx] as number) < hi;
}

function pushSorted(arr: number[], idx: number): void {
  const len = arr.length;
  if (len === 0 || (arr[len - 1] as number) < idx) {
    arr.push(idx);
    return;
  }
  const pos = lowerBound(arr, idx);
  if (arr[pos] !== idx) arr.splice(pos, 0, idx);
}

function truncateFrom(arr: number[], minIdx: number): void {
  while (arr.length > 0 && (arr[arr.length - 1] as number) >= minIdx) {
    arr.pop();
  }
}

function hasInlineTextAtom(
  tokens: InlineToken[],
  openerTokIdx: number,
  closerTokIdx: number,
  nonText: Set<number> | null,
): boolean {
  let seg = "";
  const flush = (): boolean => {
    if (seg.length > 0) {
      if ((seg.includes("#") || seg.includes("^")) && INLINE_TEXT_ATOM_RE.test(seg)) return true;
      seg = "";
    }
    return false;
  };
  for (let k = openerTokIdx + 1; k < closerTokIdx; k++) {
    if (nonText?.has(k)) {
      if (flush()) return true;
      continue;
    }
    const tok = tokens[k];
    if (typeof tok === "string") {
      seg += tok;
      continue;
    }
    if (tok === undefined) continue;
    if (tok.remLen === tok.origLen) {
      seg += tok.char.repeat(tok.remLen);
    } else if (tok.remLen === 0) {
      if (flush()) return true;
    } else if (tok.remAfter) {
      if (flush()) return true;
      seg += tok.char.repeat(tok.remLen);
    } else {
      seg += tok.char.repeat(tok.remLen);
      if (flush()) return true;
    }
  }
  return flush();
}

/**
 * CommonMark section 6.2 emphasis + GFM strikethrough + wiki highlight delimiter resolution in O(N) time
 * using a doubly-linked delimiter list and per-key `openersBottom` tracking.
 */
function processEmphasis(
  tokens: InlineToken[],
  delimIndices: number[],
  bottomDelimIdx: number,
  src: string,
  tracker: InlineAtomTracker,
): void {
  const count = delimIndices.length - bottomDelimIdx;
  if (count <= 0) return;

  // Doubly-linked list over local indices `0..count-1` so consumed/inner delimiters are unlinked in O(1).
  const prev = new Int32Array(count);
  const next = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    prev[i] = i - 1;
    next[i] = i + 1 < count ? i + 1 : -1;
  }

  const unlink = (idx: number) => {
    const p = prev[idx] as number;
    const nx = next[idx] as number;
    if (p >= 0) next[p] = nx;
    if (nx >= 0) prev[nx] = p;
  };

  // Indexed by `(charIdx * 6) + (origLen % 3) * 2 + (canOpen ? 1 : 0)`, initialized to -1.
  const openersBottom = new Int32Array(24).fill(-1);
  let closerIdx = 0;

  while (closerIdx >= 0) {
    const closerTokIdx = delimIndices[bottomDelimIdx + closerIdx] as number;
    const closer = tokens[closerTokIdx];
    if (typeof closer !== "object" || closer.remLen === 0 || !closer.canClose) {
      closerIdx = next[closerIdx] as number;
      continue;
    }

    const charSlot = closer.char === "*" ? 0 : closer.char === "_" ? 1 : closer.char === "~" ? 2 : 3;
    const bottomKey = charSlot * 6 + (closer.origLen % 3) * 2 + (closer.canOpen ? 1 : 0);
    const minOpener = openersBottom[bottomKey] as number;

    let openerIdx = prev[closerIdx] as number;
    let found = false;

    while (openerIdx > minOpener) {
      const opener = tokens[delimIndices[bottomDelimIdx + openerIdx] as number];
      if (typeof opener === "object" && opener.remLen > 0 && opener.canOpen && opener.char === closer.char) {
        if (closer.char === "~") {
          if (opener.origLen <= 2 && closer.origLen <= 2 && opener.origLen === closer.origLen) {
            found = true;
            break;
          }
        } else if (closer.char === "=") {
          if (opener.origLen === 2 && closer.origLen === 2) {
            found = true;
            break;
          }
        } else {
          const oddMatch =
            (opener.canClose || closer.canOpen) &&
            closer.origLen % 3 !== 0 &&
            (opener.origLen + closer.origLen) % 3 === 0;
          if (!oddMatch) {
            found = true;
            break;
          }
        }
      }
      openerIdx = prev[openerIdx] as number;
    }

    if (!found) {
      openersBottom[bottomKey] = prev[closerIdx] as number;
      const nextCloser = next[closerIdx] as number;
      if (!closer.canOpen) {
        unlink(closerIdx);
      }
      closerIdx = nextCloser;
      continue;
    }

    const openerTokIdx = delimIndices[bottomDelimIdx + openerIdx] as number;
    const opener = tokens[openerTokIdx] as DelimToken;
    const useDelims =
      closer.char === "~" || closer.char === "="
        ? opener.remLen
        : opener.remLen >= 2 && closer.remLen >= 2
          ? 2
          : 1;
    const rawStart = opener.srcEnd - useDelims;
    const rawEnd = closer.srcStart + useDelims;
    opener.remLen -= useDelims;
    closer.remLen -= useDelims;
    opener.srcEnd -= useDelims;
    closer.srcStart += useDelims;
    if (closer.remLen > 0) closer.remAfter = true;

    // Mirror Milkdown's opaque `wiki_raw` preservation for highlights wrapping inline atoms
    // and emphasis/strong/delete wrapping a `wiki_mention`.
    const hasMention = hasInOpenRange(tracker.mentions, openerTokIdx, closerTokIdx);
    const hasDirectAtom =
      hasMention ||
      (closer.char === "=" &&
        (hasInOpenRange(tracker.atoms, openerTokIdx, closerTokIdx) ||
          hasInOpenRange(tracker.tagHighlights, openerTokIdx, closerTokIdx)));
    const hasTagAtom =
      closer.char === "=" &&
      !hasDirectAtom &&
      hasInOpenRange(tracker.tagCandidates, openerTokIdx, closerTokIdx) &&
      hasInlineTextAtom(tokens, openerTokIdx, closerTokIdx, tracker.nonText);
    const collapseOpaque = hasMention || (closer.char === "=" && (hasDirectAtom || hasTagAtom));
    if (collapseOpaque) {
      for (let k = openerTokIdx + 1; k < closerTokIdx; k++) tokens[k] = "";
      const rawText = src.slice(rawStart, rawEnd);
      if (opener.remLen === 0 && closer.remLen === 0) {
        tokens[openerTokIdx] = rawText;
        tokens[closerTokIdx] = "";
      } else if (openerTokIdx + 1 < closerTokIdx) {
        tokens[openerTokIdx + 1] = rawText;
      }
      if (hasTagAtom) {
        pushSorted(tracker.tagHighlights, closerTokIdx);
      }
    }

    // Splice out all delimiters strictly between opener and closer in O(1).
    next[openerIdx] = closerIdx;
    prev[closerIdx] = openerIdx;

    if (opener.remLen === 0) {
      unlink(openerIdx);
    }
    if (closer.remLen === 0) {
      const nextCloser = next[closerIdx] as number;
      unlink(closerIdx);
      closerIdx = nextCloser;
    }
  }

  for (let k = bottomDelimIdx; k < delimIndices.length; k++) {
    const idx = delimIndices[k] as number;
    const tok = tokens[idx];
    if (typeof tok === "object") {
      tokens[idx] = tok.remLen > 0 ? tok.char.repeat(tok.remLen) : "";
    }
  }
  delimIndices.length = bottomDelimIdx;
}

/**
 * Extracts normalized-ready plain text from an inline Markdown string, matching Milkdown's
 * CommonMark + GFM + wikiSyntax ProseMirror output.
 */
function extractInlineText(
  s: string,
  refDefs: ReadonlySet<string>,
  footnoteDefs: ReadonlySet<string>,
): string {
  const n = s.length;
  if (n === 0) return "";

  // Fast path: scan for first special inline char; if none, return verbatim with zero allocations.
  let firstSpecial = 0;
  while (firstSpecial < n) {
    const ch = s.charCodeAt(firstSpecial);
    if (ch < 128 && INLINE_SPECIAL_TABLE[ch] === 1) break;
    firstSpecial++;
  }
  if (firstSpecial === n) return s;

  const mayTrackAtoms = s.includes("==");
  const mayTrackNonText = mayTrackAtoms && (s.includes("#") || s.includes("^"));
  const tokens: InlineToken[] = firstSpecial > 0 ? [s.slice(0, firstSpecial)] : [];
  const delimIndices: number[] = [];
  const brackets: BracketEntry[] = [];
  const tracker: InlineAtomTracker = {
    atoms: [],
    mentions: [],
    tagHighlights: [],
    tagCandidates: [],
    nonText: null,
  };
  if (mayTrackNonText && firstSpecial > 0) {
    const lead = tokens[0] as string;
    if (lead.includes("#") || lead.includes("^")) tracker.tagCandidates.push(0);
  }
  const markAtom = (idx: number, kind: AtomKind) => {
    if (mayTrackAtoms) pushSorted(tracker.atoms, idx);
    if (kind === "mention") pushSorted(tracker.mentions, idx);
  };
  const markNonText = (idx: number) => {
    if (!mayTrackNonText) return;
    tracker.nonText ??= new Set();
    tracker.nonText.add(idx);
  };
  const pushPlainText = (text: string) => {
    if (mayTrackNonText && (text.includes("#") || text.includes("^"))) {
      tracker.tagCandidates.push(tokens.length);
    }
    tokens.push(text);
  };
  let pos = firstSpecial;

  while (pos < n) {
    const c = s.charCodeAt(pos);

    // 1. Backtick code span
    if (c === 96) {
      let tickLen = 0;
      while (pos + tickLen < n && s.charCodeAt(pos + tickLen) === 96) tickLen++;
      let scan = pos + tickLen;
      let matchedEnd = -1;
      while (scan < n) {
        if (s.charCodeAt(scan) === 96) {
          let closeLen = 0;
          while (scan + closeLen < n && s.charCodeAt(scan + closeLen) === 96) closeLen++;
          if (closeLen === tickLen) {
            matchedEnd = scan;
            break;
          }
          scan += closeLen;
        } else {
          scan++;
        }
      }
      if (matchedEnd >= 0) {
        let code = s.slice(pos + tickLen, matchedEnd);
        if (code.includes("\n")) code = code.replace(/\n/g, " ");
        if (
          code.length >= 2 &&
          code.charCodeAt(0) === 32 &&
          code.charCodeAt(code.length - 1) === 32 &&
          /[^ ]/.test(code)
        ) {
          code = code.slice(1, -1);
        }
        markNonText(tokens.length);
        tokens.push(code);
        pos = matchedEnd + tickLen;
        continue;
      }
      tokens.push(s.slice(pos, pos + tickLen));
      pos += tickLen;
      continue;
    }

    // 2. Wiki inline atoms (`\[[...]]`, `![[...]]`, `[[...]]`, `[!callout]`, `%%...%%`, `$...$`) and `@(vanr:...)` mentions
    if (c === 64) {
      const mention = matchWikiMentionAt(s, pos);
      if (mention !== null) {
        markAtom(tokens.length, "mention");
        tokens.push(mention.raw);
        pos = mention.end;
        continue;
      }
    }
    if (c === 33 || c === 36 || c === 37 || c === 91 || c === 92) {
      const atom = matchWikiInlineAtom(s, pos);
      if (atom !== null) {
        markAtom(tokens.length, "atom");
        tokens.push(atom.text);
        pos = atom.end;
        continue;
      }
    }

    // 3. Backslash escape or hard line break (`\\\n`)
    if (c === 92) {
      if (pos + 1 < n) {
        const next = s.charCodeAt(pos + 1);
        if (next === 10) {
          markAtom(tokens.length, "atom");
          tokens.push(" ");
          pos += 2;
          continue;
        }
        if (next < 128 && ASCII_PUNCT_TABLE[next] === 1) {
          pushPlainText(s[pos + 1] as string);
          pos += 2;
          continue;
        }
      }
      tokens.push("\\");
      pos++;
      continue;
    }

    // 4. Autolinks & inline HTML (`<...`)
    if (c === 60) {
      const uriEnd = matchAutolinkUri(s, pos);
      if (uriEnd > pos) {
        markNonText(tokens.length);
        tokens.push(s.slice(pos + 1, uriEnd - 1));
        pos = uriEnd;
        continue;
      }
      AUTOLINK_EMAIL_RE.lastIndex = pos;
      const email = AUTOLINK_EMAIL_RE.exec(s);
      if (email?.[1]) {
        markNonText(tokens.length);
        tokens.push(email[1]);
        pos += email[0].length;
        continue;
      }
      const htmlEnd = matchInlineHtml(s, pos);
      if (htmlEnd > pos) {
        markAtom(tokens.length, "atom");
        tokens.push("");
        pos = htmlEnd;
        continue;
      }
      tokens.push("<");
      pos++;
      continue;
    }

    // 5. HTML character references (`&...;`)
    if (c === 38) {
      const ent = decodeEntity(s, pos);
      if (ent !== null) {
        pushPlainText(ent.value);
        pos = ent.end;
        continue;
      }
      tokens.push("&");
      pos++;
      continue;
    }

    // 6. GFM Footnote reference (`[^label]`)
    if (c === 91 && s.charCodeAt(pos + 1) === 94 && footnoteDefs.size > 0) {
      let i = pos + 2;
      let valid = true;
      while (i < n) {
        const ch = s.charCodeAt(i);
        if (ch === 93) break;
        if (ch === 91 || ch === 32 || ch === 9 || ch === 10) {
          valid = false;
          break;
        }
        i++;
      }
      if (valid && i > pos + 2 && i < n && s.charCodeAt(i) === 93) {
        const fnLabel = s.slice(pos + 2, i).toLowerCase();
        if (footnoteDefs.has(fnLabel)) {
          pos = i + 1;
          continue;
        }
      }
    }

    // 7. Image opener `![`
    if (c === 33 && s.charCodeAt(pos + 1) === 91) {
      brackets.push({
        tokenIdx: tokens.length,
        srcPos: pos,
        isImage: true,
        active: true,
        delimBottom: delimIndices.length,
      });
      tokens.push("![");
      pos += 2;
      continue;
    }

    // 8. Link opener `[`
    if (c === 91) {
      brackets.push({
        tokenIdx: tokens.length,
        srcPos: pos,
        isImage: false,
        active: true,
        delimBottom: delimIndices.length,
      });
      tokens.push("[");
      pos++;
      continue;
    }

    // 9. Link / image closer `]`
    if (c === 93) {
      const opener = brackets.pop();
      if (!opener?.active) {
        tokens.push("]");
        pos++;
        continue;
      }

      let matched = false;
      let isRefLink = false;
      let endPos = pos + 1;

      if (s.charCodeAt(pos + 1) === 40) {
        const tailEnd = matchInlineLinkTail(s, pos + 2);
        if (tailEnd >= 0) {
          matched = true;
          endPos = tailEnd;
        }
      }

      if (!matched && refDefs.size > 0) {
        if (s.charCodeAt(pos + 1) === 91) {
          if (s.charCodeAt(pos + 2) === 93) {
            const innerRaw = s.slice(opener.srcPos + (opener.isImage ? 2 : 1), pos);
            if (!innerRaw.includes("[")) {
              const norm = normalizeRefLabel(innerRaw);
              if (norm && refDefs.has(norm)) {
                matched = true;
                isRefLink = true;
                endPos = pos + 3;
              }
            }
          } else {
            const ref = matchRefLabel(s, pos + 1);
            if (ref && refDefs.has(ref.label)) {
              matched = true;
              isRefLink = true;
              endPos = ref.end;
            }
          }
        }
        if (!matched && s.charCodeAt(pos + 1) !== 91) {
          const innerRaw = s.slice(opener.srcPos + (opener.isImage ? 2 : 1), pos);
          const norm = normalizeRefLabel(innerRaw);
          if (norm && refDefs.has(norm)) {
            matched = true;
            isRefLink = true;
            endPos = pos + 1;
          }
        }
      }

      if (!matched) {
        tokens.push("]");
        pos++;
        continue;
      }

      if (isRefLink) {
        truncateFrom(tracker.atoms, opener.tokenIdx);
        truncateFrom(tracker.mentions, opener.tokenIdx);
        truncateFrom(tracker.tagHighlights, opener.tokenIdx);
        truncateFrom(tracker.tagCandidates, opener.tokenIdx);
        if (tracker.nonText !== null) {
          for (let k = opener.tokenIdx; k < tokens.length; k++) tracker.nonText.delete(k);
        }
        tokens.length = opener.tokenIdx;
        delimIndices.length = opener.delimBottom;
        markAtom(tokens.length, "atom");
        tokens.push(s.slice(opener.srcPos, endPos));
      } else {
        const linkHasMention =
          !opener.isImage &&
          tracker.mentions.length > 0 &&
          (tracker.mentions[tracker.mentions.length - 1] as number) > opener.tokenIdx;
        if (linkHasMention) {
          truncateFrom(tracker.atoms, opener.tokenIdx);
          truncateFrom(tracker.mentions, opener.tokenIdx);
          truncateFrom(tracker.tagHighlights, opener.tokenIdx);
          truncateFrom(tracker.tagCandidates, opener.tokenIdx);
          if (tracker.nonText !== null) {
            for (let k = opener.tokenIdx; k < tokens.length; k++) tracker.nonText.delete(k);
          }
          tokens.length = opener.tokenIdx;
          delimIndices.length = opener.delimBottom;
          markAtom(tokens.length, "mention");
          tokens.push(s.slice(opener.srcPos, endPos));
        } else {
          processEmphasis(tokens, delimIndices, opener.delimBottom, s, tracker);
          tokens[opener.tokenIdx] = "";
          if (mayTrackNonText) {
            markNonText(opener.tokenIdx);
            markNonText(tokens.length);
            tokens.push("");
          }
          if (opener.isImage) {
            truncateFrom(tracker.mentions, opener.tokenIdx);
            markAtom(tokens.length - 1, "atom");
          }
        }
      }

      if (!opener.isImage) {
        for (let k = brackets.length - 1; k >= 0; k--) {
          const b = brackets[k];
          if (b && !b.isImage) b.active = false;
        }
      }

      pos = endPos;
      continue;
    }

    // 10. Emphasis (`*`, `_`), GFM strikethrough (`~`), and wiki highlight (`==`) delimiter runs
    if (c === 42 || c === 95 || c === 126 || c === 61) {
      const ch = c === 42 ? "*" : c === 95 ? "_" : c === 126 ? "~" : "=";
      let runLen = 0;
      while (pos + runLen < n && s.charCodeAt(pos + runLen) === c) runLen++;

      const before = classifyFlankChar(s, pos - 1, true);
      const after = classifyFlankChar(s, pos + runLen, false);
      const prevCode = pos > 0 ? s.charCodeAt(pos - 1) : -1;
      const nextCode = pos + runLen < n ? s.charCodeAt(pos + runLen) : -1;

      const leftFlanking = !after.ws && (!after.punct || before.ws || before.punct);
      const rightFlanking = !before.ws && (!before.punct || after.ws || after.punct);
      // Micromark loosens `*`/`_` open/close adjacent to other attention markers (`~`, `=`).
      const attnOpen = leftFlanking || nextCode === 126 || nextCode === 61;
      const attnClose = rightFlanking || prevCode === 126 || prevCode === 61;

      let canOpen: boolean;
      let canClose: boolean;
      if (ch === "_") {
        canOpen = attnOpen && (!attnClose || before.punct);
        canClose = attnClose && (!attnOpen || after.punct);
      } else if (ch === "~") {
        canOpen = runLen <= 2 && leftFlanking;
        canClose = runLen <= 2 && rightFlanking;
      } else if (ch === "=") {
        canOpen = runLen === 2 && !after.ws;
        canClose = runLen === 2 && !before.ws;
      } else {
        canOpen = attnOpen;
        canClose = attnClose;
      }

      if (canOpen || canClose) {
        delimIndices.push(tokens.length);
        tokens.push({
          char: ch,
          origLen: runLen,
          remLen: runLen,
          canOpen,
          canClose,
          srcStart: pos,
          srcEnd: pos + runLen,
        });
      } else {
        tokens.push(s.slice(pos, pos + runLen));
      }
      pos += runLen;
      continue;
    }

    // 11. Hard/soft line break (`\n`)
    if (c === 10) {
      tokens.push(" ");
      pos++;
      continue;
    }

    // 12. Plain text run
    const textStart = pos;
    pos++;
    while (pos < n) {
      const ch = s.charCodeAt(pos);
      if (ch < 128 && INLINE_SPECIAL_TABLE[ch] === 1) break;
      pos++;
    }
    pushPlainText(s.slice(textStart, pos));
  }

  processEmphasis(tokens, delimIndices, 0, s, tracker);

  if (tokens.length === 1) return tokens[0] as string;
  return (tokens as string[]).join("");
}

const LONE_BR_RE = /^<br\s*\/?>$/i;
const TASK_PREFIX_RE = /^\[[ xX]\](?:[ \t]+|(?=\n))/;

function extractBlockText(
  root: BlockNode,
  refDefs: ReadonlySet<string>,
  footnoteDefs: ReadonlySet<string>,
  rootInFlow: boolean,
): string {
  if (root.kind === "definition") return root.raw;
  if (root.kind === "thematic_break") return "";
  const parts: string[] = [];
  const work: { node: BlockNode; inFlow: boolean; isFirstInListItem: boolean }[] = [
    { node: root, inFlow: rootInFlow, isFirstInListItem: false },
  ];

  while (work.length > 0) {
    const frame = work.pop();
    if (!frame) break;
    const { node, inFlow, isFirstInListItem } = frame;

    switch (node.kind) {
      case "thematic_break":
        break;
      case "fenced_code":
      case "indented_code": {
        const text = node.lines.join("\n");
        if (text) parts.push(text);
        break;
      }
      case "heading": {
        const text = extractInlineText(node.text, refDefs, footnoteDefs);
        if (text) parts.push(text);
        break;
      }
      case "definition":
        if (node.raw) parts.push(node.raw);
        break;
      case "html_block": {
        const raw = node.lines.length === 1 ? (node.lines[0] ?? "") : node.lines.join("\n");
        if (inFlow && LONE_BR_RE.test(raw.trim()) && raw) {
          parts.push(raw);
        }
        break;
      }
      case "paragraph": {
        const lines = node.lines;
        let text: string;
        if (lines.length === 1) {
          const line = lines[0] ?? "";
          if ((line.startsWith("$$") || line.startsWith("%%")) && isBlockRaw(line)) {
            text = line.trimEnd();
          } else {
            let trimmed = trimAsciiWs(line);
            if (isFirstInListItem && trimmed.charCodeAt(0) === 91 && TASK_PREFIX_RE.test(trimmed)) {
              trimmed = trimmed.replace(TASK_PREFIX_RE, "");
            }
            text = extractInlineText(trimmed, refDefs, footnoteDefs);
          }
        } else {
          const logical = lines.join("\n");
          if (isBlockRaw(logical)) {
            text = logical.trimEnd();
          } else {
            let trimmed = lines.map(trimAsciiWs).join("\n");
            if (isFirstInListItem && trimmed.charCodeAt(0) === 91 && TASK_PREFIX_RE.test(trimmed)) {
              trimmed = trimmed.replace(TASK_PREFIX_RE, "");
            }
            text = extractInlineText(trimmed, refDefs, footnoteDefs);
          }
        }
        if (text) parts.push(text);
        break;
      }
      case "table": {
        for (const row of node.rows) {
          for (const cell of row) {
            const unescaped = cell.includes("\\|") ? cell.replace(/\\\|/g, "|") : cell;
            const cellText = extractInlineText(unescaped, refDefs, footnoteDefs);
            if (cellText) parts.push(cellText);
          }
        }
        break;
      }
      case "list_item": {
        const children = node.children;
        for (let i = children.length - 1; i >= 0; i--) {
          work.push({
            node: children[i] as BlockNode,
            inFlow: true,
            isFirstInListItem: i === 0,
          });
        }
        break;
      }
      case "toggle": {
        if (node.summary) parts.push(node.summary);
        const children = node.children;
        for (let i = children.length - 1; i >= 0; i--) {
          work.push({
            node: children[i] as BlockNode,
            inFlow: true,
            isFirstInListItem: false,
          });
        }
        break;
      }
      case "blockquote":
      case "list":
      case "footnote_definition":
      case "doc": {
        const childInFlow = node.kind === "blockquote" || node.kind === "doc";
        const children = node.children;
        for (let i = children.length - 1; i >= 0; i--) {
          work.push({
            node: children[i] as BlockNode,
            inFlow: childInFlow,
            isFirstInListItem: false,
          });
        }
        break;
      }
    }
  }

  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] as string;
  return parts.join(" ");
}

function blockNodeType(node: BlockNode): WikiProvenanceBlockType {
  switch (node.kind) {
    case "heading":
      return "heading";
    case "fenced_code":
    case "indented_code":
      return "code";
    case "blockquote":
      return "blockquote";
    case "list":
      return "list";
    case "table":
      return "table";
    case "thematic_break":
      return "thematic_break";
    case "toggle":
      return "toggle";
    default:
      return "paragraph";
  }
}

/**
 * Splits normalized markdown into top-level block ranges (1-based inclusive) using a pure-JS,
 * synchronous, browser-safe CommonMark + GFM + wikiSyntax parser so block boundaries, types,
 * and text hashes stay 1-to-1 aligned with the rendered Milkdown editor document.
 */
export function splitMarkdownBlocks(markdown: string): BlockRange[] {
  const norm = normalizeEol(markdown);
  if (isBlank(norm)) return [];
  const rawLines = norm.endsWith("\n") ? norm.slice(0, -1).split("\n") : norm.split("\n");
  const lineCount = rawLines.length;
  if (lineCount === 0) return [];

  const { doc, refDefs, footnoteDefs } = parseDocumentBlocks(rawLines);
  const blocks: BlockRange[] = [];

  for (const child of doc.children) {
    const startLine = Math.max(1, Math.min(child.startLine, lineCount));
    const endLine = Math.max(startLine, Math.min(child.endLine, lineCount));
    const blockType = blockNodeType(child);
    const plainText =
      blockType === "thematic_break" ? "" : extractBlockText(child, refDefs, footnoteDefs, true);
    blocks.push({
      blockIndex: blocks.length,
      blockType,
      startLine,
      endLine,
      textHash: provenanceBlockHash(plainText),
    });
  }

  return blocks;
}

interface RemovedBlockRun {
  key: string;
  stamps: LineStamp[];
  lines: string[];
  used: boolean;
}

/** Splits lines (with matching stamps) into contiguous non-blank runs for move detection. */
function collectNonBlankRuns(lines: readonly string[], stamps: readonly LineStamp[]): RemovedBlockRun[] {
  const runs: RemovedBlockRun[] = [];
  let i = 0;
  while (i < lines.length) {
    if (isBlank(stripEol(lines[i] ?? ""))) {
      i++;
      continue;
    }
    const runLines: string[] = [];
    const runStamps: LineStamp[] = [];
    while (i < lines.length && !isBlank(stripEol(lines[i] ?? ""))) {
      const text = stripEol(lines[i] ?? "");
      runLines.push(text);
      const s = stamps[i];
      if (s) runStamps.push(s);
      i++;
    }
    if (runLines.length > 0 && runLines.length === runStamps.length) {
      runs.push({
        key: runLines.join("\n"),
        stamps: runStamps,
        lines: runLines,
        used: false,
      });
    }
  }
  return runs;
}

/**
 * Advances line stamps across an edit while preserving original authorship for unchanged
 * blocks or lines that moved to another position in the document.
 */
function advanceLineStamps(
  prevBody: string,
  prevStamps: readonly LineStamp[],
  nextBody: string,
  stamp: LineStamp,
): LineStamp[] {
  if (nextBody === "") return [];
  if (prevBody === "" || prevStamps.length === 0) {
    return toDiffLines(nextBody).map(() => stamp);
  }
  if (prevBody === nextBody) return [...prevStamps];

  const changes = diffLines(prevBody, nextBody);

  // Pass 1: collect all removed non-blank runs & individual lines with their original stamps,
  // and build initial output slots with placeholders for added lines.
  const out: (LineStamp | null)[] = [];
  const addedSegments: { startOut: number; lines: string[] }[] = [];
  const removedRuns: RemovedBlockRun[] = [];
  const removedLinePool = new Map<string, LineStamp[]>();

  let cursor = 0;
  for (const change of changes) {
    const segLines = toDiffLines(change.value);
    const count = segLines.length;
    if (change.removed) {
      const segStamps: LineStamp[] = [];
      for (let n = 0; n < count; n++) {
        segStamps.push(prevStamps[cursor] ?? stamp);
        cursor++;
      }
      for (const run of collectNonBlankRuns(segLines, segStamps)) {
        removedRuns.push(run);
      }
      for (let n = 0; n < count; n++) {
        const text = stripEol(segLines[n] ?? "");
        if (isBlank(text)) continue;
        const orig = segStamps[n];
        if (!orig) continue;
        const queue = removedLinePool.get(text);
        if (queue) queue.push(orig);
        else removedLinePool.set(text, [orig]);
      }
    } else if (change.added) {
      addedSegments.push({ startOut: out.length, lines: segLines });
      for (let n = 0; n < count; n++) out.push(null);
    } else {
      for (let n = 0; n < count; n++) {
        out.push(prevStamps[cursor] ?? stamp);
        cursor++;
      }
    }
  }

  // Pass 2: match moved unchanged multi-line or single-line blocks first, then remaining moved non-blank lines.
  const consumeLineFromPool = (text: string, expected: LineStamp) => {
    const queue = removedLinePool.get(text);
    if (!queue || queue.length === 0) return;
    const idx = queue.indexOf(expected);
    if (idx >= 0) queue.splice(idx, 1);
    else queue.shift();
  };

  for (const seg of addedSegments) {
    let i = 0;
    while (i < seg.lines.length) {
      const lineText = stripEol(seg.lines[i] ?? "");
      if (isBlank(lineText)) {
        out[seg.startOut + i] = stamp;
        i++;
        continue;
      }
      const runStart = i;
      const runLines: string[] = [];
      while (i < seg.lines.length && !isBlank(stripEol(seg.lines[i] ?? ""))) {
        runLines.push(stripEol(seg.lines[i] ?? ""));
        i++;
      }
      const runKey = runLines.join("\n");
      const matchedRun = removedRuns.find((r) => !r.used && r.key === runKey);
      if (matchedRun) {
        matchedRun.used = true;
        for (let k = 0; k < runLines.length; k++) {
          const orig = matchedRun.stamps[k] ?? stamp;
          out[seg.startOut + runStart + k] = orig;
          consumeLineFromPool(runLines[k] ?? "", orig);
        }
      } else {
        // Fallback: line-by-line move matching within the run for moved unchanged lines.
        for (let k = 0; k < runLines.length; k++) {
          const text = runLines[k] ?? "";
          const queue = removedLinePool.get(text);
          const moved = queue && queue.length > 0 ? queue.shift() : undefined;
          out[seg.startOut + runStart + k] = moved ?? stamp;
        }
      }
    }
  }

  return out.map((s) => s ?? stamp);
}

function isMoreRecent(candidate: LineStamp, current: LineStamp): boolean {
  if (candidate.source !== current.source) return candidate.source === "live";
  const cv = candidate.version ?? -1;
  const curV = current.version ?? -1;
  if (cv !== curV) return cv > curV;
  return candidate.updatedAt > current.updatedAt;
}

function cloneAuthor(author: ProvenanceAuthor): ProvenanceAuthor {
  return author.actingFor !== undefined
    ? { type: author.type, id: author.id, actingFor: author.actingFor }
    : { type: author.type, id: author.id };
}

/**
 * Derives per-line and per-block authorship provenance from committed page revisions
 * (including any multi-author sub-steps from published collaborative drafts) plus optional live steps.
 */
export function deriveWikiProvenance(
  revisions: readonly RevisionSnapshot[],
  liveSteps: readonly LiveProvenanceStep[] = [],
): WikiPageProvenance {
  const ordered = [...revisions].sort((a, b) => a.version - b.version);
  let body = "";
  let stamps: LineStamp[] = [];
  let latestVersion = 0;

  for (const rev of ordered) {
    if (rev.subSteps && rev.subSteps.length > 0) {
      for (const sub of rev.subSteps) {
        const subBody = normalizeEol(sub.body);
        if (subBody === body) continue;
        const subStamp: LineStamp = {
          author: cloneAuthor(sub.author),
          updatedAt: sub.at || rev.createdAt,
          version: rev.version,
          source: "revision",
        };
        stamps = advanceLineStamps(body, stamps, subBody, subStamp);
        body = subBody;
      }
    }
    const nextBody = normalizeEol(rev.body);
    if (nextBody !== body || stamps.length === 0) {
      const stamp: LineStamp = {
        author: cloneAuthor(rev.author),
        updatedAt: rev.createdAt,
        version: rev.version,
        source: "revision",
      };
      stamps = advanceLineStamps(body, stamps, nextBody, stamp);
      body = nextBody;
    }
    latestVersion = rev.version;
  }

  for (const step of liveSteps) {
    const nextBody = normalizeEol(step.body);
    if (nextBody === body) continue;
    const stamp: LineStamp = {
      author: cloneAuthor(step.author),
      updatedAt: step.at,
      version: null,
      source: "live",
    };
    stamps = advanceLineStamps(body, stamps, nextBody, stamp);
    body = nextBody;
  }

  const lines: WikiProvenanceLine[] = stamps.map((s, idx) => ({
    line: idx + 1,
    authorKind: s.author.type,
    author: cloneAuthor(s.author),
    updatedAt: s.updatedAt,
    version: s.version,
    source: s.source,
  }));

  const blocks: WikiProvenanceBlock[] = splitMarkdownBlocks(body).flatMap((range) => {
    let best: LineStamp | undefined;
    for (let ln = range.startLine; ln <= range.endLine; ln++) {
      const s = stamps[ln - 1];
      if (!s) continue;
      if (!best || isMoreRecent(s, best)) best = s;
    }
    if (!best) return [];
    return [
      {
        blockIndex: range.blockIndex,
        blockType: range.blockType,
        startLine: range.startLine,
        endLine: range.endLine,
        textHash: range.textHash,
        authorKind: best.author.type,
        author: cloneAuthor(best.author),
        updatedAt: best.updatedAt,
        version: best.version,
        source: best.source,
      },
    ];
  });

  return {
    version: latestVersion,
    hasLiveEdits: stamps.some((s) => s.source === "live"),
    blocks,
    lines,
  };
}
