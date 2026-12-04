// Strict Zod parser and sanitizer for Obsidian JSON Canvas 1.0 (.canvas) documents.
// Spec: https://jsoncanvas.org/spec/1.0/
// Enforces:
// - Strict node/edge schemas with bounded sizes
// - Semantic #193 tone mapping for preset ("1"-"6") and hex colors (never emits raw hex!)
// - Strict http(s): URL allowlist for link nodes (rejects javascript:, data:, HTML, etc.)
// - Safe path normalization and viewer-scoped workspace resource resolution for file nodes
import type { File as DriveFile, WikiAttachment, WikiPageSummary } from "@vanr/contract";
import { resolveTarget } from "@vanr/engine/wiki/links";
import { z } from "zod";
import type { GraphHandleSide, GraphNodeTone } from "../../work/GraphCanvas.tsx";

const SideSchema = z.enum(["top", "right", "bottom", "left"]);
const EndSchema = z.enum(["none", "arrow"]);

const BaseNodeSchema = z.object({
  id: z.string().min(1).max(200),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive().max(20_000),
  height: z.number().finite().positive().max(20_000),
  color: z.string().max(32).optional(),
});

const TextNodeSchema = BaseNodeSchema.extend({
  type: z.literal("text"),
  text: z.string().max(100_000),
});

const FileNodeSchema = BaseNodeSchema.extend({
  type: z.literal("file"),
  file: z.string().min(1).max(1000),
  subpath: z.string().max(500).optional(),
});

const LinkNodeSchema = BaseNodeSchema.extend({
  type: z.literal("link"),
  url: z.string().max(2048),
});

const GroupNodeSchema = BaseNodeSchema.extend({
  type: z.literal("group"),
  label: z.string().max(500).optional(),
  background: z.string().max(1000).optional(),
  backgroundStyle: z.enum(["cover", "ratio", "repeat"]).optional(),
});

export const CanvasNodeSchema = z.discriminatedUnion("type", [
  TextNodeSchema,
  FileNodeSchema,
  LinkNodeSchema,
  GroupNodeSchema,
]);

export const CanvasEdgeSchema = z.object({
  id: z.string().min(1).max(200),
  fromNode: z.string().min(1).max(200),
  fromSide: SideSchema.optional(),
  fromEnd: EndSchema.optional(),
  toNode: z.string().min(1).max(200),
  toSide: SideSchema.optional(),
  toEnd: EndSchema.optional(),
  color: z.string().max(32).optional(),
  label: z.string().max(500).optional(),
});

export const CanvasDocumentSchema = z.object({
  nodes: z.array(CanvasNodeSchema).max(1000).default([]),
  edges: z.array(CanvasEdgeSchema).max(2000).default([]),
});

export type CanvasNode = z.infer<typeof CanvasNodeSchema>;
export type CanvasEdge = z.infer<typeof CanvasEdgeSchema>;
export type CanvasDocument = z.infer<typeof CanvasDocumentSchema>;
export type CanvasSide = GraphHandleSide;

export type CanvasParseResult =
  | { ok: true; canvas: CanvasDocument }
  | { ok: false; error: "invalid_json" | "invalid_schema" };

const PRESET_TONES: Record<string, GraphNodeTone> = {
  "1": "danger", // Red
  "2": "clay", // Orange
  "3": "warning", // Yellow
  "4": "success", // Green
  "5": "teal", // Cyan
  "6": "violet", // Purple
};

/** Maps a JSON Canvas preset ("1"-"6") or hex color to a #193 semantic tone. Never returns raw hex. */
export function canvasColorToTone(color?: string): GraphNodeTone {
  if (color === undefined) return "neutral";
  const trimmed = color.trim();
  if (trimmed in PRESET_TONES) return PRESET_TONES[trimmed] ?? "neutral";
  const shortHex = /^#([0-9a-f]{3})$/i.exec(trimmed);
  const fullHex = /^#([0-9a-f]{6})$/i.exec(trimmed);
  let r: number;
  let g: number;
  let b: number;
  if (shortHex?.[1] !== undefined) {
    const h = shortHex[1];
    r = Number.parseInt(h.charAt(0) + h.charAt(0), 16) / 255;
    g = Number.parseInt(h.charAt(1) + h.charAt(1), 16) / 255;
    b = Number.parseInt(h.charAt(2) + h.charAt(2), 16) / 255;
  } else if (fullHex?.[1] !== undefined) {
    const h = fullHex[1];
    r = Number.parseInt(h.slice(0, 2), 16) / 255;
    g = Number.parseInt(h.slice(2, 4), 16) / 255;
    b = Number.parseInt(h.slice(4, 6), 16) / 255;
  } else {
    return "neutral";
  }

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 0.12) return "neutral";

  let hue = 0;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue = Math.round(hue * 60);
  if (hue < 0) hue += 360;

  if (hue < 18 || hue >= 340) return "danger";
  if (hue < 42) return "clay";
  if (hue < 70) return "warning";
  if (hue < 160) return "success";
  if (hue < 200) return "teal";
  if (hue < 255) return "info";
  return "violet";
}

/**
 * Strictly allows only http: and https: URLs and rejects javascript:, data:, HTML tags, and control chars.
 */
export function sanitizeCanvasUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /[<>]/.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Normalizes a vault-relative file path, rejecting absolute paths, drive letters, NUL, and `..`. */
export function normalizeCanvasFilePath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, "/").trim();
  if (replaced === "" || replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced) || replaced.includes("\0")) {
    return null;
  }
  const parts = replaced.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

export interface CanvasWorkspaceResources {
  pages: readonly WikiPageSummary[];
  attachments: readonly WikiAttachment[];
  files: readonly DriveFile[];
}

export type ResolvedCanvasFile =
  | { status: "wiki"; slug: string; title: string }
  | { status: "file"; fileId: string; title: string }
  | { status: "unavailable" };

type AttachmentMatchResult =
  | { status: "match"; attachment: WikiAttachment }
  | { status: "blocked" }
  | { status: "none" };

/**
 * Finds the attachment entry matching a normalized canvas file path.
 * Checks for an exact path match across ALL attachments before filtering by `allowed`: if an exact
 * match exists but is not allowed, returns `"blocked"` so basename/title fallbacks never substitute
 * a different file. Unique basename fallback applies strictly when no exact match exists and the
 * reference has no directory segment.
 */
function matchAttachment(
  normalized: string,
  attachments: readonly WikiAttachment[],
  allowed?: ReadonlySet<string>,
): AttachmentMatchResult {
  const lower = normalized.toLowerCase();
  const exactAll = attachments.find((att) => att.path.toLowerCase() === lower);
  if (exactAll !== undefined) {
    if (allowed !== undefined && !allowed.has(exactAll.fileId)) return { status: "blocked" };
    return { status: "match", attachment: exactAll };
  }
  // Only unqualified references (no directory segment) may fall back to a unique basename match.
  if (normalized.includes("/")) return { status: "none" };
  const eligible = allowed === undefined ? attachments : attachments.filter((att) => allowed.has(att.fileId));
  const baseMatches = eligible.filter((att) => {
    const attBase = (att.path.split("/").pop() ?? att.path).toLowerCase();
    return attBase === lower;
  });
  return baseMatches.length === 1 && baseMatches[0] !== undefined
    ? { status: "match", attachment: baseMatches[0] }
    : { status: "none" };
}

function matchQualifiedWikiPage(
  withoutExt: string,
  pages: readonly WikiPageSummary[],
): WikiPageSummary | undefined {
  const slash = withoutExt.lastIndexOf("/");
  const folder = withoutExt.slice(0, slash).toLowerCase();
  const leaf = withoutExt.slice(slash + 1).toLowerCase();
  const full = withoutExt.toLowerCase();
  const norm = (f: string) =>
    f
      .replace(/\\/g, "/")
      .split("/")
      .filter((p) => p !== "" && p !== ".")
      .join("/")
      .toLowerCase();
  const sameFolder = pages.filter((page) => norm(page.folder) === folder);
  const byPriority = (a: WikiPageSummary, b: WikiPageSummary) =>
    Number(a.restricted) - Number(b.restricted) || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  for (const ok of [
    (p: WikiPageSummary) => p.title.toLowerCase() === leaf,
    (p: WikiPageSummary) => p.altTitles.some((alt) => alt.toLowerCase() === leaf),
    (p: WikiPageSummary) => p.slug.toLowerCase() === leaf || p.slug.toLowerCase() === full,
  ]) {
    const hit = sameFolder.filter(ok).sort(byPriority)[0];
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * Resolves a JSON Canvas `file` node strictly against viewer-accessible workspace resources.
 * Missing or inaccessible targets resolve to `{ status: "unavailable" }` without leaking titles.
 */
export function resolveCanvasFileNode(
  filePath: string,
  resources: CanvasWorkspaceResources,
): ResolvedCanvasFile {
  const normalized = normalizeCanvasFilePath(filePath);
  if (normalized === null) return { status: "unavailable" };

  // 1. Check accessible wiki pages (for .md files or extensionless Obsidian note refs).
  const isMarkdownRef = /\.md$/i.test(normalized) || !normalized.split("/").pop()?.includes(".");
  const withoutExt = isMarkdownRef ? normalized.replace(/\.md$/i, "") : null;
  if (withoutExt?.includes("/")) {
    const page = matchQualifiedWikiPage(withoutExt, resources.pages);
    if (page !== undefined) return { status: "wiki", slug: page.slug, title: page.title };
  } else if (withoutExt !== null) {
    const candidates = resources.pages.map((page) => ({
      slug: page.slug,
      title: page.title,
      folder: page.folder,
      aliases: page.altTitles,
      restricted: page.restricted,
    }));
    const resolved = resolveTarget(withoutExt, candidates);
    if (resolved !== undefined) {
      const page = resources.pages.find((each) => each.slug === resolved.slug);
      if (page !== undefined) {
        return { status: "wiki", slug: page.slug, title: page.title };
      }
    }
  }

  // 2. Check accessible Drive files (cross-checking wiki attachments against accessible listFiles).
  const accessibleFiles = new Map(resources.files.map((file) => [file.id, file]));
  const accessibleIds = new Set(accessibleFiles.keys());
  const attachmentMatch = matchAttachment(normalized, resources.attachments, accessibleIds);

  if (attachmentMatch.status === "blocked") {
    return { status: "unavailable" };
  }

  if (attachmentMatch.status === "match") {
    const file = accessibleFiles.get(attachmentMatch.attachment.fileId);
    if (file !== undefined) {
      return { status: "file", fileId: file.id, title: file.title };
    }
  }

  // 3. Direct title match against accessible Drive files (strictly for unqualified references with a unique match).
  if (!normalized.includes("/")) {
    const lower = normalized.toLowerCase();
    const directMatches = resources.files.filter((file) => file.title.toLowerCase() === lower);
    if (directMatches.length === 1 && directMatches[0] !== undefined) {
      return { status: "file", fileId: directMatches[0].id, title: directMatches[0].title };
    }
  }

  return { status: "unavailable" };
}

/**
 * Returns unique attachment `fileId`s referenced by file nodes in `canvas` that were not present in
 * `knownFileIds` (e.g. when `listFiles` truncated past 500 items), bounded to `limit` lookups.
 */
export function missingCanvasAttachmentFileIds(
  canvas: CanvasDocument,
  attachments: readonly WikiAttachment[],
  knownFileIds: ReadonlySet<string>,
  limit = 50,
): string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const node of canvas.nodes) {
    if (node.type !== "file") continue;
    const normalized = normalizeCanvasFilePath(node.file);
    if (normalized === null) continue;
    const matched = matchAttachment(normalized, attachments);
    if (
      matched.status !== "match" ||
      knownFileIds.has(matched.attachment.fileId) ||
      seen.has(matched.attachment.fileId)
    ) {
      continue;
    }
    seen.add(matched.attachment.fileId);
    missing.push(matched.attachment.fileId);
    if (missing.length >= limit) break;
  }
  return missing;
}

/** Parses and validates raw JSON Canvas 1.0 text, preserving node array order and dropping dangling edges. */
export function parseCanvas(raw: string): CanvasParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  const parsed = CanvasDocumentSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: "invalid_schema" };
  }

  // Deduplicate node IDs (first wins) while preserving JSON Canvas 1.0 input array stacking order.
  const seen = new Set<string>();
  const uniqueNodes: CanvasNode[] = [];
  for (const node of parsed.data.nodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    uniqueNodes.push(node);
  }

  // Drop edges referencing missing nodes.
  const validEdges = parsed.data.edges.filter((edge) => seen.has(edge.fromNode) && seen.has(edge.toNode));

  return {
    ok: true,
    canvas: { nodes: uniqueNodes, edges: validEdges },
  };
}
