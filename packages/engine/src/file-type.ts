// The file's real type from its first bytes. The type the browser sends is the sender's guess: an HTML
// named .png with `image/png` would run script if the server trusted it. The Drive stores the detected type
// and serves with it.

/** How many leading bytes are enough to decide. */
export const SNIFF_BYTES = 4096;

const OFFICE: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
};
const EPUB = "application/epub+zip";
const LEGACY_OFFICE: Record<string, string> = {
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
};
const TEXT_BY_EXT: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  excalidraw: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
};

const ext = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

function ascii(b: Uint8Array, at: number, s: string): boolean {
  if (b.length < at + s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
}

function bytesAt(b: Uint8Array, at: number, sig: readonly number[]): boolean {
  if (b.length < at + sig.length) return false;
  return sig.every((x, i) => b[at + i] === x);
}

/** Text: no NUL byte and valid UTF-8 (the last character may have been cut at the limit). */
function looksLikeText(b: Uint8Array): boolean {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: b.length === SNIFF_BYTES });
    return true;
  } catch {
    return false;
  }
}

/** The text from its first element or doctype on, past the declarations and comments that end inside it. */
function fromRoot(text: string): string {
  for (;;) {
    text = text.trimStart();
    const close = text.startsWith("<!--") ? "-->" : text.startsWith("<?") ? "?>" : null;
    const end = close ? text.indexOf(close, close.length) : -1;
    if (!close || end < 0) return text;
    text = text.slice(end + close.length);
  }
}

/** Markup the browser renders (and where script runs). */
function markupType(b: Uint8Array, ext: string): string | null {
  const head = new TextDecoder().decode(b).trimStart().toLowerCase();
  if (
    /^<(!doctype\s+html|html|head|body|script|iframe|object|embed|meta|style|title|a\s|img\s|div|p>)/.test(
      head,
    )
  )
    return "text/html";
  // A Markdown file may open with a comment and then a drawing: it is still Markdown.
  const root = /^(md|markdown)$/.test(ext) && head.startsWith("<!--") ? head : fromRoot(head);
  if (/^<((?:[\w.-]+:)?svg[\s/>]|!doctype\s+svg[\s[>])/.test(root)) return "image/svg+xml";
  if (head.startsWith("<?xml")) return "application/xml";
  return null;
}

/**
 * A file named as HTML that opens with a comment, an XML declaration or any element, or has a tag further on. Only the
 * name makes it HTML: a Markdown file may open with a comment too.
 */
function htmlByName(b: Uint8Array, ext: string): boolean {
  if (!/^x?html?$/.test(ext)) return false;
  const head = new TextDecoder().decode(b).trimStart();
  return /^<(?:!--|\?xml\s)/.test(head) || /<(?:!doctype|\/?[a-z][a-z0-9-]*)[\s/>]/i.test(head);
}

/** An EBML number at `pos`: its first byte says how many bytes it takes. An id keeps that mark, a size doesn't. */
function ebmlNumber(b: Uint8Array, pos: number, kind: "id" | "size"): { value: number; next: number } | null {
  const first = b[pos] ?? 0;
  const length = Math.clz32(first) - 23;
  if (length > 8 || pos + length > b.length) return null;
  let value = kind === "id" ? first : first & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + (b[pos + i] ?? 0);
  // A size with every bit on means "unknown": a live recording.
  if (kind === "size" && value >= 2 ** (7 * length) - 1) value = Number.POSITIVE_INFINITY;
  return { value, next: pos + length };
}

/** The EBML elements from `at` to `end`, while they start inside `b` (the last one may end past it). */
function* ebml(b: Uint8Array, at: number, end: number): Generator<{ id: number; from: number; to: number }> {
  while (at < Math.min(end, b.length)) {
    const id = ebmlNumber(b, at, "id");
    const size = id && ebmlNumber(b, id.next, "size");
    if (!size) return;
    at = Math.min(size.next + size.value, end);
    yield { id: id.value, from: size.next, to: at };
  }
}

/** Every track of the WebM is audio. Tracks that don't fit in the first bytes count as video. */
function webmIsAudio(b: Uint8Array): boolean {
  const child = (id: number, from: number, to: number) => {
    for (const e of ebml(b, from, to)) if (e.id === id) return e;
    return null;
  };
  const segment = child(0x18538067, 0, Number.POSITIVE_INFINITY);
  const tracks = segment && child(0x1654ae6b, segment.from, segment.to);
  if (!tracks) return false;
  let read = tracks.from;
  for (const track of ebml(b, tracks.from, tracks.to)) {
    read = track.to;
    if (track.id !== 0xae) continue;
    const type = child(0x83, track.from, track.to);
    if (!type || type.to > b.length) return false;
    if (b.subarray(type.from, type.to).reduce((n, byte) => n * 256 + byte, 0) !== 2) return false;
  }
  return read > tracks.from && read === tracks.to;
}

/** Detected type, or null when the bytes say nothing (then the file is served as binary). */
export function sniffType(head: Uint8Array, fileName: string): string | null {
  const b = head.subarray(0, SNIFF_BYTES);
  const e = ext(fileName);
  if (bytesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytesAt(b, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) return "image/gif";
  if (ascii(b, 0, "RIFF")) {
    if (ascii(b, 8, "WEBP")) return "image/webp";
    if (ascii(b, 8, "WAVE")) return "audio/wav";
    if (ascii(b, 8, "AVI ")) return "video/x-msvideo";
  }
  if (ascii(b, 4, "ftyp")) {
    const brand = new TextDecoder().decode(b.subarray(8, 12));
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "mif1", "msf1"].includes(brand)) return "image/heic";
    if (brand === "qt  ") return "video/quicktime";
    // Phone recorders write the generic brands in an .m4a.
    if (brand === "M4A " || brand === "M4B " || e === "m4a") return "audio/mp4";
    return "video/mp4";
  }
  if (bytesAt(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    if (!new TextDecoder().decode(b.subarray(0, 64)).includes("webm")) return "video/x-matroska";
    return webmIsAudio(b) ? "audio/webm" : "video/webm";
  }
  if (ascii(b, 0, "OggS")) return "audio/ogg";
  if (ascii(b, 0, "fLaC")) return "audio/flac";
  if (ascii(b, 0, "ID3") || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
  if (ascii(b, 0, "%PDF-")) return "application/pdf";
  if (bytesAt(b, 0, [0x50, 0x4b, 0x03, 0x04]) || bytesAt(b, 0, [0x50, 0x4b, 0x05, 0x06]))
    return OFFICE[e] ?? (e === "epub" ? EPUB : "application/zip");
  if (bytesAt(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
    return LEGACY_OFFICE[e] ?? "application/x-ole-storage";
  if (bytesAt(b, 0, [0x1f, 0x8b])) return "application/gzip";
  if (ascii(b, 0, "BM") && e === "bmp") return "image/bmp";
  if (b.length === 0) return "text/plain";
  if (looksLikeText(b)) {
    const markup = markupType(b, e);
    if (markup !== "image/svg+xml" && htmlByName(b, e)) return "text/html";
    return markup ?? TEXT_BY_EXT[e] ?? "text/plain";
  }
  return null;
}

/** Types the browser shows without running script: the preview opens directly (the rest goes with a CSP sandbox). */
export function isSafeInline(type: string): boolean {
  return /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/(plain|markdown|csv|tab-separated-values)|application\/(json|yaml)|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|ogg|wav|flac|webm))$/.test(
    type,
  );
}

/** Plain text (decodes as UTF-8). */
export function isTextual(type: string): boolean {
  return /^(text\/(plain|markdown|csv|tab-separated-values)|application\/(json|yaml|xml))$/.test(type);
}

export const isOffice = (type: string) => Object.values(OFFICE).includes(type);
export const isLegacyOffice = (type: string) => Object.values(LEGACY_OFFICE).includes(type);
/** A zip of text parts: Office, OpenDocument and EPUB. */
export const isZipDocument = (type: string) => isOffice(type) || type === EPUB;
