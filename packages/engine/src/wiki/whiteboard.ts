// Shared parser, security sanitizer, serializer, and deterministic CRDT-style element/file reconciler
// for Excalidraw (.excalidraw) whiteboard documents across server co-editing rooms and web UI.
// Enforces:
// - Bounded payload size (2 MiB max), bounded element count (5,000), bounded embedded files (50), bounded depth (12)
// - Prototype-pollution defense (strips __proto__, constructor, prototype at every depth)
// - XSS defense: blocks iframe/embeddable/magicframe element types, restricts element links to http(s): only,
//   and restricts embedded file dataURLs to raster image types (png/jpeg/gif/webp — never svg or html)
// - Deterministic, commutative element-level reconciliation by (id, version, versionNonce, updated, isDeleted)
import { z } from "zod";

export const EXCALIDRAW_MAX_BYTES = 2 * 1024 * 1024;
export const EXCALIDRAW_MAX_ELEMENTS = 5_000;
export const EXCALIDRAW_MAX_FILES = 50;
export const EXCALIDRAW_MAX_DEPTH = 12;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_ELEMENT_TYPES = [
  "rectangle",
  "diamond",
  "ellipse",
  "arrow",
  "line",
  "freedraw",
  "text",
  "image",
  "frame",
] as const;
const SAFE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const SAFE_DATA_URL_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const SAFE_COLOR_RE = /^(?:transparent|#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/]+\))$/;

const encoder = new TextEncoder();

/** Strictly allows http: and https: URLs; rejects javascript:, data:, HTML tags, and control chars. */
export function sanitizeWhiteboardUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 2048 || /[<>]/.test(trimmed)) return null;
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

/** Strips dangerous prototype keys recursively and rejects excessive nesting depth. */
function stripDangerousKeys(value: unknown, depth: number): { ok: true; value: unknown } | { ok: false } {
  if (depth > EXCALIDRAW_MAX_DEPTH) return { ok: false };
  if (value === null || typeof value !== "object") return { ok: true, value };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = stripDangerousKeys(item, depth + 1);
      if (!cleaned.ok) return cleaned;
      out.push(cleaned.value);
    }
    return { ok: true, value: out };
  }
  const entries: [string, unknown][] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    const cleaned = stripDangerousKeys(v, depth + 1);
    if (!cleaned.ok) return cleaned;
    entries.push([k, cleaned.value]);
  }
  return { ok: true, value: Object.fromEntries(entries) };
}

const PointTupleSchema = z.tuple([z.number().finite(), z.number().finite()]);
const BindingSchema = z
  .object({
    elementId: z.string().min(1).max(128),
    focus: z.number().finite().optional(),
    gap: z.number().finite().optional(),
    fixedPoint: z.tuple([z.number().finite(), z.number().finite()]).nullable().optional(),
  })
  .strict();

const BoundElementSchema = z
  .object({
    id: z.string().min(1).max(128),
    type: z.enum(["arrow", "text"]),
  })
  .strict();

const RoundnessSchema = z
  .object({
    type: z.number().int().min(1).max(10),
    value: z.number().finite().optional(),
  })
  .strict()
  .nullable();

const ImageCropSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().min(0),
    height: z.number().finite().min(0),
    naturalWidth: z.number().finite().min(0),
    naturalHeight: z.number().finite().min(0),
  })
  .strict()
  .nullable();

const FixedSegmentSchema = z
  .object({
    start: PointTupleSchema,
    end: PointTupleSchema,
    index: z.number().int().min(0),
  })
  .strict();

const FORBIDDEN_CUSTOM_DATA_KEYS = new Set(["html", "srcdoc", "generationData", "script"]);

function isSafeCustomDataValue(value: unknown, depth: number): boolean {
  if (depth > 4) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 1024;
  if (Array.isArray(value)) {
    return value.length <= 64 && value.every((item) => isSafeCustomDataValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 20) return false;
    return entries.every(
      ([k, v]) =>
        !DANGEROUS_KEYS.has(k) &&
        !FORBIDDEN_CUSTOM_DATA_KEYS.has(k.toLowerCase()) &&
        isSafeCustomDataValue(v, depth + 1),
    );
  }
  return false;
}

const SafeCustomDataSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine((obj) => isSafeCustomDataValue(obj, 0) && JSON.stringify(obj).length <= 4096, "unsafe customData");

const SafeColorSchema = z.string().max(64).regex(SAFE_COLOR_RE);

export const ExcalidrawElementSchema = z
  .object({
    id: z.string().min(1).max(128),
    type: z.enum(SAFE_ELEMENT_TYPES),
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().min(-100_000).max(100_000),
    height: z.number().finite().min(-100_000).max(100_000),
    angle: z.number().finite().optional(),
    strokeColor: SafeColorSchema.optional(),
    backgroundColor: SafeColorSchema.optional(),
    fillStyle: z.enum(["hachure", "cross-hatch", "solid", "zigzag"]).optional(),
    strokeWidth: z.number().finite().min(0).max(100).optional(),
    strokeStyle: z.enum(["solid", "dashed", "dotted"]).optional(),
    roughness: z.number().finite().min(0).max(10).optional(),
    opacity: z.number().finite().min(0).max(100).optional(),
    groupIds: z.array(z.string().max(128)).max(32).optional(),
    frameId: z.string().max(128).nullable().optional(),
    index: z.string().max(64).nullable().optional(),
    roundness: RoundnessSchema.optional(),
    seed: z.number().int().optional(),
    version: z.number().int().min(0).optional(),
    versionNonce: z.number().int().optional(),
    isDeleted: z.boolean().optional(),
    boundElements: z.array(BoundElementSchema).max(64).nullable().optional(),
    updated: z.number().finite().optional(),
    link: z
      .string()
      .max(2048)
      .nullable()
      .optional()
      .transform((value) => (typeof value === "string" ? sanitizeWhiteboardUrl(value) : null)),
    locked: z.boolean().optional(),
    customData: SafeCustomDataSchema.optional(),
    // Text elements
    text: z.string().max(100_000).optional(),
    originalText: z.string().max(100_000).optional(),
    fontSize: z.number().finite().min(1).max(1000).optional(),
    fontFamily: z.number().int().min(1).max(20).optional(),
    textAlign: z.enum(["left", "center", "right"]).optional(),
    verticalAlign: z.enum(["top", "middle", "bottom"]).optional(),
    containerId: z.string().max(128).nullable().optional(),
    autoResize: z.boolean().optional(),
    lineHeight: z.number().finite().min(0.1).max(10).optional(),
    // Linear, elbow arrow & freedraw elements
    points: z.array(PointTupleSchema).max(10_000).optional(),
    lastCommittedPoint: PointTupleSchema.nullable().optional(),
    startBinding: BindingSchema.nullable().optional(),
    endBinding: BindingSchema.nullable().optional(),
    startArrowhead: z.string().max(32).nullable().optional(),
    endArrowhead: z.string().max(32).nullable().optional(),
    elbowed: z.boolean().optional(),
    fixedSegments: z.array(FixedSegmentSchema).max(1_000).nullable().optional(),
    startIsSpecial: z.boolean().nullable().optional(),
    endIsSpecial: z.boolean().nullable().optional(),
    polygon: z.boolean().optional(),
    pressures: z.array(z.number().finite()).max(10_000).optional(),
    simulatePressure: z.boolean().optional(),
    // Image & frame elements
    fileId: z.string().max(128).nullable().optional(),
    status: z.enum(["pending", "saved", "error"]).optional(),
    scale: z.tuple([z.number().finite(), z.number().finite()]).optional(),
    crop: ImageCropSchema.optional(),
    name: z.string().max(256).nullable().optional(),
  })
  .strip();

export const ExcalidrawAppStateSchema = z
  .object({
    viewBackgroundColor: SafeColorSchema.optional(),
    gridSize: z.number().finite().min(1).max(500).nullable().optional(),
    gridStep: z.number().int().min(1).max(100).optional(),
    gridModeEnabled: z.boolean().optional(),
    theme: z.enum(["light", "dark"]).optional(),
  })
  .strip();

export const ExcalidrawFileEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    mimeType: z.enum(SAFE_IMAGE_MIMES),
    dataURL: z.string().max(EXCALIDRAW_MAX_BYTES).regex(SAFE_DATA_URL_RE),
    created: z.number().finite().optional(),
    lastRetrieved: z.number().finite().optional(),
  })
  .strip();

export const ExcalidrawDocumentSchema = z
  .object({
    type: z.literal("excalidraw"),
    version: z.number().int().min(1).max(10).default(2),
    source: z.string().max(256).optional(),
    elements: z.array(ExcalidrawElementSchema).max(EXCALIDRAW_MAX_ELEMENTS).default([]),
    appState: ExcalidrawAppStateSchema.default({}),
    files: z
      .record(z.string().min(1).max(128), ExcalidrawFileEntrySchema)
      .refine((files) => Object.keys(files).length <= EXCALIDRAW_MAX_FILES, "too many files")
      .default({}),
  })
  .strip();

export type SafeExcalidrawElement = z.infer<typeof ExcalidrawElementSchema>;
export type SafeExcalidrawAppState = z.infer<typeof ExcalidrawAppStateSchema>;
export type SafeExcalidrawFile = z.infer<typeof ExcalidrawFileEntrySchema>;
export type SafeExcalidrawDocument = z.infer<typeof ExcalidrawDocumentSchema>;

export type ExcalidrawParseResult =
  | { ok: true; document: SafeExcalidrawDocument }
  | { ok: false; error: "too_large" | "invalid_json" | "invalid_schema" };

/** Parses and sanitizes an `.excalidraw` JSON payload safely under strict size and schema bounds. */
export function parseExcalidraw(raw: string): ExcalidrawParseResult {
  if (encoder.encode(raw).byteLength > EXCALIDRAW_MAX_BYTES) {
    return { ok: false, error: "too_large" };
  }
  if (raw.includes("\0")) return { ok: false, error: "invalid_json" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_schema" };
  }
  const cleaned = stripDangerousKeys(parsed, 0);
  if (!cleaned.ok) return { ok: false, error: "invalid_schema" };
  const result = ExcalidrawDocumentSchema.safeParse(cleaned.value);
  if (!result.success) return { ok: false, error: "invalid_schema" };
  return { ok: true, document: result.data };
}

/** Creates a valid minimal empty `.excalidraw` JSON string. */
export function createEmptyExcalidraw(theme: "light" | "dark" = "light"): string {
  const doc: SafeExcalidrawDocument = {
    type: "excalidraw",
    version: 2,
    source: "vanr",
    elements: [],
    appState: { gridSize: 20, theme },
    files: {},
  };
  return JSON.stringify(doc, null, 2);
}

/** Validates, sanitizes, and serializes a whiteboard scene for safe persistence. */
export function serializeExcalidraw(input: {
  elements: readonly unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
}): { ok: true; json: string } | { ok: false; error: "too_large" | "invalid_schema" } {
  const candidate = {
    type: "excalidraw",
    version: 2,
    source: "vanr",
    elements: input.elements,
    appState: input.appState ?? {},
    files: input.files ?? {},
  };
  const cleaned = stripDangerousKeys(candidate, 0);
  if (!cleaned.ok) return { ok: false, error: "invalid_schema" };
  const parsed = ExcalidrawDocumentSchema.safeParse(cleaned.value);
  if (!parsed.success) return { ok: false, error: "invalid_schema" };
  const json = JSON.stringify(parsed.data, null, 2);
  if (encoder.encode(json).byteLength > EXCALIDRAW_MAX_BYTES) {
    return { ok: false, error: "too_large" };
  }
  return { ok: true, json };
}

/**
 * Deterministic, antisymmetric precedence order for two versions of the same Excalidraw element ID.
 * Positive means `a` wins over `b`:
 *   1. Higher `version` wins
 *   2. Equal `version`: lower `versionNonce` wins (matches Excalidraw's official tie-break)
 *   3. Equal `versionNonce`: higher `updated` wins
 *   4. Equal `updated`: `isDeleted: true` wins over `false`
 *   5. Final deterministic tie-break on canonical JSON string
 */
function compareElementPrecedence(a: SafeExcalidrawElement, b: SafeExcalidrawElement): number {
  const va = a.version ?? 0;
  const vb = b.version ?? 0;
  if (va !== vb) return va - vb;
  const na = a.versionNonce ?? 0;
  const nb = b.versionNonce ?? 0;
  if (na !== nb) return nb - na;
  const ua = a.updated ?? 0;
  const ub = b.updated ?? 0;
  if (ua !== ub) return ua - ub;
  const da = a.isDeleted ? 1 : 0;
  const db = b.isDeleted ? 1 : 0;
  if (da !== db) return da - db;
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * Deterministic element-level and file-map reconciliation for concurrent whiteboard edits.
 * Disjoint drawings merge cleanly without clobbering; edits to the same element ID converge
 * deterministically by `(version, versionNonce, updated, isDeleted)`.
 */
export function reconcileExcalidrawDocuments(
  base: SafeExcalidrawDocument,
  incoming: SafeExcalidrawDocument,
): { ok: true; document: SafeExcalidrawDocument; json: string } | { ok: false; error: "too_large" } {
  const byId = new Map<string, SafeExcalidrawElement>();
  const order: string[] = [];

  for (const el of base.elements) {
    const prev = byId.get(el.id);
    if (!prev) {
      byId.set(el.id, el);
      order.push(el.id);
    } else if (compareElementPrecedence(el, prev) > 0) {
      byId.set(el.id, el);
    }
  }

  for (const el of incoming.elements) {
    const prev = byId.get(el.id);
    if (!prev) {
      byId.set(el.id, el);
      order.push(el.id);
    } else if (compareElementPrecedence(el, prev) > 0) {
      byId.set(el.id, el);
    }
  }

  if (order.length > EXCALIDRAW_MAX_ELEMENTS) {
    return { ok: false, error: "too_large" };
  }

  const elements = order.map((id) => byId.get(id) as SafeExcalidrawElement);

  const files: Record<string, SafeExcalidrawFile> = { ...base.files };
  for (const [id, file] of Object.entries(incoming.files)) {
    const existing = files[id];
    if (!existing || (file.created ?? 0) >= (existing.created ?? 0)) {
      files[id] = file;
    }
  }
  if (Object.keys(files).length > EXCALIDRAW_MAX_FILES) {
    return { ok: false, error: "too_large" };
  }

  const document: SafeExcalidrawDocument = {
    type: "excalidraw",
    version: Math.max(base.version, incoming.version),
    source: incoming.source ?? base.source ?? "vanr",
    elements,
    appState: { ...base.appState, ...incoming.appState },
    files,
  };

  const json = JSON.stringify(document, null, 2);
  if (encoder.encode(json).byteLength > EXCALIDRAW_MAX_BYTES) {
    return { ok: false, error: "too_large" };
  }

  return { ok: true, document, json };
}
