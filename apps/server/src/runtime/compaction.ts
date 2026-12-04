// Deterministic token-budget context compaction for agent conversations.
// Replaces the fixed 30-message window with a wider bounded fetch (up to 200 messages) budgeted with
// `gpt-tokenizer` against the model's `contextWindow` from `@vanr/engine/models/catalog`:
// 1. Zero extra LLM calls (no paid summarization, no platform-key risk).
// 2. First prunes bulky stale `tool_result` bodies into concise structured placeholders while strictly
//    preserving `tool_use` / `tool_result` pairing and toolset metadata.
// 3. If still over budget, drops oldest turns while preserving valid user/assistant/tool ordering and
//    prepends a deterministic chronological header summarizing omitted messages and time range.
import { contextWindowOf } from "@vanr/engine/models/catalog";
import { estimateTokens } from "@vanr/engine/models/tool-tokens";
import type { ModelContent, ModelMessage, ToolSpec } from "@vanr/engine/models/types";

/** Maximum recent channel/thread messages fetched before deterministic token-budget compaction. */
export const HISTORY_FETCH_LIMIT = 200;

/** Portion of a model's context window available for system + tools + history + output. */
const CONTEXT_UTILIZATION = 0.85;
/** Floor for history budget so small or unknown windows never starve the latest turn. */
const MIN_HISTORY_BUDGET_TOKENS = 2048;
/** Approximate tokens per image block (avoids counting raw base64 characters as text tokens). */
const IMAGE_TOKENS = 1600;
/** Per-message framing overhead in tokens (role, delimiters). */
const MESSAGE_OVERHEAD_TOKENS = 8;
/** Minimum body length before a stale `tool_result` is worth pruning into a placeholder. */
const PRUNE_MIN_CHARS = 240;
/** Maximum single-line preview kept inside a pruned `tool_result` placeholder. */
const PRUNE_PREVIEW_CHARS = 120;

export type TokenCounter = (text: string) => number | Promise<number>;

export interface CompactionEntry {
  message: ModelMessage;
  createdAt?: Date | string;
}

export interface CompactInput {
  entries: readonly CompactionEntry[];
  /** Maximum tokens allowed for the returned message history. */
  budgetTokens: number;
  /** Number of most recent tool-result user messages spared during pass 1 pruning. */
  keepRecentToolTurns?: number;
  /** Custom token counter (defaults to `gpt-tokenizer` via `estimateTokens`). */
  tokenCounter?: TokenCounter;
}

export interface CompactResult {
  messages: ModelMessage[];
  tokensBefore: number;
  tokensAfter: number;
  prunedToolResults: number;
  omittedMessages: number;
  compacted: boolean;
}

/** Computes the token budget available for conversation history given model, system prompt, tools, and output cap. */
export async function computeHistoryBudget(input: {
  model: string;
  maxOutputTokens: number;
  system: string;
  tools: readonly ToolSpec[];
  tokenCounter?: TokenCounter;
}): Promise<number> {
  const count = input.tokenCounter ?? estimateTokens;
  const windowTokens = contextWindowOf(input.model);
  const usable = Math.floor(windowTokens * CONTEXT_UTILIZATION);
  const overhead =
    (await count(input.system)) + (input.tools.length > 0 ? await count(JSON.stringify(input.tools)) : 0);
  return Math.max(MIN_HISTORY_BUDGET_TOKENS, usable - input.maxOutputTokens - overhead);
}

/** Deterministic token count of one `ModelMessage` (images counted flat instead of raw base64). */
export async function countMessageTokens(
  message: ModelMessage,
  count: TokenCounter = estimateTokens,
): Promise<number> {
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  for (const block of message.content) {
    tokens += await countBlockTokens(block, count);
  }
  return tokens;
}

async function countBlockTokens(block: ModelContent, count: TokenCounter): Promise<number> {
  switch (block.type) {
    case "text":
      return count(block.text);
    case "tool_use":
      return 12 + (await count(`${block.name}:${JSON.stringify(block.input ?? {})}`));
    case "tool_result": {
      let total = 12 + (await count(block.content));
      if (block.searchResults?.length) {
        total += await count(JSON.stringify(block.searchResults));
      }
      if (block.images?.length) {
        total += block.images.length * IMAGE_TOKENS;
      }
      return total;
    }
    case "search_result":
      return count(JSON.stringify(block));
    case "image":
      return IMAGE_TOKENS;
    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

const hasToolUse = (m: ModelMessage): boolean => m.content.some((c) => c.type === "tool_use");
const hasToolResult = (m: ModelMessage): boolean => m.content.some((c) => c.type === "tool_result");

/** Builds a concise, deterministic structured placeholder for a pruned `tool_result` block. */
function pruneToolResultBlock(
  block: Extract<ModelContent, { type: "tool_result" }>,
  toolName: string,
): Extract<ModelContent, { type: "tool_result" }> {
  const singleLine = block.content.replace(/\s+/g, " ").trim();
  const preview =
    singleLine.length > PRUNE_PREVIEW_CHARS ? `${singleLine.slice(0, PRUNE_PREVIEW_CHARS - 1)}…` : singleLine;
  const extras: string[] = [];
  if (block.searchResults?.length) extras.push(`searchResults=${block.searchResults.length}`);
  if (block.images?.length) extras.push(`images=${block.images.length}`);
  const extraPart = extras.length > 0 ? `, ${extras.join(", ")}` : "";
  const placeholder = `[pruned tool_result: tool=${toolName}, id=${block.toolUseId}, status=${block.isError ? "error" : "ok"}, chars=${block.content.length}${extraPart}, preview=${JSON.stringify(preview)}]`;
  return {
    type: "tool_result",
    toolUseId: block.toolUseId,
    content: placeholder,
    isError: block.isError,
    ...(block.toolset ? { toolset: block.toolset } : {}),
  };
}

function formatUtc(value: Date | string): string | null {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function buildOmissionHeader(omitted: readonly CompactionEntry[], prunedToolResults: number): string {
  const timestamps = omitted
    .map((e) => (e.createdAt !== undefined ? formatUtc(e.createdAt) : null))
    .filter((t): t is string => t !== null)
    .sort();
  const range =
    timestamps.length === 0
      ? ""
      : timestamps[0] === timestamps[timestamps.length - 1]
        ? ` (${timestamps[0]})`
        : ` (${timestamps[0]} to ${timestamps[timestamps.length - 1]})`;
  const prunedPart = prunedToolResults > 0 ? `; pruned ${prunedToolResults} stale tool result(s)` : "";
  return `[Context compacted: omitted ${omitted.length} earlier message(s)${range}${prunedPart}]`;
}

/**
 * Deterministically compacts a conversation history to fit within `budgetTokens`:
 * 1. Prunes bulky stale `tool_result` bodies (preserving `tool_use`/`tool_result` pairing).
 * 2. Drops oldest turns (preserving valid user/assistant/tool alternation) and prepends a
 *    chronological omission header.
 */
export async function compactMessages(input: CompactInput): Promise<CompactResult> {
  const count = input.tokenCounter ?? estimateTokens;
  const budget = Math.max(1, Math.floor(input.budgetTokens));
  const keepRecentToolTurns = input.keepRecentToolTurns ?? 2;

  if (input.entries.length === 0) {
    return {
      messages: [],
      tokensBefore: 0,
      tokensAfter: 0,
      prunedToolResults: 0,
      omittedMessages: 0,
      compacted: false,
    };
  }

  // Clone array of entries; individual messages are only cloned when modified.
  const working: CompactionEntry[] = input.entries.map((e) => ({ ...e }));
  const tokenCounts = await Promise.all(working.map((e) => countMessageTokens(e.message, count)));
  const tokensBefore = tokenCounts.reduce((a, b) => a + b, 0);

  if (tokensBefore <= budget) {
    return {
      messages: working.map((e) => e.message),
      tokensBefore,
      tokensAfter: tokensBefore,
      prunedToolResults: 0,
      omittedMessages: 0,
      compacted: false,
    };
  }

  let totalTokens = tokensBefore;
  let prunedToolResults = 0;

  // Map toolUseId -> tool name from preceding assistant `tool_use` blocks.
  const toolNames = new Map<string, string>();
  for (const entry of working) {
    for (const block of entry.message.content) {
      if (block.type === "tool_use") toolNames.set(block.id, block.name);
    }
  }

  // Phase 1: Prune bulky `tool_result` bodies without breaking `tool_use`/`tool_result` pairing.
  const toolResultIndices = working
    .map((e, idx) => (e.message.role === "user" && hasToolResult(e.message) ? idx : -1))
    .filter((idx) => idx >= 0);

  const staleIndices =
    keepRecentToolTurns > 0 ? toolResultIndices.slice(0, -keepRecentToolTurns) : toolResultIndices;
  const recentIndices = keepRecentToolTurns > 0 ? toolResultIndices.slice(-keepRecentToolTurns) : [];

  const pruneAt = async (indices: readonly number[]) => {
    for (const idx of indices) {
      if (totalTokens <= budget) break;
      const entry = working[idx];
      if (!entry) continue;
      let changed = false;
      const nextContent: ModelContent[] = [];
      for (const block of entry.message.content) {
        if (
          block.type === "tool_result" &&
          (block.content.length > PRUNE_MIN_CHARS ||
            (block.searchResults?.length ?? 0) > 0 ||
            (block.images?.length ?? 0) > 0)
        ) {
          const toolName = toolNames.get(block.toolUseId) ?? "unknown";
          const candidate = pruneToolResultBlock(block, toolName);
          const beforeBlock = await countBlockTokens(block, count);
          const afterBlock = await countBlockTokens(candidate, count);
          if (afterBlock < beforeBlock) {
            nextContent.push(candidate);
            changed = true;
            prunedToolResults++;
            continue;
          }
        }
        nextContent.push(block);
      }
      if (changed) {
        const nextMsg: ModelMessage = { role: entry.message.role, content: nextContent };
        const nextTokens = await countMessageTokens(nextMsg, count);
        totalTokens += nextTokens - (tokenCounts[idx] ?? 0);
        tokenCounts[idx] = nextTokens;
        working[idx] = { ...entry, message: nextMsg };
      }
    }
  };

  await pruneAt(staleIndices);
  if (totalTokens > budget && recentIndices.length > 0) {
    await pruneAt(recentIndices);
  }

  // Phase 2: Drop oldest turns if still over budget.
  const omitted: CompactionEntry[] = [];
  if (totalTokens > budget && working.length > 1) {
    // 2a. Find valid suffix starts: a `user` message without `tool_result` blocks, never dropping the last unit.
    const validStarts: number[] = [];
    for (let i = 1; i < working.length; i++) {
      const m = working[i]?.message;
      if (m && m.role === "user" && !hasToolResult(m)) validStarts.push(i);
    }

    let chosenStart = 0;
    let remainingTokens = totalTokens;
    for (const startIdx of validStarts) {
      const droppedSlice = working.slice(0, startIdx);
      const droppedTokens = tokenCounts.slice(0, startIdx).reduce((a, b) => a + b, 0);
      const header = buildOmissionHeader(droppedSlice, prunedToolResults);
      const headerTokens = await count(header);
      chosenStart = startIdx;
      remainingTokens = totalTokens - droppedTokens + headerTokens;
      if (remainingTokens <= budget) break;
    }

    if (chosenStart > 0) {
      omitted.push(...working.splice(0, chosenStart));
      const droppedTokens = tokenCounts.splice(0, chosenStart).reduce((a, b) => a + b, 0);
      totalTokens -= droppedTokens;
    }

    // 2b. If still over budget within a single long tool-using turn (working[0] is the opening user message
    // followed by assistant(tool_use) + user(tool_result) pairs), drop the oldest complete tool pair(s)
    // right after working[0] while keeping working[0] and the final pair intact.
    while (totalTokens > budget && working.length > 3) {
      const a = working[1]?.message;
      const b = working[2]?.message;
      if (a?.role === "assistant" && hasToolUse(a) && b?.role === "user" && hasToolResult(b)) {
        omitted.push(...working.splice(1, 2));
        const droppedTokens = tokenCounts.splice(1, 2).reduce((a, b) => a + b, 0);
        totalTokens -= droppedTokens;
        continue;
      }
      break;
    }
  }

  // Prepend deterministic chronological header when earlier messages were omitted.
  if (omitted.length > 0 && working.length > 0) {
    const header = buildOmissionHeader(omitted, prunedToolResults);
    const first = working[0];
    if (first && first.message.role === "user" && !hasToolResult(first.message)) {
      const nextMsg: ModelMessage = {
        role: "user",
        content: [{ type: "text", text: header }, ...first.message.content],
      };
      const nextTokens = await countMessageTokens(nextMsg, count);
      totalTokens += nextTokens - (tokenCounts[0] ?? 0);
      tokenCounts[0] = nextTokens;
      working[0] = { ...first, message: nextMsg };
    }
  }

  return {
    messages: working.map((e) => e.message),
    tokensBefore,
    tokensAfter: totalTokens,
    prunedToolResults,
    omittedMessages: omitted.length,
    compacted: prunedToolResults > 0 || omitted.length > 0,
  };
}

/**
 * Verifies provider-ordering invariants on a compacted message list:
 * - Non-empty histories start with a `user` message containing no `tool_result`.
 * - Every `tool_result` matches a `tool_use` in the immediately preceding `assistant` message.
 * - Every `tool_use` has a matching `tool_result` in the immediately following `user` message.
 */
export function assertValidToolPairing(messages: readonly ModelMessage[]): void {
  if (messages.length === 0) return;
  const first = messages[0];
  if (first?.role !== "user") {
    throw new Error("History must start with a user message");
  }
  if (hasToolResult(first)) {
    throw new Error("History cannot start with an orphaned tool_result");
  }
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    const toolUses = msg.content.filter(
      (c): c is Extract<ModelContent, { type: "tool_use" }> => c.type === "tool_use",
    );
    const toolResults = msg.content.filter(
      (c): c is Extract<ModelContent, { type: "tool_result" }> => c.type === "tool_result",
    );
    if (toolUses.length > 0) {
      if (msg.role !== "assistant") throw new Error(`tool_use at index ${i} must be in an assistant message`);
      const next = messages[i + 1];
      if (next?.role !== "user") {
        throw new Error(`tool_use at index ${i} is missing following user tool_result message`);
      }
      const resultIds = new Set(next.content.filter((c) => c.type === "tool_result").map((c) => c.toolUseId));
      for (const tu of toolUses) {
        if (!resultIds.has(tu.id)) {
          throw new Error(`tool_use ${tu.id} at index ${i} has no matching tool_result at index ${i + 1}`);
        }
      }
    }
    if (toolResults.length > 0) {
      if (msg.role !== "user") throw new Error(`tool_result at index ${i} must be in a user message`);
      const prev = messages[i - 1];
      if (prev?.role !== "assistant") {
        throw new Error(`tool_result at index ${i} has no preceding assistant message`);
      }
      const useIds = new Set(prev.content.filter((c) => c.type === "tool_use").map((c) => c.id));
      for (const tr of toolResults) {
        if (!useIds.has(tr.toolUseId)) {
          throw new Error(
            `orphaned tool_result ${tr.toolUseId} at index ${i} has no matching tool_use at index ${i - 1}`,
          );
        }
      }
    }
  }
}
