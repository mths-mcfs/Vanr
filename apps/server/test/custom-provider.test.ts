// Custom OpenAI-compatible provider (Ollama, LM Studio, vLLM, gateways) on the real server through the
// typed client: empty API key with no Authorization header, tool calls, $0 and custom per-credential
// pricing on reservation and settlement (including colliding catalog model IDs across two credentials),
// custom context window and utility model resolution, SSRF/metadata blocking, and workspace-scoped
// GET /api/v1/models.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Api, ApiError, createClient } from "@vanr/client";
import { schema } from "@vanr/engine/db";
import { estimateTokens } from "@vanr/engine/models/tool-tokens";
import { and, desc, eq } from "drizzle-orm";
import { guardedCustomFetch } from "../src/models";
import { computeHistoryBudget } from "../src/runtime/compaction";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";

const {
  agents,
  channelMemberships,
  credentials,
  emojiReactions,
  messages,
  runs,
  usageLines,
  usageReservations,
} = schema;

interface RecordedRequest {
  path: string;
  authorization: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: OpenAI chat completions payload verified by assertions
  body: any;
}

const sent: RecordedRequest[] = [];
// biome-ignore lint/suspicious/noExplicitAny: mock OpenAI gateway inspects parsed request payload
let responders: ((body?: any) => Response | Promise<Response>)[] = [];

const sse = (events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

const completionsText = (text: string, promptTokens = 1_000, completionTokens = 200) => [
  { id: "chat_1", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] },
  {
    id: "chat_1",
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  },
];

const completionsCall = (
  id: string,
  name: string,
  args: Record<string, unknown>,
  promptTokens = 1_000,
  completionTokens = 100,
) => [
  {
    id: "chat_1",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  },
  {
    id: "chat_1",
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  },
];

let ollamaApi: ReturnType<typeof Bun.serve>;
let selfhostServer: RunningServer;
let cloudServer: RunningServer;

beforeAll(async () => {
  ollamaApi = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.json();
      sent.push({ path: url.pathname, authorization: req.headers.get("authorization"), body });
      return (await responders.shift()?.(body)) ?? sse(completionsText("OK"));
    },
  });
  selfhostServer = await startTestServer({
    realModels: true,
    fetchExternal: fetch,
    env: {
      EDITION: "selfhost",
      ANTHROPIC_API_KEY: "sk-ant-installation",
    },
  });
  cloudServer = await startTestServer({
    realModels: true,
    fetchExternal: fetch,
    env: {
      EDITION: "cloud",
      ANTHROPIC_API_KEY: "sk-ant-installation",
    },
  });
}, SERVER_TEST_MS);

afterAll(async () => {
  ollamaApi.stop(true);
  await selfhostServer?.stop();
  await cloudServer?.stop();
}, SERVER_TEST_MS);

beforeEach(() => {
  sent.length = 0;
  responders = [];
});

const clientOf = (who: Person): Api =>
  createClient({
    baseUrl: who.browser.base,
    fetch: (url, init) => who.browser.fetch(url, init),
  }).api;

let seq = 0;

async function setupWorkspace(server: RunningServer, label = "Studio") {
  const owner = await signedIn(server, "Ana", `ana-custom-${++seq}@custom.test`);
  const { workspaceId, general } = await seedWorkspace(server, owner, label);
  const client = clientOf(owner);
  const post = async (body: string) => {
    const message = await client.createChannelMessage({
      workspaceId,
      channelId: general,
      body: { body, clientId: crypto.randomUUID() },
    });
    await settle(server);
    const [run] = await server.deps.db.select().from(runs).where(eq(runs.sourceMessageId, message.id));
    return run;
  };
  const configurePrincipal = async (opts: {
    model: string;
    credentialId: string | null;
    budgetPerMonthUsd?: number | null;
  }) => {
    const { id: agentId } = await client.getPrincipalAgent({ workspaceId });
    const updated = await client.updateAgent({
      workspaceId,
      agentId,
      body: {
        model: opts.model,
        credentialId: opts.credentialId,
        ...(opts.budgetPerMonthUsd !== undefined ? { budgetPerMonthUsd: opts.budgetPerMonthUsd } : {}),
      },
    });
    await client.setAgentChannels({
      workspaceId,
      agentId,
      body: { channels: [{ channelId: general, replyMode: "mention" }] },
    });
    return updated;
  };
  return { owner, client, workspaceId, general, post, configurePrincipal };
}

async function expectApiError(call: Promise<unknown>) {
  const err = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected ApiError, got ${String(err)}`);
  return err;
}

describe("custom OpenAI-compatible provider", () => {
  test(
    "local Ollama without apiKey omits Authorization, runs turns + tool calls, settles $0 at <id>@custom, uses 8192 window and first model for utility calls",
    async () => {
      const { client, workspaceId, general, post, configurePrincipal } = await setupWorkspace(selfhostServer);
      const { db } = selfhostServer.deps;
      const baseUrl = `${ollamaApi.url.origin}/v1///`;

      const cred = await client.createCredential({
        workspaceId,
        body: {
          label: "Local Ollama",
          provider: "custom",
          baseUrl,
          customModels: [
            { id: "llama3.2", label: "Llama 3.2 8B", contextWindow: 8192 },
            { id: "qwen2.5-coder", label: "Qwen 2.5 Coder", contextWindow: 32_768 },
          ],
        },
      });
      expect(cred).toMatchObject({
        provider: "custom",
        keyPreview: "none",
        baseUrl: `${ollamaApi.url.origin}/v1`,
        customModels: [
          { id: "llama3.2", label: "Llama 3.2 8B", contextWindow: 8192 },
          { id: "qwen2.5-coder", label: "Qwen 2.5 Coder", contextWindow: 32_768 },
        ],
        revokedAt: null,
      });

      await client.updateSettings({ workspaceId, body: { primaryCredentialId: cred.id } });
      const agent = await configurePrincipal({ model: "qwen2.5-coder", credentialId: cred.id });

      // Harness view exposes the custom credential's models and defaults to its first model.
      const runtimeView = await client.getAgentRuntime({ workspaceId, agentId: agent.id });
      const modelOption = runtimeView.options.find((o) => o.kind === "model");
      expect(modelOption?.defaultModel).toBe("llama3.2");
      expect(modelOption?.models).toEqual([
        { value: "llama3.2", label: "Llama 3.2 8B", recommended: true },
        { value: "qwen2.5-coder", label: "Qwen 2.5 Coder" },
      ]);

      // Switch to llama3.2 via PUT /runtime (verifies custom model validation on runtime route).
      const switched = await client.setAgentRuntime({
        workspaceId,
        agentId: agent.id,
        body: { harness: "model", model: "llama3.2" },
      });
      expect(switched.resolvedModel).toBe("llama3.2");

      // Execute a turn with a tool call against the local Ollama mock without any API key.
      responders = [
        () => sse(completionsCall("call_react_1", "react", { emoji: "🔥" }, 1_000, 100)),
        () => sse(completionsText("All set locally.", 1_200, 50)),
      ];
      const run = await post("@principal ping local ollama");
      expect([run?.status, run?.errorCode, run?.model]).toEqual(["done", null, "llama3.2"]);
      expect(run?.costUsd).toBe(0);

      const [reply] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, run?.id ?? ""), eq(messages.authorKind, "agent")));
      expect(reply?.body).toBe("All set locally.");
      const reactions = await db.select().from(emojiReactions).where(eq(emojiReactions.actorId, agent.id));
      expect(reactions.map((r) => r.reaction)).toEqual(["🔥"]);

      // Every HTTP request went to /v1/chat/completions with NO Authorization header, max_tokens >= 512,
      // and a tool payload trimmed to fit the 8,192-token context window.
      expect(sent).toHaveLength(2);
      for (const req of sent) {
        expect(req.path).toBe("/v1/chat/completions");
        expect(req.authorization).toBeNull();
        expect(req.body.model).toBe("llama3.2");
        expect(req.body.max_tokens).toBeGreaterThanOrEqual(512);
        expect(req.body.max_tokens).toBeLessThanOrEqual(4096);
        expect(JSON.stringify(req.body.tools ?? []).length).toBeLessThan(20_000);
      }

      // Ledger recorded token usage with costUsd = 0 and priceVersion = "llama3.2@custom".
      const lines = await db
        .select()
        .from(usageLines)
        .where(eq(usageLines.runId, run?.id ?? ""));
      expect(lines).toHaveLength(2);
      expect(
        lines.map((l) => [l.model, l.inputTokens, l.outputTokens, l.costMicros, l.priceVersion]),
      ).toEqual([
        ["llama3.2", 1_000, 100, 0, "llama3.2@custom"],
        ["llama3.2", 1_200, 50, 0, "llama3.2@custom"],
      ]);

      // Context window from the custom spec (8192) is exposed on the resolved provider and applied by computeHistoryBudget.
      const resolved = await selfhostServer.deps.runtime.providerForWorkspace(workspaceId);
      if ("error" in resolved) throw new Error(`unexpected lookup error: ${resolved.error}`);
      expect(resolved.contextWindowOf?.("llama3.2")).toBe(8192);
      const customBudget = await computeHistoryBudget({
        model: "llama3.2",
        contextWindow: resolved.contextWindowOf?.("llama3.2"),
        maxOutputTokens: 1024,
        system: "",
        tools: [],
        tokenCounter: () => 0,
      });
      const defaultBudget = await computeHistoryBudget({
        model: "llama3.2",
        maxOutputTokens: 1024,
        system: "",
        tools: [],
        tokenCounter: () => 0,
      });
      // floor(8192 * 0.85) - 1024 = 5939 vs floor(128000 * 0.85) - 1024 = 107776.
      expect(customBudget).toBe(5939);
      expect(defaultBudget).toBe(107_776);

      // Utility calls (recap + triage) run on the credential's FIRST custom model ("llama3.2"), even when
      // the agent itself chats on the second model ("qwen2.5-coder").
      await client.updateAgent({ workspaceId, agentId: agent.id, body: { model: "qwen2.5-coder" } });
      sent.length = 0;
      responders = [() => sse(completionsText("- Local check completed [1]", 400, 40))];
      const recap = await client.recapChannel({ workspaceId, channelId: general, body: {} });
      expect(recap.points).toEqual([{ text: "Local check completed", sources: [1] }]);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.authorization).toBeNull();
      expect(sent[0]?.body.model).toBe("llama3.2");

      // Triage utility call also uses "llama3.2" with no Authorization header and $0 settlement.
      await db
        .update(channelMemberships)
        .set({ replyMode: "auto" })
        .where(eq(channelMemberships.memberId, agent.id));
      sent.length = 0;
      responders = [() => sse(completionsText("SKIP", 300, 10))];
      expect(await post("just chatting")).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.authorization).toBeNull();
      expect(sent[0]?.body.model).toBe("llama3.2");

      const triageLines = await db
        .select()
        .from(usageLines)
        .where(and(eq(usageLines.workspaceId, workspaceId), eq(usageLines.source, "triage")));
      expect(triageLines.map((l) => [l.model, l.costMicros, l.priceVersion])).toEqual([
        ["llama3.2", 0, "llama3.2@custom"],
      ]);

      // Rotating the custom credential to add an API key sends Bearer auth immediately (cache invalidated).
      const rotated = await client.rotateCredential({
        workspaceId,
        credentialId: cred.id,
        body: { apiKey: "gw-secret-token-1234" },
      });
      expect(rotated.keyPreview).toBe("…1234");
      sent.length = 0;
      responders = [() => sse(completionsText("SKIP", 200, 10))];
      expect(await post("with key now")).toBeUndefined();
      expect(sent[0]?.authorization).toBe("Bearer gw-secret-token-1234");
    },
    SERVER_TEST_MS,
  );

  test(
    "two custom credentials with the SAME model ID (colliding with native gpt-6-luna) reserve and settle at each credential's exact rate",
    async () => {
      const { client, workspaceId, post, configurePrincipal } = await setupWorkspace(selfhostServer);
      const { db } = selfhostServer.deps;
      const baseUrl = `${ollamaApi.url.origin}/v1`;

      // Deliberately reuse native catalog ID "gpt-6-luna" on TWO custom credentials with distinct rates.
      const credA = await client.createCredential({
        workspaceId,
        body: {
          label: "Gateway Cheap",
          provider: "custom",
          apiKey: "cred-a-secret-key",
          baseUrl,
          customModels: [
            { id: "gpt-6-luna", label: "Gateway A Luna", inputPricePerMillion: 1, outputPricePerMillion: 2 },
          ],
        },
      });
      const credB = await client.createCredential({
        workspaceId,
        body: {
          label: "Gateway Expensive",
          provider: "custom",
          apiKey: "cred-b-secret-key",
          baseUrl,
          customModels: [
            { id: "gpt-6-luna", label: "Gateway B Luna", inputPricePerMillion: 5, outputPricePerMillion: 10 },
          ],
        },
      });

      // Turn 1 on Cred A ($1 input / $2 output per 1M): 100_000 in + 50_000 out = $0.10 + $0.10 = $0.20 (200_000 micros).
      const agentA = await configurePrincipal({
        model: "gpt-6-luna",
        credentialId: credA.id,
        budgetPerMonthUsd: 50,
      });
      responders = [() => sse(completionsText("From A", 100_000, 50_000))];
      const runA = await post("@principal ask cred A");
      expect(runA?.status).toBe("done");
      expect(sent.at(-1)?.authorization).toBe("Bearer cred-a-secret-key");

      const [lineA] = await db
        .select()
        .from(usageLines)
        .where(eq(usageLines.runId, runA?.id ?? ""));
      expect(lineA?.costMicros).toBe(200_000);
      expect(lineA?.priceVersion).toBe("gpt-6-luna@custom");
      expect(runA?.costUsd).toBeCloseTo(0.2, 10);

      const [resA] = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.workspaceId, workspaceId))
        .orderBy(desc(usageReservations.at))
        .limit(1);

      // Turn 2 on Cred B ($5 input / $10 output per 1M): same 100_000 in + 50_000 out = $0.50 + $0.50 = $1.00 (1_000_000 micros).
      await configurePrincipal({
        model: "gpt-6-luna",
        credentialId: credB.id,
        budgetPerMonthUsd: 50,
      });
      responders = [() => sse(completionsText("From B", 100_000, 50_000))];
      const runB = await post("@principal ask cred B");
      expect(runB?.status).toBe("done");
      expect(sent.at(-1)?.authorization).toBe("Bearer cred-b-secret-key");

      const [lineB] = await db
        .select()
        .from(usageLines)
        .where(eq(usageLines.runId, runB?.id ?? ""));
      expect(lineB?.costMicros).toBe(1_000_000);
      expect(lineB?.priceVersion).toBe("gpt-6-luna@custom");
      expect(runB?.costUsd).toBeCloseTo(1.0, 10);

      const [resB] = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.workspaceId, workspaceId))
        .orderBy(desc(usageReservations.at))
        .limit(1);

      // Cred B's rates are exactly 5x Cred A's, so Cred B's reservation estimate must be ~5x Cred A's
      // (and strictly above Cred B's output floor 16_000 * $10 / 1M = $0.16 = 160_000 micros).
      expect(resA?.estimateMicros).toBeGreaterThan(32_000);
      expect(resB?.estimateMicros).toBeGreaterThan(160_000);
      expect((resB?.estimateMicros ?? 0) / (resA?.estimateMicros ?? 1)).toBeGreaterThan(4.5);

      // Budget enforcement proves pre-flight & reservation use Cred B's $10/M output rate ($0.16 floor),
      // whereas Cred A's $2/M output rate ($0.032 floor) fits in the exact same remaining budget ($0.10).
      // Total spent so far is $1.20 ($0.20 + $1.00). Setting cap to $1.30 leaves $0.10 room.
      await client.updateAgent({
        workspaceId,
        agentId: agentA.id,
        body: { budgetPerMonthUsd: 1.3 },
      });
      sent.length = 0;
      expect(await post("@principal blocked on cred B")).toBeUndefined();
      expect(sent).toHaveLength(0);

      // Switching back to Cred A with the same $1.30 cap fits because Cred A's estimate is well under $0.10.
      await configurePrincipal({
        model: "gpt-6-luna",
        credentialId: credA.id,
        budgetPerMonthUsd: 1.3,
      });
      responders = [() => sse(completionsText("Fits on A", 1_000, 100))];
      const runA2 = await post("@principal fits on cred A");
      expect(runA2?.status).toBe("done");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.authorization).toBe("Bearer cred-a-secret-key");
    },
    SERVER_TEST_MS,
  );

  test(
    "SSRF and validation guards block metadata in selfhost, private IPs in cloud, embedded URL credentials, empty native keys, and runtime redirects to metadata",
    async () => {
      const selfhost = await setupWorkspace(selfhostServer, "Selfhost");
      const cloud = await setupWorkspace(cloudServer, "Cloud");
      const validModels = [{ id: "llama3.2" }];

      // Cloud metadata endpoints are ALWAYS blocked, even in selfhost mode.
      for (const blockedUrl of [
        "http://169.254.169.254/latest/meta-data",
        "http://169.254.170.2/v2/credentials",
        "http://[::ffff:169.254.169.254]/latest/meta-data",
        "http://[fe80::1]/v1",
        "http://[fd00:ec2::254]/latest/meta-data",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://metadata.goog/v1",
      ]) {
        const err = await expectApiError(
          selfhost.client.createCredential({
            workspaceId: selfhost.workspaceId,
            body: { label: "Meta", provider: "custom", baseUrl: blockedUrl, customModels: validModels },
          }),
        );
        expect([err.status, err.rawCode]).toEqual([400, "blocked_host"]);
      }

      // Loopback and private IPs are blocked in EDITION=cloud (allowPrivateNetworks: false).
      for (const privateUrl of [
        `${ollamaApi.url.origin}/v1`,
        "http://127.0.0.1:11434/v1",
        "https://127.0.0.1:11434/v1",
        "https://10.0.0.10/v1",
        "https://192.168.1.10/v1",
      ]) {
        const err = await expectApiError(
          cloud.client.createCredential({
            workspaceId: cloud.workspaceId,
            body: { label: "Local", provider: "custom", baseUrl: privateUrl, customModels: validModels },
          }),
        );
        expect([err.status, err.rawCode]).toEqual([400, "blocked_host"]);
      }

      // Embedded credentials, query strings, fragments, and non-http(s) schemes are rejected.
      for (const badUrl of [
        "https://user:pass@example.com/v1",
        "http://127.0.0.1:11434/v1?key=secret",
        "http://127.0.0.1:11434/v1#section",
        "ftp://127.0.0.1/v1",
      ]) {
        const err = await expectApiError(
          selfhost.client.createCredential({
            workspaceId: selfhost.workspaceId,
            body: { label: "Bad URL", provider: "custom", baseUrl: badUrl, customModels: validModels },
          }),
        );
        expect([err.status, err.rawCode]).toEqual([400, "invalid_url"]);
      }

      // Empty or missing API key is rejected for native providers (e.g. openai), and baseUrl/customModels are refused.
      for (const body of [
        { label: "OpenAI empty", provider: "openai" as const, apiKey: "" },
        { label: "OpenAI missing", provider: "openai" as const },
        { label: "OpenAI short", provider: "openai" as const, apiKey: "short" },
        {
          label: "OpenAI baseUrl",
          provider: "openai" as const,
          apiKey: "sk-test-0000000000",
          baseUrl: "https://example.com/v1",
        },
        {
          label: "OpenAI models",
          provider: "openai" as const,
          apiKey: "sk-test-0000000000",
          customModels: validModels,
        },
      ]) {
        const err = await expectApiError(
          selfhost.client.createCredential({ workspaceId: selfhost.workspaceId, body }),
        );
        expect(err.status).toBe(400);
      }

      // Missing baseUrl, empty customModels, or duplicate model IDs are rejected on custom.
      for (const body of [
        { label: "No URL", provider: "custom" as const, customModels: validModels },
        { label: "No models", provider: "custom" as const, baseUrl: `${ollamaApi.url.origin}/v1` },
        {
          label: "Empty models",
          provider: "custom" as const,
          baseUrl: `${ollamaApi.url.origin}/v1`,
          customModels: [],
        },
        {
          label: "Dup models",
          provider: "custom" as const,
          baseUrl: `${ollamaApi.url.origin}/v1`,
          customModels: [{ id: "llama3.2" }, { id: " llama3.2 " }],
        },
      ]) {
        const err = await expectApiError(
          selfhost.client.createCredential({ workspaceId: selfhost.workspaceId, body }),
        );
        expect(err.status).toBe(400);
      }

      // Runtime SSRF redirect guard: a custom endpoint redirecting to 169.254.169.254 is blocked before following.
      const cred = await selfhost.client.createCredential({
        workspaceId: selfhost.workspaceId,
        body: {
          label: "Redirector",
          provider: "custom",
          baseUrl: `${ollamaApi.url.origin}/v1`,
          customModels: validModels,
        },
      });
      await selfhost.configurePrincipal({ model: "llama3.2", credentialId: cred.id });
      responders = [
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" },
          }),
      ];
      const run = await selfhost.post("@principal follow redirect");
      expect(run?.status).toBe("failed");
      expect(run?.errorCode).toBe("bad_request");

      // Runtime cloud guard: even if a DB row holds a private IP, EDITION=cloud refuses it before any HTTP call.
      await cloudServer.deps.db.insert(credentials).values({
        id: "cred_cloud_private",
        workspaceId: cloud.workspaceId,
        label: "Injected Private",
        provider: "custom",
        secret: cloudServer.deps.sealer.seal(""),
        keyPreview: "none",
        extra: { baseUrl: `${ollamaApi.url.origin}/v1`, customModels: validModels },
        createdBy: cloud.owner.user.id,
      });
      await cloud.configurePrincipal({ model: "llama3.2", credentialId: "cred_cloud_private" });
      sent.length = 0;
      const cloudRun = await cloud.post("@principal try private in cloud");
      expect(cloudRun?.status).toBe("failed");
      expect(cloudRun?.errorCode).toBe("bad_request");
      expect(sent).toHaveLength(0);

      // S6: localhost is pinned to validated IPs (never left unpinned), preserving Host and falling back across validated IPs.
      const tried: { url: string; host: string | null }[] = [];
      const ipv4Only = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          return Response.json({ host: req.headers.get("host") });
        },
      });
      try {
        const gf = guardedCustomFetch(
          (async (input: string | URL | Request, init?: RequestInit) => {
            const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            tried.push({ url: u, host: new Headers(init?.headers).get("host") });
            return fetch(input, init);
          }) as unknown as typeof fetch,
          () => ({ allowPrivateNetworks: true, allowPlaintext: true }),
          async () => ["::1", "127.0.0.1"],
        );
        const res = await gf(`http://localhost:${ipv4Only.port}/v1/chat/completions`);
        expect(res.ok).toBe(true);
        expect(await res.json()).toEqual({ host: `localhost:${ipv4Only.port}` });
        expect(tried.map((t) => new URL(t.url).hostname)).toEqual(["[::1]", "127.0.0.1"]);
        expect(tried.every((t) => t.host === `localhost:${ipv4Only.port}`)).toBe(true);
      } finally {
        ipv4Only.stop(true);
      }
    },
    SERVER_TEST_MS,
  );

  test(
    "GET /api/v1/models with workspaceId/credentialId scopes custom models without leaking across workspaces, and sectors validate custom models",
    async () => {
      const wsA = await setupWorkspace(selfhostServer, "Workspace A");
      const wsB = await setupWorkspace(selfhostServer, "Workspace B");
      const baseUrl = `${ollamaApi.url.origin}/v1`;

      const credA = await wsA.client.createCredential({
        workspaceId: wsA.workspaceId,
        body: {
          label: "Ollama A",
          provider: "custom",
          baseUrl,
          customModels: [
            {
              id: "model-alpha",
              label: "Alpha",
              inputPricePerMillion: 0.5,
              outputPricePerMillion: 1.5,
            },
          ],
        },
      });
      const credB = await wsB.client.createCredential({
        workspaceId: wsB.workspaceId,
        body: {
          label: "Ollama B",
          provider: "custom",
          baseUrl,
          customModels: [{ id: "model-beta", label: "Beta" }],
        },
      });

      // Workspace-scoped list returns wsA's custom models and never wsB's.
      const listA = await wsA.client.listModels({ query: { workspaceId: wsA.workspaceId } });
      expect(listA.models.find((m) => m.id === "model-alpha")).toEqual({
        id: "model-alpha",
        label: "Alpha",
        provider: "custom",
        inputPricePerMillion: 0.5,
        outputPricePerMillion: 1.5,
        advisors: [],
        available: true,
      });
      expect(listA.models.some((m) => m.id === "model-beta")).toBe(false);

      // Credential-scoped list returns only that credential's custom models and sets defaultModel to its first model.
      const byCredA = await wsA.client.listModels({
        query: { workspaceId: wsA.workspaceId, credentialId: credA.id },
      });
      expect(byCredA.defaultModel).toBe("model-alpha");
      expect(byCredA.models.map((m) => m.id)).toEqual(["model-alpha"]);

      // Cross-workspace access is rejected: wsA's owner cannot query wsB or wsB's credentialId.
      const foreignWs = await expectApiError(
        wsA.client.listModels({ query: { workspaceId: wsB.workspaceId } }),
      );
      expect(foreignWs.status).toBe(403);

      const foreignCred = await expectApiError(
        wsA.client.listModels({ query: { workspaceId: wsA.workspaceId, credentialId: credB.id } }),
      );
      expect(foreignCred.status).toBe(404);

      // Plain member in wsA does not see custom credentials' models and cannot probe credentialId.
      const plainMember = await memberOf(selfhostServer, wsA.workspaceId, "Bia", `bia-${++seq}@custom.test`);
      const memberList = await clientOf(plainMember).listModels({ query: { workspaceId: wsA.workspaceId } });
      expect(memberList.models.some((m) => m.provider === "custom")).toBe(false);
      const memberProbe = await expectApiError(
        clientOf(plainMember).listModels({
          query: { workspaceId: wsA.workspaceId, credentialId: credA.id },
        }),
      );
      expect(memberProbe.status).toBe(403);

      // S3: primary custom credential wins ID collisions in workspace list, and legacy list omits custom defaultModel.
      const addCustom = (
        label: string,
        customModels: { id: string; label?: string; inputPricePerMillion?: number }[],
      ) =>
        wsA.client.createCredential({
          workspaceId: wsA.workspaceId,
          body: { label, provider: "custom", baseUrl, customModels },
        });
      const credAPrimary = await addCustom("Ollama A Primary", [
        { id: "model-alpha", label: "Alpha Primary", inputPricePerMillion: 5 },
      ]);
      await wsA.client.updateSettings({
        workspaceId: wsA.workspaceId,
        body: { primaryCredentialId: credAPrimary.id },
      });
      const listPrimary = await wsA.client.listModels({ query: { workspaceId: wsA.workspaceId } });
      expect(listPrimary.defaultModel).toBe("model-alpha");
      expect(listPrimary.models.find((m) => m.id === "model-alpha")).toMatchObject({
        label: "Alpha Primary",
        inputPricePerMillion: 5,
      });
      const legacy = await wsA.client.listModels();
      expect([legacy.models.some((m) => m.provider === "anthropic"), legacy.defaultModel]).toEqual([
        true,
        "",
      ]);

      // S4: sector execution profile accepts custom models on its granted custom credential and rejects unknown or native ones.
      const sector = await wsA.client.createSector({
        workspaceId: wsA.workspaceId,
        body: { name: "Inference" },
      });
      await wsA.client.createSectorGrant({
        workspaceId: wsA.workspaceId,
        sectorId: sector.id,
        body: { resourceKind: "credential", resourceId: credA.id, mode: "use" },
      });
      const updatedSector = await wsA.client.updateSector({
        workspaceId: wsA.workspaceId,
        sectorId: sector.id,
        body: { executionProfile: { credentialId: credA.id, model: "model-alpha" } },
      });
      expect(updatedSector.executionProfile).toEqual({ credentialId: credA.id, model: "model-alpha" });
      for (const executionProfile of [
        { credentialId: credA.id, model: "model-beta" },
        { credentialId: credA.id, model: "gpt-6-luna" },
        { credentialId: credA.id, model: "model-alpha", fastModel: "gpt-6-luna" },
      ]) {
        const err = await expectApiError(
          wsA.client.updateSector({
            workspaceId: wsA.workspaceId,
            sectorId: sector.id,
            body: { executionProfile },
          }),
        );
        expect(err.status).toBe(400);
      }

      // S5: custom credential rejects explicit advisor, clears prior advisor on switch, and ignores stale DB advisor at runtime.
      const credHaiku = await addCustom("Custom Haiku", [
        { id: "claude-haiku-5-5", inputPricePerMillion: 1 },
      ]);
      const { id: principalId } = await wsA.client.getPrincipalAgent({ workspaceId: wsA.workspaceId });
      const editPrincipal = (body: Parameters<Api["updateAgent"]>[0]["body"]) =>
        wsA.client.updateAgent({ workspaceId: wsA.workspaceId, agentId: principalId, body });
      await wsA.client.updateSettings({ workspaceId: wsA.workspaceId, body: { primaryCredentialId: null } });
      await editPrincipal({ model: "claude-haiku-5-5", advisor: { model: "claude-opus-5-5", maxUses: 1 } });
      expect(
        (
          await expectApiError(
            editPrincipal({
              credentialId: credHaiku.id,
              model: "claude-haiku-5-5",
              advisor: { model: "claude-opus-5-5", maxUses: 1 },
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (await editPrincipal({ credentialId: credHaiku.id, model: "claude-haiku-5-5" })).advisor,
      ).toBeNull();
      await selfhostServer.deps.db
        .update(agents)
        .set({ advisorModel: "claude-opus-5-5" })
        .where(eq(agents.id, principalId));
      await wsA.client.setAgentChannels({
        workspaceId: wsA.workspaceId,
        agentId: principalId,
        body: { channels: [{ channelId: wsA.general, replyMode: "mention" }] },
      });
      responders = [() => sse(completionsText("OK without advisor"))];
      const haikuRun = await wsA.post("@principal check stale advisor");
      expect([haikuRun?.status, haikuRun?.errorCode]).toEqual(["done", null]);
    },
    SERVER_TEST_MS,
  );

  test(
    "fits tools and max_tokens within contextWindow for long prompts on 8192 and short prompts on 1024",
    async () => {
      const { client, workspaceId, post, configurePrincipal } = await setupWorkspace(
        selfhostServer,
        "Window",
      );
      const cred = await client.createCredential({
        workspaceId,
        body: {
          label: "Strict Gateway",
          provider: "custom",
          baseUrl: `${ollamaApi.url.origin}/v1`,
          customModels: [
            { id: "small-8k", contextWindow: 8192 },
            { id: "tiny-1k", contextWindow: 1024 },
          ],
        },
      });
      // biome-ignore lint/suspicious/noExplicitAny: inspects OpenAI wire body to enforce contextWindow
      const strictGateway = (limit: number) => async (body: any) => {
        const text = (body.messages ?? [])
          .map((m: { content?: unknown }) =>
            typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
          )
          .join("\n");
        const promptTok = await estimateTokens(text);
        const toolTok = body.tools?.length ? await estimateTokens(JSON.stringify(body.tools)) : 0;
        if (promptTok + toolTok + (body.max_tokens ?? 0) > limit) {
          return Response.json({ error: { message: `exceeded ${limit}` } }, { status: 400 });
        }
        return sse(completionsText("OK", promptTok + toolTok, 20));
      };

      await configurePrincipal({ model: "tiny-1k", credentialId: cred.id });
      sent.length = 0;
      responders = [strictGateway(1024)];
      const tinyRun = await post("@principal What is two plus two?");
      expect([tinyRun?.status, tinyRun?.errorCode]).toEqual(["done", null]);
      expect(sent[0]?.body.max_tokens).toBeGreaterThanOrEqual(16);
      expect(sent[0]?.body.max_tokens).toBeLessThanOrEqual(512);

      await configurePrincipal({ model: "small-8k", credentialId: cred.id });
      responders = [strictGateway(8192)];
      const longRun = await post(
        `@principal Summarize this report. ${"This is a sample sentence. ".repeat(700)}`,
      );
      expect([longRun?.status, longRun?.errorCode]).toEqual(["done", null]);
      expect(sent.at(-1)?.body.max_tokens).toBeGreaterThanOrEqual(512);
    },
    SERVER_TEST_MS,
  );

  test(
    "persists vision, reasoning, and utility flags, rejects non-boolean flags, and routes utility calls to the utility-flagged model",
    async () => {
      const { client, workspaceId, general } = await setupWorkspace(selfhostServer, "Capabilities");
      const baseUrl = `${ollamaApi.url.origin}/v1`;

      const cred = await client.createCredential({
        workspaceId,
        body: {
          label: "Multi-Cap Local",
          provider: "custom",
          baseUrl,
          customModels: [
            { id: "main-chat", label: "Main Chat", vision: true, reasoning: true },
            { id: "fast-util", label: "Fast Utility", utility: true },
          ],
        },
      });
      expect(cred.customModels).toEqual([
        { id: "main-chat", label: "Main Chat", vision: true, reasoning: true },
        { id: "fast-util", label: "Fast Utility", utility: true },
      ]);

      await client.updateSettings({ workspaceId, body: { primaryCredentialId: cred.id } });
      await client.createChannelMessage({
        workspaceId,
        channelId: general,
        body: { body: "Check custom utility routing", clientId: crypto.randomUUID() },
      });
      sent.length = 0;
      responders = [() => sse(completionsText("- Used fast utility [1]", 200, 20))];
      const recap = await client.recapChannel({ workspaceId, channelId: general, body: {} });
      expect(recap.points).toEqual([{ text: "Used fast utility", sources: [1] }]);
      expect(sent[0]?.body.model).toBe("fast-util");

      const rotated = await client.rotateCredential({
        workspaceId,
        credentialId: cred.id,
        body: {
          customModels: [
            { id: "main-chat", vision: false, reasoning: true },
            { id: "fast-util", utility: false },
          ],
        },
      });
      expect(rotated.customModels).toEqual([
        { id: "main-chat", vision: false, reasoning: true },
        { id: "fast-util", utility: false },
      ]);

      const invalidErr = await expectApiError(
        client.createCredential({
          workspaceId,
          body: {
            label: "Bad Flags",
            provider: "custom",
            baseUrl,
            // biome-ignore lint/suspicious/noExplicitAny: verifying runtime Zod rejection of non-boolean flag
            customModels: [{ id: "bad", vision: "yes" as any }],
          },
        }),
      );
      expect(invalidErr.status).toBe(400);
    },
    SERVER_TEST_MS,
  );
});
