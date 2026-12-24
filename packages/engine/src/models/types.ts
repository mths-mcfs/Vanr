// Contract between the agent runtime and whatever generates the answers (a real model or the fake one).
// The runtime knows only these types; each provider translates them to its own API.
import type { CredentialProvider } from "@vanr/contract";
import type { PriceBook } from "../usage";

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the input. */
  inputSchema: Record<string, unknown>;
  /**
   * Out of the prompt until tool search finds it (the API's `defer_loading`). With any deferred tool,
   * the provider adds the search tool.
   */
  deferLoading?: boolean;
  /**
   * A tool with its own type in the API (the handler is still ours): the real provider sends only the
   * type and the name, which the model knows from training. `memory_20250818` is the memory tool (name
   * `memory`); `computer_toolset_20260801` is screen control (its actions arrive with `toolset: "computer"`).
   */
  builtin?: "memory_20250818" | "computer_toolset_20260801";
}

/** An image in a tool's result (the screenshot), in base64. */
export interface ToolImage {
  mediaType: "image/png" | "image/jpeg";
  data: string;
}

/** A search result the model can cite (the API's `search_result` block, with native citations). */
export interface SearchResultBlock {
  type: "search_result";
  /** Where it came from (the source's path in the app): the citation returns it unchanged. */
  source: string;
  title: string;
  /** Each text is a citable block. */
  texts: string[];
}

/** Native citation: the part of the search result that supports the answer text. */
export interface Citation {
  /** Position of the result among all the `search_result` blocks of the request (0, 1, 2...). */
  searchResultIndex: number;
  source: string;
  title: string | null;
  citedText: string;
}

export type ModelContent =
  | { type: "text"; text: string; citations?: Citation[] }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: unknown;
      /** An action of an API toolset (`computer`): `name` is the action. */
      toolset?: string;
    }
  | {
      type: "tool_result";
      toolUseId: string;
      content: string;
      isError: boolean;
      /** Search results that go along with the text (the `search` tool). */
      searchResults?: SearchResultBlock[];
      /** The result of a toolset action repeats the family (the API refuses it without). */
      toolset?: string;
      /** Images after the text (the screenshot). */
      images?: ToolImage[];
    }
  | SearchResultBlock
  /** An image in the person's request (the screenshot behind a criterion's evidence), in base64. */
  | { type: "image"; mediaType: ImageMediaType; data: string };

/** The image types the API takes. */
export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

export interface ModelMessage {
  role: "user" | "assistant";
  content: ModelContent[];
  /**
   * The assistant content as the provider returned it (with thinking blocks), to send back untouched in
   * the following turns of the same run.
   */
  raw?: unknown;
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
  maxTokens: number;
  signal: AbortSignal;
  /**
   * How many times the transport sends the same request again after a failure (the SDK's own default when
   * absent). 0 for a caller that must look at its input again before each send.
   */
  retries?: number;
  /**
   * Advisor: the executor (`model`) consults a more capable model in the middle of the answer, through
   * the API's server tool. The pair has to be in `ADVISOR_PAIRS`.
   */
  advisor?: AdvisorSpec;
  /**
   * How long the cached prefix (tools + system) lives: `1h` for a prefix reused across gaps longer than 5
   * minutes (a channel's FAQ), at twice the write price. Absent, the provider's short default.
   */
  cacheTtl?: "5m" | "1h";
}

export interface AdvisorSpec {
  model: string;
  /** Advisor calls allowed in one request; past that, the API returns a usage error to the executor. */
  maxUses: number;
  /** Maximum output (thinking + text) of each advisor call. */
  maxTokens: number;
}

export interface Usage {
  inputTokens: number;
  cachedTokens: number;
  /** Cache writes (5 min + 1 h). */
  cacheWriteTokens: number;
  outputTokens: number;
  /** Part of `cacheWriteTokens` written to the 1 h cache (costs 2x the input, against 1.25x for 5 min). */
  cacheWrite1hTokens?: number;
  /** `fast`: fast mode (higher price). Any other value but `standard` is charged as `fast`. */
  speed?: string;
  /** Where inference ran (`us` costs 1.1x). */
  inferenceGeo?: string;
  serviceTier?: string;
  /**
   * Each sampling of the call, when the API splits them (advisor, compaction, fallback). The top-level
   * `usage` covers only the executor; the ledger writes one line per iteration.
   */
  iterations?: UsageIteration[];
  /** What the provider says it billed for the whole call (OpenRouter): the ledger charges it, not the list price. */
  reportedCostUsd?: number;
}

export interface UsageIteration extends Omit<Usage, "iterations" | "reportedCostUsd"> {
  /** `message` (executor), `advisor_message` (advisor), `compaction`, `fallback_message`... */
  type: string;
  /** Model of this iteration; without it, the call's model. */
  model?: string;
}

/** `pause`: the API stopped in the middle of one of its own tools (tool search) and the turn goes on. */
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause" | "other";

export type ModelEvent =
  | { type: "thinking" }
  | { type: "text"; text: string }
  /** End of the turn: the full content, the stop reason and the usage. Always the last event. */
  | { type: "turn"; content: ModelContent[]; raw: unknown; stop: StopReason; usage: Usage };

export interface ModelProvider {
  readonly kind: "fake" | CredentialProvider;
  /** Whose key pays for its calls; absent, the platform's. */
  readonly keySource?: "platform" | "workspace";
  /** Credential-scoped price book (custom providers); absent, the catalog price book applies. */
  readonly priceBook?: PriceBook;
  /** Credential-scoped utility model resolver (custom providers pick the first model marked `utility`, else the first configured model). */
  readonly utilityModel?: (claudeModel: string) => string;
  /** Credential-scoped context window lookup (custom providers read their model spec). */
  readonly contextWindowOf?: (model: string) => number;
  stream(req: ModelRequest): AsyncIterable<ModelEvent>;
}

export type ModelErrorCode =
  | "auth"
  | "rate_limit"
  | "overloaded"
  | "bad_request"
  | "network"
  | "invalid_tool_input"
  /** The provider answered something unusable (negative token count, tool block without an id). */
  | "invalid_response"
  | "fake_failure";

/** A provider failure with a stable code that the run records in `errorCode`. */
export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    /** Usage already billed before the failure, including discarded attempts. */
    readonly usage?: Usage,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

/** What a failed call cost all the same; undefined when the provider billed nothing. */
export const billedUsage = (err: unknown) => (err instanceof ModelError ? err.usage : undefined);

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
});

/** Sum of tokens (for the run total). With iterations, counts the iterations, not the top level. */
export function addUsage(a: Usage, b: Usage): Usage {
  const t = totalTokens(b);
  return {
    inputTokens: a.inputTokens + t.inputTokens,
    cachedTokens: a.cachedTokens + t.cachedTokens,
    cacheWriteTokens: a.cacheWriteTokens + t.cacheWriteTokens,
    outputTokens: a.outputTokens + t.outputTokens,
  };
}

/** Tokens of a call: the sum of the iterations when there are any (the top level covers only the executor). */
function totalTokens(
  u: Usage,
): Pick<Usage, "inputTokens" | "cachedTokens" | "cacheWriteTokens" | "outputTokens"> {
  if (!u.iterations?.length)
    return {
      inputTokens: u.inputTokens,
      cachedTokens: u.cachedTokens,
      cacheWriteTokens: u.cacheWriteTokens,
      outputTokens: u.outputTokens,
    };
  const sum = { inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  for (const it of u.iterations) {
    sum.inputTokens += it.inputTokens;
    sum.cachedTokens += it.cachedTokens;
    sum.cacheWriteTokens += it.cacheWriteTokens;
    sum.outputTokens += it.outputTokens;
  }
  return sum;
}
