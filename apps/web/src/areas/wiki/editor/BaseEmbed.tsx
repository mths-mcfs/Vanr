// Parser, serializer, ProseMirror NodeView, source/target guards, React portal wrapper, and `/base`
// picker for embedded Base views written as fenced ```base code blocks inside wiki pages.
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView, NodeView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { useApiQuery } from "@vanr/client/react";
import { Button, Callout, Dialog, DialogContent, Field } from "@vanr/ui";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import * as Y from "yjs";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import type { CodeBlockExtensionContext, CodeBlockRenderer } from "./code-block.ts";

const LazyEmbeddedBaseView = lazy(() => import("../../files/bases/EmbeddedBaseView.tsx"));

export type BaseEmbedRef = {
  baseId: string;
  viewId: string;
};

export type ParsedBaseEmbed = { ok: true; ref: BaseEmbedRef } | { ok: false; reason: "empty" | "invalid" };

const MAX_SOURCE_CHARS = 4_096;
const MAX_ID_CHARS = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in IDs
const VALID_ID = /^[^\s\u0000-\u001f\u007f]+$/;

/** Marks explicit programmatic Base embed transactions so `baseSourceGuardPlugin` lets them through. */
export const baseEmbedInternalMeta = "wiki-base-embed-internal";

function cleanId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_ID_CHARS || !VALID_ID.test(trimmed)) return null;
  return trimmed;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses the body of a ```base code block into `{ baseId, viewId }`.
 * Accepts canonical JSON (`{ "baseId": "...", "viewId": "..." }`) as well as simple `key: value` lines.
 * Never throws on malformed, truncated, or adversarial input.
 */
export function parseBaseEmbed(source: string): ParsedBaseEmbed {
  const trimmed = source.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_SOURCE_CHARS) return { ok: false, reason: "invalid" };

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: "invalid" };
      }
      const record = parsed as Record<string, unknown>;
      const baseId = Object.hasOwn(record, "baseId") ? cleanId(record.baseId) : null;
      const viewId = Object.hasOwn(record, "viewId") ? cleanId(record.viewId) : null;
      if (baseId === null || viewId === null) return { ok: false, reason: "invalid" };
      return { ok: true, ref: { baseId, viewId } };
    } catch {
      return { ok: false, reason: "invalid" };
    }
  }

  let baseId: string | null = null;
  let viewId: string | null = null;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, reason: "invalid" };
    const key = line.slice(0, colon).trim();
    const value = cleanId(unquoteScalar(line.slice(colon + 1)));
    if (value === null) return { ok: false, reason: "invalid" };
    if (key === "baseId") {
      if (baseId !== null) return { ok: false, reason: "invalid" };
      baseId = value;
    } else if (key === "viewId") {
      if (viewId !== null) return { ok: false, reason: "invalid" };
      viewId = value;
    } else {
      return { ok: false, reason: "invalid" };
    }
  }
  if (baseId === null || viewId === null) return { ok: false, reason: "invalid" };
  return { ok: true, ref: { baseId, viewId } };
}

/** Canonical deterministic serialization for a ```base fenced code block. */
export function serializeBaseEmbed(ref: BaseEmbedRef): string {
  return JSON.stringify({ baseId: ref.baseId.trim(), viewId: ref.viewId.trim() }, null, 2);
}

/** Tracked insertion target for an open `/base` picker; mapped through remote/local edits. */
export type BaseInsertTarget = {
  pos: number;
  end: number;
  innerPos: number;
  typeName: string;
  /** Yjs anchor for the target block so whole-doc `ySyncPlugin` refreshes keep surviving targets intact. */
  yjs?: {
    relPos: Y.RelativePosition;
    element: Y.XmlElement;
  };
};

export const baseInsertTargetKey = new PluginKey<BaseInsertTarget | null>("wiki-base-insert-target");

/** Captures the block currently holding the caret when `/base` opens its picker. */
export function captureBaseInsertTarget(view: EditorView): BaseInsertTarget | null {
  const { $from } = view.state.selection;
  if ($from.depth < 1) return null;
  const pos = $from.before($from.depth);
  const end = $from.after($from.depth);
  const innerPos = pos + 1;
  const typeName = $from.parent.type.name;

  let yjs: BaseInsertTarget["yjs"];
  const sync = ySyncPluginKey.getState(view.state);
  if (sync?.binding) {
    const relPos = absolutePositionToRelativePosition(innerPos, sync.type, sync.binding.mapping);
    const decoded = Y.createAbsolutePositionFromRelativePosition(relPos, sync.doc);
    let current: Y.AbstractType<unknown> | null = decoded?.type ?? null;
    let element: Y.XmlElement | null = null;
    while (current !== null && current !== sync.type) {
      if (current instanceof Y.XmlElement) {
        element = current;
        break;
      }
      const parent = current._item?.parent;
      current = parent instanceof Y.AbstractType ? parent : null;
    }
    if (element !== null && element._item !== null && !element._item.deleted) {
      yjs = {
        relPos: new Y.RelativePosition(element._item.id, null, null),
        element,
      };
    }
  }

  return {
    pos,
    end,
    innerPos,
    typeName,
    ...(yjs !== undefined && { yjs }),
  };
}

/**
 * Tracks the original block targeted by `/base` across ProseMirror/Yjs transactions.
 * Selection changes never retarget it. Remote Yjs edits on sibling blocks preserve the target via
 * its `Y.XmlElement` identity and `Y.RelativePosition`; deleting the target block itself clears it
 * to `null` and fires `onLost` so the open picker cancels instead of inserting elsewhere.
 */
export const baseInsertTargetPlugin = (onLost: () => void) =>
  $prose(
    () =>
      new Plugin<BaseInsertTarget | null>({
        key: baseInsertTargetKey,
        state: {
          init: () => null,
          apply(tr, value, oldState, newState) {
            const meta: unknown = tr.getMeta(baseInsertTargetKey);
            if (meta !== undefined) {
              return meta === null ? null : (meta as BaseInsertTarget);
            }
            if (value === null || !tr.docChanged) return value;

            const sync = ySyncPluginKey.getState(newState) ?? ySyncPluginKey.getState(oldState);
            if (value.yjs !== undefined && sync?.binding && tr.getMeta(ySyncPluginKey) !== undefined) {
              const { element, relPos } = value.yjs;
              const mappedNode = sync.binding.mapping.get(element);
              if (
                element._item === null ||
                element._item.deleted ||
                !Y.isParentOf(sync.type, element._item) ||
                mappedNode === undefined
              ) {
                return null;
              }
              const absPos = relativePositionToAbsolutePosition(
                sync.doc,
                sync.type,
                relPos,
                sync.binding.mapping,
              );
              if (absPos === null || absPos < 1 || absPos > newState.doc.content.size) return null;
              const $at = newState.doc.resolve(absPos);
              for (let depth = $at.depth; depth >= 1; depth--) {
                const ancestor = $at.node(depth);
                if (ancestor === mappedNode && ancestor.type.name === value.typeName) {
                  const nextPos = $at.before(depth);
                  const nextEnd = $at.after(depth);
                  return {
                    pos: nextPos,
                    end: nextEnd,
                    innerPos: nextPos + 1,
                    typeName: value.typeName,
                    yjs: value.yjs,
                  };
                }
              }
              return null;
            }

            const innerRes = tr.mapping.mapResult(value.innerPos, 1);
            if (innerRes.deleted) return null;
            const startRes = tr.mapping.mapResult(value.pos, 1);
            const node = newState.doc.nodeAt(startRes.pos);
            if (node === null || node.type.name !== value.typeName) return null;
            const nextEnd = startRes.pos + node.nodeSize;
            if (innerRes.pos < startRes.pos + 1 || innerRes.pos > nextEnd - 1) return null;
            return {
              pos: startRes.pos,
              end: nextEnd,
              innerPos: innerRes.pos,
              typeName: value.typeName,
              ...(value.yjs !== undefined && { yjs: value.yjs }),
            };
          },
        },
        view: () => ({
          update(view, prevState) {
            const prev = baseInsertTargetKey.getState(prevState) ?? null;
            const next = baseInsertTargetKey.getState(view.state) ?? null;
            if (prev !== null && next === null) onLost();
          },
        }),
      }),
  );

/**
 * Inserts a ```base block at the tracked `/base` target (never following a later selection change),
 * ensures a visible paragraph follows it, and moves selection into that visible paragraph.
 */
export function insertBaseEmbedAtTarget(
  view: EditorView,
  target: BaseInsertTarget,
  ref: BaseEmbedRef,
): boolean {
  if (!view.editable) return false;
  const codeBlockType = view.state.schema.nodes.code_block;
  const paragraphType = view.state.schema.nodes.paragraph;
  if (codeBlockType === undefined) return false;

  const liveNode = view.state.doc.nodeAt(target.pos);
  if (liveNode === null || liveNode.type.name !== target.typeName) return false;

  const serialized = serializeBaseEmbed(ref);
  const baseNode = codeBlockType.create(
    { language: "base" },
    serialized === "" ? null : view.state.schema.text(serialized),
  );

  const $pos = view.state.doc.resolve(target.pos);
  const parent = $pos.parent;
  const index = $pos.index();
  const tr = view.state.tr.setMeta(baseEmbedInternalMeta, true).setMeta(baseInsertTargetKey, null);
  let afterBasePos: number;

  if (
    liveNode.type.name === "paragraph" &&
    liveNode.content.size === 0 &&
    parent.canReplaceWith(index, index + 1, codeBlockType)
  ) {
    tr.replaceWith(target.pos, target.pos + liveNode.nodeSize, baseNode);
    afterBasePos = target.pos + baseNode.nodeSize;
  } else {
    let insertedAt: number | null = null;
    for (let depth = $pos.depth; depth >= 0; depth--) {
      const container = depth === 0 ? view.state.doc : $pos.node(depth);
      const afterIndex = $pos.index(depth) + 1;
      if (container.canReplaceWith(afterIndex, afterIndex, codeBlockType)) {
        insertedAt = depth === $pos.depth ? target.pos + liveNode.nodeSize : $pos.after(depth + 1);
        break;
      }
    }
    if (insertedAt === null) return false;
    tr.insert(insertedAt, baseNode);
    afterBasePos = insertedAt + baseNode.nodeSize;
  }

  // Ensure a visible paragraph immediately after the embed and move caret into it so typing/pasting
  // never lands inside the hidden ```base code source.
  const nextSibling = tr.doc.nodeAt(afterBasePos);
  if (paragraphType !== undefined && (nextSibling === null || nextSibling.type.name !== "paragraph")) {
    const $after = tr.doc.resolve(afterBasePos);
    if ($after.parent.canReplaceWith($after.index(), $after.index(), paragraphType)) {
      tr.insert(afterBasePos, paragraphType.create());
    }
  }
  const visibleAfter = tr.doc.nodeAt(afterBasePos);
  if (visibleAfter !== null && visibleAfter.type.name === "paragraph") {
    tr.setSelection(TextSelection.create(tr.doc, afterBasePos + 1));
  }
  view.dispatch(tr);
  return true;
}

function isBaseCodeBlock(node: ProseMirrorNode | null): boolean {
  return (
    node !== null &&
    node.type.name === "code_block" &&
    String(node.attrs.language ?? "")
      .trim()
      .toLowerCase() === "base"
  );
}

/** Whether the ```base block at `blockPos` currently has its raw source folded closed. */
export function isClosedBaseEmbedAt(view: EditorView, blockPos: number): boolean {
  if (!isBaseCodeBlock(view.state.doc.nodeAt(blockPos))) return false;
  const dom = view.nodeDOM(blockPos);
  return !(dom instanceof HTMLElement && dom.dataset.source === "open");
}

function closedBaseBlockContaining(view: EditorView, pos: number): number | null {
  const { doc } = view.state;
  const clamped = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(clamped);
  for (let depth = $pos.depth; depth >= 1; depth--) {
    const ancestor = $pos.node(depth);
    if (isBaseCodeBlock(ancestor)) {
      const blockPos = $pos.before(depth);
      if (isClosedBaseEmbedAt(view, blockPos)) return blockPos;
    }
  }
  return null;
}

/**
 * Focuses the editor while keeping the caret out of any closed ```base source.
 * Never mutates the document (zero Yjs updates).
 */
export function focusOutsideClosedBaseEmbed(view: EditorView): void {
  const { from, to } = view.state.selection;
  if (closedBaseBlockContaining(view, from) !== null || closedBaseBlockContaining(view, to) !== null) {
    let targetPos: number | null = null;
    view.state.doc.descendants((node, pos) => {
      if (targetPos !== null) return false;
      if (node.isTextblock && !(isBaseCodeBlock(node) && isClosedBaseEmbedAt(view, pos))) {
        targetPos = pos + 1;
        return false;
      }
      return true;
    });
    if (targetPos !== null) {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, targetPos)));
    }
  }
  view.focus();
}

/**
 * Prevents accidental typing or pasting into the hidden `<code>` of a folded ```base block
 * (`data-source="closed"`), while allowing whole-block ops, remote Yjs sync, and explicit edits
 * once the user opens "Show code" (`data-source="open"`).
 */
export const baseSourceGuardPlugin = () =>
  $prose(() => {
    let viewRef: EditorView | null = null;
    return new Plugin({
      view(view) {
        viewRef = view;
        return {
          destroy() {
            viewRef = null;
          },
        };
      },
      filterTransaction(tr, state) {
        if (!tr.docChanged) return true;
        if (tr.getMeta(ySyncPluginKey) !== undefined) return true;
        if (tr.getMeta(baseEmbedInternalMeta) === true) return true;
        const view = viewRef;
        if (view === null) return true;

        const closedBlocks: { start: number; end: number }[] = [];
        state.doc.descendants((node, pos) => {
          if (isBaseCodeBlock(node) && isClosedBaseEmbedAt(view, pos)) {
            closedBlocks.push({ start: pos, end: pos + node.nodeSize });
            return false;
          }
          return true;
        });
        if (closedBlocks.length === 0) return true;

        for (const step of tr.steps) {
          let blocked = false;
          const map = step.getMap();
          map.forEach((oldStart, oldEnd) => {
            if (blocked) return;
            for (const block of closedBlocks) {
              const touchesInterior = oldStart < block.end - 1 && oldEnd > block.start + 1;
              const insertInside =
                oldStart === oldEnd && oldStart >= block.start + 1 && oldStart <= block.end - 1;
              const coversWholeBlock = oldStart <= block.start && oldEnd >= block.end;
              if ((touchesInterior || insertInside) && !coversWholeBlock) {
                blocked = true;
                return;
              }
            }
          });
          if (blocked) return false;
          for (const block of closedBlocks) {
            block.start = map.map(block.start, 1);
            block.end = map.map(block.end, -1);
          }
        }
        return true;
      },
      props: {
        handleTextInput(view, from, to) {
          return (
            closedBaseBlockContaining(view, from) !== null || closedBaseBlockContaining(view, to) !== null
          );
        },
        handlePaste(view) {
          const { from, to } = view.state.selection;
          return (
            closedBaseBlockContaining(view, from) !== null || closedBaseBlockContaining(view, to) !== null
          );
        },
      },
    });
  });

export type BaseEmbedPortalEntry = {
  id: string;
  host: HTMLElement;
  source: string;
  editable: boolean;
  updateRef: (next: BaseEmbedRef, expectedSource?: string) => boolean;
};

export type BaseEmbedRegistry = {
  upsert: (entry: BaseEmbedPortalEntry) => void;
  remove: (id: string) => void;
};

export type BaseEmbedNodeText = {
  showSource: string;
  hideSource: string;
};

let nextEmbedId = 0;

class BaseEmbedView implements NodeView {
  readonly dom = document.createElement("div");
  readonly contentDOM = document.createElement("code");
  readonly #id = `base-embed-${++nextEmbedId}`;
  readonly #bar = document.createElement("div");
  readonly #pre = document.createElement("pre");
  readonly #host = document.createElement("div");
  readonly #select: HTMLSelectElement;
  readonly #destroySelect: () => void;
  readonly #sourceToggle = document.createElement("button");
  #destroyed = false;

  constructor(
    private node: ProseMirrorNode,
    private readonly view: EditorView,
    private readonly getPos: () => number | undefined,
    private readonly context: CodeBlockExtensionContext,
    private readonly text: () => BaseEmbedNodeText,
    private readonly registry: BaseEmbedRegistry,
    private readonly isEditable: () => boolean,
  ) {
    this.dom.className = "wiki-base-embed";

    this.#bar.className = "wiki-base-embed__bar";
    this.#bar.contentEditable = "false";
    const { select, destroy } = context.createSelect("base", (nextLanguage) =>
      this.#onLanguageChange(nextLanguage),
    );
    this.#select = select;
    this.#destroySelect = destroy;

    this.#sourceToggle.type = "button";
    this.#sourceToggle.className = "vr-button vr-button--ghost vr-button--sm";
    this.#sourceToggle.addEventListener("click", this.#onToggleSource);
    this.#bar.append(this.#select, this.#sourceToggle);

    this.#pre.className = "wiki-base-embed__source";
    this.#pre.dataset.language = "base";
    this.#pre.append(this.contentDOM);

    this.#host.className = "wiki-base-embed__host";
    this.#host.contentEditable = "false";

    this.dom.append(this.#bar, this.#pre, this.#host);

    this.#setSourceOpen(false);
    this.#syncEditable();
    context.editableListeners.add(this.#syncEditable);
    this.#publish();
  }

  #canEdit(): boolean {
    return !this.#destroyed && this.view.editable && this.isEditable();
  }

  #setSourceOpen(open: boolean) {
    const visible = open && this.#canEdit();
    this.dom.dataset.source = visible ? "open" : "closed";
    this.#pre.hidden = !visible;
    this.contentDOM.contentEditable = visible ? "true" : "false";
    const labels = this.text();
    this.#sourceToggle.textContent = visible ? labels.hideSource : labels.showSource;
    this.#sourceToggle.setAttribute("aria-expanded", String(visible));
  }

  readonly #onToggleSource = () => {
    if (!this.#canEdit()) return;
    this.#setSourceOpen(this.dom.dataset.source !== "open");
  };

  #onLanguageChange(nextLanguage: string) {
    if (!this.#canEdit()) {
      this.#select.value = "base";
      return;
    }
    const pos = this.getPos();
    if (pos === undefined) return;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null || current.type !== this.node.type) return;
    if (String(current.attrs.language ?? "") === nextLanguage) return;
    this.view.dispatch(
      this.view.state.tr
        .setMeta(baseEmbedInternalMeta, true)
        .setNodeMarkup(pos, undefined, { ...current.attrs, language: nextLanguage }),
    );
  }

  readonly #updateRef = (next: BaseEmbedRef, expectedSource?: string): boolean => {
    if (!this.#canEdit()) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const current = this.view.state.doc.nodeAt(pos);
    if (current === null || current.type !== this.node.type) return false;
    if (!isBaseCodeBlock(current)) return false;
    if (expectedSource !== undefined && current.textContent !== expectedSource) return false;
    const serialized = serializeBaseEmbed(next);
    if (current.textContent === serialized) return false;
    const from = pos + 1;
    const to = pos + current.nodeSize - 1;
    this.view.dispatch(
      this.view.state.tr
        .setMeta(baseEmbedInternalMeta, true)
        .replaceWith(from, to, this.view.state.schema.text(serialized)),
    );
    return true;
  };

  readonly #syncEditable = () => {
    const canEdit = this.#canEdit();
    this.#bar.hidden = !canEdit;
    this.#select.hidden = !canEdit;
    this.#select.disabled = !canEdit;
    this.#sourceToggle.hidden = !canEdit;
    this.#sourceToggle.disabled = !canEdit;
    if (!canEdit && this.dom.dataset.source === "open") {
      this.#setSourceOpen(false);
    } else if (!canEdit) {
      this.contentDOM.contentEditable = "false";
    }
    this.#publish();
  };

  #publish() {
    if (this.#destroyed) return;
    this.registry.upsert({
      id: this.#id,
      host: this.#host,
      source: this.node.textContent,
      editable: this.#canEdit(),
      updateRef: this.#updateRef,
    });
  }

  update(node: ProseMirrorNode): boolean {
    if (node.type !== this.node.type || !isBaseCodeBlock(node)) return false;
    this.node = node;
    this.#syncEditable();
    return true;
  }

  stopEvent(event: Event): boolean {
    if (this.dom.dataset.source !== "open") return true;
    return event.target instanceof globalThis.Node && !this.contentDOM.contains(event.target);
  }

  ignoreMutation(mutation: { type: string; target: globalThis.Node }): boolean {
    if (this.#host.contains(mutation.target)) return true;
    if (mutation.type === "attributes" && mutation.target === this.contentDOM) return true;
    return mutation.type !== "selection" && !this.contentDOM.contains(mutation.target);
  }

  destroy() {
    this.#destroyed = true;
    this.context.editableListeners.delete(this.#syncEditable);
    this.#sourceToggle.removeEventListener("click", this.#onToggleSource);
    this.#destroySelect();
    this.registry.remove(this.#id);
  }
}

export function createBaseEmbedRenderer(options: {
  text: () => BaseEmbedNodeText;
  registry: BaseEmbedRegistry;
  isEditable: () => boolean;
}): CodeBlockRenderer {
  return (node, view, getPos, context) =>
    new BaseEmbedView(node, view, getPos, context, options.text, options.registry, options.isEditable);
}

/** Content rendered inside each ```base NodeView host via `createPortal` from `Editor.tsx`. */
export function BaseEmbedPortal({
  workspaceId,
  source,
  editable,
  onReconfigure,
}: {
  workspaceId: string | undefined;
  source: string;
  editable: boolean;
  onReconfigure: () => void;
}) {
  const t = useMessages("wiki");
  const parsed = parseBaseEmbed(source);
  if (!parsed.ok) {
    return (
      <div className="wiki-base-embed__state" role="note">
        <p className="wiki-base-embed__message">
          {parsed.reason === "empty" ? t("baseEmbed.empty") : t("baseEmbed.invalid")}
        </p>
        {editable && workspaceId !== undefined && (
          <div className="wiki-base-embed__actions">
            <Button size="sm" variant="quiet" onClick={onReconfigure}>
              {t("baseEmbed.selectView")}
            </Button>
          </div>
        )}
      </div>
    );
  }
  if (workspaceId === undefined) {
    return (
      <div className="wiki-base-embed__state" role="note">
        <p className="wiki-base-embed__message">{t("baseEmbed.noWorkspace")}</p>
      </div>
    );
  }
  return (
    <Suspense
      fallback={
        <div className="wiki-base-embed__state" role="status">
          <p className="wiki-base-embed__message">{t("baseEmbed.loading")}</p>
        </div>
      }
    >
      <LazyEmbeddedBaseView
        workspaceId={workspaceId}
        baseId={parsed.ref.baseId}
        viewId={parsed.ref.viewId}
        editable={editable}
        onReconfigure={editable ? onReconfigure : undefined}
      />
    </Suspense>
  );
}

/** Modal picker for `/base` insertion and re-selecting a view on an existing ```base block. */
export function BasePickerDialog({
  workspaceId,
  mode,
  initial,
  editable,
  onSelect,
  onClose,
}: {
  workspaceId: string;
  mode: "insert" | "edit";
  initial: BaseEmbedRef | null;
  editable: boolean;
  onSelect: (ref: BaseEmbedRef) => void;
  onClose: () => void;
}) {
  const t = useMessages("wiki");
  const filesT = useMessages("files");
  const common = useMessages("common");
  const describe = useErrorMessage("files");
  const formId = useId();
  const baseSelectId = useId();
  const viewSelectId = useId();
  const submittedRef = useRef(false);

  const [selectedBaseId, setSelectedBaseId] = useState(initial?.baseId ?? "");
  const [selectedViewId, setSelectedViewId] = useState(initial?.viewId ?? "");
  const [missingNotice, setMissingNotice] = useState<"base" | "view" | null>(null);

  const bases = useApiQuery("listBases", { workspaceId }, { refetchOnMount: "always" });
  const basesReady = !bases.isPending && !bases.isFetching && !bases.isError;
  const availableBases = !bases.isError ? (bases.data ?? []) : [];
  const baseStillListed =
    basesReady && selectedBaseId !== "" && availableBases.some((each) => each.id === selectedBaseId);

  // Separate insert defaults from edit mode: in edit mode, never silently pick another Base.
  useEffect(() => {
    if (!basesReady) return;
    if (availableBases.length === 0) return;
    if (selectedBaseId !== "" && availableBases.some((each) => each.id === selectedBaseId)) return;
    if (mode === "insert") {
      const first = availableBases[0];
      if (first !== undefined) {
        setSelectedBaseId(first.id);
        setSelectedViewId("");
      }
      return;
    }
    if (selectedBaseId !== "") {
      setSelectedBaseId("");
      setSelectedViewId("");
      setMissingNotice("base");
    }
  }, [basesReady, availableBases, selectedBaseId, mode]);

  const baseDetail = useApiQuery(
    "getBase",
    { workspaceId, baseId: selectedBaseId },
    { enabled: selectedBaseId !== "" && !bases.isError, refetchOnMount: "always" },
  );

  // Guard against stale responses and cached data after a failed refetch (`403`/`404`/`503`).
  const detailReady = !baseDetail.isPending && !baseDetail.isFetching && !baseDetail.isError;
  const loadedBase =
    basesReady && detailReady && baseStillListed && baseDetail.data?.id === selectedBaseId
      ? baseDetail.data
      : undefined;
  const views = loadedBase?.views ?? [];

  // Separate insert defaults from edit mode: in edit mode, a removed view clears to "" and warns
  // instead of silently falling back to `views[0]`.
  useEffect(() => {
    if (loadedBase === undefined) return;
    if (selectedViewId !== "" && loadedBase.views.some((each) => each.id === selectedViewId)) return;
    if (mode === "insert") {
      setSelectedViewId(loadedBase.views[0]?.id ?? "");
      return;
    }
    if (selectedViewId !== "") {
      setSelectedViewId("");
      setMissingNotice("view");
    } else if (
      initial !== null &&
      initial.baseId === loadedBase.id &&
      !loadedBase.views.some((each) => each.id === initial.viewId)
    ) {
      setMissingNotice("view");
    }
  }, [loadedBase, selectedViewId, mode, initial]);

  useEffect(() => {
    if (!editable) onClose();
  }, [editable, onClose]);

  const canSubmit =
    editable &&
    basesReady &&
    detailReady &&
    baseStillListed &&
    selectedViewId !== "" &&
    loadedBase !== undefined &&
    views.some((each) => each.id === selectedViewId);

  const submit = () => {
    if (submittedRef.current || !canSubmit) return;
    submittedRef.current = true;
    onSelect({ baseId: selectedBaseId, viewId: selectedViewId });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        size="sm"
        title={t("baseEmbed.pickerTitle")}
        closeLabel={common("action.close")}
        footer={
          <>
            <Button variant="quiet" onClick={onClose}>
              {t("baseEmbed.pickerCancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId} disabled={!canSubmit}>
              {mode === "edit" ? t("baseEmbed.pickerSave") : t("baseEmbed.pickerConfirm")}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          className="wiki-base-picker"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {bases.isError ? (
            <Callout tone="danger" role="alert" title={t("baseEmbed.pickerLoadFailed")}>
              {describe(bases.error)}
            </Callout>
          ) : basesReady && availableBases.length === 0 ? (
            <p className="wiki-base-picker__note">{t("baseEmbed.pickerEmpty")}</p>
          ) : (
            <>
              {missingNotice === "base" && (
                <p className="wiki-base-picker__note" role="status">
                  {t("baseEmbed.pickerBaseMissing")}
                </p>
              )}
              <Field label={t("baseEmbed.pickerBase")} controlId={baseSelectId} required>
                <select
                  id={baseSelectId}
                  className="wiki-base-picker__select"
                  value={selectedBaseId}
                  disabled={!basesReady}
                  onChange={(event) => {
                    setSelectedBaseId(event.target.value);
                    setSelectedViewId("");
                    setMissingNotice(null);
                  }}
                >
                  <option value="">{t("baseEmbed.pickerBasePlaceholder")}</option>
                  {availableBases.map((each) => (
                    <option key={each.id} value={each.id}>
                      {each.title}
                    </option>
                  ))}
                </select>
              </Field>
              {selectedBaseId !== "" &&
                (baseDetail.isError ? (
                  <Callout tone="danger" role="alert" title={t("baseEmbed.pickerViewsFailed")}>
                    {describe(baseDetail.error)}
                  </Callout>
                ) : loadedBase !== undefined && views.length === 0 ? (
                  <p className="wiki-base-picker__note">{t("baseEmbed.pickerNoViews")}</p>
                ) : (
                  <>
                    {missingNotice === "view" && (
                      <p className="wiki-base-picker__note" role="status">
                        {t("baseEmbed.pickerViewMissing")}
                      </p>
                    )}
                    <Field label={t("baseEmbed.pickerView")} controlId={viewSelectId} required>
                      <select
                        id={viewSelectId}
                        className="wiki-base-picker__select"
                        value={selectedViewId}
                        disabled={loadedBase === undefined}
                        onChange={(event) => {
                          setSelectedViewId(event.target.value);
                          setMissingNotice(null);
                        }}
                      >
                        <option value="">{t("baseEmbed.pickerViewPlaceholder")}</option>
                        {views.map((view) => {
                          const typeLabel = filesT(`view.type.${view.type}`);
                          const trimmed = view.name.trim();
                          const label =
                            trimmed === "" || trimmed.toLowerCase() === typeLabel.toLowerCase()
                              ? typeLabel
                              : `${trimmed} (${typeLabel})`;
                          return (
                            <option key={view.id} value={view.id}>
                              {label}
                            </option>
                          );
                        })}
                      </select>
                    </Field>
                  </>
                ))}
            </>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
