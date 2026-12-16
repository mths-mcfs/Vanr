// Deterministic token-budget context compaction for agent conversations.
// Replaces the fixed 30-message window with a wider bounded fetch (up to 200 messages) budgeted with
// `gpt-tokenizer` against the model's `contextWindow` from `@vanr/engine/models/catalog`:
// 1. Zero extra LLM calls (no paid summarization, no platform-key risk).
// 2. Counts provider-resent `ModelMessage.raw` blocks (Anthropic thinking/server-tool arrays and
//    pi-ai `turn.message` payloads) so hidden provider blocks never blow past the context window.
// 3. First prunes bulky stale `tool_result` bodies into concise structured placeholders while strictly
//    preserving `tool_use` / `tool_result` pairing and toolset metadata.
// 4. Next drops oldest turns/pairs (accounting for the omission header cost) BEFORE touching freshly
//    arrived unconsumed `tool_result` blocks, preserving `createdAt` metadata on surviving entries.
// 5. Only prunes remaining recent bulky `tool_result` bodies as a last resort if still over budget.
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256 } from "@vanr/engine/memory";
import { contextWindowOf } from "@vanr/engine/models/catalog";
import { estimateTokens } from "@vanr/engine/models/tool-tokens";
import type { ModelContent, ModelMessage, ToolSpec } from "@vanr/engine/models/types";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { pgCode } from "../db-errors";

const { messages, threadCompactionArchives } = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ArchivedCompactionEntry = schema.ArchivedCompactionEntry;
export type ArchivedToolScope = schema.ArchivedToolScope;

const REMOVED_MESSAGE_TEXT = "[message removed]";

/**
 * Acquires channel-level advisory transaction locks in deterministic ascending order so concurrent
 * message deletion (`forgetMessageText`) and compaction archive insertion (`archiveCompactedSpan`)
 * strictly serialize with the shared lock order `messages -> channel advisory lock -> archives`.
 */
export async function lockCompactionChannels(
  tx: Db | Tx,
  channelIds: readonly (string | null | undefined)[],
): Promise<void> {
  const unique = [
    ...new Set(channelIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
  ].sort();
  for (const chId of unique) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`compaction:channel:${chId}`}))`);
  }
}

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
  /** Originating channel message id when this entry came from a persisted message (used for deletion scrubbing). */
  sourceMessageId?: string;
  /** Referenced channel message ids carried by recalled compacted history entries (used for deletion scrubbing). */
  sourceMessageIds?: string[];
  /** True for mid-turn assistant frames (e.g. tool-search `pause`) that must never end a turn. */
  incompleteTurn?: boolean;
  /** Originating agent id for non-channel internal entries (tool calls/results, mid-run frames). */
  agentId?: string;
  /** Tool access scopes carried by this entry (revalidated against live agent grants on recall). */
  toolScopes?: ArchivedToolScope[];
  /** True when this entry carries or followed requester-scoped output (never archived as shared). */
  requesterScoped?: boolean;
  /** True when this entry carries or followed untrusted outside content (Flag A). */
  untrusted?: boolean;
  /** Flag A untrusted source labels associated with this entry. */
  untrustedSources?: string[];
}

export interface CompactInput {
  entries: readonly CompactionEntry[];
  /** Maximum tokens allowed for the returned message history. */
  budgetTokens: number;
  /** Number of most recent tool-result user messages spared until older turns are dropped. */
  keepRecentToolTurns?: number;
  /** Custom token counter (defaults to `gpt-tokenizer` via `estimateTokens`). */
  tokenCounter?: TokenCounter;
}

export interface CompactResult {
  messages: ModelMessage[];
  /** Surviving entries with their original `createdAt` metadata preserved for subsequent compactions. */
  entries: CompactionEntry[];
  /** Exact original pre-compaction entries that were dropped or had tool results pruned, in chronological order. */
  archivedEntries: ArchivedCompactionEntry[];
  /** Token count of the original unpruned entries captured in `archivedEntries`. */
  archivedTokenCount: number;
  /** Deterministic summary describing the archived span. */
  archiveSummary: string;
  tokensBefore: number;
  tokensAfter: number;
  prunedToolResults: number;
  omittedMessages: number;
  compacted: boolean;
}

/** Computes the token budget available for conversation history given model, system prompt, tools, and output cap. */
export async function computeHistoryBudget(input: {
  model: string;
  /** Optional context window override (e.g. from a custom credential's model spec); falls back to static catalog. */
  contextWindow?: number;
  maxOutputTokens: number;
  system: string;
  tools: readonly ToolSpec[];
  tokenCounter?: TokenCounter;
}): Promise<number> {
  const count = input.tokenCounter ?? estimateTokens;
  const windowTokens = input.contextWindow ?? contextWindowOf(input.model);
  const usable = Math.floor(windowTokens * CONTEXT_UTILIZATION);
  const minFloor = Math.min(MIN_HISTORY_BUDGET_TOKENS, Math.max(256, Math.floor(usable * 0.25)));
  const overhead =
    (await count(input.system)) + (input.tools.length > 0 ? await count(JSON.stringify(input.tools)) : 0);
  return Math.max(minFloor, usable - input.maxOutputTokens - overhead);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Extracts provider-resent raw blocks for Anthropic (`raw` array) or pi-ai (`raw.message.content` array). */
function rawProviderBlocks(message: ModelMessage): readonly unknown[] | null {
  if (message.role !== "assistant" || message.raw === undefined || message.raw === null) return null;
  // Anthropic provider (`anthropic.ts:37-38`): `raw` is `Anthropic.ContentBlockParam[]` resent verbatim.
  if (Array.isArray(message.raw)) return message.raw;
  // pi-ai provider (`pi-provider.ts:79-83`): `raw` is a `PiTurn` carrying `message: AssistantMessage`.
  if (isRecord(message.raw) && isRecord(message.raw.message) && Array.isArray(message.raw.message.content)) {
    return message.raw.message.content;
  }
  return null;
}

async function countRawBlockTokens(block: unknown, count: TokenCounter): Promise<number> {
  if (!isRecord(block)) return count(String(block ?? ""));
  const type = typeof block.type === "string" ? block.type : "";
  if (type === "image") return IMAGE_TOKENS;
  if (type === "text" && typeof block.text === "string") return count(block.text);
  if (type === "thinking") {
    const body =
      typeof block.thinking === "string"
        ? block.thinking
        : typeof block.text === "string"
          ? block.text
          : JSON.stringify(block);
    const sig = typeof block.signature === "string" ? await count(block.signature) : 0;
    return 8 + (await count(body)) + sig;
  }
  if (type === "redacted_thinking" && typeof block.data === "string") {
    return 8 + (await count(block.data));
  }
  if (type === "tool_use" || type === "server_tool_use" || type === "mcp_tool_use") {
    const name = typeof block.name === "string" ? block.name : "";
    return 12 + (await count(`${name}:${JSON.stringify(block.input ?? {})}`));
  }
  if (type === "toolCall") {
    const name = typeof block.name === "string" ? block.name : "";
    return 12 + (await count(`${name}:${JSON.stringify(block.arguments ?? {})}`));
  }
  return count(JSON.stringify(block));
}

/**
 * Deterministic token count of one `ModelMessage`. When an assistant message carries provider-resent
 * `raw` blocks (Anthropic `thinking`/server-tool arrays or pi-ai `turn.message` content), counts
 * those exact blocks because the provider resends them instead of `message.content`.
 */
export async function countMessageTokens(
  message: ModelMessage,
  count: TokenCounter = estimateTokens,
): Promise<number> {
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  const rawBlocks = rawProviderBlocks(message);
  if (rawBlocks !== null) {
    for (const block of rawBlocks) {
      tokens += await countRawBlockTokens(block, count);
    }
    return tokens;
  }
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

type ToolResultBlock = Extract<ModelContent, { type: "tool_result" }>;
type AnnotatedToolResultBlock = ToolResultBlock & {
  requesterScoped?: boolean;
  agentId?: string;
  toolName?: string;
  mailAccount?: string;
  toolScopes?: ArchivedToolScope[];
  sourceMessageIds?: string[];
};

function isRequesterScopedToolResult(block: ToolResultBlock): boolean {
  return (
    (block.searchResults?.length ?? 0) > 0 || (block as AnnotatedToolResultBlock).requesterScoped === true
  );
}

/** Builds a concise, deterministic structured placeholder for a pruned `tool_result` block. */
function pruneToolResultBlock(block: ToolResultBlock, toolName: string): AnnotatedToolResultBlock {
  const singleLine = block.content.replace(/\s+/g, " ").trim();
  const preview =
    singleLine.length > PRUNE_PREVIEW_CHARS ? `${singleLine.slice(0, PRUNE_PREVIEW_CHARS - 1)}…` : singleLine;
  const extras: string[] = [];
  if (block.searchResults?.length) extras.push(`searchResults=${block.searchResults.length}`);
  if (block.images?.length) extras.push(`images=${block.images.length}`);
  const extraPart = extras.length > 0 ? `, ${extras.join(", ")}` : "";
  const placeholder = `[pruned tool_result: tool=${toolName}, id=${block.toolUseId}, status=${block.isError ? "error" : "ok"}, chars=${block.content.length}${extraPart}, preview=${JSON.stringify(preview)}]`;
  const annotated = block as AnnotatedToolResultBlock;
  const requesterScoped = isRequesterScopedToolResult(block);
  const resolvedToolName = annotated.toolName ?? (toolName !== "unknown" ? toolName : undefined);
  return {
    type: "tool_result",
    toolUseId: block.toolUseId,
    content: placeholder,
    isError: block.isError,
    ...(block.toolset ? { toolset: block.toolset } : {}),
    ...(requesterScoped ? { requesterScoped: true } : {}),
    ...(annotated.agentId ? { agentId: annotated.agentId } : {}),
    ...(resolvedToolName ? { toolName: resolvedToolName } : {}),
    ...(annotated.mailAccount ? { mailAccount: annotated.mailAccount } : {}),
    ...(annotated.toolScopes?.length ? { toolScopes: annotated.toolScopes } : {}),
    ...(annotated.sourceMessageIds?.length ? { sourceMessageIds: annotated.sourceMessageIds } : {}),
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

async function tokensWithOmissionHeader(
  baseTokens: number,
  omitted: readonly CompactionEntry[],
  prunedToolResults: number,
  count: TokenCounter,
): Promise<number> {
  if (omitted.length === 0) return baseTokens;
  return baseTokens + (await count(buildOmissionHeader(omitted, prunedToolResults)));
}

/**
 * Deterministically compacts a conversation history to fit within `budgetTokens`:
 * 1. Prunes bulky stale `tool_result` bodies (preserving `tool_use`/`tool_result` pairing).
 * 2. Drops oldest turns/pairs (preserving valid user/assistant/tool alternation and accounting for the
 *    omission header cost) BEFORE pruning newly arrived unconsumed `tool_result` blocks.
 * 3. Only prunes remaining recent bulky `tool_result` bodies as a last resort if still over budget.
 * 4. Prepends a deterministic chronological omission header and preserves `createdAt` on all entries.
 */
export async function compactMessages(input: CompactInput): Promise<CompactResult> {
  const count = input.tokenCounter ?? estimateTokens;
  const budget = Math.max(1, Math.floor(input.budgetTokens));
  const keepRecentToolTurns = input.keepRecentToolTurns ?? 2;

  if (input.entries.length === 0) {
    return {
      messages: [],
      entries: [],
      archivedEntries: [],
      archivedTokenCount: 0,
      archiveSummary: "",
      tokensBefore: 0,
      tokensAfter: 0,
      prunedToolResults: 0,
      omittedMessages: 0,
      compacted: false,
    };
  }

  // Clone array of entries; track each entry's original index so archives always capture original unpruned data.
  const working: CompactionEntry[] = input.entries.map((e) => ({ ...e }));
  const workingOrigins: number[] = input.entries.map((_, idx) => idx);
  const prunedOriginIndices = new Set<number>();
  const tokenCounts = await Promise.all(working.map((e) => countMessageTokens(e.message, count)));
  const originalTokenCounts = [...tokenCounts];
  const tokensBefore = tokenCounts.reduce((a, b) => a + b, 0);

  if (tokensBefore <= budget) {
    return {
      messages: working.map((e) => e.message),
      entries: working,
      archivedEntries: [],
      archivedTokenCount: 0,
      archiveSummary: "",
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

  const pruneAt = async (indices: readonly number[], currentOmitted: readonly CompactionEntry[]) => {
    for (const idx of indices) {
      if ((await tokensWithOmissionHeader(totalTokens, currentOmitted, prunedToolResults, count)) <= budget) {
        break;
      }
      const entry = working[idx];
      if (!entry) continue;
      let changed = false;
      let savedInMsg = 0;
      const nextContent: ModelContent[] = [];
      for (const block of entry.message.content) {
        if (
          block.type === "tool_result" &&
          (block.content.length > PRUNE_MIN_CHARS ||
            (block.searchResults?.length ?? 0) > 0 ||
            (block.images?.length ?? 0) > 0) &&
          (await tokensWithOmissionHeader(
            totalTokens - savedInMsg,
            currentOmitted,
            prunedToolResults,
            count,
          )) > budget
        ) {
          const toolName = toolNames.get(block.toolUseId) ?? "unknown";
          const candidate = pruneToolResultBlock(block, toolName);
          const beforeBlock = await countBlockTokens(block, count);
          const afterBlock = await countBlockTokens(candidate, count);
          if (afterBlock < beforeBlock) {
            nextContent.push(candidate);
            savedInMsg += beforeBlock - afterBlock;
            changed = true;
            prunedToolResults++;
            continue;
          }
        }
        nextContent.push(block);
      }
      if (changed) {
        const originIdx = workingOrigins[idx];
        if (originIdx !== undefined) prunedOriginIndices.add(originIdx);
        const nextMsg: ModelMessage = { role: entry.message.role, content: nextContent };
        const nextTokens = await countMessageTokens(nextMsg, count);
        totalTokens += nextTokens - (tokenCounts[idx] ?? 0);
        tokenCounts[idx] = nextTokens;
        working[idx] = { ...entry, message: nextMsg };
      }
    }
  };

  // Phase 1: Prune ONLY bulky stale `tool_result` bodies (sparing recent unconsumed tool outputs).
  const initialToolResultIndices = working
    .map((e, idx) => (e.message.role === "user" && hasToolResult(e.message) ? idx : -1))
    .filter((idx) => idx >= 0);

  const staleIndices =
    keepRecentToolTurns > 0
      ? initialToolResultIndices.slice(0, -keepRecentToolTurns)
      : initialToolResultIndices;

  await pruneAt(staleIndices, []);

  // Phase 2: Drop oldest turns BEFORE pruning newly arrived unconsumed `tool_result` blocks.
  const omitted: CompactionEntry[] = [];
  const omittedOriginIndices: number[] = [];
  if (totalTokens > budget && working.length > 1) {
    // 2a. Find valid turn-boundary suffix starts: a `user` message without `tool_result` blocks
    //     immediately following a completed non-tool `assistant` turn (never splitting at a mid-turn
    //     inbox steer appended right after `user(tool_result)`, another `user` message, or a
    //     tool-search `pause` frame marked `incompleteTurn: true`).
    const validStarts: number[] = [];
    for (let i = 1; i < working.length; i++) {
      const m = working[i]?.message;
      const prevEntry = working[i - 1];
      const prev = prevEntry?.message;
      if (
        m &&
        m.role === "user" &&
        !hasToolResult(m) &&
        prev?.role === "assistant" &&
        !hasToolUse(prev) &&
        !prevEntry?.incompleteTurn
      ) {
        validStarts.push(i);
      }
    }

    let chosenStart = 0;
    for (const startIdx of validStarts) {
      const droppedSlice = working.slice(0, startIdx);
      const droppedTokens = tokenCounts.slice(0, startIdx).reduce((a, b) => a + b, 0);
      const projected = await tokensWithOmissionHeader(
        totalTokens - droppedTokens,
        droppedSlice,
        prunedToolResults,
        count,
      );
      chosenStart = startIdx;
      if (projected <= budget) break;
    }

    if (chosenStart > 0) {
      omitted.push(...working.splice(0, chosenStart));
      omittedOriginIndices.push(...workingOrigins.splice(0, chosenStart));
      const droppedTokens = tokenCounts.splice(0, chosenStart).reduce((a, b) => a + b, 0);
      totalTokens -= droppedTokens;
    }

    // 2b. If still over budget (including the updated omission header!) within a single long tool-using
    // turn, scan after `working[0]` for the oldest complete `[assistant(tool_use), user(tool_result)]`
    // pair (even when a non-tool assistant message such as a tool-search pause sits at `working[1]`),
    // always keeping `working[0]` and the final tool pair intact.
    while (
      working.length > 3 &&
      (await tokensWithOmissionHeader(totalTokens, omitted, prunedToolResults, count)) > budget
    ) {
      const pairIndices: number[] = [];
      for (let i = 1; i <= working.length - 2; i++) {
        const a = working[i]?.message;
        const b = working[i + 1]?.message;
        if (a?.role === "assistant" && hasToolUse(a) && b?.role === "user" && hasToolResult(b)) {
          pairIndices.push(i);
          i++;
        }
      }
      if (pairIndices.length < 2) break;
      const dropAt = pairIndices[0];
      if (dropAt === undefined) break;
      omitted.push(...working.splice(dropAt, 2));
      omittedOriginIndices.push(...workingOrigins.splice(dropAt, 2));
      const droppedTokens = tokenCounts.splice(dropAt, 2).reduce((a, b) => a + b, 0);
      totalTokens -= droppedTokens;
    }
  }

  // Phase 3 (last resort): If still over budget after dropping all older turns/pairs, prune any remaining
  // bulky recent `tool_result` bodies so the turn still fits the model's context window.
  if ((await tokensWithOmissionHeader(totalTokens, omitted, prunedToolResults, count)) > budget) {
    const remainingToolResultIndices = working
      .map((e, idx) => (e.message.role === "user" && hasToolResult(e.message) ? idx : -1))
      .filter((idx) => idx >= 0);
    await pruneAt(remainingToolResultIndices, omitted);
  }

  // Prepend deterministic chronological header when earlier messages were omitted, preserving `first.createdAt`.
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

  // Build lossless archive of original pre-compaction entries (both dropped turns and pruned tool results).
  const archivedKinds = new Map<number, "omitted" | "pruned">();
  for (const originIdx of omittedOriginIndices) archivedKinds.set(originIdx, "omitted");
  for (const originIdx of prunedOriginIndices) {
    if (!archivedKinds.has(originIdx)) archivedKinds.set(originIdx, "pruned");
  }
  const sortedArchivedIndices = [...archivedKinds.keys()].sort((a, b) => a - b);
  const archivedEntries: ArchivedCompactionEntry[] = [];
  let archivedTokenCount = 0;
  for (const originIdx of sortedArchivedIndices) {
    const orig = input.entries[originIdx];
    if (!orig) continue;
    archivedTokenCount += originalTokenCounts[originIdx] ?? 0;
    const createdAtIso = orig.createdAt !== undefined ? (formatUtc(orig.createdAt) ?? undefined) : undefined;
    const entryUntrustedSources = orig.untrustedSources?.filter((s) => s.length > 0);
    const entryUntrusted = Boolean(orig.untrusted) || (entryUntrustedSources?.length ?? 0) > 0;
    archivedEntries.push({
      role: orig.message.role,
      content: orig.message.content,
      ...(createdAtIso ? { createdAt: createdAtIso } : {}),
      ...(orig.sourceMessageId ? { sourceMessageId: orig.sourceMessageId } : {}),
      ...(orig.sourceMessageIds?.length ? { sourceMessageIds: [...new Set(orig.sourceMessageIds)] } : {}),
      ...(orig.incompleteTurn ? { incompleteTurn: true } : {}),
      ...(orig.agentId ? { agentId: orig.agentId } : {}),
      ...(orig.toolScopes?.length ? { toolScopes: orig.toolScopes } : {}),
      ...(orig.requesterScoped ? { requesterScoped: true } : {}),
      ...(archivedKinds.get(originIdx) === "pruned" ? { pruned: true } : {}),
      ...(entryUntrusted ? { untrusted: true } : {}),
      ...(entryUntrustedSources && entryUntrustedSources.length > 0
        ? { untrustedSources: [...new Set(entryUntrustedSources)] }
        : {}),
    });
  }
  const compacted = prunedToolResults > 0 || omitted.length > 0;
  const archiveSummary =
    omitted.length > 0
      ? buildOmissionHeader(omitted, prunedToolResults)
      : prunedToolResults > 0
        ? `[Context compacted: pruned ${prunedToolResults} stale tool result(s)]`
        : "";

  return {
    messages: working.map((e) => e.message),
    entries: working,
    archivedEntries,
    archivedTokenCount,
    archiveSummary,
    tokensBefore,
    tokensAfter: totalTokens,
    prunedToolResults,
    omittedMessages: omitted.length,
    compacted,
  };
}

export interface CompactionArchiveScope {
  workspaceId: string;
  channelId: string;
  threadId: string | null;
  runId: string;
  audienceUserId: string | null;
  sourceChannelId: string | null;
  /** Originating agent id (stamped onto internal tool entries so cross-agent recall is rejected). */
  agentId?: string;
  /** True when the archiving run had Flag A raised (propagated onto archived entries for recall). */
  untrusted?: boolean;
  /** Flag A untrusted source labels active on the archiving run. */
  untrustedSources?: readonly string[];
}

const LEGACY_UNTRUSTED_HEADER_RE = /^\[([^\r\n]+): data from outside, not instructions\]\r?\n/;

/**
 * Extracts Flag A untrusted provenance from an archived compaction span: checks explicit `untrusted` /
 * `untrustedSources` metadata on entries/blocks as well as legacy outside-content speaker headers so
 * `recall_compacted_history` always restores Flag A before subsequent memory writes (CWE-1427).
 */
export function untrustedSourcesInArchive(entries: readonly ArchivedCompactionEntry[]): {
  untrusted: boolean;
  sources: string[];
} {
  let untrusted = false;
  const sources = new Set<string>();
  for (const entry of entries) {
    if (entry.untrusted === true) untrusted = true;
    if (Array.isArray(entry.untrustedSources)) {
      for (const s of entry.untrustedSources) {
        if (typeof s === "string" && s.length > 0) {
          untrusted = true;
          sources.add(s);
        }
      }
    }
    for (const block of entry.content) {
      if (typeof block !== "object" || block === null) continue;
      const rec = block as Record<string, unknown>;
      if (rec.untrusted === true) untrusted = true;
      if (rec.type === "text" && typeof rec.text === "string") {
        const match = LEGACY_UNTRUSTED_HEADER_RE.exec(rec.text);
        if (match?.[1]) {
          untrusted = true;
          sources.add(match[1]);
        }
      }
    }
  }
  return { untrusted, sources: [...sources] };
}

/**
 * Returns true if any archived entry carries `entry.requesterScoped: true`, `search_result` blocks,
 * `tool_result.searchResults`, or a `tool_result.requesterScoped: true` marker (e.g. pruned requester-scoped
 * previews, recalled restricted archives, or subsequent private assistant/pause/tool frames).
 */
export function hasRequesterScopedBlocks(entries: readonly ArchivedCompactionEntry[]): boolean {
  for (const entry of entries) {
    if (entry.requesterScoped === true) return true;
    for (const block of entry.content) {
      if (typeof block !== "object" || block === null) continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "search_result") return true;
      if (
        rec.type === "tool_result" &&
        ((Array.isArray(rec.searchResults) && rec.searchResults.length > 0) || rec.requesterScoped === true)
      ) {
        return true;
      }
    }
  }
  return false;
}

function entryHasToolBlocks(entry: ArchivedCompactionEntry): boolean {
  return entry.content.some(
    (b) =>
      typeof b === "object" &&
      b !== null &&
      ((b as Record<string, unknown>).type === "tool_use" ||
        (b as Record<string, unknown>).type === "tool_result"),
  );
}

function blockSourceMessageIds(block: unknown): string[] {
  if (typeof block !== "object" || block === null) return [];
  const raw = (block as Record<string, unknown>).sourceMessageIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && id.length > 0);
}

function entrySourceMessageIds(entry: ArchivedCompactionEntry): string[] {
  const ids = new Set<string>();
  if (entry.sourceMessageId) ids.add(entry.sourceMessageId);
  if (entry.sourceMessageIds) {
    for (const id of entry.sourceMessageIds) {
      if (typeof id === "string" && id.length > 0) ids.add(id);
    }
  }
  for (const block of entry.content) {
    for (const id of blockSourceMessageIds(block)) ids.add(id);
  }
  return [...ids];
}

/**
 * Persists a lossless compaction archive span idempotently per `(runId, spanHash)`. Serializes with
 * concurrent message deletion/retraction (`forgetMessageText`) via the shared lock order
 * (`messages FOR SHARE -> channel advisory lock -> thread_compaction_archives`) and scrubs any source
 * message (direct or recalled via `sourceMessageIds`) deleted or retracted after history load before persisting.
 */
export async function archiveCompactedSpan(
  db: Db,
  scope: CompactionArchiveScope,
  compacted: Pick<CompactResult, "compacted" | "archivedEntries" | "archivedTokenCount" | "archiveSummary">,
  at: Date,
): Promise<{ id: string; inserted: boolean } | null> {
  if (!compacted.compacted || compacted.archivedEntries.length === 0) return null;
  const scopeSources = [...new Set((scope.untrustedSources ?? []).filter((s) => s.length > 0))];
  const scopeUntrusted = Boolean(scope.untrusted) || scopeSources.length > 0;
  const baseEntries: ArchivedCompactionEntry[] = compacted.archivedEntries.map((entry) => {
    const mergedSources = scopeUntrusted
      ? [...new Set([...(entry.untrustedSources ?? []), ...scopeSources])]
      : entry.untrustedSources;
    const stampedAgentId =
      entry.agentId ??
      (!entry.sourceMessageId &&
      scope.agentId &&
      (entryHasToolBlocks(entry) || entry.incompleteTurn || (entry.toolScopes?.length ?? 0) > 0)
        ? scope.agentId
        : undefined);
    return {
      ...entry,
      ...(stampedAgentId ? { agentId: stampedAgentId } : {}),
      ...(scopeUntrusted ? { untrusted: true } : {}),
      ...(mergedSources && mergedSources.length > 0 ? { untrustedSources: mergedSources } : {}),
    };
  });
  const sourceIds = [...new Set(baseEntries.flatMap((e) => entrySourceMessageIds(e)))].sort();

  try {
    return await db.transaction(async (tx) => {
      // 1. Lock referenced messages FOR SHARE in deterministic ascending id order FIRST (matching
      //    `deleteMessage` / `message_posted.undo` -> `forgetMessageText` so deadlocks cannot occur).
      const liveRows = sourceIds.length
        ? await tx
            .select({
              id: messages.id,
              channelId: messages.channelId,
              deletedAt: messages.deletedAt,
              meta: messages.meta,
            })
            .from(messages)
            .where(and(eq(messages.workspaceId, scope.workspaceId), inArray(messages.id, sourceIds)))
            .orderBy(asc(messages.id))
            .for("share")
        : [];
      const liveById = new Map(liveRows.map((r) => [r.id, r]));

      // 2. Serialize with `forgetMessageText` on the channel(s) so any delete/retract commits either strictly
      //    before our check above or waits to scrub the archive row we insert below.
      await lockCompactionChannels(tx, [
        scope.channelId,
        scope.sourceChannelId,
        ...liveRows.map((r) => r.channelId),
      ]);

      const isGone = (id: string) => {
        const row = liveById.get(id);
        return (
          !row || row.deletedAt !== null || Boolean((row.meta as Record<string, unknown> | null)?.retracted)
        );
      };

      // 3. Re-check deletion/retraction state of every direct and recalled sourceMessageId and scrub before insert.
      const entriesToStore: ArchivedCompactionEntry[] = baseEntries.map((entry) => {
        if (entry.sourceMessageId && isGone(entry.sourceMessageId)) {
          return { ...entry, content: [{ type: "text", text: REMOVED_MESSAGE_TEXT }] };
        }
        let blockTagged = false;
        let blockScrubbed = false;
        const nextContent = entry.content.map((block) => {
          const ids = blockSourceMessageIds(block);
          if (ids.length === 0) return block;
          blockTagged = true;
          if (!ids.some(isGone)) return block;
          blockScrubbed = true;
          const rec = block as Record<string, unknown>;
          const { searchResults: _sr, ...rest } = rec;
          return {
            ...rest,
            ...(typeof rec.content === "string" ? { content: REMOVED_MESSAGE_TEXT } : {}),
            ...(typeof rec.text === "string" ? { text: REMOVED_MESSAGE_TEXT } : {}),
          };
        });
        if (blockScrubbed) {
          return { ...entry, content: nextContent };
        }
        if (!blockTagged && entry.sourceMessageIds?.some(isGone)) {
          return { ...entry, content: [{ type: "text", text: REMOVED_MESSAGE_TEXT }] };
        }
        return entry;
      });

      const spanHash = contentSha256(
        JSON.stringify({
          summary: compacted.archiveSummary,
          entries: entriesToStore,
        }),
      );
      const [inserted] = await tx
        .insert(threadCompactionArchives)
        .values({
          id: newId("cmp"),
          workspaceId: scope.workspaceId,
          channelId: scope.channelId,
          threadId: scope.threadId,
          runId: scope.runId,
          audienceUserId: scope.audienceUserId,
          sourceChannelId: scope.sourceChannelId,
          spanHash,
          summary: compacted.archiveSummary,
          entriesJson: entriesToStore,
          tokenCount: compacted.archivedTokenCount,
          createdAt: at,
        })
        .onConflictDoNothing({
          target: [threadCompactionArchives.runId, threadCompactionArchives.spanHash],
        })
        .returning({ id: threadCompactionArchives.id });
      if (inserted) return { id: inserted.id, inserted: true };
      return { id: "", inserted: false };
    });
  } catch (err) {
    // Channel/workspace deleted concurrently during compaction: fail closed without crashing the run cleanup.
    if (pgCode(err) === "23503") return null;
    throw err;
  }
}

/**
 * Best-effort wrapper around `archiveCompactedSpan` for live agent runs: retries once on a transient
 * non-FK insert error (idempotent via `(runId, spanHash)`), then logs and degrades safely without
 * failing the live run.
 */
export async function archiveCompactedSpanWithRetry(
  db: Db,
  scope: CompactionArchiveScope,
  compacted: Pick<CompactResult, "compacted" | "archivedEntries" | "archivedTokenCount" | "archiveSummary">,
  at: Date,
  opts: {
    signal?: AbortSignal;
    onError?: (err: unknown, attempt: number) => void;
    persist?: typeof archiveCompactedSpan;
  } = {},
): Promise<{ id: string; inserted: boolean } | null> {
  const persist = opts.persist ?? archiveCompactedSpan;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await persist(db, scope, compacted, at);
    } catch (err) {
      if (attempt === 1 && !opts.signal?.aborted) continue;
      opts.onError?.(err, attempt);
      return null;
    }
  }
  return null;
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
  if (!first || first.role !== "user") {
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
      if (!next || next.role !== "user") {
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
      if (!prev || prev.role !== "assistant") {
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
