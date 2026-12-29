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
import { parseMentions } from "@vanr/core/text";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { type ChannelRow, writableChannel } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { isUniqueViolation } from "./db-errors";
import { badRequest, conflict, forbidden } from "./http";
import { log } from "./logger";
import { publishNotifications } from "./notify/notifications";
import { notifyForMessage } from "./notify/sources";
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
  seesSpend?: boolean;
}

const noReceipts = (): MessageReceipts => ({ viewedBy: [], claimedBy: [], handled: [] });

const metaOf = (row: MessageRow): MessageMeta => row.meta as MessageMeta;

export const isRetracted = (row: Pick<MessageRow, "meta">): boolean =>
  (row.meta as MessageMeta).retracted !== undefined;

export const shownBody = (row: Pick<MessageRow, "body" | "meta">): string =>
  isRetracted(row) ? "" : row.body;

function retractedMeta(meta: MessageMeta): MessageMeta {
  const kept: MessageMeta = { retracted: meta.retracted };
  if (meta.isThreadRoot !== undefined) kept.isThreadRoot = meta.isThreadRoot;
  if (meta.spawnsThread !== undefined) kept.spawnsThread = meta.spawnsThread;
  return kept;
}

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

export async function receiptsFor(db: Db, messageIds: string[]): Promise<Map<string, MessageReceipts>> {
  const out = new Map<string, MessageReceipts>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select()
    .from(messageDispatches)
    .where(inArray(messageDispatches.messageId, messageIds))
    .orderBy(asc(messageDispatches.at));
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
      rec.interruptedBy = [...(rec.interruptedBy ?? []), r.agentId];
    }
  }
  return out;
}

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

/** Scrubs exact/speaker-prefixed matches at any length, and word-bounded matches at >= 16 chars. */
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

/** Scrubs retracted/deleted text from notices, run titles, and compaction archives in the same commit. */
export async function forgetMessageText(
  q: Db | Tx,
  msg: { id: string; workspaceId: string; channelId?: string | null; body?: string | null },
) {
  return q.transaction(async (tx) => {
    // Lock order: messages -> runs and messages -> channel advisory -> thread_compaction_archives.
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

export async function channelNameOf(db: Db, channelId: string): Promise<string> {
  const [row] = await db
    .select({ name: schema.channels.name, kind: schema.channels.kind })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId));
  return row?.kind === "channel" ? `#${row.name}` : "DM";
}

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
  clientId: string | null;
  threadId?: string | null;
  replyTo?: string | null;
  meta?: MessageMeta;
  runId?: string | null;
  usage?: MessageRow["usage"];
  then?: PostEffects;
  guard?: (tx: Tx) => Promise<void>;
  linked?: (tx: Tx, row: MessageRow) => Promise<void>;
  onCommitted?: (row: MessageRow) => void;
  mentions?: boolean;
}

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
    // Lock starter row before guard/linked so lock order stays messages(starter) -> runs(run).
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
    if (input.clientId && isUniqueViolation(err)) {
      const existing = await byClientId(db, channel.id, author.id, input.clientId);
      if (existing) return { message: await resumePost(deps, existing, channel, input.then), created: false };
    }
    throw err;
  }
  input.onCommitted?.(row);
  const settled = await settlePost(deps, row, channel, root, input.then);
  return { message: settled ?? toMessage(row), created: true };
}

const UNSETTLED_AGENT_POST_MS = 60_000;
const RESUME_BACKOFF_MS = 60_000;
const resumeBackoff = new Map<string, { at: number; wait: number }>();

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

const settling = new Map<string, Promise<Message | null>>();

interface SettleProgress {
  broadcasted?: boolean;
  unreadAnnounced?: boolean;
  threadTouched?: boolean;
  notified?: boolean;
  at: number;
}

/** Tracks completed settle steps so retries finish remaining work without duplicate broadcasts/notices. */
const settleProgress = new Map<string, SettleProgress>();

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
  return hydrateOne(deps.db, row, metaOf(row).draft?.by ?? null);
}

/** One settle per post at a time; tracks progress in `settleProgress` to avoid duplicate broadcasts on retry. */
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
    const closed =
      posted.runId && metaOf(posted).draft ? await closedDraftRuns(deps.db, [posted.runId]) : null;
    // Hold post locked while sending so deletes wait and edits send fresh text.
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

/** Holds quoted row `FOR SHARE` until commit so deletes wait and republish the blanked quote. */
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

async function countReply(tx: Tx, root: MessageRow, at: Date) {
  await tx
    .update(messages)
    .set({
      replyCount: sql`${messages.replyCount} + 1`,
      lastReplyAt: sql`greatest(${messages.lastReplyAt}, ${at.toISOString()}::timestamptz)`,
    })
    .where(eq(messages.id, root.id));
}

async function touchThread(
  deps: AppDeps,
  input: { root: MessageRow; reply: MessageRow; author: ActorRef; at: Date },
) {
  const { db } = deps;
  const { root, reply, author, at } = input;
  const atSql = sql`${at.toISOString()}::timestamptz`;
  await ensureThread(db, { root, by: author, at });
  // Monotonic forward-only update using stored microsecond timestamps.
  await db
    .update(threads)
    .set({
      firstReplyAt: sql`coalesce(${threads.firstReplyAt}, ${atSql})`,
      lastTouchedAt: sql`greatest(${threads.lastTouchedAt}, ${atSql})`,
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

export const inMainFeed = sql`(${messages.threadId} is null and (${messages.meta}->'routine'->>'test') is distinct from 'true')`;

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
  // Lock message and quote during broadcast so concurrent deletes serialize cleanly.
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
        effectsPending: false,
      })
      .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
      .returning();
    if (!updated) return null;
    await tx
      .update(messageDispatches)
      .set({ state: "handled", status: "canceled" })
      .where(and(eq(messageDispatches.messageId, row.id), eq(messageDispatches.state, "queued")));
    await tx.delete(emojiReactions).where(eq(emojiReactions.messageId, row.id));
    await tx.delete(pins).where(eq(pins.messageId, row.id));
    await unindex(tx, deps, { kind: "message", id: row.id });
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
  if (gone) deps.runtime.messageChanged(gone.updated);
  const notices = gone?.notices ?? (await forgetMessageText(db, row));
  deps.hub.toChannel(row.channelId, {
    type: "message.deleted",
    messageId: row.id,
    channelId: row.channelId,
    threadId: row.threadId,
  });
  await republishMessage(deps, row.id);
  await publishNotifications(deps, notices);
}
