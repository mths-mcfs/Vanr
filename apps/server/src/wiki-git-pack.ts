// Bounded Git Smart HTTP packfile inspector.
// Strictly validates git-upload-pack pkt-line / side-band framing (including terminal 0000 flush
// and channel-3 fatal error fail-closed), object counts, per-object & aggregate inflated bytes,
// OFS_DELTA / REF_DELTA base references (including REF_DELTA-of-delta chains via bounded OID
// reconstruction), delta chain depth, and reconstructed target sizes BEFORE isomorphic-git indexes
// or inflates a packfile.
import { createInflate } from "node:zlib";
import { HttpError } from "./http";

export interface PackBoundLimits {
  maxObjects: number;
  maxBlobBytes: number;
  maxObjectBytes: number;
  maxDecodedBytes: number;
  maxDeltaDepth?: number;
}

export const DEFAULT_MAX_DELTA_DEPTH = 50;

const PACK_MAGIC_0 = 0x50; // 'P'
const PACK_MAGIC_1 = 0x41; // 'A'
const PACK_MAGIC_2 = 0x43; // 'C'
const PACK_MAGIC_3 = 0x4b; // 'K'

const OBJ_COMMIT = 1;
const OBJ_TREE = 2;
const OBJ_BLOB = 3;
const OBJ_TAG = 4;
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

const OBJ_TYPE_NAMES: Record<number, string> = {
  [OBJ_COMMIT]: "commit",
  [OBJ_TREE]: "tree",
  [OBJ_BLOB]: "blob",
  [OBJ_TAG]: "tag",
};

const ascii = new TextDecoder("ascii");

function checkDeadline(deadlineMs: number, nowMs: () => number): void {
  if (nowMs() >= deadlineMs) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
}

function isPackHeaderAt(buf: Uint8Array, offset: number): boolean {
  return (
    offset + 4 <= buf.byteLength &&
    buf[offset] === PACK_MAGIC_0 &&
    buf[offset + 1] === PACK_MAGIC_1 &&
    buf[offset + 2] === PACK_MAGIC_2 &&
    buf[offset + 3] === PACK_MAGIC_3
  );
}

function isControlPktLine(payload: Uint8Array): boolean {
  const text = ascii.decode(payload);
  return (
    text === "NAK\n" ||
    text === "NAK" ||
    text.startsWith("ACK ") ||
    text.startsWith("shallow ") ||
    text.startsWith("unshallow ") ||
    text.startsWith("packfile") ||
    text.startsWith("acknowledgments") ||
    text.startsWith("wanted-refs") ||
    text.startsWith("object-info") ||
    text.startsWith("ERR ")
  );
}

/**
 * Extracts raw PACK bytes from a Git Smart HTTP upload-pack response.
 * Fails closed on malformed/truncated pkt-line framing, missing terminal `0000` flush packet in
 * side-band responses, fatal side-band channel 3 errors, unexpected payloads, or trailing garbage.
 * Supports side-band-64k pkt-line framing (channel 1 = pack data) and raw PACK payloads.
 * Returns null only for valid packless protocol responses (e.g., pure NAK/ACK).
 */
export function extractPackBytes(
  response: Uint8Array,
  maxBytes: number,
  options?: { strict?: boolean },
): Uint8Array | null {
  const strict = options?.strict ?? true;
  if (response.byteLength === 0) return null;

  if (isPackHeaderAt(response, 0)) {
    if (response.byteLength > maxBytes) {
      throw new HttpError(413, "wiki.git.too_large", "Remote packfile exceeds size limit", { maxBytes });
    }
    return response;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 0;
  let sawSideBand = false;
  let sawSideBandPack = false;
  let sawTerminalEnd = false;

  while (offset < response.byteLength) {
    if (sawTerminalEnd) {
      if (strict) {
        throw new HttpError(
          502,
          "wiki.git.invalid_pack",
          "Remote repository sent unexpected trailing packets after terminal flush",
        );
      }
      break;
    }

    // Raw non-sideband PACK directly following control pkt-lines (e.g., NAK\nPACK...).
    if (!sawSideBand && isPackHeaderAt(response, offset)) {
      const pack = response.subarray(offset);
      if (pack.byteLength > maxBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote packfile exceeds size limit", { maxBytes });
      }
      return pack;
    }

    if (offset + 4 > response.byteLength) {
      if (strict) {
        throw new HttpError(
          502,
          "wiki.git.invalid_pack",
          "Remote repository sent truncated Git upload-pack framing",
        );
      }
      break;
    }

    const lenHex = ascii.decode(response.subarray(offset, offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      if (strict) {
        throw new HttpError(
          502,
          "wiki.git.invalid_pack",
          "Remote repository sent malformed Git upload-pack pkt-line header",
        );
      }
      break;
    }

    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0 || pktLen === 1 || pktLen === 2) {
      // flush-pkt (0000) / delim-pkt (0001) / response-end-pkt (0002)
      offset += 4;
      if (pktLen === 2 || (sawSideBandPack && pktLen === 0)) {
        sawTerminalEnd = true;
      }
      continue;
    }
    if (pktLen < 4 || offset + pktLen > response.byteLength) {
      if (strict) {
        throw new HttpError(
          502,
          "wiki.git.invalid_pack",
          "Remote repository sent invalid or truncated Git pkt-line length",
        );
      }
      break;
    }

    const payload = response.subarray(offset + 4, offset + pktLen);
    offset += pktLen;
    if (payload.byteLength === 0) continue;

    const band = payload[0];
    if (band === 0x01) {
      sawSideBand = true;
      sawSideBandPack = true;
      const part = payload.subarray(1);
      if (part.byteLength > 0) {
        total += part.byteLength;
        if (total > maxBytes) {
          throw new HttpError(413, "wiki.git.too_large", "Remote packfile exceeds size limit", {
            maxBytes,
          });
        }
        chunks.push(part);
      }
      continue;
    }
    if (band === 0x02) {
      // Side-band channel 2 (progress).
      sawSideBand = true;
      continue;
    }
    if (band === 0x03) {
      // Side-band channel 3 carries a fatal remote error message: fail closed immediately!
      throw new HttpError(502, "wiki.git.remote_error", "Remote Git repository reported a side-band error");
    }
    if (!sawSideBand && isControlPktLine(payload)) {
      continue;
    }
    if (strict) {
      throw new HttpError(
        502,
        "wiki.git.invalid_pack",
        "Remote repository sent unexpected Git upload-pack packet framing",
      );
    }
  }

  if (sawSideBandPack && !sawTerminalEnd && strict) {
    throw new HttpError(
      502,
      "wiki.git.invalid_pack",
      "Remote repository side-band stream ended without a terminal flush packet",
    );
  }

  if (chunks.length === 0) return null;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  if (out.byteLength < 12 || !isPackHeaderAt(out, 0)) {
    throw new HttpError(
      502,
      "wiki.git.invalid_pack",
      "Remote repository side-band channel 1 did not contain a valid Git packfile",
    );
  }
  return out;
}

/**
 * Decodes a little-endian 7-bit Git delta header varint starting at `pos`.
 * Returns `{ value, nextPos }` or throws 502 on malformed/overflowing varints.
 */
function readDeltaSizeVarint(buf: Uint8Array, startPos: number): { value: number; nextPos: number } {
  let pos = startPos;
  let value = 0;
  let shift = 0;
  while (pos < buf.byteLength) {
    const b = buf[pos++] ?? 0;
    value += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) {
      return { value, nextPos: pos };
    }
    shift += 7;
    if (shift > 42) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Overflowing size varint in Git delta stream");
    }
  }
  throw new HttpError(502, "wiki.git.invalid_pack", "Truncated Git delta size header");
}

/**
 * Streaming verifier for Git delta instruction payloads: decodes the two leading varints
 * (`sourceSize`, `targetSize`) and verifies that copy/insert instructions emit exactly `targetSize`
 * bytes without ever allocating the reconstructed output buffer.
 */
class DeltaStreamInspector {
  private stage: "src" | "dst" | "op" | "copy_hdr" | "insert_skip" = "src";
  private varShift = 0;
  private varAcc = 0;
  sourceSize = 0;
  targetSize = 0;
  private headerDone = false;
  private emittedTarget = 0;
  private copyCmd = 0;
  private copyNeed = 0;
  private copyBytes: number[] = [];
  private insertRemain = 0;

  constructor(private readonly maxTargetBytes: number) {}

  feed(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.byteLength) {
      const b = chunk[i++] ?? 0;
      if (this.stage === "src" || this.stage === "dst") {
        this.varAcc += (b & 0x7f) * 2 ** this.varShift;
        if ((b & 0x80) === 0) {
          if (this.stage === "src") {
            this.sourceSize = this.varAcc;
            this.stage = "dst";
          } else {
            this.targetSize = this.varAcc;
            this.headerDone = true;
            if (this.targetSize > this.maxTargetBytes) {
              throw new HttpError(
                413,
                "wiki.git.too_large",
                "Reconstructed Git delta object exceeds size limit",
                { maxBytes: this.maxTargetBytes },
              );
            }
            this.stage = "op";
          }
          this.varAcc = 0;
          this.varShift = 0;
        } else {
          this.varShift += 7;
          if (this.varShift > 42) {
            throw new HttpError(502, "wiki.git.invalid_pack", "Overflowing size varint in Git delta stream");
          }
        }
        continue;
      }

      if (this.stage === "insert_skip") {
        const avail = chunk.byteLength - (i - 1);
        const take = Math.min(this.insertRemain, avail);
        this.insertRemain -= take;
        i += take - 1;
        if (this.insertRemain === 0) this.stage = "op";
        continue;
      }

      if (this.stage === "copy_hdr") {
        this.copyBytes.push(b);
        this.copyNeed -= 1;
        if (this.copyNeed === 0) {
          let idx = 0;
          let cpOffset = 0;
          if (this.copyCmd & 0x01) cpOffset |= this.copyBytes[idx++] ?? 0;
          if (this.copyCmd & 0x02) cpOffset |= (this.copyBytes[idx++] ?? 0) << 8;
          if (this.copyCmd & 0x04) cpOffset |= (this.copyBytes[idx++] ?? 0) << 16;
          if (this.copyCmd & 0x08) cpOffset |= (this.copyBytes[idx++] ?? 0) << 24;
          let cpSize = 0;
          if (this.copyCmd & 0x10) cpSize |= this.copyBytes[idx++] ?? 0;
          if (this.copyCmd & 0x20) cpSize |= (this.copyBytes[idx++] ?? 0) << 8;
          if (this.copyCmd & 0x40) cpSize |= (this.copyBytes[idx++] ?? 0) << 16;
          if (cpSize === 0) cpSize = 0x10000;
          if (cpOffset < 0 || cpOffset + cpSize > this.sourceSize) {
            throw new HttpError(
              502,
              "wiki.git.invalid_pack",
              "Git delta copy instruction references outside base object",
            );
          }
          this.emittedTarget += cpSize;
          if (this.emittedTarget > this.targetSize || this.emittedTarget > this.maxTargetBytes) {
            throw new HttpError(
              413,
              "wiki.git.too_large",
              "Reconstructed Git delta output exceeds declared or maximum size",
              { maxBytes: this.maxTargetBytes },
            );
          }
          this.copyBytes = [];
          this.stage = "op";
        }
        continue;
      }

      // stage === "op"
      if ((b & 0x80) !== 0) {
        // Copy from base object
        this.copyCmd = b;
        let need = 0;
        if (b & 0x01) need++;
        if (b & 0x02) need++;
        if (b & 0x04) need++;
        if (b & 0x08) need++;
        if (b & 0x10) need++;
        if (b & 0x20) need++;
        if (b & 0x40) need++;
        this.copyBytes = [];
        if (need === 0) {
          // Copy 0x10000 bytes from offset 0
          const cpSize = 0x10000;
          if (cpSize > this.sourceSize) {
            throw new HttpError(
              502,
              "wiki.git.invalid_pack",
              "Git delta copy instruction references outside base object",
            );
          }
          this.emittedTarget += cpSize;
          if (this.emittedTarget > this.targetSize || this.emittedTarget > this.maxTargetBytes) {
            throw new HttpError(
              413,
              "wiki.git.too_large",
              "Reconstructed Git delta output exceeds declared or maximum size",
              { maxBytes: this.maxTargetBytes },
            );
          }
        } else {
          this.copyNeed = need;
          this.stage = "copy_hdr";
        }
      } else if (b > 0) {
        // Insert literal bytes
        this.emittedTarget += b;
        if (this.emittedTarget > this.targetSize || this.emittedTarget > this.maxTargetBytes) {
          throw new HttpError(
            413,
            "wiki.git.too_large",
            "Reconstructed Git delta output exceeds declared or maximum size",
            { maxBytes: this.maxTargetBytes },
          );
        }
        this.insertRemain = b;
        this.stage = "insert_skip";
      } else {
        throw new HttpError(502, "wiki.git.invalid_pack", "Reserved 0x00 opcode in Git delta stream");
      }
    }
  }

  finish(): { sourceSize: number; targetSize: number } {
    if (!this.headerDone || this.stage !== "op" || this.emittedTarget !== this.targetSize) {
      throw new HttpError(
        502,
        "wiki.git.invalid_pack",
        "Truncated or inconsistent Git delta instruction stream",
      );
    }
    return { sourceSize: this.sourceSize, targetSize: this.targetSize };
  }
}

/**
 * Applies a pre-validated Git delta byte stream onto `baseBytes` into a strictly bounded output
 * buffer of exact size `targetSize`. Only called AFTER `DeltaStreamInspector` has verified all caps.
 */
function applyValidatedDelta(baseBytes: Uint8Array, deltaBytes: Uint8Array, targetSize: number): Uint8Array {
  const src = readDeltaSizeVarint(deltaBytes, 0);
  const dst = readDeltaSizeVarint(deltaBytes, src.nextPos);
  if (src.value !== baseBytes.byteLength || dst.value !== targetSize) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Git delta header mismatch during reconstruction");
  }
  const out = new Uint8Array(targetSize);
  let pos = dst.nextPos;
  let outPos = 0;

  while (pos < deltaBytes.byteLength) {
    const cmd = deltaBytes[pos++] ?? 0;
    if ((cmd & 0x80) !== 0) {
      let cpOffset = 0;
      if (cmd & 0x01) cpOffset |= deltaBytes[pos++] ?? 0;
      if (cmd & 0x02) cpOffset |= (deltaBytes[pos++] ?? 0) << 8;
      if (cmd & 0x04) cpOffset |= (deltaBytes[pos++] ?? 0) << 16;
      if (cmd & 0x08) cpOffset |= (deltaBytes[pos++] ?? 0) << 24;
      let cpSize = 0;
      if (cmd & 0x10) cpSize |= deltaBytes[pos++] ?? 0;
      if (cmd & 0x20) cpSize |= (deltaBytes[pos++] ?? 0) << 8;
      if (cmd & 0x40) cpSize |= (deltaBytes[pos++] ?? 0) << 16;
      if (cpSize === 0) cpSize = 0x10000;
      if (cpOffset < 0 || cpOffset + cpSize > baseBytes.byteLength || outPos + cpSize > targetSize) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Git delta copy out of bounds");
      }
      out.set(baseBytes.subarray(cpOffset, cpOffset + cpSize), outPos);
      outPos += cpSize;
    } else if (cmd > 0) {
      if (pos + cmd > deltaBytes.byteLength || outPos + cmd > targetSize) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Git delta insert out of bounds");
      }
      out.set(deltaBytes.subarray(pos, pos + cmd), outPos);
      pos += cmd;
      outPos += cmd;
    } else {
      throw new HttpError(502, "wiki.git.invalid_pack", "Reserved 0x00 opcode in Git delta stream");
    }
  }
  if (outPos !== targetSize) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Truncated Git delta output");
  }
  return out;
}

function hashGitObject(objType: number, bytes: Uint8Array): string {
  const typeName = OBJ_TYPE_NAMES[objType];
  if (!typeName) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Unknown Git object type for hashing");
  }
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update(`${typeName} ${bytes.byteLength}\0`);
  hasher.update(bytes);
  return hasher.digest("hex");
}

function concatChunks(chunks: readonly Uint8Array[], totalLen: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]?.byteLength === totalLen) {
    return chunks[0];
  }
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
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
  nowMs: () => number,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<{ consumed: number; emitted: number; bytes: Uint8Array }> {
  checkDeadline(deadlineMs, nowMs);
  return new Promise((resolve, reject) => {
    const inf = createInflate({ maxOutputLength: Math.max(1, maxOutputBytes) });
    const chunks: Uint8Array[] = [];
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
      resolve({ consumed, emitted, bytes: concatChunks(chunks, emitted) });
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
      if (nowMs() >= deadlineMs) {
        fail(new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline"));
        return;
      }
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      chunks.push(copy);
      if (onChunk) {
        try {
          onChunk(copy);
        } catch (err) {
          fail(err);
        }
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
      if (nowMs() >= deadlineMs) {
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

interface PackObjectMeta {
  type: number;
  reconstructedSize: number;
  depth: number;
  bytes: Uint8Array;
}

type PendingDelta =
  | {
      kind: "ref";
      entryOffset: number;
      baseOid: string;
      deltaBytes: Uint8Array;
      sourceSize: number;
      targetSize: number;
    }
  | {
      kind: "ofs";
      entryOffset: number;
      baseOffset: number;
      deltaBytes: Uint8Array;
      sourceSize: number;
      targetSize: number;
    };

/**
 * Inspects a Git Smart HTTP upload-pack response BEFORE isomorphic-git indexes or inflates it.
 * Enforces hard caps on:
 * - strict pkt-line / side-band framing (terminal 0000 flush, fail-closed on channel 3 error)
 * - object count (`limits.maxObjects`)
 * - per-blob and per-object inflated & reconstructed sizes (`limits.maxBlobBytes`, `limits.maxObjectBytes`)
 * - OFS_DELTA / REF_DELTA base references (including REF_DELTA-of-delta chains via bounded OID reconstruction)
 * - delta chain depth (`maxDeltaDepth`, default 50)
 * - aggregate inflated AND reconstructed bytes across ALL objects (`limits.maxDecodedBytes`)
 * - whole-operation monotonic deadline (`deadlineMs`)
 *
 * Returns the exact inspected `response` buffer so callers pass the identical bytes to isomorphic-git.
 */
export async function inspectAndBoundPackPayload(
  response: Uint8Array,
  limits: PackBoundLimits & { maxRepoBytes: number },
  deadlineMs: number,
  now: () => Date | number,
): Promise<{
  objectCount: number;
  expandedBytes: number;
  reconstructedBytes: number;
  verifiedBody: Uint8Array;
} | null> {
  const nowMs = (): number => {
    const v = now();
    return typeof v === "number" ? v : v.getTime();
  };
  const maxDeltaDepth = limits.maxDeltaDepth ?? DEFAULT_MAX_DELTA_DEPTH;
  const maxObjectCap = Math.max(limits.maxBlobBytes, limits.maxObjectBytes);

  const pack = extractPackBytes(response, limits.maxRepoBytes, { strict: true });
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
  let totalReconstructed = 0;

  const entryByOffset = new Map<number, PackObjectMeta>();
  const entryByOid = new Map<string, PackObjectMeta>();
  const pendingOffsets = new Set<number>();
  const pendingDeltas: PendingDelta[] = [];

  const finalizeResolvedDelta = (
    entryOffset: number,
    deltaBase: PackObjectMeta,
    deltaBytes: Uint8Array,
    sourceSize: number,
    targetSize: number,
  ) => {
    if (deltaBase.depth + 1 > maxDeltaDepth) {
      throw new HttpError(
        413,
        "wiki.git.too_large",
        "Git packfile delta chain exceeds maximum allowed depth",
        { maxDeltaDepth },
      );
    }
    if (sourceSize !== deltaBase.reconstructedSize) {
      throw new HttpError(
        502,
        "wiki.git.invalid_pack",
        "Git delta source size does not match base object size",
      );
    }
    const resolvedCap = deltaBase.type === OBJ_BLOB ? limits.maxBlobBytes : maxObjectCap;
    if (targetSize > resolvedCap) {
      throw new HttpError(
        413,
        deltaBase.type === OBJ_BLOB ? "wiki.git.blob_too_large" : "wiki.git.too_large",
        deltaBase.type === OBJ_BLOB
          ? "A reconstructed file in the remote repository is too large"
          : "A reconstructed Git object in the remote repository is too large",
        { maxBytes: resolvedCap },
      );
    }
    totalReconstructed += targetSize;
    if (totalReconstructed > limits.maxDecodedBytes) {
      throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
        maxBytes: limits.maxDecodedBytes,
      });
    }
    // Reconstruct bounded target bytes and register its exact Git SHA-1 OID so downstream
    // REF_DELTA entries referencing this delta resolve cleanly!
    const reconstructedBytes = applyValidatedDelta(deltaBase.bytes, deltaBytes, targetSize);
    const deltaOid = hashGitObject(deltaBase.type, reconstructedBytes);
    const meta: PackObjectMeta = {
      type: deltaBase.type,
      reconstructedSize: targetSize,
      depth: deltaBase.depth + 1,
      bytes: reconstructedBytes,
    };
    entryByOffset.set(entryOffset, meta);
    entryByOid.set(deltaOid, meta);
  };

  for (let i = 0; i < objectCount; i++) {
    checkDeadline(deadlineMs, nowMs);
    if (offset >= packBodyEnd) {
      throw new HttpError(502, "wiki.git.invalid_pack", "Remote repository sent a truncated Git packfile");
    }

    const entryOffset = offset;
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
    const isDelta = objType === OBJ_OFS_DELTA || objType === OBJ_REF_DELTA;
    const objCap = isBlob ? limits.maxBlobBytes : maxObjectCap;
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

    let deltaBase: PackObjectMeta | undefined;
    let pendingRefBaseOid: string | null = null;
    let pendingOfsBaseOffset: number | null = null;
    if (objType === OBJ_OFS_DELTA) {
      if (offset >= packBodyEnd) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid OFS_DELTA header in Git packfile");
      }
      let dByte = pack[offset++] ?? 0;
      let negOffset = dByte & 0x7f;
      let steps = 0;
      while ((dByte & 0x80) !== 0) {
        if (offset >= packBodyEnd || ++steps > 10) {
          throw new HttpError(502, "wiki.git.invalid_pack", "Invalid OFS_DELTA header in Git packfile");
        }
        dByte = pack[offset++] ?? 0;
        negOffset = (negOffset + 1) * 128 + (dByte & 0x7f);
      }
      const baseOffset = entryOffset - negOffset;
      deltaBase = entryByOffset.get(baseOffset);
      if (deltaBase) {
        if (deltaBase.depth + 1 > maxDeltaDepth) {
          throw new HttpError(
            413,
            "wiki.git.too_large",
            "Git packfile delta chain exceeds maximum allowed depth",
            { maxDeltaDepth },
          );
        }
      } else if (pendingOffsets.has(baseOffset)) {
        // Earlier entry is a deferred REF_DELTA; resolve this OFS_DELTA in the fixpoint pass.
        pendingOfsBaseOffset = baseOffset;
      } else {
        throw new HttpError(
          502,
          "wiki.git.invalid_pack",
          "OFS_DELTA references an unknown base offset in Git packfile",
        );
      }
    } else if (objType === OBJ_REF_DELTA) {
      if (offset + 20 > packBodyEnd) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid REF_DELTA header in Git packfile");
      }
      const baseOid = Buffer.from(pack.subarray(offset, offset + 20)).toString("hex");
      offset += 20;
      deltaBase = entryByOid.get(baseOid);
      if (deltaBase) {
        if (deltaBase.depth + 1 > maxDeltaDepth) {
          throw new HttpError(
            413,
            "wiki.git.too_large",
            "Git packfile delta chain exceeds maximum allowed depth",
            { maxDeltaDepth },
          );
        }
      } else {
        // Base OID may appear later in the same packfile; defer until fixpoint pass.
        pendingRefBaseOid = baseOid;
      }
    }

    const remainingAggregate = limits.maxDecodedBytes - totalExpanded;
    if (remainingAggregate < 0) {
      throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
        maxBytes: limits.maxDecodedBytes,
      });
    }
    const maxEntryOut = Math.min(objCap, remainingAggregate);

    if (isDelta) {
      const resolvedCap = deltaBase
        ? deltaBase.type === OBJ_BLOB
          ? limits.maxBlobBytes
          : maxObjectCap
        : maxObjectCap;
      const remainingReconstructed = limits.maxDecodedBytes - totalReconstructed;
      const targetCap = Math.min(resolvedCap, Math.max(0, remainingReconstructed));
      const deltaInspector = new DeltaStreamInspector(targetCap);
      const {
        consumed,
        emitted,
        bytes: deltaBytes,
      } = await inflatePackEntryBounded(
        pack,
        offset,
        maxEntryOut,
        deltaBase?.type === OBJ_BLOB ? "wiki.git.blob_too_large" : "wiki.git.too_large",
        deadlineMs,
        nowMs,
        (chunk) => deltaInspector.feed(chunk),
      );
      if (consumed <= 0 || offset + consumed > packBodyEnd) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid compressed delta stream in Git packfile");
      }
      if (emitted !== declaredSize) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Git pack delta size does not match header");
      }
      const { sourceSize, targetSize } = deltaInspector.finish();
      offset += consumed;
      totalExpanded += emitted;
      if (totalExpanded > limits.maxDecodedBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
          maxBytes: limits.maxDecodedBytes,
        });
      }
      if (deltaBase) {
        finalizeResolvedDelta(entryOffset, deltaBase, deltaBytes, sourceSize, targetSize);
      } else if (pendingRefBaseOid) {
        pendingOffsets.add(entryOffset);
        pendingDeltas.push({
          kind: "ref",
          entryOffset,
          baseOid: pendingRefBaseOid,
          deltaBytes,
          sourceSize,
          targetSize,
        });
      } else if (pendingOfsBaseOffset !== null) {
        pendingOffsets.add(entryOffset);
        pendingDeltas.push({
          kind: "ofs",
          entryOffset,
          baseOffset: pendingOfsBaseOffset,
          deltaBytes,
          sourceSize,
          targetSize,
        });
      }
    } else {
      const { consumed, emitted, bytes } = await inflatePackEntryBounded(
        pack,
        offset,
        maxEntryOut,
        overflowCode,
        deadlineMs,
        nowMs,
      );
      if (consumed <= 0 || offset + consumed > packBodyEnd) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Invalid compressed object stream in Git packfile");
      }
      if (emitted !== declaredSize) {
        throw new HttpError(502, "wiki.git.invalid_pack", "Git pack object size does not match header");
      }
      offset += consumed;
      totalExpanded += emitted;
      totalReconstructed += emitted;
      if (totalExpanded > limits.maxDecodedBytes || totalReconstructed > limits.maxDecodedBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
          maxBytes: limits.maxDecodedBytes,
        });
      }
      const oid = hashGitObject(objType, bytes);
      const meta: PackObjectMeta = { type: objType, reconstructedSize: emitted, depth: 0, bytes };
      entryByOffset.set(entryOffset, meta);
      entryByOid.set(oid, meta);
    }
  }

  // Reject trailing unparsed bytes between the final object and the 20-byte pack checksum.
  if (offset !== packBodyEnd) {
    throw new HttpError(502, "wiki.git.invalid_pack", "Unexpected trailing bytes in Git packfile");
  }

  // Resolve any forward-referenced REF_DELTA (and dependent OFS_DELTA) entries until fixpoint.
  while (pendingDeltas.length > 0) {
    checkDeadline(deadlineMs, nowMs);
    let resolvedAny = false;
    for (let idx = pendingDeltas.length - 1; idx >= 0; idx--) {
      const pending = pendingDeltas[idx];
      if (!pending) continue;
      const base =
        pending.kind === "ref" ? entryByOid.get(pending.baseOid) : entryByOffset.get(pending.baseOffset);
      if (!base) continue;
      pendingDeltas.splice(idx, 1);
      pendingOffsets.delete(pending.entryOffset);
      finalizeResolvedDelta(
        pending.entryOffset,
        base,
        pending.deltaBytes,
        pending.sourceSize,
        pending.targetSize,
      );
      resolvedAny = true;
    }
    if (!resolvedAny) {
      throw new HttpError(
        502,
        "wiki.git.invalid_pack",
        "REF_DELTA references an unknown base object outside the packfile",
      );
    }
  }

  return {
    objectCount,
    expandedBytes: totalExpanded,
    reconstructedBytes: totalReconstructed,
    verifiedBody: response,
  };
}

export { readDeltaSizeVarint };
