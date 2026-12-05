// Manual, admin-only, ACL-bound, SSRF-guarded Wiki Git Sync using isomorphic-git (MIT).
//
// Design invariants (D5-3):
// - Workspace admins (`configure`) ONLY can read/write config, credentials, and trigger sync.
// - Manual trigger ONLY (no background polling, no auto-push on page edit).
// - ACL-bound: ONLY exports workspace-wide pages (`access IS NULL`). Private and channel-restricted
//   pages are never exported, and incoming pulls never overwrite or expose restricted pages.
//   Page ACL and version are rechecked at the point of each DB and Git effect, and persisted
//   conflict previews are filtered against live page read ACLs on every GET.
// - Encrypted credential storage with ZERO DB migrations: reuses `connections` (`connector = "wiki_git"`)
//   with AES-256-GCM sealing (`createSealer(authSecret, "wiki-git")`) bound to the remote URL.
//   Raw PATs/tokens are never returned in API responses, conflict previews, error messages, or logs.
// - SSRF-guarded custom `isomorphic-git` `HttpClient` routed strictly through `guardedFetch`
//   (`integrations/net.ts` + `packages/engine/src/net-address.ts`), blocking private/loopback/link-local/
//   CGNAT/ULA/metadata IPs, plaintext HTTP, query strings, userinfo credentials, DNS rebinding, and
//   redirects to blocked targets. Production defaults NEVER weaken.
// - Whole-operation deadline, ownership-fenced atomic lease, and config-version fenced finalization.
// - Pre-decode Git packfile object/size/bomb bounding + bounded in-memory FS + explicit 3-way conflict
//   preservation (including first-pull collisions, missing tracked branches, unsupported paths, and
//   frontmatter/property validation errors).

import { createHash, randomUUID } from "node:crypto";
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
import { and, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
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
import { readablePagesSql, type WikiViewer } from "./wiki-access";
import { inspectAndBoundPackPayload, type PackBoundLimits } from "./wiki-git-pack";
import { checkLinks } from "./wiki-links";

const { connections, knowledgePages } = schema;

/** Internal connector key in `connections` (filtered out from MCP connector listings & agent grants). */
export const WIKI_GIT_CONNECTOR = "wiki_git" as const;

const rowIdFor = (workspaceId: string) => `wiki_git:${workspaceId}`;
const configLabelFor = (version: number) => `Wiki Git Sync v${version}`;

/** Hard resource and safety limits for Wiki Git Sync. */
export const WIKI_GIT_LIMITS = {
  /** Total virtual FS + packfile transfer cap per sync (20 MiB). */
  maxRepoBytes: 20 * 1024 * 1024,
  /** Maximum bytes for a single markdown blob (1 MiB). */
  maxBlobBytes: 1 * 1024 * 1024,
  /** Maximum bytes for a single non-blob Git object (commit/tree/delta) (2 MiB). */
  maxObjectBytes: 2 * 1024 * 1024,
  /** Maximum aggregate decoded bytes across pack inflation and markdown tree decoding (16 MiB). */
  maxDecodedBytes: 16 * 1024 * 1024,
  /** Maximum Git objects allowed inside a fetched packfile before inflating. */
  maxObjects: 5_000,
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
  /** Whole-operation sync deadline & lease TTL (60 s). */
  timeoutMs: 60_000,
} as const;

export type WikiGitLimits = {
  maxRepoBytes: number;
  maxBlobBytes: number;
  maxObjectBytes: number;
  maxDecodedBytes: number;
  maxObjects: number;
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
  /** Optional test hooks to inject deterministic mid-sync concurrency races. */
  onAfterFetch?: () => Promise<void>;
  onBeforeCommitWrite?: (tx: Pick<Db, "select" | "update">) => Promise<void>;
  onBeforeTrash?: () => Promise<void>;
  onBeforePush?: () => Promise<void>;
  onBeforeGitUpload?: () => Promise<void>;
  onBeforeFinalize?: () => Promise<void>;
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
  configVersion: number;
  sealedRemoteUrl: string;
  token: string | null;
  username: string | null;
  branch: string;
  baseDir: string;
  lastCommitSha: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  lastSync: WikiGitSyncSummary | null;
  /** Internal map from conflict path -> pageId so GET can recheck live read ACLs before returning previews. */
  conflictPageIds: Record<string, string>;
  manifest: Record<string, ManifestEntry>;
}

const storedConflictSchema = z.object({
  detail: z.string().nullable().optional(),
  kind: z.enum([
    "branch_missing",
    "content",
    "delete_modify",
    "frontmatter_error",
    "path_unsupported",
    "restricted_collision",
  ]),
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
  configVersion: z.number().int().min(1).optional(),
  sealedRemoteUrl: z.string().optional(),
  token: z.string().nullable(),
  username: z.string().nullable(),
  branch: z.string(),
  baseDir: z.string(),
  lastCommitSha: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastSync: storedSummarySchema.nullable(),
  conflictPageIds: z.record(z.string(), z.string()).optional(),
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

function secretsOf(secret: Pick<StoredWikiGitSecret, "token" | "username">): string[] {
  return [
    secret.token,
    secret.token && secret.username ? `${secret.username}:${secret.token}` : null,
    secret.token ? `x-access-token:${secret.token}` : null,
  ].filter((s): s is string => !!s);
}

function secretForms(secret: string): string[] {
  const encoded = encodeURIComponent(secret);
  return [
    secret,
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64").replace(/=+$/, ""),
    Buffer.from(secret).toString("base64url"),
    encoded,
    encoded.replace(/%20/g, "+"),
    new URLSearchParams([["k", secret]]).toString().slice("k=".length),
  ];
}

function secretPattern(form: string): RegExp {
  const parts = form
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part, i) =>
      i % 2 === 1
        ? `%${[...part.slice(1)].map((d) => `[${d.toLowerCase()}${d.toUpperCase()}]`).join("")}`
        : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
  return new RegExp(parts.join(""), "g");
}

function scrubGitSecrets(raw: string, secrets: ReadonlyArray<string | null | undefined>): string {
  let text = raw
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  const all = new Set<string>();
  for (const s of secrets) if (s) for (const f of secretForms(s)) if (f) all.add(f);
  for (const f of [...all].sort((a, b) => b.length - a.length)) {
    text = text.replace(secretPattern(f), "[redacted]");
  }
  return text;
}

/** Strips URL-embedded `user:pass@` and Authorization tokens, then redacts all secret encodings (capped for errors/logs). */
export function redactGitText(raw: unknown, secrets: ReadonlyArray<string | null | undefined>): string {
  const msg = raw instanceof Error ? raw.message : String(raw);
  const scrubbed = msg
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1[redacted]@")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  return outsideText(scrubbed, secrets);
}

/**
 * Redacts all secret encodings from multi-line conflict previews independently of `outsideText`'s
 * 300-character error cap, preserving Markdown newlines and enforcing `maxChars` directly.
 */
export function redactGitPreview(
  raw: string,
  secrets: ReadonlyArray<string | null | undefined>,
  maxChars: number,
): string {
  const scrubbed = scrubGitSecrets(raw, secrets);
  // Strip NUL and non-newline/tab control characters while preserving Markdown line breaks.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are intentionally stripped
  const cleaned = scrubbed.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]+/g, " ");
  return capConflictText(cleaned, maxChars) ?? "";
}

function redactConflict(
  conflict: WikiGitConflict,
  secrets: ReadonlyArray<string | null | undefined>,
  maxChars: number,
): WikiGitConflict {
  const redactPreviewOpt = (value: string | null | undefined): string | null =>
    value === null || value === undefined ? null : redactGitPreview(value, secrets, maxChars);
  const redactDetailOpt = (value: string | null | undefined): string | null =>
    value === null || value === undefined ? null : redactGitPreview(value, secrets, Math.min(maxChars, 1024));
  return {
    ...conflict,
    path: redactGitText(conflict.path, secrets),
    slug: conflict.slug === null ? null : redactGitText(conflict.slug, secrets),
    title: redactGitText(conflict.title, secrets),
    localContent: redactPreviewOpt(conflict.localContent),
    remoteContent: redactPreviewOpt(conflict.remoteContent),
    ...(conflict.detail !== undefined ? { detail: redactDetailOpt(conflict.detail) } : {}),
  };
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
    if (part.startsWith(".")) return null;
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
 * Production always enforces HTTPS + public IPs + no embedded `user:pass@` credentials + no query strings.
 */
export async function validateGitRemoteUrl(
  raw: string,
  policy: NetPolicy = DEFAULT_GIT_NET_POLICY,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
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
  const checkPromise = checkServerUrl(trimmed, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  let url: URL;
  if (signal) {
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      url = await Promise.race([checkPromise, abortPromise]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      checkPromise.catch(() => {});
    }
  } else {
    url = await checkPromise;
  }
  if (url.username || url.password) {
    throw new HttpError(400, "invalid_url", "Git remote URL cannot contain embedded credentials");
  }
  if (url.search && url.search !== "?") {
    throw new HttpError(400, "invalid_url", "Git remote URL cannot contain query parameters");
  }
  url.search = "";
  url.hash = "";
  return url.toString();
}

// ---- SSRF-guarded isomorphic-git HttpClient ----

async function collectRequestBody(
  body: AsyncIterableIterator<Uint8Array> | undefined,
  maxBytes: number,
  deadlineMs: number,
  now: () => Date,
): Promise<Uint8Array | undefined> {
  if (!body) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    if (now().getTime() >= deadlineMs) {
      throw new HttpError(504, "wiki.git.timeout", "Git remote timed out");
    }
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
  deadlineMs: number,
  now: () => Date,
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
      if (now().getTime() >= deadlineMs) {
        await reader.cancel().catch(() => {});
        throw new HttpError(504, "wiki.git.timeout", "Git remote timed out");
      }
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
 * a single whole-operation deadline, pre-decode packfile bounds, and credential redaction on all errors.
 */
export function createGuardedGitHttpClient(opts: {
  fetchFn: typeof fetch;
  policy?: NetPolicy;
  maxBytes?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
  packLimits?: PackBoundLimits;
  secrets?: readonly string[];
}): HttpClient {
  const policy = opts.policy ?? DEFAULT_GIT_NET_POLICY;
  const maxBytes = opts.maxBytes ?? WIKI_GIT_LIMITS.maxRepoBytes;
  const now = opts.now ?? (() => new Date());
  const deadlineMs = opts.deadlineMs ?? now().getTime() + (opts.timeoutMs ?? WIKI_GIT_LIMITS.timeoutMs);
  const secrets = opts.secrets ?? [];
  const packLimits: PackBoundLimits = opts.packLimits ?? {
    maxObjects: WIKI_GIT_LIMITS.maxObjects,
    maxBlobBytes: WIKI_GIT_LIMITS.maxBlobBytes,
    maxObjectBytes: WIKI_GIT_LIMITS.maxObjectBytes,
    maxDecodedBytes: WIKI_GIT_LIMITS.maxDecodedBytes,
  };
  const safeFetch = guardedFetch(opts.fetchFn, policy.allowPrivate, policy.resolve, policy.allowPlaintext);
  const downloaded = { bytes: 0 };

  return {
    async request(req: GitHttpRequest): Promise<GitHttpResponse> {
      const remainingMs = deadlineMs - now().getTime();
      if (remainingMs <= 0 || opts.signal?.aborted) {
        throw new HttpError(504, "wiki.git.timeout", "Git remote timed out");
      }
      // Pre-validate URL before even buffering body.
      parseServerUrl(req.url, policy.allowPrivate, policy.allowPlaintext);
      const bodyBytes = await collectRequestBody(req.body, maxBytes, deadlineMs, now);
      const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingMs));
      const signals: AbortSignal[] = [timeoutSignal];
      if (opts.signal) signals.push(opts.signal);
      if (req.signal) signals.push(req.signal);
      const signal = signals.length === 1 ? timeoutSignal : AbortSignal.any(signals);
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
        if (
          (err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError")) ||
          opts.signal?.aborted ||
          now().getTime() >= deadlineMs
        ) {
          throw new HttpError(504, "wiki.git.timeout", "Git remote timed out");
        }
        throw new HttpError(502, "wiki.git.unreachable", redactGitText(err, secrets) || "Git remote failed");
      }
      const data = await readBoundedResponse(res, downloaded, maxBytes, deadlineMs, now);
      // Inspect and bound packfiles BEFORE handing bytes to isomorphic-git for indexing/inflation.
      // Pass the exact inspected single buffer directly to isomorphic-git (zero re-read divergence).
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const method = (req.method ?? "GET").toUpperCase();
      const isUploadPackResult =
        res.status >= 200 &&
        res.status < 300 &&
        (ct.includes("git-upload-pack-result") || (method === "POST" && req.url.includes("git-upload-pack")));
      let responseBody = data;
      if (isUploadPackResult) {
        const inspected = await inspectAndBoundPackPayload(
          data,
          { ...packLimits, maxRepoBytes: maxBytes },
          deadlineMs,
          now,
        );
        if (inspected) responseBody = inspected.verifiedBody;
      }
      const resHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        resHeaders[key.toLowerCase()] = value;
      });
      return {
        url: res.url || req.url,
        method: req.method ?? "GET",
        headers: resHeaders,
        body: singleChunk(responseBody),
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

interface StatLike {
  type: "file" | "dir";
  mode: number;
  size: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  uid: number;
  gid: number;
  dev: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

function makeStat(type: "file" | "dir", size: number, ino: number, mtimeMs: number): StatLike {
  return {
    type,
    mode: type === "dir" ? 0o40755 : 0o100644,
    size,
    ino,
    mtimeMs,
    ctimeMs: mtimeMs,
    uid: 1,
    gid: 1,
    dev: 1,
    isFile: () => type === "file",
    isDirectory: () => type === "dir",
    isSymbolicLink: () => false,
  };
}

/**
 * Bounded in-memory PromiseFsClient for isomorphic-git.
 * Never touches the host filesystem, rejects path traversal and symlinks, and caps total stored bytes
 * and file count so malicious remotes cannot exhaust memory or disk.
 */
export function createMemoryGitFs(maxTotalBytes: number, maxEntries = 10_000) {
  const dirs = new Set<string>(["/"]);
  const files = new Map<string, { data: Uint8Array; ino: number; mtimeMs: number }>();
  let totalBytes = 0;
  let nextIno = 1;

  const norm = (raw: string): string => {
    if (raw.includes("\0") || raw.includes("\\")) throw fsError("EINVAL", "Invalid path");
    const parts = raw.split("/");
    const stack: string[] = [];
    for (const p of parts) {
      if (!p || p === ".") continue;
      if (p === "..") {
        if (stack.length === 0) throw fsError("EACCES", "Path traversal denied");
        stack.pop();
      } else {
        stack.push(p);
      }
    }
    return `/${stack.join("/")}`;
  };

  const parentOf = (p: string): string => {
    const idx = p.lastIndexOf("/");
    return idx <= 0 ? "/" : p.slice(0, idx);
  };

  const ensureParentDir = (p: string) => {
    const parent = parentOf(p);
    if (!dirs.has(parent)) throw fsError("ENOENT", `No such directory: ${parent}`);
  };

  const toBytes = (data: Uint8Array | string): Uint8Array =>
    typeof data === "string" ? enc.encode(data) : new Uint8Array(data);

  return {
    totalBytes: () => totalBytes,
    promises: {
      async readFile(path: string, opts?: string | { encoding?: string }) {
        const p = norm(path);
        const entry = files.get(p);
        if (!entry) throw fsError("ENOENT", `ENOENT: ${p}`);
        const encoding = typeof opts === "string" ? opts : opts?.encoding;
        if (encoding === "utf8" || encoding === "utf-8") {
          return Buffer.from(entry.data).toString("utf8");
        }
        return new Uint8Array(entry.data);
      },
      async writeFile(path: string, data: Uint8Array | string) {
        const p = norm(path);
        ensureParentDir(p);
        if (dirs.has(p)) throw fsError("EISDIR", `EISDIR: ${p}`);
        const bytes = toBytes(data);
        const prev = files.get(p);
        const prevSize = prev?.data.byteLength ?? 0;
        const nextTotal = totalBytes - prevSize + bytes.byteLength;
        if (nextTotal > maxTotalBytes) {
          throw new HttpError(413, "wiki.git.too_large", "Repository exceeds memory cap", {
            maxBytes: maxTotalBytes,
          });
        }
        if (!prev && files.size + dirs.size >= maxEntries) {
          throw new HttpError(413, "wiki.git.too_many_files", "Repository exceeds entry cap", {
            maxEntries,
          });
        }
        totalBytes = nextTotal;
        files.set(p, { data: bytes, ino: prev?.ino ?? ++nextIno, mtimeMs: Date.now() });
      },
      async unlink(path: string) {
        const p = norm(path);
        const prev = files.get(p);
        if (!prev) throw fsError("ENOENT", `ENOENT: ${p}`);
        totalBytes -= prev.data.byteLength;
        files.delete(p);
      },
      async readdir(path: string) {
        const p = norm(path);
        if (!dirs.has(p)) throw fsError("ENOENT", `ENOENT: ${p}`);
        const prefix = p === "/" ? "/" : `${p}/`;
        const names = new Set<string>();
        for (const d of dirs) {
          if (d !== p && d.startsWith(prefix)) {
            const rest = d.slice(prefix.length);
            if (!rest.includes("/")) names.add(rest);
          }
        }
        for (const f of files.keys()) {
          if (f.startsWith(prefix)) {
            const rest = f.slice(prefix.length);
            if (!rest.includes("/")) names.add(rest);
          }
        }
        return [...names].sort();
      },
      async mkdir(path: string, opts?: { recursive?: boolean }) {
        const p = norm(path);
        if (files.has(p)) throw fsError("EEXIST", `EEXIST: ${p}`);
        if (dirs.has(p)) {
          if (opts?.recursive) return;
          throw fsError("EEXIST", `EEXIST: ${p}`);
        }
        if (opts?.recursive) {
          const parts = p.split("/").filter(Boolean);
          let cur = "";
          for (const part of parts) {
            cur += `/${part}`;
            if (files.has(cur)) throw fsError("EEXIST", `EEXIST: ${cur}`);
            dirs.add(cur);
          }
          return;
        }
        ensureParentDir(p);
        dirs.add(p);
      },
      async rmdir(path: string) {
        const p = norm(path);
        if (!dirs.has(p) || p === "/") throw fsError("ENOENT", `ENOENT: ${p}`);
        const prefix = `${p}/`;
        for (const d of dirs) if (d.startsWith(prefix)) throw fsError("ENOTEMPTY", `ENOTEMPTY: ${p}`);
        for (const f of files.keys()) if (f.startsWith(prefix)) throw fsError("ENOTEMPTY", `ENOTEMPTY: ${p}`);
        dirs.delete(p);
      },
      async stat(path: string) {
        const p = norm(path);
        const f = files.get(p);
        if (f) return makeStat("file", f.data.byteLength, f.ino, f.mtimeMs);
        if (dirs.has(p)) return makeStat("dir", 0, 1, Date.now());
        throw fsError("ENOENT", `ENOENT: ${p}`);
      },
      async lstat(path: string) {
        return this.stat(path);
      },
      async readlink(path: string) {
        throw fsError("EINVAL", `Symlinks are not supported: ${path}`);
      },
      async symlink(_target: string, _path: string) {
        throw fsError("EPERM", "Symlinks are forbidden in Wiki Git sync");
      },
      async chmod() {
        // No-op in virtual FS.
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

function toPublicConfig(
  remoteUrl: string | null,
  secret: StoredWikiGitSecret | null,
  summaryOverride?: WikiGitSyncSummary | null,
): WikiGitConfig {
  if (!remoteUrl || !secret) return emptyConfig();
  const secrets = secretsOf(secret);
  const rawSummary = summaryOverride !== undefined ? summaryOverride : secret.lastSync;
  const safeSummary: WikiGitSyncSummary | null = rawSummary
    ? {
        ...rawSummary,
        conflicts: rawSummary.conflicts.map((c) =>
          redactConflict(c, secrets, WIKI_GIT_LIMITS.maxConflictContentChars),
        ),
      }
    : null;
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
    lastError: secret.lastError ? redactGitText(secret.lastError, secrets) : null,
    lastSync: safeSummary,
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
  // Bind sealed credentials to their remote URL: never reuse a token if the URL drifted.
  const boundToken =
    parsed.data.sealedRemoteUrl && parsed.data.sealedRemoteUrl !== row.serverUrl ? null : parsed.data.token;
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
  return {
    row,
    secret: {
      ...parsed.data,
      configVersion: parsed.data.configVersion ?? 1,
      sealedRemoteUrl: parsed.data.sealedRemoteUrl ?? row.serverUrl,
      token: boundToken,
      conflictPageIds: parsed.data.conflictPageIds ?? {},
      manifest: normalizedManifest,
    },
  };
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
  const label = configLabelFor(secret.configVersion);
  await deps.db
    .insert(connections)
    .values({
      id: rowIdFor(workspaceId),
      workspaceId,
      connector: WIKI_GIT_CONNECTOR,
      custom: false,
      label,
      accountDisplayName: null,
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
        label,
        serverUrl: remoteUrl,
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

/**
 * Filters persisted conflict local previews against current page ACLs.
 * Any page that became restricted, was trashed, or is not currently readable by `viewer` has its
 * `localContent` and `slug` stripped before returning from GET.
 */
async function filterSummaryForViewer(
  deps: AppDeps,
  workspaceId: string,
  secret: StoredWikiGitSecret,
  viewer?: WikiViewer,
): Promise<WikiGitSyncSummary | null> {
  if (!secret.lastSync) return null;
  if (secret.lastSync.conflicts.length === 0) return secret.lastSync;

  const ids = new Set<string>();
  const slugs = new Set<string>();
  const pageIdForConflict = (c: WikiGitConflict, index: number): string | undefined =>
    secret.conflictPageIds[`idx:${index}`] ?? secret.conflictPageIds[c.path];
  secret.lastSync.conflicts.forEach((c, index) => {
    const mappedId = pageIdForConflict(c, index);
    if (mappedId) ids.add(mappedId);
    if (c.slug) slugs.add(c.slug);
  });

  const pageFilters = [];
  if (ids.size > 0) pageFilters.push(inArray(knowledgePages.id, [...ids]));
  if (slugs.size > 0) pageFilters.push(inArray(knowledgePages.slug, [...slugs]));

  const liveRows =
    pageFilters.length > 0
      ? await deps.db
          .select({
            id: knowledgePages.id,
            slug: knowledgePages.slug,
            access: knowledgePages.access,
          })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, workspaceId),
              isNull(knowledgePages.deletedAt),
              or(...pageFilters),
              viewer ? readablePagesSql(viewer) : isNull(knowledgePages.access),
            ),
          )
      : [];

  const readableWorkspaceWideIds = new Set<string>();
  const readableWorkspaceWideSlugs = new Set<string>();
  for (const row of liveRows) {
    if (row.access === null) {
      readableWorkspaceWideIds.add(row.id);
      readableWorkspaceWideSlugs.add(row.slug);
    }
  }

  const sanitizedConflicts: WikiGitConflict[] = secret.lastSync.conflicts.map((conflict, index) => {
    if (conflict.kind === "restricted_collision") {
      return { ...conflict, slug: null, localContent: null, remoteContent: null };
    }
    if (conflict.localContent === null && conflict.slug === null) {
      return conflict;
    }
    const mappedId = pageIdForConflict(conflict, index);
    const allowed =
      (mappedId !== undefined && readableWorkspaceWideIds.has(mappedId)) ||
      (mappedId === undefined && conflict.slug !== null && readableWorkspaceWideSlugs.has(conflict.slug));
    if (allowed) return conflict;
    return {
      ...conflict,
      slug: null,
      localContent: null,
    };
  });

  return {
    ...secret.lastSync,
    conflicts: sanitizedConflicts,
  };
}

export async function getWikiGitConfig(
  deps: AppDeps,
  workspaceId: string,
  viewer?: WikiViewer,
): Promise<WikiGitConfig> {
  const stored = await readStoredRow(deps, workspaceId);
  if (!stored) return emptyConfig();
  const safeSummary = await filterSummaryForViewer(deps, workspaceId, stored.secret, viewer);
  return toPublicConfig(stored.row.serverUrl, stored.secret, safeSummary);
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
  const remoteUrlChanged = existing !== null && existing.row.serverUrl !== remoteUrl;
  const remoteTargetChanged =
    existing !== null && (remoteUrlChanged || prev?.branch !== branch || prev?.baseDir !== baseDir);

  let token: string | null;
  if (input.token === undefined) {
    if (remoteUrlChanged) {
      // Never transfer an existing PAT to a different remote URL without explicit re-entry.
      if (prev?.token) {
        throw new HttpError(
          400,
          "wiki.git.credential_required",
          "Provide a new token or clear the token when changing the remote URL",
        );
      }
      token = null;
    } else {
      token = prev?.token ?? null;
    }
  } else if (input.token === null || input.token.trim() === "") {
    token = null;
  } else {
    const t = input.token.trim();
    if (t.length > 2000) throw badRequest("Token is too long");
    token = t;
  }

  const nextSecret: StoredWikiGitSecret = {
    v: 1,
    configVersion: (prev?.configVersion ?? 0) + 1,
    sealedRemoteUrl: remoteUrl,
    token,
    username: username === undefined ? (remoteUrlChanged ? null : (prev?.username ?? null)) : username,
    branch,
    baseDir,
    lastCommitSha: remoteTargetChanged ? null : (prev?.lastCommitSha ?? null),
    lastSyncAt: remoteTargetChanged ? null : (prev?.lastSyncAt ?? null),
    lastError: remoteTargetChanged ? null : (prev?.lastError ?? null),
    lastSync: remoteTargetChanged ? null : (prev?.lastSync ?? null),
    conflictPageIds: remoteTargetChanged ? {} : (prev?.conflictPageIds ?? {}),
    manifest: remoteTargetChanged ? {} : (prev?.manifest ?? {}),
  };

  await writeStoredRow(deps, me.workspaceId, me.userId, remoteUrl, nextSecret);
  const viewer: WikiViewer = { workspaceId: me.workspaceId, userId: me.userId };
  const safeSummary = await filterSummaryForViewer(deps, me.workspaceId, nextSecret, viewer);
  return toPublicConfig(remoteUrl, nextSecret, safeSummary);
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

// ---- Per-workspace ownership-fenced atomic sync lease & whole-operation deadline ----

interface SyncDeadline {
  monoDeadline: number;
  wallDeadlineMs: number;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

interface SyncLease extends SyncDeadline {
  owner: string;
  configLabel: string;
  deadlineMs: number;
}

const activeWorkspaceSyncs = new Map<
  string,
  { owner: string; monoDeadline: number; wallDeadlineMs: number }
>();

function startSyncDeadline(deps: AppDeps, timeoutMs: number): SyncDeadline {
  const wallDeadlineMs = deps.now().getTime() + timeoutMs;
  const monoDeadline = performance.now() + timeoutMs;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error("wiki.git.timeout")), timeoutMs);
  return { monoDeadline, wallDeadlineMs, abort, timer };
}

function remainingBudgetMs(deps: AppDeps, deadline: SyncDeadline): number {
  if (deadline.abort.signal.aborted) return 0;
  return Math.min(deadline.monoDeadline - performance.now(), deadline.wallDeadlineMs - deps.now().getTime());
}

async function acquireSyncLock(
  deps: AppDeps,
  workspaceId: string,
  configVersion: number,
  deadline: SyncDeadline,
): Promise<SyncLease> {
  const now = deps.now();
  const nowMs = now.getTime();
  const nowMono = performance.now();
  if (remainingBudgetMs(deps, deadline) <= 0) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
  const current = activeWorkspaceSyncs.get(workspaceId);
  if (current && nowMono < current.monoDeadline && nowMs < current.wallDeadlineMs) {
    throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
  }

  const owner = `lease:${randomUUID()}`;
  const configLabel = configLabelFor(configVersion);
  const expiresAt = new Date(deadline.wallDeadlineMs);
  activeWorkspaceSyncs.set(workspaceId, {
    owner,
    monoDeadline: deadline.monoDeadline,
    wallDeadlineMs: deadline.wallDeadlineMs,
  });

  try {
    const claimed = await deps.db
      .update(connections)
      .set({ vettedAt: expiresAt, accountDisplayName: owner })
      .where(
        and(
          eq(connections.id, rowIdFor(workspaceId)),
          eq(connections.workspaceId, workspaceId),
          eq(connections.connector, WIKI_GIT_CONNECTOR),
          eq(connections.label, configLabel),
          isNull(connections.revokedAt),
          or(isNull(connections.vettedAt), lte(connections.vettedAt, now)),
        ),
      )
      .returning({ id: connections.id });

    if (claimed.length === 0) {
      if (activeWorkspaceSyncs.get(workspaceId)?.owner === owner) {
        activeWorkspaceSyncs.delete(workspaceId);
      }
      // Distinguish deleted/changed config from an active sync lease.
      const [row] = await deps.db
        .select({ label: connections.label, vettedAt: connections.vettedAt })
        .from(connections)
        .where(
          and(
            eq(connections.id, rowIdFor(workspaceId)),
            eq(connections.workspaceId, workspaceId),
            eq(connections.connector, WIKI_GIT_CONNECTOR),
            isNull(connections.revokedAt),
          ),
        );
      if (!row) {
        throw new HttpError(400, "wiki.git.not_configured", "Configure a Git repository before syncing");
      }
      if (row.label !== configLabel) {
        throw new HttpError(
          409,
          "wiki.git.config_changed",
          "Wiki Git configuration changed while starting sync",
        );
      }
      throw new HttpError(409, "wiki.git.sync_in_progress", "A Wiki Git sync is already running");
    }
  } catch (err) {
    if (activeWorkspaceSyncs.get(workspaceId)?.owner === owner) {
      activeWorkspaceSyncs.delete(workspaceId);
    }
    throw err;
  }

  return { ...deadline, owner, configLabel, deadlineMs: deadline.wallDeadlineMs };
}

function assertNotExpired(deps: AppDeps, deadline: SyncDeadline): void {
  if (remainingBudgetMs(deps, deadline) <= 0) {
    throw new HttpError(504, "wiki.git.timeout", "Git sync exceeded operation deadline");
  }
}

/**
 * Verifies this worker still owns an unexpired lease on the exact config version started with.
 * When `lockRow` is true (inside a committing Wiki write transaction), executes `SELECT ... FOR SHARE`
 * on the `connections` row so PostgreSQL holds the row lock until commit/rollback, blocking any
 * concurrent config edit, delete, or lease takeover under `READ COMMITTED`.
 */
async function assertLeaseHeldInDb(
  db: Pick<Db, "select">,
  deps: AppDeps,
  workspaceId: string,
  lease: SyncLease,
  options?: { lockRow?: boolean },
): Promise<void> {
  assertNotExpired(deps, lease);
  const now = deps.now();
  const baseQuery = db
    .select({
      id: connections.id,
      label: connections.label,
      accountDisplayName: connections.accountDisplayName,
      revokedAt: connections.revokedAt,
      vettedAt: connections.vettedAt,
    })
    .from(connections)
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
      ),
    );
  const [row] = await (options?.lockRow ? baseQuery.for("share") : baseQuery);
  if (
    !row ||
    row.label !== lease.configLabel ||
    row.accountDisplayName !== lease.owner ||
    row.revokedAt !== null ||
    row.vettedAt === null ||
    row.vettedAt <= now
  ) {
    throw new HttpError(
      409,
      "wiki.git.lease_lost",
      "Wiki Git sync lease expired or configuration changed mid-sync",
    );
  }
}

async function assertLeaseHeld(deps: AppDeps, workspaceId: string, lease: SyncLease): Promise<void> {
  return assertLeaseHeldInDb(deps.db, deps, workspaceId, lease);
}

/**
 * Persists sync results or sanitized error status ONLY if the row still exists, matches our
 * exact configVersion, and is still held by our unexpired lease owner token. Never uses upsert,
 * so a deleted config is never resurrected and an admin edit mid-sync is never overwritten.
 */
async function finalizeSyncRow(
  deps: AppDeps,
  workspaceId: string,
  lease: SyncLease,
  remoteUrl: string,
  secret: StoredWikiGitSecret,
): Promise<boolean> {
  const now = deps.now();
  if (remainingBudgetMs(deps, lease) <= 0) return false;
  const sealed = gitSealer(deps).seal(JSON.stringify(secret));
  const updated = await deps.db
    .update(connections)
    .set({
      secret: sealed,
      serverUrl: remoteUrl,
      updatedAt: now,
    })
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        eq(connections.label, lease.configLabel),
        eq(connections.accountDisplayName, lease.owner),
        isNull(connections.revokedAt),
        gt(connections.vettedAt, now),
      ),
    )
    .returning({ id: connections.id });
  return updated.length > 0;
}

async function releaseSyncLock(deps: AppDeps, workspaceId: string, lease: SyncLease): Promise<void> {
  clearTimeout(lease.timer);
  if (activeWorkspaceSyncs.get(workspaceId)?.owner === lease.owner) {
    activeWorkspaceSyncs.delete(workspaceId);
  }
  await deps.db
    .update(connections)
    .set({ vettedAt: null, accountDisplayName: null })
    .where(
      and(
        eq(connections.id, rowIdFor(workspaceId)),
        eq(connections.workspaceId, workspaceId),
        eq(connections.connector, WIKI_GIT_CONNECTOR),
        eq(connections.accountDisplayName, lease.owner),
      ),
    )
    .catch((err) => log.warn("wiki.git_lock_release_failed", { workspaceId, err }));
}

// ---- Markdown serialization & Git tree helpers ----

const VANR_ID_KEY = "vanr_id";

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
    [VANR_ID_KEY]: page.id,
    ...(page.aliases.length ? { aliases: page.aliases } : {}),
    ...(page.tags.length ? { tags: page.tags } : {}),
    ...Object.fromEntries(
      Object.entries(propsToFrontmatter(defs, page.props)).filter(
        ([k]) => k.toLowerCase() !== "title" && k.toLowerCase() !== VANR_ID_KEY,
      ),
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

interface ParsedRemoteNote {
  vanrId: string | null;
  title: string;
  folder: string;
  body: string;
  tags: string[];
  aliases: string[];
  props: Props;
  nextDefs: PropDef[];
}

type ParseNoteOutcome = { ok: true; note: ParsedRemoteNote } | { ok: false; detail: string };

/**
 * Parses a remote markdown note safely.
 * Reports YAML frontmatter parse errors and rejected/over-limit typed properties explicitly
 * rather than silently dropping them or mutating `defs`.
 */
function parseRemoteNoteSafe(relPath: string, content: string, defs: readonly PropDef[]): ParseNoteOutcome {
  const cleanText = normalizeEol(content).replace(/^\uFEFF/, "");
  if (cleanText.includes("\0")) {
    return { ok: false, detail: `Note at "${relPath}" contains a NUL character` };
  }
  const { folder, baseTitle } = titleFromRelPath(relPath);
  const fm = splitFrontmatter(cleanText);
  if (fm.error !== null) {
    return { ok: false, detail: `Frontmatter YAML parse error (${fm.error}) in "${relPath}"` };
  }
  const meta = vaultMeta(fm.data);
  let vanrId: string | null = null;
  const userRest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta.rest)) {
    if (key.toLowerCase() === VANR_ID_KEY) {
      if (typeof value === "string" && value.trim()) vanrId = value.trim().slice(0, 128);
      continue;
    }
    userRest[key] = value;
  }

  const title = (meta.title ?? baseTitle)
    .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
    .trim()
    .slice(0, 200);
  if (!title) {
    return { ok: false, detail: `Note at "${relPath}" has no valid title` };
  }
  if (fm.body.length > MAX_BODY) {
    return { ok: false, detail: `Note at "${relPath}" exceeds maximum page length` };
  }
  try {
    checkLinks(fm.body);
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : "Invalid wiki link syntax" };
  }

  const converted = frontmatterToProps(defs, userRest);
  if (converted.rejected.length > 0 || converted.overLimit.length > 0) {
    const bad = [...new Set([...converted.rejected, ...converted.overLimit])].slice(0, 10).join(", ");
    return {
      ok: false,
      detail: `Rejected frontmatter properties (${bad}) in "${relPath}"`,
    };
  }

  return {
    ok: true,
    note: {
      vanrId,
      title,
      folder,
      body: fm.body,
      tags: [...meta.tags, ...bodyTags(fm.body)],
      aliases: meta.aliases,
      props: converted.write,
      nextDefs: converted.defs,
    },
  };
}

/** Semantic comparison between an existing local page and a parsed remote note (ignoring vanr_id formatting). */
function samePageSemantics(page: WikiRow, note: ParsedRemoteNote, defs: readonly PropDef[]): boolean {
  if (page.folder !== note.folder || page.title !== note.title) return false;
  if (normalizeEol(page.body) !== normalizeEol(note.body)) return false;
  const normList = (arr: readonly string[]) => JSON.stringify([...new Set(arr.map((s) => s.trim()))].sort());
  if (normList(page.tags) !== normList(note.tags)) return false;
  if (normList(page.aliases) !== normList(note.aliases)) return false;
  const localFm = propsToFrontmatter(defs, page.props);
  const remoteFm = propsToFrontmatter(note.nextDefs, note.props);
  const normProps = (obj: Record<string, unknown>) =>
    JSON.stringify(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
  return normProps(localFm) === normProps(remoteFm);
}

interface RejectedTreeEntry {
  path: string;
  reason: string;
  isHidden: boolean;
}

/**
 * Walks a Git commit tree safely without checking out files to disk.
 * Rejects symlinks (mode 120000), submodules (mode 160000), path traversals, dotfiles,
 * oversized blobs, aggregate decoded memory overruns, non-UTF-8 files, NUL bytes, and case collisions.
 */
async function readRemoteMarkdownTree(
  fs: ReturnType<typeof createMemoryGitFs>,
  dir: string,
  treeOid: string,
  baseDir: string,
  limits: WikiGitLimits,
  checkDeadline: () => void,
): Promise<{ files: Map<string, string>; rejectedEntries: RejectedTreeEntry[] }> {
  const files = new Map<string, string>();
  const rejectedEntries: RejectedTreeEntry[] = [];
  const byLower = new Map<string, string[]>();
  let aggregateDecodedBytes = 0;

  async function walk(oid: string, prefix: string, depth: number) {
    checkDeadline();
    if (depth > limits.maxDepth) {
      const rel = stripBaseDir(baseDir, prefix || "");
      rejectedEntries.push({
        path: rel ?? (prefix || "/"),
        reason: "Folder nesting exceeds maximum depth",
        isHidden: false,
      });
      return;
    }
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      checkDeadline();
      const fullPath = prefix ? `${prefix}/${entry.path}` : entry.path;

      // Never follow or accept symlinks (120000) or submodules (160000).
      if (entry.mode === "120000" || entry.mode === "160000" || entry.type === "commit") {
        const rel = stripBaseDir(baseDir, fullPath);
        const coversBaseDir = baseDir !== "" && (fullPath === baseDir || baseDir.startsWith(`${fullPath}/`));
        if (rel !== null || coversBaseDir) {
          rejectedEntries.push({
            path: rel ?? "",
            reason:
              entry.mode === "120000"
                ? "Symbolic links are not supported"
                : "Git submodules are not supported",
            isHidden: entry.path.startsWith("."),
          });
        }
        continue;
      }

      if (entry.type === "tree") {
        if (entry.path.startsWith(".")) {
          const rel = stripBaseDir(baseDir, fullPath);
          const coversBaseDir =
            baseDir !== "" && (fullPath === baseDir || baseDir.startsWith(`${fullPath}/`));
          if (rel !== null || coversBaseDir) {
            rejectedEntries.push({
              path: rel ?? "",
              reason: "Hidden directories are skipped",
              isHidden: true,
            });
          }
          continue;
        }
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

      const isHidden = rel.split("/").some((part) => part.startsWith("."));
      const canonical = validateCanonicalGitPath(rel, limits);
      if (!canonical) {
        rejectedEntries.push({
          path: rel,
          reason: isHidden ? "Hidden dotfile skipped" : "Unsupported or invalid path",
          isHidden,
        });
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
      aggregateDecodedBytes += blob.byteLength;
      if (aggregateDecodedBytes > limits.maxDecodedBytes) {
        throw new HttpError(413, "wiki.git.too_large", "Remote repository exceeds decoded size limit", {
          maxBytes: limits.maxDecodedBytes,
        });
      }
      let decoded: string;
      try {
        decoded = strictUtf8.decode(blob);
      } catch {
        rejectedEntries.push({ path: canonical, reason: "File is not valid UTF-8", isHidden: false });
        continue;
      }
      if (decoded.includes("\0")) {
        rejectedEntries.push({ path: canonical, reason: "File contains NUL bytes", isHidden: false });
        continue;
      }
      files.set(canonical, normalizeEol(decoded));
      const lower = canonical.toLowerCase();
      const list = byLower.get(lower);
      if (list) list.push(canonical);
      else byLower.set(lower, [canonical]);
    }
  }

  await walk(treeOid, "", 0);

  // Detect case-colliding paths (e.g., Docs/Note.md vs docs/note.md) and preserve both sides without deleting.
  for (const colliding of byLower.values()) {
    if (colliding.length < 2) continue;
    for (const p of colliding) {
      files.delete(p);
      rejectedEntries.push({
        path: p,
        reason: `Case-colliding paths in remote repository (${colliding.join(", ")})`,
        isHidden: false,
      });
    }
  }

  return { files, rejectedEntries };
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

interface StagedRemoteWrite {
  pageId: string;
  plannedVersion: number;
  relPath: string;
  fullPath: string;
  bytes: Uint8Array;
  prevManifestEntry: ManifestEntry | undefined;
  nextManifestEntry: ManifestEntry;
}

interface StagedRemoteDelete {
  pageId: string;
  relPath: string;
  fullPath: string;
  prevManifestEntry: ManifestEntry;
  /** When set, this old path is being removed atomically as part of moving `pageId` to `movedToPath`. */
  movedToPath?: string;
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
  const secretsForRedaction = secretsOf(secretState);
  const viewer: WikiViewer = { workspaceId: me.workspaceId, userId: me.userId };

  // Start the monotonic whole-operation deadline & AbortController BEFORE initial DNS validation and lease acquisition!
  const deadline = startSyncDeadline(deps, limits.timeoutMs);
  let lease: SyncLease;
  try {
    await validateGitRemoteUrl(remoteUrl, policy, deadline.abort.signal);
    lease = await acquireSyncLock(deps, me.workspaceId, secretState.configVersion, deadline);
  } catch (err) {
    clearTimeout(deadline.timer);
    throw err;
  }

  const dir = "/repo";
  const fs = createMemoryGitFs(limits.maxRepoBytes, limits.maxFiles * 12 + 4000);
  const http: HttpClient =
    overrides?.httpClient ??
    createGuardedGitHttpClient({
      fetchFn: deps.fetchExternal,
      policy,
      maxBytes: limits.maxRepoBytes,
      deadlineMs: lease.deadlineMs,
      signal: lease.abort.signal,
      now: deps.now,
      packLimits: {
        maxObjects: limits.maxObjects,
        maxBlobBytes: limits.maxBlobBytes,
        maxObjectBytes: limits.maxObjectBytes,
        maxDecodedBytes: limits.maxDecodedBytes,
      },
      secrets: secretsForRedaction,
    });

  const onAuth = () =>
    secretState.token
      ? { username: secretState.username || "x-access-token", password: secretState.token }
      : undefined;

  const conflicts: WikiGitConflict[] = [];
  const conflictPageIds: Record<string, string> = {};

  const recordConflict = (conflict: WikiGitConflict, pageId?: string) => {
    if (conflicts.length < limits.maxConflicts) {
      const index = conflicts.length;
      conflicts.push(redactConflict(conflict, secretsForRedaction, limits.maxConflictContentChars));
      // Key internal pageId by conflict index (independent of redacted display path or slug).
      if (pageId) conflictPageIds[`idx:${index}`] = pageId;
    }
  };

  try {
    assertNotExpired(deps, lease);
    await git.init({ fs, dir, defaultBranch: secretState.branch });

    // 1. Discover remote branch ref and fetch if non-empty.
    const refName = `refs/heads/${secretState.branch}`;
    const refs = await git.listServerRefs({
      http,
      url: remoteUrl,
      prefix: refName,
      onAuth,
    });
    assertNotExpired(deps, lease);

    const branchRef = refs.find((r) => r.ref === refName);
    let remoteHeadOid: string | null = branchRef?.oid ?? null;
    let remoteTreeOid: string | null = null;
    const remoteFiles = new Map<string, string>();
    const rejectedEntries: RejectedTreeEntry[] = [];

    // Guard against a missing previously-tracked branch: NEVER silently trash synced pages.
    const hadTrackedState =
      secretState.lastCommitSha !== null || Object.keys(secretState.manifest).length > 0;
    if (!remoteHeadOid && hadTrackedState) {
      const restrictedRows = await deps.db
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));
      let skippedRestrictedCount = 0;
      if (restrictedRows.length > 0) {
        const all = await deps.db
          .select({ access: knowledgePages.access })
          .from(knowledgePages)
          .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));
        skippedRestrictedCount = all.filter((r) => r.access !== null).length;
      }

      recordConflict({
        path: refName,
        kind: "branch_missing",
        slug: null,
        title: secretState.branch,
        localContent: null,
        remoteContent: null,
        detail: `Tracked branch "${secretState.branch}" is missing on the remote repository; restore or reconfigure the branch before syncing`,
      });

      const syncedAt = deps.now().toISOString();
      const summary: WikiGitSyncSummary = {
        at: syncedAt,
        commitSha: secretState.lastCommitSha,
        conflicts,
        created: 0,
        deleted: 0,
        pushed: 0,
        skippedRestricted: skippedRestrictedCount,
        status: "conflict",
        updated: 0,
      };
      const nextSecret: StoredWikiGitSecret = {
        ...secretState,
        lastSyncAt: syncedAt,
        lastError: null,
        lastSync: summary,
        conflictPageIds,
      };
      const saved = await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, nextSecret);
      if (!saved) {
        throw new HttpError(
          409,
          "wiki.git.lease_lost",
          "Wiki Git sync lease expired or configuration changed mid-sync",
        );
      }
      const filteredSummary =
        (await filterSummaryForViewer(deps, me.workspaceId, nextSecret, viewer)) ?? summary;
      return { config: toPublicConfig(remoteUrl, nextSecret, filteredSummary), summary: filteredSummary };
    }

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
      assertNotExpired(deps, lease);
      remoteHeadOid = fetched.fetchHead ?? remoteHeadOid;
      const { commit } = await git.readCommit({ fs, dir, oid: remoteHeadOid });
      remoteTreeOid = commit.tree;
      const walked = await readRemoteMarkdownTree(fs, dir, remoteTreeOid, secretState.baseDir, limits, () =>
        assertNotExpired(deps, lease),
      );
      for (const [p, content] of walked.files) remoteFiles.set(p, content);
      rejectedEntries.push(...walked.rejectedEntries);
    }

    if (overrides?.onAfterFetch) {
      await overrides.onAfterFetch();
    }
    await assertLeaseHeld(deps, me.workspaceId, lease);

    // 2. Load workspace pages and enforce ACL boundary (ONLY workspace-wide pages `access IS NULL`).
    const allLivePages = await deps.db
      .select()
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, me.workspaceId), isNull(knowledgePages.deletedAt)));

    const eligiblePages: WikiRow[] = [];
    const eligibleById = new Map<string, WikiRow>();
    const restrictedPageIds = new Set<string>();
    const restrictedKeys = new Set<string>();
    for (const row of allLivePages) {
      if (row.access !== null) {
        restrictedPageIds.add(row.id);
        restrictedKeys.add(pageKey(row.folder, row.title));
      } else {
        eligiblePages.push(row);
        eligibleById.set(row.id, row);
      }
    }
    let skippedRestricted = restrictedPageIds.size;

    const schemaNow = await propSchemaOf(deps.db, me.workspaceId);
    let defs: PropDef[] = schemaNow.defs;

    // 3. Map each eligible local page to its stable repo-relative path (preserving tracked manifest paths first!).
    const manifestByPageId = new Map<string, { path: string; entry: ManifestEntry }>();
    for (const [path, entry] of Object.entries(secretState.manifest)) {
      manifestByPageId.set(entry.pageId, { path, entry });
    }

    const localByPath = new Map<string, { page: WikiRow; content: string }>();
    const localPathByPageId = new Map<string, string>();
    const usedPaths = new Set<string>();
    const sortedEligible = [...eligiblePages].sort((a, b) =>
      a.folder !== b.folder ? a.folder.localeCompare(b.folder) : a.title.localeCompare(b.title),
    );

    const assignLocalPath = (p: WikiRow, relPath: string): boolean => {
      const canonical = validateCanonicalGitPath(relPath, limits);
      if (!canonical) return false;
      if (localByPath.size >= limits.maxFiles) {
        throw new HttpError(413, "wiki.git.too_many_files", "Workspace has too many wiki pages to sync", {
          max: limits.maxFiles,
        });
      }
      usedPaths.add(canonical.toLowerCase());
      localByPath.set(canonical, { page: p, content: renderPageMarkdown(p, defs) });
      localPathByPageId.set(p.id, canonical);
      return true;
    };

    // Pass 3a: preserve exact tracked repository paths for pages whose folder did not change.
    const unassigned: WikiRow[] = [];
    for (const p of sortedEligible) {
      const tracked = manifestByPageId.get(p.id);
      if (
        tracked &&
        titleFromRelPath(tracked.path).folder === p.folder &&
        !usedPaths.has(tracked.path.toLowerCase())
      ) {
        if (assignLocalPath(p, tracked.path)) continue;
      }
      unassigned.push(p);
    }

    // Pass 3b: assign canonical paths to untracked or folder-moved pages.
    for (const p of unassigned) {
      const folderPart = p.folder ? `${p.folder.split("/").map(fileSafe).join("/")}/` : "";
      let rel = `${folderPart}${fileSafe(p.title)}.md`;
      for (let n = 2; usedPaths.has(rel.toLowerCase()); n++) {
        rel = `${folderPart}${fileSafe(p.title)} (${n}).md`;
      }
      assignLocalPath(p, rel);
    }

    // Protect ANY tracked/local path matching or descending from ANY rejected remote tree entry
    // (symlinks, submodules, hidden dirs, over-depth dirs, invalid paths, case collisions — case-insensitively).
    const rejectedByLower = new Map<string, RejectedTreeEntry>();
    const rejectedDirPrefixes: { prefix: string; entry: RejectedTreeEntry }[] = [];
    let rootRejection: RejectedTreeEntry | null = null;
    for (const rej of rejectedEntries) {
      const normRej = rej.path.replace(/^\/+|\/+$/g, "").toLowerCase();
      if (normRej === "") {
        rootRejection ??= rej;
        continue;
      }
      if (!rejectedByLower.has(normRej)) rejectedByLower.set(normRej, rej);
      rejectedDirPrefixes.push({ prefix: `${normRej}/`, entry: rej });
    }
    const matchingRejectionFor = (relPath: string): RejectedTreeEntry | null => {
      if (rootRejection) return rootRejection;
      const lower = relPath.toLowerCase();
      const exact = rejectedByLower.get(lower);
      if (exact) return exact;
      for (const { prefix, entry } of rejectedDirPrefixes) {
        if (lower.startsWith(prefix)) {
          return entry;
        }
      }
      return null;
    };

    // Pre-pass 3.5: Resolve stable page IDs & title collisions on untracked remote files BEFORE classification.
    // Prevents a first pull with a different filename and matching title/ID from silently overwriting
    // an existing workspace page without a merge base.
    const eligibleByKey = new Map<string, WikiRow>(eligiblePages.map((p) => [pageKey(p.folder, p.title), p]));
    const preHandledPaths = new Set<string>();
    const nextManifest: Record<string, ManifestEntry> = {};

    for (const [relPath, remoteContent] of [...remoteFiles.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (secretState.manifest[relPath]) continue; // Tracked path goes through 3-way reconciliation below.
      if (localByPath.has(relPath)) continue; // Same-path collision handled in reconciliation below.

      const parsedOutcome = parseRemoteNoteSafe(relPath, remoteContent, defs);
      if (!parsedOutcome.ok) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "frontmatter_error",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent,
          detail: parsedOutcome.detail,
        });
        preHandledPaths.add(relPath);
        continue;
      }

      const parsed = parsedOutcome.note;
      // Restricted page collision by stable ID or (folder, title).
      if (
        (parsed.vanrId && restrictedPageIds.has(parsed.vanrId)) ||
        restrictedKeys.has(pageKey(parsed.folder, parsed.title))
      ) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict({
          path: relPath,
          kind: "restricted_collision",
          slug: null,
          title: baseTitle,
          localContent: null,
          remoteContent: null,
        });
        preHandledPaths.add(relPath);
        continue;
      }

      const matchedPage =
        (parsed.vanrId ? eligibleById.get(parsed.vanrId) : undefined) ??
        eligibleByKey.get(pageKey(parsed.folder, parsed.title));

      if (matchedPage) {
        const existingLocalPath = localPathByPageId.get(matchedPage.id);
        if (existingLocalPath && existingLocalPath !== relPath) {
          if (samePageSemantics(matchedPage, parsed, defs)) {
            // Identical content on both sides -> converge cleanly under the remote path without duplicating/deleting.
            const moved = localByPath.get(existingLocalPath);
            if (moved) {
              localByPath.delete(existingLocalPath);
              localByPath.set(relPath, moved);
              localPathByPageId.set(matchedPage.id, relPath);
              const lSha = sha256Hex(moved.content);
              const rSha = sha256Hex(remoteContent);
              nextManifest[relPath] = {
                pageId: matchedPage.id,
                slug: matchedPage.slug,
                sha256: rSha,
                localSha256: lSha,
                remoteSha256: rSha,
                contentDeflated: packText(remoteContent),
              };
              preHandledPaths.add(relPath);
              preHandledPaths.add(existingLocalPath);
            }
          } else {
            // Both sides already have different content and lack a common merge base -> require explicit conflict decision.
            const localEntry = localByPath.get(existingLocalPath);
            recordConflict(
              {
                path: relPath,
                kind: "content",
                slug: matchedPage.slug,
                title: matchedPage.title,
                localContent: localEntry?.content ?? renderPageMarkdown(matchedPage, defs),
                remoteContent,
                detail: `Existing workspace page "${matchedPage.title}" differs from remote "${relPath}" with no common sync base`,
              },
              matchedPage.id,
            );
            preHandledPaths.add(relPath);
            preHandledPaths.add(existingLocalPath);
            const prevManifest = secretState.manifest[existingLocalPath];
            if (prevManifest) nextManifest[existingLocalPath] = prevManifest;
          }
        }
      }
    }

    // Detect cross-side case collisions between local paths and remote paths (e.g., local `Alpha.md` vs
    // remote `alpha.md`) BEFORE classification so sync NEVER writes both casings into the repository!
    const remoteByLower = new Map<string, string>();
    for (const rp of remoteFiles.keys()) {
      if (!preHandledPaths.has(rp)) remoteByLower.set(rp.toLowerCase(), rp);
    }
    for (const [lp, localEntry] of localByPath.entries()) {
      if (preHandledPaths.has(lp)) continue;
      const matchingRemote = remoteByLower.get(lp.toLowerCase());
      if (matchingRemote && matchingRemote !== lp) {
        recordConflict(
          {
            path: lp,
            kind: "path_unsupported",
            slug: localEntry.page.slug,
            title: localEntry.page.title,
            localContent: localEntry.content,
            remoteContent: remoteFiles.get(matchingRemote) ?? null,
            detail: `Case-colliding local and remote paths ("${lp}" vs "${matchingRemote}")`,
          },
          localEntry.page.id,
        );
        preHandledPaths.add(lp);
        preHandledPaths.add(matchingRemote);
        const prevLocal = secretState.manifest[lp];
        if (prevLocal) nextManifest[lp] = prevLocal;
        const prevRemote = secretState.manifest[matchingRemote];
        if (prevRemote) nextManifest[matchingRemote] = prevRemote;
      }
    }

    // 4. Plan 3-way reconciliation across union(base, local, remote).
    const allPaths = new Set<string>([
      ...Object.keys(secretState.manifest),
      ...localByPath.keys(),
      ...remoteFiles.keys(),
    ]);

    const actor: ActorRef = { type: "person", id: me.userId };
    const stagedWrites: StagedRemoteWrite[] = [];
    const stagedDeletes: StagedRemoteDelete[] = [];
    const pagesToCreate: { path: string; note: ParsedRemoteNote; content: string }[] = [];
    const pagesToUpdate: {
      path: string;
      row: WikiRow;
      note: ParsedRemoteNote;
      finalContent: string;
      alsoPush: boolean;
      prevManifestEntry: ManifestEntry | undefined;
    }[] = [];
    const pagesToTrash: { path: string; row: WikiRow; prevManifestEntry: ManifestEntry | undefined }[] = [];

    const checkRestrictedCollision = (relPath: string, content: string): boolean => {
      const { folder, baseTitle } = titleFromRelPath(relPath);
      const fm = splitFrontmatter(content);
      const meta = vaultMeta(fm.data);
      for (const [k, v] of Object.entries(meta.rest)) {
        if (k.toLowerCase() === VANR_ID_KEY && typeof v === "string" && restrictedPageIds.has(v.trim())) {
          return true;
        }
      }
      const noteTitle = (meta.title ?? baseTitle)
        .replace(new RegExp(TITLE_BREAKS_LINK.source, "g"), "")
        .trim()
        .slice(0, 200);
      return restrictedKeys.has(pageKey(folder, noteTitle));
    };

    // Emit conflicts for non-hidden rejected remote tree entries not already represented in `allPaths`.
    const surfacedRejected = new Set<string>();

    for (const relPath of [...allPaths].sort()) {
      if (preHandledPaths.has(relPath)) continue;

      const baseEntry = secretState.manifest[relPath];
      const baseContent = baseEntry ? normalizeEol(unpackText(baseEntry.contentDeflated)) : undefined;
      const local = localByPath.get(relPath);
      const remote = remoteFiles.get(relPath);

      // Guard against unsupported/rejected/case-colliding remote tree entries: preserve both sides!
      const rej = matchingRejectionFor(relPath);
      if (rej) {
        surfacedRejected.add(rej.path.toLowerCase());
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict(
          {
            path: relPath,
            kind: "path_unsupported",
            slug: local?.page.slug ?? null,
            title: local?.page.title ?? baseTitle,
            localContent: local?.content ?? null,
            remoteContent: null,
            detail: rej.reason,
          },
          local?.page.id,
        );
        if (baseEntry) nextManifest[relPath] = baseEntry;
        continue;
      }

      // ACL protection: if previously tracked page became restricted, never export, delete, or overwrite it.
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
          const sha = sha256Hex(localContent);
          const nextEntry: ManifestEntry = {
            pageId: local.page.id,
            slug: local.page.slug,
            sha256: sha,
            localSha256: sha,
            remoteSha256: sha,
            contentDeflated: packText(localContent),
          };
          stagedWrites.push({
            pageId: local.page.id,
            plannedVersion: local.page.version,
            relPath,
            fullPath: full,
            bytes: enc.encode(localContent),
            prevManifestEntry: baseEntry,
            nextManifestEntry: nextEntry,
          });
          nextManifest[relPath] = nextEntry;
        } else if (baseEntry) {
          // Local page was either deleted OR moved to another folder/path (`movedToPath`).
          const movedTo = localPathByPageId.get(baseEntry.pageId);
          stagedDeletes.push({
            pageId: baseEntry.pageId,
            relPath,
            fullPath: full,
            prevManifestEntry: baseEntry,
            ...(movedTo && movedTo !== relPath ? { movedToPath: movedTo } : {}),
          });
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
          if (checkRestrictedCollision(relPath, remote)) {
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
          const parsedOutcome = parseRemoteNoteSafe(relPath, remote, defs);
          if (!parsedOutcome.ok) {
            const { baseTitle } = titleFromRelPath(relPath);
            recordConflict(
              {
                path: relPath,
                kind: "frontmatter_error",
                slug: local?.page.slug ?? null,
                title: local?.page.title ?? baseTitle,
                localContent: local?.content ?? null,
                remoteContent: remote,
                detail: parsedOutcome.detail,
              },
              local?.page.id,
            );
            if (baseEntry) nextManifest[relPath] = baseEntry;
            continue;
          }
          const parsed = parsedOutcome.note;
          defs = parsed.nextDefs;
          if (local?.page) {
            pagesToUpdate.push({
              path: relPath,
              row: local.page,
              note: parsed,
              finalContent: remote,
              alsoPush: false,
              prevManifestEntry: baseEntry,
            });
          } else {
            // Truly new remote page (identity collisions against existing local pages were already resolved above).
            pagesToCreate.push({ path: relPath, note: parsed, content: remote });
          }
        } else if (local) {
          // Remote deleted an unmodified tracked page -> move to wiki trash (rechecked under page lock!).
          pagesToTrash.push({ path: relPath, row: local.page, prevManifestEntry: baseEntry });
        }
        continue;
      }

      // Case 5: Both sides changed differently (or first sync same-path collision with no merge base).
      if (baseEntry) nextManifest[relPath] = baseEntry;

      if (localContent === undefined || remote === undefined) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict(
          {
            path: relPath,
            kind: "delete_modify",
            slug: local?.page.slug ?? null,
            title: local?.page.title ?? baseTitle,
            localContent: localContent ?? null,
            remoteContent: remote ?? null,
          },
          local?.page.id,
        );
        continue;
      }

      if (checkRestrictedCollision(relPath, remote)) {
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

      // If no base (first sync on same filename), check semantic identity before declaring a conflict.
      if (baseContent === undefined && local) {
        const parsedOutcome = parseRemoteNoteSafe(relPath, remote, defs);
        if (!parsedOutcome.ok) {
          recordConflict(
            {
              path: relPath,
              kind: "frontmatter_error",
              slug: local.page.slug,
              title: local.page.title,
              localContent,
              remoteContent: remote,
              detail: parsedOutcome.detail,
            },
            local.page.id,
          );
          continue;
        }
        if (samePageSemantics(local.page, parsedOutcome.note, defs)) {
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
          continue;
        }
      }

      // Attempt clean 3-way merge when we have a common base and valid non-clashing frontmatter.
      let mergedSuccessfully = false;
      if (baseContent !== undefined && local) {
        const baseFm = splitFrontmatter(baseContent);
        const localFm = splitFrontmatter(localContent);
        const remoteFm = splitFrontmatter(remote);
        if (remoteFm.error !== null) {
          recordConflict(
            {
              path: relPath,
              kind: "frontmatter_error",
              slug: local.page.slug,
              title: local.page.title,
              localContent,
              remoteContent: remote,
              detail: `Frontmatter YAML parse error (${remoteFm.error}) in "${relPath}"`,
            },
            local.page.id,
          );
          continue;
        }
        const stripId = (obj: Record<string, unknown>) =>
          Object.fromEntries(Object.entries(obj).filter(([k]) => k.toLowerCase() !== VANR_ID_KEY));
        const baseMetaJson = JSON.stringify(stripId(baseFm.data));
        const localMetaJson = JSON.stringify(stripId(localFm.data));
        const remoteMetaJson = JSON.stringify(stripId(remoteFm.data));
        const metaCompatible =
          localMetaJson === remoteMetaJson ||
          localMetaJson === baseMetaJson ||
          remoteMetaJson === baseMetaJson;
        if (metaCompatible) {
          const merged = merge3(baseFm.body, localFm.body, remoteFm.body);
          if (merged.ok && merged.text.length <= MAX_BODY) {
            const winningMeta = {
              [VANR_ID_KEY]: local.page.id,
              ...(remoteMetaJson !== baseMetaJson ? stripId(remoteFm.data) : stripId(localFm.data)),
            };
            const head =
              formatFrontmatter(winningMeta) ||
              (splitFrontmatter(merged.text).body !== merged.text ? "---\n---\n" : "");
            const mergedFull = `${head}${merged.text}`;
            const parsedOutcome = parseRemoteNoteSafe(relPath, mergedFull, defs);
            if (!parsedOutcome.ok) {
              recordConflict(
                {
                  path: relPath,
                  kind: "frontmatter_error",
                  slug: local.page.slug,
                  title: local.page.title,
                  localContent,
                  remoteContent: remote,
                  detail: parsedOutcome.detail,
                },
                local.page.id,
              );
              continue;
            }
            defs = parsedOutcome.note.nextDefs;
            pagesToUpdate.push({
              path: relPath,
              row: local.page,
              note: parsedOutcome.note,
              finalContent: mergedFull,
              alsoPush: direction !== "pull",
              prevManifestEntry: baseEntry,
            });
            mergedSuccessfully = true;
          }
        }
      }

      if (!mergedSuccessfully) {
        const { baseTitle } = titleFromRelPath(relPath);
        recordConflict(
          {
            path: relPath,
            kind: "content",
            slug: local?.page.slug ?? null,
            title: local?.page.title ?? baseTitle,
            localContent,
            remoteContent: remote,
          },
          local?.page.id,
        );
      }
    }

    // Surface any remaining non-hidden rejected remote tree entries (symlinks, submodules, case collisions, invalid UTF-8).
    for (const rej of rejectedEntries) {
      if (rej.isHidden || surfacedRejected.has(rej.path.toLowerCase())) continue;
      surfacedRejected.add(rej.path.toLowerCase());
      const { baseTitle } = titleFromRelPath(rej.path);
      recordConflict({
        path: rej.path,
        kind: "path_unsupported",
        slug: null,
        title: baseTitle,
        localContent: null,
        remoteContent: null,
        detail: rej.reason,
      });
    }

    // Verify lease is still valid before committing ANY local database mutations.
    await assertLeaseHeld(deps, me.workspaceId, lease);

    const fenceWriteTx = async (tx: Pick<Db, "select" | "update">) => {
      if (overrides?.onBeforeCommitWrite) {
        await overrides.onBeforeCommitWrite(tx);
      }
      await assertLeaseHeldInDb(tx, deps, me.workspaceId, lease, { lockRow: true });
    };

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
        fenceWriteTx,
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
      await savePropSchema(deps, me.workspaceId, defs, schemaNow.version, actor, fenceWriteTx);
    }

    for (const item of pagesToUpdate) {
      await assertLeaseHeld(deps, me.workspaceId, lease);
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
          inTx: async (tx, locked) => {
            await fenceWriteTx(tx);
            // Enforce workspace-wide ACL inside locked transaction so a concurrent restriction cannot be bypassed.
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
          skippedRestricted++;
          const { baseTitle } = titleFromRelPath(item.path);
          recordConflict({
            path: item.path,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
          if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
          continue;
        }
        if (err instanceof HttpError && err.code === "wiki.stale_draft") {
          recordConflict(
            {
              path: item.path,
              kind: "content",
              slug: item.row.slug,
              title: item.row.title,
              localContent: null,
              remoteContent: item.finalContent,
              detail: "Page was edited concurrently during Git sync",
            },
            item.row.id,
          );
          if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
          continue;
        }
        throw err;
      }
      updatedCount++;
      const rendered = renderPageMarkdown(saved, defs);
      const lSha = sha256Hex(rendered);
      if (item.alsoPush) {
        const full = repoFullPath(secretState.baseDir, item.path);
        const nextEntry: ManifestEntry = {
          pageId: saved.id,
          slug: saved.slug,
          sha256: lSha,
          localSha256: lSha,
          remoteSha256: lSha,
          contentDeflated: packText(rendered),
        };
        stagedWrites.push({
          pageId: saved.id,
          plannedVersion: saved.version,
          relPath: item.path,
          fullPath: full,
          bytes: enc.encode(rendered),
          prevManifestEntry: item.prevManifestEntry,
          nextManifestEntry: nextEntry,
        });
        nextManifest[item.path] = nextEntry;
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

    if (pagesToTrash.length > 0 && overrides?.onBeforeTrash) {
      await overrides.onBeforeTrash();
    }

    for (const item of pagesToTrash) {
      await assertLeaseHeld(deps, me.workspaceId, lease);
      try {
        await trashPage(deps, item.row, me, async (tx, locked) => {
          await fenceWriteTx(tx);
          // Recheck workspace-wide ACL and exact planned version under the committing page lock!
          if (locked.access !== null) {
            throw new HttpError(
              409,
              "wiki.git.restricted_collision",
              "Restricted pages cannot be trashed by Git sync",
            );
          }
          if (locked.version !== item.row.version) {
            throw new HttpError(
              409,
              "wiki.git.version_changed",
              "Page was edited concurrently before Git sync could trash it",
            );
          }
        });
        deletedCount++;
      } catch (err) {
        if (err instanceof HttpError && err.code === "wiki.git.restricted_collision") {
          skippedRestricted++;
          const { baseTitle } = titleFromRelPath(item.path);
          recordConflict({
            path: item.path,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
          if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
          continue;
        }
        if (err instanceof HttpError && err.code === "wiki.git.version_changed") {
          recordConflict(
            {
              path: item.path,
              kind: "delete_modify",
              slug: item.row.slug,
              title: item.row.title,
              localContent: null,
              remoteContent: null,
              detail: "Page was edited locally before remote deletion could be applied",
            },
            item.row.id,
          );
          if (item.prevManifestEntry) nextManifest[item.path] = item.prevManifestEntry;
          continue;
        }
        if (err instanceof HttpError && err.status === 404) {
          // Already trashed concurrently.
          continue;
        }
        throw err;
      }
    }

    // 6. Recheck workspace-wide ACL, planned version, and lease right at the point of Git push!
    if ((stagedWrites.length > 0 || stagedDeletes.length > 0) && overrides?.onBeforePush) {
      await overrides.onBeforePush();
    }

    const repoWrites = new Map<string, Uint8Array>();
    const repoDeletes = new Set<string>();
    const acceptedWrites: StagedRemoteWrite[] = [];
    const acceptedDeletes: StagedRemoteDelete[] = [];
    const acceptedWriteByPageId = new Map<string, StagedRemoteWrite>();

    if (direction !== "pull" && (stagedWrites.length > 0 || stagedDeletes.length > 0)) {
      await assertLeaseHeld(deps, me.workspaceId, lease);

      const stagedIds = [
        ...new Set([...stagedWrites.map((w) => w.pageId), ...stagedDeletes.map((d) => d.pageId)]),
      ];
      const freshRows =
        stagedIds.length > 0
          ? await deps.db
              .select({
                id: knowledgePages.id,
                slug: knowledgePages.slug,
                title: knowledgePages.title,
                version: knowledgePages.version,
                access: knowledgePages.access,
                deletedAt: knowledgePages.deletedAt,
              })
              .from(knowledgePages)
              .where(
                and(eq(knowledgePages.workspaceId, me.workspaceId), inArray(knowledgePages.id, stagedIds)),
              )
          : [];
      const freshById = new Map(freshRows.map((r) => [r.id, r]));

      for (const write of stagedWrites) {
        const current = freshById.get(write.pageId);
        if (!current || current.deletedAt !== null) {
          // Page was trashed/deleted mid-sync -> do not push stale bytes.
          if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
          else delete nextManifest[write.relPath];
          const { baseTitle } = titleFromRelPath(write.relPath);
          recordConflict({
            path: write.relPath,
            kind: "delete_modify",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
            detail: "Page was deleted concurrently before Git push",
          });
          continue;
        }
        if (current.access !== null) {
          // Page became restricted mid-sync -> MUST NOT export!
          skippedRestricted++;
          if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
          else delete nextManifest[write.relPath];
          const { baseTitle } = titleFromRelPath(write.relPath);
          recordConflict({
            path: write.relPath,
            kind: "restricted_collision",
            slug: null,
            title: baseTitle,
            localContent: null,
            remoteContent: null,
          });
          continue;
        }
        if (current.version !== write.plannedVersion) {
          // Page was edited concurrently -> skip exporting stale snapshot and report conflict.
          if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
          else delete nextManifest[write.relPath];
          recordConflict(
            {
              path: write.relPath,
              kind: "content",
              slug: current.slug,
              title: current.title,
              localContent: null,
              remoteContent: null,
              detail: "Page changed concurrently before Git push; re-run sync to push the latest version",
            },
            current.id,
          );
          continue;
        }
        repoWrites.set(write.fullPath, write.bytes);
        acceptedWrites.push(write);
        acceptedWriteByPageId.set(write.pageId, write);
        nextManifest[write.relPath] = write.nextManifestEntry;
      }

      for (const del of stagedDeletes) {
        const current = freshById.get(del.pageId);
        if (del.movedToPath) {
          // Authorized folder move: permit deleting old remote path ONLY when the new path write
          // for the exact same page passed live ACL & version checks and is staged in this commit!
          const movedWrite = acceptedWriteByPageId.get(del.pageId);
          if (
            !movedWrite ||
            movedWrite.relPath !== del.movedToPath ||
            !current ||
            current.deletedAt !== null ||
            current.access !== null
          ) {
            if (current?.access !== null) skippedRestricted++;
            nextManifest[del.relPath] = del.prevManifestEntry;
            continue;
          }
          repoDeletes.add(del.fullPath);
          acceptedDeletes.push(del);
          continue;
        }
        if (current && current.deletedAt === null) {
          // Page was restored or became restricted mid-sync -> do not delete from remote!
          if (current.access !== null) skippedRestricted++;
          nextManifest[del.relPath] = del.prevManifestEntry;
          continue;
        }
        repoDeletes.add(del.fullPath);
        acceptedDeletes.push(del);
      }
    }

    let pushedCount = 0;
    let finalCommitSha = remoteHeadOid;

    if (direction !== "pull" && (repoWrites.size > 0 || repoDeletes.size > 0)) {
      await assertLeaseHeld(deps, me.workspaceId, lease);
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

        if (overrides?.onBeforeGitUpload) {
          await overrides.onBeforeGitUpload();
        }
        // Final upload-time ACL, version, and lease recheck IMMEDIATELY before git.push!
        await assertLeaseHeld(deps, me.workspaceId, lease);
        const uploadCheckIds = [
          ...new Set([...acceptedWrites.map((w) => w.pageId), ...acceptedDeletes.map((d) => d.pageId)]),
        ];
        const uploadFreshRows =
          uploadCheckIds.length > 0
            ? await deps.db
                .select({
                  id: knowledgePages.id,
                  slug: knowledgePages.slug,
                  title: knowledgePages.title,
                  version: knowledgePages.version,
                  access: knowledgePages.access,
                  deletedAt: knowledgePages.deletedAt,
                })
                .from(knowledgePages)
                .where(
                  and(
                    eq(knowledgePages.workspaceId, me.workspaceId),
                    inArray(knowledgePages.id, uploadCheckIds),
                  ),
                )
            : [];
        const uploadFreshById = new Map(uploadFreshRows.map((r) => [r.id, r]));
        let uploadAborted = false;

        for (const write of acceptedWrites) {
          const current = uploadFreshById.get(write.pageId);
          if (!current || current.deletedAt !== null) {
            uploadAborted = true;
            const { baseTitle } = titleFromRelPath(write.relPath);
            recordConflict({
              path: write.relPath,
              kind: "delete_modify",
              slug: null,
              title: baseTitle,
              localContent: null,
              remoteContent: null,
              detail: "Page was deleted concurrently right before Git upload",
            });
          } else if (current.access !== null) {
            uploadAborted = true;
            skippedRestricted++;
            const { baseTitle } = titleFromRelPath(write.relPath);
            recordConflict({
              path: write.relPath,
              kind: "restricted_collision",
              slug: null,
              title: baseTitle,
              localContent: null,
              remoteContent: null,
            });
          } else if (current.version !== write.plannedVersion) {
            uploadAborted = true;
            recordConflict(
              {
                path: write.relPath,
                kind: "content",
                slug: current.slug,
                title: current.title,
                localContent: null,
                remoteContent: null,
                detail:
                  "Page changed concurrently right before Git upload; re-run sync to push the latest version",
              },
              current.id,
            );
          }
        }
        for (const del of acceptedDeletes) {
          const current = uploadFreshById.get(del.pageId);
          if (del.movedToPath) {
            if (!current || current.deletedAt !== null || current.access !== null) {
              uploadAborted = true;
            }
          } else if (current && current.deletedAt === null) {
            uploadAborted = true;
            if (current.access !== null) skippedRestricted++;
          }
        }

        if (uploadAborted) {
          // Roll back unpushed manifest updates so nothing is marked synced when upload is aborted.
          for (const write of acceptedWrites) {
            if (write.prevManifestEntry) nextManifest[write.relPath] = write.prevManifestEntry;
            else delete nextManifest[write.relPath];
          }
          for (const del of acceptedDeletes) {
            nextManifest[del.relPath] = del.prevManifestEntry;
          }
        } else {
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
    }

    if (overrides?.onBeforeFinalize) {
      await overrides.onBeforeFinalize();
    }

    const syncedAt = deps.now().toISOString();
    const summary: WikiGitSyncSummary = {
      at: syncedAt,
      commitSha: finalCommitSha,
      conflicts,
      created: createdCount,
      deleted: deletedCount,
      pushed: pushedCount,
      skippedRestricted,
      status: conflicts.length > 0 ? "conflict" : "ok",
      updated: updatedCount,
    };

    const updatedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastCommitSha: finalCommitSha,
      lastSyncAt: syncedAt,
      lastError: null,
      lastSync: summary,
      conflictPageIds,
      manifest: nextManifest,
    };
    const finalized = await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, updatedSecret);
    if (!finalized) {
      throw new HttpError(
        409,
        "wiki.git.lease_lost",
        "Wiki Git sync lease expired or configuration changed mid-sync",
      );
    }

    const filteredSummary =
      (await filterSummaryForViewer(deps, me.workspaceId, updatedSecret, viewer)) ?? summary;
    return {
      config: toPublicConfig(remoteUrl, updatedSecret, filteredSummary),
      summary: filteredSummary,
    };
  } catch (err) {
    const safeError = redactGitText(err, secretsForRedaction) || "Wiki Git sync failed";
    // Persist sanitized failure status ONLY if our lease & config version are still active (never upserts!).
    const failedSecret: StoredWikiGitSecret = {
      ...secretState,
      lastError: safeError,
    };
    await finalizeSyncRow(deps, me.workspaceId, lease, remoteUrl, failedSecret).catch(() => {});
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
    await releaseSyncLock(deps, me.workspaceId, lease);
  }
}
