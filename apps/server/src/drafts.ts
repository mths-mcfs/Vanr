// An agent's draft that only the person who asked sees. The run writes to `agent_drafts` instead of posting
// (runtime.ts, `draftTarget`); here are the reading, the posting and the discarding. Only the draft's person sees it
// (anyone else gets 404), and the state change is atomic: two clicks on "Post" make one message.
//
// The run opens to the channel only once the posted message is written (`messageId`, run-access.ts): a post that
// is slow or fails never shows the run before the message exists.
import type { Message, MessageMeta, ReplyDraft } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import { readableChannel, writableChannel } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { conflict, notFound } from "./http";
import { byClientId, postMessage } from "./messages";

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

/** The person's pending drafts in this channel (the channel and its threads), oldest first. */
export async function myDrafts(deps: AppDeps, me: WorkspaceMember, channelId: string): Promise<ReplyDraft[]> {
  const { channel } = await readableChannel(deps.db, {
    workspaceId: me.workspaceId,
    userId: me.userId,
    channelId,
  });
  const rows = await deps.db
    .select()
    .from(agentDrafts)
    .where(
      and(
        eq(agentDrafts.channelId, channel.id),
        eq(agentDrafts.forUserId, me.userId),
        eq(agentDrafts.status, "pending"),
      ),
    )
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

/** Leaves `pending` once: whoever comes after gets 409 `draft.gone`. */
async function close(deps: AppDeps, row: DraftRow, status: "posted" | "discarded"): Promise<void> {
  const [done] = await deps.db
    .update(agentDrafts)
    .set({ status, decidedAt: deps.now() })
    .where(and(eq(agentDrafts.id, row.id), eq(agentDrafts.status, "pending")))
    .returning({ id: agentDrafts.id });
  if (!done) throw conflict("draft.gone", "This draft was already posted or discarded");
}

/**
 * Posts the draft as the agent's message (with the text the person left). The message says it went through them
 * (`meta.draft`) and whether the text changed.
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
  // Posted without a message: another click is midway, or the process fell between closing and posting. It posts
  // again with the same client id, which returns the message if it already went out.
  if (row.status !== "posted" || row.messageId) await close(deps, row, "posted");
  const text = body?.trim() || row.body;
  let message: Message;
  try {
    ({ message } = await postMessage(deps, {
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
        if (!still) throw conflict("draft.gone", "This draft was already posted or discarded");
      },
      threadId: row.threadId,
      meta: { ...(row.meta as MessageMeta), draft: { by: me.userId, edited: text !== row.body } },
      runId: row.runId,
    }));
  } catch (err) {
    // The message didn't go out: the draft waits again, and its run stays the person's alone.
    await deps.db
      .update(agentDrafts)
      .set({ status: "pending", decidedAt: null })
      .where(
        and(eq(agentDrafts.id, row.id), eq(agentDrafts.status, "posted"), isNull(agentDrafts.messageId)),
      );
    throw err;
  }
  // With the status: a concurrent click that failed and put the draft back to pending can't leave it there.
  await deps.db
    .update(agentDrafts)
    .set({ status: "posted", messageId: message.id })
    .where(eq(agentDrafts.id, row.id));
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
  // A post that failed after the message went out leaves the draft pending with the message in the channel:
  // discarding it then finishes that post (the same client id) and answers that the draft is gone.
  const written = () => byClientId(deps.db, row.channelId, row.agentId, clientIdOf(row));
  if (await written()) {
    await postDraft(deps, me, draftId, undefined);
    throw conflict("draft.gone", "This draft was already posted or discarded");
  }
  await close(deps, row, "discarded");
  // A post that passed its check before the discard and wrote right after: the message is out, so the draft is too.
  const late = await written();
  if (late) {
    await deps.db
      .update(agentDrafts)
      .set({ status: "posted", messageId: late.id })
      .where(eq(agentDrafts.id, row.id));
    throw conflict("draft.gone", "This draft was already posted or discarded");
  }
  deps.hub.toUser(me.workspaceId, me.userId, {
    type: "draft.updated",
    draftId: row.id,
    channelId: row.channelId,
    status: "discarded",
  });
}
