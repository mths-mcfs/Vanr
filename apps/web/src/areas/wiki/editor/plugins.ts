// The wiki editor's own ProseMirror plugins, besides Milkdown's: the trigger of the menus (`/` and
// `[[`), the rule that turns a typed [[target]] into a link, and the view of a link (a click opens
// the page, an attachment shows as an image or a file). What the screen knows (how a link resolves,
// where to go, how to open a menu) comes in through `hooks`.

import { InputRule } from "@milkdown/kit/prose/inputrules";
import type { ResolvedPos } from "@milkdown/kit/prose/model";
import { type EditorState, Plugin, PluginKey } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $inputRule, $prose, $view } from "@milkdown/kit/utils";
import { parseLinkInner } from "@vanr/engine/wiki/links";
import { linkLabel, wikiLinkNode } from "@vanr/engine/wiki/milkdown";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import * as Y from "yjs";
import type { SlashPlace } from "./slash.ts";

export type Trigger = {
  kind: "slash" | "link";
  /** Where the trigger starts (the `/` or the first `[`) and the cursor. */
  from: number;
  to: number;
  query: string;
  embed: boolean;
  place: SlashPlace;
};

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
  /** Whether a forced slash query still matches at least one slash command. */
  hasSlashMatch: (query: string, place: SlashPlace) => boolean;
};

type Hooks = { readonly current: EditorHooks };

const SLASH = /(?:^|\s)\/([\p{L}\p{N}]{0,24})$/u;
const FORCED_QUERY = /^[\p{L}\p{N}]{0,24}$/u;
const LINK = /(!?)\[\[([^\]\n]{0,120})$/;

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
  yRelPos?: Y.RelativePosition | null;
};

export const blockTargetKey = new PluginKey<TrackedBlockTarget | null>("wiki-block-target");

function captureYRelPos(
  state: EditorState,
  pos: number,
  fallbackState?: EditorState,
): Y.RelativePosition | null {
  const sync =
    ySyncPluginKey.getState(state) ?? (fallbackState ? ySyncPluginKey.getState(fallbackState) : undefined);
  if (!sync?.binding) return null;
  try {
    return absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping);
  } catch {
    return null;
  }
}

function resolveYRelPos(
  state: EditorState,
  relPos: Y.RelativePosition,
  fallbackState?: EditorState,
): number | null {
  const sync =
    ySyncPluginKey.getState(state) ?? (fallbackState ? ySyncPluginKey.getState(fallbackState) : undefined);
  if (!sync?.binding) return null;
  const abs = Y.createAbsolutePositionFromRelativePosition(relPos, sync.doc);
  if (abs === null) return null;
  // Confirm the Yjs item anchored by `relPos` is still alive at this index (not deleted remotely,
  // even when an identical sibling sits immediately after it).
  if (relPos.item !== null) {
    if (!(abs.type instanceof Y.XmlFragment) || abs.index >= abs.type.length) return null;
    const child = abs.type.get(abs.index) as { _item?: { id?: Y.ID; deleted?: boolean } } | undefined;
    if (
      !child?._item ||
      child._item.deleted ||
      !child._item.id ||
      !Y.compareIDs(relPos.item, child._item.id)
    ) {
      return null;
    }
  }
  const mapped = relativePositionToAbsolutePosition(sync.doc, sync.type, relPos, sync.binding.mapping);
  if (mapped === null || mapped < 0 || mapped > state.doc.content.size) return null;
  return mapped;
}

/**
 * Tracks the block targeted by an open `BlockMenu` across both local ProseMirror transactions (via
 * `tr.mapping`) and remote `y-prosemirror` sync replacements (via Yjs `RelativePosition`). Checks
 * both node type and serialized content signature so remote rewrites, swaps, or deletions close
 * the menu immediately instead of acting on the wrong block.
 */
export const blockTargetPlugin = (onChange: (tracked: TrackedBlockTarget | null, view: EditorView) => void) =>
  $prose(
    () =>
      new Plugin<TrackedBlockTarget | null>({
        key: blockTargetKey,
        state: {
          init: () => null,
          apply: (tr, value, oldState, newState) => {
            const meta: unknown = tr.getMeta(blockTargetKey);
            if (meta !== undefined) {
              if (meta === null) return null;
              const next = meta as TrackedBlockTarget;
              return {
                ...next,
                yRelPos: captureYRelPos(newState, next.pos, oldState),
              };
            }
            if (value === null || !tr.docChanged) return value;

            // Remote Yjs updates replace the ProseMirror doc wholesale, so resolve via Yjs RelativePosition.
            if (tr.getMeta(ySyncPluginKey) !== undefined && value.yRelPos != null) {
              const mappedPos = resolveYRelPos(newState, value.yRelPos, oldState);
              if (mappedPos === null) return null;
              const mappedNode = newState.doc.nodeAt(mappedPos);
              if (
                mappedNode === null ||
                mappedNode.type.name !== value.typeName ||
                JSON.stringify(mappedNode.toJSON()) !== value.contentSignature
              ) {
                return null;
              }
              return {
                pos: mappedPos,
                typeName: value.typeName,
                contentSignature: value.contentSignature,
                savedTextSelection: value.savedTextSelection,
                yRelPos: value.yRelPos,
              };
            }

            const start = tr.mapping.mapResult(value.pos, 1);
            const insideDeleted =
              value.pos + 1 <= oldState.doc.content.size && tr.mapping.mapResult(value.pos + 1, 1).deleted;
            if (start.deleted || start.deletedAfter || insideDeleted) return null;

            const mappedNode = newState.doc.nodeAt(start.pos);
            if (
              mappedNode === null ||
              mappedNode.type.name !== value.typeName ||
              JSON.stringify(mappedNode.toJSON()) !== value.contentSignature
            ) {
              return null;
            }

            return {
              pos: start.pos,
              typeName: value.typeName,
              contentSignature: value.contentSignature,
              savedTextSelection: value.savedTextSelection,
              yRelPos: value.yRelPos ?? captureYRelPos(newState, start.pos, oldState),
            };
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

    const dropImage = () => {
      if (image?.url !== undefined) URL.revokeObjectURL(image.url);
      image = null;
    };
    const showImage = (fileId: string, name: string) => {
      // The same image on its way or shown stays; one that failed is asked for again.
      if (image?.fileId === fileId && !image.failed) return;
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
    link.addEventListener("click", (event: MouseEvent) => {
      // A click with a modifier is the browser's: a new tab or window.
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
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
        dropImage();
        hooks.current.links.delete(refresh);
      },
    };
  });
