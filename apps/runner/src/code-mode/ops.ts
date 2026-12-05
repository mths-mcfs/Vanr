// Local workspace operations for Runner Local Code Mode (`read`, `grep`, `glob`, `edit`, `write`, `bash`, `undo`).
// Every operation routes through Vanr's real runner access checks, `judgePath` / `judgeCommand` approval policies,
// `protectedPath` escalation guards, `bubblewrap`/`seatbelt` OS sandbox (`execOp`), `FileJournal`, and `StreamMasker`.

import {
  closeSync,
  constants,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ApprovalPolicy, judgeCommand, judgePath, type Verdict } from "@vanr/engine/command-policy";
import type { ApprovalPolicyFrame, NetworkPolicyFrame } from "@vanr/engine/runner-protocol";
import { cutText } from "@vanr/engine/text";
import { z } from "zod";
import { inside, protectedPath, RunnerError, real } from "../access";
import { execOp, type OpContext } from "../ops";
import { maskBytesPrefix, maskSecrets, StreamMasker } from "../secrets";
import { FileJournal } from "./journal";
import type { CallReply, RunnerCodeTool } from "./protocol";

const READ_DEFAULT_BYTES = 128 * 1024;
const READ_MAX_BYTES = 512 * 1024;
const READ_MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const READ_DEFAULT_LINES = 2_000;
const READ_MAX_LINES = 5_000;
const WRITE_MAX_BYTES = 2 * 1024 * 1024;
const SCRATCH_FILE_MAX_BYTES = 1024 * 1024;
const SCRATCH_TOTAL_MAX_BYTES = 10 * 1024 * 1024;
const SCRATCH_MAX_FILES = 200;
const GLOB_WALK_MAX = 20_000;
const GLOB_DEFAULT_RESULTS = 200;
const GLOB_MAX_RESULTS = 1_000;
const GREP_MAX_FILES = 2_000;
const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const GREP_DEFAULT_MATCHES = 100;
const GREP_MAX_MATCHES = 500;
const GREP_LINE_MAX_CHARS = 500;
const BASH_STDOUT_MAX = 64 * 1024;
const BASH_STDERR_MAX = 32 * 1024;
const BASH_KILL_GRACE_MS = 250;
const MAX_PATTERN_CHARS = 300;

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

const looksBinary = (buf: Buffer): boolean => {
  if (buf.includes(0)) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return false;
  } catch {
    return true;
  }
};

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

/** Expands a single-level `{a,b}` brace group into concrete patterns (bounded to avoid blowup). */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1) return [pattern];
  const head = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const tail = pattern.slice(close + 1);
  const alts = body.split(",");
  if (alts.length <= 1 || alts.length > 20) return [pattern];
  return alts.map((a) => `${head}${a}${tail}`);
}

/** Compiles a POSIX-like glob pattern (`**`, `*`, `?`, `[abc]`, `{a,b}`) safely without ReDoS. */
export function compileGlob(pattern: string): (relPosix: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  const variants = expandBraces(normalized);
  const regexes = variants.map((raw) => {
    // Collapse repeated `**` segments to avoid quadratic backtracking.
    const collapsed = raw.replace(/\*{2,}/g, "**").replace(/(\*\*\/)+/g, "**/");
    let src = "^";
    let i = 0;
    while (i < collapsed.length) {
      const ch = collapsed[i] as string;
      if (ch === "*") {
        if (collapsed[i + 1] === "*") {
          if (collapsed[i + 2] === "/") {
            src += "(?:.*/)?";
            i += 3;
          } else {
            src += ".*";
            i += 2;
          }
        } else {
          src += "[^/]*";
          i += 1;
        }
      } else if (ch === "?") {
        src += "[^/]";
        i += 1;
      } else if (ch === "[") {
        const end = collapsed.indexOf("]", i + 1);
        if (end !== -1 && end > i + 1) {
          let cls = collapsed.slice(i + 1, end);
          if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
          src += `[${cls.replace(/\\/g, "\\\\")}]`;
          i = end + 1;
        } else {
          src += "\\[";
          i += 1;
        }
      } else {
        src += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        i += 1;
      }
    }
    src += "$";
    return new RegExp(src);
  });
  return (relPosix: string) => regexes.some((re) => re.test(relPosix));
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function readPrefix(
  path: string,
  maxBytes: number,
): { bytes: Buffer; truncatedByRead: boolean; size: number } {
  const st = statSync(path);
  const toRead = Math.min(st.size, maxBytes);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      bytes: offset === toRead ? buf : buf.subarray(0, offset),
      truncatedByRead: st.size > maxBytes,
      size: st.size,
    };
  } finally {
    closeSync(fd);
  }
}

function measureScratchDir(root: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const queue = [root];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, String(e.name));
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        queue.push(full);
      } else if (e.isFile()) {
        files++;
        try {
          bytes += lstatSync(full).size;
        } catch {
          // ignore race
        }
      }
    }
  }
  return { bytes, files };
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

export interface RunnerCodeHostOptions {
  readonly ctx: OpContext;
  readonly policy?: ApprovalPolicyFrame;
  readonly network?: NetworkPolicyFrame;
  readonly scratchDir: string;
  readonly deadlineMs: number;
  readonly masks: () => [string, string][];
}

/**
 * Host dispatcher for a single Runner Local Code Mode execution.
 * Runs inside the runner host process and serves FIFO-serialized calls from the QuickJS child.
 */
export class RunnerCodeHost {
  readonly #ctx: OpContext;
  readonly #agentRoot: string;
  readonly #realScratchDir: string;
  readonly #effectivePolicy: ApprovalPolicy;
  readonly #anchoredPolicy: ApprovalPolicy;
  readonly #network: NetworkPolicyFrame;
  readonly #deadlineMs: number;
  readonly #masks: () => [string, string][];
  readonly #journal = new FileJournal();
  readonly #blockedHosts = new Set<string>();
  #readExternal = false;
  #mutated = false;

  constructor(opts: RunnerCodeHostOptions) {
    this.#ctx = opts.ctx;
    this.#agentRoot = opts.ctx.access.agentRoot(opts.ctx.agent);
    this.#realScratchDir = real(opts.scratchDir);
    // Never trust a caller claiming sandboxed=true when the runner's actual sandbox is off or unavailable.
    const runnerSandboxed = opts.ctx.sandbox.status().state === "on";
    this.#effectivePolicy = {
      mode: opts.policy?.mode ?? "manual",
      rules: opts.policy?.rules ?? [],
      sandboxed: (opts.policy?.sandboxed ?? runnerSandboxed) && runnerSandboxed,
    };
    const anchor = (p: string) =>
      isAbsolute(p) ? resolve(p) : resolve(this.#agentRoot, p.replace(/^\/?workspace\//, ""));
    this.#anchoredPolicy = {
      ...this.#effectivePolicy,
      rules: this.#effectivePolicy.rules.map((r) =>
        r.kind === "path" ? { ...r, prefix: anchor(r.prefix) } : r,
      ),
    };
    this.#network = opts.network ?? NO_NETWORK;
    this.#deadlineMs = opts.deadlineMs;
    this.#masks = opts.masks;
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
    if (this.#ctx.signal.aborted || callSignal.aborted) {
      return toolError("cancelled", "the run was stopped");
    }
    if (Date.now() >= this.#deadlineMs) {
      return toolError("timeout", "the script exceeded its wall-clock deadline");
    }
    try {
      this.#ctx.access.requireActive();
      switch (tool) {
        case "read":
          return await this.#read(rawArgs);
        case "glob":
          return await this.#glob(rawArgs);
        case "grep":
          return await this.#grep(rawArgs);
        case "write":
          return this.#write(rawArgs);
        case "edit":
          return await this.#edit(rawArgs);
        case "bash":
          return await this.#bash(rawArgs, callSignal);
        case "undo":
          return this.#undo();
      }
    } catch (err) {
      return this.#fromError(err);
    }
  }

  #fromError(err: unknown): CallReply {
    const masks = this.#masks();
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

  #checkReadPathPolicy(resolvedPath: string): CallReply | null {
    if (this.#secretFileSet().has(resolvedPath)) {
      return denyError("not_allowed", "Secret files are not readable by agents");
    }
    const verdict = judgePath(resolvedPath, this.#anchoredPolicy);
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
    const verdict = judgePath(resolvedPath, this.#anchoredPolicy);
    if (verdict.kind === "deny") return denyError("policy_denied", explainDenied(verdict));
    if (this.#isScratchPath(resolvedPath)) return null;
    if (verdict.kind === "ask") return denyError("approval_required", explainAsk(verdict, action));
    return null;
  }

  #allowedRoots(): string[] {
    return [this.#agentRoot, ...this.#ctx.access.foldersFor(this.#ctx.agent)];
  }

  #walkFiles(
    baseDir: string,
    opts: { includeScratch: boolean; skipNodeModules: boolean; maxEntries: number },
  ): { files: { full: string; relPosix: string }[]; truncated: boolean } {
    const allowed = this.#allowedRoots();
    const secrets = this.#secretFileSet();
    const out: { full: string; relPosix: string }[] = [];
    const visitedDirs = new Set<string>();
    const queue: string[] = [baseDir];
    let seen = 0;
    let truncated = false;

    const dirKey = (p: string): string | null => {
      try {
        const st = statSync(p, { bigint: true });
        return `${st.dev}:${st.ino}`;
      } catch {
        return null;
      }
    };
    const rootKey = dirKey(baseDir);
    if (rootKey) visitedDirs.add(rootKey);

    while (queue.length > 0) {
      const dir = queue.shift() as string;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      for (const e of entries) {
        seen++;
        if (seen > opts.maxEntries) {
          truncated = true;
          return { files: out, truncated };
        }
        const name = String(e.name);
        if (opts.skipNodeModules && name === "node_modules") continue;
        if (name === ".git") continue;
        const full = join(dir, name);
        let resolved: string;
        try {
          resolved = e.isSymbolicLink() ? real(full) : full;
        } catch {
          // Broken symlink: skip cleanly.
          continue;
        }
        // Reject symlinks escaping allowed folders.
        if (!allowed.some((root) => inside(resolved, root))) continue;
        if (!opts.includeScratch && inside(resolved, this.#realScratchDir)) continue;
        if (secrets.has(resolved)) continue;
        if (this.#checkReadPathPolicy(resolved)) continue;

        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(resolved);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          const key = dirKey(resolved);
          if (!key || visitedDirs.has(key)) continue;
          visitedDirs.add(key);
          queue.push(resolved);
        } else if (st.isFile()) {
          const rel = toPosix(relative(baseDir, full));
          out.push({ full: resolved, relPosix: rel });
        }
      }
    }
    return { files: out, truncated };
  }

  async #read(rawArgs: unknown): Promise<CallReply> {
    const parsed = ReadArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid read args");
    const args = parsed.data;
    const resolved = this.#ctx.access.resolve(this.#ctx.agent, args.path);
    const refused = this.#checkReadPathPolicy(resolved);
    if (refused) return refused;
    if (!existsSync(resolved)) return toolError("not_found", `${args.path} does not exist`);
    const st = statSync(resolved);
    if (!st.isFile()) return toolError("bad_request", `${args.path} is not a file`);
    const maxBytes = Math.min(args.maxBytes ?? READ_DEFAULT_BYTES, READ_MAX_BYTES);
    const masks = await this.#allMasks();
    const { bytes: rawBytes, truncatedByRead, size } = readPrefix(resolved, READ_MAX_SOURCE_BYTES);
    if (looksBinary(rawBytes)) {
      if (!this.#isScratchPath(resolved)) this.#readExternal = true;
      return {
        ok: true,
        value: {
          path: maskSecrets(args.path, masks),
          binary: true,
          content: null,
          totalLines: 0,
          startLine: 1,
          endLine: 0,
          size,
          truncated: truncatedByRead,
        },
      };
    }
    // Mask full file bytes BEFORE slicing lines or truncating to maxBytes.
    const maskedAll = maskBytesPrefix(rawBytes, masks, READ_MAX_SOURCE_BYTES);
    const fullText = maskedAll.bytes.toString("utf8");
    const allLines = fullText.split("\n");
    const startLine = args.startLine ?? 1;
    const maxLines = args.maxLines ?? READ_DEFAULT_LINES;
    const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
    const slicedText = slice.join("\n");
    const linesTruncated = startLine - 1 + slice.length < allLines.length;
    const bounded = maskBoundedText(slicedText, masks, maxBytes);
    if (!this.#isScratchPath(resolved)) this.#readExternal = true;
    return {
      ok: true,
      value: {
        path: maskSecrets(args.path, masks),
        binary: false,
        content: bounded.text,
        totalLines: allLines.length,
        startLine,
        endLine: slice.length === 0 ? startLine - 1 : startLine + slice.length - 1,
        size,
        truncated: truncatedByRead || maskedAll.truncated || linesTruncated || bounded.cut,
      },
    };
  }

  async #glob(rawArgs: unknown): Promise<CallReply> {
    const parsed = GlobArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid glob args");
    const args = parsed.data;
    const baseReq = args.path ?? ".";
    const baseDir = this.#ctx.access.resolve(this.#ctx.agent, baseReq);
    const refused = this.#checkReadPathPolicy(baseDir);
    if (refused) return refused;
    if (!existsSync(baseDir)) return toolError("not_found", `${baseReq} does not exist`);
    if (!statSync(baseDir).isDirectory()) return toolError("bad_request", `${baseReq} is not a folder`);

    const matcher = compileGlob(args.pattern);
    const includeScratch = inside(baseDir, this.#realScratchDir);
    const skipNodeModules = !args.pattern.includes("node_modules");
    const maxResults = args.maxResults ?? GLOB_DEFAULT_RESULTS;
    const walked = this.#walkFiles(baseDir, {
      includeScratch,
      skipNodeModules,
      maxEntries: GLOB_WALK_MAX,
    });
    const masks = await this.#allMasks();
    const matches: string[] = [];
    let truncated = walked.truncated;
    for (const file of walked.files) {
      if (!matcher(file.relPosix)) continue;
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      matches.push(maskSecrets(file.relPosix, masks));
    }
    if (!includeScratch) this.#readExternal = true;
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

  async #grep(rawArgs: unknown): Promise<CallReply> {
    const parsed = GrepArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid grep args");
    const args = parsed.data;
    const targetReq = args.path ?? ".";
    const targetPath = this.#ctx.access.resolve(this.#ctx.agent, targetReq);
    const refused = this.#checkReadPathPolicy(targetPath);
    if (refused) return refused;
    if (!existsSync(targetPath)) return toolError("not_found", `${targetReq} does not exist`);

    let lineMatches: (line: string) => boolean;
    if (args.regex) {
      try {
        const re = new RegExp(args.pattern, args.caseSensitive ? "" : "i");
        lineMatches = (line) => re.test(line);
      } catch (err) {
        return toolError(
          "invalid-args",
          `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      const needle = args.caseSensitive ? args.pattern : args.pattern.toLowerCase();
      lineMatches = (line) => (args.caseSensitive ? line : line.toLowerCase()).includes(needle);
    }

    const st = statSync(targetPath);
    const includeScratch = inside(targetPath, this.#realScratchDir);
    const fileMatcher = args.glob ? compileGlob(args.glob) : null;
    const maxMatches = args.maxMatches ?? GREP_DEFAULT_MATCHES;
    const masks = await this.#allMasks();

    let candidates: { full: string; relPosix: string }[];
    let truncated = false;
    if (st.isFile()) {
      candidates = [{ full: targetPath, relPosix: toPosix(args.path ?? targetPath) }];
    } else if (st.isDirectory()) {
      const walked = this.#walkFiles(targetPath, {
        includeScratch,
        skipNodeModules: !(args.glob?.includes("node_modules") ?? false),
        maxEntries: GLOB_WALK_MAX,
      });
      truncated = walked.truncated;
      candidates = fileMatcher ? walked.files.filter((f) => fileMatcher(f.relPosix)) : walked.files;
    } else {
      return toolError("bad_request", `${targetReq} is not a file or folder`);
    }

    const matches: { path: string; line: number; text: string }[] = [];
    let filesSearched = 0;

    for (const file of candidates) {
      if (filesSearched >= GREP_MAX_FILES) {
        truncated = true;
        break;
      }
      let fileBytes: Buffer;
      try {
        const fStat = statSync(file.full);
        if (fStat.size > GREP_MAX_FILE_BYTES) continue;
        fileBytes = readPrefix(file.full, GREP_MAX_FILE_BYTES).bytes;
      } catch {
        continue;
      }
      if (looksBinary(fileBytes)) continue;
      filesSearched++;
      // Mask BEFORE matching so `grep` can NEVER be used as an oracle to discover secret characters.
      const masked = maskBytesPrefix(fileBytes, masks, GREP_MAX_FILE_BYTES).bytes.toString("utf8");
      const lines = masked.split("\n");
      const safePath = maskSecrets(file.relPosix, masks);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (!lineMatches(line)) continue;
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
        const boundedLine = maskBoundedText(line, masks, GREP_LINE_MAX_CHARS);
        matches.push({ path: safePath, line: i + 1, text: boundedLine.text });
      }
      if (matches.length >= maxMatches && truncated) break;
    }

    if (!includeScratch) this.#readExternal = true;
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

  #stopRootFor(resolvedPath: string): string {
    for (const root of this.#allowedRoots()) {
      if (inside(resolvedPath, root)) return root;
    }
    return this.#agentRoot;
  }

  #write(rawArgs: unknown): CallReply {
    const parsed = WriteArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid write args");
    const args = parsed.data;
    const resolved = this.#ctx.access.resolve(this.#ctx.agent, args.path);
    const refused = this.#checkWritePathPolicy(resolved, args.path, "write");
    if (refused) return refused;
    const existingStat = lstatSync(resolved, { throwIfNoEntry: false });
    if (existingStat?.isSymbolicLink()) return denyError("not_allowed", "Cannot write through a symlink");
    if (existingStat?.isDirectory()) return toolError("bad_request", `${args.path} is a folder`);

    const data =
      args.encoding === "base64" ? Buffer.from(args.content, "base64") : Buffer.from(args.content, "utf8");
    const isScratch = this.#isScratchPath(resolved);

    if (isScratch) {
      const existingSize = existingStat?.isFile() ? existingStat.size : 0;
      const nextSize = args.append ? existingSize + data.byteLength : data.byteLength;
      if (nextSize > SCRATCH_FILE_MAX_BYTES) {
        return toolError("too_large", `Scratch file exceeds ${SCRATCH_FILE_MAX_BYTES} bytes`);
      }
      const usage = measureScratchDir(this.#realScratchDir);
      const nextFiles = existingStat ? usage.files : usage.files + 1;
      const nextTotal = usage.bytes - existingSize + nextSize;
      if (nextFiles > SCRATCH_MAX_FILES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_MAX_FILES} files`);
      }
      if (nextTotal > SCRATCH_TOTAL_MAX_BYTES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
      }
    } else if (data.byteLength > WRITE_MAX_BYTES) {
      return toolError("too_large", `File exceeds ${WRITE_MAX_BYTES} bytes`);
    }

    const created = !existingStat;
    const commitJournal = isScratch
      ? () => {}
      : this.#journal.prepare(resolved, args.path, this.#stopRootFor(resolved));

    mkdirSync(dirname(resolved), { recursive: true });
    if (this.#ctx.signal.aborted) return toolError("cancelled", "Canceled");

    const fd = openSync(
      resolved,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        (args.append ? constants.O_APPEND : constants.O_TRUNC),
    );
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    commitJournal();
    if (!isScratch) this.#mutated = true;
    const masks = this.#masks();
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

  async #edit(rawArgs: unknown): Promise<CallReply> {
    const parsed = EditArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid edit args");
    const args = parsed.data;
    const resolved = this.#ctx.access.resolve(this.#ctx.agent, args.path);
    const refused = this.#checkWritePathPolicy(resolved, args.path, "edit");
    if (refused) return refused;
    const existingStat = lstatSync(resolved, { throwIfNoEntry: false });
    if (!existingStat) return toolError("not_found", `${args.path} does not exist`);
    if (existingStat.isSymbolicLink()) return denyError("not_allowed", "Cannot edit through a symlink");
    if (!existingStat.isFile()) return toolError("bad_request", `${args.path} is not a file`);
    const isScratch = this.#isScratchPath(resolved);
    const maxBytes = isScratch ? SCRATCH_FILE_MAX_BYTES : WRITE_MAX_BYTES;
    if (existingStat.size > maxBytes) return toolError("too_large", `${args.path} exceeds ${maxBytes} bytes`);

    const rawBytes = readFileSync(resolved);
    if (looksBinary(rawBytes)) return toolError("bad_request", `${args.path} is a binary file`);
    const raw = rawBytes.toString("utf8");

    // Prevent `edit` from acting as a secret-probing oracle when a file contains a known secret.
    const masks = await this.#allMasks();
    if (masks.length > 0) {
      const masked = maskSecrets(raw, masks);
      if (masked !== raw && !masked.includes(args.oldText) && raw.includes(args.oldText)) {
        return denyError("not_allowed", "Cannot match or replace text overlapping a secret value");
      }
    }

    const parts = raw.split(args.oldText);
    const count = parts.length - 1;
    if (count === 0) return toolError("no_match", `oldText not found in ${maskSecrets(args.path, masks)}`);
    if (count > 1 && !args.replaceAll) {
      return toolError(
        "ambiguous_match",
        `oldText matched ${count} times in ${maskSecrets(args.path, masks)}; pass replaceAll: true or provide more context`,
      );
    }

    const updated = args.replaceAll
      ? parts.join(args.newText)
      : `${parts[0]}${args.newText}${parts.slice(1).join(args.oldText)}`;
    const outBytes = Buffer.from(updated, "utf8");
    if (outBytes.byteLength > maxBytes)
      return toolError("too_large", `Edited file exceeds ${maxBytes} bytes`);

    if (isScratch) {
      const usage = measureScratchDir(this.#realScratchDir);
      if (usage.bytes - existingStat.size + outBytes.byteLength > SCRATCH_TOTAL_MAX_BYTES) {
        return toolError("too_large", `scratchDir exceeds ${SCRATCH_TOTAL_MAX_BYTES} bytes`);
      }
    }

    const commitJournal = isScratch
      ? () => {}
      : this.#journal.prepare(resolved, args.path, this.#stopRootFor(resolved));

    if (this.#ctx.signal.aborted) return toolError("cancelled", "Canceled");
    const fd = openSync(resolved, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      writeFileSync(fd, outBytes);
    } finally {
      closeSync(fd);
    }
    commitJournal();
    if (!isScratch) this.#mutated = true;
    return {
      ok: true,
      value: {
        path: maskSecrets(args.path, masks),
        replacements: args.replaceAll ? count : 1,
        bytes: outBytes.byteLength,
        scratch: isScratch,
      },
    };
  }

  async #bash(rawArgs: unknown, callSignal: AbortSignal): Promise<CallReply> {
    this.#ctx.access.requireTool("commands");
    const parsed = BashArgs.safeParse(rawArgs);
    if (!parsed.success)
      return toolError("invalid-args", parsed.error.issues[0]?.message ?? "Invalid bash args");
    const args = parsed.data;

    // Enforce Vanr's real command policy (`judgeCommand`): fail closed on BOTH `deny` AND `ask`!
    const verdict = judgeCommand(args.command, this.#effectivePolicy);
    if (verdict.kind === "deny") return denyError("policy_denied", explainDenied(verdict));
    if (verdict.kind === "ask") return denyError("approval_required", explainAsk(verdict, "bash"));

    let resolvedCwd: string | undefined;
    if (args.cwd !== undefined) {
      resolvedCwd = this.#ctx.access.resolve(this.#ctx.agent, args.cwd);
      const refused = this.#checkReadPathPolicy(resolvedCwd);
      if (refused) return refused;
      if (!existsSync(resolvedCwd)) return toolError("not_found", `${args.cwd} does not exist`);
      if (!statSync(resolvedCwd).isDirectory())
        return toolError("bad_request", `${args.cwd} is not a folder`);
    }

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
      });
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

  #undo(): CallReply {
    const masks = this.#masks();
    const res = this.#journal.undo();
    return {
      ok: true,
      value: {
        ...res,
        reverted: res.reverted.map((step) => ({ ...step, path: maskSecrets(step.path, masks) })),
      },
    };
  }
}
