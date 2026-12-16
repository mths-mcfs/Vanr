// Pure ProseMirror operations for the wiki editor's BubbleMenu and BlockMenu: safe link validation,
// inline mark inspection and toggling, lossless block conversion (including toggle and nested
// blocks), duplication, sibling reordering with selection preservation, safe deletion, and
// inserting a new paragraph below a block.
import { toggleMark } from "@milkdown/kit/prose/commands";
import { Fragment, type Mark, type Node as ProseMirrorNode, type Schema } from "@milkdown/kit/prose/model";
import { type EditorState, Selection, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { formatWikiMention, isValidMentionId, isWikiMentionKind } from "@vanr/engine/wiki/mentions";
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

export const ALL_TURN_INTO_KINDS: readonly TurnIntoKind[] = [
  "paragraph",
  "h1",
  "h2",
  "h3",
  "bullet",
  "ordered",
  "task",
  "quote",
  "code",
  "toggle",
];

export type RelativeTextSelection = { relFrom: number; relTo: number };

export type SelectionFormatState = {
  from: number;
  to: number;
  inCodeBlock: boolean;
  inToggleSummary: boolean;
  marks: Record<InlineMarkKind | "link", boolean>;
  linkHref: string | null;
  blockKind: TurnIntoKind | null;
  canTurnInto: boolean;
  allowedTurnInto: ReadonlySet<TurnIntoKind>;
};

export type BlockTarget = {
  pos: number;
  node: ProseMirrorNode;
  parent: ProseMirrorNode;
  /** Start position of `parent` in the document (`0` when `parent` is `doc`). */
  parentPos: number;
  index: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canTurnInto: boolean;
  allowedTurnInto: ReadonlySet<TurnIntoKind>;
  kind: TurnIntoKind | null;
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0, DEL, and C1 control characters in URLs
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const HAS_WHITESPACE = /\s/;
const SAFE_ORIGIN = "https://vanr.invalid";

/**
 * Validates a link URL from the bubble menu: allows explicit `http://` / `https://`, `mailto:`,
 * root-relative paths starting with `/` (rejecting `//` and `/\`), and `#` hash anchors. Rejects
 * control characters, internal whitespace, `javascript:`, `data:`, `vbscript:`, and all other
 * schemes. Always returns the exact validated `trimmed` string.
 */
export function validateLinkUrl(raw: string): { ok: true; href: string } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === "" || HAS_CONTROL.test(trimmed) || HAS_WHITESPACE.test(trimmed)) return { ok: false };

  if (trimmed.startsWith("#")) {
    return trimmed.length > 1 ? { ok: true, href: trimmed } : { ok: false };
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.includes("\\")) {
      return { ok: false };
    }
    try {
      const resolved = new URL(trimmed, SAFE_ORIGIN);
      if (resolved.origin !== SAFE_ORIGIN) return { ok: false };
      return { ok: true, href: trimmed };
    } catch {
      return { ok: false };
    }
  }

  if (/^mailto:[^\s]+$/i.test(trimmed)) {
    const rest = trimmed.slice(7);
    return rest.length > 0 ? { ok: true, href: trimmed } : { ok: false };
  }

  if (!/^https?:\/\//i.test(trimmed)) return { ok: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false };
    if (!parsed.host) return { ok: false };
    return { ok: true, href: trimmed };
  } catch {
    return { ok: false };
  }
}

export function blockKindOf(node: ProseMirrorNode, parent?: ProseMirrorNode): TurnIntoKind | null {
  switch (node.type.name) {
    case "paragraph":
      return "paragraph";
    case "heading": {
      const level = Number(node.attrs.level);
      if (level === 1) return "h1";
      if (level === 2) return "h2";
      if (level === 3) return "h3";
      // H4-H6 do not match H1-H3 so converting them to H3 is never treated as a no-op.
      return null;
    }
    case "bullet_list": {
      const first = node.firstChild;
      if (first?.type.name === "list_item" && first.attrs.checked != null) return "task";
      return "bullet";
    }
    case "ordered_list":
      return "ordered";
    case "list_item": {
      if (node.attrs.checked != null) return "task";
      if (parent?.type.name === "ordered_list") return "ordered";
      return "bullet";
    }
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
const WALK_UP_ONLY_NODES = new Set([
  "toggle_summary",
  "table_row",
  "table_header_row",
  "table_cell",
  "table_header",
]);

function isBlockContainer(node: ProseMirrorNode): boolean {
  const name = node.type.name;
  return (
    name === "doc" ||
    name === "toggle" ||
    name === "blockquote" ||
    name === "bullet_list" ||
    name === "ordered_list" ||
    name === "list_item"
  );
}

function isSimpleTextblock(node: ProseMirrorNode): boolean {
  return node.type.name === "paragraph" || node.type.name === "heading";
}

function textblockHasVisibleContent(node: ProseMirrorNode): boolean {
  if (node.content.size === 0) return false;
  let visible = false;
  node.forEach((child) => {
    if (visible) return;
    if (child.isText) {
      if ((child.text ?? "").trim() !== "") visible = true;
    } else if (child.type.name !== "hardbreak") {
      visible = true;
    }
  });
  return visible;
}

function hasDescendantType(node: ProseMirrorNode, names: ReadonlySet<string>): boolean {
  let found = false;
  node.descendants((child) => {
    if (found) return false;
    if (names.has(child.type.name)) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

const STRUCTURAL_INCOMPATIBLE_FOR_TEXT = new Set([
  "table",
  "hr",
  "bullet_list",
  "ordered_list",
  "code_block",
  "blockquote",
  "toggle",
]);
const STRUCTURAL_INCOMPATIBLE_FOR_CODE = new Set(["table", "hr"]);

/** Returns whether `node` can be converted to `kind` without destructively flattening incompatible structure. */
export function canConvertBlockTo(node: ProseMirrorNode, kind: TurnIntoKind): boolean {
  const name = node.type.name;
  if (NON_CONVERTIBLE_BLOCKS.has(name)) return false;

  if (name === "paragraph" || name === "heading") {
    if (kind === "task") return textblockHasVisibleContent(node);
    return true;
  }

  if (name === "code_block") {
    if (kind === "task") return node.textContent.trim() !== "";
    if (kind === "bullet" || kind === "ordered") return node.textContent.trim() !== "";
    return true;
  }

  if (name === "blockquote") {
    if (kind === "quote" || kind === "paragraph") return true;
    const children: ProseMirrorNode[] = [];
    node.forEach((child) => {
      children.push(child);
    });
    const allSimple = children.length > 0 && children.every(isSimpleTextblock);
    if (kind === "h1" || kind === "h2" || kind === "h3") {
      return allSimple && !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_TEXT);
    }
    if (kind === "task") {
      return allSimple && children.some(textblockHasVisibleContent);
    }
    if (kind === "bullet" || kind === "ordered") {
      return allSimple;
    }
    if (kind === "code") {
      return allSimple && !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE);
    }
    if (kind === "toggle") {
      return children.length > 0 && isSimpleTextblock(children[0] as ProseMirrorNode);
    }
    return false;
  }

  if (name === "bullet_list" || name === "ordered_list") {
    if (kind === "bullet" || kind === "ordered" || kind === "paragraph" || kind === "quote") {
      return true;
    }
    const items: ProseMirrorNode[] = [];
    node.forEach((item) => {
      items.push(item);
    });
    if (kind === "task") {
      return items.every((item) => item.firstChild !== null && textblockHasVisibleContent(item.firstChild));
    }
    const firstItemFirstChild = items[0]?.firstChild ?? null;
    if (kind === "h1" || kind === "h2" || kind === "h3") {
      return (
        firstItemFirstChild !== null &&
        isSimpleTextblock(firstItemFirstChild) &&
        !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE)
      );
    }
    if (kind === "code") {
      return !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE);
    }
    if (kind === "toggle") {
      return firstItemFirstChild !== null && isSimpleTextblock(firstItemFirstChild);
    }
    return false;
  }

  if (name === "list_item") {
    if (kind === "bullet" || kind === "ordered" || kind === "paragraph" || kind === "quote") {
      return true;
    }
    const firstChild = node.firstChild;
    if (kind === "task") {
      return firstChild !== null && textblockHasVisibleContent(firstChild);
    }
    if (kind === "h1" || kind === "h2" || kind === "h3") {
      return (
        firstChild !== null &&
        isSimpleTextblock(firstChild) &&
        !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE)
      );
    }
    if (kind === "code") {
      return !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE);
    }
    if (kind === "toggle") {
      return firstChild !== null && isSimpleTextblock(firstChild);
    }
    return false;
  }

  if (name === "toggle") {
    const summaryText =
      node.firstChild?.type.name === "toggle_summary" ? node.firstChild.textContent.trim() : "";
    if (kind === "toggle" || kind === "paragraph" || kind === "quote") {
      return true;
    }
    if (kind === "h1" || kind === "h2" || kind === "h3") {
      // Never skip an empty toggle summary and flatten body blocks (tables/lists) into a heading.
      return summaryText !== "";
    }
    const bodyBlocks: ProseMirrorNode[] = [];
    node.forEach((child, _offset, index) => {
      if (index > 0) bodyBlocks.push(child);
    });
    if (kind === "task") {
      return (
        bodyBlocks.every(isSimpleTextblock) &&
        (summaryText !== "" || bodyBlocks.some(textblockHasVisibleContent))
      );
    }
    if (kind === "bullet" || kind === "ordered") {
      return bodyBlocks.every(isSimpleTextblock) && (summaryText !== "" || bodyBlocks.length > 0);
    }
    if (kind === "code") {
      return !hasDescendantType(node, STRUCTURAL_INCOMPATIBLE_FOR_CODE);
    }
    return false;
  }

  return false;
}

export function allowedTurnIntoFor(node: ProseMirrorNode): ReadonlySet<TurnIntoKind> {
  const allowed = new Set<TurnIntoKind>();
  for (const kind of ALL_TURN_INTO_KINDS) {
    if (canConvertBlockTo(node, kind)) allowed.add(kind);
  }
  return allowed;
}

function makeTarget(
  pos: number,
  node: ProseMirrorNode,
  parent: ProseMirrorNode,
  parentPos: number,
  index: number,
): BlockTarget {
  // Inside a toggle or list_item, child 0 is `toggle_summary` or the item's main paragraph, so
  // movable nested blocks start at index 1.
  const minIndex = parent.type.name === "toggle" || parent.type.name === "list_item" ? 1 : 0;
  const allowedTurnInto = allowedTurnIntoFor(node);
  return {
    pos,
    node,
    parent,
    parentPos,
    index,
    canMoveUp: index > minIndex,
    canMoveDown: index < parent.childCount - 1,
    canTurnInto: allowedTurnInto.size > 0,
    allowedTurnInto,
    kind: blockKindOf(node, parent),
  };
}

/**
 * Resolves the block targeted by a position (either the hovered block from `BlockProvider` or the
 * current cursor position). Preserves nested targets (`list_item` in a multi-item list, nested
 * sublist/block inside a `list_item`, `paragraph` in a multi-block `blockquote`, body block in a
 * `toggle`) while promoting single-child wrappers (`blockquote` or list with 1 child) to the
 * container itself.
 */
export function resolveBlockTarget(state: EditorState, hintPos?: number): BlockTarget | null {
  const { doc } = state;
  if (doc.childCount === 0) return null;
  const rawPos = Math.max(0, Math.min(doc.content.size, hintPos ?? state.selection.$from.pos));

  // Fast path: `hintPos` already sits directly before a targetable block child of a container.
  const directNode = doc.nodeAt(rawPos);
  if (directNode?.isBlock && !WALK_UP_ONLY_NODES.has(directNode.type.name)) {
    const $direct = doc.resolve(rawPos);
    const parent = $direct.parent;
    const index = $direct.index($direct.depth);
    const parentPos = $direct.depth === 0 ? 0 : $direct.before($direct.depth);
    if (
      isBlockContainer(parent) &&
      !((parent.type.name === "toggle" || parent.type.name === "list_item") && index === 0) &&
      !(
        (parent.type.name === "bullet_list" ||
          parent.type.name === "ordered_list" ||
          parent.type.name === "blockquote") &&
        parent.childCount === 1
      )
    ) {
      return makeTarget(rawPos, directNode, parent, parentPos, index);
    }
  }

  // Otherwise resolve inside the node and walk up to the closest targetable child of a container.
  const insidePos = directNode?.isBlock && rawPos + 1 <= doc.content.size ? rawPos + 1 : rawPos;
  const $pos = doc.resolve(insidePos);

  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth);
    const parent = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    if (!isBlockContainer(parent)) continue;
    if ((parent.type.name === "toggle" || parent.type.name === "list_item") && index === 0) continue;
    if (WALK_UP_ONLY_NODES.has(node.type.name)) continue;
    if (
      (parent.type.name === "bullet_list" ||
        parent.type.name === "ordered_list" ||
        parent.type.name === "blockquote") &&
      parent.childCount === 1
    ) {
      continue;
    }
    const parentPos = depth - 1 === 0 ? 0 : $pos.before(depth - 1);
    return makeTarget($pos.before(depth), node, parent, parentPos, index);
  }

  const first = doc.firstChild;
  return first === null ? null : makeTarget(0, first, doc, 0, 0);
}

/** Resolves the enclosing block that can accept a sibling `paragraph` (child of `doc` or `toggle`). */
function resolveParagraphHostTarget(state: EditorState, hintPos?: number): BlockTarget | null {
  const { doc } = state;
  if (doc.childCount === 0) return null;
  const rawPos = Math.max(0, Math.min(doc.content.size, hintPos ?? state.selection.$from.pos));
  const directNode = doc.nodeAt(rawPos);
  if (directNode?.isBlock && !WALK_UP_ONLY_NODES.has(directNode.type.name)) {
    const $direct = doc.resolve(rawPos);
    const parent = $direct.parent;
    const index = $direct.index($direct.depth);
    const parentPos = $direct.depth === 0 ? 0 : $direct.before($direct.depth);
    if (
      (parent.type.name === "doc" || parent.type.name === "toggle") &&
      !(parent.type.name === "toggle" && index === 0)
    ) {
      return makeTarget(rawPos, directNode, parent, parentPos, index);
    }
  }
  const insidePos = directNode?.isBlock && rawPos + 1 <= doc.content.size ? rawPos + 1 : rawPos;
  const $pos = doc.resolve(insidePos);
  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth);
    const parent = $pos.node(depth - 1);
    const index = $pos.index(depth - 1);
    if (parent.type.name !== "doc" && parent.type.name !== "toggle") continue;
    if (parent.type.name === "toggle" && index === 0) continue;
    if (WALK_UP_ONLY_NODES.has(node.type.name)) continue;
    const parentPos = depth - 1 === 0 ? 0 : $pos.before(depth - 1);
    return makeTarget($pos.before(depth), node, parent, parentPos, index);
  }
  const first = doc.firstChild;
  return first === null ? null : makeTarget(0, first, doc, 0, 0);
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
  const { selection } = state;
  // Strictly restrict BubbleMenu inspection to non-empty TextSelection (never NodeSelection).
  if (!(selection instanceof TextSelection) || selection.empty) return null;
  const { from, to, $from, $to } = selection;
  const inCodeBlock = $from.parent.type.spec.code === true || $to.parent.type.spec.code === true;
  const inToggleSummary =
    $from.parent.type.name === "toggle_summary" || $to.parent.type.name === "toggle_summary";
  const target = resolveBlockTarget(state, from);
  const allowedTurnInto = target?.allowedTurnInto ?? new Set<TurnIntoKind>();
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
    allowedTurnInto,
  };
}

export function toggleInlineMark(view: EditorView, kind: InlineMarkKind): boolean {
  if (!view.editable) return false;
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
  if (!view.editable) return { ok: false };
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
  if (!view.editable) return false;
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

function escapeMarkdownAlt(alt: string): string {
  return alt
    .replace(/([\\[\]])/g, "\\$1")
    .replace(/&/g, "&amp;")
    .replace(/\r\n|\r|\n/g, "&#10;");
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function formatMarkdownDestination(dest: string): string {
  // CommonMark bare destinations cannot contain whitespace, ASCII control chars, `<`, `>`, `\`,
  // or unbalanced parentheses; wrap in `<...>` and escape `\`, `<`, `>` when any apply.
  const needsAngleBrackets =
    dest === "" ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: CommonMark forbids ASCII control chars in bare destinations
    /[\u0000-\u0020\u007f]/.test(dest) ||
    /\s/.test(dest) ||
    dest.includes("<") ||
    dest.includes(">") ||
    dest.includes("\\") ||
    !hasBalancedParens(dest);
  if (!needsAngleBrackets) return dest;
  const escaped = dest.replace(/([\\<>])/g, "\\$1").replace(/\r\n|\r|\n/g, "%0A");
  return `<${escaped}>`;
}

function escapeMarkdownTitle(title: string): string {
  return title
    .replace(/([\\"])/g, "\\$1")
    .replace(/&/g, "&amp;")
    .replace(/\r\n|\r|\n/g, "&#10;");
}

function formatMarkdownImage(src: string, alt: string, title: string): string {
  if (src === "" && title === "") return alt;
  const escapedAlt = escapeMarkdownAlt(alt);
  const dest = formatMarkdownDestination(src);
  const titlePart = title !== "" ? ` "${escapeMarkdownTitle(title)}"` : "";
  return `![${escapedAlt}](${dest}${titlePart})`;
}

function atomLeafText(leaf: ProseMirrorNode): string {
  switch (leaf.type.name) {
    case "wiki_link":
    case "wiki_raw":
      return String(leaf.attrs.raw ?? "");
    case "wiki_mention": {
      const kind = String(leaf.attrs.kind ?? "");
      const id = String(leaf.attrs.id ?? "");
      return isWikiMentionKind(kind) && isValidMentionId(id) ? formatWikiMention({ kind, id }) : "";
    }
    case "hardbreak":
      return "\n";
    case "image": {
      const src = String(leaf.attrs.src ?? "");
      const alt = String(leaf.attrs.alt ?? "");
      const title = typeof leaf.attrs.title === "string" ? leaf.attrs.title : "";
      return formatMarkdownImage(src, alt, title);
    }
    default:
      return leaf.textContent;
  }
}

function markDelimiters(mark: Mark): [string, string] | null {
  switch (mark.type.name) {
    case "strong":
      return ["**", "**"];
    case "emphasis":
      return ["*", "*"];
    case "strike_through":
      return ["~~", "~~"];
    case "highlight":
      return ["==", "=="];
    case "inlineCode":
      return ["`", "`"];
    case "link": {
      const href = String(mark.attrs.href ?? "");
      const title = typeof mark.attrs.title === "string" ? mark.attrs.title : "";
      const dest = formatMarkdownDestination(href);
      const titlePart = title !== "" ? ` "${escapeMarkdownTitle(title)}"` : "";
      return ["[", `](${dest}${titlePart})`];
    }
    default:
      return null;
  }
}

/**
 * Serializes inline content of a textblock into Markdown text preserving inline atoms (`wiki_link`,
 * `wiki_mention`, `wiki_raw`, `image`) and active marks (`strong`, `emphasis`, `strike_through`,
 * `highlight`, `inlineCode`, `link`).
 */
function serializeInlineToMarkdown(node: ProseMirrorNode, preserveMarks: boolean): string {
  const out: string[] = [];
  const active: Mark[] = [];

  const closeFrom = (index: number) => {
    for (let i = active.length - 1; i >= index; i--) {
      const m = active[i];
      if (!m) continue;
      const delim = markDelimiters(m);
      if (delim !== null) out.push(delim[1]);
    }
    active.length = index;
  };

  node.forEach((child) => {
    const nextMarks = preserveMarks && child.isText ? child.marks : [];
    let common = 0;
    while (common < active.length && common < nextMarks.length) {
      const a = active[common];
      const b = nextMarks[common];
      if (!a || !b || !a.eq(b)) break;
      common += 1;
    }
    closeFrom(common);
    for (let i = common; i < nextMarks.length; i++) {
      const m = nextMarks[i];
      if (!m) continue;
      const delim = markDelimiters(m);
      if (delim !== null) {
        out.push(delim[0]);
        active.push(m);
      }
    }
    if (child.isText) {
      out.push(child.text ?? "");
    } else {
      out.push(atomLeafText(child));
    }
  });
  closeFrom(0);
  return out.join("");
}

/** Splits an inline fragment at `hardbreak` nodes and raw newlines so single-line nodes like headings never carry breaks. */
function splitInlineOnHardbreak(fragment: Fragment, schema: Schema): Fragment[] {
  const lines: ProseMirrorNode[][] = [[]];
  fragment.forEach((child) => {
    if (child.type.name === "hardbreak") {
      lines.push([]);
    } else if (child.isText && child.text !== undefined && /\r?\n/.test(child.text)) {
      const parts = child.text.split(/\r?\n/);
      parts.forEach((part, idx) => {
        if (idx > 0) lines.push([]);
        if (part !== "") lines[lines.length - 1]?.push(schema.text(part, child.marks));
      });
    } else {
      lines[lines.length - 1]?.push(child);
    }
  });
  return lines.map((nodes) => Fragment.fromArray(nodes));
}

function splitCodeLinesToParagraphs(schema: Schema, text: string): ProseMirrorNode[] {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0) return [paragraphFromText(schema, "")];
  return lines.map((line) => paragraphFromText(schema, line));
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
      return splitCodeLinesToParagraphs(schema, node.textContent);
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
    case "list_item": {
      const blocks: ProseMirrorNode[] = [];
      node.forEach((child) => {
        blocks.push(child);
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

function extractLeadInlineForHeading(
  node: ProseMirrorNode,
  schema: Schema,
): { inline: Fragment; rest: ProseMirrorNode[] } {
  const paragraph = schema.nodes.paragraph;
  if (node.type.name === "paragraph" || node.type.name === "heading") {
    const segments = splitInlineOnHardbreak(node.content, schema);
    const [lead = Fragment.empty, ...extra] = segments;
    const rest =
      paragraph === undefined
        ? []
        : extra.map((seg) => (seg.size === 0 ? paragraph.create() : paragraph.create(null, seg)));
    return { inline: lead, rest };
  }
  if (node.type.name === "code_block") {
    const lines = node.textContent.split(/\r?\n/);
    const [firstLine = "", ...otherLines] = lines;
    return {
      inline: firstLine === "" ? Fragment.empty : Fragment.from(schema.text(firstLine)),
      rest: otherLines.map((line) => paragraphFromText(schema, line)),
    };
  }
  const blocks = unwrapToBlocks(node, schema);
  const [first, ...tail] = blocks;
  if (first === undefined) return { inline: Fragment.empty, rest: [] };
  if (first.type.name === "paragraph" || first.type.name === "heading") {
    const segments = splitInlineOnHardbreak(first.content, schema);
    const [lead = Fragment.empty, ...extra] = segments;
    const extraBlocks =
      paragraph === undefined
        ? []
        : extra.map((seg) => (seg.size === 0 ? paragraph.create() : paragraph.create(null, seg)));
    return { inline: lead, rest: [...extraBlocks, ...tail] };
  }
  const text = first.textBetween(0, first.content.size, " ", atomLeafText);
  return { inline: text === "" ? Fragment.empty : Fragment.from(schema.text(text)), rest: tail };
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
  } else if (node.type.name === "code_block") {
    // Filter out blank lines from code blocks so list/task conversion never emits empty items.
    const lines = node.textContent.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (lines.length === 0) return null;
    lines.forEach((line, i) => {
      items.push(
        listItem.create(
          {
            listType: kind === "ordered" ? "ordered" : "bullet",
            label: kind === "ordered" ? `${i + 1}.` : "•",
            spread: false,
            checked: kind === "task" ? false : null,
          },
          [paragraphFromText(schema, line)],
        ),
      );
    });
  } else {
    const blocks = unwrapToBlocks(node, schema);
    let idx = 0;
    for (const block of blocks) {
      let itemParagraph: ProseMirrorNode;
      if (block.type.name === "paragraph") {
        if (kind === "task" && !textblockHasVisibleContent(block)) continue;
        itemParagraph = block;
      } else if (block.type.name === "heading") {
        if (kind === "task" && !textblockHasVisibleContent(block)) continue;
        // Convert inner headings directly to paragraphs so list_item never gets a leading empty paragraph.
        itemParagraph = paragraph.create(null, block.content);
      } else {
        return null;
      }
      idx += 1;
      items.push(
        listItem.create(
          {
            listType: kind === "ordered" ? "ordered" : "bullet",
            label: kind === "ordered" ? `${idx}.` : "•",
            spread: false,
            checked: kind === "task" ? false : null,
          },
          [itemParagraph],
        ),
      );
    }
  }
  if (items.length === 0) return null;
  const listAttrs = kind === "ordered" ? { order: 1, spread: false } : { spread: false };
  return listType.create(listAttrs, items);
}

function buildReplacementNodes(
  node: ProseMirrorNode,
  schema: Schema,
  kind: TurnIntoKind,
): ProseMirrorNode[] | null {
  switch (kind) {
    case "paragraph":
      return unwrapToBlocks(node, schema);
    case "h1":
    case "h2":
    case "h3": {
      const heading = schema.nodes.heading;
      if (!heading) return null;
      const level = kind === "h1" ? 1 : kind === "h2" ? 2 : 3;
      const { inline, rest } = extractLeadInlineForHeading(node, schema);
      return [heading.create({ level }, inline), ...rest];
    }
    case "bullet":
    case "ordered":
    case "task": {
      const list = buildList(node, schema, kind);
      return list === null ? null : [list];
    }
    case "quote": {
      const blockquote = schema.nodes.blockquote;
      if (!blockquote) return null;
      const blocks = unwrapToBlocks(node, schema);
      return [blockquote.create(null, blocks)];
    }
    case "code": {
      const codeBlock = schema.nodes.code_block;
      if (!codeBlock) return null;
      const text = node.textBetween(0, node.content.size, "\n", atomLeafText);
      return [codeBlock.create(null, text === "" ? undefined : schema.text(text))];
    }
    case "toggle": {
      const toggle = schema.nodes.toggle;
      const summary = schema.nodes.toggle_summary;
      if (!toggle || !summary) return null;
      const blocks = unwrapToBlocks(node, schema);
      const [first, ...rest] = blocks;
      let summaryLine = "";
      const extraBody: ProseMirrorNode[] = [];
      if (first !== undefined) {
        const rawFirst =
          first.type.name === "paragraph" || first.type.name === "heading"
            ? serializeInlineToMarkdown(first, true)
            : first.textBetween(0, first.content.size, "\n", atomLeafText);
        const lines = rawFirst.split(/\r?\n/);
        summaryLine = lines[0] ?? "";
        for (const extra of lines.slice(1)) {
          extraBody.push(paragraphFromText(schema, extra));
        }
      }
      const summaryNode = summary.create(null, summaryLine === "" ? undefined : schema.text(summaryLine));
      return [toggle.create(null, [summaryNode, ...extraBody, ...rest])];
    }
  }
}

function isAlreadyTargetKind(node: ProseMirrorNode, kind: TurnIntoKind, parent?: ProseMirrorNode): boolean {
  if (kind === "h1" || kind === "h2" || kind === "h3") {
    const level = kind === "h1" ? 1 : kind === "h2" ? 2 : 3;
    return node.type.name === "heading" && Number(node.attrs.level) === level;
  }
  return blockKindOf(node, parent) === kind;
}

export type MarkdownCodec = {
  parse: (markdown: string) => ProseMirrorNode;
  serialize: (doc: ProseMirrorNode) => string;
};

/**
 * Ensures replacement nodes are already at their canonical Markdown fixpoint (`md1 === md2`) so
 * raw text like `#tag` or `https://example.com` coming from a `code_block` parses into `wiki_raw`
 * / `link` immediately instead of drifting between the 1st and 2nd serialization.
 */
function canonicalizeBlocks(
  blocks: ProseMirrorNode[],
  schema: Schema,
  codec?: MarkdownCodec,
): ProseMirrorNode[] {
  if (codec === undefined || blocks.length === 0) return blocks;
  const docType = schema.nodes.doc;
  if (!docType) return blocks;
  try {
    let current = docType.create(null, blocks);
    let md = codec.serialize(current);
    for (let pass = 0; pass < 2; pass++) {
      const reparsed = codec.parse(md);
      const nextMd = codec.serialize(reparsed);
      if (nextMd === md) {
        if (pass === 0) return blocks;
        const out: ProseMirrorNode[] = [];
        current.forEach((child) => {
          out.push(child);
        });
        return out.length > 0 ? out : blocks;
      }
      current = reparsed;
      md = nextMd;
    }
    const out: ProseMirrorNode[] = [];
    current.forEach((child) => {
      out.push(child);
    });
    return out.length > 0 ? out : blocks;
  } catch {
    return blocks;
  }
}

function markEnclosingListItemSpread(
  tr: EditorState["tr"],
  containerPos: number,
  replacement: readonly ProseMirrorNode[],
): void {
  if (!replacement.some((n) => n.type.name !== "bullet_list" && n.type.name !== "ordered_list")) {
    return;
  }
  const $at = tr.doc.resolve(containerPos);
  if ($at.depth > 0 && $at.parent.type.name === "list_item" && $at.parent.attrs.spread !== true) {
    // A nested non-list block (e.g. paragraph, toggle) inside a list_item serializes canonically as a loose item.
    tr.setNodeMarkup($at.before($at.depth), undefined, { ...$at.parent.attrs, spread: true });
  }
}

/**
 * Converts the block at `targetPos` into `kind` while preserving inline formatting, inline atoms,
 * and nested siblings. Rejects incompatible structural conversions cleanly.
 */
export function turnBlockInto(
  view: EditorView,
  targetPos: number,
  kind: TurnIntoKind,
  preserveSelection?: { from: number; to: number },
  codec?: MarkdownCodec,
): boolean {
  if (!view.editable) return false;
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null || !canConvertBlockTo(target.node, kind)) return false;

  const { schema } = view.state;
  const { pos, node, parent, parentPos, index } = target;

  if (isAlreadyTargetKind(node, kind, parent)) {
    view.focus();
    return true;
  }

  // Converting a single `list_item` inside a multi-item list operates only on THAT item so sibling
  // items keep their checkboxes and list type intact.
  if (
    node.type.name === "list_item" &&
    (parent.type.name === "bullet_list" || parent.type.name === "ordered_list")
  ) {
    // Toggling bullet <-> task inside a bullet_list only flips `checked` on this single list_item.
    if (parent.type.name === "bullet_list" && (kind === "bullet" || kind === "task")) {
      const nextAttrs = {
        ...node.attrs,
        listType: "bullet",
        label: "•",
        checked: kind === "task" ? false : null,
      };
      const tr = view.state.tr.setNodeMarkup(pos, undefined, nextAttrs);
      tr.setSelection(Selection.near(tr.doc.resolve(Math.min(pos + 1, tr.doc.content.size))));
      view.dispatch(tr);
      view.focus();
      return true;
    }

    // For ordered <-> bullet/task or non-list targets, split the enclosing list around this item.
    const rawReplacement =
      kind === "bullet" || kind === "ordered" || kind === "task"
        ? buildList(parent.type.create(parent.attrs, [node]), schema, kind)
          ? [buildList(parent.type.create(parent.attrs, [node]), schema, kind) as ProseMirrorNode]
          : null
        : buildReplacementNodes(node, schema, kind);
    if (rawReplacement === null || rawReplacement.length === 0) return false;
    const replacement = canonicalizeBlocks(rawReplacement, schema, codec);

    const beforeItems: ProseMirrorNode[] = [];
    const afterItems: ProseMirrorNode[] = [];
    parent.forEach((item, _offset, idx) => {
      if (idx < index) beforeItems.push(item);
      else if (idx > index) afterItems.push(item);
    });
    const out: ProseMirrorNode[] = [];
    let focusPos = parentPos;
    if (beforeItems.length > 0) {
      const beforeList = parent.type.create(parent.attrs, beforeItems);
      out.push(beforeList);
      focusPos += beforeList.nodeSize;
    }
    out.push(...replacement);
    if (afterItems.length > 0) {
      out.push(parent.type.create(parent.attrs, afterItems));
    }
    const tr = view.state.tr.replaceWith(parentPos, parentPos + parent.nodeSize, Fragment.from(out));
    markEnclosingListItemSpread(tr, parentPos, replacement);
    tr.setSelection(Selection.near(tr.doc.resolve(Math.min(focusPos + 1, tr.doc.content.size))));
    view.dispatch(tr);
    view.focus();
    return true;
  }

  const rawReplacement = buildReplacementNodes(node, schema, kind);
  if (rawReplacement === null || rawReplacement.length === 0) return false;
  const replacement = canonicalizeBlocks(rawReplacement, schema, codec);

  const end = pos + node.nodeSize;
  const tr = view.state.tr.replaceWith(pos, end, Fragment.from(replacement));
  markEnclosingListItemSpread(tr, pos, replacement);

  // If converting a single textblock directly from BubbleMenu, keep the highlighted text selected.
  const firstNew = replacement[0];
  if (
    preserveSelection !== undefined &&
    (node.type.name === "paragraph" || node.type.name === "heading") &&
    firstNew !== undefined &&
    (firstNew.type.name === "paragraph" || firstNew.type.name === "heading") &&
    replacement.length === 1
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
  if (!view.editable) return null;
  const target = resolveParagraphHostTarget(view.state, targetPos);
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

/** Duplicates the targeted block immediately below it (preserving siblings when inside lists/quotes/toggles). */
export function duplicateBlock(view: EditorView, targetPos: number): number | null {
  if (!view.editable) return null;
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

function restoreSelectionInMovedBlock(
  tr: EditorState["tr"],
  newPos: number,
  nodeSize: number,
  savedSelection?: RelativeTextSelection | null,
): void {
  if (savedSelection != null) {
    const minPos = newPos;
    const maxPos = Math.min(newPos + nodeSize, tr.doc.content.size);
    const from = Math.max(minPos, Math.min(maxPos, newPos + savedSelection.relFrom));
    const to = Math.max(from, Math.min(maxPos, newPos + savedSelection.relTo));
    try {
      const $from = tr.doc.resolve(from);
      const $to = tr.doc.resolve(to);
      if ($from.parent.inlineContent && $to.parent.inlineContent) {
        tr.setSelection(TextSelection.create(tr.doc, from, to));
        return;
      }
    } catch {
      // Fall back to nearest valid selection below.
    }
  }
  tr.setSelection(Selection.near(tr.doc.resolve(Math.min(newPos + 1, tr.doc.content.size))));
}

/**
 * Swaps the targeted block with its previous or next sibling, restoring any relative TextSelection
 * that belonged to the moved block, and returns the block's new position.
 */
export function moveBlock(
  view: EditorView,
  targetPos: number,
  direction: "up" | "down",
  savedSelection?: RelativeTextSelection | null,
  onTransaction?: (tr: EditorState["tr"], newPos: number) => void,
): number | null {
  if (!view.editable) return null;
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
    restoreSelectionInMovedBlock(tr, prevStart, target.node.nodeSize, savedSelection);
    onTransaction?.(tr, prevStart);
    view.dispatch(tr);
    return prevStart;
  }
  if (!target.canMoveDown) return null;
  const next = target.parent.child(target.index + 1);
  const nextEnd = target.pos + target.node.nodeSize + next.nodeSize;
  const newPos = target.pos + next.nodeSize;
  const tr = view.state.tr.replaceWith(target.pos, nextEnd, Fragment.from([next, target.node]));
  restoreSelectionInMovedBlock(tr, newPos, target.node.nodeSize, savedSelection);
  onTransaction?.(tr, newPos);
  view.dispatch(tr);
  return newPos;
}

/**
 * Deletes the targeted block safely:
 * - For a nested child (`list_item` inside a multi-item list, `paragraph` inside a multi-block
 *   `blockquote`, or body block inside a `toggle`), removes only that child, keeping siblings intact.
 * - If deleting the last child of a list/blockquote, removes the enclosing container cleanly.
 * - If it is the document's only block, replaces it with a valid empty paragraph.
 */
export function deleteBlock(view: EditorView, targetPos: number): boolean {
  if (!view.editable) return false;
  const target = resolveBlockTarget(view.state, targetPos);
  if (target === null) return false;
  const paragraph = view.state.schema.nodes.paragraph;
  if (!paragraph) return false;

  // Walk up if deleting the only child of a container that requires at least one child (`list`/`blockquote`).
  let deleteFrom = target.pos;
  let deleteTo = target.pos + target.node.nodeSize;
  let parent = target.parent;
  let parentPos = target.parentPos;

  while (
    parent !== view.state.doc &&
    parent.type.name !== "toggle" &&
    parent.type.name !== "list_item" &&
    parent.childCount === 1
  ) {
    deleteFrom = parentPos;
    deleteTo = parentPos + parent.nodeSize;
    const $above = view.state.doc.resolve(parentPos);
    parent = $above.parent;
    parentPos = $above.depth === 0 ? 0 : $above.before($above.depth);
  }

  const tr = view.state.tr;
  if (parent === view.state.doc && view.state.doc.childCount === 1) {
    tr.replaceWith(deleteFrom, deleteTo, paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, 1));
  } else {
    tr.delete(deleteFrom, deleteTo);
    const nextPos = Math.min(deleteFrom, tr.doc.content.size);
    tr.setSelection(Selection.near(tr.doc.resolve(nextPos)));
  }
  view.dispatch(tr);
  view.focus();
  return true;
}
