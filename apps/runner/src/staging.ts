// Staging: changes to a work folder go to a folder of their own first and reach the work folder only on
// `promote`. The promise is per file, not all-or-nothing across files.
//
// Each change is committed with POSIX calls on one folder at a time (any local filesystem): the new content is
// written and fsynced to a temporary file next to its target first, a file being replaced or deleted is moved
// aside with `rename(2)` and checked to be the exact revision (device, inode, size, mode, SHA-256) staged from,
// and the new file goes in with `link(2)`, which never replaces anything that appeared at the path meanwhile.
// So a writer that does not use staging and replaces files by rename is never overwritten: its file is moved
// back, or kept, and the change is a conflict. One that edits the file in place through a descriptor it opened
// earlier is not fenced: an edit landing after the moved file was checked goes with the old file when the promote
// completes, and comes back with it on rollback.
//
// A journal on disk, fsynced, names every change before the first write, and each change's temporary file by
// inode before it is linked: a file at the target is the runner's only when it is that inode. A conflict or an
// interruption undoes the changes already made, newest first; a file someone else changed is left as it is and
// named in the result. `recover()` does the same from the journal after the process died, and every undo step
// can run again. One promote, recover or discard at a time per staging, across processes (a lock file).
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { inside, RunnerError, real, realExisting } from "./access";
import {
  atomicWriteFileSafe,
  ensureParentDirsSafe,
  type FileRevision,
  fileModeBits,
  forceRemoveTree,
  openDirectorySafe,
  openRegularFileSafe,
  readBoundedFromFd,
  revisionsEqual,
  rmdirIfEmptySafe,
  sha256Hex,
  unlinkVerifiedFileSafe,
} from "./code-mode/fs-safe";
import { maskBytes, maskSecrets } from "./secrets";

export const STAGING_MAX_FILES = 1_000;
export const STAGING_MAX_BYTES = 64 * 1024 * 1024;
const DIFF_MAX_CELLS = 4_000_000;

export interface ManifestEntry {
  path: string;
  change: "added" | "modified" | "deleted";
  baseSha256: string | null;
  stagedSha256: string | null;
  size: number;
}

type ConflictReason = "modified" | "appeared" | "missing" | "invalid_file";

export interface PromoteConflict {
  path: string;
  phase: "preflight" | "commit" | "rollback";
  reason: ConflictReason | "invalid_staged_file" | "interrupted" | "io_error";
  message: string;
}

/**
 * - `promoted`: every change is in the work folder.
 * - `conflicted`: a file changed under the staging; the work folder holds none of the changes.
 * - `rolled_back`: interrupted; every change made was undone.
 * - `rolled_back_partial`: some changes could not be undone; `conflicts` with phase `rollback` are those files.
 */
export interface PromoteResult {
  status: "promoted" | "conflicted" | "rolled_back" | "rolled_back_partial";
  promoted: string[];
  rolledBack: string[];
  conflicts: PromoteConflict[];
}

export interface PromoteStep {
  index: number;
  path: string;
  of: number;
}

type Base = { kind: "absent" } | { kind: "file"; revision: FileRevision; backup: string };

interface Change {
  path: string;
  base: Base;
  staged: { bytes: Buffer; mode: number } | null;
}

type FileId = { dev: string; ino: string };

/** A change the promote began: whatever of it landed is undone from this. */
interface Started {
  index: number;
  path: string;
  base: Base;
  tmp: FileId | null;
  /** What the promote writes there (`null` for a deletion). */
  wrote: Wrote | null;
  dirs: string[];
}

type Wrote = { sha256: string; mode: number };

type JournalRecord =
  | {
      t: "begin";
      txn: string;
      changes: { path: string; base: StoredBase; wrote: Wrote | null }[];
      /** The idempotency key of the request that began it, when it had one. */
      key?: string;
    }
  | { t: "dirs"; i: number; dirs: string[] }
  | { t: "intent"; i: number; tmp: FileId | null }
  | { t: "done"; i: number }
  | { t: "undo"; i: number }
  | { t: "commit" }
  | { t: "end"; status: PromoteResult["status"] };

type StoredRevision = { dev: string; ino: string; size: string; sha256: string; mode: number };
type StoredBase = { kind: "absent" } | { kind: "file"; revision: StoredRevision; backup: string };

interface Meta {
  version: 1;
  target: string;
  tracked: Record<string, StoredBase>;
}

const store = (r: FileRevision): StoredRevision => ({
  dev: String(r.dev),
  ino: String(r.ino),
  size: String(r.size),
  sha256: r.sha256,
  mode: r.mode,
});
const load = (r: StoredRevision): FileRevision => ({
  dev: BigInt(r.dev),
  ino: BigInt(r.ino),
  size: BigInt(r.size),
  sha256: r.sha256,
  mode: r.mode,
});
const loadBase = (b: StoredBase): Base =>
  b.kind === "absent" ? b : { kind: "file", revision: load(b.revision), backup: b.backup };
const storeBase = (b: Base): StoredBase =>
  b.kind === "absent" ? b : { kind: "file", revision: store(b.revision), backup: b.backup };

function readMeta(dir: string): Meta {
  try {
    return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta;
  } catch {
    throw new RunnerError("not_found", "No staging there");
  }
}

const trackedOf = (meta: Meta) => new Map(Object.entries(meta.tracked).map(([p, b]) => [p, loadBase(b)]));

const idOf = (st: { dev: bigint; ino: bigint }): FileId => ({ dev: String(st.dev), ino: String(st.ino) });
const isId = (st: { dev: bigint; ino: bigint } | undefined, id: FileId | null) =>
  !!st && !!id && String(st.dev) === id.dev && String(st.ino) === id.ino;
const lst = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true });

class Conflict extends Error {
  constructor(
    readonly reason: ConflictReason,
    message: string,
    /** Nothing of the change is left in the work folder. */
    readonly untouched = false,
  ) {
    super(message);
  }
}

/** A relative path inside the work folder, normalized; anything else is refused. */
function cleanRel(rel: string): string {
  const n = normalize(rel);
  if (!rel || rel.includes("\0") || isAbsolute(n) || n === "." || n === ".." || n.startsWith(`..${sep}`))
    throw new RunnerError("bad_request", `Not a path inside the work folder: ${rel}`);
  return n.endsWith(sep) ? n.slice(0, -1) : n;
}

const errnoOf = (err: unknown) => (err as { code?: string } | null)?.code;

function writeAll(fd: number, bytes: Uint8Array, position?: number): void {
  let off = 0;
  while (off < bytes.byteLength) {
    const n = writeSync(
      fd,
      bytes,
      off,
      bytes.byteLength - off,
      position === undefined ? null : position + off,
    );
    if (n <= 0) throw new Error("The write made no progress");
    off += n;
  }
}

/** Creates `path` (never over an existing entry) with `bytes`, synced to disk; returns its identity. */
function writeDurable(path: string, bytes: Uint8Array, mode: number): FileId {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeAll(fd, bytes);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    return idOf(fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Links `from` at `to` unless something is already at `to`. */
function linkNoClobber(from: string, to: string): boolean {
  try {
    linkSync(from, to);
    return true;
  } catch (err) {
    if (errnoOf(err) === "EEXIST") return false;
    throw err;
  }
}

function unlinkIf(path: string, id: FileId | null): void {
  if (isId(lst(path), id)) unlinkSync(path);
}

/** The revision of the file at `path`, read through a descriptor that never follows a link. */
function revisionAt(path: string): FileRevision | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (errnoOf(err) === "ENOENT") return null;
    throw new Conflict("invalid_file", `${basename(path)} cannot be read as a file (${errnoOf(err)})`);
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new Conflict("invalid_file", `${basename(path)} is not a plain file`);
    const { bytes } = readBoundedFromFd(fd, Number(st.size));
    return { dev: st.dev, ino: st.ino, size: st.size, sha256: sha256Hex(bytes), mode: fileModeBits(st.mode) };
  } finally {
    closeSync(fd);
  }
}

/** Folders a new file at `rel` needs that do not exist yet, shallowest first; a non-folder on the way conflicts. */
function missingDirs(target: string, rel: string): string[] {
  const parts = dirname(rel) === "." ? [] : dirname(rel).split(sep);
  const missing: string[] = [];
  let cur = target;
  for (const part of parts) {
    cur = join(cur, part);
    if (missing.length) {
      missing.push(cur);
      continue;
    }
    const st = lst(cur);
    if (!st) missing.push(cur);
    else if (!st.isDirectory())
      throw new Conflict(
        "invalid_file",
        `${rel} cannot be added: ${cur.slice(target.length + 1)} is not a folder`,
      );
  }
  return missing;
}

/** Runs `fn` with the verified folder of `rel` in the work folder, synced afterwards. */
function inParent<T>(target: string, rel: string, fn: (anchor: string) => T): T {
  const parent = openDirectorySafe(target, dirname(join(target, rel)), rel);
  try {
    const out = fn(parent.anchor);
    fsyncSync(parent.fd);
    return out;
  } finally {
    closeSync(parent.fd);
  }
}

export class StagingWorkspace {
  private constructor(
    readonly dir: string,
    readonly target: string,
    private tracked: Map<string, Base>,
  ) {}

  /** A new staging folder under `parent`, which must be outside the work folder `target`. */
  static create(opts: { target: string; parent: string }): StagingWorkspace {
    const target = realExisting(opts.target);
    const parent = real(opts.parent);
    if (inside(parent, target) || inside(target, parent))
      throw new RunnerError(
        "not_allowed",
        "The staging folder and the work folder must not contain each other",
      );
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(parent, "staging-"));
    mkdirSync(join(dir, "files"), { mode: 0o700 });
    mkdirSync(join(dir, "base"), { mode: 0o700 });
    fsyncDir(dir);
    fsyncDir(parent);
    const ws = new StagingWorkspace(dir, target, new Map());
    ws.saveMeta();
    return ws;
  }

  /** Opens a staging folder again (after a restart). */
  static open(dir: string): StagingWorkspace {
    const meta = readMeta(dir);
    return new StagingWorkspace(dir, meta.target, trackedOf(meta));
  }

  /** Another handle on the same staging may have staged since: the meta on disk is the truth. */
  private reload(): void {
    this.tracked = trackedOf(readMeta(this.dir));
  }

  /** The staged tree: an agent may edit the files here directly. */
  get filesRoot(): string {
    return join(this.dir, "files");
  }

  /** Copies the live file into the staging (or notes that it does not exist) and returns its staged path. */
  stage(rel: string): string {
    const path = cleanRel(rel);
    this.locked(() => this.capture(path));
    return join(this.filesRoot, path);
  }

  write(rel: string, content: string | Uint8Array, opts: { mode?: number } = {}): void {
    const path = cleanRel(rel);
    this.locked(() => {
      this.capture(path);
      const dest = join(this.filesRoot, path);
      ensureParentDirsSafe(this.filesRoot, dest, path);
      const base = this.tracked.get(path) as Base;
      atomicWriteFileSafe({
        root: this.filesRoot,
        targetPath: dest,
        displayPath: path,
        bytes: Buffer.from(content),
        mode: opts.mode ?? (base.kind === "file" ? base.revision.mode : 0o644),
      });
    });
  }

  remove(rel: string): void {
    const path = cleanRel(rel);
    this.locked(() => {
      this.capture(path);
      const dest = join(this.filesRoot, path);
      if (!lstatSync(dest, { throwIfNoEntry: false })) return;
      const { revision } = readRegular(this.filesRoot, path);
      unlinkVerifiedFileSafe({
        root: this.filesRoot,
        targetPath: dest,
        displayPath: path,
        expectedRevision: revision,
      });
    });
  }

  /** The staged content of a file (`null` when the staging deletes it or never had it). */
  read(rel: string): Buffer | null {
    const path = cleanRel(rel);
    if (!lstatSync(join(this.filesRoot, path), { throwIfNoEntry: false })) return null;
    return readRegular(this.filesRoot, path).bytes;
  }

  /** What `promote` would change, by path. */
  manifest(masks: [string, string][] = []): ManifestEntry[] {
    this.reload();
    const { changes } = this.changes();
    return changes.map((c) => ({
      path: maskSecrets(c.path, masks),
      change: c.staged === null ? "deleted" : c.base.kind === "absent" ? "added" : "modified",
      baseSha256: c.base.kind === "file" ? c.base.revision.sha256 : null,
      stagedSha256: c.staged ? sha256Hex(c.staged.bytes) : null,
      size: c.staged?.bytes.byteLength ?? 0,
    }));
  }

  /** Unified diff of every change; secrets are masked in the contents before they are split into lines. */
  diff(masks: [string, string][] = []): string {
    this.reload();
    const { changes } = this.changes();
    return changes
      .map((c) => {
        const before = c.base.kind === "file" ? maskBytes(this.backup(c.base), masks) : null;
        const after = c.staged ? maskBytes(c.staged.bytes, masks) : null;
        return fileDiff(maskSecrets(c.path, masks), before, after);
      })
      .join("");
  }

  promote(
    opts: { signal?: AbortSignal; progress?: (step: PromoteStep) => void; key?: string } = {},
  ): PromoteResult {
    return this.locked(() => {
      if (this.unfinished())
        throw new RunnerError("not_allowed", "A promote was interrupted: recover it first");
      const { changes, invalid } = this.changes();
      if (invalid.length) return { status: "conflicted", promoted: [], rolledBack: [], conflicts: invalid };
      const conflicts = changes.flatMap((c) => {
        const why = this.differsFromBase(c);
        return why ? [{ path: c.path, phase: "preflight" as const, ...why }] : [];
      });
      if (conflicts.length) return { status: "conflicted", promoted: [], rolledBack: [], conflicts };

      const txn = randomBytes(8).toString("hex");
      const journal = this.journal();
      journal.reset();
      journal.append({
        t: "begin",
        txn,
        changes: changes.map((c) => ({ path: c.path, base: storeBase(c.base), wrote: wroteOf(c) })),
        ...(opts.key ? { key: opts.key } : {}),
      });
      const started: Started[] = [];
      for (const [index, change] of changes.entries()) {
        const cause = this.step(index, change, txn, journal, started, { ...opts, of: changes.length });
        if (cause) return this.abort(cause, started, txn, journal);
      }
      try {
        journal.append({ t: "commit" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return this.abort({ path: "", phase: "commit", reason: "io_error", message }, started, txn, journal);
      }
      this.finish(started, txn);
      journal.tryAppend({ t: "end", status: "promoted" });
      return { status: "promoted", promoted: changes.map((c) => c.path), rolledBack: [], conflicts: [] };
    });
  }

  private abort(cause: PromoteConflict, started: Started[], txn: string, journal: Journal): PromoteResult {
    const undone = this.rollback(started, txn, journal);
    const status: PromoteResult["status"] = undone.failed.length
      ? "rolled_back_partial"
      : cause.reason === "interrupted" || cause.reason === "io_error"
        ? "rolled_back"
        : "conflicted";
    journal.tryAppend({ t: "end", status });
    return { status, promoted: [], rolledBack: undone.rolledBack, conflicts: [cause, ...undone.failed] };
  }

  /**
   * Finishes a promote cut short (the process died in the middle of it): past its last write it completes,
   * otherwise it is undone. `null` when there is nothing to finish.
   */
  recover(): PromoteResult | null {
    return this.locked(() => {
      const journal = this.journal();
      const records = journal.read();
      const begin = records.find((r) => r.t === "begin");
      if (begin?.t !== "begin") return null;
      const end = records.findLast((r) => r.t === "end");
      if (end?.t === "end" && end.status !== "rolled_back_partial") return null;
      const started: Started[] = [];
      for (const [index, c] of begin.changes.entries()) {
        const dirs = records.find((r) => r.t === "dirs" && r.i === index);
        const intent = records.find((r) => r.t === "intent" && r.i === index);
        if (!dirs && !intent) continue;
        started.push({
          index,
          path: c.path,
          base: loadBase(c.base),
          tmp: intent?.t === "intent" ? intent.tmp : null,
          wrote: c.wrote,
          dirs: dirs?.t === "dirs" ? dirs.dirs : [],
        });
      }
      const paths = begin.changes.map((c) => c.path);
      // A commit that a rollback followed (its record failed after it reached the disk) is not one.
      const commit = records.findIndex((r) => r.t === "commit");
      const rolledBack = records
        .slice(commit + 1)
        .some((r) => r.t === "undo" || (r.t === "end" && r.status !== "promoted"));
      if (commit >= 0 && !rolledBack) {
        this.finish(started, begin.txn);
        journal.tryAppend({ t: "end", status: "promoted" });
        return { status: "promoted", promoted: paths, rolledBack: [], conflicts: [] };
      }
      const undone = new Set(records.flatMap((r) => (r.t === "undo" ? [r.i] : [])));
      const undo = this.rollback(
        started.filter((s) => !undone.has(s.index)),
        begin.txn,
        journal,
      );
      const status = undo.failed.length ? "rolled_back_partial" : "rolled_back";
      journal.tryAppend({ t: "end", status });
      const cause: PromoteConflict = {
        path: "",
        phase: "commit",
        reason: "interrupted",
        message: "The runner stopped in the middle of a promote",
      };
      return { status, promoted: [], rolledBack: undo.rolledBack, conflicts: [cause, ...undo.failed] };
    });
  }

  /**
   * The answer of the last promote when it completed and was begun under `key`: what a retry of that same
   * request gets back (a completed promote leaves nothing for `recover`). `null` otherwise, so another request's
   * promote is never taken for this one.
   */
  committed(key: string): PromoteResult | null {
    return this.locked(() => {
      const records = this.journal().read();
      const begin = records.find((r) => r.t === "begin");
      const end = records.findLast((r) => r.t === "end");
      if (begin?.t !== "begin" || begin.key !== key || end?.t !== "end" || end.status !== "promoted")
        return null;
      return {
        status: "promoted",
        promoted: begin.changes.map((c) => c.path),
        rolledBack: [],
        conflicts: [],
      };
    });
  }

  /** Deletes the staging folder. Refused while a promote is unfinished. */
  discard(): void {
    const gone = `${this.dir}.discarded-${randomBytes(8).toString("hex")}`;
    this.locked(() => {
      if (this.unfinished())
        throw new RunnerError("not_allowed", "A promote was interrupted: recover it first");
      renameSync(this.dir, gone);
    });
    forceRemoveTree(gone);
  }

  /**
   * Runs `fn` holding the staging's lock: a file with the holder's pid, linked into place whole. One held by a
   * live process, this one included, refuses the call. A lock whose process is gone is removed only by the holder
   * of `lock.reap` (taken the same way), and only while it is still that same file: a live lock is never touched.
   */
  private locked<T>(fn: () => T): T {
    const lock = join(this.dir, "lock");
    const reap = join(this.dir, "lock.reap");
    const nonce = randomBytes(8).toString("hex");
    const mine = join(this.dir, `lock.${process.pid}.${nonce}.tmp`);
    const id = writeDurable(mine, Buffer.from(`${process.pid}:${nonce}`), 0o600);
    const busy = () =>
      new RunnerError("not_allowed", "The staging is busy with another promote, recover or discard");
    const drop = (path: string, gone: FileId) => {
      try {
        if (isId(lst(path), gone)) unlinkSync(path);
      } catch (err) {
        if (errnoOf(err) !== "ENOENT") throw err;
      }
    };
    try {
      for (let attempt = 0; !linkNoClobber(mine, lock); attempt++) {
        if (attempt > 2) throw busy();
        const dead = holderOf(lock);
        if (dead?.alive) throw busy();
        if (!dead) continue;
        if (!linkNoClobber(mine, reap)) {
          const reaper = holderOf(reap);
          if (reaper?.alive) throw busy();
          if (reaper) drop(reap, reaper.id);
          continue;
        }
        try {
          const now = holderOf(lock);
          if (now?.alive) throw busy();
          if (now?.id.dev === dead.id.dev && now.id.ino === dead.id.ino) drop(lock, dead.id);
        } finally {
          drop(reap, id);
        }
      }
    } finally {
      unlinkSync(mine);
    }
    try {
      this.reload();
      return fn();
    } finally {
      if (isId(lst(lock), id)) unlinkSync(lock);
    }
  }

  private journal(): Journal {
    return new Journal(this.dir);
  }

  private unfinished(): boolean {
    const records = this.journal().read();
    const end = records.findLast((r) => r.t === "end");
    return (
      records.some((r) => r.t === "begin") &&
      (!end || (end.t === "end" && end.status === "rolled_back_partial"))
    );
  }

  private capture(path: string): void {
    if (this.tracked.has(path)) return;
    if (this.tracked.size >= STAGING_MAX_FILES) throw new RunnerError("too_large", "Too many files staged");
    const st = lstatSync(join(this.target, path), { throwIfNoEntry: false });
    if (!st) {
      this.tracked.set(path, { kind: "absent" });
    } else {
      const { bytes, revision } = readRegular(this.target, path);
      const backup = randomBytes(8).toString("hex");
      writeDurable(join(this.dir, "base", backup), bytes, 0o600);
      fsyncDir(join(this.dir, "base"));
      const dest = join(this.filesRoot, path);
      ensureParentDirsSafe(this.filesRoot, dest, path);
      atomicWriteFileSafe({
        root: this.filesRoot,
        targetPath: dest,
        displayPath: path,
        bytes,
        mode: revision.mode,
      });
      this.tracked.set(path, { kind: "file", revision, backup });
    }
    this.saveMeta();
  }

  private saveMeta(): void {
    const meta: Meta = {
      version: 1,
      target: this.target,
      tracked: Object.fromEntries([...this.tracked].map(([p, b]) => [p, storeBase(b)])),
    };
    const tmp = join(this.dir, "meta.json.tmp");
    if (lst(tmp)) unlinkSync(tmp);
    writeDurable(tmp, Buffer.from(JSON.stringify(meta)), 0o600);
    renameSync(tmp, join(this.dir, "meta.json"));
    fsyncDir(this.dir);
  }

  private backup(base: { backup: string }): Buffer {
    return readFileSync(join(this.dir, "base", base.backup));
  }

  /** The staged tree against the bases: changed files, plus staged entries that are not plain files. */
  private changes(): { changes: Change[]; invalid: PromoteConflict[] } {
    const invalid: PromoteConflict[] = [];
    const staged = new Map<string, { bytes: Buffer; mode: number }>();
    let total = 0;
    const walk = (abs: string, rel: string) => {
      for (const name of readdirSync(abs).sort()) {
        const path = rel ? join(rel, name) : name;
        const st = lstatSync(join(abs, name));
        if (st.isDirectory()) walk(join(abs, name), path);
        else if (!st.isFile() || st.nlink > 1) {
          invalid.push({
            path,
            phase: "preflight",
            reason: "invalid_staged_file",
            message: `${path} in the staging is not a plain file`,
          });
        } else {
          const { bytes, revision } = readRegular(this.filesRoot, path);
          total += bytes.byteLength;
          if (staged.size >= STAGING_MAX_FILES || total > STAGING_MAX_BYTES)
            throw new RunnerError("too_large", "The staging is too large to promote");
          staged.set(path, { bytes, mode: revision.mode });
        }
      }
    };
    walk(this.filesRoot, "");
    const changes: Change[] = [];
    const paths = new Set([...this.tracked.keys(), ...staged.keys()]);
    for (const path of [...paths].sort()) {
      const base = this.tracked.get(path) ?? { kind: "absent" };
      const now = staged.get(path) ?? null;
      if (base.kind === "absent" && !now) continue;
      if (
        base.kind === "file" &&
        now &&
        now.mode === base.revision.mode &&
        sha256Hex(now.bytes) === base.revision.sha256
      )
        continue;
      changes.push({ path, base, staged: now && { bytes: now.bytes, mode: now.mode & 0o777 } });
    }
    return { changes, invalid };
  }

  private differsFromBase(c: Change): Pick<PromoteConflict, "reason" | "message"> | null {
    try {
      if (c.base.kind === "absent") {
        missingDirs(this.target, c.path);
        return lst(join(this.target, c.path))
          ? { reason: "appeared", message: `${c.path} appeared in the work folder after it was staged` }
          : null;
      }
      const { revision } = readRegular(this.target, c.path);
      return revisionsEqual(revision, c.base.revision)
        ? null
        : { reason: "modified", message: `${c.path} changed in the work folder after it was staged` };
    } catch (err) {
      if (err instanceof Conflict) return { reason: err.reason, message: err.message };
      if (err instanceof RunnerError && err.code === "not_found")
        return {
          reason: "missing",
          message: `${c.path} was removed from the work folder after it was staged`,
        };
      return { reason: "invalid_file", message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** One change of a promote and its progress report; what stopped it, if anything. */
  private step(
    index: number,
    change: Change,
    txn: string,
    journal: Journal,
    started: Started[],
    opts: { signal?: AbortSignal; progress?: (step: PromoteStep) => void; of: number },
  ): PromoteConflict | null {
    const stopped = (reason: PromoteConflict["reason"], err: unknown): PromoteConflict => ({
      path: change.path,
      phase: "commit",
      reason,
      message: err instanceof Error ? err.message : String(err),
    });
    if (opts.signal?.aborted) return stopped("interrupted", "The promote was stopped");
    try {
      this.apply(index, change, txn, journal, started);
      journal.append({ t: "done", i: index });
    } catch (err) {
      return stopped(err instanceof Conflict ? err.reason : "io_error", err);
    }
    try {
      opts.progress?.({ index, path: change.path, of: opts.of });
    } catch (err) {
      return stopped("interrupted", err);
    }
    return null;
  }

  /** Commits one change; `started` gets it before anything of it is written. */
  private apply(index: number, c: Change, txn: string, journal: Journal, started: Started[]): void {
    const dirs = c.staged && c.base.kind === "absent" ? missingDirs(this.target, c.path) : [];
    const entry: Started = { index, path: c.path, base: c.base, tmp: null, wrote: wroteOf(c), dirs };
    started.push(entry);
    if (dirs.length) {
      journal.append({ t: "dirs", i: index, dirs });
      ensureParentDirsSafe(this.target, join(this.target, c.path), c.path);
      for (const d of dirs) fsyncDir(dirname(d));
    }
    const names = scratchNames(txn, index);
    try {
      this.place(c, entry, names, journal);
    } catch (err) {
      if (err instanceof Conflict && err.untouched) {
        started.pop();
        for (const d of [...entry.dirs].reverse()) rmdirIfEmptySafe(this.target, d);
      }
      throw err;
    }
  }

  private place(c: Change, entry: Started, names: ReturnType<typeof scratchNames>, journal: Journal): void {
    inParent(this.target, c.path, (anchor) => {
      const leaf = join(anchor, basename(c.path));
      const tmp = join(anchor, names.tmp);
      if (c.staged) entry.tmp = writeDurable(tmp, c.staged.bytes, c.staged.mode);
      try {
        journal.append({ t: "intent", i: entry.index, tmp: entry.tmp });
        if (c.base.kind === "file") moveAside(leaf, join(anchor, names.aside), c.base.revision, c.path);
        if (c.staged && !linkNoClobber(tmp, leaf))
          throw new Conflict(
            "appeared",
            `${c.path} appeared in the work folder during the promote`,
            c.base.kind === "absent",
          );
      } finally {
        unlinkIf(tmp, entry.tmp);
      }
    });
  }

  /** After the last write: the old files moved aside go. */
  private finish(started: Started[], txn: string): void {
    for (const s of started) {
      if (s.base.kind !== "file") continue;
      const base = idOf(s.base.revision);
      inParent(this.target, s.path, (anchor) =>
        unlinkIf(join(anchor, scratchNames(txn, s.index).aside), base),
      );
    }
  }

  /** Undoes `started`, newest first. Each step checks what is there first, so it can run again after a crash. */
  private rollback(
    started: Started[],
    txn: string,
    journal: Journal,
  ): { rolledBack: string[]; failed: PromoteConflict[] } {
    const rolledBack: string[] = [];
    const failed: PromoteConflict[] = [];
    for (const s of [...started].reverse()) {
      try {
        if (this.undo(s, txn)) rolledBack.push(s.path);
        journal.tryAppend({ t: "undo", i: s.index });
      } catch (err) {
        failed.push({
          path: s.path,
          phase: "rollback",
          reason: err instanceof Conflict ? err.reason : "io_error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { rolledBack, failed };
  }

  /** `true` when something was put back, `false` when nothing of the change was there. */
  private undo(s: Started, txn: string): boolean {
    const names = scratchNames(txn, s.index);
    const base = s.base.kind === "file" ? idOf(s.base.revision) : null;
    let did = false;
    let parentGone: boolean;
    try {
      parentGone = !lst(dirname(join(this.target, s.path)))?.isDirectory();
    } catch (err) {
      if (errnoOf(err) !== "ENOTDIR") throw err;
      parentGone = true;
    }
    if (!parentGone)
      inParent(this.target, s.path, (anchor) => {
        const leaf = join(anchor, basename(s.path));
        const aside = join(anchor, names.aside);
        const back = join(anchor, names.back);
        if (s.tmp) unlinkIf(join(anchor, names.tmp), s.tmp);
        else if (lst(join(anchor, names.tmp))?.isFile()) unlinkSync(join(anchor, names.tmp));
        const stray = lst(back);
        if (stray && isId(stray, s.tmp) && holds(back, s.wrote)) unlinkSync(back);
        else if (stray && !lst(leaf) && linkNoClobber(back, leaf)) unlinkSync(back);

        const live = lst(leaf);
        if (live && isId(live, s.tmp)) {
          renameSync(leaf, back);
          if (!isId(lst(back), s.tmp) || !holds(back, s.wrote)) {
            if (linkNoClobber(back, leaf)) unlinkSync(back);
            throw new Conflict("modified", `${s.path} changed during the rollback; left as it is`);
          }
          unlinkSync(back);
          did = true;
        } else if (live && !isId(live, base)) {
          throw new Conflict(
            "modified",
            `${s.path} was changed by someone else during the promote; left as it is`,
          );
        }
        if (!base) return;
        if (isId(lst(leaf), base)) {
          unlinkIf(aside, base);
          return;
        }
        if (lst(leaf))
          throw new Conflict("appeared", `${s.path} appeared during the rollback; left as it is`);
        const kept = lst(aside);
        if (!kept)
          throw new Conflict("missing", `${s.path} and its original are both gone; nothing to put back`);
        if (!isId(kept, base)) {
          restoreAside(aside, leaf);
          throw new Conflict(
            "modified",
            `${s.path} was changed by someone else during the promote; left as it is`,
          );
        }
        if (!linkNoClobber(aside, leaf))
          throw new Conflict("appeared", `${s.path} appeared during the rollback; left as it is`);
        unlinkSync(aside);
        did = true;
      });
    else if (base) throw new Conflict("missing", `The folder of ${s.path} is gone; nothing to put back`);
    for (const d of [...s.dirs].reverse()) rmdirIfEmptySafe(this.target, d);
    return did;
  }
}

const wroteOf = (c: Change): Wrote | null =>
  c.staged && { sha256: sha256Hex(c.staged.bytes), mode: c.staged.mode };

/** The file at `path` still has the content and mode the promote wrote. */
function holds(path: string, wrote: Wrote | null): boolean {
  try {
    const now = revisionAt(path);
    return !!now && !!wrote && now.sha256 === wrote.sha256 && now.mode === wrote.mode;
  } catch {
    return false;
  }
}

/** Names of a change's scratch entries next to its file in the work folder. */
const scratchNames = (txn: string, index: number) => ({
  tmp: `.vanr-staging-${txn}-${index}.new`,
  aside: `.vanr-staging-${txn}-${index}.old`,
  back: `.vanr-staging-${txn}-${index}.back`,
});

/** Moves the file at `leaf` aside, keeping it there only when it is exactly `base`. */
function moveAside(leaf: string, aside: string, base: FileRevision, rel: string): void {
  const st = lst(leaf);
  if (!st) throw new Conflict("missing", `${rel} was removed from the work folder during the promote`, true);
  if (!st.isFile() || !isId(st, idOf(base)))
    throw new Conflict("modified", `${rel} changed in the work folder during the promote`, true);
  try {
    renameSync(leaf, aside);
  } catch (err) {
    if (errnoOf(err) === "ENOENT")
      throw new Conflict("missing", `${rel} was removed from the work folder during the promote`, true);
    throw err;
  }
  let moved: FileRevision | null = null;
  try {
    moved = revisionAt(aside);
  } catch {
    moved = null;
  }
  if (moved && revisionsEqual(moved, base)) return;
  const back = restoreAside(aside, leaf);
  throw new Conflict("modified", `${rel} changed in the work folder during the promote`, back);
}

/** Puts what was moved aside back at `leaf`, never over something that appeared there: a file by `link(2)`,
 * anything else by `rename(2)` while `leaf` is empty. */
function restoreAside(aside: string, leaf: string): boolean {
  const kind = lst(aside);
  if (kind?.isFile()) {
    if (!linkNoClobber(aside, leaf)) return false;
    unlinkSync(aside);
    return true;
  }
  if (!kind || lst(leaf)) return false;
  renameSync(aside, leaf);
  return true;
}

/** Who wrote the lock file at `path`, read through one descriptor; `null` when nothing is there. */
function holderOf(path: string): { id: FileId; alive: boolean } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (errnoOf(err) === "ENOENT") return null;
    throw err;
  }
  try {
    const pid = Number(readFileSync(fd, "utf8").split(":")[0]);
    return { id: idOf(fstatSync(fd, { bigint: true })), alive: pid > 0 && alive(pid) };
  } finally {
    closeSync(fd);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoOf(err) === "EPERM";
  }
};

function readRegular(root: string, rel: string): { bytes: Buffer; revision: FileRevision } {
  const opened = openRegularFileSafe(root, join(root, rel), rel);
  try {
    if (opened.stat.size > BigInt(STAGING_MAX_BYTES))
      throw new RunnerError("too_large", `${rel} is too large`);
    const { bytes, truncated } = readBoundedFromFd(opened.fd, Number(opened.stat.size));
    if (truncated || BigInt(bytes.byteLength) !== opened.stat.size)
      throw new Conflict("modified", `${rel} changed while it was read`);
    return {
      bytes,
      revision: {
        dev: opened.stat.dev,
        ino: opened.stat.ino,
        size: opened.stat.size,
        sha256: sha256Hex(bytes),
        mode: fileModeBits(opened.stat.mode),
      },
    };
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * Append-only, fsynced journal of one promote. A record cut by a crash can only be the last line: it is
 * ignored when read and cut off before the next record is written.
 */
class Journal {
  private readonly path: string;

  constructor(private readonly dir: string) {
    this.path = join(dir, "journal.jsonl");
  }

  reset(): void {
    const fd = openSync(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fsyncDir(this.dir);
  }

  append(record: JournalRecord): void {
    const fd = openSync(this.path, constants.O_RDWR | constants.O_CREAT, 0o600);
    try {
      const text = readFileSync(fd);
      const keep = text.lastIndexOf(10) + 1;
      if (keep !== text.byteLength) ftruncateSync(fd, keep);
      try {
        writeAll(fd, Buffer.from(`${JSON.stringify(record)}\n`), keep);
        fsyncSync(fd);
      } catch (err) {
        // A record the caller is told failed must not be read back later (a `commit` after its rollback).
        try {
          ftruncateSync(fd, keep);
          fsyncSync(fd);
        } catch {}
        throw err;
      }
    } finally {
      closeSync(fd);
    }
  }

  /** For records whose loss only makes a later `recover()` redo work that is safe to redo. */
  tryAppend(record: JournalRecord): void {
    try {
      this.append(record);
    } catch {
      // The next recover() replays from what is there.
    }
  }

  read(): JournalRecord[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if (errnoOf(err) === "ENOENT") return [];
      throw err;
    }
    const lines = text.split("\n");
    lines.pop();
    return lines.flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as JournalRecord] : [];
      } catch {
        return [];
      }
    });
  }
}

function fileDiff(path: string, before: Buffer | null, after: Buffer | null): string {
  const from = before ? `a/${path}` : "/dev/null";
  const to = after ? `b/${path}` : "/dev/null";
  const head = `--- ${from}\n+++ ${to}\n`;
  if (before?.includes(0) || after?.includes(0)) return `${head}Binary files ${from} and ${to} differ\n`;
  return head + hunks(splitLines(before), splitLines(after));
}

const splitLines = (b: Buffer | null): string[] => {
  if (!b || b.byteLength === 0) return [];
  const lines = b.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

type Op = { t: " " | "-" | "+"; line: string };

function lineOps(a: string[], b: string[]): Op[] {
  if ((a.length + 1) * (b.length + 1) > DIFF_MAX_CELLS)
    return [...a.map((line) => ({ t: "-" as const, line })), ...b.map((line) => ({ t: "+" as const, line }))];
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * w + j] =
        a[i] === b[j]
          ? (lcs[(i + 1) * w + j + 1] as number) + 1
          : Math.max(lcs[(i + 1) * w + j] as number, lcs[i * w + j + 1] as number);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ t: " ", line: a[i] as string });
      i++;
      j++;
    } else if (
      i < a.length &&
      (j === b.length || (lcs[(i + 1) * w + j] as number) >= (lcs[i * w + j + 1] as number))
    ) {
      ops.push({ t: "-", line: a[i] as string });
      i++;
    } else {
      ops.push({ t: "+", line: b[j] as string });
      j++;
    }
  }
  return ops;
}

function hunks(a: string[], b: string[], context = 3): string {
  const ops = lineOps(a, b);
  const changed = ops.flatMap((op, k) => (op.t === " " ? [] : [k]));
  let out = "";
  let k = 0;
  while (k < changed.length) {
    const start = Math.max(0, (changed[k] as number) - context);
    let end = (changed[k] as number) + context;
    while (k + 1 < changed.length && (changed[k + 1] as number) - context <= end + 1) {
      k++;
      end = (changed[k] as number) + context;
    }
    end = Math.min(end, ops.length - 1);
    k++;
    const slice = ops.slice(start, end + 1);
    const before = ops.slice(0, start);
    const aStart = before.filter((o) => o.t !== "+").length;
    const bStart = before.filter((o) => o.t !== "-").length;
    const aLen = slice.filter((o) => o.t !== "+").length;
    const bLen = slice.filter((o) => o.t !== "-").length;
    out += `@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@\n`;
    out += slice.map((o) => `${o.t}${o.line}\n`).join("");
  }
  return out;
}
