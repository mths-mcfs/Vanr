// Bounded Git Smart HTTP packfile inspector.
// Validates Git pack object counts, per-object uncompressed sizes, and aggregate expanded bytes
// BEFORE isomorphic-git indexes or inflates a packfile, aborting compressed bombs at the zlib boundary.
import { createInflate } from "node:zlib";
import { HttpError } from "./http";

export interface PackBoundLimits {
  maxObjects: number;
  maxBlobBytes: number;
  maxObjectBytes: number;
  maxDecodedBytes: number;
}

const PACK_MAGIC_0 = 0x50; // 'P'
const PACK_MAGIC_1 = 0x41; // 'A'
const PACK_MAGIC_2 = 0x43; // 'C'
const PACK_MAGIC_3 = 0x4b; // 'K'

const OBJ_BLOB = 3;
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

const ascii = new TextDecoder("ascii");

function checkDeadline(deadlineMs: number, now: () => Date): void {
  if (now().getTime() >= deadlineMs) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
}

/**
 * Extracts raw PACK bytes from a Git Smart HTTP upload-pack response.
 * Supports both side-band-64k pkt-line framing (channel 1 = pack data) and raw PACK payloads.
 * Returns null if the response carries no packfile (e.g., ref advertisement or pure NAK).
 */
export function extractPackBytes(response: Uint8Array, maxBytes: number): Uint8Array | null {
  if (response.byteLength < 12) return null;
  if (
    response[0] === PACK_MAGIC_0 &&
    response[1] === PACK_MAGIC_1 &&
    response[2] === PACK_MAGIC_2 &&
    response[3] === PACK_MAGIC_3
  ) {
    return response;
  }

  // Parse pkt-line stream to collect side-band channel 1 payloads or trailing raw PACK.
  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 0;

  while (offset + 4 <= response.byteLength) {
    // Check if raw PACK starts directly after pkt-lines (no side-band negotiated).
    if (
      response[offset] === PACK_MAGIC_0 &&
      response[offset + 1] === PACK_MAGIC_1 &&
      response[offset + 2] === PACK_MAGIC_2 &&
      response[offset + 3] === PACK_MAGIC_3
    ) {
      return response.subarray(offset);
    }

    const lenHex = ascii.decode(response.subarray(offset, offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      break;
    }
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0 || pktLen === 1 || pktLen === 2) {
      // flush-pkt / delim-pkt / response-end-pkt
      offset += 4;
      continue;
    }
    if (pktLen < 4 || offset + pktLen > response.byteLength) {
      break;
    }
    const payload = response.subarray(offset + 4, offset + pktLen);
    offset += pktLen;
    // Side-band channel 1 carries packfile bytes.
    if (payload.byteLength > 1 && payload[0] === 0x01) {
      const part = payload.subarray(1);
      total += part.byteLength;
      if (total > maxBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote packfile exceeds size limit", {
          maxBytes,
        });
      }
      chunks.push(part);
    }
  }

  if (chunks.length === 0) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  if (
    out.byteLength >= 12 &&
    out[0] === PACK_MAGIC_0 &&
    out[1] === PACK_MAGIC_1 &&
    out[2] === PACK_MAGIC_2 &&
    out[3] === PACK_MAGIC_3
  ) {
    return out;
  }
  return null;
}

/**
 * Inflates one zlib-compressed Git pack object starting at `offset` with a strict native
 * `maxOutputLength` cap so compressed bombs abort immediately without buffering unbounded memory.
 */
async function inflatePackEntryBounded(
  pack: Uint8Array,
  offset: number,
  maxOutputBytes: number,
  codeOnOverflow: "wiki.git.blob_too_large" | "wiki.git.too_large",
  deadlineMs: number,
  now: () => Date,
): Promise<{ consumed: number; emitted: number }> {
  checkDeadline(deadlineMs, now);
  return new Promise((resolve, reject) => {
    const inf = createInflate({ maxOutputLength: Math.max(1, maxOutputBytes) });
    let emitted = 0;
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      inf.destroy();
      reject(err);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      const consumed = inf.bytesWritten;
      inf.destroy();
      resolve({ consumed, emitted });
    };

    inf.on("data", (chunk: Buffer) => {
      emitted += chunk.byteLength;
      if (emitted > maxOutputBytes) {
        fail(
          new HttpError(
            413,
            codeOnOverflow,
            codeOnOverflow === "wiki.git.blob_too_large"
              ? "A file in the remote repository is too large"
              : "Remote repository exceeds decoded size limit",
            { maxBytes: maxOutputBytes },
          ),
        );
        return;
      }
      if (now().getTime() >= deadlineMs) {
        fail(new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline"));
      }
    });

    inf.on("end", done);
    inf.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength/i.test(err.message)) {
        fail(
          new HttpError(
            413,
            codeOnOverflow,
            codeOnOverflow === "wiki.git.blob_too_large"
              ? "A file in the remote repository is too large"
              : "Remote repository exceeds decoded size limit",
            { maxBytes: maxOutputBytes },
          ),
        );
        return;
      }
      fail(new HttpError(502, "wiki.git.invalid_pack", "Remote repository sent an invalid Git packfile"));
    });

    // Feed slices incrementally so a tiny bomb never pushes megabytes synchronously.
    const SLICE = 16 * 1024;
    const end = Math.max(offset, pack.byteLength - 20); // trailing 20-byte pack checksum
    const feed = (pos: number) => {
      if (settled) return;
      if (now().getTime() >= deadlineMs) {
        fail(new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline"));
        return;
      }
      if (pos >= end) {
        inf.end();
        return;
      }
      const next = Math.min(pos + SLICE, end);
      const ok = inf.write(pack.subarray(pos, next));
      if (settled) return;
      if (ok) {
        queueMicrotask(() => feed(next));
      } else {
        inf.once("drain", () => feed(next));
      }
    };
    feed(offset);
  });
}

/**
 * Inspects a Git Smart HTTP upload-pack response BEFORE isomorphic-git indexes or inflates it.
 * Enforces hard caps on:
 * - object count (`limits.maxObjects`)
 * - per-blob declared & actual expanded bytes (`limits.maxBlobBytes`)
 * - per-object declared & actual expanded bytes (`limits.maxObjectBytes`)
 * - aggregate declared & actual expanded bytes (`limits.maxDecodedBytes`)
 * - whole-operation deadline (`deadlineMs`)
 */
export async function inspectAndBoundPackPayload(
  response: Uint8Array,
  limits: PackBoundLimits & { maxRepoBytes: number },
  deadlineMs: number,
  now: () => Date,
): Promise<{ objectCount: number; expandedBytes: number } | null> {
  const pack = extractPackBytes(response, limits.maxRepoBytes);
  if (!pack) return null;
  if (pack.byteLength < 32) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Remote repository sent a truncated Git packfile");
  }

  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2 && version !== 3) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Unsupported Git packfile version");
  }
  const objectCount = view.getUint32(8, false);
  if (objectCount > limits.maxObjects) {
    throw new HttpError(413, "wiki.git.too_many_objects", "Remote repository has too many Git objects", {
      maxObjects: limits.maxObjects,
    });
  }

  let offset = 12;
  const packBodyEnd = pack.byteLength - 20;
  let totalDeclared = 0;
  let totalExpanded = 0;

  for (let i = 0; i < objectCount; i++) {
    checkDeadline(deadlineMs, now);
    if (offset >= packBodyEnd) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Remote repository sent a truncated Git packfile");
    }

    // Parse Git pack entry header: [1-bit cont][3-bit type][4-bit size], then 7-bit size varint.
    let byte = pack[offset++] ?? 0;
    const objType = (byte >> 4) & 0x07;
    if (objType === 0 || objType === 5) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Remote repository sent an invalid Git object type");
    }
    let declaredSize = byte & 0x0f;
    let shift = 4;
    while ((byte & 0x80) !== 0) {
      if (offset >= packBodyEnd || shift > 35) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid Git pack object size header");
      }
      byte = pack[offset++] ?? 0;
      declaredSize += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    }

    const isBlob = objType === OBJ_BLOB;
    const objCap = isBlob ? limits.maxBlobBytes : Math.max(limits.maxBlobBytes, limits.maxObjectBytes);
    const overflowCode = isBlob ? "wiki.git.blob_too_large" : "wiki.git.too_large";

    if (declaredSize > objCap) {
      throw new HttpError(
        413,
        overflowCode,
        isBlob
          ? "A file in the remote repository is too large"
          : "A Git object in the remote repository is too large",
        { maxBytes: objCap },
      );
    }

    totalDeclared += declaredSize;
    if (totalDeclared > limits.maxDecodedBytes) {
      throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
        maxBytes: limits.maxDecodedBytes,
      });
    }

    // Skip delta base reference header before zlib payload.
    if (objType === OBJ_OFS_DELTA) {
      let dByte = pack[offset++] ?? 0;
      let steps = 0;
      while ((dByte & 0x80) !== 0) {
        if (offset >= packBodyEnd || ++steps > 10) {
          throw new HttpError(502, "wiki.git.invalid_pack", "Invalid OFS_DELTA header in Git packfile");
        }
        dByte = pack[offset++] ?? 0;
      }
    } else if (objType === OBJ_REF_DELTA) {
      if (offset + 20 > packBodyEnd) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid REF_DELTA header in Git packfile");
      }
      offset += 20;
    }

    const remainingAggregate = limits.maxDecodedBytes - totalExpanded;
    if (remainingAggregate < 0) {
      throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
        maxBytes: limits.maxDecodedBytes,
      });
    }
    const maxEntryOut = Math.min(objCap, remainingAggregate);
    const { consumed, emitted } = await inflatePackEntryBounded(
      pack,
      offset,
      maxEntryOut,
      overflowCode,
      deadlineMs,
      now,
    );
    if (consumed <= 0 || offset + consumed > packBodyEnd) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Invalid compressed object stream in Git packfile");
    }
    if (emitted !== declaredSize) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Git pack object size does not match header");
    }
    offset += consumed;
    totalExpanded += emitted;
    if (totalExpanded > limits.maxDecodedBytes) {
      throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
        maxBytes: limits.maxDecodedBytes,
      });
    }
  }

  return { objectCount, expandedBytes: totalExpanded };
}
