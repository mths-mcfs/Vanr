import type { Filter } from "@vanr/core/bases/view";
import { planFormulas } from "@vanr/core/formula";
import type { PropDef } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { type BaseViewer, publicDatabasesSql, readableDatabasesSql } from "./access";
import { type RowRow, relationTableIds, type TableRow, type Tx } from "./core";

const { dbCalcDirty, dbDatabases, dbRows: R, dbTables } = schema;

type Queryable = Db | Tx;

export function filterPropIds(filter: Filter | null | undefined): string[] {
  if (!filter) return [];
  if ("and" in filter) return filter.and.flatMap(filterPropIds);
  if ("or" in filter) return filter.or.flatMap(filterPropIds);
  return [filter.prop];
}

function expandBlockedDerivedPropIds(defs: readonly PropDef[], initialBlocked: Set<string>): Set<string> {
  const blocked = new Set(initialBlocked);
  const hidden = new Set<string>();
  for (const def of defs) {
    if (def.type === "rollup" && def.rollup && blocked.has(def.rollup.relationPropId)) {
      hidden.add(def.id);
      blocked.add(def.id);
    }
  }
  const plan = planFormulas(defs);
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of plan.order) {
      if (!hidden.has(f.propId) && f.deps.some((d) => blocked.has(d))) {
        hidden.add(f.propId);
        blocked.add(f.propId);
        changed = true;
      }
    }
  }
  return hidden;
}

export function relationDerivedPropIds(defs: readonly PropDef[]): Set<string> {
  const blocked = new Set<string>();
  const hidden = new Set<string>();
  for (const def of defs) {
    if (def.type === "relation") blocked.add(def.id);
    else if (def.type === "rollup") {
      hidden.add(def.id);
      blocked.add(def.id);
    }
  }
  for (const id of expandBlockedDerivedPropIds(defs, blocked)) hidden.add(id);
  return hidden;
}

export function referencedDerivedDepTableIds(table: TableRow, propIds: Iterable<string>): string[] {
  const defsById = new Map(table.defs.map((d) => [d.id, d]));
  const formulaDeps = new Map(planFormulas(table.defs).order.map((f) => [f.propId, f.deps]));
  const queue = [...propIds];
  const seen = new Set<string>();
  const tableIds = new Set<string>();
  while (queue.length) {
    const id = queue.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const def = defsById.get(id);
    if (!def) continue;
    if (def.type === "relation" && def.relation) {
      tableIds.add(def.relation.tableId);
      continue;
    }
    if (def.type === "rollup" && def.rollup) {
      queue.push(def.rollup.relationPropId);
      continue;
    }
    if (def.type === "formula") {
      for (const dep of formulaDeps.get(id) ?? []) queue.push(dep);
    }
  }
  return [...tableIds];
}

export async function derivedDepDatabaseIds(
  db: Queryable,
  table: TableRow,
  propIds: Iterable<string>,
): Promise<string[]> {
  const depTableIds = referencedDerivedDepTableIds(table, propIds);
  if (!depTableIds.length) return [];
  const rows = await db
    .select({ id: dbTables.id, databaseId: dbTables.databaseId })
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, table.workspaceId), inArray(dbTables.id, depTableIds)));
  const byId = new Map(rows.map((r) => [r.id, r.databaseId]));
  const out = new Set<string>();
  for (const tableId of depTableIds) {
    out.add(byId.get(tableId) ?? `missing_table:${tableId}`);
  }
  return [...out].sort();
}

async function computeHiddenDerivedPropIds(
  db: Queryable,
  table: TableRow,
  accessSql: SQL,
): Promise<Set<string>> {
  const relIds = relationTableIds(table.defs);
  if (!relIds.length) return new Set();
  const readableRows = await db
    .select({ id: dbTables.id })
    .from(dbTables)
    .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
    .where(and(eq(dbTables.workspaceId, table.workspaceId), inArray(dbTables.id, relIds), accessSql));
  const readable = new Set(readableRows.map((r) => r.id));
  if (readable.size === relIds.length) return new Set();
  const unreadableIds = relIds.filter((id) => !readable.has(id));
  const existingRows = await db
    .select({ id: dbTables.id })
    .from(dbTables)
    .where(inArray(dbTables.id, unreadableIds));
  const existing = new Set(existingRows.map((r) => r.id));
  const missingIds = unreadableIds.filter((id) => !existing.has(id));
  const blockedTableIds = new Set(existing);
  if (missingIds.length) {
    if (table.calcDoneVersion < table.calcVersion) {
      for (const id of missingIds) blockedTableIds.add(id);
    } else {
      const dirtyRows = await db
        .select({ tableId: dbCalcDirty.tableId })
        .from(dbCalcDirty)
        .where(and(eq(dbCalcDirty.workspaceId, table.workspaceId), inArray(dbCalcDirty.tableId, missingIds)));
      for (const r of dirtyRows) blockedTableIds.add(r.tableId);
      const stillUnchecked = missingIds.filter((id) => !blockedTableIds.has(id));
      if (stillUnchecked.length) {
        const [staleRow] = await db
          .select({ id: R.id })
          .from(R)
          .where(and(eq(R.tableId, table.id), sql`${R.calcVersion} < ${table.calcVersion}`))
          .limit(1);
        if (staleRow) {
          for (const id of stillUnchecked) blockedTableIds.add(id);
        } else {
          const candidateBlocked = new Set<string>();
          for (const def of table.defs) {
            if (def.type === "relation" && def.relation && stillUnchecked.includes(def.relation.tableId)) {
              candidateBlocked.add(def.id);
            }
          }
          const candidateProps = [...expandBlockedDerivedPropIds(table.defs, candidateBlocked)];
          if (candidateProps.length) {
            const checks = candidateProps.map((propId) => {
              const v = sql`(${R.computed} -> ${propId}::text)`;
              return sql`(${v} is not null and ${v} <> 'null'::jsonb and ${v} <> '""'::jsonb and not (jsonb_typeof(${v}) = 'object' and ${v} ? 'err'))`;
            });
            const [nonEmpty] = await db
              .select({ id: R.id })
              .from(R)
              .where(and(eq(R.tableId, table.id), sql`(${sql.join(checks, sql` or `)})`))
              .limit(1);
            if (nonEmpty) {
              for (const id of stillUnchecked) blockedTableIds.add(id);
            }
          }
        }
      }
    }
  }
  if (!blockedTableIds.size) return new Set();
  const blocked = new Set<string>();
  for (const def of table.defs) {
    if (def.type === "relation" && def.relation && blockedTableIds.has(def.relation.tableId)) {
      blocked.add(def.id);
    }
  }
  if (!blocked.size) return blocked;
  return expandBlockedDerivedPropIds(table.defs, blocked);
}

export function unreadableDerivedPropIds(
  db: Queryable,
  table: TableRow,
  viewer: BaseViewer,
): Promise<Set<string>> {
  return computeHiddenDerivedPropIds(db, table, readableDatabasesSql(viewer));
}

export function nonPublicDerivedPropIds(db: Queryable, table: TableRow): Promise<Set<string>> {
  return computeHiddenDerivedPropIds(db, table, publicDatabasesSql(table.workspaceId));
}

export const hasRelationOrRollup = (defs: readonly PropDef[]): boolean =>
  defs.some((d) => d.type === "relation" || d.type === "rollup");

export const staleCalcVersionFor = (table: Pick<TableRow, "defs" | "calcVersion">): number | undefined =>
  hasRelationOrRollup(table.defs) ? table.calcVersion : undefined;

export function redactRowComputed<T extends { computed: Record<string, unknown>; calcVersion?: number }>(
  row: T,
  hiddenProps?: ReadonlySet<string>,
  table?: Pick<TableRow, "defs" | "calcVersion">,
): T {
  if (
    table &&
    hasRelationOrRollup(table.defs) &&
    row.calcVersion !== undefined &&
    row.calcVersion < table.calcVersion
  ) {
    return Object.keys(row.computed).length ? { ...row, computed: {} } : row;
  }
  let next: Record<string, unknown> | null = null;
  const drop = (id: string) => {
    if (id in row.computed && (!next || id in next)) {
      if (!next) next = { ...row.computed };
      delete next[id];
    }
  };
  if (hiddenProps?.size) {
    for (const id of hiddenProps) drop(id);
  }
  if (table) {
    const valid = new Set(
      table.defs.filter((d) => d.type === "formula" || d.type === "rollup").map((d) => d.id),
    );
    for (const id of Object.keys(row.computed)) {
      if (!valid.has(id)) drop(id);
    }
  }
  return next ? { ...row, computed: next } : row;
}

export async function redactRowsSnapshot(
  db: Db,
  tableId: string,
  rows: readonly RowRow[],
  viewer: BaseViewer,
): Promise<RowRow[]> {
  if (!rows.length) return [];
  return db.transaction(
    async (tx) => {
      const [freshTable] = await tx
        .select()
        .from(dbTables)
        .where(and(eq(dbTables.id, tableId), eq(dbTables.workspaceId, viewer.workspaceId)))
        .limit(1);
      if (!freshTable) return rows.map((r) => ({ ...r, computed: {} }));
      const hiddenProps = await unreadableDerivedPropIds(tx, freshTable, viewer);
      const currentRows = await tx
        .select()
        .from(R)
        .where(
          and(
            eq(R.tableId, freshTable.id),
            eq(R.workspaceId, viewer.workspaceId),
            inArray(
              R.id,
              rows.map((r) => r.id),
            ),
          ),
        );
      const byId = new Map(currentRows.map((r) => [r.id, r]));
      return rows.map((r) => redactRowComputed(byId.get(r.id) ?? r, hiddenProps, freshTable));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function derivedCellSql(def: PropDef, hiddenProps?: ReadonlySet<string>, calcVersion?: number): SQL {
  if (hiddenProps?.has(def.id)) return sql`null::jsonb`;
  switch (def.type) {
    case "formula":
    case "rollup":
      return calcVersion !== undefined
        ? sql`(case when ${R.calcVersion} < ${calcVersion} or (${R.computed} -> ${def.id}::text) ->> 'err' is not null then null else ${R.computed} -> ${def.id}::text end)`
        : sql`(case when (${R.computed} -> ${def.id}::text) ->> 'err' is not null then null else ${R.computed} -> ${def.id}::text end)`;
    case "creator":
      return sql`${R.createdBy}`;
    case "editor":
      return sql`${R.editedBy}`;
    default:
      return sql`(${R.props} -> ${def.id}::text)`;
  }
}

export const textOfSql = (c: SQL) => sql`(case when jsonb_typeof(${c}) = 'string' then ${c} #>> '{}' end)`;
export const numOfSql = (c: SQL) =>
  sql`(case when jsonb_typeof(${c}) = 'number' then (${c} #>> '{}')::numeric end)`;
const emptyOfSql = (c: SQL) =>
  sql`(${c} is null or ${c} = 'null'::jsonb or ${c} = '""'::jsonb or ${c} = '[]'::jsonb)`;

const DAY_RE = "^\\d{4}-\\d{2}-\\d{2}$";
const TIME_RE =
  "^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d(\\.\\d+)?)?(Z|[+-]([01]\\d|2[0-3]):[0-5]\\d)?$";
const ZONE_RE = "(Z|[+-]\\d{2}:\\d{2})$";

export function instantOfSql(text: SQL): SQL {
  return sql`(case when ${text} ~ ${DAY_RE} then (${text} || 'T00:00:00Z')::timestamptz
    when ${text} ~ ${TIME_RE} then (case when ${text} ~ ${ZONE_RE} then ${text} else ${text} || 'Z' end)::timestamptz end)`;
}

function dayOfTextSql(text: SQL): SQL {
  return sql`(case when strpos(${text}, 'T') = 0 then left(${text}, 10) else to_char(${instantOfSql(text)} at time zone 'UTC', 'YYYY-MM-DD') end)`;
}

export function dayOfSql(def: PropDef, hidden?: ReadonlySet<string>, calcVersion?: number): SQL {
  if (def.type === "created_time") return sql`to_char(${R.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  if (def.type === "edited_time") return sql`to_char(${R.editedAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  return dayOfTextSql(sql`(${derivedCellSql(def, hidden, calcVersion)} ->> 'start')`);
}

export function endDayOfSql(def: PropDef, hidden?: ReadonlySet<string>, calcVersion?: number): SQL {
  if (def.type === "created_time" || def.type === "edited_time") return sql`null::text`;
  return sql`nullif(${dayOfTextSql(sql`(${derivedCellSql(def, hidden, calcVersion)} ->> 'end')`)}, '')`;
}

export function isEmptyPropSql(def: PropDef, hidden?: ReadonlySet<string>, calcVersion?: number): SQL {
  if (def.type === "created_time" || def.type === "edited_time") return sql`false`;
  return emptyOfSql(derivedCellSql(def, hidden, calcVersion));
}
