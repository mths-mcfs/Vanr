// Single writer of agent instructions and memory; every mutation appends an immutable version.
import {
  type ActorRef,
  can,
  type MemoryKind,
  type MemoryTxWriterPort,
  type Precedent,
  type PrecedentPort,
  type PrecedentWrite,
  type Role,
} from "@vanr/contract";
import {
  contentSha256,
  detectMemoryContradiction,
  MEMORY_ITEM_MAX_BYTES,
  MEMORY_ROOT,
  MEMORY_STORE_MAX_ITEMS,
  MemoryPathError,
  parseMemoryPath,
  utf8Bytes,
  virtualPath,
} from "@vanr/core/memory";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { readableChannelsSql } from "../channels";
import { isUniqueViolation } from "../db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../http";

const {
  agents,
  memories,
  memoryVersions,
  instructionVersions,
  members,
  processes,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type MemoryRow = typeof memories.$inferSelect;
export type MemoryVersionRow = typeof memoryVersions.$inferSelect;
export type InstructionVersionRow = typeof instructionVersions.$inferSelect;

export type Author =
  | { type: "person"; id: string }
  | { type: "agent"; id: string; runId: string | null }
  | { type: "system" };

const authorCols = (a: Author) => ({
  authorKind: a.type,
  authorId: a.type === "system" ? null : a.id,
});

/** Takes FOR SHARE on the agent row to serialize against archiveAgent (FOR UPDATE). */
export async function lockActiveAgent(tx: Db | Tx, agentId: string): Promise<void> {
  const [row] = await tx
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, agentId))
    .for("share");
  if (!row) throw notFound("Agent not found");
  if (row.archivedAt) throw conflict("agent.archived", "This agent was archived");
}

type InstructionSource = InstructionVersionRow["source"];

async function nextInstructionSeq(tx: Tx, agentId: string): Promise<number> {
  const [row] = await tx
    .select({ seq: max(instructionVersions.seq) })
    .from(instructionVersions)
    .where(eq(instructionVersions.agentId, agentId));
  return (row?.seq ?? 0) + 1;
}

export async function initialInstructions(
  db: Db,
  at: Date,
  agent: { id: string; workspaceId: string; instructions: string },
  author: Author,
): Promise<void> {
  await db.insert(instructionVersions).values({
    id: newId("ins"),
    workspaceId: agent.workspaceId,
    agentId: agent.id,
    seq: 1,
    text: agent.instructions,
    ...authorCols(author),
    reason: "",
    source: "create",
    createdAt: at,
  });
}

interface InstructionWrite {
  agentId: string;
  text: string;
  author: Author;
  reason: string;
  source: Exclude<InstructionSource, "initial" | "create">;
  expected?: string;
  proposalId?: string | null;
  restoredFromSeq?: number | null;
}

/** Updates instructions under row lock; returns null on expected mismatch or unchanged text. */
export async function writeInstructions(
  db: Db,
  at: Date,
  w: InstructionWrite,
): Promise<{ changed: boolean; version: InstructionVersionRow | null } | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: agents.id,
        workspaceId: agents.workspaceId,
        instructions: agents.instructions,
        archivedAt: agents.archivedAt,
      })
      .from(agents)
      .where(eq(agents.id, w.agentId))
      .for("update");
    if (!row) throw notFound("Agent not found");
    if (row.archivedAt) throw conflict("agent.archived", "This agent was archived");
    if (w.expected !== undefined && row.instructions !== w.expected) return null;
    if (row.instructions === w.text) return { changed: false, version: null };
    let seq = await nextInstructionSeq(tx, row.id);
    if (seq === 1) {
      await tx.insert(instructionVersions).values({
        id: newId("ins"),
        workspaceId: row.workspaceId,
        agentId: row.id,
        seq: 1,
        text: row.instructions,
        authorKind: "system",
        authorId: null,
        source: "initial",
        createdAt: at,
      });
      seq = 2;
    }
    await tx.update(agents).set({ instructions: w.text, updatedAt: at }).where(eq(agents.id, row.id));
    const [version] = await tx
      .insert(instructionVersions)
      .values({
        id: newId("ins"),
        workspaceId: row.workspaceId,
        agentId: row.id,
        seq,
        text: w.text,
        ...authorCols(w.author),
        reason: w.reason,
        source: w.source,
        proposalId: w.proposalId ?? null,
        restoredFromSeq: w.restoredFromSeq ?? null,
        createdAt: at,
      })
      .returning();
    return { changed: true, version: version ?? null };
  });
}

/** Agent store filtered by `seenFrom` channel; omitting it returns the full store. */
export type Store =
  | { scope: "agent"; workspaceId: string; agentId: string; seenFrom?: string | null }
  | { scope: "person"; workspaceId: string; userId: string }
  | { scope: "workspace"; workspaceId: string };

/** Sector stores hold only their own precedents; process stores hold only that process's. */
export type PrecedentStore =
  | { scope: "sector"; workspaceId: string; sectorId: string }
  | { scope: "process"; workspaceId: string; sectorId: string; processId: string };

export type MemoryStore = Store | PrecedentStore;

export type PrecedentScope = Extract<MemoryRow["scope"], "process" | "sector">;

export const isPrecedentScope = (scope: MemoryRow["scope"]): scope is PrecedentScope =>
  scope === "sector" || scope === "process";

export const precedentStore = (input: {
  workspaceId: string;
  sectorId: string;
  processId: string | null;
}): PrecedentStore =>
  input.processId === null
    ? { scope: "sector", workspaceId: input.workspaceId, sectorId: input.sectorId }
    : {
        scope: "process",
        workspaceId: input.workspaceId,
        sectorId: input.sectorId,
        processId: input.processId,
      };

export const usableIn = (channelId: string | null): SQL =>
  (channelId
    ? or(isNull(memories.channelId), eq(memories.channelId, channelId))
    : isNull(memories.channelId)) as SQL;

export const visibleTo = (viewer: { workspaceId: string; userId: string }): SQL =>
  or(isNull(memories.channelId), sql`${memories.channelId} in ${readableChannelsSql(viewer)}`) as SQL;

export function storeWhere(store: MemoryStore): SQL {
  switch (store.scope) {
    case "agent":
      return and(
        eq(memories.scope, "agent"),
        eq(memories.agentId, store.agentId),
        "seenFrom" in store ? usableIn(store.seenFrom ?? null) : undefined,
      ) as SQL;
    case "person":
      return and(
        eq(memories.scope, "person"),
        eq(memories.workspaceId, store.workspaceId),
        eq(memories.ownerUserId, store.userId),
      ) as SQL;
    case "workspace":
      return and(eq(memories.scope, "workspace"), eq(memories.workspaceId, store.workspaceId)) as SQL;
    case "sector":
      return and(
        eq(memories.scope, "sector"),
        eq(memories.workspaceId, store.workspaceId),
        eq(memories.sectorId, store.sectorId),
      ) as SQL;
    case "process":
      return and(
        eq(memories.scope, "process"),
        eq(memories.workspaceId, store.workspaceId),
        eq(memories.sectorId, store.sectorId),
        eq(memories.processId, store.processId),
      ) as SQL;
    default: {
      const _never: never = store;
      return _never;
    }
  }
}

export const activeAtSql = (at: Date): SQL =>
  and(
    eq(memories.archived, false),
    or(isNull(memories.validFrom), lte(memories.validFrom, at)),
    or(isNull(memories.validUntil), gt(memories.validUntil, at)),
  ) as SQL;

const validWindowSql = (asOf: Date): SQL =>
  and(
    or(
      and(isNotNull(memories.validFrom), lte(memories.validFrom, asOf)),
      and(isNull(memories.validFrom), lte(memories.createdAt, asOf)),
    ),
    or(isNull(memories.validUntil), gt(memories.validUntil, asOf)),
  ) as SQL;

export const validAtSql = (asOf: Date): SQL =>
  and(validWindowSql(asOf), or(eq(memories.archived, false), isNotNull(memories.validUntil))) as SQL;

export const exactChannelSql = (channelId: string | null): SQL =>
  (channelId === null ? isNull(memories.channelId) : eq(memories.channelId, channelId)) as SQL;

/** Closes valid-time window at archive/supersede; uses `[validFrom, validFrom)` when `at <= validFrom` to satisfy `memories_valid_window_chk`. */
export function archiveValidityPatch(
  row: { validFrom: Date | null; validUntil: Date | null },
  at: Date,
): { validUntil: Date | null } {
  if (row.validUntil !== null && row.validUntil.getTime() < at.getTime()) {
    return { validUntil: row.validUntil };
  }
  if (row.validFrom !== null && at.getTime() <= row.validFrom.getTime()) {
    return { validUntil: row.validFrom };
  }
  return { validUntil: at };
}

/** Bitemporal query: with `recordedAt`, reconstructs state and validity from versions before filtering by `asOf`. */
export async function memoriesAt(
  db: Db,
  baseWhere: SQL,
  opts: { asOf?: Date; recordedAt?: Date; limit?: number } = {},
): Promise<MemoryRow[]> {
  const { asOf, recordedAt, limit } = opts;
  if (!recordedAt) {
    const where = and(baseWhere, asOf ? validAtSql(asOf) : undefined);
    const query = db
      .select()
      .from(memories)
      .where(where)
      .orderBy(desc(memories.pinned), desc(memories.updatedAt));
    return limit !== undefined ? await query.limit(limit) : await query;
  }

  // Reconstruct from recorded history before applying `asOf` or current row state.
  const where = and(baseWhere, lte(memories.createdAt, recordedAt));
  const rows = await db.select().from(memories).where(where);
  if (rows.length === 0) return [];

  const latestByMemory = new Map<string, MemoryVersionRow>();
  const latestBitemporalByMemory = new Map<string, MemoryVersionRow>();
  const hasAnyBitemporalVersion = new Set<string>();
  const VERSION_CHUNK = 1000;
  for (let i = 0; i < rows.length; i += VERSION_CHUNK) {
    const chunkIds = rows.slice(i, i + VERSION_CHUNK).map((r) => r.id);
    const versions = await db
      .selectDistinctOn([memoryVersions.memoryId])
      .from(memoryVersions)
      .where(and(inArray(memoryVersions.memoryId, chunkIds), lte(memoryVersions.createdAt, recordedAt)))
      .orderBy(memoryVersions.memoryId, desc(memoryVersions.seq));
    const legacyIds: string[] = [];
    for (const v of versions) {
      latestByMemory.set(v.memoryId, v);
      // Legacy rolling-upgrade versions have NULL valid_from; walk back to the latest non-null version.
      if (v.validFrom === null) legacyIds.push(v.memoryId);
    }
    if (legacyIds.length > 0) {
      const bitemporal = await db
        .selectDistinctOn([memoryVersions.memoryId])
        .from(memoryVersions)
        .where(
          and(
            inArray(memoryVersions.memoryId, legacyIds),
            lte(memoryVersions.createdAt, recordedAt),
            isNotNull(memoryVersions.validFrom),
          ),
        )
        .orderBy(memoryVersions.memoryId, desc(memoryVersions.seq));
      for (const bv of bitemporal) {
        latestBitemporalByMemory.set(bv.memoryId, bv);
      }
      const stillMissing = legacyIds.filter((id) => !latestBitemporalByMemory.has(id));
      if (stillMissing.length > 0) {
        const later = await db
          .selectDistinct({ memoryId: memoryVersions.memoryId })
          .from(memoryVersions)
          .where(and(inArray(memoryVersions.memoryId, stillMissing), isNotNull(memoryVersions.validFrom)));
        for (const r of later) hasAnyBitemporalVersion.add(r.memoryId);
      }
    }
  }

  // The supersession link is not versioned: it was known at `recordedAt` only if its successor was recorded by then.
  const successorIds = [...new Set(rows.flatMap((r) => (r.supersededBy ? [r.supersededBy] : [])))];
  const recordedSuccessors = new Set<string>();
  for (let i = 0; i < successorIds.length; i += VERSION_CHUNK) {
    const known = await db
      .select({ id: memories.id })
      .from(memories)
      .where(
        and(
          inArray(memories.id, successorIds.slice(i, i + VERSION_CHUNK)),
          lte(memories.createdAt, recordedAt),
        ),
      );
    for (const k of known) recordedSuccessors.add(k.id);
  }

  const out: MemoryRow[] = [];
  for (const row of rows) {
    const v = latestByMemory.get(row.id);
    let reconstructed: MemoryRow;
    if (v) {
      const bv = v.validFrom === null ? latestBitemporalByMemory.get(row.id) : undefined;
      const bounds =
        v.validFrom !== null
          ? { validFrom: v.validFrom, validUntil: v.validUntil }
          : bv
            ? { validFrom: bv.validFrom, validUntil: bv.validUntil }
            : hasAnyBitemporalVersion.has(row.id)
              ? { validFrom: null, validUntil: null }
              : { validFrom: row.validFrom, validUntil: row.validUntil };
      reconstructed = {
        ...row,
        text: v.text,
        path: v.path,
        archived: v.archived,
        validFrom: bounds.validFrom,
        validUntil: bounds.validUntil,
        updatedAt: v.createdAt,
      };
    } else {
      reconstructed = row;
    }
    if (reconstructed.supersededBy !== null && !recordedSuccessors.has(reconstructed.supersededBy)) {
      reconstructed = { ...reconstructed, supersededBy: null };
    }
    if (asOf) {
      const effectiveStart = reconstructed.validFrom ?? reconstructed.createdAt;
      if (effectiveStart.getTime() > asOf.getTime()) continue;
      if (reconstructed.validUntil !== null && reconstructed.validUntil.getTime() <= asOf.getTime()) {
        continue;
      }
      if (reconstructed.archived && reconstructed.validUntil === null) continue;
    } else if (reconstructed.archived) {
      continue;
    }
    out.push(reconstructed);
  }
  out.sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      b.updatedAt.getTime() - a.updatedAt.getTime() ||
      b.id.localeCompare(a.id),
  );
  return limit !== undefined ? out.slice(0, limit) : out;
}

export interface ContradictionTarget {
  workspaceId: string;
  scope: MemoryRow["scope"];
  agentId: string | null;
  ownerUserId: string | null;
  sectorId?: string | null;
  processId?: string | null;
  channelId: string | null;
  text: string;
  about?: string | null;
  path?: string | null;
  kind?: MemoryRow["kind"];
  excludeId?: string | null;
  replaces?: string | null;
  validUntil?: Date | null;
}

export class MemoryContradictionError extends Error {
  constructor(readonly conflict: { memory: MemoryRow; detail: string }) {
    super(`Contradicts active memory ${conflict.memory.id}: ${conflict.detail}`);
    this.name = "MemoryContradictionError";
  }
}

const CONTRADICTION_SCAN_BATCH = 250;

/** Scans all overlapping non-archived, non-expired memories in the exact same store and channel for contradictions. */
export async function findConflictingMemory(
  db: Db | Tx,
  target: ContradictionTarget,
  at: Date,
): Promise<{ memory: MemoryRow; detail: string } | null> {
  const storeFilter = and(
    eq(memories.workspaceId, target.workspaceId),
    storeWhere(
      storeOf({
        scope: target.scope,
        workspaceId: target.workspaceId,
        agentId: target.agentId,
        ownerUserId: target.ownerUserId,
        sectorId: target.sectorId ?? null,
        processId: target.processId ?? null,
      }),
    ),
  );

  const overlapFilter = and(
    eq(memories.archived, false),
    or(isNull(memories.validUntil), gt(memories.validUntil, at)),
    target.validUntil ? or(isNull(memories.validFrom), lt(memories.validFrom, target.validUntil)) : undefined,
  );

  let cursor: { updatedAt: Date; id: string } | null = null;
  while (true) {
    const cursorFilter: SQL | undefined = cursor
      ? or(
          lt(memories.updatedAt, cursor.updatedAt),
          and(eq(memories.updatedAt, cursor.updatedAt), lt(memories.id, cursor.id)),
        )
      : undefined;
    const rows: MemoryRow[] = await db
      .select()
      .from(memories)
      .where(
        and(
          storeFilter,
          exactChannelSql(target.channelId),
          overlapFilter,
          target.excludeId ? ne(memories.id, target.excludeId) : undefined,
          target.replaces ? ne(memories.id, target.replaces) : undefined,
          cursorFilter,
        ),
      )
      .orderBy(desc(memories.updatedAt), desc(memories.id))
      .limit(CONTRADICTION_SCAN_BATCH);

    for (const existing of rows) {
      const match = detectMemoryContradiction(existing, target);
      if (match.contradicts) return { memory: existing, detail: match.detail };
    }
    if (rows.length < CONTRADICTION_SCAN_BATCH) break;
    const last = rows[rows.length - 1];
    if (!last) break;
    cursor = { updatedAt: last.updatedAt, id: last.id };
  }
  return null;
}

type StoreOwnerCols = Pick<
  MemoryRow,
  "scope" | "workspaceId" | "agentId" | "ownerUserId" | "sectorId" | "processId"
>;

export function storeOf(row: StoreOwnerCols): MemoryStore {
  switch (row.scope) {
    case "person":
      return { scope: "person", workspaceId: row.workspaceId, userId: row.ownerUserId ?? "" };
    case "workspace":
      return { scope: "workspace", workspaceId: row.workspaceId };
    case "sector":
      return { scope: "sector", workspaceId: row.workspaceId, sectorId: row.sectorId ?? "" };
    case "process":
      return {
        scope: "process",
        workspaceId: row.workspaceId,
        sectorId: row.sectorId ?? "",
        processId: row.processId ?? "",
      };
    default:
      return { scope: "agent", workspaceId: row.workspaceId, agentId: row.agentId ?? "" };
  }
}

const storeOfValues = (values: NewMemory): MemoryStore =>
  storeOf({
    scope: values.scope ?? "agent",
    workspaceId: values.workspaceId,
    agentId: values.agentId ?? null,
    ownerUserId: values.ownerUserId ?? null,
    sectorId: values.sectorId ?? null,
    processId: values.processId ?? null,
  });

/** Takes FOR SHARE on precedent sector/process owners (404 cross-workspace, 409 archived). */
async function lockActivePrecedentOwner(tx: Db | Tx, store: PrecedentStore): Promise<void> {
  const [sector] = await tx
    .select({ archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.id, store.sectorId), eq(sectors.workspaceId, store.workspaceId)))
    .for("share");
  if (!sector) throw notFound("Sector not found");
  if (sector.archivedAt) throw conflict("sector.archived", "This sector was archived");
  if (store.scope !== "process") return;
  const [process] = await tx
    .select({ status: processes.status })
    .from(processes)
    .where(
      and(
        eq(processes.id, store.processId),
        eq(processes.workspaceId, store.workspaceId),
        eq(processes.sectorId, store.sectorId),
      ),
    )
    .for("share");
  if (!process) throw notFound("Process not found");
  if (process.status === "archived") throw conflict("process.archived", "This process was archived");
}

/** Lock order: owner -> store advisory lock -> memory row. Always call before lockStore and row locks. */
export async function lockStoreOwner(tx: Db | Tx, store: MemoryStore): Promise<void> {
  if (store.scope === "agent") return lockActiveAgent(tx, store.agentId);
  if (store.scope === "sector" || store.scope === "process") return lockActivePrecedentOwner(tx, store);
}

const memoryTooBig = () =>
  new HttpError(413, "memory.too_big", `A memory holds up to ${MEMORY_ITEM_MAX_BYTES} bytes`);
const memoryExists = (path: string) => conflict("memory.exists", `The file ${path} already exists`, { path });
const memoryChanged = () => conflict("memory.changed", "The memory changed since you opened it", {});

interface ValidWindow {
  start: Date;
  until: Date | null;
}

/** Effective `[start, until)` window matching `validAtSql`, or null when never in force. */
function windowOf(row: {
  validFrom: Date | null;
  validUntil: Date | null;
  createdAt: Date;
  archived: boolean;
}): ValidWindow | null {
  if (row.archived && row.validUntil === null) return null;
  const start = row.validFrom ?? row.createdAt;
  if (row.validUntil !== null && row.validUntil.getTime() <= start.getTime()) return null;
  return { start, until: row.validUntil };
}

function windowGrows(prev: ValidWindow | null, next: ValidWindow | null): boolean {
  if (next === null) return false;
  if (prev === null) return true;
  if (next.start.getTime() < prev.start.getTime()) return true;
  if (next.until === null) return prev.until !== null;
  return prev.until !== null && next.until.getTime() > prev.until.getTime();
}

const rowStart = sql`coalesce(${memories.validFrom}, ${memories.createdAt})`;

/** Enforces one precedent per path at any instant (partial unique index ignores superseded rows still in force). */
async function requirePathFree(
  tx: Db | Tx,
  store: PrecedentStore,
  path: string,
  window: ValidWindow,
  excludeId: string | null,
): Promise<void> {
  const [clash] = await tx
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(
        storeWhere(store),
        eq(memories.path, path),
        excludeId ? ne(memories.id, excludeId) : undefined,
        or(eq(memories.archived, false), isNotNull(memories.validUntil)),
        or(isNull(memories.validUntil), gt(memories.validUntil, rowStart)),
        or(isNull(memories.validUntil), gt(memories.validUntil, window.start)),
        window.until ? lt(rowStart, window.until) : undefined,
      ),
    )
    .limit(1);
  if (clash)
    throw conflict("memory.exists", `The file ${path} holds another precedent in force at that time`, {
      path,
    });
}

/** Rejects edits to superseded precedents and validity edits on archived ones. */
export function refusePrecedentReshape(
  row: Pick<MemoryRow, "archived" | "supersededBy">,
  change: Pick<MemoryChange, "text" | "path" | "archived" | "validFrom" | "validUntil">,
): void {
  const validity = change.validFrom !== undefined || change.validUntil !== undefined;
  if (
    row.supersededBy !== null &&
    (validity || change.text !== undefined || change.path !== undefined || change.archived !== undefined)
  )
    throw conflict("memory.superseded", "A superseded precedent keeps what it was recorded with");
  if ((change.archived ?? row.archived) && validity)
    throw conflict("memory.archived", "Restore the precedent before editing its validity");
}

interface VersionMeta {
  author: Author;
  reason?: string;
  approvedByUserId?: string | null;
  /** Requester checked as precedent writer (not recorded as approval); falls back to `approvedByUserId`. */
  requesterUserId?: string | null;
  restoredFromSeq?: number | null;
}

async function insertVersion(
  tx: Tx,
  row: MemoryRow,
  op: MemoryVersionRow["op"],
  meta: VersionMeta,
  seq: number,
  at: Date,
): Promise<void> {
  await tx.insert(memoryVersions).values({
    id: newId("mv"),
    workspaceId: row.workspaceId,
    memoryId: row.id,
    seq,
    op,
    text: row.text,
    path: row.path,
    archived: row.archived,
    // Always persist non-null valid_from so memoriesAt distinguishes legacy NULL rows from unbounded clears.
    validFrom: row.validFrom ?? row.createdAt,
    validUntil: row.validUntil,
    sha256: contentSha256(row.text),
    ...authorCols(meta.author),
    runId: meta.author.type === "agent" ? meta.author.runId : null,
    reason: meta.reason ?? "",
    approvedByUserId: meta.approvedByUserId ?? null,
    restoredFromSeq: meta.restoredFromSeq ?? null,
    createdAt: at,
  });
}

type NewMemory = Omit<typeof memories.$inferInsert, "id" | "createdAt" | "updatedAt"> & {
  id?: string;
  origin: NonNullable<(typeof memories.$inferInsert)["origin"]>;
};

function storeKey(store: MemoryStore): string {
  switch (store.scope) {
    case "agent":
      return `memory:agent:${store.agentId}`;
    case "person":
      return `memory:person:${store.workspaceId}:${store.userId}`;
    case "workspace":
      return `memory:workspace:${store.workspaceId}`;
    case "sector":
      return `memory:sector:${store.workspaceId}:${store.sectorId}`;
    case "process":
      return `memory:process:${store.workspaceId}:${store.sectorId}:${store.processId}`;
    default: {
      const _never: never = store;
      return _never;
    }
  }
}

/** Takes `pg_advisory_xact_lock` for the store. Lock order: owner -> store lock -> memory row. */
export async function lockStore(tx: Db | Tx, store: MemoryStore): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${storeKey(store)}))`);
}

/** Checks quota under the store advisory lock, counting future-scheduled items. */
async function ensureRoom(tx: Tx, store: MemoryStore, at: Date) {
  await lockStore(tx, store);
  const [n] = await tx
    .select({ n: count() })
    .from(memories)
    .where(
      and(
        storeWhere(store),
        eq(memories.archived, false),
        or(isNull(memories.validUntil), gt(memories.validUntil, at)),
      ),
    );
  if ((n?.n ?? 0) >= MEMORY_STORE_MAX_ITEMS)
    throw conflict("memory.store_full", `A memory store holds up to ${MEMORY_STORE_MAX_ITEMS} items`);
}

export async function createMemory(
  db: Db | Tx,
  at: Date,
  values: NewMemory,
  meta: VersionMeta & { checkContradiction?: boolean; now?: () => Date },
): Promise<MemoryRow> {
  if (utf8Bytes(values.text) > MEMORY_ITEM_MAX_BYTES) throw memoryTooBig();
  if (values.validFrom && values.validUntil && values.validUntil.getTime() <= values.validFrom.getTime()) {
    throw badRequest("validUntil must be after validFrom", { field: "validUntil" });
  }
  const store = storeOfValues(values);
  try {
    return await db.transaction(async (tx) => {
      await lockStoreOwner(tx, store);
      await ensureRoom(tx, store, at);
      // Re-check contradictions under store advisory lock to prevent concurrent conflicting inserts.
      if (meta.checkContradiction) {
        const lockAt = meta.now ? new Date(Math.max(at.getTime(), meta.now().getTime())) : at;
        const conflictFound = await findConflictingMemory(
          tx,
          {
            workspaceId: values.workspaceId,
            scope: values.scope ?? "agent",
            agentId: values.agentId ?? null,
            ownerUserId: values.ownerUserId ?? null,
            sectorId: values.sectorId ?? null,
            processId: values.processId ?? null,
            channelId: values.channelId ?? null,
            text: values.text,
            about: values.about ?? null,
            path: values.path ?? null,
            kind: values.kind ?? "fact",
            replaces: values.replaces ?? null,
            validUntil: values.validUntil ?? null,
          },
          lockAt,
        );
        if (conflictFound) throw new MemoryContradictionError(conflictFound);
      }
      // Retire expired rows at this path before insert so the partial unique index (archived = false) never collides.
      if (values.path) {
        const [expired] = await tx
          .select({ id: memories.id })
          .from(memories)
          .where(
            and(
              storeWhere(store),
              eq(memories.archived, false),
              eq(memories.path, values.path),
              isNotNull(memories.validUntil),
              lte(memories.validUntil, at),
            ),
          )
          .for("update");
        if (expired) {
          await changeMemory(
            tx,
            at,
            expired.id,
            { archived: true },
            { op: "archive", author: { type: "system" }, reason: "expired", store },
          );
        }
      }
      if (values.path && (store.scope === "sector" || store.scope === "process")) {
        await requirePathFree(
          tx,
          store,
          values.path,
          { start: values.validFrom ?? at, until: values.validUntil ?? null },
          null,
        );
      }
      const { id: explicitId, ...rest } = values;
      const [row] = await tx
        .insert(memories)
        .values({ ...rest, id: explicitId ?? newId("mem"), createdAt: at, updatedAt: at })
        .returning();
      if (!row) throw new Error("memory insert returned nothing");
      await insertVersion(tx, row, "create", meta, 1, at);
      return row;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw memoryExists(values.path ?? "");
    throw err;
  }
}

interface MemoryChange {
  text?: string;
  path?: string | null;
  archived?: boolean;
  textBefore?: string | null;
  editorUserId?: string | null;
  verified?: boolean;
  pinned?: boolean;
  untrustedSource?: boolean;
  replaces?: string | null;
  validFrom?: Date | null;
  validUntil?: Date | null;
  supersededBy?: string | null;
  confidence?: number;
}

/** Updates a memory and appends a version; checks `expectedSha256` and `expectArchived` preconditions. */
export async function changeMemory(
  db: Db | Tx,
  at: Date,
  id: string,
  change: MemoryChange,
  meta: VersionMeta & {
    op: MemoryVersionRow["op"];
    expectedSha256?: string;
    expectArchived?: boolean;
    /** Precondition on current path (`null` requires no path; omitted skips check). */
    expectedPath?: string | null;
    store?: MemoryStore;
    checkContradiction?: boolean;
    now?: () => Date;
    endsAt?: Date;
    /** Drops no-op `text`/`editorUserId`/`verified` edits when text matches the locked row. */
    dropNoopText?: boolean;
  },
): Promise<MemoryRow> {
  if (change.text !== undefined && utf8Bytes(change.text) > MEMORY_ITEM_MAX_BYTES) throw memoryTooBig();
  const needsStoreLock =
    Boolean(meta.checkContradiction) || change.archived === false || change.validUntil !== undefined;
  try {
    return await db.transaction(async (tx) => {
      // Lock order: owner -> store advisory lock -> memory row.
      let lockedStore: MemoryStore | null = null;
      let candidateStore = meta.store ?? null;
      if (!candidateStore) {
        const [peek] = await tx
          .select({
            scope: memories.scope,
            workspaceId: memories.workspaceId,
            agentId: memories.agentId,
            ownerUserId: memories.ownerUserId,
            sectorId: memories.sectorId,
            processId: memories.processId,
          })
          .from(memories)
          .where(eq(memories.id, id));
        if (peek) candidateStore = storeOf(peek);
      }
      if (candidateStore && (needsStoreLock || isPrecedentScope(candidateStore.scope))) {
        await lockStoreOwner(tx, candidateStore);
        // Lock writer rows in writer order (owner -> writer -> store) so demotions/removals serialize with writes.
        if (
          (candidateStore.scope === "sector" || candidateStore.scope === "process") &&
          meta.author.type !== "system"
        )
          await requirePrecedentWriter(
            tx,
            candidateStore.workspaceId,
            candidateStore.sectorId,
            { type: meta.author.type, id: meta.author.id },
            meta.requesterUserId ?? meta.approvedByUserId ?? null,
          );
        await lockStore(tx, candidateStore);
        lockedStore = candidateStore;
      }
      const [row] = await tx
        .select()
        .from(memories)
        .where(and(eq(memories.id, id), meta.store ? storeWhere(meta.store) : undefined))
        .for("update");
      if (!row) throw notFound("Memory not found");
      if (!lockedStore) await lockStoreOwner(tx, storeOf(row));
      if (meta.expectedSha256 !== undefined && contentSha256(row.text) !== meta.expectedSha256)
        throw memoryChanged();
      if (meta.expectArchived !== undefined && row.archived !== meta.expectArchived) throw memoryChanged();
      if (meta.expectedPath !== undefined && row.path !== meta.expectedPath) throw memoryChanged();
      if (isPrecedentScope(row.scope)) refusePrecedentReshape(row, change);
      const effectiveChange: MemoryChange = { ...change };
      if (effectiveChange.text !== undefined && effectiveChange.text !== row.text) {
        effectiveChange.textBefore = row.text;
      } else {
        delete effectiveChange.textBefore;
        if (effectiveChange.text !== undefined && meta.dropNoopText) {
          delete effectiveChange.text;
          delete effectiveChange.editorUserId;
          delete effectiveChange.verified;
        }
      }
      if (effectiveChange.archived === true && effectiveChange.validUntil === undefined) {
        // Close validity from the locked row to keep memories_valid_window_chk valid.
        const lockedValidFrom =
          effectiveChange.validFrom !== undefined ? effectiveChange.validFrom : row.validFrom;
        Object.assign(
          effectiveChange,
          archiveValidityPatch({ validFrom: lockedValidFrom, validUntil: row.validUntil }, meta.endsAt ?? at),
        );
      }
      if (effectiveChange.archived === false) {
        if (row.supersededBy !== null) {
          throw conflict("memory.superseded", "This memory was superseded and cannot be restored");
        }
        // Clear closed validUntil when restoring deleted, expired, or canceled-before-start rows.
        const isCanceledBeforeStart =
          row.validFrom !== null &&
          row.validUntil !== null &&
          row.validUntil.getTime() === row.validFrom.getTime();
        if (
          effectiveChange.validUntil === undefined &&
          row.validUntil !== null &&
          (row.validUntil.getTime() <= at.getTime() || isCanceledBeforeStart)
        ) {
          effectiveChange.validUntil = null;
        }
      }
      const nextArchived = effectiveChange.archived !== undefined ? effectiveChange.archived : row.archived;
      const nextValidFrom =
        effectiveChange.validFrom !== undefined ? effectiveChange.validFrom : row.validFrom;
      const nextValidUntil =
        effectiveChange.validUntil !== undefined ? effectiveChange.validUntil : row.validUntil;
      const isCanceledEmptyWindow =
        nextArchived &&
        nextValidFrom !== null &&
        nextValidUntil !== null &&
        nextValidUntil.getTime() === nextValidFrom.getTime();
      if (
        nextValidFrom &&
        nextValidUntil &&
        nextValidUntil.getTime() <= nextValidFrom.getTime() &&
        !isCanceledEmptyWindow
      ) {
        throw badRequest("validUntil must be after validFrom", { field: "validUntil" });
      }
      const nextPath = effectiveChange.path !== undefined ? effectiveChange.path : row.path;
      if (nextPath !== null && (row.scope === "sector" || row.scope === "process")) {
        const nextWindow = windowOf({
          validFrom: nextValidFrom,
          validUntil: nextValidUntil,
          createdAt: row.createdAt,
          archived: nextArchived,
        });
        if (nextWindow && (nextPath !== row.path || windowGrows(windowOf(row), nextWindow)))
          await requirePathFree(tx, storeOf(row) as PrecedentStore, nextPath, nextWindow, row.id);
      }
      // Unarchiving or reactivating an expired note counts against store quota.
      const wasCounted =
        !row.archived && (row.validUntil === null || row.validUntil.getTime() > at.getTime());
      const willBeCounted =
        !nextArchived && (nextValidUntil === null || nextValidUntil.getTime() > at.getTime());
      if (!wasCounted && willBeCounted) await ensureRoom(tx, storeOf(row), at);
      if (meta.checkContradiction && effectiveChange.text !== undefined) {
        const lockAt = meta.now ? new Date(Math.max(at.getTime(), meta.now().getTime())) : at;
        const conflictFound = await findConflictingMemory(
          tx,
          {
            workspaceId: row.workspaceId,
            scope: row.scope,
            agentId: row.agentId,
            ownerUserId: row.ownerUserId,
            sectorId: row.sectorId,
            processId: row.processId,
            channelId: row.channelId,
            text: effectiveChange.text,
            about: row.about,
            path: effectiveChange.path !== undefined ? effectiveChange.path : row.path,
            kind: row.kind,
            excludeId: row.id,
            validUntil: nextValidUntil,
          },
          lockAt,
        );
        if (conflictFound) throw new MemoryContradictionError(conflictFound);
      }
      const [last] = await tx
        .select({ seq: max(memoryVersions.seq) })
        .from(memoryVersions)
        .where(eq(memoryVersions.memoryId, row.id));
      let seq = (last?.seq ?? 0) + 1;
      if (seq === 1) {
        await insertVersion(tx, row, "initial", { author: { type: "system" } }, 1, row.updatedAt);
        seq = 2;
      }
      const [next] = await tx
        .update(memories)
        .set({ ...effectiveChange, updatedAt: at })
        .where(eq(memories.id, row.id))
        .returning();
      if (!next) throw notFound("Memory not found");
      // Pinning is unversioned; validity edits are versioned for recordedAt reconstruction.
      const validityChanged =
        (next.validFrom?.getTime() ?? null) !== (row.validFrom?.getTime() ?? null) ||
        (next.validUntil?.getTime() ?? null) !== (row.validUntil?.getTime() ?? null);
      const content =
        next.text !== row.text ||
        next.path !== row.path ||
        next.archived !== row.archived ||
        validityChanged ||
        meta.op === "restore";
      if (content) await insertVersion(tx, next, meta.op, meta, seq, at);
      return next;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw memoryExists(change.path ?? "");
    throw err;
  }
}

export async function memoryVersionsOf(db: Db, memoryId: string): Promise<MemoryVersionRow[]> {
  return db
    .select()
    .from(memoryVersions)
    .where(eq(memoryVersions.memoryId, memoryId))
    .orderBy(memoryVersions.seq);
}

export async function restoreMemory(
  db: Db,
  at: Date,
  memoryId: string,
  versionId: string,
  author: Author,
  reason: string,
): Promise<MemoryRow> {
  const [v] = await db
    .select()
    .from(memoryVersions)
    .where(and(eq(memoryVersions.id, versionId), eq(memoryVersions.memoryId, memoryId)));
  if (!v) throw notFound("Version not found");
  return changeMemory(
    db,
    at,
    memoryId,
    { text: v.text, path: v.path, archived: v.archived },
    { op: "restore", author, reason, restoredFromSeq: v.seq },
  );
}

/** Append-only supersession: archives `oldId`, closes `validUntil`, and links `supersededBy` in one transaction. */
export async function supersedeMemory(
  db: Db | Tx,
  at: Date,
  oldId: string,
  values: NewMemory,
  meta: VersionMeta & {
    expectedSha256?: string;
    expectedPath?: string | null;
    store?: MemoryStore;
    /** Optional end time for the old item (must not precede its validFrom). */
    endsAt?: Date;
  },
): Promise<{ created: MemoryRow; superseded: MemoryRow }> {
  const nextId = values.id ?? newId("mem");
  const { endsAt, ...writeMeta } = meta;
  const store = meta.store ?? storeOfValues(values);
  return db.transaction(async (tx) => {
    // Always take owner -> store lock BEFORE any memory row `.for("update")` lock to prevent deadlocks.
    await lockStoreOwner(tx, store);
    await lockStore(tx, store);
    const [existing] = await tx
      .select({
        id: memories.id,
        archived: memories.archived,
        createdAt: memories.createdAt,
        validFrom: memories.validFrom,
        validUntil: memories.validUntil,
        supersededBy: memories.supersededBy,
        channelId: memories.channelId,
      })
      .from(memories)
      .where(and(eq(memories.id, oldId), meta.store ? storeWhere(meta.store) : undefined))
      .for("update");
    if (!existing) throw notFound("Memory not found");
    if (
      existing.archived ||
      existing.supersededBy !== null ||
      (existing.validUntil !== null && existing.validUntil.getTime() <= at.getTime()) ||
      (existing.validFrom !== null &&
        existing.validUntil !== null &&
        existing.validUntil.getTime() <= existing.validFrom.getTime())
    ) {
      throw memoryChanged();
    }
    // Ending at the very start cancels the old item (an empty window, as `archiveValidityPatch` does).
    if (endsAt !== undefined && endsAt.getTime() < (existing.validFrom ?? existing.createdAt).getTime())
      throw badRequest("validFrom must not come before the start of the item it supersedes", {
        field: "validFrom",
      });
    await changeMemory(
      tx,
      at,
      oldId,
      { archived: true },
      {
        ...writeMeta,
        op: "archive",
        expectArchived: false,
        endsAt,
        reason: meta.reason ? `${meta.reason} (superseded by ${nextId})` : `superseded by ${nextId}`,
      },
    );
    const created = await createMemory(
      tx,
      at,
      {
        ...values,
        id: nextId,
        validFrom: values.validFrom ?? at,
        channelId: values.channelId !== undefined ? values.channelId : existing.channelId,
        replaces: oldId,
      },
      writeMeta,
    );
    const superseded = await changeMemory(
      tx,
      at,
      oldId,
      { supersededBy: created.id },
      { ...writeMeta, op: "archive", store: meta.store },
    );
    return { created, superseded };
  });
}

export async function storeEntries(
  db: Db,
  store: Store,
  at: Date = new Date(),
): Promise<{ id: string; path: string | null; bytes: number }[]> {
  const rows = await db
    .select({ id: memories.id, path: memories.path, bytes: sql<number>`octet_length(${memories.text})` })
    .from(memories)
    .where(and(storeWhere(store), activeAtSql(at)))
    .orderBy(memories.path, memories.createdAt);
  return rows.map((r) => ({ ...r, bytes: Number(r.bytes) }));
}

export async function itemsUnder(
  db: Db,
  store: Store,
  dir: string,
  at: Date = new Date(),
): Promise<MemoryRow[]> {
  return db
    .select()
    .from(memories)
    .where(
      and(
        storeWhere(store),
        activeAtSql(at),
        or(eq(memories.path, dir), sql`starts_with(${memories.path}, ${`${dir}/`})`),
      ),
    )
    .orderBy(memories.path);
}

export async function itemAtPath(
  db: Db,
  store: Store,
  path: string,
  at: Date = new Date(),
): Promise<MemoryRow | undefined> {
  const [row] = await db
    .select()
    .from(memories)
    .where(and(storeWhere(store), activeAtSql(at), eq(memories.path, path)));
  return row;
}

export async function rememberedItem(
  db: Db,
  store: Store,
  id: string,
  at: Date = new Date(),
): Promise<MemoryRow | undefined> {
  const [row] = await db
    .select()
    .from(memories)
    .where(and(storeWhere(store), activeAtSql(at), eq(memories.id, id), isNull(memories.path)));
  return row;
}

const FILES_IN_PROMPT = 50;

async function memoryFilesFor(
  db: Db,
  at: Date,
  run: { workspaceId: string; agentId: string; personId: string | null; channelId: string | null },
): Promise<string[]> {
  const stores: Store[] = [
    { scope: "agent", workspaceId: run.workspaceId, agentId: run.agentId, seenFrom: run.channelId },
    ...(run.personId
      ? [{ scope: "person", workspaceId: run.workspaceId, userId: run.personId } as const]
      : []),
    { scope: "workspace", workspaceId: run.workspaceId },
  ];
  const out: string[] = [];
  for (const store of stores) {
    if (store.scope === "person") {
      // Only emit the count: personal file names would stay in context across participants.
      const [row] = await db
        .select({ n: sql<number>`count(*)` })
        .from(memories)
        .where(and(storeWhere(store), activeAtSql(at), isNotNull(memories.path)));
      const n = Number(row?.n ?? 0);
      if (n > 0)
        out.push(`- ${virtualPath("person", "")}/: ${n} file(s) about the person who asked you (use view)`);
      continue;
    }
    const rows = await db
      .select({ path: memories.path, bytes: sql<number>`octet_length(${memories.text})` })
      .from(memories)
      .where(and(storeWhere(store), activeAtSql(at), isNotNull(memories.path)))
      .orderBy(memories.path)
      .limit(FILES_IN_PROMPT + 1);
    for (const r of rows.slice(0, FILES_IN_PROMPT))
      out.push(`- ${virtualPath(store.scope, r.path ?? "")} (${Number(r.bytes)} bytes)`);
    if (rows.length > FILES_IN_PROMPT) out.push(`- … more in ${virtualPath(store.scope, "")} (use view)`);
  }
  return out;
}

const MEMORY_LIMIT = 30;

/** Builds the prompt memory block (up to 30 notes plus visible file list); excludes other channels' lessons. */
export async function memoryPrompt(
  db: Db,
  at: Date,
  run: { workspaceId: string; agentId: string; personId: string | null; channelId: string | null },
): Promise<string> {
  const mems = await db
    .select()
    .from(memories)
    .where(
      and(
        storeWhere({
          scope: "agent",
          workspaceId: run.workspaceId,
          agentId: run.agentId,
          seenFrom: run.channelId,
        }),
        activeAtSql(at),
        isNull(memories.path),
      ),
    )
    .orderBy(desc(memories.pinned), desc(memories.uses), desc(memories.updatedAt))
    .limit(MEMORY_LIMIT);
  if (mems.length)
    await db
      .update(memories)
      .set({ uses: sql`${memories.uses} + 1`, lastUsedAt: at })
      .where(
        inArray(
          memories.id,
          mems.map((m) => m.id),
        ),
      );
  const files = await memoryFilesFor(db, at, run);
  const parts = [
    mems.length
      ? `# What you remember\n${mems
          .map(
            (m) =>
              `- [${m.id}] (${m.kind}${m.pinned ? ", pinned" : ""}${m.untrustedSource ? ", from an untrusted source" : ""}) ${m.text}`,
          )
          .join("\n")}`
      : "",
    files.length
      ? `# Memory files (read them with the memory tool; /memories/workspace is read only)\n${files.join("\n")}`
      : "",
  ];
  return parts.filter(Boolean).join("\n\n");
}

/** Validates relative store path (rejects `..`, control bytes, `\`, `%`, and `remembered/`). */
export function memoryFilePath(raw: string): string {
  const p = parseMemoryPath(`${MEMORY_ROOT}/workspace/${raw}`);
  if (p.kind !== "store" || p.path === "" || p.path.startsWith("remembered/"))
    throw new MemoryPathError("pick a file name");
  return p.path;
}

export interface PrecedentAccess {
  read: boolean;
  manage: boolean;
}

const MANAGE_PRECEDENTS = "configure";

export async function precedentAccess(
  db: Db | Tx,
  who: { workspaceId: string; userId: string; role: Role },
  sectorId: string,
): Promise<PrecedentAccess | null> {
  const [sector] = await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.id, sectorId), eq(sectors.workspaceId, who.workspaceId)));
  if (!sector) return null;
  if (can(who.role, MANAGE_PRECEDENTS)) return { read: true, manage: true };
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, who.workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, who.userId),
      ),
    );
  return { read: !!m, manage: m?.role === "lead" };
}

const precedentWriterOnly = () =>
  new HttpError(
    403,
    "memory.precedent_writer",
    "Only the sector's lead or an admin, or an agent asked by one of them, can write its precedents",
  );

/** Verifies writer authority under FOR SHARE; agents require a `requesterUserId`. */
async function requirePrecedentWriter(
  tx: Db | Tx,
  workspaceId: string,
  sectorId: string,
  actor: ActorRef,
  requesterUserId: string | null,
): Promise<void> {
  if (actor.type === "agent") {
    const [agent] = await tx
      .select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(and(eq(agents.id, actor.id), eq(agents.workspaceId, workspaceId)))
      .for("share");
    if (!agent) throw precedentWriterOnly();
    if (agent.archivedAt) throw conflict("agent.archived", "This agent was archived");
    if (requesterUserId === null) throw precedentWriterOnly();
    return requirePersonPrecedentWriter(tx, workspaceId, sectorId, requesterUserId);
  }
  if (actor.type === "person") return requirePersonPrecedentWriter(tx, workspaceId, sectorId, actor.id);
  throw precedentWriterOnly();
}

async function requirePersonPrecedentWriter(
  tx: Db | Tx,
  workspaceId: string,
  sectorId: string,
  userId: string,
): Promise<void> {
  // Lock order: workspaces -> members (memory_versions FK takes KEY SHARE on workspaces). NO KEY UPDATE avoids starving FOR UPDATE.
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("no key update");
  const [member] = await tx
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)))
    .for("share");
  if (!member) throw forbidden("You are not a member of this workspace any more");
  if (can(member.role, MANAGE_PRECEDENTS)) return;
  const [lead] = await tx
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, userId),
      ),
    )
    .for("share");
  if (lead?.role !== "lead") throw precedentWriterOnly();
}

const MEMORY_KINDS: readonly MemoryKind[] = ["decision", "fact", "lesson", "preference"];

export const PRECEDENT_LIMIT_DEFAULT = 20;
export const PRECEDENT_LIMIT_MAX = 100;
const QUERY_TOKENS_MAX = 16;
const QUERY_TOKEN_MAX = 64;

/** NFKC full case-fold for locale-consistent matching across Postgres 17/18, PGlite, and C locale (preserves dotless ı). */
export const foldPrecedentText = (text: string): string =>
  text
    .normalize("NFKC")
    .split("ı")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join("ı")
    .normalize("NFKC")
    .replaceAll("ς", "σ");

export function precedentQueryTokens(query: string): string[] {
  const words = foldPrecedentText(query).match(/[\p{L}\p{M}\p{N}_-]+/gu) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    if (w.length < 2) continue;
    out.add([...w].slice(0, QUERY_TOKEN_MAX).join(""));
    if (out.size >= QUERY_TOKENS_MAX) break;
  }
  return [...out];
}

const clampLimit = (limit: number | undefined) =>
  limit === undefined || !Number.isFinite(limit)
    ? PRECEDENT_LIMIT_DEFAULT
    : Math.min(PRECEDENT_LIMIT_MAX, Math.max(1, Math.trunc(limit)));

/** Returns precedents valid at `at` (process first, then sector), ranked by token overlap, confidence, start, and id. */
export async function findPrecedents(
  db: Db | Tx,
  input: Parameters<PrecedentPort["find"]>[0],
): Promise<Precedent[]> {
  if (Number.isNaN(input.at.getTime())) throw badRequest("Invalid time", { field: "at" });
  if (input.processId !== null) {
    const [process] = await db
      .select({ id: processes.id })
      .from(processes)
      .where(
        and(
          eq(processes.id, input.processId),
          eq(processes.workspaceId, input.workspaceId),
          eq(processes.sectorId, input.sectorId),
        ),
      );
    if (!process) return [];
  }
  const tokens = precedentQueryTokens(input.query);
  const limit = clampLimit(input.limit);
  const tier = sql<number>`(case when ${memories.scope} = 'process' then 0 else 1 end)`;
  const baseQuery = db
    .select({
      id: memories.id,
      confidence: memories.confidence,
      kind: memories.kind,
      path: memories.path,
      processId: memories.processId,
      scope: memories.scope,
      sectorId: memories.sectorId,
      text: memories.text,
      validFrom: memories.validFrom,
      validUntil: memories.validUntil,
    })
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, input.workspaceId),
        eq(memories.sectorId, input.sectorId),
        input.processId === null
          ? eq(memories.scope, "sector")
          : or(
              eq(memories.scope, "sector"),
              and(eq(memories.scope, "process"), eq(memories.processId, input.processId)),
            ),
        validAtSql(input.at),
      ),
    )
    .orderBy(
      tier,
      desc(memories.confidence),
      desc(sql`coalesce(${memories.validFrom}, ${memories.createdAt})`),
      memories.id,
    );
  const rows = tokens.length ? await baseQuery : await baseQuery.limit(limit);
  if (!tokens.length) {
    return rows.map(({ scope: _scope, ...r }) => ({ ...r, sectorId: r.sectorId ?? input.sectorId }));
  }
  const scored: { row: (typeof rows)[number]; tier: number; score: number }[] = [];
  for (const row of rows) {
    const haystack = foldPrecedentText(`${row.text} ${row.path ?? ""}`);
    let score = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) score++;
    }
    if (score > 0) scored.push({ row, tier: row.scope === "process" ? 0 : 1, score });
  }
  scored.sort((a, b) => a.tier - b.tier || b.score - a.score);
  return scored.slice(0, limit).map(({ row: { scope: _scope, ...r } }) => ({
    ...r,
    sectorId: r.sectorId ?? input.sectorId,
  }));
}

export function precedentPort(db: Db): PrecedentPort {
  return { find: (input) => findPrecedents(db, input) };
}

const authorOf = (actor: ActorRef): Author =>
  actor.type === "agent" ? { type: "agent", id: actor.id, runId: null } : { type: "person", id: actor.id };

/** Transactional precedent writer; checks owner, writer, path, size, and `supersedes` in the caller's tx. */
export function memoryTxWriter(deps: { now: () => Date }): MemoryTxWriterPort<Tx> {
  return {
    async writePrecedent(tx, input: PrecedentWrite) {
      if (typeof input.text !== "string" || input.text.trim() === "")
        throw badRequest("Write the precedent", { field: "text" });
      if (utf8Bytes(input.text) > MEMORY_ITEM_MAX_BYTES) throw memoryTooBig();
      if (!MEMORY_KINDS.includes(input.kind)) throw badRequest("Unknown kind", { field: "kind" });
      let path: string | null = null;
      if (input.path !== null) {
        try {
          path = memoryFilePath(input.path);
        } catch (err) {
          if (err instanceof MemoryPathError)
            throw badRequest(`Invalid path: ${err.message}`, { field: "path" });
          throw err;
        }
      }
      const at = deps.now();
      const validFrom = input.validFrom ?? at;
      if (Number.isNaN(validFrom.getTime())) throw badRequest("Invalid time", { field: "validFrom" });
      const store = precedentStore(input);
      // Owner first (it proves the sector is the workspace's and the process the sector's), then the writer.
      await lockStoreOwner(tx, store);
      await requirePrecedentWriter(
        tx,
        input.workspaceId,
        input.sectorId,
        input.actor,
        input.requesterUserId ?? null,
      );
      const values: NewMemory = {
        workspaceId: input.workspaceId,
        agentId: null,
        ownerUserId: null,
        scope: store.scope,
        sectorId: input.sectorId,
        processId: input.processId,
        path,
        text: input.text,
        kind: input.kind,
        source: "precedent",
        verified: input.actor.type === "person",
        validFrom,
        origin: {
          by: { type: input.actor.type, id: input.actor.id },
          name: null,
          channel: null,
          at: at.toISOString(),
        },
      };
      const meta = {
        author: authorOf(input.actor),
        reason: "precedent",
        requesterUserId: input.requesterUserId ?? null,
      };
      const row = input.supersedes
        ? (await supersedeMemory(tx, at, input.supersedes, values, { ...meta, store, endsAt: validFrom }))
            .created
        : await createMemory(tx, at, values, meta);
      return { value: { memoryId: row.id }, afterCommit: async () => {} };
    },
  };
}
