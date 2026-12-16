// The wiki editor's own ProseMirror plugins, besides Milkdown's: the trigger of the menus (`/` and
// `[[`), the rule that turns a typed [[target]] into a link, and the view of a link (a click opens
// the page, an attachment shows as an image or a file). What the screen knows (how a link resolves,
// where to go, how to open a menu) comes in through `hooks`.

import { InputRule } from "@milkdown/kit/prose/inputrules";
import type { Node as ProseMirrorNode, ResolvedPos } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { $inputRule, $prose, $view } from "@milkdown/kit/utils";
import type { WikiMentionKind, WikiMentionRef, WikiResolvedMention } from "@vanr/contract";
import { parseLinkInner } from "@vanr/engine/wiki/links";
import { isValidMentionId, isWikiMentionKind } from "@vanr/engine/wiki/mentions";
import { linkLabel, wikiLinkNode, wikiMentionNode } from "@vanr/engine/wiki/milkdown";
import { ySyncPluginKey } from "y-prosemirror";
import type { SlashPlace } from "./slash.ts";

export type Trigger = {
  kind: "slash" | "link" | "mention";
  /** Where the trigger starts (the `/`, the first `[`, or the `@`) and the cursor. */
  from: number;
  to: number;
  query: string;
  embed: boolean;
  place: SlashPlace;
};

export type AnchorRect = { left: number; right: number; top: number; bottom: number };

export type LinkHoverPayload = { slug: string; anchorRect: AnchorRect };

export type ResolvedMentionState =
  | { status: "loading" }
  | { status: "resolved"; mention: WikiResolvedMention }
  | { status: "restricted" };

export type ResolvedLink =
  /** A page: its slug. */
  | { kind: "page"; slug: string }
  /** No page by that name: a click creates it. */
  | { kind: "missing" }
  /** An attachment the import brought: an image shows inline, another file opens. */
  | { kind: "file"; fileId: string; name: string; image: boolean };

export type EditorHooks = {
  resolve: (target: string) => ResolvedLink;
  open: (slug: string, anchor: string | null) => void;
  create: (title: string) => void;
  openFile: (fileId: string) => void;
  /** The address of a page, or of creating it, for the link's href (a modified click opens it in the browser). */
  href: (resolved: ResolvedLink, target: string, anchor: string | null) => string;
  /** An object URL with an attachment's bytes, for an embedded image. */
  imageUrl: (fileId: string) => Promise<string>;
  trigger: (trigger: Trigger | null) => void;
  /** A key while a menu is open: true when the menu took it. */
  menuKey: (key: string) => boolean;
  /** The links on screen: each resolves again when the list of pages changes. */
  links: Set<() => void>;
  /** Hover/focus preview notification for resolved `wiki_link` page links. */
  onLinkHover: (preview: LinkHoverPayload | null) => void;
  /** Resolves one opaque `wiki_mention` chip against the current client-side batch cache. */
  resolveMention: (kind: WikiMentionKind, id: string) => ResolvedMentionState;
  /** Localized fallback label for redacted or revoked mentions. */
  mentionRestrictedLabel: () => string;
  /** Localized neutral placeholder while a batch mention resolve is in flight. */
  mentionLoadingLabel: () => string;
  /** Navigates to an internal workspace address returned by mention resolution. */
  openAddress: (href: string) => void;
  /** Mention chips currently mounted in the editor: refreshed when batch resolution settles. */
  mentions: Set<() => void>;
  /** Notified whenever the deduplicated set of `wiki_mention` refs in the document changes. */
  onMentionsChange: (refs: readonly WikiMentionRef[]) => void;
  /** Whether a forced slash query still matches at least one slash command. */
  hasSlashMatch: (query: string, place: SlashPlace) => boolean;
};

type Hooks = { readonly current: EditorHooks };

const SLASH = /(?:^|\s)\/([\p{L}\p{N}]{0,24})$/u;
const FORCED_QUERY = /^[\p{L}\p{N}]{0,24}$/u;
const LINK = /(!?)\[\[([^\]\n]{0,120})$/;
const MENTION = /(?:^|[\s([{"'“‘«])@(|[^\s@\n￼][^\n@￼]{0,60})$/;

type TriggerPluginState = { dismissed: number | null; forced: number | null };
const triggerKey = new PluginKey<TriggerPluginState>("wiki-trigger");

export const openForcedSlashMeta = {
  key: triggerKey,
  open: (pos: number): TriggerPluginState => ({ dismissed: null, forced: pos }),
  close: (): TriggerPluginState => ({ dismissed: null, forced: null }),
};

export type TrackedBlockTarget = {
  pos: number;
  typeName: string;
  contentSignature: string;
  savedTextSelection: { relFrom: number; relTo: number } | null;
};

export const blockTargetKey = new PluginKey<TrackedBlockTarget | null>("wiki-block-target");

/**
 * Tracks the block targeted by an open `BlockMenu`. Any document change without an explicit
 * `blockTargetKey` meta update (including every remote `y-prosemirror` sync edit) clears the
 * target so the menu closes instead of acting on a shifted or replaced block.
 */
export const blockTargetPlugin = (onChange: (tracked: TrackedBlockTarget | null, view: EditorView) => void) =>
  $prose(
    () =>
      new Plugin<TrackedBlockTarget | null>({
        key: blockTargetKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const meta: unknown = tr.getMeta(blockTargetKey);
            if (meta !== undefined) {
              return meta === null ? null : (meta as TrackedBlockTarget);
            }
            if (value === null) return null;
            if (tr.docChanged || tr.getMeta(ySyncPluginKey) !== undefined) return null;
            return value;
          },
        },
        view: () => ({
          update(view, prevState) {
            const prev = blockTargetKey.getState(prevState) ?? null;
            const next = blockTargetKey.getState(view.state) ?? null;
            if (prev === null && next === null) return;
            if (prev !== next || !prevState.doc.eq(view.state.doc)) {
              onChange(next, view);
            }
          },
          destroy() {
            // No transaction on destroy; React state cleans up with component unmount.
          },
        }),
      }),
  );

function placeOf($from: ResolvedPos): SlashPlace {
  for (let depth = $from.depth; depth > 0; depth--) {
    const name = $from.node(depth).type.name;
    if (name === "table_header_row") return "tableHead";
    if (name === "table_row") return "tableBody";
  }
  return "text";
}

export type PendingSubpageRange = {
  id: number;
  from: number;
  to: number;
  expectedText: string;
  valid: boolean;
};

export const pendingSubpageKey = new PluginKey<PendingSubpageRange | null>("wiki-pending-subpage");

/**
 * Tracks the trigger `[from, to]` span of an in-flight subpage creation across local and remote
 * Yjs transactions. Pure metadata state (never emits Yjs updates). If any step overlaps the
 * interior of the span or the mapped text no longer matches `expectedText`, marks `valid: false`
 * so the late response cancels insertion instead of replacing shifted or unrelated text (S2).
 */
export const pendingSubpagePlugin = () =>
  $prose(
    () =>
      new Plugin<PendingSubpageRange | null>({
        key: pendingSubpageKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const meta: unknown = tr.getMeta(pendingSubpageKey);
            if (meta !== undefined) {
              return meta === null ? null : (meta as PendingSubpageRange);
            }
            if (value === null || !value.valid || !tr.docChanged) return value;

            let curFrom = value.from;
            let curTo = value.to;
            for (const step of tr.steps) {
              const map = step.getMap();
              let overlapped = false;
              map.forEach((oldStart, oldEnd) => {
                if (
                  (oldStart < curTo && oldEnd > curFrom) ||
                  (oldStart === oldEnd && oldStart > curFrom && oldStart < curTo)
                ) {
                  overlapped = true;
                }
              });
              if (overlapped) return { ...value, valid: false };
              const nextFrom = map.mapResult(curFrom, 1);
              const nextTo = map.mapResult(curTo, -1);
              if (nextFrom.deleted || nextTo.deleted) return { ...value, valid: false };
              curFrom = nextFrom.pos;
              curTo = nextTo.pos;
            }

            if (
              curFrom < 0 ||
              curTo > tr.doc.content.size ||
              curTo < curFrom ||
              curTo - curFrom !== value.expectedText.length ||
              tr.doc.textBetween(curFrom, curTo, undefined, "￼") !== value.expectedText
            ) {
              return { ...value, from: curFrom, to: curTo, valid: false };
            }
            return { ...value, from: curFrom, to: curTo };
          },
        },
      }),
  );

function rangeHasInlineCode(view: EditorView, from: number, to: number): boolean {
  const cursorMarks = view.state.storedMarks ?? view.state.doc.resolve(to).marks();
  if (cursorMarks.some((mark) => mark.type.name === "inlineCode")) return true;
  let found = false;
  view.state.doc.nodesBetween(from, to, (node) => {
    if (found) return false;
    if (node.marks.some((mark) => mark.type.name === "inlineCode")) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function currentTrigger(view: EditorView): Trigger | null {
  if (!view.editable) return null;
  const { selection } = view.state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  // No menu inside a code block.
  if (!$from.parent.isTextblock || $from.parent.type.spec.code === true) return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const place = placeOf($from);
  const link = LINK.exec(before);
  if (link) {
    return {
      kind: "link",
      from: $from.pos - link[0].length,
      to: $from.pos,
      query: link[2] ?? "",
      embed: link[1] === "!",
      place,
    };
  }
  const slash = SLASH.exec(before);
  if (slash) {
    const length = (slash[1] ?? "").length + 1;
    return {
      kind: "slash",
      from: $from.pos - length,
      to: $from.pos,
      query: slash[1] ?? "",
      embed: false,
      place,
    };
  }
  const mention = MENTION.exec(before);
  if (mention) {
    const query = mention[1] ?? "";
    const mentionFrom = $from.pos - (query.length + 1);
    if (!rangeHasInlineCode(view, mentionFrom, $from.pos)) {
      return {
        kind: "mention",
        from: mentionFrom,
        to: $from.pos,
        query,
        embed: false,
        place,
      };
    }
  }
  const forced = triggerKey.getState(view.state)?.forced ?? null;
  if (forced !== null && $from.start() === forced && $from.pos >= forced) {
    const query = view.state.doc.textBetween(forced, $from.pos, undefined, "￼");
    if (FORCED_QUERY.test(query)) {
      return {
        kind: "slash",
        from: forced,
        to: $from.pos,
        query,
        embed: false,
        place,
      };
    }
  }
  return null;
}

/** Opens and closes the `/` and `[[` menus from the text before the cursor; Escape closes one until the text changes. */
export const triggerPlugin = (hooks: Hooks) =>
  $prose(
    () =>
      new Plugin<TriggerPluginState>({
        key: triggerKey,
        state: {
          init: () => ({ dismissed: null, forced: null }),
          apply: (tr, value) => {
            const meta: unknown = tr.getMeta(triggerKey);
            if (typeof meta === "object" && meta !== null && "dismissed" in meta)
              return meta as TriggerPluginState;
            let forced = value.forced;
            if (forced !== null) {
              forced = tr.mapping.map(forced, -1);
              const { selection } = tr;
              if (!selection.empty || selection.$from.start() !== forced || selection.$from.pos < forced) {
                forced = null;
              } else {
                const query = tr.doc.textBetween(forced, selection.$from.pos, undefined, "￼");
                if (
                  !FORCED_QUERY.test(query) ||
                  (query !== "" && !hooks.current.hasSlashMatch(query, placeOf(selection.$from)))
                ) {
                  // Once typed text stops matching commands (or leaves the token with a space), drop
                  // the forced trigger permanently so moving the cursor back never reopens `/`.
                  forced = null;
                }
              }
            }
            return tr.docChanged ? { dismissed: null, forced } : { dismissed: value.dismissed, forced };
          },
        },
        props: {
          // A blur is no transaction, so `update` would leave the menu open: it closes here, and comes
          // back on the next change once the editor has the focus again.
          handleDOMEvents: {
            blur: (view) => {
              if (triggerKey.getState(view.state)?.forced !== null) {
                view.dispatch(view.state.tr.setMeta(triggerKey, { dismissed: null, forced: null }));
              }
              hooks.current.trigger(null);
              return false;
            },
          },
          handleKeyDown(view, event) {
            if (!view.editable) return false;
            const trigger = currentTrigger(view);
            if (trigger === null || triggerKey.getState(view.state)?.dismissed === trigger.from) return false;
            if (event.key === "Escape") {
              view.dispatch(view.state.tr.setMeta(triggerKey, { dismissed: trigger.from, forced: null }));
              return true;
            }
            if (["ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key))
              return hooks.current.menuKey(event.key);
            return false;
          },
        },
        view: () => ({
          update(view) {
            if (!view.editable) {
              hooks.current.trigger(null);
              return;
            }
            const trigger = currentTrigger(view);
            const state = triggerKey.getState(view.state);
            const dismissed = state?.dismissed;
            const open =
              trigger !== null && dismissed !== trigger.from && (view.hasFocus() || state?.forced !== null);
            hooks.current.trigger(open ? trigger : null);
          },
          destroy() {
            hooks.current.trigger(null);
          },
        }),
      }),
  );

/** A typed [[target]] becomes a link. */
export const wikiLinkInputRule = $inputRule(
  (ctx) =>
    new InputRule(/(!?)\[\[([^[\]\n]+)\]\]$/, (state, match, start, end) =>
      state.tr.replaceWith(start, end, wikiLinkNode.type(ctx).create({ raw: match[0] })),
    ),
);

/**
 * A link as an `<a>`: its label, marked when nothing answers it, and a click that opens the page or
 * creates it. It resolves again when the screen says so (a page created, renamed or deleted, or the
 * attachments loaded while the editor is open). An embedded image attachment shows as the image, also
 * when it only resolves to one after the editor opened.
 */
export const wikiLinkView = (hooks: Hooks) =>
  $view(wikiLinkNode.node, () => (node) => {
    const raw = String(node.attrs.raw);
    const embed = raw.startsWith("!");
    const { target, anchor } = parseLinkInner(raw.replace(/^!?\[\[|\]\]$/g, ""));
    let resolved = hooks.current.resolve(target);
    // The node's DOM is a frame that holds the link or the image, so one can become the other.
    const frame = document.createElement("span");
    frame.className = "wiki-node";
    frame.contentEditable = "false";
    frame.dataset.raw = raw;
    const link = document.createElement("a");
    link.textContent = linkLabel(raw);
    let image: { element: HTMLImageElement; fileId: string; url?: string; failed?: boolean } | null = null;
    let gone = false;
    let previewing = false;

    const showPreview = () => {
      if (gone || resolved.kind !== "page") return;
      const rect = link.getBoundingClientRect();
      previewing = true;
      hooks.current.onLinkHover({
        slug: resolved.slug,
        anchorRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      });
    };
    const hidePreview = () => {
      if (!previewing) return;
      previewing = false;
      hooks.current.onLinkHover(null);
    };

    const dropImage = () => {
      if (image?.url !== undefined) URL.revokeObjectURL(image.url);
      image = null;
    };
    const showImage = (fileId: string, name: string) => {
      // The same image on its way or shown stays; one that failed is asked for again.
      if (image?.fileId === fileId && !image.failed) return;
      hidePreview();
      dropImage();
      const element = document.createElement("img");
      element.className = "wiki-embed";
      element.alt = name;
      const shown: { element: HTMLImageElement; fileId: string; url?: string; failed?: boolean } = {
        element,
        fileId,
      };
      image = shown;
      void hooks.current.imageUrl(fileId).then(
        (made) => {
          if (gone || image !== shown) URL.revokeObjectURL(made);
          else {
            shown.url = made;
            element.src = made;
          }
        },
        () => {
          shown.failed = true;
          element.classList.add("wiki-embed--failed");
        },
      );
      frame.replaceChildren(element);
    };
    const showLink = () => {
      dropImage();
      if (resolved.kind !== "page") hidePreview();
      const missing = resolved.kind === "missing";
      const name = `wiki-link${embed ? " wiki-link--embed" : ""}${missing ? " wiki-link--missing" : ""}`;
      if (link.className !== name) link.className = name;
      const href = hooks.current.href(resolved, target, anchor ?? null);
      if (link.getAttribute("href") !== href) link.setAttribute("href", href);
      if (missing) link.dataset.missing = "true";
      else delete link.dataset.missing;
      if (frame.firstChild !== link) frame.replaceChildren(link);
    };
    const render = () => {
      if (embed && resolved.kind === "file" && resolved.image) showImage(resolved.fileId, resolved.name);
      else showLink();
    };
    const refresh = () => {
      resolved = hooks.current.resolve(target);
      render();
    };
    render();
    hooks.current.links.add(refresh);
    link.addEventListener("mouseenter", showPreview);
    link.addEventListener("mouseleave", hidePreview);
    link.addEventListener("focus", showPreview);
    link.addEventListener("blur", hidePreview);
    link.addEventListener("click", (event: MouseEvent) => {
      // A click with a modifier is the browser's: a new tab or window.
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      hidePreview();
      if (resolved.kind === "page") hooks.current.open(resolved.slug, anchor ?? null);
      else if (resolved.kind === "file") hooks.current.openFile(resolved.fileId);
      else if (target !== "") hooks.current.create(target);
    });
    return {
      dom: frame,
      ignoreMutation: () => true,
      stopEvent: (event) => event.type === "click",
      destroy: () => {
        gone = true;
        hidePreview();
        dropImage();
        hooks.current.links.delete(refresh);
      },
    };
  });

function isSafeInternalHref(value: string | null): value is string {
  return value?.startsWith("/") === true && !value.startsWith("//");
}

function mentionChipText(mention: WikiResolvedMention): string {
  const label = mention.label ?? "";
  if (mention.kind === "person" || mention.kind === "agent") return `@${label}`;
  if (mention.kind === "issue" && mention.subtitle?.startsWith("#")) return `${mention.subtitle} ${label}`;
  return label;
}

/** Collects deduplicated valid `wiki_mention` references from a ProseMirror document. */
export function collectMentionRefs(doc: ProseMirrorNode): WikiMentionRef[] {
  const seen = new Set<string>();
  const refs: WikiMentionRef[] = [];
  doc.descendants((node) => {
    if (node.type.name !== "wiki_mention") return true;
    const kind = String(node.attrs.kind ?? "");
    const id = String(node.attrs.id ?? "");
    if (!isWikiMentionKind(kind) || !isValidMentionId(id)) return false;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    refs.push({ kind, id });
    return false;
  });
  return refs;
}

const mentionCollectorKey = new PluginKey("wiki-mention-collector");

/**
 * Observes `wiki_mention` nodes in the document (including remote Yjs updates) and notifies
 * the screen so it can resolve them in batches without ever emitting a Yjs update.
 */
export const mentionCollectorPlugin = (hooks: Hooks) =>
  $prose(
    () =>
      new Plugin({
        key: mentionCollectorKey,
        view(editorView) {
          let lastSignature = "";
          const sync = (doc: ProseMirrorNode) => {
            const refs = collectMentionRefs(doc);
            const signature = refs
              .map((ref) => `${ref.kind}:${ref.id}`)
              .sort()
              .join("\n");
            if (signature === lastSignature) return;
            lastSignature = signature;
            hooks.current.onMentionsChange(refs);
          };
          sync(editorView.state.doc);
          return {
            update(view, prevState) {
              if (!prevState.doc.eq(view.state.doc)) sync(view.state.doc);
            },
          };
        },
      }),
  );

/**
 * Renders opaque `@(vanr:<kind>:<id>)` mentions as clickable chips when resolved for the active
 * reader, or as neutral redacted chips when omitted/revoked, emitting zero Yjs updates.
 */
export const wikiMentionView = (hooks: Hooks) =>
  $view(wikiMentionNode.node, () => (node) => {
    const kind = String(node.attrs.kind ?? "");
    const id = String(node.attrs.id ?? "");
    const valid = isWikiMentionKind(kind) && isValidMentionId(id);
    const frame = document.createElement("span");
    frame.className = "wiki-node";
    frame.contentEditable = "false";
    frame.dataset.mentionKind = kind;
    frame.dataset.mentionId = id;

    const anchor = document.createElement("a");
    const badge = document.createElement("span");
    let currentHref: string | null = null;

    anchor.addEventListener("click", (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (currentHref !== null) hooks.current.openAddress(currentHref);
    });

    const render = () => {
      const state: ResolvedMentionState = valid
        ? hooks.current.resolveMention(kind, id)
        : { status: "restricted" };
      if (
        state.status === "resolved" &&
        state.mention.accessible &&
        state.mention.label !== null &&
        isSafeInternalHref(state.mention.href)
      ) {
        currentHref = state.mention.href;
        anchor.className = `wiki-mention wiki-mention--${kind}`;
        anchor.dataset.mentionKind = kind;
        anchor.dataset.mentionId = id;
        anchor.setAttribute("href", state.mention.href);
        anchor.textContent = mentionChipText(state.mention);
        if (state.mention.subtitle) anchor.title = state.mention.subtitle;
        else anchor.removeAttribute("title");
        if (frame.firstChild !== anchor) frame.replaceChildren(anchor);
        return;
      }

      currentHref = null;
      badge.dataset.mentionKind = kind;
      badge.dataset.mentionId = id;
      if (state.status === "loading") {
        badge.className = "wiki-mention wiki-mention--loading";
        badge.setAttribute("aria-busy", "true");
        delete badge.dataset.restricted;
        badge.textContent = hooks.current.mentionLoadingLabel();
      } else {
        badge.className = "wiki-mention wiki-mention--restricted";
        badge.removeAttribute("aria-busy");
        badge.dataset.restricted = "true";
        badge.textContent = hooks.current.mentionRestrictedLabel();
      }
      if (frame.firstChild !== badge) frame.replaceChildren(badge);
    };

    render();
    hooks.current.mentions.add(render);
    return {
      dom: frame,
      ignoreMutation: () => true,
      stopEvent: (event) => event.type === "click",
      destroy: () => {
        hooks.current.mentions.delete(render);
      },
    };
  });

const taskCheckboxKey = new PluginKey<DecorationSet>("wiki-task-checkbox");

const isTaskListItem = (node: ProseMirrorNode | null | undefined): node is ProseMirrorNode =>
  node != null && node.type.name === "list_item" && node.attrs.checked != null;

function syncCheckboxElement(input: HTMLInputElement, node: ProseMirrorNode, editable: boolean) {
  input.checked = Boolean(node.attrs.checked);
  input.disabled = !editable;
  const label = node.firstChild?.textContent.trim() ?? "";
  if (label !== "") input.setAttribute("aria-label", label);
  else input.removeAttribute("aria-label");
}

function buildTaskDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!isTaskListItem(node)) return true;
    decorations.push(
      Decoration.widget(
        pos + 1,
        (view, getPos) => {
          const itemPos = () => {
            const at = getPos();
            return at === undefined ? null : at - 1;
          };
          const input = document.createElement("input");
          input.type = "checkbox";
          input.className = "wiki-task-checkbox";
          input.contentEditable = "false";
          syncCheckboxElement(input, node, view.editable);
          input.addEventListener("mousedown", (event) => event.preventDefault());
          input.addEventListener("click", () => {
            const at = itemPos();
            const item = at === null ? null : view.state.doc.nodeAt(at);
            try {
              if (at === null || !isTaskListItem(item) || !view.editable) return;
              const focused = input.ownerDocument.activeElement === input;
              view.dispatch(
                view.state.tr.setNodeMarkup(at, undefined, { ...item.attrs, checked: !item.attrs.checked }),
              );
              if (focused && input.isConnected) input.focus();
            } finally {
              const now = itemPos();
              const current = now === null ? null : view.state.doc.nodeAt(now);
              if (isTaskListItem(current)) syncCheckboxElement(input, current, view.editable);
            }
          });
          return input;
        },
        {
          side: -1,
          key: `task-${pos}`,
          ignoreSelection: true,
          stopEvent: () => true,
        },
      ),
    );
    return true;
  });
  return DecorationSet.create(doc, decorations);
}

/**
 * Interactive GFM task-list checkboxes as pure decorations (zero Yjs updates on open).
 * Disabled and strictly non-mutating in read-only mode.
 */
export const taskCheckboxes = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: taskCheckboxKey,
      state: {
        init: (_, state) => buildTaskDecorations(state.doc),
        apply: (tr, set) => (tr.docChanged ? buildTaskDecorations(tr.doc) : set),
      },
      props: {
        decorations: (state) => taskCheckboxKey.getState(state) ?? DecorationSet.empty,
      },
      view(editorView) {
        let lastEditable = editorView.editable;
        const sync = (view: EditorView) => {
          view.state.doc.descendants((node, pos) => {
            if (!isTaskListItem(node)) return true;
            const dom = view.nodeDOM(pos);
            if (!(dom instanceof HTMLElement)) return true;
            const input = dom.querySelector<HTMLInputElement>(":scope > input.wiki-task-checkbox");
            if (input !== null) syncCheckboxElement(input, node, view.editable);
            return true;
          });
        };
        return {
          update(view, prevState) {
            if (view.state.doc === prevState.doc && lastEditable === view.editable) return;
            lastEditable = view.editable;
            sync(view);
          },
        };
      },
    }),
);
