// Threads: the state row (threads table) plus the root and the replies become the API's ThreadInfo.
import type { ActorRef, AssignmentRole, ThreadInfo } from "@vanr/contract";
import { can, type Role } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { canActRole } from "./assignments/core";
import { MAX_ROUNDS, MAX_TURNS } from "./assignments/state";
import { readableChannelsSql } from "./channels";
import type { AppDeps } from "./context";
import { EXCERPT, excerpt } from "./messages";

const {
  threads,
  messages,
  channels,
  threadSubscriptions,
  runs,
  approvals,
  questions,
  agents,
  members,
  assignments,
  assignmentParticipants,
  assignmentJoinRequests,
  assignmentPlanItems,
  assignmentDecisions,
  assignmentReviews,
  assignmentCommands,
  assignmentSubmissions,
} = schema;

/** The qualified thread id: inside the subqueries, `"id"` alone would be the inner table's id. */
const THREAD_ID = sql.raw('"threads"."id"');
const ASSIGNMENT_ID = sql.raw('"assignments"."id"');

/** A thread with an active agent run ("working" tab). Valid in queries over the threads table. */
export const workingSql = () => sql`exists (
  select 1 from ${runs} r where r.thread_id = ${THREAD_ID}
    and r.status in ('queued','running','paused_for_input','paused_for_approval'))`;

/**
 * A thread waiting on the person: an approval they decide (they own the agent, or an admin when the owner
 * left), an agent question asked to them, an open assignment's request to take part for whoever lets people in, or
 * an open assignment they decide with something pending.
 */
export const actionNeededSql = (viewer: Viewer) => sql`(
  exists (
    select 1 from ${approvals} a join ${agents} g on g.id = a.agent_id
    where a.thread_id = ${THREAD_ID} and a.status = 'pending'
      and (g.owner_user_id = ${viewer.userId}
        or (${sql.raw(can(viewer.role, "manage_agents") ? "true" : "false")} and not exists (
          select 1 from ${members} m where m.workspace_id = a.workspace_id and m.user_id = g.owner_user_id))))
  or exists (
    select 1 from ${questions} q
    where q.thread_id = ${THREAD_ID} and q.status = 'open' and q.asked_user_id = ${viewer.userId})
  or exists (
    select 1 from ${assignments} mi
    where mi.thread_id = ${THREAD_ID} and mi.status in ('proposed','active','paused','wrapping_up')
      and (mi.owner_id = ${viewer.userId} or ${sql.raw(can(viewer.role, "configure") ? "true" : "false")})
      and exists (select 1 from ${assignmentJoinRequests} j where j.assignment_id = mi.id and j.status = 'pending'))
  or exists (
    select 1 from ${assignments} mi
    where mi.thread_id = ${THREAD_ID} and mi.status in ('proposed','active','paused','wrapping_up')
      and (mi.owner_id = ${viewer.userId} or exists (
        select 1 from ${assignmentParticipants} mp
        where mp.assignment_id = mi.id and mp.user_id = ${viewer.userId} and mp.role = 'decide'))
      and ((mi.owner_id = ${viewer.userId} and mi.status = 'paused' and mi.ceiling is not null)
        or exists (select 1 from ${assignmentDecisions} d where d.assignment_id = mi.id and d.status = 'pending')
        or exists (select 1 from ${assignmentReviews} v where v.assignment_id = mi.id and v.status = 'pending')
        or exists (select 1 from ${assignmentCommands} c where c.assignment_id = mi.id and c.state = 'pending')
        or exists (select 1 from ${assignmentSubmissions} l where l.assignment_id = mi.id and l.status = 'pending')
        or exists (select 1 from ${assignmentPlanItems} i where i.assignment_id = mi.id
          and (i.status = 'blocked_on_you'
            or (i.status not in ('done','dropped') and i.turns >= ${MAX_TURNS})
            or (i.status = 'done' and i.kind <> 'fix' and i.passes is not true and i.checks >= ${MAX_ROUNDS}))))))`;

/** An assignment's thread ("assignments" tab). */
export const assignmentSql = () =>
  sql`exists (select 1 from ${assignments} mi where mi.thread_id = ${THREAD_ID})`;

export type ThreadRow = typeof threads.$inferSelect;

export interface Viewer {
  workspaceId: string;
  userId: string;
  role: Role;
}

/** Builds the ThreadInfo of several rows at once (root, last reply, participants, follow). */
export async function threadInfos(db: Db, viewer: Viewer, rows: ThreadRow[]): Promise<ThreadInfo[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const channelIds = [...new Set(rows.map((r) => r.channelId))];
  const bodyPrefixSql = sql<string>`case when ${messages.meta} -> 'retracted' is not null then '' else left(${messages.body}, ${EXCERPT + 1}) end`;

  const roots = new Map(
    (
      await db
        .select({
          id: messages.id,
          authorKind: messages.authorKind,
          authorId: messages.authorId,
          replyCount: messages.replyCount,
          bodyPrefix: bodyPrefixSql,
        })
        .from(messages)
        .where(inArray(messages.id, ids))
    ).map((m) => [m.id, m]),
  );
  const chans = new Map(
    (
      await db
        .select({ id: channels.id, name: channels.name, kind: channels.kind })
        .from(channels)
        .where(inArray(channels.id, channelIds))
    ).map((ch) => [ch.id, ch]),
  );
  const replyCounts = new Map(
    (
      await db
        .select({ threadId: messages.threadId, count: count() })
        .from(messages)
        .where(inArray(messages.threadId, ids))
        .groupBy(messages.threadId)
    ).flatMap((r) => (r.threadId ? [[r.threadId, r.count]] : [])),
  );
  const lastReplies = new Map(
    (
      await db
        .selectDistinctOn([messages.threadId], {
          threadId: messages.threadId,
          authorKind: messages.authorKind,
          authorId: messages.authorId,
          bodyPrefix: bodyPrefixSql,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(inArray(messages.threadId, ids))
        .orderBy(messages.threadId, desc(messages.createdAt), desc(messages.id))
    ).flatMap((r) => (r.threadId ? [[r.threadId, r]] : [])),
  );
  const firstReplyByAuthor = db
    .selectDistinctOn([messages.threadId, messages.authorKind, messages.authorId], {
      threadId: messages.threadId,
      authorKind: messages.authorKind,
      authorId: messages.authorId,
      createdAt: messages.createdAt,
      id: messages.id,
    })
    .from(messages)
    .where(inArray(messages.threadId, ids))
    .orderBy(
      messages.threadId,
      messages.authorKind,
      messages.authorId,
      asc(messages.createdAt),
      asc(messages.id),
    )
    .as("first_reply_by_author");
  const participantRows = await db
    .select({
      threadId: firstReplyByAuthor.threadId,
      authorKind: firstReplyByAuthor.authorKind,
      authorId: firstReplyByAuthor.authorId,
    })
    .from(firstReplyByAuthor)
    .orderBy(firstReplyByAuthor.threadId, asc(firstReplyByAuthor.createdAt), asc(firstReplyByAuthor.id));
  const replyParticipants = new Map<string, ActorRef[]>();
  for (const p of participantRows) {
    if (!p.threadId) continue;
    let list = replyParticipants.get(p.threadId);
    if (!list) {
      list = [];
      replyParticipants.set(p.threadId, list);
    }
    list.push({ type: p.authorKind, id: p.authorId });
  }
  const follows = new Map(
    (
      await db
        .select({ threadId: threadSubscriptions.threadId, following: threadSubscriptions.following })
        .from(threadSubscriptions)
        .where(and(inArray(threadSubscriptions.threadId, ids), eq(threadSubscriptions.userId, viewer.userId)))
    ).map((f) => [f.threadId, f.following]),
  );
  const flags = new Map(
    (
      await db
        .select({
          id: threads.id,
          working: workingSql().mapWith(Boolean),
          actionNeeded: actionNeededSql(viewer).mapWith(Boolean),
        })
        .from(threads)
        .where(inArray(threads.id, ids))
    ).map((f) => [f.id, f]),
  );

  const assignmentInfo = new Map<string, NonNullable<ThreadInfo["assignment"]>>();
  const assignmentRows = await db
    .select({
      id: assignments.id,
      workspaceId: assignments.workspaceId,
      channelId: assignments.channelId,
      threadId: assignments.threadId,
      agentId: assignments.agentId,
      ownerId: assignments.ownerId,
      status: assignments.status,
      ceiling: assignments.ceiling,
      hasPendingJoin: sql<boolean>`(${assignments.status} not in ('done', 'canceled') and exists (
        select 1 from ${assignmentJoinRequests} j
        where j.assignment_id = ${ASSIGNMENT_ID} and j.status = 'pending'))`.mapWith(Boolean),
      hasPendingWork: sql<boolean>`(${assignments.status} not in ('done', 'canceled') and (
        exists (select 1 from ${assignmentDecisions} d where d.assignment_id = ${ASSIGNMENT_ID} and d.status = 'pending')
        or exists (select 1 from ${assignmentReviews} v where v.assignment_id = ${ASSIGNMENT_ID} and v.status = 'pending')
        or exists (select 1 from ${assignmentCommands} c where c.assignment_id = ${ASSIGNMENT_ID} and c.state = 'pending')
        or exists (select 1 from ${assignmentSubmissions} l where l.assignment_id = ${ASSIGNMENT_ID} and l.status = 'pending')))`.mapWith(
        Boolean,
      ),
    })
    .from(assignments)
    .where(inArray(assignments.threadId, ids));

  if (assignmentRows.length > 0) {
    const assignmentIds = assignmentRows.map((m) => m.id);
    const planStats = new Map(
      (
        await db
          .select({
            assignmentId: assignmentPlanItems.assignmentId,
            stepsTotal: sql<number>`count(*) filter (where ${assignmentPlanItems.status} <> 'dropped')::int`,
            stepsDone: sql<number>`count(*) filter (where ${assignmentPlanItems.status} = 'done')::int`,
            hasWaitingItem: sql<boolean>`coalesce(bool_or(
              ${assignmentPlanItems.status} = 'blocked_on_you'
              or (${assignmentPlanItems.status} not in ('done', 'dropped') and ${assignmentPlanItems.turns} >= ${MAX_TURNS})
              or (${assignmentPlanItems.status} = 'done' and ${assignmentPlanItems.kind} <> 'fix' and ${assignmentPlanItems.passes} is not true and ${assignmentPlanItems.checks} >= ${MAX_ROUNDS})
            ), false)`.mapWith(Boolean),
          })
          .from(assignmentPlanItems)
          .where(inArray(assignmentPlanItems.assignmentId, assignmentIds))
          .groupBy(assignmentPlanItems.assignmentId)
      ).map((r) => [r.assignmentId, r]),
    );
    const nonOwnerChannelIds = [
      ...new Set(
        assignmentRows
          .filter((m) => m.workspaceId === viewer.workspaceId && m.ownerId !== viewer.userId)
          .map((m) => m.channelId),
      ),
    ];
    const readableAssignmentChannels = new Set(
      nonOwnerChannelIds.length === 0
        ? []
        : (
            await db
              .select({ id: channels.id })
              .from(channels)
              .where(
                and(
                  inArray(channels.id, nonOwnerChannelIds),
                  sql`${channels.id} in ${readableChannelsSql(viewer)}`,
                ),
              )
          ).map((c) => c.id),
    );
    const nonOwnerAssignmentIds = assignmentRows
      .filter(
        (m) =>
          m.workspaceId === viewer.workspaceId &&
          m.ownerId !== viewer.userId &&
          readableAssignmentChannels.has(m.channelId),
      )
      .map((m) => m.id);
    const participantRoles = new Map(
      nonOwnerAssignmentIds.length === 0
        ? []
        : (
            await db
              .select({
                assignmentId: assignmentParticipants.assignmentId,
                role: assignmentParticipants.role,
              })
              .from(assignmentParticipants)
              .where(
                and(
                  inArray(assignmentParticipants.assignmentId, nonOwnerAssignmentIds),
                  eq(assignmentParticipants.userId, viewer.userId),
                ),
              )
          ).map((p) => [p.assignmentId, p.role]),
    );

    const canConfigure = can(viewer.role, "configure");
    for (const m of assignmentRows) {
      const role: AssignmentRole | null =
        m.workspaceId !== viewer.workspaceId
          ? null
          : m.ownerId === viewer.userId
            ? "owner"
            : readableAssignmentChannels.has(m.channelId)
              ? (participantRoles.get(m.id) ?? "view")
              : null;
      const stats = planStats.get(m.id);
      const closed = m.status === "done" || m.status === "canceled";
      const manages = m.ownerId === viewer.userId || canConfigure;
      const acts = canActRole(role);
      const blockedOnYou =
        !closed &&
        ((manages && m.hasPendingJoin) ||
          (acts &&
            ((m.status === "paused" && Boolean(m.ceiling) && m.ownerId === viewer.userId) ||
              m.hasPendingWork ||
              Boolean(stats?.hasWaitingItem))));
      assignmentInfo.set(m.threadId, {
        assignmentId: m.id,
        agentId: m.agentId,
        stepsDone: stats?.stepsDone ?? 0,
        stepsTotal: stats?.stepsTotal ?? 0,
        status: m.status,
        blockedOnYou,
        role,
      });
    }
  }

  return rows.map((row) => {
    const root = roots.get(row.id);
    const chan = chans.get(row.channelId);
    const countOfReplies = replyCounts.get(row.id) ?? 0;
    const last = lastReplies.get(row.id);
    const opener: ActorRef = root
      ? { type: root.authorKind, id: root.authorId }
      : { type: row.createdByType, id: row.createdById };
    const participants: ActorRef[] = [opener];
    for (const a of replyParticipants.get(row.id) ?? []) {
      if (a.type !== opener.type || a.id !== opener.id) participants.push(a);
    }
    const createdBy: ActorRef = { type: row.createdByType, id: row.createdById };
    const isOwner =
      (createdBy.type === "person" && createdBy.id === viewer.userId) ||
      (opener.type === "person" && opener.id === viewer.userId);
    return {
      id: row.id,
      state: row.state,
      title: row.title,
      openingText: root ? excerpt(root.bodyPrefix) : "",
      channelId: row.channelId,
      channelName: chan?.name ?? "",
      venue: chan?.kind ?? "channel",
      createdBy,
      opener,
      lastMessage: last
        ? {
            author: { type: last.authorKind, id: last.authorId },
            excerpt: excerpt(last.bodyPrefix),
            createdAt: last.createdAt.toISOString(),
          }
        : null,
      assignment: assignmentInfo.get(row.id) ?? null,
      context: {
        channelId: row.sourceChannelId ?? row.channelId,
        count: countOfReplies,
        moved: row.sourceChannelId !== null,
        rootMessageId: row.rootMessageId,
        lastMessageId: row.lastMessageId,
        omittedMessageIds: row.omittedMessageIds,
      },
      participants,
      replyCount: root?.replyCount ?? countOfReplies,
      lastTouchedAt: row.lastTouchedAt.toISOString(),
      working: flags.get(row.id)?.working ?? false,
      actionNeeded: flags.get(row.id)?.actionNeeded ?? false,
      resolvedSuggestion: row.resolvedSuggestion,
      following: follows.get(row.id) ?? false,
      manageable: isOwner || can(viewer.role, "configure"),
      mutedAgentIds: row.mutedAgentIds,
      firstReplyAt: row.firstReplyAt?.toISOString() ?? null,
    };
  });
}

/** Tells the channel the thread changed. The client applies what came and fetches the rest. */
export async function publishThread(deps: AppDeps, threadId: string) {
  const [row] = await deps.db
    .select({
      id: threads.id,
      channelId: threads.channelId,
      state: threads.state,
      title: threads.title,
      lastTouchedAt: threads.lastTouchedAt,
      replyCount: messages.replyCount,
    })
    .from(threads)
    .innerJoin(messages, eq(messages.id, threads.id))
    .where(eq(threads.id, threadId));
  if (!row) return;
  deps.hub.toChannel(row.channelId, {
    type: "thread.info_changed",
    threadId: row.id,
    channelId: row.channelId,
    state: row.state,
    title: row.title,
    replyCount: row.replyCount,
    lastTouchedAt: row.lastTouchedAt.toISOString(),
  });
}
