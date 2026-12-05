// Per-line and per-block authorship provenance for wiki pages, derived from revision history
// (page_revisions) and optional live Hocuspocus session steps.
import {
  Editor,
  config as milkdownConfig,
  init as milkdownInit,
  parser as milkdownParser,
  schema as milkdownSchema,
  remarkCtx,
  schemaCtx,
} from "@milkdown/kit/core";
import { Clock, Container, Ctx } from "@milkdown/kit/ctx";
import * as commonmarkPreset from "@milkdown/kit/preset/commonmark";
import * as gfmPreset from "@milkdown/kit/preset/gfm";
import { ParserState } from "@milkdown/kit/transformer";
import type {
  ActorRef,
  WikiPageProvenance,
  WikiProvenanceBlock,
  WikiProvenanceBlockType,
  WikiProvenanceLine,
} from "@vanr/contract";
import { diffLines } from "diff";
import { configureWikiMarkdown, wikiMarkdownPlugins } from "./milkdown";
import {
  extractProseBlockText,
  normalizeProvenanceText,
  proseNodeBlockType,
  provenanceBlockHash,
} from "./provenance-hash";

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

interface MdastPosition {
  start?: { line?: number };
  end?: { line?: number };
}

interface MdastNode {
  type: string;
  value?: string;
  alt?: string | null;
  children?: MdastNode[];
  position?: MdastPosition;
}

const normalizeEol = (text: string) => text.replace(/\r\n?/g, "\n");
const toDiffLines = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));
const stripEol = (line: string) => (line.endsWith("\n") ? line.slice(0, -1) : line);
const isBlank = (line: string) => line.trim() === "";

// Boot Milkdown's exact headless CommonMark + GFM + wikiSyntax remark/ProseMirror parser once
// (no DOM needed). Sharing the same parser & schema as the wiki editor guarantees 1:1 block
// boundaries, types, and text hashes on every CommonMark/GFM construct.
async function createHeadlessWikiParser() {
  const presets = new Set([...commonmarkPreset.commonmark, ...gfmPreset.gfm]);
  const parsing = new Set([
    ...commonmarkPreset.schema,
    ...gfmPreset.schema,
    ...commonmarkPreset.remarkInlineLinkPlugin,
    ...commonmarkPreset.remarkPreserveEmptyLinePlugin,
    ...commonmarkPreset.remarkHtmlTransformer,
    ...commonmarkPreset.remarkLineBreak,
    ...commonmarkPreset.remarkMarker,
    ...commonmarkPreset.remarkAddOrderInListPlugin,
    ...gfmPreset.remarkGFMPlugin,
  ]);
  const ctx = new Ctx(new Container(), new Clock());
  const plugins = [
    milkdownSchema,
    milkdownParser,
    milkdownInit(Editor.make()),
    milkdownConfig(configureWikiMarkdown),
    ...wikiMarkdownPlugins.filter((p) => !presets.has(p) || parsing.has(p)),
  ];
  const runners = plugins.map((p) => p(ctx));
  await Promise.all(runners.map((run) => run()));
  const remark = ctx.get(remarkCtx);
  const schema = ctx.get(schemaCtx);
  const parseFromTree = ParserState.create(schema, {
    parse: (tree: unknown) => tree,
    runSync: (tree: unknown) => tree,
  } as never);
  return { remark, parseFromTree };
}

const headlessWikiParser = await createHeadlessWikiParser();

function mdastBlockType(nodeType: string): WikiProvenanceBlockType {
  switch (nodeType) {
    case "heading":
      return "heading";
    case "code":
      return "code";
    case "blockquote":
      return "blockquote";
    case "list":
      return "list";
    case "table":
      return "table";
    case "thematicBreak":
      return "thematic_break";
    default:
      return "paragraph";
  }
}

const BLOCK_CONTAINER_TYPES = new Set([
  "root",
  "blockquote",
  "list",
  "listItem",
  "table",
  "tableRow",
  "footnoteDefinition",
]);

function mdastPlainText(node: MdastNode): string {
  switch (node.type) {
    case "thematicBreak":
    case "html":
      return "";
    case "break":
      return " ";
    case "image":
      return node.alt ?? "";
    case "wikiLink": {
      const inner = (node.value ?? "").replace(/^!?\[\[/, "").replace(/\]\]$/, "");
      const pipe = inner.indexOf("|");
      return pipe >= 0 ? inner.slice(pipe + 1) : inner;
    }
    case "wikiRaw":
    case "text":
    case "inlineCode":
    case "code":
      return node.value ?? "";
    default: {
      if (!node.children || node.children.length === 0) return "";
      const sep = BLOCK_CONTAINER_TYPES.has(node.type) ? " " : "";
      return node.children.map(mdastPlainText).join(sep);
    }
  }
}

function mdastLineSpan(node: MdastNode): { start: number; end: number } | null {
  const start = node.position?.start?.line;
  const end = node.position?.end?.line;
  if (typeof start === "number" && typeof end === "number" && start >= 1 && end >= start) {
    return { start, end };
  }
  if (!node.children || node.children.length === 0) return null;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const child of node.children) {
    const span = mdastLineSpan(child);
    if (!span) continue;
    if (span.start < min) min = span.start;
    if (span.end > max) max = span.end;
  }
  return max >= min ? { start: min, end: max } : null;
}

/**
 * Splits normalized markdown into top-level block ranges (1-based inclusive) directly from
 * Milkdown's CommonMark + GFM + wikiSyntax parser so block boundaries, types, and text hashes
 * stay 1-to-1 aligned with the rendered editor document.
 */
export function splitMarkdownBlocks(markdown: string): BlockRange[] {
  const norm = normalizeEol(markdown);
  if (norm.trim() === "") return [];
  const lineCount = toDiffLines(norm).length;
  const parsed = headlessWikiParser.remark.parse(norm);
  const tree = headlessWikiParser.remark.runSync(parsed, norm) as MdastNode;
  const children = tree.children ?? [];
  if (children.length === 0) return [];

  const pmDoc = headlessWikiParser.parseFromTree(tree as never);
  const useProseNodes = pmDoc !== null && pmDoc.childCount === children.length;

  const blocks: BlockRange[] = [];
  let prevEndLine = 0;
  for (let idx = 0; idx < children.length; idx++) {
    const astNode = children[idx];
    if (!astNode) continue;
    const span = mdastLineSpan(astNode);
    const startLine = span
      ? Math.max(1, Math.min(span.start, lineCount))
      : Math.max(1, Math.min(prevEndLine + 1, lineCount));
    const endLine = span ? Math.max(startLine, Math.min(span.end, lineCount)) : startLine;
    prevEndLine = endLine;

    let blockType: WikiProvenanceBlockType;
    let plainText: string;
    if (useProseNodes) {
      const pmNode = pmDoc.child(idx);
      blockType = proseNodeBlockType(pmNode.type.name);
      plainText = blockType === "thematic_break" ? "" : extractProseBlockText(pmNode);
    } else {
      blockType = mdastBlockType(astNode.type);
      plainText = blockType === "thematic_break" ? "" : mdastPlainText(astNode);
    }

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
