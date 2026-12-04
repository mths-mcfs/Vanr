// Search vectors and local reranking. Voyage (voyage-4, 1024 dimensions) runs with VOYAGE_API_KEY for
// public/workspace chunks; localEmbedder() and localReranker() talk exclusively to loopback endpoints
// (127.0.0.1, ::1, localhost) with manual redirect validation so private channels and DMs never leave the host.
// Without an external service (tests, dev), fakeEmbedder gives deterministic vectors from letter trigrams.
import { z } from "zod";
import { fold } from "./text";

export const EMBED_DIMS = 1024;
const LOCAL_TIMEOUT_MS = 30_000;
const MAX_LOCAL_REDIRECTS = 3;
/** TEI default `--max-client-batch-size` is 32 inputs per request. */
const LOCAL_EMBED_BATCH_MAX = 32;
/** pgvector halfvec finite range ceiling (IEEE 754 float16 max is 65504). */
const HALFVEC_MAX = 65_504;

export interface EmbedResult {
  vectors: number[][];
  /** Billed tokens (recorded in the ledger as `embedding`). */
  tokens: number;
}

export interface Embedder {
  /** Model name (sent over the wire and recorded in the usage ledger). */
  readonly model: string;
  /**
   * Optional provider-qualified provenance key stored in `search_chunks.embedding_model`.
   * Defaults to `embedderStorageKey(embedder)` (`local:<model>` vs `voyage:<model>`).
   */
  readonly storageKey?: string;
  /**
   * True only for loopback-bound local embedders: private channels, DMs and restricted wiki pages may
   * be embedded locally. Cloud embedders leave this unset or false.
   */
  readonly isLocal?: boolean;
  /** `document` when indexing, `query` when searching (Voyage uses different prompts). */
  embed(texts: readonly string[], kind: "document" | "query"): Promise<EmbedResult>;
}

/**
 * Provider-qualified storage identity for `search_chunks.embedding_model`, preventing a local model
 * named `voyage-4` (`local:voyage-4`) from colliding with cloud Voyage (`voyage:voyage-4`).
 */
export function embedderStorageKey(embedder: Pick<Embedder, "model" | "isLocal" | "storageKey">): string {
  if (embedder.storageKey) return embedder.storageKey;
  return `${embedder.isLocal ? "local" : "voyage"}:${embedder.model}`;
}

export interface RerankResult {
  /** Candidate indices sorted by descending relevance. */
  order: number[];
  /** Score for each index in `order` (same length). */
  scores: number[];
}

export type LocalRerankProtocol = "cohere" | "tei";

export interface Reranker {
  readonly model: string;
  readonly isLocal?: boolean;
  rerank(query: string, documents: readonly string[]): Promise<RerankResult>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True only for http(s) URLs targeting strict loopback (`127.0.0.1`, `::1`, `localhost`) without userinfo. */
export function isLoopbackUrl(raw: string | URL): boolean {
  let url: URL;
  try {
    url = raw instanceof URL ? raw : new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/** Validates that a URL is strict loopback (`127.0.0.1`, `::1`, `localhost`), throwing otherwise. */
export function assertLoopbackUrl(raw: string | URL, label = "local endpoint"): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.toString()) : new URL(raw);
  } catch {
    throw new Error(`${label}: invalid URL`);
  }
  if (!isLoopbackUrl(url)) {
    throw new Error(`${label}: must target loopback (127.0.0.1, ::1, or localhost)`);
  }
  return url;
}

/** Overflow-safe L2 normalization (`maxAbs` scaling). Rejects empty, non-finite, or all-zero vectors. */
function normalizeNonZero(v: readonly number[], label: string): number[] {
  if (v.length === 0) throw new Error(`${label}: empty embedding vector`);
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) {
    const x = v[i] as number;
    if (!Number.isFinite(x)) throw new Error(`${label}: non-finite embedding value`);
    const a = Math.abs(x);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) throw new Error(`${label}: zero embedding vector`);
  let sumSq = 0;
  for (let i = 0; i < v.length; i++) {
    const scaled = (v[i] as number) / maxAbs;
    sumSq += scaled * scaled;
  }
  const norm = Math.sqrt(sumSq);
  const out = new Array<number>(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] as number) / maxAbs / norm;
  return out;
}

function normalize(v: readonly number[]): number[] {
  let maxAbs = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i] as number);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) return v.map(() => 0);
  let sumSq = 0;
  for (let i = 0; i < v.length; i++) {
    const scaled = (v[i] as number) / maxAbs;
    sumSq += scaled * scaled;
  }
  const norm = Math.sqrt(sumSq) || 1;
  return v.map((x) => x / maxAbs / norm);
}

/**
 * Projects a finite nonzero vector of any positive dimension onto `EMBED_DIMS` (1024) with
 * overflow-safe L2 normalization so every component lies strictly within `[-1, 1]` (safe for pgvector `halfvec`):
 * - 1024 dims: L2-normalized.
 * - < 1024 dims: L2-normalized and zero-padded (exact cosine similarity preserved).
 * - > 1024 dims: Matryoshka prefix truncation to 1024 + L2-normalization.
 */
export function projectEmbedding(v: readonly number[]): number[] {
  if (v.length === 0) throw new Error("local embedder: empty embedding vector");
  if (v.length === EMBED_DIMS) return normalizeNonZero(v, "local embedder");
  if (v.length > EMBED_DIMS) return normalizeNonZero(v.slice(0, EMBED_DIMS), "local embedder");
  const unit = normalizeNonZero(v, "local embedder");
  const out = new Array<number>(EMBED_DIMS).fill(0);
  for (let i = 0; i < unit.length; i++) out[i] = unit[i] as number;
  return out;
}

/** 32-bit FNV-1a. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Deterministic and offline: sum of the word trigrams (with edges) over 1024 positions. */
export function fakeEmbedder(opts?: { model?: string; isLocal?: boolean }): Embedder & { calls: number } {
  const self = {
    model: opts?.model ?? "fake-embed",
    ...(opts?.isLocal ? { isLocal: true as const } : {}),
    calls: 0,
    async embed(texts: readonly string[]): Promise<EmbedResult> {
      self.calls++;
      const vectors = texts.map((t) => {
        const v = new Array<number>(EMBED_DIMS).fill(0);
        for (const w of fold(t).match(/[\p{L}\p{N}]+/gu) ?? []) {
          const padded = ` ${w} `;
          for (let i = 0; i + 3 <= padded.length; i++) {
            const h = hash(padded.slice(i, i + 3));
            v[h % EMBED_DIMS] = (v[h % EMBED_DIMS] ?? 0) + (h & 0x10000 ? 1 : -1);
          }
        }
        return normalize(v);
      });
      const tokens = texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0);
      return { vectors, tokens };
    },
  };
  return self;
}

const count = z.number().int().nonnegative();

/** The body of a Voyage embeddings response, as far as this module reads it. */
const VoyageResponse = z.object({
  data: z.array(z.object({ embedding: z.array(z.number().finite()).length(EMBED_DIMS), index: count })),
  usage: z.object({ total_tokens: count.optional() }).optional(),
});

/**
 * The response as vectors in the order of the texts: exactly one per text, with unique indices covering
 * 0..n-1. Anything else is an error, so a vector never lands on the wrong text.
 */
function parseVoyage(json: unknown, texts: number): EmbedResult {
  const body = VoyageResponse.safeParse(json);
  if (!body.success) throw new Error("voyage: unexpected response");
  const vectors: number[][] = new Array(texts);
  for (const d of body.data.data) {
    if (d.index >= texts || vectors[d.index]) throw new Error("voyage: vectors do not match the texts");
    let maxAbs = 0;
    for (let i = 0; i < d.embedding.length; i++) {
      const a = Math.abs(d.embedding[i] as number);
      if (a > maxAbs) maxAbs = a;
    }
    if (maxAbs === 0) throw new Error("voyage: zero embedding vector");
    vectors[d.index] = maxAbs > HALFVEC_MAX ? normalizeNonZero(d.embedding, "voyage") : d.embedding;
  }
  if (body.data.data.length !== texts) throw new Error("voyage: vectors do not match the texts");
  return { vectors, tokens: body.data.usage?.total_tokens ?? 0 };
}

/** Voyage AI (https://docs.voyageai.com/reference/embeddings-api). Without a key in the environment: unused. */
export function voyageEmbedder(opts: { apiKey: string; model?: string; fetch?: typeof fetch }): Embedder {
  const model = opts.model ?? "voyage-4";
  const doFetch = opts.fetch ?? fetch;
  return {
    model,
    async embed(texts, kind) {
      const res = await doFetch("https://api.voyageai.com/v1/embeddings", {
        method: "POST",
        headers: { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ input: texts, model, input_type: kind, output_dimension: EMBED_DIMS }),
      });
      if (!res.ok) throw new Error(`voyage ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return parseVoyage(await res.json(), texts.length);
    },
  };
}

/**
 * Fetches a strict loopback endpoint with `redirect: "manual"` and `proxy: false` (bypassing
 * `HTTP_PROXY` / `HTTPS_PROXY` so private text never routes off loopback). Any redirect off
 * loopback is refused immediately; only 307/308 redirects that remain on loopback are followed.
 */
async function loopbackFetch(
  doFetch: typeof fetch,
  url: URL,
  init: Omit<RequestInit, "redirect">,
  label: string,
): Promise<Response> {
  let current = assertLoopbackUrl(url, label);
  const initialOrigin = current.origin;
  let headers = new Headers(init.headers);
  for (let hop = 0; hop <= MAX_LOCAL_REDIRECTS; hop++) {
    const reqInit = { ...init, headers, redirect: "manual", proxy: false } as RequestInit;
    const res = await doFetch(current.toString(), reqInit);
    if (res.status < 300 || res.status >= 400) return res;
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get("location");
    if (!location) throw new Error(`${label}: redirect ${res.status} without location`);
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(`${label}: invalid redirect location`);
    }
    const nextLoopback = assertLoopbackUrl(next, `${label} redirect`);
    if (res.status !== 307 && res.status !== 308) {
      throw new Error(`${label}: redirect ${res.status} is not allowed`);
    }
    if (nextLoopback.origin !== initialOrigin) {
      headers = new Headers(headers);
      headers.delete("authorization");
    }
    current = nextLoopback;
  }
  throw new Error(`${label}: too many redirects`);
}

function endpointUrl(
  raw: string,
  leaf: "embeddings" | "rerank",
  label: string,
  style: "v1" | "root" = "v1",
): URL {
  const url = assertLoopbackUrl(raw, label);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith(`/${leaf}`)) {
    url.pathname = path;
    return url;
  }
  if (style === "root") {
    url.pathname = `${path}/${leaf}`;
    return url;
  }
  url.pathname = path.endsWith("/v1") ? `${path}/${leaf}` : `${path}/v1/${leaf}`;
  return url;
}

const OpenAiEmbedResponse = z.object({
  data: z.array(
    z.object({
      embedding: z.array(z.number().finite()).min(1),
      index: count.optional(),
    }),
  ),
  usage: z
    .object({
      total_tokens: count.optional(),
      prompt_tokens: count.optional(),
    })
    .optional(),
});

function parseLocalEmbed(
  json: unknown,
  texts: number,
  expectedDims: number | null,
): EmbedResult & { dims: number } {
  const body = OpenAiEmbedResponse.safeParse(json);
  if (!body.success) throw new Error("local embedder: unexpected response");
  if (body.data.data.length !== texts) throw new Error("local embedder: vectors do not match the texts");
  const vectors: number[][] = new Array(texts);
  let dims: number | null = expectedDims;
  for (let i = 0; i < body.data.data.length; i++) {
    const item = body.data.data[i] as (typeof body.data.data)[number];
    const idx = item.index ?? i;
    if (idx >= texts || vectors[idx]) throw new Error("local embedder: vectors do not match the texts");
    if (dims === null) dims = item.embedding.length;
    else if (item.embedding.length !== dims)
      throw new Error("local embedder: inconsistent vector dimensions");
    vectors[idx] = projectEmbedding(item.embedding);
  }
  return {
    vectors,
    tokens: body.data.usage?.total_tokens ?? body.data.usage?.prompt_tokens ?? 0,
    dims: dims ?? 0,
  };
}

/**
 * Local OpenAI-compatible `/v1/embeddings` provider (Ollama, llama.cpp, vLLM, TEI, LM Studio).
 * Strictly loopback-only (`127.0.0.1`, `::1`, `localhost`) with manual redirect validation.
 */
export function localEmbedder(opts: {
  url: string;
  model: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Embedder {
  const model = opts.model.trim();
  if (!model) throw new Error("local embedder: model is required");
  const target = endpointUrl(opts.url, "embeddings", "local embedder");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? LOCAL_TIMEOUT_MS;
  return {
    model,
    isLocal: true,
    async embed(texts) {
      if (!texts.length) return { vectors: [], tokens: 0 };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
      const vectors: number[][] = [];
      let tokens = 0;
      let expectedDims: number | null = null;
      for (let offset = 0; offset < texts.length; offset += LOCAL_EMBED_BATCH_MAX) {
        const slice = texts.slice(offset, offset + LOCAL_EMBED_BATCH_MAX);
        const res = await loopbackFetch(
          doFetch,
          target,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ input: slice, model }),
            signal: AbortSignal.timeout(timeoutMs),
          },
          "local embedder",
        );
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`local embedder: HTTP ${res.status}`);
        }
        const part = parseLocalEmbed(await res.json(), slice.length, expectedDims);
        expectedDims = part.dims;
        vectors.push(...part.vectors);
        tokens += part.tokens;
      }
      return { vectors, tokens };
    },
  };
}

const RerankItem = z
  .object({
    index: count,
    relevance_score: z.number().finite().optional(),
    score: z.number().finite().optional(),
  })
  .refine((r) => r.relevance_score !== undefined || r.score !== undefined, "missing score");

const RerankResponse = z.union([z.object({ results: z.array(RerankItem) }), z.array(RerankItem)]);

function parseRerank(json: unknown, docCount: number): RerankResult {
  const parsed = RerankResponse.safeParse(json);
  if (!parsed.success) throw new Error("local reranker: unexpected response");
  const items = Array.isArray(parsed.data) ? parsed.data : parsed.data.results;
  if (!items.length) throw new Error("local reranker: empty results");
  const seen = new Set<number>();
  const scored: { index: number; score: number }[] = [];
  for (const item of items) {
    if (item.index >= docCount || seen.has(item.index)) {
      throw new Error("local reranker: invalid result index");
    }
    seen.add(item.index);
    scored.push({ index: item.index, score: item.relevance_score ?? (item.score as number) });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return {
    order: scored.map((s) => s.index),
    scores: scored.map((s) => s.score),
  };
}

/**
 * Optional local loopback reranker supporting both Cohere/Jina/vLLM/llama.cpp (`protocol: "cohere"`,
 * `/v1/rerank`, `{ query, documents, top_n, model? }`) and HuggingFace TEI (`protocol: "tei"`,
 * `/rerank`, `{ query, texts }`). Strictly loopback-only (`127.0.0.1`, `::1`, `localhost`) with
 * manual redirect validation.
 */
export function localReranker(opts: {
  url: string;
  model?: string;
  protocol?: LocalRerankProtocol;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Reranker {
  const protocol: LocalRerankProtocol = opts.protocol ?? "cohere";
  const target = endpointUrl(opts.url, "rerank", "local reranker", protocol === "tei" ? "root" : "v1");
  const model = opts.model?.trim() || "local-rerank";
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? LOCAL_TIMEOUT_MS;
  return {
    model,
    isLocal: true,
    async rerank(query, documents) {
      if (documents.length <= 1) {
        return { order: documents.map((_, i) => i), scores: documents.map(() => 1) };
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
      const payload =
        protocol === "tei"
          ? { query, texts: documents }
          : {
              query,
              documents,
              top_n: documents.length,
              ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
            };
      const res = await loopbackFetch(
        doFetch,
        target,
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        },
        "local reranker",
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`local reranker: HTTP ${res.status}`);
      }
      return parseRerank(await res.json(), documents.length);
    },
  };
}
