// Safe file-descriptor-bound filesystem operations for Runner Local Code Mode.
// Binds directory traversal, file reads, staging, atomic rename, parent mkdir, and unlink/rmdir
// directly to verified directory descriptors (`/proc/self/fd/<dirFd>` on Linux, failing closed if
// identity verification is unavailable), rejects non-regular files and hard links (`nlink > 1`),
// and enforces full-revision (`dev`, `ino`, `size`, `mode`, SHA-256) commit guards.

import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { inside, RunnerError, realExisting } from "../access";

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

export function fileModeBits(mode: number | bigint): number {
  return typeof mode === "bigint" ? Number(mode & 0o7777n) : mode & 0o7777;
}

export function revisionsEqual(a: FileRevision, b: FileRevision): boolean {
  return (
    a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.sha256 === b.sha256
  );
}

function errnoOf(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

/**
 * Returns a path anchored directly to the opened directory descriptor on Linux (`/proc/self/fd/<fd>`),
 * eliminating mutable ancestor pathname resolution for child opens, `mkdir`, `rename`, `unlink`, and `readdir`.
 */
export function dirAnchor(dirFd: number, verifiedDirPath: string): string {
  return process.platform === "linux" ? `/proc/self/fd/${dirFd}` : verifiedDirPath;
}

/**
 * Verifies on Linux that an opened descriptor still resolves in the kernel to `expectedPath`
 * strictly inside `canonicalRoot`. Fails closed whenever kernel identity verification is unavailable
 * or the path diverged.
 */
export function verifyOpenedFdPath(
  fd: number,
  expectedPath: string,
  canonicalRoot: string,
  displayPath: string,
): string {
  const expected = resolve(expectedPath);
  if (!inside(expected, canonicalRoot)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  if (process.platform === "linux") {
    let kernelPath: string;
    try {
      kernelPath = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      throw new RunnerError("not_allowed", `Could not verify kernel path identity for ${displayPath}`);
    }
    const normalized = resolve(kernelPath);
    if (normalized !== expected || !inside(normalized, canonicalRoot)) {
      throw new RunnerError(
        "not_allowed",
        `Path changed or escaped allowed root while opening ${displayPath}`,
      );
    }
    return normalized;
  }
  return expected;
}

/**
 * Re-verifies that an already-opened directory descriptor still refers to the same inode (`dev`/`ino`)
 * and canonical location inside `canonicalRoot`.
 */
export function verifyDirectoryFdContinuity(
  dirFd: number,
  expectedStat: Pick<BigIntStats, "dev" | "ino">,
  expectedPath: string,
  canonicalRoot: string,
  displayPath: string,
): void {
  const cur = fstatSync(dirFd, { bigint: true });
  if (!cur.isDirectory() || cur.dev !== expectedStat.dev || cur.ino !== expectedStat.ino) {
    throw new RunnerError("not_allowed", `Directory identity changed while accessing ${displayPath}`);
  }
  verifyOpenedFdPath(dirFd, expectedPath, canonicalRoot, displayPath);
  if (process.platform !== "linux") {
    verifyAncestorsNoSymlink(canonicalRoot, expectedPath, displayPath, {
      requireAllExist: true,
      includeLeafAsDir: true,
    });
    const pathStat = lstatSync(expectedPath, { bigint: true });
    if (pathStat.isSymbolicLink() || pathStat.dev !== expectedStat.dev || pathStat.ino !== expectedStat.ino) {
      throw new RunnerError("not_allowed", `Directory replaced concurrently for ${displayPath}`);
    }
  }
}

/**
 * Walks every existing ancestor component strictly below `canonicalRoot` up to `dirname(targetPath)`
 * (or `targetPath` itself when `includeLeafAsDir` is true) and rejects any symlink or non-directory ancestor.
 */
export function verifyAncestorsNoSymlink(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
  opts: { requireAllExist?: boolean; includeLeafAsDir?: boolean } = {},
): void {
  const root = realExisting(canonicalRoot);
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

export interface OpenedDirectory {
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly openedPath: string;
  readonly anchor: string;
}

/**
 * Opens an existing directory strictly inside `canonicalRoot` by stepping component-by-component
 * from `canonicalRoot` using `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` anchored to each verified parent FD.
 * Caller MUST close the returned `fd` in a `finally` block.
 */
export function openDirectorySafe(
  canonicalRoot: string,
  dirPath: string,
  displayPath: string,
): OpenedDirectory {
  const root = realExisting(canonicalRoot);
  const full = resolve(dirPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  const rel = relative(root, full);
  const parts = rel ? rel.split(sep).filter(Boolean) : [];

  let curFd: number;
  let curPath = root;
  try {
    curFd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") throw new RunnerError("not_found", `${displayPath} does not exist`);
    if (code === "ELOOP")
      throw new RunnerError("not_allowed", `Cannot access through a symlink: ${displayPath}`);
    if (code === "ENOTDIR") throw new RunnerError("bad_request", `${displayPath} is not a folder`);
    throw err;
  }

  try {
    let curStat = fstatSync(curFd, { bigint: true });
    if (!curStat.isDirectory()) throw new RunnerError("bad_request", `${displayPath} is not a folder`);
    verifyOpenedFdPath(curFd, curPath, root, displayPath);

    for (const part of parts) {
      const nextPath = join(curPath, part);
      const stepPath = join(dirAnchor(curFd, curPath), part);
      let nextFd: number;
      try {
        nextFd = openSync(stepPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch (err) {
        const code = errnoOf(err);
        if (code === "ENOENT") throw new RunnerError("not_found", `${displayPath} does not exist`);
        if (code === "ELOOP") {
          throw new RunnerError(
            "not_allowed",
            `Cannot traverse symlinked directory component in ${displayPath}`,
          );
        }
        if (code === "ENOTDIR") throw new RunnerError("bad_request", `${displayPath} is not a folder`);
        throw err;
      }
      try {
        const nextStat = fstatSync(nextFd, { bigint: true });
        if (!nextStat.isDirectory()) throw new RunnerError("bad_request", `${displayPath} is not a folder`);
        verifyOpenedFdPath(nextFd, nextPath, root, displayPath);
        closeSync(curFd);
        curFd = nextFd;
        curPath = nextPath;
        curStat = nextStat;
      } catch (err) {
        try {
          closeSync(nextFd);
        } catch {
          // ignore
        }
        throw err;
      }
    }

    if (process.platform !== "linux") {
      verifyDirectoryFdContinuity(curFd, curStat, curPath, root, displayPath);
    }
    return {
      fd: curFd,
      stat: curStat,
      openedPath: curPath,
      anchor: dirAnchor(curFd, curPath),
    };
  } catch (err) {
    try {
      closeSync(curFd);
    } catch {
      // ignore
    }
    throw err;
  }
}

/** Verifies a directory exists without symlinks along its path inside `canonicalRoot`. */
export function verifyDirectorySafe(canonicalRoot: string, dirPath: string, displayPath: string): string {
  const opened = openDirectorySafe(canonicalRoot, dirPath, displayPath);
  try {
    return opened.openedPath;
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Creates missing parent directories for `targetPath` strictly inside `canonicalRoot` by stepping
 * component-by-component through verified directory FDs (never resolving mutable ancestor pathnames).
 * Returns newly created directories shallowest-first.
 */
export function ensureParentDirsSafe(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
  checkLive?: () => void,
): string[] {
  const root = realExisting(canonicalRoot);
  const full = resolve(targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  const rel = relative(root, dirname(full));
  if (!rel) return [];
  const parts = rel.split(sep).filter(Boolean);
  const created: string[] = [];

  const rootDir = openDirectorySafe(root, root, displayPath);
  let curFd: number | null = rootDir.fd;
  let curStat = rootDir.stat;
  let curPath = root;

  try {
    for (const part of parts) {
      checkLive?.();
      verifyDirectoryFdContinuity(curFd, curStat, curPath, root, displayPath);
      const anchor = dirAnchor(curFd, curPath);
      const stepPath = join(anchor, part);
      const nextPath = join(curPath, part);

      let nextFd: number | null = null;
      try {
        nextFd = openSync(stepPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      } catch (err) {
        const code = errnoOf(err);
        if (code === "ENOENT") {
          try {
            mkdirSync(stepPath, { mode: 0o700 });
            created.push(nextPath);
          } catch (mkErr) {
            if (errnoOf(mkErr) !== "EEXIST") throw mkErr;
          }
          try {
            nextFd = openSync(stepPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          } catch (openErr) {
            const openCode = errnoOf(openErr);
            if (openCode === "ELOOP") {
              throw new RunnerError(
                "not_allowed",
                `Cannot traverse symlinked directory component in ${displayPath}`,
              );
            }
            if (openCode === "ENOTDIR") {
              throw new RunnerError("bad_request", `Ancestor path is not a directory for ${displayPath}`);
            }
            throw openErr;
          }
        } else if (code === "ELOOP") {
          throw new RunnerError(
            "not_allowed",
            `Cannot traverse symlinked directory component in ${displayPath}`,
          );
        } else if (code === "ENOTDIR") {
          throw new RunnerError("bad_request", `Ancestor path is not a directory for ${displayPath}`);
        } else {
          throw err;
        }
      }

      try {
        const nextStat = fstatSync(nextFd, { bigint: true });
        if (!nextStat.isDirectory()) {
          throw new RunnerError("bad_request", `Ancestor path is not a directory for ${displayPath}`);
        }
        verifyOpenedFdPath(nextFd, nextPath, root, displayPath);
        closeSync(curFd);
        curFd = nextFd;
        curStat = nextStat;
        curPath = nextPath;
      } catch (err) {
        try {
          closeSync(nextFd);
        } catch {
          // ignore
        }
        throw err;
      }
    }
    return created;
  } catch (err) {
    // Release the held directory FD first, then roll back every directory created by this failed call.
    if (curFd !== null) {
      try {
        closeSync(curFd);
      } catch {
        // ignore
      }
      curFd = null;
    }
    for (let i = created.length - 1; i >= 0; i--) {
      const dir = created[i];
      if (!dir) continue;
      rmdirIfEmptySafe(root, dir);
    }
    throw err;
  } finally {
    if (curFd !== null) {
      try {
        closeSync(curFd);
      } catch {
        // ignore
      }
    }
  }
}

export interface OpenedRegularFile {
  readonly fd: number;
  readonly stat: BigIntStats;
  readonly openedPath: string;
}

/**
 * Opens an existing regular file strictly inside `canonicalRoot` through a verified parent directory FD
 * (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` so FIFOs never block), rejects non-regular files and hard links
 * (`nlink > 1`), and binds authorization to the opened descriptor's kernel identity.
 * Caller MUST close `fd` in a `finally` block.
 */
export function openRegularFileSafe(
  canonicalRoot: string,
  targetPath: string,
  displayPath: string,
): OpenedRegularFile {
  const root = realExisting(canonicalRoot);
  const full = resolve(targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${displayPath} leaves the allowed folder`);
  }
  if (full === root) {
    throw new RunnerError("bad_request", `${displayPath} is a folder`);
  }
  const parentDir = dirname(full);
  const leaf = basename(full);
  const parent = openDirectorySafe(root, parentDir, displayPath);

  let fd: number;
  try {
    const leafStep = join(parent.anchor, leaf);
    try {
      fd = openSync(leafStep, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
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
  } finally {
    closeSync(parent.fd);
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
      // ignore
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

/**
 * Verifies an existing file addressed directly through a verified `parentAnchor` matches a full
 * `FileRevision` (`dev`, `ino`, `size`, `mode`, and SHA-256 of bytes read from the opened FD).
 */
function verifyLeafMatchesRevision(
  parentAnchor: string,
  leafName: string,
  expected: FileRevision,
  displayPath: string,
): void {
  const target = join(parentAnchor, leafName);
  let curFd: number;
  try {
    curFd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ENOENT") {
      throw new ConcurrentFileConflictError(`${displayPath} disappeared concurrently before commit`);
    }
    if (code === "ELOOP") {
      throw new ConcurrentFileConflictError(`${displayPath} was replaced with a symlink before commit`);
    }
    throw new ConcurrentFileConflictError(
      `${displayPath} could not be verified before commit (${code ?? "error"})`,
    );
  }
  try {
    const st = fstatSync(curFd, { bigint: true });
    if (
      !st.isFile() ||
      st.nlink > 1n ||
      st.dev !== expected.dev ||
      st.ino !== expected.ino ||
      st.size !== expected.size ||
      fileModeBits(st.mode) !== expected.mode
    ) {
      throw new ConcurrentFileConflictError(
        `${displayPath} metadata or permissions changed concurrently before commit`,
      );
    }
    const { bytes, truncated } = readBoundedFromFd(curFd, Number(expected.size));
    if (truncated || BigInt(bytes.byteLength) !== expected.size || sha256Hex(bytes) !== expected.sha256) {
      throw new ConcurrentFileConflictError(`${displayPath} contents changed concurrently before commit`);
    }
  } finally {
    closeSync(curFd);
  }
}

export interface AtomicWriteOptions {
  readonly root: string;
  readonly targetPath: string;
  readonly displayPath: string;
  readonly bytes: Buffer;
  readonly mode?: number;
  /** Full expected on-disk revision verified through the parent FD right before atomic rename. */
  readonly expectedRevision?: FileRevision;
  readonly expectAbsent?: boolean;
  readonly checkLive?: () => void;
}

/**
 * Atomically writes `bytes` to `targetPath` by staging a unique `O_EXCL | O_NOFOLLOW` temp file
 * directly inside the verified parent directory FD and renaming it via that same parent FD.
 * Never truncates the target file in place. Returns the exact post-mutation `FileRevision`.
 */
export function atomicWriteFileSafe(opts: AtomicWriteOptions): FileRevision {
  opts.checkLive?.();
  const root = realExisting(opts.root);
  const full = resolve(opts.targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${opts.displayPath} leaves the allowed folder`);
  }
  const parentDir = dirname(full);
  const leaf = basename(full);
  const parent = openDirectorySafe(root, parentDir, opts.displayPath);
  let tmpAnchorPath: string | null = null;
  try {
    const fileMode = fileModeBits(opts.mode ?? 0o600);
    const tmpName = `.vanr-cm-tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    tmpAnchorPath = join(parent.anchor, tmpName);
    const tmpFd = openSync(
      tmpAnchorPath,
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
      try {
        fchmodSync(tmpFd, fileMode);
      } catch {
        // Best-effort on filesystems where chmod is restricted.
      }
      tmpStat = fstatSync(tmpFd, { bigint: true });
    } finally {
      closeSync(tmpFd);
    }

    // Re-check cancellation/deadline, parent FD continuity, and full target revision right before commit.
    opts.checkLive?.();
    verifyDirectoryFdContinuity(parent.fd, parent.stat, parentDir, root, opts.displayPath);

    const leafAnchorPath = join(parent.anchor, leaf);
    if (opts.expectedRevision) {
      verifyLeafMatchesRevision(parent.anchor, leaf, opts.expectedRevision, opts.displayPath);
    } else if (opts.expectAbsent) {
      const cur = lstatSync(leafAnchorPath, { throwIfNoEntry: false });
      if (cur) {
        throw new ConcurrentFileConflictError(`${opts.displayPath} appeared concurrently before commit`);
      }
    } else {
      const cur = lstatSync(leafAnchorPath, { throwIfNoEntry: false, bigint: true });
      if (cur) {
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
    }

    // Re-check parent FD continuity immediately before the atomic rename via the same parent FD anchor.
    verifyDirectoryFdContinuity(parent.fd, parent.stat, parentDir, root, opts.displayPath);
    renameSync(tmpAnchorPath, leafAnchorPath);
    tmpAnchorPath = null;
    return {
      dev: tmpStat.dev,
      ino: tmpStat.ino,
      size: tmpStat.size,
      sha256: sha256Hex(opts.bytes),
      mode: fileModeBits(tmpStat.mode),
    };
  } catch (err) {
    if (tmpAnchorPath) {
      try {
        unlinkSync(tmpAnchorPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  } finally {
    closeSync(parent.fd);
  }
}

/**
 * Unlinks a file strictly through its verified parent directory FD after verifying its full
 * `FileRevision` (`dev`, `ino`, `size`, `mode`, SHA-256) immediately before removal.
 */
export function unlinkVerifiedFileSafe(opts: {
  readonly root: string;
  readonly targetPath: string;
  readonly displayPath: string;
  readonly expectedRevision: FileRevision;
  readonly checkLive?: () => void;
}): void {
  opts.checkLive?.();
  const root = realExisting(opts.root);
  const full = resolve(opts.targetPath);
  if (!inside(full, root)) {
    throw new RunnerError("outside_work_dir", `${opts.displayPath} leaves the allowed folder`);
  }
  const parentDir = dirname(full);
  const leaf = basename(full);
  const parent = openDirectorySafe(root, parentDir, opts.displayPath);
  try {
    opts.checkLive?.();
    verifyDirectoryFdContinuity(parent.fd, parent.stat, parentDir, root, opts.displayPath);
    verifyLeafMatchesRevision(parent.anchor, leaf, opts.expectedRevision, opts.displayPath);
    verifyDirectoryFdContinuity(parent.fd, parent.stat, parentDir, root, opts.displayPath);
    unlinkSync(join(parent.anchor, leaf));
  } finally {
    closeSync(parent.fd);
  }
}

/**
 * Removes an empty directory strictly inside `canonicalRoot` through its verified parent directory FD,
 * refusing symlinks or directories outside `canonicalRoot`.
 */
export function rmdirIfEmptySafe(canonicalRoot: string, dirPath: string): void {
  const root = realExisting(canonicalRoot);
  const full = resolve(dirPath);
  if (full === root || !inside(full, root)) return;
  const parentDir = dirname(full);
  const leaf = basename(full);
  let parent: OpenedDirectory;
  try {
    parent = openDirectorySafe(root, parentDir, dirPath);
  } catch {
    return;
  }
  try {
    const childPath = join(parent.anchor, leaf);
    const st = lstatSync(childPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    verifyDirectoryFdContinuity(parent.fd, parent.stat, parentDir, root, dirPath);
    rmdirSync(childPath);
  } catch {
    // Directory may still contain other files or already be gone.
  } finally {
    closeSync(parent.fd);
  }
}

/**
 * Deterministically removes a directory tree (e.g. ephemeral scratchDir), restoring owner `0o700`
 * permissions on any `chmod 000` subdirectories before unlinking so cleanup never leaves residue.
 */
export function forceRemoveTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Fall through to permission restoration pass (e.g. after `chmod 000` inside scratchDir).
  }
  const queue = [dir];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    try {
      chmodSync(cur, 0o700);
    } catch {
      // ignore
    }
    let entries: string[];
    try {
      entries = readdirSync(cur);
    } catch {
      continue;
    }
    for (const name of entries) {
      const child = join(cur, name);
      try {
        const st = lstatSync(child);
        if (st.isDirectory() && !st.isSymbolicLink()) queue.push(child);
      } catch {
        // ignore
      }
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort final pass
  }
}
