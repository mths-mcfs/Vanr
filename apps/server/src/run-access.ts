import { can, type Role } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, notInArray, or, type SQL, sql } from "drizzle-orm";
import { readableChannelsSql } from "./channels";
import { revealedDebateIds } from "./debates";
import { notFound } from "./http";

const { runs, browserLogEntries, agentDrafts, messages } = schema;

/** Excludes unreadable channels, delegations from unreadable channels, anonymous debates, and closed draft runs. */
export function readableRuns(db: Db, viewer: { workspaceId: string; userId: string }): SQL {
  const readable = readableChannelsSql(viewer);
  return sql`${and(
    eq(runs.workspaceId, viewer.workspaceId),
    or(isNull(runs.channelId), sql`${runs.channelId} in ${readable}`),
    or(isNull(runs.sourceChannelId), sql`${runs.sourceChannelId} in ${readable}`),
    or(isNull(runs.debateId), inArray(runs.debateId, revealedDebateIds(db, viewer))),
    or(
      isNull(runs.draftForUserId),
      eq(runs.draftForUserId, viewer.userId),
      inArray(runs.id, publishedDraftRuns(db)),
    ),
  )}`;
}

/** Draft-first runs stay private until finished with every draft posted unedited. */
export function publishedDraftRuns(db: Db) {
  return db
    .select({ id: agentDrafts.runId })
    .from(agentDrafts)
    .innerJoin(runs, eq(runs.id, agentDrafts.runId))
    .leftJoin(messages, eq(messages.id, agentDrafts.messageId))
    .where(notInArray(runs.status, ["queued", "running", "paused_for_input", "paused_for_approval"]))
    .groupBy(agentDrafts.runId)
    .having(
      sql`bool_and(${agentDrafts.status} = 'posted' and ${agentDrafts.messageId} is not null and coalesce((${messages.meta} -> 'draft' ->> 'edited')::boolean, false) = false)`,
    );
}

/** Step visibility follows its run (or its channel when outside a run). */
export function readableSteps(db: Db, viewer: { workspaceId: string; userId: string }): SQL {
  return sql`${or(
    and(
      isNull(browserLogEntries.runId),
      or(
        isNull(browserLogEntries.channelId),
        sql`${browserLogEntries.channelId} in ${readableChannelsSql(viewer)}`,
      ),
    ),
    inArray(browserLogEntries.runId, db.select({ id: runs.id }).from(runs).where(readableRuns(db, viewer))),
  )}`;
}

/** Shared stop rule for Stop button and chat "stop". */
export function mayStopRun(
  person: { userId: string; role: Role },
  run: { ownerUserId: string; initiatedBy: string | null },
): boolean {
  return (
    can(person.role, "manage_agents") ||
    run.ownerUserId === person.userId ||
    run.initiatedBy === person.userId
  );
}

export async function readableRun(workspaceId: string, userId: string, runId: string, db: Db) {
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), readableRuns(db, { workspaceId, userId })));
  if (!row) throw notFound("Run not found");
  return row;
}
