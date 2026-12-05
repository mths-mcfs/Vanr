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

const normalizeEol = (text: string) => text.replace(/\r\n?/g, "\n");
const toDiffLines = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));
const stripEol = (line: string) => (line.endsWith("\n") ? line.slice(0, -1) : line);

const isBlank = (line: string) => line.trim() === "";
const fenceMatch = (line: string) => /^ {0,3}(`{3,}|~{3,})/.exec(line);
const isAtxHeading = (line: string) => /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line);
const isSetextUnderline = (line: string) => /^ {0,3}(?:=+|-+)[ \t]*$/.test(line);
const isThematicBreak = (line: string) => /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line);
const isBlockquote = (line: string) => /^ {0,3}>/.test(line);
const isIndentedCode = (line: string) => /^(?: {4}|\t)/.test(line);
const listMarkerMatch = (line: string) => /^ {0,3}([-+*]|\d{1,9}([.)]))(?:[ \t]+|$)/.exec(line);
const listKeyOf = (line: string): string | null => {
  const m = listMarkerMatch(line);
  if (!m) return null;
  // CommonMark separates lists by bullet character (`-`, `*`, `+`) and ordered delimiter (`.` vs `)`).
  return m[2] ? `ol:${m[2]}` : `ul:${m[1]}`;
};
const isListStart = (line: string) => listMarkerMatch(line) !== null;
const isTableRow = (line: string) => line.includes("|") && !isBlank(line);
const isTableDelimiter = (line: string) =>
  /^ {0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/.test(line);
const interruptsParagraph = (lines: readonly string[], idx: number): boolean => {
  const cur = lines[idx] ?? "";
  if (isBlank(cur)) return true;
  if (fenceMatch(cur) || isAtxHeading(cur) || isThematicBreak(cur) || isBlockquote(cur)) return true;
  if (isTableRow(cur) && idx + 1 < lines.length && isTableDelimiter(lines[idx + 1] ?? "")) return true;
  // CommonMark: a bullet list or ordered list starting with `1.`/`1)` interrupts a paragraph (non-empty item).
  const lm = /^ {0,3}(?:[-+*]|1[.)])[ \t]+\S/.test(cur);
  return lm;
};

/** Normalizes plain text so Markdown blocks and ProseMirror top-level nodes produce matching fingerprints. */
export function normalizeProvenanceText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Pure, browser-safe 64-bit FNV-1a fingerprint (16 hex chars) for aligning blocks across Markdown and ProseMirror. */
export function provenanceBlockHash(text: string): string {
  const norm = normalizeProvenanceText(text);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]+)\]\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1");
}

function markdownBlockPlainText(blockType: WikiProvenanceBlockType, lines: readonly string[]): string {
  switch (blockType) {
    case "thematic_break":
      return "";
    case "heading": {
      if (lines.length >= 2 && isSetextUnderline(lines[lines.length - 1] ?? "")) {
        return stripInlineMarkdown(lines.slice(0, -1).join(" "));
      }
      const first = (lines[0] ?? "").replace(/^ {0,3}#{1,6}[ \t]*/, "").replace(/[ \t]+#+[ \t]*$/, "");
      return stripInlineMarkdown(first);
    }
    case "code": {
      const first = lines[0] ?? "";
      if (fenceMatch(first)) {
        const inner = lines.slice(1);
        if (inner.length > 0 && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(inner[inner.length - 1] ?? "")) {
          inner.pop();
        }
        return inner.join("\n");
      }
      // Indented code block: strip up to 4 leading spaces or 1 leading tab.
      return lines.map((l) => l.replace(/^(?: {1,4}|\t)/, "")).join("\n");
    }
    case "blockquote":
      return stripInlineMarkdown(
        lines
          .map((l) =>
            l
              .replace(/^(?: {0,3}> ?)+/, "")
              .replace(/^ {0,3}#{1,6}[ \t]*/, "")
              .replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, ""),
          )
          .filter((l) => !isBlank(l))
          .join(" "),
      );
    case "list":
      return stripInlineMarkdown(
        lines
          .map((l) => l.replace(/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, ""))
          .filter((l) => !isBlank(l))
          .join(" "),
      );
    case "table": {
      const dataRows = lines.filter((_, idx) => idx !== 1);
      return stripInlineMarkdown(dataRows.map((row) => row.replace(/\|/g, " ")).join(" "));
    }
    case "paragraph":
      return stripInlineMarkdown(lines.join(" "));
  }
}

/**
 * Splits normalized markdown into top-level block ranges (1-based inclusive) aligned with
 * CommonMark / GFM top-level blocks rendered by Milkdown, including setext headings,
 * blockquote lazy continuations, CommonMark list delimiter separation, and indented code blocks.
 */
export function splitMarkdownBlocks(markdown: string): BlockRange[] {
  const norm = normalizeEol(markdown);
  if (norm === "") return [];
  const raw = toDiffLines(norm).map(stripEol);
  const blocks: BlockRange[] = [];

  const pushBlock = (blockType: WikiProvenanceBlockType, startIdx: number, endIdxExclusive: number) => {
    const slice = raw.slice(startIdx, endIdxExclusive);
    blocks.push({
      blockIndex: blocks.length,
      blockType,
      startLine: startIdx + 1,
      endLine: endIdxExclusive,
      textHash: provenanceBlockHash(markdownBlockPlainText(blockType, slice)),
    });
  };

  let i = 0;
  while (i < raw.length) {
    const line = raw[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }
    const start = i;
    if (isIndentedCode(line)) {
      i++;
      while (i < raw.length) {
        const cur = raw[i] ?? "";
        if (isIndentedCode(cur)) {
          i++;
          continue;
        }
        if (isBlank(cur)) {
          let look = i + 1;
          while (look < raw.length && isBlank(raw[look] ?? "")) look++;
          if (look < raw.length && isIndentedCode(raw[look] ?? "")) {
            i = look;
            continue;
          }
          break;
        }
        break;
      }
      let end = i;
      while (end > start + 1 && isBlank(raw[end - 1] ?? "")) end--;
      pushBlock("code", start, end);
      continue;
    }
    const fence = fenceMatch(line);
    if (fence?.[1]) {
      const marker = fence[1];
      const ch = marker[0] ?? "`";
      const minLen = marker.length;
      const closeRe = new RegExp(`^ {0,3}${ch}{${minLen},}[ \\t]*$`);
      i++;
      while (i < raw.length && !closeRe.test(raw[i] ?? "")) i++;
      if (i < raw.length) i++;
      pushBlock("code", start, i);
      continue;
    }
    if (isAtxHeading(line)) {
      i++;
      pushBlock("heading", start, i);
      continue;
    }
    if (isThematicBreak(line)) {
      i++;
      pushBlock("thematic_break", start, i);
      continue;
    }
    if (isBlockquote(line)) {
      // CommonMark §5.1: consecutive `>` lines belong to the same blockquote, and a non-blank
      // non-`>` line continues the blockquote lazily when the quote ended on an open paragraph
      // line and the next line does not start a paragraph-interrupting block.
      const stripQuoteOnce = (l: string) => l.replace(/^ {0,3}> ?/, "");
      let innerFenceClose: RegExp | null = null;
      let canLazyContinue = false;
      const updateQuoteState = (innerLine: string) => {
        const stripped = innerLine.replace(/^(?: {0,3}> ?)+/, "");
        if (innerFenceClose) {
          if (innerFenceClose.test(stripped)) innerFenceClose = null;
          canLazyContinue = false;
          return;
        }
        const f = fenceMatch(stripped);
        if (f?.[1]) {
          innerFenceClose = new RegExp(`^ {0,3}${f[1][0]}{${f[1].length},}[ \\t]*$`);
          canLazyContinue = false;
          return;
        }
        canLazyContinue = !isBlank(stripped) && !isAtxHeading(stripped) && !isThematicBreak(stripped);
      };
      updateQuoteState(stripQuoteOnce(line));
      i++;
      while (i < raw.length) {
        const cur = raw[i] ?? "";
        if (isBlank(cur)) break;
        if (isBlockquote(cur)) {
          updateQuoteState(stripQuoteOnce(cur));
          i++;
          continue;
        }
        if (canLazyContinue && !interruptsParagraph(raw, i)) {
          i++;
          continue;
        }
        break;
      }
      pushBlock("blockquote", start, i);
      continue;
    }
    if (isTableRow(line) && i + 1 < raw.length && isTableDelimiter(raw[i + 1] ?? "")) {
      i += 2;
      while (i < raw.length && isTableRow(raw[i] ?? "")) i++;
      pushBlock("table", start, i);
      continue;
    }
    const startListKey = listKeyOf(line);
    if (startListKey !== null) {
      i++;
      while (i < raw.length) {
        const cur = raw[i] ?? "";
        if (isBlank(cur)) {
          let look = i + 1;
          while (look < raw.length && isBlank(raw[look] ?? "")) look++;
          const next = raw[look];
          if (next !== undefined && (listKeyOf(next) === startListKey || /^(?: {2,}|\t)/.test(next))) {
            i = look;
            continue;
          }
          break;
        }
        const curListKey = listKeyOf(cur);
        if (curListKey !== null) {
          if (curListKey === startListKey || /^(?: {2,}|\t)/.test(cur)) {
            i++;
            continue;
          }
          break;
        }
        if (/^(?: {2,}|\t)/.test(cur) || !interruptsParagraph(raw, i)) {
          i++;
          continue;
        }
        break;
      }
      let end = i;
      while (end > start + 1 && isBlank(raw[end - 1] ?? "")) end--;
      pushBlock("list", start, end);
      continue;
    }

    // Paragraph (or CommonMark setext heading when immediately followed by `===` or `---` underline).
    let isSetext = false;
    i++;
    while (i < raw.length) {
      const cur = raw[i] ?? "";
      if (isSetextUnderline(cur)) {
        i++;
        isSetext = true;
        break;
      }
      if (interruptsParagraph(raw, i)) {
        break;
      }
      i++;
    }
    pushBlock(isSetext ? "heading" : "paragraph", start, i);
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
