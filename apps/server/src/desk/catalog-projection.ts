import { createHash } from "node:crypto";
import type * as T from "@vanr/contract";
import type { ActorRef } from "@vanr/contract";
import {
  checkFilter,
  countConditions,
  effectiveFilter,
  type Filter,
  filterKind,
  filterSchema,
  MAX_FILTER_CONDITIONS,
  pruneFilter,
  type Sort,
} from "@vanr/core/bases/view";
import type { PropDef } from "@vanr/core/props";
import type { DeskRow } from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { canReadBaseForSectors } from "../bases/access";
import { cellText, namesOf } from "../bases/core";
import { unreadableDerivedPropIds } from "../bases/derived-access";
import { queryRows } from "../bases/query";
import type { AppDeps } from "../context";
import { badRequest, conflict } from "../http";
import { log } from "../logger";

const { dbDatabases, dbTables, dbViews, externalBridges: bridges, sectorGrants } = schema;

type BridgeRow = typeof bridges.$inferSelect;
type TableRow = typeof dbTables.$inferSelect;
type ViewRow = typeof dbViews.$inferSelect;

const CELL_MAX = 500;
const SEARCH_TEXT_MAX = 20_000;
const MAX_CATALOG_SCAN_CHARS = 500_000;
const CATALOG_SCAN_PAGE_LIMIT = 500;
const MAX_CATALOG_SCAN_ROWS = 2_000;

export type DeskCatalogUnavailableReason =
  | T.DeskCatalogDriftReason
  | "no_bases_granted"
  | "grant_missing"
  | "grant_revoked"
  | "no_searchable_columns"
  | "lookup_failed";

export interface DeskCatalogProjectedColumn {
  id: string;
  name: string;
  type: PropDef["type"];
  searchable: boolean;
}

export interface DeskCatalogProjectedEntry {
  databaseId: string;
  rowId: string;
  columns: readonly DeskCatalogProjectedColumn[];
  values: DeskRow;
  searchableText: Readonly<Record<string, string>>;
  viewOrder: number;
}

export interface DeskCatalogSnapshot {
  entries: DeskCatalogProjectedEntry[];
  truncatedSource: boolean;
  unavailableReason?: DeskCatalogUnavailableReason;
  partialUnavailableReason?: DeskCatalogUnavailableReason;
}

const isDerivedDeskColumn = (d: PropDef): boolean =>
  d.type === "relation" || d.type === "formula" || d.type === "rollup";

const isSearchableDeskColumn = (d: PropDef): boolean => !isDerivedDeskColumn(d) && filterKind(d) === "text";

export class DeskCatalogUnavailableError extends Error {
  readonly status = "unavailable" as const;
  constructor(
    readonly reason: T.DeskCatalogDriftReason,
    readonly databaseId: string,
    readonly viewId: string,
  ) {
    super(`Desk catalog filter unavailable (${reason}) for base ${databaseId} view ${viewId}`);
    this.name = "DeskCatalogUnavailableError";
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function hashViewFilter(filter: Filter | null): string {
  return createHash("sha256").update(canonicalJson(filter)).digest("hex");
}

function hasEmptyGroup(filter: Filter): boolean {
  if ("and" in filter) return filter.and.length === 0 || filter.and.some(hasEmptyGroup);
  if ("or" in filter) return filter.or.length === 0 || filter.or.some(hasEmptyGroup);
  return false;
}

function validateApprovedFilter(filter: unknown, defs: readonly PropDef[]): string[] {
  if (filter === null) return [];
  const parsed = filterSchema.safeParse(filter);
  if (!parsed.success) return ["invalid_schema"];
  const f = parsed.data;
  if (hasEmptyGroup(f)) return ["empty_group"];
  if (countConditions(f) > MAX_FILTER_CONDITIONS) return ["too_many_conditions"];
  const errors = checkFilter(f, defs);
  if (errors.length > 0) return errors;
  const pruned = pruneFilter(f, defs);
  if (canonicalJson(pruned) !== canonicalJson(f)) return ["pruned_clause"];
  return [];
}

function validSortsFor(sorts: readonly Sort[] | undefined, defs: readonly PropDef[]): Sort[] | undefined {
  if (!sorts?.length) return undefined;
  const byId = new Set(defs.map((d) => d.id));
  const kept = sorts.filter((s) => byId.has(s.prop));
  return kept.length ? kept : undefined;
}

function expandStatusGroups(filter: Filter | null, defs: readonly PropDef[]): Filter | null {
  if (!filter) return null;
  if ("and" in filter) return { and: filter.and.map((f) => expandStatusGroups(f, defs) as Filter) };
  if ("or" in filter) return { or: filter.or.map((f) => expandStatusGroups(f, defs) as Filter) };
  if (
    filter.op === "group" &&
    (filter.value === "todo" || filter.value === "inProgress" || filter.value === "done")
  ) {
    const def = defs.find((d) => d.id === filter.prop);
    if (def?.type === "status") {
      return { prop: filter.prop, op: "in", value: [...(def.groups?.[filter.value] ?? [])].sort() };
    }
  }
  return filter;
}

function isValidSnapshotShape(snapshot: unknown): snapshot is T.DeskViewFilterSnapshot {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return false;
  const s = snapshot as Record<string, unknown>;
  if (typeof s.filterHash !== "string" || s.filterHash.length === 0) return false;
  if (
    typeof s.capturedAt !== "string" ||
    s.capturedAt.length === 0 ||
    !Number.isFinite(Date.parse(s.capturedAt))
  ) {
    return false;
  }
  if (typeof s.schemaVersion !== "number" || !Number.isSafeInteger(s.schemaVersion) || s.schemaVersion < 0) {
    return false;
  }
  if (s.filter !== null && !filterSchema.safeParse(s.filter).success) return false;
  return hashViewFilter(s.filter as Filter | null) === s.filterHash;
}

export async function captureDeskBaseGrants(
  db: Db,
  workspaceId: string,
  grants: readonly T.DeskBaseGrantInput[],
  now: Date,
  currentBases?: readonly T.DeskBaseGrant[],
  expectedFilterHashes?: Readonly<Record<string, string>>,
): Promise<T.DeskBaseGrant[]> {
  const capturedAt = now.toISOString();
  const byDatabase = new Map<string, T.DeskBaseGrant>();
  const orderedGrants = [...grants].sort((a, b) =>
    a.databaseId < b.databaseId ? -1 : a.databaseId > b.databaseId ? 1 : 0,
  );
  for (const grant of orderedGrants) {
    const [base] = await db
      .select({ id: dbDatabases.id, kind: dbDatabases.kind })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, workspaceId), eq(dbDatabases.id, grant.databaseId)));
    if (base?.kind !== "database") {
      throw badRequest("A granted Base does not exist in this workspace", { field: "deskConfig" });
    }
    const [table] = await db
      .select({ id: dbTables.id, defs: dbTables.defs, schemaVersion: dbTables.schemaVersion })
      .from(dbTables)
      .where(and(eq(dbTables.workspaceId, workspaceId), eq(dbTables.databaseId, base.id)))
      .for("share");
    if (!table) throw badRequest("A granted Base has no data source", { field: "deskConfig" });
    const views = await db
      .select({ id: dbViews.id, config: dbViews.config })
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, workspaceId),
          eq(dbViews.databaseId, base.id),
          eq(dbViews.tableId, table.id),
          inArray(dbViews.id, grant.viewIds),
        ),
      )
      .orderBy(asc(dbViews.id))
      .for("share");
    if (views.length !== grant.viewIds.length) {
      throw badRequest("A granted view is not one of the Base's own views", { field: "deskConfig" });
    }
    const granted = grant.columns.map((c) => table.defs.find((d) => d.id === c));
    if (granted.some((d) => !d)) {
      throw badRequest("A granted column is not a property of the Base", { field: "deskConfig" });
    }
    if (granted.some((d) => d && isDerivedDeskColumn(d))) {
      throw badRequest("A relation, formula or rollup column reads other Bases and can't be granted", {
        field: "deskConfig",
      });
    }
    if (!granted.some((d) => d && isSearchableDeskColumn(d))) {
      throw badRequest("Grant at least one text column to search the Base by", { field: "deskConfig" });
    }
    const prev = currentBases?.find((g) => g.databaseId === grant.databaseId);
    const prevSnapshots =
      prev?.viewFilterSnapshots &&
      typeof prev.viewFilterSnapshots === "object" &&
      !Array.isArray(prev.viewFilterSnapshots)
        ? prev.viewFilterSnapshots
        : undefined;
    const viewFilterSnapshots: Record<string, T.DeskViewFilterSnapshot> = {};
    for (const view of views) {
      const wasGrantedView = prev?.viewIds.includes(view.id) ?? false;
      if (!grant.reapproveViewFilters && prev && prev.viewFilterSnapshots !== undefined && wasGrantedView) {
        const preserved =
          prevSnapshots && Object.hasOwn(prevSnapshots, view.id) ? prevSnapshots[view.id] : undefined;
        if (isValidSnapshotShape(preserved)) {
          const expectedHash = expectedFilterHashes?.[`${grant.databaseId}:${view.id}`];
          if (expectedHash !== undefined && preserved.filterHash !== expectedHash) {
            throw conflict(
              "desk.view_filter_changed",
              "A granted view's filter changed while waiting for approval",
            );
          }
          viewFilterSnapshots[view.id] = preserved;
          continue;
        }
        throw badRequest("Existing view filter snapshot is corrupted; reapprove view filters explicitly", {
          field: "deskConfig",
        });
      }
      const rawEff = effectiveFilter(view.config, table.defs);
      if (validateApprovedFilter(rawEff, table.defs).length > 0) {
        throw badRequest("A granted view has an invalid filter", { field: "deskConfig" });
      }
      const eff = expandStatusGroups(rawEff, table.defs);
      if (validateApprovedFilter(eff, table.defs).length > 0) {
        throw badRequest("A granted view has an invalid filter", { field: "deskConfig" });
      }
      const filterHash = hashViewFilter(eff);
      const expectedHash = expectedFilterHashes?.[`${grant.databaseId}:${view.id}`];
      if (expectedHash !== undefined && filterHash !== expectedHash) {
        throw conflict(
          "desk.view_filter_changed",
          "A granted view's filter changed while waiting for approval",
        );
      }
      viewFilterSnapshots[view.id] = {
        filter: eff as T.BaseFilter | null,
        filterHash,
        schemaVersion: table.schemaVersion,
        capturedAt,
      };
    }
    byDatabase.set(grant.databaseId, {
      databaseId: grant.databaseId,
      viewIds: [...grant.viewIds],
      columns: [...grant.columns],
      viewFilterSnapshots,
    });
  }
  return grants.map((g) => byDatabase.get(g.databaseId) as T.DeskBaseGrant);
}

function inspectSnapshotForView(
  grant: T.DeskBaseGrant,
  viewId: string,
  view: Pick<ViewRow, "id" | "config"> | undefined,
  table: Pick<TableRow, "defs"> | undefined,
):
  | { ok: true; filter: Filter | null; drift: T.DeskCatalogDriftReason | null }
  | { ok: false; reason: T.DeskCatalogDriftReason } {
  if (!table || !view) return { ok: false, reason: "view_missing" };
  if (grant.viewFilterSnapshots === undefined) {
    if (view.config.filter !== undefined && view.config.filter !== null) {
      if (validateApprovedFilter(view.config.filter, table.defs).length > 0) {
        return { ok: false, reason: "filter_invalid" };
      }
    }
    const rawLive = effectiveFilter(view.config, table.defs);
    if (validateApprovedFilter(rawLive, table.defs).length > 0) {
      return { ok: false, reason: "filter_invalid" };
    }
    const live = expandStatusGroups(rawLive, table.defs);
    if (validateApprovedFilter(live, table.defs).length > 0) {
      return { ok: false, reason: "filter_invalid" };
    }
    return { ok: true, filter: live, drift: "snapshot_missing" };
  }
  const snapshots = grant.viewFilterSnapshots;
  if (
    typeof snapshots !== "object" ||
    snapshots === null ||
    Array.isArray(snapshots) ||
    !Object.hasOwn(snapshots, viewId)
  ) {
    return { ok: false, reason: "snapshot_corrupted" };
  }
  const snapshot = snapshots[viewId];
  if (!isValidSnapshotShape(snapshot)) {
    return { ok: false, reason: "snapshot_corrupted" };
  }
  const snapFilter = snapshot.filter as Filter | null;
  if (validateApprovedFilter(snapFilter, table.defs).length > 0) {
    return { ok: false, reason: "filter_invalid" };
  }
  const live = expandStatusGroups(effectiveFilter(view.config, table.defs), table.defs);
  const drift = hashViewFilter(live) !== snapshot.filterHash ? "view_filter_changed" : null;
  return { ok: true, filter: snapFilter, drift };
}

async function baseReachable(
  db: Db,
  workspaceId: string,
  sectorId: string,
  base: { id: string; sectorId: string | null },
): Promise<boolean> {
  if (!(await canReadBaseForSectors(db, workspaceId, [sectorId], base.id))) return false;
  if (base.sectorId === sectorId) return true;
  const [grant] = await db
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, workspaceId),
        eq(sectorGrants.sectorId, sectorId),
        eq(sectorGrants.resourceKind, "database"),
        eq(sectorGrants.resourceId, base.id),
        isNull(sectorGrants.revokedAt),
      ),
    )
    .limit(1);
  return Boolean(grant);
}

export async function loadDeskCatalogSnapshot(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "id" | "deskConfig">,
  snap: { workspaceId: string; bridgeId: string; sectorId: string },
  signal: AbortSignal,
): Promise<DeskCatalogSnapshot> {
  const grants = bridge.deskConfig.bases ?? [];
  if (!grants.length) {
    return { entries: [], truncatedSource: false, unavailableReason: "no_bases_granted" };
  }
  const plans: {
    databaseId: string;
    table: TableRow;
    cols: PropDef[];
    match: PropDef[];
    views: { view: ViewRow; filter: Filter | null }[];
  }[] = [];
  let sawValidBaseWithoutSearchableCols = false;
  const unreachableDatabaseIds: string[] = [];
  for (const grant of grants) {
    signal.throwIfAborted();
    const [base] = await deps.db
      .select({ id: dbDatabases.id, kind: dbDatabases.kind, sectorId: dbDatabases.sectorId })
      .from(dbDatabases)
      .where(and(eq(dbDatabases.workspaceId, snap.workspaceId), eq(dbDatabases.id, grant.databaseId)));
    if (base?.kind !== "database") {
      unreachableDatabaseIds.push(grant.databaseId);
      continue;
    }
    if (!(await baseReachable(deps.db, snap.workspaceId, snap.sectorId, base))) {
      unreachableDatabaseIds.push(grant.databaseId);
      continue;
    }
    if (!grant.viewIds.length) continue;
    const [table] = await deps.db
      .select()
      .from(dbTables)
      .where(and(eq(dbTables.workspaceId, snap.workspaceId), eq(dbTables.databaseId, base.id)));
    if (!table) {
      const missingViewId = grant.viewIds[0] ?? "";
      log.warn("desk.catalog_filter_unavailable", {
        workspaceId: snap.workspaceId,
        bridgeId: snap.bridgeId,
        databaseId: grant.databaseId,
        viewId: missingViewId,
        reason: "view_missing",
      });
      throw new DeskCatalogUnavailableError("view_missing", grant.databaseId, missingViewId);
    }
    const views = await deps.db
      .select()
      .from(dbViews)
      .where(
        and(
          eq(dbViews.workspaceId, snap.workspaceId),
          eq(dbViews.databaseId, base.id),
          eq(dbViews.tableId, table.id),
          inArray(dbViews.id, grant.viewIds),
        ),
      )
      .orderBy(asc(dbViews.id));
    const viewById = new Map(views.map((v) => [v.id, v]));
    const orderedViewIds = [...grant.viewIds].sort();
    const plannedViews: { view: ViewRow; filter: Filter | null }[] = [];
    for (const viewId of orderedViewIds) {
      const view = viewById.get(viewId);
      const checked = inspectSnapshotForView(grant, viewId, view, table);
      if (!checked.ok) {
        log.warn("desk.catalog_filter_unavailable", {
          workspaceId: snap.workspaceId,
          bridgeId: snap.bridgeId,
          databaseId: grant.databaseId,
          viewId,
          reason: checked.reason,
        });
        throw new DeskCatalogUnavailableError(checked.reason, grant.databaseId, viewId);
      }
      if (checked.drift) {
        log.warn("desk.catalog_view_filter_drifted", {
          workspaceId: snap.workspaceId,
          bridgeId: snap.bridgeId,
          databaseId: grant.databaseId,
          viewId,
          reason: checked.drift,
        });
      }
      plannedViews.push({ view: view as ViewRow, filter: checked.filter });
    }
    const cols = grant.columns.flatMap((id) =>
      table.defs.filter((d) => d.id === id && !isDerivedDeskColumn(d)),
    );
    const match = cols.filter(isSearchableDeskColumn);
    if (!match.length) {
      sawValidBaseWithoutSearchableCols = true;
      continue;
    }
    plans.push({ databaseId: base.id, table, cols, match, views: plannedViews });
  }
  const resolveUnreachableReason = async (): Promise<DeskCatalogUnavailableReason> => {
    if (unreachableDatabaseIds.length > 0) {
      const [revoked] = await deps.db
        .select({ id: sectorGrants.id })
        .from(sectorGrants)
        .where(
          and(
            eq(sectorGrants.workspaceId, snap.workspaceId),
            eq(sectorGrants.sectorId, snap.sectorId),
            eq(sectorGrants.resourceKind, "database"),
            inArray(sectorGrants.resourceId, unreachableDatabaseIds),
            isNotNull(sectorGrants.revokedAt),
          ),
        )
        .limit(1);
      return revoked ? "grant_revoked" : "grant_missing";
    }
    return "no_searchable_columns";
  };
  if (!plans.length) {
    return {
      entries: [],
      truncatedSource: false,
      unavailableReason: await resolveUnreachableReason(),
    };
  }
  const partialUnavailableReason =
    unreachableDatabaseIds.length > 0 || sawValidBaseWithoutSearchableCols
      ? await resolveUnreachableReason()
      : undefined;
  const now = deps.now().getTime();
  const me: ActorRef = { type: "person", id: "" };
  const names = await namesOf(deps.db, snap.workspaceId);
  const entries: DeskCatalogProjectedEntry[] = [];
  const seen = new Set<string>();
  let totalSearchChars = 0;
  let truncatedSource = false;
  let viewOrder = 0;
  for (const plan of plans) {
    const hiddenProps = await unreadableDerivedPropIds(deps.db, plan.table, {
      workspaceId: snap.workspaceId,
      sectorIds: [snap.sectorId],
    });
    const matchIds = new Set(plan.match.map((d) => d.id));
    const projectedColumns: DeskCatalogProjectedColumn[] = plan.cols.map((def) => ({
      id: def.id,
      name: def.name,
      type: def.type,
      searchable: matchIds.has(def.id),
    }));
    for (const { view, filter } of plan.views) {
      let cursor: string | null = null;
      const sorts = validSortsFor(view.config.sorts, plan.table.defs);
      do {
        signal.throwIfAborted();
        const page = await queryRows(
          deps.db,
          plan.table,
          { filter, sorts, limit: CATALOG_SCAN_PAGE_LIMIT, cursor },
          { now, me, hiddenProps },
        );
        for (let i = 0; i < page.rows.length; i++) {
          const r = page.rows[i];
          if (!r) continue;
          const key = `${plan.databaseId}:${r.id}`;
          if (seen.has(key)) continue;
          if (entries.length >= MAX_CATALOG_SCAN_ROWS) {
            truncatedSource = true;
            break;
          }
          seen.add(key);
          const values: Record<string, string | number | boolean | null> = {};
          const searchableText: Record<string, string> = {};
          let entrySearchChars = 0;
          for (const def of plan.cols) {
            if (def.type === "number") {
              const raw = r.props[def.id];
              values[def.name] = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
            } else if (def.type === "checkbox") {
              const raw = r.props[def.id];
              values[def.name] = typeof raw === "boolean" ? raw : null;
            } else {
              const fullText = cellText(def, r, names);
              const text = fullText.slice(0, CELL_MAX);
              values[def.name] = text || null;
              if (matchIds.has(def.id) && fullText) {
                const clipped = fullText.slice(0, SEARCH_TEXT_MAX);
                searchableText[def.name] = clipped;
                entrySearchChars += clipped.length;
              }
            }
          }
          if (entries.length > 0 && totalSearchChars + entrySearchChars > MAX_CATALOG_SCAN_CHARS) {
            truncatedSource = true;
            break;
          }
          totalSearchChars += entrySearchChars;
          entries.push({
            databaseId: plan.databaseId,
            rowId: r.id,
            columns: projectedColumns,
            values,
            searchableText,
            viewOrder: viewOrder++,
          });
        }
        if (truncatedSource) break;
        cursor = page.nextCursor;
      } while (cursor !== null);
      if (truncatedSource) break;
    }
    if (truncatedSource) break;
  }
  return {
    entries,
    truncatedSource,
    ...(partialUnavailableReason ? { partialUnavailableReason } : {}),
  };
}

async function loadGrantContext(
  db: Db,
  workspaceId: string,
  grants: readonly T.DeskBaseGrant[],
): Promise<{
  tableByDatabaseId: Map<string, Pick<TableRow, "id" | "databaseId" | "defs">>;
  viewByKey: Map<string, Pick<ViewRow, "id" | "databaseId" | "tableId" | "config">>;
}> {
  const databaseIds = [...new Set(grants.map((g) => g.databaseId))];
  const viewIds = [...new Set(grants.flatMap((g) => g.viewIds))];
  if (databaseIds.length === 0) {
    return { tableByDatabaseId: new Map(), viewByKey: new Map() };
  }
  const [tables, views] = await Promise.all([
    db
      .select({ id: dbTables.id, databaseId: dbTables.databaseId, defs: dbTables.defs })
      .from(dbTables)
      .where(and(eq(dbTables.workspaceId, workspaceId), inArray(dbTables.databaseId, databaseIds))),
    viewIds.length > 0
      ? db
          .select({
            id: dbViews.id,
            databaseId: dbViews.databaseId,
            tableId: dbViews.tableId,
            config: dbViews.config,
          })
          .from(dbViews)
          .where(
            and(
              eq(dbViews.workspaceId, workspaceId),
              inArray(dbViews.databaseId, databaseIds),
              inArray(dbViews.id, viewIds),
            ),
          )
      : Promise.resolve([]),
  ]);
  const tableByDatabaseId = new Map(tables.map((t) => [t.databaseId, t]));
  const viewByKey = new Map(views.map((v) => [`${v.databaseId}:${v.tableId}:${v.id}`, v]));
  return { tableByDatabaseId, viewByKey };
}

function evaluateGrantDrift(
  grant: T.DeskBaseGrant,
  ctx: Awaited<ReturnType<typeof loadGrantContext>>,
): { driftedViewIds: string[]; reasons: T.DeskCatalogDriftReason[] } {
  const table = ctx.tableByDatabaseId.get(grant.databaseId);
  const driftedViewIds: string[] = [];
  const reasons = new Set<T.DeskCatalogDriftReason>();
  for (const viewId of grant.viewIds) {
    const view = table ? ctx.viewByKey.get(`${grant.databaseId}:${table.id}:${viewId}`) : undefined;
    const checked = inspectSnapshotForView(grant, viewId, view, table);
    if (!checked.ok) {
      driftedViewIds.push(viewId);
      reasons.add(checked.reason);
    } else if (checked.drift) {
      driftedViewIds.push(viewId);
      reasons.add(checked.drift);
    }
  }
  return { driftedViewIds, reasons: [...reasons] };
}

function sanitizeSnapshotsForRead(
  raw: T.DeskBaseGrant["viewFilterSnapshots"],
): Record<string, T.DeskViewFilterSnapshot> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const clean: Record<string, T.DeskViewFilterSnapshot> = {};
  for (const [viewId, entry] of Object.entries(raw)) {
    if (isValidSnapshotShape(entry)) clean[viewId] = entry;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export async function attachDeskBridgeFilterDrift(
  db: Db,
  workspaceId: string,
  list: readonly T.DeskBridge[],
): Promise<T.DeskBridge[]> {
  const allGrants = list.flatMap((b) => b.deskConfig?.bases ?? []);
  if (allGrants.length === 0) {
    return list.map((b) => ({ ...b, viewFilterDrifted: false }));
  }
  const ctx = await loadGrantContext(db, workspaceId, allGrants);
  return list.map((b) => {
    const bases = b.deskConfig?.bases;
    if (!bases?.length) return { ...b, viewFilterDrifted: false };
    let bridgeDrifted = false;
    const hydratedBases = bases.map((grant) => {
      const { driftedViewIds } = evaluateGrantDrift(grant, ctx);
      const drifted = driftedViewIds.length > 0;
      if (drifted) bridgeDrifted = true;
      const safeSnapshots = sanitizeSnapshotsForRead(grant.viewFilterSnapshots);
      const { viewFilterSnapshots: _raw, ...restGrant } = grant;
      return {
        ...restGrant,
        ...(safeSnapshots ? { viewFilterSnapshots: safeSnapshots } : {}),
        viewFilterDrifted: drifted,
        ...(drifted ? { driftedViewIds } : {}),
      };
    });
    return {
      ...b,
      viewFilterDrifted: bridgeDrifted,
      deskConfig: { ...b.deskConfig, bases: hydratedBases },
    };
  });
}

export async function sectorDeskFilterDrift(
  db: Db,
  workspaceId: string,
  sectorId: string,
): Promise<T.DeskBridgeFilterDrift[]> {
  const sectorBridges = await db
    .select({ id: bridges.id, deskConfig: bridges.deskConfig })
    .from(bridges)
    .where(and(eq(bridges.workspaceId, workspaceId), eq(bridges.sectorId, sectorId)))
    .orderBy(asc(bridges.id));
  const allGrants = sectorBridges.flatMap((b) => b.deskConfig.bases ?? []);
  if (allGrants.length === 0) return [];
  const ctx = await loadGrantContext(db, workspaceId, allGrants);
  const out: T.DeskBridgeFilterDrift[] = [];
  for (const bridge of sectorBridges) {
    for (const grant of bridge.deskConfig.bases ?? []) {
      const { driftedViewIds, reasons } = evaluateGrantDrift(grant, ctx);
      if (driftedViewIds.length > 0) {
        out.push({
          bridgeId: bridge.id,
          databaseId: grant.databaseId,
          viewIds: driftedViewIds,
          reasons,
        });
      }
    }
  }
  return out;
}
