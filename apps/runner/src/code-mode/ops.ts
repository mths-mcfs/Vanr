// Local workspace operations for Runner Local Code Mode (`read`, `grep`, `glob`, `edit`, `write`, `bash`, `undo`).
// Every operation binds authorization to opened file/directory descriptors, routes through Vanr's real
// runner access checks, `judgePath` / `judgeCommand` approval policies, `protectedPath` escalation guards,
// mandatory live OS sandbox (`bubblewrap`/`seatbelt`), atomic `FileJournal` snapshots, linear-time
// interruptible `glob`/`grep` matchers, and `StreamMasker`.

import { closeSync, lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ApprovalPolicy,
  judgeCommand,
  judgePath,
  type PathFlavor,
  type Verdict,
} from "@vanr/engine/command-policy";
import type { ApprovalPolicyFrame, NetworkPolicyFrame } from "@vanr/engine/runner-protocol";
import { cutText } from "@vanr/engine/text";
import { z } from "zod";
import { inside, protectedPath, RunnerError, real, realExisting } from "../access";
import { execOp, type OpContext } from "../ops";
import { isolated } from "../sandbox";
import {
  type MaskedSpanSegment,
  maskBytesPrefix,
  maskSecrets,
  maskSecretsWithSpans,
  maxSecretFormBytes,
  StreamMasker,
} from "../secrets";
import {
  type BoundedDirEntry,
  type BoundedDirHandle,
  BoundedDirTruncatedError,
  BoundedDirUnavailableError,
  openBoundedDir,
} from "./dir-stream";
import {
  atomicWriteFileSafe,
  ConcurrentFileConflictError,
  ensureParentDirsSafe,
  type FileRevision,
  fileModeBits,
  forceRemoveTree,
  openDirectorySafe,
  openRegularFileSafe,
  readBoundedFromFd,
  rmdirIfEmptySafe,
  sha256Hex,
  verifyAncestorsNoSymlink,
  verifyDirectoryFdContinuity,
  verifyDirectorySafe,
} from "./fs-safe";
import { FileJournal, JOURNAL_MAX_BYTES } from "./journal";
import type { CallReply, RunnerCodeTool } from "./protocol";
import { compileGlob, compileSafeRegex, compileSafeRegexMatcher } from "./safe-match";

const READ_DEFAULT_BYTES = 128 * 1024;
const READ_MAX_BYTES = 512 * 1024;
const READ_MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const READ_DEFAULT_LINES = 2_000;
const READ_MAX_LINES = 5_000;
const WRITE_MAX_BYTES = 2 * 1024 * 1024;
const SCRATCH_FILE_MAX_BYTES = 1024 * 1024;
const SCRATCH_TOTAL_MAX_BYTES = 10 * 1024 * 1024;
const SCRATCH_MAX_FILES = 200;
const SCRATCH_MAX_DIRS = 50;
const SCRATCH_MAX_DEPTH = 16;
const GLOB_WALK_MAX = 20_000;
const GLOB_DEFAULT_RESULTS = 200;
const GLOB_MAX_RESULTS = 1_000;
const GREP_MAX_FILES = 2_000;
const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const GREP_DEFAULT_MATCHES = 100;
const GREP_MAX_MATCHES = 500;
const GREP_LINE_MAX_CHARS = 500;
const GREP_SYNC_LINE_MAX_CHARS = 2_048;
const GREP_NFA_CHECK_WORK_BUDGET = 8_192;
const GREP_SYNC_NFA_WORK_LIMIT = 65_536;
const BASH_STDOUT_MAX = 64 * 1024;
const BASH_STDERR_MAX = 32 * 1024;
const BASH_KILL_GRACE_MS = 250;
const MAX_PATTERN_CHARS = 300;
const HOST_YIELD_MS = 5;

const NO_NETWORK: NetworkPolicyFrame = { mode: "off", domains: [] };

const ReadArgs = z.object({
  path: z.string().min(1).max(1024),
  startLine: z.number().int().min(1).max(1_000_000).optional(),
  maxLines: z.number().int().min(1).max(READ_MAX_LINES).optional(),
  maxBytes: z.number().int().min(1).max(READ_MAX_BYTES).optional(),
});

const WriteArgs = z.object({
  path: z.string().min(1).max(1024),
  content: z.string().max(WRITE_MAX_BYTES),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  append: z.boolean().default(false),
});

const EditArgs = z.object({
  path: z.string().min(1).max(1024),
  oldText: z.string().min(1).max(WRITE_MAX_BYTES),
  newText: z.string().max(WRITE_MAX_BYTES),
  replaceAll: z.boolean().default(false),
});

const GlobArgs = z.object({
  pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
  path: z.string().min(1).max(1024).optional(),
  maxResults: z.number().int().min(1).max(GLOB_MAX_RESULTS).optional(),
});

const GrepArgs = z.object({
  pattern: z.string().min(1).max(MAX_PATTERN_CHARS),
  path: z.string().min(1).max(1024).optional(),
  glob: z.string().min(1).max(MAX_PATTERN_CHARS).optional(),
  regex: z.boolean().default(false),
  caseSensitive: z.boolean().default(true),
  maxMatches: z.number().int().min(1).max(GREP_MAX_MATCHES).optional(),
});

const BashArgs = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().min(1).max(1024).optional(),
  timeoutSeconds: z.number().int().min(1).max(60).optional(),
});

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Validates that `buf` contains no NUL bytes and is valid UTF-8, returning the decoded string
 * in a single pass (preserving leading BOM like `Buffer.prototype.toString("utf8")`), or `null` if binary.
 */
function decodeUtf8OrNull(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  try {
    return UTF8_FATAL_DECODER.decode(buf);
  } catch {
    return null;
  }
}

/**
 * Strips up to 3 trailing bytes that form an incomplete multi-byte UTF-8 sequence when a buffer
 * was sliced mid-character, preventing false binary detection and `U+FFFD` replacement characters.
 */
function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  const len = buf.byteLength;
  if (len === 0) return buf;
  let start = len - 1;
  let cont = 0;
  while (start >= 0 && cont < 3 && ((buf[start] as number) & 0xc0) === 0x80) {
    start--;
    cont++;
  }
  if (start < 0) return buf;
  const lead = buf[start] as number;
  const expected =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 0;
  if (expected > 1 && len - start < expected) {
    return buf.subarray(0, start);
  }
  return buf;
}

/**
 * Slices `text` to the longest prefix of complete Unicode scalar values whose UTF-8 byte length
 * does not exceed `maxBytes` (never splitting surrogate pairs or multi-byte UTF-8 sequences).
 */
export function cutUtf8Bytes(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (maxBytes <= 0) return { text: "", cut: text.length > 0 };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, cut: false };
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i) as number;
    const units = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    i += units;
    end = i;
  }
  return { text: text.slice(0, end), cut: true };
}

/**
 * Masks text with `StreamMasker` BEFORE cutting to `maxChars`. When cut, drops any buffered suffix that could
 * be the start of a secret so no secret fragment survives across a truncation boundary.
 */
export function maskBoundedText(
  raw: string,
  masks: [string, string][],
  maxChars: number,
): { text: string; cut: boolean } {
  const masker = new StreamMasker(masks);
  const cut = raw.length > maxChars;
  const start = masker.push(cutText(raw, maxChars));
  const shown = (cut ? start : start + masker.end()).replaceAll("\0", "\\u0000");
  const text = cutText(shown, maxChars);
  return { text, cut: cut || text.length < shown.length };
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function linkSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  if (a.aborted) return { signal: a, cleanup: () => {} };
  if (b.aborted) return { signal: b, cleanup: () => {} };
  const controller = new AbortController();
  const onA = () => controller.abort(a.reason);
  const onB = () => controller.abort(b.reason);
  a.addEventListener("abort", onA, { once: true });
  b.addEventListener("abort", onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener("abort", onA);
      b.removeEventListener("abort", onB);
    },
  };
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/** Formats a host path for `command-policy.ts`'s `judgePath`, preserving literal `\` on POSIX. */
function toPolicyPath(p: string, flavor: PathFlavor): string {
  return flavor === "win32" ? p.replace(/\\/g, "/") : p;
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Returns true if `index` splits a UTF-16 surrogate pair inside `text`. */
function splitsSurrogatePair(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  );
}

/** Returns true if `s` contains any unpaired UTF-16 surrogate code unit. */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isHighSurrogate(c)) {
      if (i + 1 >= s.length || !isLowSurrogate(s.charCodeAt(i + 1))) return true;
      i++;
    } else if (isLowSurrogate(c)) {
      return true;
    }
  }
  return false;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function realOrSelf(p: string): string {
  try {
    return realExisting(p);
  } catch {
    return resolve(p);
  }
}

interface ScratchAudit {
  readonly bytes: number;
  readonly files: number;
  readonly dirs: number;
  readonly maxDepth: number;
  readonly maxFileBytes: number;
  readonly illegalEntry: string | null;
  readonly auditError: string | null;
}

/**
 * Audits `scratchDir` fail-closed using bounded streaming (`opendirSync` on verified directory FDs):
 * stops immediately on the first illegal entry, directory/depth/file/byte quota violation, or I/O error
 * without materializing huge directories into memory.
 */
async function auditScratchDir(root: string): Promise<ScratchAudit> {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  let maxDepth = 0;
  let maxFileBytes = 0;
  let illegalEntry: string | null = null;
  let auditError: string | null = null;

  const snap = (): ScratchAudit => ({
    bytes,
    files,
    dirs,
    maxDepth,
    maxFileBytes,
    illegalEntry,
    auditError,
  });

  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const item = queue.shift() as { dir: string; depth: number };
    if (item.depth > maxDepth) maxDepth = item.depth;
    if (item.depth > SCRATCH_MAX_DEPTH) return snap();

    let opened: ReturnType<typeof openDirectorySafe>;
    try {
      opened = openDirectorySafe(root, item.dir, relative(root, item.dir) || ".");
    } catch (err) {
      auditError = `Could not inspect scratchDir (${err instanceof Error ? err.message : String(err)})`;
      return snap();
    }

    try {
      let dirHandle: BoundedDirHandle;
      try {
        dirHandle = await openBoundedDir(opened.anchor);
      } catch (err) {
        auditError = `Could not list scratchDir (${err instanceof Error ? err.message : String(err)})`;
        return snap();
      }
      try {
        while (true) {
          let e: BoundedDirEntry | null;
          try {
            e = await dirHandle.read();
          } catch (err) {
            auditError = `Could not read scratchDir (${err instanceof Error ? err.message : String(err)})`;
            return snap();
          }
          if (e === null) {
            if (dirHandle.truncated) {
              auditError = "Scratch directory listing was truncated; refusing an incomplete audit";
              return snap();
            }
            break;
          }
          const name = e.name;
          const full = join(item.dir, name);
          const childAnchor = join(opened.anchor, name);
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(childAnchor);
          } catch (err) {
            auditError = `Could not stat scratch entry ${relative(root, full)} (${err instanceof Error ? err.message : String(err)})`;
            return snap();
          }
          if (st.isSymbolicLink()) {
            illegalEntry = `symlink ${relative(root, full)}`;
            return snap();
          }
          if (st.isDirectory()) {
            dirs++;
            const childDepth = item.depth + 1;
            if (childDepth > maxDepth) maxDepth = childDepth;
            if (dirs > SCRATCH_MAX_DIRS || childDepth > SCRATCH_MAX_DEPTH) return snap();
            queue.push({ dir: full, depth: childDepth });
          } else if (st.isFile()) {
            if (st.nlink > 1) {
              illegalEntry = `hard link ${relative(root, full)}`;
              return snap();
            }
            files++;
            bytes += st.size;
            if (st.size > maxFileBytes) maxFileBytes = st.size;
            if (
              files > SCRATCH_MAX_FILES ||
              maxFileBytes > SCRATCH_FILE_MAX_BYTES ||
              bytes > SCRATCH_TOTAL_MAX_BYTES
            ) {
              return snap();
            }
          } else {
            illegalEntry = `non-regular file ${relative(root, full)}`;
            return snap();
          }
        }
      } finally {
        try {
          await dirHandle.close();
        } catch {
          // ignore close error
        }
      }
    } finally {
      closeSync(opened.fd);
    }
  }
  return snap();
}

/**
 * Checks whether a `ScratchAudit` failed or short-circuited on any existing violation.
 * Because `auditScratchDir` stops early on the first limit breach, callers MUST reject
 * any existing violation before treating `usage.bytes`/`usage.files`/`usage.dirs` as full totals.
 */
function scratchAuditViolation(usage: ScratchAudit): CallReply | null {
  if (usage.auditError) return toolError("tool-error", usage.auditError);
  if (usage.illegalEntry) return denyError("not_allowed", `Disallowed scratch entry (${usage.illegalEntry})`);
  if (usage.dirs > SCRATCH_MAX_DIRS)
    return toolError("too_large", `scratchDir exceeds ${SCRATCH_MAX_DIRS} directories`);
  if (usage.maxDepth > SCRATCH_MAX_DEPTH)
    return toolError("too_large", `scratchDir exceeds directory depth limit (${SCRATCH_MAX_DEPTH})`);
  if (usage.maxFileBytes > SCRATCH_FILE_MAX_BYTES)
    return toolError("too_large", `scratchDir exceeds per-file limit (${SCRATCH_FILE_MAX_BYTES} bytes)`);
  if (usage.files > SCRATCH_MAX_FILES)
    return toolError("too_large", `scratchDir exceeds ${SCRATCH_MAX_FILES} files`);
  if (usage.bytes > SCRATCH_TOTAL_MAX_BYTES)
    return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
  return null;
}

function resetScratchDir(dir: string): void {
  forceRemoveTree(dir);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // best effort cleanup
  }
}

function denyError(code: string, message: string): CallReply {
  return { ok: false, error: { name: "PermissionDenied", code, message } };
}

function toolError(code: string, message: string): CallReply {
  return { ok: false, error: { name: "ToolError", code, message } };
}

function explainDenied(v: Verdict & { kind: "deny" }): string {
  if (v.unread) {
    return `Denied by policy: part of this command cannot be read without running it (${v.unread.join(", ")}).`;
  }
  return v.rule.kind === "command"
    ? `Denied by policy: commands matching "${v.rule.prefix}" are refused.`
    : `Denied by policy: path access under "${v.rule.prefix}" is refused.`;
}

function explainAsk(v: Verdict & { kind: "ask" }, action: "bash" | "write" | "edit" | "path"): string {
  const details = [
    v.why.length ? `reasons=${v.why.join(",")}` : "",
    v.deletes.length ? `deletes=${v.deletes.join(",")}` : "",
    v.opaque.length ? `opaque=${v.opaque.join(",")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  return `Approval required (${details || "policy"}): runner Code Mode cannot run approval-required ${action} operations; invoke the direct tool instead if human approval is needed.`;
}

class HostStopError extends Error {
  constructor(readonly reply: CallReply) {
    super(reply.ok ? "stopped" : reply.error.message);
  }
}

interface ResolvedTarget {
  readonly targetPath: string;
  readonly root: string;
  readonly isScratch: boolean;
}

export interface RunnerCodeHostOptions {
  readonly ctx: OpContext;
  readonly policy?: ApprovalPolicyFrame;
  readonly network?: NetworkPolicyFrame;
  readonly scratchDir: string;
  readonly deadlineMs: number;
  readonly masks: () => [string, string][];
  readonly maxReadSourceBytes?: number;
  readonly maxWalkEntries?: number;
  readonly pathFlavor?: PathFlavor;
}

/**
 * Host dispatcher for a single Runner Local Code Mode execution.
 * Runs inside the runner host process and serves FIFO-serialized calls from the QuickJS child.
 */
export class RunnerCodeHost {
  readonly #ctx: OpContext;
  readonly #agentRoot: string;
  readonly #realScratchDir: string;
  readonly #pathFlavor: PathFlavor;
  readonly #effectivePolicy: ApprovalPolicy;
  readonly #anchoredPolicy: ApprovalPolicy;
  readonly #anchoredRawPathRules: readonly {
    readonly rawPrefix: string;
    readonly anchoredNative: string;
    readonly action: "allow" | "ask" | "deny";
  }[];
  readonly #network: NetworkPolicyFrame;
  readonly #deadlineMs: number;
  readonly #masks: () => [string, string][];
  readonly #maxReadSourceBytes: number;
  readonly #maxWalkEntries: number;
  readonly #journal = new FileJournal();
  readonly #blockedHosts = new Set<string>();
  #readExternal = false;
  #mutated = false;

  constructor(opts: RunnerCodeHostOptions) {
    this.#ctx = opts.ctx;
    this.#agentRoot = opts.ctx.access.agentRoot(opts.ctx.agent);
    this.#realScratchDir = real(opts.scratchDir);
    this.#pathFlavor = opts.pathFlavor ?? (process.platform === "win32" ? "win32" : "posix");
    // Never trust a caller claiming sandboxed=true when the runner's actual sandbox is off or unavailable.
    const runnerSandboxed = isolated(opts.ctx.sandbox.status());
    this.#effectivePolicy = {
      mode: opts.policy?.mode ?? "manual",
      rules: opts.policy?.rules ?? [],
      sandboxed: (opts.policy?.sandboxed ?? runnerSandboxed) && runnerSandboxed,
    };
    const anchorNative = (p: string) => {
      if (this.#pathFlavor === "win32") {
        const cleaned = p.replace(/\\/g, "/");
        return isAbsolute(p) || /^[A-Za-z]:\//.test(cleaned)
          ? resolve(p)
          : resolve(this.#agentRoot, cleaned.replace(/^\/?workspace\//, ""));
      }
      // On POSIX, backslashes are literal filename characters — never rewrite them to `/`.
      return isAbsolute(p) ? resolve(p) : resolve(this.#agentRoot, p.replace(/^\/?workspace\//, ""));
    };
    this.#anchoredRawPathRules = this.#effectivePolicy.rules
      .filter((r) => r.kind === "path")
      .map((r) => ({
        rawPrefix: r.prefix,
        anchoredNative: anchorNative(r.prefix),
        action: r.action,
      }));
    this.#anchoredPolicy = {
      ...this.#effectivePolicy,
      rules: this.#effectivePolicy.rules.map((r) =>
        r.kind === "path" ? { ...r, prefix: toPolicyPath(anchorNative(r.prefix), this.#pathFlavor) } : r,
      ),
    };
    this.#network = opts.network ?? NO_NETWORK;
    this.#deadlineMs = opts.deadlineMs;
    this.#masks = opts.masks;
    this.#maxReadSourceBytes = Math.max(
      16,
      Math.min(READ_MAX_SOURCE_BYTES, opts.maxReadSourceBytes ?? READ_MAX_SOURCE_BYTES),
    );
    this.#maxWalkEntries = Math.max(1, Math.min(GLOB_WALK_MAX, opts.maxWalkEntries ?? GLOB_WALK_MAX));
  }

  get readExternal(): boolean {
    return this.#readExternal;
  }

  get mutated(): boolean {
    return this.#mutated;
  }

  get bashRan(): boolean {
    return this.#journal.bashRan;
  }

  blocked(): string[] {
    return [...this.#blockedHosts].slice(0, 50);
  }

  mutationSummary() {
    const masks = this.#masks();
    return this.#journal.summary((p) => maskSecrets(p, masks));
  }

  async dispatch(tool: RunnerCodeTool, rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const stopped = this.#checkLive(callSignal);
    if (stopped) return stopped;
    try {
      this.#ctx.access.requireActive();
      switch (tool) {
        case "read":
          return await this.#read(rawArgs, callSignal);
        case "glob":
          return await this.#glob(rawArgs, callSignal);
        case "grep":
          return await this.#grep(rawArgs, callSignal);
        case "write":
          return await this.#write(rawArgs, callSignal);
        case "edit":
          return await this.#edit(rawArgs, callSignal);
        case "bash":
          return await this.#bash(rawArgs, callSignal);
        case "undo":
          return this.#undo(callSignal);
      }
    } catch (err) {
      if (err instanceof HostStopError) return err.reply;
      return this.#fromError(err);
    }
  }

  #checkLive(callSignal: AbortSignal): CallReply | null {
    if (this.#ctx.signal.aborted || callSignal.aborted) {
      return toolError("cancelled", "the run was stopped");
    }
    if (Date.now() >= this.#deadlineMs) {
      return toolError("timeout", "the script exceeded its wall-clock deadline");
    }
    return null;
  }

  #assertLive(callSignal: AbortSignal): void {
    const stopped = this.#checkLive(callSignal);
    if (stopped) throw new HostStopError(stopped);
  }

  #fromError(err: unknown): CallReply {
    const masks = this.#masks();
    if (err instanceof ConcurrentFileConflictError) {
      return toolError("conflict", maskSecrets(err.message, masks));
    }
    if (err instanceof RunnerError) {
      const msg = maskSecrets(err.message, masks);
      const isPerm =
        err.code === "not_allowed" ||
        err.code === "outside_work_dir" ||
        err.code === "exec_disabled" ||
        err.code === "paused" ||
        err.code === "sandbox_not_ready";
      return isPerm ? denyError(err.code, msg) : toolError(err.code, msg);
    }
    const msg = maskSecrets(err instanceof Error ? err.message : String(err), masks);
    return toolError("tool-error", msg);
  }

  async #allMasks(): Promise<[string, string][]> {
    const own = this.#ctx.agent
      ? await this.#ctx.secrets.masks(this.#ctx.agent).catch(() => [] as [string, string][])
      : [];
    const global = this.#masks();
    return own.length ? [...own, ...global] : global;
  }

  #secretFileSet(): Set<string> {
    if (!this.#ctx.agent) return new Set();
    return new Set(this.#ctx.secrets.secretFiles(this.#ctx.agent, this.#agentRoot));
  }

  #isScratchPath(resolvedPath: string): boolean {
    return resolvedPath !== this.#realScratchDir && inside(resolvedPath, this.#realScratchDir);
  }

  #isScratchOrSelf(resolvedPath: string): boolean {
    return resolvedPath === this.#realScratchDir || inside(resolvedPath, this.#realScratchDir);
  }

  #allowedRoots(): string[] {
    return [this.#agentRoot, ...this.#ctx.access.foldersFor(this.#ctx.agent)];
  }

  #stopRootFor(resolvedPath: string): string {
    if (this.#isScratchOrSelf(resolvedPath)) return this.#realScratchDir;
    for (const root of this.#allowedRoots()) {
      if (inside(resolvedPath, root)) return root;
    }
    return this.#agentRoot;
  }

  #judgeCanonicalPath(path: string): Verdict {
    return judgePath(toPolicyPath(path, this.#pathFlavor), this.#anchoredPolicy, this.#pathFlavor);
  }

  /**
   * Resolves a caller-supplied path into either the isolated per-run `scratchDir` or an allowed
   * workspace folder, rejecting escaping symlinks (`outside_work_dir`), broken symlinks
   * (`not_allowed`), and any in-root symlink traversal (`not_allowed`).
   */
  #resolveTarget(requestedPath: string): ResolvedTarget {
    if (requestedPath.length > 1024) throw new RunnerError("bad_request", "Path too long");

    if (isAbsolute(requestedPath)) {
      const lexical = resolve(requestedPath);
      if (inside(lexical, this.#realScratchDir)) {
        const canonical = real(requestedPath);
        if (!inside(canonical, this.#realScratchDir)) {
          throw new RunnerError("outside_work_dir", "Path leaves scratchDir");
        }
        if (canonical !== lexical) {
          throw new RunnerError("not_allowed", "Cannot access through a symlink");
        }
        return { targetPath: canonical, root: this.#realScratchDir, isScratch: true };
      }
      const resolved = this.#ctx.access.resolve(this.#ctx.agent, requestedPath);
      const root = this.#stopRootFor(resolved);
      if (inside(lexical, root) && lexical !== resolved) {
        throw new RunnerError("not_allowed", "Cannot access through a symlink");
      }
      return { targetPath: resolved, root, isScratch: false };
    }

    const cleaned = requestedPath.replace(/^\/?workspace\//, "");
    const lexical = resolve(this.#agentRoot, cleaned);
    // Let Access.resolve run first so escaping symlinks keep `outside_work_dir` and broken ones keep `not_allowed`.
    const resolved = this.#ctx.access.resolve(this.#ctx.agent, requestedPath);
    if (lexical !== resolved) {
      throw new RunnerError("not_allowed", "Cannot access through a symlink");
    }
    return { targetPath: resolved, root: this.#agentRoot, isScratch: false };
  }

  #checkReadPathPolicy(resolvedPath: string, secrets?: ReadonlySet<string>): CallReply | null {
    const secretFiles = secrets ?? this.#secretFileSet();
    if (secretFiles.has(resolvedPath)) {
      return denyError("not_allowed", "Secret files are not readable by agents");
    }
    const verdict = this.#judgeCanonicalPath(resolvedPath);
    if (verdict.kind === "deny") return denyError("policy_denied", explainDenied(verdict));
    if (verdict.kind === "ask" && verdict.why.includes("rule")) {
      return denyError("approval_required", explainAsk(verdict, "path"));
    }
    return null;
  }

  #checkWritePathPolicy(
    resolvedPath: string,
    requestedPath: string,
    action: "write" | "edit",
  ): CallReply | null {
    if (this.#secretFileSet().has(resolvedPath)) {
      return denyError("not_allowed", "Secret files cannot be modified by agents");
    }
    if (resolvedPath === this.#agentRoot || resolvedPath === this.#realScratchDir) {
      return toolError("bad_request", "Cannot write a root directory itself");
    }
    const escalation = protectedPath(resolvedPath, this.#ctx.access.foldersFor(this.#ctx.agent));
    if (escalation) {
      return denyError(
        "not_allowed",
        `${requestedPath} is protected (${escalation}); agents cannot write it`,
      );
    }
    const verdict = this.#judgeCanonicalPath(resolvedPath);
    if (verdict.kind === "deny") return denyError("policy_denied", explainDenied(verdict));
    // Explicit path `ask` rules ALWAYS apply — even to scratch paths.
    if (verdict.kind === "ask" && verdict.why.includes("rule")) {
      return denyError("approval_required", explainAsk(verdict, action));
    }
    if (this.#isScratchPath(resolvedPath)) return null;
    if (verdict.kind === "ask") return denyError("approval_required", explainAsk(verdict, action));
    return null;
  }

  #isRuleBlocked(path: string): boolean {
    const v = this.#judgeCanonicalPath(path);
    return v.kind === "deny" || (v.kind === "ask" && v.why.includes("rule"));
  }

  /**
   * Walks files under `baseDir` strictly through verified directory FDs (`openDirectorySafe` +
   * `readdir` on the FD anchor), masking entry names BEFORE sorting so raw secret-bearing filenames
   * never leak ordering information via traversal order or entry caps.
   */
  async #walkFiles(
    baseDir: string,
    root: string,
    masks: [string, string][],
    opts: { skipNodeModules: boolean; maxEntries: number },
    callSignal: AbortSignal,
  ): Promise<{ files: { full: string; root: string; safeRel: string }[]; truncated: boolean }> {
    let secrets = this.#secretFileSet();
    let yielded = false;
    const hasMasks = masks.length > 0;
    const out: { full: string; root: string; safeRel: string }[] = [];
    const visitedDirs = new Set<string>();
    const queue: string[] = [baseDir];
    let seen = 0;
    let truncated = false;
    let lastYield = performance.now();

    const finalize = (isTruncated: boolean) => ({
      files: yielded && secrets.size > 0 ? out.filter((f) => !secrets.has(f.full)) : out,
      truncated: isTruncated,
    });

    const rootOpened = openDirectorySafe(root, baseDir, ".");
    try {
      visitedDirs.add(`${rootOpened.stat.dev}:${rootOpened.stat.ino}`);
    } finally {
      closeSync(rootOpened.fd);
    }

    while (queue.length > 0) {
      this.#assertLive(callSignal);
      if (performance.now() - lastYield >= HOST_YIELD_MS) {
        await yieldMacrotask();
        lastYield = performance.now();
        this.#assertLive(callSignal);
        secrets = this.#secretFileSet();
        yielded = true;
      }

      const dir = queue.shift() as string;
      let openedDir: ReturnType<typeof openDirectorySafe>;
      try {
        openedDir = openDirectorySafe(root, dir, relative(root, dir) || ".");
      } catch {
        continue;
      }

      try {
        let dirStream: BoundedDirHandle;
        try {
          dirStream = await openBoundedDir(openedDir.anchor);
        } catch (err) {
          if (err instanceof BoundedDirUnavailableError) throw err;
          continue;
        }
        const subdirs: { full: string; maskedName: string }[] = [];
        try {
          verifyDirectoryFdContinuity(openedDir.fd, openedDir.stat, dir, root, relative(root, dir) || ".");
          let batchCount = 0;
          while (true) {
            if (batchCount % 32 === 0) {
              this.#assertLive(callSignal);
              if (
                (batchCount > 0 && batchCount % 256 === 0) ||
                performance.now() - lastYield >= HOST_YIELD_MS
              ) {
                await yieldMacrotask();
                lastYield = performance.now();
                this.#assertLive(callSignal);
                secrets = this.#secretFileSet();
                yielded = true;
              }
            }
            let e: BoundedDirEntry | null;
            try {
              e = await dirStream.read();
            } catch (err) {
              if (err instanceof BoundedDirUnavailableError) throw err;
              if (err instanceof BoundedDirTruncatedError) {
                truncated = true;
                return finalize(true);
              }
              break;
            }
            if (e === null) {
              if (dirStream.truncated) {
                truncated = true;
                return finalize(true);
              }
              break;
            }
            batchCount++;
            seen++;
            // Enforce enumeration bound BEFORE materializing, masking, or sorting wide directories.
            if (seen > opts.maxEntries) {
              truncated = true;
              return finalize(truncated);
            }

            const name = e.name;
            if (opts.skipNodeModules && name === "node_modules") continue;
            if (name === ".git") continue;
            if (e.isSymbolicLink()) continue;

            const full = join(dir, name);
            if (!inside(full, root)) continue;
            if (this.#checkReadPathPolicy(full, secrets)) continue;

            const childAnchor = join(openedDir.anchor, name);
            let st: ReturnType<typeof lstatSync>;
            try {
              st = lstatSync(childAnchor, { bigint: true });
            } catch {
              continue;
            }
            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) {
              const key = `${st.dev}:${st.ino}`;
              if (visitedDirs.has(key)) continue;
              visitedDirs.add(key);
              subdirs.push({ full, maskedName: hasMasks ? maskSecrets(name, masks) : name });
            } else if (st.isFile() && st.nlink === 1n) {
              const rel = toPosix(relative(baseDir, full));
              const safeRel = hasMasks ? maskSecrets(rel, masks) : rel;
              out.push({ full, root, safeRel });
            }
          }
        } finally {
          try {
            await dirStream.close();
          } catch {
            // ignore close error
          }
        }
        this.#assertLive(callSignal);
        // Sort only the bounded collected subdirectories strictly by their masked visible name.
        subdirs.sort((a, b) => compareStrings(a.maskedName, b.maskedName));
        for (const sub of subdirs) queue.push(sub.full);
      } finally {
        closeSync(openedDir.fd);
      }
    }
    return finalize(truncated);
  }

  async #read(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const parsed = ReadArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid read args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    const { targetPath, root, isScratch } = this.#resolveTarget(args.path);
    const refused = this.#checkReadPathPolicy(targetPath);
    if (refused) return refused;

    const opened = openRegularFileSafe(root, targetPath, args.path);
    try {
      const boundRefused = this.#checkReadPathPolicy(opened.openedPath);
      if (boundRefused) return boundRefused;

      const masks = await this.#allMasks();
      this.#assertLive(callSignal);

      const maxBytes = Math.min(args.maxBytes ?? READ_DEFAULT_BYTES, READ_MAX_BYTES);
      const lookahead = masks.length > 0 ? Math.max(64, maxSecretFormBytes(masks)) : 0;
      const { bytes: rawRead, truncated: hitCap } = readBoundedFromFd(
        opened.fd,
        this.#maxReadSourceBytes + lookahead,
      );
      const sourceTruncated = hitCap || opened.stat.size > BigInt(rawRead.byteLength);
      const inspectBytes = sourceTruncated ? trimTrailingIncompleteUtf8(rawRead) : rawRead;
      const decodedInspect = decodeUtf8OrNull(inspectBytes);

      if (decodedInspect === null) {
        if (!isScratch) this.#readExternal = true;
        return {
          ok: true,
          value: {
            path: maskSecrets(args.path, masks),
            binary: true,
            content: null,
            totalLines: 0,
            startLine: 1,
            endLine: 0,
            size: Number(opened.stat.size),
            truncated: sourceTruncated,
          },
        };
      }

      // Preserve masking state across truncated source reads AND trim the masked byte slice to a
      // complete UTF-8 character boundary BEFORE decoding so valid UTF-8 never yields `U+FFFD`.
      let fullText: string;
      let maskedTruncated = false;
      let trimmedBoundary = false;
      if (masks.length === 0) {
        if (inspectBytes.byteLength <= this.#maxReadSourceBytes) {
          fullText = decodedInspect;
        } else {
          const sliced = inspectBytes.subarray(0, this.#maxReadSourceBytes);
          const clean = trimTrailingIncompleteUtf8(sliced);
          maskedTruncated = true;
          trimmedBoundary = clean.byteLength < sliced.byteLength;
          fullText = UTF8_FATAL_DECODER.decode(clean);
        }
      } else {
        const maskedAll = maskBytesPrefix(inspectBytes, masks, this.#maxReadSourceBytes, sourceTruncated);
        const cleanMaskedBytes =
          maskedAll.truncated || sourceTruncated
            ? trimTrailingIncompleteUtf8(maskedAll.bytes)
            : maskedAll.bytes;
        maskedTruncated = maskedAll.truncated;
        trimmedBoundary = cleanMaskedBytes.byteLength < maskedAll.bytes.byteLength;
        fullText = cleanMaskedBytes.toString("utf8");
      }
      const allLines = fullText.split("\n");
      const startLine = args.startLine ?? 1;
      const maxLines = args.maxLines ?? READ_DEFAULT_LINES;
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      const slicedText = slice.join("\n").replaceAll("\0", "\\u0000");
      const linesTruncated = startLine - 1 + slice.length < allLines.length;
      const bounded = cutUtf8Bytes(slicedText, maxBytes);

      if (!isScratch) this.#readExternal = true;
      return {
        ok: true,
        value: {
          path: maskSecrets(args.path, masks),
          binary: false,
          content: bounded.text,
          totalLines: allLines.length,
          startLine,
          endLine: slice.length === 0 ? startLine - 1 : startLine + slice.length - 1,
          size: Number(opened.stat.size),
          truncated: sourceTruncated || maskedTruncated || trimmedBoundary || linesTruncated || bounded.cut,
        },
      };
    } finally {
      closeSync(opened.fd);
    }
  }

  async #glob(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const parsed = GlobArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid glob args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    const baseReq = args.path ?? ".";
    const { targetPath: baseDir, root, isScratch } = this.#resolveTarget(baseReq);
    const verifiedBase = verifyDirectorySafe(root, baseDir, baseReq);
    const refused = this.#checkReadPathPolicy(verifiedBase);
    if (refused) return refused;

    const matcher = compileGlob(args.pattern);
    const skipNodeModules = !args.pattern.includes("node_modules");
    const maxResults = args.maxResults ?? GLOB_DEFAULT_RESULTS;
    const masks = await this.#allMasks();
    this.#assertLive(callSignal);

    const walked = await this.#walkFiles(
      verifiedBase,
      root,
      masks,
      { skipNodeModules, maxEntries: this.#maxWalkEntries },
      callSignal,
    );

    let secrets = this.#secretFileSet();
    let yielded = false;
    const matchedFiles: { full: string; safeRel: string }[] = [];
    let lastYield = performance.now();
    for (let i = 0; i < walked.files.length; i++) {
      if (i % 64 === 0 && performance.now() - lastYield >= HOST_YIELD_MS) {
        await yieldMacrotask();
        lastYield = performance.now();
        this.#assertLive(callSignal);
        secrets = this.#secretFileSet();
        yielded = true;
      }
      const f = walked.files[i] as { full: string; safeRel: string };
      if (secrets.has(f.full)) continue;
      if (!matcher(f.safeRel)) continue;
      matchedFiles.push(f);
    }

    // Re-filter against latest secret files if we yielded, then sort and truncate strictly on masked names.
    const allMatched = (
      yielded && secrets.size > 0 ? matchedFiles.filter((f) => !secrets.has(f.full)) : matchedFiles
    ).map((f) => f.safeRel);
    allMatched.sort(compareStrings);
    const truncated = walked.truncated || allMatched.length > maxResults;
    const matches = allMatched.slice(0, maxResults);

    if (!isScratch) this.#readExternal = true;
    return {
      ok: true,
      value: {
        path: maskSecrets(baseReq, masks),
        pattern: args.pattern,
        matches,
        truncated,
      },
    };
  }

  async #grep(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const parsed = GrepArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid grep args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    const targetReq = args.path ?? ".";
    const { targetPath, root, isScratch } = this.#resolveTarget(targetReq);
    const refused = this.#checkReadPathPolicy(targetPath);
    if (refused) return refused;

    const checkLive = () => this.#assertLive(callSignal);
    let regexMatcher: ReturnType<typeof compileSafeRegexMatcher> | null = null;
    let literalNeedle = "";
    if (args.regex) {
      try {
        regexMatcher = compileSafeRegexMatcher(args.pattern, args.caseSensitive);
      } catch (err) {
        return toolError(
          "invalid-args",
          `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      literalNeedle = args.caseSensitive ? args.pattern : args.pattern.toLowerCase();
    }

    const targetStat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (!targetStat) return toolError("not_found", `${targetReq} does not exist`);
    if (targetStat.isSymbolicLink()) return denyError("not_allowed", "Cannot grep through a symlink");

    const fileMatcher = args.glob ? compileGlob(args.glob) : null;
    const maxMatches = args.maxMatches ?? GREP_DEFAULT_MATCHES;
    const masks = await this.#allMasks();
    this.#assertLive(callSignal);

    let candidates: { full: string; root: string; safeRel: string }[];
    let truncated = false;
    let lastYield = performance.now();
    if (targetStat.isFile()) {
      const safeRel = maskSecrets(toPosix(args.path ?? targetPath), masks);
      candidates = !fileMatcher || fileMatcher(safeRel) ? [{ full: targetPath, root, safeRel }] : [];
    } else if (targetStat.isDirectory()) {
      const verifiedDir = verifyDirectorySafe(root, targetPath, targetReq);
      const boundRefused = this.#checkReadPathPolicy(verifiedDir);
      if (boundRefused) return boundRefused;
      const walked = await this.#walkFiles(
        verifiedDir,
        root,
        masks,
        {
          skipNodeModules: !(args.glob?.includes("node_modules") ?? false),
          maxEntries: this.#maxWalkEntries,
        },
        callSignal,
      );
      truncated = walked.truncated;
      candidates = [];
      for (let i = 0; i < walked.files.length; i++) {
        if (i % 64 === 0 && performance.now() - lastYield >= HOST_YIELD_MS) {
          await yieldMacrotask();
          lastYield = performance.now();
          this.#assertLive(callSignal);
        }
        const f = walked.files[i] as { full: string; root: string; safeRel: string };
        if (fileMatcher && !fileMatcher(f.safeRel)) continue;
        candidates.push(f);
      }
      // Sort candidates strictly by masked visible name before applying `GREP_MAX_FILES` / `maxMatches`.
      candidates.sort((a, b) => compareStrings(a.safeRel, b.safeRel));
    } else {
      return toolError("bad_request", `${targetReq} is not a file or folder`);
    }

    const matches: { path: string; line: number; text: string }[] = [];
    let filesSearched = 0;
    let nfaWork = 0;

    for (const file of candidates) {
      this.#assertLive(callSignal);
      if (performance.now() - lastYield >= HOST_YIELD_MS) {
        await yieldMacrotask();
        lastYield = performance.now();
        this.#assertLive(callSignal);
      }
      if (filesSearched >= GREP_MAX_FILES) {
        truncated = true;
        break;
      }

      let opened: ReturnType<typeof openRegularFileSafe>;
      try {
        opened = openRegularFileSafe(file.root, file.full, file.safeRel);
      } catch {
        continue;
      }

      let fileBytes: Buffer;
      try {
        if (this.#checkReadPathPolicy(opened.openedPath)) continue;
        if (opened.stat.size > BigInt(GREP_MAX_FILE_BYTES)) continue;
        const read = readBoundedFromFd(opened.fd, GREP_MAX_FILE_BYTES);
        if (read.truncated) continue;
        fileBytes = read.bytes;
      } catch {
        continue;
      } finally {
        closeSync(opened.fd);
      }

      const rawText = decodeUtf8OrNull(fileBytes);
      if (rawText === null) continue;
      filesSearched++;
      // Mask BEFORE any prefilter or matching so `grep` can NEVER be used as an oracle to discover secret characters.
      const masked =
        masks.length > 0
          ? maskBytesPrefix(fileBytes, masks, GREP_MAX_FILE_BYTES, false).bytes.toString("utf8")
          : rawText;

      // Whole-file prefilter on masked content before splitting into lines.
      if (regexMatcher !== null) {
        if (!regexMatcher.mayMatchText(masked)) continue;
      } else if (args.caseSensitive) {
        if (!masked.includes(literalNeedle)) continue;
      } else if (!masked.toLowerCase().includes(literalNeedle)) {
        continue;
      }

      const lines = masked.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (i % 64 === 0) {
          this.#assertLive(callSignal);
          if (performance.now() - lastYield >= HOST_YIELD_MS) {
            await yieldMacrotask();
            lastYield = performance.now();
            this.#assertLive(callSignal);
          }
        }
        const line = lines[i] ?? "";
        let matched: boolean;
        if (regexMatcher !== null) {
          if (!regexMatcher.mayMatchText(line)) continue;
          const lineWork = (line.length + 1) * regexMatcher.stateCount;
          if (line.length > GREP_SYNC_LINE_MAX_CHARS || lineWork > GREP_SYNC_NFA_WORK_LIMIT) {
            this.#assertLive(callSignal);
            if (performance.now() - lastYield >= HOST_YIELD_MS) {
              await yieldMacrotask();
              lastYield = performance.now();
              this.#assertLive(callSignal);
            }
            matched = await regexMatcher.testAsync(line, checkLive);
          } else {
            nfaWork += lineWork;
            if (nfaWork >= GREP_NFA_CHECK_WORK_BUDGET) {
              nfaWork = 0;
              this.#assertLive(callSignal);
              if (performance.now() - lastYield >= HOST_YIELD_MS) {
                await yieldMacrotask();
                lastYield = performance.now();
                this.#assertLive(callSignal);
              }
            }
            matched = regexMatcher.test(line);
          }
        } else {
          matched = (args.caseSensitive ? line : line.toLowerCase()).includes(literalNeedle);
        }
        if (!matched) continue;
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const boundedLine = maskBoundedText(line, masks, GREP_LINE_MAX_CHARS);
        matches.push({ path: file.safeRel, line: i + 1, text: boundedLine.text });
      }
      if (matches.length >= maxMatches && truncated) break;
    }

    if (!isScratch) this.#readExternal = true;
    return {
      ok: true,
      value: {
        path: maskSecrets(targetReq, masks),
        pattern: args.pattern,
        matches,
        filesSearched,
        truncated,
      },
    };
  }

  async #write(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const parsed = WriteArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid write args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    const { targetPath, root, isScratch } = this.#resolveTarget(args.path);
    const refused = this.#checkWritePathPolicy(targetPath, args.path, "write");
    if (refused) return refused;

    verifyAncestorsNoSymlink(root, targetPath, args.path, { requireAllExist: false });
    const probeStat = lstatSync(targetPath, { throwIfNoEntry: false });
    if (probeStat?.isSymbolicLink()) return denyError("not_allowed", "Cannot write through a symlink");
    if (probeStat && !probeStat.isFile())
      return toolError("bad_request", `${args.path} is not a regular file`);

    const data =
      args.encoding === "base64" ? Buffer.from(args.content, "base64") : Buffer.from(args.content, "utf8");
    const maxFileBytes = isScratch ? SCRATCH_FILE_MAX_BYTES : WRITE_MAX_BYTES;
    if (data.byteLength > maxFileBytes) {
      return toolError(
        "too_large",
        isScratch
          ? `Scratch file exceeds ${SCRATCH_FILE_MAX_BYTES} bytes`
          : `File exceeds ${WRITE_MAX_BYTES} bytes`,
      );
    }

    let existingBytes: Buffer | null = null;
    let preIdentity: FileRevision | null = null;
    if (probeStat) {
      const opened = openRegularFileSafe(root, targetPath, args.path);
      try {
        const boundRefused = this.#checkWritePathPolicy(opened.openedPath, args.path, "write");
        if (boundRefused) return boundRefused;
        if (args.append && opened.stat.size + BigInt(data.byteLength) > BigInt(maxFileBytes)) {
          return toolError(
            "too_large",
            isScratch
              ? `Scratch file exceeds ${SCRATCH_FILE_MAX_BYTES} bytes`
              : `File exceeds ${WRITE_MAX_BYTES} bytes`,
          );
        }
        const readCap = isScratch ? SCRATCH_FILE_MAX_BYTES : Math.max(WRITE_MAX_BYTES, JOURNAL_MAX_BYTES);
        if (opened.stat.size > BigInt(readCap)) {
          return toolError("too_large", `${args.path} exceeds maximum modifiable size (${readCap} bytes)`);
        }
        const read = readBoundedFromFd(opened.fd, readCap);
        if (read.truncated) {
          return toolError("too_large", `${args.path} exceeds maximum modifiable size (${readCap} bytes)`);
        }
        existingBytes = read.bytes;
        preIdentity = {
          dev: opened.stat.dev,
          ino: opened.stat.ino,
          size: BigInt(read.bytes.byteLength),
          sha256: sha256Hex(read.bytes),
          mode: fileModeBits(opened.stat.mode),
        };
      } finally {
        closeSync(opened.fd);
      }
    }

    const outBytes = args.append && existingBytes ? Buffer.concat([existingBytes, data]) : data;
    if (outBytes.byteLength > maxFileBytes) {
      return toolError(
        "too_large",
        isScratch
          ? `Scratch file exceeds ${SCRATCH_FILE_MAX_BYTES} bytes`
          : `File exceeds ${WRITE_MAX_BYTES} bytes`,
      );
    }

    if (isScratch) {
      const existingSize = existingBytes ? existingBytes.byteLength : 0;
      const usage = await auditScratchDir(this.#realScratchDir);
      const violation = scratchAuditViolation(usage);
      if (violation) return violation;
      const relParts = relative(this.#realScratchDir, targetPath).split(sep).filter(Boolean);
      const targetDepth = Math.max(0, relParts.length - 1);
      if (targetDepth > SCRATCH_MAX_DEPTH) {
        return toolError("too_large", `scratchDir exceeds directory depth limit (${SCRATCH_MAX_DEPTH})`);
      }
      let newDirs = 0;
      let curDir = this.#realScratchDir;
      for (let i = 0; i < relParts.length - 1; i++) {
        curDir = join(curDir, relParts[i] as string);
        if (!lstatSync(curDir, { throwIfNoEntry: false })) newDirs++;
      }
      if (usage.dirs + newDirs > SCRATCH_MAX_DIRS) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_MAX_DIRS} directories`);
      }
      const nextFiles = existingBytes ? usage.files : usage.files + 1;
      const nextTotal = usage.bytes - existingSize + outBytes.byteLength;
      if (nextFiles > SCRATCH_MAX_FILES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_MAX_FILES} files`);
      }
      if (nextTotal > SCRATCH_TOTAL_MAX_BYTES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
      }
    }

    const created = !preIdentity;
    const commitExisting =
      !isScratch && preIdentity && existingBytes
        ? this.#journal.prepareExisting({
            realPath: targetPath,
            displayPath: args.path,
            stopRoot: root,
            bytes: existingBytes,
            preIdentity,
          })
        : null;
    const commitCreated =
      !isScratch && !preIdentity
        ? this.#journal.prepareCreated({
            realPath: targetPath,
            displayPath: args.path,
            stopRoot: root,
          })
        : null;

    const checkLive = () => this.#assertLive(callSignal);
    checkLive();
    const createdDirs = ensureParentDirsSafe(root, targetPath, args.path, checkLive);
    let postRev: FileRevision;
    try {
      postRev = atomicWriteFileSafe({
        root,
        targetPath,
        displayPath: args.path,
        bytes: outBytes,
        mode: preIdentity?.mode ?? 0o600,
        expectedRevision: preIdentity ?? undefined,
        expectAbsent: created,
        checkLive,
      });
    } catch (err) {
      // Clean up any empty directories we just created if the write failed or was cancelled.
      for (let i = createdDirs.length - 1; i >= 0; i--) {
        const d = createdDirs[i];
        if (!d) continue;
        rmdirIfEmptySafe(root, d);
      }
      throw err;
    }

    if (commitExisting) commitExisting(postRev);
    if (commitCreated) commitCreated(postRev, createdDirs);
    if (!isScratch) this.#mutated = true;

    const masks = await this.#allMasks();
    return {
      ok: true,
      value: {
        path: maskSecrets(args.path, masks),
        bytes: data.byteLength,
        created,
        scratch: isScratch,
      },
    };
  }

  async #edit(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    const parsed = EditArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid edit args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    const { targetPath, root, isScratch } = this.#resolveTarget(args.path);
    const refused = this.#checkWritePathPolicy(targetPath, args.path, "edit");
    if (refused) return refused;

    const maxBytes = isScratch ? SCRATCH_FILE_MAX_BYTES : WRITE_MAX_BYTES;
    const opened = openRegularFileSafe(root, targetPath, args.path);
    let rawBytes: Buffer;
    let preIdentity: FileRevision;
    try {
      const boundRefused = this.#checkWritePathPolicy(opened.openedPath, args.path, "edit");
      if (boundRefused) return boundRefused;
      if (opened.stat.size > BigInt(maxBytes)) {
        return toolError("too_large", `${args.path} exceeds ${maxBytes} bytes`);
      }
      const read = readBoundedFromFd(opened.fd, maxBytes);
      if (read.truncated) return toolError("too_large", `${args.path} exceeds ${maxBytes} bytes`);
      rawBytes = read.bytes;
      preIdentity = {
        dev: opened.stat.dev,
        ino: opened.stat.ino,
        size: BigInt(rawBytes.byteLength),
        sha256: sha256Hex(rawBytes),
        mode: fileModeBits(opened.stat.mode),
      };
    } finally {
      closeSync(opened.fd);
    }

    const raw = decodeUtf8OrNull(rawBytes);
    if (raw === null) return toolError("bad_request", `${args.path} is a binary file`);

    const masks = await this.#allMasks();
    // Recheck per-call cancellation and deadline immediately after awaiting masks.
    this.#assertLive(callSignal);

    if (hasLoneSurrogate(args.oldText) || hasLoneSurrogate(args.newText)) {
      return toolError(
        "invalid-args",
        "oldText and newText must contain valid Unicode scalar values (no unpaired surrogates)",
      );
    }

    // Run ALL visible match/count/error decisions strictly on the masked text so `edit` can NEVER
    // act as a secret-probing oracle or leak raw match counts.
    const { masked, segments } = maskSecretsWithSpans(raw, masks);
    const matches: { start: number; end: number }[] = [];
    let searchFrom = 0;
    while (searchFrom <= masked.length - args.oldText.length) {
      const idx = masked.indexOf(args.oldText, searchFrom);
      if (idx === -1) break;
      const end = idx + args.oldText.length;
      if (splitsSurrogatePair(masked, idx) || splitsSurrogatePair(masked, end)) {
        searchFrom = idx + 1;
        continue;
      }
      matches.push({ start: idx, end });
      searchFrom = end;
    }

    const safeDisplay = maskSecrets(args.path, masks);
    if (matches.length === 0) return toolError("no_match", `oldText not found in ${safeDisplay}`);
    if (matches.length > 1 && !args.replaceAll) {
      return toolError(
        "ambiguous_match",
        `oldText matched ${matches.length} times in ${safeDisplay}; pass replaceAll: true or provide more context`,
      );
    }

    const selected = args.replaceAll ? matches : [matches[0] as { start: number; end: number }];
    const rawEdits = mapMaskedEditsToPlainRaw(selected, segments);
    if (!rawEdits) {
      return denyError("not_allowed", "Cannot edit text overlapping a masked secret span");
    }
    for (const span of rawEdits) {
      if (splitsSurrogatePair(raw, span.rawStart) || splitsSurrogatePair(raw, span.rawEnd)) {
        return toolError("invalid-args", "Edit boundary cannot split a UTF-16 surrogate pair");
      }
    }

    // Check exact expected UTF-8 byte size BEFORE allocating or encoding the replacement output.
    const oldUtf8Bytes = Buffer.byteLength(args.oldText, "utf8");
    const newUtf8Bytes = Buffer.byteLength(args.newText, "utf8");
    const expectedOutBytes = rawBytes.byteLength + selected.length * (newUtf8Bytes - oldUtf8Bytes);
    if (expectedOutBytes > maxBytes) {
      return toolError("too_large", `Edited file exceeds ${maxBytes} bytes`);
    }

    let scratchUsageBytes = 0;
    if (isScratch) {
      const usage = await auditScratchDir(this.#realScratchDir);
      const violation = scratchAuditViolation(usage);
      if (violation) return violation;
      scratchUsageBytes = usage.bytes;
      if (scratchUsageBytes - rawBytes.byteLength + expectedOutBytes > SCRATCH_TOTAL_MAX_BYTES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
      }
    }

    const parts: string[] = [];
    let cursor = 0;
    for (const span of rawEdits) {
      parts.push(raw.slice(cursor, span.rawStart), args.newText);
      cursor = span.rawEnd;
    }
    parts.push(raw.slice(cursor));
    const outBytes = Buffer.from(parts.join(""), "utf8");
    if (outBytes.byteLength > maxBytes) {
      return toolError("too_large", `Edited file exceeds ${maxBytes} bytes`);
    }
    // Enforce scratch total quota against the actual encoded UTF-8 byte count before committing.
    if (
      isScratch &&
      scratchUsageBytes - rawBytes.byteLength + outBytes.byteLength > SCRATCH_TOTAL_MAX_BYTES
    ) {
      return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
    }

    const commitJournal = isScratch
      ? null
      : this.#journal.prepareExisting({
          realPath: targetPath,
          displayPath: args.path,
          stopRoot: root,
          bytes: rawBytes,
          preIdentity,
        });

    const checkLive = () => this.#assertLive(callSignal);
    checkLive();
    const postRev = atomicWriteFileSafe({
      root,
      targetPath,
      displayPath: args.path,
      bytes: outBytes,
      mode: preIdentity.mode,
      expectedRevision: preIdentity,
      checkLive,
    });
    commitJournal?.(postRev);
    if (!isScratch) this.#mutated = true;

    return {
      ok: true,
      value: {
        path: safeDisplay,
        replacements: selected.length,
        bytes: outBytes.byteLength,
        scratch: isScratch,
      },
    };
  }

  #sandboxMountsForBash(): {
    extraReadable: string[];
    writable: string[];
    denyRead: string[];
    denyWrite: string[];
    scratchWritable: boolean;
  } {
    const denyReadSet = new Set<string>();
    const denyWriteSet = new Set<string>();

    for (const r of this.#anchoredRawPathRules) {
      if (r.action === "deny" || r.action === "ask") {
        const anchored = resolve(r.anchoredNative);
        denyReadSet.add(anchored);
        denyWriteSet.add(anchored);
        const canonical = realOrSelf(anchored);
        denyReadSet.add(canonical);
        denyWriteSet.add(canonical);
      }
    }

    const workspaceRoots = this.#allowedRoots();
    const wholeGitFolders = this.#ctx.access.foldersFor(this.#ctx.agent);
    const writableSet = new Set<string>();

    if (this.#anchoredPolicy.mode === "manual") {
      // In manual mode, workspace roots stay READ-ONLY in the OS sandbox; ONLY verified canonical
      // non-symlink directories strictly inside an authorized root that pass escalation checks and
      // re-pass `judgePath` on their canonical path become writable.
      for (const r of this.#anchoredRawPathRules) {
        if (r.action !== "allow") continue;
        const lexical = resolve(r.anchoredNative);
        const ownerRoot = workspaceRoots.find((root) => inside(lexical, root));
        if (!ownerRoot) continue;
        let canonical: string;
        try {
          canonical = verifyDirectorySafe(ownerRoot, lexical, r.rawPrefix);
        } catch {
          // Non-existent, non-directory, or symlinked path: never widen writable mounts.
          continue;
        }
        if (canonical !== lexical) continue;
        if (!workspaceRoots.some((root) => inside(canonical, root))) continue;
        if (protectedPath(canonical, wholeGitFolders)) continue;
        if (this.#judgeCanonicalPath(canonical).kind !== "run") continue;
        writableSet.add(canonical);
      }
    } else {
      for (const root of workspaceRoots) {
        if (this.#judgeCanonicalPath(root).kind === "run") {
          writableSet.add(root);
        }
      }
    }

    const scratchRuleBlocked = this.#isRuleBlocked(this.#realScratchDir);
    const extraReadable = scratchRuleBlocked ? [] : [this.#realScratchDir];
    const scratchWritable = !scratchRuleBlocked;
    if (scratchWritable) {
      writableSet.add(this.#realScratchDir);
    } else {
      denyReadSet.add(this.#realScratchDir);
      denyWriteSet.add(this.#realScratchDir);
    }

    return {
      extraReadable,
      writable: [...writableSet],
      denyRead: [...denyReadSet],
      denyWrite: [...denyWriteSet],
      scratchWritable,
    };
  }

  async #bash(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    this.#ctx.access.requireTool("commands");
    const parsed = BashArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid bash args");
    const args = parsed.data;
    this.#assertLive(callSignal);

    // Enforce Vanr's real command policy (`judgeCommand`): fail closed on BOTH `deny` AND `ask`.
    const verdict = judgeCommand(args.command, this.#effectivePolicy);
    if (verdict.kind === "deny") return denyError("policy_denied", explainDenied(verdict));
    if (verdict.kind === "ask") return denyError("approval_required", explainAsk(verdict, "bash"));

    // Require live OS sandbox isolation unconditionally (never inherit direct-tool sandbox-off fallback).
    const sbStatus = this.#ctx.sandbox.status();
    if (!isolated(sbStatus)) {
      const reason = sbStatus.reason ?? "Live OS sandbox is unavailable in this environment";
      return denyError("sandbox_not_ready", `Code Mode bash requires live OS sandbox isolation (${reason})`);
    }

    let resolvedCwd: string | undefined;
    if (args.cwd !== undefined) {
      const target = this.#resolveTarget(args.cwd);
      const verifiedDir = verifyDirectorySafe(target.root, target.targetPath, args.cwd);
      const refused = this.#checkReadPathPolicy(verifiedDir);
      if (refused) return refused;
      resolvedCwd = verifiedDir;
    } else {
      const verifiedRoot = verifyDirectorySafe(this.#agentRoot, this.#agentRoot, ".");
      const refused = this.#checkReadPathPolicy(verifiedRoot);
      if (refused) return refused;
    }

    const mounts = this.#sandboxMountsForBash();
    const preAudit = await auditScratchDir(this.#realScratchDir);
    if (preAudit.auditError) {
      resetScratchDir(this.#realScratchDir);
      return toolError("tool-error", preAudit.auditError);
    }
    if (preAudit.illegalEntry) {
      resetScratchDir(this.#realScratchDir);
      return denyError(
        "not_allowed",
        `Disallowed scratch entry (${preAudit.illegalEntry}); scratchDir reset`,
      );
    }
    const preViolation = scratchAuditViolation(preAudit);
    if (preViolation) return preViolation;

    const remainingMs = this.#deadlineMs - Date.now();
    if (remainingMs <= 0) return toolError("timeout", "No time remaining for bash command");
    const maxSec = Math.max(1, Math.ceil(remainingMs / 1000));
    const timeoutSeconds = Math.min(args.timeoutSeconds ?? maxSec, maxSec);

    // Record bash execution BEFORE spawning so rollback boundaries remain accurate even if bash fails or aborts.
    this.#journal.recordBash();
    this.#mutated = true;
    this.#readExternal = true;

    const linked = linkSignals(this.#ctx.signal, callSignal);
    try {
      this.#assertLive(callSignal);
      const execCtx: OpContext = {
        ...this.#ctx,
        signal: linked.signal,
        onOutput: undefined,
        onTerminal: undefined,
      };
      const res = await execOp(execCtx, {
        command: args.command,
        cwd: resolvedCwd,
        timeoutSeconds,
        network: this.#network,
        killGraceMs: BASH_KILL_GRACE_MS,
        requireSandbox: true,
        extraReadable: mounts.extraReadable,
        writable: mounts.writable,
        denyRead: mounts.denyRead,
        denyWrite: mounts.denyWrite,
        tmpDir: mounts.scratchWritable ? this.#realScratchDir : undefined,
      });

      // Enforce per-run scratchDir scope, directory/depth/size/file/type limits, and fail-closed audit.
      const postAudit = await auditScratchDir(this.#realScratchDir);
      if (postAudit.auditError) {
        resetScratchDir(this.#realScratchDir);
        return denyError(
          "not_allowed",
          `bash left scratchDir in an uninspectable state (${postAudit.auditError}); scratchDir reset`,
        );
      }
      if (postAudit.illegalEntry) {
        resetScratchDir(this.#realScratchDir);
        return denyError(
          "not_allowed",
          `bash created disallowed entry inside scratchDir (${postAudit.illegalEntry}); scratchDir reset`,
        );
      }
      if (postAudit.dirs > SCRATCH_MAX_DIRS) {
        resetScratchDir(this.#realScratchDir);
        return toolError(
          "too_large",
          `bash exceeded scratchDir directory limit (${SCRATCH_MAX_DIRS} directories); scratchDir reset`,
        );
      }
      if (postAudit.maxDepth > SCRATCH_MAX_DEPTH) {
        resetScratchDir(this.#realScratchDir);
        return toolError(
          "too_large",
          `bash exceeded scratchDir directory depth limit (${SCRATCH_MAX_DEPTH}); scratchDir reset`,
        );
      }
      if (postAudit.maxFileBytes > SCRATCH_FILE_MAX_BYTES) {
        resetScratchDir(this.#realScratchDir);
        return toolError(
          "too_large",
          `bash exceeded scratchDir per-file limit (${SCRATCH_FILE_MAX_BYTES} bytes); scratchDir reset`,
        );
      }
      if (postAudit.files > SCRATCH_MAX_FILES) {
        resetScratchDir(this.#realScratchDir);
        return toolError(
          "too_large",
          `bash exceeded scratchDir file count limit (${SCRATCH_MAX_FILES} files); scratchDir reset`,
        );
      }
      if (postAudit.bytes > SCRATCH_TOTAL_MAX_BYTES) {
        resetScratchDir(this.#realScratchDir);
        return toolError(
          "too_large",
          `bash exceeded scratchDir total limit (${SCRATCH_TOTAL_MAX_BYTES} bytes); scratchDir reset`,
        );
      }

      for (const host of res.blocked) this.#blockedHosts.add(host);
      // Mask again with ALL known runner secrets BEFORE truncating and BEFORE returning into QuickJS memory.
      const masks = await this.#allMasks();
      const stdout = maskBoundedText(res.stdout, masks, BASH_STDOUT_MAX);
      const stderr = maskBoundedText(res.stderr, masks, BASH_STDERR_MAX);
      return {
        ok: true,
        value: {
          exitCode: res.exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: res.truncated || stdout.cut || stderr.cut,
          timedOut: res.timedOut,
          durationMs: res.durationMs,
          blocked: res.blocked,
        },
      };
    } finally {
      linked.cleanup();
    }
  }

  #undo(callSignal: AbortSignal): CallReply {
    const masks = this.#masks();
    const res = this.#journal.undo(
      () => this.#ctx.signal.aborted || callSignal.aborted || Date.now() >= this.#deadlineMs,
    );
    return {
      ok: true,
      value: {
        ...res,
        reverted: res.reverted.map((step) => ({ ...step, path: maskSecrets(step.path, masks) })),
        skipped: res.skipped.map((c) => ({
          ...c,
          path: maskSecrets(c.path, masks),
          message: maskSecrets(c.message, masks),
        })),
        rollbackBoundary: {
          ...res.rollbackBoundary,
          note: maskSecrets(res.rollbackBoundary.note, masks),
        },
      },
    };
  }
}

/**
 * Maps sorted, non-overlapping matched ranges in the masked text back to their exact raw source
 * ranges in a single O(N + M) two-pointer pass, returning `null` if ANY match overlaps a masked
 * secret span (or straddles across a secret span boundary).
 */
function mapMaskedEditsToPlainRaw(
  matches: readonly { start: number; end: number }[],
  segments: readonly MaskedSpanSegment[],
): { rawStart: number; rawEnd: number }[] | null {
  const mapped: { rawStart: number; rawEnd: number }[] = [];
  let segIdx = 0;
  for (const m of matches) {
    while (segIdx < segments.length && (segments[segIdx] as MaskedSpanSegment).maskedEnd <= m.start) {
      segIdx++;
    }
    const seg = segments[segIdx];
    if (!seg || m.end <= seg.maskedStart) return null;
    if (seg.kind === "secret") return null;
    if (m.start < seg.maskedStart || m.end > seg.maskedEnd) return null;
    mapped.push({
      rawStart: seg.rawStart + (m.start - seg.maskedStart),
      rawEnd: seg.rawStart + (m.end - seg.maskedStart),
    });
  }
  return mapped;
}

export { compileGlob, compileSafeRegex, compileSafeRegexMatcher };
