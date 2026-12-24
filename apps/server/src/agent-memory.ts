// Single writer of the agents' instructions and memory. Every path that changes an instruction or a
// memory item goes through here and records an immutable version: who, when, run and reason. Going
// back to a version means recording another one with its text. Nothing here deletes or edits a version.
//
// The sector and process stores hold precedents: past decisions a sector's work reads back. Their owner (the
// sector, and the process inside it) is locked and checked on every write, an archived owner takes no write,
// and two processes of one sector are two stores, so each may keep its own `pricing/discount.md`.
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
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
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
} from "@vanr/engine/memory";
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
import { readableChannelsSql } from "./channels";
import { isUniqueViolation } from "./db-errors";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./http";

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

/** Who made the change. An agent carries the run, which goes into the version. */
export type Author =
  | { type: "person"; id: string }
  | { type: "agent"; id: string; runId: string | null }
  | { type: "system" };

const authorCols = (a: Author) => ({
  authorKind: a.type,
  authorId: a.type === "system" ? null : a.id,
});

/**
 * Locks the agent's row against an archive until the transaction ends (FOR SHARE) and refuses an archived agent
 * with 409 agent.archived. The archive (`archiveAgent`) takes the same row FOR UPDATE, so a write that passed this
 * lands before the archive, and one that comes after it is refused. Every write to an agent's own state that the
 * HTTP guard can't see goes through here: its memory store, a decision on its approval, its environment tool.
 */
export async function lockActiveAgent(tx: Db | Tx, agentId: string): Promise<void> {
  const [row] = await tx
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, agentId))
    .for("share");
  if (!row) throw notFound("Agent not found");
  if (row.archivedAt) throw conflict("agent.archived", "This agent was archived");
}

// ---- instructions ----

type InstructionSource = InstructionVersionRow["source"];

async function nextInstructionSeq(tx: Tx, agentId: string): Promise<number> {
  const [row] = await tx
    .select({ seq: max(instructionVersions.seq) })
    .from(instructionVersions)
    .where(eq(instructionVersions.agentId, agentId));
  return (row?.seq ?? 0) + 1;
}

/** First version of a new agent (the text it was created with). */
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
  /** Only replaces when the current text is this one (proposal, undo, redo). */
  expected?: string;
  proposalId?: string | null;
  restoredFromSeq?: number | null;
}

/**
 * Replaces the instructions and records the version, in a transaction with the agent locked (two writes
 * at once never take the same number). Returns null when `expected` doesn't match the current text. A text
 * equal to the current one records no version (`changed: false`).
 */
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
    // Every write of the instructions comes here (edit, restore, an accepted proposal): an archived agent's stay.
    if (row.archivedAt) throw conflict("agent.archived", "This agent was archived");
    if (w.expected !== undefined && row.instructions !== w.expected) return null;
    if (row.instructions === w.text) return { changed: false, version: null };
    let seq = await nextInstructionSeq(tx, row.id);
    // An agent from before the history: the starting version keeps the text that was already there.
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

// ---- memory ----

/**
 * One of the three stores the memory tool shows. An agent's store read from a run (`seenFrom`, the run's channel)
 * leaves out the lessons confined to another channel; without `seenFrom` it is the whole store (its room, its
 * history).
 */
export type Store =
  | { scope: "agent"; workspaceId: string; agentId: string; seenFrom?: string | null }
  | { scope: "person"; workspaceId: string; userId: string }
  | { scope: "workspace"; workspaceId: string };

/**
 * A precedent store: a sector's holds its own precedents, never its processes'; a process's holds only that
 * process's.
 */
export type PrecedentStore =
  | { scope: "sector"; workspaceId: string; sectorId: string }
  | { scope: "process"; workspaceId: string; sectorId: string; processId: string };

/** Any store: the writer's functions take every one of them. */
export type MemoryStore = Store | PrecedentStore;

export type PrecedentScope = Extract<MemoryRow["scope"], "process" | "sector">;

export const isPrecedentScope = (scope: MemoryRow["scope"]): scope is PrecedentScope =>
  scope === "sector" || scope === "process";

/** The store of a sector's precedents (no process) or of one of its processes. */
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

/** The memories a run in `channelId` uses: the unconfined ones and those confined to that very channel. */
export const usableIn = (channelId: string | null): SQL =>
  (channelId
    ? or(isNull(memories.channelId), eq(memories.channelId, channelId))
    : isNull(memories.channelId)) as SQL;

/** The memories a person sees: the unconfined ones and those confined to a channel they read. */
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

/**
 * Active right now: not archived, valid-time start reached (null means valid since creation without clock-skew
 * sensitivity), and valid-time end still in the future (or open).
 */
export const activeAtSql = (at: Date): SQL =>
  and(
    eq(memories.archived, false),
    or(isNull(memories.validFrom), lte(memories.validFrom, at)),
    or(isNull(memories.validUntil), gt(memories.validUntil, at)),
  ) as SQL;

/** Pure valid-time window at `asOf` without inspecting the current `archived` flag. */
const validWindowSql = (asOf: Date): SQL =>
  and(
    or(
      and(isNotNull(memories.validFrom), lte(memories.validFrom, asOf)),
      and(isNull(memories.validFrom), lte(memories.createdAt, asOf)),
    ),
    or(isNull(memories.validUntil), gt(memories.validUntil, asOf)),
  ) as SQL;

/**
 * Valid-time window at an explicit historical point `asOf`: `coalesce(valid_from, created_at) <= asOf` and
 * `valid_until is null or valid_until > asOf`. Superseded/expired rows remain queryable before their `valid_until`.
 */
export const validAtSql = (asOf: Date): SQL =>
  and(validWindowSql(asOf), or(eq(memories.archived, false), isNotNull(memories.validUntil))) as SQL;

/** Exact channel-visibility predicate for contradiction matching (never crosses private/public boundaries). */
export const exactChannelSql = (channelId: string | null): SQL =>
  (channelId === null ? isNull(memories.channelId) : eq(memories.channelId, channelId)) as SQL;

/**
 * Computes valid-time bounds when archiving or superseding a memory at `at`:
 * - Ends active items at `min(row.validUntil ?? at, at)` while preserving already-expired timestamps.
 * - When archived before or at the instant validity begins (`at <= validFrom`), cancels the window as
 *   an empty half-open interval (`validUntil = validFrom`, i.e. `[validFrom, validFrom)`) so the row
 *   is excluded at every historical `asOf` timestamp while remaining valid under `memories_valid_window_chk`.
 */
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

/**
 * Bitemporal query: valid-time (`asOf` over `valid_from`..`valid_until`) combined with recorded-time
 * (`recordedAt` over immutable `memory_versions.created_at`). When `recordedAt` is given, current `archived`,
 * current `validFrom`/`validUntil`, and current `updatedAt` are NOT used to pre-filter or truncate candidates:
 * historical state (including historical validity bounds) is reconstructed first from the version recorded by
 * `recordedAt`, then filtered by `asOf` (or historical `archived`), sorted by `(pinned DESC, historical updatedAt DESC)`,
 * and sliced to `limit`.
 */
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

  // Recorded-time query: never pre-filter by current `archived`, current `validFrom`/`validUntil`, or pre-limit by current `updatedAt`.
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
      // Every bitemporal-aware writer always persists a non-null `valid_from` on `memory_versions`
      // (`row.validFrom ?? row.createdAt`). A version with `valid_from IS NULL` came from a legacy
      // rolling-upgrade writer that omitted validity columns, so walk back to the latest version
      // with non-null `valid_from` instead of misreading NULL as clearing `valid_until`.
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

/** Raised inside a locked memory transaction when a concurrent conflicting active memory is found. */
export class MemoryContradictionError extends Error {
  constructor(readonly conflict: { memory: MemoryRow; detail: string }) {
    super(`Contradicts active memory ${conflict.memory.id}: ${conflict.detail}`);
    this.name = "MemoryContradictionError";
  }
}

const CONTRADICTION_SCAN_BATCH = 250;

/**
 * Checks ALL non-archived, non-expired memories with overlapping validity windows inside the exact same
 * store and channel visibility for a contradiction with the candidate, paginating keyset batches until
 * candidates are exhausted. Returns the newest conflicting memory, or null when none conflicts.
 */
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

  // Overlap with candidate's validity [at, target.validUntil): includes active rows and any newly committed
  // or scheduled non-archived row whose validFrom starts before candidate expires.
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

/** The store a row belongs to. A missing owner id matches no row (the schema's CHECK keeps them set). */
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

/**
 * Locks the sector (and the process) of a precedent store against an archive until the transaction ends (FOR
 * SHARE), after checking they belong to the store's workspace and are not archived. 404 for an owner of another
 * workspace or sector, 409 for an archived one.
 */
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

/**
 * Locks what owns the store before any write to it: the agent (refusing an archived one), or the sector and the
 * process of a precedent store. The person's and the workspace's stores have no owner row to lock. Always taken
 * BEFORE the store's advisory lock and any memory row lock (`owner -> store lock -> memory row`).
 */
export async function lockStoreOwner(tx: Db | Tx, store: MemoryStore): Promise<void> {
  if (store.scope === "agent") return lockActiveAgent(tx, store.agentId);
  if (store.scope === "sector" || store.scope === "process") return lockActivePrecedentOwner(tx, store);
}

const memoryTooBig = () =>
  new HttpError(413, "memory.too_big", `A memory holds up to ${MEMORY_ITEM_MAX_BYTES} bytes`);
const memoryExists = (path: string) => conflict("memory.exists", `The file ${path} already exists`, { path });
const memoryChanged = () => conflict("memory.changed", "The memory changed since you opened it", {});

/** A valid-time window `[start, until)`, `until` null for an open end. */
interface ValidWindow {
  start: Date;
  until: Date | null;
}

/**
 * The time a row is in force: from `coalesce(validFrom, createdAt)` to `validUntil`, as `validAtSql` reads it. Null
 * when it is never in force: an empty window (canceled before it started) or archived with no end.
 */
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

/** Whether `next` holds an instant `prev` doesn't (null: in force at no instant). */
function windowGrows(prev: ValidWindow | null, next: ValidWindow | null): boolean {
  if (next === null) return false;
  if (prev === null) return true;
  if (next.start.getTime() < prev.start.getTime()) return true;
  if (next.until === null) return prev.until !== null;
  return prev.until !== null && next.until.getTime() > prev.until.getTime();
}

const rowStart = sql`coalesce(${memories.validFrom}, ${memories.createdAt})`;

/**
 * One precedent per path at any instant: refuses (409 memory.exists) when another row of the store at `path` is in
 * force at some instant of `window`. Called under the store lock. The partial unique index sees only unarchived rows,
 * and a superseded precedent whose successor starts later is archived but still in force until then.
 */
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

/**
 * What no change to a precedent may do, checked against the row it changes: a superseded precedent keeps the text,
 * path, archive and window it was recorded with (the successor's start is its end), and an archived one takes no
 * validity edit (a window reopened on an archived row would put it back in `find`).
 */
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
  /**
   * The person an agent's precedent write stands on (S7): checked as the writer, never recorded as an approval.
   * Without it, an agent's change stands on `approvedByUserId`.
   */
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
    // Always record a non-null `valid_from` on bitemporal-aware versions (`row.validFrom ?? row.createdAt`)
    // so `memoriesAt` can unambiguously tell legacy rolling-upgrade versions (`valid_from IS NULL`) apart
    // from intentional clears of `valid_until` to unbounded (`valid_from IS NOT NULL, valid_until IS NULL`).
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

/**
 * Acquires the store-wide advisory transaction lock (`pg_advisory_xact_lock`).
 * Always acquire BEFORE any `memories` row `.for("update")` lock so concurrent transactions
 * maintain a single lock order (`owner -> store lock -> memory row`, see `lockStoreOwner`).
 */
export async function lockStore(tx: Db | Tx, store: MemoryStore): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${storeKey(store)}))`);
}

/**
 * Is there room for one more non-archived, non-expired item in the store? Locks the store until the end of
 * the transaction (`pg_advisory_xact_lock`); counts scheduled future items toward the quota as well.
 */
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

/** Creates an item (with its origin, required) and version 1. */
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
      // An archived agent's (or sector's, or process's) store is read-only: a lesson, a remembered fact, a
      // precedent or an undo don't land in it.
      await lockStoreOwner(tx, store);
      await ensureRoom(tx, store, at);
      // Re-run contradiction detection under the store advisory lock using lock-time `now` so two concurrent
      // conflicting creates cannot both commit as active without queuing a contradiction review.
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
      // If a past-validUntil named item still has archived=false, retire it before inserting at the same path
      // so the rolling-upgrade-safe partial unique index (`archived = false`) never collides with expired rows.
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

/**
 * Changes an item and records the version. `expectedSha256` is the precondition against a concurrent
 * write: the current text must have that hash (otherwise `memory.changed`). `expectArchived` checks the
 * state before (undo of `memory_recorded`). An item from before the history gets the starting version.
 */
export async function changeMemory(
  db: Db | Tx,
  at: Date,
  id: string,
  change: MemoryChange,
  meta: VersionMeta & {
    op: MemoryVersionRow["op"];
    expectedSha256?: string;
    expectArchived?: boolean;
    /**
     * The path the caller saw (a move in between changes another file than the one it meant). `null`: it had no
     * path (a remembered note) and must still have none; omitted: not checked.
     */
    expectedPath?: string | null;
    /** Only the right store (the agent's tool doesn't change an item of another store). */
    store?: MemoryStore;
    /** Re-check contradictions under the store advisory lock before committing text changes. */
    checkContradiction?: boolean;
    /** Clock evaluated under the lock for contradiction checks when set. */
    now?: () => Date;
    /** Where an archive ends the item's validity (default `at`): a supersession ends it at the successor's start. */
    endsAt?: Date;
    /**
     * Process mutations always pass `editorUserId` and `verified` alongside an explicit `text`. When `text`
     * repeats the locked row, treat it as a no-op: drop `text`, `editorUserId` and `verified` instead of
     * rewriting them. Other callers keep them (e.g. a review approval verifying unchanged text).
     */
    dropNoopText?: boolean;
  },
): Promise<MemoryRow> {
  if (change.text !== undefined && utf8Bytes(change.text) > MEMORY_ITEM_MAX_BYTES) throw memoryTooBig();
  const needsStoreLock =
    Boolean(meta.checkContradiction) || change.archived === false || change.validUntil !== undefined;
  try {
    return await db.transaction(async (tx) => {
      // Keep the same lock order as `createMemory`, `supersedeMemory`, and `applyConsolidation`
      // (`agent -> store advisory lock -> row`) whenever a contradiction check or quota check may run.
      // A precedent store always takes its owner and store locks first: every change to it is serialized, and an
      // archived sector or process takes none.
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
        // Who writes a precedent is read here, with its rows locked, in the writer's order (owner, writer, store):
        // a lead demoted or an admin removed after the route's check takes no write.
        if (
          (candidateStore.scope === "sector" || candidateStore.scope === "process") &&
          meta.author.type !== "system"
        )
          await requirePrecedentWriter(
            tx,
            candidateStore.workspaceId,
            candidateStore.sectorId,
            { type: meta.author.type, id: meta.author.id },
            // An agent's change stands on the person who asked for it, or else on the one who approved it.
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
        // Compute archive validity closure from the locked row so `asOf`/`recordedAt` queries after archiving
        // never return the archived note and `memories_valid_window_chk` always holds.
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
        // Restoring a deleted, expired, or canceled-before-start (`validUntil === validFrom`) note clears
        // its closed `validUntil` so it becomes active (or scheduled) again and satisfies `memories_valid_window_chk`.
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
      // Coming back from the archive (unarchive, restore, redo) OR reactivating an expired note
      // (`validUntil <= at` -> null or future) takes a place in the store and must respect the quota.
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
      // Pinning is not a content change: it doesn't become a version. Validity edits ARE versioned so
      // recorded-time (`recordedAt`) queries reconstruct the exact validity window known at that point.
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

/** Restore = write again: the chosen version comes back as a new version (text, path and archived). */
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

/**
 * Atomically supersedes `oldId` with a new memory in one transaction (append-only, never hard-deleting).
 * Sets `archived = true`, `validUntil = at`, and `supersededBy = created.id` on the old row so old binaries
 * and partial unique path indexes stay conflict-free during rolling upgrades, while bitemporal `asOf` reads
 * before `at` still return the superseded fact.
 */
export async function supersedeMemory(
  db: Db | Tx,
  at: Date,
  oldId: string,
  values: NewMemory,
  meta: VersionMeta & {
    expectedSha256?: string;
    expectedPath?: string | null;
    store?: MemoryStore;
    /**
     * When the old item stops being valid (a precedent's successor starts at its own `validFrom`, which may be
     * past or future). Omitted: at `at`. It must not come before the old item's start.
     */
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
    // Release any path slot first while checking preconditions and recording the archive version on the old row:
    // `changeMemory` closes its window at `endsAt` (or `at`) with `archiveValidityPatch` from the locked row.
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
    // Attach the foreign-key lineage link now that `created` exists (no text/path/archived change, so no extra version).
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

/** Active items of the store without the text: path (null for a short note) and size, to list folders. */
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

/** Active items with a path inside the folder (an empty `dir` doesn't do: deleting the whole store doesn't exist). */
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

/** Short note from `remember` by id (in the tree, `remembered/<id>.md`). */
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

/**
 * Memory files the run sees, for the list in the prompt: the ones in the agent's store and in the
 * workspace's (up to 50 per store, with the size) and how many are in the store of the person who started
 * the run.
 */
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
      // Only the count: the name of a file about the person already says something about them, and the prompt
      // stays in the context even if someone else joins the conversation. Reading through the memory tool ties the run to them.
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

/**
 * The memory part of the prompt: the short notes in the agent's store (up to 30, pinned and most used
 * first; the ones from an untrusted source marked) and the list of files in the stores the run sees.
 * The body of the files comes on demand through the memory tool. A lesson confined to another channel than
 * the run's stays out.
 */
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

// ---- precedents (sector and process stores) ----

/**
 * A file path inside a store (`clients/acme.md`), relative, by the memory tool's rules: simple segments, no `..`,
 * no control bytes, no backslash or `%`, bounded depth and length. It never names `remembered/` (the tree's place
 * for short notes). Throws `MemoryPathError`.
 */
export function memoryFilePath(raw: string): string {
  const p = parseMemoryPath(`${MEMORY_ROOT}/workspace/${raw}`);
  if (p.kind !== "store" || p.path === "" || p.path.startsWith("remembered/"))
    throw new MemoryPathError("pick a file name");
  return p.path;
}

/** What a member may do with a sector's precedents (and its processes'). */
export interface PrecedentAccess {
  /** A workspace admin or a member of the sector. */
  read: boolean;
  /** A workspace admin or the sector's lead. */
  manage: boolean;
}

const MANAGE_PRECEDENTS = "configure";

/** Null when the sector is not the workspace's. */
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

/**
 * Whether `actor` may write the sector's precedents, read in `tx` with the rows locked (FOR SHARE) so a demotion,
 * removal or archive waits for the write: a person who is a workspace admin or the sector's lead; an active agent of
 * the workspace only for the person who asked it (`requesterUserId`), with that person's authority. An agent with
 * no requester (a routine, a run nobody asked for) writes none.
 */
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
  // Lock the workspace row before `members` in the same order as `members.ts#lockedRoles` (`workspaces -> members`):
  // inserting `memory_versions` takes a FK KEY SHARE on `workspaces`, so taking `members` first deadlocks with
  // role changes and removals; `no key update` keeps a stream of writes from starving `for("update")`.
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

/**
 * Full Unicode NFKC case-fold used identically on query tokens and stored text/paths so search answers the same
 * across Postgres 17, Postgres 18, PGlite and `C`-locale databases while keeping Turkish dotless `ı` distinct.
 */
export const foldPrecedentText = (text: string): string =>
  text
    .normalize("NFKC")
    .split("ı")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join("ı")
    .normalize("NFKC")
    .replaceAll("ς", "σ");

/** The words a precedent search matches: NFKC full-case-folded, distinct, at least 2 characters, at most 16. */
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

/**
 * Precedents valid at `at` (valid time: `coalesce(validFrom, createdAt) <= at < validUntil`, so a superseded
 * precedent still answers for the time it was in force), the process's first and then the sector's. Never another
 * process's, another sector's or another store's. With words in `query`, only precedents whose text or path holds
 * at least one, ranked by how many; ties go to confidence, then the newest start, then the id.
 */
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
    // A process of another sector or workspace: nothing, not even the sector's.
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
  // Fold stored text and path with the exact same function used on query tokens; preserve SQL tie-breaker order.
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

/** The precedent search (`PrecedentPort`). */
export function precedentPort(db: Db): PrecedentPort {
  return { find: (input) => findPrecedents(db, input) };
}

const authorOf = (actor: ActorRef): Author =>
  actor.type === "agent" ? { type: "agent", id: actor.id, runId: null } : { type: "person", id: actor.id };

/**
 * Writes sector and process precedents inside the caller's transaction (`MemoryTxWriterPort`): every row (the
 * item, the superseded item, their versions) is written in `tx`, so a rollback leaves none. It checks the owner
 * (the sector of the workspace, the process of that sector, neither archived), the writer (see
 * `requirePrecedentWriter`), the path, the size and the text. `supersedes` must name a live item of the very same
 * store: it ends at the new precedent's `validFrom` (or now) and links to it. Nothing waits for the commit yet, so
 * `afterCommit` does nothing.
 */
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
