import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { canReadChannel, channelInWorkspace, isPublicChannel } from "../channels";
import { seesIssue } from "../work-access";
import type { RoutineContext } from "./common";
import type { ExecutionRow, RoutineRow } from "./schemas";
import { isPlainObject, storedTargetOf } from "./schemas";

export async function keptInChannel(
  db: Db,
  rows: RoutineRow[],
  channelId: string | null,
): Promise<RoutineRow[]> {
  if (channelId === null) return rows;
  const kept: RoutineRow[] = [];
  for (const row of rows) if (await contextReaches(db, row, channelId)) kept.push(row);
  return kept;
}

export async function contextReaches(db: Db, row: RoutineRow, channelId: string): Promise<boolean> {
  const channel = await channelInWorkspace(db, row.workspaceId, channelId);
  if (channel?.kind === "channel" && channel.visibility === "public") return true;
  const target = storedTargetOf(row);
  const ownDm = target.kind === "dm" || target.kind === "conversation";
  if (!ownDm && !(target.kind === "channel" && target.channelId === channelId)) return false;
  return canReadChannel(db, { workspaceId: row.workspaceId, userId: row.createdBy, channelId });
}

export async function issueScopeOf(db: Db, workspaceId: string, issueId: string) {
  const [issue] = await db
    .select({
      id: schema.issues.id,
      workspaceId: schema.issues.workspaceId,
      projectId: schema.issues.projectId,
      channelId: schema.issues.channelId,
    })
    .from(schema.issues)
    .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.id, issueId)));
  return issue ?? null;
}

export function contextIssueRef(
  context: RoutineContext | undefined,
  run: ExecutionRow,
): { id: string; explicit: boolean } | null {
  if (typeof context?.issueId === "string" && context.issueId) return { id: context.issueId, explicit: true };
  const ev = isPlainObject(context?.data) && isPlainObject(context.data.event) ? context.data.event : null;
  if (ev && ev.subjectKind === "issue" && typeof ev.subjectId === "string" && ev.subjectId) {
    return { id: ev.subjectId, explicit: false };
  }
  if (run.dedupeKey?.startsWith("event:issue.created:")) {
    const id = run.dedupeKey.slice("event:issue.created:".length);
    if (id) return { id, explicit: false };
  }
  return null;
}

export async function issueReachesRoutine(
  db: Db,
  row: RoutineRow,
  issue: { id: string; workspaceId: string; projectId: string | null; channelId: string | null },
): Promise<boolean> {
  if (issue.channelId && !(await contextReaches(db, row, issue.channelId))) return false;
  if (!issue.projectId) return true;
  const [project] = await db
    .select({ visibility: schema.projects.visibility, sectorId: schema.projects.sectorId })
    .from(schema.projects)
    .where(and(eq(schema.projects.workspaceId, row.workspaceId), eq(schema.projects.id, issue.projectId)));
  if (!project) return false;
  if (project.visibility === "workspace") return true;
  const target = storedTargetOf(row);
  const ownDm = target.kind === "dm" || target.kind === "conversation";
  if (ownDm) {
    return seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.createdBy });
  }
  if (
    project.visibility === "sector" &&
    project.sectorId !== null &&
    target.kind === "process" &&
    row.sectorId === project.sectorId
  ) {
    if (issue.channelId && !(await isPublicChannel(db, row.workspaceId, issue.channelId))) return false;
    return seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.createdBy });
  }
  return false;
}
