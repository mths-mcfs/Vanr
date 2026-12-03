// The changes agents proposed, shown in the page's own text: a mark on the passage each one replaces and,
// after it, a frame where the screen draws the new text and its Accept and Reject. All of it is
// decoration. The document never holds a proposal and no transaction is refused, so what others type
// keeps arriving, and a decision is the server's to make.
import { parserCtx } from "@milkdown/kit/core";
import type { Node } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { INLINE_RAW } from "@vanr/engine/wiki/milkdown";
import { applyEdits } from "@vanr/engine/wiki-edit";

export type ProposedChange = { key: string; oldStr: string; newStr: string };
/** The published Markdown the changes are on, and the ones still waiting. */
export type Proposed = { body: string; changes: readonly ProposedChange[] };

type Place = { key: string; from: number; to: number };
type Placed = { published: Node; places: readonly Place[] } | null;

type Shown = { placed: Placed; marks: DecorationSet; edited: readonly string[] };

export const proposedKey = new PluginKey<Shown>("wiki-proposed");

/** What makes the Markdown in spite of its letters: the wiki's own snippets, a tag, an address, an entity, a list's mark. */
const SYNTAX = new RegExp(
  `${INLINE_RAW.source}|${/<[^>]*>|\]\([^)]*\)|\[[xX]\]|\w+:\/\/\S+|&#?\w+;|^[ \t>]*(?:\d+[.)]|(?:```|~~~).*)/.source}`,
  "gmu",
);

/** Letters of no alphabet, for the text before a passage and after it. */
const [BEFORE, AFTER] = ["\uE000", "\uE001"];

const WORDS = /[\p{L}\p{N}\p{So}]/u;

/** The text with every letter and digit made `letter`: the same Markdown, of words found nowhere else. */
function masked(text: string, letter: string): string {
  const mask = (words: string) =>
    words.replace(new RegExp(WORDS, "gu"), (each) => letter.repeat(each.length));
  let [out, at] = ["", 0];
  for (const { 0: syntax, index } of text.matchAll(SYNTAX)) {
    out += mask(text.slice(at, index)) + syntax;
    at = index + syntax.length;
  }
  return out + mask(text.slice(at));
}

/** Where the masked words before the passage end and the ones after it start. */
function wordsAround(now: Node): [number, number] {
  let [lowest, highest] = [0, now.content.size];
  now.descendants(({ text = "" }, at) => {
    if (text.includes(BEFORE)) lowest = at + text.lastIndexOf(BEFORE) + 1;
    if (text.includes(AFTER)) highest = Math.min(highest, at + text.indexOf(AFTER));
  });
  return [lowest, highest];
}

/**
 * The part of the published document each change replaces: where the page as it is and the page with the
 * change differ. A change the server would not apply (its passage is gone or repeated) has no place.
 *
 * Text like the passage around it would make the same difference one paragraph on, so the rest of the page
 * is masked: the two can only differ in the passage itself.
 */
function place(parse: (markdown: string) => Node, { body, changes }: Proposed): Placed {
  if (changes.length === 0) return null;
  const published = parse(body);
  const places = changes.flatMap(({ key, oldStr, newStr }) => {
    const edited = applyEdits(body, [{ oldStr, newStr }]);
    if (!edited.ok) return [];
    const at = body.indexOf(oldStr);
    const [before, after] = [
      masked(body.slice(0, at), BEFORE),
      masked(body.slice(at + oldStr.length), AFTER),
    ];
    let [now, next] = [parse(before + oldStr + after), parse(before + newStr + after)];
    // Masked Markdown that reads as another structure can't tell places in the page's own.
    if (now.content.size !== published.content.size) [now, next] = [published, parse(edited.text)];
    const start = now.content.findDiffStart(next.content);
    const end = now.content.findDiffEnd(next.content);
    if (start === null || end === null) return [];
    // What is the same on both sides of the change is counted from both ends, so the change is as much
    // anywhere along it: there, it is the one that takes whole blocks.
    const repeated = Math.max(0, start - Math.min(end.a, end.b));
    let from = start;
    for (let each = start; each >= start - repeated; each--)
      if (published.resolve(each).depth < published.resolve(from).depth) from = each;
    // Two lists the change brings together are numbered and spaced anew, which is no change to the words of
    // the one beside it: the change stays between the words around the passage.
    const [lowest, highest] = wordsAround(now);
    let to = Math.min(end.a + repeated - (start - from), highest);
    from = Math.min(Math.max(from, lowest), to);
    const [$from, $to] = [published.resolve(from), published.resolve(to)];
    const closes = $from.depth === 0 ? from : $from.after(1);
    const opens = $to.depth === 0 ? to : $to.before(1);
    const bare = (start: number, end: number) => !WORDS.test(published.textBetween(start, end, "", "0"));
    if (from < opens && bare(opens, to)) to = opens;
    if (closes <= to && bare(from, closes)) from = closes;
    return [{ key, from, to }];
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
            const placed = proposed === undefined ? shown.placed : place(ctx.get(parserCtx), proposed);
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
