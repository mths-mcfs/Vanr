// Non-Anthropic API providers through `pi-ai`, each on the workspace's own key. Anthropic has its own provider
// (anthropic.ts): prompt caching, the advisor, the API's memory and computer tools and the native citations are only
// there. Here a tool goes with its whole definition and a search result goes as text.

import type {
  Api,
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  Usage as PiUsage,
  ProviderStreams,
  TextContent,
} from "@earendil-works/pi-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { META_MODELS } from "@earendil-works/pi-ai/providers/meta.models";
import { MISTRAL_MODELS } from "@earendil-works/pi-ai/providers/mistral.models";
import { MOONSHOTAI_MODELS } from "@earendil-works/pi-ai/providers/moonshotai.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models";
import { XAI_MODELS } from "@earendil-works/pi-ai/providers/xai.models";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { CredentialProvider, CustomModelSpec } from "@vanr/contract";
import { z } from "zod";
import { DEFAULT_CONTEXT_WINDOW, findModel } from "./catalog";
import { customPriceBook, PRICES } from "./prices";
import { estimateTokens } from "./tool-tokens";
import {
  type ModelContent,
  ModelError,
  type ModelErrorCode,
  type ModelEvent,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type SearchResultBlock,
  type StopReason,
  type ToolSpec,
  type Usage,
} from "./types";

export type PiProviderKind = Exclude<CredentialProvider, "anthropic" | "custom">;
export type PiReasoningLevel = "off" | "minimal" | "low" | "medium" | "high";

/** Local non-secret sentinel passed to pi-ai when a custom provider has no API key (e.g. Ollama). */
export const CUSTOM_NO_KEY_SENTINEL = "vanr-custom-no-key";

export interface CustomProviderOptions {
  baseUrl: string;
  apiKey?: string;
  models: readonly CustomModelSpec[];
  fetch?: typeof fetch;
  reasoning?: PiReasoningLevel;
  pinnedTools?: readonly string[];
}

const INCEPTION_BASE_URL = "https://api.inceptionlabs.ai/v1";

function inceptionModel(
  id: string,
  name: string,
  contextWindow: number,
  cost: { input: number; output: number; cacheRead: number },
): Model<"openai-completions"> {
  return {
    id,
    name,
    api: "openai-completions",
    provider: "inception",
    baseUrl: INCEPTION_BASE_URL,
    reasoning: false,
    input: ["text"],
    cost: { ...cost, cacheWrite: cost.input * 1.25 },
    contextWindow,
    maxTokens: 32_768,
    compat: { supportsStore: false, maxTokensField: "max_tokens", supportsStrictMode: false },
  };
}

const INCEPTION_MODELS: Readonly<Record<string, Model<"openai-completions">>> = {
  "mercury-2": inceptionModel("mercury-2", "Mercury 2", 128_000, {
    input: 0.25,
    output: 0.75,
    cacheRead: 0.025,
  }),
  "mercury-2.5": inceptionModel("mercury-2.5", "Mercury 2.5", 260_000, {
    input: 0.2,
    output: 0.75,
    cacheRead: 0.02,
  }),
  "mercury-3": inceptionModel("mercury-3", "Mercury 3", 1_000_000, {
    input: 0.1,
    output: 0.35,
    cacheRead: 0.01,
  }),
};

const APIS: Record<PiProviderKind, { api: ProviderStreams; models: Readonly<Record<string, Model<Api>>> }> = {
  openai: { api: openAIResponsesApi(), models: OPENAI_MODELS },
  google: { api: googleGenerativeAIApi(), models: GOOGLE_MODELS },
  openrouter: { api: openAICompletionsApi(), models: OPENROUTER_MODELS },
  xai: { api: openAIResponsesApi(), models: XAI_MODELS },
  deepseek: { api: openAICompletionsApi(), models: DEEPSEEK_MODELS },
  mistral: { api: mistralConversationsApi(), models: MISTRAL_MODELS },
  kimi: { api: openAICompletionsApi(), models: MOONSHOTAI_MODELS },
  inception: { api: openAICompletionsApi(), models: INCEPTION_MODELS },
  muse: { api: openAIResponsesApi(), models: META_MODELS },
};

const RETRIES = 2;
/** The Responses API refuses a smaller `max_output_tokens`. */
const OPENAI_MIN_OUTPUT = 16;
/** Short calls (triage, reviewer, compact checks) leave little of `maxTokens` for thinking. */
const SHORT_CALL_MAX_TOKENS = 1024;
/** Approximate tokens per image block (avoids counting raw base64 characters as text tokens). */
export const IMAGE_TOKENS = 1600;

function reasoningFor(
  model: Pick<Model<Api>, "reasoning">,
  defaultLevel: Exclude<PiReasoningLevel, "off">,
  requested?: PiReasoningLevel,
): Exclude<PiReasoningLevel, "off"> | undefined {
  if (!model.reasoning || requested === "off") return undefined;
  return requested ?? defaultLevel;
}

const openAiTool = (spec: ToolSpec) => ({
  type: "function",
  function: { name: spec.name, description: spec.description, parameters: spec.inputSchema },
});

function extractPrompt(req: ModelRequest): { text: string; imageCount: number } {
  const parts: string[] = [req.system];
  let imageCount = 0;
  for (const m of req.messages) {
    for (const c of m.content) {
      if (c.type === "text") parts.push(c.text);
      else if (c.type === "image") imageCount += 1;
      else if (c.type === "tool_result") {
        parts.push(c.content);
        imageCount += c.images?.length ?? 0;
        for (const r of c.searchResults ?? []) parts.push(r.title, r.source, ...r.texts);
      } else if (c.type === "search_result") {
        parts.push(c.title, c.source, ...c.texts);
      } else if (c.type === "tool_use") {
        parts.push(c.name, JSON.stringify(c.input));
      }
    }
  }
  return { text: parts.join("\n"), imageCount };
}

export async function fitToolsToBudget(
  tools: readonly ToolSpec[],
  req: ModelRequest,
  contextWindow: number,
  maxOutputTokens: number,
  pinnedTools: readonly string[] = [],
): Promise<ToolSpec[]> {
  if (!tools.length) return [];
  const safety = Math.max(16, Math.ceil(contextWindow * 0.02));
  const inputBudget = Math.max(0, contextWindow - maxOutputTokens - safety);
  const { text: promptText, imageCount } = extractPrompt(req);
  const imageTokens = imageCount * IMAGE_TOKENS;
  const toolsJson = JSON.stringify(tools.map(openAiTool));
  // Avoid loading the ~100 MB tokenizer when raw text + images + tools already sit below the token ceiling.
  if (promptText.length + imageTokens + toolsJson.length <= inputBudget) return [...tools];
  const toolBudget = Math.max(0, inputBudget - (await estimateTokens(promptText)) - imageTokens);
  if (toolBudget <= 0) return [];
  if ((await estimateTokens(toolsJson)) <= toolBudget) return [...tools];
  const rank = new Map<string, number>();
  for (const name of pinnedTools) {
    if (!rank.has(name)) rank.set(name, rank.size);
  }
  const ordered = [...tools].sort(
    (a, b) => (rank.get(a.name) ?? Number.POSITIVE_INFINITY) - (rank.get(b.name) ?? Number.POSITIVE_INFINITY),
  );
  const kept: ToolSpec[] = [];
  let used = 2;
  for (const spec of ordered) {
    const cost = (await estimateTokens(JSON.stringify(openAiTool(spec)))) + 1;
    if (used + cost <= toolBudget) {
      kept.push(spec);
      used += cost;
    }
  }
  while (kept.length && (await estimateTokens(JSON.stringify(kept.map(openAiTool)))) > toolBudget) {
    kept.pop();
  }
  return kept;
}

/** The assistant's message as it goes back in the next turns, and its tool ids by the ones the runtime got. */
class PiTurn {
  constructor(
    readonly message: AssistantMessage,
    readonly callIds: Readonly<Record<string, string>>,
  ) {}
}

const NO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const text = (value: string): TextContent => ({ type: "text", text: value });

function messagesOf(messages: readonly ModelMessage[]): Message[] {
  const out: Message[] = [];
  const callIds = new Map<string, { id: string; name: string }>();
  let results = 0;
  const searchText = (r: SearchResultBlock) =>
    text(`[${++results}] ${r.title} (${r.source})\n${r.texts.join("\n")}`);
  const timestamp = Date.now();
  for (const m of messages) {
    if (m.role === "assistant") {
      const turn = m.raw instanceof PiTurn ? m.raw : null;
      for (const c of m.content)
        if (c.type === "tool_use") callIds.set(c.id, { id: turn?.callIds[c.id] ?? c.id, name: c.name });
      out.push(
        turn?.message ?? {
          role: "assistant",
          content: m.content.flatMap((c): AssistantMessage["content"] => {
            if (c.type === "text") return [text(c.text)];
            if (c.type !== "tool_use") return [];
            return [{ type: "toolCall", id: c.id, name: c.name, arguments: Object(c.input) }];
          }),
          // Not written by this model: nothing of it is replayed as the model's own.
          api: "",
          provider: "",
          model: "",
          usage: NO_USAGE,
          stopReason: "stop",
          timestamp,
        },
      );
      continue;
    }
    const said: (TextContent | ImageContent)[] = [];
    for (const c of m.content) {
      if (c.type === "tool_result") {
        const call = callIds.get(c.toolUseId);
        out.push({
          role: "toolResult",
          toolCallId: call?.id ?? c.toolUseId,
          toolName: call?.name ?? "",
          content: [
            text(c.content),
            ...(c.searchResults ?? []).map(searchText),
            ...(c.images ?? []).map(
              (i): ImageContent => ({ type: "image", mimeType: i.mediaType, data: i.data }),
            ),
          ],
          isError: c.isError,
          timestamp,
        });
      } else if (c.type === "search_result") said.push(searchText(c));
      else if (c.type === "image") said.push({ type: "image", mimeType: c.mediaType, data: c.data });
      else if (c.type === "text") said.push(text(c.text));
    }
    if (said.length) out.push({ role: "user", content: said, timestamp });
  }
  return out;
}

/** A token count: a non-negative integer. A negative one would turn a call into credit. */
const tokenCount = z.number().int().nonnegative();
const Counts = z
  .object({ input: tokenCount, output: tokenCount, cacheRead: tokenCount, cacheWrite: tokenCount })
  // A finished answer always read a prompt: without its count, the call would be recorded as free.
  .refine((u) => u.input + u.cacheRead + u.cacheWrite > 0, "no prompt tokens");

/** Undefined when the response has no valid count: nothing to charge by. */
function usageOf(raw: PiUsage, opts: { allowReportedCost?: boolean } = {}): Usage | undefined {
  const u = Counts.safeParse(raw);
  if (!u.success) return undefined;
  const billed =
    opts.allowReportedCost !== false && raw.cost.totalFromProvider
      ? z.number().nonnegative().safeParse(raw.cost.total)
      : null;
  return {
    inputTokens: u.data.input,
    cachedTokens: u.data.cacheRead,
    cacheWriteTokens: u.data.cacheWrite,
    outputTokens: u.data.output,
    ...(billed?.success ? { reportedCostUsd: billed.data } : {}),
  };
}

function turnOf(
  message: AssistantMessage,
  opts: { allowReportedCost?: boolean } = {},
): Extract<ModelEvent, { type: "turn" }> {
  const usage = usageOf(message.usage, opts);
  if (!usage) throw new ModelError("invalid_response", "Invalid usage in the response");
  const callIds: Record<string, string> = {};
  const content: ModelContent[] = [];
  for (const block of message.content) {
    if (block.type === "text") content.push({ type: "text", text: block.text });
    else if (block.type === "toolCall") {
      if (message.stopReason === "length")
        throw new ModelError("invalid_tool_input", "Tool input was cut at max_tokens", usage);
      if (block.argumentsError) throw new ModelError("invalid_tool_input", block.argumentsError, usage);
      // pi-ai joins OpenAI's two ids as `call|item`; without the first, the result could not name its call.
      if (!block.id.split("|")[0]?.trim())
        throw new ModelError("invalid_response", `A call to ${block.name} came without an id`, usage);
      // Some models number their calls from zero in every turn; the runtime needs ids that never repeat.
      const id = `call_${crypto.randomUUID()}`;
      callIds[id] = block.id;
      content.push({ type: "tool_use", id, name: block.name, input: block.arguments });
    }
  }
  const stops: Partial<Record<AssistantMessage["stopReason"], StopReason>> = {
    stop: "end_turn",
    toolUse: "tool_use",
    length: "max_tokens",
  };
  const stop = stops[message.stopReason] ?? "other";
  return { type: "turn", content, raw: new PiTurn(message, callIds), stop, usage };
}

/** `status`: of the last response; none when the last request got no answer. */
function errorCode(status: number | null): ModelErrorCode {
  if (status === null) return "network";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "network";
  return status >= 400 ? "bad_request" : "invalid_response";
}

/** `baseUrl` only in tests: a local server in place of the provider's API. */
export function piProvider(
  kind: PiProviderKind,
  apiKey: string,
  opts: { baseUrl?: string; reasoning?: PiReasoningLevel; pinnedTools?: readonly string[] } = {},
): ModelProvider {
  const key = apiKey.trim();
  // Without a key of its own, pi-ai and the SDKs under it would look for one in the server's environment.
  if (!key) throw new ModelError("auth", `The ${kind} credential has no key`);
  const { api, models } = APIS[kind];
  return {
    kind,
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const listed = models[req.model];
      const price = PRICES.at(req.model, new Date());
      if (findModel(req.model)?.provider !== kind || !listed || !price)
        throw new ModelError("bad_request", `The model ${req.model} does not run on a ${kind} credential`);
      const model: Model<Api> = {
        ...listed,
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        // OpenRouter picks among hosts with prices of their own: only the ones within the price the ledger charges.
        ...(kind === "openrouter"
          ? {
              compat: {
                ...listed.compat,
                openRouterRouting: { max_price: { prompt: price.input, completion: price.output } },
              },
            }
          : {}),
      };
      // A builtin is a tool of Anthropic's API.
      const common = await fitToolsToBudget(
        req.tools.filter((t) => !t.builtin),
        req,
        model.contextWindow,
        Math.min(req.maxTokens, model.maxTokens),
        opts.pinnedTools,
      );
      const reasoning = reasoningFor(model, "low", opts.reasoning);
      let status: number | null = null;
      // The SDKs add what they find in the server's environment (OPENAI_ORG_ID, OPENAI_CUSTOM_HEADERS): the request
      // goes out with the workspace's key and nothing else.
      const send = async (url: string | URL | Request, init?: RequestInit) => {
        status = null;
        const headers = new Headers({ accept: "*/*", "content-type": "application/json" });
        if (kind === "google") headers.set("x-goog-api-key", key);
        else headers.set("authorization", `Bearer ${key}`);
        const res = await fetch(url, { ...init, headers });
        status = res.status;
        return res;
      };
      const events = api.streamSimple(
        model,
        normalizeContext({
          systemPrompt: req.system,
          messages: messagesOf(req.messages),
          tools: common.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
          })),
        }),
        {
          apiKey: key,
          fetch: send as typeof fetch,
          signal: req.signal,
          maxTokens: req.maxTokens,
          maxRetries: req.retries ?? RETRIES,
          ...(reasoning !== undefined ? { reasoning } : {}),
          cacheRetention: req.cacheTtl === "1h" ? "long" : "short",
          ...(kind === "openai"
            ? {
                // The standard tier whatever the project's default is, since it is the one the ledger charges; and the
                // output cap always, which pi-ai leaves out for a key that doesn't start with `sk-`.
                onPayload: (payload: unknown) => ({
                  max_output_tokens: Math.max(req.maxTokens, OPENAI_MIN_OUTPUT),
                  ...(payload as object),
                  service_tier: "default",
                }),
              }
            : {}),
        },
      );
      for await (const event of events) {
        if (event.type === "text_delta") yield { type: "text", text: event.delta };
        else if (event.type === "thinking_start") yield { type: "thinking" };
        else if (event.type === "done") yield turnOf(event.message);
        else if (event.type === "error") {
          const { errorMessage, usage } = event.error;
          throw new ModelError(errorCode(status), errorMessage ?? `The ${kind} call failed`, usageOf(usage));
        }
      }
    },
  };
}

/** Custom OpenAI-compatible provider (Ollama, LM Studio, vLLM, gateways). Allows an empty API key. */
export function customProvider(opts: CustomProviderOptions): ModelProvider {
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) throw new ModelError("bad_request", "The custom credential has no base URL");
  if (opts.models.length === 0) throw new ModelError("bad_request", "The custom credential has no models");
  const key = (opts.apiKey ?? "").trim();
  const transport = opts.fetch ?? fetch;
  const api = openAICompletionsApi();
  const priceBook = customPriceBook(opts.models);
  const utilityModelId = opts.models.find((m) => m.utility)?.id ?? opts.models[0]?.id ?? "";
  const windows = new Map<string, number>();
  const piModels = new Map<string, Model<"openai-completions">>();
  for (const spec of opts.models) {
    const inputPrice = spec.inputPricePerMillion ?? 0;
    const outputPrice = spec.outputPricePerMillion ?? 0;
    const contextWindow = spec.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    windows.set(spec.id, contextWindow);
    piModels.set(spec.id, {
      id: spec.id,
      name: spec.label?.trim() || spec.id,
      api: "openai-completions",
      provider: "custom",
      baseUrl,
      reasoning: Boolean(spec.reasoning),
      input: spec.vision ? ["text", "image"] : ["text"],
      cost: { input: inputPrice, output: outputPrice, cacheRead: inputPrice, cacheWrite: inputPrice },
      contextWindow,
      maxTokens: Math.min(16_384, Math.max(512, Math.floor(contextWindow * 0.5))),
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
        supportsStrictMode: false,
      },
    });
  }
  return {
    kind: "custom",
    priceBook,
    utilityModel: () => utilityModelId,
    contextWindowOf: (modelId) => windows.get(modelId) ?? DEFAULT_CONTEXT_WINDOW,
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const model = piModels.get(req.model);
      if (!model)
        throw new ModelError("bad_request", `The model ${req.model} does not run on a custom credential`);
      const maxTokens = Math.min(req.maxTokens, model.maxTokens);
      const common = await fitToolsToBudget(
        req.tools.filter((t) => !t.builtin),
        req,
        model.contextWindow,
        maxTokens,
        opts.pinnedTools,
      );
      const reasoning = reasoningFor(
        model,
        maxTokens <= SHORT_CALL_MAX_TOKENS ? "low" : "medium",
        opts.reasoning,
      );
      let status: number | null = null;
      let blockedMessage: string | null = null;
      const send = async (url: string | URL | Request, init?: RequestInit) => {
        status = null;
        const headers = new Headers({ accept: "*/*", "content-type": "application/json" });
        if (key) headers.set("authorization", `Bearer ${key}`);
        try {
          const res = await transport(url, { ...init, headers });
          status = res.status;
          return res;
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            "status" in err &&
            (err as { status: unknown }).status === 400
          ) {
            status = 400;
            blockedMessage = err instanceof Error ? err.message : String(err);
            return Response.json(
              { error: { message: blockedMessage } },
              { status: 400, headers: { "x-should-retry": "false" } },
            );
          }
          throw err;
        }
      };
      // Keep `api.stream` here so pi-ai's `clampMaxTokensToContext` (4k safety margin) cannot crush small custom windows.
      const events = api.stream(
        model,
        normalizeContext({
          systemPrompt: req.system,
          messages: messagesOf(req.messages),
          tools: common.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
          })),
        }),
        {
          // pi-ai rejects an empty apiKey before calling fetch; the sentinel is stripped by `send` above.
          apiKey: key || CUSTOM_NO_KEY_SENTINEL,
          fetch: send as typeof fetch,
          signal: req.signal,
          maxTokens,
          maxRetries: req.retries ?? RETRIES,
          ...(reasoning !== undefined ? { reasoningEffort: reasoning } : {}),
          cacheRetention: req.cacheTtl === "1h" ? "long" : "short",
        },
      );
      for await (const event of events) {
        if (event.type === "text_delta") yield { type: "text", text: event.delta };
        else if (event.type === "thinking_start") yield { type: "thinking" };
        else if (event.type === "done") yield turnOf(event.message, { allowReportedCost: false });
        else if (event.type === "error") {
          const { errorMessage, usage } = event.error;
          throw new ModelError(
            errorCode(status),
            blockedMessage ?? errorMessage ?? "The custom call failed",
            usageOf(usage, { allowReportedCost: false }),
          );
        }
      }
    },
  };
}
