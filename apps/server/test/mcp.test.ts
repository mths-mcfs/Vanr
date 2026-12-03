import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  MCP_MODERN,
  McpAuthRequired,
  McpClient,
  McpError,
  McpTimeout,
  parseSse,
  resetMcpModes,
} from "../src/integrations/mcp";
import {
  consentUrl,
  discoverAuthServer,
  exchangeCode,
  pkcePair,
  registerClient,
} from "../src/integrations/oauth";
import { startFakeMcp } from "./fake-mcp";

/** The fake MCP server listens on loopback over plain HTTP. */
const LOCAL = { allowPrivate: true, allowPlaintext: true };

const mcp = startFakeMcp();
const modern = startFakeMcp({ modern: true });
const modernOnly = startFakeMcp({ modernOnly: true, taskPolls: 2 });
const routed = startFakeMcp({ modern: true });
afterAll(() => {
  for (const m of [mcp, modern, modernOnly, routed]) m.stop();
});
beforeEach(() => resetMcpModes());
const key = (m: { apiKey: string }) => ({ authorization: `Bearer ${m.apiKey}` });
const clientOf = (url: string, extra: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) =>
  new McpClient({ url, fetch, policy: LOCAL, ...extra });

test("lists tools in SSE, keeps the session and calls a tool", async () => {
  const client = new McpClient({
    url: mcp.url,
    fetch,
    policy: LOCAL,
    headers: { authorization: `Bearer ${mcp.apiKey}` },
  });
  const tools = await client.listTools();
  expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint ?? false])).toEqual([
    ["list_items", true],
    ["create_item", false],
  ]);
  expect(await client.callTool("create_item", { name: "washer" })).toEqual({
    kind: "complete",
    text: "created: washer",
    isError: false,
  });
  // An older server: the discover answers 404 and the client falls back to initialize without a session; the
  // rest goes with the session the server gave.
  expect(client.protocol).toBe("legacy");
  expect(mcp.calls.map((c) => [c.method, c.session])).toEqual([
    ["server/discover", null],
    ["initialize", null],
    ["notifications/initialized", "sess-1"],
    ["tools/list", "sess-1"],
    ["tools/call", "sess-1"],
  ]);
  expect(await client.callTool("nothing", {})).toMatchObject({ isError: true });
});

test("without a credential the server asks for authorization and says where the metadata is", async () => {
  const client = new McpClient({ url: mcp.url, fetch, policy: LOCAL });
  const err = await client.listTools().catch((e: unknown) => e);
  expect(err).toBeInstanceOf(McpAuthRequired);
  expect((err as McpAuthRequired).resourceMetadata).toBe(
    `${mcp.origin}/.well-known/oauth-protected-resource/mcp`,
  );
});

test("OAuth with discovery, dynamic registration and PKCE gives a token the server accepts", async () => {
  const server = await discoverAuthServer(fetch, mcp.url, null, LOCAL);
  expect(server.token_endpoint).toBe(`${mcp.origin}/token`);
  const redirectUri = "http://localhost:9/api/v1/connectors/oauth/callback";
  const client = await registerClient(fetch, server.registration_endpoint ?? "", redirectUri, "test", LOCAL);
  const { verifier, challenge } = await pkcePair();
  const url = consentUrl({
    endpoint: server.authorization_endpoint,
    clientId: client.clientId,
    redirectUri,
    state: "st-1",
    challenge,
    resource: mcp.url,
  });
  const back = await mcp.authorize(url);
  expect(back.state).toBe("st-1");
  const now = new Date("2026-10-20T12:00:00Z");
  // Wrong verifier: the server rejects it.
  await expect(
    exchangeCode(
      fetch,
      { tokenEndpoint: server.token_endpoint, code: back.code, verifier: "other", redirectUri, ...client },
      now,
      LOCAL,
    ),
  ).rejects.toThrow();
  const again = await mcp.authorize(url);
  const tokens = await exchangeCode(
    fetch,
    { tokenEndpoint: server.token_endpoint, code: again.code, verifier, redirectUri, ...client },
    now,
    LOCAL,
  );
  expect(tokens.expiresAt).toBe("2026-10-20T13:00:00.000Z");
  const authed = new McpClient({
    url: mcp.url,
    fetch,
    policy: LOCAL,
    headers: { authorization: `Bearer ${tokens.accessToken}` },
  });
  expect(await authed.callTool("list_items", {})).toMatchObject({ text: "bolt, nut" });
});

test("SSE: joins data lines and ignores what is not JSON", () => {
  expect(parseSse(': ping\n\ndata: {"a":\ndata: 1}\n\ndata: hi\n\n')).toEqual([{ a: 1 }]);
});

describe("the 2026-07-28 mode", () => {
  test("every request names its method in Mcp-Method; a tool call names the tool in Mcp-Name, Base64 when not plain ASCII", async () => {
    const seen: [string, string | null, string | null][] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id: number; method: string };
        seen.push([body.method, req.headers.get("mcp-method"), req.headers.get("mcp-name")]);
        const result =
          body.method === "server/discover"
            ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
            : { resultType: "complete", content: [{ type: "text", text: "ok" }] };
        return Response.json({ jsonrpc: "2.0", id: body.id, result });
      },
    });
    try {
      resetMcpModes();
      const client = clientOf(`http://localhost:${server.port}/mcp`);
      await client.callTool("count", {});
      await client.callTool("café", {});
      expect(seen).toEqual([
        ["server/discover", "server/discover", null],
        ["tools/call", "tools/call", "count"],
        ["tools/call", "tools/call", `=?base64?${Buffer.from("café").toString("base64")}?=`],
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("an argument the tool's schema marks with x-mcp-header goes in its Mcp-Param header, the sentinel's look-alike encoded", async () => {
    const client = clientOf(routed.url, { headers: key(routed) });
    const tools = await client.listTools();
    const inputSchema = tools.find((t) => t.name === "find_item")?.inputSchema;
    if (!inputSchema) throw new Error("find_item not listed");
    // Without the schema the headers are missing: the server refuses the call (400, -32020), as the SDK does.
    await expect(client.callTool("find_item", { sku: "A-1" })).rejects.toMatchObject({ code: -32020 });
    expect(
      await client.callTool("find_item", { sku: "A-1", place: { region: 7 } }, { inputSchema }),
    ).toMatchObject({
      text: "found: A-1",
    });
    // A plain value shaped like the sentinel would be decoded by the server: it goes encoded.
    const lookalike = "=?base64?QUJD?=";
    expect(await client.callTool("find_item", { sku: lookalike }, { inputSchema })).toMatchObject({
      text: `found: ${lookalike}`,
    });
    expect(await client.callTool("find_item", { sku: " café " }, { inputSchema })).toMatchObject({
      text: "found:  café ",
    });
  });

  test("probes server/discover, sends the version and capabilities in _meta and uses no session", async () => {
    const client = clientOf(modern.url, { headers: key(modern) });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("archive_item");
    expect(client.protocol).toBe("modern");
    expect(await client.callTool("list_items", {})).toEqual({
      kind: "complete",
      text: "bolt, nut",
      isError: false,
    });
    expect(modern.calls.map((c) => c.method)).toEqual(["server/discover", "tools/list", "tools/call"]);
    for (const c of modern.calls) {
      expect(c.session).toBeNull();
      expect(c.meta).toMatchObject({
        "io.modelcontextprotocol/protocolVersion": MCP_MODERN,
        "io.modelcontextprotocol/clientCapabilities": {
          elicitation: { form: {} },
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      });
    }
  });

  test("a modern-only server refuses initialize; the client never sends it", async () => {
    const client = clientOf(modernOnly.url, { headers: key(modernOnly) });
    expect(await client.callTool("list_items", {})).toMatchObject({ text: "bolt, nut" });
    expect(modernOnly.calls.map((c) => c.method)).not.toContain("initialize");
    // Forced into the older mode, the server refuses with -32022.
    const legacy = clientOf(modernOnly.url, { headers: key(modernOnly), mode: "legacy" });
    const err = await legacy.listTools().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpError);
    expect((err as McpError).code).toBe(-32022);
  });

  test("fallback: 400 or 405 without a modern error, or a header mismatch, fall back to initialize; a missing capability doesn't", async () => {
    const answers: Record<string, () => Response> = {};
    const methods: string[] = [];
    let served = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string };
        served++;
        methods.push(body.method);
        const preset = answers[body.method];
        if (preset) return preset();
        if (body.id === undefined) return new Response(null, { status: 202 });
        if (body.method === "initialize")
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } });
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
      },
    });
    const url = `http://localhost:${server.port}/mcp`;
    try {
      for (const status of [400, 405]) {
        resetMcpModes();
        answers["server/discover"] = () => new Response("nope", { status });
        methods.length = 0;
        const client = clientOf(url);
        expect(await client.listTools()).toEqual([]);
        expect(client.protocol).toBe("legacy");
        // The legacy handshake ran before the call.
        expect(methods.indexOf("initialize")).toBeGreaterThan(-1);
        expect(methods.indexOf("initialize")).toBeLessThan(methods.indexOf("tools/list"));
      }
      // A server that speaks both versions and can't match the headers (-32020) still takes `initialize`.
      resetMcpModes();
      answers["server/discover"] = () =>
        Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32020, message: "Header mismatch" } },
          { status: 400 },
        );
      const dual = clientOf(url);
      expect(await dual.listTools()).toEqual([]);
      expect(dual.protocol).toBe("legacy");
      // A missing client capability (-32021) is the modern server's answer: no fallback.
      resetMcpModes();
      answers["server/discover"] = () =>
        Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32021, message: "Missing required client capability" } },
          { status: 400 },
        );
      const err = await clientOf(url)
        .listTools()
        .catch((e: unknown) => e);
      expect((err as McpError).code).toBe(-32021);
      expect(served).toBeGreaterThan(0);
    } finally {
      server.stop(true);
    }
  });

  test("resultType input_required brings the questions and the requestState; the retry sends the state back as it came", async () => {
    const client = clientOf(modern.url, { headers: key(modern) });
    const asked = await client.callTool("archive_item", { name: "washer" });
    if (asked.kind !== "input_required") throw new Error(`expected input_required, got ${asked.kind}`);
    expect(asked.inputRequests.confirm?.method).toBe("elicitation/create");
    expect(asked.requestState).toStartWith("sig:");
    const done = await client.callTool(
      "archive_item",
      { name: "washer" },
      {
        retry: {
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
          requestState: asked.requestState,
        },
      },
    );
    expect(done).toEqual({ kind: "complete", text: "archived: washer", isError: false });
    expect(modern.retries.at(-1)?.requestState).toBe(asked.requestState);
    // A decline comes back as a result too (the server decides what to do).
    const declined = await client.callTool(
      "archive_item",
      { name: "washer" },
      { retry: { inputResponses: { confirm: { action: "decline" } }, requestState: asked.requestState } },
    );
    expect(declined).toMatchObject({ text: "did not archive washer" });
  });

  test("resultType task returns the handle; tasks/get, tasks/update and tasks/cancel", async () => {
    const client = clientOf(modernOnly.url, { headers: key(modernOnly) });
    const started = await client.callTool("count_stock", { ask: true });
    if (started.kind !== "task") throw new Error(`expected task, got ${started.kind}`);
    expect(started.task).toMatchObject({ status: "working", pollIntervalMs: 10, ttlMs: 3_600_000 });
    const id = started.task.taskId;
    let t = await client.getTask(id);
    while (t.status === "working") t = await client.getTask(id);
    expect(t.status).toBe("input_required");
    expect(t.inputRequests?.batch?.method).toBe("elicitation/create");
    await client.updateTask(id, { batch: { action: "accept", content: { batch: "B7" } } });
    t = await client.getTask(id);
    while (t.status === "working") t = await client.getTask(id);
    expect(t).toMatchObject({
      status: "completed",
      result: { text: "count: 42 in batch B7", isError: false },
    });

    const other = await client.callTool("count_stock", {});
    if (other.kind !== "task") throw new Error("expected task");
    await client.cancelTask(other.task.taskId);
    expect((await client.getTask(other.task.taskId)).status).toBe("cancelled");
  });

  test("an unknown resultType or malformed questions become an error, not a result", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id: number; method: string; params: { name?: string } };
        if (body.method === "server/discover")
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { supportedVersions: [MCP_MODERN] } });
        const results: Record<string, unknown> = {
          weird: { resultType: "surprise" },
          empty: { resultType: "input_required" },
          bad: { resultType: "input_required", inputRequests: { a: "not-an-object" } },
          state: { resultType: "input_required", requestState: { not: "a string" } },
          task: { resultType: "task", taskId: "t1", status: "exploded" },
        };
        return Response.json({ jsonrpc: "2.0", id: body.id, result: results[body.params.name ?? ""] });
      },
    });
    try {
      const client = clientOf(`http://localhost:${server.port}/mcp`);
      for (const name of ["weird", "empty", "bad", "state", "task"])
        await expect(client.callTool(name, {})).rejects.toBeInstanceOf(McpError);
    } finally {
      server.stop(true);
    }
  });
});

test("the request's timeout landing while the body is read is a missed answer, not a failure", async () => {
  // Headers came; the body stops until the request's own timeout aborts it.
  const stalls = (async () =>
    new Response(
      new ReadableStream({
        pull: (c) => c.error(new DOMException("The operation timed out.", "TimeoutError")),
      }),
      { headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const client = clientOf(modern.url, { fetch: stalls, mode: "modern", headers: key(modern) });
  expect(await client.getTask("t1").catch((e: unknown) => e)).toBeInstanceOf(McpTimeout);
});
