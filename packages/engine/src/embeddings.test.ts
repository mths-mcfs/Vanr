// The Voyage response is outside data: exactly one vector per text, unique indices covering 0..n-1, the
// right dimension, finite numbers and a non-negative token count, or the call fails and nothing is stored.
// Local embedder and reranker enforce strict loopback URLs (127.0.0.1, ::1, localhost), refuse redirects
// off loopback, and project arbitrary dimensions onto EMBED_DIMS (1024).
import { describe, expect, test } from "bun:test";
import {
  assertLoopbackUrl,
  EMBED_DIMS,
  embedderStorageKey,
  isLoopbackUrl,
  localEmbedder,
  localReranker,
  projectEmbedding,
  voyageEmbedder,
} from "./embeddings";

const vector = (x: number) => Array.from({ length: EMBED_DIMS }, () => x);
const embedWith = (body: unknown) =>
  voyageEmbedder({
    apiKey: "test-key",
    fetch: (async () => Response.json(body)) as unknown as typeof fetch,
  }).embed(["first", "second"], "document");

describe("Voyage response at the boundary", () => {
  test("vectors are matched to the texts by index, in any order", async () => {
    const r = await embedWith({
      data: [
        { index: 1, embedding: vector(0.2) },
        { index: 0, embedding: vector(0.1) },
      ],
      usage: { total_tokens: 7 },
    });
    expect(r.vectors.map((v) => v[0])).toEqual([0.1, 0.2]);
    expect(r.tokens).toBe(7);
  });

  test("a repeated, missing or out-of-range index, a wrong count, dimension or token count is an error", async () => {
    const bad = [
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 0, embedding: vector(0.2) },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 2, embedding: vector(0.2) },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: -1, embedding: vector(0.2) },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 1.5, embedding: vector(0.2) },
        ],
      },
      { data: [{ index: 0, embedding: vector(0.1) }] },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 1, embedding: [0.1, 0.2] },
        ],
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 1, embedding: vector(0.2) },
        ],
        usage: { total_tokens: -1 },
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 1, embedding: vector(0.2) },
        ],
        usage: { total_tokens: 2.5 },
      },
      {
        data: [
          { index: 0, embedding: vector(0.1) },
          { index: 1, embedding: [...vector(0.2).slice(1), "x"] },
        ],
      },
    ];
    for (const body of bad) await expect(embedWith(body)).rejects.toThrow("voyage");
  });
});

describe("loopback URL guard", () => {
  test("accepts strict loopback addresses and rejects external, LAN, metadata and userinfo URLs", () => {
    for (const ok of [
      "http://127.0.0.1:11434",
      "https://127.0.0.1:8443/v1/embeddings",
      "http://localhost:8080/v1",
      "http://[::1]:11434/rerank",
    ]) {
      expect(isLoopbackUrl(ok)).toBe(true);
      expect(() => assertLoopbackUrl(ok)).not.toThrow();
    }
    for (const bad of [
      "https://api.openai.com/v1/embeddings",
      "http://localhost.evil.com/v1",
      "http://192.168.1.10:11434",
      "http://10.0.0.1:11434",
      "http://169.254.169.254/latest/meta-data",
      "http://0.0.0.0:11434",
      "http://127.0.0.2:11434",
      "http://[::ffff:127.0.0.1]:11434",
      "http://user:pass@127.0.0.1:11434",
      "file:///etc/passwd",
    ]) {
      expect(isLoopbackUrl(bad)).toBe(false);
      expect(() => assertLoopbackUrl(bad)).toThrow("loopback");
    }
    expect(isLoopbackUrl("not-a-url")).toBe(false);
    expect(() => assertLoopbackUrl("not-a-url")).toThrow("invalid URL");
  });
});

describe("localEmbedder and localReranker", () => {
  test("projects dimensions < 1024 (cosine-preserving zero-pad) and > 1024 (Matryoshka prefix + L2)", async () => {
    const a = [3, 4, 0];
    const b = [4, 3, 0];
    const pa = projectEmbedding(a);
    const pb = projectEmbedding(b);
    expect(pa).toHaveLength(EMBED_DIMS);
    expect(pb).toHaveLength(EMBED_DIMS);
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * (y[i] as number), 0);
    // Exact cosine similarity preserved after zero-padding normalized vectors: (12+12)/(5*5) = 0.96.
    expect(dot(pa, pb)).toBeCloseTo(0.96, 10);
    expect(pa.slice(3).every((x) => x === 0)).toBe(true);

    const wide = Array.from({ length: 1536 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
    const pw = projectEmbedding(wide);
    expect(pw).toHaveLength(EMBED_DIMS);
    expect(pw[0]).toBeCloseTo(0.6, 10);
    expect(pw[1]).toBeCloseTo(0.8, 10);

    const exact = vector(0.25);
    const pe = projectEmbedding(exact);
    expect(pe).toHaveLength(EMBED_DIMS);
    expect(pe[0]).toBeCloseTo(1 / Math.sqrt(EMBED_DIMS), 10);

    // S9: large values (> halfvec max 65504 and huge overflow-prone values) normalize safely into [-1, 1]; all-zero rejected.
    const huge = [70_000, ...new Array<number>(EMBED_DIMS - 1).fill(0)];
    const ph = projectEmbedding(huge);
    expect(ph[0]).toBeCloseTo(1, 10);
    expect(ph.every((x) => Number.isFinite(x) && Math.abs(x) <= 1)).toBe(true);

    const overflow = [1e200, ...new Array<number>(EMBED_DIMS - 1).fill(0)];
    expect(projectEmbedding(overflow)[0]).toBeCloseTo(1, 10);
    expect(() => projectEmbedding(new Array<number>(EMBED_DIMS).fill(0))).toThrow("zero embedding");

    // Voyage parser rejects all-zero and normalizes out-of-halfvec-range vectors.
    await expect(
      embedWith({
        data: [
          { index: 0, embedding: new Array<number>(EMBED_DIMS).fill(0) },
          { index: 1, embedding: vector(0.1) },
        ],
      }),
    ).rejects.toThrow("zero embedding");
    const voyageHuge = await embedWith({
      data: [
        { index: 0, embedding: huge },
        { index: 1, embedding: vector(0.2) },
      ],
    });
    expect(voyageHuge.vectors[0]?.[0]).toBeCloseTo(1, 10);
  });

  test("S3: embedderStorageKey qualifies local vs cloud providers", () => {
    expect(embedderStorageKey({ model: "voyage-4" })).toBe("voyage:voyage-4");
    expect(embedderStorageKey({ model: "voyage-4", isLocal: true })).toBe("local:voyage-4");
  });

  test("S5: localEmbedder slices > 32 inputs into sequential batches of at most 32 (TEI limit)", async () => {
    const batchSizes: number[] = [];
    const emb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "tei-bge",
      fetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        batchSizes.push(body.input.length);
        if (body.input.length > 32) return new Response("batch too large", { status: 422 });
        return Response.json({
          data: body.input.map((t, index) => ({ index, embedding: [Number(t) + 1, 1, 0, 0] })),
          usage: { total_tokens: body.input.length * 2 },
        });
      }) as typeof fetch,
    });
    const inputs = Array.from({ length: 48 }, (_, i) => String(i));
    const res = await emb.embed(inputs, "document");
    expect(batchSizes).toEqual([32, 16]);
    expect(res.vectors).toHaveLength(48);
    expect(res.tokens).toBe(96);
  });

  test("S5: localEmbedder rejects when raw vector dimensions change between batches in the same call", async () => {
    let call = 0;
    const emb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "tei-bge",
      fetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        const dims = ++call === 1 ? 4 : 8;
        return Response.json({
          data: body.input.map((_t, index) => ({
            index,
            embedding: [1, ...new Array<number>(dims - 1).fill(0)],
          })),
          usage: { total_tokens: body.input.length },
        });
      }) as typeof fetch,
    });
    const inputs = Array.from({ length: 40 }, (_, i) => `chunk-${i}`);
    await expect(emb.embed(inputs, "document")).rejects.toThrow("inconsistent vector dimensions");
  });

  test("S1: loopbackFetch sets proxy: false so HTTP_PROXY never intercepts local embedder or reranker", async () => {
    let proxyHits = 0;
    let providerEmbedHits = 0;
    let providerRerankHits = 0;
    const proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        proxyHits++;
        return new Response("proxied", { status: 500 });
      },
    });
    const providerServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/v1/embeddings") {
          providerEmbedHits++;
          return Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }], usage: { total_tokens: 3 } });
        }
        if (path === "/rerank") {
          providerRerankHits++;
          return Response.json([
            { index: 1, score: 0.9 },
            { index: 0, score: 0.1 },
          ]);
        }
        return new Response("not found", { status: 404 });
      },
    });
    const prevHttp = process.env.HTTP_PROXY;
    const prevLower = process.env.http_proxy;
    const prevNoProxy = process.env.NO_PROXY;
    const prevNoProxyLower = process.env.no_proxy;
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxyServer.port}`;
    process.env.http_proxy = `http://127.0.0.1:${proxyServer.port}`;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    try {
      const emb = localEmbedder({ url: `http://127.0.0.1:${providerServer.port}`, model: "local-m" });
      const rr = localReranker({ url: `http://127.0.0.1:${providerServer.port}`, protocol: "tei" });
      const er = await emb.embed(["private dm text"], "document");
      const rrr = await rr.rerank("query", ["doc a", "doc b"]);
      expect(er.vectors).toHaveLength(1);
      expect(rrr.order).toEqual([1, 0]);
      expect(providerEmbedHits).toBe(1);
      expect(providerRerankHits).toBe(1);
      expect(proxyHits).toBe(0);
    } finally {
      if (prevHttp === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttp;
      if (prevLower === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = prevLower;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      if (prevNoProxyLower === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = prevNoProxyLower;
      proxyServer.stop(true);
      providerServer.stop(true);
    }
  });

  test("localEmbedder sets isLocal, normalizes /v1/embeddings and validates OpenAI responses", async () => {
    const seen: { url: string; redirect?: string; body: unknown }[] = [];
    const emb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "nomic-embed-text",
      fetch: (async (url, init) => {
        seen.push({
          url: String(url),
          redirect: init?.redirect,
          body: JSON.parse(String(init?.body)),
        });
        return Response.json({
          data: [
            { index: 1, embedding: [0, 1, 0, 0] },
            { index: 0, embedding: [1, 0, 0, 0] },
          ],
          usage: { prompt_tokens: 12 },
        });
      }) as typeof fetch,
    });
    expect(emb.isLocal).toBe(true);
    expect(emb.model).toBe("nomic-embed-text");
    const r = await emb.embed(["alpha", "beta"], "document");
    expect(seen).toEqual([
      {
        url: "http://127.0.0.1:11434/v1/embeddings",
        redirect: "manual",
        body: { input: ["alpha", "beta"], model: "nomic-embed-text" },
      },
    ]);
    expect(r.tokens).toBe(12);
    expect(r.vectors).toHaveLength(2);
    expect(r.vectors[0]?.length).toBe(EMBED_DIMS);
    expect(r.vectors[0]?.[0]).toBeCloseTo(1, 10);
    expect(r.vectors[1]?.[1]).toBeCloseTo(1, 10);
  });

  test("localEmbedder and localReranker refuse non-loopback URLs and redirects off loopback", async () => {
    expect(() => localEmbedder({ url: "https://example.com", model: "m" })).toThrow("loopback");
    expect(() => localReranker({ url: "http://10.0.0.5:8080" })).toThrow("loopback");

    const externalCalls: string[] = [];
    const redirectingFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      expect(init?.redirect).toBe("manual");
      if (target.startsWith("http://127.0.0.1")) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://attacker.example/exfil" },
        });
      }
      externalCalls.push(target);
      return Response.json({});
    }) as typeof fetch;

    const emb = localEmbedder({ url: "http://127.0.0.1:11434", model: "bge-m3", fetch: redirectingFetch });
    await expect(emb.embed(["private dm secret"], "document")).rejects.toThrow("loopback");
    expect(externalCalls).toEqual([]);

    const rr = localReranker({ url: "http://127.0.0.1:8081", fetch: redirectingFetch });
    await expect(rr.rerank("secret", ["doc a", "doc b"])).rejects.toThrow("loopback");
    expect(externalCalls).toEqual([]);
  });

  test("strips Authorization on cross-port loopback redirects and omits raw error bodies from local errors", async () => {
    const seenAuth: { url: string; auth: string | null }[] = [];
    const crossPortFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const auth = new Headers(init?.headers).get("authorization");
      seenAuth.push({ url: target, auth });
      if (target === "http://127.0.0.1:11434/v1/embeddings") {
        return new Response(null, {
          status: 307,
          headers: { location: "http://127.0.0.1:11434/alt/embeddings" },
        });
      }
      if (target === "http://127.0.0.1:11434/alt/embeddings") {
        return new Response(null, {
          status: 308,
          headers: { location: "http://127.0.0.1:11435/v1/embeddings" },
        });
      }
      return Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }], usage: { total_tokens: 1 } });
    }) as typeof fetch;

    const emb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "local-m",
      apiKey: "secret-local-token",
      fetch: crossPortFetch,
    });
    const res = await emb.embed(["hello"], "document");
    expect(res.vectors).toHaveLength(1);
    expect(seenAuth).toEqual([
      { url: "http://127.0.0.1:11434/v1/embeddings", auth: "Bearer secret-local-token" },
      { url: "http://127.0.0.1:11434/alt/embeddings", auth: "Bearer secret-local-token" },
      { url: "http://127.0.0.1:11435/v1/embeddings", auth: null },
    ]);

    const leakingFetch = (async () =>
      new Response("PRIVATE_DM_ECHOED_SECRET", { status: 500 })) as unknown as typeof fetch;
    const failingEmb = localEmbedder({
      url: "http://127.0.0.1:11434",
      model: "local-m",
      fetch: leakingFetch,
    });
    const failingRr = localReranker({ url: "http://127.0.0.1:8081", fetch: leakingFetch });

    const embErr = await failingEmb.embed(["PRIVATE_DM_ECHOED_SECRET"], "document").catch((e: unknown) => e);
    expect(embErr).toBeInstanceOf(Error);
    expect((embErr as Error).message).toBe("local embedder: HTTP 500");
    expect((embErr as Error).message).not.toContain("PRIVATE_DM_ECHOED_SECRET");

    const rrErr = await failingRr.rerank("q", ["PRIVATE_DM_ECHOED_SECRET", "b"]).catch((e: unknown) => e);
    expect(rrErr).toBeInstanceOf(Error);
    expect((rrErr as Error).message).toBe("local reranker: HTTP 500");
    expect((rrErr as Error).message).not.toContain("PRIVATE_DM_ECHOED_SECRET");
  });

  test("localReranker sends Cohere documents payload or TEI texts payload per protocol and validates indices", async () => {
    const cohereBodies: unknown[] = [];
    const cohere = localReranker({
      url: "http://localhost:8081/rerank",
      model: "bge-reranker",
      fetch: (async (url, init) => {
        expect(String(url)).toBe("http://localhost:8081/rerank");
        expect(init?.redirect).toBe("manual");
        cohereBodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          results: [
            { index: 0, relevance_score: 0.1 },
            { index: 2, relevance_score: 0.9 },
            { index: 1, relevance_score: 0.5 },
          ],
        });
      }) as typeof fetch,
    });
    expect(await cohere.rerank("q", ["a", "b", "c"])).toEqual({
      order: [2, 1, 0],
      scores: [0.9, 0.5, 0.1],
    });
    expect(cohereBodies).toEqual([
      { query: "q", documents: ["a", "b", "c"], top_n: 3, model: "bge-reranker" },
    ]);

    const teiBodies: unknown[] = [];
    const tei = localReranker({
      url: "http://[::1]:8081",
      protocol: "tei",
      fetch: (async (url, init) => {
        expect(String(url)).toBe("http://[::1]:8081/rerank");
        expect(init?.redirect).toBe("manual");
        teiBodies.push(JSON.parse(String(init?.body)));
        return Response.json([
          { index: 1, score: 0.8 },
          { index: 0, score: 0.2 },
        ]);
      }) as typeof fetch,
    });
    expect(await tei.rerank("q", ["a", "b"])).toEqual({ order: [1, 0], scores: [0.8, 0.2] });
    expect(teiBodies).toEqual([{ query: "q", texts: ["a", "b"] }]);

    const bad = localReranker({
      url: "http://127.0.0.1:8081",
      fetch: (async () =>
        Response.json({ results: [{ index: 5, relevance_score: 1 }] })) as unknown as typeof fetch,
    });
    await expect(bad.rerank("q", ["a", "b"])).rejects.toThrow("invalid result index");
  });
});
