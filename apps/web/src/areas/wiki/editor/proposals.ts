import { parserCtx, remarkCtx } from "@milkdown/kit/core";
import type { Node, ResolvedPos } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { applyEdits } from "@vanr/engine/wiki-edit";

export type ProposedChange = { key: string; oldStr: string; newStr: string };
export type Proposed = { body: string; changes: readonly ProposedChange[] };

type Place = { key: string; from: number; to: number; first: number; last: number };
type Placed = { published: Node; places: readonly Place[] } | null;

type Shown = { placed: Placed; marks: DecorationSet; edited: readonly string[] };

export const proposedKey = new PluginKey<Shown>("wiki-proposed");

export type Markdown = {
  type: string;
  value?: string;
  children?: Markdown[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};
type Piece = { start: number; end: number; from: number; to: number; children: Piece[]; ends?: number[] };

type Source = { body: string; entities: ReadonlyMap<string, string>; limit: number; summary?: boolean };

const characters = new Intl.Segmenter();
const SUMMARY_ENTITIES = new Map<string, string>([
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&amp;", "&"],
]);

/** UTF-16 unit end offsets in Markdown from `at`; null if text diverges. */
function endsOf(
  text: string,
  body: string,
  at: number,
  entities?: Source["entities"],
  summary = false,
): number[] | null {
  const ends: number[] = [];
  const next = summary
    ? /&(?:lt|gt|amp);|./suy
    : entities === undefined
      ? /./suy
      : /\\[!-/:-@[-`{-~]|&#?\w+;|./suy;
  next.lastIndex = at;
  while (ends.length < text.length) {
    const raw = next.exec(body)?.[0];
    if (raw === undefined) return null;
    const said = summary
      ? (SUMMARY_ENTITIES.get(raw) ?? raw)
      : (entities?.get(raw) ?? raw.replace(/^\\(?=.)/, ""));
    if (!text.startsWith(said, ends.length)) return null;
    // One that is no entity is read as it is written.
    const literal = said.length > 1 && said === raw ? next.lastIndex - raw.length + 1 : null;
    for (let unit = 0; unit < said.length; unit++)
      ends.push(literal === null ? next.lastIndex : literal + unit);
  }
  for (const { index, segment } of characters.segment(text)) {
    const till = index + segment.length;
    ends.fill(ends[till - 1] ?? at, index, till);
  }
  return ends;
}

/** Maps a Markdown node onto ProseMirror positions, matching split text by next occurrence after `cursor`. */
function pieceOf(md: Markdown, source: Source, cursor: number, from: number, node: Node | null): Piece {
  const { body, entities, summary = false } = source;
  const limit = md.position?.end.offset ?? source.limit;
  const raw = md.value ?? "\n";
  const text = md.type === "text";
  let start = md.position?.start.offset ?? cursor;
  let end = md.position?.end.offset ?? cursor;
  let ends: number[] | null = null;
  if (text || (md.children === undefined && md.position === undefined)) {
    for (let at = start; ends === null && at < limit; at++) {
      if (body[at] !== raw[0] && (summary || body[at] !== "\\") && body[at] !== "&") continue;
      // Toggle summaries decode only <, >, &; wiki_raw holds its Markdown verbatim.
      ends = summary
        ? endsOf(raw, body, at, undefined, true)
        : ((text ? null : endsOf(raw, body, at)) ?? endsOf(raw, body, at, entities));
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
  const childSummary = summary || md.type === "wikiToggleSummary";
  for (const [index, child] of (md.children ?? []).entries()) {
    const block = inner === null || inner.isTextblock ? null : inner.maybeChild(index + blank);
    const piece = pieceOf(child, { body, entities, limit, summary: childSummary }, at, to, block);
    children.push(piece);
    [at, to] = [piece.end, piece.to];
  }
  if (md.position === undefined && children[0] !== undefined) [start, end] = [children[0].start, at];
  if (md.type === "code" || md.type === "inlineCode") {
    // Code lines skip quote/list/indent prefixes; fenced blocks skip the opening fence and inline code skips backticks/padding.
    const block = md.type === "code";
    const fenced = block && /^(```|~~~)/.test(body.slice(start, start + 3));
    const ticks = block ? 0 : (/^`+/.exec(body.slice(start, end))?.[0].length ?? 0);
    const open = start + ticks;
    const close = end - ticks;
    const inner = ticks > 0 && close > open ? body.slice(open, close) : "";
    const padded =
      ticks > 0 &&
      inner.length >= 2 &&
      body[open] === " " &&
      /[ \n\r]$/.test(inner) &&
      /[^ \n\r]/.test(inner);
    let [till, place] = [
      block ? Math.max(fenced ? body.indexOf("\n", start) : -1, start - 1) : open + (padded ? 1 : 0) - 1,
      to,
    ];
    for (const [n, line] of raw.split("\n").entries()) {
      if (n > 0) children.push({ start: till, end: till + 1, from: place, to: ++place, children: [] });
      const next = body.indexOf("\n", till + 1);
      const cr = next !== -1 && body[next - 1] === "\r" && !line.endsWith("\r") ? 1 : 0;
      const inside = block
        ? (next === -1 ? body.length : next - cr) - line.length
        : body.indexOf(line, till + 1);
      const ends = inside === -1 ? null : endsOf(line, body, inside);
      till = inside + line.length;
      if (ends === null || till > close) {
        children.length = 0;
        break;
      }
      children.push({ start: inside, end: till, from: place, to: place + line.length, children: [], ends });
      place += line.length;
    }
    to += raw.length;
  } else if (md.children === undefined && node === null) to += text ? raw.length : 1;
  if (node === null)
    return { start, end, from, to, children, ends: text && ends !== null ? ends : undefined };
  // A node the two trees have differently is one piece.
  const alike = to + (inner === node ? 1 : 2) === from + node.nodeSize;
  return { start, end, from, to: from + node.nodeSize, children: alike ? children : [] };
}

function firstOf(piece: Piece, start: number, end: number): number {
  if (start <= piece.start) return piece.from;
  if (start >= piece.end) return piece.to;
  const child = piece.children.find((each) => each.end > start);
  if (child !== undefined) return firstOf(child, start, end);
  // Its own syntax after the rest, as a link's address: a change to it is one to the whole.
  if (piece.children.length > 0) return end > piece.end ? piece.to : piece.from;
  return piece.from + Math.max(piece.ends?.findIndex((each) => each > start) ?? 0, 0);
}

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

/** Diff trimmed of shared ends; prefers whole lines or words when ambiguous. */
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

export const blockBefore = ($at: ResolvedPos) => ($at.depth === 0 ? $at.index(0) - 1 : $at.index(0));

export type MarkdownDocMap = {
  published: Node;
  rangeOf: (start: number, end: number) => { from: number; to: number; first: number; last: number } | null;
};

export function mapPublishedMarkdown(
  parse: (markdown: string) => Node,
  read: (markdown: string) => Markdown,
  said: (entity: string) => string,
  body: string,
): MarkdownDocMap {
  const published = parse(body);
  const entities = new Map([...new Set(body.match(/&#?\w+;/g))].map((each) => [each, said(each)]));
  const page = pieceOf(read(body), { body, entities, limit: body.length }, 0, -1, published);
  if (page.children.length === 0) return { published, rangeOf: () => null };
  const size = published.content.size;
  const at = (position: number) => published.resolve(Math.min(Math.max(position, 0), size));
  return {
    published,
    rangeOf(start, end) {
      if (start < 0 || end <= start || end > body.length) return null;
      let to = at(lastOf(page, start, end)).pos;
      let from = Math.min(at(firstOf(page, start, end)).pos, to);
      // Both ends as deep as the deeper one: an item's only paragraph, and not the rest of its list.
      while (at(to).depth < at(from).depth && at(to).nodeBefore?.isLeaf === false) to--;
      while (at(from).depth < at(to).depth && at(from).nodeAfter?.isLeaf === false) from++;
      const only = at(from).nodeAfter;
      if (only?.isTextblock && from + only.nodeSize === to) [from, to] = [from + 1, to - 1];
      if (from >= to) return null;
      const first = at(from).index(0);
      const last = Math.max(blockBefore(at(to)), first);
      return { from, to, first, last };
    },
  };
}

/** Published doc range per change; omits missing or repeated passages. */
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
    const named = body.indexOf(change.oldStr);
    const till = named + change.oldStr.length;
    const { start, end, inserted } = narrowed(body, named, change);
    const size = published.content.size;
    const at = (position: number) => published.resolve(Math.min(Math.max(position, 0), size));
    let to = at(lastOf(page, start, end)).pos;
    let from = Math.min(at(firstOf(page, start, end)).pos, to);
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
    const first = Math.min(at(firstOf(page, named, till)).index(0), at(from).index(0));
    const last = Math.max(blockBefore(at(lastOf(page, named, till))), blockBefore(at(to)), first);
    return [{ key: change.key, from, to, first, last }];
  });
  return { published, places };
}

const sayings = new WeakMap<Node, string>();
function sayingOf(block: Node): string {
  const saying = sayings.get(block) ?? JSON.stringify(block);
  sayings.set(block, saying);
  return saying;
}

const MOST_PAIRS = 200_000;

/** Finds published blocks [first..last] in the live doc; returns sure=false for single-block fallback, null if gone. */
export function finder(published: Node, live: Node) {
  if (published.eq(live))
    return (_first: number, _last: number, target: number) => ({ at: target, sure: true });
  // A start and an end no block is equal to, so a block is at its index plus one.
  const [was = [], now = []] = [published, live].map((doc) => [
    "start",
    ...doc.children.map(sayingOf),
    "end",
  ]);
  const placesIn = (all: string[]) => {
    const places = new Map<string, number[]>();
    for (const [at, each] of all.entries()) {
      const same = places.get(each);
      if (same === undefined) places.set(each, [at]);
      else same.push(at);
    }
    return (each = "") => places.get(each) ?? [];
  };
  const [inWas, inNow] = [placesIn(was), placesIn(now)];
  // Which of its equals each block was, counted from the top.
  const counted = new Map<string, number>();
  const orders = was.map((each) => {
    const order = counted.get(each) ?? 0;
    counted.set(each, order + 1);
    return order;
  });
  const single = (each?: string) => inWas(each).length === 1 && inNow(each).length === 1;
  return (first: number, last: number, target: number) => {
    const passage = was.slice(first + 1, last + 2);
    const [start = 0] = inNow(passage[0]);
    if (passage.every((each, n) => single(each) && now[start + n] === each))
      return { at: start - 1 + target - first, sure: true };

    // Surviving candidate placements keyed by start offset: kept blocks, surety, and duplicate-rank match.
    const left = new Map<number, { kept: number[]; known: boolean; same: boolean }>();
    let pairs = 0;
    for (const [n, each] of passage.entries()) {
      const [before, after] = [inWas(each), inNow(each)];
      if (after.length > 1) pairs += after.length;
      // The first of its equal blocks tell the place well enough, with all that have no equal.
      if (after.length > 1 && pairs > MOST_PAIRS) continue;
      const order = orders[first + 1 + n];
      for (const [index, at] of after.entries()) {
        const part = left.get(at - n) ?? { kept: [], known: false, same: false };
        left.set(at - n, part);
        part.kept.push(n);
        part.known ||= after.length >= before.length;
        part.same ||= index === order;
      }
    }
    // The place with most of its blocks, and then with what was around it.
    const [above, below] = [was[first], was[last + 2]];
    let [best, most] = [0, 0];
    for (const [at, { kept, known, same }] of left) {
      const follows = now[at - 1] === above;
      const leads = now[at + passage.length] === below;
      // Else it may be only an equal of a block that is gone.
      const own =
        known || kept.length === passage.length || (follows && single(above)) || (leads && single(below));
      const score = kept.length * 4 + Number(follows) + Number(leads) + Number(same);
      if (!own || score < most) continue;
      const after = at + (kept.findLast((n) => n <= target - first) ?? kept[0] ?? 0);
      if (score > most || after > best) best = after;
      most = score;
    }
    return most === 0 ? null : { at: best - 1, sure: false };
  };
}

export const startOf = (doc: Node, index: number) => {
  let at = 0;
  for (let before = 0; before < index; before++) at += doc.child(before).nodeSize;
  return at;
};

function locate(live: Node, published: Node, place: Place, find: ReturnType<typeof finder>) {
  const { from, to, first, last } = place;
  const $from = published.resolve(from);
  const $to = published.resolve(to);
  const target = blockBefore($to);
  const found = find(first, last, target);
  if (found === null) return null;
  let after = startOf(live, found.at + 1);
  if (!found.sure) return { marks: [], after, edited: true };
  const shift = after - startOf(published, target + 1);
  const marks: Decoration[] = [];
  for (let index = $from.index(0); index <= target; index++) {
    let start = startOf(published, index) + shift;
    let end = start + published.child(index).nodeSize;
    const [cut, till] = [Math.max(start, from + shift), Math.min(end, to + shift)];
    if (cut < till) marks.push(Decoration.inline(cut, till, { class: "wiki-proposed__old" }));
    // Inside a list or a quote the passage is its paragraph; a table is marked whole.
    if ($from.sameParent($to) && $to.parent.isTextblock && !/^table/.test($to.node(-1).type.name)) {
      start = $to.before() + shift;
      end = $to.after() + shift;
      after = end;
    }
    marks.push(Decoration.node(start, end, { class: "wiki-proposed__passage" }));
  }
  return { marks, after, edited: false };
}

function decorate(live: Node, placed: Placed, host: (key: string) => HTMLElement): Shown {
  if (placed === null) return { placed, marks: DecorationSet.empty, edited: [] };
  const find = finder(placed.published, live);
  const edited: string[] = [];
  const marks = DecorationSet.create(
    live,
    placed.places.flatMap((each) => {
      const found = locate(live, placed.published, each, find);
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
