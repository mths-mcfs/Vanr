// Catalog, pricing and wire-level checks for the six added native API providers: xAI, DeepSeek, Mistral, Kimi,
// Inception and Muse.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { CREDENTIAL_PROVIDERS } from "@vanr/contract";
import { costUsd, usageLines } from "../usage";
import { callCostUsd, contextWindowOf, findModel, MODELS, utilityModel } from "./catalog";
import {
  customProvider,
  fitToolsToBudget,
  IMAGE_TOKENS,
  type PiProviderKind,
  piProvider,
} from "./pi-provider";
import { PRICE_LIST, PRICES } from "./prices";
import { ModelError, type ModelEvent, type ModelRequest } from "./types";

const NEW_PROVIDERS = ["xai", "deepseek", "mistral", "kimi", "inception", "muse"] as const;
type NewProvider = (typeof NEW_PROVIDERS)[number];

interface Sent {
  path: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: each API has its own request body shape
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

const SERVER_ENV = {
  XAI_API_KEY: "xai-server",
  DEEPSEEK_API_KEY: "ds-server",
  MISTRAL_API_KEY: "mistral-server",
  MOONSHOT_API_KEY: "kimi-server",
  OPENAI_API_KEY: "sk-server",
  OPENAI_CUSTOM_HEADERS: "Authorization: Bearer sk-server\nX-Server: leak",
};
const envBefore: Record<string, string | undefined> = {};

beforeEach(() => {
  sent.length = 0;
  answers = [];
  for (const [name, value] of Object.entries(SERVER_ENV)) {
    envBefore[name] = process.env[name];
    process.env[name] = value;
  }
});
afterEach(() => {
  for (const name of Object.keys(SERVER_ENV)) {
    if (envBefore[name] === undefined) delete process.env[name];
    else process.env[name] = envBefore[name];
  }
});

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

const responsesText = (text: string) => [
  { type: "response.created", response: { id: "resp_1" } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg_1", role: "assistant", content: [] },
  },
  {
    type: "response.content_part.added",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "" },
  },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] },
  },
  {
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
    },
  },
];

const responsesCall = (name: string, args: string) => {
  const item = { type: "function_call", id: "fc_1", call_id: "call_0", name, arguments: args };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: args },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 },
      },
    },
  ];
};

const completionsText = (text: string) => [
  { id: "chat_1", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] },
  { id: "chat_1", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
];

const completionsCall = (id: string, name: string, args: string) => [
  {
    id: "chat_1",
    choices: [
      {
        index: 0,
        delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] },
        finish_reason: "tool_calls",
      },
    ],
  },
  { id: "chat_1", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
];

const request = (model: string, more: Partial<ModelRequest> = {}): ModelRequest => ({
  model,
  system: "Be brief.",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [
    { name: "search", description: "Searches.", inputSchema: { type: "object", properties: {} } },
    { name: "memory", description: "Anthropic builtin.", inputSchema: {}, builtin: "memory_20250818" },
  ],
  maxTokens: 900,
  signal: new AbortController().signal,
  retries: 0,
  ...more,
});

async function run(kind: PiProviderKind, req: ModelRequest, key = `sk-${kind}-workspace`) {
  const events: ModelEvent[] = [];
  for await (const e of piProvider(kind, key, { baseUrl: api.url.origin }).stream(req)) events.push(e);
  const turn = events.at(-1);
  if (turn?.type !== "turn") throw new Error("expected a turn event");
  return { events, turn };
}

async function failure(kind: PiProviderKind, req: ModelRequest) {
  const err = await run(kind, req).catch((e: unknown) => e);
  if (!(err instanceof ModelError)) throw new Error(`expected ModelError, got ${err}`);
  return err;
}

describe("catalog and pricing", () => {
  test("every model in MODELS has a valid price in PRICES", () => {
    const now = new Date();
    expect(MODELS.length).toBeGreaterThanOrEqual(35);
    for (const m of MODELS) {
      const price = PRICES.at(m.id, now);
      expect(price, `missing price for ${m.id}`).not.toBeNull();
      expect(price?.input).toBeGreaterThan(0);
      expect(price?.output).toBeGreaterThan(0);
      expect(price?.cacheWrite5m).toBeGreaterThanOrEqual(price?.input ?? Number.POSITIVE_INFINITY);
      expect(price?.version).toBeTruthy();
    }
  });

  test("contract lists all 6 new providers and catalog exposes their models, utility models and windows", () => {
    for (const provider of NEW_PROVIDERS) {
      expect(CREDENTIAL_PROVIDERS).toContain(provider);
      expect(MODELS.some((m) => m.provider === provider)).toBe(true);
    }

    const expectedUtility: Record<NewProvider, string> = {
      xai: "grok-4.3",
      deepseek: "deepseek-flash",
      mistral: "mistral-small-latest",
      kimi: "kimi-k2.6",
      inception: "mercury-2",
      muse: "muse-ember-1.0",
    };
    for (const [provider, expected] of Object.entries(expectedUtility) as [NewProvider, string][]) {
      expect(utilityModel(provider, "claude-haiku-5-5")).toBe(expected);
      expect(findModel(expected)?.provider).toBe(provider);
    }

    expect(MODELS.filter((m) => m.provider === "mistral").map((m) => m.id)).toEqual([
      "mistral-small-latest",
      "mistral-medium-latest",
      "mistral-large-4",
      "codestral-2508",
      "ministral-14b-2512",
    ]);

    expect(contextWindowOf("grok-4.3")).toBe(1_000_000);
    expect(contextWindowOf("grok-4.7")).toBe(500_000);
    expect(contextWindowOf("deepseek-v4-pro")).toBe(1_000_000);
    expect(contextWindowOf("mistral-large-4")).toBe(1_048_576);
    expect(contextWindowOf("kimi-k3.1-pro")).toBe(1_048_576);
    expect(contextWindowOf("mercury-2")).toBe(128_000);
    expect(contextWindowOf("mercury-2.5")).toBe(260_000);
    expect(contextWindowOf("mercury-3")).toBe(1_000_000);
    expect(contextWindowOf("muse-ember-1.0")).toBe(1_048_576);
    expect(findModel("does-not-exist")).toBeNull();
  });

  test("own-table and genai-prices versions resolve accurately for new providers", () => {
    const now = new Date();
    expect(PRICES.at("mercury-2", now)).toMatchObject({
      input: 0.25,
      output: 0.75,
      cacheRead: 0.025,
      version: "mercury-2@2026-01-01",
    });
    expect(PRICES.at("mercury-2.5", now)).toMatchObject({
      input: 0.2,
      output: 0.75,
      cacheRead: 0.02,
      version: "mercury-2.5@2026-01-01",
    });
    expect(PRICES.at("mercury-3", now)).toMatchObject({
      input: 0.1,
      output: 0.35,
      cacheRead: 0.01,
      version: "mercury-3@2026-01-01",
    });
    expect(PRICES.at("muse-ember-1.0", now)).toMatchObject({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.004,
      longPrompt: {
        above: 200_000,
        price: { input: 0.3, output: 1.5, cacheRead: 0.012, cacheWrite5m: 0.375, cacheWrite1h: 0.6 },
      },
      version: "muse-ember-1.0@2026-01-01",
    });
    expect(PRICES.at("grok-4.7", now)?.version).toBe(`grok-4.7@${PRICE_LIST}`);
    expect(PRICES.at("deepseek-flash", now)?.version).toBe(`deepseek-flash@${PRICE_LIST}`);
    expect(PRICES.at("mistral-small-latest", now)?.version).toBe(`mistral-small-latest@${PRICE_LIST}`);
    expect(PRICES.at("kimi-k2.6", now)?.version).toBe(`kimi-k2.6@${PRICE_LIST}`);
    expect(PRICES.at("muse-spark-1.2", now)?.version).toBe(`muse-spark-1.2@${PRICE_LIST}`);
  });

  test("muse-ember-1.0 switches to the long-prompt tier above 200,000 tokens", () => {
    const at = new Date("2026-12-16T13:00:00Z");
    const base = costUsd(PRICES, {
      model: "muse-ember-1.0",
      at,
      usage: { inputTokens: 150_000, cachedTokens: 50_000, cacheWriteTokens: 0, outputTokens: 1_000 },
    });
    const long = costUsd(PRICES, {
      model: "muse-ember-1.0",
      at,
      usage: { inputTokens: 150_001, cachedTokens: 50_000, cacheWriteTokens: 0, outputTokens: 1_000 },
    });
    expect(base).toBeCloseTo(0.0157, 10);
    expect(long).toBeCloseTo(0.0471003, 10);
  });

  test("DeepSeek applies weekday peak/off-peak windows and Beijing weekend off-peak rates", () => {
    const peak = new Date("2026-12-16T02:00:00Z");
    const offPeak = new Date("2026-12-16T13:00:00Z");
    const weekend = new Date("2026-12-19T02:00:00Z");

    expect(PRICES.at("deepseek-flash", peak)).toMatchObject({ input: 0.3, output: 1.2, cacheRead: 0.006 });
    expect(PRICES.at("deepseek-flash", offPeak)).toMatchObject({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
    });
    expect(PRICES.at("deepseek-flash", weekend)).toMatchObject({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
    });

    expect(PRICES.at("deepseek-v4-pro", peak)).toMatchObject({ input: 1.32, output: 3.96, cacheRead: 0.044 });
    expect(PRICES.at("deepseek-v4-pro", offPeak)).toMatchObject({
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022,
    });
    expect(PRICES.at("deepseek-v4-pro", weekend)).toMatchObject({
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022,
    });
  });
});

interface ProviderCase {
  kind: NewProvider;
  model: string;
  path: string;
  protocol: "responses" | "completions";
  expectedCostUsd: number;
}

const CASES: readonly ProviderCase[] = [
  // 1000 in + 100 out
  { kind: "xai", model: "grok-4.7", path: "/responses", protocol: "responses", expectedCostUsd: 0.0026 },
  {
    kind: "deepseek",
    model: "deepseek-flash",
    path: "/chat/completions",
    protocol: "completions",
    expectedCostUsd: 0.00021,
  },
  {
    kind: "mistral",
    model: "mistral-small-latest",
    path: "/v1/chat/completions",
    protocol: "completions",
    expectedCostUsd: 0.00021,
  },
  {
    kind: "kimi",
    model: "kimi-k2.6",
    path: "/chat/completions",
    protocol: "completions",
    expectedCostUsd: 0.00135,
  },
  {
    kind: "inception",
    model: "mercury-2",
    path: "/chat/completions",
    protocol: "completions",
    expectedCostUsd: 0.000325,
  },
  {
    kind: "muse",
    model: "muse-ember-1.0",
    path: "/responses",
    protocol: "responses",
    expectedCostUsd: 0.00015,
  },
];

describe("piProvider wire behavior for the 6 new providers", () => {
  test("blank keys fail before any HTTP call", () => {
    for (const kind of NEW_PROVIDERS) {
      for (const blank of ["", "  ", "\n"]) {
        expect(() => piProvider(kind, blank)).toThrow(ModelError);
      }
    }
    expect(sent).toEqual([]);
  });

  test("rejects mismatched provider models before any HTTP call", async () => {
    expect((await failure("xai", request("deepseek-flash"))).code).toBe("bad_request");
    expect((await failure("mistral", request("grok-4.7"))).code).toBe("bad_request");
    expect((await failure("inception", request("mercury-999"))).code).toBe("bad_request");
    expect((await failure("muse", request("kimi-k3"))).code).toBe("bad_request");
    expect(sent).toEqual([]);
  });

  for (const c of CASES) {
    test(`${c.kind}: sends Bearer auth, streams text, omits OpenAI-only service_tier, and computes cost`, async () => {
      const streamEvents =
        c.protocol === "responses" ? responsesText(`hello ${c.kind}`) : completionsText(`hello ${c.kind}`);
      answers = [() => sse(streamEvents)];
      setSystemTime(new Date("2026-12-16T13:00:00Z"));
      try {
        const { events, turn } = await run(c.kind, request(c.model), `  sk-${c.kind}-key  `);

        expect(events[0]).toEqual({ type: "text", text: `hello ${c.kind}` });
        expect(turn).toMatchObject({
          stop: "end_turn",
          content: [{ type: "text", text: `hello ${c.kind}` }],
          usage: { inputTokens: 1000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
        });
        expect(callCostUsd(c.model, turn.usage)).toBeCloseTo(c.expectedCostUsd, 10);
      } finally {
        setSystemTime();
      }

      expect(sent).toHaveLength(1);
      expect(sent[0]?.path).toBe(c.path);
      expect(sent[0]?.headers.authorization).toBe(`Bearer sk-${c.kind}-key`);
      expect(JSON.stringify(sent[0])).not.toMatch(/server|leak/i);
      expect(sent[0]?.body.model).toBe(c.model);
      expect(sent[0]?.body.service_tier).toBeUndefined();
      expect(JSON.stringify(sent[0]?.body)).toContain('"name":"search"');
      expect(JSON.stringify(sent[0]?.body)).not.toContain("memory_20250818");
      if (c.kind === "inception") {
        expect(sent[0]?.body.store).toBeUndefined();
        expect(sent[0]?.body.max_tokens).toBe(900);
      }
      if (c.protocol === "responses") {
        expect(sent[0]?.body.max_output_tokens).toBe(900);
      }
    });

    test(`${c.kind}: handles tool calls and tool results over HTTP`, async () => {
      const toolStream =
        c.protocol === "responses"
          ? responsesCall("search", '{"q":"pricing"}')
          : completionsCall("abc123def", "search", '{"q":"pricing"}');
      const followUp = c.protocol === "responses" ? responsesText("done") : completionsText("done");
      answers = [() => sse(toolStream), () => sse(followUp)];

      const first = request(c.model);
      const { turn } = await run(c.kind, first);
      const [call] = turn.content;
      if (call?.type !== "tool_use") throw new Error(`expected tool_use for ${c.kind}`);
      expect(turn.stop).toBe("tool_use");
      expect(call).toMatchObject({ name: "search", input: { q: "pricing" } });
      expect(call.id).toMatch(/^call_[0-9a-f-]{36}$/);

      const second = await run(c.kind, {
        ...first,
        messages: [
          ...first.messages,
          { role: "assistant", content: turn.content, raw: turn.raw },
          {
            role: "user",
            content: [{ type: "tool_result", toolUseId: call.id, content: "found", isError: false }],
          },
        ],
      });
      expect(second.turn.content).toEqual([{ type: "text", text: "done" }]);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.headers.authorization).toBe(`Bearer sk-${c.kind}-workspace`);
      expect(JSON.stringify(sent[1]?.body)).not.toContain(call.id);
    });

    test(`${c.kind}: maps HTTP 401 and 429 to auth and rate_limit ModelErrors`, async () => {
      for (const [status, code] of [
        [401, "auth"],
        [429, "rate_limit"],
      ] as const) {
        answers = [() => Response.json({ error: { message: "denied" } }, { status })];
        expect((await failure(c.kind, request(c.model))).code).toBe(code);
      }
    });
  }
});

describe("customProvider wire behavior", () => {
  test("omits Authorization header when apiKey is empty and exposes credential utility model, window, and priceBook", async () => {
    answers = [() => sse(completionsText("hello local"))];
    const provider = customProvider({
      baseUrl: `${api.url.origin}/v1///`,
      apiKey: "",
      models: [
        { id: "llama3.2", label: "Llama 3.2", contextWindow: 8192 },
        { id: "qwen2.5", inputPricePerMillion: 2, outputPricePerMillion: 6 },
      ],
    });
    expect(provider.kind).toBe("custom");
    expect(provider.utilityModel?.("claude-haiku-5-5")).toBe("llama3.2");
    expect(provider.contextWindowOf?.("llama3.2")).toBe(8192);
    expect(provider.contextWindowOf?.("qwen2.5")).toBe(128_000);
    expect(provider.priceBook?.at("llama3.2", new Date())).toMatchObject({
      input: 0,
      output: 0,
      version: "llama3.2@custom",
    });

    const events: ModelEvent[] = [];
    for await (const e of provider.stream(request("llama3.2"))) events.push(e);
    const turn = events.at(-1);
    expect(turn?.type).toBe("turn");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe("/v1/chat/completions");
    expect(sent[0]?.headers.authorization).toBeUndefined();
    expect(sent[0]?.body.model).toBe("llama3.2");
  });

  test("sends Bearer Authorization when apiKey is set and rejects undeclared models", async () => {
    answers = [() => sse(completionsText("hello gateway"))];
    const provider = customProvider({
      baseUrl: `${api.url.origin}/v1`,
      apiKey: "  gw-token-123  ",
      models: [{ id: "my-model" }],
    });
    const events: ModelEvent[] = [];
    for await (const e of provider.stream(request("my-model"))) events.push(e);
    expect(events.at(-1)?.type).toBe("turn");
    expect(sent[0]?.headers.authorization).toBe("Bearer gw-token-123");

    const err = await (async () => {
      for await (const _ of provider.stream(request("undeclared"))) {
        // unreachable
      }
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).code).toBe("bad_request");
  });

  test("ignores provider-reported cost even when baseUrl points at OpenRouter", async () => {
    const mockFetch = (async () =>
      sse([
        { id: "c1", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] },
        {
          id: "c1",
          choices: [],
          usage: {
            prompt_tokens: 1_000,
            completion_tokens: 100,
            total_tokens: 1_100,
            is_byok: false,
            cost: 0.42,
          },
        },
      ])) as unknown as typeof fetch;
    const provider = customProvider({
      baseUrl: "https://openrouter.ai/api/v1",
      models: [{ id: "demo" }],
      fetch: mockFetch,
    });
    const events: ModelEvent[] = [];
    for await (const e of provider.stream(request("demo"))) events.push(e);
    const turn = events.at(-1);
    if (turn?.type !== "turn") throw new Error("expected turn");
    expect(turn.usage.reportedCostUsd).toBeUndefined();
    const [line] = usageLines(PRICES, {
      workspaceId: "ws",
      agentId: null,
      userId: null,
      runId: "r",
      source: "chat",
      model: "demo",
      usage: turn.usage,
      priceBook: provider.priceBook,
      at: new Date(),
    });
    expect([line?.costUsd, line?.priceVersion]).toEqual([0, "demo@custom"]);
  });

  test("honors vision, reasoning, and utility flags on CustomModelSpec", async () => {
    const provider = customProvider({
      baseUrl: `${api.url.origin}/v1`,
      models: [
        { id: "chat-text" },
        { id: "fast-util", utility: true },
        { id: "vision-think", vision: true, reasoning: true },
      ],
    });
    expect(provider.utilityModel?.("claude-haiku-5-5")).toBe("fast-util");

    const imageReq = (model: string, maxTokens: number): ModelRequest =>
      request(model, {
        maxTokens,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this" },
              { type: "image", mediaType: "image/png", data: "aW1hZ2U=" },
            ],
          },
        ],
      });

    answers = [
      () => sse(completionsText("no image")),
      () => sse(completionsText("saw image")),
      () => sse(completionsText("thought deeply")),
    ];
    for await (const _ of provider.stream(imageReq("chat-text", 900))) {
      // drain
    }
    for await (const _ of provider.stream(imageReq("vision-think", 900))) {
      // drain
    }
    for await (const _ of provider.stream(imageReq("vision-think", 2048))) {
      // drain
    }

    expect(JSON.stringify(sent[0]?.body.messages)).not.toContain("image_url");
    expect(sent[0]?.body.reasoning_effort).toBeUndefined();

    expect(JSON.stringify(sent[1]?.body.messages)).toContain("data:image/png;base64,aW1hZ2U=");
    expect(sent[1]?.body.reasoning_effort).toBe("low");

    expect(sent[2]?.body.reasoning_effort).toBe("medium");
  });

  test("piProvider defaults to low reasoning for short and full calls, honors explicit overrides, and trims oversized tools", async () => {
    answers = [
      () => sse(responsesText("short")),
      () => sse(responsesText("full")),
      () => sse(responsesText("explicit-medium")),
      () => sse(responsesText("luna-default")),
      () => sse(responsesText("luna-high")),
      () => sse(responsesText("luna-off")),
      () => sse(completionsText("trimmed")),
    ];
    await run("openai", request("gpt-6.2-sol", { maxTokens: 900 }));
    await run("openai", request("gpt-6.2-sol", { maxTokens: 4096 }));
    for await (const _ of piProvider("openai", "sk-openai-workspace", {
      baseUrl: api.url.origin,
      reasoning: "medium",
    }).stream(request("gpt-6.2-sol", { maxTokens: 4096 }))) {
      // drain
    }
    // Same reasoning-capable model (`gpt-6-luna`, thinkingLevelMap.off = "none") across default, "high", and "off".
    await run("openai", request("gpt-6-luna", { maxTokens: 4096 }));
    for await (const _ of piProvider("openai", "sk-openai-workspace", {
      baseUrl: api.url.origin,
      reasoning: "high",
    }).stream(request("gpt-6-luna", { maxTokens: 4096 }))) {
      // drain
    }
    for await (const _ of piProvider("openai", "sk-openai-workspace", {
      baseUrl: api.url.origin,
      reasoning: "off",
    }).stream(request("gpt-6-luna", { maxTokens: 4096 }))) {
      // drain
    }
    const configEffortOf = (idx: number) =>
      sent[idx]?.body.input?.find((item: { type?: string }) => item.type === "configuration_update")
        ?.reasoning?.effort;
    expect(configEffortOf(0)).toBe("low");
    expect(configEffortOf(1)).toBe("low");
    expect(configEffortOf(2)).toBe("medium");
    expect(configEffortOf(3)).toBe("low");
    expect(configEffortOf(4)).toBe("high");
    expect(configEffortOf(5)).toBeUndefined();
    expect(sent[3]?.body.reasoning).toMatchObject({ summary: "auto" });
    expect(sent[4]?.body.reasoning).toMatchObject({ summary: "auto" });
    expect(sent[5]?.body.reasoning).toEqual({ effort: "none" });
    expect(sent[3]?.body.include).toContain("reasoning.encrypted_content");
    expect(sent[4]?.body.include).toContain("reasoning.encrypted_content");
    expect(sent[5]?.body.include).toBeUndefined();

    // mercury-2 has a 128,000-token window; pack oversized tools and pin a trailing small tool.
    const hugeDescription = "word ".repeat(50_000);
    const smallTool = {
      name: "small",
      description: "Fits.",
      inputSchema: { type: "object", properties: {} },
    };
    const hugeTools = [
      { name: "huge_1", description: hugeDescription, inputSchema: { type: "object", properties: {} } },
      { name: "huge_2", description: hugeDescription, inputSchema: { type: "object", properties: {} } },
      { name: "huge_3", description: hugeDescription, inputSchema: { type: "object", properties: {} } },
      smallTool,
    ];
    for await (const _ of piProvider("inception", "sk-inception-workspace", {
      baseUrl: api.url.origin,
      pinnedTools: ["small"],
    }).stream(request("mercury-2", { tools: hugeTools, maxTokens: 4096 }))) {
      // drain
    }
    const sentNames = (sent[6]?.body.tools ?? []).map(
      (t: { function?: { name?: string } }) => t.function?.name,
    );
    expect(sentNames).toEqual(["small", "huge_1", "huge_2"]);
  });

  test("fitToolsToBudget never mutates input, retains pinned tools under pressure, and accounts for image tokens", async () => {
    const tool = (name: string, description: string) => ({
      name,
      description,
      inputSchema: { type: "object", properties: {} },
    });
    const filler = "alpha beta gamma delta ".repeat(150);
    const tools = Object.freeze([
      tool("first_unpinned", filler),
      tool("second_unpinned", filler),
      tool("pinned_last", "Essential tool."),
    ]);
    const snapshot = tools.map((t) => t.name);

    const kept = await fitToolsToBudget(tools, request("demo"), 1_000, 100, ["pinned_last"]);
    expect(tools.map((t) => t.name)).toEqual(snapshot);
    expect(kept.map((t) => t.name)).toEqual(["pinned_last", "first_unpinned"]);

    // Three images reserve 3 * IMAGE_TOKENS tokens (4,800), leaving no budget for a large tool set in a 5,000-token input window.
    const bigTool = tool("big_tool", "word ".repeat(200));
    const twoImages = request("demo", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "See screenshots" },
            { type: "image", mediaType: "image/png", data: "A".repeat(20_000) },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "call_1",
              content: "ok",
              isError: false,
              images: [{ mediaType: "image/jpeg", data: "B".repeat(20_000) }],
            },
          ],
        },
      ],
    });
    expect(IMAGE_TOKENS).toBe(1600);
    // 5,000 window - 100 maxOut - 100 safety = 4,800 inputBudget; 2 images = 3,200 -> room left for bigTool (~200 tok).
    const withRoom = await fitToolsToBudget([bigTool], twoImages, 5_000, 100);
    expect(withRoom.map((t) => t.name)).toEqual(["big_tool"]);
    // 3,400 window - 100 maxOut - 68 safety = 3,232 inputBudget; 2 images = 3,200 -> only ~32 tokens left, trims bigTool.
    const starved = await fitToolsToBudget([bigTool], twoImages, 3_400, 100);
    expect(starved).toEqual([]);
  });

  test("customProvider.utilityModel falls back deterministically with 0 or 2+ utility models", () => {
    const none = customProvider({
      baseUrl: `${api.url.origin}/v1`,
      models: [{ id: "first" }, { id: "second" }],
    });
    expect(none.utilityModel?.("claude-haiku-5-5")).toBe("first");

    const multiple = customProvider({
      baseUrl: `${api.url.origin}/v1`,
      models: [{ id: "chat-big" }, { id: "util-first", utility: true }, { id: "util-second", utility: true }],
    });
    expect(multiple.utilityModel?.("claude-haiku-5-5")).toBe("util-first");
  });
});
