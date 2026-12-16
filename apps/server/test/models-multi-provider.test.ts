// OpenAI, Google and OpenRouter credentials on the real server, through the real client, with a local server in place
// of each provider's API: what a workspace registers and picks, what an agent's turn costs to the micro and what its
// cap refuses, and that the product's own calls stay on the workspace's key. The installation has its own Anthropic
// and OpenAI keys all along: no call may use them.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Api, ApiError, createClient } from "@vanr/client";
import type { CredentialProvider, HarnessKind } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { PRICE_LIST } from "@vanr/engine/models/prices";
import { and, eq } from "drizzle-orm";
import { createMemory } from "../src/agent-memory";
import { joinWorkspace } from "../src/members";
import type { RunningServer } from "../src/server";
import { SERVER_TEST_MS, settle, signedIn, startTestServer } from "./harness";
import { memberOf, type Person, seedWorkspace } from "./seed";

const { agents, credentials, members, messages, runners, runs, usageLines, usageReservations } = schema;

interface Sent {
  path: string;
  key: string | null;
  /** Google's own key header: a Google call must send its key here, not as `authorization`. */
  googleKey: string | null;
  // biome-ignore lint/suspicious/noExplicitAny: the API's request body, checked by the assertions
  body: any;
}
const sent: Sent[] = [];
/** What the API answers next; with nothing scripted, a short text. */
let script: unknown[][] = [];

// 100 tokens in, 1000 read from the cache, 100 written to it, 50 out.
const usage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
  output_tokens: 50,
  total_tokens: 1250,
};
const ended = { type: "response.completed", response: { id: "resp", status: "completed", usage } };
const says = (text: string) => [
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg", role: "assistant", content: [] },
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
    item: { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text }] },
  },
  ended,
];
/** Failed, and billed all the same. */
const cut = { status: "incomplete", incomplete_details: { reason: "content_filter" } };
const filtered = [{ type: "response.incomplete", response: { ...ended.response, ...cut } }];
/** An OpenRouter answer on a host at half the list price. */
const routed = (finish: string) => [
  { id: "gen", choices: [{ index: 0, delta: { content: "Ok." }, finish_reason: finish }] },
  {
    id: "g",
    choices: [],
    usage: { prompt_tokens: 1000, completion_tokens: 100, is_byok: false, cost: 0.0013 },
  },
];
/** A Gemini answer: 1000 tokens in, 100 out. */
const gemini = [
  {
    candidates: [{ content: { role: "model", parts: [{ text: "Ok." }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, totalTokenCount: 1100 },
  },
];
const calls = (name: string, args: object) => {
  const item = { type: "function_call", id: "fc", call_id: "call_0", name, arguments: JSON.stringify(args) };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    ended,
  ];
};

let api: ReturnType<typeof Bun.serve>;
let server: RunningServer;
let frozenNow: Date | null = null;
const serverKey = process.env.OPENAI_API_KEY;
beforeAll(async () => {
  process.env.OPENAI_API_KEY = "sk-installation";
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const key = req.headers.get("authorization");
      sent.push({
        path: new URL(req.url).pathname,
        key,
        googleKey: req.headers.get("x-goog-api-key"),
        body: await req.json(),
      });
      const events = script.shift() ?? says("NONE");
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  server = await startTestServer({
    realModels: true,
    now: () => frozenNow ?? new Date(),
    env: { ANTHROPIC_API_KEY: "sk-ant-installation" },
    modelBaseUrls: {
      openai: api.url.origin,
      google: api.url.origin,
      openrouter: api.url.origin,
      xai: api.url.origin,
      deepseek: api.url.origin,
      mistral: api.url.origin,
      kimi: api.url.origin,
      inception: api.url.origin,
      muse: api.url.origin,
    },
  });
}, SERVER_TEST_MS);
afterAll(async () => {
  if (serverKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = serverKey;
  api.stop(true);
  await server?.stop();
}, SERVER_TEST_MS);
beforeEach(() => {
  frozenNow = null;
  sent.length = 0;
  script = [];
});

const clientOf = (who: Person): Api =>
  createClient({
    baseUrl: who.browser.base,
    fetch: (url, init) => who.browser.fetch(url, init),
  }).api;

type NativeCredentialProvider = Exclude<CredentialProvider, "custom">;

let n = 0;
/** The model an agent of each native provider's key starts on. */
const KEY_DEFAULT: Record<NativeCredentialProvider, string> = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  google: "gemini-3.8-flash",
  openrouter: "openai/gpt-6-luna",
  xai: "grok-4.3",
  deepseek: "deepseek-flash",
  mistral: "mistral-small-latest",
  kimi: "kimi-k2.6",
  inception: "mercury-2",
  muse: "muse-ember-1.0",
};

async function team() {
  const ana = await signedIn(server, "Ana", `ana${++n}@providers.test`);
  const { workspaceId, general } = await seedWorkspace(server, ana, "Bakery");
  const client = clientOf(ana);
  const key = (provider: NativeCredentialProvider, apiKey = `sk-workspace-${provider}`) =>
    client.createCredential({ workspaceId, body: { label: provider, provider, apiKey } });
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
  /**
   * The workspace's one agent, its Principal Agent (@principal), set up as a new agent's form would: its model, or
   * the key's own default model, or Claude's, and in #general.
   */
  const support = async (name: string, more: { model?: string; credentialId?: string }) => {
    const { id: agentId } = await client.getPrincipalAgent({ workspaceId });
    const provider = more.credentialId
      ? (await client.listCredentials({ workspaceId })).find((c) => c.id === more.credentialId)?.provider
      : undefined;
    const model =
      more.model ?? (provider && provider !== "custom" ? KEY_DEFAULT[provider] : "claude-haiku-5-5");
    const body = { name, model, credentialId: more.credentialId ?? null };
    const agent = await client.updateAgent({ workspaceId, agentId, body });
    await client.setAgentChannels({
      workspaceId,
      agentId,
      body: { channels: [{ channelId: general, replyMode: "mention" }] },
    });
    return agent;
  };
  return { ana, client, workspaceId, general, key, post, support };
}

/** Runs `work` once, when the next edit opens its transaction, and `after` as soon as it commits. */
function beforeWrite(work: () => Promise<unknown>, after?: () => Promise<unknown>) {
  const { db } = server.deps;
  const open = db.transaction;
  db.transaction = async (...args) => {
    db.transaction = open;
    await work();
    const out = await open.apply(db, args);
    await after?.();
    return out as never;
  };
}

const refusal = async (call: Promise<unknown>) => {
  const err = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected an ApiError, got ${err}`);
  return [err.status, err.params?.field];
};

describe("credentials and models", () => {
  test(
    "each provider's key is registered and read back, and its models show up and run on it only",
    async () => {
      const { client, workspaceId, key, post, support } = await team();
      const models = async () => (await client.listModels()).models;
      expect(new Set((await models()).map((m) => m.provider))).toEqual(new Set(["anthropic"]));
      const keys = new Map<CredentialProvider, string>();
      for (const [provider, fallback, model] of [
        ["openai", "gpt-6-luna", "gpt-6.2-sol"],
        ["google", "gemini-3.8-flash", "gemini-4-neon"],
        ["openrouter", "openai/gpt-6-luna", "x-ai/grok-4.7"],
      ] as const) {
        const credential = await key(provider);
        keys.set(provider, credential.id);
        expect(credential).toMatchObject({ provider, revokedAt: null });
        expect((await models()).filter((m) => m.provider === provider).map((m) => m.id)).toContain(model);
        const { id: agentId } = await client.getPrincipalAgent({ workspaceId });
        const update = (body: { model?: string; credentialId?: string | null }) =>
          client.updateAgent({ workspaceId, agentId, body });
        // The key alone, with the Principal Agent still on Claude: refused.
        expect(await refusal(update({ credentialId: credential.id }))).toEqual([400, "model"]);
        expect((await update({ credentialId: credential.id, model: fallback })).model).toBe(fallback);
        expect((await update({ model })).model).toBe(model);
        // Another provider's model: refused on the edit and when only the key changes.
        const claude = "claude-haiku-5-5";
        expect(await refusal(update({ model: claude }))).toEqual([400, "model"]);
        expect(await refusal(update({ credentialId: null }))).toEqual([400, "model"]);
        expect((await update({ credentialId: null, model: claude })).model).toBe(claude);
      }
      // A Google turn runs on the workspace's Google key, against the local Gemini API.
      await support("gem", { model: "gemini-4-neon", credentialId: keys.get("google") });
      sent.length = 0;
      script = [gemini];
      const run = await post("@principal hi");
      expect([run?.status, run?.outputTokens]).toEqual(["done", 100]);
      expect(sent.map((s) => [s.key, s.googleKey, Array.isArray(s.body.contents)])).toEqual([
        [null, "sk-workspace-google", true],
      ]);
      expect((await client.listCredentials({ workspaceId })).map((c) => c.provider)).toEqual([
        "openai",
        "google",
        "openrouter",
      ]);
      expect((await models()).find((m) => m.id === "gpt-6.2-sol")).toMatchObject({
        inputPricePerMillion: 2,
        outputPricePerMillion: 10,
      });
    },
    SERVER_TEST_MS,
  );
});

test(
  "the list tells which keys a workspace has only to who sets its agents up",
  async () => {
    const { db } = server.deps;
    const bakery = await team();
    const cafe = await team();
    for (const [at, provider] of [
      [bakery, "openai"],
      [cafe, "google"],
    ] as const) {
      const { id: primaryCredentialId } = await at.key(provider);
      await at.client.updateSettings({ workspaceId: at.workspaceId, body: { primaryCredentialId } });
    }
    const bia = await memberOf(server, bakery.workspaceId, "Bia", `bia${n}@providers.test`);
    const offered = async (who: Person) => {
      const { models, defaultModel } = await clientOf(who).listModels();
      return [...new Set(models.map((m) => m.provider as string))].sort().concat(defaultModel);
    };
    const plain = ["anthropic", "claude-haiku-5-5"];
    expect(await offered(bia)).toEqual(plain);
    expect(await offered(bakery.ana)).toEqual(["anthropic", "openai", "gpt-6-luna"]);

    // A member here and an admin there: only the second workspace's key counts, for the list and for the default.
    await joinWorkspace(db, {
      workspaceId: cafe.workspaceId,
      userId: bia.user.id,
      name: "Bia",
      role: "admin",
    });
    expect(await offered(bia)).toEqual(["anthropic", "google", "gemini-3.8-flash"]);
    await db
      .update(members)
      .set({ role: "member" })
      .where(and(eq(members.workspaceId, cafe.workspaceId), eq(members.userId, bia.user.id)));
    expect(await offered(bia)).toEqual(plain);
  },
  SERVER_TEST_MS,
);

test(
  "once its last key is revoked, the harness offers only what still answers, and the saved model keeps its name",
  async () => {
    const { client, workspaceId, key, support } = await team();
    const credential = await key("openai");
    const { id: agentId } = await support("sol", { model: "gpt-6.2-sol", credentialId: credential.id });
    const offered = async () => {
      const { options } = await client.getAgentRuntime({ workspaceId, agentId });
      return options.find((o) => o.kind === "model")?.models.map((m) => m.value);
    };
    const gpt = ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"];
    expect(await offered()).toEqual(gpt);
    await client.deleteCredential({ workspaceId, credentialId: credential.id });

    const { config } = server.deps;
    const installed = config.model;
    try {
      // The installation's own key answers now, then no key at all, then the test model of a dev installation.
      expect(await offered()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
      config.model = { provider: "workspace_only" };
      expect(await offered()).toEqual([]);
      config.model = { provider: "fake", delayMs: 0, forced: false };
      expect(await offered()).toEqual(gpt);
    } finally {
      config.model = installed;
    }
    const { model, harness } = await client.getAgent({ workspaceId, agentId });
    expect([model, harness.modelLabel]).toEqual(["gpt-6.2-sol", "GPT-6.2 Sol"]);
  },
  SERVER_TEST_MS,
);

test(
  "the agent names the model of the harness that answers, not the one another harness keeps",
  async () => {
    const { ana, client, workspaceId, key, support } = await team();
    const credential = await key("openai");
    const { id: agentId } = await support("switcher", { model: "gpt-6.2-sol", credentialId: credential.id });
    const { db } = server.deps;
    const environment = newId("run");
    await db.insert(runners).values({
      id: environment,
      workspaceId,
      name: "ana-laptop",
      tokenHash: newId("h"),
      storeKey: "k",
      pairedByUserId: ana.user.id,
      executors: ["claude_code"],
      access: { folders: [], tools: { claude: true, codex: false, commands: false, browser: false } },
      cli: { claude_code: { login: "subscription", plan: null, version: "1" } },
    });
    await db.update(agents).set({ environmentId: environment }).where(eq(agents.id, agentId));
    const bia = await memberOf(server, workspaceId, "Bia", `bia${n}@providers.test`);
    /** The model the runtime resolves, then what a plain member reads in the agent and in the list. */
    const after = async (body: { harness: HarnessKind; model?: string; agreeToPlanTerms?: boolean }) => {
      const { resolvedModel } = await client.setAgentRuntime({ workspaceId, agentId, body });
      const { harness } = await clientOf(bia).getAgent({ workspaceId, agentId });
      const listed = await clientOf(bia).listAgents({ workspaceId });
      return [resolvedModel, harness, listed.find((a) => a.id === agentId)?.harness];
    };
    const reads = (kind: HarnessKind, model: string, modelLabel: string | null) => {
      const harness = { kind, model, modelLabel, environment };
      return [model, harness, harness];
    };
    const byDefault = await after({ harness: "claude_code", agreeToPlanTerms: true });
    const onOpus = await after({ harness: "claude_code", model: "opus" });
    const direct = await after({ harness: "model", model: "gpt-6.2-sol" });
    expect({ byDefault, onOpus, direct }).toEqual({
      byDefault: reads("claude_code", "", null),
      onOpus: reads("claude_code", "opus", "Opus"),
      direct: reads("model", "gpt-6.2-sol", "GPT-6.2 Sol"),
    });
    // The runner's choice stays saved, and no longer says anything about who answers.
    const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(row?.harnessModel).toBe("opus");
  },
  SERVER_TEST_MS,
);

describe("an agent on an OpenAI key", () => {
  test(
    "a turn with a tool: the workspace's key, the exact cost in the ledger and the cap it decides",
    async () => {
      const { client, workspaceId, key, post, support } = await team();
      const credential = await key("openai");
      const agent = await support("Sol", { model: "gpt-6.2-sol", credentialId: credential.id });
      await client.updateAgent({ workspaceId, agentId: agent.id, body: { budgetPerMonthUsd: 5 } });
      script = [calls("react", { emoji: "👍" }), says("Noted.")];
      const run = await post("@principal got the flour?");
      expect([run?.status, run?.errorCode, run?.model]).toEqual(["done", null, "gpt-6.2-sol"]);
      const { db } = server.deps;
      const [reply] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.runId, run?.id ?? ""), eq(messages.authorKind, "agent")));
      expect(reply?.body).toBe("Noted.");
      const reactions = await db
        .select()
        .from(schema.emojiReactions)
        .where(eq(schema.emojiReactions.actorId, agent.id));
      expect(reactions.map((r) => r.reaction)).toEqual(["👍"]);

      expect(sent.map((s) => [s.key, s.body.model])).toEqual([
        ["Bearer sk-workspace-openai", "gpt-6.2-sol"],
        ["Bearer sk-workspace-openai", "gpt-6.2-sol"],
      ]);
      // Every tool goes whole: this API has no search for the deferred ones, and no computer toolset.
      const body = JSON.stringify(sent[0]?.body);
      expect(body).toContain('"name":"react"');
      expect(body).toContain('"name":"use_skill"');
      expect(body).not.toMatch(/"name":"memory"|memory_20250818|defer_loading/);

      // 100 at 2 + 1000 at 0.10 + 100 at 2.50 + 50 at 10, per million: 1050 micros a call.
      const lines = await db.select().from(usageLines).where(eq(usageLines.agentId, agent.id));
      expect(lines.map((l) => [l.model, l.costMicros, l.keySource, l.priceVersion])).toEqual([
        ["gpt-6.2-sol", 1050, "workspace", `gpt-6.2-sol@${PRICE_LIST}`],
        ["gpt-6.2-sol", 1050, "workspace", `gpt-6.2-sol@${PRICE_LIST}`],
      ]);
      expect(run?.costUsd).toBeCloseTo(0.0021, 10);

      // The reservation is the same price's worst case: the whole output at 10 (0.16) and the prompt at 2.50.
      const [held] = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.workspaceId, workspaceId))
        .orderBy(usageReservations.at);
      const worst = (held?.estimateMicros ?? 0) / 1_000_000;
      expect(worst).toBeGreaterThan(0.16);
      const cap = (budgetPerMonthUsd: number) =>
        client.updateAgent({ workspaceId, agentId: agent.id, body: { budgetPerMonthUsd } });
      sent.length = 0;
      // Room for the answer alone, not for the prompt: the run starts and its reservation is refused. At Haiku's
      // price (0.008 for the same output) it would go out.
      await cap(0.0021 + 0.161);
      expect((await post("@principal again?"))?.errorCode).toBe("budget_exhausted");
      // Not even the answer fits: no run starts.
      await cap(0.0021 + 0.159);
      expect(await post("@principal and now?")).toBeUndefined();
      expect(sent).toEqual([]);
      await cap(0.0021 + worst * 1.1);
      expect((await post("@principal now it fits"))?.status).toBe("done");
      expect(sent).toHaveLength(1);
    },
    SERVER_TEST_MS,
  );

  test(
    "a model nobody priced, another provider's model and a blank key: no call, no charge, no other key",
    async () => {
      const { workspaceId, key, post, support } = await team();
      const credential = await key("openai");
      const agent = await support("Sol", { credentialId: credential.id });
      const { db } = server.deps;
      const set = (model: string) => db.update(agents).set({ model }).where(eq(agents.id, agent.id));
      await set("gpt-unpriced");
      expect((await post("@principal hi"))?.error).toBe("unsupported_provider");
      await set("claude-haiku-5-5");
      expect((await post("@principal hi"))?.error).toBe("unsupported_provider");
      await set("gpt-6-luna");
      await db
        .update(credentials)
        .set({ secret: server.deps.sealer.seal("  ") })
        .where(eq(credentials.id, credential.id));
      expect((await post("@principal hi"))?.error).toBe("no_credential");
      expect(sent).toEqual([]);
      expect(await db.select().from(usageLines).where(eq(usageLines.workspaceId, workspaceId))).toEqual([]);
    },
    SERVER_TEST_MS,
  );
});

test(
  "OpenRouter's own bill is what a run costs, also when the answer failed",
  async () => {
    const { key, post, support } = await team();
    const { db } = server.deps;
    await support("grok", { model: "x-ai/grok-4.7", credentialId: (await key("openrouter")).id });
    for (const [finish, status] of [
      ["stop", "done"],
      ["content_filter", "failed"],
    ] as const) {
      script = [routed(finish)];
      const run = await post("@principal hi");
      expect([run?.status, run?.costUsd, run?.outputTokens]).toEqual([status, 0.0013, 100]);
      const lines = await db
        .select()
        .from(usageLines)
        .where(eq(usageLines.runId, `${run?.id}`));
      expect(lines.map((l) => [l.costMicros, l.priceVersion])).toEqual([[1300, "x-ai/grok-4.7@provider"]]);
    }
  },
  SERVER_TEST_MS,
);

test(
  "a response OpenAI failed after billing it settles its reservation once, at what it cost",
  async () => {
    const { workspaceId, key, post, support } = await team();
    const { db } = server.deps;
    await support("sol", { model: "gpt-6.2-sol", credentialId: (await key("openai")).id });
    const error = { code: "server_error", message: "boom" };
    script = [[{ type: "response.failed", response: { ...ended.response, status: "failed", error } }]];
    const run = await post("@principal hi");
    expect([run?.status, run?.costUsd, run?.outputTokens]).toEqual(["failed", 0.00105, 50]);
    expect(sent).toHaveLength(1);
    const lines = await db.select().from(usageLines).where(eq(usageLines.workspaceId, workspaceId));
    expect(lines.map((l) => [l.runId, l.costMicros])).toEqual([[`${run?.id}`, 1050]]);
    const held = await db
      .select()
      .from(usageReservations)
      .where(eq(usageReservations.workspaceId, workspaceId));
    expect(held.map((h) => h.status)).toEqual(["settled"]);
  },
  SERVER_TEST_MS,
);

test(
  "two edits at once don't save a model and a credential that were never checked together",
  async () => {
    const { client, workspaceId, key, support } = await team();
    const credentialId = (await key("google")).id;
    const { id: agentId } = await support("sol", { credentialId: (await key("openai")).id });
    const { deps } = server;
    const { testModelFor } = deps;
    // The other edit lands between the first one's check and its write.
    deps.testModelFor = async (id) => {
      deps.testModelFor = testModelFor;
      await client.updateAgent({ workspaceId, agentId, body: { model: "gemini-4-neon", credentialId } });
      return testModelFor(id);
    };
    const body = { model: "gpt-6.2-sol", instructions: "New.", budgetPerMonthUsd: 9 };
    expect((await refusal(client.updateAgent({ workspaceId, agentId, body })))[0]).toBe(409);
    const [row] = await deps.db.select().from(agents).where(eq(agents.id, agentId));
    expect([row?.model, row?.credentialId]).toEqual(["gemini-4-neon", credentialId]);
    expect([row?.instructions, row?.budgetPerMonthUsd]).toEqual(["", null]);
  },
  SERVER_TEST_MS,
);

test(
  "an edit is saved whole or not at all: the model never goes without its budget and its audience",
  async () => {
    const { ana, client, workspaceId, support } = await team();
    const { db } = server.deps;
    const { id: agentId } = await support("lia", {});
    const saved = async () => {
      const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
      return [
        row?.model,
        row?.budgetPerMonthUsd,
        row?.visibilityMode,
        row?.audienceUserIds,
        row?.instructions,
      ];
    };
    const before = await saved();
    const edit = () =>
      client.updateAgent({
        workspaceId,
        agentId,
        body: {
          model: "claude-opus-5-5",
          budgetPerMonthUsd: 9,
          audience: { mode: "people", userIds: [ana.user.id] },
          instructions: "New.",
        },
      });
    // Archived right before the write: the instructions are refused, and so is the rest.
    const archive = (archivedAt: Date | null) =>
      db.update(agents).set({ archivedAt }).where(eq(agents.id, agentId));
    beforeWrite(() => archive(new Date()));
    expect((await refusal(edit()))[0]).toBe(409);
    expect(await saved()).toEqual(before);
    await archive(null);
    // One transaction has all of it: nothing is written before it opens, nor left for after it commits.
    const seen: unknown[] = [];
    const look = async () => seen.push(await saved());
    beforeWrite(look, look);
    await edit();
    expect(seen).toEqual([before, ["claude-opus-5-5", 9, "people", [ana.user.id], "New."]]);
  },
  SERVER_TEST_MS,
);

test(
  "two edits at once don't save a model and an advisor that don't pair, whichever lands first",
  async () => {
    const { client, workspaceId, support } = await team();
    const { db } = server.deps;
    const model = { model: "claude-opus-5-5" };
    const advisor = { advisor: { model: "claude-opus-5-5", maxUses: 2 } };
    for (const [handle, late, first, saved] of [
      ["lia", advisor, model, ["claude-opus-5-5", null]],
      ["bea", model, advisor, ["claude-haiku-5-5", "claude-opus-5-5"]],
    ] as const) {
      const { id: agentId } = await support(handle, {});
      const edit = (body: typeof model | typeof advisor) =>
        client.updateAgent({ workspaceId, agentId, body });
      // `first` lands right before the late edit's write, after its checks.
      beforeWrite(() => edit(first));
      expect((await refusal(edit(late)))[0]).toBe(409);
      const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect([row?.model, row?.advisorModel]).toEqual([...saved]);
    }
  },
  SERVER_TEST_MS,
);

describe("the product's own calls", () => {
  test(
    "on an OpenAI primary key they run its fast model, never the installation's Anthropic key",
    async () => {
      const { ana, client, workspaceId, general, key, post, support } = await team();
      // From before the workspace moved to OpenAI: it stays on Claude, and these calls don't depend on it.
      const agent = await support("lia", { model: (await client.listModels()).defaultModel });
      expect(agent.model).toBe("claude-haiku-5-5");
      await client.updateSettings({ workspaceId, body: { primaryCredentialId: (await key("openai")).id } });
      // A new agent's form would take the list's default: the workspace's OpenAI model now.
      expect((await client.listModels()).defaultModel).toBe("gpt-6-luna");
      const { db } = server.deps;
      /** The models asked while `work` ran, and the sources it left in the ledger. */
      const during = async (work: () => Promise<unknown>) => {
        sent.length = 0;
        await db.delete(usageLines).where(eq(usageLines.workspaceId, workspaceId));
        await work();
        expect(sent.every((s) => s.key === "Bearer sk-workspace-openai")).toBe(true);
        const lines = await db.select().from(usageLines).where(eq(usageLines.workspaceId, workspaceId));
        expect(lines.map((l) => l.model)).toEqual(sent.map((s) => s.body.model));
        expect(lines.every((l) => l.costMicros > 0 && l.keySource === "workspace")).toBe(true);
        return sent.map((s, i) => [s.body.model, lines[i]?.source]);
      };

      // Triage: the agent answers without a mention, and this message is not for it.
      await db
        .update(schema.channelMemberships)
        .set({ replyMode: "auto" })
        .where(eq(schema.channelMemberships.memberId, agent.id));
      expect(
        await during(async () => {
          script = [says("SKIP")];
          expect(await post("good morning")).toBeUndefined();
        }),
      ).toEqual([["gpt-6-luna", "triage"]]);

      expect(
        await during(async () => {
          script = [filtered, says("- Ana said good morning [1]")];
          const ask = () => client.recapChannel({ workspaceId, channelId: general, body: {} });
          expect((await refusal(ask()))[0]).toBe(502);
          const recap = await ask();
          expect(recap.points).toEqual([{ text: "Ana said good morning", sources: [1] }]);
        }),
      ).toEqual(Array(2).fill(["gpt-6-luna", "recap"]));

      await client.createWikiPage({
        workspaceId,
        body: { title: "Hours", body: "We open at 8. See [[Shop]]." },
      });
      await client.createWikiPage({
        workspaceId,
        body: { title: "Shop", body: "We open at 9. See [[Hours]]." },
      });
      expect(
        await during(() => ana.browser.json(`/api/v1/workspaces/${workspaceId}/wiki/checks`, "POST")),
      ).toEqual([["gpt-6-luna", "wiki"]]);

      expect(
        await during(async () => {
          script = [says("At 8 [1].")];
          const answer = await client.askSearch({ workspaceId, body: { q: "open Hours" } });
          expect(answer.blocks).toEqual([{ text: "At 8 [1].", sources: [] }]);
        }),
      ).toEqual([["gpt-6-luna", "search"]]);

      // A new agent's draft, on a model its key can run.
      expect(
        await during(async () => {
          const draft = { name: "Eva", handle: "eva", instructions: "Help.", model: "claude-opus-5-5" };
          script = [says(JSON.stringify(draft))];
          expect((await client.createAgentDraft({ workspaceId, body: { description: "helps" } })).model).toBe(
            "gpt-6-luna",
          );
        }),
      ).toEqual([["gpt-6-luna", "other"]]);

      // An agent's.
      expect(
        await during(async () => {
          script = [filtered, says('{"instructions":"Help.","model":"gpt-6.2-sol"}')];
          const build = () =>
            client.createAgentBuilder({ workspaceId, agentId: agent.id, body: { description: "helps" } });
          expect((await refusal(build()))[0]).toBe(502);
          expect((await build()).draft.model).toBe("gpt-6.2-sol");
        }),
      ).toEqual(Array(2).fill(["gpt-6-luna", "other"]));

      const { runtime } = server;
      const [row] = await db.select().from(agents).where(eq(agents.id, agent.id));
      if (!row) throw new Error("no agent");
      for (const text of ["Opens at 8 on weekdays.", "Closes at 18 on weekdays."])
        await createMemory(
          db,
          new Date(),
          {
            workspaceId,
            agentId: agent.id,
            scope: "agent",
            path: null,
            text,
            untrustedSource: false,
            origin: { by: null, name: null, channel: null, at: new Date().toISOString() },
          },
          { author: { type: "system" } },
        );
      expect(
        await during(async () => {
          script = [says('{"items":[]}')];
          await client.createAgentMemoryConsolidation({ workspaceId, agentId: agent.id });
          await runtime.settle();
        }),
      ).toEqual([["gpt-6-luna", "memory"]]);

      await db
        .update(schema.workspaces)
        .set({ approvalReviewer: true })
        .where(eq(schema.workspaces.id, workspaceId));
      expect(
        await during(async () => {
          script = [says("ALLOW")];
          await runtime.reviewCall({
            agent: row,
            channelId: general,
            threadId: null,
            requesterId: ana.user.id,
            requestAt: new Date(),
            req: {
              tool: "email_send",
              effect: "K2",
              reason: "untrusted_to_external",
              preview: { title: "Send an e-mail" },
            },
          });
        }),
      ).toEqual([["gpt-6-luna", "review"]]);
    },
    SERVER_TEST_MS,
  );

  test(
    "an agent with a key of its own chats on it, and these calls go on the workspace's primary one",
    async () => {
      const { client, workspaceId, key, post, support } = await team();
      const { db } = server.deps;
      const agent = await support("sol", { model: "gpt-6.2-sol", credentialId: (await key("openai")).id });
      const own = ["Bearer sk-workspace-openai", "gpt-6-luna"];
      const primary = ["Bearer sk-workspace-openrouter", "openai/gpt-6-luna"];
      const during = async (work: () => Promise<unknown>) => {
        sent.length = 0;
        await work();
        return sent.map((s) => [s.key, s.body.model]);
      };
      const replyMode = (mode: "auto" | "mention") =>
        db
          .update(schema.channelMemberships)
          .set({ replyMode: mode })
          .where(eq(schema.channelMemberships.memberId, agent.id));
      const triage = async (answer: unknown[]) => {
        await replyMode("auto");
        script = [answer];
        expect(await post("good morning")).toBeUndefined();
        await replyMode("mention");
      };
      const build = async (answer: (text: string) => unknown[]) => {
        script = [answer('{"instructions":"Help.","model":"gpt-6-luna"}')];
        const body = { description: "helps" };
        const { draft } = await client.createAgentBuilder({ workspaceId, agentId: agent.id, body });
        // The drafted model is one the agent's own key runs: saving it works.
        expect(draft.model).toBe("gpt-6-luna");
        await client.updateAgent({ workspaceId, agentId: agent.id, body: { model: draft.model } });
      };
      const viaRouter = (content: string) => [
        { id: "g", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] },
        routed("stop")[1],
      ];
      // No primary key yet: the agent's, never the installation's.
      expect(await during(() => triage(says("SKIP")))).toEqual([own]);
      expect(await during(() => build(says))).toEqual([own]);
      const primaryCredentialId = (await key("openrouter")).id;
      await client.updateSettings({ workspaceId, body: { primaryCredentialId } });
      expect(await during(() => triage(viaRouter("SKIP")))).toEqual([primary]);
      expect(await during(() => build(viaRouter))).toEqual([primary]);
      expect(JSON.stringify(sent[0]?.body.messages)).toContain("- gpt-6-luna:");
      expect(
        await during(async () => {
          script = [says("Hi.")];
          expect((await post("@principal hi"))?.status).toBe("done");
        }),
      ).toEqual([own]);
    },
    SERVER_TEST_MS,
  );
});

describe("native API providers (xAI, DeepSeek, Mistral, Kimi, Inception, Muse)", () => {
  const simpleUsage = { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 };
  const responsesEnded = {
    type: "response.completed",
    response: { id: "resp_n", status: "completed", usage: simpleUsage },
  };
  const responsesReply = (text: string) => [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_n", role: "assistant", content: [] },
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
      item: { type: "message", id: "msg_n", role: "assistant", content: [{ type: "output_text", text }] },
    },
    responsesEnded,
  ];
  const responsesTool = (name: string, args: object) => {
    const item = {
      type: "function_call",
      id: "fc_n",
      call_id: "call_0",
      name,
      arguments: JSON.stringify(args),
    };
    return [
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.output_item.done", output_index: 0, item },
      responsesEnded,
    ];
  };
  const completionsReply = (text: string) => [
    { id: "chat_n", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] },
    { id: "chat_n", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
  ];
  const completionsTool = (name: string, args: object) => [
    {
      id: "chat_n",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "abc123def",
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    { id: "chat_n", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
  ];

  test(
    "registers credentials, runs real turns with tools and records exact ledger cost for all 6 providers",
    async () => {
      frozenNow = new Date("2026-12-16T13:00:00Z");
      const { client, workspaceId, key, post, support } = await team();
      const { db } = server.deps;
      const cases = [
        {
          provider: "xai",
          model: "grok-4.7",
          path: "/responses",
          protocol: "responses",
          costMicros: 2600,
          priceVersion: `grok-4.7@${PRICE_LIST}`,
        },
        {
          provider: "deepseek",
          model: "deepseek-flash",
          path: "/chat/completions",
          protocol: "completions",
          costMicros: 210,
          priceVersion: `deepseek-flash@${PRICE_LIST}`,
        },
        {
          provider: "mistral",
          model: "mistral-small-latest",
          path: "/v1/chat/completions",
          protocol: "completions",
          costMicros: 210,
          priceVersion: `mistral-small-latest@${PRICE_LIST}`,
        },
        {
          provider: "kimi",
          model: "kimi-k2.6",
          path: "/chat/completions",
          protocol: "completions",
          costMicros: 1350,
          priceVersion: `kimi-k2.6@${PRICE_LIST}`,
        },
        {
          provider: "inception",
          model: "mercury-2",
          path: "/chat/completions",
          protocol: "completions",
          costMicros: 325,
          priceVersion: "mercury-2@2026-01-01",
        },
        {
          provider: "muse",
          model: "muse-ember-1.0",
          path: "/responses",
          protocol: "responses",
          costMicros: 150,
          priceVersion: "muse-ember-1.0@2026-01-01",
        },
      ] as const;

      for (const c of cases) {
        const credential = await key(c.provider);
        expect(credential).toMatchObject({ provider: c.provider, revokedAt: null });
        const offered = (await client.listModels()).models;
        expect(offered.filter((m) => m.provider === c.provider).map((m) => m.id)).toContain(c.model);

        const agent = await support(`agent-${c.provider}`, {
          model: c.model,
          credentialId: credential.id,
        });
        sent.length = 0;
        script =
          c.protocol === "responses"
            ? [responsesTool("react", { emoji: "👍" }), responsesReply(`ok ${c.provider}`)]
            : [completionsTool("react", { emoji: "👍" }), completionsReply(`ok ${c.provider}`)];

        const run = await post(`@principal hello ${c.provider}`);
        expect([run?.status, run?.errorCode, run?.model]).toEqual(["done", null, c.model]);

        const [reply] = await db
          .select()
          .from(messages)
          .where(and(eq(messages.runId, run?.id ?? ""), eq(messages.authorKind, "agent")));
        expect(reply?.body).toBe(`ok ${c.provider}`);

        expect(sent.map((s) => [s.path, s.key, s.body.model])).toEqual([
          [c.path, `Bearer sk-workspace-${c.provider}`, c.model],
          [c.path, `Bearer sk-workspace-${c.provider}`, c.model],
        ]);
        if (c.protocol === "responses") {
          expect(sent[0]?.body.service_tier).toBeUndefined();
        }

        const lines = await db
          .select()
          .from(usageLines)
          .where(eq(usageLines.runId, run?.id ?? ""));
        expect(lines.map((l) => [l.model, l.costMicros, l.keySource, l.priceVersion])).toEqual([
          [c.model, c.costMicros, "workspace", c.priceVersion],
          [c.model, c.costMicros, "workspace", c.priceVersion],
        ]);
        expect(agent.model).toBe(c.model);
      }

      // A workspace with Mistral as its primary credential runs product utility calls on mistral-small-latest.
      const mistralCred = (await client.listCredentials({ workspaceId })).find(
        (c) => c.provider === "mistral",
      );
      if (!mistralCred) throw new Error("missing mistral credential");
      await client.updateSettings({ workspaceId, body: { primaryCredentialId: mistralCred.id } });
      expect((await client.listModels()).defaultModel).toBe("mistral-small-latest");
      sent.length = 0;
      script = [completionsReply("Answer [1].")];
      const answer = await client.askSearch({ workspaceId, body: { q: "hello" } });
      expect(answer.blocks).toEqual([{ text: "Answer [1].", sources: [] }]);
      expect(sent.map((s) => [s.path, s.key, s.body.model])).toEqual([
        ["/v1/chat/completions", "Bearer sk-workspace-mistral", "mistral-small-latest"],
      ]);
    },
    SERVER_TEST_MS,
  );
});
