// Per-line and per-block authorship provenance for wiki pages, derived from revision history
// (page_revisions) and optional live Hocuspocus session steps.
import type { ActorRef, WikiPageProvenance, WikiProvenanceBlock, WikiProvenanceLine } from "@vanr/contract";
import { diffLines } from "diff";

export type ProvenanceAuthor = ActorRef & { actingFor?: string };

export interface RevisionSnapshot {
  version: number;
  body: string;
  author: ProvenanceAuthor;
  createdAt: string;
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

interface BlockRange {
  blockIndex: number;
  startLine: number;
  endLine: number;
}

const normalizeEol = (text: string) => text.replace(/\r\n?/g, "\n");
const toDiffLines = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));
const stripEol = (line: string) => (line.endsWith("\n") ? line.slice(0, -1) : line);

const isBlank = (line: string) => line.trim() === "";
const fenceMatch = (line: string) => /^ {0,3}(`{3,}|~{3,})/.exec(line);
const isAtxHeading = (line: string) => /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line);
const isThematicBreak = (line: string) => /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/.test(line);
const isBlockquote = (line: string) => /^ {0,3}>/.test(line);
const isListStart = (line: string) => /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(line);
const isTableRow = (line: string) => line.includes("|") && !isBlank(line);
const isTableDelimiter = (line: string) =>
  /^ {0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/.test(line);

/**
 * Splits normalized markdown into top-level block line ranges (1-based inclusive) aligned with
 * CommonMark / GFM top-level blocks rendered by Milkdown.
 */
export function splitMarkdownBlocks(markdown: string): BlockRange[] {
  const norm = normalizeEol(markdown);
  if (norm === "") return [];
  const raw = toDiffLines(norm).map(stripEol);
  const blocks: BlockRange[] = [];
  let i = 0;
  while (i < raw.length) {
    const line = raw[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }
    const start = i;
    const fence = fenceMatch(line);
    if (fence?.[1]) {
      const marker = fence[1];
      const ch = marker[0] ?? "`";
      const minLen = marker.length;
      const closeRe = new RegExp(`^ {0,3}${ch}{${minLen},}[ \\t]*$`);
      i++;
      while (i < raw.length && !closeRe.test(raw[i] ?? "")) i++;
      if (i < raw.length) i++;
      blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: i });
      continue;
    }
    if (isAtxHeading(line) || isThematicBreak(line)) {
      i++;
      blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: i });
      continue;
    }
    if (isBlockquote(line)) {
      i++;
      while (i < raw.length && !isBlank(raw[i] ?? "") && isBlockquote(raw[i] ?? "")) i++;
      blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: i });
      continue;
    }
    if (isTableRow(line) && i + 1 < raw.length && isTableDelimiter(raw[i + 1] ?? "")) {
      i += 2;
      while (i < raw.length && isTableRow(raw[i] ?? "")) i++;
      blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: i });
      continue;
    }
    if (isListStart(line)) {
      i++;
      while (i < raw.length) {
        const cur = raw[i] ?? "";
        if (isBlank(cur)) {
          // Loose list: continue if next non-blank line is another list item or indented continuation.
          let look = i + 1;
          while (look < raw.length && isBlank(raw[look] ?? "")) look++;
          const next = raw[look];
          if (next !== undefined && (isListStart(next) || /^(?: {2,}|\t)/.test(next))) {
            i = look;
            continue;
          }
          break;
        }
        if (
          isListStart(cur) ||
          /^(?: {2,}|\t)/.test(cur) ||
          (!isAtxHeading(cur) && !fenceMatch(cur) && !isThematicBreak(cur) && !isBlockquote(cur))
        ) {
          i++;
          continue;
        }
        break;
      }
      let end = i;
      while (end > start + 1 && isBlank(raw[end - 1] ?? "")) end--;
      blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: end });
      continue;
    }
    // Paragraph: runs until a blank line or another block opener.
    i++;
    while (i < raw.length) {
      const cur = raw[i] ?? "";
      if (
        isBlank(cur) ||
        fenceMatch(cur) ||
        isAtxHeading(cur) ||
        isThematicBreak(cur) ||
        isBlockquote(cur) ||
        isListStart(cur)
      ) {
        break;
      }
      i++;
    }
    blocks.push({ blockIndex: blocks.length, startLine: start + 1, endLine: i });
  }
  return blocks;
}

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
  const out: LineStamp[] = [];
  let cursor = 0;
  for (const change of diffLines(prevBody, nextBody)) {
    const count = toDiffLines(change.value).length;
    if (change.removed) {
      cursor += count;
    } else if (change.added) {
      for (let n = 0; n < count; n++) out.push(stamp);
    } else {
      for (let n = 0; n < count; n++) {
        out.push(prevStamps[cursor] ?? stamp);
        cursor++;
      }
    }
  }
  return out;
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
 * plus optional live Hocuspocus update steps.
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
    const nextBody = normalizeEol(rev.body);
    const stamp: LineStamp = {
      author: cloneAuthor(rev.author),
      updatedAt: rev.createdAt,
      version: rev.version,
      source: "revision",
    };
    stamps = advanceLineStamps(body, stamps, nextBody, stamp);
    body = nextBody;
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
        startLine: range.startLine,
        endLine: range.endLine,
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
