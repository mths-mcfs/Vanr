// Safe file-descriptor-bound filesystem operations for Runner Local Code Mode.
// Binds authorization to opened file descriptors and verified non-symlink parent directories,
// rejects non-regular files (FIFOs, sockets, devices, directories) and hard links (`nlink > 1`),
// and performs mutations atomically via temp-file + rename so files are never truncated in place.

import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { inside, RunnerError } from "../access";

export interface FileRevision {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly sha256: string;
  readonly mode: number;
}

export class ConcurrentFileConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConcurrentFileConflictError";
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function revisionsEqual(a: FileRevision, b: FileRevision): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.sha256 === b.sha256;
}

function errnoOf(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

/**
 * Verifies on Linux that an opened file descriptor still resolves in the kernel to `expectedPath`
 * inside `canonicalRoot` (defeating ancestor rename/symlink TOCTOU races).
 */
export function verifyOpenedFdPath(
  fd: number,
  expectedPath: string,
  canonicalRoot: string,
  displayPath: string,
): string {
  if (process.platform === "linux") {
    let kernelPath: string | null = null;
    try {
      kernelPath = readlinkSync(`/proc/self/fd/${fd}`);
    } catch (err) {
      const code = errnoOf(err);
      // Only skip procfs verification if /proc/self/fd itself is unavailable.
      if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM") {
        throw new RunnerError("not_allowed", `Could not verify opened path for ${displayPath}`);
      }
    }
    if (kernelPath !== null) {
      const normalized = resolve(kernelPath);
      if (normalized !== resolve(expectedPath) || !inside(normalized, canonicalRoot)) {
        throw new RunnerError(
          "not_allowed",
          `Path changed or escaped allowed root while opening ${displayPath}`,
        );
      }
      return normalized;
    }
  }
  return resolve(expectedPath);
}

/**
 * Walks every existing ancestor component strictly below `canonicalRoot` up to `dirname(targetPath)`
 * (or `targetPath` itself when `includeLeaf` is true) and rejects any symlink or non-directory ancestor.
 */
export function verifyAncestorsNoSymlink(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
  opts: { requireAllExist?: boolean; includeLeafAsDir?: boolean } = {},
): void {
  const root = realpathSync(canonicalRoot);
  const full = resolve(targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  const rel = relative(root, full);
  if (!rel) return;
  const parts = rel.split(sep).filter(Boolean);
  const limit = opts.includeLeafAsDir ? parts.length : parts.length - 1;
  let cur = root;
  for (let i = 0; i < limit; i++) {
    cur = join(cur, parts[i] as string);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      if (opts.requireAllExist) {
        throw new RunnerError("not_found", `${displayPath} does not exist`);
      }
      return;
    }
    if (st.isSymbolicLink()) {
      throw new RunnerError("not_allowed", `Cannot traverse symlinked directory component in ${displayPath}`);
    }
    if (!st.isDirectory()) {
      throw new RunnerError("bad_request", `Ancestor path is not a directory for ${displayPath}`);
    }
  }
}

/**
 * Opens an existing directory strictly inside `canonicalRoot` without following symlinks and verifies
 * its kernel identity. Caller MUST close the returned fd.
 */
export function openDirectorySafe(
  canonicalRoot: string,
  dirPath: string,
  displayPath: string,
): { fd: number; openedPath: string } {
  const root = realpathSync(canonicalRoot);
  const full = resolve(dirPath);
  verifyAncestorsNoSymlink(root, full, displayPath, { requireAllExist: true, includeLeafAsDir: true });
  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") throw new RunnerError("not_found", `${displayPath} does not exist`);
    if (code === "ELOOP")
      throw new RunnerError("not_allowed", `Cannot access through a symlink: ${displayPath}`);
    if (code === "ENOTDIR") throw new RunnerError("bad_request", `${displayPath} is not a folder`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory()) throw new RunnerError("bad_request", `${displayPath} is not a folder`);
    const openedPath = verifyOpenedFdPath(fd, full, root, displayPath);
    if (process.platform !== "linux") {
      verifyAncestorsNoSymlink(root, full, displayPath, { requireAllExist: true, includeLeafAsDir: true });
    }
    return { fd, openedPath };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
    throw err;
  }
}

/**
 * Verifies a directory exists without symlinks along its path inside `canonicalRoot`.
 */
export function verifyDirectorySafe(canonicalRoot: string, dirPath: string, displayPath: string): string {
  const { fd, openedPath } = openDirectorySafe(canonicalRoot, dirPath, displayPath);
  try {
    return openedPath;
  } finally {
    closeSync(fd);
  }
}

/**
 * Creates missing parent directories for `targetPath` strictly inside `canonicalRoot` component-by-component
 * without following symlinks, returning the newly created directories shallowest-first.
 */
export function ensureParentDirsSafe(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
  checkLive?: () => void,
): string[] {
  const root = realpathSync(canonicalRoot);
  const full = resolve(targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  const rel = relative(root, dirname(full));
  if (!rel) return [];
  const parts = rel.split(sep).filter(Boolean);
  const created: string[] = [];
  let cur = root;
  for (const part of parts) {
    checkLive?.();
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) {
        throw new RunnerError(
          "not_allowed",
          `Cannot traverse symlinked directory component in ${displayPath}`,
        );
      }
      if (!st.isDirectory()) {
        throw new RunnerError("bad_request", `Ancestor path is not a directory for ${displayPath}`);
      }
      continue;
    }
    try {
      mkdirSync(cur, { mode: 0o700 });
      created.push(cur);
    } catch (err) {
      if (errnoOf(err) !== "EEXIST") throw err;
    }
    const after = lstatSync(cur);
    if (after.isSymbolicLink() || !after.isDirectory()) {
      throw new RunnerError("not_allowed", `Ancestor directory replaced unexpectedly in ${displayPath}`);
    }
  }
  return created;
}

export interface OpenedRegularFile {
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly openedPath: string;
}

/**
 * Opens an existing regular file strictly inside `canonicalRoot` without following symlinks
 * (`O_NOFOLLOW | O_NONBLOCK` so FIFOs never block), rejects non-regular files (dirs, FIFOs,
 * sockets, devices) and hard links (`nlink > 1`), and binds authorization to the opened descriptor.
 * Caller MUST close `fd` in a `finally` block.
 */
export function openRegularFileSafe(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
): OpenedRegularFile {
  const root = realpathSync(canonicalRoot);
  const full = resolve(targetPath);
  verifyAncestorsNoSymlink(root, full, displayPath, { requireAllExist: true });

  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") throw new RunnerError("not_found", `${displayPath} does not exist`);
    if (code === "ELOOP")
      throw new RunnerError("not_allowed", `Cannot access through a symlink: ${displayPath}`);
    if (code === "EISDIR") throw new RunnerError("bad_request", `${displayPath} is not a file`);
    if (code === "ENOTDIR")
      throw new RunnerError("bad_request", `Ancestor of ${displayPath} is not a directory`);
    if (code === "ENXIO") throw new RunnerError("bad_request", `${displayPath} is not a regular file`);
    throw err;
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new RunnerError("bad_request", `${displayPath} is not a regular file`);
    }
    if (st.nlink > 1n) {
      throw new RunnerError("not_allowed", `Hard-linked files are not allowed: ${displayPath}`);
    }
    const openedPath = verifyOpenedFdPath(fd, full, root, displayPath);
    if (process.platform !== "linux") {
      verifyAncestorsNoSymlink(root, full, displayPath, { requireAllExist: true });
    }
    return { fd, stat: st, openedPath };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
    throw err;
  }
}

/**
 * Reads up to `maxBytes` bytes starting at offset 0 directly from an already-opened descriptor.
 * Reads up to `maxBytes + 1` bytes so `truncated` accurately reports whether the file contains
 * additional bytes past `maxBytes` even if the file grew after `fstat`.
 */
export function readBoundedFromFd(fd: number, maxBytes: number): { bytes: Buffer; truncated: boolean } {
  const limit = Math.max(0, maxBytes);
  const target = limit + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, Math.max(1024, target));
  while (total < target) {
    const want = Math.min(chunkSize, target - total);
    const buf = Buffer.allocUnsafe(want);
    const n = readSync(fd, buf, 0, want, total);
    if (n <= 0) break;
    chunks.push(n === want ? buf : buf.subarray(0, n));
    total += n;
  }
  const combined = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, total);
  if (combined.byteLength > limit) {
    return { bytes: combined.subarray(0, limit), truncated: true };
  }
  return { bytes: combined, truncated: false };
}

export interface AtomicWriteOptions {
  readonly root: string;
  readonly targetPath: string;
  readonly displayPath: string;
  readonly bytes: Buffer;
  readonly mode?: number;
  readonly expectedExisting?: { readonly dev: bigint; readonly ino: bigint };
  readonly expectAbsent?: boolean;
  readonly checkLive?: () => void;
}

/**
 * Atomically writes `bytes` to `targetPath` by writing a unique `O_EXCL | O_NOFOLLOW` temp file
 * in the verified parent directory and renaming it into place. Never truncates the target file in place.
 * Returns the exact post-mutation `FileRevision` (`dev`, `ino`, `size`, `sha256`, `mode`).
 */
export function atomicWriteFileSafe(opts: AtomicWriteOptions): FileRevision {
  opts.checkLive?.();
  const root = realpathSync(opts.root);
  const full = resolve(opts.targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${opts.displayPath} leaves the allowed folder`);
  }
  const parentDir = dirname(full);
  const { fd: parentFd } = openDirectorySafe(root, parentDir, opts.displayPath);
  let tmpPath: string | null = null;
  try {
    const fileMode = opts.mode ?? 0o600;
    tmpPath = join(parentDir, `.vanr-cm-tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
    const tmpFd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      fileMode,
    );
    let tmpStat: BigIntStats;
    try {
      let written = 0;
      while (written < opts.bytes.byteLength) {
        const n = writeSync(tmpFd, opts.bytes, written, opts.bytes.byteLength - written);
        if (n <= 0) throw new Error(`Short write while staging ${opts.displayPath}`);
        written += n;
      }
      if (opts.mode !== undefined) {
        try {
          fchmodSync(tmpFd, opts.mode);
        } catch {
          // Best-effort on filesystems where chmod is restricted.
        }
      }
      tmpStat = fstatSync(tmpFd, { bigint: true });
    } finally {
      closeSync(tmpFd);
    }

    // Re-check cancellation/deadline and target identity right before the atomic rename commit.
    opts.checkLive?.();
    verifyOpenedFdPath(parentFd, parentDir, root, opts.displayPath);

    const cur = lstatSync(full, { throwIfNoEntry: false, bigint: true });
    if (opts.expectedExisting) {
      if (
        !cur ||
        cur.isSymbolicLink() ||
        !cur.isFile() ||
        cur.nlink > 1n ||
        cur.dev !== opts.expectedExisting.dev ||
        cur.ino !== opts.expectedExisting.ino
      ) {
        throw new ConcurrentFileConflictError(
          `${opts.displayPath} changed or was replaced concurrently before commit`,
        );
      }
    } else if (opts.expectAbsent) {
      if (cur) {
        throw new ConcurrentFileConflictError(`${opts.displayPath} appeared concurrently before commit`);
      }
    } else if (cur) {
      if (cur.isSymbolicLink()) {
        throw new RunnerError("not_allowed", `Cannot write through a symlink: ${opts.displayPath}`);
      }
      if (!cur.isFile()) {
        throw new RunnerError("bad_request", `${opts.displayPath} is not a regular file`);
      }
      if (cur.nlink > 1n) {
        throw new RunnerError("not_allowed", `Hard-linked files are not allowed: ${opts.displayPath}`);
      }
    }

    renameSync(tmpPath, full);
    tmpPath = null;
    return {
      dev: tmpStat.dev,
      ino: tmpStat.ino,
      size: tmpStat.size,
      sha256: sha256Hex(opts.bytes),
      mode: Number(tmpStat.mode & 0o777n),
    };
  } catch (err) {
    if (tmpPath) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  } finally {
    closeSync(parentFd);
  }
}
