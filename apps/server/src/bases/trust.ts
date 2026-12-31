import type { ActorRef, RiskReason, TrustPromotion } from "@vanr/contract";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { pgCode } from "../db-errors";
import { conflict, notFound } from "../http";
import { reindexRows } from "../search-index";
import { viewerOfMember } from "./access";
import { type RowRow, rowIn, type TableRow, tableIn } from "./core";
import { publishRows } from "./realtime";

const { dbDatabases, dbTables, dbRows } = schema;

export function resolveRowUntrusted(current: boolean, requested?: boolean): boolean {
  return current || Boolean(requested);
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

export async function promoteBaseRowTrust(
  deps: AppDeps,
  me: WorkspaceMember,
  baseId: string,
  rowId: string,
  input: { note?: string } = {},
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
      if (!current.untrusted) return { row: current, table: freshTable, changed: false };

      const [updated] = await tx
        .update(dbRows)
        .set({
          untrusted: false,
          version: current.version + 1,
          editedBy: actor,
          editedAt: at,
        })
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
