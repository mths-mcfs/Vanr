// Named checklists (with assignee/dueDate items) and structured work tags (workspace or project scoped).
//
// Access rules delegate to `work-access.ts`:
// - Checklists & items inherit their task's ACL (`view` on GET, `edit` on writes) and emit `publishIssue`.
// - Work tags: `GET /work-tags` returns workspace tags plus either the requested project's tags (requiring
//   project `view`) or tags of all visible projects (`visibleProjectsSql`). Creating a project tag requires
//   `edit_task`; deleting a project tag requires `manage`. Deleting a workspace-global tag (`projectId === null`)
//   requires `can(me.role, "configure")` (owner/admin, matching `deleteIssueField`, since `work_tags` has no
//   `created_by` column).
import {
  can,
  type IssueChecklist,
  type IssueChecklistInput,
  type IssueChecklistItem,
  type IssueChecklistItemInput,
  type IssueChecklistItemPatch,
  type IssueChecklistPatch,
  type WorkTag,
  type WorkTagInput,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, max, or, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "./context";
import { isUniqueViolation } from "./db-errors";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { publishIssue } from "./issues";
import { publishProject } from "./projects";
import {
  assertTaskAccess,
  type ProjectRow,
  requireProjectAccess,
  requireTaskAccess,
  visibleProjectsSql,
} from "./work-access";

const { issues, issueChecklists, issueChecklistItems, workTags, members, projects } = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ChecklistRow = typeof issueChecklists.$inferSelect;
type ChecklistItemRow = typeof issueChecklistItems.$inferSelect;
type WorkTagRow = typeof workTags.$inferSelect;

export function toChecklistItem(row: ChecklistItemRow): IssueChecklistItem {
  return {
    id: row.id,
    checklistId: row.checklistId,
    title: row.title,
    done: row.done,
    assigneeId: row.assigneeId,
    dueDate: row.dueDate,
    position: row.position,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toChecklist(row: ChecklistRow, items: readonly ChecklistItemRow[]): IssueChecklist {
  return {
    id: row.id,
    issueId: row.issueId,
    title: row.title,
    position: row.position,
    items: items.map(toChecklistItem),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toWorkTag(row: WorkTagRow): WorkTag {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    color: row.color,
    createdAt: row.createdAt.toISOString(),
  };
}

async function lockIssueForChecklist(
  tx: Tx,
  me: WorkspaceMember,
  issueId: string,
  mode: "share" | "no key update",
) {
  const [issue] = await tx
    .select()
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.workspaceId, me.workspaceId)))
    .for(mode);
  if (!issue) throw notFound("Issue not found");
  await assertTaskAccess(tx as unknown as Db, me, issue, "edit");
  return issue;
}

async function assertWorkspaceMember(tx: Tx, workspaceId: string, userId: string): Promise<void> {
  const [row] = await tx
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  if (!row) throw notFound("Member not found");
}

// ---- Transactional helpers (reused by templates in PR-6) ----

export async function createChecklistTx(
  tx: Tx,
  workspaceId: string,
  issueId: string,
  input: IssueChecklistInput,
  at: Date,
): Promise<ChecklistRow> {
  let position = input.position;
  if (position === undefined) {
    const [top] = await tx
      .select({ top: max(issueChecklists.position) })
      .from(issueChecklists)
      .where(and(eq(issueChecklists.workspaceId, workspaceId), eq(issueChecklists.issueId, issueId)));
    position = top?.top !== null && top?.top !== undefined ? top.top + 1 : 0;
  }
  const [row] = await tx
    .insert(issueChecklists)
    .values({
      id: newId("ichk"),
      workspaceId,
      issueId,
      title: input.title,
      position,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("checklist insert returned nothing");
  return row;
}

export async function createChecklistItemTx(
  tx: Tx,
  workspaceId: string,
  checklistId: string,
  input: IssueChecklistItemInput,
  at: Date,
): Promise<ChecklistItemRow> {
  if (input.assigneeId) {
    await assertWorkspaceMember(tx, workspaceId, input.assigneeId);
  }
  let position = input.position;
  if (position === undefined) {
    const [top] = await tx
      .select({ top: max(issueChecklistItems.position) })
      .from(issueChecklistItems)
      .where(
        and(
          eq(issueChecklistItems.workspaceId, workspaceId),
          eq(issueChecklistItems.checklistId, checklistId),
        ),
      );
    position = top?.top !== null && top?.top !== undefined ? top.top + 1 : 0;
  }
  const [row] = await tx
    .insert(issueChecklistItems)
    .values({
      id: newId("ichki"),
      workspaceId,
      checklistId,
      title: input.title,
      done: input.done ?? false,
      assigneeId: input.assigneeId ?? null,
      dueDate: input.dueDate ?? null,
      position,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("checklist item insert returned nothing");
  return row;
}

// ---- Checklists ----

export async function listIssueChecklists(
  db: Db,
  me: WorkspaceMember,
  issueId: string,
): Promise<IssueChecklist[]> {
  await requireTaskAccess(db, me, issueId, "view");
  const list = await db
    .select()
    .from(issueChecklists)
    .where(and(eq(issueChecklists.workspaceId, me.workspaceId), eq(issueChecklists.issueId, issueId)))
    .orderBy(asc(issueChecklists.position), asc(issueChecklists.createdAt), asc(issueChecklists.id));
  if (list.length === 0) return [];
  const items = await db
    .select()
    .from(issueChecklistItems)
    .where(
      and(
        eq(issueChecklistItems.workspaceId, me.workspaceId),
        inArray(
          issueChecklistItems.checklistId,
          list.map((c) => c.id),
        ),
      ),
    )
    .orderBy(
      asc(issueChecklistItems.position),
      asc(issueChecklistItems.createdAt),
      asc(issueChecklistItems.id),
    );
  const byChecklist = new Map<string, ChecklistItemRow[]>();
  for (const item of items) {
    const bucket = byChecklist.get(item.checklistId);
    if (bucket) bucket.push(item);
    else byChecklist.set(item.checklistId, [item]);
  }
  return list.map((c) => toChecklist(c, byChecklist.get(c.id) ?? []));
}

export async function createIssueChecklist(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  input: IssueChecklistInput,
): Promise<IssueChecklist> {
  const at = deps.now();
  const created = await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "no key update");
    const row = await createChecklistTx(tx, me.workspaceId, issueId, input, at);
    await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, issueId));
    return row;
  });
  await publishIssue(deps, issueId);
  return toChecklist(created, []);
}

export async function updateIssueChecklist(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  checklistId: string,
  patch: IssueChecklistPatch,
): Promise<IssueChecklist> {
  const at = deps.now();
  const { updated, items } = await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "share");
    const [existing] = await tx
      .select()
      .from(issueChecklists)
      .where(
        and(
          eq(issueChecklists.workspaceId, me.workspaceId),
          eq(issueChecklists.issueId, issueId),
          eq(issueChecklists.id, checklistId),
        ),
      )
      .for("no key update");
    if (!existing) throw notFound("Checklist not found");
    const set: Partial<typeof issueChecklists.$inferInsert> = { updatedAt: at };
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.position !== undefined) set.position = patch.position;
    const [next] = await tx
      .update(issueChecklists)
      .set(set)
      .where(eq(issueChecklists.id, existing.id))
      .returning();
    if (!next) throw notFound("Checklist not found");
    const checklistItems = await tx
      .select()
      .from(issueChecklistItems)
      .where(
        and(
          eq(issueChecklistItems.workspaceId, me.workspaceId),
          eq(issueChecklistItems.checklistId, existing.id),
        ),
      )
      .orderBy(
        asc(issueChecklistItems.position),
        asc(issueChecklistItems.createdAt),
        asc(issueChecklistItems.id),
      );
    return { updated: next, items: checklistItems };
  });
  await publishIssue(deps, issueId);
  return toChecklist(updated, items);
}

export async function deleteIssueChecklist(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  checklistId: string,
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "share");
    const deleted = await tx
      .delete(issueChecklists)
      .where(
        and(
          eq(issueChecklists.workspaceId, me.workspaceId),
          eq(issueChecklists.issueId, issueId),
          eq(issueChecklists.id, checklistId),
        ),
      )
      .returning({ id: issueChecklists.id });
    if (deleted.length === 0) throw notFound("Checklist not found");
  });
  await publishIssue(deps, issueId);
}

export async function createIssueChecklistItem(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  checklistId: string,
  input: IssueChecklistItemInput,
): Promise<IssueChecklistItem> {
  const at = deps.now();
  const created = await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "share");
    const [checklist] = await tx
      .select({ id: issueChecklists.id })
      .from(issueChecklists)
      .where(
        and(
          eq(issueChecklists.workspaceId, me.workspaceId),
          eq(issueChecklists.issueId, issueId),
          eq(issueChecklists.id, checklistId),
        ),
      )
      .for("no key update");
    if (!checklist) throw notFound("Checklist not found");
    return createChecklistItemTx(tx, me.workspaceId, checklist.id, input, at);
  });
  await publishIssue(deps, issueId);
  return toChecklistItem(created);
}

export async function updateIssueChecklistItem(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  checklistId: string,
  itemId: string,
  patch: IssueChecklistItemPatch,
): Promise<IssueChecklistItem> {
  const at = deps.now();
  const updated = await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "share");
    const [checklist] = await tx
      .select({ id: issueChecklists.id })
      .from(issueChecklists)
      .where(
        and(
          eq(issueChecklists.workspaceId, me.workspaceId),
          eq(issueChecklists.issueId, issueId),
          eq(issueChecklists.id, checklistId),
        ),
      );
    if (!checklist) throw notFound("Checklist not found");
    const [existing] = await tx
      .select()
      .from(issueChecklistItems)
      .where(
        and(
          eq(issueChecklistItems.workspaceId, me.workspaceId),
          eq(issueChecklistItems.checklistId, checklist.id),
          eq(issueChecklistItems.id, itemId),
        ),
      )
      .for("no key update");
    if (!existing) throw notFound("Checklist item not found");
    if (patch.assigneeId !== undefined && patch.assigneeId !== null) {
      await assertWorkspaceMember(tx, me.workspaceId, patch.assigneeId);
    }
    const set: Partial<typeof issueChecklistItems.$inferInsert> = { updatedAt: at };
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.done !== undefined) set.done = patch.done;
    if (patch.assigneeId !== undefined) set.assigneeId = patch.assigneeId;
    if (patch.dueDate !== undefined) set.dueDate = patch.dueDate;
    if (patch.position !== undefined) set.position = patch.position;
    const [next] = await tx
      .update(issueChecklistItems)
      .set(set)
      .where(eq(issueChecklistItems.id, existing.id))
      .returning();
    if (!next) throw notFound("Checklist item not found");
    return next;
  });
  await publishIssue(deps, issueId);
  return toChecklistItem(updated);
}

export async function deleteIssueChecklistItem(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  checklistId: string,
  itemId: string,
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    await lockIssueForChecklist(tx, me, issueId, "share");
    const [checklist] = await tx
      .select({ id: issueChecklists.id })
      .from(issueChecklists)
      .where(
        and(
          eq(issueChecklists.workspaceId, me.workspaceId),
          eq(issueChecklists.issueId, issueId),
          eq(issueChecklists.id, checklistId),
        ),
      );
    if (!checklist) throw notFound("Checklist not found");
    const deleted = await tx
      .delete(issueChecklistItems)
      .where(
        and(
          eq(issueChecklistItems.workspaceId, me.workspaceId),
          eq(issueChecklistItems.checklistId, checklist.id),
          eq(issueChecklistItems.id, itemId),
        ),
      )
      .returning({ id: issueChecklistItems.id });
    if (deleted.length === 0) throw notFound("Checklist item not found");
  });
  await publishIssue(deps, issueId);
}

// ---- Work Tags ----

export async function listWorkTags(
  db: Db,
  me: WorkspaceMember,
  opts: { projectId?: string } = {},
): Promise<WorkTag[]> {
  if (opts.projectId) {
    await requireProjectAccess(db, me, opts.projectId, "view");
    const rows = await db
      .select()
      .from(workTags)
      .where(
        and(
          eq(workTags.workspaceId, me.workspaceId),
          or(isNull(workTags.projectId), eq(workTags.projectId, opts.projectId)),
        ),
      )
      .orderBy(asc(workTags.nameLower), asc(workTags.id));
    return rows.map(toWorkTag);
  }
  const rows = await db
    .select()
    .from(workTags)
    .where(
      and(
        eq(workTags.workspaceId, me.workspaceId),
        sql`(${workTags.projectId} is null or ${workTags.projectId} in (
          select ${projects.id} from ${projects} where ${visibleProjectsSql(me)}
        ))`,
      ),
    )
    .orderBy(asc(workTags.nameLower), asc(workTags.id));
  return rows.map(toWorkTag);
}

export async function createWorkTag(
  deps: AppDeps,
  me: WorkspaceMember,
  input: WorkTagInput,
): Promise<WorkTag> {
  const at = deps.now();
  const projectId = input.projectId ?? null;
  const name = input.name.trim();
  const nameLower = name.toLowerCase();
  let project: ProjectRow | null = null;
  let created: WorkTagRow;
  try {
    created = await deps.db.transaction(async (tx) => {
      if (projectId !== null) {
        project = (await requireProjectAccess(tx as unknown as Db, me, projectId, "edit_task")).project;
      }
      const [row] = await tx
        .insert(workTags)
        .values({
          id: newId("wtag"),
          workspaceId: me.workspaceId,
          projectId,
          name,
          nameLower,
          color: input.color ?? "cobalt",
          createdAt: at,
        })
        .returning();
      if (!row) throw new Error("work tag insert returned nothing");
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw conflict("work_tag.duplicate", "A tag with that name already exists");
    }
    throw err;
  }
  if (project) await publishProject(deps, me.workspaceId, project, "project.updated");
  else deps.hub.toWorkspace(me.workspaceId, { type: "work_tag.list_updated" });
  return toWorkTag(created);
}

export async function deleteWorkTag(deps: AppDeps, me: WorkspaceMember, tagId: string): Promise<void> {
  let project: ProjectRow | null = null;
  await deps.db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(workTags)
      .where(and(eq(workTags.workspaceId, me.workspaceId), eq(workTags.id, tagId)))
      .for("update");
    if (!existing) throw notFound("Tag not found");
    if (existing.projectId !== null) {
      try {
        project = (await requireProjectAccess(tx as unknown as Db, me, existing.projectId, "manage")).project;
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) throw notFound("Tag not found");
        throw err;
      }
    } else if (!can(me.role, "configure")) {
      // Workspace-global tags have no `created_by` column: mirror `deleteIssueField` (admins/owners only).
      throw forbidden("Only an admin can delete a workspace tag");
    }
    await tx
      .delete(workTags)
      .where(and(eq(workTags.workspaceId, me.workspaceId), eq(workTags.id, existing.id)));
  });
  if (project) await publishProject(deps, me.workspaceId, project, "project.updated");
  else deps.hub.toWorkspace(me.workspaceId, { type: "work_tag.list_updated" });
}
