// The wiki's block editor: Milkdown (ProseMirror) with the engine's Markdown schema, the same one the
// server reads and writes, bound to the page's live Y.Doc. `/` changes the block, `[[` links a page,
// a handle drags a block, and the cursors of the others on the page show where they are; the block an
// agent just changed is lit for a few seconds. The changes agents proposed stand by their passage
// (proposals.ts), a table has its controls (tables.ts) and a diagram is drawn (mermaid.ts). Without a live
// document (it is still connecting, or the server refused it), the published text is shown read only.
import {
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  Editor as Milkdown,
  parserCtx,
  rootCtx,
  serializerCtx,
} from "@milkdown/kit/core";
import { BlockProvider, block } from "@milkdown/kit/plugin/block";
import { clipboard } from "@milkdown/kit/plugin/clipboard";
import { cursor } from "@milkdown/kit/plugin/cursor";
import { indent } from "@milkdown/kit/plugin/indent";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { NodeSelection, Plugin, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { collab, collabServiceCtx } from "@milkdown/plugin-collab";
import { isApiError } from "@vanr/client";
import {
  configureWikiMarkdown,
  linkLabel,
  wikiLinkNode,
  wikiMarkdownPlugins,
} from "@vanr/engine/wiki/milkdown";
import { Button, Callout, ConfirmDialog, Icon } from "@vanr/ui";
import { FilePlus, FileText, GripVertical, type LucideIcon, Plus } from "lucide-react";
import {
  type ChangeEvent,
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  prosemirrorToYXmlFragment,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
  yXmlFragmentToProseMirrorRootNode,
} from "y-prosemirror";
import * as Y from "yjs";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useMessages } from "../../../i18n/react.tsx";
import type { Live } from "../page/collab.ts";
import { sameTocHeadings, type TocHeading } from "../page/PageToc.tsx";
import { BlockMenu } from "./BlockMenu.tsx";
import { BubbleMenu, type SelectionRect } from "./BubbleMenu.tsx";
import {
  applyLinkMark,
  type BlockTarget,
  deleteBlock,
  duplicateBlock,
  type InlineMarkKind,
  insertParagraphAfterBlock,
  inspectSelection,
  moveBlock,
  removeLinkMark,
  resolveBlockTarget,
  type SelectionFormatState,
  type TurnIntoKind,
  toggleInlineMark,
  turnBlockInto,
} from "./blockOps.ts";
import { callouts } from "./callout.ts";
import { codeBlocks } from "./code-block.ts";
import { type CommentHighlights, commentHighlightsKey, commentHighlightsPlugin } from "./comments-plugin.ts";
import {
  blockTargetKey,
  blockTargetPlugin,
  type EditorHooks,
  openForcedSlashMeta,
  type TrackedBlockTarget,
  type Trigger,
  taskCheckboxes,
  triggerPlugin,
  wikiLinkInputRule,
  wikiLinkView,
} from "./plugins.ts";
import { type Proposed, proposedChanges, proposedKey } from "./proposals.ts";
import { type ProvenanceOverlay, provenanceBlocks, provenanceKey } from "./provenance.ts";
import { filterSlash, fold, type SlashCategory, type SlashItem } from "./slash.ts";
import { configureTables, tables } from "./tables.ts";
import { toggles } from "./toggle.ts";
import {
  inlineUploadPlugin,
  insertUploadedAssets,
  normalizeUploadFileName,
  resolveUploadedAsset,
  resolveUploadScope,
  type UploadDropRequest,
  type UploadedInlineAsset,
  type UploadMode,
  validateUploadFile,
  type WikiFileUploader,
  type WikiUploadAccess,
} from "./upload.ts";

export type LinkCandidate = { slug: string; title: string; folder: string; altTitles: readonly string[] };

export type EditorHandle = {
  /**
   * Scrolls to the heading with this text in the open document, the `nth` one (from 0) when several
   * share it; false when there is none.
   */
  scrollToHeading: (text: string, nth?: number) => boolean;
  /** Scrolls to the `index`-th H1–H4 heading in document order (used by PageToc); false when absent. */
  scrollToTocHeading: (index: number) => boolean;
  /** Scrolls to an inline comment highlight matching `annotationId`; false when not found. */
  scrollToComment: (annotationId: string) => boolean;
  focus: () => void;
  /** Whether the mounted editor serializes to empty Markdown; null while Milkdown is still mounting. */
  isEmpty: () => boolean | null;
  /** Replaces the open document with parsed Markdown and focuses it; false when not applied. */
  setMarkdown: (markdown: string, options?: { onlyIfEmpty?: boolean }) => boolean;
  /**
   * Markdown as the editor's text, read with the editor's own parser and its blocks apart by a blank
   * line, as a picked passage is reported; null while there is no editor.
   */
  textOf: (markdown: string) => string | null;
  /**
   * Whether the synced live document currently differs from the published Markdown (for edits that
   * arrived in the initial Yjs sync before the server flushed its draft flag).
   */
  liveDiffers: (markdown: string) => boolean;
  /** Serializes the open document to Markdown, or null while there is no editor. */
  readMarkdown: () => string | null;
  /** Selects a ProseMirror text range inside the editor and focuses it when editable. */
  selectRange: (from: number, to: number) => boolean;
  /** Selects a ProseMirror node at `pos` with NodeSelection. */
  selectNode: (pos: number) => boolean;
  /** Inserts text at the current selection (no-op when read-only). */
  insertText: (text: string) => boolean;
  /** Returns the current ProseMirror selection offsets and selected text, or null while unmounted. */
  readSelection: () => { from: number; to: number; text: string } | null;
};

export type EditorSource = { kind: "live"; live: Live } | { kind: "static"; body: string };

type Props = {
  source: EditorSource;
  editable: boolean;
  /** The editor's accessible name. */
  label: string;
  pages: readonly LinkCandidate[];
  hooks: Omit<EditorHooks, "trigger" | "menuKey" | "links" | "hasSlashMatch">;
  /** The changes waiting for a decision, shown by the passage each one replaces. */
  proposed: Proposed;
  /** Optional inline highlights for open anchored comments. */
  commentHighlights?: CommentHighlights | null;
  /** Optional discrete per-block Human vs Agent provenance overlay. */
  provenance?: ProvenanceOverlay | null;
  /** Workspace ID for inline image and attachment uploads. */
  workspaceId?: string;
  /** Page slug/ID used to drop in-flight uploads after navigation. */
  pageId?: string;
  /** Page ACL scope: channel pages send `channelId`; private pages ask for confirmation first. */
  access?: WikiUploadAccess;
  /** Uploads a file to the workspace Drive (`POST /files/files`). */
  onUploadFile?: WikiFileUploader;
  /** One of them, as the person reads and decides it; `edited` when the text by it is not the published one. */
  renderChange: (key: string, edited: boolean) => ReactNode;
  /** The passage selected now, with a little of the text around it (null: nothing selected). */
  onPick?: (picked: Picked | null) => void;
  /** Triggered when the person asks to comment on the currently selected passage. */
  onComment?: (picked: Picked) => void;
  /** Triggered when a person clicks an inline comment highlight in the document. */
  onSelectComment?: (annotationId: string) => void;
  /** Triggered when the document's H1–H4 headings change (initial mount and live edits). */
  onHeadingsChange?: (headings: TocHeading[]) => void;
  /** The editor is made and holds its document: the live one, or the published text read only. */
  onReady?: (kind: EditorSource["kind"]) => void;
};

export type Picked = { quote: string; before: string; after: string };

/**
 * A selection without the spaces at its ends, which go to the text around it so that the quote and its
 * context still meet; null when only spaces were selected.
 */
export function trimPicked(raw: string, before: string, after: string): Picked | null {
  const quote = raw.trim();
  if (quote === "") return null;
  const lead = raw.slice(0, raw.length - raw.trimStart().length);
  const trail = raw.slice(raw.trimEnd().length);
  return { quote, before: before + lead, after: trail + after };
}

const AROUND = 64;
const BLOCKS = "\n\n";

function visibleHeadingText(heading: ProseNode): string {
  const parts: string[] = [];
  heading.descendants((child) => {
    if (child.isText && child.text !== undefined) {
      parts.push(child.text);
      return false;
    }
    if (child.type.name === "wiki_link") {
      parts.push(linkLabel(String(child.attrs.raw ?? "")));
      return false;
    }
    if (child.type.name === "wiki_mention") {
      const kind = String(child.attrs.kind ?? "");
      if (kind !== "") parts.push(`@${kind}`);
      return false;
    }
    if (child.type.name === "wiki_raw") {
      parts.push(String(child.attrs.raw ?? ""));
      return false;
    }
    if (child.type.name === "image") {
      const alt = String(child.attrs.alt ?? "");
      if (alt !== "") parts.push(alt);
      return false;
    }
    return true;
  });
  return parts.join("").trim();
}

function extractDocHeadings(doc: ProseNode): TocHeading[] {
  const items: TocHeading[] = [];
  const seen = new Map<string, number>();
  let domIndex = 0;
  doc.descendants((node) => {
    if (node.type.name !== "heading") return true;
    const level = Number(node.attrs.level ?? 1);
    if (level < 1 || level > 4) return false;
    const currentIndex = domIndex;
    domIndex += 1;
    const text = visibleHeadingText(node);
    if (text === "") return false;
    const norm = text.toLowerCase();
    const nth = seen.get(norm) ?? 0;
    seen.set(norm, nth + 1);
    items.push({ level, text, nth, index: currentIndex, id: `${level}:${norm}:${nth}` });
    return false;
  });
  return items;
}

/** Emits the document's headings on mount and whenever the ProseMirror document changes. */
const headingsPlugin = (onHeadings: () => ((headings: TocHeading[]) => void) | undefined) =>
  $prose(
    () =>
      new Plugin({
        view(initialView) {
          let last = extractDocHeadings(initialView.state.doc);
          onHeadings()?.(last);
          return {
            update(view, previous) {
              if (previous.doc.eq(view.state.doc)) return;
              const next = extractDocHeadings(view.state.doc);
              if (sameTocHeadings(last, next)) return;
              last = next;
              onHeadings()?.(next);
            },
          };
        },
      }),
  );

type SelectionSnapshot = {
  format: SelectionFormatState;
  picked: Picked | null;
  rect: SelectionRect;
};

function measureSelectionRect(view: EditorView, from: number, to: number): SelectionRect {
  const domSelection = window.getSelection();
  if (domSelection !== null && domSelection.rangeCount > 0 && !domSelection.isCollapsed) {
    const anchor = domSelection.anchorNode;
    const focus = domSelection.focusNode;
    if (anchor !== null && focus !== null && view.dom.contains(anchor) && view.dom.contains(focus)) {
      const rect = domSelection.getRangeAt(0).getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      }
    }
  }
  try {
    const start = view.coordsAtPos(from);
    const end = view.coordsAtPos(to);
    return {
      left: Math.min(start.left, end.left),
      right: Math.max(start.right, end.right),
      top: Math.min(start.top, end.top),
      bottom: Math.max(start.bottom, end.bottom),
    };
  } catch {
    const fallback = view.dom.getBoundingClientRect();
    return { left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.top };
  }
}

/**
 * Tracks the editor's selection for both passage commenting (`onPick`) and the floating BubbleMenu,
 * without ever mutating the document.
 */
const selectionPlugin = (callbacks: {
  onPick: () => ((picked: Picked | null) => void) | undefined;
  onSelection: (snapshot: SelectionSnapshot | null) => void;
  onEscape: () => boolean;
}) =>
  $prose(
    () =>
      new Plugin({
        props: {
          handleKeyDown(_view, event) {
            if (event.key === "Escape") return callbacks.onEscape();
            return false;
          },
        },
        view: () => ({
          update(view, previous) {
            if (previous.selection.eq(view.state.selection) && previous.doc.eq(view.state.doc)) return;
            const { selection } = view.state;
            // Strictly restrict BubbleMenu and passage picking to non-empty TextSelection (never NodeSelection).
            if (!(selection instanceof TextSelection) || selection.empty) {
              callbacks.onPick()?.(null);
              callbacks.onSelection(null);
              return;
            }
            const { from, to } = selection;
            // Blocks are apart by a blank line, as in the Markdown, so a passage over two paragraphs is
            // found in the published text.
            const raw = view.state.doc.textBetween(from, to, BLOCKS);
            const size = view.state.doc.content.size;
            const picked = trimPicked(
              raw,
              view.state.doc.textBetween(Math.max(0, from - AROUND), from, BLOCKS),
              view.state.doc.textBetween(to, Math.min(size, to + AROUND), BLOCKS),
            );
            callbacks.onPick()?.(picked);

            const format = raw.trim() === "" ? null : inspectSelection(view.state);
            if (format === null) {
              callbacks.onSelection(null);
              return;
            }
            callbacks.onSelection({
              format,
              picked,
              rect: measureSelectionRect(view, from, to),
            });
          },
          destroy() {
            callbacks.onSelection(null);
          },
        }),
      }),
  );

type MenuItem =
  | { kind: "slash"; item: SlashItem; label: string; description: string; icon: LucideIcon }
  | { kind: "page"; page: LinkCandidate; label: string; icon: LucideIcon }
  | { kind: "create"; title: string; label: string; icon: LucideIcon };

const LINK_HITS = 8;

/** Lights the block an agent just changed: its presence holds a cursor there for a few seconds. */
const agentBlocks = (awareness: () => Live["provider"]["awareness"]) =>
  $prose(
    () =>
      new Plugin({
        props: {
          decorations(state) {
            const sync = ySyncPluginKey.getState(state);
            const presence = awareness();
            if (!sync?.binding || presence === null) return null;
            const marks: Decoration[] = [];
            for (const peer of presence.getStates().values()) {
              if (peer.user?.kind !== "agent" || peer.cursor?.anchor === undefined) continue;
              const at = relativePositionToAbsolutePosition(
                sync.doc,
                sync.type,
                Y.createRelativePositionFromJSON(peer.cursor.anchor),
                sync.binding.mapping,
              );
              if (at === null || at > state.doc.content.size) continue;
              const $at = state.doc.resolve(at);
              if ($at.depth >= 1)
                marks.push(Decoration.node($at.before(1), $at.after(1), { class: "wiki-block--agent" }));
            }
            return DecorationSet.create(state.doc, marks);
          },
        },
      }),
  );

/** The caret of someone else on the page, with their name. */
function caret(user: { name?: string; color?: string; kind?: string }): HTMLElement {
  const mark = document.createElement("span");
  const agent = user.kind === "agent";
  mark.className = agent ? "wiki-cursor wiki-cursor--agent" : "wiki-cursor";
  if (!agent && user.color !== undefined) mark.style.setProperty("--wiki-who", user.color);
  const label = document.createElement("span");
  label.className = "wiki-cursor__label";
  label.textContent = user.name ?? "";
  mark.append(label);
  return mark;
}

export const Editor = forwardRef<EditorHandle, Props>(function Editor(props, ref) {
  const t = useMessages("wiki");
  const common = useMessages("common");
  const describeError = useErrorMessage("wiki");
  const containerRef = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const gripButtonRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const blockMenuRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const keyboardMenuNavRef = useRef(false);
  const blockProviderRef = useRef<BlockProvider | null>(null);
  const draggedRef = useRef(false);
  const preGripSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const pendingSlashInsertPosRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const uploadEpochRef = useRef(0);
  const activeUploadControllersRef = useRef(new Set<AbortController>());
  const editorRef = useRef<Milkdown | null>(null);
  const editable = useRef(props.editable);
  const latest = useRef(props);
  latest.current = props;
  const words = useRef(t);
  words.current = t;
  const describeErrorRef = useRef(describeError);
  describeErrorRef.current = describeError;
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [active, setActive] = useState(0);
  const [selectionUi, setSelectionUi] = useState<SelectionSnapshot | null>(null);
  const [dismissedSelection, setDismissedSelection] = useState<{ from: number; to: number } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    fileName: string;
    current: number;
    total: number;
  } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [pendingPrivateUpload, setPendingPrivateUpload] = useState<{
    files: File[];
    mode: UploadMode;
    pos?: number;
  } | null>(null);
  const selectionUiRef = useRef<SelectionSnapshot | null>(null);
  selectionUiRef.current = selectionUi;
  const dismissedSelectionRef = useRef<{ from: number; to: number } | null>(null);
  dismissedSelectionRef.current = dismissedSelection;
  const [blockMenu, setBlockMenu] = useState<{
    target: BlockTarget;
    anchor: { left: number; top: number };
  } | null>(null);
  const menu = useRef<{ items: MenuItem[]; active: number; pick: (item: MenuItem) => void }>({
    items: [],
    active: 0,
    pick: () => {},
  });

  const hooks = useRef<EditorHooks>({
    resolve: (target) => latest.current.hooks.resolve(target),
    open: (slug, anchor) => latest.current.hooks.open(slug, anchor),
    create: (title) => latest.current.hooks.create(title),
    openFile: (fileId) => latest.current.hooks.openFile(fileId),
    imageUrl: (fileId) => latest.current.hooks.imageUrl(fileId),
    href: (resolved, target, anchor) => latest.current.hooks.href(resolved, target, anchor),
    links: new Set(),
    hasSlashMatch: (query, place) =>
      filterSlash(
        query,
        (item) => words.current(`slash.${item.id}`),
        place,
        (item) => words.current(`slash.desc.${item.id}`),
      ).length > 0,
    trigger: (next) =>
      setTrigger((current) =>
        current !== null &&
        next !== null &&
        current.kind === next.kind &&
        current.from === next.from &&
        current.query === next.query
          ? current
          : next,
      ),
    menuKey: (key) => {
      const open = menu.current;
      if (open.items.length === 0) return false;
      if (key === "ArrowDown") {
        keyboardMenuNavRef.current = true;
        setActive((index) => (index + 1) % open.items.length);
      } else if (key === "ArrowUp") {
        keyboardMenuNavRef.current = true;
        setActive((index) => (index - 1 + open.items.length) % open.items.length);
      } else {
        const item = open.items[open.active];
        if (item !== undefined) open.pick(item);
      }
      return true;
    },
  });

  // The element each proposed change is drawn in: the editor places it, React fills it.
  const frames = useRef(new Map<string, HTMLElement>());
  const frame = useCallback((key: string) => {
    const made = frames.current.get(key) ?? document.createElement("div");
    frames.current.set(key, made);
    return made;
  }, []);

  const [edited, setEdited] = useState<readonly string[]>([]);

  const showProposed = useCallback(() => {
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setMeta(proposedKey, latest.current.proposed));
    });
  }, []);

  const showComments = useCallback(() => {
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setMeta(commentHighlightsKey, latest.current.commentHighlights ?? null));
    });
  }, []);

  const showProvenance = useCallback(() => {
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setMeta(provenanceKey, latest.current.provenance ?? null));
    });
  }, []);

  const cancelInFlightUploads = useCallback(() => {
    uploadEpochRef.current += 1;
    pendingSlashInsertPosRef.current = null;
    for (const controller of activeUploadControllersRef.current) controller.abort();
    activeUploadControllersRef.current.clear();
    if (mountedRef.current) {
      setUploadProgress(null);
      setPendingPrivateUpload(null);
      setDragActive(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadEpochRef.current += 1;
      for (const controller of activeUploadControllersRef.current) controller.abort();
      activeUploadControllersRef.current.clear();
    };
  }, []);

  const runUpload = useCallback(
    async (batch: { files: readonly File[]; mode: UploadMode; pos?: number; channelId?: string }) => {
      const { workspaceId, pageId, onUploadFile: uploader, source: startedSource } = latest.current;
      if (!editable.current || workspaceId === undefined || uploader === undefined) return;
      if (batch.files.length === 0) return;

      const epoch = uploadEpochRef.current;
      const controller = new AbortController();
      activeUploadControllersRef.current.add(controller);

      const isStale = () =>
        !mountedRef.current ||
        controller.signal.aborted ||
        uploadEpochRef.current !== epoch ||
        !editable.current ||
        latest.current.source !== startedSource ||
        latest.current.workspaceId !== workspaceId ||
        latest.current.pageId !== pageId;

      setUploadError(null);
      const inserted: UploadedInlineAsset[] = [];
      let rejectedInvalidImage = false;
      try {
        for (let i = 0; i < batch.files.length; i++) {
          if (isStale()) return;
          const file = batch.files[i];
          if (file === undefined) continue;
          const fileName = normalizeUploadFileName(file);
          setUploadProgress({ fileName, current: i + 1, total: batch.files.length });
          const uploaded = await uploader({
            workspaceId,
            file,
            fileName,
            channelId: batch.channelId,
            signal: controller.signal,
          });
          if (isStale()) return;
          const asset = resolveUploadedAsset(workspaceId, uploaded, file, batch.mode);
          if (asset === null) {
            rejectedInvalidImage = true;
            continue;
          }
          inserted.push(asset);
        }
        if (isStale()) return;
        if (inserted.length > 0) {
          editorRef.current?.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            if (isStale() || !view.editable) return;
            insertUploadedAssets(view, inserted, batch.pos);
            view.focus();
          });
        }
        if (rejectedInvalidImage) {
          setUploadError(words.current("upload.invalidImage"));
        }
      } catch (error) {
        if (isStale() || (isApiError(error) && error.code === "canceled")) return;
        const message = isApiError(error) ? describeErrorRef.current(error) : words.current("upload.failed");
        setUploadError(message || words.current("upload.failed"));
      } finally {
        activeUploadControllersRef.current.delete(controller);
        if (activeUploadControllersRef.current.size === 0 && mountedRef.current) {
          setUploadProgress(null);
        }
      }
    },
    [],
  );

  const queueUpload = useCallback(
    (request: UploadDropRequest) => {
      if (
        !editable.current ||
        latest.current.workspaceId === undefined ||
        latest.current.onUploadFile === undefined
      ) {
        return;
      }
      if (request.files.length === 0) return;

      for (const file of request.files) {
        const validation = validateUploadFile(file, request.mode);
        if (validation !== null) {
          setUploadError(
            words.current(validation === "tooLarge" ? "upload.tooLarge" : "upload.invalidImage"),
          );
          return;
        }
      }

      setUploadError(null);
      const scope = resolveUploadScope(latest.current.access);
      if (scope.requiresPrivateConfirm) {
        setPendingPrivateUpload({
          files: [...request.files],
          mode: request.mode,
          ...(request.pos !== undefined && { pos: request.pos }),
        });
        return;
      }
      void runUpload({
        files: [...request.files],
        mode: request.mode,
        ...(request.pos !== undefined && { pos: request.pos }),
        ...(scope.channelId !== undefined && { channelId: scope.channelId }),
      });
    },
    [runUpload],
  );

  const queueUploadRef = useRef(queueUpload);
  queueUploadRef.current = queueUpload;

  const confirmPrivateUpload = useCallback(() => {
    if (!editable.current || pendingPrivateUpload === null) {
      setPendingPrivateUpload(null);
      return;
    }
    const batch = pendingPrivateUpload;
    setPendingPrivateUpload(null);
    const scope = resolveUploadScope(latest.current.access);
    void runUpload({
      files: batch.files,
      mode: batch.mode,
      ...(batch.pos !== undefined && { pos: batch.pos }),
      ...(scope.channelId !== undefined && { channelId: scope.channelId }),
    });
  }, [pendingPrivateUpload, runUpload]);

  const openFilePicker = useCallback((kind: "image" | "attachment") => {
    if (
      !editable.current ||
      latest.current.workspaceId === undefined ||
      latest.current.onUploadFile === undefined
    ) {
      return;
    }
    const input = kind === "image" ? imageInputRef.current : attachmentInputRef.current;
    input?.click();
  }, []);

  const handleFileInputChange = (mode: "image" | "attachment") => (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    const pos = pendingSlashInsertPosRef.current ?? undefined;
    pendingSlashInsertPosRef.current = null;
    if (files.length === 0 || !editable.current) return;
    queueUpload({ files, mode, ...(pos !== undefined && { pos }) });
  };

  const source = props.source;
  // The editor is made once per document; everything else reaches it through the refs, since making it
  // again would lose the cursor and the undo history.
  useEffect(() => {
    const container = containerRef.current;
    const element = root.current;
    const grip = handle.current;
    if (container === null || element === null || grip === null) return;
    let disposed = false;
    const live = source.kind === "live" ? source.live : null;
    const onSelection = (snapshot: SelectionSnapshot | null) => {
      if (snapshot === null) {
        setSelectionUi(null);
        setDismissedSelection(null);
        return;
      }
      const dismissed = dismissedSelectionRef.current;
      if (
        dismissed !== null &&
        (dismissed.from !== snapshot.format.from || dismissed.to !== snapshot.format.to)
      ) {
        setDismissedSelection(null);
      }
      setSelectionUi(snapshot);
    };
    const onSelectionEscape = () => {
      const current = selectionUiRef.current;
      if (current === null) return false;
      const dismissed = dismissedSelectionRef.current;
      if (
        dismissed !== null &&
        dismissed.from === current.format.from &&
        dismissed.to === current.format.to
      ) {
        return false;
      }
      setDismissedSelection({ from: current.format.from, to: current.format.to });
      return true;
    };
    const editor = Milkdown.make()
      .config((ctx) => {
        ctx.set(rootCtx, element);
        configureWikiMarkdown(ctx);
        configureTables((control) => words.current(`table.${control}`))(ctx);
        if (source.kind === "static") ctx.set(defaultValueCtx, source.body);
        ctx.update(editorViewOptionsCtx, (options) => ({
          ...options,
          editable: () => editable.current,
          // Read on every update, so a renamed page's editor carries the new title.
          attributes: () => ({
            class: "wiki-prose",
            role: "textbox",
            "aria-multiline": "true",
            "aria-label": latest.current.label,
            // Read, not edited: the text box says so, as its contenteditable does.
            ...(!editable.current && { "aria-readonly": "true" }),
            spellcheck: "true",
          }),
        }));
        ctx.set(block.key, {
          view: () => {
            const provider = new BlockProvider({
              ctx,
              content: grip,
              root: container,
              getOffset: () => 8,
              getPlacement: () => "left-start",
            });
            blockProviderRef.current = provider;
            return {
              update: () => provider.update(),
              destroy: () => {
                if (blockProviderRef.current === provider) blockProviderRef.current = null;
                provider.destroy();
              },
            };
          },
        });
      })
      // First, so an open menu has the arrows before a table moves the cursor with them.
      .use(triggerPlugin(hooks))
      .use(
        inlineUploadPlugin({
          canUpload: () =>
            editable.current &&
            latest.current.workspaceId !== undefined &&
            latest.current.onUploadFile !== undefined,
          onFiles: (request) => queueUploadRef.current(request),
          onDragActive: (activeDrag) => setDragActive(activeDrag),
        }),
      )
      .use(wikiMarkdownPlugins)
      .use(clipboard)
      .use(cursor)
      .use(indent)
      .use(block)
      .use(wikiLinkInputRule)
      .use(wikiLinkView(hooks))
      .use(
        selectionPlugin({
          onPick: () => latest.current.onPick,
          onSelection,
          onEscape: onSelectionEscape,
        }),
      )
      .use(proposedChanges(frame, setEdited))
      .use(commentHighlightsPlugin(() => latest.current.onSelectComment))
      .use(headingsPlugin(() => latest.current.onHeadingsChange))
      .use(provenanceBlocks())
      .use(taskCheckboxes)
      .use(tables)
      .use(
        callouts(() => ({
          typeLabel: words.current("callout.type"),
          info: words.current("callout.info"),
          tip: words.current("callout.tip"),
          warning: words.current("callout.warning"),
          note: words.current("callout.note"),
        })),
      )
      .use(
        toggles(() => ({
          expand: words.current("toggle.expand"),
          collapse: words.current("toggle.collapse"),
        })),
      )
      .use(
        codeBlocks({
          code: () => ({
            languageLabel: words.current("code.language"),
            plain: words.current("code.plain"),
            diff: words.current("code.diff"),
            mermaid: words.current("code.mermaid"),
            copy: words.current("code.copy"),
            copied: words.current("code.copied"),
            copyFailed: words.current("code.copyFailed"),
            copyLabel: words.current("code.copyLabel"),
            copiedLabel: words.current("code.copiedLabel"),
          }),
          diagram: () => ({
            label: words.current("diagram.label"),
            showSource: words.current("diagram.showSource"),
            hideSource: words.current("diagram.hideSource"),
            broken: words.current("diagram.broken"),
            outside: words.current("diagram.outside"),
          }),
        }),
      );
    if (live !== null) editor.use(collab).use(agentBlocks(() => live.provider.awareness));
    editor.use(
      blockTargetPlugin((tracked, view) => {
        if (tracked === null) {
          setBlockMenu(null);
          return;
        }
        const resolved = resolveBlockTarget(view.state, tracked.pos);
        if (
          resolved === null ||
          resolved.node.type.name !== tracked.typeName ||
          JSON.stringify(resolved.node.toJSON()) !== tracked.contentSignature
        ) {
          setBlockMenu(null);
          return;
        }
        setBlockMenu((current) => (current === null ? null : { ...current, target: resolved }));
      }),
    );
    void editor.create().then(() => {
      if (disposed) {
        void editor.destroy();
        return;
      }
      editorRef.current = editor;
      showProposed();
      showComments();
      showProvenance();
      if (live === null) {
        latest.current.onReady?.("static");
        return;
      }
      editor.action((ctx) => {
        const service = ctx.get(collabServiceCtx);
        service.bindDoc(live.doc).setOptions({ yCursorOpts: { cursorBuilder: caret } });
        if (live.provider.awareness !== null) service.setAwareness(live.provider.awareness);
        service.connect();
      });
      latest.current.onReady?.("live");
    });
    return () => {
      disposed = true;
      cancelInFlightUploads();
      editorRef.current = null;
      blockProviderRef.current = null;
      if (editor.status !== "Created") return;
      // The Yjs binding goes first: destroyed under it, the editor's state is gone while the binding
      // still answers the document's updates.
      if (live !== null) editor.action((ctx) => ctx.get(collabServiceCtx).disconnect());
      void editor.destroy();
    };
  }, [source, frame, showProposed, showComments, showProvenance, cancelInFlightUploads]);

  // Cancel any in-flight uploads or pending private confirmation if the page identity changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: page identity changes abort stale uploads.
  useEffect(() => {
    cancelInFlightUploads();
    setUploadError(null);
  }, [props.workspaceId, props.pageId, cancelInFlightUploads]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the changes are read through `latest`; new ones ask the editor to show them.
  useEffect(() => showProposed(), [props.proposed, showProposed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: comment highlights are read through `latest`; updates re-apply pure inline decorations.
  useEffect(() => showComments(), [props.commentHighlights, showComments]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the overlay is read through `latest`; changes re-apply block gutter decorations.
  useEffect(() => showProvenance(), [props.provenance, showProvenance]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the label is read through `latest`; a new one asks the view to apply it.
  useEffect(() => {
    editable.current = props.editable;
    if (!props.editable) {
      cancelInFlightUploads();
      blockProviderRef.current?.hide();
      setBlockMenu(null);
      setTrigger(null);
    }
    setDismissedSelection(null);
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.setProps({});
      if (!props.editable) {
        const hasForced = openForcedSlashMeta.key.getState(view.state)?.forced !== null;
        const hasTracked = (blockTargetKey.getState(view.state) ?? null) !== null;
        if (hasForced || hasTracked) {
          view.dispatch(
            view.state.tr
              .setMeta(openForcedSlashMeta.key, openForcedSlashMeta.close())
              .setMeta(blockTargetKey, null),
          );
        }
      }
    });
  }, [props.editable, props.label]);

  // Track native drag on the handle, block Milkdown's native mouseup focus-steal on non-drag clicks,
  // capture pre-grip TextSelection before Milkdown replaces it with NodeSelection, and close BubbleMenu on focusout.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach native listeners when editable mounts/unmounts handle buttons.
  useEffect(() => {
    const container = containerRef.current;
    const grip = handle.current;
    if (container === null || grip === null) return;
    const addButton = addButtonRef.current;
    const gripButton = gripButtonRef.current;
    const onFocusOut = (event: FocusEvent) => {
      if (!editable.current) return;
      const next = event.relatedTarget;
      if (next instanceof Node && container.contains(next)) return;
      const current = selectionUiRef.current;
      if (current !== null) {
        setDismissedSelection({ from: current.format.from, to: current.format.to });
      }
    };
    const onDragStart = () => {
      draggedRef.current = true;
      preGripSelectionRef.current = null;
      setBlockMenu(null);
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if ((blockTargetKey.getState(view.state) ?? null) !== null) {
          view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
        }
      });
    };
    const onDragEnd = () => {
      window.setTimeout(() => {
        draggedRef.current = false;
      }, 0);
    };
    const onAddMouseDown = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const onAddMouseUp = (event: MouseEvent) => {
      event.stopPropagation();
    };
    const onAddDragStart = (event: DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    const onGripMouseDown = () => {
      draggedRef.current = false;
      preGripSelectionRef.current = null;
      editorRef.current?.action((ctx) => {
        const { selection } = ctx.get(editorViewCtx).state;
        if (selection instanceof TextSelection) {
          preGripSelectionRef.current = { from: selection.from, to: selection.to };
        }
      });
    };
    const onGripMouseUp = (event: MouseEvent) => {
      // Stop native mouseup before it reaches Milkdown's BlockService listener on `handle` so
      // Milkdown does not schedule requestAnimationFrame(() => view.focus()) and steal BlockMenu focus.
      if (!draggedRef.current) event.stopPropagation();
    };
    container.addEventListener("focusout", onFocusOut);
    grip.addEventListener("dragstart", onDragStart);
    grip.addEventListener("dragend", onDragEnd);
    addButton?.addEventListener("mousedown", onAddMouseDown);
    addButton?.addEventListener("mouseup", onAddMouseUp);
    addButton?.addEventListener("dragstart", onAddDragStart);
    gripButton?.addEventListener("mousedown", onGripMouseDown);
    gripButton?.addEventListener("mouseup", onGripMouseUp);
    return () => {
      container.removeEventListener("focusout", onFocusOut);
      grip.removeEventListener("dragstart", onDragStart);
      grip.removeEventListener("dragend", onDragEnd);
      addButton?.removeEventListener("mousedown", onAddMouseDown);
      addButton?.removeEventListener("mouseup", onAddMouseUp);
      addButton?.removeEventListener("dragstart", onAddDragStart);
      gripButton?.removeEventListener("mousedown", onGripMouseDown);
      gripButton?.removeEventListener("mouseup", onGripMouseUp);
    };
  }, [props.editable]);

  // Close floating menus on outside pointer clicks.
  useEffect(() => {
    if (blockMenu === null && selectionUi === null) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (blockMenu !== null) {
        if (!blockMenuRef.current?.contains(target) && !gripButtonRef.current?.contains(target)) {
          setBlockMenu(null);
          editorRef.current?.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            if ((blockTargetKey.getState(view.state) ?? null) !== null) {
              view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
            }
          });
        }
      }
      if (selectionUi !== null) {
        if (!containerRef.current?.contains(target)) {
          setDismissedSelection({ from: selectionUi.format.from, to: selectionUi.format.to });
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [blockMenu, selectionUi]);

  // The pages changed: the [[links]] on screen resolve again (only what changed touches the DOM).
  // biome-ignore lint/correctness/useExhaustiveDependencies: the new list is the signal; `resolve` arrives through the ref.
  useEffect(() => {
    for (const refresh of hooks.current.links) refresh();
  }, [props.pages, props.hooks.resolve]);

  useImperativeHandle(ref, () => ({
    scrollToHeading(text, nth = 0) {
      const wanted = text.trim().toLowerCase();
      let found = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        let at: number | null = null;
        let seen = 0;
        view.state.doc.descendants((node, position) => {
          if (at !== null) return false;
          if (node.type.name === "heading" && visibleHeadingText(node).toLowerCase() === wanted) {
            if (seen === nth) at = position;
            seen += 1;
          }
          return true;
        });
        if (at === null) return;
        const dom = view.nodeDOM(at);
        if (dom instanceof HTMLElement) {
          dom.scrollIntoView({ block: "start", behavior: "smooth" });
          found = true;
        }
      });
      return found;
    },
    scrollToTocHeading(index) {
      let found = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        let at: number | null = null;
        let seen = 0;
        view.state.doc.descendants((node, position) => {
          if (at !== null) return false;
          if (node.type.name === "heading") {
            const level = Number(node.attrs.level ?? 1);
            if (level >= 1 && level <= 4) {
              if (seen === index) at = position;
              seen += 1;
            }
            return false;
          }
          return true;
        });
        if (at === null) return;
        const dom = view.nodeDOM(at);
        if (dom instanceof HTMLElement) {
          dom.scrollIntoView({ block: "start", behavior: "smooth" });
          found = true;
        }
      });
      return found;
    },
    scrollToComment(annotationId) {
      let found = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        for (const el of view.dom.querySelectorAll<HTMLElement>(
          "[data-annotation-ids], [data-annotation-id]",
        )) {
          const ids = el.getAttribute("data-annotation-ids")?.split(" ") ?? [];
          if (ids.includes(annotationId) || el.getAttribute("data-annotation-id") === annotationId) {
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            found = true;
            break;
          }
        }
        if (!found) {
          const range = commentHighlightsKey.getState(view.state)?.resolved.get(annotationId);
          if (range !== null && range !== undefined) {
            const dom = view.domAtPos(range.from).node;
            const target = dom instanceof HTMLElement ? dom : dom.parentElement;
            if (target !== null) {
              target.scrollIntoView({ block: "center", behavior: "smooth" });
              found = true;
            }
          }
        }
      });
      return found;
    },
    focus() {
      editorRef.current?.action((ctx) => ctx.get(editorViewCtx).focus());
    },
    isEmpty() {
      let empty: boolean | null = null;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        empty = ctx.get(serializerCtx)(view.state.doc).trim() === "";
      });
      return empty;
    },
    setMarkdown(markdown, options) {
      let applied = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if (options?.onlyIfEmpty && ctx.get(serializerCtx)(view.state.doc).trim() !== "") return;
        const parsed = ctx.get(parserCtx)(markdown);
        view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, parsed.content));
        view.focus();
        applied = true;
      });
      return applied;
    },
    textOf(markdown) {
      let text: string | null = null;
      editorRef.current?.action((ctx) => {
        const doc = ctx.get(parserCtx)(markdown);
        text = doc.textBetween(0, doc.content.size, BLOCKS);
      });
      return text;
    },
    liveDiffers(markdown) {
      const current = latest.current.source;
      if (current.kind !== "live" || current.live.doc.getXmlFragment("prosemirror").length === 0) {
        return false;
      }
      let differs = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const parsed = ctx.get(parserCtx)(markdown);
        // Round-trip the published Markdown through a scratch Yjs fragment just like the server does so
        // formatting y-prosemirror normalizes (bold wiki links, linked images, wrapped marks) never looks dirty.
        const scratch = new Y.Doc();
        try {
          const fragment = scratch.getXmlFragment("prosemirror");
          prosemirrorToYXmlFragment(parsed, fragment);
          const published = yXmlFragmentToProseMirrorRootNode(fragment, view.state.schema);
          const serialize = ctx.get(serializerCtx);
          differs = serialize(view.state.doc).trim() !== serialize(published).trim();
        } finally {
          scratch.destroy();
        }
      });
      return differs;
    },
    readMarkdown() {
      let markdown: string | null = null;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        markdown = ctx.get(serializerCtx)(view.state.doc);
      });
      return markdown;
    },
    selectRange(from, to) {
      let applied = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const size = view.state.doc.content.size;
        const a = Math.max(0, Math.min(size, from));
        const b = Math.max(a, Math.min(size, to));
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, a, b)));
        if (editable.current) view.focus();
        applied = true;
      });
      return applied;
    },
    selectNode(pos) {
      let applied = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const clamped = Math.max(0, Math.min(view.state.doc.content.size, pos));
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, clamped)));
        applied = true;
      });
      return applied;
    },
    insertText(text) {
      let applied = false;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if (!editable.current || !view.editable) return;
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.insertText(text, from, to));
        applied = true;
      });
      return applied;
    },
    readSelection() {
      let current: { from: number; to: number; text: string } | null = null;
      editorRef.current?.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const { from, to } = view.state.selection;
        current = { from, to, text: view.state.doc.textBetween(from, to, BLOCKS) };
      });
      return current;
    },
  }));

  const items = useMemo<MenuItem[]>(() => {
    if (trigger === null) return [];
    const slashLabel = (item: SlashItem) => t(`slash.${item.id}`);
    const slashDesc = (item: SlashItem) => t(`slash.desc.${item.id}`);
    if (trigger.kind === "slash") {
      return filterSlash(trigger.query, slashLabel, trigger.place, slashDesc).map((item) => ({
        kind: "slash",
        item,
        label: slashLabel(item),
        description: slashDesc(item),
        icon: item.icon,
      }));
    }
    const base = (trigger.query.split(/[|#]/)[0] ?? "").trim();
    const wanted = fold(base);
    const pages: MenuItem[] = props.pages
      .filter(
        (page) =>
          wanted === "" ||
          [page.title, ...page.altTitles, `${page.folder}/${page.title}`].some((name) =>
            fold(name).includes(wanted),
          ),
      )
      .slice(0, LINK_HITS)
      .map((page) => ({ kind: "page", page, label: page.title, icon: FileText }));
    if (base !== "" && !props.pages.some((page) => fold(page.title) === wanted))
      pages.push({ kind: "create", title: base, label: t("link.create", { title: base }), icon: FilePlus });
    return pages;
  }, [trigger, props.pages, t]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the menu goes back to its first item when it changes.
  useEffect(() => setActive(0), [trigger?.kind, trigger?.from, trigger?.query]);

  // Keep the keyboard-selected `/` or `[[` menu item scrolled into view without moving focus off the editor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll whenever keyboard navigation updates `active`.
  useEffect(() => {
    if (!keyboardMenuNavRef.current) return;
    keyboardMenuNavRef.current = false;
    const selected = menuRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    if (typeof selected?.scrollIntoView === "function") {
      selected.scrollIntoView({ block: "nearest" });
    }
  }, [active, trigger]);

  const pick = (item: MenuItem) => {
    const editor = editorRef.current;
    const open = trigger;
    if (editor === null || open === null || !editable.current) {
      setTrigger(null);
      return;
    }
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      if (item.kind === "slash") {
        const isUpload = item.item.id === "image" || item.item.id === "attachment";
        const tr = view.state.tr.setMeta(openForcedSlashMeta.key, openForcedSlashMeta.close());
        if (open.from !== open.to) tr.delete(open.from, open.to);
        view.dispatch(tr);
        if (isUpload) pendingSlashInsertPosRef.current = view.state.selection.from;
        item.item.run(ctx, { pickUpload: openFilePicker });
        if (!isUpload) view.focus();
      } else {
        const title = item.kind === "page" ? item.page.title : item.title;
        // Two pages with this title: the link carries the folder.
        const twin =
          item.kind === "page" &&
          item.page.folder !== "" &&
          props.pages.filter((page) => fold(page.title) === fold(title)).length > 1;
        const target = twin && item.kind === "page" ? `${item.page.folder}/${title}` : title;
        const rest = open.query.slice((open.query.split(/[|#]/)[0] ?? "").length);
        const raw = `${open.embed ? "!" : ""}[[${target}${rest}]]`;
        view.dispatch(view.state.tr.replaceWith(open.from, open.to, wikiLinkNode.type(ctx).create({ raw })));
        if (item.kind === "create") latest.current.hooks.create(item.title);
        view.focus();
      }
    });
    setTrigger(null);
  };
  menu.current = { items, active, pick };

  const focusEditor = useCallback(() => {
    editorRef.current?.action((ctx) => ctx.get(editorViewCtx).focus());
  }, []);

  const anchorForHandle = () => {
    const container = containerRef.current?.getBoundingClientRect();
    const gripRect =
      gripButtonRef.current?.getBoundingClientRect() ?? handle.current?.getBoundingClientRect();
    if (container === undefined || gripRect === undefined) return { left: 0, top: 0 };
    return {
      left: gripRect.left - container.left,
      top: gripRect.bottom - container.top + 4,
    };
  };

  const clearTrackedBlock = useCallback(() => {
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if ((blockTargetKey.getState(view.state) ?? null) !== null) {
        view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
      }
    });
  }, []);

  const readLiveTrackedBlock = (view: EditorView): TrackedBlockTarget | null => {
    if (!editable.current || !view.editable) return null;
    const tracked = blockTargetKey.getState(view.state) ?? null;
    if (tracked === null) return null;
    const liveNode = view.state.doc.nodeAt(tracked.pos);
    if (
      liveNode === null ||
      liveNode.type.name !== tracked.typeName ||
      JSON.stringify(liveNode.toJSON()) !== tracked.contentSignature
    ) {
      view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
      return null;
    }
    return tracked;
  };

  const handleAddBlock = () => {
    if (!editable.current) return;
    setBlockMenu(null);
    clearTrackedBlock();
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      const hintPos = blockProviderRef.current?.active?.$pos.pos;
      insertParagraphAfterBlock(view, hintPos);
    });
  };

  const handleGripClick = () => {
    if (!editable.current) return;
    if (draggedRef.current) {
      draggedRef.current = false;
      preGripSelectionRef.current = null;
      return;
    }
    if (blockMenu !== null) {
      setBlockMenu(null);
      clearTrackedBlock();
      focusEditor();
      return;
    }
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      const hintPos = blockProviderRef.current?.active?.$pos.pos;
      const target = resolveBlockTarget(view.state, hintPos);
      if (target === null) return;
      const captured =
        preGripSelectionRef.current ??
        (view.state.selection instanceof TextSelection
          ? { from: view.state.selection.from, to: view.state.selection.to }
          : null);
      preGripSelectionRef.current = null;
      const blockEnd = target.pos + target.node.nodeSize;
      const savedTextSelection =
        captured !== null && captured.from >= target.pos && captured.to <= blockEnd
          ? { relFrom: captured.from - target.pos, relTo: captured.to - target.pos }
          : null;
      view.dispatch(
        view.state.tr.setMeta(blockTargetKey, {
          pos: target.pos,
          typeName: target.node.type.name,
          contentSignature: JSON.stringify(target.node.toJSON()),
          savedTextSelection,
        }),
      );
      setBlockMenu({ target, anchor: anchorForHandle() });
    });
  };

  const closeBlockMenu = useCallback(() => {
    setBlockMenu(null);
    clearTrackedBlock();
    focusEditor();
  }, [clearTrackedBlock, focusEditor]);

  const runBlockTurnInto = (kind: TurnIntoKind) => {
    if (!editable.current || blockMenu === null) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const tracked = readLiveTrackedBlock(view);
      if (tracked === null) return;
      turnBlockInto(view, tracked.pos, kind, undefined, {
        parse: ctx.get(parserCtx),
        serialize: ctx.get(serializerCtx),
      });
      view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
    });
    setBlockMenu(null);
  };

  const runBlockDuplicate = () => {
    if (!editable.current || blockMenu === null) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const tracked = readLiveTrackedBlock(view);
      if (tracked === null) return;
      duplicateBlock(view, tracked.pos);
      view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
    });
    setBlockMenu(null);
  };

  const runBlockMove = (direction: "up" | "down") => {
    if (!editable.current || blockMenu === null) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const tracked = readLiveTrackedBlock(view);
      if (tracked === null) {
        setBlockMenu(null);
        return;
      }
      const nextPos = moveBlock(view, tracked.pos, direction, tracked.savedTextSelection, (tr, movedTo) => {
        tr.setMeta(blockTargetKey, {
          pos: movedTo,
          typeName: tracked.typeName,
          contentSignature: tracked.contentSignature,
          savedTextSelection: tracked.savedTextSelection,
        });
      });
      if (nextPos === null) return;
      const updated = resolveBlockTarget(view.state, nextPos);
      if (updated === null) {
        view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
        setBlockMenu(null);
        return;
      }
      setBlockMenu((current) => (current === null ? null : { ...current, target: updated }));
    });
  };

  const runBlockDelete = () => {
    if (!editable.current || blockMenu === null) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const tracked = readLiveTrackedBlock(view);
      if (tracked === null) return;
      deleteBlock(view, tracked.pos);
      view.dispatch(view.state.tr.setMeta(blockTargetKey, null));
    });
    setBlockMenu(null);
  };

  const handleToggleMark = (kind: InlineMarkKind) => {
    if (!editable.current) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      toggleInlineMark(view, kind);
    });
  };

  const handleApplyLink = (href: string, range: { from: number; to: number }) => {
    if (!editable.current) return { ok: false };
    let result: { ok: boolean } = { ok: false };
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      result = applyLinkMark(view, href, range);
    });
    return result;
  };

  const handleRemoveLink = (range: { from: number; to: number }) => {
    if (!editable.current) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      removeLinkMark(view, range);
    });
  };

  const handleBubbleTurnInto = (kind: TurnIntoKind, range: { from: number; to: number }) => {
    if (!editable.current) return;
    editorRef.current?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (!editable.current || !view.editable) return;
      turnBlockInto(view, range.from, kind, range, {
        parse: ctx.get(parserCtx),
        serialize: ctx.get(serializerCtx),
      });
    });
  };

  const dismissBubble = useCallback(() => {
    const current = selectionUiRef.current;
    if (current !== null) {
      setDismissedSelection({ from: current.format.from, to: current.format.to });
    }
    if (editable.current) focusEditor();
  }, [focusEditor]);

  const bubbleDismissed =
    selectionUi !== null &&
    dismissedSelection !== null &&
    dismissedSelection.from === selectionUi.format.from &&
    dismissedSelection.to === selectionUi.format.to;
  const showBubble =
    selectionUi !== null &&
    !bubbleDismissed &&
    blockMenu === null &&
    trigger === null &&
    (props.editable
      ? !selectionUi.format.inCodeBlock
      : selectionUi.picked !== null && props.onComment !== undefined);

  let at: { left: number; top: number } | null = null;
  if (props.editable && trigger !== null && items.length > 0) {
    editorRef.current?.action((ctx) => {
      const coords = ctx.get(editorViewCtx).coordsAtPos(trigger.from);
      const box = root.current?.getBoundingClientRect();
      if (box !== undefined) at = { left: coords.left - box.left, top: coords.bottom - box.top + 6 };
    });
  }

  return (
    <div
      ref={containerRef}
      className={props.provenance != null ? "wiki-editor wiki-editor--provenance" : "wiki-editor"}
      data-drop-active={props.editable && dragActive ? "true" : undefined}
    >
      <input
        ref={imageInputRef}
        type="file"
        hidden
        accept="image/*"
        aria-label={t("upload.pickImage")}
        data-testid="wiki-upload-image"
        onChange={handleFileInputChange("image")}
      />
      <input
        ref={attachmentInputRef}
        type="file"
        hidden
        aria-label={t("upload.pickAttachment")}
        data-testid="wiki-upload-attachment"
        onChange={handleFileInputChange("attachment")}
      />
      {uploadProgress !== null && (
        <div className="wiki-upload__status" role="status" aria-live="polite">
          {uploadProgress.total > 1
            ? t("upload.uploadingMany", {
                current: uploadProgress.current,
                total: uploadProgress.total,
                name: uploadProgress.fileName,
              })
            : t("upload.uploading", { name: uploadProgress.fileName })}
        </div>
      )}
      {uploadError !== null && (
        <Callout
          tone="danger"
          role="alert"
          className="wiki-upload__error"
          actions={
            <Button size="sm" variant="quiet" onClick={() => setUploadError(null)}>
              {t("upload.dismiss")}
            </Button>
          }
        >
          {uploadError}
        </Callout>
      )}
      <div ref={handle} className="wiki-editor__handle" hidden={!props.editable}>
        {props.editable && (
          <>
            <button
              ref={addButtonRef}
              type="button"
              className="wiki-editor__add"
              aria-label={t("block.add")}
              title={t("block.add")}
              draggable={false}
              onClick={handleAddBlock}
            >
              <Icon icon={Plus} />
            </button>
            <button
              ref={gripButtonRef}
              type="button"
              className="wiki-editor__grip"
              aria-label={t("block.menu")}
              title={t("block.menu")}
              aria-haspopup="menu"
              aria-expanded={blockMenu !== null}
              onClick={handleGripClick}
            >
              <Icon icon={GripVertical} />
            </button>
          </>
        )}
      </div>
      <div ref={root} className="wiki-editor__root" />
      {props.proposed.changes.map(({ key }) =>
        createPortal(props.renderChange(key, edited.includes(key)), frame(key), key),
      )}
      {showBubble && selectionUi !== null && (
        <BubbleMenu
          editable={props.editable}
          selection={selectionUi.format}
          anchorRect={selectionUi.rect}
          containerRef={containerRef}
          bubbleRef={bubbleRef}
          canComment={selectionUi.picked !== null && props.onComment !== undefined}
          onToggleMark={handleToggleMark}
          onApplyLink={handleApplyLink}
          onRemoveLink={handleRemoveLink}
          onTurnInto={handleBubbleTurnInto}
          onComment={
            selectionUi.picked !== null && props.onComment !== undefined
              ? () => {
                  const picked = selectionUi.picked;
                  if (picked === null) return;
                  setDismissedSelection({ from: selectionUi.format.from, to: selectionUi.format.to });
                  latest.current.onComment?.(picked);
                }
              : undefined
          }
          onDismiss={dismissBubble}
        />
      )}
      {props.editable && blockMenu !== null && (
        <BlockMenu
          target={blockMenu.target}
          anchor={blockMenu.anchor}
          containerRef={containerRef}
          menuRef={blockMenuRef}
          onTurnInto={runBlockTurnInto}
          onDuplicate={runBlockDuplicate}
          onMove={runBlockMove}
          onDelete={runBlockDelete}
          onClose={closeBlockMenu}
        />
      )}
      {props.editable && at !== null && (
        <div
          ref={menuRef}
          className="wiki-menu"
          role="listbox"
          aria-label={
            trigger?.kind !== "slash"
              ? t("link.label")
              : t(trigger.place === "text" ? "slash.label" : "slash.table.label")
          }
          style={at}
        >
          {(() => {
            let lastCategory: SlashCategory | null = null;
            const showCategories = trigger?.kind === "slash" && trigger.place === "text";
            return items.map((item, index) => {
              const categoryHeading =
                showCategories && item.kind === "slash" && item.item.category !== lastCategory
                  ? item.item.category
                  : null;
              if (item.kind === "slash") lastCategory = item.item.category;
              const descId = item.kind === "slash" ? `wiki-slash-desc-${item.item.id}` : undefined;
              return (
                <div
                  key={`${item.kind}:${item.kind === "page" ? item.page.slug : item.kind === "slash" ? item.item.id : item.label}`}
                  className="wiki-menu__entry"
                  role="presentation"
                >
                  {categoryHeading !== null && (
                    <div className="wiki-menu__group" role="presentation">
                      {t(`slash.group.${categoryHeading}`)}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    aria-label={item.kind === "slash" ? item.label : undefined}
                    aria-describedby={descId}
                    className="wiki-menu__item"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pick(item);
                    }}
                    onMouseEnter={() => setActive(index)}
                  >
                    <Icon icon={item.icon} />
                    {item.kind === "slash" ? (
                      <span className="wiki-menu__text">
                        <span className="wiki-menu__title">{item.label}</span>
                        <span id={descId} className="wiki-menu__desc">
                          {item.description}
                        </span>
                      </span>
                    ) : (
                      <>
                        <span>{item.label}</span>
                        {item.kind === "page" && item.page.folder !== "" && (
                          <span className="wiki-menu__hint">{item.page.folder}</span>
                        )}
                      </>
                    )}
                  </button>
                </div>
              );
            });
          })()}
        </div>
      )}
      <ConfirmDialog
        open={pendingPrivateUpload !== null && props.editable}
        onOpenChange={(open) => {
          if (!open) setPendingPrivateUpload(null);
        }}
        title={t("upload.privateTitle")}
        description={t("upload.privateBody")}
        confirmLabel={t("upload.privateConfirm")}
        cancelLabel={common("action.cancel")}
        onConfirm={confirmPrivateUpload}
        returnFocus={focusEditor}
      />
    </div>
  );
});
