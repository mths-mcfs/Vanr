// Pure ProseMirror operations for the wiki editor's BubbleMenu and BlockMenu: safe link validation,
// inline mark inspection and toggling, block conversion (including toggle), duplication, sibling
// reordering, safe deletion, and inserting a new paragraph below a block.
import { toggleMark } from "@milkdown/kit/prose/commands";
import { Fragment, type Node as ProseMirrorNode, type Schema } from "@milkdown/kit/prose/model";
import { type EditorState, Selection, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { openForcedSlashMeta } from "./plugins.ts";

export type InlineMarkKind = "strong" | "emphasis" | "strike_through" | "inlineCode" | "highlight";

export type TurnIntoKind =
  | "paragraph"
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "code"
  | "toggle";

export type SelectionFormatState = {
  from: number;
  to: number;
  inCodeBlock: boolean;
  inToggleSummary: boolean;
  marks: Record<InlineMarkKind | "link", boolean>;
  linkHref: string | null;
  blockKind: TurnIntoKind | null;
  canTurnInto: boolean;
};

export type BlockTarget = {
  pos: number;
  node: ProseMirrorNode;
  parent: ProseMirrorNode;
  index: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canTurnInto: boolean;
  kind: TurnIntoKind | null;
};

// Strip ASCII control chars and whitespace before checking URL schemes so obfuscated payloads like
// `java\tscript:alert(1)` are rejected alongside plain `javascript:`.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of control chars in URLs
const CONTROL_AND_SPACE = /[\u0000-\u0020\u007f]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject raw control characters in URLs
const HAS_CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Validates a link URL from the bubble menu: allows `http://`, `https://`, `mailto:`, relative
 * paths starting with `/` (excluding protocol-relative `//`), and hash anchors `#`. Rejects
 * `javascript:`, `data:`, `vbscript:`, and all other schemes.
 */
export function validateLinkUrl(raw: string): { ok: true; href: string } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "" || HAS_CONTROL.test(trimmed)) return { ok: false };
  const compact = trimmed.replace(CONTROL_AND_SPACE, "");
  if (compact === "") return { ok: false };

  if (trimmed.startsWith("#")) {
    return trimmed.length > 1 ? { ok: true, href: trimmed } : { ok: false };
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || /\s/.test(trimmed)) return { ok: false };
    return { ok: true, href: trimmed };
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (!schemeMatch) return { ok: false };
  const scheme = (schemeMatch[1] ?? "").toLowerCase();
  if (scheme === "mailto") {
    const rest = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    return rest.length > 0 && !/\s/.test(rest) ? { ok: true, href: trimmed } : { ok: false };
  }
  if (scheme !== "http" && scheme !== "https") return { ok: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false };
    if (!parsed.host) return { ok: false };
    return { ok: true, href: trimmed };
  } catch {
    return { ok: false };
  }
}

export function blockKindOf(node: ProseMirrorNode): TurnIntoKind | null {
  switch (node.type.name) {
    case "paragraph":
      return "paragraph";
    case "heading": {
      const level = Number(node.attrs.level);
      if (level === 1) return "h1";
      if (level === 2) return "h2";
      if (level === 3) return "h3";
      return "h3";
    }
    case "bullet_list": {
      const first = node.firstChild;
      if (first?.type.name === "list_item" && first.attrs.checked != null) return "task";
      return "bullet";
    }
    case "ordered_list":
      return "ordered";
    case "blockquote":
      return "quote";
    case "code_block":
      return "code";
    case "toggle":
      return "toggle";
    default:
      return null;
  }
}

const NON_CONVERTIBLE_BLOCKS = new Set(["table", "hr", "image"]);
const WALK_UP_NODES = new Set([
  "toggle_summary",
  "list_item",
  "table_row",
  "table_header_row",
  "table_cell",
  "table_header",
]);

function isBlockContainer(node: ProseMirrorNode): boolean {
  return node.type.name === "doc" || node.type.name === "toggle";
}

function makeTarget(pos: number, node: ProseMirrorNode, parent: ProseMirrorNode, index: number): BlockTarget {
  // Inside a toggle, child 0 is `toggle_summary`, so body blocks start at index 1.
  const minIndex = parent.type.name === "toggle" ? 1 : 0;
  return {
    pos,
    node,
    parent,
    index,
    canMoveUp: index > minIndex,
    canMoveDown: index < parent.childCount - 1,
    canTurnInto: !NON_CONVERTIBLE_BLOCKS.has(node.type.name) && blockKindOf(node) !== null,
    kind: blockKindOf(node),
  };
}

/**
 * Resolves the block targeted by a position (either the hovered block from `BlockProvider` or the
 * current cursor position). Normalizes nested list items, table cells, and toggle summaries to
 * their owning block, while allowing body blocks inside a toggle to be manipulated individually.
 */
export function resolveBlockTarget(state: EditorState, hintPos?: number): BlockTarget | null {
  const { doc } = state;
  if (doc.childCount === 0) return null;
  const rawPos = Math.max(0, Math.min(doc.content.size, hintPos ?? state.selection.$from.pos));

  // Fast path: `hintPos` already sits directly before a block child of `doc` or `toggle`.
  const directNode = doc.nodeAt(rawPos);
  if (directNode?.isBlock && !WALK_UP_NODES.has(directNode.type.name)) {
    const $direct = doc.resolve(rawPos);
    const parent = $direct.parent;
    const index = $direct.index($direct.depth);
    if (isBlockContainer(parent) && !(parent.type.name === "toggle" && index === 0)) {
      return makeTarget(rawPos, directNode, parent, index);
    }
  }

  // Otherwise resolve inside the node and walk up to the closest child of `doc` or `toggle`.
  const insidePos = directNode?.isBlock && rawPos + 1 <= doc.content.size ? rawPos + 1 : rawPos;
  const $pos = doc.resolve(insidePos);

  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth);
    const parent = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    if (!isBlockContainer(parent)) continue;
    if (parent.type.name === "toggle" && index === 0) continue;
    if (WALK_UP_NODES.has(node.type.name)) continue;
    return makeTarget($pos.before(depth), node, parent, index);
  }

  // Fallback to the first top-level block.
  const first = doc.firstChild;
  return first === null ? null : makeTarget(0, first, doc, 0);
}

function hasMarkInRange(state: EditorState, from: number, to: number, markName: string): boolean {
  const markType = state.schema.marks[markName];
  if (!markType) return false;
  if (from === to) {
    const marks = state.storedMarks ?? state.selection.$from.marks();
    return Boolean(markType.isInSet(marks));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

export function getActiveLinkHref(state: EditorState, from: number, to: number): string | null {
  const linkType = state.schema.marks.link;
  if (!linkType) return null;
  let found: string | null = null;
  state.doc.nodesBetween(from, to, (node) => {
    if (found !== null) return false;
    const mark = linkType.isInSet(node.marks);
    if (mark && typeof mark.attrs.href === "string") {
      found = mark.attrs.href;
      return false;
    }
    return true;
  });
  return found;
}

export function inspectSelection(state: EditorState): SelectionFormatState | null {
  const { from, to, empty, $from, $to } = state.selection;
  if (empty) return null;
  const inCodeBlock = $from.parent.type.spec.code === true || $to.parent.type.spec.code === true;
  const inToggleSummary =
    $from.parent.type.name === "toggle_summary" || $to.parent.type.name === "toggle_summary";
  const target = resolveBlockTarget(state, from);
  return {
    from,
    to,
    inCodeBlock,
    inToggleSummary,
    marks: {
      strong: hasMarkInRange(state, from, to, "strong"),
      emphasis: hasMarkInRange(state, from, to, "emphasis"),
      strike_through: hasMarkInRange(state, from, to, "strike_through"),
      inlineCode: hasMarkInRange(state, from, to, "inlineCode"),
      highlight: hasMarkInRange(state, from, to, "highlight"),
      link: hasMarkInRange(state, from, to, "link"),
    },
    linkHref: getActiveLinkHref(state, from, to),
    blockKind: target?.kind ?? null,
    canTurnInto: target?.canTurnInto ?? false,
  };
}

export function toggleInlineMark(view: EditorView, kind: InlineMarkKind): boolean {
  const markType = view.state.schema.marks[kind];
  if (!markType) return false;
  const ok = toggleMark(markType)(view.state, view.dispatch);
  view.focus();
  return ok;
}

export function applyLinkMark(
  view: EditorView,
  rawHref: string,
  range?: { from: number; to: number },
): { ok: true } | { ok: false } {
  const validated = validateLinkUrl(rawHref);
  if (!validated.ok) return { ok: false };
  const linkType = view.state.schema.marks.link;
  if (!linkType) return { ok: false };
  const size = view.state.doc.content.size;
  const from = Math.max(0, Math.min(size, range?.from ?? view.state.selection.from));
  const to = Math.max(from, Math.min(size, range?.to ?? view.state.selection.to));
  if (from === to) return { ok: false };
  const tr = view.state.tr
    .removeMark(from, to, linkType)
    .addMark(from, to, linkType.create({ href: validated.href, title: null }));
  tr.setSelection(TextSelection.create(tr.doc, from, to));
  view.dispatch(tr);
  view.focus();
  return { ok: true };
}

export function removeLinkMark(view: EditorView, range?: { from: number; to: number }): boolean {
  const linkType = view.state.schema.marks.link;
  if (!linkType) return false;
  const size = view.state.doc.content.size;
  const from = Math.max(0, Math.min(size, range?.from ?? view.state.selection.from));
  const to = Math.max(from, Math.min(size, range?.to ?? view.state.selection.to));
  if (from === to) return false;
  const tr = view.state.tr.removeMark(from, to, linkType);
  tr.setSelection(TextSelection.create(tr.doc, from, to));
  view.dispatch(tr);
  view.focus();
  return true;
}

function paragraphFromText(schema: Schema, text: string): ProseMirrorNode {
  const paragraph = schema.nodes.paragraph;
  if (!paragraph) throw new Error("missing paragraph node in schema");
  return text === "" ? paragraph.create() : paragraph.create(null, schema.text(text));
}

function unwrapToBlocks(node: ProseMirrorNode, schema: Schema): ProseMirrorNode[] {
  const paragraph = schema.nodes.paragraph;
  if (!paragraph) return [node];
  switch (node.type.name) {
    case "paragraph":
      return [node];
    case "heading":
      return [paragraph.create(null, node.content)];
    case "code_block":
      return [paragraphFromText(schema, node.textContent)];
    case "blockquote": {
      const blocks: ProseMirrorNode[] = [];
      node.forEach((child) => {
        blocks.push(child);
      });
      return blocks.length > 0 ? blocks : [paragraph.create()];
    }
    case "bullet_list":
    case "ordered_list": {
      const blocks: ProseMirrorNode[] = [];
      node.forEach((item) => {
        item.forEach((child) => {
          blocks.push(child);
        });
      });
      return blocks.length > 0 ? blocks : [paragraph.create()];
    }
    case "toggle": {
      const blocks: ProseMirrorNode[] = [];
      node.forEach((child, _offset, index) => {
        if (index === 0 && child.type.name === "toggle_summary") {
          if (child.textContent !== "") blocks.push(paragraphFromText(schema, child.textContent));
        } else {
          blocks.push(child);
        }
      });
      return blocks.length > 0 ? blocks : [paragraph.create()];
    }
    default:
      return [node];
  }
}

function extractLeadInline(
  node: ProseMirrorNode,
  schema: Schema,
): { inline: Fragment; rest: ProseMirrorNode[] } {
  if (node.type.name === "paragraph" || node.type.name === "heading") {
    return { inline: node.content, rest: [] };
  }
  if (node.type.name === "code_block") {
    return {
      inline: node.textContent === "" ? Fragment.empty : Fragment.from(schema.text(node.textContent)),
      rest: [],
    };
  }
  const blocks = unwrapToBlocks(node, schema);
  const [first, ...rest] = blocks;
  if (first === undefined) return { inline: Fragment.empty, rest: [] };
  if (first.type.name === "paragraph" || first.type.name === "heading") {
    return { inline: first.content, rest };
  }
  const text = first.textContent;
  return { inline: text === "" ? Fragment.empty : Fragment.from(schema.text(text)), rest };
}

function buildList(
  node: ProseMirrorNode,
  schema: Schema,
  kind: "bullet" | "ordered" | "task",
): ProseMirrorNode | null {
  const listType = kind === "ordered" ? schema.nodes.ordered_list : schema.nodes.bullet_list;
  const listItem = schema.nodes.list_item;
  const paragraph = schema.nodes.paragraph;
  if (!listType || !listItem || !paragraph) return null;

  const items: ProseMirrorNode[] = [];
  if (node.type.name === "bullet_list" || node.type.name === "ordered_list") {
    let idx = 0;
    node.forEach((item) => {
      idx += 1;
      const attrs = {
        ...item.attrs,
        listType: kind === "ordered" ? "ordered" : "bullet",
        label: kind === "ordered" ? `${idx}.` : "•",
        spread: false,
        checked:
          kind === "task" ? (typeof item.attrs.checked === "boolean" ? item.attrs.checked : false) : null,
      };
      items.push(listItem.create(attrs, item.content));
    });
  } else {
    const blocks = unwrapToBlocks(node, schema);
    let idx = 0;
    for (const block of blocks) {
      idx += 1;
      const content = block.type.name === "paragraph" ? [block] : [paragraph.create(), block];
      items.push(
        listItem.create(
          {
            listType: kind === "ordered" ? "ordered" : "bullet",
            label: kind === "ordered" ? `${idx}.` : "•",
            spread: false,
            checked: kind === "task" ? false : null,
          },
          content,
        ),
      );
    }
  }
  if (items.length === 0) return null;
  const listAttrs = kind === "ordered" ? { order: 1, spread: false } : { spread: false };
  return listType.create(listAttrs, items);
}

/**
 * Converts the block at `targetPos` into `kind` while preserving inline formatting and keeping the
 * ProseMirror document valid.
 */
export function turnBlockInto(
  view: EditorView,
  targetPos: number,
  kind: TurnIntoKind,
  preserveSelection?: { from: number; to: number },
): boolean {
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null || !target.canTurnInto) return false;
  if (target.kind === kind) {
    view.focus();
    return true;
  }

  const { schema } = view.state;
  const { pos, node } = target;
  let replacement: ProseMirrorNode[] | null = null;

  switch (kind) {
    case "paragraph":
      replacement = unwrapToBlocks(node, schema);
      break;
    case "h1":
    case "h2":
    case "h3": {
      const heading = schema.nodes.heading;
      if (!heading) return false;
      const level = kind === "h1" ? 1 : kind === "h2" ? 2 : 3;
      const { inline, rest } = extractLeadInline(node, schema);
      replacement = [heading.create({ level }, inline), ...rest];
      break;
    }
    case "bullet":
    case "ordered":
    case "task": {
      const list = buildList(node, schema, kind);
      if (list === null) return false;
      replacement = [list];
      break;
    }
    case "quote": {
      const blockquote = schema.nodes.blockquote;
      if (!blockquote) return false;
      const blocks = unwrapToBlocks(node, schema);
      replacement = [blockquote.create(null, blocks)];
      break;
    }
    case "code": {
      const codeBlock = schema.nodes.code_block;
      if (!codeBlock) return false;
      const text = node.textBetween(0, node.content.size, "\n");
      replacement = [codeBlock.create(null, text === "" ? undefined : schema.text(text))];
      break;
    }
    case "toggle": {
      const toggle = schema.nodes.toggle;
      const summary = schema.nodes.toggle_summary;
      if (!toggle || !summary) return false;
      const blocks = unwrapToBlocks(node, schema);
      const [first, ...rest] = blocks;
      const summaryText = first?.textContent ?? "";
      const summaryNode = summary.create(null, summaryText === "" ? undefined : schema.text(summaryText));
      replacement = [toggle.create(null, [summaryNode, ...rest])];
      break;
    }
  }

  if (replacement === null || replacement.length === 0) return false;

  const end = pos + node.nodeSize;
  const tr = view.state.tr.replaceWith(pos, end, Fragment.from(replacement));

  // If converting a single textblock directly from BubbleMenu, keep the highlighted text selected.
  const firstNew = replacement[0];
  if (
    preserveSelection !== undefined &&
    (node.type.name === "paragraph" || node.type.name === "heading") &&
    firstNew !== undefined &&
    (firstNew.type.name === "paragraph" || firstNew.type.name === "heading")
  ) {
    const relFrom = Math.max(0, preserveSelection.from - (pos + 1));
    const relTo = Math.max(relFrom, preserveSelection.to - (pos + 1));
    const maxOffset = firstNew.content.size;
    const nextFrom = pos + 1 + Math.min(relFrom, maxOffset);
    const nextTo = pos + 1 + Math.min(relTo, maxOffset);
    tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo));
  } else {
    const inside = Math.min(pos + 1, tr.doc.content.size);
    tr.setSelection(Selection.near(tr.doc.resolve(inside)));
  }

  view.dispatch(tr);
  view.focus();
  return true;
}

/** Inserts an empty paragraph below the targeted block, focuses it, and opens the `/` menu with zero residual text. */
export function insertParagraphAfterBlock(view: EditorView, targetPos?: number): number | null {
  const target = resolveBlockTarget(view.state, targetPos);
  const paragraph = view.state.schema.nodes.paragraph;
  if (target === null || !paragraph) return null;
  const insertAt = target.pos + target.node.nodeSize;
  const tr = view.state.tr.insert(insertAt, paragraph.create());
  const cursorPos = insertAt + 1;
  tr.setSelection(TextSelection.create(tr.doc, cursorPos));
  tr.setMeta(openForcedSlashMeta.key, openForcedSlashMeta.open(cursorPos));
  view.dispatch(tr);
  view.focus();
  return cursorPos;
}

/** Duplicates the targeted block immediately below it. */
export function duplicateBlock(view: EditorView, targetPos: number): number | null {
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null) return null;
  const insertAt = target.pos + target.node.nodeSize;
  const clone = target.node.copy(target.node.content);
  const tr = view.state.tr.insert(insertAt, clone);
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(insertAt + 1, tr.doc.content.size))));
  view.dispatch(tr);
  view.focus();
  return insertAt;
}

/** Swaps the targeted block with its previous or next sibling and returns its new position. */
export function moveBlock(view: EditorView, targetPos: number, direction: "up" | "down"): number | null {
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null) return null;
  if (direction === "up") {
    if (!target.canMoveUp) return null;
    const prev = target.parent.child(target.index - 1);
    const prevStart = target.pos - prev.nodeSize;
    const tr = view.state.tr.replaceWith(
      prevStart,
      target.pos + target.node.nodeSize,
      Fragment.from([target.node, prev]),
    );
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(prevStart + 1, tr.doc.content.size))));
    view.dispatch(tr);
    return prevStart;
  }
  if (!target.canMoveDown) return null;
  const next = target.parent.child(target.index + 1);
  const nextEnd = target.pos + target.node.nodeSize + next.nodeSize;
  const newPos = target.pos + next.nodeSize;
  const tr = view.state.tr.replaceWith(target.pos, nextEnd, Fragment.from([next, target.node]));
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(newPos + 1, tr.doc.content.size))));
  view.dispatch(tr);
  return newPos;
}

/**
 * Deletes the targeted block safely: if it is the document's only block, replaces it with a valid
 * empty paragraph instead of leaving an invalid empty document.
 */
export function deleteBlock(view: EditorView, targetPos: number): boolean {
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null) return false;
  const paragraph = view.state.schema.nodes.paragraph;
  if (!paragraph) return false;

  const end = target.pos + target.node.nodeSize;
  const tr = view.state.tr;
  if (target.parent === view.state.doc && view.state.doc.childCount === 1) {
    tr.replaceWith(target.pos, end, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, 1));
  } else {
    tr.delete(target.pos, end);
    const nextPos = Math.min(target.pos, tr.doc.content.size);
    tr.setSelection(Selection.near(tr.doc.resolve(nextPos)));
  }
  view.dispatch(tr);
  view.focus();
  return true;
}
