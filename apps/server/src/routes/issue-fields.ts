// Typed fields of the issues and saved views. A field: any member creates and edits it; removing it (its
// value leaves every issue) is for an admin. A view: its author edits and removes it; a shared one shows to the
// workspace and an admin may also take it down.
import type { IssueFieldInput, IssueFieldPatch, IssueViewInput, IssueViewPatch } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx } from "../context";
import { forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import {
  EMPTY_ISSUE_FILTER,
  FIELD_KINDS,
  fieldsOf,
  filterSchema,
  MAX_FIELDS,
  MAX_OPTIONS,
  MAX_RETIRED_OPTIONS,
  toField,
  toView,
  VIEW_TYPES,
  viewColumnsSchema,
  viewFieldKeySchema,
  viewSortSchema,
} from "../issue-fields";
import { visibleIssuesSql } from "../issues";
import { publishProject } from "../projects";
import {
  type ProjectAccess,
  type ProjectRow,
  projectAccess,
  requireProjectAccess,
  visibleProjectsSql,
} from "../work-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { issueFields, issueViews, issues, projects } = schema;
const id64 = z.string().min(1).max(64);
const listViewsQuery = z.object({ projectId: id64.optional() });

const optionsSchema = z
  .array(
    z.object({ id: z.string().min(1).max(64).optional(), label: z.string().trim().min(1).max(60) }).strict(),
  )
  .max(MAX_OPTIONS);

/** A new option gets an id; one that came with an id keeps it (the issues' values point at it). */
const withIds = (list: z.infer<typeof optionsSchema>) =>
  list.map((o) => ({ id: o.id ?? newId("opt"), label: o.label }));

async function fieldsReply(c: Ctx, workspaceId: string) {
  return c.json({ fields: (await fieldsOf(c.get("deps").db, workspaceId)).map(toField) });
}

export function registerIssueFields(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/issue-fields`, async (c) => {
    const me = requireMember(c);
    return fieldsReply(c, me.workspaceId);
  });

  app.post(`${WORKSPACE}/issue-fields`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(40),
          kind: z.enum(FIELD_KINDS),
          options: optionsSchema.optional(),
        })
        .strict() satisfies z.ZodType<IssueFieldInput>,
    );
    const current = await fieldsOf(db, me.workspaceId);
    if (current.length >= MAX_FIELDS)
      throw new HttpError(400, "issue.fields_full", `At most ${MAX_FIELDS} fields`);
    if (input.kind === "select" && !input.options?.length)
      throw new HttpError(400, "issue.field_options", "A select field needs at least one option");
    await db.insert(issueFields).values({
      id: newId("ifld"),
      workspaceId: me.workspaceId,
      name: input.name,
      kind: input.kind,
      options: input.kind === "select" ? withIds(input.options ?? []) : [],
      position: (current.at(-1)?.position ?? -1) + 1,
    });
    return fieldsReply(c, me.workspaceId);
  });

  // The name, the options and the order; the kind doesn't change (the stored values would be of another kind).
  app.patch(`${WORKSPACE}/issue-fields/:fieldId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(40).optional(),
          options: optionsSchema.optional(),
          index: z.number().int().min(0).optional(),
        })
        .strict() satisfies z.ZodType<IssueFieldPatch>,
    );
    const current = await fieldsOf(db, me.workspaceId);
    const field = current.find((f) => f.id === param(c, "fieldId"));
    if (!field) throw notFound("Field not found");
    await db.transaction(async (tx) => {
      if (input.name !== undefined)
        await tx.update(issueFields).set({ name: input.name }).where(eq(issueFields.id, field.id));
      if (input.options !== undefined) {
        if (field.kind !== "select")
          throw new HttpError(400, "issue.field_options", "Only a select field has options");
        if (input.options.length === 0)
          throw new HttpError(400, "issue.field_options", "A select field needs at least one option");
        // The options as saved now, the row locked: an edit at the same time doesn't drop the other's options.
        const [saved] = await tx.select().from(issueFields).where(eq(issueFields.id, field.id)).for("update");
        const options = saved?.options ?? [];
        const known = new Set(options.map((o) => o.id));
        const bad = input.options.find((o) => o.id && !known.has(o.id));
        if (bad) throw new HttpError(400, "issue.field_options", "Unknown option", { option: bad.id ?? "" });
        // A label typed again comes back as the retired option of that label (its id, so its issues and views).
        const sent = new Set(input.options.flatMap((o) => (o.id ? [o.id] : [])));
        const back = new Map(options.filter((o) => o.retired && !sent.has(o.id)).map((o) => [o.label, o.id]));
        const listed = withIds(
          input.options.map((o) => {
            const id = o.id ?? back.get(o.label);
            // Only an entry without an id takes the candidate: one with its own id leaves it to the next.
            if (!o.id) back.delete(o.label);
            return id ? { id, label: o.label } : o;
          }),
        );
        // A removed option retires: the issues that had it keep their value, including those of channels the
        // editor doesn't read. Sent again, it comes back.
        const ids = new Set(listed.map((o) => o.id));
        const retired = options
          .filter((o) => !ids.has(o.id))
          .map((o) => ({ id: o.id, label: o.label, retired: true }));
        if (retired.length > MAX_RETIRED_OPTIONS)
          throw new HttpError(
            400,
            "issue.field_options",
            `At most ${MAX_RETIRED_OPTIONS} removed options: type a removed option's label again to bring it back`,
          );
        await tx
          .update(issueFields)
          .set({ options: [...listed, ...retired] })
          .where(eq(issueFields.id, field.id));
      }
      if (input.index !== undefined) {
        const ordered = current.filter((f) => f.id !== field.id);
        ordered.splice(Math.min(input.index, ordered.length), 0, field);
        for (const [i, f] of ordered.entries())
          await tx.update(issueFields).set({ position: i }).where(eq(issueFields.id, f.id));
      }
    });
    return fieldsReply(c, me.workspaceId);
  });

  app.delete(`${WORKSPACE}/issue-fields/:fieldId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    if (!can(me.role, "configure")) throw forbidden("Only an admin removes a field");
    const [field] = await db
      .select()
      .from(issueFields)
      .where(and(eq(issueFields.id, param(c, "fieldId")), eq(issueFields.workspaceId, me.workspaceId)));
    if (!field) throw notFound("Field not found");
    await db.transaction(async (tx) => {
      await tx
        .update(issues)
        .set({ fields: sql`${issues.fields} - ${field.id}::text` })
        .where(
          and(
            eq(issues.workspaceId, me.workspaceId),
            sql`${issues.fields} ? ${field.id}::text`,
            // Only the issues the admin reads: a channel's issues they don't read aren't theirs to change.
            visibleIssuesSql({ workspaceId: me.workspaceId, userId: me.userId }),
          ),
        );
      await tx.delete(issueFields).where(eq(issueFields.id, field.id));
    });
    return fieldsReply(c, me.workspaceId);
  });

  // ---- saved views ----

  app.get(`${WORKSPACE}/issue-views`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const { projectId } = readQuery(c, listViewsQuery);
    let projectFilter: ReturnType<typeof sql> | ReturnType<typeof eq> | ReturnType<typeof isNull>;
    if (projectId === "none") {
      projectFilter = isNull(issueViews.projectId);
    } else if (projectId !== undefined) {
      await requireProjectAccess(db, me, projectId, "view");
      projectFilter = eq(issueViews.projectId, projectId);
    } else {
      projectFilter = sql`(${issueViews.projectId} is null or ${issueViews.projectId} in (
        select ${projects.id} from ${projects} where ${visibleProjectsSql(me)}
      ))`;
    }
    const rows = await db
      .select()
      .from(issueViews)
      .where(
        and(
          eq(issueViews.workspaceId, me.workspaceId),
          or(eq(issueViews.shared, true), eq(issueViews.createdBy, me.userId)),
          projectFilter,
        ),
      )
      .orderBy(desc(issueViews.createdAt), asc(issueViews.id))
      .limit(200);
    return c.json({ views: rows.map(toView) });
  });

  app.post(`${WORKSPACE}/issue-views`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(60),
          filter: filterSchema.optional(),
          projectId: id64.nullable().optional(),
          viewType: z.enum(VIEW_TYPES).nullable().optional(),
          groupBy: viewFieldKeySchema.nullable().optional(),
          sortBy: viewSortSchema.nullable().optional(),
          columns: viewColumnsSchema.nullable().optional(),
          shared: z.boolean().optional(),
        })
        .strict() satisfies z.ZodType<IssueViewInput>,
    );
    const projectId = input.projectId ?? null;
    const at = deps.now();
    let project: ProjectRow | null = null;
    const row = await deps.db.transaction(async (tx) => {
      if (projectId !== null) {
        project = (await requireProjectAccess(tx as unknown as Db, me, projectId, "edit_task")).project;
      }
      const [inserted] = await tx
        .insert(issueViews)
        .values({
          id: newId("iview"),
          workspaceId: me.workspaceId,
          projectId,
          name: input.name,
          filter: input.filter ?? EMPTY_ISSUE_FILTER,
          viewType: input.viewType !== undefined ? input.viewType : "list",
          groupBy: input.groupBy ?? null,
          sortBy: input.sortBy ?? null,
          columns: input.columns ?? null,
          shared: input.shared ?? false,
          createdBy: me.userId,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      if (!inserted) throw new Error("view insert failed");
      return inserted;
    });
    if (project && row.shared) {
      await publishProject(deps, me.workspaceId, project, "project.updated");
    }
    return c.json(toView(row), 201);
  });

  app.patch(`${WORKSPACE}/issue-views/:viewId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewId = param(c, "viewId");
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(60).optional(),
          filter: filterSchema.optional(),
          projectId: id64.nullable().optional(),
          viewType: z.enum(VIEW_TYPES).nullable().optional(),
          groupBy: viewFieldKeySchema.nullable().optional(),
          sortBy: viewSortSchema.nullable().optional(),
          columns: viewColumnsSchema.nullable().optional(),
          shared: z.boolean().optional(),
        })
        .strict() satisfies z.ZodType<IssueViewPatch>,
    );
    const at = deps.now();
    const { updated, notifyProjects } = await deps.db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [row] = await tx
        .select()
        .from(issueViews)
        .where(and(eq(issueViews.id, viewId), eq(issueViews.workspaceId, me.workspaceId)))
        .for("no key update");
      // Someone else's personal view doesn't exist for whoever asks.
      if (!row || (!row.shared && row.createdBy !== me.userId)) throw notFound("View not found");

      let currentProj: ProjectAccess | null = null;
      if (row.projectId !== null) {
        currentProj = await projectAccess(txDb, me, row.projectId);
        if (!currentProj?.canView) throw notFound("View not found");
        if (row.createdBy === me.userId) {
          if (!currentProj.canEditTask) {
            throw forbidden("You don't have permission for this project action");
          }
        } else if (!currentProj.canManageProject) {
          throw forbidden("Only who saved the view or a project manager changes it");
        }
      } else if (row.createdBy !== me.userId) {
        throw forbidden("Only who saved the view changes it");
      }

      let targetProj: ProjectAccess | null = currentProj;
      if (input.projectId !== undefined && input.projectId !== row.projectId) {
        targetProj =
          input.projectId !== null
            ? await requireProjectAccess(txDb, me, input.projectId, "edit_task")
            : null;
      }

      const [next] = await tx
        .update(issueViews)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.filter !== undefined ? { filter: input.filter } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.viewType !== undefined ? { viewType: input.viewType } : {}),
          ...(input.groupBy !== undefined ? { groupBy: input.groupBy } : {}),
          ...(input.sortBy !== undefined ? { sortBy: input.sortBy } : {}),
          ...(input.columns !== undefined ? { columns: input.columns } : {}),
          ...(input.shared !== undefined ? { shared: input.shared } : {}),
          updatedAt: at,
        })
        .where(eq(issueViews.id, row.id))
        .returning();
      if (!next) throw notFound("View not found");

      const toNotify: ProjectRow[] = [];
      if (row.shared || next.shared) {
        if (currentProj) toNotify.push(currentProj.project);
        if (targetProj && targetProj.project.id !== currentProj?.project.id) {
          toNotify.push(targetProj.project);
        }
      }
      return { updated: next, notifyProjects: toNotify };
    });
    for (const proj of notifyProjects) {
      await publishProject(deps, me.workspaceId, proj, "project.updated");
    }
    return c.json(toView(updated));
  });

  app.delete(`${WORKSPACE}/issue-views/:viewId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const viewId = param(c, "viewId");
    let notifyProject: ProjectRow | null = null;
    await deps.db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [row] = await tx
        .select()
        .from(issueViews)
        .where(and(eq(issueViews.id, viewId), eq(issueViews.workspaceId, me.workspaceId)))
        .for("update");
      if (!row || (!row.shared && row.createdBy !== me.userId)) throw notFound("View not found");
      if (row.projectId !== null) {
        const acc = await projectAccess(txDb, me, row.projectId);
        if (!acc?.canView) throw notFound("View not found");
        if (row.createdBy === me.userId) {
          if (!acc.canEditTask) throw forbidden("You don't have permission for this project action");
        } else if (!(row.shared && acc.canManageProject)) {
          throw forbidden("Only who saved the view or a project manager removes it");
        }
        if (row.shared) notifyProject = acc.project;
      } else if (row.createdBy !== me.userId && !(row.shared && can(me.role, "configure"))) {
        throw forbidden("Only who saved the view removes it");
      }
      await tx.delete(issueViews).where(eq(issueViews.id, row.id));
    });
    if (notifyProject) {
      await publishProject(deps, me.workspaceId, notifyProject, "project.updated");
    }
    return c.body(null, 204);
  });
}
