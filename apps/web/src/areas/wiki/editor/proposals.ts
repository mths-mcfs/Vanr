// The changes agents proposed, shown in the page's own text: a mark on the passage each one replaces and,
// after it, a frame where the screen draws the new text and its Accept and Reject. All of it is
// decoration. The document never holds a proposal and no transaction is refused, so what others type
// keeps arriving, and a decision is the server's to make.
import { parserCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { applyEdits } from "@vanr/engine/wiki-edit";

export type ProposedChange = { key: string; oldStr: string; newStr: string };
/** The published Markdown the changes are on, and the ones still waiting. */
export type Proposed = { body: string; changes: readonly ProposedChange[] };

type Place = { key: string; from: number; to: number };
type Placed = { published: Node; places: readonly Place[] } | null;

export const proposedKey = new PluginKey<{ placed: Placed; marks: DecorationSet }>("wiki-proposed");

/**
 * The part of the published document each change replaces: where the page as it is and the page with the
 * change differ. A change the server would not apply (its passage is gone or repeated) has no place.
 */
function place(parse: (markdown: string) => Node, { body, changes }: Proposed): Placed {
  if (changes.length === 0) return null;
  const published = parse(body);
  const places = changes.flatMap(({ key, oldStr, newStr }) => {
    const edited = applyEdits(body, [{ oldStr, newStr }]);
    if (!edited.ok) return [];
    const next = parse(edited.text);
    const from = published.content.findDiffStart(next.content);
    const end = published.content.findDiffEnd(next.content);
    if (from === null || end === null) return [];
    // Text repeated around the change is counted from both ends.
    const repeated = Math.max(0, from - Math.min(end.a, end.b));
    return [{ key, from, to: end.a + repeated }];
  });
  return { published, places };
}

/** For each block of the published document, the index of the same block in the document being edited. */
function blocksIn(published: Node, live: Node): (index: number) => number | null {
  const shared = Math.min(published.childCount, live.childCount);
  let head = 0;
  while (head < shared && published.child(head).eq(live.child(head))) head++;
  let tail = 0;
  while (
    tail < shared - head &&
    published.child(published.childCount - 1 - tail).eq(live.child(live.childCount - 1 - tail))
  )
    tail++;
  const shift = live.childCount - published.childCount;
  return (index) => {
    if (index < head) return index;
    if (index >= published.childCount - tail) return index + shift;
    const same: number[] = [];
    for (let at = head; at < live.childCount - tail; at++)
      if (live.child(at).eq(published.child(index))) same.push(at);
    if (same.length === 1) return same[0] ?? null;
    // While no block came or went, one being edited keeps its turn, unless another one took it.
    const turn = shift === 0 ? live.child(index) : null;
    return turn === null || published.content.content.some((each) => each.eq(turn)) ? null : index;
  };
}

const startOf = (doc: Node, index: number) => {
  let at = 0;
  for (let before = 0; before < index; before++) at += doc.child(before).nodeSize;
  return at;
};

/** The marks of one change, and where its frame goes; null when its passage is not in this document. */
function locate(live: Node, published: Node, { from, to }: Place, blockIn: (index: number) => number | null) {
  const $from = published.resolve(from);
  const $to = published.resolve(to);
  // An end between two blocks belongs to the one before it.
  const last = $to.depth === 0 ? $to.index(0) - 1 : $to.index(0);
  if (last < 0) return { marks: [], after: 0 };
  const marks: Decoration[] = [];
  let after: number | null = null;
  for (let index = Math.min($from.index(0), last); index <= last; index++) {
    const found = blockIn(index);
    if (found === null) {
      after = null;
      continue;
    }
    const block = live.child(found);
    let start = startOf(live, found);
    let end = start + block.nodeSize;
    if (block.eq(published.child(index))) {
      const shift = start - startOf(published, index);
      const [cut, till] = [Math.max(start, from + shift), Math.min(end, to + shift)];
      if (cut < till) marks.push(Decoration.inline(cut, till, { class: "wiki-proposed__old" }));
      // Inside a list or a quote the passage is its paragraph; a table is marked whole.
      if ($from.sameParent($to) && $to.parent.isTextblock && !/^table/.test($to.node(-1).type.name)) {
        start = $to.before() + shift;
        end = $to.after() + shift;
      }
    }
    if (from !== to || $to.depth > 0)
      marks.push(Decoration.node(start, end, { class: "wiki-proposed__passage" }));
    after = end;
  }
  return after === null ? null : { marks, after };
}

function decorate(live: Node, placed: Placed, host: (key: string) => HTMLElement): DecorationSet {
  if (placed === null) return DecorationSet.empty;
  const blockIn = blocksIn(placed.published, live);
  return DecorationSet.create(
    live,
    placed.places.flatMap((each) => {
      const found = locate(live, placed.published, each, blockIn);
      if (found === null) return [];
      const frame = Decoration.widget(found.after, host(each.key), {
        key: each.key,
        side: 1,
        ignoreSelection: true,
        // The buttons in it are the screen's, not the editor's.
        stopEvent: () => true,
      });
      return [...found.marks, frame];
    }),
  );
}

/**
 * Shows the proposed changes. `first` is what to show when the editor opens; later ones arrive as a
 * transaction's `proposedKey` meta. `host` gives the element a change is drawn in, always the same one.
 */
export const proposedChanges = (first: () => Proposed, host: (key: string) => HTMLElement) =>
  $prose((ctx) => {
    const show = (doc: Node, proposed: Proposed) => {
      const placed = place(ctx.get(parserCtx), proposed);
      return { placed, marks: decorate(doc, placed, host) };
    };
    return new Plugin({
      key: proposedKey,
      state: {
        init: (_, state) => show(state.doc, first()),
        apply(tr, shown) {
          const proposed: Proposed | undefined = tr.getMeta(proposedKey);
          if (proposed !== undefined) return show(tr.doc, proposed);
          return tr.docChanged
            ? { placed: shown.placed, marks: decorate(tr.doc, shown.placed, host) }
            : shown;
        },
      },
      props: { decorations: (state) => proposedKey.getState(state)?.marks },
    });
  });
