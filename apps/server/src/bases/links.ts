// Lock order: notices -> dependent source -> rows (`SKIP LOCKED`). Rollups stop after one hop.
import type { ActorRef } from "@vanr/contract";
import { type LinkedRow, type LinkedTable, rollupReadable, rollupType } from "@vanr/core/bases/rollup";
import { planFormulas, propFType, resultTypeOf } from "@vanr/core/formula";
import type { PropDef, PropError, Props } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, count, eq, inArray, isNull, notInArray, type SQL, sql } from "drizzle-orm";
import { type BaseViewer, readableDatabasesSql } from "./access";
import { normalizeRowProps, type RowRow, relationTableIds, type TableRow, type Tx } from "./core";

const { agents, dbDatabases, dbTables, dbRows, dbCalcDirty, files, members } = schema;

type Q = Db | Tx;

const CHUNK = 500;
const MARK_CHUNK = 200;
const SOURCES_PER_ROUND = 20;
const MAX_ROUNDS = 1000;

function chunks<T>(xs: readonly T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

export interface Linked {
  tables: Map<string, LinkedTable>;
  rows: Map<string, LinkedRow>;
  untrustedIds: Set<string>;
  tableDatabaseIds: Map<string, string>;
}

const EMPTY: Linked = {
  tables: new Map(),
  rows: new Map(),
  untrustedIds: new Set(),
  tableDatabaseIds: new Map(),
};

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error("the run was stopped");
  err.name = "AbortError";
  throw err;
}

type LinkedSourceRow = Pick<
  RowRow,
  "id" | "tableId" | "props" | "computed" | "createdAt" | "editedAt" | "createdBy" | "editedBy"
>;

function asLinkedRow(r: LinkedSourceRow): LinkedRow {
  return {
    id: r.id,
    tableId: r.tableId,
    props: r.props,
    computed: r.computed,
    createdAt: r.createdAt.toISOString(),
    editedAt: r.editedAt.toISOString(),
    createdBy: r.createdBy,
    editedBy: r.editedBy,
  };
}

export async function linkedTables(
  db: Q,
  workspaceId: string,
  defs: readonly PropDef[],
  viewer?: BaseViewer,
): Promise<Map<string, LinkedTable & { calcVersion?: number; databaseId: string }>> {
  const ids = relationTableIds(defs);
  if (!ids.length) return new Map();
  const rows = viewer
    ? await db
        .select({
          id: dbTables.id,
          databaseId: dbTables.databaseId,
          defs: dbTables.defs,
          titlePropId: dbTables.titlePropId,
          calcVersion: dbTables.calcVersion,
        })
        .from(dbTables)
        .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
        .where(
          and(eq(dbTables.workspaceId, workspaceId), inArray(dbTables.id, ids), readableDatabasesSql(viewer)),
        )
    : await db
        .select({
          id: dbTables.id,
          databaseId: dbTables.databaseId,
          defs: dbTables.defs,
          titlePropId: dbTables.titlePropId,
          calcVersion: dbTables.calcVersion,
        })
        .from(dbTables)
        .where(and(eq(dbTables.workspaceId, workspaceId), inArray(dbTables.id, ids)));
  return new Map(rows.map((t) => [t.id, { ...t, plan: planFormulas(t.defs) }]));
}

export async function loadLinked(
  db: Q,
  table: TableRow,
  rows: readonly { props: Props }[],
  signal?: AbortSignal,
  viewer?: BaseViewer,
): Promise<Linked> {
  const rels = table.defs.filter((d) => d.type === "relation" && d.relation);
  if (!rels.length) return EMPTY;
  throwIfAborted(signal);
  const tables = await linkedTables(db, table.workspaceId, table.defs, viewer);
  const tableDatabaseIds = new Map<string, string>();
  for (const [id, t] of tables) tableDatabaseIds.set(id, t.databaseId);
  const want = new Set<string>();
  for (const r of rows) for (const rel of rels) for (const id of idsOf(r.props[rel.id])) want.add(id);
  const out = new Map<string, LinkedRow>();
  const untrustedIds = new Set<string>();
  const tableIds = [...tables.keys()];
  if (!tableIds.length) return { tables, rows: out, untrustedIds, tableDatabaseIds };
  for (const part of chunks([...want], CHUNK)) {
    throwIfAborted(signal);
    const found = await db
      .select({
        id: dbRows.id,
        tableId: dbRows.tableId,
        props: dbRows.props,
        computed: dbRows.computed,
        calcVersion: dbRows.calcVersion,
        untrusted: dbRows.untrusted,
        createdAt: dbRows.createdAt,
        editedAt: dbRows.editedAt,
        createdBy: dbRows.createdBy,
        editedBy: dbRows.editedBy,
      })
      .from(dbRows)
      .where(
        and(
          eq(dbRows.workspaceId, table.workspaceId),
          inArray(dbRows.tableId, tableIds),
          inArray(dbRows.id, part),
        ),
      );
    for (const r of found) {
      const lt = tables.get(r.tableId);
      const props =
        lt?.calcVersion !== undefined && r.calcVersion < lt.calcVersion
          ? normalizeRowProps(lt.defs, r.props)
          : r.props;
      out.set(r.id, asLinkedRow(props === r.props ? r : { ...r, props }));
      if (r.untrusted) untrustedIds.add(r.id);
    }
  }
  return { tables, rows: out, untrustedIds, tableDatabaseIds };
}

function isTargetFormulaVolatile(defs: readonly PropDef[], targetId: string): boolean {
  const plan = planFormulas(defs);
  const byId = new Map(plan.order.map((f) => [f.propId, f]));
  const seen = new Set<string>();
  const walksVolatile = (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const f = byId.get(id);
    if (!f) return false;
    return f.volatile || f.deps.some(walksVolatile);
  };
  return walksVolatile(targetId);
}

export async function linkedRollupStatus(
  db: Q,
  table: TableRow,
  todayDay: string,
  signal?: AbortSignal,
  viewer?: BaseViewer,
): Promise<{ staleReason: string | null; needsRecompute: boolean }> {
  const rollupRels: { tableId: string; targetPropId: string }[] = [];
  for (const def of table.defs) {
    if (def.type !== "rollup" || !def.rollup) continue;
    const rel = table.defs.find((d) => d.id === def.rollup?.relationPropId);
    if (rel?.type !== "relation" || !rel.relation) continue;
    rollupRels.push({ tableId: rel.relation.tableId, targetPropId: def.rollup.targetPropId });
  }
  if (!rollupRels.length) return { staleReason: null, needsRecompute: false };
  throwIfAborted(signal);
  const tableIds = [...new Set(rollupRels.map((r) => r.tableId))];
  const linked = viewer
    ? await db
        .select({
          id: dbTables.id,
          name: dbTables.name,
          defs: dbTables.defs,
          calcVersion: dbTables.calcVersion,
          calcDoneVersion: dbTables.calcDoneVersion,
          calcDay: dbTables.calcDay,
        })
        .from(dbTables)
        .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
        .where(
          and(
            eq(dbTables.workspaceId, table.workspaceId),
            inArray(dbTables.id, tableIds),
            readableDatabasesSql(viewer),
          ),
        )
    : await db
        .select({
          id: dbTables.id,
          name: dbTables.name,
          defs: dbTables.defs,
          calcVersion: dbTables.calcVersion,
          calcDoneVersion: dbTables.calcDoneVersion,
          calcDay: dbTables.calcDay,
        })
        .from(dbTables)
        .where(and(eq(dbTables.workspaceId, table.workspaceId), inArray(dbTables.id, tableIds)));
  const byId = new Map(linked.map((t) => [t.id, t]));
  const staleTables = new Set<string>();
  let needsRecompute = false;
  for (const r of rollupRels) {
    const lt = byId.get(r.tableId);
    if (!lt) continue;
    const target = lt.defs.find((d) => d.id === r.targetPropId);
    if (!target) continue;
    const pending = lt.calcDoneVersion < lt.calcVersion;
    if (target.type === "formula" || target.type === "rollup") {
      const volatileStale =
        !pending &&
        target.type === "formula" &&
        lt.calcDay !== todayDay &&
        isTargetFormulaVolatile(lt.defs, target.id);
      if (pending || volatileStale) staleTables.add(lt.name || lt.id);
    } else if (pending) {
      needsRecompute = true;
    }
  }
  return {
    staleReason: staleTables.size
      ? `linked table calculations pending (${[...staleTables].join(", ")})`
      : null,
    needsRecompute,
  };
}

export async function hasPendingLinkedDirty(db: Q, table: TableRow, signal?: AbortSignal): Promise<boolean> {
  const linkedIds = [
    ...new Set(
      table.defs
        .filter((d) => d.type === "relation" && d.relation && relationUsed(table.defs, d.id))
        .map((d) => d.relation?.tableId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (!linkedIds.length) return false;
  throwIfAborted(signal);
  const [dirty] = await db
    .select({ id: dbCalcDirty.id })
    .from(dbCalcDirty)
    .where(and(eq(dbCalcDirty.workspaceId, table.workspaceId), inArray(dbCalcDirty.tableId, linkedIds)))
    .limit(1);
  return dirty !== undefined;
}

export async function readableRelationRowIds(
  db: Q,
  workspaceId: string,
  tableId: string,
  rowIds: readonly string[],
  viewer?: BaseViewer,
): Promise<{ id: string }[]> {
  if (!rowIds.length) return [];
  if (!viewer) {
    return db
      .select({ id: dbRows.id })
      .from(dbRows)
      .where(
        and(
          eq(dbRows.workspaceId, workspaceId),
          eq(dbRows.tableId, tableId),
          inArray(dbRows.id, [...rowIds]),
        ),
      );
  }
  return db
    .select({ id: dbRows.id })
    .from(dbRows)
    .innerJoin(dbTables, eq(dbTables.id, dbRows.tableId))
    .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
    .where(
      and(
        eq(dbRows.workspaceId, workspaceId),
        eq(dbRows.tableId, tableId),
        inArray(dbRows.id, [...rowIds]),
        readableDatabasesSql(viewer),
      ),
    );
}

export async function checkRefs(
  db: Q,
  workspaceId: string,
  defs: readonly PropDef[],
  write: Props,
): Promise<PropError[]> {
  const errors: PropError[] = [];
  const byId = new Map(defs.map((d) => [d.id, d]));
  const people = new Set<string>();
  const bots = new Set<string>();
  const fileIds = new Set<string>();
  for (const [id, v] of Object.entries(write)) {
    const def = byId.get(id);
    if (!def || v === null) continue;
    if (def.type === "person") {
      for (const a of v as ActorRef[]) (a.type === "person" ? people : bots).add(a.id);
    } else if (def.type === "file") for (const f of v as string[]) fileIds.add(f);
  }
  const okPeople = people.size
    ? new Set(
        (
          await db
            .select({ id: members.userId })
            .from(members)
            .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, [...people])))
        ).map((r) => r.id),
      )
    : new Set<string>();
  const okBots = bots.size
    ? new Set(
        (
          await db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, [...bots])))
        ).map((r) => r.id),
      )
    : new Set<string>();
  const okFiles = fileIds.size
    ? new Set(
        (
          await db
            .select({ id: files.id })
            .from(files)
            .where(
              and(
                eq(files.workspaceId, workspaceId),
                inArray(files.id, [...fileIds]),
                isNull(files.deletedAt),
              ),
            )
        ).map((r) => r.id),
      )
    : new Set<string>();
  for (const [id, v] of Object.entries(write)) {
    const def = byId.get(id);
    if (!def || v === null) continue;
    if (
      def.type === "person" &&
      (v as ActorRef[]).some((a) => !(a.type === "person" ? okPeople : okBots).has(a.id))
    ) {
      errors.push({ propId: id, code: "invalid" });
    }
    if (def.type === "file" && (v as string[]).some((f) => !okFiles.has(f)))
      errors.push({ propId: id, code: "invalid" });
  }
  return errors;
}

export async function checkRelationIds(
  db: Q,
  table: TableRow,
  current: Props,
  write: Props,
  viewer?: BaseViewer,
): Promise<PropError[]> {
  const errors: PropError[] = [];
  for (const [id, v] of Object.entries(write)) {
    const def = table.defs.find((d) => d.id === id);
    if (def?.type !== "relation" || !def.relation || v === null) continue;
    const had = new Set(idsOf(current[id]));
    const fresh = idsOf(v).filter((x) => !had.has(x));
    if (!fresh.length) continue;
    const found = await readableRelationRowIds(db, table.workspaceId, def.relation.tableId, fresh, viewer);
    if (found.length !== fresh.length) errors.push({ propId: id, code: "invalid" });
  }
  return errors;
}

function relationUsed(defs: readonly PropDef[], relId: string): boolean {
  if (defs.some((d) => d.type === "rollup" && d.rollup?.relationPropId === relId)) return true;
  const plan = planFormulas(defs);
  const deps = new Map(plan.order.map((f) => [f.propId, f.deps]));
  const reaches = (id: string, seen: Set<string>): boolean => {
    if (id === relId) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (deps.get(id) ?? []).some((d) => reaches(d, seen));
  };
  return plan.order.some((f) => reaches(f.propId, new Set()));
}

export async function dependentsOf(
  db: Q,
  workspaceId: string,
  tableId: string,
): Promise<{ table: TableRow; rels: PropDef[] }[]> {
  const probe = JSON.stringify([{ relation: { tableId } }]);
  const tables = await db
    .select()
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, workspaceId), sql`${dbTables.defs} @> ${probe}::jsonb`))
    .orderBy(asc(dbTables.id));
  const out: { table: TableRow; rels: PropDef[] }[] = [];
  for (const t of tables) {
    const rels = t.defs.filter(
      (d) => d.type === "relation" && d.relation?.tableId === tableId && relationUsed(t.defs, d.id),
    );
    if (rels.length) out.push({ table: t, rels });
  }
  return out;
}

export async function noteChanged(
  tx: Tx,
  table: Pick<TableRow, "id" | "workspaceId">,
  rowIds: readonly string[],
) {
  if (!rowIds.length) return;
  for (const part of chunks(rowIds, CHUNK)) {
    await tx
      .insert(dbCalcDirty)
      .values({ id: newId("dcd"), workspaceId: table.workspaceId, tableId: table.id, rowIds: part });
  }
}

function linksAny(relId: string, ids: readonly string[]) {
  return sql`(${sql.join(
    ids.map(
      (id) => sql`${dbRows.props} @> jsonb_build_object(${relId}::text, jsonb_build_array(${id}::text))`,
    ),
    sql` or `,
  )})`;
}

async function claimSource(tx: Tx, tableId: string): Promise<boolean> {
  const [got] = await tx
    .select({ id: dbTables.id })
    .from(dbTables)
    .where(eq(dbTables.id, tableId))
    .for("no key update", { skipLocked: true });
  return got !== undefined;
}

async function lockRows(tx: Tx, where: SQL | undefined): Promise<{ id: string }[]> {
  return tx.select({ id: dbRows.id }).from(dbRows).where(where).for("update", { skipLocked: true });
}

export const linkLocks = { claimSource, lockRows };

async function markDependents(
  tx: Tx,
  workspaceId: string,
  tableId: string,
  rowIds: readonly string[],
  marked: Set<string>,
): Promise<boolean> {
  let complete = true;
  for (const { table: y, rels } of await dependentsOf(tx, workspaceId, tableId)) {
    if (!(await linkLocks.claimSource(tx, y.id))) {
      // Held by another write (retry next round) or deleted (nothing left to mark).
      const [still] = await tx.select({ id: dbTables.id }).from(dbTables).where(eq(dbTables.id, y.id));
      if (still) complete = false;
      continue;
    }
    // Re-read calc_version under the source lock.
    const [now] = await tx
      .select({ calcVersion: dbTables.calcVersion })
      .from(dbTables)
      .where(eq(dbTables.id, y.id));
    if (!now) continue;
    if (!rowIds.length) {
      // Deleted source: revalidate all rows (including empty relations) to publish bad_rollup.
      await tx
        .update(dbTables)
        .set({ calcVersion: now.calcVersion + 1 })
        .where(eq(dbTables.id, y.id));
      marked.add(y.id);
      continue;
    }
    let touched = false;
    for (const rel of rels) {
      for (const part of chunks(rowIds, MARK_CHUNK)) {
        const matching = and(eq(dbRows.tableId, y.id), linksAny(rel.id, part));
        const got = await linkLocks.lockRows(tx, matching);
        const ids = got.map((g) => g.id);
        if (ids.length) {
          await tx
            .update(dbRows)
            .set({ calcVersion: now.calcVersion - 1 })
            .where(inArray(dbRows.id, ids));
          touched = true;
        }
        // Held stale row may have read old origin; keep notice so recalculation reruns.
        const [left] = await tx
          .select({ n: count() })
          .from(dbRows)
          .where(and(matching, notInArray(dbRows.id, ids)));
        if (Number(left?.n ?? 0) > 0) complete = false;
      }
    }
    if (touched) {
      await tx
        .update(dbTables)
        .set({ calcDoneVersion: sql`least(${dbTables.calcDoneVersion}, ${dbTables.calcVersion} - 1)` })
        .where(eq(dbTables.id, y.id));
      marked.add(y.id);
    }
  }
  return complete;
}

/** Processes notices by source with SKIP LOCKED, merging duplicates; records only committed sources. */
export async function propagate(db: Db, marked: Set<string>): Promise<boolean> {
  const seen = new Set<string>();
  let pending = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const sources = await db
      .select({ tableId: dbCalcDirty.tableId, workspaceId: dbCalcDirty.workspaceId })
      .from(dbCalcDirty)
      .where(
        seen.size
          ? sql`${dbCalcDirty.tableId} not in (${sql.join(
              [...seen].map((id) => sql`${id}`),
              sql`, `,
            )})`
          : sql`true`,
      )
      .groupBy(dbCalcDirty.tableId, dbCalcDirty.workspaceId)
      .orderBy(sql`min(${dbCalcDirty.createdAt})`, dbCalcDirty.tableId)
      .limit(SOURCES_PER_ROUND);
    if (!sources.length) return pending;
    for (const source of sources) {
      seen.add(source.tableId);
      const committed = new Set<string>();
      const left = await db.transaction(async (tx) => {
        const notices = await tx
          .select()
          .from(dbCalcDirty)
          .where(eq(dbCalcDirty.tableId, source.tableId))
          .orderBy(asc(dbCalcDirty.createdAt), asc(dbCalcDirty.id))
          .for("update", { skipLocked: true });
        if (!notices.length) return false;
        const rowIds = notices.some((n) => !n.rowIds.length)
          ? []
          : [...new Set(notices.flatMap((n) => n.rowIds))];
        const complete = await markDependents(tx, source.workspaceId, source.tableId, rowIds, committed);
        await tx.delete(dbCalcDirty).where(
          inArray(
            dbCalcDirty.id,
            notices.map((n) => n.id),
          ),
        );
        // Re-queue remainder with oldest timestamp so its turn does not move back.
        if (!complete)
          for (const part of rowIds.length ? chunks(rowIds, CHUNK) : [[]])
            await tx.insert(dbCalcDirty).values({
              id: newId("dcd"),
              workspaceId: source.workspaceId,
              tableId: source.tableId,
              rowIds: part,
              createdAt: notices[0]?.createdAt ?? new Date(),
            });
        return !complete;
      });
      for (const id of committed) marked.add(id);
      if (left) pending = true;
    }
  }
  return true;
}

type SchemaProblem = { code: "bad_rollup" | "missing_relation"; propId: string };

export async function withRollupTypes(
  db: Q,
  self: Pick<TableRow, "id" | "workspaceId" | "titlePropId" | "databaseId">,
  defs: PropDef[],
  viewer?: BaseViewer,
): Promise<{ defs: PropDef[]; problems: SchemaProblem[] }> {
  const tables = await linkedTables(db, self.workspaceId, defs, viewer);
  if (relationTableIds(defs).includes(self.id))
    tables.set(self.id, {
      id: self.id,
      databaseId: self.databaseId,
      defs,
      titlePropId: self.titlePropId,
      plan: planFormulas(defs),
    });
  const problems: SchemaProblem[] = [];
  for (const d of defs) {
    if (d.type === "relation" && d.relation && !tables.has(d.relation.tableId))
      problems.push({ code: "missing_relation", propId: d.id });
  }
  const out = defs.map((d) => {
    if (d.type !== "rollup" || !d.rollup) return d;
    const rel = defs.find((x) => x.id === d.rollup?.relationPropId);
    const t = rel?.relation ? tables.get(rel.relation.tableId) : undefined;
    const target = t?.defs.find((x) => x.id === d.rollup?.targetPropId);
    const type =
      t && target && rollupReadable(t.defs, target.id, t.plan)
        ? rollupType(d.rollup.fn, propFType(target, t.plan?.types))
        : null;
    if (!type) {
      problems.push({ code: "bad_rollup", propId: d.id });
      return d;
    }
    return { ...d, rollup: { ...d.rollup, resultType: resultTypeOf(type) } };
  });
  return { defs: out, problems };
}
