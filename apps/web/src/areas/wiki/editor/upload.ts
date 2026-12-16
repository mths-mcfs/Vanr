// Inline image and attachment upload helpers for the wiki editor: ACL scope resolution,
// client-side validation, canonical fileId blob URLs, ProseMirror insertion (preserving
// schema v2 and Markdown round-trip), and the drop/paste plugin.

import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import { type Api, endpoints } from "@vanr/client";
import type { FileDetail, WikiAccess } from "@vanr/contract";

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
  pos?: number;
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
 * Classifies a completed Drive upload using the server-sniffed `detectedType` (never trusting
 * client-declared MIME alone when the server sniffed bytes). Returns `null` when `/image`
 * uploaded a non-image payload.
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
  const serverSaysImage =
    detectedMime !== null && detectedMime !== ""
      ? INLINE_IMAGE_MIME_TYPES.has(detectedMime)
      : isSupportedImageFile(originalFile);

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

/**
 * Inserts uploaded images (standard CommonMark `image` node) and attachments (standard CommonMark
 * `link` mark) into ProseMirror without mutating schema v2 or breaking Markdown round-trip.
 * When the target position is inside a code block or toggle summary that disallows images/links,
 * inserts a new paragraph immediately after the enclosing block.
 */
export function insertUploadedAssets(
  view: EditorView,
  assets: readonly UploadedInlineAsset[],
  preferredPos?: number,
): boolean {
  if (!view.editable || assets.length === 0) return false;
  const { schema } = view.state;
  const imageType = schema.nodes.image;
  const paragraphType = schema.nodes.paragraph;
  const linkMarkType = schema.marks.link;
  if (imageType === undefined || paragraphType === undefined || linkMarkType === undefined) return false;

  const nodes = assets.flatMap((asset, index) => {
    const out = [];
    if (index > 0) out.push(schema.text(" "));
    if (asset.kind === "image") {
      out.push(imageType.create({ src: asset.url, alt: asset.label, title: "" }));
    } else {
      out.push(schema.text(asset.label, [linkMarkType.create({ href: asset.url, title: null })]));
    }
    return out;
  });
  if (nodes.length === 0) return false;

  const docSize = view.state.doc.content.size;
  const hasPreferred = preferredPos !== undefined && Number.isFinite(preferredPos);
  let from = hasPreferred ? Math.max(0, Math.min(docSize, preferredPos)) : view.state.selection.from;
  let to = hasPreferred ? from : view.state.selection.to;
  if (hasPreferred && view.state.doc.resolve(from).depth === 0) {
    from = TextSelection.near(view.state.doc.resolve(from), 1).from;
    to = from;
  }
  const $from = view.state.doc.resolve(from);

  const canInsertInline =
    $from.parent.isTextblock &&
    $from.parent.type.spec.code !== true &&
    assets.every((asset) =>
      asset.kind === "image"
        ? $from.parent.canReplaceWith($from.index(), $from.index(), imageType)
        : $from.parent.type.allowsMarkType(linkMarkType),
    );

  const tr = view.state.tr;
  if (canInsertInline) {
    tr.replaceWith(from, to, nodes);
    const afterPos = tr.mapping.map(to, 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(afterPos, tr.doc.content.size)), -1));
    tr.setStoredMarks([]);
  } else {
    // Insert a paragraph right after the nearest ancestor block whose parent accepts a paragraph.
    let insertAt = tr.doc.content.size;
    for (let depth = $from.depth; depth >= 1; depth--) {
      const parent = $from.node(depth - 1);
      const indexAfter = $from.index(depth - 1) + 1;
      if (parent.canReplaceWith(indexAfter, indexAfter, paragraphType)) {
        insertAt = $from.after(depth);
        break;
      }
    }
    const para = paragraphType.create(null, nodes);
    tr.insert(insertAt, para);
    const caret = Math.min(insertAt + para.nodeSize - 1, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(caret), -1));
    tr.setStoredMarks([]);
  }

  view.dispatch(tr);
  return true;
}

const uploadPluginKey = new PluginKey("wiki-inline-upload");

export type UploadPluginCallbacks = {
  canUpload: () => boolean;
  onFiles: (request: UploadDropRequest) => void;
  onDragActive?: (active: boolean) => void;
};

/**
 * ProseMirror plugin that intercepts file drop and file paste only when real files are present,
 * leaving native ProseMirror/BlockProvider block dragging and plain text/Markdown/HTML paste untouched.
 */
export const inlineUploadPlugin = (callbacks: UploadPluginCallbacks) =>
  $prose(
    () =>
      new Plugin({
        key: uploadPluginKey,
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
            callbacks.onFiles({
              files,
              mode: "auto",
              ...(coords !== null && { pos: coords.pos }),
            });
            return true;
          },
          handlePaste(view, event) {
            const files = extractClipboardFiles(event.clipboardData);
            if (files.length === 0) return false;
            event.preventDefault();
            if (!view.editable || !callbacks.canUpload()) return true;
            callbacks.onFiles({ files, mode: "auto" });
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
              callbacks.onFiles({
                files,
                mode: "auto",
                ...(coords !== null && { pos: coords.pos }),
              });
              return true;
            },
          },
        },
      }),
  );
