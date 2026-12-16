// Single RBAC-ready access boundary for projects, tasks and project-scoped resources.
//
// Policy (workspace role `member < admin < owner`, sector membership, project membership and channel visibility):
// - Workspace owner/admin (`can(role, "configure")`): full access to every project in the workspace, while still
//   respecting private channel / DM membership when an issue or file carries a `channelId`.
// - `workspace` project: workspace members view, create/edit tasks and delegate; creator, sector lead (when
//   `sectorId` is set) and workspace admins manage the project, statuses, members and task deletion.
// - `sector` project: only workspace admins or members of `sector_members` for `sectorId` (explicitly checking
//   `sectorAccess().member`; when `sectorId` is null, fail-closed to admins and creator). Leads, creator and
//   admins hold management capabilities.
// - `private` project: only workspace admins or `project_members` (`viewer` read-only, `editor` task writes and
//   delegation, `manager` full project capabilities).
//
// - Agents: editor access on `workspace` projects; on `sector` projects (with non-null `sectorId`), eligible
//   for delegation by an authorized member (`canDelegateToAgent`) and able to view/edit only tasks currently
//   delegated to them; blocked on `private` projects and null-sector `sector` projects.
//
// Both SQL (`visibleProjectsSql`, `visibleIssuesSql`) and JS (`resolveProjectAccess`, `seesIssue`) resolve
// workspace roles from `members` so callers without `viewer.role` (such as `routes/issue-fields` and
// `mcp-server`) get identical results. Invisible resources always answer 404; forbidden actions on visible
// resources answer 403.
import { can, type Role } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import {
  agentChannelsSql,
  canReadChannel,
  channelInWorkspace,
  isChannelMember,
  readableChannelsSql,
} from "./channels";
import type { WorkspaceMember } from "./context";
import { forbidden, HttpError, notFound } from "./http";
import { sectorAccess } from "./sectors";

const {
  projects,
  projectMembers,
  sectorMembers,
  members,
  issues,
  boardColumns,
  channels,
  channelMemberships,
} = schema;

export type ProjectRow = typeof projects.$inferSelect;
export type WorkIssueRow = typeof issues.$inferSelect;

export type ProjectAction =
  | "view"
  | "comment"
  | "create_task"
  | "edit_task"
  | "delete_task"
  | "manage"
  | "manage_statuses"
  | "manage_members"
  | "delegate";

export type TaskAction = "view" | "create" | "edit" | "delete" | "comment" | "delegate";

export interface ProjectAccess {
  project: ProjectRow;
  canView: boolean;
  canCreateTask: boolean;
  canEditTask: boolean;
  canDeleteTask: boolean;
  canManageProject: boolean;
  canManageStatuses: boolean;
  canManageMembers: boolean;
  canDelegate: boolean;
}

/** Who reads or acts on work items: a person, an agent, or an agent acting for a person (intersection). */
export interface WorkViewer {
  workspaceId: string;
  userId?: string;
  agentId?: string;
  role?: Role;
}

export type WorkAudience = "workspace" | string[];

const noAccess = (project: ProjectRow): ProjectAccess => ({
  project,
  canView: false,
  canCreateTask: false,
  canEditTask: false,
  canDeleteTask: false,
  canManageProject: false,
  canManageStatuses: false,
  canManageMembers: false,
  canDelegate: false,
});

const viewerOnlyAccess = (project: ProjectRow): ProjectAccess => ({
  ...noAccess(project),
  canView: true,
});

const editorAccess = (project: ProjectRow): ProjectAccess => ({
  ...noAccess(project),
  canView: true,
  canCreateTask: true,
  canEditTask: true,
  canDelegate: true,
});

const fullAccess = (project: ProjectRow): ProjectAccess => ({
  project,
  canView: true,
  canCreateTask: true,
  canEditTask: true,
  canDeleteTask: true,
  canManageProject: true,
  canManageStatuses: true,
  canManageMembers: true,
  canDelegate: true,
});

function isWorkspaceMemberSql(workspaceId: string, userId: string): SQL {
  return sql`exists (
    select 1 from ${members}
    where ${members.workspaceId} = ${workspaceId}
      and ${members.userId} = ${userId}
  )`;
}

function isWorkspaceAdminSql(workspaceId: string, userId: string): SQL {
  return sql`exists (
    select 1 from ${members}
    where ${members.workspaceId} = ${workspaceId}
      and ${members.userId} = ${userId}
      and ${members.role} in ('owner', 'admin')
  )`;
}

async function workspaceMemberOf(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMember | null> {
  const [row] = await db
    .select({
      workspaceId: members.workspaceId,
      userId: members.userId,
      role: members.role,
      handle: members.handle,
    })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return row ?? null;
}

/** SQL predicate on `projects`: projects visible to `viewer` (recognizing workspace admins in SQL). */
export function visibleProjectsSql(viewer: WorkViewer): SQL {
  const parts: SQL[] = [eq(projects.workspaceId, viewer.workspaceId)];
  if (viewer.agentId) {
    parts.push(eq(projects.visibility, "workspace"));
  }
  if (viewer.userId) {
    const uid = viewer.userId;
    const ws = viewer.workspaceId;
    parts.push(isWorkspaceMemberSql(ws, uid));
    if (!viewer.agentId) {
      parts.push(sql`(
        ${isWorkspaceAdminSql(ws, uid)}
        or ${projects.visibility} = 'workspace'
        or (${projects.visibility} = 'sector' and (
          (${projects.sectorId} is not null and exists (
            select 1 from ${sectorMembers}
            where ${sectorMembers.workspaceId} = ${projects.workspaceId}
              and ${sectorMembers.sectorId} = ${projects.sectorId}
              and ${sectorMembers.userId} = ${uid}
          ))
          or (${projects.sectorId} is null and ${projects.createdBy} = ${uid})
        ))
        or (${projects.visibility} = 'private' and exists (
          select 1 from ${projectMembers}
          where ${projectMembers.workspaceId} = ${projects.workspaceId}
            and ${projectMembers.projectId} = ${projects.id}
            and ${projectMembers.userId} = ${uid}
        ))
      )`);
    }
  } else if (!viewer.agentId) {
    parts.push(eq(projects.visibility, "workspace"));
  }
  return and(...parts) as SQL;
}

/** Whether a project allows delegating tasks to an agent (`workspace`, or `sector` with a live `sectorId`). */
export function projectAllowsAgentDelegation(project: Pick<ProjectRow, "visibility" | "sectorId">): boolean {
  if (project.visibility === "workspace") return true;
  if (project.visibility === "sector") return project.sectorId !== null;
  return false;
}

function isIssueDelegatedToAgent(issue: { delegate?: WorkIssueRow["delegate"] }, agentId: string): boolean {
  return issue.delegate?.type === "agent" && issue.delegate.id === agentId;
}

/** SQL predicate on `issues`: requires matching workspace, visible project (if any), and visible channel (if any). */
export function visibleIssuesSql(viewer: WorkViewer): SQL {
  const parts: SQL[] = [eq(issues.workspaceId, viewer.workspaceId)];
  if (viewer.userId) {
    parts.push(isWorkspaceMemberSql(viewer.workspaceId, viewer.userId));
  }
  const projectParts: SQL[] = [eq(projects.workspaceId, viewer.workspaceId)];
  if (viewer.userId) {
    projectParts.push(visibleProjectsSql({ workspaceId: viewer.workspaceId, userId: viewer.userId }));
  }
  if (viewer.agentId) {
    projectParts.push(sql`(
      ${projects.visibility} = 'workspace'
      or (
        ${projects.visibility} = 'sector'
        and ${projects.sectorId} is not null
        and ${issues.delegate}->>'type' = 'agent'
        and ${issues.delegate}->>'id' = ${viewer.agentId}
      )
    )`);
  } else if (!viewer.userId) {
    projectParts.push(eq(projects.visibility, "workspace"));
  }
  parts.push(
    sql`(${issues.projectId} is null or exists (
      select 1 from ${projects}
      where ${projects.id} = ${issues.projectId}
        and ${and(...projectParts)}
    ))`,
  );
  const channelReads: SQL[] = [];
  if (viewer.userId) {
    channelReads.push(
      sql`${issues.channelId} in ${readableChannelsSql({ workspaceId: viewer.workspaceId, userId: viewer.userId })}`,
    );
  }
  if (viewer.agentId) {
    channelReads.push(
      sql`(${issues.channelId} in ${agentChannelsSql(viewer.agentId)} and exists (
        select 1 from ${channels}
        where ${channels.id} = ${issues.channelId} and ${channels.workspaceId} = ${viewer.workspaceId}
      ))`,
    );
  }
  if (channelReads.length === 0) {
    parts.push(isNull(issues.channelId));
  } else {
    parts.push(sql`(${issues.channelId} is null or (${sql.join(channelReads, sql` and `)}))`);
  }
  return and(...parts) as SQL;
}

/** Excludes issues sitting in a `done` or `canceled` column across both workspace and project boards. */
export function openIssueStageSql(workspaceId: string): SQL {
  return sql`not exists (
    select 1 from ${boardColumns}
    where ${boardColumns.id} = ${issues.columnId}
      and ${boardColumns.workspaceId} = ${workspaceId}
      and ${boardColumns.stage} in ('done', 'canceled')
  )`;
}

async function safeSectorAccess(db: Db, member: WorkspaceMember, sectorId: string) {
  try {
    return await sectorAccess(db, member, sectorId);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
}

/** Resolves full capability flags for a loaded project row (JS parity with `visibleProjectsSql`). */
export async function resolveProjectAccess(
  db: Db,
  viewer: WorkViewer,
  project: ProjectRow,
): Promise<ProjectAccess> {
  if (project.workspaceId !== viewer.workspaceId) return noAccess(project);
  if (viewer.agentId) {
    if (project.visibility !== "workspace") return noAccess(project);
    if (viewer.userId) {
      const member = await workspaceMemberOf(db, viewer.workspaceId, viewer.userId);
      if (!member) return noAccess(project);
    }
    return editorAccess(project);
  }
  if (!viewer.userId) {
    return project.visibility === "workspace" ? viewerOnlyAccess(project) : noAccess(project);
  }
  const member = await workspaceMemberOf(db, viewer.workspaceId, viewer.userId);
  if (!member) return noAccess(project);
  if (can(member.role, "configure")) return fullAccess(project);
  const isCreator = project.createdBy !== null && project.createdBy === member.userId;

  if (project.visibility === "workspace") {
    const sec = project.sectorId ? await safeSectorAccess(db, member, project.sectorId) : null;
    return isCreator || sec?.manage ? fullAccess(project) : editorAccess(project);
  }
  if (project.visibility === "sector") {
    if (!project.sectorId) return isCreator ? fullAccess(project) : noAccess(project);
    const sec = await safeSectorAccess(db, member, project.sectorId);
    if (!sec?.member) return noAccess(project);
    return sec.manage || isCreator ? fullAccess(project) : editorAccess(project);
  }
  const [pm] = await db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.workspaceId, project.workspaceId),
        eq(projectMembers.projectId, project.id),
        eq(projectMembers.userId, member.userId),
      ),
    );
  if (!pm) return noAccess(project);
  if (pm.role === "manager") return fullAccess(project);
  if (pm.role === "editor") return editorAccess(project);
  return viewerOnlyAccess(project);
}

/** Looks up a project in the viewer's workspace and resolves its capabilities, or `null` when missing. */
export async function projectAccess(
  db: Db,
  viewer: WorkViewer,
  projectId: string,
): Promise<ProjectAccess | null> {
  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.workspaceId, viewer.workspaceId), eq(projects.id, projectId)));
  if (!project) return null;
  return resolveProjectAccess(db, viewer, project);
}

export function allowsProjectAction(access: ProjectAccess, action: ProjectAction): boolean {
  switch (action) {
    case "view":
      return access.canView;
    case "create_task":
      return access.canCreateTask;
    case "comment":
    case "edit_task":
      return access.canEditTask;
    case "delete_task":
      return access.canDeleteTask;
    case "manage":
      return access.canManageProject;
    case "manage_statuses":
      return access.canManageStatuses;
    case "manage_members":
      return access.canManageMembers;
    case "delegate":
      return access.canDelegate;
  }
}

/**
 * Batched project write capability check (`comment`/`edit_task`): returns the subset of `projectIds`
 * where `viewer` holds write access (excludes private `viewer` and non-members), with zero N+1 queries.
 */
export async function writableProjectIds(
  db: Db,
  viewer: WorkViewer,
  projectIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(projectIds)];
  if (uniqueIds.length === 0) return new Set();

  const rows = await db
    .select({
      id: projects.id,
      visibility: projects.visibility,
      sectorId: projects.sectorId,
      createdBy: projects.createdBy,
    })
    .from(projects)
    .where(and(eq(projects.workspaceId, viewer.workspaceId), inArray(projects.id, uniqueIds)));
  if (rows.length === 0) return new Set();

  if (viewer.agentId) {
    if (viewer.userId) {
      const member = await workspaceMemberOf(db, viewer.workspaceId, viewer.userId);
      if (!member) return new Set();
    }
    return new Set(rows.filter((p) => p.visibility === "workspace").map((p) => p.id));
  }
  if (!viewer.userId) return new Set();

  const member = await workspaceMemberOf(db, viewer.workspaceId, viewer.userId);
  if (!member) return new Set();
  if (can(member.role, "configure")) return new Set(rows.map((p) => p.id));

  const out = new Set<string>();
  const sectorChecks: { id: string; sectorId: string }[] = [];
  const privateIds: string[] = [];

  for (const p of rows) {
    if (p.visibility === "workspace") {
      out.add(p.id);
    } else if (p.visibility === "sector") {
      if (p.sectorId === null) {
        if (p.createdBy !== null && p.createdBy === member.userId) out.add(p.id);
      } else {
        sectorChecks.push({ id: p.id, sectorId: p.sectorId });
      }
    } else {
      privateIds.push(p.id);
    }
  }

  if (sectorChecks.length > 0) {
    const sectorIds = [...new Set(sectorChecks.map((s) => s.sectorId))];
    const secRows = await db
      .select({ sectorId: sectorMembers.sectorId })
      .from(sectorMembers)
      .where(
        and(
          eq(sectorMembers.workspaceId, viewer.workspaceId),
          eq(sectorMembers.userId, member.userId),
          inArray(sectorMembers.sectorId, sectorIds),
        ),
      );
    const joined = new Set(secRows.map((s) => s.sectorId));
    for (const s of sectorChecks) {
      if (joined.has(s.sectorId)) out.add(s.id);
    }
  }

  if (privateIds.length > 0) {
    const pmRows = await db
      .select({ projectId: projectMembers.projectId })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.workspaceId, viewer.workspaceId),
          eq(projectMembers.userId, member.userId),
          inArray(projectMembers.projectId, privateIds),
          inArray(projectMembers.role, ["editor", "manager"]),
        ),
      );
    for (const pm of pmRows) out.add(pm.projectId);
  }

  return out;
}

/** 404 when the project is missing or invisible; 403 when visible but `action` is denied. */
export async function requireProjectAccess(
  db: Db,
  viewer: WorkViewer,
  projectId: string,
  action: ProjectAction = "view",
): Promise<ProjectAccess> {
  const access = await projectAccess(db, viewer, projectId);
  if (!access?.canView) throw notFound("Project not found");
  if (!allowsProjectAction(access, action)) {
    throw forbidden("You don't have permission for this project action");
  }
  return access;
}

async function seesIssueChannel(
  db: Db,
  workspaceId: string,
  channelId: string | null,
  viewer: WorkViewer,
): Promise<boolean> {
  if (channelId === null) return true;
  if (!viewer.userId && !viewer.agentId) return false;
  if (viewer.userId && !(await canReadChannel(db, { workspaceId, userId: viewer.userId, channelId }))) {
    return false;
  }
  if (viewer.agentId) {
    const ch = await channelInWorkspace(db, workspaceId, channelId);
    if (!ch || !(await isChannelMember(db, ch.id, { type: "agent", id: viewer.agentId }))) return false;
  }
  return true;
}

/** Single delegation-eligibility boundary: `workspace` or live `sector` (`sectorId !== null`) + channel/member checks. */
export async function canDelegateToAgent(
  db: Db,
  scope: { workspaceId: string; projectId?: string | null; channelId: string | null },
  agentId: string,
  userId?: string | null,
): Promise<boolean> {
  if (scope.projectId) {
    const [project] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, scope.workspaceId), eq(projects.id, scope.projectId)));
    if (!project || !projectAllowsAgentDelegation(project)) return false;
    if (userId) {
      const access = await resolveProjectAccess(db, { workspaceId: scope.workspaceId, userId }, project);
      if (!access.canDelegate) return false;
    }
  } else if (userId && !(await workspaceMemberOf(db, scope.workspaceId, userId))) {
    return false;
  }
  return seesIssueChannel(db, scope.workspaceId, scope.channelId, {
    workspaceId: scope.workspaceId,
    agentId,
    ...(userId ? { userId } : {}),
  });
}

async function resolveIssueProjectAccess(
  db: Db,
  viewer: WorkViewer,
  issue: Pick<WorkIssueRow, "workspaceId"> & {
    projectId?: string | null;
    delegate?: WorkIssueRow["delegate"];
  },
): Promise<ProjectAccess | null> {
  if (!issue.projectId) return null;
  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.workspaceId, viewer.workspaceId), eq(projects.id, issue.projectId)));
  if (!project) return null;
  if (!viewer.agentId) return resolveProjectAccess(db, viewer, project);
  const agentAllowed =
    project.visibility === "workspace" ||
    (project.visibility === "sector" &&
      project.sectorId !== null &&
      isIssueDelegatedToAgent(issue, viewer.agentId));
  if (!agentAllowed) return noAccess(project);
  if (!viewer.userId) return editorAccess(project);
  const person = await resolveProjectAccess(
    db,
    { workspaceId: viewer.workspaceId, userId: viewer.userId },
    project,
  );
  if (!person.canView) return noAccess(project);
  return {
    ...editorAccess(project),
    canCreateTask: person.canCreateTask,
    canEditTask: person.canEditTask,
    canDelegate: person.canDelegate,
  };
}

/** JS parity with `visibleIssuesSql`: workspace + project (when set) + channel (when set), for person and agent. */
export async function seesIssue(
  db: Db,
  issue: Pick<WorkIssueRow, "workspaceId" | "channelId"> & {
    projectId?: string | null;
    delegate?: WorkIssueRow["delegate"];
  },
  viewer: WorkViewer,
): Promise<boolean> {
  if (issue.workspaceId !== viewer.workspaceId) return false;
  if (viewer.userId && !(await workspaceMemberOf(db, viewer.workspaceId, viewer.userId))) return false;
  if (issue.projectId) {
    const access = await resolveIssueProjectAccess(db, viewer, issue);
    if (!access?.canView) return false;
  }
  return seesIssueChannel(db, issue.workspaceId, issue.channelId, viewer);
}

function allowsTaskActionOnProject(access: ProjectAccess, action: TaskAction): boolean {
  switch (action) {
    case "view":
      return access.canView;
    case "create":
      return access.canCreateTask;
    case "edit":
    case "comment":
      return access.canEditTask;
    case "delete":
      return access.canDeleteTask;
    case "delegate":
      return access.canDelegate;
  }
}

/** Validates visibility (404) and capability (403) against an already-loaded (or locked) task row. */
export async function assertTaskAccess(
  db: Db,
  viewer: WorkViewer,
  issue: WorkIssueRow,
  action: TaskAction = "view",
): Promise<ProjectAccess | null> {
  if (issue.workspaceId !== viewer.workspaceId) throw notFound("Issue not found");
  const member = viewer.userId ? await workspaceMemberOf(db, viewer.workspaceId, viewer.userId) : null;
  if (viewer.userId && !member) throw notFound("Issue not found");
  const project = issue.projectId ? await resolveIssueProjectAccess(db, viewer, issue) : null;
  if (issue.projectId && !project?.canView) throw notFound("Issue not found");
  if (!(await seesIssueChannel(db, issue.workspaceId, issue.channelId, viewer))) {
    throw notFound("Issue not found");
  }
  if (action === "view") return project;
  if (project) {
    if (!allowsTaskActionOnProject(project, action)) {
      throw forbidden("You don't have permission for this task action");
    }
    return project;
  }
  if (!viewer.userId && !viewer.agentId) {
    throw forbidden("You don't have permission for this task action");
  }
  if (action === "delete") {
    const isAdmin = member ? can(member.role, "configure") : false;
    const isCreator =
      member !== null && issue.createdBy.type === "person" && issue.createdBy.id === member.userId;
    if (!isAdmin && !isCreator) throw forbidden("You don't have permission to delete this task");
  }
  return null;
}

/** 404 when the task is missing or invisible; 403 when visible but `action` is denied (e.g. private `viewer`). */
export async function requireTaskAccess(
  db: Db,
  viewer: WorkViewer,
  issueId: string,
  action: TaskAction = "view",
): Promise<{ issue: WorkIssueRow; project: ProjectAccess | null }> {
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.workspaceId, viewer.workspaceId)));
  if (!issue) throw notFound("Issue not found");
  const project = await assertTaskAccess(db, viewer, issue, action);
  return { issue, project };
}

/**
 * Exact set of user IDs who can view a project, or `"workspace"` when every workspace member sees it.
 * Used for realtime broadcasts (`publishIssue`, future `publishProject`) without leaking restricted items.
 */
export async function projectAudienceUserIds(
  db: Db,
  workspaceId: string,
  project: Pick<ProjectRow, "id" | "workspaceId" | "visibility" | "sectorId" | "createdBy">,
): Promise<WorkAudience> {
  if (project.workspaceId !== workspaceId) return [];
  if (project.visibility === "workspace") return "workspace";
  const admins = await db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.role, ["owner", "admin"])));
  const ids = new Set(admins.map((r) => r.userId));
  if (project.visibility === "sector") {
    if (project.sectorId) {
      const secMembers = await db
        .select({ userId: sectorMembers.userId })
        .from(sectorMembers)
        .innerJoin(
          members,
          and(eq(members.workspaceId, workspaceId), eq(members.userId, sectorMembers.userId)),
        )
        .where(and(eq(sectorMembers.workspaceId, workspaceId), eq(sectorMembers.sectorId, project.sectorId)));
      for (const m of secMembers) ids.add(m.userId);
    } else if (project.createdBy) {
      const creator = await workspaceMemberOf(db, workspaceId, project.createdBy);
      if (creator) ids.add(creator.userId);
    }
  } else {
    const pm = await db
      .select({ userId: projectMembers.userId })
      .from(projectMembers)
      .innerJoin(
        members,
        and(eq(members.workspaceId, workspaceId), eq(members.userId, projectMembers.userId)),
      )
      .where(and(eq(projectMembers.workspaceId, workspaceId), eq(projectMembers.projectId, project.id)));
    for (const m of pm) ids.add(m.userId);
  }
  return [...ids].sort();
}

/**
 * Exact set of user IDs who can view an issue (or project+channel-scoped file), or `"workspace"` ONLY when
 * both project scope (null or `workspace`) and channel scope (null or public channel) are workspace-wide.
 */
export async function issueAudience(
  db: Db,
  row: Pick<WorkIssueRow, "workspaceId" | "projectId" | "channelId">,
): Promise<WorkAudience> {
  let projAudience: WorkAudience = "workspace";
  if (row.projectId) {
    const [project] = await db
      .select({
        id: projects.id,
        workspaceId: projects.workspaceId,
        visibility: projects.visibility,
        sectorId: projects.sectorId,
        createdBy: projects.createdBy,
      })
      .from(projects)
      .where(and(eq(projects.workspaceId, row.workspaceId), eq(projects.id, row.projectId)));
    if (!project) return [];
    projAudience = await projectAudienceUserIds(db, row.workspaceId, project);
  }

  let chanAudience: WorkAudience = "workspace";
  if (row.channelId) {
    const channel = await channelInWorkspace(db, row.workspaceId, row.channelId);
    if (!channel) return [];
    if (!(channel.kind === "channel" && channel.visibility === "public")) {
      const people = await db
        .select({ userId: channelMemberships.memberId })
        .from(channelMemberships)
        .innerJoin(
          members,
          and(eq(members.workspaceId, row.workspaceId), eq(members.userId, channelMemberships.memberId)),
        )
        .where(
          and(eq(channelMemberships.channelId, channel.id), eq(channelMemberships.memberType, "person")),
        );
      chanAudience = [...new Set(people.map((p) => p.userId))].sort();
    }
  }

  if (projAudience === "workspace") return chanAudience;
  if (chanAudience === "workspace") return projAudience;
  const inChannel = new Set(chanAudience);
  return projAudience.filter((u) => inChannel.has(u));
}
