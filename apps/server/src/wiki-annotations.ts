// A page's annotations, in `page_annotations`:
//
// - Anchored comment: a person comments on a passage, kept as a quote with a little of what comes before
//   and after (TextQuoteSelector). The anchor is found again on every read; if the passage is gone from the
//   text, the comment is an "orphan" (it stays on the list, without a place). Asking an agent to act on a
//   comment validates that the agent is active in the workspace and both the commenter and the agent can read
//   the page, persists the comment with `agentId`, and then sends the request in the commenter's DM with the
//   agent after the commit.
// - Proposal: old/new changes that don't touch the page until a person accepts them. Each change is decided
//   on its own; an accepted one lands on the current text with the safe edit's rule (the passage must
//   appear exactly once). If it is gone or ambiguous, the change becomes `stale` and changes nothing.
//   `createProposal` is what the agent tool `propose_wiki_edit` calls.
import type { ActorRef, WikiAnnotations, WikiComment, WikiCommentInput, WikiProposal } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { anchorAt, LOCATE_CANDIDATES, locate, MIN_CONTEXT_SHARE, MIN_SIDE } from "@vanr/engine/wiki/anchor";
import { applyEdits, editFailureMessage, type TextEdit } from "@vanr/engine/wiki-edit";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { channelInWorkspace, openDm } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { log } from "./logger";
import { type PostEffects, postMessage } from "./messages";
import { requireCanTalk } from "./runners/plans";
import {
  type Author,
  canEditPage,
  MAX_BODY,
  memberOnly,
  pageLock,
  rejectNul,
  requireReader,
  savePage,
  type WikiRow,
  writeTx,
} from "./wiki";
import { canReadPage, type WikiViewer } from "./wiki-access";
import { logChange } from "./wiki-changes";

const { agents, members, pageAnnotations, knowledgePages } = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type AnnotationRow = typeof pageAnnotations.$inferSelect;
type Anchor = NonNullable<AnnotationRow["anchor"]>;
type Hunk = AnnotationRow["hunks"][number];

export const MAX_QUOTE = 2000;
/** Changes in one proposal. */
export const MAX_HUNKS = 20;
/** Comments and replies per page: every read looks for the anchor of each one. */
export const MAX_COMMENTS = 500;
export { anchorAt, LOCATE_CANDIDATES, locate, MIN_CONTEXT_SHARE, MIN_SIDE };

function toComment(row: AnnotationRow, body: string): WikiComment {
  return {
    id: row.id,
    parentId: row.parentId,
    author: row.author,
    body: row.body,
    anchor: row.anchor ?? null,
    anchorState: row.anchor ? (locate(body, row.anchor) === null ? "orphan" : "ok") : null,
    status: row.status === "resolved" ? "resolved" : "open",
    agentId: row.agentId,
    handledBy: row.handledBy ?? null,
    handledAt: row.handledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toProposal(row: AnnotationRow): WikiProposal {
  return {
    id: row.id,
    author: row.author,
    note: row.body,
    parentVersion: row.parentVersion ?? 0,
    hunks: row.hunks,
    status: row.status === "done" ? "done" : "pending",
    handledBy: row.handledBy ?? null,
    handledAt: row.handledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The page's comments (anchors found on the published text) and proposals, oldest first. */
export async function annotationsOf(db: Db, page: WikiRow): Promise<WikiAnnotations> {
  const rows = await db
    .select()
    .from(pageAnnotations)
    .where(eq(pageAnnotations.pageId, page.id))
    .orderBy(asc(pageAnnotations.createdAt), asc(pageAnnotations.id));
  return {
    comments: rows.filter((r) => r.kind === "comment").map((r) => toComment(r, page.body)),
    proposals: rows.filter((r) => r.kind === "proposal").map(toProposal),
  };
}

/** An annotation of the workspace whose page (outside the trash) the reader reads; the rest is 404. */
export async function annotationFor(
  db: Db,
  viewer: WikiViewer,
  id: string,
): Promise<{ row: AnnotationRow; page: WikiRow }> {
  const [hit] = await db
    .select({ row: pageAnnotations, page: knowledgePages })
    .from(pageAnnotations)
    .innerJoin(knowledgePages, eq(knowledgePages.id, pageAnnotations.pageId))
    .where(
      and(
        eq(pageAnnotations.id, id),
        eq(pageAnnotations.workspaceId, viewer.workspaceId),
        isNull(knowledgePages.deletedAt),
      ),
    );
  if (!hit || !(await canReadPage(db, viewer, hit.page))) throw notFound("Comment not found");
  return hit;
}

/**
 * The annotation's row read for a decision: locked until the transaction ends, so two decisions on the same
 * proposal take turns and the second one decides on what the first wrote. A mutable seam: the Postgres race
 * test swaps it for an unlocked read (VANR_TEST_WIKI_ANNOTATIONS_UNLOCKED).
 */
export const annotationLock = {
  row: async (tx: Tx, id: string): Promise<AnnotationRow | null> => {
    const [row] = await tx.select().from(pageAnnotations).where(eq(pageAnnotations.id, id)).for("update");
    return row ?? null;
  },
};

/** Fail-closed check that `agentId` is active in `workspaceId`, accepts `userId`, and can read `page`. */
async function requireCommentAgent(
  db: Db,
  page: WikiRow,
  userId: string,
  agentId: string,
  shareLock = false,
): Promise<string> {
  const query = db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, page.workspaceId)));
  const [agent] = shareLock ? await query.for("share") : await query;
  if (!agent || agent.archivedAt) throw notFound("Agent not found");
  await requireCanTalk(db, agent, userId);
  if (!(await canReadPage(db, { workspaceId: page.workspaceId, userId, agentId: agent.id }, page)))
    throw new HttpError(403, "wiki.comment.agent_no_access", "This agent does not have access to this page");
  return agent.id;
}

function commentAgentMessage(page: WikiRow, comment: AnnotationRow): string {
  const url = `/workspace/${encodeURIComponent(page.workspaceId)}/wiki/${encodeURIComponent(page.slug)}`;
  const lines = [
    `Wiki comment on **${page.title}**`,
    `Page: ${url} (slug: \`${page.slug}\`, id: \`${page.id}\`, version: ${page.version})`,
    `Comment id: \`${comment.id}\`${comment.parentId ? ` (reply in thread \`${comment.parentId}\`)` : ""}`,
  ];
  if (comment.anchor) {
    const state = locate(page.body, comment.anchor) === null ? " (no longer found verbatim on the page)" : "";
    const quote = comment.anchor.quote.replace(/\r?\n/g, "\n> ");
    lines.push("", `Quoted passage${state}:`, `> ${quote}`);
  }
  lines.push(
    "",
    "Comment:",
    comment.body,
    "",
    `Please read the page (\`${page.slug}\`) and act on this comment. If edits are needed, use \`propose_wiki_edit\` (or reply here if clarification is needed).`,
  );
  return lines.join("\n");
}

/**
 * Sends a committed comment request to the commenter's DM with the agent. Runs strictly outside the comment
 * transaction; failures are logged and leave `page_annotations.message_id` unset instead of rolling back the
 * comment. Access is re-checked right before posting so a concurrent restriction never leaks page details.
 */
async function dispatchCommentToAgent(
  deps: AppDeps,
  me: WorkspaceMember,
  comment: AnnotationRow,
  agentId: string,
): Promise<void> {
  const { pageId } = comment;
  let postedMessageId: string | null = null;
  try {
    const [current] = await deps.db
      .select()
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.id, pageId),
          eq(knowledgePages.workspaceId, me.workspaceId),
          isNull(knowledgePages.deletedAt),
        ),
      );
    if (!current) {
      log.warn("wiki.comment_agent_skipped", { commentId: comment.id, pageId, agentId, reason: "missing" });
      return;
    }
    const [member] = await deps.db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    if (!member) {
      log.warn("wiki.comment_agent_skipped", {
        commentId: comment.id,
        pageId,
        agentId,
        reason: "author_not_member",
      });
      return;
    }
    try {
      await requireCommentAgent(deps.db, current, me.userId, agentId);
    } catch (err) {
      log.warn("wiki.comment_agent_skipped", {
        commentId: comment.id,
        pageId,
        agentId,
        reason: err instanceof HttpError ? err.code : "access_denied",
      });
      return;
    }
    const channelId = await openDm(deps.db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      other: { type: "agent", id: agentId },
    });
    const channel = await channelInWorkspace(deps.db, me.workspaceId, channelId);
    if (!channel) throw new Error("DM channel missing after openDm");
    const then: PostEffects = async (message) => {
      try {
        await deps.runtime.onPersonMessage({ workspaceId: me.workspaceId, channel, message });
        return true;
      } catch (err) {
        log.error("wiki.comment_agent_route_failed", {
          commentId: comment.id,
          pageId,
          agentId,
          messageId: message.id,
          err,
        });
        return false;
      }
    };
    await postMessage(deps, {
      workspaceId: me.workspaceId,
      channel,
      author: { type: "person", id: me.userId },
      body: commentAgentMessage(current, comment),
      clientId: `wiki-comment:${comment.id}`,
      mentions: false,
      onCommitted: (msg) => {
        postedMessageId = msg.id;
      },
      then,
    });
  } catch (err) {
    log.error("wiki.comment_agent_failed", { commentId: comment.id, pageId, agentId, err });
  } finally {
    if (postedMessageId) {
      await deps.db
        .update(pageAnnotations)
        .set({ messageId: postedMessageId })
        .where(eq(pageAnnotations.id, comment.id))
        .catch((err) =>
          log.error("wiki.comment_agent_link_failed", {
            commentId: comment.id,
            messageId: postedMessageId,
            err,
          }),
        );
    }
  }
}

/**
 * A new comment (or reply). The count, agent access check and insert run in one transaction on the page's
 * row, locked: two comments that land together on a page one short of the ceiling don't both get in. Any DM
 * dispatch to `agentId` runs strictly after the transaction commits.
 */
export async function createComment(
  deps: AppDeps,
  me: WorkspaceMember,
  page: WikiRow,
  input: WikiCommentInput,
): Promise<WikiComment> {
  rejectNul(input);
  const author: ActorRef = { type: "person", id: me.userId };
  const at = deps.now();
  const row = await writeTx(deps.db, async (tx) => {
    const locked = await pageLock.row(tx, page.id);
    if (!locked || locked.deletedAt) throw notFound("Page not found");
    await memberOnly(author)(tx, locked);
    const agentId =
      input.agentId !== undefined
        ? await requireCommentAgent(tx, locked, me.userId, input.agentId, true)
        : null;
    let root: AnnotationRow | null = null;
    if (input.parentId) {
      const [parent] = await tx
        .select()
        .from(pageAnnotations)
        .where(and(eq(pageAnnotations.id, input.parentId), eq(pageAnnotations.pageId, page.id)));
      if (parent?.kind !== "comment") throw notFound("Comment not found");
      // A reply to a reply hangs on the thread's first comment.
      const [top] = parent.parentId
        ? await tx.select().from(pageAnnotations).where(eq(pageAnnotations.id, parent.parentId))
        : [parent];
      root = top ?? parent;
    }
    const [n] = await tx
      .select({ n: count() })
      .from(pageAnnotations)
      .where(and(eq(pageAnnotations.pageId, page.id), eq(pageAnnotations.kind, "comment")));
    if ((n?.n ?? 0) >= MAX_COMMENTS)
      throw new HttpError(409, "wiki.comment.too_many", "This page has too many comments; delete some", {
        max: MAX_COMMENTS,
      });
    const [created] = await tx
      .insert(pageAnnotations)
      .values({
        id: newId("ann"),
        workspaceId: locked.workspaceId,
        pageId: page.id,
        kind: "comment",
        parentId: root?.id ?? null,
        author,
        body: input.body,
        anchor: root || !input.anchor ? null : anchorOn(locked.body, input.anchor),
        agentId,
        status: "open",
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!created) throw new Error("comment insert failed");
    // A reply on a resolved thread opens it again.
    if (root?.status === "resolved")
      await tx
        .update(pageAnnotations)
        .set({ status: "open", handledBy: null, handledAt: null, updatedAt: at })
        .where(eq(pageAnnotations.id, root.id));
    await logChange(tx, { page: locked, action: "comment", author, at });
    return { created, page: locked };
  });
  deps.wikiLive.annotationsChanged(row.page, { action: "comment_created", annotationId: row.created.id });
  if (row.created.agentId) await dispatchCommentToAgent(deps, me, row.created, row.created.agentId);
  return toComment(row.created, row.page.body);
}

/**
 * The anchor as stored: where the passage starts in the published text the comment was made on, found by the
 * same rule as every read. The client's position is only the hint `locate` starts from: it counts where the
 * whole context is, and tells apart passages with the same context.
 */
function anchorOn(body: string, anchor: Anchor): Anchor {
  const { quote, prefix, suffix } = anchor;
  const at = locate(body, anchor);
  return at === null ? { quote, prefix, suffix } : { quote, prefix, suffix, position: at };
}

/** The comment's page, locked in `tx`, outside the trash and still read by `me` (404 otherwise). */
async function readableLocked(tx: Tx, page: WikiRow, me: WorkspaceMember): Promise<WikiRow> {
  const locked = await pageLock.row(tx, page.id);
  if (!locked || locked.deletedAt) throw notFound("Page not found");
  await requireReader(tx, locked, { type: "person", id: me.userId });
  return locked;
}

/** Resolves (or opens again) a thread: who started it or who can edit the page. */
export async function resolveComment(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  resolved: boolean,
): Promise<WikiComment> {
  const { row, page } = await annotationFor(deps.db, { workspaceId: me.workspaceId, userId: me.userId }, id);
  if (row.kind !== "comment" || row.parentId) throw notFound("Comment not found");
  const mine = row.author.type === "person" && row.author.id === me.userId;
  if (!mine && !canEditPage(page, me)) throw forbidden("Only who commented or an editor can resolve");
  const at = deps.now();
  // The read is checked again on the locked page: a restriction that landed after the check above wins.
  const { saved, target } = await writeTx(deps.db, async (tx) => {
    const locked = await readableLocked(tx, page, me);
    const [saved] = await tx
      .update(pageAnnotations)
      .set(
        resolved
          ? { status: "resolved", handledBy: { type: "person", id: me.userId }, handledAt: at, updatedAt: at }
          : { status: "open", handledBy: null, handledAt: null, updatedAt: at },
      )
      .where(eq(pageAnnotations.id, row.id))
      .returning();
    return { saved, target: locked };
  });
  if (!saved) throw notFound("Comment not found");
  deps.wikiLive.annotationsChanged(target, {
    action: resolved ? "comment_resolved" : "comment_reopened",
    annotationId: saved.id,
  });
  return toComment(saved, target.body);
}

/** Deletes a comment: who wrote it or an admin. Deleting the thread's first comment takes its replies along. */
export async function deleteComment(deps: AppDeps, me: WorkspaceMember, id: string): Promise<void> {
  const { row, page } = await annotationFor(deps.db, { workspaceId: me.workspaceId, userId: me.userId }, id);
  if (row.kind !== "comment") throw notFound("Comment not found");
  const mine = row.author.type === "person" && row.author.id === me.userId;
  if (!mine && !can(me.role, "configure")) throw forbidden("Only who wrote it or an admin can delete it");
  const target = await writeTx(deps.db, async (tx) => {
    const locked = await readableLocked(tx, page, me);
    await tx.delete(pageAnnotations).where(eq(pageAnnotations.parentId, row.id));
    await tx.delete(pageAnnotations).where(eq(pageAnnotations.id, row.id));
    return locked;
  });
  deps.wikiLive.annotationsChanged(target, { action: "comment_deleted", annotationId: row.id });
}

/**
 * A proposal (what the agent tool `propose_wiki_edit` calls). Each change must hold on its own on the
 * current text (appear exactly once); the whole proposal is rejected if one doesn't, for the agent to fix.
 */
export async function createProposal(
  deps: AppDeps,
  input: {
    page: WikiRow;
    author: Author;
    parentVersion: number;
    edits: TextEdit[];
    note: string;
  },
): Promise<{ row: AnnotationRow; warnings: string[] }> {
  const { page } = input;
  // The agent tool's input reaches here without the routes' border check.
  rejectNul([input.edits, input.note]);
  if (input.edits.length === 0 || input.edits.length > MAX_HUNKS)
    throw new HttpError(400, "wiki.proposal.invalid", `A proposal has from 1 to ${MAX_HUNKS} changes`, {
      max: MAX_HUNKS,
    });
  const at = deps.now();
  const hunks: Hunk[] = input.edits.map((e, i) => ({
    id: `h${i + 1}`,
    oldStr: e.oldStr,
    newStr: e.newStr,
    status: "pending",
  }));
  const warnings: string[] = [];
  const created = await writeTx(deps.db, async (tx) => {
    // Checked on the page's locked row: the changes hold on the text published now, and the version stored
    // is the one they were checked against.
    const locked = await pageLock.row(tx, page.id);
    if (!locked || locked.deletedAt) throw notFound("Page not found");
    if (locked.locked) throw new HttpError(403, "wiki.page_locked", "This page is locked");
    if (input.parentVersion !== locked.version)
      warnings.push(
        `The page changed since version ${input.parentVersion} (now ${locked.version}); the changes were checked against the latest text.`,
      );
    for (const [index, edit] of input.edits.entries()) {
      const out = applyEdits(locked.body, [{ oldStr: edit.oldStr, newStr: edit.newStr }]);
      if (!out.ok) throw new HttpError(400, "wiki.proposal.invalid", editFailureMessage({ ...out, index }));
    }
    // Any subset of the changes may be accepted alone: the worst case adds every growing change to this text.
    const growth = input.edits.reduce((n, e) => n + Math.max(0, e.newStr.length - e.oldStr.length), 0);
    if (locked.body.length + growth > MAX_BODY)
      throw new HttpError(400, "wiki.too_large", `The page would pass ${MAX_BODY} characters`, {
        max: MAX_BODY,
      });
    const [inserted] = await tx
      .insert(pageAnnotations)
      .values({
        id: newId("ann"),
        workspaceId: locked.workspaceId,
        pageId: locked.id,
        kind: "proposal",
        author: input.author,
        body: input.note,
        hunks,
        parentVersion: locked.version,
        status: "pending",
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!inserted) throw new Error("proposal insert failed");
    await logChange(tx, {
      page: locked,
      action: "proposal",
      author: input.author,
      at,
      detail: `${hunks.length} changes`,
    });
    return { row: inserted, target: locked };
  });
  deps.wikiLive.annotationsChanged(created.target, {
    action: "proposal_created",
    annotationId: created.row.id,
  });
  return { row: created.row, warnings };
}

/**
 * A person's decision on changes of a proposal. The accepted ones land on the current text, in order, in a
 * single version (author: the proposal's author, acting for whoever accepted), through `savePage`: the same
 * path an edit through the route takes, so the live editors merge it with what they are typing. A change
 * whose passage is gone or became ambiguous becomes `stale`. The page's row and then the annotation's are
 * locked in one transaction: two decisions on the same change apply it once, and a decision that lands
 * while the page is saved decides on the text that save left.
 */
export async function decideProposal(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  decisions: readonly { hunkId: string; accept: boolean }[],
): Promise<{ proposal: WikiProposal; page: WikiRow }> {
  const { row, page } = await annotationFor(deps.db, { workspaceId: me.workspaceId, userId: me.userId }, id);
  if (row.kind !== "proposal") throw notFound("Proposal not found");
  if (!canEditPage(page, me)) throw forbidden("Only who can edit the page decides on proposals");
  if (new Set(decisions.map((d) => d.hunkId)).size !== decisions.length)
    throw new HttpError(400, "wiki.proposal.repeated", "Each change can be decided once");
  const person: ActorRef = { type: "person", id: me.userId };
  const decided: { row?: AnnotationRow } = {};
  const saved = await savePage(deps, {
    row: page,
    author: { type: row.author.type, id: row.author.id, actingFor: me.userId },
    // The author is the proposal's: who decides is checked as the writer (inTx) and for the lock.
    attributionOnly: true,
    canBypassLock: can(me.role, "configure"),
    lockBypassBy: person,
    inTx: memberOnly(person),
    note: `proposal ${row.id}`,
    bodyFor: async (tx, current) => {
      const ann = await annotationLock.row(tx, row.id);
      if (!ann || ann.pageId !== current.id) throw notFound("Proposal not found");
      const pending = new Map(ann.hunks.filter((h) => h.status === "pending").map((h) => [h.id, h]));
      let body = current.body;
      const status = new Map<string, Hunk["status"]>();
      for (const d of decisions) {
        const hunk = pending.get(d.hunkId);
        if (!hunk) throw conflict("wiki.proposal.decided", "This change was already decided");
        if (!d.accept) {
          status.set(hunk.id, "rejected");
          continue;
        }
        const out = applyEdits(body, [{ oldStr: hunk.oldStr, newStr: hunk.newStr }]);
        if (out.ok) {
          body = out.text;
          status.set(hunk.id, "accepted");
        } else status.set(hunk.id, "stale");
      }
      if (body.length > MAX_BODY) throw new HttpError(400, "wiki.too_large", "The page would be too long");
      const hunks = ann.hunks.map((h) => ({ ...h, status: status.get(h.id) ?? h.status }));
      const done = hunks.every((h) => h.status !== "pending");
      const at = deps.now();
      const [updated] = await tx
        .update(pageAnnotations)
        .set({
          hunks,
          status: done ? "done" : "pending",
          updatedAt: at,
          ...(done ? { handledBy: person, handledAt: at } : {}),
        })
        .where(eq(pageAnnotations.id, ann.id))
        .returning();
      if (!updated) throw notFound("Proposal not found");
      decided.row = updated;
      const accepted = [...status.values()].filter((s) => s === "accepted").length;
      await logChange(tx, {
        page: current,
        action: "proposal",
        author: person,
        at,
        detail: `${accepted} of ${decisions.length} accepted`,
      });
      return body === current.body ? null : body;
    },
  });
  if (!decided.row) throw notFound("Proposal not found");
  deps.wikiLive.annotationsChanged(saved, { action: "proposal_decided", annotationId: decided.row.id });
  return { proposal: toProposal(decided.row), page: saved };
}
