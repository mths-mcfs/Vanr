// Knowledge watchers: a premise of the wiki checked against a Base's live rows. A watcher holds a query on one
// of the database's tables (a filter and a number: count, sum, average, minimum or maximum of a column) and
// the condition the number must keep (`margin avg >= 30`). When the condition breaks, the watcher emits
// `knowledge.premise_challenged` in the same transaction that recorded the check, once per break: it fires
// again only after the condition held again. A retried check finds the event's key taken and records nothing.
//
// Who may: anyone in the workspace who reads the page and the database's page (and, for a query on a linked
// view, the source database's page), and for a sector's watcher someone in that sector (or an admin). Changing or deleting one is for who created it, an admin or the
// sector's lead. Every check runs as who created it: one who left the workspace, lost the page, or a database
// that moved to another sector stops the watcher from checking.
import type { ActorRef, KnowledgeWatcher, KnowledgeWatcherStatus } from "@vanr/contract";
import { can } from "@vanr/contract";
import { CHART_AGGS } from "@vanr/engine/bases/summary";
import { filterSchema } from "@vanr/engine/bases/view";
import { insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { tableIn } from "./bases/core";
import { aggregateRows } from "./bases/query";
import type { AppDeps, WorkspaceMember } from "./context";
import { forbidden, HttpError, notFound } from "./http";
import { log } from "./logger";
import { memberLock, pageBySlug, snapshot, type Tx, viewerOf, type WikiRow, writeTx } from "./wiki";
import { canReadPage, readablePagesSql, type WikiViewer } from "./wiki-access";
import { governs, requireSector } from "./wiki-official";

const { knowledgeWatchers, knowledgePages, dbDatabases, dbTables, sectorMembers } = schema;
type WatcherRow = typeof knowledgeWatchers.$inferSelect;

/** A watcher's query: a table of the database (its own by default), a filter and the number to compute. */
export const watcherQuery = z
  .object({
    tableId: z.string().min(1).max(64).optional(),
    filter: filterSchema.nullable().optional(),
    agg: z.enum(CHART_AGGS),
    /** The number column, for every `agg` but `count`. */
    prop: z.string().min(1).max(64).optional(),
  })
  .strict();

/** The condition the number keeps while the premise holds. */
export const watcherAssertion = z
  .object({
    op: z.enum(["lt", "lte", "gt", "gte", "eq", "neq"]),
    value: z.number().finite(),
  })
  .strict();

export type WatcherQuery = z.infer<typeof watcherQuery>;
export type WatcherAssertion = z.infer<typeof watcherAssertion>;

/** What the last check saw: the number and whether the condition held (null: no number to compare). */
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

/** JSON with its keys sorted (jsonb doesn't keep the order they were written in). */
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

/** The query as a check runs it: an omitted filter or column is the same as null. */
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

/** The database in the workspace, and its page read as `viewer` (a database inside a page they don't read is 404). */
async function readableDatabase(tx: Tx, viewer: WikiViewer, databaseId: string) {
  const [base] = await tx
    .select()
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, viewer.workspaceId), eq(dbDatabases.id, databaseId)));
  if (!base) throw notFound("Database not found");
  if (base.pageId) {
    const [host] = await tx.select().from(knowledgePages).where(eq(knowledgePages.id, base.pageId));
    if (!host || host.deletedAt || !(await canReadPage(tx, viewer, host)))
      throw notFound("Database not found");
  }
  return base;
}

/**
 * A linked view's source: when the query reads a table of another database (one a view of this one shows),
 * `viewer` must read that database's page too, as if they opened the source itself.
 */
async function readableSource(tx: Tx, viewer: WikiViewer, databaseId: string, tableId: string | undefined) {
  if (!tableId) return;
  const [table] = await tx
    .select({ databaseId: dbTables.databaseId })
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, viewer.workspaceId), eq(dbTables.id, tableId)));
  // A table that is gone answers where the query runs (`tableOf`).
  if (!table || table.databaseId === databaseId) return;
  await readableDatabase(tx, viewer, table.databaseId);
}

/** The table the query reads: the database's own, or one a view of it shows (the bases' rule). */
async function tableOf(tx: Tx, workspaceId: string, databaseId: string, tableId: string | undefined) {
  const own = await tx
    .select()
    .from(dbTables)
    .where(and(eq(dbTables.workspaceId, workspaceId), eq(dbTables.databaseId, databaseId)))
    .orderBy(asc(dbTables.createdAt), asc(dbTables.id));
  if (!tableId) {
    const first = own[0];
    if (!first) throw notFound("Table not found");
    return first;
  }
  const mine = own.find((t) => t.id === tableId);
  if (mine) return mine;
  return tableIn(tx, workspaceId, databaseId, tableId);
}

/**
 * The sector a watcher belongs to and the checks on it: the database's and the page's sector win, and must
 * agree with the one asked for; a sector's watcher is made by someone in the sector (or an admin).
 */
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

/** Who may change or delete the watcher, by the roles read in `tx`: who created it, an admin, the sector's lead. */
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

/**
 * Whether `viewer` reads the watcher: its page (if any), its database's page (if any) and, for a query on a
 * linked view, the source database's page (if any).
 */
async function readsWatcher(tx: Tx, viewer: WikiViewer, row: WatcherRow): Promise<boolean> {
  try {
    await readableDatabase(tx, viewer, row.databaseId);
    const tableId = row.query.tableId;
    await readableSource(tx, viewer, row.databaseId, typeof tableId === "string" ? tableId : undefined);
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

/** A new watcher, checked once in the same transaction (a premise already broken fires at once). */
export async function createWatcher(deps: AppDeps, me: WorkspaceMember, input: WatcherInput) {
  const viewer = viewerOf(me);
  const at = deps.now();
  return writeTx(deps.db, async (tx) => {
    if (!(await memberLock.role(tx, me.workspaceId, me.userId)))
      throw forbidden("You are not a member of this workspace any more");
    const base = await readableDatabase(tx, viewer, input.databaseId);
    const page = input.pageSlug ? await pageBySlug(tx, viewer, input.pageSlug) : null;
    const sectorId = await sectorFor(tx, me, input.sectorId, base, page);
    await tableOf(tx, me.workspaceId, base.id, input.query.tableId);
    await readableSource(tx, viewer, base.id, input.query.tableId);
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

/** The watcher by id, if `me` reads it (404 otherwise, like one that doesn't exist). */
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
      await tableOf(tx, row.workspaceId, row.databaseId, patch.query.tableId);
      await readableSource(tx, viewerOf(me), row.databaseId, patch.query.tableId);
    }
    // A new condition starts armed: the next check fires if it is already broken. The same condition (or an
    // active watcher set active again) keeps the break it already reported.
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
    // A new condition is checked at once, like a new watcher: a query that doesn't fit the table is a 400 here.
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

/** The watchers `me` reads, optionally of one page or one database. */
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

    // Resolve any linked-view source table -> database mapping in one batch.
    const tableIds = new Set<string>();
    for (const r of rows) {
      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) tableIds.add(tableId);
    }
    const tableDbById = new Map<string, string>();
    if (tableIds.size > 0) {
      const tables = await tx
        .select({ id: dbTables.id, databaseId: dbTables.databaseId })
        .from(dbTables)
        .where(and(eq(dbTables.workspaceId, viewer.workspaceId), inArray(dbTables.id, [...tableIds])));
      for (const t of tables) tableDbById.set(t.id, t.databaseId);
    }

    // Fetch all referenced databases (watcher base + linked-view source base) in one batch.
    const databaseIds = new Set<string>();
    for (const r of rows) {
      databaseIds.add(r.databaseId);
      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) {
        const sourceDbId = tableDbById.get(tableId);
        if (sourceDbId && sourceDbId !== r.databaseId) databaseIds.add(sourceDbId);
      }
    }
    const basePageById = new Map<string, string | null>();
    if (databaseIds.size > 0) {
      const bases = await tx
        .select({ id: dbDatabases.id, pageId: dbDatabases.pageId })
        .from(dbDatabases)
        .where(
          and(eq(dbDatabases.workspaceId, viewer.workspaceId), inArray(dbDatabases.id, [...databaseIds])),
        );
      for (const b of bases) basePageById.set(b.id, b.pageId);
    }

    // Collect up to three page IDs per watcher (watcher.pageId, base.pageId, linked source base.pageId)
    // and validate workspace, non-deleted status, and readablePagesSql in one batch inside this snapshot.
    const pageIds = new Set<string>();
    for (const r of rows) {
      if (r.pageId) pageIds.add(r.pageId);
      const basePageId = basePageById.get(r.databaseId);
      if (basePageId) pageIds.add(basePageId);
      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) {
        const sourceDbId = tableDbById.get(tableId);
        if (sourceDbId && sourceDbId !== r.databaseId) {
          const sourcePageId = basePageById.get(sourceDbId);
          if (sourcePageId) pageIds.add(sourcePageId);
        }
      }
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

    return rows.filter((r) => {
      if (!basePageById.has(r.databaseId)) return false;
      const basePageId = basePageById.get(r.databaseId);
      if (basePageId && !readablePageIds.has(basePageId)) return false;

      const tableId = r.query.tableId;
      if (typeof tableId === "string" && tableId) {
        const sourceDbId = tableDbById.get(tableId);
        if (sourceDbId && sourceDbId !== r.databaseId) {
          if (!basePageById.has(sourceDbId)) return false;
          const sourcePageId = basePageById.get(sourceDbId);
          if (sourcePageId && !readablePageIds.has(sourcePageId)) return false;
        }
      }

      if (r.pageId && !readablePageIds.has(r.pageId)) return false;
      return true;
    });
  });
}

export interface WatcherCheck {
  row: WatcherRow;
  value: number | null;
  holds: boolean | null;
  fired: boolean;
  /** Why it didn't check: the watcher is paused, or who created it no longer reads what it watches. */
  skipped?: "inactive" | "no_access";
}

/**
 * Whether the watcher may still read what it watches, as who created it: still a member, reading the page
 * and the database's page, and the database still in the watcher's sector.
 */
async function stillReadable(tx: Tx, row: WatcherRow): Promise<boolean> {
  const creator = row.createdBy;
  const viewer: WikiViewer =
    creator.type === "person"
      ? { workspaceId: row.workspaceId, userId: creator.id }
      : { workspaceId: row.workspaceId, agentId: creator.id };
  if (creator.type === "person" && !(await memberLock.role(tx, row.workspaceId, creator.id))) return false;
  const [base] = await tx.select().from(dbDatabases).where(eq(dbDatabases.id, row.databaseId));
  if (!base || (base.sectorId && base.sectorId !== row.sectorId)) return false;
  return readsWatcher(tx, viewer, row);
}

/** The check of a watcher locked in `tx`: computes the number, records it and fires on a break. */
async function checkLocked(tx: Tx, row: WatcherRow, at: Date): Promise<WatcherCheck> {
  if (row.status !== "active") return { row, value: null, holds: null, fired: false, skipped: "inactive" };
  if (!(await stillReadable(tx, row)))
    return { row, value: null, holds: null, fired: false, skipped: "no_access" };
  const query = watcherQuery.parse(row.query);
  const assertion = watcherAssertion.parse(row.assertion);
  const table = await tableOf(tx, row.workspaceId, row.databaseId, query.tableId);
  const result = await aggregateRows(
    tx,
    table,
    { filter: query.filter ?? null, agg: query.agg, y: query.prop ?? null },
    { now: at.getTime(), me: row.createdBy as ActorRef },
  );
  const raw = result.groups[0]?.value;
  const value = typeof raw === "number" ? raw : null;
  const nowHolds = value === null ? null : holds(value, assertion);
  const before = (row.lastValue as LastValue | null)?.holds ?? null;
  // Fires on the break only: a condition that was broken at the last check stays quiet until it holds again.
  const fired = nowHolds === false && before !== false;
  const fireCount = fired ? row.fireCount + 1 : row.fireCount;
  if (fired)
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
      },
      dedupeKey: `knowledge.premise_challenged:${row.id}:${fireCount}`,
    });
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

/** Checks one watcher now (the route's "check now"), locked so two checks of it never both fire. */
export async function checkWatcher(deps: AppDeps, me: WorkspaceMember, id: string): Promise<WatcherCheck> {
  return writeTx(deps.db, async (tx) => checkLocked(tx, await visibleWatcher(tx, me, id, true), deps.now()));
}

/**
 * Checks every active watcher that reads `databaseId`'s rows: its own, and the ones that read one of its
 * tables through a view of another database. Each in its own transaction: one that fails is logged and the
 * others still run. What the server calls when a Base's rows change.
 */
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
