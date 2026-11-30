// A live view frame in binary, from the server to whoever watches: JSON would carry the JPEG as base64 (a
// third more bytes) and make the browser decode the whole text on every frame. The layout: 4 bytes with the
// header's size (big-endian), the header as JSON (UTF-8), then the raw JPEG. The server builds one buffer per
// frame and sends that same buffer to every watcher.

export interface LiveFrameHeader {
  type: "live_view.frame";
  agentId: string;
  seq: number;
  metadata: { deviceWidth: number; deviceHeight: number; url: string | null };
}

/** A header larger than this is not a frame (the runner protocol already caps the url at 4000). */
const HEADER_MAX = 16 * 1024;

export function encodeLiveFrame(header: LiveFrameHeader, jpeg: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + jpeg.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(jpeg, 4 + head.length);
  return out;
}

/** The frame back; `null` when the bytes don't have the layout (the client drops it). */
export function decodeLiveFrame(
  bytes: ArrayBuffer | Uint8Array,
): { header: Record<string, unknown>; jpeg: Uint8Array } | null {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 4) return null;
  const size = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0);
  if (size > HEADER_MAX || 4 + size > buf.length) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + size))) as unknown;
    if (typeof header !== "object" || header === null || Array.isArray(header)) return null;
    return { header: header as Record<string, unknown>, jpeg: buf.subarray(4 + size) };
  } catch {
    return null;
  }
}
