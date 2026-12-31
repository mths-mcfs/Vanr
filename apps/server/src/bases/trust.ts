import type { ActorRef, BaseLinkedRow, RiskReason, TrustPromotion } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { conflict, notFound } from "../http";
import { reindexRows } from "../search-index";
import { type BaseViewer, viewerOfMember } from "./access";
import {
  namesOf,
  normalizeRowProps,
  type RowRow,
  rowIn,
  type TableRow,
  type Tx,
  tableIn,
  toRow,
} from "./core";
import { redactRowComputed, relationDerivedPropIds, unreadableDerivedPropIds } from "./derived-access";
import { type Linked, loadLinked } from "./links";
import { publishRows } from "./realtime";

const { dbDatabases, dbTables, dbRows, domainEvents } = schema;

export function resolveRowUntrusted(current: boolean, requested?: boolean): boolean {
  return current || Boolean(requested);
}

export async function makeImportWriteCtx(
  db: Db,
  workspaceId: string,
  actor: ActorRef,
  at: Date,
  untrusted?: boolean,
) {
  return { actor, names: await namesOf(db, workspaceId), at, ...(untrusted ? { untrusted: true } : {}) };
}

export function untrustedBaseReads(
  baseId: string,
  rows: readonly Pick<RowRow, "untrusted">[],
  untrustedLinkedBaseIds: readonly string[] = [],
): RiskReason[] {
  const sources = new Set<string>();
  if (rows.some((r) => r.untrusted)) sources.add(`base:${baseId}`);
  for (const linkedBaseId of untrustedLinkedBaseIds) {
    if (linkedBaseId) sources.add(`base:${linkedBaseId}`);
  }
  return [...sources].map((source): RiskReason => ({ flag: "A", source }));
}

export function titlesFromLinked(
  linked: Linked,
  readableTableIds: ReadonlySet<string>,
): Record<string, BaseLinkedRow> {
  const out: Record<string, BaseLinkedRow> = {};
  for (const [id, r] of linked.rows) {
    if (!readableTableIds.has(r.tableId)) continue;
    const t = linked.tables.get(r.tableId);
    if (!t) continue;
    const raw = r.props[t.titlePropId];
    out[id] = {
      title: raw === null || raw === undefined ? "" : String(raw),
      tableId: r.tableId,
      databaseId: linked.tableDatabaseIds.get(r.tableId) ?? "",
    };
  }
  return out;
}

export function linkedUntrustedFromMemory(
  table: TableRow,
  rows: readonly Pick<RowRow, "props">[],
  linked: Linked,
  readableTableIds: ReadonlySet<string>,
): { untrustedBaseIds: string[]; untrustedRowIds: Set<string> } {
  const untrustedBases = new Set<string>();
  const untrustedRowIds = new Set<string>();
  for (const rel of table.defs) {
    if (rel.type !== "relation" || !rel.relation || !readableTableIds.has(rel.relation.tableId)) continue;
    for (const r of rows) {
      const ids = r.props[rel.id];
      if (!Array.isArray(ids)) continue;
      for (const id of ids) {
        if (typeof id !== "string" || !linked.untrustedIds.has(id)) continue;
        const target = linked.rows.get(id);
        if (!target || target.tableId !== rel.relation.tableId) continue;
        untrustedRowIds.add(id);
        const dbId = linked.tableDatabaseIds.get(target.tableId);
        if (dbId) untrustedBases.add(dbId);
      }
    }
  }
  return { untrustedBaseIds: [...untrustedBases], untrustedRowIds };
}

export function needsLinkedRecompute(
  table: Pick<TableRow, "defs" | "calcDoneVersion" | "calcVersion">,
  rows: readonly Pick<RowRow, "calcVersion">[],
  hasPendingDirty: boolean,
): boolean {
  if (relationDerivedPropIds(table.defs).size === 0) return false;
  return (
    hasPendingDirty ||
    table.calcDoneVersion < table.calcVersion ||
    rows.some((r) => r.calcVersion < table.calcVersion)
  );
}

export async function loadPendingLinked(
  tx: Tx,
  table: TableRow,
  rows: readonly RowRow[],
  hasPendingDirty: boolean,
  signal: AbortSignal | undefined,
  viewer: BaseViewer,
): Promise<Linked | null> {
  if (!rows.length || !needsLinkedRecompute(table, rows, hasPendingDirty)) return null;
  return loadLinked(tx, table, rows, signal, viewer);
}

export async function promotedLinkedRowIds(
  tx: Tx,
  table: Pick<TableRow, "workspaceId" | "defs" | "calcDoneVersion" | "calcVersion">,
  rows: readonly Pick<RowRow, "props" | "calcVersion">[],
  linked: Readonly<Record<string, BaseLinkedRow>>,
  readableTableIds: ReadonlySet<string>,
  hasPendingDirty: boolean,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!rows.length || !needsLinkedRecompute(table, rows, hasPendingDirty)) return out;
  const ids = new Set<string>();
  for (const rel of table.defs) {
    if (rel.type !== "relation" || !rel.relation || !readableTableIds.has(rel.relation.tableId)) continue;
    for (const row of rows) {
      const v = row.props[rel.id];
      if (!Array.isArray(v)) continue;
      for (const id of v) {
        if (typeof id !== "string") continue;
        const entry = linked[id];
        if (entry && entry.tableId === rel.relation.tableId) ids.add(id);
      }
    }
  }
  if (!ids.size) return out;
  const allIds = [...ids];
  for (let i = 0; i < allIds.length; i += 500) {
    const events = await tx
      .select({ subjectId: domainEvents.subjectId })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, table.workspaceId),
          eq(domainEvents.type, "base.row_trust_promoted"),
          inArray(domainEvents.subjectId, allIds.slice(i, i + 500)),
        ),
      );
    for (const e of events) if (e.subjectId) out.add(e.subjectId);
  }
  return out;
}

export function hideStaleMissingLinkDerived(
  table: Pick<TableRow, "defs" | "calcDoneVersion" | "calcVersion">,
  row: Pick<RowRow, "props" | "calcVersion">,
  hiddenProps: ReadonlySet<string>,
  linked: Readonly<Record<string, BaseLinkedRow>>,
  readableTableIds: ReadonlySet<string>,
  hasPendingDirty: boolean,
  suppressedLinkedIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  const linkedChangesPending =
    hasPendingDirty || table.calcDoneVersion < table.calcVersion || row.calcVersion < table.calcVersion;
  if (!linkedChangesPending) return hiddenProps;
  for (const rel of table.defs) {
    if (rel.type !== "relation" || !rel.relation || !readableTableIds.has(rel.relation.tableId)) continue;
    const ids = row.props[rel.id];
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const entry = linked[id];
      if (!entry || entry.tableId !== rel.relation.tableId || suppressedLinkedIds?.has(id)) {
        const merged = new Set(hiddenProps);
        for (const propId of relationDerivedPropIds(table.defs)) merged.add(propId);
        return merged;
      }
    }
  }
  return hiddenProps;
}

export function prepareBaseDisplayRows<T extends Pick<RowRow, "props" | "computed" | "calcVersion">>(
  table: TableRow,
  rows: readonly T[],
  hiddenProps: ReadonlySet<string>,
  linked: Readonly<Record<string, BaseLinkedRow>>,
  readableTableIds: ReadonlySet<string>,
  hasPendingDirty: boolean,
  normalizeStale: boolean,
  suppressedLinkedIds?: ReadonlySet<string>,
): T[] {
  const stale = normalizeStale && table.calcDoneVersion < table.calcVersion;
  return rows.map((row) => {
    const normalized =
      stale && row.calcVersion < table.calcVersion
        ? { ...row, props: normalizeRowProps(table.defs, row.props) }
        : row;
    const rowHidden = hideStaleMissingLinkDerived(
      table,
      normalized,
      hiddenProps,
      linked,
      readableTableIds,
      hasPendingDirty,
      suppressedLinkedIds,
    );
    return redactRowComputed(normalized, rowHidden, table);
  });
}

export async function promoteBaseRowTrust(
  deps: AppDeps,
  me: WorkspaceMember,
  baseId: string,
  rowId: string,
  input: { parentVersion: number; note?: string },
): Promise<{ row: RowRow; table: TableRow }> {
  const viewer = viewerOfMember(me);
  const actor: ActorRef = { type: "person", id: me.userId };
  const initial = await rowIn(deps.db, viewer, baseId, rowId);
  const at = deps.now();
  const note = input.note?.trim() || null;

  let result: { row: RowRow; table: TableRow; changed: boolean };
  try {
    result = await deps.db.transaction(async (tx) => {
      const [freshTable] = await tx
        .select()
        .from(dbTables)
        .where(eq(dbTables.id, initial.table.id))
        .for("share");
      if (!freshTable) throw notFound("Row not found");
      const [current] = await tx
        .select()
        .from(dbRows)
        .where(and(eq(dbRows.id, rowId), eq(dbRows.tableId, freshTable.id)))
        .for("update");
      await tableIn(tx, viewer, baseId, freshTable.id).catch(() => {
        throw notFound("Row not found");
      });
      if (!current) throw notFound("Row not found");
      if (current.version !== input.parentVersion) {
        throw conflict("base.row_conflict", "Someone saved this row after you read it", {
          row: toRow(
            redactRowComputed(current, await unreadableDerivedPropIds(tx, freshTable, viewer), freshTable),
            freshTable.databaseId,
          ),
        });
      }
      if (!current.untrusted) return { row: current, table: freshTable, changed: false };

      const [updated] = await tx
        .update(dbRows)
        .set({ untrusted: false, version: current.version + 1 })
        .where(eq(dbRows.id, current.id))
        .returning();
      if (!updated) throw notFound("Row not found");

      const [database] = await tx
        .select({ sectorId: dbDatabases.sectorId })
        .from(dbDatabases)
        .where(eq(dbDatabases.id, freshTable.databaseId));
      const promotion: TrustPromotion = {
        promotedByUserId: me.userId,
        promotedAt: at.toISOString(),
        ...(note ? { note } : {}),
      };
      await insertDomainEvent(tx, {
        workspaceId: freshTable.workspaceId,
        sectorId: database?.sectorId ?? null,
        type: "base.row_trust_promoted",
        subjectKind: "base_row",
        subjectId: updated.id,
        actor,
        untrusted: false,
        source: null,
        payload: {
          databaseId: freshTable.databaseId,
          tableId: freshTable.id,
          rowId: updated.id,
          version: updated.version,
          promotion,
        },
        dedupeKey: `base.row_trust_promoted:${updated.id}@${updated.version}`,
      });
      return { row: updated, table: freshTable, changed: true };
    });
  } catch (err) {
    const code = pgCode(err);
    if (code === "40P01" || code === "40001") {
      throw conflict("base.busy", "Someone else is changing this database right now; try again", {
        retryable: true,
      });
    }
    throw err;
  }

  if (result.changed) {
    await publishRows(deps, result.table.workspaceId, result.table, {
      rowIds: [result.row.id],
      by: actor,
    });
    await reindexRows(deps, [result.row.id]);
    await deps.db
      .update(dbDatabases)
      .set({ updatedAt: at })
      .where(eq(dbDatabases.id, result.table.databaseId));
  }
  return { row: result.row, table: result.table };
}
