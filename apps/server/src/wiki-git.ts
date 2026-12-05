// Manual, admin-only, ACL-bound, SSRF-guarded Wiki Git Sync using isomorphic-git (MIT).
//
// Design invariants (D5-3):
// - Workspace admins (`configure`) ONLY can read/write config, credentials, and trigger sync.
// - Manual trigger ONLY (no background polling, no auto-push on page edit).
// - ACL-bound: ONLY exports workspace-wide pages (`access IS NULL`). Private and channel-restricted
//   pages are never exported, and incoming pulls never overwrite or expose restricted pages.
// - Encrypted credential storage with ZERO DB migrations: reuses `connections` (`connector = "wiki_git"`)
//   with AES-256-GCM sealing (`createSealer(authSecret, "wiki-git")`). Raw PATs/tokens are never returned
//   in API responses, error messages, or logs.
// - SSRF-guarded custom `isomorphic-git` `HttpClient` routed strictly through `guardedFetch`
//   (`integrations/net.ts` + `packages/engine/src/net-address.ts`), blocking private/loopback/link-local/
//   CGNAT/ULA/metadata IPs, plaintext HTTP, DNS rebinding, and redirects to blocked targets.
//   Production defaults NEVER weaken; tests inject an explicit transport/policy only via DI overrides.
// - Strict bounds & 3-way conflict safety: virtual in-memory bounded FS (no host FS escapes or symlinks),
//   per-workspace atomic sync lock, explicit conflict reporting preserving both local and remote versions.

import { createHash } from "node:crypto";
import type {
  ActorRef,
  WikiGitConfig,
  WikiGitConfigInput,
  WikiGitConflict,
  WikiGitSyncInput,
  WikiGitSyncResult,
  WikiGitSyncSummary,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import type { PropDef, Props } from "@vanr/engine/props";
import { createSealer, type Sealer } from "@vanr/engine/seal";
import { formatFrontmatter, splitFrontmatter, vaultMeta } from "@vanr/engine/wiki/frontmatter";
import { bodyTags } from "@vanr/engine/wiki/links";
import { merge3 } from "@vanr/engine/wiki/merge";
import { frontmatterToProps, propsToFrontmatter } from "@vanr/engine/wiki/props-vault";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { deflateSync, inflateSync } from "fflate";
import git, {
  type GitHttpRequest,
  type GitHttpResponse,
  type HttpClient,
  type TreeEntry,
} from "isomorphic-git";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "./context";
import { badRequest, forbidden, HttpError } from "./http";
import { checkServerUrl, guardedFetch, type NetPolicy, parseServerUrl } from "./integrations/net";
import { outsideText } from "./integrations/outside-text";
import { log } from "./logger";
import {
  createPages,
  MAX_BODY,
  memberLock,
  type NewPage,
  normalizeFolder,
  propSchemaOf,
  rejectNul,
  savePage,
  savePropSchema,
  TITLE_BREAKS_LINK,
  trashPage,
  type WikiRow,
} from "./wiki";
import { checkLinks } from "./wiki-links";

const { connections, knowledgePages } = schema;

/** Internal connector key in `connections` (filtered out from MCP connector listings & agent grants). */
export const WIKI_GIT_CONNECTOR = "wiki_git" as const;

const rowIdFor = (workspaceId: string) => `wiki_git:${workspaceId}`;

/** Hard resource and safety limits for Wiki Git Sync. */
export const WIKI_GIT_LIMITS = {
  /** Total virtual FS + packfile transfer cap per sync (20 MiB). */
  maxRepoBytes: 20 * 1024 * 1024,
  /** Maximum bytes for a single markdown blob (1 MiB). */
  maxBlobBytes: 1 * 1024 * 1024,
  /** Maximum markdown files synced per workspace repository. */
  maxFiles: 500,
  /** Maximum canonical relative path length in characters. */
  maxPathLength: 240,
  /** Maximum folder nesting depth. */
  maxDepth: 10,
  /** Maximum stored conflict content preview characters per side. */
  maxConflictContentChars: 100_000,
  /** Maximum conflicts persisted in lastSync summary. */
  maxConflicts: 100,
  /** End-to-end sync timeout & lease expiry (60 s). */
  timeoutMs: 60_000,
} as const;

export type WikiGitLimits = {
  maxRepoBytes: number;
  maxBlobBytes: number;
  maxFiles: number;
  maxPathLength: number;
  maxDepth: number;
  maxConflictContentChars: number;
  maxConflicts: number;
  timeoutMs: number;
};

/**
 * Production network policy for Wiki Git Sync: HTTPS only, public IPs only.
 * Never weakened by selfhost env defaults; tests inject explicit overrides via `WikiGitTestOverrides`.
 */
export const DEFAULT_GIT_NET_POLICY: NetPolicy = {
  allowPrivate: false,
  allowPlaintext: false,
};

/** Explicit test-only dependency injection hooks (production routes never pass this). */
export interface WikiGitTestOverrides {
  httpClient?: HttpClient;
  netPolicy?: NetPolicy;
  limits?: Partial<WikiGitLimits>;
}

interface ManifestEntry {
  pageId: string;
  slug: string;
  sha256: string;
  /** SHA-256 of Vanr's rendered markdown at last convergence (prevents false YAML-formatting diffs). */
  localSha256: string;
  /** SHA-256 of the remote repository file at last convergence. */
  remoteSha256: string;
  /** Deflated base64 of the canonical markdown+frontmatter at last convergence (3-way merge base). */
  contentDeflated: string;
}

interface StoredWikiGitSecret {
  v: 1;
  token: string | null;
  username: string | null;
  branch: string;
  baseDir: string;
  lastCommitSha: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastSync: WikiGitSyncSummary | null;
  manifest: Record<string, ManifestEntry>;
}

const storedConflictSchema = z.object({
  kind: z.enum(["content", "delete_modify", "restricted_collision"]),
  localContent: z.string().nullable(),
  path: z.string(),
  remoteContent: z.string().nullable(),
  slug: z.string().nullable(),
  title: z.string(),
});

const storedSummarySchema = z.object({
  at: z.string(),
  commitSha: z.string().nullable(),
  conflicts: z.array(storedConflictSchema),
  created: z.number().int().min(0),
  deleted: z.number().int().min(0),
  pushed: z.number().int().min(0),
  skippedRestricted: z.number().int().min(0),
  status: z.enum(["conflict", "error", "ok"]),
  updated: z.number().int().min(0),
});

const storedSecretSchema = z.object({
  v: z.literal(1),
  token: z.string().nullable(),
  username: z.string().nullable(),
  branch: z.string(),
  baseDir: z.string(),
  lastCommitSha: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastSync: storedSummarySchema.nullable(),
  manifest: z.record(
    z.string(),
    z.object({
      pageId: z.string(),
      slug: z.string(),
      sha256: z.string(),
      localSha256: z.string().optional(),
      remoteSha256: z.string().optional(),
      contentDeflated: z.string(),
    }),
  ),
});

const sealers = new Map<string, Sealer>();
function gitSealer(deps: Pick<AppDeps, "config">): Sealer {
  let s = sealers.get(deps.config.authSecret);
  if (!s) {
    s = createSealer(deps.config.authSecret, "wiki-git");
    sealers.set(deps.config.authSecret, s);
  }
  return s;
}

const enc = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function packText(text: string): string {
  return Buffer.from(deflateSync(enc.encode(text), { level: 6 })).toString("base64");
}

function unpackText(b64: string): string {
  return strictUtf8.decode(inflateSync(new Uint8Array(Buffer.from(b64, "base64"))));
}

function tokenPreviewOf(token: string | null): string | null {
  if (!token) return null;
  return token.length >= 8 ? `…${token.slice(-4)}` : "••••";
}

/** Strips URL-embedded `user:pass@` and Authorization tokens, then redacts all secret encodings. */
export function redactGitText(raw: unknown, secrets: ReadonlyArray<string | null | undefined>): string {
  const msg = raw instanceof Error ? raw.message : String(raw);
  const scrubbed = msg
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  return outsideText(scrubbed, secrets);
}

/** Strictly validates a git branch name (rejecting `..`, control chars, `.lock`, etc.). */
export function validateGitBranch(raw: string | undefined): string {
  const branch = (raw ?? "main").trim();
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.includes("@{") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new HttpError(400, "wiki.git.invalid_branch", "Invalid Git branch name");
  }
  return branch;
}

/**
 * Validates and canonicalizes a repository-relative POSIX path.
 * Rejects absolute paths, drive letters, backslashes, NUL/control bytes, `..`, `.`, `.git`,
 * hidden dotfiles, excessive length, or excessive nesting depth.
 */
export function validateCanonicalGitPath(
  rawPath: string,
  limits: Pick<WikiGitLimits, "maxPathLength" | "maxDepth"> = WIKI_GIT_LIMITS,
): string | null {
  if (!rawPath || rawPath.length > limits.maxPathLength) return null;
  if (rawPath.includes("\\") || rawPath.includes("\0")) return null;
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/") || /^[A-Za-z]:/.test(rawPath)) return null;
  const parts = rawPath.split("/");
  if (parts.length === 0 || parts.length > limits.maxDepth) return null;
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
    if (part.startsWith(".")) return null; // Rejects .git, .github, hidden files/folders
    if (part.toLowerCase() === ".git") return null;
  }
  return parts.join("/");
}

/** Validates an optional repository subfolder (`baseDir`), returning `""` or canonical `a/b`. */
export function validateGitBaseDir(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  const checked = validateCanonicalGitPath(`${trimmed}/probe.md`, {
    maxPathLength: 160,
    maxDepth: 6,
  });
  if (!checked) {
    throw new HttpError(400, "wiki.git.invalid_base_dir", "Invalid repository folder path");
  }
  return checked.slice(0, -"/probe.md".length);
}

/**
 * Validates a Git remote URL strictly through Vanr's SSRF guard (`checkServerUrl`).
 * Production always enforces HTTPS + public IPs + no embedded `user:pass@` credentials.
 */
export async function validateGitRemoteUrl(
  raw: string,
  policy: NetPolicy = DEFAULT_GIT_NET_POLICY,
): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) {
    throw new HttpError(400, "invalid_url", "That is not a valid address");
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new HttpError(400, "invalid_url", "That is not a valid address");
    }
  }
  const url = await checkServerUrl(trimmed, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  // Strip trailing hash/search noise while keeping clean HTTPS path.
  url.hash = "";
  return url.toString();
}

// ---- SSRF-guarded isomorphic-git HttpClient ----

async function collectRequestBody(
  body: AsyncIterableIterator<Uint8Array> | undefined,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    total += bytes.byteLength;
    if (total > maxBytes) {
      throw new HttpError(413, "wiki.git.too_large", "Git request payload exceeds size limit", {
        maxBytes,
      });
    }
    chunks.push(bytes);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function readBoundedResponse(
  res: Response,
  counter: { bytes: number },
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > 0 && counter.bytes + declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds size limit", { maxBytes });
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      counter.bytes += value.byteLength;
      if (counter.bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds size limit", {
          maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function* singleChunk(bytes: Uint8Array): AsyncIterableIterator<Uint8Array> {
  if (bytes.byteLength > 0) yield bytes;
}

/**
 * Builds an `isomorphic-git` `HttpClient` strictly routed through `guardedFetch` (SSRF, DNS rebinding,
 * redirect validation, cross-origin credential stripping), enforcing cumulative transfer caps,
 * operation timeouts, and credential redaction on all errors.
 */
export function createGuardedGitHttpClient(opts: {
  fetchFn: typeof fetch;
  policy?: NetPolicy;
  maxBytes?: number;
  timeoutMs?: number;
  secrets?: readonly string[];
}): HttpClient {
  const policy = opts.policy ?? DEFAULT_GIT_NET_POLICY;
  const maxBytes = opts.maxBytes ?? WIKI_GIT_LIMITS.maxRepoBytes;
  const timeoutMs = opts.timeoutMs ?? WIKI_GIT_LIMITS.timeoutMs;
  const secrets = opts.secrets ?? [];
  const safeFetch = guardedFetch(opts.fetchFn, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  const downloaded = { bytes: 0 };

  return {
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      // Pre-validate URL before even buffering body.
      parseServerUrl(req.url, policy.allowPrivate, policy.allowPlaintext);
      const bodyBytes = await collectRequestBody(req.body, maxBytes);
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
      const headers = new Headers(req.headers);
      // Do not forward arbitrary host overrides; guardedFetch pins Host from the validated URL.
      headers.delete("host");
      let res: Response;
      try {
        res = await safeFetch(req.url, {
          method: req.method ?? "GET",
          headers,
          body: bodyBytes ? Buffer.from(bodyBytes) : undefined,
          signal,
        });
      } catch (err) {
        if (err instanceof HttpError) {
          throw new HttpError(err.status, err.code, redactGitText(err, secrets));
        }
        if (err instanceof DOMException && err.name === "TimeoutError") {
          throw new HttpError(504, "wiki.git.timeout", "Git remote timed out");
        }
        throw new HttpError(502, "wiki.git.unreachable", redactGitText(err, secrets) || "Git remote failed");
      }
      const data = await readBoundedResponse(res, downloaded, maxBytes);
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        resHeaders[key.toLowerCase()] = value;
      });
      return {
        url: res.url || req.url,
        method: req.method ?? "GET",
        headers: resHeaders,
        body: singleChunk(data),
        statusCode: res.status,
        statusMessage: res.statusText || "",
      };
    },
  };
}

// ---- Bounded Virtual In-Memory FS for isomorphic-git ----

function fsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function normVirtualPath(raw: string): string {
  const replaced = raw.replace(/\\/g, "/");
  const parts: string[] = [];
  for (const part of replaced.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

function parentDirOf(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

/**
 * In-memory `PromiseFsClient` for `isomorphic-git`. Never touches host disk, forbids symlinks
 * unconditionally (`EPERM`), and enforces strict total byte and entry count caps.
 */
export function createMemoryGitFs(maxTotalBytes: number, maxEntries = 10_000) {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  let totalBytes = 0;

  const statObj = (isDir: boolean, size: number) => ({
    type: isDir ? "dir" : "file",
    mode: isDir ? 0o040755 : 0o100644,
    size,
    ino: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    uid: 0,
    gid: 0,
    dev: 0,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
  });

  const ensureDirRecursive = (p: string) => {
    const parts = p.split("/").filter(Boolean);
    let cur = "";
    for (const seg of parts) {
      cur += `/${seg}`;
      if (files.has(cur)) throw fsError("EEXIST", `File exists at ${cur}`);
      dirs.add(cur);
    }
  };

  return {
    promises: {
      async readFile(filepath: string, options?: string | { encoding?: string }) {
        const p = normVirtualPath(filepath);
        const data = files.get(p);
        if (data === undefined) {
          if (dirs.has(p)) throw fsError("EISDIR", `Is a directory: ${p}`);
          throw fsError("ENOENT", `No such file: ${p}`);
        }
        const encoding = typeof options === "string" ? options : options?.encoding;
        if (encoding === "utf8" || encoding === "utf-8") {
          return Buffer.from(data).toString("utf8");
        }
        return Buffer.from(data);
      },
      async writeFile(filepath: string, data: string | Uint8Array, _options?: unknown) {
        const p = normVirtualPath(filepath);
        if (dirs.has(p)) throw fsError("EISDIR", `Is a directory: ${p}`);
        const parent = parentDirOf(p);
        if (!dirs.has(parent)) throw fsError("ENOENT", `Parent directory missing: ${parent}`);
        const bytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
        const prev = files.get(p);
        const nextTotal = totalBytes - (prev?.byteLength ?? 0) + bytes.byteLength;
        if (nextTotal > maxTotalBytes) {
          throw new HttpError(413, "wiki.git.too_large", "Repository exceeds size limit", {
            maxBytes: maxTotalBytes,
          });
        }
        if (!prev && files.size + dirs.size >= maxEntries) {
          throw new HttpError(413, "wiki.git.too_many_files", "Repository exceeds file limit", {
            max: maxEntries,
          });
        }
        files.set(p, bytes);
        totalBytes = nextTotal;
      },
      async unlink(filepath: string) {
        const p = normVirtualPath(filepath);
        const prev = files.get(p);
        if (prev === undefined) throw fsError("ENOENT", `No such file: ${p}`);
        files.delete(p);
        totalBytes -= prev.byteLength;
      },
      async readdir(filepath: string) {
        const p = normVirtualPath(filepath);
        if (files.has(p)) throw fsError("ENOTDIR", `Not a directory: ${p}`);
        if (!dirs.has(p)) throw fsError("ENOENT", `No such directory: ${p}`);
        const prefix = p === "/" ? "/" : `${p}/`;
        const children = new Set<string>();
        for (const key of files.keys()) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const slash = rest.indexOf("/");
          children.add(slash < 0 ? rest : rest.slice(0, slash));
        }
        for (const key of dirs) {
          if (key === p || !key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          const slash = rest.indexOf("/");
          children.add(slash < 0 ? rest : rest.slice(0, slash));
        }
        return [...children].sort();
      },
      async mkdir(filepath: string, options?: { recursive?: boolean } | number) {
        const p = normVirtualPath(filepath);
        const recursive = typeof options === "object" && options?.recursive === true;
        if (files.has(p)) throw fsError("EEXIST", `File exists: ${p}`);
        if (dirs.has(p)) {
          if (recursive) return;
          throw fsError("EEXIST", `Directory exists: ${p}`);
        }
        if (recursive) {
          ensureDirRecursive(p);
          return;
        }
        const parent = parentDirOf(p);
        if (!dirs.has(parent)) throw fsError("ENOENT", `Parent missing: ${parent}`);
        if (files.size + dirs.size >= maxEntries) {
          throw new HttpError(413, "wiki.git.too_many_files", "Repository exceeds file limit", {
            max: maxEntries,
          });
        }
        dirs.add(p);
      },
      async rmdir(filepath: string) {
        const p = normVirtualPath(filepath);
        if (!dirs.has(p)) throw fsError("ENOENT", `No such directory: ${p}`);
        if (p === "/") throw fsError("EPERM", "Cannot remove root");
        const prefix = `${p}/`;
        for (const k of files.keys()) if (k.startsWith(prefix)) throw fsError("ENOTEMPTY", "Not empty");
        for (const k of dirs) if (k.startsWith(prefix)) throw fsError("ENOTEMPTY", "Not empty");
        dirs.delete(p);
      },
      async stat(filepath: string) {
        const p = normVirtualPath(filepath);
        const f = files.get(p);
        if (f !== undefined) return statObj(false, f.byteLength);
        if (dirs.has(p)) return statObj(true, 0);
        throw fsError("ENOENT", `No such path: ${p}`);
      },
      async lstat(filepath: string) {
        const p = normVirtualPath(filepath);
        const f = files.get(p);
        if (f !== undefined) return statObj(false, f.byteLength);
        if (dirs.has(p)) return statObj(true, 0);
        throw fsError("ENOENT", `No such path: ${p}`);
      },
      async readlink(_filepath: string) {
        throw fsError("EINVAL", "Symlinks are not permitted");
      },
      async symlink(_target: string, _filepath: string) {
        throw fsError("EPERM", "Symlinks are not permitted");
      },
      async chmod(filepath: string, _mode: number) {
        const p = normVirtualPath(filepath);
        if (!files.has(p) && !dirs.has(p)) throw fsError("ENOENT", `No such path: ${p}`);
      },
    },
  };
}

// ---- Storage helpers (zero migrations, reusing `connections`) ----

function emptyConfig(): WikiGitConfig {
  return {
    configured: false,
    remoteUrl: null,
    branch: "main",
    baseDir: "",
    username: null,
    hasToken: false,
    tokenPreview: null,
    lastSyncAt: null,
    lastCommitSha: null,
    lastError: null,
    lastSync: null,
  };
}

function toPublicConfig(remoteUrl: string | null, secret: StoredWikiGitSecret | null): WikiGitConfig {
  if (!remoteUrl || !secret) return emptyConfig();
  return {
    configured: true,
    remoteUrl,
    branch: secret.branch,
    baseDir: secret.baseDir,
    username: secret.username,
    hasToken: secret.token !== null && secret.token.length > 0,
    tokenPreview: tokenPreviewOf(secret.token),
    lastSyncAt: secret.lastSyncAt,
    lastCommitSha: secret.lastCommitSha,
    lastError: secret.lastError,
    lastSync: secret.lastSync,
  };
}

async function readStoredRow(
  deps: AppDeps,
  workspaceId: string,
): Promise<{ row: typeof connections.$inferSelect; secret: StoredWikiGitSecret } | null> {
  const [row] = await deps.db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        isNull(connections.revokedAt),
      ),
    );
  if (!row?.secret || !row.serverUrl) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(gitSealer(deps).open(row.secret));
  } catch {
    throw new HttpError(500, "wiki.git.corrupt_config", "Stored Wiki Git configuration could not be opened");
  }
  const parsed = storedSecretSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new HttpError(500, "wiki.git.corrupt_config", "Stored Wiki Git configuration is invalid");
  }
  const normalizedManifest: Record<string, ManifestEntry> = {};
  for (const [k, v] of Object.entries(parsed.data.manifest)) {
    normalizedManifest[k] = {
      pageId: v.pageId,
      slug: v.slug,
      sha256: v.sha256,
      localSha256: v.localSha256 ?? v.sha256,
      remoteSha256: v.remoteSha256 ?? v.sha256,
      contentDeflated: v.contentDeflated,
    };
  }
  return { row, secret: { ...parsed.data, manifest: normalizedManifest } };
}

async function writeStoredRow(
  deps: AppDeps,
  workspaceId: string,
  userId: string,
  remoteUrl: string,
  secret: StoredWikiGitSecret,
) {
  const now = deps.now();
  const sealed = gitSealer(deps).seal(JSON.stringify(secret));
  const authKind = secret.token ? ("api_key" as const) : ("none" as const);
  await deps.db
    .insert(connections)
    .values({
      id: rowIdFor(workspaceId),
      workspaceId,
      connector: WIKI_GIT_CONNECTOR,
      custom: false,
      label: "Wiki Git Sync",
      accountDisplayName: secret.branch,
      serverUrl: remoteUrl,
      authKind,
      secret: sealed,
      status: "active",
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    })
    .onConflictDoUpdate({
      target: connections.id,
      set: {
        serverUrl: remoteUrl,
        accountDisplayName: secret.branch,
        authKind,
        secret: sealed,
        status: "active",
        updatedAt: now,
        revokedAt: null,
      },
    });
}

/** Verifies admin permission (`configure`) live in DB inside a transaction. */
async function requireAdminInDb(db: Db, workspaceId: string, userId: string): Promise<void> {
  const role = await db.transaction((tx) => memberLock.role(tx, workspaceId, userId));
  if (!role || !can(role, "configure")) {
    throw forbidden("Only workspace admins can manage Wiki Git sync");
  }
}

export async function getWikiGitConfig(deps: AppDeps, workspaceId: string): Promise<WikiGitConfig> {
  const stored = await readStoredRow(deps, workspaceId);
  if (!stored) return emptyConfig();
  return toPublicConfig(stored.row.serverUrl, stored.secret);
}

export async function saveWikiGitConfig(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WikiGitConfigInput,
  overrides?: WikiGitTestOverrides,
): Promise<WikiGitConfig> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can configure Wiki Git sync");
  rejectNul(input);
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);
  const policy = overrides?.netPolicy ?? DEFAULT_GIT_NET_POLICY;
  const remoteUrl = await validateGitRemoteUrl(input.remoteUrl, policy);
  const branch = validateGitBranch(input.branch);
  const baseDir = validateGitBaseDir(input.baseDir);
  const username =
    input.username === undefined
      ? undefined
      : input.username === null || input.username.trim() === ""
        ? null
        : input.username.trim().slice(0, 120);

  const existing = await readStoredRow(deps, me.workspaceId);
  const prev = existing?.secret;
  const remoteChanged =
    existing !== null &&
    (existing.row.serverUrl !== remoteUrl || prev?.branch !== branch || prev?.baseDir !== baseDir);

  let token: string | null;
  if (input.token === undefined) {
    token = prev?.token ?? null;
  } else if (input.token === null || input.token.trim() === "") {
    token = null;
  } else {
    const t = input.token.trim();
    if (t.length > 2000) throw badRequest("Token is too long");
    token = t;
  }

  const nextSecret: StoredWikiGitSecret = {
    v: 1,
    token,
    username: username === undefined ? (prev?.username ?? null) : username,
    branch,
    baseDir,
    lastCommitSha: remoteChanged ? null : (prev?.lastCommitSha ?? null),
    lastSyncAt: remoteChanged ? null : (prev?.lastSyncAt ?? null),
    lastError: remoteChanged ? null : (prev?.lastError ?? null),
    lastSync: remoteChanged ? null : (prev?.lastSync ?? null),
    manifest: remoteChanged ? {} : (prev?.manifest ?? {}),
  };

  await writeStoredRow(deps, me.workspaceId, me.userId, remoteUrl, nextSecret);
  return toPublicConfig(remoteUrl, nextSecret);
}

export async function deleteWikiGitConfig(deps: AppDeps, me: WorkspaceMember): Promise<void> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can remove Wiki Git sync");
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);
  await deps.db
    .delete(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(me.workspaceId)),
        eq(connections.workspaceId, me.workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
      ),
    );
}

// ---- Per-workspace atomic sync lock (in-memory + DB lease) ----

const activeWorkspaceSyncs = new Set<string>();

async function acquireSyncLock(deps: AppDeps, workspaceId: string, timeoutMs: number): Promise<void> {
  if (activeWorkspaceSyncs.has(workspaceId)) {
    throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
  }
  activeWorkspaceSyncs.add(workspaceId);
  const now = deps.now();
  const staleBefore = new Date(now.getTime() - timeoutMs);
  try {
    const claimed = await deps.db
      .update(connections)
      .set({ vettedAt: now })
      .where(
        and(
          eq(connections.id, rowIdFor(workspaceId)),
          eq(connections.workspaceId, workspaceId),
          eq(connections.connector, WIKI_GIT_CONNECTOR),
          isNull(connections.revokedAt),
          or(isNull(connections.vettedAt), lt(connections.vettedAt, staleBefore)),
        ),
      )
      .returning({ id: connections.id });
    if (claimed.length === 0) {
      activeWorkspaceSyncs.delete(workspaceId);
      throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
    }
  } catch (err) {
    activeWorkspaceSyncs.delete(workspaceId);
    throw err;
  }
}

async function releaseSyncLock(deps: AppDeps, workspaceId: string): Promise<void> {
  activeWorkspaceSyncs.delete(workspaceId);
  await deps.db
    .update(connections)
    .set({ vettedAt: null })
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
      ),
    )
    .catch((err) => log.warn("wiki.git_lock_release_failed", { workspaceId, err }));
}

// ---- Markdown serialization & Git tree helpers ----

const fileSafe = (s: string) =>
  [...s]
    .map((ch) => (ch.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(ch) ? "-" : ch))
    .join("")
    .replace(/^\.+/, "")
    .trim() || "page";

const normalizeEol = (s: string) => s.replace(/\r\n?/g, "\n");
const pageKey = (folder: string, title: string) => `${folder}\u0000${title.toLowerCase()}`;

function renderPageMarkdown(page: WikiRow, defs: readonly PropDef[]): string {
  const data = {
    ...(page.aliases.length ? { aliases: page.aliases } : {}),
    ...(page.tags.length ? { tags: page.tags } : {}),
    ...Object.fromEntries(
      Object.entries(propsToFrontmatter(defs, page.props)).filter(([k]) => k.toLowerCase() !== "title"),
    ),
    title: page.title,
  };
  const body = normalizeEol(page.body);
  const head = formatFrontmatter(data) || (splitFrontmatter(body).body !== body ? "---\n---\n" : "");
  return `${head}${body}`;
}

function repoFullPath(baseDir: string, relPath: string): string {
  return baseDir ? `${baseDir}/${relPath}` : relPath;
}

function stripBaseDir(baseDir: string, fullPath: string): string | null {
  if (!baseDir) return fullPath;
  const prefix = `${baseDir}/`;
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : null;
}

function titleFromRelPath(relPath: string): { folder: string; baseTitle: string } {
  const parts = relPath.split("/").filter(Boolean);
  const leaf = parts.pop() ?? "page.md";
  return {
    folder: normalizeFolder(parts.join("/")),
    baseTitle: leaf.replace(/\.md$/i, "").trim(),
  };
}

function parseRemoteNote(
  relPath: string,
  content: string,
  defs: readonly PropDef[],
): {
  title: string;
  folder: string;
  body: string;
  tags: string[];
  aliases: string[];
  props: Props;
  nextDefs: PropDef[];
} {
  const cleanText = normalizeEol(content).replace(/^\uFEFF/, "");
  if (cleanText.includes("\0")) {
    throw new HttpError(400, "wiki.invalid_text", "A note cannot contain a NUL character");
  }
  const { folder, baseTitle } = titleFromRelPath(relPath);
  const fm = splitFrontmatter(cleanText);
  const meta = vaultMeta(fm.data);
  const title = (meta.title ?? baseTitle)
    .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
    .trim()
    .slice(0, 200);
  if (!title) {
    throw new HttpError(400, "wiki.git.invalid_note", `Note at "${relPath}" has no valid title`);
  }
  if (fm.body.length > MAX_BODY) {
    throw new HttpError(413, "wiki.git.blob_too_large", `Note at "${relPath}" exceeds maximum page length`);
  }
  checkLinks(fm.body);
  const converted = frontmatterToProps(defs, meta.rest);
  return {
    title,
    folder,
    body: fm.body,
    tags: [...meta.tags, ...bodyTags(fm.body)],
    aliases: meta.aliases,
    props: converted.write,
    nextDefs: converted.defs,
  };
}

/**
 * Walks a Git commit tree safely without checking out files to disk.
 * Rejects symlinks (mode 120000), submodules (mode 160000), path traversals, dotfiles,
 * oversized blobs, non-UTF-8 files, and NUL bytes.
 */
async function readRemoteMarkdownTree(
  fs: ReturnType<typeof createMemoryGitFs>,
  dir: string,
  treeOid: string,
  baseDir: string,
  limits: WikiGitLimits,
): Promise<{ files: Map<string, string>; rejectedPaths: string[] }> {
  const files = new Map<string, string>();
  const rejectedPaths: string[] = [];

  async function walk(oid: string, prefix: string, depth: number) {
    if (depth > limits.maxDepth) {
      rejectedPaths.push(prefix || "/");
      return;
    }
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      // Never follow or accept symlinks (120000) or submodules (160000).
      if (entry.mode === "120000" || entry.mode === "160000" || entry.type === "commit") {
        const badPath = prefix ? `${prefix}/${entry.path}` : entry.path;
        if (stripBaseDir(baseDir, badPath) !== null) rejectedPaths.push(badPath);
        continue;
      }
      const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === "tree") {
        // Skip hidden dirs (.git, .github, etc.) and dirs outside baseDir.
        if (entry.path.startsWith(".")) continue;
        if (
          baseDir &&
          !baseDir.startsWith(fullPath) &&
          !fullPath.startsWith(`${baseDir}/`) &&
          fullPath !== baseDir
        ) {
          continue;
        }
        await walk(entry.oid, fullPath, depth + 1);
        continue;
      }
      if (entry.type !== "blob") continue;
      const rel = stripBaseDir(baseDir, fullPath);
      if (rel === null) continue;
      if (!/\.md$/i.test(rel)) continue;
      const canonical = validateCanonicalGitPath(rel, limits);
      if (!canonical) {
        rejectedPaths.push(rel);
        continue;
      }
      if (files.size >= limits.maxFiles) {
        throw new HttpError(413, "wiki.git.too_many_files", "Remote repository has too many wiki files", {
          max: limits.maxFiles,
        });
      }
      const { blob } = await git.readBlob({ fs, dir, oid: entry.oid });
      if (blob.byteLength > limits.maxBlobBytes) {
        throw new HttpError(413, "wiki.git.blob_too_large", "A file in the remote repository is too large", {
          maxBytes: limits.maxBlobBytes,
        });
      }
      let decoded: string;
      try {
        decoded = strictUtf8.decode(blob);
      } catch {
        rejectedPaths.push(canonical);
        continue;
      }
      if (decoded.includes("\0")) {
        rejectedPaths.push(canonical);
        continue;
      }
      files.set(canonical, normalizeEol(decoded));
    }
  }

  await walk(treeOid, "", 0);
  return { files, rejectedPaths };
}

function gitTreeSortKey(entry: TreeEntry): string {
  return entry.type === "tree" ? `${entry.path}/` : entry.path;
}

/**
 * Applies file writes and deletions directly to a Git tree object (creating new blobs & trees while
 * leaving every untouched file/directory in the repo intact).
 */
async function buildUpdatedTree(
  fs: ReturnType<typeof createMemoryGitFs>,
  dir: string,
  baseTreeOid: string | null,
  writes: ReadonlyMap<string, Uint8Array>,
  deletes: ReadonlySet<string>,
  prefix = "",
): Promise<string | null> {
  const existing = new Map<string, TreeEntry>();
  if (baseTreeOid) {
    const { tree } = await git.readTree({ fs, dir, oid: baseTreeOid });
    for (const entry of tree) existing.set(entry.path, entry);
  }

  const directWrites = new Map<string, Uint8Array>();
  const directDeletes = new Set<string>();
  const touchedSubdirs = new Set<string>();
  const prefixSlash = prefix ? `${prefix}/` : "";

  for (const [path, bytes] of writes) {
    if (prefix && !path.startsWith(prefixSlash)) continue;
    const rest = prefix ? path.slice(prefixSlash.length) : path;
    const slash = rest.indexOf("/");
    if (slash < 0) directWrites.set(rest, bytes);
    else touchedSubdirs.add(rest.slice(0, slash));
  }
  for (const path of deletes) {
    if (prefix && !path.startsWith(prefixSlash)) continue;
    const rest = prefix ? path.slice(prefixSlash.length) : path;
    const slash = rest.indexOf("/");
    if (slash < 0) directDeletes.add(rest);
    else touchedSubdirs.add(rest.slice(0, slash));
  }

  for (const name of directDeletes) {
    if (!directWrites.has(name)) existing.delete(name);
  }

  for (const [name, bytes] of directWrites) {
    const prev = existing.get(name);
    if (prev && prev.type === "tree") {
      throw new HttpError(
        409,
        "wiki.git.path_conflict",
        `Path "${prefixSlash}${name}" collides with a folder`,
      );
    }
    const oid = await git.writeBlob({ fs, dir, blob: bytes });
    existing.set(name, { mode: "100644", path: name, oid, type: "blob" });
  }

  for (const subdir of touchedSubdirs) {
    const prev = existing.get(subdir);
    if (prev && prev.type !== "tree") {
      throw new HttpError(
        409,
        "wiki.git.path_conflict",
        `Folder "${prefixSlash}${subdir}" collides with an existing file`,
      );
    }
    const nextPrefix = prefix ? `${prefix}/${subdir}` : subdir;
    const subOid = await buildUpdatedTree(fs, dir, prev?.oid ?? null, writes, deletes, nextPrefix);
    if (subOid === null) existing.delete(subdir);
    else existing.set(subdir, { mode: "040000", path: subdir, oid: subOid, type: "tree" });
  }

  const entries = [...existing.values()].sort((a, b) => {
    const ka = gitTreeSortKey(a);
    const kb = gitTreeSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  if (entries.length === 0 && prefix !== "") return null;
  return git.writeTree({ fs, dir, tree: entries });
}

function capConflictText(text: string | null, maxChars: number): string | null {
  if (text === null) return null;
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/**
 * Runs a manual, ACL-bound, SSRF-guarded Wiki Git sync for the workspace.
 * Only workspace admins (`configure`) may invoke this.
 */
export async function syncWikiGit(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WikiGitSyncInput = {},
  overrides?: WikiGitTestOverrides,
): Promise<WikiGitSyncResult> {
  if (!can(me.role, "configure")) throw forbidden("Only workspace admins can run Wiki Git sync");
  rejectNul(input);
  await requireAdminInDb(deps.db, me.workspaceId, me.userId);

  const limits: WikiGitLimits = { ...WIKI_GIT_LIMITS, ...overrides?.limits };
  const stored = await readStoredRow(deps, me.workspaceId);
  if (!stored?.row.serverUrl) {
    throw new HttpError(400, "wiki.git.not_configured", "Configure a Git repository before syncing");
  }

  const remoteUrl = stored.row.serverUrl;
  const secretState = stored.secret;
  const policy = overrides?.netPolicy ?? DEFAULT_GIT_NET_POLICY;
  const direction = input.direction ?? "both";
  const secretsForRedaction = [
    secretState.token,
    secretState.token && secretState.username ? `${secretState.username}:${secretState.token}` : null,
    secretState.token ? `x-access-token:${secretState.token}` : null,
  ].filter((s): s is string => !!s);

  // Re-validate remote URL under active SSRF policy before connecting (defends against DNS changes).
  await validateGitRemoteUrl(remoteUrl, policy);

  await acquireSyncLock(deps, me.workspaceId, limits.timeoutMs);

  const dir = "/repo";
  const fs = createMemoryGitFs(limits.maxRepoBytes, limits.maxFiles * 12 + 4000);
  const http: HttpClient =
    overrides?.httpClient ??
    createGuardedGitHttpClient({
      fetchFn: deps.fetchExternal,
      policy,
      maxBytes: limits.maxRepoBytes,
      timeoutMs: limits.timeoutMs,
      secrets: secretsForRedaction,
    });

  const onAuth = () =>
    secretState.token
      ? { username: secretState.username || "x-access-token", password: secretState.token }
      : undefined;

  try {
    await git.init({ fs, dir, defaultBranch: secretState.branch });

    // 1. Discover remote branch ref and fetch if non-empty.
    const refName = `refs/heads/${secretState.branch}`;
    const refs = await git.listServerRefs({
      http,
      url: remoteUrl,
      prefix: refName,
      onAuth,
    });
    const branchRef = refs.find((r) => r.ref === refName);
    let remoteHeadOid: string | null = branchRef?.oid ?? null;
    let remoteTreeOid: string | null = null;
    const remoteFiles = new Map<string, string>();

    if (remoteHeadOid) {
      const fetched = await git.fetch({
        fs,
        http,
        dir,
        url: remoteUrl,
        ref: secretState.branch,
        singleBranch: true,
        tags: false,
        onAuth,
      });
      remoteHeadOid = fetched.fetchHead ?? remoteHeadOid;
      const { commit } = await git.readCommit({ fs, dir, oid: remoteHeadOid });
      remoteTreeOid = commit.tree;
      const walked = await readRemoteMarkdownTree(fs, dir, remoteTreeOid, secretState.baseDir, limits);
      for (const [p, content] of walked.files) remoteFiles.set(p, content);
    }

    // 2. Load workspace pages and enforce ACL boundary (ONLY workspace-wide pages `access IS NULL`).
    const allLivePages = await deps.db
      .select()
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));

    const eligiblePages: WikiRow[] = [];
    const restrictedPageIds = new Set<string>();
    const restrictedKeys = new Set<string>();
    for (const row of allLivePages) {
      if (row.access !== null) {
        restrictedPageIds.add(row.id);
        restrictedKeys.add(pageKey(row.folder, row.title));
      } else {
        eligiblePages.push(row);
      }
    }
    const skippedRestricted = restrictedPageIds.size;

    const schemaNow = await propSchemaOf(deps.db, me.workspaceId);
    let defs: PropDef[] = schemaNow.defs;

    // 3. Map each eligible local page to a canonical repo-relative path.
    const manifestByPageId = new Map<string, { path: string; entry: ManifestEntry }>();
    for (const [path, entry] of Object.entries(secretState.manifest)) {
      manifestByPageId.set(entry.pageId, { path, entry });
    }

    const localByPath = new Map<string, { page: WikiRow; content: string }>();
    const usedPaths = new Set<string>();
    const sortedEligible = [...eligiblePages].sort((a, b) =>
      a.folder !== b.folder ? a.folder.localeCompare(b.folder) : a.title.localeCompare(b.title),
    );
    for (const p of sortedEligible) {
      const folderPart = p.folder ? `${p.folder.split("/").map(fileSafe).join("/")}/` : "";
      let rel = `${folderPart}${fileSafe(p.title)}.md`;
      for (let n = 2; usedPaths.has(rel.toLowerCase()); n++) {
        rel = `${folderPart}${fileSafe(p.title)} (${n}).md`;
      }
      const canonical = validateCanonicalGitPath(rel, limits);
      if (!canonical) continue;
      if (localByPath.size >= limits.maxFiles) {
        throw new HttpError(413, "wiki.git.too_many_files", "Workspace has too many wiki pages to sync", {
          max: limits.maxFiles,
        });
      }
      usedPaths.add(canonical.toLowerCase());
      localByPath.set(canonical, { page: p, content: renderPageMarkdown(p, defs) });
    }

    // 4. Plan 3-way reconciliation across union(base, local, remote).
    const allPaths = new Set<string>([
      ...Object.keys(secretState.manifest),
      ...localByPath.keys(),
      ...remoteFiles.keys(),
    ]);

    const actor: ActorRef = { type: "person", id: me.userId };
    const nextManifest: Record<string, ManifestEntry> = {};
    const conflicts: WikiGitConflict[] = [];
    const repoWrites = new Map<string, Uint8Array>();
    const repoDeletes = new Set<string>();
    const pagesToCreate: { path: string; note: ReturnType<typeof parseRemoteNote>; content: string }[] = [];
    const pagesToUpdate: {
      path: string;
      row: WikiRow;
      note: ReturnType<typeof parseRemoteNote>;
      finalContent: string;
      alsoPush: boolean;
    }[] = [];
    const pagesToTrash: { path: string; row: WikiRow }[] = [];

    const eligibleByKey = new Map<string, WikiRow>(eligiblePages.map((p) => [pageKey(p.folder, p.title), p]));

    const recordConflict = (conflict: WikiGitConflict) => {
      if (conflicts.length < limits.maxConflicts) {
        conflicts.push({
          ...conflict,
          localContent: capConflictText(conflict.localContent, limits.maxConflictContentChars),
          remoteContent: capConflictText(conflict.remoteContent, limits.maxConflictContentChars),
        });
      }
    };

    for (const relPath of [...allPaths].sort()) {
      const baseEntry = secretState.manifest[relPath];
      const baseContent = baseEntry ? normalizeEol(unpackText(baseEntry.contentDeflated)) : undefined;
      const local = localByPath.get(relPath);
      const remote = remoteFiles.get(relPath);

      // ACL protection: if previously tracked page became restricted, never export or overwrite it.
      if (baseEntry && restrictedPageIds.has(baseEntry.pageId)) {
        if (remote !== undefined && remote !== baseContent) {
          const { baseTitle } = titleFromRelPath(relPath);
          recordConflict({
            path: relPath,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
        }
        nextManifest[relPath] = baseEntry;
        continue;
      }

      // Check if an incoming remote note collides with an existing restricted page's (folder, title).
      const checkRestrictedCollision = (content: string): boolean => {
        const { folder, baseTitle } = titleFromRelPath(relPath);
        const fm = splitFrontmatter(content);
        const meta = vaultMeta(fm.data);
        const noteTitle = (meta.title ?? baseTitle)
          .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
          .trim()
          .slice(0, 200);
        return restrictedKeys.has(pageKey(folder, noteTitle));
      };

      const localContent = local?.content;
      const localChanged = baseEntry
        ? localContent === undefined || sha256Hex(localContent) !== baseEntry.localSha256
        : localContent !== undefined;
      const remoteChanged = baseEntry
        ? remote === undefined || sha256Hex(remote) !== baseEntry.remoteSha256
        : remote !== undefined;

      // Case 1: Both sides identical (or neither changed since last convergence).
      if (
        (localContent !== undefined && remote !== undefined && localContent === remote) ||
        (!localChanged && !remoteChanged && local !== undefined && remote !== undefined)
      ) {
        if (local && remote !== undefined) {
          const lSha = sha256Hex(local.content);
          const rSha = sha256Hex(remote);
          nextManifest[relPath] = {
            pageId: local.page.id,
            slug: local.page.slug,
            sha256: rSha,
            localSha256: lSha,
            remoteSha256: rSha,
            contentDeflated: packText(remote),
          };
        }
        continue;
      }

      // Case 2: Both gone.
      if (localContent === undefined && remote === undefined) {
        continue;
      }

      // Case 3: Only local changed (remote unchanged since base).
      if (localChanged && !remoteChanged) {
        if (direction === "pull") {
          if (baseEntry) nextManifest[relPath] = baseEntry;
          continue;
        }
        const full = repoFullPath(secretState.baseDir, relPath);
        if (localContent !== undefined && local) {
          repoWrites.set(full, enc.encode(localContent));
          const sha = sha256Hex(localContent);
          nextManifest[relPath] = {
            pageId: local.page.id,
            slug: local.page.slug,
            sha256: sha,
            localSha256: sha,
            remoteSha256: sha,
            contentDeflated: packText(localContent),
          };
        } else {
          // Local page was deleted (and not restricted, checked above) -> remove from remote.
          repoDeletes.add(full);
        }
        continue;
      }

      // Case 4: Only remote changed (local unchanged since base).
      if (!localChanged && remoteChanged) {
        if (direction === "push") {
          if (baseEntry) nextManifest[relPath] = baseEntry;
          continue;
        }
        if (remote !== undefined) {
          if (checkRestrictedCollision(remote)) {
            const { baseTitle } = titleFromRelPath(relPath);
            recordConflict({
              path: relPath,
              kind: "restricted_collision",
              slug: null,
              title: baseTitle,
              localContent: null,
              remoteContent: null,
            });
            if (baseEntry) nextManifest[relPath] = baseEntry;
            continue;
          }
          const parsed = parseRemoteNote(relPath, remote, defs);
          defs = parsed.nextDefs;
          const targetRow = local?.page ?? eligibleByKey.get(pageKey(parsed.folder, parsed.title));
          if (targetRow) {
            pagesToUpdate.push({
              path: relPath,
              row: targetRow,
              note: parsed,
              finalContent: remote,
              alsoPush: false,
            });
          } else {
            pagesToCreate.push({ path: relPath, note: parsed, content: remote });
          }
        } else if (local) {
          // Remote deleted an unmodified page -> move to wiki trash (30-day recoverable).
          pagesToTrash.push({ path: relPath, row: local.page });
        }
        continue;
      }

      // Case 5: Both sides changed differently (or first sync collision with no base).
      if (baseEntry) nextManifest[relPath] = baseEntry;

      if (localContent === undefined || remote === undefined) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "delete_modify",
          slug: local?.page.slug ?? null,
          title: local?.page.title ?? baseTitle,
          localContent: localContent ?? null,
          remoteContent: remote ?? null,
        });
        continue;
      }

      if (checkRestrictedCollision(remote)) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
        continue;
      }

      // Attempt clean 3-way merge when we have a common base and non-clashing frontmatter.
      let mergedSuccessfully = false;
      if (baseContent !== undefined && local) {
        const baseFm = splitFrontmatter(baseContent);
        const localFm = splitFrontmatter(localContent);
        const remoteFm = splitFrontmatter(remote);
        const baseMetaJson = JSON.stringify(baseFm.data);
        const localMetaJson = JSON.stringify(localFm.data);
        const remoteMetaJson = JSON.stringify(remoteFm.data);
        const metaCompatible =
          localMetaJson === remoteMetaJson ||
          localMetaJson === baseMetaJson ||
          remoteMetaJson === baseMetaJson;
        if (metaCompatible) {
          const merged = merge3(baseFm.body, localFm.body, remoteFm.body);
          if (merged.ok && merged.text.length <= MAX_BODY) {
            const winningMeta = remoteMetaJson !== baseMetaJson ? remoteFm.data : localFm.data;
            const head =
              formatFrontmatter(winningMeta) ||
              (splitFrontmatter(merged.text).body !== merged.text ? "---\n---\n" : "");
            const mergedFull = `${head}${merged.text}`;
            const parsed = parseRemoteNote(relPath, mergedFull, defs);
            defs = parsed.nextDefs;
            pagesToUpdate.push({
              path: relPath,
              row: local.page,
              note: parsed,
              finalContent: mergedFull,
              alsoPush: direction !== "pull",
            });
            mergedSuccessfully = true;
          }
        }
      }

      if (!mergedSuccessfully) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "content",
          slug: local?.page.slug ?? null,
          title: local?.page.title ?? baseTitle,
          localContent,
          remoteContent: remote,
        });
      }
    }

    // 5. Commit local wiki writes (pulls & clean 3-way merges).
    const schemaChanged = JSON.stringify(defs) !== JSON.stringify(schemaNow.defs);
    let createdCount = 0;
    let updatedCount = 0;
    let deletedCount = 0;

    if (pagesToCreate.length > 0) {
      const inputs: NewPage[] = pagesToCreate.map(({ note }) => ({
        workspaceId: me.workspaceId,
        title: note.title,
        folder: note.folder,
        body: note.body,
        tags: note.tags,
        aliases: note.aliases,
        props: note.props,
        author: actor,
        note: "git sync",
      }));
      const createdRows = await createPages(
        deps,
        me.workspaceId,
        actor,
        inputs,
        schemaChanged ? { defs, version: schemaNow.version } : undefined,
      );
      createdCount = createdRows.length;
      for (let i = 0; i < createdRows.length; i++) {
        const row = createdRows[i];
        const plan = pagesToCreate[i];
        if (!row || !plan) continue;
        const canonical = renderPageMarkdown(row, defs);
        const lSha = sha256Hex(canonical);
        const rSha = sha256Hex(plan.content);
        nextManifest[plan.path] = {
          pageId: row.id,
          slug: row.slug,
          sha256: rSha,
          localSha256: lSha,
          remoteSha256: rSha,
          contentDeflated: packText(plan.content),
        };
      }
    } else if (schemaChanged && pagesToUpdate.length > 0) {
      await savePropSchema(deps, me.workspaceId, defs, schemaNow.version, actor);
    }

    for (const item of pagesToUpdate) {
      let saved: WikiRow;
      try {
        saved = await savePage(deps, {
          row: item.row,
          author: actor,
          canBypassLock: true,
          parentVersion: item.row.version,
          title: item.note.title,
          folder: item.note.folder,
          body: item.note.body,
          tags: item.note.tags,
          aliases: item.note.aliases,
          props: item.note.props,
          note: "git sync",
          inTx: async (_tx, locked) => {
            // Enforce ACL inside locked transaction so a concurrent restriction cannot be bypassed.
            if (locked.access !== null) {
              throw new HttpError(
                409,
                "wiki.git.restricted_collision",
                "Restricted pages cannot be overwritten by Git sync",
              );
            }
          },
        });
      } catch (err) {
        if (err instanceof HttpError && err.code === "wiki.git.restricted_collision") {
          const { baseTitle } = titleFromRelPath(item.path);
          recordConflict({
            path: item.path,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
          continue;
        }
        throw err;
      }
      updatedCount++;
      const rendered = renderPageMarkdown(saved, defs);
      const lSha = sha256Hex(rendered);
      if (item.alsoPush) {
        const full = repoFullPath(secretState.baseDir, item.path);
        repoWrites.set(full, enc.encode(rendered));
        nextManifest[item.path] = {
          pageId: saved.id,
          slug: saved.slug,
          sha256: lSha,
          localSha256: lSha,
          remoteSha256: lSha,
          contentDeflated: packText(rendered),
        };
      } else {
        const rSha = sha256Hex(item.finalContent);
        nextManifest[item.path] = {
          pageId: saved.id,
          slug: saved.slug,
          sha256: rSha,
          localSha256: lSha,
          remoteSha256: rSha,
          contentDeflated: packText(item.finalContent),
        };
      }
    }

    for (const item of pagesToTrash) {
      // Double-check page is still unrestricted before trashing.
      if (item.row.access !== null) continue;
      await trashPage(deps, item.row, me);
      deletedCount++;
    }

    // 6. Create Git commit & push if there are staged remote changes.
    let pushedCount = 0;
    let finalCommitSha = remoteHeadOid;

    if (direction !== "pull" && (repoWrites.size > 0 || repoDeletes.size > 0)) {
      const nextTreeOid = await buildUpdatedTree(fs, dir, remoteTreeOid, repoWrites, repoDeletes);
      const treeOid = nextTreeOid ?? (await git.writeTree({ fs, dir, tree: [] }));
      if (treeOid !== remoteTreeOid) {
        const tsSec = Math.floor(deps.now().getTime() / 1000);
        const commitMessage = (input.message?.trim() || "Wiki sync from Vanr").slice(0, 200);
        const newCommitOid = await git.writeCommit({
          fs,
          dir,
          commit: {
            message: `${commitMessage}\n`,
            tree: treeOid,
            parent: remoteHeadOid ? [remoteHeadOid] : [],
            author: {
              name: me.handle || "Vanr Admin",
              email: `${me.handle || "vanr"}@vanr.local`,
              timestamp: tsSec,
              timezoneOffset: 0,
            },
            committer: {
              name: "Vanr Wiki Sync",
              email: "wiki-sync@vanr.local",
              timestamp: tsSec,
              timezoneOffset: 0,
            },
          },
        });
        await git.writeRef({ fs, dir, ref: refName, value: newCommitOid, force: true });
        const pushResult = await git.push({
          fs,
          http,
          dir,
          url: remoteUrl,
          ref: secretState.branch,
          remoteRef: refName,
          onAuth,
        });
        if (!pushResult.ok) {
          throw new HttpError(
            409,
            "wiki.git.push_rejected",
            redactGitText(pushResult.error ?? "Remote rejected push", secretsForRedaction),
          );
        }
        finalCommitSha = newCommitOid;
        pushedCount = repoWrites.size + repoDeletes.size;
      }
    }

    const syncedAt = deps.now().toISOString();
    const summary: WikiGitSyncSummary = {
      at: syncedAt,
      commitSha: finalCommitSha,
      conflicts,
      created: createdCount,
      updated: updatedCount,
      deleted: deletedCount,
      pushed: pushedCount,
      skippedRestricted,
      status: conflicts.length > 0 ? "conflict" : "ok",
    };

    const updatedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastCommitSha: finalCommitSha,
      lastSyncAt: syncedAt,
      lastError: null,
      lastSync: summary,
      manifest: nextManifest,
    };
    await writeStoredRow(deps, me.workspaceId, me.userId, remoteUrl, updatedSecret);

    return {
      config: toPublicConfig(remoteUrl, updatedSecret),
      summary,
    };
  } catch (err) {
    const safeError = redactGitText(err, secretsForRedaction) || "Wiki Git sync failed";
    // Persist sanitized failure status without leaking secrets.
    const failedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastError: safeError,
    };
    await writeStoredRow(deps, me.workspaceId, me.userId, remoteUrl, failedSecret).catch(() => {});
    if (err instanceof HttpError) {
      throw new HttpError(err.status, err.code, safeError);
    }
    const statusCode =
      typeof err === "object" && err !== null && "data" in err
        ? (err as { data?: { statusCode?: number } }).data?.statusCode
        : undefined;
    if (statusCode === 401 || statusCode === 403) {
      throw new HttpError(401, "wiki.git.auth_failed", "Git remote rejected authentication");
    }
    throw new HttpError(502, "wiki.git.sync_failed", safeError);
  } finally {
    await releaseSyncLock(deps, me.workspaceId);
  }
}
