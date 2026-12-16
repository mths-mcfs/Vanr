// Typed fields of the issues and saved views. A field belongs to the workspace (name, kind and, on a
// `select`, the options with ids); each issue's value is in `issues.fields`, checked here against the kind.
// A view keeps an AND/OR filter that the web app applies to the issues the person sees (the list is already
// scoped to them); the server only checks its shape.
import type {
  IssueField,
  IssueFieldValue,
  IssueFilter,
  IssueView,
  IssueViewSort,
  ProjectViewType,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "./http";

const { issueFields, issueViews, members } = schema;
type FieldRow = typeof issueFields.$inferSelect;
type ViewRow = typeof issueViews.$inferSelect;

export const FIELD_KINDS = ["text", "number", "date", "select", "checkbox", "url", "person"] as const;
export const MAX_FIELDS = 30;
export const MAX_OPTIONS = 50;
/** Removed options have their own cap: the list everyone loads doesn't grow without end. */
export const MAX_RETIRED_OPTIONS = 200;
export const FIELD_TEXT_MAX = 2000;

export const toField = (r: FieldRow): IssueField => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  options: r.options,
});

export const fieldsOf = (db: Db, workspaceId: string) =>
  db
    .select()
    .from(issueFields)
    .where(eq(issueFields.workspaceId, workspaceId))
    .orderBy(asc(issueFields.position));

const badValue = (def: FieldRow) =>
  new HttpError(400, "issue.field_value", `"${def.name}" doesn't take that value`, {
    field: def.id,
    kind: def.kind,
  });

/** A real calendar date (`2026-02-30` doesn't pass). */
function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

async function valueFor(db: Db, workspaceId: string, def: FieldRow, raw: unknown): Promise<IssueFieldValue> {
  switch (def.kind) {
    case "text": {
      if (typeof raw !== "string" || raw.length > FIELD_TEXT_MAX || !raw.trim()) throw badValue(def);
      return raw.trim();
    }
    case "number":
      if (typeof raw !== "number" || !Number.isFinite(raw)) throw badValue(def);
      return raw;
    case "date":
      if (typeof raw !== "string" || !isDate(raw)) throw badValue(def);
      return raw;
    case "select":
      if (typeof raw !== "string" || !def.options.some((o) => o.id === raw && !o.retired))
        throw badValue(def);
      return raw;
    case "checkbox":
      if (typeof raw !== "boolean") throw badValue(def);
      return raw;
    case "url": {
      if (typeof raw !== "string" || raw.length > FIELD_TEXT_MAX) throw badValue(def);
      let url: URL;
      try {
        url = new URL(raw.trim());
      } catch {
        throw badValue(def);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") throw badValue(def);
      return url.toString();
    }
    case "person": {
      if (typeof raw !== "string") throw badValue(def);
      const [m] = await db
        .select({ id: members.userId })
        .from(members)
        .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, raw)));
      if (!m) throw badValue(def);
      return raw;
    }
  }
}

/**
 * New values over the current ones: only the fields sent change, `null` clears one, a field that isn't the
 * workspace's answers 400. Values of fields that no longer exist leave too.
 */
export async function mergeFieldValues(
  db: Db,
  workspaceId: string,
  current: Record<string, IssueFieldValue>,
  input: Record<string, unknown>,
): Promise<Record<string, IssueFieldValue>> {
  const defs = new Map((await fieldsOf(db, workspaceId)).map((f) => [f.id, f]));
  const out: Record<string, IssueFieldValue> = {};
  for (const [id, v] of Object.entries(current)) if (defs.has(id)) out[id] = v;
  for (const [id, raw] of Object.entries(input)) {
    const def = defs.get(id);
    if (!def) throw new HttpError(400, "issue.field_unknown", "That field doesn't exist", { field: id });
    if (raw === null) delete out[id];
    else out[id] = await valueFor(db, workspaceId, def, raw);
  }
  return out;
}

/** Field values over the current ones: `null` clears a field, the rest set it. */
export function patchFields(
  current: Record<string, IssueFieldValue>,
  patch: Record<string, IssueFieldValue | null>,
): Record<string, IssueFieldValue> {
  const out = { ...current };
  for (const [id, v] of Object.entries(patch)) {
    if (v === null) delete out[id];
    else out[id] = v;
  }
  return out;
}

/**
 * Checks the values sent for an edit: a field that isn't the workspace's answers 400, each value is read for its
 * field's kind. Answers them (`null` kept, it clears) with the fields' names, for `patchFields` under the lock.
 */
export async function checkFieldPatch(
  db: Db,
  workspaceId: string,
  input: Record<string, unknown>,
): Promise<{ values: Record<string, IssueFieldValue | null>; names: Record<string, string> }> {
  const defs = new Map((await fieldsOf(db, workspaceId)).map((f) => [f.id, f]));
  const values: Record<string, IssueFieldValue | null> = {};
  const names: Record<string, string> = {};
  for (const [id, raw] of Object.entries(input)) {
    const def = defs.get(id);
    if (!def) throw new HttpError(400, "issue.field_unknown", "That field doesn't exist", { field: id });
    values[id] = raw === null ? null : await valueFor(db, workspaceId, def, raw);
    names[id] = def.name;
  }
  return { values, names };
}

export const fieldValuesSchema = z.record(
  z.string().min(1).max(64),
  z.union([z.string().max(FIELD_TEXT_MAX), z.number(), z.boolean(), z.null()]),
);

// ---- the views' filter ----

export const FILTER_KEYS = [
  "status",
  "column",
  "priority",
  "assignee",
  "delegate",
  "label",
  "due",
  "blocked",
  "title",
] as const;
export const FILTER_OPS = ["is", "is_not", "contains", "lt", "gt", "empty", "not_empty"] as const;
/** The most rules in a whole filter, the groups' rules counted in. */
export const FILTER_MAX_RULES = 30;
const ruleSchema = z
  .object({
    key: z.union([z.enum(FILTER_KEYS), z.string().regex(/^field:[A-Za-z0-9_-]{1,64}$/)]),
    op: z.enum(FILTER_OPS),
    value: z.union([z.string().max(FIELD_TEXT_MAX), z.number().finite(), z.boolean(), z.null()]).optional(),
  })
  .strict();

const match = z.enum(["all", "any"]);
/** A group inside the filter holds only rules: two levels at most ("(A and B) or C"), in the shape itself. */
const innerGroup = z.object({ match, rules: z.array(ruleSchema).max(FILTER_MAX_RULES) }).strict();

/** A view's filter: its shape, two levels at most and 30 rules at most in all. */
export const filterSchema = z
  .object({ match, rules: z.array(z.union([ruleSchema, innerGroup])).max(FILTER_MAX_RULES) })
  .strict()
  .superRefine((f, ctx) => {
    const rules = f.rules.reduce((n, r) => n + ("rules" in r ? r.rules.length : 1), 0);
    if (rules > FILTER_MAX_RULES)
      ctx.addIssue({ code: "custom", message: `At most ${FILTER_MAX_RULES} rules` });
  }) as unknown as z.ZodType<IssueFilter>;

export const EMPTY_ISSUE_FILTER: IssueFilter = { match: "all", rules: [] };
export const VIEW_TYPES = [
  "list",
  "board",
  "calendar",
  "timeline",
] as const satisfies readonly ProjectViewType[];
export const viewFieldKeySchema = z
  .string()
  .regex(/^(?:[a-zA-Z][a-zA-Z0-9_]{0,31}|field:[A-Za-z0-9_-]{1,64})$/);
export const viewSortSchema = z
  .array(
    z
      .object({
        key: viewFieldKeySchema,
        dir: z.enum(["asc", "desc"]),
      })
      .strict(),
  )
  .max(10) as unknown as z.ZodType<IssueViewSort[]>;
export const viewColumnsSchema = z.array(viewFieldKeySchema).max(40);

export const toView = (r: ViewRow): IssueView => ({
  id: r.id,
  name: r.name,
  filter: r.filter,
  projectId: r.projectId,
  viewType: r.viewType,
  groupBy: r.groupBy,
  sortBy: r.sortBy,
  columns: r.columns,
  shared: r.shared,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});
