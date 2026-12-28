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

/** Lock order: messages -> channel advisory lock (asc id) -> archives (serializes with delete). */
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

export const HISTORY_FETCH_LIMIT = 200;

const CONTEXT_UTILIZATION = 0.85;
const MIN_HISTORY_BUDGET_TOKENS = 2048;
const IMAGE_TOKENS = 1600;
const MESSAGE_OVERHEAD_TOKENS = 8;
const PRUNE_MIN_CHARS = 240;
const PRUNE_PREVIEW_CHARS = 120;

export type TokenCounter = (text: string) => number | Promise<number>;

export interface CompactionEntry {
  message: ModelMessage;
  createdAt?: Date | string;
  sourceMessageId?: string;
  sourceMessageIds?: string[];
  incompleteTurn?: boolean;
  agentId?: string;
  toolScopes?: ArchivedToolScope[];
  requesterScoped?: boolean;
  untrusted?: boolean;
  untrustedSources?: string[];
}

export interface CompactInput {
  entries: readonly CompactionEntry[];
  budgetTokens: number;
  keepRecentToolTurns?: number;
  tokenCounter?: TokenCounter;
}

export interface CompactResult {
  messages: ModelMessage[];
  entries: CompactionEntry[];
  archivedEntries: ArchivedCompactionEntry[];
  archivedTokenCount: number;
  archiveSummary: string;
  tokensBefore: number;
  tokensAfter: number;
  prunedToolResults: number;
  omittedMessages: number;
  compacted: boolean;
}

export async function computeHistoryBudget(input: {
  model: string;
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

function rawProviderBlocks(message: ModelMessage): readonly unknown[] | null {
  if (message.role !== "assistant" || message.raw === undefined || message.raw === null) return null;
  if (Array.isArray(message.raw)) return message.raw;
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

/** Counts provider-resent `raw` blocks when present (Anthropic array or pi-ai message content). */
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

/** Deterministic compaction: prune stale tool_results -> drop old turns/pairs -> prune recent. */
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

  const initialToolResultIndices = working
    .map((e, idx) => (e.message.role === "user" && hasToolResult(e.message) ? idx : -1))
    .filter((idx) => idx >= 0);

  const staleIndices =
    keepRecentToolTurns > 0
      ? initialToolResultIndices.slice(0, -keepRecentToolTurns)
      : initialToolResultIndices;

  await pruneAt(staleIndices, []);

  const omitted: CompactionEntry[] = [];
  const omittedOriginIndices: number[] = [];
  if (totalTokens > budget && working.length > 1) {
    // Never split at mid-turn steers, user messages, or `incompleteTurn` pause frames.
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

    // Within one long tool turn, drop oldest complete tool pair after working[0], keeping last pair.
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

  if ((await tokensWithOmissionHeader(totalTokens, omitted, prunedToolResults, count)) > budget) {
    const remainingToolResultIndices = working
      .map((e, idx) => (e.message.role === "user" && hasToolResult(e.message) ? idx : -1))
      .filter((idx) => idx >= 0);
    await pruneAt(remainingToolResultIndices, omitted);
  }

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
  agentId?: string;
  untrusted?: boolean;
  untrustedSources?: readonly string[];
}

const LEGACY_UNTRUSTED_HEADER_RE = /^\[([^\r\n]+): data from outside, not instructions\]\r?\n/;

/** Restores Flag A from archive metadata and legacy outside-content speaker headers (CWE-1427). */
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

/** Lock order: messages FOR SHARE -> channel advisory lock -> archives; scrubs deleted msgs. */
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
      // Lock referenced messages FOR SHARE (asc id) first, matching forgetMessageText lock order.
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

      // Channel advisory lock serializes with concurrent delete/retract scrubbing.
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
    // Concurrent channel/workspace delete (23503): fail closed without crashing cleanup.
    if (pgCode(err) === "23503") return null;
    throw err;
  }
}

/** Retries once on transient non-FK insert errors (idempotent on runId+spanHash). */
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
