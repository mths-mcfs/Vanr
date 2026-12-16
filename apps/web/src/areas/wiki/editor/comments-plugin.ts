// Inline highlights for open, unambiguously anchored comments.
// Uses pure ProseMirror inline decorations so the Y.Doc never receives a transaction and
// never conflicts with proposal decorations or concurrent typing.
import { parserCtx, remarkCtx } from "@milkdown/kit/core";
import type { Mark, Node as ProseNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, type Transaction } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import type { WikiAnchor, WikiComment } from "@vanr/contract";
import { CONTEXT, locateTextQuote } from "@vanr/engine/wiki/anchor";
import { blockBefore, type Markdown, mapPublishedMarkdown, startOf } from "./proposals.ts";

export type CommentHighlights = {
  /** Published Markdown body the anchors were saved against. */
  body: string;
  /** Page comments; only root, open, unambiguously anchored comments are highlighted. */
  comments: readonly WikiComment[];
  /** Currently selected/focused comment thread id, if any. */
  activeId: string | null;
};

type AnchoredComment = {
  id: string;
  anchor: WikiAnchor;
};

type PlacedComment = {
  id: string;
  /** Canonical index anchor preserving inline mark boundaries and inline atom identities. */
  canonicalAnchor: WikiAnchor;
  from: number;
  to: number;
  first: number;
  last: number;
};

type PlacedComments = {
  body: string;
  published: ProseNode;
  comments: readonly AnchoredComment[];
  places: readonly PlacedComment[];
} | null;

type LiveRange = { from: number; to: number };

type CommentHighlightState = {
  placed: PlacedComments;
  resolved: Map<string, LiveRange | null>;
  activeId: string | null;
  marks: DecorationSet;
};

export const commentHighlightsKey = new PluginKey<CommentHighlightState>("wiki-comment-highlights");

function openAnchoredOf(comments: readonly WikiComment[]): AnchoredComment[] {
  const out: AnchoredComment[] = [];
  for (const comment of comments) {
    if (comment.parentId !== null || comment.status !== "open" || comment.anchor === null) continue;
    if (comment.anchor.quote === "") continue;
    out.push({ id: comment.id, anchor: comment.anchor });
  }
  return out;
}

function sameAnchoredList(a: readonly AnchoredComment[], b: readonly AnchoredComment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) return false;
    if (
      left.id !== right.id ||
      left.anchor.quote !== right.anchor.quote ||
      left.anchor.prefix !== right.anchor.prefix ||
      left.anchor.suffix !== right.anchor.suffix ||
      left.anchor.position !== right.anchor.position
    ) {
      return false;
    }
  }
  return true;
}

// Single-character Private Use Area sentinels for inline mark open/close boundaries so formatting
// differences (e.g. `**valve**` vs `valve`) prevent false cross-section matches without consuming
// significant context budget or inflating tail/head match lengths.
const MARK_OPEN: Readonly<Record<string, string>> = {
  strong: "\uE001",
  emphasis: "\uE002",
  inlineCode: "\uE003",
  strike_through: "\uE004",
  highlight: "\uE005",
  link: "\uE006",
};
const MARK_CLOSE: Readonly<Record<string, string>> = {
  strong: "\uE011",
  emphasis: "\uE012",
  inlineCode: "\uE013",
  strike_through: "\uE014",
  highlight: "\uE015",
  link: "\uE016",
};

function markSignature(mark: Mark): string {
  if (mark.type.name === "link") return `link:${String(mark.attrs.href ?? "")}`;
  return mark.type.name;
}

function markOpenToken(sig: string): string {
  const name = sig.startsWith("link:") ? "link" : sig;
  return MARK_OPEN[name] ?? "\uE007";
}

function markCloseToken(sig: string): string {
  const name = sig.startsWith("link:") ? "link" : sig;
  return MARK_CLOSE[name] ?? "\uE017";
}

/** Explicit, non-empty identity token for inline leaf/atom nodes so anchors never cross altered atoms. */
function inlineAtomToken(node: ProseNode): string {
  switch (node.type.name) {
    case "hard_break":
      return "\n";
    case "wiki_link":
      return String(node.attrs.raw ?? "") || "\uFFFC";
    case "wiki_mention":
      return `@(vanr:${String(node.attrs.kind ?? "")}:${String(node.attrs.id ?? "")})`;
    case "wiki_raw":
      return String(node.attrs.raw ?? "") || "\uFFFC";
    case "image":
      return `![${String(node.attrs.alt ?? "")}](${String(node.attrs.src ?? "")})`;
    default:
      return node.textContent || `\uFFFC(${node.type.name})`;
  }
}

type CanonicalIndex = {
  text: string;
  /** ProseMirror position for each UTF-16 unit in `text`, or -1 for synthetic separators/sentinels. */
  posAt: number[];
};

function buildCanonicalIndex(doc: ProseNode): CanonicalIndex {
  const parts: string[] = [];
  const posAt: number[] = [];
  let needSeparator = false;
  let openMarks: string[] = [];

  const pushSynthetic = (token: string) => {
    parts.push(token);
    for (let i = 0; i < token.length; i++) posAt.push(-1);
  };

  const syncMarks = (nextMarks: readonly Mark[]) => {
    const next = nextMarks.map(markSignature).sort();
    let shared = 0;
    while (shared < openMarks.length && shared < next.length && openMarks[shared] === next[shared]) {
      shared++;
    }
    for (let i = openMarks.length - 1; i >= shared; i--) {
      const sig = openMarks[i];
      if (sig !== undefined) pushSynthetic(markCloseToken(sig));
    }
    for (let i = shared; i < next.length; i++) {
      const sig = next[i];
      if (sig !== undefined) pushSynthetic(markOpenToken(sig));
    }
    openMarks = next;
  };

  const closeAllMarks = () => {
    for (let i = openMarks.length - 1; i >= 0; i--) {
      const sig = openMarks[i];
      if (sig !== undefined) pushSynthetic(markCloseToken(sig));
    }
    openMarks = [];
  };

  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      closeAllMarks();
      if (needSeparator) pushSynthetic("\n\n");
      needSeparator = true;
      return true;
    }
    if (node.isText && node.text !== undefined) {
      syncMarks(node.marks);
      parts.push(node.text);
      for (let i = 0; i < node.text.length; i++) posAt.push(pos + i);
      return false;
    }
    if (node.isLeaf && node.isInline) {
      syncMarks(node.marks);
      const token = inlineAtomToken(node);
      parts.push(token);
      for (let i = 0; i < token.length; i++) posAt.push(pos);
      return false;
    }
    return true;
  });
  closeAllMarks();

  return { text: parts.join(""), posAt };
}

function extractCanonicalAnchor(index: CanonicalIndex, from: number, to: number): WikiAnchor | null {
  const { text, posAt } = index;
  let startIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < posAt.length; i++) {
    const p = posAt[i] ?? -1;
    if (p < 0) continue;
    if (p >= from && p < to) {
      if (startIdx === -1) startIdx = i;
      endIdx = i;
    } else if (p >= to && startIdx !== -1) {
      break;
    }
  }
  if (startIdx === -1 || endIdx === -1) return null;
  return {
    quote: text.slice(startIdx, endIdx + 1),
    prefix: text.slice(Math.max(0, startIdx - CONTEXT), startIdx),
    suffix: text.slice(endIdx + 1, endIdx + 1 + CONTEXT),
  };
}

function locateInCanonicalIndex(
  index: CanonicalIndex,
  docSize: number,
  anchor: WikiAnchor,
): LiveRange | null {
  const match = locateTextQuote(index.text, anchor);
  if (match === null) return null;
  let start = match.start;
  let end = match.end - 1;
  while (start <= end && (index.posAt[start] ?? -1) < 0) start++;
  while (end >= start && (index.posAt[end] ?? -1) < 0) end--;
  if (start > end) return null;
  const from = index.posAt[start] ?? -1;
  const last = index.posAt[end] ?? -1;
  if (from < 0 || last < 0) return null;
  const to = last + 1;
  if (from >= to || to > docSize) return null;
  return { from, to };
}

const blockKeys = new WeakMap<ProseNode, string>();
function blockKeyOf(block: ProseNode): string {
  const cached = blockKeys.get(block);
  if (cached !== undefined) return cached;
  const key = JSON.stringify(block);
  blockKeys.set(block, key);
  return key;
}

/**
 * Linear O(blocks) exact unique-block matcher for initial live-doc alignment. Avoids the expensive
 * approximate candidate scoring in `proposals.ts` because comments only accept exact block shifts.
 */
function exactBlockFinder(published: ProseNode, live: ProseNode) {
  const pubCounts = new Map<string, number>();
  const pubKeys: string[] = new Array(published.childCount);
  for (let i = 0; i < published.childCount; i++) {
    const key = blockKeyOf(published.child(i));
    pubKeys[i] = key;
    pubCounts.set(key, (pubCounts.get(key) ?? 0) + 1);
  }
  const liveIndex = new Map<string, number>();
  const liveKeys: string[] = new Array(live.childCount);
  for (let i = 0; i < live.childCount; i++) {
    const key = blockKeyOf(live.child(i));
    liveKeys[i] = key;
    liveIndex.set(key, liveIndex.has(key) ? -1 : i);
  }
  return (first: number, last: number, target: number): number | null => {
    const firstKey = pubKeys[first];
    if (firstKey === undefined || pubCounts.get(firstKey) !== 1) return null;
    const start = liveIndex.get(firstKey);
    if (start === undefined || start === -1) return null;
    for (let offset = 0; offset <= last - first; offset++) {
      const key = pubKeys[first + offset];
      if (key === undefined || pubCounts.get(key) !== 1 || liveKeys[start + offset] !== key) {
        return null;
      }
    }
    return start + (target - first);
  };
}

function placeComments(
  parse: (markdown: string) => ProseNode,
  read: (markdown: string) => Markdown,
  said: (entity: string) => string,
  body: string,
  comments: readonly AnchoredComment[],
): PlacedComments {
  if (comments.length === 0 || body === "") return null;
  try {
    const mapped = mapPublishedMarkdown(parse, read, said, body);
    const publishedIndex = buildCanonicalIndex(mapped.published);
    const places: PlacedComment[] = [];
    for (const item of comments) {
      const located = locateTextQuote(body, item.anchor);
      if (located === null) continue;
      const range = mapped.rangeOf(located.start, located.end);
      if (range === null) continue;
      const canonicalAnchor = extractCanonicalAnchor(publishedIndex, range.from, range.to);
      if (canonicalAnchor === null || canonicalAnchor.quote === "") continue;
      places.push({
        id: item.id,
        canonicalAnchor,
        from: range.from,
        to: range.to,
        first: range.first,
        last: range.last,
      });
    }
    return { body, published: mapped.published, comments, places };
  } catch {
    return null;
  }
}

function isValidRange(range: LiveRange | null | undefined, docSize: number): range is LiveRange {
  return (
    range !== null &&
    range !== undefined &&
    Number.isInteger(range.from) &&
    Number.isInteger(range.to) &&
    range.from >= 0 &&
    range.to <= docSize &&
    range.from < range.to
  );
}

function resolveAllComments(live: ProseNode, placed: PlacedComments): Map<string, LiveRange | null> {
  const resolved = new Map<string, LiveRange | null>();
  if (placed === null || placed.places.length === 0) return resolved;
  const size = live.content.size;
  const unchanged = placed.published.eq(live);
  const findExact = unchanged ? null : exactBlockFinder(placed.published, live);
  let liveIndex: CanonicalIndex | null = null;

  for (const place of placed.places) {
    let range: LiveRange | null = null;
    if (unchanged) {
      range = { from: place.from, to: place.to };
    } else if (findExact !== null) {
      const target = blockBefore(placed.published.resolve(place.to));
      const matchedBlock = findExact(place.first, place.last, target);
      if (matchedBlock !== null) {
        const shift = startOf(live, matchedBlock + 1) - startOf(placed.published, target + 1);
        range = { from: place.from + shift, to: place.to + shift };
      } else {
        liveIndex ??= buildCanonicalIndex(live);
        range = locateInCanonicalIndex(liveIndex, size, place.canonicalAnchor);
      }
    }
    resolved.set(place.id, isValidRange(range, size) ? range : null);
  }
  return resolved;
}

/**
 * Maps an existing live range through a ProseMirror transaction in O(steps) and reports whether any
 * step touched the interior or marks of the range.
 */
function mapRangeThroughTransaction(
  tr: Transaction,
  from: number,
  to: number,
): { from: number; to: number; touched: boolean } {
  let curFrom = from;
  let curTo = to;
  let touched = false;
  const steps = tr.steps;
  const maps = tr.mapping.maps;
  for (let i = 0; i < maps.length; i++) {
    const map = maps[i];
    if (map === undefined) continue;
    let hadMapEntries = false;
    map.forEach((oldStart, oldEnd) => {
      hadMapEntries = true;
      if (oldStart < curTo && oldEnd > curFrom) {
        touched = true;
      } else if (oldStart === oldEnd && oldStart > curFrom && oldStart < curTo) {
        touched = true;
      }
    });
    if (!hadMapEntries) {
      // Mark steps (AddMarkStep / RemoveMarkStep) produce an empty StepMap; inspect their range directly.
      const step = steps[i] as { from?: unknown; to?: unknown } | undefined;
      if (
        typeof step?.from === "number" &&
        typeof step?.to === "number" &&
        step.from < curTo &&
        step.to > curFrom
      ) {
        touched = true;
      }
    }
    curFrom = map.map(curFrom, 1);
    curTo = map.map(curTo, -1);
    if (curFrom >= curTo) touched = true;
  }
  return { from: curFrom, to: curTo, touched };
}

/** Collects text of top-level blocks touched by `tr` so unmatched comments skip scanning untouched docs. */
function touchedBlocksText(tr: Transaction): string {
  const doc = tr.doc;
  const size = doc.content.size;
  const blockIndices = new Set<number>();
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const map = tr.mapping.maps[i];
    if (map === undefined) continue;
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const a = Math.max(0, Math.min(size, rest.map(newStart, -1)));
      const b = Math.max(a, Math.min(size, rest.map(newEnd, 1)));
      const $a = doc.resolve(a);
      const $b = doc.resolve(b);
      const first = $a.depth === 0 ? Math.min($a.index(0), Math.max(0, doc.childCount - 1)) : $a.index(0);
      const last = $b.depth === 0 ? Math.min($b.index(0), Math.max(0, doc.childCount - 1)) : $b.index(0);
      for (let idx = first; idx <= last && idx < doc.childCount; idx++) blockIndices.add(idx);
    });
  }
  if (blockIndices.size === 0) return "";
  const chunks: string[] = [];
  for (const idx of blockIndices) {
    const child = doc.child(idx);
    chunks.push(buildCanonicalIndex(child).text);
  }
  return chunks.join("\n\n");
}

function updateResolvedOnDocChange(
  tr: Transaction,
  placed: PlacedComments,
  prevResolved: Map<string, LiveRange | null>,
): Map<string, LiveRange | null> {
  const next = new Map<string, LiveRange | null>();
  if (placed === null || placed.places.length === 0) return next;
  const size = tr.doc.content.size;
  if (placed.published.eq(tr.doc)) {
    for (const place of placed.places) {
      const range = { from: place.from, to: place.to };
      next.set(place.id, isValidRange(range, size) ? range : null);
    }
    return next;
  }
  // Initial Yjs sync populating a previously empty editor: align with the O(blocks) exact matcher.
  if (tr.before.content.size <= 2 && size > 2) {
    return resolveAllComments(tr.doc, placed);
  }
  let liveIndex: CanonicalIndex | null = null;
  let dirtyText: string | null = null;

  for (const place of placed.places) {
    const prior = prevResolved.get(place.id) ?? null;
    if (prior === null) {
      // Previously unmatched comment: only search the full doc if its quote now appears in a touched block.
      dirtyText ??= touchedBlocksText(tr);
      if (dirtyText.includes(place.canonicalAnchor.quote)) {
        liveIndex ??= buildCanonicalIndex(tr.doc);
        const found = locateInCanonicalIndex(liveIndex, size, place.canonicalAnchor);
        next.set(place.id, isValidRange(found, size) ? found : null);
      } else {
        next.set(place.id, null);
      }
      continue;
    }

    const mapped = mapRangeThroughTransaction(tr, prior.from, prior.to);
    if (!mapped.touched && isValidRange(mapped, size)) {
      next.set(place.id, { from: mapped.from, to: mapped.to });
      continue;
    }

    liveIndex ??= buildCanonicalIndex(tr.doc);
    const found = locateInCanonicalIndex(liveIndex, size, place.canonicalAnchor);
    next.set(place.id, isValidRange(found, size) ? found : null);
  }
  return next;
}

type OrderedSpan = {
  id: string;
  from: number;
  to: number;
  length: number;
  order: number;
};

/**
 * Segments overlapping comment spans into disjoint inline decorations using an O(n log n) sweep line.
 * Each segment lists every covering comment ID in `data-annotation-ids` ordered from most specific
 * (shortest span) to broadest, with `data-annotation-id` set to the most specific ID.
 */
function buildDisjointDecorations(
  doc: ProseNode,
  places: readonly PlacedComment[],
  resolved: Map<string, LiveRange | null>,
  activeId: string | null,
): DecorationSet {
  const size = doc.content.size;
  const spans: OrderedSpan[] = [];
  for (let order = 0; order < places.length; order++) {
    const place = places[order];
    if (place === undefined) continue;
    const range = resolved.get(place.id);
    if (!isValidRange(range, size)) continue;
    spans.push({
      id: place.id,
      from: range.from,
      to: range.to,
      length: range.to - range.from,
      order,
    });
  }
  if (spans.length === 0) return DecorationSet.empty;

  const events: { pos: number; kind: -1 | 1; span: OrderedSpan }[] = [];
  for (const span of spans) {
    events.push({ pos: span.from, kind: 1, span });
    events.push({ pos: span.to, kind: -1, span });
  }
  events.sort((a, b) => a.pos - b.pos || a.kind - b.kind);

  const decorations: Decoration[] = [];
  const open = new Set<OrderedSpan>();
  let prevPos = events[0]?.pos ?? 0;

  let i = 0;
  while (i < events.length) {
    const pos = events[i]?.pos ?? prevPos;
    if (pos > prevPos && open.size > 0) {
      const covering = [...open].sort((a, b) => a.length - b.length || a.order - b.order);
      const ids = covering.map((span) => span.id);
      const primaryId = ids[0] ?? "";
      const active = activeId !== null && ids.includes(activeId);
      decorations.push(
        Decoration.inline(prevPos, pos, {
          class: active ? "wiki-comment-mark wiki-comment-mark--active" : "wiki-comment-mark",
          "data-annotation-id": primaryId,
          "data-annotation-ids": ids.join(" "),
          ...(active ? { "data-active": "true" } : {}),
        }),
      );
    }
    while (i < events.length && events[i]?.pos === pos) {
      const ev = events[i];
      if (ev !== undefined) {
        if (ev.kind === 1) open.add(ev.span);
        else open.delete(ev.span);
      }
      i++;
    }
    prevPos = pos;
  }

  if (decorations.length === 0) return DecorationSet.empty;
  return DecorationSet.create(doc, decorations);
}

/**
 * Renders subtle inline decorations for open anchored comments and notifies `onSelect` when a user
 * clicks a highlight without dragging a text selection or clicking a link.
 */
export const commentHighlightsPlugin = (onSelect: () => ((annotationId: string) => void) | undefined) =>
  $prose(
    (ctx) =>
      new Plugin<CommentHighlightState>({
        key: commentHighlightsKey,
        state: {
          init: () => ({ placed: null, resolved: new Map(), activeId: null, marks: DecorationSet.empty }),
          apply(tr, prev) {
            const incoming = tr.getMeta(commentHighlightsKey) as CommentHighlights | null | undefined;
            if (incoming === undefined && !tr.docChanged) return prev;
            if (incoming === null) {
              return { placed: null, resolved: new Map(), activeId: null, marks: DecorationSet.empty };
            }

            try {
              let placed = prev.placed;
              let activeId = prev.activeId;
              let placedChanged = false;

              if (incoming !== undefined) {
                activeId = incoming.activeId;
                const openAnchored = openAnchoredOf(incoming.comments);
                const unchangedInput =
                  placed !== null &&
                  placed.body === incoming.body &&
                  sameAnchoredList(placed.comments, openAnchored);
                if (!unchangedInput) {
                  placedChanged = true;
                  if (openAnchored.length === 0 || incoming.body === "") {
                    placed = null;
                  } else {
                    const remark = ctx.get(remarkCtx);
                    const read = (markdown: string) =>
                      remark.runSync(remark.parse(markdown), markdown) as Markdown;
                    const said = (entity: string) =>
                      (remark.parse(entity) as Markdown).children?.[0]?.children?.[0]?.value ?? entity;
                    placed = placeComments(ctx.get(parserCtx), read, said, incoming.body, openAnchored);
                  }
                }
              }

              if (placed === null || placed.places.length === 0) {
                return { placed, resolved: new Map(), activeId, marks: DecorationSet.empty };
              }

              const resolved = placedChanged
                ? resolveAllComments(tr.doc, placed)
                : tr.docChanged
                  ? updateResolvedOnDocChange(tr, placed, prev.resolved)
                  : prev.resolved;

              return {
                placed,
                resolved,
                activeId,
                marks: buildDisjointDecorations(tr.doc, placed.places, resolved, activeId),
              };
            } catch {
              return {
                placed: prev.placed,
                resolved: new Map(),
                activeId: prev.activeId,
                marks: DecorationSet.empty,
              };
            }
          },
        },
        props: {
          decorations: (state) => commentHighlightsKey.getState(state)?.marks,
          handleDOMEvents: {
            click(view, event) {
              const handler = onSelect();
              if (handler === undefined) return false;
              const selection = window.getSelection();
              if (selection !== null && !selection.isCollapsed) return false;
              const target = event.target;
              const element =
                target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
              if (element === null || !view.dom.contains(element)) return false;
              if (element.closest("a, .wiki-link") !== null) return false;
              const mark = element.closest<HTMLElement>("[data-annotation-ids], [data-annotation-id]");
              const idsAttr = mark?.getAttribute("data-annotation-ids");
              const annotationId =
                idsAttr?.split(" ").find((id) => id !== "") ?? mark?.getAttribute("data-annotation-id");
              if (!annotationId) return false;
              handler(annotationId);
              return false;
            },
          },
        },
      }),
  );
