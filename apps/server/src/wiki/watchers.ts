// Base-backed wiki premise watchers; emit `knowledge.premise_challenged` once per break under creator's live access.
import type { ActorRef, KnowledgeWatcher, KnowledgeWatcherStatus } from "@vanr/contract";
import { can } from "@vanr/contract";
import { CHART_AGGS } from "@vanr/core/bases/summary";
import { filterSchema } from "@vanr/core/bases/view";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { type BaseViewer, readableDatabaseById, readableDatabasesSql, viewerOfMember } from "../bases/access";
import { type TableRow, tableIn } from "../bases/core";
import {
  derivedDepDatabaseIds,
  filterPropIds,
  referencedDerivedDepTableIds,
  unreadableDerivedPropIds,
} from "../bases/derived-access";
import { aggregateRows } from "../bases/query";
import type { AppDeps, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { canReadPage, readablePagesSql } from "./access";
import { governs, requireSector } from "./official";
import { memberLock, pageBySlug, snapshot, type Tx, viewerOf, type WikiRow, writeTx } from "./wiki";

const { knowledgeWatchers, knowledgePages, dbDatabases, dbTables, dbViews, sectorMembers } = schema;
type WatcherRow = typeof knowledgeWatchers.$inferSelect;

export const watcherQuery = z
  .object({
    tableId: z.string().min(1).max(64).optional(),
    filter: filterSchema.nullable().optional(),
    agg: z.enum(CHART_AGGS),
    prop: z.string().min(1).max(64).optional(),
  })
  .strict();

export const watcherAssertion = z
  .object({
    op: z.enum(["lt", "lte", "gt", "gte", "eq", "neq"]),
    value: z.number().finite(),
  })
  .strict();

export type WatcherQuery = z.infer<typeof watcherQuery>;
export type WatcherAssertion = z.infer<typeof watcherAssertion>;

type LastValue = { value: number | null; holds: boolean | null };

export function holds(value: number, a: WatcherAssertion): boolean {
  switch (a.op) {
    case "lt":
      return value < a.value;
    case "lte":
      return value <= a.value;
    case "gt":
      return value > a.value;
    case "gte":
      return value >= a.value;
    case "eq":
      return value === a.value;
    case "neq":
      return value !== a.value;
  }
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canon(x)}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

const asRun = (q: Record<string, unknown>) => ({ ...q, filter: q.filter ?? null, prop: q.prop ?? null });

export function toWatcher(row: WatcherRow): KnowledgeWatcher {
  return {
    id: row.id,
    name: row.name,
    databaseId: row.databaseId,
    pageId: row.pageId,
    sectorId: row.sectorId,
    query: row.query,
    assertion: row.assertion,
    status: row.status,
    fireCount: row.fireCount,
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    lastFiredAt: row.lastFiredAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function readableDatabase(tx: Tx, viewer: BaseViewer, databaseId: string) {
  return readableDatabaseById(tx, viewer, databaseId);
}

async function readableSource(tx: Tx, viewer: BaseViewer, databaseId: string, tableId: string | undefined) {
  if (!tableId) return;
  await tableIn(tx, viewer, databaseId, tableId);
}

async function tableOf(tx: Tx, viewer: BaseViewer, databaseId: string, tableId: string | undefined) {
  const own = await tx
    .select()
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, viewer.workspaceId), eq(dbTables.databaseId, databaseId)))
    .orderBy(asc(dbTables.createdAt), asc(dbTables.id));
  if (!tableId) {
    const first = own[0];
    if (!first) throw notFound("Table not found");
    return first;
  }
  const mine = own.find((t) => t.id === tableId);
  if (mine) return mine;
  return tableIn(tx, viewer, databaseId, tableId);
}

async function sectorFor(
  tx: Tx,
  me: WorkspaceMember,
  asked: string | null | undefined,
  base: { sectorId: string | null },
  page: WikiRow | null,
): Promise<string | null> {
  const sectorId = asked ?? base.sectorId ?? page?.sectorId ?? null;
  if ((base.sectorId && base.sectorId !== sectorId) || (page?.sectorId && page.sectorId !== sectorId))
    throw new HttpError(
      400,
      "wiki.watcher.sector",
      "The watcher's sector must be the database's and the page's",
    );
  if (!sectorId) return null;
  await requireSector(tx, me.workspaceId, sectorId);
  if (can(me.role, "configure")) return sectorId;
  const [m] = await tx
    .select({ userId: sectorMembers.userId })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, me.workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, me.userId),
      ),
    );
  if (!m) throw new HttpError(403, "wiki.sector.member", "Only who is in the sector can watch its data");
  return sectorId;
}

async function requireManager(tx: Tx, row: WatcherRow, me: WorkspaceMember) {
  const role = await memberLock.role(tx, row.workspaceId, me.userId);
  if (!role) throw forbidden("You are not a member of this workspace any more");
  if (row.createdBy.type === "person" && row.createdBy.id === me.userId) return;
  if (await governs(tx, row.workspaceId, { type: "person", id: me.userId }, row.sectorId)) return;
  throw new HttpError(
    403,
    "wiki.watcher.manager",
    "Only who created the watcher, an admin or the sector's lead",
  );
}

function watcherReferencedProps(query: WatcherQuery): string[] {
  return [...(query.prop ? [query.prop] : []), ...filterPropIds(query.filter)];
}

async function areDerivedDepsReadable(
  tx: Tx,
  viewer: BaseViewer,
  table: TableRow,
  refProps: readonly string[],
): Promise<boolean> {
  const depTableIds = referencedDerivedDepTableIds(table, refProps);
  if (!depTableIds.length) return true;
  const rows = await tx
    .select({ id: dbTables.id })
    .from(dbTables)
    .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
    .where(
      and(
        eq(dbTables.workspaceId, viewer.workspaceId),
        inArray(dbTables.id, depTableIds),
        readableDatabasesSql(viewer),
      ),
    );
  return rows.length === depTableIds.length;
}

async function watcherDepsReadable(
  tx: Tx,
  viewer: BaseViewer,
  table: TableRow,
  query: WatcherQuery,
): Promise<boolean> {
  const refProps = watcherReferencedProps(query);
  const hiddenProps = await unreadableDerivedPropIds(tx, table, viewer);
  if (refProps.some((p) => hiddenProps.has(p))) return false;
  return areDerivedDepsReadable(tx, viewer, table, refProps);
}

async function readsWatcher(tx: Tx, viewer: BaseViewer, row: WatcherRow): Promise<boolean> {
  const parsed = watcherQuery.safeParse(row.query);
  if (!parsed.success) return false;
  try {
    await readableDatabase(tx, viewer, row.databaseId);
    await readableSource(tx, viewer, row.databaseId, parsed.data.tableId);
    const table = await tableOf(tx, viewer, row.databaseId, parsed.data.tableId);
    if (!(await watcherDepsReadable(tx, viewer, table, parsed.data))) return false;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return false;
    throw err;
  }
  if (!row.pageId) return true;
  const [page] = await tx.select().from(knowledgePages).where(eq(knowledgePages.id, row.pageId));
  return !!page && !page.deletedAt && (await canReadPage(tx, viewer, page));
}

export interface WatcherInput {
  name: string;
  databaseId: string;
  pageSlug?: string | null;
  sectorId?: string | null;
  query: WatcherQuery;
  assertion: WatcherAssertion;
}

export async function createWatcher(deps: AppDeps, me: WorkspaceMember, input: WatcherInput) {
  const viewer = viewerOf(me);
  const at = deps.now();
  return writeTx(deps.db, async (tx) => {
    if (!(await memberLock.role(tx, me.workspaceId, me.userId)))
      throw forbidden("You are not a member of this workspace any more");
    const base = await readableDatabase(tx, viewer, input.databaseId);
    const page = input.pageSlug ? await pageBySlug(tx, viewer, input.pageSlug) : null;
    const sectorId = await sectorFor(tx, me, input.sectorId, base, page);
    const table = await tableOf(tx, viewer, base.id, input.query.tableId);
    await readableSource(tx, viewer, base.id, input.query.tableId);
    if (!(await watcherDepsReadable(tx, viewer, table, input.query))) throw notFound("Table not found");
    const [row] = await tx
      .insert(knowledgeWatchers)
      .values({
        id: newId("kw"),
        workspaceId: me.workspaceId,
        sectorId,
        pageId: page?.id ?? null,
        databaseId: base.id,
        name: input.name,
        query: input.query,
        assertion: input.assertion,
        createdBy: { type: "person", id: me.userId },
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!row) throw new Error("watcher insert failed");
    return (await checkLocked(tx, row, at)).row;
  });
}

async function visibleWatcher(tx: Tx, me: WorkspaceMember, id: string, lock = false): Promise<WatcherRow> {
  const q = tx
    .select()
    .from(knowledgeWatchers)
    .where(and(eq(knowledgeWatchers.workspaceId, me.workspaceId), eq(knowledgeWatchers.id, id)));
  const [row] = lock ? await q.for("update") : await q;
  if (!row || !(await readsWatcher(tx, viewerOf(me), row))) throw notFound("Watcher not found");
  return row;
}

export async function updateWatcher(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  patch: {
    name?: string;
    status?: KnowledgeWatcherStatus;
    query?: WatcherQuery;
    assertion?: WatcherAssertion;
  },
) {
  const at = deps.now();
  return writeTx(deps.db, async (tx) => {
    const row = await visibleWatcher(tx, me, id, true);
    await requireManager(tx, row, me);
    if (patch.query) {
      const table = await tableOf(tx, viewerOf(me), row.databaseId, patch.query.tableId);
      await readableSource(tx, viewerOf(me), row.databaseId, patch.query.tableId);
      if (!(await watcherDepsReadable(tx, viewerOf(me), table, patch.query))) {
        throw notFound("Table not found");
      }
    }
    // Rearm only when condition changes or inactive watcher is re-enabled.
    const rearm =
      (patch.query !== undefined && canon(asRun(patch.query)) !== canon(asRun(row.query))) ||
      (patch.assertion !== undefined && canon(patch.assertion) !== canon(row.assertion)) ||
      (patch.status === "active" && row.status !== "active");
    const [updated] = await tx
      .update(knowledgeWatchers)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.query !== undefined ? { query: patch.query } : {}),
        ...(patch.assertion !== undefined ? { assertion: patch.assertion } : {}),
        ...(rearm ? { lastValue: null } : {}),
        updatedAt: at,
      })
      .where(eq(knowledgeWatchers.id, row.id))
      .returning();
    if (!updated) throw notFound("Watcher not found");
    return rearm ? (await checkLocked(tx, updated, at)).row : updated;
  });
}

export async function deleteWatcher(deps: AppDeps, me: WorkspaceMember, id: string) {
  await writeTx(deps.db, async (tx) => {
    const row = await visibleWatcher(tx, me, id, true);
    await requireManager(tx, row, me);
    await tx.delete(knowledgeWatchers).where(eq(knowledgeWatchers.id, row.id));
  });
}

export async function listWatchers(
  deps: AppDeps,
  me: WorkspaceMember,
  filter: { pageSlug?: string; databaseId?: string } = {},
): Promise<WatcherRow[]> {
  const viewer = viewerOf(me);
  return snapshot(deps.db, async (tx) => {
    const page = filter.pageSlug ? await pageBySlug(tx, viewer, filter.pageSlug) : null;
    const rows = await tx
      .select()
      .from(knowledgeWatchers)
      .where(
        and(
          eq(knowledgeWatchers.workspaceId, me.workspaceId),
          page ? eq(knowledgeWatchers.pageId, page.id) : undefined,
          filter.databaseId ? eq(knowledgeWatchers.databaseId, filter.databaseId) : undefined,
        ),
      )
      .orderBy(asc(knowledgeWatchers.createdAt), asc(knowledgeWatchers.id))
      .limit(500);
    if (rows.length === 0) return [];

    const viewerMember = viewerOfMember(me);
    const tableIds = new Set<string>();
    const missingTableDbIds = new Set<string>();
    for (const r of rows) {
      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) tableIds.add(tableId);
      else missingTableDbIds.add(r.databaseId);
    }
    const tableById = new Map<string, TableRow>();
    const firstTableByDb = new Map<string, TableRow>();
    if (tableIds.size > 0 || missingTableDbIds.size > 0) {
      const tables = await tx
        .select()
        .from(dbTables)
        .where(
          and(
            eq(dbTables.workspaceId, viewer.workspaceId),
            or(
              tableIds.size > 0 ? inArray(dbTables.id, [...tableIds]) : undefined,
              missingTableDbIds.size > 0 ? inArray(dbTables.databaseId, [...missingTableDbIds]) : undefined,
            ),
          ),
        )
        .orderBy(asc(dbTables.createdAt), asc(dbTables.id));
      for (const t of tables) {
        tableById.set(t.id, t);
        if (!firstTableByDb.has(t.databaseId)) firstTableByDb.set(t.databaseId, t);
      }
    }

    const databaseIds = new Set<string>();
    const linkedDbIds = new Set<string>();
    const linkedTableIds = new Set<string>();
    for (const r of rows) {
      databaseIds.add(r.databaseId);
      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) {
        const sourceDbId = tableById.get(tableId)?.databaseId;
        if (sourceDbId && sourceDbId !== r.databaseId) {
          databaseIds.add(sourceDbId);
          linkedDbIds.add(r.databaseId);
          linkedTableIds.add(tableId);
        }
      }
    }
    const readableDatabaseIds = new Set<string>();
    if (databaseIds.size > 0) {
      const bases = await tx
        .select({ id: dbDatabases.id })
        .from(dbDatabases)
        .where(and(inArray(dbDatabases.id, [...databaseIds]), readableDatabasesSql(viewerMember)));
      for (const b of bases) readableDatabaseIds.add(b.id);
    }
    const linkedViews = new Set<string>();
    if (linkedDbIds.size > 0 && linkedTableIds.size > 0) {
      const views = await tx
        .select({ databaseId: dbViews.databaseId, tableId: dbViews.tableId })
        .from(dbViews)
        .where(
          and(
            eq(dbViews.workspaceId, viewer.workspaceId),
            inArray(dbViews.databaseId, [...linkedDbIds]),
            inArray(dbViews.tableId, [...linkedTableIds]),
          ),
        );
      for (const v of views) linkedViews.add(`${v.databaseId}:${v.tableId}`);
    }

    const pageIds = new Set<string>();
    for (const r of rows) {
      if (r.pageId) pageIds.add(r.pageId);
    }
    const readablePageIds = new Set<string>();
    if (pageIds.size > 0) {
      const readablePages = await tx
        .select({ id: knowledgePages.id })
        .from(knowledgePages)
        .where(
          and(
            eq(knowledgePages.workspaceId, viewer.workspaceId),
            isNull(knowledgePages.deletedAt),
            inArray(knowledgePages.id, [...pageIds]),
            readablePagesSql(viewer),
          ),
        );
      for (const p of readablePages) readablePageIds.add(p.id);
    }

    const hiddenByTable = new Map<string, Set<string>>();
    const out: WatcherRow[] = [];
    for (const r of rows) {
      if (!readableDatabaseIds.has(r.databaseId)) continue;
      const parsed = watcherQuery.safeParse(r.query);
      if (!parsed.success) continue;

      const tableId = parsed.data.tableId;
      const table = tableId ? tableById.get(tableId) : firstTableByDb.get(r.databaseId);
      if (!table) continue;
      if (tableId && table.databaseId !== r.databaseId) {
        if (!readableDatabaseIds.has(table.databaseId)) continue;
        if (!linkedViews.has(`${r.databaseId}:${tableId}`)) continue;
      }

      if (r.pageId && !readablePageIds.has(r.pageId)) continue;
      let hidden = hiddenByTable.get(table.id);
      if (!hidden) {
        hidden = await unreadableDerivedPropIds(tx, table, viewerMember);
        hiddenByTable.set(table.id, hidden);
      }
      const refProps = watcherReferencedProps(parsed.data);
      if (refProps.some((p) => hidden.has(p))) continue;
      if (!(await areDerivedDepsReadable(tx, viewerMember, table, refProps))) continue;
      out.push(r);
    }
    return out;
  });
}

export interface WatcherCheck {
  row: WatcherRow;
  value: number | null;
  holds: boolean | null;
  fired: boolean;
  skipped?: "inactive" | "no_access";
}

function creatorViewerOf(row: WatcherRow): BaseViewer {
  const creator = row.createdBy;
  return creator.type === "person"
    ? { workspaceId: row.workspaceId, userId: creator.id }
    : { workspaceId: row.workspaceId, agentId: creator.id, sectorIds: row.sectorId ? [row.sectorId] : [] };
}

async function stillReadable(tx: Tx, row: WatcherRow): Promise<boolean> {
  const creator = row.createdBy;
  const viewer = creatorViewerOf(row);
  if (creator.type === "person" && !(await memberLock.role(tx, row.workspaceId, creator.id))) return false;
  const [base] = await tx.select().from(dbDatabases).where(eq(dbDatabases.id, row.databaseId));
  if (!base || (base.sectorId && base.sectorId !== row.sectorId)) return false;
  return readsWatcher(tx, viewer, row);
}

async function checkLocked(tx: Tx, row: WatcherRow, at: Date): Promise<WatcherCheck> {
  if (row.status !== "active") return { row, value: null, holds: null, fired: false, skipped: "inactive" };
  if (!(await stillReadable(tx, row)))
    return { row, value: null, holds: null, fired: false, skipped: "no_access" };
  const viewer = creatorViewerOf(row);
  const query = watcherQuery.parse(row.query);
  const assertion = watcherAssertion.parse(row.assertion);
  const table = await tableOf(tx, viewer, row.databaseId, query.tableId);
  const refProps = watcherReferencedProps(query);
  const hiddenProps = await unreadableDerivedPropIds(tx, table, viewer);
  if (
    refProps.some((p) => hiddenProps.has(p)) ||
    !(await areDerivedDepsReadable(tx, viewer, table, refProps))
  ) {
    return { row, value: null, holds: null, fired: false, skipped: "no_access" };
  }
  const result = await aggregateRows(
    tx,
    table,
    { filter: query.filter ?? null, agg: query.agg, y: query.prop ?? null },
    { now: at.getTime(), me: row.createdBy as ActorRef, hiddenProps },
  );
  const raw = result.groups[0]?.value;
  const value = typeof raw === "number" ? raw : null;
  const nowHolds = value === null ? null : holds(value, assertion);
  const before = (row.lastValue as LastValue | null)?.holds ?? null;
  const fired = nowHolds === false && before !== false;
  const fireCount = fired ? row.fireCount + 1 : row.fireCount;
  if (fired) {
    const depDatabaseIds = (await derivedDepDatabaseIds(tx, table, refProps)).filter(
      (id) => id !== row.databaseId && id !== table.databaseId,
    );
    await insertDomainEvent(tx, {
      workspaceId: row.workspaceId,
      sectorId: row.sectorId,
      type: "knowledge.premise_challenged",
      subjectKind: "knowledge_watcher",
      subjectId: row.id,
      actor: null,
      payload: {
        watcherId: row.id,
        pageId: row.pageId,
        databaseId: row.databaseId,
        tableId: table.id,
        agg: query.agg,
        prop: query.prop ?? null,
        value,
        assertion,
        ...(depDatabaseIds.length ? { depDatabaseIds } : {}),
      },
      dedupeKey: `knowledge.premise_challenged:${row.id}:${fireCount}`,
    });
  }
  const lastValue: LastValue = { value, holds: nowHolds === null ? before : nowHolds };
  const [updated] = await tx
    .update(knowledgeWatchers)
    .set({
      lastCheckedAt: at,
      lastValue,
      fireCount,
      ...(fired ? { lastFiredAt: at } : {}),
    })
    .where(eq(knowledgeWatchers.id, row.id))
    .returning();
  return { row: updated ?? row, value, holds: nowHolds, fired };
}

export async function checkWatcher(deps: AppDeps, me: WorkspaceMember, id: string): Promise<WatcherCheck> {
  return writeTx(deps.db, async (tx) => checkLocked(tx, await visibleWatcher(tx, me, id, true), deps.now()));
}

export async function checkWatchersForDatabase(
  deps: AppDeps,
  workspaceId: string,
  databaseId: string,
): Promise<WatcherCheck[]> {
  const tables = await deps.db
    .select({ id: dbTables.id })
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, workspaceId), eq(dbTables.databaseId, databaseId)));
  const tableIds = tables.map((t) => t.id);
  const ids = await deps.db
    .select({ id: knowledgeWatchers.id })
    .from(knowledgeWatchers)
    .where(
      and(
        eq(knowledgeWatchers.workspaceId, workspaceId),
        eq(knowledgeWatchers.status, "active"),
        or(
          eq(knowledgeWatchers.databaseId, databaseId),
          tableIds.length ? inArray(sql`${knowledgeWatchers.query}->>'tableId'`, tableIds) : undefined,
        ),
      ),
    )
    .orderBy(asc(knowledgeWatchers.id));
  const out: WatcherCheck[] = [];
  for (const { id } of ids) {
    try {
      const check = await writeTx(deps.db, async (tx) => {
        const [row] = await tx
          .select()
          .from(knowledgeWatchers)
          .where(eq(knowledgeWatchers.id, id))
          .for("update");
        return row ? checkLocked(tx, row, deps.now()) : null;
      });
      if (check) out.push(check);
    } catch (err) {
      log.warn("wiki.watcher_check_failed", { workspaceId, watcherId: id, err });
    }
  }
  return out;
}
