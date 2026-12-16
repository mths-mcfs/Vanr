// Inline highlights for open, unambiguously anchored comments.
// Uses pure ProseMirror inline decorations so the Y.Doc never receives a transaction and
// never conflicts with proposal decorations or concurrent typing.
import { parserCtx, remarkCtx } from "@milkdown/kit/core";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import type { WikiAnchor, WikiComment } from "@vanr/contract";
import { CONTEXT, locateTextQuote } from "@vanr/engine/wiki/anchor";
import { blockBefore, finder, type Markdown, mapPublishedMarkdown, startOf } from "./proposals.ts";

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
  plainAnchor: WikiAnchor;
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

type CommentHighlightState = {
  placed: PlacedComments;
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

type LiveTextIndex = {
  text: string;
  /** ProseMirror position for each UTF-16 unit in `text`, or -1 for synthetic block separators. */
  posAt: number[];
};

function buildLiveTextIndex(doc: ProseNode): LiveTextIndex {
  const parts: string[] = [];
  const posAt: number[] = [];
  let needSeparator = false;
  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (needSeparator) {
        parts.push("\n\n");
        posAt.push(-1, -1);
      }
      needSeparator = true;
      return true;
    }
    if (node.isText && node.text !== undefined) {
      parts.push(node.text);
      for (let i = 0; i < node.text.length; i++) posAt.push(pos + i);
      return false;
    }
    if (node.isLeaf && node.isInline) {
      const text = node.type.name === "hard_break" ? "\n" : node.textContent;
      if (text.length > 0) {
        parts.push(text);
        for (let i = 0; i < text.length; i++) posAt.push(pos);
      }
      return false;
    }
    return true;
  });
  return { text: parts.join(""), posAt };
}

function locateInLiveText(
  index: LiveTextIndex,
  docSize: number,
  anchor: WikiAnchor,
): { from: number; to: number } | null {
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
    const places: PlacedComment[] = [];
    for (const item of comments) {
      const located = locateTextQuote(body, item.anchor);
      if (located === null) continue;
      const range = mapped.rangeOf(located.start, located.end);
      if (range === null) continue;
      const docSize = mapped.published.content.size;
      const plainQuote = mapped.published.textBetween(range.from, range.to, "\n\n");
      const plainPrefix = mapped.published
        .textBetween(Math.max(0, range.from - CONTEXT * 2), range.from, "\n\n")
        .slice(-CONTEXT);
      const plainSuffix = mapped.published
        .textBetween(range.to, Math.min(docSize, range.to + CONTEXT * 2), "\n\n")
        .slice(0, CONTEXT);
      places.push({
        id: item.id,
        plainAnchor: { quote: plainQuote, prefix: plainPrefix, suffix: plainSuffix },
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

function decorateComments(live: ProseNode, placed: PlacedComments, activeId: string | null): DecorationSet {
  if (placed === null || placed.places.length === 0) return DecorationSet.empty;
  try {
    const size = live.content.size;
    const unchanged = placed.published.eq(live);
    const find = unchanged ? null : finder(placed.published, live);
    let liveIndex: LiveTextIndex | null = null;
    const decorations: Decoration[] = [];

    for (const place of placed.places) {
      let from: number | null = null;
      let to: number | null = null;

      if (unchanged) {
        from = place.from;
        to = place.to;
      } else if (find !== null) {
        const target = blockBefore(placed.published.resolve(place.to));
        const found = find(place.first, place.last, target);
        if (found?.sure) {
          const shift = startOf(live, found.at + 1) - startOf(placed.published, target + 1);
          from = place.from + shift;
          to = place.to + shift;
        } else {
          liveIndex ??= buildLiveTextIndex(live);
          const fallback = locateInLiveText(liveIndex, size, place.plainAnchor);
          if (fallback !== null) {
            from = fallback.from;
            to = fallback.to;
          }
        }
      }

      if (
        from === null ||
        to === null ||
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        to > size ||
        from >= to
      ) {
        continue;
      }

      const active = activeId !== null && place.id === activeId;
      decorations.push(
        Decoration.inline(from, to, {
          class: active ? "wiki-comment-mark wiki-comment-mark--active" : "wiki-comment-mark",
          "data-annotation-id": place.id,
          ...(active ? { "data-active": "true" } : {}),
        }),
      );
    }

    if (decorations.length === 0) return DecorationSet.empty;
    return DecorationSet.create(live, decorations);
  } catch {
    return DecorationSet.empty;
  }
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
          init: () => ({ placed: null, activeId: null, marks: DecorationSet.empty }),
          apply(tr, prev) {
            const incoming = tr.getMeta(commentHighlightsKey) as CommentHighlights | null | undefined;
            if (incoming === undefined && !tr.docChanged) return prev;
            if (incoming === null) {
              return { placed: null, activeId: null, marks: DecorationSet.empty };
            }

            let placed = prev.placed;
            let activeId = prev.activeId;

            if (incoming !== undefined) {
              activeId = incoming.activeId;
              const openAnchored = openAnchoredOf(incoming.comments);
              const unchangedInput =
                placed !== null &&
                placed.body === incoming.body &&
                sameAnchoredList(placed.comments, openAnchored);
              if (!unchangedInput) {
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

            return {
              placed,
              activeId,
              marks: decorateComments(tr.doc, placed, activeId),
            };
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
              const mark = element.closest<HTMLElement>("[data-annotation-id]");
              const annotationId = mark?.getAttribute("data-annotation-id");
              if (!annotationId) return false;
              handler(annotationId);
              return false;
            },
          },
        },
      }),
  );
