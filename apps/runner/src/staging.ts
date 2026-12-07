// Staging: changes to a work folder go to a folder of their own first and reach the work folder only on
// `promote`. What staging promises is per file, not all-or-nothing across files: each file is committed by an
// atomic rename in its own folder (POSIX `rename(2)`, any local filesystem) after its revision (device, inode,
// size, mode, SHA-256) is checked against the one staged from. Before the first write a journal on disk lists
// every change, and each write is recorded with the revision it left. A conflict or an interruption between
// two writes undoes the ones already made, newest first, each only while the file is still what the runner
// wrote; a file someone changed in between is left as they made it and named in the result. A promote cut
// short by the process dying is undone by `recover()` from the journal.
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { inside, RunnerError, real, realExisting } from "./access";
import {
  atomicWriteFileSafe,
  ConcurrentFileConflictError,
  ensureParentDirsSafe,
  type FileRevision,
  fileModeBits,
  forceRemoveTree,
  openRegularFileSafe,
  readBoundedFromFd,
  revisionsEqual,
  rmdirIfEmptySafe,
  sha256Hex,
  unlinkVerifiedFileSafe,
} from "./code-mode/fs-safe";
import { maskSecrets } from "./secrets";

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

export interface PromoteConflict {
  path: string;
  phase: "preflight" | "commit" | "rollback";
  reason:
    | "modified"
    | "appeared"
    | "missing"
    | "invalid_file"
    | "invalid_staged_file"
    | "interrupted"
    | "io_error";
  message: string;
}

/**
 * - `promoted`: every change is in the work folder.
 * - `conflicted`: a file changed under the staging; the work folder holds none of the changes.
 * - `rolled_back`: interrupted; every write made was undone.
 * - `rolled_back_partial`: some writes could not be undone; `conflicts` with phase `rollback` are those files.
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

interface Applied {
  index: number;
  change: Change;
  post: FileRevision | null;
  createdDirs: string[];
}

type JournalRecord =
  | {
      t: "begin";
      changes: { path: string; base: StoredBase; stagedSha256: string | null; stagedMode: number | null }[];
    }
  | { t: "intent"; i: number }
  | { t: "done"; i: number; post: StoredRevision | null; createdDirs: string[] }
  | { t: "undo"; i: number }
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

/** A relative path inside the work folder, normalized; anything else is refused. */
function cleanRel(rel: string): string {
  const n = normalize(rel);
  if (!rel || rel.includes("\0") || isAbsolute(n) || n === "." || n === ".." || n.startsWith(`..${sep}`))
    throw new RunnerError("bad_request", `Not a path inside the work folder: ${rel}`);
  return n.endsWith(sep) ? n.slice(0, -1) : n;
}

const errnoOf = (err: unknown) => (err as { code?: string } | null)?.code;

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
    const ws = new StagingWorkspace(dir, target, new Map());
    ws.saveMeta();
    return ws;
  }

  /** Opens a staging folder again (after a restart). */
  static open(dir: string): StagingWorkspace {
    let meta: Meta;
    try {
      meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta;
    } catch {
      throw new RunnerError("not_found", "No staging there");
    }
    const tracked = new Map(Object.entries(meta.tracked).map(([p, b]) => [p, loadBase(b)]));
    return new StagingWorkspace(dir, meta.target, tracked);
  }

  /** The staged tree: an agent may edit the files here directly. */
  get filesRoot(): string {
    return join(this.dir, "files");
  }

  /** Copies the live file into the staging (or notes that it does not exist) and returns its staged path. */
  stage(rel: string): string {
    const path = cleanRel(rel);
    this.capture(path);
    return join(this.filesRoot, path);
  }

  write(rel: string, content: string | Uint8Array, opts: { mode?: number } = {}): void {
    const path = cleanRel(rel);
    this.capture(path);
    const dest = join(this.filesRoot, path);
    ensureParentDirsSafe(this.filesRoot, dest, path);
    const base = this.tracked.get(path) as Base;
    const mode = opts.mode ?? (base.kind === "file" ? base.revision.mode : 0o644);
    atomicWriteFileSafe({
      root: this.filesRoot,
      targetPath: dest,
      displayPath: path,
      bytes: Buffer.from(content),
      mode,
    });
  }

  remove(rel: string): void {
    const path = cleanRel(rel);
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
  }

  /** The staged content of a file (`null` when the staging deletes it or never had it). */
  read(rel: string): Buffer | null {
    const path = cleanRel(rel);
    if (!lstatSync(join(this.filesRoot, path), { throwIfNoEntry: false })) return null;
    return readRegular(this.filesRoot, path).bytes;
  }

  /** What `promote` would change, by path. */
  manifest(masks: [string, string][] = []): ManifestEntry[] {
    const { changes } = this.changes();
    return changes.map((c) => ({
      path: maskSecrets(c.path, masks),
      change: c.staged === null ? "deleted" : c.base.kind === "absent" ? "added" : "modified",
      baseSha256: c.base.kind === "file" ? c.base.revision.sha256 : null,
      stagedSha256: c.staged ? sha256Hex(c.staged.bytes) : null,
      size: c.staged?.bytes.byteLength ?? 0,
    }));
  }

  /** Unified diff of every change, with the secrets masked. */
  diff(masks: [string, string][] = []): string {
    const { changes } = this.changes();
    const parts = changes.map((c) => {
      const before = c.base.kind === "file" ? this.backup(c.base) : null;
      return fileDiff(c.path, before, c.staged?.bytes ?? null);
    });
    return maskSecrets(parts.join(""), masks);
  }

  promote(opts: { signal?: AbortSignal; progress?: (step: PromoteStep) => void } = {}): PromoteResult {
    if (this.unfinished())
      throw new RunnerError("not_allowed", "A promote was interrupted: recover it first");
    const { changes, invalid } = this.changes();
    if (invalid.length) return { status: "conflicted", promoted: [], rolledBack: [], conflicts: invalid };
    const conflicts = changes.flatMap((c) => {
      const why = this.differsFromBase(c);
      return why ? [{ path: c.path, phase: "preflight" as const, ...why }] : [];
    });
    if (conflicts.length) return { status: "conflicted", promoted: [], rolledBack: [], conflicts };

    const journal = new Journal(join(this.dir, "journal.jsonl"));
    journal.reset();
    journal.append({
      t: "begin",
      changes: changes.map((c) => ({
        path: c.path,
        base: storeBase(c.base),
        stagedSha256: c.staged ? sha256Hex(c.staged.bytes) : null,
        stagedMode: c.staged?.mode ?? null,
      })),
    });
    const applied: Applied[] = [];
    for (const [index, change] of changes.entries()) {
      let cause: PromoteConflict | null = null;
      if (opts.signal?.aborted)
        cause = {
          path: change.path,
          phase: "commit",
          reason: "interrupted",
          message: "The promote was stopped",
        };
      else {
        journal.append({ t: "intent", i: index });
        try {
          const done = this.apply(change);
          journal.append({
            t: "done",
            i: index,
            post: done.post && store(done.post),
            createdDirs: done.createdDirs,
          });
          applied.push({ index, change, ...done });
        } catch (err) {
          cause = {
            path: change.path,
            phase: "commit",
            reason: err instanceof ConcurrentFileConflictError ? "modified" : "io_error",
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      if (cause) {
        const undone = this.rollback(applied, journal);
        const status: PromoteResult["status"] = undone.failed.length
          ? "rolled_back_partial"
          : cause.reason === "modified"
            ? "conflicted"
            : "rolled_back";
        journal.append({ t: "end", status });
        return { status, promoted: [], rolledBack: undone.rolledBack, conflicts: [cause, ...undone.failed] };
      }
      opts.progress?.({ index, path: change.path, of: changes.length });
    }
    journal.append({ t: "end", status: "promoted" });
    return { status: "promoted", promoted: changes.map((c) => c.path), rolledBack: [], conflicts: [] };
  }

  /**
   * Undoes a promote cut short (the process died between two writes). `null` when there is nothing to undo.
   * A write whose record did not reach the journal is recognized by its content.
   */
  recover(): PromoteResult | null {
    const journal = new Journal(join(this.dir, "journal.jsonl"));
    const records = journal.read();
    const begin = records.find((r) => r.t === "begin");
    if (begin?.t !== "begin") return null;
    const end = records.findLast((r) => r.t === "end");
    if (end?.t === "end" && end.status !== "rolled_back_partial") return null;
    const undone = new Set(records.flatMap((r) => (r.t === "undo" ? [r.i] : [])));
    const applied: Applied[] = [];
    for (const [index, c] of begin.changes.entries()) {
      if (undone.has(index)) continue;
      const change: Change = { path: c.path, base: loadBase(c.base), staged: null };
      const done = records.find((r) => r.t === "done" && r.i === index);
      if (done?.t === "done") {
        applied.push({ index, change, post: done.post && load(done.post), createdDirs: done.createdDirs });
        continue;
      }
      if (!records.some((r) => r.t === "intent" && r.i === index)) continue;
      const landed = this.landed(c);
      if (landed) applied.push({ index, change, post: landed.post, createdDirs: [] });
    }
    const undo = this.rollback(applied, journal);
    const status = undo.failed.length ? "rolled_back_partial" : "rolled_back";
    journal.append({ t: "end", status });
    const cause: PromoteConflict = {
      path: "",
      phase: "commit",
      reason: "interrupted",
      message: "The runner stopped in the middle of a promote",
    };
    return { status, promoted: [], rolledBack: undo.rolledBack, conflicts: [cause, ...undo.failed] };
  }

  /** Deletes the staging folder. Refused while a promote is unfinished. */
  discard(): void {
    if (this.unfinished())
      throw new RunnerError("not_allowed", "A promote was interrupted: recover it first");
    forceRemoveTree(this.dir);
  }

  private unfinished(): boolean {
    const records = new Journal(join(this.dir, "journal.jsonl")).read();
    const end = records.findLast((r) => r.t === "end");
    return (
      records.some((r) => r.t === "begin") &&
      (!end || (end.t === "end" && end.status === "rolled_back_partial"))
    );
  }

  private capture(path: string): void {
    if (this.tracked.has(path)) return;
    if (this.tracked.size >= STAGING_MAX_FILES) throw new RunnerError("too_large", "Too many files staged");
    const live = join(this.target, path);
    const st = lstatSync(live, { throwIfNoEntry: false });
    if (!st) {
      this.tracked.set(path, { kind: "absent" });
    } else {
      const { bytes, revision } = readRegular(this.target, path);
      const backup = `${this.tracked.size}`;
      writeFileSync(join(this.dir, "base", backup), bytes, { mode: 0o600, flag: "wx" });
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
    writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 });
    renameSync(tmp, join(this.dir, "meta.json"));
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
    const live = join(this.target, c.path);
    if (c.base.kind === "absent") {
      return lstatSync(live, { throwIfNoEntry: false })
        ? { reason: "appeared", message: `${c.path} appeared in the work folder after it was staged` }
        : null;
    }
    try {
      const { revision } = readRegular(this.target, c.path);
      return revisionsEqual(revision, c.base.revision)
        ? null
        : { reason: "modified", message: `${c.path} changed in the work folder after it was staged` };
    } catch (err) {
      if (err instanceof RunnerError && err.code === "not_found")
        return {
          reason: "missing",
          message: `${c.path} was removed from the work folder after it was staged`,
        };
      return { reason: "invalid_file", message: err instanceof Error ? err.message : String(err) };
    }
  }

  private apply(c: Change): { post: FileRevision | null; createdDirs: string[] } {
    const live = join(this.target, c.path);
    if (c.staged === null) {
      if (c.base.kind !== "file") throw new Error("nothing to delete");
      unlinkVerifiedFileSafe({
        root: this.target,
        targetPath: live,
        displayPath: c.path,
        expectedRevision: c.base.revision,
      });
      return { post: null, createdDirs: [] };
    }
    const createdDirs = c.base.kind === "absent" ? ensureParentDirsSafe(this.target, live, c.path) : [];
    try {
      const post = atomicWriteFileSafe({
        root: this.target,
        targetPath: live,
        displayPath: c.path,
        bytes: c.staged.bytes,
        mode: c.staged.mode,
        ...(c.base.kind === "file" ? { expectedRevision: c.base.revision } : { expectAbsent: true }),
      });
      return { post, createdDirs };
    } catch (err) {
      for (const d of [...createdDirs].reverse()) rmdirIfEmptySafe(this.target, d);
      throw err;
    }
  }

  /** Undoes `applied`, newest first; each only while the file is what the promote left. */
  private rollback(
    applied: Applied[],
    journal: Journal,
  ): { rolledBack: string[]; failed: PromoteConflict[] } {
    const rolledBack: string[] = [];
    const failed: PromoteConflict[] = [];
    for (const a of [...applied].reverse()) {
      const { change, post } = a;
      const live = join(this.target, change.path);
      try {
        if (change.base.kind === "absent") {
          if (!post) throw new Error("nothing was written");
          unlinkVerifiedFileSafe({
            root: this.target,
            targetPath: live,
            displayPath: change.path,
            expectedRevision: post,
          });
          for (const d of [...a.createdDirs].reverse()) rmdirIfEmptySafe(this.target, d);
        } else {
          const restored = atomicWriteFileSafe({
            root: this.target,
            targetPath: live,
            displayPath: change.path,
            bytes: this.backup(change.base),
            mode: change.base.revision.mode,
            ...(post ? { expectedRevision: post } : { expectAbsent: true }),
          });
          this.tracked.set(change.path, { ...change.base, revision: restored });
        }
        journal.append({ t: "undo", i: a.index });
        rolledBack.push(change.path);
      } catch (err) {
        failed.push({
          path: change.path,
          phase: "rollback",
          reason: err instanceof ConcurrentFileConflictError ? "modified" : "io_error",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.saveMeta();
    return { rolledBack, failed };
  }

  /** After a crash between a write and its record: what the live file shows of that write, if it landed. */
  private landed(c: {
    path: string;
    base: StoredBase;
    stagedSha256: string | null;
    stagedMode: number | null;
  }): { post: FileRevision | null } | null {
    const live = join(this.target, c.path);
    if (c.stagedSha256 === null) return lstatSync(live, { throwIfNoEntry: false }) ? null : { post: null };
    try {
      const { revision } = readRegular(this.target, c.path);
      return revision.sha256 === c.stagedSha256 && revision.mode === c.stagedMode ? { post: revision } : null;
    } catch {
      return null;
    }
  }
}

function readRegular(root: string, rel: string): { bytes: Buffer; revision: FileRevision } {
  const opened = openRegularFileSafe(root, join(root, rel), rel);
  try {
    if (opened.stat.size > BigInt(STAGING_MAX_BYTES))
      throw new RunnerError("too_large", `${rel} is too large`);
    const { bytes, truncated } = readBoundedFromFd(opened.fd, Number(opened.stat.size));
    if (truncated || BigInt(bytes.byteLength) !== opened.stat.size)
      throw new ConcurrentFileConflictError(`${rel} changed while it was read`);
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

/** Append-only, fsynced journal of one promote. */
class Journal {
  constructor(private readonly path: string) {}

  reset(): void {
    writeFileSync(this.path, "", { mode: 0o600 });
  }

  append(record: JournalRecord): void {
    const fd = openSync(this.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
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
    // A line cut by a crash in the middle of its write is the last one, and it never happened.
    return text.split("\n").flatMap((line) => {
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
