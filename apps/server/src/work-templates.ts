// Work templates (project and task templates) with atomic application.
//
// Access rules (mirroring D7 for work tags + work-access.ts for project scopes):
// - `GET /work-templates`: returns workspace-global templates (`project_id IS NULL`) plus templates of projects
//   visible via `visibleProjectsSql(me)`. With `?projectId=`, requires project `view` (404 when invisible).
// - `POST /work-templates`: project-scoped requires `edit_task` (404 invisible, 403 viewer); global allows any
//   workspace member.
// - `PATCH` / `DELETE /work-templates/:templateId`: project-scoped requires `manage` (404 when project is
//   invisible); global requires workspace admin/owner (`can(me.role, "configure")`).
// - `POST /work-templates/:templateId/apply`: requires read access on the source template (404 when invisible)
//   and write access on the destination (`sectorId` for project templates; `projectId` `create_task` for task
//   templates), then creates the full project (statuses + root tasks + subtasks + checklists/items) or full
//   task (root task + subtasks + checklists/items) in one atomic transaction.
import {
  type ActorRef,
  can,
  type IssueStage,
  type ProjectTone,
  type ProjectVisibility,
  type WorkTemplate,
  type WorkTemplateApplyInput,
  type WorkTemplateApplyResult,
  type WorkTemplateInput,
  type WorkTemplateKind,
  type WorkTemplatePatch,
  type WorkTemplatePayload,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, isNull, max, or, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "./context";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./http";
import {
  columnsForBoardTx,
  createIssueTx,
  lockBoard,
  lockColumns,
  lockParents,
  lockProjectsShare,
  ProjectLockRetryError,
  readColumnsForBoard,
  STAGES,
} from "./issues";
import { createChecklistItemTx, createChecklistTx } from "./project-extras";
import { DEFAULT_PROJECT_STATUSES, publishProject, requireWritableSector } from "./projects";
import { type ProjectRow, projectAccess, requireProjectAccess, visibleProjectsSql } from "./work-access";

const { workTemplates, projects, projectMembers, boardColumns } = schema;

type TemplateRow = typeof workTemplates.$inferSelect;

export const MAX_TEMPLATE_TASKS = 50;
export const MAX_TEMPLATE_TOTAL_ISSUES = 200;
export const MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL = 500;

export function toWorkTemplate(row: TemplateRow): WorkTemplate {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    name: row.name,
    description: row.description,
    payload: row.payload,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Resolves the status rows to seed for a project template, preserving custom statuses in stage order and
 * defensively filling any stage protected by `projects.ts` (`todo`, `in_progress`, `reviewing`, `done`,
 * `canceled`) from `DEFAULT_PROJECT_STATUSES` (S6).
 */
export function resolveProjectTemplateStatuses(
  statuses?: WorkTemplatePayload["statuses"],
): readonly { name: string; stage: IssueStage; color?: ProjectTone | null }[] {
  if (!statuses || statuses.length === 0) return DEFAULT_PROJECT_STATUSES;
  const covered = new Set(statuses.map((s) => s.stage));
  const missing = DEFAULT_PROJECT_STATUSES.filter((def) => !covered.has(def.stage));
  return [...statuses, ...missing].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
}

export function validateTemplatePayload(kind: WorkTemplateKind, payload: WorkTemplatePayload): void {
  if (kind === "task") {
    if (!payload.task) {
      throw badRequest("A task template requires a task definition");
    }
    if (payload.tasks !== undefined || payload.statuses !== undefined) {
      throw badRequest("A task template cannot define project tasks or statuses");
    }
    const subtasks = payload.task.subtasks?.length ?? 0;
    if (1 + subtasks > MAX_TEMPLATE_TOTAL_ISSUES) {
      throw badRequest(`A template can create at most ${MAX_TEMPLATE_TOTAL_ISSUES} tasks and subtasks`);
    }
    const itemCount = (payload.task.checklists ?? []).reduce((sum, cl) => sum + cl.items.length, 0);
    if (itemCount > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL) {
      throw badRequest(
        `A template can include at most ${MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL} checklist items`,
      );
    }
    return;
  }
  if (payload.task !== undefined) {
    throw badRequest("A project template uses tasks instead of task");
  }
  if (payload.statuses && payload.statuses.length > 0) {
    const covered = new Set(payload.statuses.map((s) => s.stage));
    const missingStages = STAGES.filter((stage) => !covered.has(stage));
    if (missingStages.length > 0) {
      throw badRequest(
        `Custom project statuses must include at least one status per stage (missing: ${missingStages.join(", ")})`,
      );
    }
  }
  const tasks = payload.tasks ?? [];
  if (tasks.length > MAX_TEMPLATE_TASKS) {
    throw badRequest(`A project template can include at most ${MAX_TEMPLATE_TASKS} root tasks`);
  }
  let totalIssues = 0;
  let totalItems = 0;
  for (const task of tasks) {
    totalIssues += 1 + (task.subtasks?.length ?? 0);
    for (const cl of task.checklists ?? []) {
      totalItems += cl.items.length;
    }
  }
  if (totalIssues > MAX_TEMPLATE_TOTAL_ISSUES) {
    throw badRequest(`A template can create at most ${MAX_TEMPLATE_TOTAL_ISSUES} tasks and subtasks`);
  }
  if (totalItems > MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL) {
    throw badRequest(`A template can include at most ${MAX_TEMPLATE_CHECKLIST_ITEMS_TOTAL} checklist items`);
  }
}

export async function listWorkTemplates(
  db: Db,
  me: WorkspaceMember,
  opts: { projectId?: string; kind?: WorkTemplateKind } = {},
): Promise<WorkTemplate[]> {
  if (opts.projectId) {
    await requireProjectAccess(db, me, opts.projectId, "view");
    const rows = await db
      .select()
      .from(workTemplates)
      .where(
        and(
          eq(workTemplates.workspaceId, me.workspaceId),
          or(isNull(workTemplates.projectId), eq(workTemplates.projectId, opts.projectId)),
          opts.kind ? eq(workTemplates.kind, opts.kind) : undefined,
        ),
      )
      .orderBy(asc(workTemplates.name), asc(workTemplates.id));
    return rows.map(toWorkTemplate);
  }
  const rows = await db
    .select()
    .from(workTemplates)
    .where(
      and(
        eq(workTemplates.workspaceId, me.workspaceId),
        sql`(${workTemplates.projectId} is null or ${workTemplates.projectId} in (
          select ${projects.id} from ${projects} where ${visibleProjectsSql(me)}
        ))`,
        opts.kind ? eq(workTemplates.kind, opts.kind) : undefined,
      ),
    )
    .orderBy(asc(workTemplates.name), asc(workTemplates.id));
  return rows.map(toWorkTemplate);
}

export async function createWorkTemplate(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WorkTemplateInput,
): Promise<WorkTemplate> {
  validateTemplatePayload(input.kind, input.payload);
  const at = deps.now();
  const projectId = input.projectId ?? null;
  let project: ProjectRow | null = null;
  const created = await deps.db.transaction(async (tx) => {
    if (projectId !== null) {
      await lockProjectsShare(tx, me.workspaceId, [projectId]);
      project = (await requireProjectAccess(tx as unknown as Db, me, projectId, "edit_task")).project;
    }
    const [row] = await tx
      .insert(workTemplates)
      .values({
        id: newId("wtpl"),
        workspaceId: me.workspaceId,
        projectId,
        kind: input.kind,
        name: input.name,
        description: input.description ?? null,
        payload: input.payload,
        createdBy: me.userId,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!row) throw new Error("work template insert returned nothing");
    return row;
  });
  if (project) await publishProject(deps, me.workspaceId, project, "project.updated");
  else deps.hub.toWorkspace(me.workspaceId, { type: "work_template.list_updated" });
  return toWorkTemplate(created);
}

export async function updateWorkTemplate(
  deps: AppDeps,
  me: WorkspaceMember,
  templateId: string,
  patch: WorkTemplatePatch,
): Promise<WorkTemplate> {
  const at = deps.now();
  let project: ProjectRow | null = null;
  const updated = await deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(workTemplates)
      .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, templateId)))
      .for("no key update");
    if (!existing) throw notFound("Template not found");
    if (existing.projectId !== null) {
      try {
        project = (await requireProjectAccess(tx as unknown as Db, me, existing.projectId, "manage")).project;
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw notFound("Template not found");
        throw err;
      }
    } else if (!can(me.role, "configure")) {
      throw forbidden("Only an admin can edit a workspace template");
    }
    if (patch.payload !== undefined) {
      validateTemplatePayload(existing.kind, patch.payload);
    }
    const set: Partial<typeof workTemplates.$inferInsert> = { updatedAt: at };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.payload !== undefined) set.payload = patch.payload;
    const [next] = await tx
      .update(workTemplates)
      .set(set)
      .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, existing.id)))
      .returning();
    if (!next) throw notFound("Template not found");
    return next;
  });
  if (project) await publishProject(deps, me.workspaceId, project, "project.updated");
  else deps.hub.toWorkspace(me.workspaceId, { type: "work_template.list_updated" });
  return toWorkTemplate(updated);
}

export async function deleteWorkTemplate(
  deps: AppDeps,
  me: WorkspaceMember,
  templateId: string,
): Promise<void> {
  let project: ProjectRow | null = null;
  await deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(workTemplates)
      .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, templateId)))
      .for("update");
    if (!existing) throw notFound("Template not found");
    if (existing.projectId !== null) {
      try {
        project = (await requireProjectAccess(tx as unknown as Db, me, existing.projectId, "manage")).project;
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw notFound("Template not found");
        throw err;
      }
    } else if (!can(me.role, "configure")) {
      throw forbidden("Only an admin can delete a workspace template");
    }
    await tx
      .delete(workTemplates)
      .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, existing.id)));
  });
  if (project) await publishProject(deps, me.workspaceId, project, "project.updated");
  else deps.hub.toWorkspace(me.workspaceId, { type: "work_template.list_updated" });
}

export async function applyWorkTemplate(
  deps: AppDeps,
  me: WorkspaceMember,
  templateId: string,
  input: WorkTemplateApplyInput,
): Promise<WorkTemplateApplyResult> {
  const by: ActorRef = { type: "person", id: me.userId };
  let hintProjectIds: string[] = [];

  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await deps.db
      .select({ id: workTemplates.id, kind: workTemplates.kind, projectId: workTemplates.projectId })
      .from(workTemplates)
      .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, templateId)));
    if (!probe) throw notFound("Template not found");

    const probedDestProjectId =
      probe.kind === "task" ? (input.projectId !== undefined ? input.projectId : probe.projectId) : null;

    const lockProjectIds = [
      ...new Set([
        ...hintProjectIds,
        ...(probe.projectId ? [probe.projectId] : []),
        ...(probedDestProjectId ? [probedDestProjectId] : []),
      ]),
    ].sort();

    try {
      const at = deps.now();
      const outcome = await deps.db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const lockedProjects = await lockProjectsShare(tx, me.workspaceId, lockProjectIds);

        const [tpl] = await tx
          .select()
          .from(workTemplates)
          .where(and(eq(workTemplates.workspaceId, me.workspaceId), eq(workTemplates.id, templateId)))
          .for("share");
        if (!tpl) throw notFound("Template not found");

        if (tpl.projectId !== null) {
          if (!lockedProjects.has(tpl.projectId)) {
            throw new ProjectLockRetryError([...lockedProjects, tpl.projectId]);
          }
          const srcAccess = await projectAccess(txDb, me, tpl.projectId);
          if (!srcAccess?.canView) throw notFound("Template not found");
        }

        if (tpl.kind === "project") {
          const projectName = input.name?.trim() || tpl.name;
          if (!projectName || projectName.length > 120) {
            throw badRequest("Project name must be 1 to 120 characters");
          }
          const sectorId = input.sectorId ?? null;
          // D1: sector-bound projects default to `sector`; workspace-level projects default to `workspace`.
          const visibility: ProjectVisibility = input.visibility ?? (sectorId ? "sector" : "workspace");
          if (visibility === "sector" && !sectorId) {
            throw badRequest("A sector project requires a sectorId");
          }
          if (sectorId !== null) {
            await requireWritableSector(tx, me, sectorId);
          }

          await lockBoard(tx, me.workspaceId);
          await lockColumns(tx, me.workspaceId);
          await lockParents(tx, me.workspaceId);

          const [top] = await tx
            .select({ top: max(projects.position) })
            .from(projects)
            .where(eq(projects.workspaceId, me.workspaceId));
          const position = top?.top !== null && top?.top !== undefined ? top.top + 1 : 0;

          const [createdProject] = await tx
            .insert(projects)
            .values({
              id: newId("prj"),
              workspaceId: me.workspaceId,
              sectorId,
              name: projectName,
              description: tpl.description ?? null,
              color: tpl.payload.color ?? "cobalt",
              icon: tpl.payload.icon ?? null,
              visibility,
              position,
              defaultView: tpl.payload.defaultView ?? "list",
              archivedAt: null,
              createdBy: me.userId,
              createdAt: at,
              updatedAt: at,
            })
            .returning();
          if (!createdProject) throw new Error("project insert returned nothing");

          if (visibility === "private") {
            await tx.insert(projectMembers).values({
              workspaceId: me.workspaceId,
              projectId: createdProject.id,
              userId: me.userId,
              role: "manager",
              createdAt: at,
            });
          }

          const templateStatuses = resolveProjectTemplateStatuses(tpl.payload.statuses);
          const statusRows = (
            await tx
              .insert(boardColumns)
              .values(
                templateStatuses.map((s, idx) => ({
                  id: newId("col"),
                  workspaceId: me.workspaceId,
                  projectId: createdProject.id,
                  name: s.name,
                  stage: s.stage,
                  color: s.color ?? null,
                  position: idx,
                  agentId: null,
                })),
              )
              .returning()
          ).sort((a, b) => a.position - b.position);

          const defaultCol = statusRows.find((c) => c.stage === "todo") ?? statusRows[0];
          if (!defaultCol) throw new Error("project statuses insert returned nothing");
          const resolveCol = (statusName?: string) => {
            if (!statusName) return defaultCol;
            const needle = statusName.trim().toLowerCase();
            return statusRows.find((c) => c.name.trim().toLowerCase() === needle) ?? defaultCol;
          };

          const txLockedProjects = new Set([...lockedProjects, createdProject.id]);
          const afterCommits: (() => Promise<void>)[] = [];

          for (const taskDef of tpl.payload.tasks ?? []) {
            const rootCol = resolveCol(taskDef.statusName);
            const rootCreated = await createIssueTx(
              deps,
              tx,
              {
                workspaceId: me.workspaceId,
                title: taskDef.title,
                description: taskDef.description ?? "",
                priority: taskDef.priority ?? "none",
                labels: taskDef.labels ?? [],
                projectId: createdProject.id,
                columnId: rootCol.id,
                source: { kind: "manual" },
                author: by,
                viewer: me,
              },
              {
                lockedProjectIds: txLockedProjects,
                boardLocked: true,
                columnsLocked: true,
                parentsLocked: true,
              },
            );
            afterCommits.push(rootCreated.afterCommit);

            for (const [subIdx, sub] of (taskDef.subtasks ?? []).entries()) {
              const subCreated = await createIssueTx(
                deps,
                tx,
                {
                  workspaceId: me.workspaceId,
                  title: sub.title,
                  description: sub.description ?? "",
                  priority: sub.priority ?? "none",
                  parentId: rootCreated.row.id,
                  projectId: createdProject.id,
                  columnId: defaultCol.id,
                  subtaskPosition: subIdx,
                  source: { kind: "manual" },
                  author: by,
                  viewer: me,
                },
                {
                  lockedProjectIds: txLockedProjects,
                  boardLocked: true,
                  columnsLocked: true,
                  parentsLocked: true,
                },
              );
              afterCommits.push(subCreated.afterCommit);
            }

            for (const [clIdx, cl] of (taskDef.checklists ?? []).entries()) {
              const checklistRow = await createChecklistTx(
                tx,
                me.workspaceId,
                rootCreated.row.id,
                { title: cl.title, position: clIdx },
                at,
              );
              for (const [itemIdx, itemTitle] of cl.items.entries()) {
                await createChecklistItemTx(
                  tx,
                  me.workspaceId,
                  checklistRow.id,
                  { title: itemTitle, position: itemIdx },
                  at,
                );
              }
            }
          }

          return {
            kind: "project" as const,
            project: createdProject,
            afterCommits,
          };
        }

        // kind === "task"
        const taskDef = tpl.payload.task;
        if (!taskDef) throw badRequest("Task template has no task definition");

        const destProjectId = input.projectId !== undefined ? input.projectId : tpl.projectId;
        if (destProjectId !== null) {
          if (!lockedProjects.has(destProjectId)) {
            throw new ProjectLockRetryError([...lockedProjects, destProjectId]);
          }
          await requireProjectAccess(txDb, me, destProjectId, "create_task");
        }

        const rootTitle = input.name?.trim() || taskDef.title;
        if (!rootTitle || rootTitle.length > 300) {
          throw badRequest("Task title must be 1 to 300 characters");
        }

        const hasSubtasks = (taskDef.subtasks?.length ?? 0) > 0;
        await lockBoard(tx, me.workspaceId);
        await lockColumns(tx, me.workspaceId);
        if (hasSubtasks) await lockParents(tx, me.workspaceId);

        // Read strictly without seeding when an explicit columnId was requested; otherwise seed workspace
        // default columns inside `tx` under `lockColumns` after all ACL and input validations pass (S2).
        const cols =
          input.columnId !== undefined && input.columnId !== null
            ? await readColumnsForBoard(tx, me.workspaceId, destProjectId)
            : await columnsForBoardTx(tx, me.workspaceId, destProjectId);
        const defaultCol = cols.find((c) => c.stage === "todo") ?? cols[0];
        let targetCol = defaultCol;
        if (input.columnId !== undefined && input.columnId !== null) {
          targetCol = cols.find((c) => c.id === input.columnId);
          if (!targetCol) throw notFound("Column not found");
        } else if (taskDef.statusName) {
          const needle = taskDef.statusName.trim().toLowerCase();
          targetCol = cols.find((c) => c.name.trim().toLowerCase() === needle) ?? defaultCol;
        }
        if (!targetCol) throw notFound("Column not found");

        const afterCommits: (() => Promise<void>)[] = [];
        const rootCreated = await createIssueTx(
          deps,
          tx,
          {
            workspaceId: me.workspaceId,
            title: rootTitle,
            description: taskDef.description ?? "",
            priority: taskDef.priority ?? "none",
            labels: taskDef.labels ?? [],
            projectId: destProjectId,
            columnId: targetCol.id,
            source: { kind: "manual" },
            author: by,
            viewer: me,
          },
          {
            lockedProjectIds: lockedProjects,
            boardLocked: true,
            columnsLocked: true,
            parentsLocked: hasSubtasks,
          },
        );
        afterCommits.push(rootCreated.afterCommit);

        const subCol = defaultCol ?? targetCol;
        for (const [subIdx, sub] of (taskDef.subtasks ?? []).entries()) {
          const subCreated = await createIssueTx(
            deps,
            tx,
            {
              workspaceId: me.workspaceId,
              title: sub.title,
              description: sub.description ?? "",
              priority: sub.priority ?? "none",
              parentId: rootCreated.row.id,
              projectId: destProjectId,
              columnId: subCol.id,
              subtaskPosition: subIdx,
              source: { kind: "manual" },
              author: by,
              viewer: me,
            },
            {
              lockedProjectIds: lockedProjects,
              boardLocked: true,
              columnsLocked: true,
              parentsLocked: true,
            },
          );
          afterCommits.push(subCreated.afterCommit);
        }

        for (const [clIdx, cl] of (taskDef.checklists ?? []).entries()) {
          const checklistRow = await createChecklistTx(
            tx,
            me.workspaceId,
            rootCreated.row.id,
            { title: cl.title, position: clIdx },
            at,
          );
          for (const [itemIdx, itemTitle] of cl.items.entries()) {
            await createChecklistItemTx(
              tx,
              me.workspaceId,
              checklistRow.id,
              { title: itemTitle, position: itemIdx },
              at,
            );
          }
        }

        return {
          kind: "task" as const,
          issueId: rootCreated.row.id,
          afterCommits,
        };
      });

      if (outcome.kind === "project") {
        await publishProject(deps, me.workspaceId, outcome.project, "project.updated");
        for (const fn of outcome.afterCommits) await fn();
        return { projectId: outcome.project.id };
      }
      for (const fn of outcome.afterCommits) await fn();
      return { issueId: outcome.issueId };
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }

  throw conflict("version.stale", "The template or target project changed concurrently; try again");
}
