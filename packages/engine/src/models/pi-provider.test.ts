// The OpenAI, Google and OpenRouter provider against a local server that speaks each API's stream: what goes over the
// wire (the key, the headers, the tools, the caps) and what comes back as the runtime's events.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { callCostUsd, MODELS } from "./catalog";
import { type PiProviderKind, piProvider } from "./pi-provider";
import { ModelError, type ModelEvent, type ModelRequest } from "./types";

interface Sent {
  path: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: each API has its own body, checked by the assertions
  body: any;
}

const sent: Sent[] = [];
let answers: (() => Response)[] = [];
let api: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      sent.push({ path: url.pathname, headers: Object.fromEntries(req.headers), body: await req.json() });
      return answers.shift()?.() ?? new Response("no answer scripted", { status: 500 });
    },
  });
});
afterAll(() => api.stop(true));

/** What a server with its own OpenAI, Google and OpenRouter accounts has in its environment. */
const SERVER_ENV = {
  OPENAI_API_KEY: "sk-server",
  OPENAI_ORG_ID: "org-server",
  OPENAI_PROJECT_ID: "proj-server",
  OPENAI_CUSTOM_HEADERS: "Authorization: Bearer sk-server\nX-Server: secret",
  GEMINI_API_KEY: "gem-server",
  GOOGLE_API_KEY: "goog-server",
  OPENROUTER_API_KEY: "sk-or-server",
  GOOGLE_GENAI_USE_VERTEXAI: "true",
};
const before: Record<string, string | undefined> = {};
beforeEach(() => {
  sent.length = 0;
  answers = [];
  for (const [name, value] of Object.entries(SERVER_ENV)) {
    before[name] = process.env[name];
    process.env[name] = value;
  }
});
afterEach(() => {
  for (const name of Object.keys(SERVER_ENV)) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
});

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

const openaiUsage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
  output_tokens: 50,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 1250,
};
/** The same, as the runtime counts it. */
const openaiBilled = { inputTokens: 100, cachedTokens: 1000, cacheWriteTokens: 100, outputTokens: 50 };
const openaiText = (text: string) => {
  const item = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] };
  return [
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", status: "completed", usage: openaiUsage } },
  ];
};
const openaiCall = (args: string, status = "completed") => {
  const item = { type: "function_call", id: "fc_1", call_id: "call_0", name: "search", arguments: args };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: args },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: status === "completed" ? "response.completed" : "response.incomplete",
      response: {
        id: "resp_1",
        status,
        usage: openaiUsage,
        ...(status === "completed" ? {} : { incomplete_details: { reason: "max_output_tokens" } }),
      },
    },
  ];
};

/** An OpenRouter answer on a host cheaper than the list: 1000 in and 100 out, billed at 0.0013. */
const routed = (delta: object, finish: string) => [
  { id: "g", choices: [{ index: 0, delta, finish_reason: finish }] },
  {
    id: "g",
    choices: [],
    usage: { prompt_tokens: 1000, completion_tokens: 100, is_byok: false, cost: 0.0013 },
  },
];

const request = (model: string, more: Partial<ModelRequest> = {}): ModelRequest => ({
  model,
  system: "Be brief.",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [
    { name: "search", description: "Searches.", inputSchema: { type: "object", properties: {} } },
    { name: "memory", description: "Anthropic's.", inputSchema: {}, builtin: "memory_20250818" },
  ],
  maxTokens: 900,
  signal: new AbortController().signal,
  retries: 0,
  ...more,
});

async function run(kind: PiProviderKind, req: ModelRequest, key = "sk-workspace") {
  const events: ModelEvent[] = [];
  for await (const e of piProvider(kind, key, { baseUrl: api.url.origin }).stream(req)) events.push(e);
  const turn = events.at(-1);
  if (turn?.type !== "turn") throw new Error("no turn");
  return { events, turn };
}
const failure = async (kind: PiProviderKind, req: ModelRequest) => {
  const err = await run(kind, req).catch((e: unknown) => e);
  if (!(err instanceof ModelError)) throw new Error(`expected a ModelError, got ${err}`);
  return err;
};

describe("the key", () => {
  test("a credential without a key fails before any call, whatever the server's environment has", () => {
    for (const kind of ["openai", "google", "openrouter"] as const)
      for (const key of ["", "  ", "\n"]) expect(() => piProvider(kind, key)).toThrow(ModelError);
    expect(sent).toEqual([]);
  });

  test("the request carries the workspace's key and nothing from the server's environment", async () => {
    answers = [
      () => sse(openaiText("hello")),
      () =>
        sse([
          {
            candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
          },
        ]),
      () =>
        sse([
          { id: "gen_1", choices: [{ index: 0, delta: { content: "hello" }, finish_reason: "stop" }] },
          { id: "gen_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
        ]),
    ];
    await run("openai", request("gpt-6-luna"), " sk-workspace ");
    await run("google", request("gemini-3.8-flash"), "AIza-workspace");
    await run("openrouter", request("openai/gpt-6-luna"), "sk-or-workspace");
    expect(sent.map((s) => s.headers.authorization ?? s.headers["x-goog-api-key"])).toEqual([
      "Bearer sk-workspace",
      "AIza-workspace",
      "Bearer sk-or-workspace",
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/server/i);
    // The Gemini API's path, not Vertex's (`/publishers/google/models/...`).
    expect(sent[1]?.path).toBe("/models/gemini-3.8-flash:streamGenerateContent");
  });
});

describe("a turn", () => {
  test("OpenAI: streamed text, usage split by cache, the standard tier and the output cap", async () => {
    answers = [() => sse(openaiText("hello"))];
    const { events, turn } = await run("openai", request("gpt-6.2-sol"), "project-key");
    expect(events[0]).toEqual({ type: "text", text: "hello" });
    expect(turn).toMatchObject({
      stop: "end_turn",
      content: [{ type: "text", text: "hello" }],
      usage: { inputTokens: 100, cachedTokens: 1000, cacheWriteTokens: 100, outputTokens: 50 },
    });
    // 100 at 2 + 1000 at 0.10 + 100 at 2.50 + 50 at 10, per million.
    expect(callCostUsd("gpt-6.2-sol", turn.usage)).toBeCloseTo(0.00105, 12);
    expect(sent[0]?.body).toMatchObject({
      model: "gpt-6.2-sol",
      store: false,
      service_tier: "default",
      max_output_tokens: 900,
    });
    expect(JSON.stringify(sent[0]?.body)).toContain('"name":"search"');
    expect(JSON.stringify(sent[0]?.body)).not.toContain("memory");
  });

  test("a tool call and its result go back under the provider's own id, with the model's reasoning", async () => {
    answers = [() => sse(openaiCall('{"q":"rent"}')), () => sse(openaiText("done"))];
    const first = request("gpt-6-luna");
    const { turn } = await run("openai", first);
    const [call] = turn.content;
    if (call?.type !== "tool_use") throw new Error("no tool call");
    expect(turn.stop).toBe("tool_use");
    expect(call).toMatchObject({ name: "search", input: { q: "rent" } });
    // The API's id may repeat in another turn: the runtime never sees it.
    expect(call.id).toMatch(/^call_[0-9a-f-]{36}$/);
    await run("openai", {
      ...first,
      messages: [
        ...first.messages,
        { role: "assistant", content: turn.content, raw: turn.raw },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: call.id,
              content: "1 result",
              isError: false,
              searchResults: [
                { type: "search_result", source: "/p/1", title: "Lease", texts: ["900 a month"] },
              ],
            },
          ],
        },
      ],
    });
    const input = JSON.stringify(sent[1]?.body.input);
    expect(input).toContain('"type":"function_call_output","call_id":"call_0"');
    expect(input).toContain("[1] Lease (/p/1)\\n900 a month");
    expect(input).not.toContain(call.id);
  });

  test("Google: the thinking counts as output, and the key's model takes the tools", async () => {
    answers = [
      () =>
        sse([
          {
            candidates: [
              {
                content: { parts: [{ functionCall: { name: "search", args: { q: "rent" } } }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              cachedContentTokenCount: 400,
              candidatesTokenCount: 30,
              thoughtsTokenCount: 70,
              totalTokenCount: 1100,
            },
          },
        ]),
    ];
    const { turn } = await run("google", request("gemini-4-neon"), "AIza-workspace");
    expect(turn).toMatchObject({
      stop: "tool_use",
      content: [{ type: "tool_use", name: "search", input: { q: "rent" } }],
      usage: { inputTokens: 600, cachedTokens: 400, cacheWriteTokens: 0, outputTokens: 100 },
    });
    expect(sent[0]?.body.generationConfig.maxOutputTokens).toBe(900);
  });

  test("OpenRouter: only hosts within the price the ledger charges", async () => {
    answers = [
      () =>
        sse([
          { id: "gen_1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "length" }] },
          { id: "gen_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
        ]),
    ];
    const { turn } = await run("openrouter", request("x-ai/grok-4.7"), "sk-or-workspace");
    expect(turn.stop).toBe("max_tokens");
    expect(sent[0]?.body.provider).toEqual({ max_price: { prompt: 2, completion: 6 } });
  });

  test("a 1 h prefix asks for each provider's long retention; without it, none goes out", async () => {
    const openrouterOk = () =>
      sse([
        { id: "gen_1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
        { id: "gen_1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      ]);
    answers = [() => sse(openaiText("ok")), openrouterOk, () => sse(openaiText("ok")), openrouterOk];
    await run("openai", request("gpt-6.2-sol", { cacheTtl: "1h" }));
    await run("openrouter", request("openai/gpt-6-luna", { cacheTtl: "1h" }));
    await run("openai", request("gpt-6.2-sol"));
    await run("openrouter", request("openai/gpt-6-luna", { cacheTtl: "5m" }));
    expect(sent[0]?.body.prompt_cache_options).toEqual({ ttl: "30m" });
    expect(sent[1]?.body.prompt_cache_retention).toBe("24h");
    for (const s of sent.slice(2))
      expect(JSON.stringify(s.body)).not.toMatch(/prompt_cache_(options|retention)/);
  });

  test("every catalog model that isn't Claude exists in pi-ai", async () => {
    for (const m of MODELS) {
      if (m.provider === "anthropic") continue;
      answers = [() => new Response("{}", { status: 401 })];
      expect((await failure(m.provider, request(m.id))).code).toBe("auth");
    }
  });
});

describe("failures", () => {
  test("a model of another provider, or one nobody priced, never goes out", async () => {
    for (const [kind, model] of [
      ["openai", "claude-haiku-5-5"],
      ["openai", "gemini-4-neon"],
      ["openai", "gpt-5"],
      ["google", "gpt-6-luna"],
      ["openrouter", "gpt-6-luna"],
    ] as const)
      expect((await failure(kind, request(model))).code).toBe("bad_request");
    expect(sent).toEqual([]);
  });

  test("the HTTP status decides the code", async () => {
    for (const [status, code] of [
      [401, "auth"],
      [403, "auth"],
      [400, "bad_request"],
      [429, "rate_limit"],
      [503, "overloaded"],
      [500, "network"],
    ] as const) {
      answers = [() => Response.json({ error: { message: "no" } }, { status })];
      expect((await failure("openai", request("gpt-6-luna"))).code).toBe(code);
    }
  });

  test("an answer without usage is refused, not recorded as free", async () => {
    answers = [
      () => sse([{ id: "gen_1", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
    ];
    expect((await failure("openrouter", request("openai/gpt-6-luna"))).code).toBe("invalid_response");
  });

  test("a tool input that was cut or isn't JSON doesn't run, and keeps what it cost", async () => {
    answers = [() => sse(openaiCall('{"q":"re', "incomplete")), () => sse(openaiCall('{"q":'))];
    for (let i = 0; i < 2; i++) {
      const err = await failure("openai", request("gpt-6-luna"));
      expect([err.code, err.usage?.outputTokens]).toEqual(["invalid_tool_input", 50]);
    }
  });

  test("a failure the provider billed keeps its usage, and one it didn't has none", async () => {
    answers = [() => sse(routed({}, "content_filter")), () => new Response("{}", { status: 401 })];
    const err = await failure("openrouter", request("x-ai/grok-4.7"));
    expect([err.code, err.message]).toEqual(["invalid_response", "Provider finish_reason: content_filter"]);
    expect(err.usage).toMatchObject({ inputTokens: 1000, outputTokens: 100, reportedCostUsd: 0.0013 });
    expect((await failure("openrouter", request("x-ai/grok-4.7"))).usage).toBeUndefined();
    // A tool call without the provider's id doesn't run.
    const call = { index: 0, type: "function", function: { name: "search", arguments: "{}" } };
    answers = [() => sse(routed({ tool_calls: [call] }, "tool_calls"))];
    const unnamed = await failure("openrouter", request("x-ai/grok-4.7"));
    expect([unnamed.code, unnamed.usage?.outputTokens]).toEqual(["invalid_response", 100]);
  });

  test("OpenAI: a failed response keeps what it cost", async () => {
    const error = { code: "server_error", message: "boom" };
    const failed = (more: object) => [
      { type: "response.failed", response: { id: "resp_1", status: "failed", error, ...more } },
    ];
    answers = [() => sse(failed({ usage: openaiUsage })), () => sse(failed({ usage: null }))];
    const billed = await failure("openai", request("gpt-6-luna"));
    expect([billed.code, billed.usage]).toEqual(["invalid_response", openaiBilled]);
    expect(billed.message).toContain("server_error: boom");
    expect((await failure("openai", request("gpt-6-luna"))).usage).toBeUndefined();
  });

  test("OpenAI: a tool call with its item's id and no call_id doesn't run, and keeps what it cost", async () => {
    for (const call_id of [undefined, null, ""]) {
      const events = openaiCall("{}").map((e) => ("item" in e ? { ...e, item: { ...e.item, call_id } } : e));
      answers = [() => sse(events)];
      const unnamed = await failure("openai", request("gpt-6-luna"));
      expect([unnamed.code, unnamed.usage]).toEqual(["invalid_response", openaiBilled]);
    }
  });

  test("a canceled run stops the call", async () => {
    const abort = new AbortController();
    answers = [
      () => {
        abort.abort();
        return sse(openaiText("late"));
      },
    ];
    const err = await run("openai", request("gpt-6-luna", { signal: abort.signal })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
  });
});
