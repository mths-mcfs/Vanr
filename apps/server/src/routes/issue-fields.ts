// Typed fields of the issues and saved views. A field: any member creates and edits it; removing it (its
// value leaves every issue) is for an admin. A view: its author edits and removes it; a shared one shows to the
// workspace and an admin may also take it down.
import type { IssueFieldInput, IssueFieldPatch, IssueViewInput, IssueViewPatch } from "@vanr/contract";
import { can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Ctx, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound, param, readJson } from "../http";
import {
  FIELD_KINDS,
  fieldsOf,
  filterSchema,
  MAX_FIELDS,
  MAX_OPTIONS,
  MAX_RETIRED_OPTIONS,
  toField,
  toView,
} from "../issue-fields";
import { visibleIssuesSql } from "../issues";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { issueFields, issueViews, issues } = schema;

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

async function viewOf(c: Ctx, me: WorkspaceMember) {
  const [row] = await c
    .get("deps")
    .db.select()
    .from(issueViews)
    .where(and(eq(issueViews.id, param(c, "viewId")), eq(issueViews.workspaceId, me.workspaceId)));
  // Someone else's personal view doesn't exist for whoever asks.
  if (!row || (!row.shared && row.createdBy !== me.userId)) throw notFound("View not found");
  return row;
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
    const rows = await c
      .get("deps")
      .db.select()
      .from(issueViews)
      .where(
        and(
          eq(issueViews.workspaceId, me.workspaceId),
          or(eq(issueViews.shared, true), eq(issueViews.createdBy, me.userId)),
        ),
      )
      .orderBy(desc(issueViews.createdAt))
      .limit(200);
    return c.json({ views: rows.map(toView) });
  });

  app.post(`${WORKSPACE}/issue-views`, async (c) => {
    const me = requireMember(c);
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(60),
          filter: filterSchema,
          shared: z.boolean().optional(),
        })
        .strict() satisfies z.ZodType<IssueViewInput>,
    );
    const [row] = await c
      .get("deps")
      .db.insert(issueViews)
      .values({
        id: newId("iview"),
        workspaceId: me.workspaceId,
        name: input.name,
        filter: input.filter,
        shared: input.shared ?? false,
        createdBy: me.userId,
      })
      .returning();
    if (!row) throw new Error("view insert failed");
    return c.json(toView(row), 201);
  });

  app.patch(`${WORKSPACE}/issue-views/:viewId`, async (c) => {
    const me = requireMember(c);
    const row = await viewOf(c, me);
    if (row.createdBy !== me.userId) throw forbidden("Only who saved the view changes it");
    const input = await readJson(
      c,
      z
        .object({
          name: z.string().trim().min(1).max(60).optional(),
          filter: filterSchema.optional(),
          shared: z.boolean().optional(),
        })
        .strict() satisfies z.ZodType<IssueViewPatch>,
    );
    const { db, now } = c.get("deps");
    const [updated] = await db
      .update(issueViews)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.shared !== undefined ? { shared: input.shared } : {}),
        updatedAt: now(),
      })
      .where(eq(issueViews.id, row.id))
      .returning();
    if (!updated) throw notFound("View not found");
    return c.json(toView(updated));
  });

  app.delete(`${WORKSPACE}/issue-views/:viewId`, async (c) => {
    const me = requireMember(c);
    const row = await viewOf(c, me);
    if (row.createdBy !== me.userId && !(row.shared && can(me.role, "configure")))
      throw forbidden("Only who saved the view removes it");
    await c.get("deps").db.delete(issueViews).where(eq(issueViews.id, row.id));
    return c.body(null, 204);
  });
}
