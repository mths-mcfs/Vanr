// Requester-only agent reply drafts; the run stays hidden until every draft message is written.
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

/** Pending drafts plus closed drafts whose message insert never landed (retryable or discardable). */
const undecided = or(
  eq(agentDrafts.status, "pending"),
  and(eq(agentDrafts.status, "posted"), isNull(agentDrafts.messageId)),
);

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

/** Transitions once; discard also claims uninserted posted drafts so a late insert aborts. */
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

/** Posts draft message and links `messageId` in one write so run visibility opens atomically. */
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
  // Reuse clientId so retries return the existing message if the insert landed.
  if (row.status !== "posted" || row.messageId) await close(deps, row, "posted");
  const text = body?.trim() || row.body;
  // Edited drafts keep the run private to the requester.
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
      clientId: clientIdOf(row),
      // Guard ensures a concurrent discard beats the insert.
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
    if (!posted.created) await link(deps.db, message.id);
  } catch (err) {
    const written = await byClientId(deps.db, channel.id, row.agentId, clientIdOf(row));
    if (!written) {
      await deps.db
        .update(agentDrafts)
        .set({ status: "pending", decidedAt: null })
        .where(
          and(eq(agentDrafts.id, row.id), eq(agentDrafts.status, "posted"), isNull(agentDrafts.messageId)),
        );
      throw err;
    }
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
