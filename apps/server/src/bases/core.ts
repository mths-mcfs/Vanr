import {
  type ActorRef,
  type Base,
  type BaseFormulaError,
  type BaseLinkedRow,
  type BaseRelationTarget,
  type BaseRow,
  type BaseSummary,
  type BaseTable,
  type BaseView,
  can,
} from "@vanr/contract";
import { planFormulas } from "@vanr/core/formula";
import { normalizeProps, type PropActor, type PropDef, type Props, propText } from "@vanr/core/props";
import type { ChunkInput } from "@vanr/core/search";
import { textFacets } from "@vanr/core/search-query";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { forbidden, notFound } from "../http";
import { log } from "../logger";
import { readablePagesSql, type WikiViewer } from "../wiki/access";
import {
  type BaseViewer,
  DB_ROW_CHUNK_MARKER,
  publicDatabasesSql,
  readableDatabaseById,
  readableDatabasesSql,
  viewerOfMember,
} from "./access";
import { redactRowComputed, relationDerivedPropIds } from "./derived-access";
import { publishBase as publishBaseScoped, publishRows as publishRowsScoped } from "./realtime";

const { dbDatabases, dbTables, dbRows, dbViews, members, users, agents, knowledgePages } = schema;

export type DatabaseRow = typeof dbDatabases.$inferSelect;
export type TableRow = typeof dbTables.$inferSelect;
export type RowRow = typeof dbRows.$inferSelect;
export type ViewRow = typeof dbViews.$inferSelect;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const MAX_ROWS = 100_000;
export const MAX_BODY = 500_000;
export const MAX_VIEWS = 50;

export async function databaseById(db: Db | Tx, viewer: BaseViewer, id: string): Promise<DatabaseRow> {
  return readableDatabaseById(db, viewer, id);
}

export async function tableIn(
  db: Db | Tx,
  viewer: BaseViewer,
  databaseId: string,
  tableId: string,
): Promise<TableRow> {
  const [table] = await db
    .select()
    .from(dbTables)
    .where(and(eq(dbTables.id, tableId), eq(dbTables.workspaceId, viewer.workspaceId)));
  if (!table) throw notFound("Table not found");
  if (table.databaseId !== databaseId) {
    const [view] = await db
      .select({ id: dbViews.id })
      .from(dbViews)
      .where(
        and(
          eq(dbViews.databaseId, databaseId),
          eq(dbViews.tableId, tableId),
          eq(dbViews.workspaceId, viewer.workspaceId),
        ),
      )
      .limit(1);
    if (!view) throw notFound("Table not found");
  }
  const requiredIds = table.databaseId === databaseId ? [databaseId] : [databaseId, table.databaseId];
  const readable = await db
    .select({ id: dbDatabases.id })
    .from(dbDatabases)
    .where(and(inArray(dbDatabases.id, requiredIds), readableDatabasesSql(viewer)));
  if (readable.length !== requiredIds.length) throw notFound("Table not found");
  return table;
}

export async function rowIn(
  db: Db | Tx,
  viewer: BaseViewer,
  databaseId: string,
  rowId: string,
): Promise<{ row: RowRow; table: TableRow }> {
  const [row] = await db
    .select()
    .from(dbRows)
    .where(and(eq(dbRows.id, rowId), eq(dbRows.workspaceId, viewer.workspaceId)));
  if (!row) throw notFound("Row not found");
  const table = await tableIn(db, viewer, databaseId, row.tableId).catch(() => {
    throw notFound("Row not found");
  });
  return { row, table };
}

function canDeleteDatabase(row: DatabaseRow, me: WorkspaceMember): boolean {
  return (row.createdBy.type === "person" && row.createdBy.id === me.userId) || can(me.role, "configure");
}

export function requireDeleter(row: DatabaseRow, me: WorkspaceMember) {
  if (!canDeleteDatabase(row, me)) throw forbidden("Only who created the database or an admin can delete it");
}

export function toTable(t: TableRow): BaseTable {
  const plan = planFormulas(t.defs);
  const formulaErrors: Record<string, BaseFormulaError[]> = {};
  for (const [id, errs] of plan.errors) formulaErrors[id] = errs;
  return {
    id: t.id,
    databaseId: t.databaseId,
    name: t.name,
    defs: t.defs,
    titlePropId: t.titlePropId,
    schemaVersion: t.schemaVersion,
    recalc: { version: t.calcVersion, done: t.calcDoneVersion, pending: t.calcDoneVersion < t.calcVersion },
    formulaErrors,
  };
}

export function toView(v: ViewRow): BaseView {
  return {
    id: v.id,
    databaseId: v.databaseId,
    tableId: v.tableId,
    name: v.name,
    type: v.type,
    position: v.position,
    config: v.config,
  };
}

const iso = (d: Date) => d.toISOString();

export function toRow(r: RowRow, databaseId: string): BaseRow {
  return {
    id: r.id,
    tableId: r.tableId,
    databaseId,
    position: r.position,
    props: r.props,
    computed: r.computed,
    version: r.version,
    hasBody: Boolean(r.body),
    untrusted: r.untrusted,
    createdAt: iso(r.createdAt),
    createdBy: r.createdBy,
    editedAt: iso(r.editedAt),
    editedBy: r.editedBy,
  };
}

export async function rowCounts(db: Db, tableIds: string[]): Promise<Map<string, number>> {
  if (!tableIds.length) return new Map();
  const rows = await db
    .select({ tableId: dbRows.tableId, n: sql<number>`count(*)::int` })
    .from(dbRows)
    .where(inArray(dbRows.tableId, tableIds))
    .groupBy(dbRows.tableId);
  return new Map(rows.map((r) => [r.tableId, Number(r.n)]));
}

function pageOf(pages: { id: string; slug: string; title: string }[], id: string | null) {
  const p = id ? pages.find((x) => x.id === id) : undefined;
  return p ? { slug: p.slug, title: p.title } : null;
}

export async function toSummaries(db: Db, rows: DatabaseRow[], viewer: WikiViewer): Promise<BaseSummary[]> {
  if (!rows.length) return [];
  const tables = await db
    .select({ id: dbTables.id, databaseId: dbTables.databaseId })
    .from(dbTables)
    .where(
      inArray(
        dbTables.databaseId,
        rows.map((r) => r.id),
      ),
    );
  const counts = await rowCounts(
    db,
    tables.map((t) => t.id),
  );
  const pageIds = [...new Set(rows.map((r) => r.pageId).filter((p): p is string => Boolean(p)))];
  const pages = pageIds.length
    ? await db
        .select({ id: knowledgePages.id, slug: knowledgePages.slug, title: knowledgePages.title })
        .from(knowledgePages)
        .where(and(inArray(knowledgePages.id, pageIds), readablePagesSql(viewer)))
    : [];
  const byDb = new Map<string, number>();
  for (const t of tables) byDb.set(t.databaseId, (byDb.get(t.databaseId) ?? 0) + (counts.get(t.id) ?? 0));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    icon: r.icon,
    kind: r.kind,
    sectorId: r.sectorId,
    tableId: tables.find((t) => t.databaseId === r.id)?.id ?? null,
    page: pageOf(pages, r.pageId),
    rowCount: byDb.get(r.id) ?? 0,
    createdBy: r.createdBy,
    updatedAt: iso(r.updatedAt),
  }));
}

export async function toBase(db: Db, row: DatabaseRow, me: WorkspaceMember | null): Promise<Base> {
  const views = await db
    .select()
    .from(dbViews)
    .where(eq(dbViews.databaseId, row.id))
    .orderBy(sql`${dbViews.position} collate "C"`, dbViews.id);
  const own = await db.select().from(dbTables).where(eq(dbTables.databaseId, row.id));
  const baseViewer = me ? viewerOfMember(me) : null;
  const accessSql = baseViewer ? readableDatabasesSql(baseViewer) : publicDatabasesSql(row.workspaceId);
  const linkedIds = [...new Set(views.map((v) => v.tableId))].filter((id) => !own.some((t) => t.id === id));
  const linked = linkedIds.length
    ? (
        await db
          .select({ table: dbTables })
          .from(dbTables)
          .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
          .where(and(inArray(dbTables.id, linkedIds), accessSql))
      ).map((r) => r.table)
    : [];
  const viewer = me ? { workspaceId: me.workspaceId, userId: me.userId } : { workspaceId: row.workspaceId };
  const [summary] = await toSummaries(db, [row], viewer);
  if (!summary) throw notFound("Database not found");
  const tables = [...own, ...linked];
  const allowedTableIds = new Set(tables.map((t) => t.id));
  return {
    ...summary,
    tables: tables.map(toTable),
    views: views.filter((v) => allowedTableIds.has(v.tableId)).map(toView),
    deletable: me ? canDeleteDatabase(row, me) : false,
    relationTargets: await relationTargets(db, row.workspaceId, tables, baseViewer),
  };
}

export function relationTableIds(defs: readonly PropDef[]): string[] {
  return [...new Set(defs.flatMap((d) => (d.type === "relation" && d.relation ? [d.relation.tableId] : [])))];
}

async function relationTargets(
  db: Db,
  workspaceId: string,
  tables: readonly TableRow[],
  viewer: BaseViewer | null,
): Promise<BaseRelationTarget[]> {
  const ids = relationTableIds(tables.flatMap((t) => t.defs));
  if (!ids.length) return [];
  const accessSql = viewer ? readableDatabasesSql(viewer) : publicDatabasesSql(workspaceId);
  return db
    .select({
      tableId: dbTables.id,
      databaseId: dbTables.databaseId,
      databaseTitle: dbDatabases.title,
      titlePropId: dbTables.titlePropId,
    })
    .from(dbTables)
    .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
    .where(and(eq(dbTables.workspaceId, workspaceId), inArray(dbTables.id, ids), accessSql));
}

const LOOKUP_CHUNK = 500;

export async function linkedTitlesWithTrust(
  db: Db | Tx,
  table: TableRow,
  rows: readonly Pick<RowRow, "props">[],
  viewer: BaseViewer,
): Promise<{
  linked: Record<string, BaseLinkedRow>;
  untrustedBaseIds: string[];
  untrustedRowIds: Set<string>;
  readableTableIds: Set<string>;
}> {
  const want = new Map<string, Set<string>>();
  for (const rel of table.defs) {
    if (rel.type !== "relation" || !rel.relation) continue;
    const set = want.get(rel.relation.tableId) ?? new Set<string>();
    for (const r of rows) {
      const v = r.props[rel.id];
      if (Array.isArray(v)) for (const x of v) if (typeof x === "string") set.add(x);
    }
    want.set(rel.relation.tableId, set);
  }
  const linked: Record<string, BaseLinkedRow> = {};
  const untrustedBases = new Set<string>();
  const untrustedRowIds = new Set<string>();
  const readableTableIds = new Set<string>();
  for (const [tableId, idSet] of want) {
    const ids = [...idSet];
    if (!ids.length) continue;
    const [t] = await db
      .select({ databaseId: dbTables.databaseId, titlePropId: dbTables.titlePropId })
      .from(dbTables)
      .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
      .where(
        and(
          eq(dbTables.id, tableId),
          eq(dbTables.workspaceId, table.workspaceId),
          readableDatabasesSql(viewer),
        ),
      );
    if (!t) continue;
    readableTableIds.add(tableId);
    for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
      const found = await db
        .select({
          id: dbRows.id,
          title: sql<string | null>`${dbRows.props} ->> ${t.titlePropId}::text`,
          untrusted: dbRows.untrusted,
        })
        .from(dbRows)
        .where(
          and(
            eq(dbRows.tableId, tableId),
            eq(dbRows.workspaceId, table.workspaceId),
            inArray(dbRows.id, ids.slice(i, i + LOOKUP_CHUNK)),
          ),
        );
      for (const f of found) {
        linked[f.id] = { title: f.title ?? "", tableId, databaseId: t.databaseId };
        if (f.untrusted) {
          untrustedBases.add(t.databaseId);
          untrustedRowIds.add(f.id);
        }
      }
    }
  }
  return { linked, untrustedBaseIds: [...untrustedBases], untrustedRowIds, readableTableIds };
}

export async function linkedTitles(
  db: Db | Tx,
  table: TableRow,
  rows: readonly Pick<RowRow, "props">[],
  viewer: BaseViewer,
): Promise<Record<string, BaseLinkedRow>> {
  return (await linkedTitlesWithTrust(db, table, rows, viewer)).linked;
}

export type Names = (a: PropActor) => string;

export async function namesOf(db: Db | Tx, workspaceId: string): Promise<Names> {
  const people = await db
    .select({ id: members.userId, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.workspaceId, workspaceId));
  const bots = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(eq(agents.workspaceId, workspaceId));
  const map = new Map<string, string>();
  for (const p of people) map.set(`person:${p.id}`, p.name);
  for (const a of bots) map.set(`agent:${a.id}`, a.name);
  return (a) => map.get(`${a.type}:${a.id}`) ?? a.id;
}

export function publishBase(deps: AppDeps, workspaceId: string, databaseId: string) {
  void publishBaseScoped(deps, workspaceId, databaseId).catch((err) =>
    log.warn("base.realtime_failed", { type: "base.updated", baseId: databaseId, err }),
  );
}

export function publishRows(
  deps: AppDeps,
  workspaceId: string,
  table: Pick<TableRow, "id" | "databaseId">,
  change: { rowIds?: string[]; deleted?: string[]; by?: ActorRef },
) {
  void publishRowsScoped(deps, workspaceId, table, change).catch((err) =>
    log.warn("base.realtime_failed", { type: "base.rows", baseId: table.databaseId, err }),
  );
}

const actorKey = (a: ActorRef) => `${a.type === "person" ? "user" : "agent"}:${a.id}`;

export function rowChunks(
  table: TableRow,
  row: Pick<
    RowRow,
    "id" | "workspaceId" | "props" | "computed" | "body" | "createdAt" | "createdBy" | "editedAt" | "editedBy"
  > & { calcVersion?: number; untrusted?: boolean },
  names: Names,
  skipPropIds?: ReadonlySet<string>,
): ChunkInput[] {
  const safeRow = redactRowComputed(row, undefined, table);
  const title = String(safeRow.props[table.titlePropId] ?? "").trim() || "Untitled";
  const skip = relationDerivedPropIds(table.defs);
  if (skipPropIds) for (const id of skipPropIds) skip.add(id);
  const lines: string[] = [];
  for (const def of table.defs) {
    if (def.id === table.titlePropId || skip.has(def.id)) continue;
    const text = cellText(def, safeRow, names);
    if (text) lines.push(`${def.name}: ${text}`);
  }
  const text = [lines.join("\n"), row.body ?? ""].filter(Boolean).join("\n\n").slice(0, 20_000);
  return [
    {
      workspaceId: row.workspaceId,
      ordinal: 0,
      title,
      text,
      scope: { kind: "workspace" },
      url: `/workspace/${row.workspaceId}/bases/${table.databaseId}?row=${row.id}`,
      authorId: actorKey(row.createdBy),
      updatedAt: row.editedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      facets: { has: textFacets(`${title}\n${text}`), is: [DB_ROW_CHUNK_MARKER as never] },
      ...(row.untrusted ? { untrusted: `base:${table.databaseId}` } : {}),
    },
  ];
}

export function normalizeRowProps(defs: readonly PropDef[], props: Props): Props {
  const shaped = { ...props };
  for (const def of defs) {
    const value = props[def.id];
    if (def.type === "multi_select" && typeof value === "string" && def.options?.some((o) => o.id === value))
      shaped[def.id] = [value];
    else if (
      (def.type === "select" || def.type === "status") &&
      Array.isArray(value) &&
      value.length === 1 &&
      typeof value[0] === "string"
    )
      shaped[def.id] = value[0];
  }
  return normalizeProps(defs, shaped);
}

export type CellRow = Pick<
  RowRow,
  "props" | "computed" | "createdAt" | "createdBy" | "editedAt" | "editedBy"
>;

export function cellText(
  def: PropDef,
  row: CellRow,
  names: Names,
  linked?: Readonly<Record<string, BaseLinkedRow>>,
): string {
  switch (def.type) {
    case "relation": {
      const ids = row.props[def.id];
      const targetTableId = def.relation?.tableId;
      if (!linked || !Array.isArray(ids)) return "";
      return ids
        .map((id) => {
          const entry = linked[String(id)];
          return entry && (!targetTableId || entry.tableId === targetTableId) ? entry.title : undefined;
        })
        .filter((t): t is string => Boolean(t))
        .join(", ");
    }
    case "formula":
    case "rollup": {
      const v = row.computed[def.id];
      if (v === undefined || v === null) return "";
      if (typeof v === "object" && !Array.isArray(v) && "err" in v) return `#${String(v.err)}`;
      return formulaText(v, names);
    }
    case "created_time":
      return row.createdAt.toISOString();
    case "edited_time":
      return row.editedAt.toISOString();
    case "creator":
      return propText(def, row.createdBy, names);
    case "editor":
      return propText(def, row.editedBy, names);
    default:
      return propText(def, row.props[def.id], names);
  }
}

function formulaText(v: unknown, names: Names): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map((x) => formulaText(x, names)).join(", ");
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.start === "string") return typeof o.end === "string" ? `${o.start} → ${o.end}` : o.start;
    if ((o.type === "person" || o.type === "agent") && typeof o.id === "string")
      return names({ type: o.type, id: o.id });
    return "";
  }
  return String(v);
}
