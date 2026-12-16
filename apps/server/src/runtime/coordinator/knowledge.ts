// The Principal Agent's knowledge tools: building a Base (the database, its columns and views), making a wiki page
// official, and the premise watchers that check a page against a Base's rows. Each acts as the person who asked
// (`coordinatorRequester`), with what that person may do over HTTP and no more:
// - A Base answers only when the person reads it: its host page is outside the trash and readable to them, and a
//   sector's Base belongs to that sector's members (and whoever configures the workspace). Any other Base reads as
//   missing, here stricter than the HTTP routes, which let every member write every Base.
// - A new column keeps the schema version the call read: a save by someone else in between is a clean refusal,
//   never an overwrite.
// - Making a page official changes what Business CI enforces: it always asks the person who asked, with the check's
//   contradictions in the preview, and is never remembered (no `rule`). Only a governor (a workspace admin, or the
//   lead of the page's sector) gets as far as the request, and `promotePage` checks that again when it runs.
// - A watcher is created by `createWatcher` as the person; the Base it reads, and the source Base of a linked view,
//   pass the same check as above.
import { type ActorRef, type BaseViewType, can } from "@vanr/contract";
import { VIEW_TYPES, type ViewConfig } from "@vanr/engine/bases/view";
import { schema } from "@vanr/engine/db";
import { resolveProp } from "@vanr/engine/formula/index";
import { checkDefs, isStorable, type PropDef } from "@vanr/engine/props";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DatabaseRow, TableRow } from "../../bases/core";
import { createDatabase, createView, newOptionId, newPropId, saveSchema } from "../../bases/write";
import type { WorkspaceMember } from "../../context";
import { HttpError } from "../../http";
import { isTipOfficial, viewerOf, type WikiRow } from "../../wiki";
import { canReadPage, readablePagesSql } from "../../wiki-access";
import {
  blocksPromotion,
  checkWikiPromotion,
  officialSnapshot,
  type PromotionReport,
} from "../../wiki-checks";
import { type PromotionOutcome, promotePage, requireGovernorOf } from "../../wiki-official";
import { createWatcher, listWatchers, watcherQuery } from "../../wiki-watchers";
import { toFilter } from "../base-tools";
import { type ToolContext, ToolInputError } from "../tools";
import { coordinatorRequester, findSector, type Requester, scoped, sectorRef, short } from "./requester";

const { dbDatabases, dbTables, dbViews, knowledgePages, members, sectors, sectorMembers } = schema;

const storable = <S extends z.ZodType>(input: S) =>
  input.refine(isStorable, { message: "Text with a NUL or a broken character" });

/** A domain refusal (a 403, 404 or 409 of the HTTP routes) as the model reads it. */
async function domain<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof HttpError) throw new ToolInputError(err.message);
    throw err;
  }
}

/** The person as the workspace's write paths take them. */
async function memberOf(ctx: ToolContext, r: Requester): Promise<WorkspaceMember> {
  const [m] = await ctx.deps.db
    .select({ handle: members.handle })
    .from(members)
    .where(and(eq(members.workspaceId, ctx.workspaceId), eq(members.userId, r.userId)));
  if (!m) throw new ToolInputError("You are not a member of this workspace any more.");
  return { workspaceId: ctx.workspaceId, userId: r.userId, role: r.role, handle: m.handle };
}

const person = (r: Requester): ActorRef => ({ type: "person", id: r.userId });

/** Whether the person is in the sector (an archived one has no members), or configures the workspace. */
async function inSector(ctx: ToolContext, r: Requester, sectorId: string): Promise<boolean> {
  if (can(r.role, "configure")) return true;
  const [m] = await ctx.deps.db
    .select({ userId: sectorMembers.userId })
    .from(sectorMembers)
    .innerJoin(
      sectors,
      and(eq(sectors.workspaceId, sectorMembers.workspaceId), eq(sectors.id, sectorMembers.sectorId)),
    )
    .where(
      and(
        eq(sectorMembers.workspaceId, ctx.workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, r.userId),
        isNull(sectors.archivedAt),
      ),
    );
  return !!m;
}

/** Whether the person reads and writes the Base: its host page live and theirs to read, its sector theirs. */
export async function reachesBase(ctx: ToolContext, r: Requester, base: DatabaseRow): Promise<boolean> {
  if (base.workspaceId !== ctx.workspaceId) return false;
  if (base.pageId) {
    const [host] = await ctx.deps.db
      .select()
      .from(knowledgePages)
      .where(and(eq(knowledgePages.id, base.pageId), isNull(knowledgePages.deletedAt)));
    if (!host || !(await canReadPage(ctx.deps.db, { workspaceId: ctx.workspaceId, userId: r.userId }, host)))
      return false;
  }
  return !base.sectorId || inSector(ctx, r, base.sectorId);
}

const notFoundBase = (ref: string) => new ToolInputError(`Base ${ref} not found.`);

/**
 * A Base the person reaches, by its id or its exact title (case doesn't matter), with the table it shows: its own,
 * or for a linked Base the source its first view shows (whose Base the person must reach too).
 */
export async function findBase(
  ctx: ToolContext,
  r: Requester,
  ref: string,
): Promise<{ base: DatabaseRow; table: TableRow }> {
  const rows = await ctx.deps.db
    .select()
    .from(dbDatabases)
    .where(
      and(
        eq(dbDatabases.workspaceId, ctx.workspaceId),
        or(eq(dbDatabases.id, ref), sql`lower(${dbDatabases.title}) = ${ref.toLowerCase()}`),
      ),
    )
    .limit(20);
  const reached: DatabaseRow[] = [];
  for (const row of rows) if (await reachesBase(ctx, r, row)) reached.push(row);
  const base = reached.find((b) => b.id === ref) ?? (reached.length === 1 ? reached[0] : undefined);
  if (!base && reached.length > 1)
    throw new ToolInputError(`More than one Base is called "${ref}"; use its id.`);
  if (!base) throw notFoundBase(ref);
  const [own] = await ctx.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id)).limit(1);
  if (own) return { base, table: own };
  const [view] = await ctx.deps.db
    .select({ tableId: dbViews.tableId })
    .from(dbViews)
    .where(eq(dbViews.databaseId, base.id))
    .orderBy(sql`${dbViews.position} collate "C"`, dbViews.id)
    .limit(1);
  const [shown] = view
    ? await ctx.deps.db
        .select()
        .from(dbTables)
        .where(and(eq(dbTables.id, view.tableId), eq(dbTables.workspaceId, ctx.workspaceId)))
    : [];
  if (!shown) throw new ToolInputError(`Base ${ref} has no table to show.`);
  const [source] = await ctx.deps.db.select().from(dbDatabases).where(eq(dbDatabases.id, shown.databaseId));
  if (!source || !(await reachesBase(ctx, r, source))) throw notFoundBase(ref);
  return { base, table: shown };
}

// ---- columns ----

/** The column types a conversation builds; formulas, relations and the computed ones stay in the Base's screen. */
const COLUMN_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "person",
] as const;

const column = z
  .object({
    name: z.string().trim().min(1).max(100),
    type: z.enum(COLUMN_TYPES),
    /** select and multi_select: the choices, by name. */
    options: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  })
  .strict();

type ColumnInput = z.infer<typeof column>;

function defOf(c: ColumnInput): PropDef {
  const withOptions = c.type === "select" || c.type === "multi_select";
  if (c.options?.length && !withOptions)
    throw new ToolInputError(`Only select and multi_select columns take options ("${c.name}").`);
  return {
    id: newPropId(),
    name: c.name,
    type: c.type,
    ...(withOptions ? { options: (c.options ?? []).map((name) => ({ id: newOptionId(), name })) } : {}),
  };
}

/** The schema as `saveSchema` would refuse it, in words the model can act on. */
function checkSchema(defs: PropDef[]) {
  const problems = checkDefs(defs);
  if (!problems.length) return;
  const name = (id?: string) => defs.find((d) => d.id === id)?.name ?? "?";
  const first = problems[0];
  if (first?.code === "duplicate_name")
    throw new ToolInputError(`Two columns are called "${name(first.propId)}".`);
  if (first?.code === "duplicate_option")
    throw new ToolInputError(`Column "${name(first.propId)}" repeats an option.`);
  if (first?.code === "too_many_props") throw new ToolInputError("Too many columns.");
  throw new ToolInputError(`Invalid columns: ${problems.map((p) => p.code).join(", ")}.`);
}

const describeColumns = (t: TableRow) =>
  t.defs.map((d) => `${d.name} (${d.type}${d.id === t.titlePropId ? ", title" : ""})`).join(", ");

// ---- create_base ----

const createBaseInput = storable(
  z
    .object({
      title: z.string().trim().min(1).max(200),
      /** The title column's name (default "Name"). */
      titleColumn: z.string().trim().min(1).max(100).optional(),
      columns: z.array(column).max(50).optional(),
      /** The sector that owns the Base (id or slug); only its members and admins reach it. */
      sector: sectorRef.optional(),
      /** The wiki page (slug) the Base sits in; it takes the page's audience. */
      page: z.string().trim().min(1).max(120).optional(),
    })
    .strict(),
);

export const createBase = () =>
  scoped<z.infer<typeof createBaseInput>>({
    name: "create_base",
    description:
      "Create an operational Base (a database with typed columns) for the person asking, optionally owned by a sector they belong to and/or inside a wiki page they read. Returns the Base's id, its table and the schema version add_base_column takes.",
    effect: "K1",
    input: createBaseInput,
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const sector = input.sector ? await findSector(ctx, r, input.sector) : null;
      const titlePropId = newPropId();
      const defs: PropDef[] = [
        { id: titlePropId, name: input.titleColumn ?? "Name", type: "text" },
        ...(input.columns ?? []).map(defOf),
      ];
      checkSchema(defs);
      const base = await domain(
        createDatabase(ctx.deps, {
          workspaceId: ctx.workspaceId,
          title: input.title,
          pageSlug: input.page ?? null,
          sectorId: sector?.id ?? null,
          actor: person(r),
          defs,
          titlePropId,
        }),
      );
      const [table] = await ctx.deps.db.select().from(dbTables).where(eq(dbTables.databaseId, base.id));
      if (!table) throw new ToolInputError(`Base "${base.title}" has no table.`);
      const where = [sector ? `in ${sector.name}` : null, input.page ? `on page ${input.page}` : null]
        .filter(Boolean)
        .join(" ");
      return `Created Base ${base.id} "${base.title}"${where ? ` ${where}` : ""} · table ${table.id} · schema version ${table.schemaVersion} · columns: ${describeColumns(table)}`;
    },
  });

// ---- add_base_column ----

const addColumnInput = storable(
  z
    .object({
      base: z.string().trim().min(1).max(200),
      column,
      /** The schema version read (create_base or a previous add_base_column): a newer one refuses. */
      schemaVersion: z.number().int().min(1).optional(),
    })
    .strict(),
);

export const addBaseColumn = () =>
  scoped<z.infer<typeof addColumnInput>>({
    name: "add_base_column",
    description:
      "Add a column to a Base the person asking reaches (by id or exact title), keeping every other column. Pass the schemaVersion you read: if someone changed the columns since, nothing is saved and you read again.",
    effect: "K1",
    input: addColumnInput,
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const { base, table } = await findBase(ctx, r, input.base);
      if (table.databaseId !== base.id)
        throw new ToolInputError(`"${base.title}" shows another Base's table: add the column there.`);
      const version = input.schemaVersion ?? table.schemaVersion;
      const stale = () =>
        new ToolInputError(
          `Someone changed the columns of "${base.title}" since version ${version}; nothing was saved. Read them again.`,
        );
      if (version !== table.schemaVersion) throw stale();
      const defs = [...table.defs, defOf(input.column)];
      checkSchema(defs);
      let saved: TableRow;
      try {
        saved = await saveSchema(ctx.deps, table, { defs, parentVersion: version });
      } catch (err) {
        if (err instanceof HttpError && err.code === "base.schema_conflict") throw stale();
        if (err instanceof HttpError) throw new ToolInputError(err.message);
        throw err;
      }
      return `Added "${input.column.name}" to "${base.title}" · schema version ${saved.schemaVersion} · columns: ${describeColumns(saved)}`;
    },
  });

// ---- create_base_view ----

const createViewInput = storable(
  z
    .object({
      base: z.string().trim().min(1).max(200),
      name: z.string().trim().min(1).max(100),
      type: z.enum(VIEW_TYPES as unknown as [BaseViewType, ...BaseViewType[]]),
      /** Rows grouped by this column (a board's lanes). */
      groupBy: z.string().trim().min(1).max(100).optional(),
      /** Column and option names, as query_base takes them. */
      filter: z.unknown().optional(),
      sorts: z
        .array(
          z.object({ column: z.string().max(100), dir: z.enum(["asc", "desc"]).default("asc") }).strict(),
        )
        .max(5)
        .optional(),
    })
    .strict(),
);

const columnOf = (table: TableRow, ref: string): PropDef => {
  const def = resolveProp(table.defs, ref);
  if (!def) throw new ToolInputError(`Unknown column "${ref}". Columns: ${describeColumns(table)}.`);
  return def;
};

export const createBaseView = () =>
  scoped<z.infer<typeof createViewInput>>({
    name: "create_base_view",
    description:
      'Add a view to a Base the person asking reaches: a table, board, list, gallery, calendar, timeline, chart or form, with an optional group-by column, filter (by column and option names, e.g. {"prop":"Status","op":"eq","value":"Done"}) and sorts.',
    effect: "K1",
    input: createViewInput,
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const { base, table } = await findBase(ctx, r, input.base);
      const config: ViewConfig = {};
      if (input.groupBy) config.groupBy = { prop: columnOf(table, input.groupBy).id };
      if (input.filter !== undefined) config.filter = toFilter(table, input.filter);
      if (input.sorts?.length)
        config.sorts = input.sorts.map((s) => ({ prop: columnOf(table, s.column).id, dir: s.dir }));
      const view = await domain(
        createView(ctx.deps, base, table, { name: input.name, type: input.type, config }),
      );
      return `Created view ${view.id} "${view.name}" (${view.type}) on "${base.title}".`;
    },
  });

// ---- promote_wiki_page ----

const promoteInput = storable(
  z
    .object({
      /** The page's slug or id. */
      page: z.string().trim().min(1).max(300),
      /** Promote even over the conflicts the check finds; needs a reason. */
      override: z.boolean().optional(),
      reason: z.string().trim().min(1).max(1000).optional(),
    })
    .strict(),
);

type PromoteInput = z.infer<typeof promoteInput>;

/**
 * What the approval pins: the page at the version the preview checked, the official pages it was checked against
 * and what the check found, and the person's choice on those conflicts. A plan made again after the approval that
 * finds anything else has another hash, so it doesn't run; an override covers only conflicts the person saw.
 */
type PlannedPromotion =
  | {
      pageId: string;
      version: number;
      officialSnapshot: string;
      brokenLinks: PromotionReport["brokenLinks"];
      contradictionSlugs: string[];
      uncheckedNeighbors: number;
      override: boolean;
      reason: string | null;
    }
  | { refused: string };

/** The live page the person reads, by its slug or id. One they don't read is missing. */
async function readablePage(ctx: ToolContext, r: Requester, ref: string, byIdOnly = false): Promise<WikiRow> {
  const [row] = await ctx.deps.db
    .select()
    .from(knowledgePages)
    .where(
      and(
        eq(knowledgePages.workspaceId, ctx.workspaceId),
        byIdOnly ? eq(knowledgePages.id, ref) : or(eq(knowledgePages.slug, ref), eq(knowledgePages.id, ref)),
        isNull(knowledgePages.deletedAt),
        readablePagesSql({ workspaceId: ctx.workspaceId, userId: r.userId }),
      ),
    )
    .limit(1);
  if (!row) throw new ToolInputError(`Page ${ref} not found.`);
  return row;
}

async function sectorName(ctx: ToolContext, sectorId: string | null): Promise<string> {
  if (!sectorId) return "the whole workspace";
  const [s] = await ctx.deps.db.select({ name: sectors.name }).from(sectors).where(eq(sectors.id, sectorId));
  return s ? `the ${s.name} sector` : "a sector";
}

function reportLines(report: PromotionReport): string[] {
  const lines: string[] = [];
  for (const c of report.contradictions)
    lines.push(`- Contradicts "${c.page.title}" (${c.page.slug}): ${short(c.summary, 300)}`);
  for (const l of report.brokenLinks) lines.push(`- Link [[${l.target}]] is ${l.state}`);
  if (report.uncheckedNeighbors > 0)
    lines.push(`- ${report.uncheckedNeighbors} official pages nearby were not compared`);
  return lines;
}

async function planPromotion(
  ctx: ToolContext,
  input: PromoteInput,
): Promise<{ payload: PlannedPromotion; page?: WikiRow; report?: PromotionReport; scope?: string }> {
  try {
    const r = await coordinatorRequester(ctx);
    const me = await memberOf(ctx, r);
    const page = await readablePage(ctx, r, input.page);
    if (isTipOfficial(page)) return { payload: { refused: `"${page.title}" is already official.` } };
    if (input.override && !input.reason)
      return { payload: { refused: "Say why the page is promoted over its conflicts (reason)." } };
    // A governor only: nobody else gets as far as a request, nor pays for the check. A locked page stays as it is
    // for whoever doesn't configure the workspace (`promotePage` refuses it at the commit).
    await domain(requireGovernorOf(ctx.deps, page, me));
    if (page.locked && !can(r.role, "configure")) return { payload: { refused: "This page is locked." } };
    const report = await checkWikiPromotion(ctx.deps, page, viewerOf(me), {
      model: () => ctx.deps.runtime.providerForWorkspace(ctx.workspaceId),
    });
    const blocked = blocksPromotion(report);
    // Conflicts without an override would only stop at the commit: no request for that.
    if (blocked && input.override !== true)
      return {
        payload: {
          refused: [
            `"${page.title}" was not promoted: the check found conflicts.`,
            ...reportLines(report),
            "Not promoted while these conflicts stand (ask again with override and a reason).",
          ].join("\n"),
        },
      };
    const override = blocked && input.override === true;
    const payload = {
      pageId: page.id,
      version: page.version,
      officialSnapshot: report.officialSnapshot,
      brokenLinks: report.brokenLinks,
      contradictionSlugs: report.contradictions.map((c) => c.page.slug).sort(),
      uncheckedNeighbors: report.uncheckedNeighbors,
      override,
      reason: override ? (input.reason ?? null) : null,
    };
    return { payload, page, report, scope: await sectorName(ctx, page.sectorId) };
  } catch (err) {
    if (err instanceof ToolInputError) return { payload: { refused: err.message } };
    throw err;
  }
}

export const promoteWikiPage = () =>
  scoped<PromoteInput>({
    name: "promote_wiki_page",
    description:
      "Make a wiki page official (Business CI then enforces it), after a check against the official pages it could contradict. Always asks the person to approve, with the conflicts found. Only a workspace admin or the lead of the page's sector may. With conflicts, it promotes only with override and a reason.",
    effect: "K2",
    input: promoteInput,
    async plan(ctx, input) {
      const { payload, page, report, scope } = await planPromotion(ctx, input);
      // A refused call does nothing: no request, and its refusal comes back from `run`, scoped.
      if ("refused" in payload || !page || !report)
        return { effect: "K0", destination: { kind: "none" }, payload };
      const findings = reportLines(report);
      const simulated = report.testModel;
      const summaryLines = findings.length
        ? [
            ...(simulated
              ? [
                  "Simulated check: no real model key is configured, so contradictions were not evaluated by a real model.",
                ]
              : []),
            "Check found:",
            ...findings,
          ]
        : simulated
          ? [
              "Simulated check: links were checked, but contradictions were not evaluated by a real model (no model key configured).",
            ]
          : ["Check found no conflicts."];
      const outcome = payload.override
        ? `Promoted over the conflicts, with the reason: ${payload.reason}`
        : simulated
          ? "Requires human review before becoming official (simulated check only)."
          : "No conflicts found: it becomes official.";
      return {
        // Official policy changes production: a person approves every time, and the request is never remembered.
        policy: "ask",
        payload,
        preview: {
          title: `Make "${page.title}" official (v${page.version}) for ${scope}`,
          body: [`Kind: ${page.docKind} · applies to ${scope}`, ...summaryLines, outcome].join("\n"),
        },
      };
    },
    async run(ctx, input, planned) {
      const payload =
        (planned?.payload as PlannedPromotion | undefined) ?? (await planPromotion(ctx, input)).payload;
      if ("refused" in payload) throw new ToolInputError(payload.refused);
      if (planned?.approved !== true)
        throw new ToolInputError("Making a page official needs the person's approval; nothing was done.");
      const r = await coordinatorRequester(ctx);
      const me = await memberOf(ctx, r);
      const page = await readablePage(ctx, r, payload.pageId, true);
      // The official pages may have changed since the plan was made again: then the approval covers other conflicts.
      if ((await officialSnapshot(ctx.deps.db, page, viewerOf(me))) !== payload.officialSnapshot)
        throw new ToolInputError(
          `The official pages changed since "${page.title}" was checked; nothing was promoted. Ask again.`,
        );
      let out: PromotionOutcome;
      try {
        out = await promotePage(ctx.deps, {
          row: page,
          me,
          parentVersion: payload.version,
          // An override covers only what the person approved: the same check, up to the commit.
          ...(payload.override
            ? {
                resolution: "override" as const,
                reason: payload.reason ?? "",
                expect: {
                  officialSnapshot: payload.officialSnapshot,
                  brokenLinks: payload.brokenLinks,
                  contradictionSlugs: payload.contradictionSlugs,
                  uncheckedNeighbors: payload.uncheckedNeighbors,
                },
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof HttpError && err.code === "wiki.official.changed")
          throw new ToolInputError(
            `"${page.title}" changed against the official pages since it was approved; nothing was promoted. Ask again.`,
          );
        if (err instanceof HttpError) throw new ToolInputError(err.message);
        throw err;
      }
      if (out.outcome === "promoted")
        return `"${page.title}" is official now (v${out.page.version})${out.exception ? ", promoted over its conflicts" : ""}.`;
      if (out.outcome === "conflicts")
        return {
          content: [
            `"${page.title}" was not promoted: the check found conflicts.`,
            ...reportLines(out.report),
          ].join("\n"),
          isError: true,
        };
      return { content: `"${page.title}" was not promoted.`, isError: true };
    },
  });

// ---- knowledge watchers ----

const AGGS = ["count", "sum", "avg", "min", "max"] as const;
const OPS = ["lt", "lte", "gt", "gte", "eq", "neq"] as const;

export const listKnowledgeWatchers = () =>
  scoped({
    name: "list_knowledge_watchers",
    description:
      "List the premise watchers the person asking can read (each checks a number of a Base against a condition), optionally of one wiki page (slug) or one Base.",
    effect: "K0",
    input: storable(
      z
        .object({
          page: z.string().trim().min(1).max(120).optional(),
          base: z.string().trim().min(1).max(200).optional(),
        })
        .strict(),
    ),
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const me = await memberOf(ctx, r);
      const base = input.base ? (await findBase(ctx, r, input.base)).base : null;
      const rows = await domain(listWatchers(ctx.deps, me, { pageSlug: input.page, databaseId: base?.id }));
      const { db } = ctx.deps;
      const baseIds = [...new Set(rows.map((w) => w.databaseId))];
      const bases = baseIds.length
        ? await db.select().from(dbDatabases).where(inArray(dbDatabases.id, baseIds))
        : [];
      const tableIds = [
        ...new Set(rows.map((w) => (w.query as { tableId?: string }).tableId).filter(Boolean)),
      ];
      const tables = await db
        .select()
        .from(dbTables)
        .where(
          or(
            baseIds.length ? inArray(dbTables.databaseId, baseIds) : sql`false`,
            tableIds.length ? inArray(dbTables.id, tableIds as string[]) : sql`false`,
          ),
        );
      const pageIds = [...new Set(rows.map((w) => w.pageId).filter((p): p is string => !!p))];
      const pages = pageIds.length
        ? await db
            .select({ id: knowledgePages.id, slug: knowledgePages.slug })
            .from(knowledgePages)
            .where(inArray(knowledgePages.id, pageIds))
        : [];
      const lines: string[] = [];
      for (const w of rows) {
        // A sector's watcher (named, or taken from its page) is its members', even on a workspace Base.
        if (w.sectorId && !(await inSector(ctx, r, w.sectorId))) continue;
        const b = bases.find((x) => x.id === w.databaseId);
        if (!b || !(await reachesBase(ctx, r, b))) continue;
        const q = w.query as { tableId?: string; agg: string; prop?: string };
        const table = q.tableId
          ? tables.find((t) => t.id === q.tableId)
          : tables.find((t) => t.databaseId === b.id);
        // A linked view's source Base is checked like the Base itself.
        if (table && table.databaseId !== b.id) {
          const [source] = await db.select().from(dbDatabases).where(eq(dbDatabases.id, table.databaseId));
          if (!source || !(await reachesBase(ctx, r, source))) continue;
        }
        const col = q.prop ? (table?.defs.find((d) => d.id === q.prop)?.name ?? q.prop) : null;
        const a = w.assertion as { op: string; value: number };
        const last = w.lastValue as { value: number | null; holds: boolean | null } | null;
        const page = pages.find((p) => p.id === w.pageId);
        lines.push(
          [
            `${w.id} · "${w.name}" · ${w.status}`,
            `Base "${b.title}"${page ? ` · page ${page.slug}` : ""}`,
            `${q.agg}${col ? `(${col})` : ""} ${a.op} ${a.value}`,
            last?.value != null
              ? `last ${last.value} (${last.holds ? "holds" : "broken"})`
              : "not checked yet",
            `fired ${w.fireCount} times`,
          ].join(" · "),
        );
      }
      return lines.length ? lines.join("\n") : "No watchers you can read.";
    },
  });

const createWatcherInput = storable(
  z
    .object({
      name: z.string().trim().min(1).max(200),
      base: z.string().trim().min(1).max(200),
      /** The wiki page (slug) whose premise the watcher checks. */
      page: z.string().trim().min(1).max(120).optional(),
      sector: sectorRef.optional(),
      agg: z.enum(AGGS),
      /** The number column, for every agg but count. */
      column: z.string().trim().min(1).max(100).optional(),
      /** Column and option names, as query_base takes them. */
      filter: z.unknown().optional(),
      op: z.enum(OPS),
      value: z.number().finite(),
    })
    .strict(),
);

export const createKnowledgeWatcher = () =>
  scoped<z.infer<typeof createWatcherInput>>({
    name: "create_knowledge_watcher",
    description:
      'Watch a premise of the wiki against a Base\'s live rows: a number (count, or sum/avg/min/max of a column, over an optional filter) that must keep a condition, e.g. agg "avg", column "Margin", op "gte", value 30. It is checked at once and alerts when the condition breaks.',
    effect: "K1",
    input: createWatcherInput,
    async run(ctx, input) {
      const r = await coordinatorRequester(ctx);
      const me = await memberOf(ctx, r);
      const { base, table } = await findBase(ctx, r, input.base);
      const sector = input.sector ? await findSector(ctx, r, input.sector) : null;
      if (input.agg !== "count" && !input.column)
        throw new ToolInputError(`Name the column to ${input.agg}.`);
      const prop = input.column ? columnOf(table, input.column) : null;
      // Checked as the watcher stores it: a filter past its limits is the model's to fix, not a crash.
      const query = watcherQuery.safeParse({
        tableId: table.id,
        filter: input.filter === undefined ? null : toFilter(table, input.filter),
        agg: input.agg,
        ...(prop ? { prop: prop.id } : {}),
      });
      if (!query.success) throw new ToolInputError(`Invalid watcher query: ${z.prettifyError(query.error)}`);
      const row = await domain(
        createWatcher(ctx.deps, me, {
          name: input.name,
          databaseId: base.id,
          pageSlug: input.page ?? null,
          sectorId: sector?.id ?? null,
          query: query.data,
          assertion: { op: input.op, value: input.value },
        }),
      );
      const last = row.lastValue as { value: number | null; holds: boolean | null } | null;
      const now =
        last?.value != null
          ? `now ${last.value}, ${last.holds ? "holds" : "broken: it alerted"}`
          : "no number to compare yet";
      return `Created watcher ${row.id} "${row.name}" on "${base.title}": ${input.agg}${prop ? `(${prop.name})` : ""} ${input.op} ${input.value} · ${now}.`;
    },
  });

/** The knowledge tools of the Principal Agent; `coordinator/index.ts` registers them with the other suites. */
export function knowledgeTools() {
  return [
    createBase(),
    addBaseColumn(),
    createBaseView(),
    promoteWikiPage(),
    listKnowledgeWatchers(),
    createKnowledgeWatcher(),
  ];
}
