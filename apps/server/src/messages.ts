// Messages: the API format, reactions and posting (used by the route and, later, by the agents).
import type {
  ActorRef,
  AgentAction,
  AgentActionKind,
  Message,
  MessageMemory,
  MessageMeta,
  MessageReceipts,
  ReactionCount,
  ReplyRef,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { parseMentions } from "@vanr/engine/text";
import { and, asc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { type ChannelRow, writableChannel } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { isUniqueViolation } from "./db-errors";
import { badRequest, conflict, forbidden } from "./http";
import { log } from "./logger";
import { publishNotifications } from "./notifications";
import { notifyForMessage } from "./notify-sources";
import { publishedDraftRuns } from "./run-access";
import { lockCompactionChannels } from "./runtime/compaction";
import { reindex, unindex } from "./search-index";
import { publishThread } from "./threads";

const {
  messages,
  emojiReactions,
  pins,
  members,
  users,
  threads,
  threadSubscriptions,
  agents,
  memories,
  messageDispatches,
  reversibleActions,
} = schema;

export type MessageRow = typeof messages.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const EXCERPT = 140;
export const excerpt = (body: string) => (body.length > EXCERPT ? `${body.slice(0, EXCERPT - 1)}…` : body);

export async function reactionsFor(db: Db, messageIds: string[]): Promise<Map<string, ReactionCount[]>> {
  const out = new Map<string, ReactionCount[]>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select()
    .from(emojiReactions)
    .where(inArray(emojiReactions.messageId, messageIds))
    .orderBy(asc(emojiReactions.createdAt));
  for (const r of rows) {
    let list = out.get(r.messageId);
    if (!list) {
      list = [];
      out.set(r.messageId, list);
    }
    let entry = list.find((e) => e.reaction === r.reaction);
    if (!entry) {
      entry = { reaction: r.reaction, count: 0, userIds: [], agentIds: [] };
      list.push(entry);
    }
    entry.count++;
    (r.actorType === "person" ? entry.userIds : entry.agentIds).push(r.actorId);
  }
  return out;
}

export interface MessageExtras {
  reactions?: ReactionCount[];
  memories?: MessageMemory[];
  receipts?: MessageReceipts;
  actions?: AgentAction[];
  /**
   * The reader has view_usage (`seesSpend`): the message carries the tokens its run spent. Without it, and in every
   * channel event (it reaches everyone in the channel), `usage` is null.
   */
  seesSpend?: boolean;
}

const noReceipts = (): MessageReceipts => ({ viewedBy: [], claimedBy: [], handled: [] });

/**
 * The column is written only by the server, always from a `MessageMeta` (postMessage and the routes that
 * rewrite a card); the schema types it as a plain record.
 */
const metaOf = (row: MessageRow): MessageMeta => row.meta as MessageMeta;

/** A post undone after it went out (`message_posted`): it keeps its place, id and author, and nothing it said. */
export const isRetracted = (row: Pick<MessageRow, "meta">): boolean =>
  (row.meta as MessageMeta).retracted !== undefined;

/** What anyone may read of a message's text: nothing once it is retracted. */
export const shownBody = (row: Pick<MessageRow, "body" | "meta">): string =>
  isRetracted(row) ? "" : row.body;

/**
 * The meta a retracted post keeps: who retracted it and where it sits (a thread root stays one). Its files, its
 * cards and its quote of another message go, for everyone.
 */
function retractedMeta(meta: MessageMeta): MessageMeta {
  const kept: MessageMeta = { retracted: meta.retracted };
  if (meta.isThreadRoot !== undefined) kept.isThreadRoot = meta.isThreadRoot;
  if (meta.spawnsThread !== undefined) kept.spawnsThread = meta.spawnsThread;
  return kept;
}

/** Every message the API sends goes through here: a retracted one leaves without its text, files or cards. */
export function toMessage(row: MessageRow, extras: MessageExtras = {}): Message {
  const retracted = isRetracted(row);
  return {
    id: row.id,
    channelId: row.channelId,
    threadId: row.threadId,
    author: { type: row.authorKind, id: row.authorId },
    body: shownBody(row),
    createdAt: row.createdAt.toISOString(),
    deletedAt: row.deletedAt?.toISOString() ?? null,
    editedAt: row.editedAt?.toISOString() ?? null,
    meta: retracted ? retractedMeta(metaOf(row)) : metaOf(row),
    reactions: extras.reactions ?? [],
    memories: retracted ? [] : (extras.memories ?? []),
    runId: row.runId,
    agentMentionIds: row.agentMentionIds,
    receipts: extras.receipts ?? noReceipts(),
    clientId: row.clientId,
    usage: extras.seesSpend ? (row.usage ?? null) : null,
    replyCount: row.replyCount,
    actions: extras.actions ?? [],
  };
}

/** Memories saved from each message (archived ones don't show). */
export async function memoriesFor(db: Db, messageIds: string[]): Promise<Map<string, MessageMemory[]>> {
  const out = new Map<string, MessageMemory[]>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select({
      id: memories.id,
      agentId: memories.agentId,
      text: memories.text,
      messageId: memories.originMessageId,
    })
    .from(memories)
    // Only the agent's store: the person's is theirs and doesn't show in the conversation.
    .where(
      and(
        inArray(memories.originMessageId, messageIds),
        eq(memories.archived, false),
        eq(memories.scope, "agent"),
      ),
    )
    .orderBy(asc(memories.createdAt));
  for (const r of rows) {
    if (!r.messageId || !r.agentId) continue;
    const list = out.get(r.messageId) ?? [];
    list.push({ id: r.id, agentId: r.agentId, text: r.text });
    out.set(r.messageId, list);
  }
  return out;
}

const ACTION_KINDS: Record<AgentActionKind, true> = {
  base_rows_upserted: true,
  calendar_event_created: true,
  calendar_event_updated: true,
  channel_created: true,
  file_created: true,
  file_updated: true,
  issue_commented: true,
  issue_edited: true,
  issue_opened: true,
  mail_sent: true,
  memory_recorded: true,
  message_posted: true,
  proposal_applied: true,
  reminder_created: true,
  routine_scheduled: true,
  wiki_updated: true,
  wiki_written: true,
};
const isActionKind = (kind: string): kind is AgentActionKind => Object.hasOwn(ACTION_KINDS, kind);

/** The agent actions hanging from each message (undo); a row of a kind this server doesn't know is skipped. */
export function toAction(row: typeof reversibleActions.$inferSelect): AgentAction | null {
  const { kind } = row;
  if (!isActionKind(kind)) return null;
  return {
    id: row.id,
    kind,
    messageId: row.messageId,
    agentId: row.agentId,
    requesterUserId: row.requesterUserId,
    target: row.target,
    params: row.params,
    revertedAt: row.revertedAt?.toISOString() ?? null,
    reverterUserId: row.reverterUserId,
    revertibleUntil: row.revertibleUntil?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** message.actions_updated: the message's whole list of actions, in its channel. */
export async function publishActions(deps: AppDeps, messageId: string) {
  const [msg] = await deps.db
    .select({ channelId: messages.channelId })
    .from(messages)
    .where(eq(messages.id, messageId));
  if (!msg) return;
  const actions = (await actionsFor(deps.db, [messageId])).get(messageId) ?? [];
  deps.hub.toChannel(msg.channelId, { type: "message.actions_updated", messageId, actions });
}

export async function actionsFor(db: Db, messageIds: string[]): Promise<Map<string, AgentAction[]>> {
  const out = new Map<string, AgentAction[]>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select()
    .from(reversibleActions)
    .where(inArray(reversibleActions.messageId, messageIds))
    .orderBy(asc(reversibleActions.createdAt));
  for (const r of rows) {
    const action = toAction(r);
    if (!r.messageId || !action) continue;
    const list = out.get(r.messageId) ?? [];
    list.push(action);
    out.set(r.messageId, list);
  }
  return out;
}

/**
 * Of these runs, the draft runs still closed to everyone but their requester (`publishedDraftRuns`): run → requester.
 * No message, step or receipt names one.
 */
async function closedDraftRuns(db: Db, ids: string[]): Promise<Map<string, string | null>> {
  const runIds = [...new Set(ids)];
  if (runIds.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.runs.id, requester: schema.runs.draftForUserId })
    .from(schema.runs)
    .where(
      and(
        inArray(schema.runs.id, runIds),
        isNotNull(schema.runs.draftForUserId),
        notInArray(schema.runs.id, publishedDraftRuns(db)),
      ),
    );
  return new Map(rows.map((r) => [r.id, r.requester]));
}

/** Receipts: agents that saw it (routed), claimed it, handled it or could not answer. */
export async function receiptsFor(db: Db, messageIds: string[]): Promise<Map<string, MessageReceipts>> {
  const out = new Map<string, MessageReceipts>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select()
    .from(messageDispatches)
    .where(inArray(messageDispatches.messageId, messageIds))
    .orderBy(asc(messageDispatches.at));
  // A draft run's outcome is the requester's until its drafts are posted, and stays theirs after a discard: its
  // id and "answered" would tell everyone a hidden run exists and what it did.
  const hidden = await closedDraftRuns(
    db,
    rows.flatMap((r) => (r.state === "handled" && r.runId ? [r.runId] : [])),
  );
  const authors = new Map(
    hidden.size === 0
      ? []
      : (
          await db
            .select({ id: messages.id, authorId: messages.authorId })
            .from(messages)
            .where(inArray(messages.id, messageIds))
        ).map((m) => [m.id, m.authorId]),
  );
  for (const r of rows) {
    const rec = out.get(r.messageId) ?? noReceipts();
    out.set(r.messageId, rec);
    if (r.state === "blocked") {
      rec.blocked = [...(rec.blocked ?? []), { agentId: r.agentId, reason: r.reason ?? "blocked" }];
      continue;
    }
    rec.viewedBy.push(r.agentId);
    if (r.state === "queued") rec.queuedBy = [...(rec.queuedBy ?? []), r.agentId];
    if (r.state === "claimed") rec.claimedBy.push(r.agentId);
    if (r.state !== "handled") continue;
    const requester = r.runId ? hidden.get(r.runId) : undefined;
    if (requester === undefined) {
      rec.claimedBy.push(r.agentId);
      if (r.runId && r.status) rec.handled.push({ agentId: r.agentId, runId: r.runId, status: r.status });
    } else if (authors.get(r.messageId) !== requester && r.status === "failed") {
      // Someone else's message, held behind a private draft, was cut: they learn that, not the run. The requester's
      // own has its draft card, and a "stop" that stopped the run asked for nothing; nobody reads the agent as
      // still working.
      rec.interruptedBy = [...(rec.interruptedBy ?? []), r.agentId];
    }
  }
  return out;
}

/** Attachments that went to the trash (or were deleted for good) show as removed. */
async function goneFiles(db: Db, rows: MessageRow[]): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const r of rows) for (const a of metaOf(r).files ?? []) ids.add(a.id);
  if (ids.size === 0) return ids;
  const live = await db
    .select({ id: schema.files.id })
    .from(schema.files)
    .where(and(inArray(schema.files.id, [...ids]), isNull(schema.files.deletedAt)));
  for (const { id } of live) ids.delete(id);
  return ids;
}

/** Of the messages these rows quote, the ones retracted or deleted since: their excerpt no longer shows. */
async function retractedQuotes(db: Db, rows: MessageRow[]): Promise<Set<string>> {
  const quoted = [...new Set(rows.flatMap((r) => metaOf(r).replyTo?.messageId ?? []))];
  if (quoted.length === 0) return new Set();
  const found = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        inArray(messages.id, quoted),
        or(sql`${messages.meta} -> 'retracted' is not null`, isNotNull(messages.deletedAt)),
      ),
    );
  return new Set(found.map((r) => r.id));
}

const REMOVED_MESSAGE_TEXT = "[message removed]";
/** Minimum trimmed body length before untagged entries allow word-bounded inline scrubbing. */
const MIN_UNTAGGED_INLINE_SCRUB_CHARS = 16;

function isAlreadyScrubbedEntry(content: readonly unknown[]): boolean {
  return (
    content.length === 1 &&
    typeof content[0] === "object" &&
    content[0] !== null &&
    (content[0] as Record<string, unknown>).type === "text" &&
    (content[0] as Record<string, unknown>).text === REMOVED_MESSAGE_TEXT
  );
}

const RUNTIME_SPEAKER_PREFIX_RE = /^([^\r\n:]{1,120}\s*\(@[^)\r\n]+\):[ \t]*)/;
const UNTRUSTED_HEADER_PREFIX_RE = /^(\[[^\r\n]+: data from outside, not instructions\]\r?\n)/;

/**
 * Scrubs an untagged text string without ever doing unconstrained substring replacement inside unrelated words:
 * - Any length: exact full-string equality (after trim), or exact full-body equality after a known runtime
 *   speaker prefix (`Ana (@ana): 482731`) or untrusted-source header.
 * - Length >= 16: Unicode word-bounded occurrences inside sentences, lines, and compaction summaries.
 */
function scrubUntaggedText(text: string, needle: string): { value: string; changed: boolean } {
  if (!needle) return { value: text, changed: false };
  if (text.trim() === needle) {
    return text === REMOVED_MESSAGE_TEXT
      ? { value: text, changed: false }
      : { value: REMOVED_MESSAGE_TEXT, changed: true };
  }
  const runtimeSpeaker = RUNTIME_SPEAKER_PREFIX_RE.exec(text);
  if (runtimeSpeaker?.[1] && text.slice(runtimeSpeaker[1].length).trim() === needle) {
    const next = `${runtimeSpeaker[1]}${REMOVED_MESSAGE_TEXT}`;
    return next === text ? { value: text, changed: false } : { value: next, changed: true };
  }
  const untrustedHeader = UNTRUSTED_HEADER_PREFIX_RE.exec(text);
  if (untrustedHeader?.[1] && text.slice(untrustedHeader[1].length).trim() === needle) {
    const next = `${untrustedHeader[1]}${REMOVED_MESSAGE_TEXT}`;
    return next === text ? { value: text, changed: false } : { value: next, changed: true };
  }
  if (needle.length < MIN_UNTAGGED_INLINE_SCRUB_CHARS) {
    return { value: text, changed: false };
  }
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const boundedRe = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "gu");
  const next = text.replace(boundedRe, REMOVED_MESSAGE_TEXT);
  return next !== text ? { value: next, changed: true } : { value: text, changed: false };
}

/** For short deleted messages (< 16 chars), scrub only text blocks whose full (or speaker-prefixed) body equals `needle`. */
function scrubShortTextBlocks(
  content: readonly unknown[],
  needle: string,
): { value: unknown[]; changed: boolean } {
  let changed = false;
  const next = content.map((block) => {
    if (typeof block !== "object" || block === null) return block;
    const rec = block as Record<string, unknown>;
    if (rec.type !== "text" || typeof rec.text !== "string") return block;
    const res = scrubUntaggedText(rec.text, needle);
    if (!res.changed) return block;
    changed = true;
    return { ...rec, text: res.value };
  });
  return changed ? { value: next, changed: true } : { value: content as unknown[], changed: false };
}

function scrubArchivedBlock(block: unknown, needle: string): { value: unknown; changed: boolean } {
  if (typeof block === "string") return scrubUntaggedText(block, needle);
  if (typeof block !== "object" || block === null) return { value: block, changed: false };
  if (Array.isArray(block)) {
    let changed = false;
    const out = block.map((item) => {
      const res = scrubArchivedBlock(item, needle);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: out, changed: true } : { value: block, changed: false };
  }
  const rec = block as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...rec };
  for (const field of ["text", "content", "title"] as const) {
    if (typeof rec[field] === "string") {
      const res = scrubUntaggedText(rec[field], needle);
      if (res.changed) {
        next[field] = res.value;
        changed = true;
      }
    }
  }
  if (Array.isArray(rec.texts)) {
    const res = scrubArchivedBlock(rec.texts, needle);
    if (res.changed) {
      next.texts = res.value;
      changed = true;
    }
  }
  if (Array.isArray(rec.searchResults)) {
    const res = scrubArchivedBlock(rec.searchResults, needle);
    if (res.changed) {
      next.searchResults = res.value;
      changed = true;
    }
  }
  return changed ? { value: next, changed: true } : { value: block, changed: false };
}

/**
 * Where a retracted or deleted post's text was copied, it goes in that change's commit: the excerpt of its notices,
 * the summary of the routine run it answered, and any lossless compaction archives containing it. Bringing the post
 * back doesn't bring them back. Returns the notices to send again.
 */
export async function forgetMessageText(
  q: Db | Tx,
  msg: { id: string; workspaceId: string; channelId?: string | null; body?: string | null },
) {
  return q.transaction(async (tx) => {
    // Lock the message row first (no-op when already held FOR NO KEY UPDATE by deleteMessage /
    // message_posted.undo), BEFORE updating `runs` or acquiring the channel advisory lock. This keeps
    // the global lock order `messages -> runs` consistent with `postMessage` and `messages -> channel
    // advisory -> thread_compaction_archives` consistent with `archiveCompactedSpan` (deadlock-free).
    let channelId = msg.channelId ?? null;
    let body = msg.body ?? null;
    const [existing] = await tx
      .select({ channelId: messages.channelId, body: messages.body })
      .from(messages)
      .where(and(eq(messages.id, msg.id), eq(messages.workspaceId, msg.workspaceId)))
      .for("share");
    if (channelId === null) channelId = existing?.channelId ?? null;
    if (body === null) body = existing?.body ?? null;
    await tx
      .update(schema.routineExecutions)
      .set({ summary: null })
      .where(eq(schema.routineExecutions.messageId, msg.id));
    // A run started from it summed it up in its title.
    await tx.update(schema.runs).set({ what: "" }).where(eq(schema.runs.sourceMessageId, msg.id));
    await lockCompactionChannels(tx, [channelId]);
    const needle = body?.trim() ?? "";
    const archives = await tx
      .select({
        id: schema.threadCompactionArchives.id,
        summary: schema.threadCompactionArchives.summary,
        entriesJson: schema.threadCompactionArchives.entriesJson,
      })
      .from(schema.threadCompactionArchives)
      .where(
        and(
          eq(schema.threadCompactionArchives.workspaceId, msg.workspaceId),
          channelId
            ? or(
                eq(schema.threadCompactionArchives.channelId, channelId),
                eq(schema.threadCompactionArchives.sourceChannelId, channelId),
              )
            : undefined,
        ),
      )
      .orderBy(asc(schema.threadCompactionArchives.id))
      .for("update");
    for (const archive of archives) {
      let dirty = false;
      const nextEntries = archive.entriesJson.map((entry) => {
        if (entry.sourceMessageId === msg.id) {
          if (isAlreadyScrubbedEntry(entry.content)) return entry;
          dirty = true;
          return { ...entry, content: [{ type: "text", text: REMOVED_MESSAGE_TEXT }] };
        }
        let matchedBlockSource = false;
        let blockChanged = false;
        const scrubbedBlocks = entry.content.map((block) => {
          if (typeof block !== "object" || block === null) return block;
          const rec = block as Record<string, unknown>;
          const ids = Array.isArray(rec.sourceMessageIds) ? rec.sourceMessageIds : null;
          if (!ids?.includes(msg.id)) return block;
          matchedBlockSource = true;
          const hasUnscrubbedContent =
            typeof rec.content === "string" && rec.content !== REMOVED_MESSAGE_TEXT;
          const hasUnscrubbedText = typeof rec.text === "string" && rec.text !== REMOVED_MESSAGE_TEXT;
          const hasSearchResults = Array.isArray(rec.searchResults) && rec.searchResults.length > 0;
          if (!hasUnscrubbedContent && !hasUnscrubbedText && !hasSearchResults) return block;
          blockChanged = true;
          const { searchResults: _sr, ...rest } = rec;
          return {
            ...rest,
            ...(typeof rec.content === "string" ? { content: REMOVED_MESSAGE_TEXT } : {}),
            ...(typeof rec.text === "string" ? { text: REMOVED_MESSAGE_TEXT } : {}),
          };
        });
        if (matchedBlockSource) {
          if (blockChanged) {
            dirty = true;
            return { ...entry, content: scrubbedBlocks };
          }
          return entry;
        }
        if (entry.sourceMessageIds?.includes(msg.id)) {
          if (isAlreadyScrubbedEntry(entry.content)) return entry;
          dirty = true;
          return { ...entry, content: [{ type: "text", text: REMOVED_MESSAGE_TEXT }] };
        }
        if (!entry.sourceMessageId && needle) {
          if (isAlreadyScrubbedEntry(entry.content)) return entry;
          if (needle.length < MIN_UNTAGGED_INLINE_SCRUB_CHARS) {
            const scrubbedTextOnly = scrubShortTextBlocks(entry.content, needle);
            if (scrubbedTextOnly.changed) {
              dirty = true;
              return { ...entry, content: scrubbedTextOnly.value };
            }
          } else {
            const scrubbed = scrubArchivedBlock(entry.content, needle);
            if (scrubbed.changed) {
              dirty = true;
              return { ...entry, content: scrubbed.value as unknown[] };
            }
          }
        }
        return entry;
      });
      const scrubbedSummary = needle
        ? scrubUntaggedText(archive.summary, needle)
        : { value: archive.summary, changed: false };
      if (scrubbedSummary.changed) dirty = true;
      if (dirty) {
        await tx
          .update(schema.threadCompactionArchives)
          .set({ entriesJson: nextEntries, summary: scrubbedSummary.value })
          .where(eq(schema.threadCompactionArchives.id, archive.id));
      }
    }
    return tx
      .update(schema.notifications)
      .set({ latest: sql`${schema.notifications.latest} - 'text' - 'quote'` })
      .where(
        and(
          eq(schema.notifications.workspaceId, msg.workspaceId),
          sql`${schema.notifications.source} ->> 'messageId' = ${msg.id}`,
        ),
      )
      .returning();
  });
}

/**
 * The message again, as it is now, and the messages of its channel that quote it: a retracted or deleted post's
 * excerpt goes from their quote too, and a redone one comes back. A thread root also tells its thread changed: a
 * top-level root goes out with no `threadId`, and the thread lists that show its opening text read it again.
 */
export async function republishMessage(deps: AppDeps, messageId: string) {
  const [row] = await deps.db.select().from(messages).where(eq(messages.id, messageId));
  if (!row) return;
  const quoting = await deps.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channelId, row.channelId),
        sql`${messages.meta} -> 'replyTo' ->> 'messageId' = ${messageId}`,
      ),
    );
  for (const message of await hydrate(deps.db, [row, ...quoting]))
    deps.hub.toChannel(row.channelId, { type: "message.posted", message });
  await publishThread(deps, row.id);
}

/** Messages in the API format, with reactions, memories and receipts; their tokens only for `seesSpend`. */
/**
 * `viewerId`: who reads. A posted draft whose run is still closed names the run only to its requester (who can open
 * it); everyone else, and every shared read, gets no run.
 */
export async function hydrate(
  db: Db,
  rows: MessageRow[],
  seesSpend = false,
  viewerId: string | null = null,
): Promise<Message[]> {
  const ids = rows.map((r) => r.id);
  const [reactions, mems, receipts, actions, gone, unquoted, closed] = await Promise.all([
    reactionsFor(db, ids),
    memoriesFor(db, ids),
    receiptsFor(db, ids),
    actionsFor(db, ids),
    goneFiles(db, rows),
    retractedQuotes(db, rows),
    closedDraftRuns(
      db,
      rows.flatMap((r) => (r.runId ? [r.runId] : [])),
    ),
  ]);
  return rows.map((r) => {
    let message = toMessage(r, {
      reactions: reactions.get(r.id),
      memories: mems.get(r.id),
      receipts: receipts.get(r.id),
      actions: actions.get(r.id),
      seesSpend,
    });
    // A posted draft whose run is still closed (a sibling draft pending, discarded or edited) names it only to its
    // requester.
    if (message.runId && closed.has(message.runId) && closed.get(message.runId) !== viewerId)
      message = { ...message, runId: null };
    const quote = message.meta.replyTo;
    if (quote && unquoted.has(quote.messageId))
      message = { ...message, meta: { ...message.meta, replyTo: { ...quote, excerpt: "" } } };
    const refs = message.meta.files;
    if (!refs?.some((a) => gone.has(a.id))) return message;
    return {
      ...message,
      meta: { ...message.meta, files: refs.map((a) => ({ ...a, deleted: gone.has(a.id) })) },
    };
  });
}

export async function hydrateOne(db: Db, row: MessageRow, viewerId: string | null = null): Promise<Message> {
  const [message] = await hydrate(db, [row], false, viewerId);
  if (!message) throw new Error("hydrate returned nothing");
  return message;
}

export async function messageInWorkspace(
  db: Db,
  workspaceId: string,
  messageId: string,
): Promise<MessageRow | null> {
  const [row] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.workspaceId, workspaceId)));
  return row ?? null;
}

/** The channel's "#name", or "DM". For the origin of memories. */
export async function channelNameOf(db: Db, channelId: string): Promise<string> {
  const [row] = await db
    .select({ name: schema.channels.name, kind: schema.channels.kind })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId));
  return row?.kind === "channel" ? `#${row.name}` : "DM";
}

/** The display name of an author, person or agent. */
export async function actorName(db: Db, workspaceId: string, actor: ActorRef): Promise<string> {
  if (actor.type === "person") {
    const [row] = await db
      .select({ name: users.name })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, actor.id)));
    return row?.name ?? "";
  }
  const [row] = await db
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, actor.id)));
  return row?.name ?? "";
}

export interface PostMessageInput {
  workspaceId: string;
  channel: ChannelRow;
  author: ActorRef;
  body: string;
  /** Id generated by the client: the same clientId returns the same message (safe resend). */
  clientId: string | null;
  threadId?: string | null;
  replyTo?: string | null;
  meta?: MessageMeta;
  runId?: string | null;
  usage?: MessageRow["usage"];
  /** The caller's part of the post (a person's join and routing): see `PostEffects`. */
  then?: PostEffects;
  /**
   * Checked in the insert's transaction, before the row goes in: it throws to refuse the post (a draft
   * discarded meanwhile). A resend of a message already written doesn't run it.
   */
  guard?: (tx: Tx) => Promise<void>;
  /** Written in the insert's transaction, after the row: what points at the message exists with it or not at all. */
  linked?: (tx: Tx, row: MessageRow) => Promise<void>;
  /**
   * Called synchronously right after the insert (and `linked` / `countReply`) commits, before post-commit
   * effects (`settlePost`) run. Lets callers distinguish a post-commit effect error from a rolled-back insert.
   */
  onCommitted?: (row: MessageRow) => void;
  /** Outside text (a connector's result): an `@name` in it is neither a mention nor a notice. */
  mentions?: boolean;
}

/**
 * The caller's part of a post, run after the post's own effects. A resend of the clientId runs it again while
 * the post isn't settled (a first request that failed before or inside it); once it resolves, the post is, unless
 * it resolves false (a part that failed without failing the request, like a person's routing).
 */
export type PostEffects = (message: Message) => Promise<boolean | undefined>;

export interface PostedMessage {
  message: Message;
  created: boolean;
}

export async function postMessage(deps: AppDeps, input: PostMessageInput): Promise<PostedMessage> {
  const { db } = deps;
  const { workspaceId, channel, author } = input;
  if (input.clientId) {
    const existing = await byClientId(db, channel.id, author.id, input.clientId);
    if (existing) return { message: await resumePost(deps, existing, channel, input.then), created: false };
  }

  let root: MessageRow | null = null;
  if (input.threadId) {
    root = await messageInWorkspace(db, workspaceId, input.threadId);
    if (!root || root.channelId !== channel.id || root.threadId !== null) {
      throw badRequest("Thread not found in this channel", { field: "threadId" });
    }
  }

  const meta: MessageMeta = { ...(input.meta ?? {}) };
  if (input.replyTo) meta.replyTo = await replyRef(db, workspaceId, channel.id, input.replyTo);

  const { agentMentionIds, mentionedUserIds } =
    input.mentions === false
      ? { agentMentionIds: [], mentionedUserIds: [] }
      : await mentionsOf(db, workspaceId, input.body, author);

  let row: MessageRow;
  try {
    const insert = async (q: Db | Tx) => {
      const [inserted] = await q
        .insert(messages)
        .values({
          id: newId("msg"),
          workspaceId,
          channelId: channel.id,
          threadId: root?.id ?? null,
          authorKind: author.type,
          authorId: author.id,
          body: input.body,
          meta,
          clientId: input.clientId,
          runId: input.runId ?? null,
          agentMentionIds,
          mentionedUserIds,
          usage: input.usage ?? null,
          effectsPending: true,
        })
        .returning();
      if (!inserted) throw new Error("insert returned nothing");
      return inserted;
    };
    const thread = root;
    const { guard, linked } = input;
    // A reply's count on the root goes in with the reply: the one effect that isn't safe to run twice.
    // Lock the thread starter row BEFORE `guard` / `linked` (which may lock `runs`) so the lock order
    // `messages(starter) -> runs(run)` matches `deleteMessage` -> `forgetMessageText` (deadlock-free).
    // Any throw in `guard` / `insert` / `linked` rolls back `countReply` atomically.
    row =
      thread || guard || linked
        ? await db.transaction(async (tx) => {
            if (thread) await countReply(tx, thread, deps.now());
            await guard?.(tx);
            const inserted = await insert(tx);
            await linked?.(tx, inserted);
            return inserted;
          })
        : await insert(db);
  } catch (err) {
    // Two sends of the same clientId at once: the unique index picks one and the other returns it.
    if (input.clientId && isUniqueViolation(err)) {
      const existing = await byClientId(db, channel.id, author.id, input.clientId);
      if (existing) return { message: await resumePost(deps, existing, channel, input.then), created: false };
    }
    throw err;
  }
  input.onCommitted?.(row);
  // The answer is what went out: a quote whose message was deleted meanwhile is blank in it too.
  const settled = await settlePost(deps, row, channel, root, input.then);
  return { message: settled ?? toMessage(row), created: true };
}

/** How long an agent's post may stay unsettled before a tick runs its effects (one settling now isn't raced). */
const UNSETTLED_AGENT_POST_MS = 60_000;
/** A post whose effects failed again waits this long (doubling, up to an hour) before the next try. */
const RESUME_BACKOFF_MS = 60_000;
/** Posts whose resume failed, and when each may be tried again: they don't hold back the ones after them. */
const resumeBackoff = new Map<string, { at: number; wait: number }>();

/**
 * Agent posts whose effects a failure left undone (a draft's post whose retry failed too): nobody resends them, so
 * the tick runs their effects. Only agents' posts: a person's carries its routing, which only its resend runs.
 */
export async function resumeUnsettledAgentPosts(deps: AppDeps, limit = 20): Promise<void> {
  const now = deps.now().getTime();
  const cutoff = new Date(now - UNSETTLED_AGENT_POST_MS);
  const waiting = [...resumeBackoff].filter(([, b]) => b.at > now).map(([id]) => id);
  const rows = await deps.db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.effectsPending, true),
        eq(messages.authorKind, "agent"),
        isNull(messages.deletedAt),
        lte(messages.createdAt, cutoff),
        waiting.length > 0 ? notInArray(messages.id, waiting) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(limit);
  for (const row of rows) {
    const [channel] = await deps.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, row.channelId));
    if (!channel) continue;
    try {
      await resumePost(deps, row, channel);
      resumeBackoff.delete(row.id);
    } catch (err) {
      const wait = Math.min((resumeBackoff.get(row.id)?.wait ?? RESUME_BACKOFF_MS / 2) * 2, 3_600_000);
      resumeBackoff.set(row.id, { at: deps.now().getTime() + wait, wait });
      log.warn("message.resume_failed", { messageId: row.id, retryInMs: wait, err: String(err) });
    }
  }
  for (const [id, b] of resumeBackoff) if (b.at <= now - 24 * 3_600_000) resumeBackoff.delete(id);
  for (const [id, p] of settleProgress) if (p.at <= now - 24 * 3_600_000) settleProgress.delete(id);
}

/** Posts settling in this process now: a resend that comes meanwhile leaves them to the request that posted. */
const settling = new Map<string, Promise<Message | null>>();

interface SettleProgress {
  broadcasted?: boolean;
  unreadAnnounced?: boolean;
  threadTouched?: boolean;
  notified?: boolean;
  at: number;
}

/**
 * Per-post monotonic progress for in-flight / retrying `settlePost` calls so a failure after
 * `message.posted` (for example on `UPDATE messages SET effects_pending = false`) finishes the
 * remaining effects on retry without broadcasting a duplicate `message.posted` or duplicating notices.
 */
const settleProgress = new Map<string, SettleProgress>();

/**
 * A resend of a post already written: what the first request left undone runs now (it failed, or the server fell
 * in the middle). A request still at it is waited for, and its failure leaves the work to this one. Returns the
 * message as it is.
 */
export async function resumePost(
  deps: AppDeps,
  row: MessageRow,
  channel: ChannelRow,
  then?: PostEffects,
): Promise<Message> {
  await settling.get(row.id)?.catch(() => {});
  if (row.effectsPending) {
    const root = row.threadId ? await messageInWorkspace(deps.db, row.workspaceId, row.threadId) : null;
    await settlePost(deps, row, channel, root, then, row.createdAt);
  } else {
    settleProgress.delete(row.id);
  }
  // A draft's post answers its requester, who still has its closed run.
  return hydrateOne(deps.db, row, metaOf(row).draft?.by ?? null);
}

/**
 * The post's effects, then the caller's; the post is settled once they all ran. One settle per post at a time: a
 * resend joins the one under way, and each settle reads the post again right before it goes out (another may
 * have just finished it, or a delete come). Each effect records progress in `settleProgress` once it finishes so
 * a retry after a later failure (like `effectsPending = false`) finishes the remaining work without repeating
 * `message.posted` or notices. `at` is the reply's time for the thread (the post's own, on a resend).
 */
function settlePost(
  deps: AppDeps,
  posted: MessageRow,
  channel: ChannelRow,
  root: MessageRow | null,
  then: PostEffects | undefined,
  resent: Date | null = null,
): Promise<Message | null> {
  const running = settling.get(posted.id);
  if (running) return running;
  const work = (async () => {
    const progress: SettleProgress = settleProgress.get(posted.id) ?? { at: deps.now().getTime() };
    progress.at = deps.now().getTime();
    settleProgress.set(posted.id, progress);
    const author = { type: posted.authorKind, id: posted.authorId };
    await reindex(deps, { kind: "message", id: posted.id });
    // A draft whose run is still closed goes to the channel without the run, and to its requester with it.
    const closed =
      posted.runId && metaOf(posted).draft ? await closedDraftRuns(deps.db, [posted.runId]) : null;
    // The post as it is now, held while it goes out: a delete waits for these frames, and one that came first (or
    // another settle that finished) leaves nothing to send. An edit since goes out as it is.
    const sent = await deps.db.transaction(async (tx) => {
      const [row] = await tx.select().from(messages).where(eq(messages.id, posted.id)).for("share");
      if (!row?.effectsPending || row.deletedAt) return null;
      const message = await withLiveQuote(tx, toMessage(row));
      if (!progress.broadcasted) {
        const requester = message.runId ? closed?.get(message.runId) : undefined;
        if (requester) {
          deps.hub.toChannel(
            channel.id,
            { type: "message.posted", message: { ...message, runId: null } },
            { exceptUserId: requester },
          );
          deps.hub.toUser(row.workspaceId, requester, { type: "message.posted", message });
        } else deps.hub.toChannel(channel.id, { type: "message.posted", message });
        progress.broadcasted = true;
      }
      return { row, message };
    });
    if (!sent) {
      settleProgress.delete(posted.id);
      return null;
    }
    const { row, message } = sent;
    if (!row.threadId && !progress.unreadAnnounced) {
      await announceUnread(deps, channel.id, author);
      progress.unreadAnnounced = true;
    }
    if (root && !progress.threadTouched) {
      await touchThread(deps, { root, reply: row, author, at: resent ?? deps.now() });
      progress.threadTouched = true;
    }
    if (!progress.notified) {
      await notifyForMessage(deps, { row, channel, author });
      progress.notified = true;
    }
    if ((await then?.(message)) === false) return message;
    await deps.db.update(messages).set({ effectsPending: false }).where(eq(messages.id, row.id));
    settleProgress.delete(row.id);
    return message;
  })().finally(() => {
    if (settling.get(posted.id) === work) settling.delete(posted.id);
  });
  settling.set(posted.id, work);
  return work;
}

/**
 * The message with its quote blank when the quoted message is gone, deleted or retracted. The quoted row is held
 * FOR SHARE until `tx` ends: its delete waits for what goes out in `tx`, then republishes the quote blank.
 */
async function withLiveQuote(tx: Tx, message: Message): Promise<Message> {
  const quote = message.meta.replyTo;
  if (!quote) return message;
  const [source] = await tx
    .select({ deletedAt: messages.deletedAt, meta: messages.meta })
    .from(messages)
    .where(eq(messages.id, quote.messageId))
    .for("share");
  if (source && !source.deletedAt && !isRetracted(source)) return message;
  return { ...message, meta: { ...message.meta, replyTo: { ...quote, excerpt: "" } } };
}

/**
 * `message.posted` only reaches whoever has the channel open (subscribed). The other members get
 * `channel.unread` so the sidebar fetches the counter again; without it the counter stood still until the poll.
 */
async function announceUnread(deps: AppDeps, channelId: string, author: { type: string; id: string }) {
  const people = await deps.db
    .select({ id: schema.channelMemberships.memberId, workspaceId: schema.channels.workspaceId })
    .from(schema.channelMemberships)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.channelMemberships.channelId))
    .where(
      and(
        eq(schema.channelMemberships.channelId, channelId),
        eq(schema.channelMemberships.memberType, "person"),
      ),
    );
  for (const p of people)
    if (!(author.type === "person" && author.id === p.id))
      deps.hub.toUser(p.workspaceId, p.id, { type: "channel.unread", channelId });
}

/** The message this author already posted in the channel with this clientId (a resend), if any. */
export async function byClientId(db: Db, channelId: string, authorId: string, clientId: string) {
  const [row] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channelId, channelId),
        eq(messages.authorId, authorId),
        eq(messages.clientId, clientId),
      ),
    );
  return row ?? null;
}

async function replyRef(
  db: Db,
  workspaceId: string,
  channelId: string,
  messageId: string,
): Promise<ReplyRef> {
  const target = await messageInWorkspace(db, workspaceId, messageId);
  if (!target || target.channelId !== channelId) {
    throw badRequest("Quoted message not found in this channel", { field: "replyTo" });
  }
  const author = { type: target.authorKind, id: target.authorId };
  return {
    messageId: target.id,
    threadId: target.threadId,
    author,
    authorName: await actorName(db, workspaceId, author),
    excerpt: excerpt(shownBody(target)),
  };
}

/** A thread reply: counts on the root, creates the thread state if missing and follows who took part. */
/** The root's reply count and last reply, in the reply's own transaction. */
async function countReply(tx: Tx, root: MessageRow, at: Date) {
  await tx
    .update(messages)
    .set({
      replyCount: sql`${messages.replyCount} + 1`,
      lastReplyAt: sql`greatest(${messages.lastReplyAt}, ${at.toISOString()}::timestamptz)`,
    })
    .where(eq(messages.id, root.id));
}

/** The thread's state for a new reply: every step is safe to run again (a resend that settles the reply). */
async function touchThread(
  deps: AppDeps,
  input: { root: MessageRow; reply: MessageRow; author: ActorRef; at: Date },
) {
  const { db } = deps;
  const { root, reply, author, at } = input;
  const atSql = sql`${at.toISOString()}::timestamptz`;
  await ensureThread(db, { root, by: author, at });
  // One statement each, and only forward: two replies at once leave the later one (in the page's order, created
  // at then id) as the last message, whichever update lands last.
  await db
    .update(threads)
    .set({
      firstReplyAt: sql`coalesce(${threads.firstReplyAt}, ${atSql})`,
      lastTouchedAt: sql`greatest(${threads.lastTouchedAt}, ${atSql})`,
      // Both times as stored (microseconds): the reply's JS date has only milliseconds.
      lastMessageId: sql`case when coalesce((
          select (l.created_at, l.id) < (r.created_at, r.id)
          from ${messages} l, ${messages} r where l.id = ${threads.lastMessageId} and r.id = ${reply.id}
        ), true) then ${reply.id} else ${threads.lastMessageId} end`,
    })
    .where(eq(threads.id, root.id));
  const followers = [author, { type: root.authorKind, id: root.authorId }].filter((a) => a.type === "person");
  for (const f of followers) {
    await db
      .insert(threadSubscriptions)
      .values({ threadId: root.id, userId: f.id, following: true, updatedAt: at })
      .onConflictDoNothing();
  }
  await publishThread(deps, root.id);
}

/**
 * Creates the thread's state row if it doesn't exist yet, and says whether it did. The root must be a top-level
 * message. An existing thread is never touched: its title, state and opener stay.
 */
export async function ensureThread(
  db: Db,
  input: { root: MessageRow; by: ActorRef; at: Date; title?: string },
): Promise<boolean> {
  const { root, by, at } = input;
  const created = await db
    .insert(threads)
    .values({
      id: root.id,
      workspaceId: root.workspaceId,
      channelId: root.channelId,
      title: input.title ?? "",
      createdByType: by.type,
      createdById: by.id,
      lastTouchedAt: at,
      firstReplyAt: input.title === undefined ? at : null,
    })
    .onConflictDoNothing()
    .returning({ id: threads.id });
  return created.length > 0;
}

/**
 * The channel's own conversation: its top-level messages, without a routine test's opener. A test lives in a thread
 * of its own (its opener is that thread's root), so neither the feed nor a run outside that thread reads the draft.
 */
export const inMainFeed = sql`(${messages.threadId} is null and (${messages.meta}->'routine'->>'test') is distinct from 'true')`;

/** A channel's messages, in posting order. `before` is the id of the message used as the cursor. */
export async function listMessages(
  db: Db,
  input: { channelId: string; threadId?: string; before?: string; limit: number },
): Promise<MessageRow[]> {
  const where = [eq(messages.channelId, input.channelId)];
  where.push(input.threadId ? eq(messages.threadId, input.threadId) : inMainFeed);
  if (!input.threadId) {
    where.push(sql`not exists (
      select 1 from ${threads} t where t.id = ${messages.id} and t.source_channel_id is not null)`);
  }
  if (input.before) {
    const [cursor] = await db
      .select({ createdAt: messages.createdAt, id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, input.before), eq(messages.channelId, input.channelId)));
    if (!cursor) throw badRequest("Unknown cursor", { field: "before" });
    where.push(
      sql`(${messages.createdAt}, ${messages.id}) < (select created_at, id from messages where id = ${cursor.id})`,
    );
  }
  const rows = await db
    .select()
    .from(messages)
    .where(and(...where))
    .orderBy(sql`${messages.createdAt} desc, ${messages.id} desc`)
    .limit(input.limit);
  return rows.reverse();
}

/** Agents and people mentioned in the text (the author left out). */
async function mentionsOf(db: Db, workspaceId: string, body: string, author: ActorRef) {
  const handles = parseMentions(body);
  if (!handles.length) return { agentMentionIds: [], mentionedUserIds: [] };
  const agentMentionIds = (
    await db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(eq(agents.workspaceId, workspaceId), inArray(agents.handle, handles), isNull(agents.archivedAt)),
      )
  )
    .map((r) => r.id)
    .filter((id) => !(author.type === "agent" && id === author.id));
  const mentionedUserIds = (
    await db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), inArray(members.handle, handles)))
  )
    .map((r) => r.userId)
    .filter((id) => !(author.type === "person" && id === author.id));
  return { agentMentionIds, mentionedUserIds };
}

/**
 * Edits the text of one's own message. Only the text changes: it doesn't route to an agent, doesn't notify anyone
 * again and doesn't redo what the message already set off; a new request is a new message. A run that hasn't read
 * the message yet (it waits in the run's queue) reads the new text.
 */
export async function editMessage(
  deps: AppDeps,
  me: WorkspaceMember,
  row: MessageRow,
  body: string,
): Promise<Message> {
  const { db } = deps;
  if (row.authorKind !== "person" || row.authorId !== me.userId)
    throw forbidden("Only who wrote the message can edit it");
  if (row.deletedAt) throw conflict("message.deleted", "This message was deleted");
  const text = body.trim();
  if (!text && !metaOf(row).files?.length) throw badRequest("Message is empty", { field: "body" });
  // Only once the edit is the author's and valid: a refused one joins no one to the channel.
  await writableChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId });
  if (text === row.body) return hydrateOne(db, row);
  const mentions = await mentionsOf(db, row.workspaceId, text, { type: "person", id: me.userId });
  const [updated] = await db
    .update(messages)
    .set({ body: text, editedAt: deps.now(), ...mentions })
    .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
    .returning();
  if (!updated) throw conflict("message.deleted", "This message was deleted");
  await reindex(deps, { kind: "message", id: row.id });
  deps.runtime.messageChanged(updated);
  const message = await hydrateOne(db, updated);
  // Held while it goes out, with its quote: a delete of either waits for this frame, and one that came first
  // leaves nothing to send (the message) or a blank quote (the quoted one). The answer is what went out.
  const sent = await db.transaction(async (tx) => {
    const [now] = await tx
      .select({ deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.id, row.id))
      .for("share");
    if (!now || now.deletedAt) return null;
    const out = await withLiveQuote(tx, message);
    deps.hub.toChannel(row.channelId, { type: "message.updated", message: out });
    return out;
  });
  if (!sent) throw conflict("message.deleted", "This message was deleted");
  return sent;
}

/**
 * Deletes the message: its author or an admin. The "message deleted" mark stays in its place (the thread and its
 * replies stay); the text, files, quote, mentions, reactions and pin go, and search stops finding it. A run that
 * already read the message carries on; one that hasn't doesn't read it.
 */
export async function deleteMessage(deps: AppDeps, me: WorkspaceMember, row: MessageRow): Promise<void> {
  const { db } = deps;
  const own = row.authorKind === "person" && row.authorId === me.userId;
  if (!own && !can(me.role, "configure"))
    throw forbidden("Only who wrote the message or an admin can delete it");
  const { files: _files, replyTo: _quote, ...meta } = metaOf(row);
  const gone = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(messages)
      .set({
        body: "",
        meta,
        agentMentionIds: [],
        mentionedUserIds: [],
        deletedAt: deps.now(),
        deletedBy: me.userId,
        // A deleted message's effects never run (a pending resume would publish it again).
        effectsPending: false,
      })
      .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
      .returning();
    if (!updated) return null;
    // Waiting for an agent's run to end, it no longer waits: no run takes it, and its receipt says so.
    await tx
      .update(messageDispatches)
      .set({ state: "handled", status: "canceled" })
      .where(and(eq(messageDispatches.messageId, row.id), eq(messageDispatches.state, "queued")));
    await tx.delete(emojiReactions).where(eq(emojiReactions.messageId, row.id));
    await tx.delete(pins).where(eq(pins.messageId, row.id));
    await unindex(tx, deps, { kind: "message", id: row.id });
    // Pass the pre-deletion body so untagged legacy archive entries / tool snippets are scrubbed too.
    return {
      updated,
      notices: await forgetMessageText(tx, {
        id: updated.id,
        workspaceId: updated.workspaceId,
        channelId: updated.channelId,
        body: row.body,
      }),
    };
  });
  // Already deleted (a repeat after effects failed, or a delete that came first): the delete stays as it is, and
  // what comes after it runs again, so a repeat finishes what a failure left undone.
  if (gone) deps.runtime.messageChanged(gone.updated);
  const notices = gone?.notices ?? (await forgetMessageText(db, row));
  deps.hub.toChannel(row.channelId, {
    type: "message.deleted",
    messageId: row.id,
    channelId: row.channelId,
    threadId: row.threadId,
  });
  // The replies that quote it and the thread lists read it again; its notices lose the text.
  await republishMessage(deps, row.id);
  await publishNotifications(deps, notices);
}
