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
/**
 * A piece of the page: where it is in the Markdown (`start`, `end`) and in the document (`from`, `to`). One
 * of text also has where each of its characters ends in the Markdown.
 */
type Piece = { start: number; end: number; from: number; to: number; children: Piece[]; ends?: number[] };

/** A page's Markdown, what each entity in it says, and where the part being read ends. */
type Source = { body: string; entities: ReadonlyMap<string, string>; limit: number };

const characters = new Intl.Segmenter();

/**
 * Where each UTF-16 unit of `text` ends in the Markdown from `at` on; null when that says something else.
 * Without `entities` the Markdown is read as it is written. The units of what reads as one character all end
 * where it does, so no place is inside it.
 */
function endsOf(text: string, body: string, at: number, entities?: Source["entities"]): number[] | null {
  const ends: number[] = [];
  const next = entities === undefined ? /./suy : /\\[!-/:-@[-`{-~]|&#?\w+;|./suy;
  next.lastIndex = at;
  while (ends.length < text.length) {
    const raw = next.exec(body)?.[0];
    if (raw === undefined) return null;
    const said = entities?.get(raw) ?? raw.replace(/^\\(?=.)/, "");
    if (!text.startsWith(said, ends.length)) return null;
    for (let unit = 0; unit < said.length; unit++) ends.push(next.lastIndex);
  }
  for (const { index, segment } of characters.segment(text)) {
    const till = index + segment.length;
    ends.fill(ends[till - 1] ?? at, index, till);
  }
  return ends;
}

/**
 * The pieces of a Markdown node the document has as `node` from `from` on (inline ones are in no node of
 * their own). The wiki's plugins split a text without saying where its parts are, so a part with no
 * position is the first Markdown after `cursor`, the end of the one before it, that says the same.
 */
function pieceOf(md: Markdown, source: Source, cursor: number, from: number, node: Node | null): Piece {
  const { body, entities } = source;
  const limit = md.position?.end.offset ?? source.limit;
  const raw = md.value ?? "\n";
  const text = md.type === "text";
  let start = md.position?.start.offset ?? cursor;
  let end = md.position?.end.offset ?? cursor;
  let ends: number[] | null = null;
  if (text || (md.children === undefined && md.position === undefined)) {
    for (let at = start; ends === null && at < limit; at++) {
      if (body[at] !== raw[0] && body[at] !== "\\" && body[at] !== "&") continue;
      // A snippet of the wiki's own has its Markdown as its value.
      ends = (text ? null : endsOf(raw, body, at)) ?? endsOf(raw, body, at, entities);
      if (ends !== null) [start, end] = [at, ends.at(-1) ?? at];
    }
  }
  // A table's cell holds its text in a paragraph the Markdown has no node for.
  const inner = md.type === "tableCell" ? (node?.firstChild ?? null) : node;
  // An item that opens with another block has an empty paragraph before it.
  const blank = md.type === "listItem" && inner?.childCount === (md.children?.length ?? 0) + 1 ? 1 : 0;
  const opening = from + (node === null ? 0 : inner === node ? 1 + 2 * blank : 2);
  const children: Piece[] = [];
  let [at, to] = [start, opening];
  for (const [index, child] of (md.children ?? []).entries()) {
    const block = inner === null || inner.isTextblock ? null : inner.maybeChild(index + blank);
    const piece = pieceOf(child, { body, entities, limit }, at, to, block);
    children.push(piece);
    [at, to] = [piece.end, piece.to];
  }
  if (md.position === undefined && children[0] !== undefined) [start, end] = [children[0].start, at];
  if (md.type === "code" || md.type === "inlineCode") {
    const inside = body.indexOf(raw, start);
    const till = inside + raw.length;
    if (inside !== -1 && till <= end) {
      const ends = endsOf(raw, body, inside) ?? undefined;
      children.push({ start: inside, end: till, from: to, to: to + raw.length, children: [], ends });
    }
    to += raw.length;
  } else if (md.children === undefined && node === null) to += text ? raw.length : 1;
  if (node === null)
    return { start, end, from, to, children, ends: text && ends !== null ? ends : undefined };
  // A node the two trees have differently is one piece.
  const alike = to + (inner === node ? 1 : 2) === from + node.nodeSize;
  return { start, end, from, to: from + node.nodeSize, children: alike ? children : [] };
}

/** The document's position of the first thing in `piece` the Markdown from `start` to `end` takes. */
function firstOf(piece: Piece, start: number, end: number): number {
  if (start <= piece.start) return piece.from;
  if (start >= piece.end) return piece.to;
  const child = piece.children.find((each) => each.end > start);
  if (child !== undefined) return firstOf(child, start, end);
  // Its own syntax after the rest, as a link's address: a change to it is one to the whole.
  if (piece.children.length > 0) return end > piece.end ? piece.to : piece.from;
  return piece.from + Math.max(piece.ends?.findIndex((each) => each > start) ?? 0, 0);
}

/** The position after the last thing in `piece` it takes. */
function lastOf(piece: Piece, start: number, end: number): number {
  if (end >= piece.end) return piece.to;
  if (end <= piece.start) return piece.from;
  const child = piece.children.findLast((each) => each.start < end);
  if (child !== undefined) return lastOf(child, start, end);
  // Its own syntax before the rest, as a list's mark.
  if (piece.children.length > 0) return start < piece.start ? piece.from : piece.to;
  const till = piece.ends?.find((each) => each >= end);
  return till === undefined ? piece.to : piece.from + (piece.ends?.lastIndexOf(till) ?? 0) + 1;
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
  // Neither ends at half of a character that takes two units.
  if (/[\uD800-\uDBFF]/.test(oldStr[head - 1] ?? "")) head--;
  if (/[\uDC00-\uDFFF]/.test(oldStr.at(-tail) ?? "") && tail > 0) tail--;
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
  said: (entity: string) => string,
  proposed: Proposed,
): Placed {
  const { body, changes } = proposed;
  if (changes.length === 0) return null;
  const published = parse(body);
  const entities = new Map([...new Set(body.match(/&#?\w+;/g))].map((each) => [each, said(each)]));
  const page = pieceOf(read(body), { body, entities, limit: body.length }, 0, -1, published);
  if (page.children.length === 0) return { published, places: [] };
  const places = changes.flatMap((change) => {
    if (!applyEdits(body, [change]).ok) return [];
    const { start, end, inserted } = narrowed(body, body.indexOf(change.oldStr), change);
    const size = published.content.size;
    let to = Math.min(Math.max(lastOf(page, start, end), 0), size);
    let from = Math.min(Math.max(firstOf(page, start, end), 0), to);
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

/** What each block says, to tell equal ones. A node never changes, so it is read once. */
const sayings = new WeakMap<Node, string>();
function sayingOf(block: Node): string {
  const saying = sayings.get(block) ?? JSON.stringify(block);
  sayings.set(block, saying);
  return saying;
}

/** The most pairs of blocks to compare on each change to the document: about a thousand by a thousand. */
const MOST_PAIRS = 1_000_000;

/**
 * For each block of the published document, the index of the same block in the document being edited. When
 * equal blocks came or went, the ones both documents have, in order, can be paired in more than one way: a
 * block that isn't in the same pair in all of them is a `twin`, at the last place it may be. One that is in
 * no pair was edited, and is at the new text in its place, or else it is gone.
 */
function blocksIn(published: Node, live: Node): (index: number) => { at: number; twin: boolean } | null {
  if (published.eq(live)) return (at) => ({ at, twin: false });
  const ids = new Map<string, number>();
  const idOf = (block: Node) => {
    const saying = sayingOf(block);
    const id = ids.get(saying) ?? ids.size;
    ids.set(saying, id);
    return id;
  };
  const was = published.children.map(idOf);
  const now = live.children.map(idOf);
  const timesIn = (all: number[]) => {
    const times = new Uint32Array(ids.size);
    for (const id of all) times[id] = (times[id] ?? 0) + 1;
    return (id = -1) => times[id] ?? 0;
  };
  const [inWas, inNow] = [timesIn(was), timesIn(now)];
  const single = (id?: number) => inWas(id) === 1 && inNow(id) === 1;
  // What both start with, up to its last block with no equal, pairs in one way; so does what both end with.
  const shared = Math.min(was.length, now.length);
  let [head, tail] = [0, 0];
  for (let at = 0; at < shared && was[at] === now[at]; at++) if (single(was[at])) head = at + 1;
  for (let at = 1; at <= shared - head && was.at(-at) === now.at(-at); at++)
    if (single(was.at(-at))) tail = at;
  const old = was.slice(head, was.length - tail);
  const fresh = now.slice(head, now.length - tail);
  const certain = (index: number) => {
    if (index < head) return index;
    if (index >= was.length - tail) return index + now.length - was.length;
    // One with no equal is itself, also where it was moved to.
    return single(was[index]) ? now.indexOf(was[index] ?? -1) : null;
  };
  if (old.length * fresh.length > MOST_PAIRS)
    return (index) => {
      const at = certain(index);
      if (at !== null) return { at, twin: false };
      // Not told apart from its equals: as far after the closest certain block as it was.
      let above = index - 1;
      while (above >= 0 && certain(above) === null) above--;
      return { at: Math.min((certain(above) ?? -1) + index - above, now.length - 1), twin: true };
    };
  // How many pairs there can be in the first `i` and `j` blocks, and in those from `i` and `j` on.
  const width = fresh.length + 1;
  const before = new Uint32Array((old.length + 1) * width);
  const after = new Uint32Array(before.length);
  const most = (table: Uint32Array, i: number, j: number) => table[i * width + j] ?? 0;
  for (let i = 1; i <= old.length; i++)
    for (let j = 1; j < width; j++)
      before[i * width + j] =
        old[i - 1] === fresh[j - 1]
          ? most(before, i - 1, j - 1) + 1
          : Math.max(most(before, i - 1, j), most(before, i, j - 1));
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = width - 2; j >= 0; j--)
      after[i * width + j] =
        old[i] === fresh[j]
          ? most(after, i + 1, j + 1) + 1
          : Math.max(most(after, i + 1, j), most(after, i, j + 1));
  const all = most(after, 0, 0);
  const pairsOf = (i: number) =>
    fresh.flatMap((id, j) =>
      id === old[i] && most(before, i, j) + 1 + most(after, i + 1, j + 1) === all ? [j] : [],
    );
  const mayBeAlone = (i: number) =>
    Array.from({ length: width }, (_, j) => most(before, i, j) + most(after, i + 1, j)).includes(all);
  return (index) => {
    const sure = certain(index);
    if (sure !== null) return { at: sure, twin: false };
    const i = index - head;
    const pairs = pairsOf(i);
    const at = pairs.at(-1);
    if (at !== undefined) return { at: head + at, twin: pairs.length > 1 || mayBeAlone(i) };
    let [previous, next] = [i - 1, i + 1];
    while (previous >= 0 && pairsOf(previous).length === 0) previous--;
    while (next < old.length && pairsOf(next).length === 0) next++;
    const from = previous < 0 ? -1 : (pairsOf(previous)[0] ?? -1);
    const to = next < old.length ? (pairsOf(next).at(-1) ?? width) : width;
    const inPlace = (isNew: (id: number) => boolean) =>
      fresh.flatMap((id, j) => (j > from && j < to && isNew(id) ? [head + j] : []));
    // Text the published page doesn't have, or else one more copy of what it has.
    const written = inPlace((id) => inWas(id) === 0);
    const edited = written.length > 0 ? written : inPlace((id) => inNow(id) > inWas(id));
    const place = edited[Math.min(i - previous, edited.length) - 1];
    return place === undefined ? null : { at: place, twin: false };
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
function locate(live: Node, published: Node, { from, to }: Place, blockIn: ReturnType<typeof blocksIn>) {
  const $from = published.resolve(from);
  const $to = published.resolve(to);
  // An end between two blocks belongs to the one before it.
  const last = $to.depth === 0 ? $to.index(0) - 1 : $to.index(0);
  if (last < 0) return { marks: [], after: 0, edited: false };
  const marks: Decoration[] = [];
  let after: number | null = null;
  let edited = false;
  let next: number | null = null;
  for (let index = Math.min($from.index(0), last); index <= last; index++) {
    const found = blockIn(index);
    const block = found === null ? null : live.child(found.at);
    // Something put between two blocks of the passage is in it.
    if (next !== null && found !== null && found.at !== next) edited = true;
    next = found === null ? null : found.at + 1;
    if (found === null || block === null) {
      edited = true;
      continue;
    }
    let start = startOf(live, found.at);
    let end = start + block.nodeSize;
    after = Math.max(after ?? 0, end);
    if (found.twin || !block.eq(published.child(index))) {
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
  return after === null ? null : { marks: edited ? [] : marks, after, edited };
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
            const said = (entity: string) =>
              (remark.parse(entity) as Markdown).children?.[0]?.children?.[0]?.value ?? entity;
            const placed =
              proposed === undefined ? shown.placed : place(ctx.get(parserCtx), read, said, proposed);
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
