// Inline image and attachment upload helpers for the wiki editor: ACL scope resolution,
// client-side validation, canonical fileId blob URLs, tracked ProseMirror insertion anchors
// (surviving remote Yjs edits without corrupting selections or Markdown round-trip), and the
// drop/paste plugin.

import { type EditorState, Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { type Api, endpoints } from "@vanr/client";
import type { FileDetail, WikiAccess } from "@vanr/contract";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import * as Y from "yjs";

/** Matches the server's multipart upload cap (`POST /files/files`). */
export const MAX_INLINE_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Safe raster image MIME types served inline without a sandboxed CSP. */
export const INLINE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

const IMAGE_EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
};

const MIME_TO_FALLBACK_NAME: Readonly<Record<string, string>> = {
  "image/png": "pasted-image.png",
  "image/jpeg": "pasted-image.jpg",
  "image/webp": "pasted-image.webp",
  "image/gif": "pasted-image.gif",
  "image/avif": "pasted-image.avif",
};

export type WikiUploadAccess = WikiAccess | { kind: "workspace" } | null | undefined;

export type UploadMode = "image" | "attachment" | "auto";

export type UploadValidationCode = "tooLarge" | "invalidImage";

export type UploadAclScope =
  | { kind: "workspace"; channelId?: undefined; requiresPrivateConfirm: false }
  | { kind: "channel"; channelId: string; requiresPrivateConfirm: false }
  | { kind: "private"; channelId?: undefined; requiresPrivateConfirm: true };

export type WikiUploadRequest = {
  workspaceId: string;
  file: File;
  fileName: string;
  channelId?: string;
  signal?: AbortSignal;
};

export type WikiFileUploader = (request: WikiUploadRequest) => Promise<FileDetail>;

export type UploadedInlineAsset = {
  kind: "image" | "attachment";
  fileId: string;
  url: string;
  label: string;
};

export type UploadDropRequest = {
  files: readonly File[];
  mode: UploadMode;
  anchorId?: string;
};

/** Resolves upload ACL scope from `page.access`: channel pages inherit `channelId`, private pages require confirmation. */
export function resolveUploadScope(access: WikiUploadAccess): UploadAclScope {
  if (access?.kind === "channel") {
    return { kind: "channel", channelId: access.channelId, requiresPrivateConfirm: false };
  }
  if (access?.kind === "private") {
    return { kind: "private", requiresPrivateConfirm: true };
  }
  return { kind: "workspace", requiresPrivateConfirm: false };
}

/** Canonical comparable key for a page's upload ACL scope. */
export function uploadAccessKey(access: WikiUploadAccess): string {
  const scope = resolveUploadScope(access);
  return scope.kind === "channel" ? `channel:${scope.channelId}` : scope.kind;
}

/** Builds the canonical stable blob URL by `fileId`, matching `CoverPicker.tsx` and the Drive blob route. */
export function inlineFileBlobUrl(workspaceId: string, fileId: string): string {
  const path = endpoints.getFileBlob.path
    .replace(":workspaceId", encodeURIComponent(workspaceId))
    .replace(":fileId", encodeURIComponent(fileId));
  return `${path}?format=inline`;
}

/** Whether an href points to a workspace Drive blob route. */
export function isInlineFileBlobUrl(href: string): boolean {
  return /^\/api\/v1\/workspaces\/[^/]+\/files\/[^/]+\/blob(?:\?.*)?$/.test(href);
}

/** Wraps `api.uploadFile` (`POST /files/files`) as a `WikiFileUploader`. */
export function createWikiFileUploader(api: Pick<Api, "uploadFile">): WikiFileUploader {
  return ({ workspaceId, file, fileName, channelId, signal }) =>
    api.uploadFile(
      {
        workspaceId,
        body: {
          file: { blob: file, fileName },
          ...(channelId !== undefined && { channelId }),
        },
      },
      signal !== undefined ? { signal } : undefined,
    );
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "";
  return name.slice(dot).toLowerCase();
}

/** Whether a browser `File` looks like a supported inline image (MIME first, extension fallback when MIME is empty). */
export function isSupportedImageFile(file: Pick<File, "name" | "type">): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime !== "") return INLINE_IMAGE_MIME_TYPES.has(mime);
  const inferred = IMAGE_EXTENSION_TO_MIME[extensionOf(file.name)];
  return inferred !== undefined && INLINE_IMAGE_MIME_TYPES.has(inferred);
}

/** Validates a picked/dropped/pasted file before any network call or confirmation dialog. */
export function validateUploadFile(
  file: Pick<File, "name" | "type" | "size">,
  mode: UploadMode,
): UploadValidationCode | null {
  if (file.size > MAX_INLINE_UPLOAD_BYTES) return "tooLarge";
  if (mode === "image" && !isSupportedImageFile(file)) return "invalidImage";
  return null;
}

/** Produces a non-empty file name safe for multipart uploads (handles unnamed clipboard images). */
export function normalizeUploadFileName(file: Pick<File, "name" | "type">): string {
  const trimmed = file.name.trim();
  if (trimmed !== "") return trimmed.slice(0, 255);
  const mime = file.type.trim().toLowerCase();
  return MIME_TO_FALLBACK_NAME[mime] ?? "attachment";
}

/** Sanitizes a file name for Markdown image alt text or link label without control chars or line breaks. */
export function sanitizeInlineLabel(name: string, fallback: string): string {
  const cleaned = name
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned === "" ? fallback : cleaned;
}

/**
 * Classifies a completed Drive upload strictly from the server-sniffed `detectedType`.
 * Never falls back to browser MIME when `detectedType` is `null` or unsupported: `/image`
 * rejects non-image or unrecognized bytes (`null`), while `auto`/drop/paste downgrades them
 * to a safe attachment link instead of persisting a broken `![...]` image tag.
 */
export function resolveUploadedAsset(
  workspaceId: string,
  uploaded: FileDetail,
  originalFile: Pick<File, "name" | "type">,
  mode: UploadMode,
): UploadedInlineAsset | null {
  const detectedMime =
    uploaded.content.kind === "file" && typeof uploaded.content.detectedType === "string"
      ? uploaded.content.detectedType.trim().toLowerCase()
      : null;
  const serverSaysImage = detectedMime !== null && INLINE_IMAGE_MIME_TYPES.has(detectedMime);

  if (mode === "image" && !serverSaysImage) return null;

  const kind: "image" | "attachment" =
    mode === "attachment" ? "attachment" : serverSaysImage ? "image" : "attachment";
  const rawName =
    uploaded.content.kind === "file" && uploaded.content.name.trim() !== ""
      ? uploaded.content.name
      : uploaded.title || normalizeUploadFileName(originalFile);
  const label = sanitizeInlineLabel(rawName, kind === "image" ? "image" : "attachment");

  return {
    kind,
    fileId: uploaded.id,
    url: inlineFileBlobUrl(workspaceId, uploaded.id),
    label,
  };
}

/** Extracts real files from a drag/drop `DataTransfer` (empty for internal ProseMirror/BlockProvider drags). */
export function extractTransferFiles(dataTransfer: DataTransfer | null): File[] {
  if (dataTransfer === null) return [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  return [];
}

/** Extracts real files from a `paste` event's `clipboardData` (empty for plain text/HTML/Markdown paste). */
export function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
  if (clipboardData === null) return [];
  if (clipboardData.files && clipboardData.files.length > 0) {
    return Array.from(clipboardData.files);
  }
  if (!clipboardData.items) return [];
  const files: File[] = [];
  for (const item of Array.from(clipboardData.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file !== null) files.push(file);
  }
  return files;
}

/** Whether a drag event carries external files (as opposed to a ProseMirror block handle drag). */
export function isFileDragEvent(dataTransfer: DataTransfer | null): boolean {
  if (dataTransfer === null) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.types) {
    return Array.from(dataTransfer.types).includes("Files");
  }
  return false;
}

type TrackedUploadAnchor = {
  pos: number;
  yRel: Y.RelativePosition | null;
};

type UploadAnchorMeta =
  | { type: "register"; id: string; anchor: TrackedUploadAnchor }
  | { type: "release"; id: string }
  | { type: "clear" };

const uploadPluginKey = new PluginKey<ReadonlyMap<string, TrackedUploadAnchor>>("wiki-inline-upload");

let anchorSequence = 0;

function normalizeAnchorPos(state: EditorState, rawPos: number): number {
  const clamped = Math.max(0, Math.min(state.doc.content.size, rawPos));
  const $pos = state.doc.resolve(clamped);
  if ($pos.depth === 0) return TextSelection.near($pos, 1).from;
  return clamped;
}

function captureYRelativePosition(state: EditorState, pos: number): Y.RelativePosition | null {
  const sync = ySyncPluginKey.getState(state);
  if (!sync?.binding) return null;
  try {
    return absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping) as Y.RelativePosition;
  } catch {
    return null;
  }
}

/** Whether any Yjs ancestor type of a decoded relative position was deleted from the document fragment. */
function isYRelativePositionAlive(doc: Y.Doc, root: Y.XmlFragment, relPos: Y.RelativePosition): boolean {
  const decoded = Y.createAbsolutePositionFromRelativePosition(relPos, doc);
  if (decoded === null) return false;
  let current: Y.AbstractType<unknown> | null = decoded.type;
  while (current !== null && current !== root) {
    if (current._item === null || current._item.deleted) return false;
    current = current.parent as Y.AbstractType<unknown> | null;
  }
  return current === root;
}

/**
 * Registers a tracked ProseMirror/Yjs insertion anchor that maps across local and remote Yjs
 * transactions (and disappears if its surrounding span/block is deleted). Uses a meta-only
 * transaction (`docChanged === false`), producing zero Yjs updates.
 */
export function registerUploadAnchor(view: EditorView, pos: number, existingId?: string): string {
  const id = existingId ?? `wiki-upload-anchor-${++anchorSequence}`;
  const normalized = normalizeAnchorPos(view.state, pos);
  const yRel = captureYRelativePosition(view.state, normalized);
  view.dispatch(
    view.state.tr.setMeta(uploadPluginKey, {
      type: "register",
      id,
      anchor: { pos: normalized, yRel },
    } satisfies UploadAnchorMeta),
  );
  return id;
}

/** Resolves a tracked insertion anchor's current position, or `null` if removed/invalidated. */
export function resolveUploadAnchor(state: EditorState, id: string): number | null {
  const entry = uploadPluginKey.getState(state)?.get(id);
  if (entry === undefined) return null;
  if (entry.yRel !== null) {
    const sync = ySyncPluginKey.getState(state);
    if (!sync?.binding) return null;
    if (!isYRelativePositionAlive(sync.doc, sync.type, entry.yRel)) return null;
    const abs = relativePositionToAbsolutePosition(sync.doc, sync.type, entry.yRel, sync.binding.mapping);
    if (abs === null || abs < 0 || abs > state.doc.content.size) return null;
    return abs;
  }
  return entry.pos;
}

/** Releases a tracked insertion anchor with a meta-only transaction (zero Yjs updates). */
export function releaseUploadAnchor(view: EditorView, id: string): void {
  if (uploadPluginKey.getState(view.state)?.has(id) !== true) return;
  view.dispatch(view.state.tr.setMeta(uploadPluginKey, { type: "release", id } satisfies UploadAnchorMeta));
}

/** Clears all tracked insertion anchors with a meta-only transaction (zero Yjs updates). */
export function clearUploadAnchors(view: EditorView): void {
  if ((uploadPluginKey.getState(view.state)?.size ?? 0) === 0) return;
  view.dispatch(view.state.tr.setMeta(uploadPluginKey, { type: "clear" } satisfies UploadAnchorMeta));
}

export type InsertUploadTarget = {
  /** Tracked anchor registered via `registerUploadAnchor`; returns `false` if deleted/invalidated. */
  anchorId?: string;
  /** Explicit fallback position (never replaces a selection). */
  pos?: number;
};

/**
 * Inserts uploaded images (standard CommonMark `image` node) and attachments (standard CommonMark
 * `link` mark) at a point without ever replacing a later selection, mutating schema v2, or
 * breaking Markdown round-trip. When the target position sits inside a code block or toggle
 * summary that disallows images/links, inserts a new paragraph right after the enclosing block.
 */
export function insertUploadedAssets(
  view: EditorView,
  assets: readonly UploadedInlineAsset[],
  target?: InsertUploadTarget | number,
): boolean {
  if (!view.editable || assets.length === 0) return false;
  const { schema } = view.state;
  const imageType = schema.nodes.image;
  const paragraphType = schema.nodes.paragraph;
  const linkMarkType = schema.marks.link;
  if (imageType === undefined || paragraphType === undefined || linkMarkType === undefined) return false;

  const opts: InsertUploadTarget = typeof target === "number" ? { pos: target } : (target ?? {});
  let insertPos: number;
  if (opts.anchorId !== undefined) {
    const resolved = resolveUploadAnchor(view.state, opts.anchorId);
    if (resolved === null) return false;
    insertPos = normalizeAnchorPos(view.state, resolved);
  } else if (opts.pos !== undefined && Number.isFinite(opts.pos)) {
    insertPos = normalizeAnchorPos(view.state, opts.pos);
  } else {
    insertPos = normalizeAnchorPos(view.state, view.state.selection.from);
  }

  const $pos = view.state.doc.resolve(insertPos);
  const canInsertInline =
    $pos.parent.isTextblock &&
    $pos.parent.type.spec.code !== true &&
    assets.every((asset) =>
      asset.kind === "image"
        ? $pos.parent.canReplaceWith($pos.index(), $pos.index(), imageType)
        : $pos.parent.type.allowsMarkType(linkMarkType),
    );

  // Separate consecutive uploaded assets (such as sequential inserts in a multi-file batch) with
  // a single space only when immediately preceded by an inline image or link inside the paragraph.
  const prevNode = canInsertInline ? $pos.nodeBefore : null;
  const needsLeadingSpace =
    prevNode !== null &&
    (prevNode.type.name === "image" ||
      (prevNode.isText && prevNode.marks.some((mark) => mark.type === linkMarkType)));

  const nodes = assets.flatMap((asset, index) => {
    const out = [];
    if (index > 0 || (index === 0 && needsLeadingSpace)) out.push(schema.text(" "));
    if (asset.kind === "image") {
      out.push(imageType.create({ src: asset.url, alt: asset.label, title: "" }));
    } else {
      out.push(schema.text(asset.label, [linkMarkType.create({ href: asset.url, title: null })]));
    }
    return out;
  });
  if (nodes.length === 0) return false;

  const selectionWasAtInsertPoint = view.state.selection.empty && view.state.selection.from === insertPos;
  const tr = view.state.tr;
  let nextAnchorPos: number;
  if (canInsertInline) {
    tr.insert(insertPos, nodes);
    nextAnchorPos = Math.min(tr.mapping.map(insertPos, 1), tr.doc.content.size);
    if (selectionWasAtInsertPoint) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(nextAnchorPos), -1));
      tr.setStoredMarks([]);
    }
  } else {
    let blockInsertAt = tr.doc.content.size;
    for (let depth = $pos.depth; depth >= 1; depth--) {
      const parent = $pos.node(depth - 1);
      const indexAfter = $pos.index(depth - 1) + 1;
      if (parent.canReplaceWith(indexAfter, indexAfter, paragraphType)) {
        blockInsertAt = $pos.after(depth);
        break;
      }
    }
    const para = paragraphType.create(null, nodes);
    tr.insert(blockInsertAt, para);
    nextAnchorPos = Math.min(blockInsertAt + para.nodeSize - 1, tr.doc.content.size);
    if (selectionWasAtInsertPoint) {
      tr.setSelection(TextSelection.near(tr.doc.resolve(nextAnchorPos), -1));
      tr.setStoredMarks([]);
    }
  }

  view.dispatch(tr);
  // Advance the tracked anchor (including its Y.RelativePosition) right after the inserted asset
  // so subsequent files in a multi-file batch land immediately after it.
  if (opts.anchorId !== undefined) {
    registerUploadAnchor(view, nextAnchorPos, opts.anchorId);
  }
  return true;
}

export type UploadPluginCallbacks = {
  canUpload: () => boolean;
  onFiles: (request: UploadDropRequest) => void;
  onDragActive?: (active: boolean) => void;
};

/**
 * ProseMirror plugin that tracks pending upload insertion anchors across local/remote transactions
 * and intercepts file drop and file paste only when real files are present, leaving native
 * ProseMirror/BlockProvider block dragging and plain text/Markdown/HTML paste untouched.
 */
export const inlineUploadPlugin = (callbacks: UploadPluginCallbacks) =>
  $prose(
    () =>
      new Plugin<ReadonlyMap<string, TrackedUploadAnchor>>({
        key: uploadPluginKey,
        state: {
          init: () => new Map<string, TrackedUploadAnchor>(),
          apply(tr, prev) {
            let next: Map<string, TrackedUploadAnchor> | null = null;
            if (tr.docChanged && prev.size > 0) {
              next = new Map<string, TrackedUploadAnchor>();
              const maxPos = tr.doc.content.size;
              for (const [id, entry] of prev) {
                if (entry.yRel !== null) {
                  // Yjs relative positions resolve directly against the live Y.Doc on insertion.
                  next.set(id, entry);
                  continue;
                }
                const mapped = tr.mapping.mapResult(entry.pos, 1);
                if (mapped.deletedAcross) continue;
                next.set(id, { pos: Math.max(0, Math.min(maxPos, mapped.pos)), yRel: null });
              }
            }
            const meta = tr.getMeta(uploadPluginKey) as UploadAnchorMeta | undefined;
            if (meta !== undefined) {
              if (meta.type === "clear") return new Map<string, TrackedUploadAnchor>();
              if (meta.type === "register") {
                next ??= new Map(prev);
                next.set(meta.id, {
                  pos: Math.max(0, Math.min(tr.doc.content.size, meta.anchor.pos)),
                  yRel: meta.anchor.yRel,
                });
              } else if (meta.type === "release") {
                const source = next ?? prev;
                if (source.has(meta.id)) {
                  next ??= new Map(prev);
                  next.delete(meta.id);
                }
              }
            }
            return next ?? prev;
          },
        },
        props: {
          handleDrop(view, event, _slice, moved) {
            callbacks.onDragActive?.(false);
            // Never interfere with ProseMirror/BlockProvider internal node dragging.
            if (moved) return false;
            const files = extractTransferFiles(event.dataTransfer);
            if (files.length === 0) return false;
            event.preventDefault();
            if (!view.editable || !callbacks.canUpload()) return true;
            const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
            const anchorId = registerUploadAnchor(
              view,
              coords !== null ? coords.pos : view.state.selection.from,
            );
            callbacks.onFiles({ files, mode: "auto", anchorId });
            return true;
          },
          handlePaste(view, event) {
            const files = extractClipboardFiles(event.clipboardData);
            if (files.length === 0) return false;
            event.preventDefault();
            if (!view.editable || !callbacks.canUpload()) return true;
            const anchorId = registerUploadAnchor(view, view.state.selection.from);
            callbacks.onFiles({ files, mode: "auto", anchorId });
            return true;
          },
          handleDOMEvents: {
            dragover(view, event) {
              if (!isFileDragEvent(event.dataTransfer)) return false;
              event.preventDefault();
              if (view.editable && callbacks.canUpload()) callbacks.onDragActive?.(true);
              return false;
            },
            dragleave(_view, event) {
              const related = event.relatedTarget;
              if (
                related instanceof Node &&
                event.currentTarget instanceof Node &&
                event.currentTarget.contains(related)
              ) {
                return false;
              }
              callbacks.onDragActive?.(false);
              return false;
            },
            drop(view, event) {
              callbacks.onDragActive?.(false);
              // Leave internal ProseMirror/BlockProvider drags to ProseMirror's native drop handler.
              if (view.dragging != null) return false;
              const files = extractTransferFiles(event.dataTransfer);
              if (files.length === 0) return false;
              event.preventDefault();
              if (!view.editable || !callbacks.canUpload()) return true;
              const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
              const anchorId = registerUploadAnchor(
                view,
                coords !== null ? coords.pos : view.state.selection.from,
              );
              callbacks.onFiles({ files, mode: "auto", anchorId });
              return true;
            },
          },
        },
      }),
  );
