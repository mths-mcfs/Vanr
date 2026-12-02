// An agent's draft that only the person who asked sees. The run writes to `agent_drafts` instead of posting
// (runtime.ts, `draftTarget`); here are the reading, the posting and the discarding. Only the draft's person sees it
// (anyone else gets 404), and the state change is atomic: two clicks on "Post" make one message.
//
// The run opens to the channel only once its drafts' messages are written (`messageId`, run-access.ts): a post that
// is slow or fails never shows the run before the message exists.
import type { Message, MessageMeta, ReplyDraft } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import { readableChannel, writableChannel } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { conflict, notFound } from "./http";
import { log } from "./logger";
import { byClientId, hydrateOne, postMessage, resumePost } from "./messages";

const { agentDrafts } = schema;

type DraftRow = typeof agentDrafts.$inferSelect;

export const toDraft = (row: DraftRow): ReplyDraft => ({
  id: row.id,
  channelId: row.channelId,
  threadId: row.threadId,
  agentId: row.agentId,
  runId: row.runId,
  body: row.body,
  createdAt: row.createdAt.toISOString(),
});

/**
 * A draft still to decide: pending, or closed for a post whose message never went in (a click midway, or the process
 * fell before the insert). The second is listed too, so its person can post it again or discard it.
 */
const undecided = or(
  eq(agentDrafts.status, "pending"),
  and(eq(agentDrafts.status, "posted"), isNull(agentDrafts.messageId)),
);

/** The person's undecided drafts in this channel (the channel and its threads), oldest first. */
export async function myDrafts(deps: AppDeps, me: WorkspaceMember, channelId: string): Promise<ReplyDraft[]> {
  const { channel } = await readableChannel(deps.db, {
    workspaceId: me.workspaceId,
    userId: me.userId,
    channelId,
  });
  const rows = await deps.db
    .select()
    .from(agentDrafts)
    .where(and(eq(agentDrafts.channelId, channel.id), eq(agentDrafts.forUserId, me.userId), undecided))
    .orderBy(asc(agentDrafts.createdAt));
  return rows.map(toDraft);
}

/** The person's draft in this workspace; someone else's (or one that doesn't exist) is 404, without saying which. */
async function mine(deps: AppDeps, me: WorkspaceMember, draftId: string): Promise<DraftRow> {
  const [row] = await deps.db
    .select()
    .from(agentDrafts)
    .where(
      and(
        eq(agentDrafts.id, draftId),
        eq(agentDrafts.workspaceId, me.workspaceId),
        eq(agentDrafts.forUserId, me.userId),
      ),
    );
  if (!row) throw notFound("Draft not found");
  return row;
}

const clientIdOf = (row: DraftRow) => `draft:${row.id}`;

const gone = () => conflict("draft.gone", "This draft was already posted or discarded");

/**
 * The draft's decision, once: a post closes a pending draft; a discard also takes one closed for a post whose message
 * never went in (that post's insert then finds the draft discarded and writes nothing). Whoever comes after gets 409.
 */
async function close(deps: AppDeps, row: DraftRow, status: "posted" | "discarded"): Promise<void> {
  const [done] = await deps.db
    .update(agentDrafts)
    .set({ status, decidedAt: deps.now() })
    .where(
      and(eq(agentDrafts.id, row.id), status === "posted" ? eq(agentDrafts.status, "pending") : undecided),
    )
    .returning({ id: agentDrafts.id });
  if (!done) throw gone();
}

/**
 * Posts the draft as the agent's message (with the text the person left). The message says it went through them
 * (`meta.draft`) and whether the text changed. The message and the draft's link to it are one write: once the message
 * exists the draft is posted and its run public. The post's effects (unread counts, notices, search) come after; one
 * that fails doesn't undo the post and runs again apart.
 */
export async function postDraft(
  deps: AppDeps,
  me: WorkspaceMember,
  draftId: string,
  body: string | undefined,
): Promise<Message> {
  const row = await mine(deps, me, draftId);
  const channel = await writableChannel(deps.db, {
    workspaceId: me.workspaceId,
    userId: me.userId,
    channelId: row.channelId,
  });
  // Closed without a message: another click is midway, or the process fell before the insert. It posts again with
  // the same client id, which returns the message if it already went out.
  if (row.status !== "posted" || row.messageId) await close(deps, row, "posted");
  const text = body?.trim() || row.body;
  // Changed before posting: the run stays the person's (`publishedDraftRuns`), so the post doesn't point to it.
  const edited = text !== row.body;
  const link = (q: Pick<typeof deps.db, "update">, messageId: string) =>
    q
      .update(agentDrafts)
      .set({ status: "posted", messageId })
      .where(and(eq(agentDrafts.id, row.id), isNull(agentDrafts.messageId)));
  let message: Message;
  try {
    const posted = await postMessage(deps, {
      workspaceId: me.workspaceId,
      channel,
      author: { type: "agent", id: row.agentId },
      body: text,
      // The same client id: a retry after a failure midway doesn't post twice.
      clientId: clientIdOf(row),
      // The message goes in only while the draft is still being posted: a discard that came first wins.
      guard: async (tx) => {
        const [still] = await tx
          .select({ id: agentDrafts.id })
          .from(agentDrafts)
          .where(and(eq(agentDrafts.id, row.id), eq(agentDrafts.status, "posted")))
          .for("update");
        if (!still) throw gone();
      },
      linked: async (tx, inserted) => {
        await link(tx, inserted.id);
      },
      threadId: row.threadId,
      meta: { ...(row.meta as MessageMeta), draft: { by: me.userId, edited } },
      runId: edited ? undefined : row.runId,
    });
    message = posted.message;
    // A message written before the link was part of its insert: link it now.
    if (!posted.created) await link(deps.db, message.id);
  } catch (err) {
    const written = await byClientId(deps.db, channel.id, row.agentId, clientIdOf(row));
    if (!written) {
      // The message didn't go in: the draft waits again, and its run stays the person's alone.
      await deps.db
        .update(agentDrafts)
        .set({ status: "pending", decidedAt: null })
        .where(
          and(eq(agentDrafts.id, row.id), eq(agentDrafts.status, "posted"), isNull(agentDrafts.messageId)),
        );
      throw err;
    }
    // The message is out and linked; one of its effects failed. The post stands, and the effects run again apart.
    log.warn("draft.post_effects_failed", { draftId: row.id, messageId: written.id, err: String(err) });
    void resumePost(deps, written, channel).catch((again: unknown) =>
      log.error("draft.post_effects_failed_again", { draftId: row.id, err: String(again) }),
    );
    message = await hydrateOne(deps.db, written, me.userId);
  }
  deps.hub.toUser(me.workspaceId, me.userId, {
    type: "draft.updated",
    draftId: row.id,
    channelId: row.channelId,
    status: "posted",
  });
  return message;
}

export async function discardDraft(deps: AppDeps, me: WorkspaceMember, draftId: string): Promise<void> {
  const row = await mine(deps, me, draftId);
  await close(deps, row, "discarded");
  deps.hub.toUser(me.workspaceId, me.userId, {
    type: "draft.updated",
    draftId: row.id,
    channelId: row.channelId,
    status: "discarded",
  });
}
