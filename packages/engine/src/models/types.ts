import type { CredentialProvider } from "@vanr/contract";
import type { PriceBook } from "../usage";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Defers tool definition from prompt until loaded via tool search. */
  deferLoading?: boolean;
  /** Anthropic built-in tool type handled locally (`memory` or `computer` toolset). */
  builtin?: "memory_20250818" | "computer_toolset_20260801";
}

export interface ToolImage {
  mediaType: "image/png" | "image/jpeg";
  data: string;
}

export interface SearchResultBlock {
  type: "search_result";
  source: string;
  title: string;
  texts: string[];
}

export interface Citation {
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
      toolset?: string;
    }
  | {
      type: "tool_result";
      toolUseId: string;
      content: string;
      isError: boolean;
      searchResults?: SearchResultBlock[];
      /** The result of a toolset action repeats the family (the API refuses it without). */
      toolset?: string;
      images?: ToolImage[];
    }
  | SearchResultBlock
  | { type: "image"; mediaType: ImageMediaType; data: string };

export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

export interface ModelMessage {
  role: "user" | "assistant";
  content: ModelContent[];
  /** Raw provider blocks (incl. thinking) replayed untouched in later turns. */
  raw?: unknown;
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ToolSpec[];
  maxTokens: number;
  signal: AbortSignal;
  retries?: number;
  advisor?: AdvisorSpec;
  cacheTtl?: "5m" | "1h";
}

export interface AdvisorSpec {
  model: string;
  maxUses: number;
  maxTokens: number;
}

export interface Usage {
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Part of `cacheWriteTokens` written to the 1 h cache (costs 2x the input, against 1.25x for 5 min). */
  cacheWrite1hTokens?: number;
  /** `fast`: fast mode (higher price). Any other value but `standard` is charged as `fast`. */
  speed?: string;
  inferenceGeo?: string;
  serviceTier?: string;
  /** Top-level `usage` covers only the executor; ledger writes one line per iteration. */
  iterations?: UsageIteration[];
  /** What the provider says it billed for the whole call (OpenRouter): the ledger charges it, not the list price. */
  reportedCostUsd?: number;
}

export interface UsageIteration extends Omit<Usage, "iterations" | "reportedCostUsd"> {
  type: string;
  model?: string;
}

/** `pause`: the API stopped in the middle of one of its own tools (tool search) and the turn goes on. */
export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause" | "other";

export type ModelEvent =
  | { type: "thinking" }
  | { type: "text"; text: string }
  | { type: "turn"; content: ModelContent[]; raw: unknown; stop: StopReason; usage: Usage };

export interface ModelProvider {
  readonly kind: "fake" | CredentialProvider;
  readonly keySource?: "platform" | "workspace";
  readonly priceBook?: PriceBook;
  /** Custom-provider utility model resolver (first `utility` model, else first model). */
  readonly utilityModel?: (claudeModel: string) => string;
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
  | "invalid_response"
  | "fake_failure";

export class ModelError extends Error {
  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly usage?: Usage,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export const billedUsage = (err: unknown) => (err instanceof ModelError ? err.usage : undefined);

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
});

export function addUsage(a: Usage, b: Usage): Usage {
  const t = totalTokens(b);
  return {
    inputTokens: a.inputTokens + t.inputTokens,
    cachedTokens: a.cachedTokens + t.cachedTokens,
    cacheWriteTokens: a.cacheWriteTokens + t.cacheWriteTokens,
    outputTokens: a.outputTokens + t.outputTokens,
  };
}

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
