// Projects, project members, and custom per-project statuses.
//
// Access rules live in `work-access.ts` (`visibleProjectsSql`, `resolveProjectAccess`, `requireProjectAccess`,
// `projectAudienceUserIds`). Lock order matches `issues.ts`: `issue-board` (when mutating issues) ->
// `board-columns` (when mutating statuses) -> row locks (`projects`, `sectors`).
import {
  can,
  type IssueColumnInput,
  type IssueColumnPatch,
  type IssueStage,
  type Project,
  type ProjectInput,
  type ProjectMember,
  type ProjectMemberInput,
  type ProjectMemberRole,
  type ProjectPatch,
  type ProjectStatus,
  type ProjectTone,
  type ProjectVisibility,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, max, ne, sql } from "drizzle-orm";
import { agentInWorkspace } from "./agents";
import type { AppDeps, WorkspaceMember } from "./context";
import { pgCode } from "./db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./http";
import { saveColumnOrder } from "./issues";
import { requireCanTalk } from "./runners/plans";
import { reindexMany, unindexMany } from "./search-index";
import {
  allowsProjectAction,
  canDelegateToAgent,
  openIssueStageSql,
  type ProjectAction,
  type ProjectRow,
  projectAllowsAgentDelegation,
  projectAudienceUserIds,
  requireProjectAccess,
  resolveProjectAccess,
  visibleIssuesSql,
  visibleProjectsSql,
  type WorkAudience,
  type WorkViewer,
} from "./work-access";

const {
  projects,
  projectMembers,
  boardColumns,
  issues,
  issueSessions,
  files,
  sectors,
  sectorMembers,
  members,
  users,
} = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ColumnRow = typeof boardColumns.$inferSelect;

export const DEFAULT_PROJECT_STATUSES: readonly {
  name: string;
  stage: IssueStage;
  color: ProjectTone;
}[] = [
  { name: "To do", stage: "todo", color: "ink" },
  { name: "In progress", stage: "in_progress", color: "cobalt" },
  { name: "In review", stage: "reviewing", color: "amber" },
  { name: "Done", stage: "done", color: "moss" },
  { name: "Canceled", stage: "canceled", color: "clay" },
];

const lockBoard = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-board:${workspaceId}`}))`);

const lockColumns = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`board-columns:${workspaceId}`}))`);

const viewerOf = (me: WorkspaceMember): WorkViewer => ({
  workspaceId: me.workspaceId,
  userId: me.userId,
  role: me.role,
});

export const toProjectStatus = (r: ColumnRow): ProjectStatus => ({
  id: r.id,
  name: r.name,
  stage: r.stage,
  position: r.position,
  agentId: r.agentId,
  color: r.color,
  projectId: r.projectId,
});

export function toProject(row: ProjectRow, openIssueCount: number, statuses?: ProjectStatus[]): Project {
  return {
    id: row.id,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    color: row.color,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    defaultView: row.defaultView,
    description: row.description,
    icon: row.icon,
    name: row.name,
    openIssueCount,
    position: row.position,
    sectorId: row.sectorId,
    ...(statuses !== undefined ? { statuses } : {}),
    updatedAt: row.updatedAt.toISOString(),
    visibility: row.visibility,
  };
}

interface MemberRow {
  projectId: string;
  userId: string;
  role: ProjectMemberRole;
  createdAt: Date;
  name: string;
  handle: string;
}

export function toProjectMember(row: MemberRow): ProjectMember {
  return {
    projectId: row.projectId,
    userId: row.userId,
    name: row.name,
    handle: row.handle,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
  };
}

// ---- Realtime (audience-filtered, never `toWorkspace` for `sector` or `private`) ----

function emitProjectEvent(
  deps: Pick<AppDeps, "hub">,
  workspaceId: string,
  audience: WorkAudience,
  type: "project.updated" | "project.deleted",
  projectId: string,
): void {
  const event = { type, projectId };
  if (audience === "workspace") {
    deps.hub.toWorkspace(workspaceId, event);
    return;
  }
  for (const userId of audience) deps.hub.toUser(workspaceId, userId, event);
}

/** Publishes a project event strictly to the users authorized to see `project`. */
export async function publishProject(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  project: Pick<ProjectRow, "id" | "workspaceId" | "visibility" | "sectorId" | "createdBy">,
  type: "project.updated" | "project.deleted",
): Promise<void> {
  const audience = await projectAudienceUserIds(deps.db, workspaceId, project);
  emitProjectEvent(deps, workspaceId, audience, type, project.id);
}

function publishAudienceTransition(
  deps: Pick<AppDeps, "hub">,
  workspaceId: string,
  projectId: string,
  before: WorkAudience,
  after: WorkAudience,
  allWorkspaceUserIds: readonly string[],
): void {
  if (after === "workspace") {
    deps.hub.toWorkspace(workspaceId, { type: "project.updated", projectId });
    return;
  }
  const afterSet = new Set(after);
  const previous = before === "workspace" ? allWorkspaceUserIds : before;
  for (const userId of previous) {
    if (!afterSet.has(userId)) {
      deps.hub.toUser(workspaceId, userId, { type: "project.deleted", projectId });
    }
  }
  for (const userId of after) {
    deps.hub.toUser(workspaceId, userId, { type: "project.updated", projectId });
  }
}

// ---- Helpers ----

async function openIssueCountsByProject(
  db: Db,
  viewer: WorkViewer,
  projectIds: readonly string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db
    .select({
      projectId: issues.projectId,
      count: sql<number>`count(*)::int`,
    })
    .from(issues)
    .where(
      and(
        eq(issues.workspaceId, viewer.workspaceId),
        inArray(issues.projectId, projectIds),
        isNull(issues.archivedAt),
        visibleIssuesSql(viewer),
        openIssueStageSql(viewer.workspaceId),
      ),
    )
    .groupBy(issues.projectId);
  const out = new Map<string, number>();
  for (const row of rows) {
    if (row.projectId) out.set(row.projectId, Number(row.count));
  }
  return out;
}

async function statusesByProjects(
  db: Db | Tx,
  workspaceId: string,
  projectIds: readonly string[],
): Promise<Map<string, ProjectStatus[]>> {
  const out = new Map<string, ProjectStatus[]>();
  if (projectIds.length === 0) return out;
  const rows = await db
    .select()
    .from(boardColumns)
    .where(and(eq(boardColumns.workspaceId, workspaceId), inArray(boardColumns.projectId, projectIds)))
    .orderBy(asc(boardColumns.position), asc(boardColumns.id));
  for (const row of rows) {
    if (!row.projectId) continue;
    const list = out.get(row.projectId);
    const status = toProjectStatus(row);
    if (list) list.push(status);
    else out.set(row.projectId, [status]);
  }
  return out;
}

async function projectStatusesIn(tx: Db | Tx, workspaceId: string, projectId: string): Promise<ColumnRow[]> {
  return tx
    .select()
    .from(boardColumns)
    .where(and(eq(boardColumns.workspaceId, workspaceId), eq(boardColumns.projectId, projectId)))
    .orderBy(asc(boardColumns.position), asc(boardColumns.id));
}

/** Checks that `sectorId` exists in the workspace, the caller is a member (or admin), and the sector is active. */
export async function requireWritableSector(tx: Tx, me: WorkspaceMember, sectorId: string): Promise<void> {
  const [sector] = await tx
    .select({ id: sectors.id, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)))
    .for("share");
  if (!sector) throw notFound("Sector not found");
  if (!can(me.role, "configure")) {
    const [sm] = await tx
      .select({ userId: sectorMembers.userId })
      .from(sectorMembers)
      .where(
        and(
          eq(sectorMembers.workspaceId, me.workspaceId),
          eq(sectorMembers.sectorId, sectorId),
          eq(sectorMembers.userId, me.userId),
        ),
      );
    if (!sm) throw notFound("Sector not found");
  }
  if (sector.archivedAt !== null) throw conflict("sector.archived", "The sector is archived");
}

async function requireLockedProject(
  tx: Tx,
  viewer: WorkViewer,
  projectId: string,
  mode: "share" | "no key update" | "update",
  action: ProjectAction,
): Promise<ProjectRow> {
  const [row] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.workspaceId, viewer.workspaceId), eq(projects.id, projectId)))
    .for(mode);
  if (!row) throw notFound("Project not found");
  const access = await resolveProjectAccess(tx as unknown as Db, viewer, row);
  if (!access.canView) throw notFound("Project not found");
  if (!allowsProjectAction(access, action)) {
    throw forbidden("You don't have permission for this project action");
  }
  return row;
}

async function countOtherManagers(
  tx: Tx,
  workspaceId: string,
  projectId: string,
  excludeUserId: string,
): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.workspaceId, workspaceId),
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.role, "manager"),
        ne(projectMembers.userId, excludeUserId),
      ),
    );
  return Number(row?.count ?? 0);
}

// ---- Projects ----

export async function listProjects(
  db: Db,
  me: WorkspaceMember,
  opts: { sectorId?: string; includeArchived?: boolean } = {},
): Promise<Project[]> {
  const viewer = viewerOf(me);
  const rows = await db
    .select()
    .from(projects)
    .where(
      and(
        visibleProjectsSql(viewer),
        opts.includeArchived ? undefined : isNull(projects.archivedAt),
        opts.sectorId ? eq(projects.sectorId, opts.sectorId) : undefined,
      ),
    )
    .orderBy(asc(projects.position), asc(projects.createdAt), asc(projects.id));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [counts, statusesMap] = await Promise.all([
    openIssueCountsByProject(db, viewer, ids),
    statusesByProjects(db, me.workspaceId, ids),
  ]);
  return rows.map((row) => toProject(row, counts.get(row.id) ?? 0, statusesMap.get(row.id) ?? []));
}

export async function getProjectDetail(
  db: Db,
  me: WorkspaceMember,
  projectId: string,
): Promise<{ project: Project; statuses: ProjectStatus[] }> {
  const viewer = viewerOf(me);
  const access = await requireProjectAccess(db, viewer, projectId, "view");
  const [counts, statusRows] = await Promise.all([
    openIssueCountsByProject(db, viewer, [projectId]),
    projectStatusesIn(db, me.workspaceId, projectId),
  ]);
  const statuses = statusRows.map(toProjectStatus);
  return {
    project: toProject(access.project, counts.get(projectId) ?? 0, statuses),
    statuses,
  };
}

export async function createProject(
  deps: AppDeps,
  me: WorkspaceMember,
  input: ProjectInput,
): Promise<{ project: Project; statuses: ProjectStatus[] }> {
  const sectorId = input.sectorId ?? null;
  // D1: sector-bound projects default to `sector` visibility; workspace-level projects default to `workspace`.
  const visibility: ProjectVisibility = input.visibility ?? (sectorId ? "sector" : "workspace");
  if (visibility === "sector" && !sectorId) {
    throw badRequest("A sector project requires a sectorId");
  }
  const at = deps.now();
  const { created, statusRows } = await deps.db.transaction(async (tx) => {
    if (sectorId) await requireWritableSector(tx, me, sectorId);
    let position = input.position;
    if (position === undefined) {
      const [top] = await tx
        .select({ top: max(projects.position) })
        .from(projects)
        .where(eq(projects.workspaceId, me.workspaceId));
      position = top?.top !== null && top?.top !== undefined ? top.top + 1 : 0;
    }
    const [row] = await tx
      .insert(projects)
      .values({
        id: newId("prj"),
        workspaceId: me.workspaceId,
        sectorId,
        name: input.name,
        description: input.description ?? null,
        color: input.color ?? "cobalt",
        icon: input.icon ?? null,
        visibility,
        position,
        defaultView: input.defaultView ?? "list",
        archivedAt: null,
        createdBy: me.userId,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!row) throw new Error("project insert returned nothing");
    if (visibility === "private") {
      await tx.insert(projectMembers).values({
        workspaceId: me.workspaceId,
        projectId: row.id,
        userId: me.userId,
        role: "manager",
        createdAt: at,
      });
    }
    const seeded = await tx
      .insert(boardColumns)
      .values(
        DEFAULT_PROJECT_STATUSES.map((s, idx) => ({
          id: newId("col"),
          workspaceId: me.workspaceId,
          projectId: row.id,
          name: s.name,
          stage: s.stage,
          color: s.color,
          position: idx,
          agentId: null,
        })),
      )
      .returning();
    return {
      created: row,
      statusRows: seeded.sort((a, b) => a.position - b.position),
    };
  });
  await publishProject(deps, me.workspaceId, created, "project.updated");
  const statuses = statusRows.map(toProjectStatus);
  return { project: toProject(created, 0, statuses), statuses };
}

export async function updateProject(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  patch: ProjectPatch,
): Promise<{ project: Project; statuses: ProjectStatus[] }> {
  const viewer = viewerOf(me);
  const at = deps.now();
  const { updated, beforeAudience, afterAudience, allWorkspaceUserIds, reindexVisibilityOpened } =
    await deps.db.transaction(async (tx) => {
      const current = await requireLockedProject(tx, viewer, projectId, "no key update", "manage");
      const txDb = tx as unknown as Db;

      const nextSectorId = patch.sectorId !== undefined ? patch.sectorId : current.sectorId;
      const nextVisibility = patch.visibility !== undefined ? patch.visibility : current.visibility;
      if (nextVisibility === "sector" && !nextSectorId) {
        throw badRequest("A sector project requires a sectorId");
      }
      if (
        nextSectorId !== null &&
        (patch.sectorId !== undefined || (nextVisibility === "sector" && current.visibility !== "sector"))
      ) {
        await requireWritableSector(tx, me, nextSectorId);
      }

      const beforeAud = await projectAudienceUserIds(txDb, me.workspaceId, current);
      const set: Partial<typeof projects.$inferInsert> = { updatedAt: at };
      if (patch.name !== undefined) set.name = patch.name;
      if (patch.description !== undefined) set.description = patch.description;
      if (patch.color !== undefined) set.color = patch.color;
      if (patch.icon !== undefined) set.icon = patch.icon;
      if (patch.sectorId !== undefined) set.sectorId = patch.sectorId;
      if (patch.visibility !== undefined) set.visibility = patch.visibility;
      if (patch.position !== undefined) set.position = patch.position;
      if (patch.defaultView !== undefined) set.defaultView = patch.defaultView;
      if (patch.archived !== undefined) {
        set.archivedAt = patch.archived ? (current.archivedAt ?? at) : null;
      }

      const [next] = await tx
        .update(projects)
        .set(set)
        .where(and(eq(projects.workspaceId, me.workspaceId), eq(projects.id, projectId)))
        .returning();
      if (!next) throw notFound("Project not found");

      // D5 + D6: only on a transition from non-private to private, wipe any prior memberships and
      // enroll only the actor as manager. Editing an already-private project leaves members untouched (S4).
      if (current.visibility !== "private" && nextVisibility === "private") {
        await tx
          .delete(projectMembers)
          .where(and(eq(projectMembers.workspaceId, me.workspaceId), eq(projectMembers.projectId, next.id)));
        await tx.insert(projectMembers).values({
          workspaceId: me.workspaceId,
          projectId: next.id,
          userId: me.userId,
          role: "manager",
          createdAt: at,
        });
      }

      // S4/S16/S18 (D4): when restricting visibility (to private, or workspace -> sector / sector change), enforce
      // D4 on existing project tasks and open sessions preserving canonical lock order:
      // projects (FOR NO KEY UPDATE) -> board_columns -> issues (asc id FOR UPDATE) -> issue_sessions.
      const restrictedForAgents =
        (current.visibility !== "private" && nextVisibility === "private") ||
        (current.visibility === "workspace" && nextVisibility === "sector") ||
        (nextVisibility === "sector" && current.sectorId !== next.sectorId);
      if (restrictedForAgents) {
        if (!projectAllowsAgentDelegation(next)) {
          await tx
            .update(boardColumns)
            .set({ agentId: null })
            .where(and(eq(boardColumns.workspaceId, me.workspaceId), eq(boardColumns.projectId, projectId)));
        }
        const projectIssues = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.projectId, projectId)))
          .orderBy(asc(issues.id))
          .for("update");
        if (!projectAllowsAgentDelegation(next)) {
          for (const iss of projectIssues) {
            if (iss.delegate !== null || iss.assignee?.type === "agent") {
              await tx
                .update(issues)
                .set({
                  delegate: null,
                  delegationRev: iss.delegationRev + 1,
                  ...(iss.assignee?.type === "agent" ? { assignee: null } : {}),
                  updatedAt: at,
                })
                .where(eq(issues.id, iss.id));
            }
          }
          if (projectIssues.length > 0) {
            await tx
              .update(issueSessions)
              .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
              .where(
                and(
                  inArray(
                    issueSessions.issueId,
                    projectIssues.map((iss) => iss.id),
                  ),
                  inArray(issueSessions.state, ["pending", "active", "awaiting_input"]),
                ),
              );
          }
        } else if (nextVisibility === "sector") {
          for (const iss of projectIssues) {
            // S16: D4 in work-access.ts grants sector read access strictly via persisted `delegate`, never via
            // legacy `assignee.type === "agent"`. Only keep sessions for an authorized persisted `delegate`.
            const storedDelegate = iss.delegate?.type === "agent" ? iss.delegate : null;
            let allowedAgentId: string | null = null;
            let clearDelegate = false;
            if (storedDelegate !== null) {
              const ok = await canDelegateToAgent(
                txDb,
                { workspaceId: me.workspaceId, projectId: next.id, channelId: iss.channelId },
                storedDelegate.id,
              );
              if (ok) {
                allowedAgentId = storedDelegate.id;
              } else {
                clearDelegate = true;
              }
            }
            const clearLegacyAssignee = iss.assignee?.type === "agent" && iss.assignee.id !== allowedAgentId;
            if (clearDelegate || clearLegacyAssignee) {
              await tx
                .update(issues)
                .set({
                  ...(clearDelegate ? { delegate: null } : {}),
                  ...(clearLegacyAssignee ? { assignee: null } : {}),
                  delegationRev: iss.delegationRev + 1,
                  updatedAt: at,
                })
                .where(eq(issues.id, iss.id));
            }
            await tx
              .update(issueSessions)
              .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
              .where(
                and(
                  eq(issueSessions.issueId, iss.id),
                  inArray(issueSessions.state, ["pending", "active", "awaiting_input"]),
                  allowedAgentId === null ? undefined : ne(issueSessions.agentId, allowedAgentId),
                ),
              );
          }
        }
      }

      // Immediately purge search index entries when restricting a workspace project to sector/private.
      if (current.visibility === "workspace" && nextVisibility !== "workspace") {
        const [issueRows, fileRows] = await Promise.all([
          tx
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.projectId, projectId))),
          tx
            .select({ id: files.id })
            .from(files)
            .where(and(eq(files.workspaceId, me.workspaceId), eq(files.projectId, projectId))),
        ]);
        if (issueRows.length > 0) {
          await unindexMany(
            tx,
            "issue",
            issueRows.map((r) => r.id),
          );
        }
        if (fileRows.length > 0) {
          await unindexMany(
            tx,
            "file",
            fileRows.map((r) => r.id),
          );
        }
      }

      const afterAud = await projectAudienceUserIds(txDb, me.workspaceId, next);
      const allUsers =
        beforeAud === "workspace" && afterAud !== "workspace"
          ? (
              await tx
                .select({ userId: members.userId })
                .from(members)
                .where(eq(members.workspaceId, me.workspaceId))
            ).map((m) => m.userId)
          : [];
      return {
        updated: next,
        beforeAudience: beforeAud,
        afterAudience: afterAud,
        allWorkspaceUserIds: allUsers,
        reindexVisibilityOpened: current.visibility !== "workspace" && nextVisibility === "workspace",
      };
    });

  // Publish immediately after commit, before awaiting search reindexing (S2), so a newer restriction's
  // `project.deleted` event can never be overtaken by an older reopen's `workspace: project.updated`.
  publishAudienceTransition(
    deps,
    me.workspaceId,
    projectId,
    beforeAudience,
    afterAudience,
    allWorkspaceUserIds,
  );

  if (reindexVisibilityOpened) {
    const [issueRows, fileRows] = await Promise.all([
      deps.db
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.projectId, projectId))),
      deps.db
        .select({ id: files.id })
        .from(files)
        .where(
          and(eq(files.workspaceId, me.workspaceId), eq(files.projectId, projectId), isNull(files.deletedAt)),
        ),
    ]);
    if (issueRows.length > 0) {
      await reindexMany(
        deps,
        "issue",
        issueRows.map((r) => r.id),
      );
    }
    if (fileRows.length > 0) {
      await reindexMany(
        deps,
        "file",
        fileRows.map((r) => r.id),
      );
    }
  }

  const [counts, statusRows] = await Promise.all([
    openIssueCountsByProject(deps.db, viewer, [projectId]),
    projectStatusesIn(deps.db, me.workspaceId, projectId),
  ]);
  const statuses = statusRows.map(toProjectStatus);
  return { project: toProject(updated, counts.get(projectId) ?? 0, statuses), statuses };
}

export async function deleteProject(deps: AppDeps, me: WorkspaceMember, projectId: string): Promise<void> {
  const viewer = viewerOf(me);
  let audience: WorkAudience = [];
  try {
    await deps.db.transaction(async (tx) => {
      const current = await requireLockedProject(tx, viewer, projectId, "update", "manage");
      audience = await projectAudienceUserIds(tx as unknown as Db, me.workspaceId, current);
      await tx
        .delete(projects)
        .where(and(eq(projects.workspaceId, me.workspaceId), eq(projects.id, projectId)));
    });
  } catch (err) {
    const code = pgCode(err);
    if (code === "23001" || code === "23503") {
      throw conflict(
        "project.has_items",
        "This project still has linked tasks or files: move or remove them, or archive it instead",
      );
    }
    throw err;
  }
  emitProjectEvent(deps, me.workspaceId, audience, "project.deleted", projectId);
}

// ---- Project members ----

export async function listProjectMembers(
  db: Db,
  me: WorkspaceMember,
  projectId: string,
): Promise<ProjectMember[]> {
  await requireProjectAccess(db, viewerOf(me), projectId, "view");
  const rows = await db
    .select({
      projectId: projectMembers.projectId,
      userId: projectMembers.userId,
      role: projectMembers.role,
      createdAt: projectMembers.createdAt,
      name: users.name,
      handle: members.handle,
    })
    .from(projectMembers)
    .innerJoin(
      members,
      and(eq(members.workspaceId, projectMembers.workspaceId), eq(members.userId, projectMembers.userId)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(and(eq(projectMembers.workspaceId, me.workspaceId), eq(projectMembers.projectId, projectId)))
    .orderBy(asc(projectMembers.createdAt), asc(projectMembers.userId));
  return rows.map(toProjectMember);
}

export async function addProjectMember(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  input: ProjectMemberInput,
): Promise<ProjectMember> {
  const viewer = viewerOf(me);
  // D2: invited project member defaults to `editor`.
  const role: ProjectMemberRole = input.role ?? "editor";
  const at = deps.now();
  const { project, member } = await deps.db.transaction(async (tx) => {
    const current = await requireLockedProject(tx, viewer, projectId, "no key update", "manage_members");
    if (current.visibility !== "private") {
      throw conflict("project.not_private", "Only private projects manage explicit members");
    }

    const [wsMember] = await tx
      .select({ userId: members.userId, handle: members.handle, name: users.name })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, input.userId)));
    if (!wsMember) throw notFound("Member not found");

    const [existing] = await tx
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.workspaceId, me.workspaceId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, input.userId),
        ),
      );
    if (current.visibility === "private" && existing?.role === "manager" && role !== "manager") {
      const others = await countOtherManagers(tx, me.workspaceId, projectId, input.userId);
      if (others === 0) {
        throw conflict("project.last_manager", "A private project needs at least one manager");
      }
    }

    const [saved] = await tx
      .insert(projectMembers)
      .values({
        workspaceId: me.workspaceId,
        projectId,
        userId: input.userId,
        role,
        createdAt: at,
      })
      .onConflictDoUpdate({
        target: [projectMembers.projectId, projectMembers.userId],
        set: { role },
      })
      .returning();
    if (!saved) throw new Error("project member upsert returned nothing");
    return {
      project: current,
      member: toProjectMember({
        projectId: saved.projectId,
        userId: saved.userId,
        role: saved.role,
        createdAt: saved.createdAt,
        name: wsMember.name,
        handle: wsMember.handle,
      }),
    };
  });
  await publishProject(deps, me.workspaceId, project, "project.updated");
  return member;
}

export async function updateProjectMember(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  targetUserId: string,
  role: ProjectMemberRole,
): Promise<ProjectMember> {
  const viewer = viewerOf(me);
  const { project, member } = await deps.db.transaction(async (tx) => {
    const current = await requireLockedProject(tx, viewer, projectId, "no key update", "manage_members");
    if (current.visibility !== "private") {
      throw conflict("project.not_private", "Only private projects manage explicit members");
    }

    const [existing] = await tx
      .select({
        projectId: projectMembers.projectId,
        userId: projectMembers.userId,
        role: projectMembers.role,
        createdAt: projectMembers.createdAt,
        handle: members.handle,
        name: users.name,
      })
      .from(projectMembers)
      .innerJoin(
        members,
        and(eq(members.workspaceId, projectMembers.workspaceId), eq(members.userId, projectMembers.userId)),
      )
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(
        and(
          eq(projectMembers.workspaceId, me.workspaceId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId),
        ),
      );
    if (!existing) throw notFound("Member not found");

    if (current.visibility === "private" && existing.role === "manager" && role !== "manager") {
      const others = await countOtherManagers(tx, me.workspaceId, projectId, targetUserId);
      if (others === 0) {
        throw conflict("project.last_manager", "A private project needs at least one manager");
      }
    }

    await tx
      .update(projectMembers)
      .set({ role })
      .where(
        and(
          eq(projectMembers.workspaceId, me.workspaceId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId),
        ),
      );

    return {
      project: current,
      member: toProjectMember({ ...existing, role }),
    };
  });
  await publishProject(deps, me.workspaceId, project, "project.updated");
  return member;
}

export async function removeProjectMember(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  targetUserId: string,
): Promise<void> {
  const viewer = viewerOf(me);
  const { afterAudience } = await deps.db.transaction(async (tx) => {
    const current = await requireLockedProject(tx, viewer, projectId, "no key update", "manage_members");
    if (current.visibility !== "private") {
      throw conflict("project.not_private", "Only private projects manage explicit members");
    }
    const txDb = tx as unknown as Db;

    const [existing] = await tx
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.workspaceId, me.workspaceId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId),
        ),
      );
    if (!existing) throw notFound("Member not found");

    if (current.visibility === "private" && existing.role === "manager") {
      const others = await countOtherManagers(tx, me.workspaceId, projectId, targetUserId);
      if (others === 0) {
        throw conflict("project.last_manager", "A private project needs at least one manager");
      }
    }

    await tx
      .delete(projectMembers)
      .where(
        and(
          eq(projectMembers.workspaceId, me.workspaceId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, targetUserId),
        ),
      );

    return { afterAudience: await projectAudienceUserIds(txDb, me.workspaceId, current) };
  });

  if (afterAudience !== "workspace" && !afterAudience.includes(targetUserId)) {
    deps.hub.toUser(me.workspaceId, targetUserId, { type: "project.deleted", projectId });
  }
  emitProjectEvent(deps, me.workspaceId, afterAudience, "project.updated", projectId);
}

// ---- Project custom statuses ----

export async function listProjectStatuses(
  db: Db,
  me: WorkspaceMember,
  projectId: string,
): Promise<ProjectStatus[]> {
  await requireProjectAccess(db, viewerOf(me), projectId, "view");
  const rows = await projectStatusesIn(db, me.workspaceId, projectId);
  return rows.map(toProjectStatus);
}

export async function createProjectStatus(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  input: IssueColumnInput,
): Promise<{ status: ProjectStatus; statuses: ProjectStatus[] }> {
  const viewer = viewerOf(me);
  const { project, createdId, rows } = await deps.db.transaction(async (tx) => {
    const current = await requireLockedProject(tx, viewer, projectId, "share", "manage_statuses");
    await lockColumns(tx, me.workspaceId);

    const cols = await projectStatusesIn(tx, me.workspaceId, projectId);
    const after = input.afterId ? cols.find((x) => x.id === input.afterId) : undefined;
    if (input.afterId && (!after || after.stage !== input.stage)) {
      throw new HttpError(400, "issue.column_stage", "Put the status next to one of the same stage");
    }
    const [col] = await tx
      .insert(boardColumns)
      .values({
        id: newId("col"),
        workspaceId: me.workspaceId,
        projectId,
        name: input.name,
        stage: input.stage,
        color: input.color ?? null,
        position: cols.length,
        agentId: null,
      })
      .returning();
    if (!col) throw new Error("project status insert returned nothing");

    const sameStage = cols.filter((x) => x.stage === input.stage);
    const anchor = after ?? sameStage[sameStage.length - 1];
    const ordered = [...cols];
    ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, col);
    await saveColumnOrder(tx, ordered);
    return {
      project: current,
      createdId: col.id,
      rows: await projectStatusesIn(tx, me.workspaceId, projectId),
    };
  });
  await publishProject(deps, me.workspaceId, project, "project.updated");
  const statuses = rows.map(toProjectStatus);
  const status = statuses.find((s) => s.id === createdId);
  if (!status) throw new Error("created project status missing");
  return { status, statuses };
}

export async function updateProjectStatus(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  statusId: string,
  input: IssueColumnPatch,
): Promise<{ status: ProjectStatus; statuses: ProjectStatus[] }> {
  const viewer = viewerOf(me);
  const at = deps.now();
  if (input.agentId !== undefined) {
    if (!can(me.role, "configure")) throw forbidden("Only an admin sets the agent of a status");
    if (input.agentId) {
      const agent = await agentInWorkspace(deps.db, me.workspaceId, input.agentId);
      if (!agent || agent.archivedAt) throw notFound("Agent not found");
      await requireCanTalk(deps.db, agent, me.userId);
    }
  }

  const { project, rows } = await deps.db.transaction(async (tx) => {
    // Canonical lock order: `projects FOR SHARE` -> `issue-board` -> `board-columns` -> `issues`.
    const current = await requireLockedProject(tx, viewer, projectId, "share", "manage_statuses");
    if (input.stage !== undefined) await lockBoard(tx, me.workspaceId);
    await lockColumns(tx, me.workspaceId);

    if (input.agentId && !projectAllowsAgentDelegation(current)) {
      throw forbidden("Agents cannot be assigned to statuses in a private project");
    }

    const cols = await projectStatusesIn(tx, me.workspaceId, projectId);
    const col = cols.find((x) => x.id === statusId);
    if (!col) throw notFound("Status not found");

    const nextStage = input.stage ?? col.stage;
    const stageChanged = nextStage !== col.stage;
    if (stageChanged && cols.filter((x) => x.stage === col.stage).length <= 1) {
      throw conflict("issue.column_last_of_stage", "Each stage keeps at least one status");
    }

    const set: Partial<typeof boardColumns.$inferInsert> = {};
    if (input.name !== undefined) set.name = input.name;
    if (input.color !== undefined) set.color = input.color;
    if (input.stage !== undefined) set.stage = input.stage;
    if (input.agentId !== undefined) set.agentId = input.agentId;
    if (Object.keys(set).length > 0) {
      await tx
        .update(boardColumns)
        .set(set)
        .where(
          and(
            eq(boardColumns.id, col.id),
            eq(boardColumns.workspaceId, me.workspaceId),
            eq(boardColumns.projectId, projectId),
          ),
        );
    }

    if (
      stageChanged &&
      ((col.stage !== "done" && nextStage === "done") || (col.stage === "done" && nextStage !== "done"))
    ) {
      // Pre-lock affected issue rows in ascending `id` order before updating so non-column bulk edits
      // (`projects FOR SHARE -> issues asc id FOR NO KEY UPDATE`) cannot form a circular wait (S3).
      await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.columnId, col.id)))
        .orderBy(asc(issues.id))
        .for("no key update");
      if (col.stage !== "done" && nextStage === "done") {
        await tx
          .update(issues)
          .set({
            completedAt: sql`coalesce(${issues.completedAt}, ${at.toISOString()}::timestamptz)`,
            updatedAt: at,
          })
          .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.columnId, col.id)));
      } else {
        await tx
          .update(issues)
          .set({ completedAt: null, updatedAt: at })
          .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.columnId, col.id)));
      }
    }

    if (stageChanged || input.index !== undefined) {
      const updatedCol: ColumnRow = { ...col, ...set, stage: nextStage };
      const rest = cols.filter((x) => x.id !== col.id);
      if (stageChanged) {
        const sameStage = rest.filter((x) => x.stage === nextStage);
        const anchor = sameStage[sameStage.length - 1];
        const ordered = [...rest];
        if (input.index !== undefined) {
          const first = ordered.findIndex((x) => x.stage === nextStage);
          const count = sameStage.length + 1;
          if (first >= 0) {
            ordered.splice(Math.min(Math.max(input.index, first), first + count - 1), 0, updatedCol);
          } else {
            ordered.push(updatedCol);
          }
        } else {
          ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, updatedCol);
        }
        await saveColumnOrder(tx, ordered);
      } else if (input.index !== undefined) {
        const first = cols.findIndex((x) => x.stage === col.stage);
        const count = cols.filter((x) => x.stage === col.stage).length;
        rest.splice(Math.min(Math.max(input.index, first), first + count - 1), 0, updatedCol);
        await saveColumnOrder(tx, rest);
      }
    }

    return {
      project: current,
      rows: await projectStatusesIn(tx, me.workspaceId, projectId),
    };
  });

  await publishProject(deps, me.workspaceId, project, "project.updated");
  const statuses = rows.map(toProjectStatus);
  const status = statuses.find((s) => s.id === statusId);
  if (!status) throw notFound("Status not found");
  return { status, statuses };
}

export async function deleteProjectStatus(
  deps: AppDeps,
  me: WorkspaceMember,
  projectId: string,
  statusId: string,
  moveTo?: string,
): Promise<ProjectStatus[]> {
  const viewer = viewerOf(me);
  const at = deps.now();
  const { project, rows } = await deps.db.transaction(async (tx) => {
    const current = await requireLockedProject(tx, viewer, projectId, "share", "manage_statuses");
    await lockBoard(tx, me.workspaceId);
    await lockColumns(tx, me.workspaceId);

    const cols = await projectStatusesIn(tx, me.workspaceId, projectId);
    const col = cols.find((x) => x.id === statusId);
    if (!col) throw notFound("Status not found");

    if (cols.filter((x) => x.stage === col.stage).length <= 1) {
      throw conflict("issue.column_last_of_stage", "Each stage keeps at least one status");
    }

    // Pre-lock every remapped issue in ascending `id` order (`FOR NO KEY UPDATE`) before running the
    // board-position-ordered remap UPDATE so concurrent non-column bulk edits cannot deadlock (S3).
    const linkedRows = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.columnId, col.id)))
      .orderBy(asc(issues.id))
      .for("no key update");
    const hasLinked = linkedRows.length > 0;

    const target = moveTo !== undefined ? cols.find((x) => x.id === moveTo) : undefined;
    if (moveTo !== undefined && (!target || target.id === col.id)) {
      throw new HttpError(400, "issue.column_move_to", "Pick another status of this project");
    }
    if (hasLinked && !target) {
      throw new HttpError(400, "issue.column_move_to", "Choose a target status for this column's tasks");
    }

    if (hasLinked && target) {
      const atIso = at.toISOString();
      const completedExpr =
        col.stage !== "done" && target.stage === "done"
          ? sql`coalesce("completed_at", ${atIso}::timestamptz)`
          : col.stage === "done" && target.stage !== "done"
            ? sql`null`
            : sql`"completed_at"`;
      await tx.execute(sql`
        update ${issues}
        set "column_id" = ${target.id},
            "board_position" = m.top + v.rn,
            "completed_at" = ${completedExpr},
            "updated_at" = ${atIso}::timestamptz
        from (
          select "id", row_number() over (order by "board_position", "number" desc) as rn
          from ${issues}
          where "workspace_id" = ${me.workspaceId} and "column_id" = ${col.id}
        ) as v,
        (
          select coalesce(max("board_position"), -1) as top
          from ${issues}
          where "workspace_id" = ${me.workspaceId} and "column_id" = ${target.id}
        ) as m
        where ${issues.id} = v."id"
      `);
    }

    await tx
      .delete(boardColumns)
      .where(
        and(
          eq(boardColumns.id, col.id),
          eq(boardColumns.workspaceId, me.workspaceId),
          eq(boardColumns.projectId, projectId),
        ),
      );
    await saveColumnOrder(
      tx,
      cols.filter((x) => x.id !== col.id),
    );
    return {
      project: current,
      rows: await projectStatusesIn(tx, me.workspaceId, projectId),
    };
  });

  await publishProject(deps, me.workspaceId, project, "project.updated");
  return rows.map(toProjectStatus);
}
