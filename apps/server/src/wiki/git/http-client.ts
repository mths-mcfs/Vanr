import type { GitHttpRequest, GitHttpResponse, HttpClient } from "isomorphic-git";
import { HttpError } from "../../http";
import { guardedFetch, type NetPolicy, parseServerUrl } from "../../integrations/net";
import { inspectAndBoundPackPayload, type PackBoundLimits } from "../git-pack";
import { DEFAULT_GIT_NET_POLICY, WIKI_GIT_LIMITS } from "./types";
import { redactGitText } from "./validation";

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
      parseServerUrl(req.url, policy.allowPrivate, policy.allowPlaintext);
      const bodyBytes = await collectRequestBody(req.body, maxBytes, deadlineMs, now);
      const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingMs));
      const signals: AbortSignal[] = [timeoutSignal];
      if (opts.signal) signals.push(opts.signal);
      if (req.signal) signals.push(req.signal);
      const signal = signals.length === 1 ? timeoutSignal : AbortSignal.any(signals);
      const headers = new Headers(req.headers);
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
