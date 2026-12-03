// The changes agents proposed, shown in the page's own text: a mark on the passage each one replaces and,
// after it, a frame where the screen draws the new text and its Accept and Reject. All of it is
// decoration. The document never holds a proposal and no transaction is refused, so what others type
// keeps arriving, and a decision is the server's to make.
import { parserCtx, remarkCtx } from "@milkdown/kit/core";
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

type Shown = { placed: Placed; marks: DecorationSet; edited: readonly string[] };

export const proposedKey = new PluginKey<Shown>("wiki-proposed");

type Markdown = {
  type: string;
  value?: string;
  children?: Markdown[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};
/** A piece of the page: where it is in the Markdown (`start`, `end`) and in the document (`from`, `to`). */
type Piece = { start: number; end: number; from: number; to: number; children: Piece[] };

/**
 * The pieces of a Markdown node the document has as `node` from `from` on (inline ones are in no node of
 * their own). The wiki's plugins split a text without saying where its parts are, so a part with no
 * position is looked for after `cursor`, the end of the one before it.
 */
function pieceOf(md: Markdown, body: string, cursor: number, from: number, node: Node | null): Piece {
  const raw = md.value ?? "\n";
  const found = md.children === undefined ? body.indexOf(raw, cursor) : -1;
  let start = md.position?.start.offset ?? (found === -1 ? cursor : found);
  let end = md.position?.end.offset ?? (found === -1 ? cursor : found + raw.length);
  // A table's cell holds its text in a paragraph the Markdown has no node for.
  const inner = md.type === "tableCell" ? (node?.firstChild ?? null) : node;
  // An item that opens with another block has an empty paragraph before it.
  const blank = md.type === "listItem" && inner?.childCount === (md.children?.length ?? 0) + 1 ? 1 : 0;
  const opening = from + (node === null ? 0 : inner === node ? 1 + 2 * blank : 2);
  const children: Piece[] = [];
  let [at, to] = [start, opening];
  for (const [index, child] of (md.children ?? []).entries()) {
    const block = inner === null || inner.isTextblock ? null : inner.maybeChild(index + blank);
    const piece = pieceOf(child, body, at, to, block);
    children.push(piece);
    [at, to] = [piece.end, piece.to];
  }
  if (md.position === undefined && children[0] !== undefined) [start, end] = [children[0].start, at];
  if (md.type === "code" || md.type === "inlineCode") {
    const text = body.indexOf(raw, start);
    if (text !== -1 && text + raw.length <= end)
      children.push({ start: text, end: text + raw.length, from: to, to: to + raw.length, children: [] });
    to += raw.length;
  } else if (md.children === undefined && node === null) to += md.type === "text" ? raw.length : 1;
  if (node === null) return { start, end, from, to, children };
  // A node the two trees have differently is one piece.
  const alike = to + (inner === node ? 1 : 2) === from + node.nodeSize;
  return { start, end, from, to: from + node.nodeSize, children: alike ? children : [] };
}

/** How many characters of the document a text's Markdown is: an escape or an entity is one. */
const shown = (raw: string) => raw.replace(/\\[!-/:-@[-`{-~]|&#?\w+;/g, "-").length;

/** Where in a piece with no others in it a place in its Markdown is; null when it can't be divided. */
function within({ start, end, from, to }: Piece, at: number, body: string): number | null {
  return shown(body.slice(start, end)) === to - from ? from + shown(body.slice(start, at)) : null;
}

/** The document's position of the first thing in `piece` the Markdown from `start` to `end` takes. */
function firstOf(piece: Piece, start: number, end: number, body: string): number {
  if (start <= piece.start) return piece.from;
  if (start >= piece.end) return piece.to;
  const child = piece.children.find((each) => each.end > start);
  if (child !== undefined) return firstOf(child, start, end, body);
  // Its own syntax after the rest, as a link's address: a change to it is one to the whole.
  if (piece.children.length > 0) return end > piece.end ? piece.to : piece.from;
  return within(piece, start, body) ?? piece.from;
}

/** The position after the last thing in `piece` it takes. */
function lastOf(piece: Piece, start: number, end: number, body: string): number {
  if (end >= piece.end) return piece.to;
  if (end <= piece.start) return piece.from;
  const child = piece.children.findLast((each) => each.start < end);
  if (child !== undefined) return lastOf(child, start, end, body);
  // Its own syntax before the rest, as a list's mark.
  if (piece.children.length > 0) return start < piece.start ? piece.from : piece.to;
  return within(piece, end, body) ?? piece.to;
}

/**
 * What a change takes out of the Markdown and puts there, without what both texts have at their ends. Where
 * that could be told in more than one way, as with two equal lines, it is whole lines or else whole words.
 */
function narrowed(body: string, at: number, { oldStr, newStr }: ProposedChange) {
  const least = Math.min(oldStr.length, newStr.length);
  let [head, tail] = [0, 0];
  while (head < least && oldStr[head] === newStr[head]) head++;
  while (tail < least && oldStr.at(-1 - tail) === newStr.at(-1 - tail)) tail++;
  const longer = oldStr.length > newStr.length ? oldStr : newStr;
  const whole = (cut: number) => {
    const before = longer[cut - 1] ?? body[at - 1] ?? "\n";
    return before === "\n" || longer[cut] === "\n" ? 2 : /[\p{L}\p{N}\p{Cs}]/u.test(before) ? 0 : 1;
  };
  let cut = head;
  for (let each = head; each >= least - tail; each--) if (whole(each) > whole(cut)) cut = each;
  const kept = Math.min(tail, least - cut);
  return {
    start: at + cut,
    end: at + oldStr.length - kept,
    inserted: newStr.slice(cut, newStr.length - kept),
  };
}

/**
 * The part of the published document each change replaces, from where the Markdown it names is: the same
 * text elsewhere in the page is never it. A change the server would not apply (its passage is gone or
 * repeated) has no place.
 */
function place(
  parse: (markdown: string) => Node,
  read: (markdown: string) => Markdown,
  proposed: Proposed,
): Placed {
  const { body, changes } = proposed;
  if (changes.length === 0) return null;
  const published = parse(body);
  const page = pieceOf(read(body), body, 0, -1, published);
  if (page.children.length === 0) return { published, places: [] };
  const places = changes.flatMap((change) => {
    if (!applyEdits(body, [change]).ok) return [];
    const { start, end, inserted } = narrowed(body, body.indexOf(change.oldStr), change);
    const size = published.content.size;
    let to = Math.min(Math.max(lastOf(page, start, end, body), 0), size);
    let from = Math.min(Math.max(firstOf(page, start, end, body), 0), to);
    const at = (position: number) => published.resolve(position);
    if (start === end && !inserted.includes("\n")) {
      // Words put at an end of a paragraph are in it.
      const step = /\s/.test(body[start - 1] ?? " ") ? 1 : -1;
      while (!at(from).parent.isTextblock && from + step >= 0 && from + step <= size) from += step;
      to = from;
    }
    // Both ends as deep as the deeper one: an item's only paragraph, and not the rest of its list.
    while (at(to).depth < at(from).depth && at(to).nodeBefore?.isLeaf === false) to--;
    while (at(from).depth < at(to).depth && at(from).nodeAfter?.isLeaf === false) from++;
    const only = at(from).nodeAfter;
    if (only?.isTextblock && from + only.nodeSize === to) [from, to] = [from + 1, to - 1];
    return [{ key: change.key, from, to }];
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

/**
 * The marks of one change, where its frame goes, and whether the document being edited says something else
 * there now: that text is not what the change replaces, so it has no marks. Null when the passage is gone.
 */
function locate(live: Node, published: Node, { from, to }: Place, blockIn: (index: number) => number | null) {
  const $from = published.resolve(from);
  const $to = published.resolve(to);
  // An end between two blocks belongs to the one before it.
  const last = $to.depth === 0 ? $to.index(0) - 1 : $to.index(0);
  if (last < 0) return { marks: [], after: 0, edited: false };
  const marks: Decoration[] = [];
  let after: number | null = null;
  let edited = false;
  for (let index = Math.min($from.index(0), last); index <= last; index++) {
    const found = blockIn(index);
    const block = found === null ? null : live.child(found);
    let start = found === null ? 0 : startOf(live, found);
    let end = start + (block?.nodeSize ?? 0);
    after = block === null ? null : end;
    if (!block?.eq(published.child(index))) {
      edited = true;
      continue;
    }
    const shift = start - startOf(published, index);
    const [cut, till] = [Math.max(start, from + shift), Math.min(end, to + shift)];
    if (cut < till) marks.push(Decoration.inline(cut, till, { class: "wiki-proposed__old" }));
    // Inside a list or a quote the passage is its paragraph; a table is marked whole.
    if ($from.sameParent($to) && $to.parent.isTextblock && !/^table/.test($to.node(-1).type.name)) {
      start = $to.before() + shift;
      end = $to.after() + shift;
      after = end;
    }
    if (from !== to || $to.depth > 0)
      marks.push(Decoration.node(start, end, { class: "wiki-proposed__passage" }));
  }
  return after === null ? null : { marks, after, edited };
}

function decorate(live: Node, placed: Placed, host: (key: string) => HTMLElement): Shown {
  if (placed === null) return { placed, marks: DecorationSet.empty, edited: [] };
  const blockIn = blocksIn(placed.published, live);
  const edited: string[] = [];
  const marks = DecorationSet.create(
    live,
    placed.places.flatMap((each) => {
      const found = locate(live, placed.published, each, blockIn);
      if (found === null) return [];
      if (found.edited) edited.push(each.key);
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
  return { placed, marks, edited };
}

/**
 * Shows the changes a transaction carries as its `proposedKey` meta, until another one does. `host` gives
 * the element a change is drawn in, always the same one. `onEdited` hears which of the changes in view are
 * on a passage the document no longer has as it was published.
 */
export const proposedChanges = (
  host: (key: string) => HTMLElement,
  onEdited: (keys: readonly string[]) => void,
) =>
  $prose(
    (ctx) =>
      new Plugin<Shown>({
        key: proposedKey,
        state: {
          init: () => ({ placed: null, marks: DecorationSet.empty, edited: [] }),
          apply(tr, shown) {
            const proposed: Proposed | undefined = tr.getMeta(proposedKey);
            if (proposed === undefined && !tr.docChanged) return shown;
            const remark = ctx.get(remarkCtx);
            const read = (markdown: string) => remark.runSync(remark.parse(markdown), markdown) as Markdown;
            const placed = proposed === undefined ? shown.placed : place(ctx.get(parserCtx), read, proposed);
            return decorate(tr.doc, placed, host);
          },
        },
        props: { decorations: (state) => proposedKey.getState(state)?.marks },
        view: () => ({
          update(view, previous) {
            const { edited = [] } = proposedKey.getState(view.state) ?? {};
            if (edited.join() !== (proposedKey.getState(previous)?.edited ?? []).join()) onEdited(edited);
          },
        }),
      }),
  );
