// Lock order: databases (asc id) -> sources -> rows/views/chunks; stale rows use SKIP LOCKED.
import type { ActorRef, BaseViewType } from "@vanr/contract";
import { keyBetween, keysBetween } from "@vanr/engine/bases/position";
import { linkedValues, rollupReadable } from "@vanr/engine/bases/rollup";
import { summaryFns } from "@vanr/engine/bases/summary";
import {
  checkFilter,
  effectiveFilter,
  filterKind,
  OPS_BY_KIND,
  pruneFilter,
  type QuickFilter,
  type ViewConfig,
  viewConfigSchema,
} from "@vanr/engine/bases/view";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { evaluateRow, planFormulas, resultTypeOf, rewritePropRefs } from "@vanr/engine/formula";
import { newId, randomId } from "@vanr/engine/ids";
import {
  applyProps,
  COMPUTED_TYPES,
  checkDefs,
  type PropDef,
  type PropError,
  type Props,
  parsePropText,
  rawText,
} from "@vanr/engine/props";
import { and, asc, count, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { pgCode } from "../db-errors";
import { conflict, HttpError, notFound } from "../http";
import { log } from "../logger";
import { reindexRows, unindexMany } from "../search-index";
import { readablePagesSql, viewerOfActor } from "../wiki-access";
import {
  type DatabaseRow,
  MAX_BODY,
  MAX_ROWS,
  MAX_VIEWS,
  type Names,
  namesOf,
  normalizeRowProps,
  publishBase,
  publishRows,
  type RowRow,
  rowCounts,
  type TableRow,
  type Tx,
  toRow,
  toTable,
  type ViewRow,
} from "./core";
import {
  checkRelationIds,
  dependentsOf,
  type Linked,
  loadLinked,
  noteChanged,
  propagate,
  withRollupTypes,
} from "./links";
import { groupable, validateFilter, validateSorts } from "./query";

const {
  dbDatabases,
  dbTables,
  dbRows,
  dbViews,
  domainEvents,
  knowledgePages,
  files,
  members,
  agents,
  sectors,
} = schema;

const INLINE_RECALC = 2_000;
const BATCH = 500;

export const newPropId = () => `prop_${randomId(10)}`;
export const newOptionId = () => `opt_${randomId(8)}`;

const bad = (code: string, message: string, params?: Record<string, unknown>) =>
  new HttpError(400, code, message, params);

// Lock order: databases (asc id) -> sources -> rows, views, search chunks.

async function lockDatabases(tx: Tx, ids: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const id of [...new Set(ids)].sort()) {
    const [row] = await tx
      .select({ id: dbDatabases.id })
      .from(dbDatabases)
      .where(eq(dbDatabases.id, id))
      .for("update");
    if (row) found.add(row.id);
  }
  return found;
}

export type LockPoint = "view:counted" | "view:moving" | "view:deleting" | "base:deleted";

/** Test seam (`bases-postgres.test.ts`): swaps DB lock ordering and pauses at `LockPoint`s. */
export const baseLocks = {
  databases: lockDatabases,
  pause: async (_point: LockPoint, _tx: Tx): Promise<void> => {},
};

const busy = () =>
  conflict("base.busy", "Someone else is changing this database right now; try again", { retryable: true });

async function writeTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(fn);
  } catch (err) {
    const code = pgCode(err);
    if (code === "40P01" || code === "40001") throw busy();
    throw err;
  }
}

class Regrown extends Error {}

/** Locks `reach` databases in order; retries up to 3x if `recheck` grows the set, else `base.busy`. */
async function lockedTx<T>(
  deps: AppDeps,
  reach: (q: Db | Tx) => Promise<string[]>,
  fn: (tx: Tx, held: { found: Set<string>; recheck: () => Promise<void> }) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const want = await reach(deps.db);
    try {
      return await writeTx(deps.db, async (tx) => {
        const found = await baseLocks.databases(tx, want);
        const recheck = async () => {
          if ((await reach(tx)).some((id) => !want.includes(id))) throw new Regrown();
        };
        return fn(tx, { found, recheck });
      });
    } catch (err) {
      if (!(err instanceof Regrown)) throw err;
      if (attempt >= 3) throw busy();
    }
  }
}

async function reachOfSources(q: Db | Tx, owner: string, tableIds: readonly string[]): Promise<string[]> {
  if (!tableIds.length) return [owner];
  const viewers = await q
    .select({ id: dbViews.databaseId })
    .from(dbViews)
    .where(inArray(dbViews.tableId, [...tableIds]));
  return [owner, ...viewers.map((v) => v.id)];
}

async function reachOfDatabase(q: Db | Tx, id: string): Promise<string[]> {
  const shown = await q
    .select({ owner: dbTables.databaseId })
    .from(dbViews)
    .innerJoin(dbTables, eq(dbTables.id, dbViews.tableId))
    .where(eq(dbViews.databaseId, id));
  const own = await q.select({ id: dbTables.id }).from(dbTables).where(eq(dbTables.databaseId, id));
  return [
    ...(await reachOfSources(
      q,
      id,
      own.map((t) => t.id),
    )),
    ...shown.map((s) => s.owner),
  ];
}

export interface CreateDatabaseInput {
  workspaceId: string;
  title: string;
  icon?: string | null;
  pageSlug?: string | null;
  linkedTableId?: string | null;
  sectorId?: string | null;
  actor: ActorRef;
  defs?: PropDef[];
  titlePropId?: string;
  titleName?: string;
  sourceFileId?: string;
  rows?: Props[];
}

export async function createDatabase(deps: AppDeps, input: CreateDatabaseInput) {
  const { db } = deps;
  let pageId: string | null = null;
  if (input.pageSlug) {
    const [page] = await db
      .select({ id: knowledgePages.id })
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.slug, input.pageSlug),
          eq(knowledgePages.workspaceId, input.workspaceId),
          isNull(knowledgePages.deletedAt),
          readablePagesSql(viewerOfActor(input.workspaceId, input.actor)),
        ),
      );
    if (!page) throw notFound("Page not found");
    pageId = page.id;
  }
  let linked: TableRow | null = null;
  if (input.linkedTableId) {
    const [found] = await db
      .select()
      .from(dbTables)
      .where(and(eq(dbTables.id, input.linkedTableId), eq(dbTables.workspaceId, input.workspaceId)));
    if (!found) throw notFound("Table not found");
    linked = found;
  }
  const id = newId("dbs");
  const tableId = newId("dbt");
  const titlePropId = input.titlePropId ?? newPropId();
  const defs = input.defs ?? [
    { id: titlePropId, name: input.titleName?.trim() || "Name", type: "text" as const },
  ];
  const at = deps.now();
  const w = input.rows?.length
    ? { actor: input.actor, names: await namesOf(db, input.workspaceId), at }
    : null;
  const sectorId = input.sectorId ?? null;
  const { row, table, inserted } = await writeTx(db, async (tx) => {
    // Lock owning sector before databases (matches sector delete lock order).
    if (sectorId !== null) {
      const [sector] = await tx
        .select({ id: sectors.id })
        .from(sectors)
        .where(
          and(
            eq(sectors.workspaceId, input.workspaceId),
            eq(sectors.id, sectorId),
            isNull(sectors.archivedAt),
          ),
        )
        .for("share");
      if (!sector) throw bad("base.sector", "Pick an active sector of this workspace");
    }
    // Linked base: lock source's database then re-read source so concurrent deletes return 404.
    if (linked) {
      await baseLocks.databases(tx, [linked.databaseId]);
      const [source] = await tx
        .select({ id: dbTables.id })
        .from(dbTables)
        .where(eq(dbTables.id, linked.id))
        .for("share");
      if (!source) throw notFound("Table not found");
    }
    const [created] = await tx
      .insert(dbDatabases)
      .values({
        id,
        workspaceId: input.workspaceId,
        title: input.title,
        icon: input.icon ?? null,
        kind: linked ? "linked" : "database",
        pageId,
        sectorId,
        sourceFileId: input.sourceFileId ?? null,
        createdBy: input.actor,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    let table: TableRow | null = null;
    if (!linked) {
      const [own] = await tx
        .insert(dbTables)
        .values({
          id: tableId,
          workspaceId: input.workspaceId,
          databaseId: id,
          name: input.title,
          defs: withResultTypes(defs),
          titlePropId,
          calcDay: today(deps),
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      table = own ?? null;
    }
    await tx.insert(dbViews).values({
      id: newId("dbv"),
      workspaceId: input.workspaceId,
      databaseId: id,
      tableId: linked?.id ?? tableId,
      name: "",
      type: "table",
      position: keyBetween(null, null),
      config: {},
      createdAt: at,
      updatedAt: at,
    });
    const inserted =
      table && w && input.rows
        ? await insertRowsTx(
            tx,
            table,
            input.rows.map((props) => ({ props })),
            w,
          )
        : [];
    if (!created) throw notFound("Database not found");
    return { row: created, table, inserted };
  });
  deps.hub.toWorkspace(input.workspaceId, { type: "base.created", baseId: row.id });
  if (table && w && inserted.length) {
    publishRows(deps, input.workspaceId, table, { rowIds: [], by: input.actor });
    await indexRows(deps, inserted);
  }
  return row;
}

export async function touchDatabase(db: Db, id: string, at: Date) {
  await db.update(dbDatabases).set({ updatedAt: at }).where(eq(dbDatabases.id, id));
}

async function checkRefs(
  db: Tx,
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

async function validWrite(
  db: Tx,
  table: TableRow,
  current: Props,
  write: Record<string, unknown>,
): Promise<Props> {
  const applied = applyProps(table.defs, current, write);
  if (!applied.ok) throw bad("base.invalid_props", "Invalid property values", { errors: applied.errors });
  const refErrors = [
    ...(await checkRefs(db, table.workspaceId, table.defs, write as Props)),
    ...(await checkRelationIds(db, table, current, write as Props)),
  ];
  if (refErrors.length) throw bad("base.invalid_props", "Invalid property values", { errors: refErrors });
  return applied.props;
}

async function positionOf(tx: Tx | Db, tableId: string, rowId: string): Promise<string> {
  const [r] = await tx
    .select({ position: dbRows.position })
    .from(dbRows)
    .where(and(eq(dbRows.id, rowId), eq(dbRows.tableId, tableId)));
  if (!r) throw bad("base.bad_position", "Neighbor row not found");
  return r.position;
}

const C = (col: typeof dbRows.position) => sql`${col} collate "C"`;

async function positionFor(
  tx: Tx | Db,
  tableId: string,
  where: { afterId?: string | null; beforeId?: string | null; selfId?: string },
): Promise<string> {
  const others = where.selfId ? sql`${dbRows.id} <> ${where.selfId}` : sql`true`;
  if (where.afterId) {
    const a = await positionOf(tx, tableId, where.afterId);
    const [next] = await tx
      .select({ p: dbRows.position })
      .from(dbRows)
      .where(and(eq(dbRows.tableId, tableId), sql`${C(dbRows.position)} > ${a} collate "C"`, others))
      .orderBy(C(dbRows.position))
      .limit(1);
    return keyBetween(a, next?.p ?? null);
  }
  if (where.beforeId) {
    const b = await positionOf(tx, tableId, where.beforeId);
    const [prev] = await tx
      .select({ p: dbRows.position })
      .from(dbRows)
      .where(and(eq(dbRows.tableId, tableId), sql`${C(dbRows.position)} < ${b} collate "C"`, others))
      .orderBy(sql`${C(dbRows.position)} desc`)
      .limit(1);
    return keyBetween(prev?.p ?? null, b);
  }
  const [last] = await tx
    .select({ p: dbRows.position })
    .from(dbRows)
    .where(and(eq(dbRows.tableId, tableId), others))
    .orderBy(sql`${C(dbRows.position)} desc`)
    .limit(1);
  return keyBetween(last?.p ?? null, null);
}

function today(deps: AppDeps): string {
  return deps.now().toISOString().slice(0, 10);
}

function withResultTypes(defs: PropDef[]): PropDef[] {
  const plan = planFormulas(defs);
  return defs.map((d) =>
    d.type === "formula" && d.formula
      ? {
          ...d,
          formula: {
            expression: d.formula.expression,
            resultType: resultTypeOf(plan.types.get(d.id) ?? { k: "any" }),
          },
        }
      : d,
  );
}

type CalcRow = {
  id: string;
  props: Props;
  calcVersion?: number;
  createdAt: Date;
  createdBy: ActorRef;
  editedAt: Date;
  editedBy: ActorRef;
};

const IN_MEMORY_ABORT_BATCH = 50;

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error("the run was stopped");
  err.name = "AbortError";
  throw err;
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function computeRow(
  table: TableRow,
  row: CalcRow,
  ctx: { now: number; names: Names; linked: Linked; plan?: ReturnType<typeof planFormulas> },
): Record<string, unknown> {
  const plan = ctx.plan ?? planFormulas(table.defs);
  const links = linkedValues(table.defs, row.props, ctx.linked, ctx.names);
  if (!plan.order.length && !plan.errors.size) return links.computed;
  const formulas = evaluateRow(
    plan,
    table.defs,
    {
      id: row.id,
      props: row.props,
      createdAt: row.createdAt.toISOString(),
      createdBy: row.createdBy,
      editedAt: row.editedAt.toISOString(),
      editedBy: row.editedBy,
      extra: links.extra,
    },
    { now: ctx.now, names: ctx.names },
    links.output,
  ).computed;
  return { ...links.computed, ...formulas };
}

export async function computeRowsInMemory<R extends CalcRow & { computed: Record<string, unknown> }>(
  db: Db,
  table: TableRow,
  rows: readonly R[],
  ctx: { now: number; names: Names; signal?: AbortSignal; linked?: Linked },
): Promise<R[]> {
  if (!rows.length) return [];
  throwIfAborted(ctx.signal);
  const linked = ctx.linked ?? (await loadLinked(db, table, rows, ctx.signal));
  throwIfAborted(ctx.signal);
  const plan = planFormulas(table.defs);
  const out: R[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i > 0 && i % IN_MEMORY_ABORT_BATCH === 0) {
      await yieldMacrotask();
      throwIfAborted(ctx.signal);
    } else if (i === 0) {
      throwIfAborted(ctx.signal);
    }
    const row = rows[i] as R;
    const props =
      row.calcVersion !== undefined && row.calcVersion < table.calcVersion
        ? normalizeRowProps(table.defs, row.props)
        : row.props;
    const normalizedRow = props === row.props ? row : { ...row, props };
    out.push({
      ...normalizedRow,
      computed: computeRow(table, normalizedRow, { now: ctx.now, names: ctx.names, linked, plan }),
    });
  }
  return out;
}

/** Only stored values or readable formulas propagate; rollups/relation formulas terminate the hop. */
function readableMoved(
  table: TableRow,
  before: { props: Props; computed: Record<string, unknown> },
  after: { props: Props; computed: Record<string, unknown> },
): boolean {
  if (JSON.stringify(before.props) !== JSON.stringify(after.props)) return true;
  const plan = planFormulas(table.defs);
  return plan.order.some(
    (f) =>
      rollupReadable(table.defs, f.propId, plan) &&
      JSON.stringify(before.computed[f.propId]) !== JSON.stringify(after.computed[f.propId]),
  );
}

export interface RowWrite {
  props?: Record<string, unknown>;
  body?: string;
  afterId?: string | null;
  beforeId?: string | null;
}

export interface WriteCtx {
  actor: ActorRef;
  names: Names;
  at: Date;
  processRunId?: string;
}

/** Locks the source (`db_tables`) after any required database lock and before data-row writes so row-cap and schema checks stay atomic until commit. */
async function lockTable(tx: Tx, tableId: string): Promise<TableRow> {
  const [t] = await tx.select().from(dbTables).where(eq(dbTables.id, tableId)).for("update");
  if (!t) throw notFound("Table not found");
  return t;
}

async function rowTotal(tx: Tx, tableId: string): Promise<number> {
  const [r] = await tx.select({ n: count() }).from(dbRows).where(eq(dbRows.tableId, tableId));
  return Number(r?.n ?? 0);
}

// Events commit with write and carry ids/version/changed keys only (never row values).

type RowEventType = "base.row_created" | "base.row_updated" | "base.row_deleted";

async function sectorOf(tx: Tx, table: TableRow): Promise<string | null> {
  const [d] = await tx
    .select({ sectorId: dbDatabases.sectorId })
    .from(dbDatabases)
    .where(eq(dbDatabases.id, table.databaseId));
  return d?.sectorId ?? null;
}

async function rowEvents(
  tx: Tx,
  table: TableRow,
  type: RowEventType,
  rows: readonly { row: Pick<RowRow, "id" | "version">; props?: string[] }[],
  actor: ActorRef,
  processRunId?: string,
) {
  if (!rows.length) return;
  const sectorId = await sectorOf(tx, table);
  const values = rows.map(({ row, props }) => ({
    id: newId("evt"),
    workspaceId: table.workspaceId,
    sectorId,
    type,
    subjectKind: "base_row",
    subjectId: row.id,
    payload: {
      databaseId: table.databaseId,
      tableId: table.id,
      version: row.version,
      ...(props ? { props } : {}),
      ...(processRunId ? { processRunId } : {}),
    },
    actor,
    untrusted: false,
    source: null,
    dedupeKey: type === "base.row_deleted" ? `${type}:${row.id}` : `${type}:${row.id}@${row.version}`,
  }));
  for (let i = 0; i < values.length; i += BATCH) {
    await tx
      .insert(domainEvents)
      .values(values.slice(i, i + BATCH))
      .onConflictDoNothing();
  }
}

function checkBody(body: string | undefined | null) {
  if (body && body.length > MAX_BODY) throw bad("base.body_too_long", "Body too long");
}

async function addRowTx(tx: Tx, table: TableRow, input: RowWrite, w: WriteCtx): Promise<RowRow> {
  if ((await rowTotal(tx, table.id)) >= MAX_ROWS)
    throw conflict("base.too_many_rows", "This database is full", { max: MAX_ROWS });
  checkBody(input.body);
  const props = await validWrite(tx, table, {}, input.props ?? {});
  const id = newId("dbr");
  const position = await positionFor(tx, table.id, input);
  const computed = computeRow(
    table,
    { id, props, createdAt: w.at, createdBy: w.actor, editedAt: w.at, editedBy: w.actor },
    { now: w.at.getTime(), names: w.names, linked: await loadLinked(tx, table, [{ props }]) },
  );
  const [created] = await tx
    .insert(dbRows)
    .values({
      id,
      workspaceId: table.workspaceId,
      tableId: table.id,
      position,
      props,
      computed,
      body: input.body ?? null,
      calcVersion: table.calcVersion,
      createdBy: w.actor,
      editedBy: w.actor,
      createdAt: w.at,
      editedAt: w.at,
    })
    .returning();
  await noteChanged(tx, table, [id]);
  await rowEvents(tx, table, "base.row_created", [{ row: created as RowRow }], w.actor, w.processRunId);
  return created as RowRow;
}

export async function createRow(
  deps: AppDeps,
  table: TableRow,
  input: RowWrite & { actor: ActorRef },
  names?: Names,
): Promise<RowRow> {
  const { db } = deps;
  checkBody(input.body);
  const w = { actor: input.actor, names: names ?? (await namesOf(db, table.workspaceId)), at: deps.now() };
  const row = await writeTx(db, async (tx) => addRowTx(tx, await lockTable(tx, table.id), input, w));
  publishRows(deps, table.workspaceId, table, { rowIds: [row.id], by: input.actor });
  await indexRows(deps, [row]);
  await settleLinks(deps, true);
  return row;
}

export async function createRowTx(
  deps: AppDeps,
  tx: Tx,
  tableId: string,
  input: RowWrite & { actor: ActorRef; processRunId?: string },
): Promise<{ row: RowRow; table: TableRow; afterCommit: () => Promise<void> }> {
  checkBody(input.body);
  const table = await lockTable(tx, tableId);
  const w: WriteCtx = {
    actor: input.actor,
    names: await namesOf(tx, table.workspaceId),
    at: deps.now(),
    ...(input.processRunId ? { processRunId: input.processRunId } : {}),
  };
  const row = await addRowTx(tx, table, input, w);
  const afterCommit = async () => {
    publishRows(deps, table.workspaceId, table, { rowIds: [row.id], by: input.actor });
    await indexRows(deps, [row]);
    await settleLinks(deps, true);
    await touchDatabase(deps.db, table.databaseId, w.at);
  };
  return { row, table, afterCommit };
}

export async function updateRowTx(
  tx: Tx,
  table: TableRow,
  rowId: string,
  input: RowWrite & { parentVersion?: number; processRunId?: string },
  w: WriteCtx,
): Promise<{ row: RowRow; before: RowRow }> {
  checkBody(input.body);
  // Lock source FOR SHARE before row (lock order) so concurrent schema saves wait.
  const [fresh] = await tx.select().from(dbTables).where(eq(dbTables.id, table.id)).for("share");
  if (!fresh) throw notFound("Table not found");
  const [current] = await tx
    .select()
    .from(dbRows)
    .where(and(eq(dbRows.id, rowId), eq(dbRows.tableId, table.id)))
    .for("update");
  if (!current) throw notFound("Row not found");
  if (input.parentVersion !== undefined && input.parentVersion !== current.version) {
    throw conflict("base.row_conflict", "Someone saved this row after you read it", {
      row: toRow(current, table.databaseId),
    });
  }
  // Row advances to calc_version: normalize untouched stale values now or recalc skips them.
  const was =
    current.calcVersion < fresh.calcVersion ? normalizeRowProps(fresh.defs, current.props) : current.props;
  const props = input.props ? await validWrite(tx, fresh, was, input.props) : was;
  const moved = input.afterId || input.beforeId;
  const position = moved
    ? await positionFor(tx, fresh.id, { ...input, selfId: current.id })
    : current.position;
  const computed = computeRow(
    fresh,
    {
      id: current.id,
      props,
      createdAt: current.createdAt,
      createdBy: current.createdBy,
      editedAt: w.at,
      editedBy: w.actor,
    },
    { now: w.at.getTime(), names: w.names, linked: await loadLinked(tx, fresh, [{ props }]) },
  );
  const [saved] = await tx
    .update(dbRows)
    .set({
      props,
      computed,
      position,
      ...(input.body !== undefined ? { body: input.body || null } : {}),
      version: current.version + 1,
      calcVersion: fresh.calcVersion,
      editedBy: w.actor,
      editedAt: w.at,
    })
    .where(eq(dbRows.id, current.id))
    .returning();
  await noteChanged(tx, fresh, [current.id]);
  const changed = Object.keys(props).filter(
    (k) => JSON.stringify(props[k]) !== JSON.stringify(current.props[k]),
  );
  for (const k of Object.keys(current.props)) if (!(k in props)) changed.push(k);
  await rowEvents(
    tx,
    fresh,
    "base.row_updated",
    [{ row: saved as RowRow, props: [...new Set(changed)].sort() }],
    w.actor,
    input.processRunId ?? w.processRunId,
  );
  return { row: saved as RowRow, before: current };
}

export async function updateRow(
  deps: AppDeps,
  table: TableRow,
  rowId: string,
  input: RowWrite & { actor: ActorRef; parentVersion?: number },
  names?: Names,
): Promise<{ row: RowRow; before: RowRow }> {
  const { db } = deps;
  checkBody(input.body);
  const w = { actor: input.actor, names: names ?? (await namesOf(db, table.workspaceId)), at: deps.now() };
  const result = await writeTx(db, async (tx) => updateRowTx(tx, table, rowId, input, w));
  publishRows(deps, table.workspaceId, table, { rowIds: [rowId], by: input.actor });
  await indexRows(deps, [result.row]);
  await settleLinks(deps, true);
  const [row] = await db.select().from(dbRows).where(eq(dbRows.id, rowId));
  return { ...result, row: row ?? result.row };
}

export async function deleteRowsTx(
  tx: Tx,
  table: TableRow,
  rowIds: string[],
  actor: ActorRef,
  processRunId?: string,
): Promise<RowRow[]> {
  if (!rowIds.length) return [];
  const gone = await tx
    .delete(dbRows)
    .where(and(eq(dbRows.tableId, table.id), inArray(dbRows.id, rowIds)))
    .returning();
  await unindexMany(
    tx,
    "db_row",
    gone.map((r) => r.id),
  );
  await noteChanged(
    tx,
    table,
    gone.map((r) => r.id),
  );
  await rowEvents(
    tx,
    table,
    "base.row_deleted",
    gone.map((row) => ({ row })),
    actor,
    processRunId,
  );
  return gone;
}

export async function deleteRows(deps: AppDeps, table: TableRow, rowIds: string[], actor: ActorRef) {
  if (!rowIds.length) return [];
  const gone = await writeTx(deps.db, async (tx) => deleteRowsTx(tx, table, rowIds, actor));
  publishRows(deps, table.workspaceId, table, { deleted: gone.map((r) => r.id), by: actor });
  await settleLinks(deps, true);
  return gone;
}

async function indexRows(deps: AppDeps, rows: readonly Pick<RowRow, "id">[]) {
  await reindexRows(
    deps,
    rows.map((r) => r.id),
  );
}

async function insertRowsTx(
  tx: Tx,
  table: TableRow,
  rows: { props: Props; body?: string | null }[],
  w: WriteCtx,
): Promise<RowRow[]> {
  if (!rows.length) return [];
  if ((await rowTotal(tx, table.id)) + rows.length > MAX_ROWS) {
    throw conflict("base.too_many_rows", "This database would pass the row limit", { max: MAX_ROWS });
  }
  const [last] = await tx
    .select({ p: dbRows.position })
    .from(dbRows)
    .where(eq(dbRows.tableId, table.id))
    .orderBy(sql`${C(dbRows.position)} desc`)
    .limit(1);
  const keys = keysBetween(last?.p ?? null, null, rows.length);
  const inserted: RowRow[] = [];
  for (let i = 0; i < rows.length; i += BATCH) {
    const linked = await loadLinked(tx, table, rows.slice(i, i + BATCH));
    const chunk = rows.slice(i, i + BATCH).map((r, j) => {
      const id = newId("dbr");
      return {
        id,
        workspaceId: table.workspaceId,
        tableId: table.id,
        position: keys[i + j] as string,
        props: r.props,
        computed: computeRow(
          table,
          { id, props: r.props, createdAt: w.at, createdBy: w.actor, editedAt: w.at, editedBy: w.actor },
          { now: w.at.getTime(), names: w.names, linked },
        ),
        body: r.body ?? null,
        calcVersion: table.calcVersion,
        createdBy: w.actor,
        editedBy: w.actor,
        createdAt: w.at,
        editedAt: w.at,
      };
    });
    inserted.push(...((await tx.insert(dbRows).values(chunk).returning()) as RowRow[]));
  }
  await noteChanged(
    tx,
    table,
    inserted.map((r) => r.id),
  );
  await insertDomainEvent(tx, {
    workspaceId: table.workspaceId,
    sectorId: await sectorOf(tx, table),
    type: "base.rows_imported",
    subjectKind: "base_table",
    subjectId: table.id,
    actor: w.actor,
    payload: { databaseId: table.databaseId, tableId: table.id, count: inserted.length },
  });
  return inserted;
}

async function finishRowWrites(
  deps: AppDeps,
  table: TableRow,
  actor: ActorRef,
  touched: RowRow[],
  gone: string[],
): Promise<RowRow[]> {
  publishRows(deps, table.workspaceId, table, { rowIds: touched.map((r) => r.id), deleted: gone, by: actor });
  await indexRows(deps, touched);
  await settleLinks(deps, true);
  const current = touched.length
    ? await deps.db
        .select()
        .from(dbRows)
        .where(
          inArray(
            dbRows.id,
            touched.map((r) => r.id),
          ),
        )
    : [];
  const byId = new Map(current.map((r) => [r.id, r]));
  return touched.map((r) => byId.get(r.id) ?? r);
}

/** Batch row write in one tx (source locked before rows) for undo/redo and grid bulk edits. */
export async function rewriteRows(
  deps: AppDeps,
  table: TableRow,
  actor: ActorRef,
  plan: (ops: {
    tx: Tx;
    table: TableRow;
    update: (rowId: string, input: RowWrite & { parentVersion?: number }) => Promise<RowRow>;
    create: (input: RowWrite) => Promise<RowRow>;
    remove: (rowIds: string[]) => Promise<RowRow[]>;
  }) => Promise<void>,
): Promise<RowRow[]> {
  const w = { actor, names: await namesOf(deps.db, table.workspaceId), at: deps.now() };
  const touched: RowRow[] = [];
  const gone: string[] = [];
  await writeTx(deps.db, async (tx) => {
    const fresh = await lockTable(tx, table.id);
    await plan({
      tx,
      table: fresh,
      update: async (rowId, input) => {
        const { row } = await updateRowTx(tx, fresh, rowId, input, w);
        touched.push(row);
        return row;
      },
      create: async (input) => {
        const row = await addRowTx(tx, fresh, input, w);
        touched.push(row);
        return row;
      },
      remove: async (rowIds) => {
        const rows = await deleteRowsTx(tx, fresh, rowIds, actor);
        gone.push(...rows.map((r) => r.id));
        return rows;
      },
    });
  });
  return finishRowWrites(deps, table, actor, touched, gone);
}

export const MAX_BULK_ROWS = 500;
export const MAX_BULK_CELLS = 5_000;

export interface BulkOp {
  rowId?: string;
  parentVersion?: number;
  props?: Record<string, unknown>;
  text?: Record<string, string>;
}

const badBulk = (message: string, params?: Record<string, unknown>) => bad("base.bad_bulk", message, params);

function parseBulkOp(
  defsById: ReadonlyMap<string, PropDef>,
  op: BulkOp,
): { ok: true; write: Record<string, unknown>; skipped: number } | { ok: false; errors: PropError[] } {
  const write: Record<string, unknown> = { ...op.props };
  let skipped = 0;
  for (const [propId, text] of Object.entries(op.text ?? {})) {
    const def = defsById.get(propId);
    if (!def) return { ok: false, errors: [{ propId, code: "unknown_prop" }] };
    if (COMPUTED_TYPES.has(def.type)) {
      skipped++;
      continue;
    }
    if (!text.trim()) {
      write[propId] = null;
      continue;
    }
    const value = parsePropText(def, text);
    const ok = value === undefined ? null : applyProps([def], {}, { [def.id]: value });
    if (ok?.ok && ok.props[def.id] !== undefined) write[propId] = ok.props[def.id];
    else skipped++;
  }
  return { ok: true, write, skipped };
}

async function validateCreateBatch(
  tx: Tx,
  table: TableRow,
  ops: readonly BulkOp[],
): Promise<{ propsList: Props[]; skipped: number }> {
  const defsById = new Map(table.defs.map((d) => [d.id, d]));
  type Prep = { ok: true; write: Record<string, unknown>; props: Props } | { ok: false; errors: PropError[] };
  const prepped: Prep[] = [];
  let skipped = 0;
  for (const op of ops) {
    const parsed = parseBulkOp(defsById, op);
    if (!parsed.ok) {
      prepped.push(parsed);
      break;
    }
    skipped += parsed.skipped;
    const applied = applyProps(table.defs, {}, parsed.write);
    if (!applied.ok) {
      prepped.push({ ok: false, errors: applied.errors });
      break;
    }
    prepped.push({ ok: true, write: parsed.write, props: applied.props });
  }

  const people = new Set<string>();
  const bots = new Set<string>();
  const fileIds = new Set<string>();
  const relIdsByTable = new Map<string, Set<string>>();
  for (const item of prepped) {
    if (!item.ok) break;
    for (const [id, v] of Object.entries(item.write)) {
      const def = defsById.get(id);
      if (!def || v == null) continue;
      if (def.type === "person") {
        for (const a of v as ActorRef[]) (a.type === "person" ? people : bots).add(a.id);
      } else if (def.type === "file") {
        for (const f of v as string[]) fileIds.add(f);
      } else if (def.type === "relation" && def.relation && Array.isArray(v)) {
        let ids = relIdsByTable.get(def.relation.tableId);
        if (!ids) {
          ids = new Set();
          relIdsByTable.set(def.relation.tableId, ids);
        }
        for (const x of v) if (typeof x === "string") ids.add(x);
      }
    }
  }

  const REF_CHUNK = 10_000;
  const collectIds = async (
    ids: ReadonlySet<string>,
    fetch: (chunk: string[]) => Promise<{ id: string }[]>,
  ) => {
    const found = new Set<string>();
    const list = [...ids];
    for (let i = 0; i < list.length; i += REF_CHUNK) {
      for (const r of await fetch(list.slice(i, i + REF_CHUNK))) found.add(r.id);
    }
    return found;
  };
  const okPeople = await collectIds(people, (chunk) =>
    tx
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, table.workspaceId), inArray(members.userId, chunk))),
  );
  const okBots = await collectIds(bots, (chunk) =>
    tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, table.workspaceId), inArray(agents.id, chunk))),
  );
  const okFiles = await collectIds(fileIds, (chunk) =>
    tx
      .select({ id: files.id })
      .from(files)
      .where(
        and(eq(files.workspaceId, table.workspaceId), inArray(files.id, chunk), isNull(files.deletedAt)),
      ),
  );
  const okRelByTable = new Map<string, Set<string>>();
  for (const [targetTableId, ids] of relIdsByTable) {
    if (!ids.size) continue;
    okRelByTable.set(
      targetTableId,
      await collectIds(ids, (chunk) =>
        tx
          .select({ id: dbRows.id })
          .from(dbRows)
          .where(
            and(
              eq(dbRows.workspaceId, table.workspaceId),
              eq(dbRows.tableId, targetTableId),
              inArray(dbRows.id, chunk),
            ),
          ),
      ),
    );
  }

  const propsList: Props[] = [];
  for (const item of prepped) {
    if (!item.ok) throw bad("base.invalid_props", "Invalid property values", { errors: item.errors });
    const refErrors: PropError[] = [];
    for (const [id, v] of Object.entries(item.write)) {
      const def = defsById.get(id);
      if (!def || v == null) continue;
      if (
        def.type === "person" &&
        (v as ActorRef[]).some((a) => !(a.type === "person" ? okPeople : okBots).has(a.id))
      ) {
        refErrors.push({ propId: id, code: "invalid" });
      }
      if (def.type === "file" && (v as string[]).some((f) => !okFiles.has(f))) {
        refErrors.push({ propId: id, code: "invalid" });
      }
    }
    for (const [id, v] of Object.entries(item.write)) {
      const def = defsById.get(id);
      if (def?.type !== "relation" || !def.relation || v == null) continue;
      const fresh = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      if (!fresh.length) continue;
      const okSet = okRelByTable.get(def.relation.tableId);
      if (new Set(fresh).size !== fresh.length || fresh.some((x) => !okSet?.has(x))) {
        refErrors.push({ propId: id, code: "invalid" });
      }
    }
    if (refErrors.length) throw bad("base.invalid_props", "Invalid property values", { errors: refErrors });
    propsList.push(item.props);
  }
  return { propsList, skipped };
}

export async function bulkRows(
  deps: AppDeps,
  table: TableRow,
  ops: BulkOp[],
  actor: ActorRef,
): Promise<{ rows: RowRow[]; skipped: number }> {
  if (ops.length > MAX_BULK_ROWS) throw badBulk("Too many rows", { max: MAX_BULK_ROWS });
  const cells = ops.reduce(
    (n, op) => n + Object.keys(op.props ?? {}).length + Object.keys(op.text ?? {}).length,
    0,
  );
  if (cells > MAX_BULK_CELLS) throw badBulk("Too many cells", { max: MAX_BULK_CELLS });
  const ids = ops.flatMap((op) => (op.rowId ? [op.rowId] : []));
  if (new Set(ids).size !== ids.length) throw badBulk("The same row twice in one bulk write");
  const creates = ops.length - ids.length;

  // Fast path strictly for create-only bulks: batched inserts and events in one tx.
  if (ops.length > 0 && ids.length === 0) {
    const w: WriteCtx = { actor, names: await namesOf(deps.db, table.workspaceId), at: deps.now() };
    const { created, skipped } = await writeTx(deps.db, async (tx) => {
      const fresh = await lockTable(tx, table.id);
      if ((await rowTotal(tx, fresh.id)) + creates > MAX_ROWS)
        throw conflict("base.too_many_rows", "This database would pass the row limit", { max: MAX_ROWS });
      const { propsList, skipped } = await validateCreateBatch(tx, fresh, ops);
      const [last] = await tx
        .select({ p: dbRows.position })
        .from(dbRows)
        .where(eq(dbRows.tableId, fresh.id))
        .orderBy(sql`${C(dbRows.position)} desc`)
        .limit(1);
      const keys = keysBetween(last?.p ?? null, null, propsList.length);
      const plan = planFormulas(fresh.defs);
      const inserted: RowRow[] = [];
      for (let i = 0; i < propsList.length; i += BATCH) {
        const slice = propsList.slice(i, i + BATCH);
        const linked = await loadLinked(
          tx,
          fresh,
          slice.map((props) => ({ props })),
        );
        const chunk = slice.map((props, j) => {
          const id = newId("dbr");
          return {
            id,
            workspaceId: fresh.workspaceId,
            tableId: fresh.id,
            position: keys[i + j] as string,
            props,
            computed: computeRow(
              fresh,
              { id, props, createdAt: w.at, createdBy: w.actor, editedAt: w.at, editedBy: w.actor },
              { now: w.at.getTime(), names: w.names, linked, plan },
            ),
            body: null,
            calcVersion: fresh.calcVersion,
            createdBy: w.actor,
            editedBy: w.actor,
            createdAt: w.at,
            editedAt: w.at,
          };
        });
        const returned = (await tx.insert(dbRows).values(chunk).returning()) as RowRow[];
        const byId = new Map(returned.map((r) => [r.id, r]));
        for (const item of chunk) {
          const row = byId.get(item.id);
          if (row) inserted.push(row);
        }
      }
      await noteChanged(
        tx,
        fresh,
        inserted.map((r) => r.id),
      );
      await rowEvents(
        tx,
        fresh,
        "base.row_created",
        inserted.map((row) => ({ row })),
        w.actor,
        w.processRunId,
      );
      return { created: inserted, skipped };
    });
    const rows = await finishRowWrites(deps, table, actor, created, []);
    return { rows, skipped };
  }

  let skipped = 0;
  const rows = await rewriteRows(deps, table, actor, async ({ tx, table: fresh, update, create }) => {
    if (creates && (await rowTotal(tx, fresh.id)) + creates > MAX_ROWS)
      throw conflict("base.too_many_rows", "This database would pass the row limit", { max: MAX_ROWS });
    const defsById = new Map(fresh.defs.map((d) => [d.id, d]));
    for (const op of ops) {
      const parsed = parseBulkOp(defsById, op);
      if (!parsed.ok) throw bad("base.invalid_props", "Invalid property values", { errors: parsed.errors });
      skipped += parsed.skipped;
      if (op.rowId)
        await update(op.rowId, {
          props: parsed.write,
          ...(op.parentVersion !== undefined ? { parentVersion: op.parentVersion } : {}),
        });
      else await create({ props: parsed.write });
    }
  });
  return { rows, skipped };
}

const OPTION_TYPES = new Set(["select", "multi_select", "status"]);

function calcSignature(defs: readonly PropDef[]): string {
  return JSON.stringify(
    defs.map((d) => [
      d.id,
      d.name,
      d.type,
      d.options?.map((o) => [o.id, o.name]) ?? null,
      d.groups ?? null,
      d.formula?.expression ?? null,
      d.withTime ?? null,
      d.relation?.tableId ?? null,
      d.rollup ? [d.rollup.relationPropId, d.rollup.targetPropId, d.rollup.fn] : null,
    ]),
  );
}

export async function saveSchema(
  deps: AppDeps,
  table: TableRow,
  input: { defs: PropDef[]; parentVersion: number },
): Promise<TableRow> {
  const at = deps.now();
  const saved = await lockedTx(
    deps,
    (q) => reachOfSources(q, table.databaseId, [table.id]),
    (tx, held) => writeSchemaTx(tx, deps, table, input.defs, input.parentVersion, at, held.recheck),
  );
  return afterSchema(deps, saved);
}

type PreparedSchema = { defs: PropDef[]; recalc: boolean };

async function prepareSchema(db: Db | Tx, table: TableRow, input: PropDef[]): Promise<PreparedSchema> {
  const problems = checkDefs(input);
  if (problems.length) throw bad("base.invalid_schema", "Invalid schema", { problems });
  const title = input.find((d) => d.id === table.titlePropId);
  if (title?.type !== "text") throw bad("base.title_required", "The title property must stay as text");
  let defs: PropDef[] = input.map((d) =>
    d.type === "formula" && d.formula
      ? {
          ...d,
          formula: {
            expression: rewritePropRefs(d.formula.expression, (ref) =>
              input.some((x) => x.id === ref)
                ? undefined
                : (
                    input.find((x) => x.name === ref) ??
                    input.find((x) => x.name.toLowerCase() === ref.toLowerCase())
                  )?.id,
            ),
          },
        }
      : d,
  );
  defs = await withOptionsFromValues(db, table, defs);
  // Compute rollup types before formulas (formulas read rollup result types).
  const linked = await withRollupTypes(db, table, defs);
  // Existing broken links stay (cell shows error); only new or changed links must close.
  const unclosed = linked.problems.filter((p) => {
    const before = table.defs.find((d) => d.id === p.propId);
    const now = defs.find((d) => d.id === p.propId);
    return !before || JSON.stringify(linkShape(before)) !== JSON.stringify(now && linkShape(now));
  });
  if (unclosed.length) throw bad("base.invalid_schema", "Invalid schema", { problems: unclosed });
  defs = withResultTypes(linked.defs);
  return { defs, recalc: calcSignature(defs) !== calcSignature(table.defs) };
}

function linkShape(d: PropDef) {
  return [
    d.type,
    d.relation?.tableId ?? null,
    d.rollup ? [d.rollup.relationPropId, d.rollup.targetPropId, d.rollup.fn] : null,
  ];
}

async function writeSchemaTx(
  tx: Tx,
  deps: AppDeps,
  table: TableRow,
  input: PropDef[],
  parentVersion: number,
  at: Date,
  recheck: () => Promise<void>,
): Promise<{ table: TableRow; touched: Set<string>; recalc: boolean }> {
  const current = await lockTable(tx, table.id);
  await recheck();
  if (current.schemaVersion !== parentVersion) {
    throw conflict("base.schema_conflict", "Someone changed the properties after you read them", {
      table: toTable(current),
    });
  }
  const { defs, recalc } = await prepareSchema(tx, current, input);
  const [row] = await tx
    .update(dbTables)
    .set({
      defs,
      schemaVersion: current.schemaVersion + 1,
      ...(recalc ? { calcVersion: current.calcVersion + 1, calcDay: today(deps) } : {}),
      updatedAt: at,
    })
    .where(eq(dbTables.id, table.id))
    .returning();
  await tx.update(dbDatabases).set({ updatedAt: at }).where(eq(dbDatabases.id, table.databaseId));
  const touched = new Set([table.databaseId]);
  for (const v of await tx.select().from(dbViews).where(eq(dbViews.tableId, table.id))) {
    const pruned = pruneConfig(v.config, defs);
    if (JSON.stringify(pruned) === JSON.stringify(v.config)) continue;
    await tx.update(dbViews).set({ config: pruned, updatedAt: at }).where(eq(dbViews.id, v.id));
    touched.add(v.databaseId);
  }
  return { table: row as TableRow, touched, recalc };
}

async function afterSchema(
  deps: AppDeps,
  saved: { table: TableRow; touched: Set<string>; recalc: boolean },
): Promise<TableRow> {
  if (saved.recalc) await recalcPolicy(deps, saved.table);
  if (saved.recalc) for (const id of await refreshDependents(deps, saved.table)) saved.touched.add(id);
  for (const id of saved.touched) publishBase(deps, saved.table.workspaceId, id);
  const [after] = await deps.db.select().from(dbTables).where(eq(dbTables.id, saved.table.id));
  return after ?? saved.table;
}

export async function importRows(
  deps: AppDeps,
  table: TableRow,
  input: { defs: PropDef[] | null; rows: (table: TableRow) => Props[]; actor: ActorRef },
): Promise<{ table: TableRow; created: number }> {
  const w = { actor: input.actor, names: await namesOf(deps.db, table.workspaceId), at: deps.now() };
  const done = await lockedTx(
    deps,
    async (q) => (input.defs ? reachOfSources(q, table.databaseId, [table.id]) : []),
    async (tx, held) => {
      const saved = input.defs
        ? await writeSchemaTx(tx, deps, table, input.defs, table.schemaVersion, w.at, held.recheck)
        : null;
      const fresh = saved?.table ?? (await lockTable(tx, table.id));
      if (fresh.schemaVersion !== (saved ? table.schemaVersion + 1 : table.schemaVersion))
        throw conflict("base.schema_conflict", "Someone changed the properties during the import", {
          table: toTable(fresh),
        });
      const rows = input.rows(fresh).map((props) => ({ props }));
      return { saved, fresh, inserted: await insertRowsTx(tx, fresh, rows, w) };
    },
  );
  const after = done.saved ? await afterSchema(deps, done.saved) : done.fresh;
  if (done.inserted.length) {
    publishRows(deps, table.workspaceId, after, { rowIds: [], by: input.actor });
    await indexRows(deps, done.inserted);
    await settleLinks(deps, true);
  }
  return { table: after, created: done.inserted.length };
}

async function withOptionsFromValues(db: Db | Tx, table: TableRow, defs: PropDef[]): Promise<PropDef[]> {
  const out: PropDef[] = [];
  for (const d of defs) {
    const old = table.defs.find((x) => x.id === d.id);
    if (!old || old.type === d.type || !OPTION_TYPES.has(d.type) || d.options?.length) {
      out.push(d);
      continue;
    }
    const values = await db
      .selectDistinct({ v: sql<unknown>`${dbRows.props} -> ${d.id}::text` })
      .from(dbRows)
      .where(and(eq(dbRows.tableId, table.id), sql`(${dbRows.props} -> ${d.id}::text) is not null`))
      .limit(1000);
    const names = new Set<string>();
    for (const { v } of values) {
      const text =
        old.type === "select" || old.type === "status" || old.type === "multi_select"
          ? optionNames(old, v)
          : rawText(v).split(d.type === "multi_select" ? "," : "\u0000");
      for (const name of text.map((t) => t.trim()).filter(Boolean))
        if (names.size < 200) names.add(name.slice(0, 100));
    }
    const options = [...names].map(
      (name) => old.options?.find((o) => o.name === name) ?? { id: newOptionId(), name },
    );
    out.push({
      ...d,
      options,
      ...(d.type === "status"
        ? { groups: { todo: options.map((o) => o.id), inProgress: [], done: [] } }
        : {}),
    });
  }
  return out;
}

function optionNames(def: PropDef, v: unknown): string[] {
  const ids = Array.isArray(v) ? v.map(String) : [String(v)];
  return ids.map((id) => def.options?.find((o) => o.id === id)?.name ?? id);
}

export { normalizeRowProps };

const running = new WeakMap<AppDeps, Map<string, Promise<void>>>();
const settling = new WeakMap<AppDeps, Set<Promise<void>>>();
const halted = new WeakSet<AppDeps>();

async function recalcBatch(
  deps: AppDeps,
  tableId: string,
  names: Names,
): Promise<{ done: boolean; changed: RowRow[]; busy?: boolean }> {
  const { db } = deps;
  return writeTx(db, async (tx) => {
    const [table] = await tx.select().from(dbTables).where(eq(dbTables.id, tableId));
    if (!table) return { done: true, changed: [] };
    const stale = await tx
      .select()
      .from(dbRows)
      .where(and(eq(dbRows.tableId, tableId), lt(dbRows.calcVersion, table.calcVersion)))
      .orderBy(asc(dbRows.id))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    if (!stale.length) {
      // Only mark done if no row is stale in the same statement (don't undo concurrent `least()`).
      const [ok] = await tx
        .update(dbTables)
        .set({ calcDoneVersion: table.calcVersion })
        .where(
          and(
            eq(dbTables.id, tableId),
            eq(dbTables.calcVersion, table.calcVersion),
            sql`not exists (select 1 from ${dbRows} where ${dbRows.tableId} = ${tableId} and ${dbRows.calcVersion} < ${table.calcVersion})`,
          ),
        )
        .returning({ id: dbTables.id });
      if (ok) return { done: true, changed: [] };
      const [again] = await tx
        .select({ v: dbTables.calcVersion })
        .from(dbTables)
        .where(eq(dbTables.id, tableId));
      return { done: false, changed: [], busy: again?.v === table.calcVersion };
    }
    const now = deps.now().getTime();
    const normalized = stale.map((r) => ({ ...r, props: normalizeRowProps(table.defs, r.props) }));
    const linked = await loadLinked(tx, table, normalized);
    const values = normalized.map((r, i) => {
      const old = stale[i] as RowRow;
      const changedProps = JSON.stringify(r.props) !== JSON.stringify(old.props);
      const computed = computeRow(table, r, { now, names, linked });
      const moved = readableMoved(table, old, { props: r.props, computed });
      return { id: r.id, props: r.props, computed, bump: changedProps ? 1 : 0, moved };
    });
    const rows = sql.join(
      values.map(
        (v) =>
          sql`(${v.id}::text, ${JSON.stringify(v.props)}::jsonb, ${JSON.stringify(v.computed)}::jsonb, ${v.bump}::int)`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      update ${dbRows} as r
         set props = v.props, computed = v.computed, version = r.version + v.bump, calc_version = ${table.calcVersion}
        from (values ${rows}) as v(id, props, computed, bump)
       where r.id = v.id`);
    await noteChanged(
      tx,
      table,
      values.filter((v) => v.moved).map((v) => v.id),
    );
    const changed = stale.map((r, i) => ({
      ...r,
      props: values[i]?.props ?? r.props,
      computed: values[i]?.computed ?? r.computed,
    }));
    return { done: false, changed };
  });
}

export async function runRecalc(deps: AppDeps, tableId: string): Promise<void> {
  const [table] = await deps.db.select().from(dbTables).where(eq(dbTables.id, tableId));
  if (!table) return;
  const names = await namesOf(deps.db, table.workspaceId);
  let processed = 0;
  for (let spins = 0; !halted.has(deps); ) {
    const { done, changed, busy } = await recalcBatch(deps, tableId, names);
    if (done) break;
    if (!changed.length) {
      if (!busy) continue;
      if (++spins > 50) break;
      await Bun.sleep(100);
      continue;
    }
    processed += changed.length;
    await indexRows(deps, changed);
    deps.hub.toWorkspace(table.workspaceId, {
      type: "base.recalc",
      baseId: table.databaseId,
      tableId,
      processed,
      done: false,
    });
  }
  const [after] = await deps.db.select().from(dbTables).where(eq(dbTables.id, tableId));
  if (after) {
    deps.hub.toWorkspace(after.workspaceId, {
      type: "base.recalc",
      baseId: after.databaseId,
      tableId,
      processed,
      done: after.calcDoneVersion >= after.calcVersion,
    });
    publishRows(deps, after.workspaceId, after, {});
  }
  // Background settle avoids waiting on dependents recalculating inside this call.
  await settleLinks(deps, false);
}

export function scheduleRecalc(deps: AppDeps, tableId: string): Promise<void> {
  let map = running.get(deps);
  if (!map) {
    map = new Map();
    running.set(deps, map);
  }
  const existing = map.get(tableId);
  const job = (async () => {
    if (existing) {
      await existing;
      if (halted.has(deps)) return;
      const [table] = await deps.db.select().from(dbTables).where(eq(dbTables.id, tableId));
      if (!table || table.calcDoneVersion >= table.calcVersion) return;
    }
    if (!halted.has(deps)) await runRecalc(deps, tableId);
  })()
    .catch((err) => log.error("base.recalc_failed", { tableId, err }))
    .finally(() => {
      if (map.get(tableId) === job) map.delete(tableId);
    });
  map.set(tableId, job);
  deps.runtime.track(job, "base.recalc");
  return job;
}

async function recalcPolicy(deps: AppDeps, table: TableRow) {
  const n = (await rowCounts(deps.db, [table.id])).get(table.id) ?? 0;
  if (n <= INLINE_RECALC) await scheduleRecalc(deps, table.id);
  else void scheduleRecalc(deps, table.id);
}

export async function refreshVolatile(deps: AppDeps, table: TableRow, now?: Date): Promise<TableRow> {
  const day = (now ?? deps.now()).toISOString().slice(0, 10);
  if (table.calcDay === day || !planFormulas(table.defs).volatile) return table;
  const [bumped] = await deps.db
    .update(dbTables)
    .set({ calcVersion: sql`${dbTables.calcVersion} + 1`, calcDay: day })
    .where(and(eq(dbTables.id, table.id), sql`${dbTables.calcDay} is distinct from ${day}`))
    .returning();
  if (!bumped) return table;
  await recalcPolicy(deps, bumped);
  const [after] = await deps.db.select().from(dbTables).where(eq(dbTables.id, table.id));
  return after ?? bumped;
}

export async function resumeRecalcs(deps: AppDeps) {
  await settleLinks(deps, false);
  const pending = await deps.db
    .select({ id: dbTables.id })
    .from(dbTables)
    .where(sql`${dbTables.calcDoneVersion} < ${dbTables.calcVersion}`);
  for (const t of pending) void scheduleRecalc(deps, t.id);
}

export async function stopRecalcs(deps: AppDeps) {
  halted.add(deps);
  for (;;) {
    const jobs = [...(running.get(deps)?.values() ?? []), ...(settling.get(deps) ?? [])];
    if (!jobs.length) return;
    await Promise.allSettled(jobs);
  }
}

export const LINK_RETRY_MS = 200;
export const MAX_LINK_FAILURES = 5;
const failures = new WeakMap<AppDeps, number>();

export function settleLinks(deps: AppDeps, wait: boolean): Promise<void> {
  if (halted.has(deps)) return Promise.resolve();
  const set = settling.get(deps) ?? new Set<Promise<void>>();
  settling.set(deps, set);
  const work: Promise<void> = (async () => {
    let pending = true;
    try {
      const marked = new Set<string>();
      try {
        pending = await propagate(deps.db, marked);
      } finally {
        for (const id of marked) {
          if (!wait) {
            void scheduleRecalc(deps, id);
            continue;
          }
          const [t] = await deps.db.select().from(dbTables).where(eq(dbTables.id, id));
          if (t) await recalcPolicy(deps, t);
        }
      }
      failures.delete(deps);
    } catch (err) {
      // Stop retrying after MAX_LINK_FAILURES; notices stay in DB for next write or boot.
      const n = (failures.get(deps) ?? 0) + 1;
      failures.set(deps, n);
      log.error("base.links_failed", { err, attempt: n });
      if (n >= MAX_LINK_FAILURES) {
        failures.delete(deps);
        pending = false;
      }
    }
    if (pending) retryLinks(deps);
  })().finally(() => set.delete(work));
  set.add(work);
  deps.runtime.track(work, "base.links");
  return work;
}

const retries = new WeakMap<AppDeps, Promise<void>>();

function retryLinks(deps: AppDeps) {
  if (halted.has(deps) || retries.has(deps)) return;
  const set = settling.get(deps) ?? new Set<Promise<void>>();
  settling.set(deps, set);
  const retry: Promise<void> = Bun.sleep(LINK_RETRY_MS)
    .then(() => {
      retries.delete(deps);
      return settleLinks(deps, false);
    })
    .finally(() => set.delete(retry));
  retries.set(deps, retry);
  set.add(retry);
  deps.runtime.track(retry, "base.links");
}

async function refreshDependents(deps: AppDeps, table: Pick<TableRow, "id" | "workspaceId">) {
  const touched: string[] = [];
  for (const { table: y } of await dependentsOf(deps.db, table.workspaceId, table.id)) {
    if (y.id === table.id) continue;
    const saved = await lockedTx(
      deps,
      (q) => reachOfSources(q, y.databaseId, [y.id]),
      async (tx, held) => {
        const [current] = await tx.select().from(dbTables).where(eq(dbTables.id, y.id)).for("update");
        if (!current) return null;
        await held.recheck();
        const defs = withResultTypes((await withRollupTypes(tx, current, current.defs)).defs);
        const changed = JSON.stringify(defs) !== JSON.stringify(current.defs);
        const at = deps.now();
        const [row] = await tx
          .update(dbTables)
          .set({
            ...(changed ? { defs, schemaVersion: current.schemaVersion + 1, updatedAt: at } : {}),
            calcVersion: current.calcVersion + 1,
          })
          .where(eq(dbTables.id, y.id))
          .returning();
        const views = new Set<string>();
        if (changed)
          for (const v of await tx.select().from(dbViews).where(eq(dbViews.tableId, y.id))) {
            const pruned = pruneConfig(v.config, defs);
            if (JSON.stringify(pruned) === JSON.stringify(v.config)) continue;
            await tx.update(dbViews).set({ config: pruned, updatedAt: at }).where(eq(dbViews.id, v.id));
            views.add(v.databaseId);
          }
        return row ? { row, changed, views } : null;
      },
    );
    if (!saved) continue;
    if (saved.changed) touched.push(saved.row.databaseId, ...saved.views);
    await recalcPolicy(deps, saved.row);
  }
  return touched;
}

function quickOk(q: QuickFilter, defs: readonly PropDef[]): boolean {
  const def = defs.find((d) => d.id === q.prop);
  if (!def) return false;
  if (q.op && !(OPS_BY_KIND[filterKind(def)] as readonly string[]).includes(q.op)) return false;
  const cond = effectiveFilter({ quickFilters: [q] }, defs);
  return !cond || checkFilter(cond, defs).length === 0;
}

function pruneConfig(cfg: ViewConfig, defs: readonly PropDef[]): ViewConfig {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const known = (id: string | null | undefined) => id !== null && id !== undefined && byId.has(id);
  const out: ViewConfig = { ...cfg };
  if (cfg.filter) out.filter = pruneFilter(cfg.filter, defs);
  if (cfg.sorts) out.sorts = cfg.sorts.filter((s) => known(s.prop));
  if (cfg.groupBy) {
    const def = byId.get(cfg.groupBy.prop);
    if (!def || !groupable(def)) out.groupBy = null;
  }
  if (cfg.quickFilters) out.quickFilters = cfg.quickFilters.filter((q) => quickOk(q, defs));
  if (cfg.columns) out.columns = cfg.columns.filter((c) => known(c.prop));
  if (cfg.cover && !known(cfg.cover)) out.cover = null;
  if (cfg.dateProp && !known(cfg.dateProp)) out.dateProp = null;
  if (cfg.endProp && !known(cfg.endProp)) out.endProp = null;
  if (cfg.chart) {
    const chart = { ...cfg.chart };
    if (chart.x && !known(chart.x)) chart.x = null;
    if (chart.y && !known(chart.y)) chart.y = null;
    out.chart = chart;
  }
  if (cfg.formProps) out.formProps = cfg.formProps.filter(known);
  if (cfg.summaries)
    out.summaries = Object.fromEntries(
      Object.entries(cfg.summaries).filter(([k, fn]) => {
        const def = byId.get(k);
        return def && summaryFns(def).some((f) => f === fn);
      }),
    );
  return out;
}

function validateViewConfig(config: unknown, table: TableRow): ViewConfig {
  const parsed = viewConfigSchema.safeParse(config ?? {});
  if (!parsed.success) throw bad("base.bad_view", "Invalid view settings");
  const cfg: ViewConfig = parsed.data;
  validateFilter(effectiveFilter(cfg, table.defs), table.defs);
  validateSorts(cfg.sorts, table.defs);
  const known = new Set(table.defs.map((d) => d.id));
  const refs = [
    cfg.groupBy?.prop,
    cfg.cover,
    cfg.dateProp,
    cfg.endProp,
    cfg.chart?.x,
    cfg.chart?.y,
    ...(cfg.quickFilters ?? []).map((q) => q.prop),
  ].filter((x): x is string => typeof x === "string");
  const unknown = refs.filter((r) => !known.has(r));
  if (unknown.length) throw bad("base.bad_view", "Unknown property in view", { props: unknown });
  if (JSON.stringify(pruneConfig(cfg, table.defs)) !== JSON.stringify(cfg))
    throw bad("base.bad_view", "Invalid view settings");
  return cfg;
}

async function sourceNow(tx: Tx, tableId: string): Promise<TableRow> {
  const [table] = await tx.select().from(dbTables).where(eq(dbTables.id, tableId)).for("share");
  if (!table) throw notFound("Table not found");
  return table;
}

// View writes lock owning and source databases first (asc id), then re-read source schema.

export async function createView(
  deps: AppDeps,
  database: DatabaseRow,
  table: TableRow,
  input: { name: string; type: BaseViewType; config?: unknown },
): Promise<ViewRow> {
  validateViewConfig(input.config, table);
  const at = deps.now();
  const view = await lockedTx(
    deps,
    async () => [database.id, table.databaseId],
    async (tx, held) => {
      if (!held.found.has(database.id)) throw notFound("Database not found");
      const source = await sourceNow(tx, table.id);
      const config = validateViewConfig(input.config, source);
      const existing = await tx
        .select({ position: dbViews.position })
        .from(dbViews)
        .where(eq(dbViews.databaseId, database.id))
        .orderBy(desc(sql`${dbViews.position} collate "C"`));
      if (existing.length >= MAX_VIEWS)
        throw conflict("base.too_many_views", "Too many views", { max: MAX_VIEWS });
      await baseLocks.pause("view:counted", tx);
      const [created] = await tx
        .insert(dbViews)
        .values({
          id: newId("dbv"),
          workspaceId: database.workspaceId,
          databaseId: database.id,
          tableId: table.id,
          name: input.name,
          type: input.type,
          position: keyBetween(existing[0]?.position ?? null, null),
          config,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      await tx.update(dbDatabases).set({ updatedAt: at }).where(eq(dbDatabases.id, database.id));
      if (!created) throw notFound("View not found");
      return created;
    },
  );
  publishBase(deps, database.workspaceId, database.id);
  return view;
}

export async function updateView(
  deps: AppDeps,
  database: DatabaseRow,
  view: ViewRow,
  table: TableRow,
  input: { name?: string; type?: BaseViewType; config?: unknown; afterId?: string | null },
): Promise<ViewRow> {
  if (input.config !== undefined) validateViewConfig(input.config, table);
  const saved = await lockedTx(
    deps,
    async () => [database.id, table.databaseId],
    async (tx) => {
      const patch: Partial<typeof dbViews.$inferInsert> = { updatedAt: deps.now() };
      if (input.name !== undefined) patch.name = input.name;
      if (input.type !== undefined) patch.type = input.type;
      if (input.config !== undefined)
        patch.config = validateViewConfig(input.config, await sourceNow(tx, table.id));
      if (input.afterId !== undefined) {
        // Compute position key under database lock so concurrent moves don't read same neighbors.
        const all = await tx
          .select({ id: dbViews.id, position: dbViews.position })
          .from(dbViews)
          .where(eq(dbViews.databaseId, database.id))
          .orderBy(sql`${dbViews.position} collate "C"`, dbViews.id);
        await baseLocks.pause("view:moving", tx);
        const rest = all.filter((v) => v.id !== view.id);
        const i = input.afterId === null ? -1 : rest.findIndex((v) => v.id === input.afterId);
        if (input.afterId !== null && i < 0) throw bad("base.bad_position", "View not found");
        const a = i >= 0 ? (rest[i]?.position ?? null) : null;
        let b = rest[i + 1]?.position ?? null;
        if (a !== null && b !== null && a >= b) b = null;
        patch.position = keyBetween(a, b);
      }
      const [row] = await tx
        .update(dbViews)
        .set(patch)
        .where(and(eq(dbViews.id, view.id), eq(dbViews.databaseId, database.id)))
        .returning();
      if (!row) throw notFound("View not found");
      return row;
    },
  );
  publishBase(deps, database.workspaceId, database.id);
  return saved;
}

export async function deleteView(deps: AppDeps, database: DatabaseRow, view: ViewRow) {
  const [source] = await deps.db
    .select({ owner: dbTables.databaseId })
    .from(dbTables)
    .where(eq(dbTables.id, view.tableId));
  await lockedTx(
    deps,
    async () => [database.id, ...(source ? [source.owner] : [])],
    async (tx) => {
      const [n] = await tx.select({ n: count() }).from(dbViews).where(eq(dbViews.databaseId, database.id));
      if (Number(n?.n ?? 0) <= 1) throw conflict("base.last_view", "A database needs at least one view");
      await baseLocks.pause("view:deleting", tx);
      await tx.delete(dbViews).where(and(eq(dbViews.id, view.id), eq(dbViews.databaseId, database.id)));
    },
  );
  publishBase(deps, database.workspaceId, database.id);
}

export async function viewIn(db: Db, database: DatabaseRow, viewId: string): Promise<ViewRow> {
  const [view] = await db
    .select()
    .from(dbViews)
    .where(and(eq(dbViews.id, viewId), eq(dbViews.databaseId, database.id)));
  if (!view) throw notFound("View not found");
  return view;
}

/** Locks reached databases (asc id) then sources; restores own default views, unindexes rows. */
export async function deleteDatabase(deps: AppDeps, database: DatabaseRow) {
  const at = deps.now();
  const result = await lockedTx(
    deps,
    (q) => reachOfDatabase(q, database.id),
    async (tx, held) => {
      if (!held.found.has(database.id)) return null;
      const tables = await tx
        .select({ id: dbTables.id })
        .from(dbTables)
        .where(eq(dbTables.databaseId, database.id))
        .orderBy(asc(dbTables.id))
        .for("update");
      await held.recheck();
      const rowIds = tables.length
        ? (
            await tx
              .select({ id: dbRows.id })
              .from(dbRows)
              .where(
                inArray(
                  dbRows.tableId,
                  tables.map((t) => t.id),
                ),
              )
          ).map((r) => r.id)
        : [];
      await tx.delete(dbDatabases).where(eq(dbDatabases.id, database.id));
      await baseLocks.pause("base:deleted", tx);
      // Unindex chunks after row cascade (lock order: rows before chunks).
      await unindexMany(tx, "db_row", rowIds);
      const sources = tables.map((t) => t.id);
      // No source FK: full invalidation survives cascade even for empty relations.
      if (sources.length)
        await tx.insert(schema.dbCalcDirty).values(
          sources.map((tableId) => ({
            id: newId("dcd"),
            workspaceId: database.workspaceId,
            tableId,
            rowIds: [],
          })),
        );
      const reached = [...held.found].filter((id) => id !== database.id);
      if (!reached.length) return { gone: [], healed: [] };
      const bare = sql`not exists (select 1 from ${dbViews} where ${dbViews.databaseId} = ${dbDatabases.id})`;
      const gone = await tx
        .delete(dbDatabases)
        .where(and(inArray(dbDatabases.id, reached), eq(dbDatabases.kind, "linked"), bare))
        .returning({ id: dbDatabases.id });
      const own = await tx
        .select({ databaseId: dbTables.databaseId, tableId: dbTables.id })
        .from(dbTables)
        .innerJoin(dbDatabases, eq(dbDatabases.id, dbTables.databaseId))
        .where(and(inArray(dbDatabases.id, reached), bare))
        .orderBy(asc(dbTables.createdAt));
      const healed = [...new Map(own.map((o) => [o.databaseId, o.tableId])).entries()];
      if (healed.length)
        await tx.insert(dbViews).values(
          healed.map(([databaseId, tableId]) => ({
            id: newId("dbv"),
            workspaceId: database.workspaceId,
            databaseId,
            tableId,
            name: "",
            type: "table" as const,
            position: keyBetween(null, null),
            config: {},
            createdAt: at,
            updatedAt: at,
          })),
        );
      return { gone, healed: healed.map(([id]) => id) };
    },
  );
  if (!result) return;
  for (const id of result.healed) publishBase(deps, database.workspaceId, id);
  for (const id of [database.id, ...result.gone.map((g) => g.id)])
    deps.hub.toWorkspace(database.workspaceId, { type: "base.deleted", baseId: id });
  await settleLinks(deps, true);
}
