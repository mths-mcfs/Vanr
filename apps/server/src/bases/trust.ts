import type { ActorRef, BaseLinkedRow, RiskReason, TrustPromotion } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { conflict, notFound } from "../http";
import { reindexRows } from "../search-index";
import { viewerOfMember } from "./access";
import { namesOf, normalizeRowProps, type RowRow, rowIn, type TableRow, tableIn, toRow } from "./core";
import { redactRowComputed, relationDerivedPropIds, unreadableDerivedPropIds } from "./derived-access";
import { publishRows } from "./realtime";

const { dbDatabases, dbTables, dbRows } = schema;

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

export function hideStaleMissingLinkDerived(
  table: Pick<TableRow, "defs" | "calcDoneVersion" | "calcVersion">,
  row: Pick<RowRow, "props" | "calcVersion">,
  hiddenProps: ReadonlySet<string>,
  linked: Readonly<Record<string, BaseLinkedRow>>,
  readableTableIds: ReadonlySet<string>,
  hasPendingDirty: boolean,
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
      if (!entry || entry.tableId !== rel.relation.tableId) {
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
