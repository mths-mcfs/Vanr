import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { COMPUTER_OFF, COMPUTER_TOOLSET } from "./computer";
import { TOOL_SEARCH_TOOL } from "./tool-tokens";
import {
  type AdvisorSpec,
  type Citation,
  type ModelContent,
  ModelError,
  type ModelEvent,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type SearchResultBlock,
  type StopReason,
  type Usage,
  type UsageIteration,
} from "./types";

const JSON_RETRIES = 2;
export const ADVISOR_BETA = "advisor-tool-2026-03-01";

function searchResultParam(r: SearchResultBlock): Anthropic.SearchResultBlockParam {
  return {
    type: "search_result",
    source: r.source,
    title: r.title,
    content: r.texts.map((text) => ({ type: "text", text })),
    citations: { enabled: true },
  };
}

function toParam(m: ModelMessage): Anthropic.MessageParam {
  // The assistant's raw content goes back unchanged (thinking blocks must return untouched).
  if (m.role === "assistant" && Array.isArray(m.raw)) {
    return { role: "assistant", content: m.raw as Anthropic.ContentBlockParam[] };
  }
  const content: Anthropic.ContentBlockParam[] = m.content.map((c) => {
    switch (c.type) {
      case "text":
        return { type: "text", text: c.text };
      case "tool_use":
        return {
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: c.input,
          ...(c.toolset ? { toolset_name: c.toolset } : {}),
        };
      case "tool_result":
        return {
          type: "tool_result",
          tool_use_id: c.toolUseId,
          content: c.searchResults?.length
            ? [{ type: "text", text: c.content }, ...c.searchResults.map(searchResultParam)]
            : c.images?.length
              ? [
                  ...(c.content ? [{ type: "text" as const, text: c.content }] : []),
                  ...c.images.map(
                    (i): Anthropic.ImageBlockParam => ({
                      type: "image",
                      source: { type: "base64", media_type: i.mediaType, data: i.data },
                    }),
                  ),
                ]
              : c.content,
          is_error: c.isError,
          ...(c.toolset ? { toolset_name: c.toolset } : {}),
        };
      case "search_result":
        return searchResultParam(c);
      case "image":
        return { type: "image", source: { type: "base64", media_type: c.mediaType, data: c.data } };
      default: {
        const _exhaustive: never = c;
        return _exhaustive;
      }
    }
  });
  return { role: m.role, content };
}

function stopOf(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end_turn";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    case "pause_turn":
      return "pause";
    default:
      return "other";
  }
}

// Provider responses are untrusted external data: validate once into runtime types and fail with
// `ModelError` on schema mismatches instead of guessing values.

/** A token count: a non-negative integer. A negative one would turn a call into credit. */
const tokenCount = z.number().int().nonnegative();
const optionalCount = tokenCount.nullish();

const ApiCitation = z.object({
  search_result_index: tokenCount,
  source: z.string(),
  title: z.string().nullish(),
  cited_text: z.string(),
});
const ApiText = z.object({
  text: z.string(),
  citations: z.array(z.looseObject({ type: z.string() })).nullish(),
});
/** Tool blocks require a non-empty `id` so tool results can be matched back to the call. */
const ApiToolUse = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.unknown().optional(),
  toolset_name: z.string().min(1).nullish(),
});

const ApiUsage = z.object({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_read_input_tokens: optionalCount,
  cache_creation_input_tokens: optionalCount,
  cache_creation: z
    .object({ ephemeral_5m_input_tokens: optionalCount, ephemeral_1h_input_tokens: optionalCount })
    .nullish(),
  /** Any text: a new value must not break every agent (usage.ts charges it as the dearest known mode). */
  speed: z.string().nullish(),
  inference_geo: z.string().nullish(),
  service_tier: z.string().nullish(),
  iterations: z.unknown().optional(),
});

const isNumber = z.custom<number>((v) => typeof v === "number");
/** Shape filter for iteration entries; malformed items without a type and numeric counts are dropped. */
const IterationShape = z.object({ type: z.string(), input_tokens: isNumber, output_tokens: isNumber });
/** An iteration with that shape whose counts are valid; invalid counts are an invalid response. */
const ApiIteration = z.object({
  type: z.string(),
  model: z.unknown().optional(),
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  cache_read_input_tokens: optionalCount,
  cache_creation_input_tokens: optionalCount,
  cache_creation: ApiUsage.shape.cache_creation,
});

function invalid(what: string, error: z.ZodError): ModelError {
  const issue = error.issues[0];
  return new ModelError(
    "invalid_response",
    `Invalid ${what} in the response: ${issue?.path.join(".")} ${issue?.message}`,
  );
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw invalid(what, r.error);
  return r.data;
}

function contentOf(blocks: readonly Block[]): ModelContent[] {
  const out: ModelContent[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      const text = parse(ApiText, block, "text block");
      const citations: Citation[] = [];
      for (const c of text.citations ?? []) {
        if (c.type !== "search_result_location") continue;
        const cite = parse(ApiCitation, c, "citation");
        citations.push({
          searchResultIndex: cite.search_result_index,
          source: cite.source,
          title: cite.title ?? null,
          citedText: cite.cited_text,
        });
      }
      out.push(
        citations.length ? { type: "text", text: text.text, citations } : { type: "text", text: text.text },
      );
    } else if (block.type === "tool_use") {
      const tool = parse(ApiToolUse, block, "tool block");
      out.push({
        type: "tool_use",
        id: tool.id,
        name: tool.name,
        input: tool.input,
        ...(tool.toolset_name ? { toolset: tool.toolset_name } : {}),
      });
    }
  }
  return out;
}

/** The iterations of `usage.iterations` (advisor, compaction, fallback), which the stable SDK does not type. */
function iterationsOf(raw: unknown): UsageIteration[] {
  if (!Array.isArray(raw)) return [];
  const out: UsageIteration[] = [];
  for (const item of raw) {
    if (!IterationShape.safeParse(item).success) continue;
    const it = parse(ApiIteration, item, "usage iteration");
    out.push({
      type: it.type,
      ...(typeof it.model === "string" ? { model: it.model } : {}),
      inputTokens: it.input_tokens,
      cachedTokens: it.cache_read_input_tokens ?? 0,
      cacheWriteTokens: it.cache_creation_input_tokens ?? 0,
      ...(it.cache_creation?.ephemeral_1h_input_tokens
        ? { cacheWrite1hTokens: it.cache_creation.ephemeral_1h_input_tokens }
        : {}),
      outputTokens: it.output_tokens,
    });
  }
  return out;
}

/** Parses provider usage (cache tiers, speed, geo, iterations); falls back to top-level usage if no valid iterations exist. */
export function usageOf(raw: unknown): Usage {
  const u = parse(ApiUsage, raw, "usage");
  const iterations = iterationsOf(u.iterations);
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens;
  return {
    inputTokens: u.input_tokens,
    cachedTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    outputTokens: u.output_tokens,
    ...(write1h ? { cacheWrite1hTokens: write1h } : {}),
    ...(u.speed != null ? { speed: u.speed } : {}),
    ...(u.inference_geo ? { inferenceGeo: u.inference_geo } : {}),
    ...(u.service_tier ? { serviceTier: u.service_tier } : {}),
    ...(iterations.length ? { iterations } : {}),
  };
}

type Block = { type: string } & Record<string, unknown>;
const AnyBlock = z.looseObject({ type: z.string() });
const ApiThinking = z.object({ thinking: z.string(), signature: z.string().optional() });
const TOOL_INPUT_BLOCKS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

const BlockEvent = z.object({ index: z.number().int().nonnegative() });
const BlockStart = BlockEvent.extend({ content_block: AnyBlock });
const BlockDelta = BlockEvent.extend({ delta: AnyBlock });
const MessageStart = z.object({ message: z.object({ content: z.array(AnyBlock), usage: z.unknown() }) });
const MessageDelta = z.object({
  delta: z.object({ stop_reason: z.string().nullish() }),
  usage: z.object({
    input_tokens: optionalCount,
    output_tokens: tokenCount,
    cache_read_input_tokens: optionalCount,
    cache_creation_input_tokens: optionalCount,
    iterations: z.unknown().optional(),
  }),
});
const TextDelta = z.object({ text: z.string() });
const CitationsDelta = z.object({ citation: AnyBlock });
const JsonDelta = z.object({ partial_json: z.string() });
const ThinkingDelta = z.object({ thinking: z.string() });
const SignatureDelta = z.object({ signature: z.string() });

class ToolInputJsonError extends Error {}

function malformed(message: string): ModelError {
  return new ModelError("invalid_response", `Invalid stream: ${message}`);
}

/** Counts the stream carries as totals: a later total never lowers one already seen (the budget errs up). */
const COUNTERS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

/** Validates SSE state transitions and schemas per event; skips unknown event/delta types. */
class StreamAssembler {
  private phase: "before" | "message" | "stopped" = "before";
  private readonly blocks: Block[] = [];
  private open: { index: number; json: string | null } | null = null;
  private readonly toolIds = new Set<string>();
  private usage: Record<string, unknown> = {};
  private iterations: unknown;
  endedWith: string | null = null;
  toolInputError: ToolInputJsonError | null = null;

  push(raw: unknown): ModelEvent[] {
    const event = parse(AnyBlock, raw, "stream event");
    switch (event.type) {
      case "message_start": {
        if (this.phase !== "before") throw malformed("a second message_start");
        const { message } = parse(MessageStart, event, "message_start");
        this.usage = { ...parse(ApiUsage, message.usage, "usage") };
        this.phase = "message";
        const out: ModelEvent[] = [];
        for (const block of message.content) out.push(...this.addBlock(block));
        return out;
      }
      case "content_block_start": {
        this.inMessage(event.type);
        const { index, content_block } = parse(BlockStart, event, "content_block_start");
        if (this.open) throw malformed(`block ${index} opened while block ${this.open.index} is open`);
        if (index !== this.blocks.length)
          throw malformed(`block ${index} opened where block ${this.blocks.length} was due`);
        const out = this.addBlock(content_block);
        this.open = { index, json: TOOL_INPUT_BLOCKS.has(content_block.type) ? "" : null };
        return out;
      }
      case "content_block_delta": {
        this.inMessage(event.type);
        const { index, delta } = parse(BlockDelta, event, "content_block_delta");
        const block = this.openBlock(index, event.type);
        return this.applyDelta(block, delta);
      }
      case "content_block_stop": {
        this.inMessage(event.type);
        const { index } = parse(BlockEvent, event, "content_block_stop");
        const block = this.openBlock(index, event.type);
        const json = this.open?.json;
        if (json) {
          try {
            block.input = JSON.parse(json);
          } catch {
            // Drain the response for its final usage before retrying this paid attempt.
            this.toolInputError ??= new ToolInputJsonError(`Tool input of block ${index} is not JSON`);
          }
        }
        this.open = null;
        return [];
      }
      case "message_delta": {
        this.inMessage(event.type);
        if (this.open) throw malformed(`message_delta while block ${this.open.index} is open`);
        const d = parse(MessageDelta, event, "message_delta");
        for (const key of COUNTERS) {
          const value = d.usage[key];
          const seen = this.usage[key];
          if (value != null) this.usage[key] = typeof seen === "number" ? Math.max(seen, value) : value;
        }
        if (d.usage.iterations != null) this.iterations = d.usage.iterations;
        if (d.delta.stop_reason != null) this.endedWith = d.delta.stop_reason;
        return [];
      }
      case "message_stop": {
        this.inMessage(event.type);
        if (this.open) throw malformed(`message_stop while block ${this.open.index} is open`);
        this.phase = "stopped";
        return [];
      }
      default:
        if (this.phase === "stopped") throw malformed(`${event.type} after message_stop`);
        return [];
    }
  }

  finish(): { blocks: Block[]; usage: Usage } {
    if (this.phase !== "stopped") throw malformed("the stream ended before message_stop");
    return { blocks: this.blocks, usage: usageOf(this.rawUsage()) };
  }

  /** Usage already billed before an abort or dropped stream. */
  seenUsage(): Usage | undefined {
    if (this.phase === "before") return undefined;
    try {
      return usageOf(this.rawUsage());
    } catch {
      return undefined;
    }
  }

  private rawUsage(): Record<string, unknown> {
    return this.iterations == null ? this.usage : { ...this.usage, iterations: this.iterations };
  }

  private inMessage(type: string) {
    if (this.phase === "before") throw malformed(`${type} before message_start`);
    if (this.phase === "stopped") throw malformed(`${type} after message_stop`);
  }

  private openBlock(index: number, type: string): Block {
    const block = this.blocks[index];
    if (!this.open || this.open.index !== index || !block)
      throw malformed(`${type} for block ${index}, which is not open`);
    return block;
  }

  private addBlock(source: Block): ModelEvent[] {
    const block: Block = { ...source };
    const out: ModelEvent[] = [];
    if (block.type === "text") {
      const text = parse(ApiText, block, "text block");
      for (const c of text.citations ?? [])
        if (c.type === "search_result_location") parse(ApiCitation, c, "citation");
      if (text.text) out.push({ type: "text", text: text.text });
    } else if (block.type === "tool_use") {
      const tool = parse(ApiToolUse, block, "tool block");
      if (this.toolIds.has(tool.id)) throw malformed(`tool id ${tool.id} used twice`);
      this.toolIds.add(tool.id);
    } else if (block.type === "thinking") {
      parse(ApiThinking, block, "thinking block");
      out.push({ type: "thinking" });
    }
    this.blocks.push(block);
    return out;
  }

  private applyDelta(block: Block, delta: Block): ModelEvent[] {
    const on = (types: readonly string[]) => {
      if (!types.includes(block.type)) throw malformed(`${delta.type} on a ${block.type} block`);
    };
    switch (delta.type) {
      case "text_delta": {
        on(["text"]);
        const { text } = parse(TextDelta, delta, "text_delta");
        block.text = `${typeof block.text === "string" ? block.text : ""}${text}`;
        return [{ type: "text", text }];
      }
      case "citations_delta": {
        on(["text"]);
        const { citation } = parse(CitationsDelta, delta, "citations_delta");
        if (citation.type === "search_result_location") parse(ApiCitation, citation, "citation");
        block.citations = [...(Array.isArray(block.citations) ? block.citations : []), citation];
        return [];
      }
      case "input_json_delta": {
        if (!this.open || this.open.json === null)
          throw malformed(`input_json_delta on a ${block.type} block`);
        this.open.json += parse(JsonDelta, delta, "input_json_delta").partial_json;
        return [];
      }
      case "thinking_delta": {
        on(["thinking"]);
        block.thinking = `${typeof block.thinking === "string" ? block.thinking : ""}${parse(ThinkingDelta, delta, "thinking_delta").thinking}`;
        return [];
      }
      case "signature_delta": {
        on(["thinking"]);
        block.signature = parse(SignatureDelta, delta, "signature_delta").signature;
        return [];
      }
      default:
        return [];
    }
  }
}

function mapError(err: unknown, usage?: Usage): unknown {
  if (err instanceof ModelError)
    return usage ? new ModelError(err.code, err.message, usage, err.truncated, err.status) : err;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new ModelError("auth", err.message, usage, undefined, err.status);
  }
  if (err instanceof Anthropic.RateLimitError)
    return new ModelError("rate_limit", err.message, usage, undefined, err.status);
  if (err instanceof Anthropic.BadRequestError)
    return new ModelError("bad_request", err.message, usage, undefined, err.status);
  if (err instanceof Anthropic.APIConnectionError) return new ModelError("network", err.message, usage);
  if (err instanceof Anthropic.APIError) {
    return err.status === 529
      ? new ModelError("overloaded", err.message, usage, undefined, err.status)
      : new ModelError("network", err.message, usage, undefined, err.status);
  }
  return usage ? new ModelError("network", err instanceof Error ? err.message : String(err), usage) : err;
}

function paidIterations(usage: Usage): UsageIteration[] {
  const iterations = usage.iterations?.length ? usage.iterations : [{ ...usage, type: "message" }];
  return iterations.map((it) => ({
    speed: usage.speed,
    inferenceGeo: usage.inferenceGeo,
    serviceTier: usage.serviceTier,
    ...it,
  }));
}

function advisorTool(a: AdvisorSpec) {
  return {
    type: "advisor_20260301",
    name: "advisor",
    model: a.model,
    max_uses: a.maxUses,
    max_tokens: a.maxTokens,
    // The advisor rereads the conversation on every call: with caching, the second one reads the prefix.
    caching: { type: "ephemeral" },
  } as const;
}

export function anthropicProvider(apiKey: string, opts: { fetch?: typeof fetch } = {}): ModelProvider {
  const client = new Anthropic({ apiKey, maxRetries: 2, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return {
    kind: "anthropic",
    async *stream(req: ModelRequest): AsyncIterable<ModelEvent> {
      const tools: Anthropic.ToolUnion[] = req.tools.map((t): Anthropic.ToolUnion => {
        if (t.builtin === "memory_20250818") return { type: "memory_20250818", name: "memory" };
        if (t.builtin === COMPUTER_TOOLSET)
          return {
            type: COMPUTER_TOOLSET,
            configs: Object.fromEntries(COMPUTER_OFF.map((a) => [a, { enabled: false }])),
          };
        return {
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
          eager_input_streaming: true,
          ...(t.deferLoading ? { defer_loading: true } : {}),
        };
      });
      if (req.tools.some((t) => t.deferLoading)) tools.push({ ...TOOL_SEARCH_TOOL });
      // Advisor results replay raw in `raw`; cost arrives in `usage.iterations`.
      if (req.advisor) tools.push(advisorTool(req.advisor) as unknown as Anthropic.ToolUnion);
      const options = {
        signal: req.signal,
        ...(req.retries === undefined ? {} : { maxRetries: req.retries }),
        ...(req.advisor ? { headers: { "anthropic-beta": ADVISOR_BETA } } : {}),
      };
      const params: Anthropic.MessageCreateParamsStreaming = {
        stream: true,
        model: req.model,
        max_tokens: req.maxTokens,
        // Tools precede system so cache covers both; 1h prefix must precede 5m tail.
        system: [
          {
            type: "text",
            text: req.system,
            cache_control: req.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
          },
        ],
        tools,
        messages: req.messages.map(toParam),
        cache_control: { type: "ephemeral" },
      };
      const paid: UsageIteration[] = [];
      let billedUsage: Usage | undefined;
      for (let attempt = 0; ; attempt++) {
        const assembler = new StreamAssembler();
        let streamed = false;
        let counted = false;
        try {
          // The raw event stream: the SDK's accumulator would merge events before they could be checked.
          const stream = await client.messages.create(params, options);
          for await (const event of stream) {
            const output = assembler.push(event);
            if (assembler.toolInputError) continue;
            for (const out of output) {
              if (out.type === "text") streamed = true;
              yield out;
            }
          }
          const { blocks, usage } = assembler.finish();
          paid.push(...paidIterations(usage));
          counted = true;
          billedUsage = attempt ? { ...usage, iterations: [...paid] } : usage;
          const stop = stopOf(assembler.endedWith);
          if (stop === "max_tokens" && assembler.toolInputError) {
            throw new ModelError("invalid_tool_input", "Tool input was cut at max_tokens", billedUsage, true);
          }
          if (assembler.toolInputError) throw assembler.toolInputError;
          const content = contentOf(blocks);
          if (stop === "max_tokens" && content.some((c) => c.type === "tool_use")) {
            throw new ModelError("invalid_tool_input", "Tool input was cut at max_tokens", billedUsage, true);
          }
          yield { type: "turn", content, raw: blocks, stop, usage: billedUsage };
          return;
        } catch (err) {
          const seen = counted ? undefined : assembler.seenUsage();
          const spent = seen
            ? paid.length
              ? { ...seen, iterations: [...paid, ...paidIterations(seen)] }
              : seen
            : billedUsage;
          if (req.signal.aborted || err instanceof ModelError || err instanceof Anthropic.APIError)
            throw mapError(err, spent);
          // Retry `eager_input_streaming` JSON errors only before any output was streamed.
          if (err instanceof ToolInputJsonError) {
            if (!streamed && attempt < JSON_RETRIES) continue;
            throw new ModelError("invalid_tool_input", err.message, spent);
          }
          // The SDK could not read the stream itself (an event that is not JSON): a malformed response.
          if (err instanceof Anthropic.AnthropicError)
            throw new ModelError("invalid_response", err.message, spent);
          throw new ModelError("network", err instanceof Error ? err.message : String(err), spent);
        }
      }
    },
  };
}
