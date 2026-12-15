// The memory review queue: a run's write with flag A doesn't count until a person approves it. Approving applies
// the operation through the single writer, with the base text as a precondition (if the item changed in the
// meantime, the review fails with `changed_since` and nothing changes). Rejecting only closes it.
import { can, type MemoryReviewResolution } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contentSha256 } from "@vanr/engine/memory";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  type Author,
  changeMemory,
  createMemory,
  lockStore,
  type MemoryRow,
  type Store,
  storeWhere,
  supersedeMemory,
} from "./agent-memory";
import { agentInWorkspace, requireActiveAgent } from "./agents";
import { canReadChannel, readableChannelsSql } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./http";

const { agents, channels, memoryReviews, memories, runs } = schema;
const ID_CHUNK = 10_000;
export type MemoryReviewRow = typeof memoryReviews.$inferSelect;
export type NewMemoryReview = Omit<
  typeof memoryReviews.$inferInsert,
  "id" | "status" | "createdAt" | "decidedAt" | "deciderUserId" | "note" | "resultMemoryId"
>;

export async function queueMemoryReview(deps: AppDeps, values: NewMemoryReview): Promise<MemoryReviewRow> {
  const [row] = await deps.db
    .insert(memoryReviews)
    .values({ ...values, id: newId("mrv"), createdAt: deps.now() })
    .returning();
  if (!row) throw new Error("memory review insert returned nothing");
  return row;
}

/** The channel of the review: explicit `channelId` first, else the channel of the run that queued it. */
async function reviewChannel(db: Db, row: MemoryReviewRow): Promise<string | null> {
  if (row.channelId) return row.channelId;
  const runId = row.runId ?? row.origin.runId ?? null;
  if (!runId) return null;
  const [run] = await db
    .select({ channelId: runs.channelId, sourceChannelId: runs.sourceChannelId })
    .from(runs)
    .where(eq(runs.id, runId));
  return run?.channelId ?? run?.sourceChannelId ?? null;
}

/** The scopes a review can hold. Precedent writes never queue one: their writer checks who writes up front. */
const REVIEW_SCOPES = ["agent", "person", "workspace"] as const;
const isReviewScope = (scope: string): scope is MemoryReviewRow["scope"] =>
  (REVIEW_SCOPES as readonly string[]).includes(scope);

/**
 * Who decides (strict D5-2 audience scoping):
 * - `person`: ONLY `ownerUserId` (hidden with 404 from everyone else, including admins).
 * - `workspace`: ONLY workspace admins (`manage_agents`) who can read the source channel if any.
 * - `agent`: agent editors (admins or the agent's owner) who can read the channel the run wrote from.
 * - any other scope (a `sector` or `process` row the table has no owner columns for): nobody, and it stays hidden.
 */
export async function canDecideReview(db: Db, me: WorkspaceMember, row: MemoryReviewRow): Promise<boolean> {
  if (row.workspaceId !== me.workspaceId) return false;
  if (!isReviewScope(row.scope)) return false;
  if (row.scope === "person") return row.ownerUserId === me.userId;
  if (row.scope === "workspace") {
    if (!can(me.role, "manage_agents")) return false;
    const channelId = await reviewChannel(db, row);
    return !channelId || canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId });
  }
  if (!can(me.role, "manage_agents")) {
    const agent = await agentInWorkspace(db, me.workspaceId, row.agentId);
    if (agent.ownerUserId !== me.userId) return false;
  }
  const channelId = await reviewChannel(db, row);
  return !channelId || canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId });
}

/**
 * The pending reviews this person decides (of one agent or of all).
 * Workspace-scoped reviews are opt-in (`includeWorkspace: true`) so legacy clients decoding only
 * `"agent" | "person"` never fail during rolling upgrades.
 */
export async function reviewsFor(
  db: Db,
  me: WorkspaceMember,
  agentId?: string,
  opts: { includeWorkspace?: boolean } = {},
): Promise<MemoryReviewRow[]> {
  const rows = await db
    .select()
    .from(memoryReviews)
    .where(
      and(
        eq(memoryReviews.workspaceId, me.workspaceId),
        eq(memoryReviews.status, "pending"),
        agentId ? eq(memoryReviews.agentId, agentId) : undefined,
        inArray(memoryReviews.scope, opts.includeWorkspace ? [...REVIEW_SCOPES] : ["agent", "person"]),
      ),
    )
    .orderBy(desc(memoryReviews.createdAt))
    .limit(300);
  if (rows.length === 0) return [];

  const managesAgents = can(me.role, "manage_agents");
  const ownedAgents = new Set<string>();
  if (!managesAgents) {
    const agentIds = [
      ...new Set(
        rows.filter((r) => r.workspaceId === me.workspaceId && r.scope === "agent").map((r) => r.agentId),
      ),
    ];
    for (let i = 0; i < agentIds.length; i += ID_CHUNK) {
      const found = await db
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, me.workspaceId),
            eq(agents.ownerUserId, me.userId),
            inArray(agents.id, agentIds.slice(i, i + ID_CHUNK)),
          ),
        );
      for (const a of found) ownedAgents.add(a.id);
    }
  }

  const needsChannelCheck = (row: MemoryReviewRow): boolean => {
    if (row.workspaceId !== me.workspaceId || !isReviewScope(row.scope) || row.scope === "person")
      return false;
    if (row.scope === "workspace") return managesAgents;
    return managesAgents || ownedAgents.has(row.agentId);
  };

  const runIds = new Set<string>();
  for (const row of rows) {
    if (!needsChannelCheck(row) || row.channelId) continue;
    const runId = row.runId ?? row.origin?.runId ?? null;
    if (runId) runIds.add(runId);
  }
  const channelByRun = new Map<string, string>();
  const uniqueRunIds = [...runIds];
  for (let i = 0; i < uniqueRunIds.length; i += ID_CHUNK) {
    const found = await db
      .select({
        id: runs.id,
        channelId: sql<string | null>`coalesce(${runs.channelId}, ${runs.sourceChannelId})`,
      })
      .from(runs)
      .where(inArray(runs.id, uniqueRunIds.slice(i, i + ID_CHUNK)));
    for (const r of found) {
      if (r.channelId) channelByRun.set(r.id, r.channelId);
    }
  }

  const effectiveChannel = (row: MemoryReviewRow): string | null => {
    if (row.channelId) return row.channelId;
    const runId = row.runId ?? row.origin?.runId ?? null;
    return runId ? (channelByRun.get(runId) ?? null) : null;
  };

  const channelIds = new Set<string>();
  for (const row of rows) {
    if (!needsChannelCheck(row)) continue;
    const channelId = effectiveChannel(row);
    if (channelId) channelIds.add(channelId);
  }
  const readableChannels = new Set<string>();
  const uniqueChannelIds = [...channelIds];
  for (let i = 0; i < uniqueChannelIds.length; i += ID_CHUNK) {
    const found = await db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          inArray(channels.id, uniqueChannelIds.slice(i, i + ID_CHUNK)),
          sql`${channels.id} in ${readableChannelsSql(me)}`,
        ),
      );
    for (const ch of found) readableChannels.add(ch.id);
  }

  const out: MemoryReviewRow[] = [];
  for (const row of rows) {
    if (row.workspaceId !== me.workspaceId || !isReviewScope(row.scope)) continue;
    if (row.scope === "person") {
      if (row.ownerUserId === me.userId) out.push(row);
      continue;
    }
    if (!needsChannelCheck(row)) continue;
    const channelId = effectiveChannel(row);
    if (!channelId || readableChannels.has(channelId)) out.push(row);
  }
  return out;
}

async function reviewFor(db: Db, me: WorkspaceMember, id: string): Promise<MemoryReviewRow> {
  const [row] = await db
    .select()
    .from(memoryReviews)
    .where(and(eq(memoryReviews.id, id), eq(memoryReviews.workspaceId, me.workspaceId)));
  if (!row) throw notFound("Review not found");
  if (!(await canDecideReview(db, me, row))) {
    // A person-store review doesn't even show for anyone else, nor one from a channel the person doesn't read, nor
    // one of a scope no review can hold.
    if (row.scope === "person" || !isReviewScope(row.scope)) throw notFound("Review not found");
    const channelId = await reviewChannel(db, row);
    if (
      channelId &&
      !(await canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId }))
    )
      throw notFound("Review not found");
    throw forbidden();
  }
  if (row.status !== "pending") throw conflict("memory_review.decided", "Already decided");
  return row;
}

async function close(
  db: Db,
  id: string,
  set: Partial<Pick<MemoryReviewRow, "status" | "note" | "resultMemoryId" | "deciderUserId" | "decidedAt">>,
) {
  const [row] = await db
    .update(memoryReviews)
    .set(set)
    .where(and(eq(memoryReviews.id, id), eq(memoryReviews.status, "pending")))
    .returning();
  if (!row) throw conflict("memory_review.decided", "Already decided");
  return row;
}

function storeOfReview(row: MemoryReviewRow): Store {
  if (row.scope === "person")
    return { scope: "person", workspaceId: row.workspaceId, userId: row.ownerUserId ?? "" };
  if (row.scope === "workspace") return { scope: "workspace", workspaceId: row.workspaceId };
  if (row.scope === "agent") return { scope: "agent", workspaceId: row.workspaceId, agentId: row.agentId };
  throw notFound("Review not found");
}

function isFromUntrusted(row: MemoryReviewRow): boolean {
  return (
    row.reasons.some((r) => r.flag === "A") ||
    (row.origin.untrusted !== undefined && row.origin.untrusted.length > 0)
  );
}

/**
 * Whether a memory row is still open (neither archived, superseded, already expired, nor canceled with an empty
 * window). Includes future-scheduled rows (`validFrom > at`) so contradictions detected against scheduled facts
 * can be cleanly resolved via `supersede` before they take effect.
 */
const isLiveAt = (
  m: Pick<MemoryRow, "archived" | "supersededBy" | "validFrom" | "validUntil"> | undefined,
  at: Date,
): boolean =>
  Boolean(
    m &&
      !m.archived &&
      m.supersededBy === null &&
      (m.validUntil === null || m.validUntil.getTime() > at.getTime()) &&
      !(m.validFrom !== null && m.validUntil !== null && m.validUntil.getTime() <= m.validFrom.getTime()),
  );

/** Applies the write the run asked for, as a version by the agent approved by who decided. */
async function apply(
  deps: AppDeps,
  row: MemoryReviewRow,
  me: WorkspaceMember,
  resolution?: MemoryReviewResolution,
): Promise<MemoryRow> {
  const at = deps.now();
  const author: Author = { type: "agent", id: row.agentId, runId: row.runId };
  const fromUntrusted = isFromUntrusted(row);
  const meta = {
    author,
    approvedByUserId: me.userId,
    reason: resolution ? `approved in review (${resolution})` : "approved in review",
  };
  const store = storeOfReview(row);
  const base = row.baseSha256 ?? undefined;
  // Backward-compatible: legacy create reviews stored the conflicting item's hash in `baseSha256` when `replaces` was unset.
  const conflictBase =
    row.conflictingBaseSha256 ??
    (row.op === "create" && !row.replaces ? (row.baseSha256 ?? undefined) : undefined);
  // The path the run read when it queued the change (null: the note had none): a move before approval, or a path
  // given to a note that had none, makes it change another file.
  const expectedPath = { expectedPath: row.path };

  // Acquire the store advisory lock BEFORE any `.for("update")` row lock so lock order is always
  // `agent -> store lock -> memory row lock` (matching `createMemory`, `changeMemory`, and `applyConsolidation`).
  await lockStore(deps.db, store);

  if (resolution === "keep_both" && row.path !== null && row.conflictingMemoryId) {
    const [conflicting] = await deps.db
      .select({
        path: memories.path,
        archived: memories.archived,
        supersededBy: memories.supersededBy,
        validFrom: memories.validFrom,
        validUntil: memories.validUntil,
      })
      .from(memories)
      .where(and(eq(memories.id, row.conflictingMemoryId), storeWhere(store)));
    if (conflicting && isLiveAt(conflicting, at) && conflicting.path === row.path) {
      throw conflict(
        "memory_review.same_path",
        "Cannot keep both memories at the same file path; choose supersede or reject instead",
      );
    }
  }

  if (resolution === "supersede") {
    if (!row.conflictingMemoryId) {
      throw badRequest("This review has no conflicting memory to supersede");
    }
    if (row.op === "create") {
      const conflictingId = row.conflictingMemoryId;
      const replacesId = row.replaces && row.replaces !== conflictingId ? row.replaces : null;
      return deps.db.transaction(async (inner) => {
        await lockStore(inner, store);
        let replacedRow: MemoryRow | undefined;
        if (replacesId) {
          const [found] = await inner
            .select()
            .from(memories)
            .where(and(eq(memories.id, replacesId), storeWhere(store)))
            .for("update");
          if (!found || !isLiveAt(found, at) || (base !== undefined && contentSha256(found.text) !== base)) {
            throw conflict("memory.changed", "The replaced memory changed since this review was queued");
          }
          replacedRow = found;
        }
        const { created } = await supersedeMemory(
          inner,
          at,
          conflictingId,
          {
            workspaceId: row.workspaceId,
            agentId: row.scope === "workspace" ? null : row.agentId,
            scope: row.scope,
            ownerUserId: row.scope === "person" ? row.ownerUserId : null,
            path: row.path,
            text: row.text,
            kind: row.kind,
            about: row.about,
            source: row.tool === "memory" ? "memory_tool" : "conversation",
            origin: row.origin,
            originMessageId: null,
            untrustedSource: fromUntrusted,
            verified: true,
            channelId: row.channelId ?? replacedRow?.channelId ?? undefined,
            validFrom: at,
          },
          { ...meta, expectedSha256: conflictBase, store },
        );
        if (replacedRow) {
          await changeMemory(
            inner,
            at,
            replacedRow.id,
            { archived: true, supersededBy: created.id },
            { ...meta, op: "archive", expectArchived: false, store },
          );
        }
        return created;
      });
    }
    if (row.op === "update" && row.memoryId) {
      const targetId = row.memoryId;
      const conflictingId = row.conflictingMemoryId;
      // Lock both rows in deterministic id order and verify ALL preconditions before performing EITHER write.
      return deps.db.transaction(async (inner) => {
        await lockStore(inner, store);
        const lockIds = [...new Set([targetId, conflictingId])].sort();
        const lockedRows = await inner
          .select()
          .from(memories)
          .where(and(inArray(memories.id, lockIds), storeWhere(store)))
          .orderBy(memories.id)
          .for("update");
        const byId = new Map(lockedRows.map((m) => [m.id, m]));
        const targetRow = byId.get(targetId);
        const conflictRow = byId.get(conflictingId);
        if (
          !targetRow ||
          !isLiveAt(targetRow, at) ||
          targetRow.path !== row.path ||
          (base !== undefined && contentSha256(targetRow.text) !== base)
        ) {
          throw conflict("memory.changed", "The target memory changed since this review was queued");
        }
        if (
          !conflictRow ||
          !isLiveAt(conflictRow, at) ||
          (conflictBase !== undefined && contentSha256(conflictRow.text) !== conflictBase)
        ) {
          throw conflict("memory.changed", "The conflicting memory changed since this review was queued");
        }
        await changeMemory(
          inner,
          at,
          conflictingId,
          { archived: true, supersededBy: targetId },
          { ...meta, op: "archive", expectArchived: false, expectedSha256: conflictBase, store },
        );
        return changeMemory(
          inner,
          at,
          targetId,
          { text: row.text, untrustedSource: fromUntrusted, verified: true },
          { ...meta, op: "update", expectArchived: false, expectedSha256: base, ...expectedPath, store },
        );
      });
    }
  }

  switch (row.op) {
    case "create": {
      return deps.db.transaction(async (inner) => {
        await lockStore(inner, store);
        // What replaces a lesson confined to its channel stays confined with it.
        const [replaced] = row.replaces
          ? await inner
              .select()
              .from(memories)
              .where(and(eq(memories.id, row.replaces), storeWhere(store)))
              .for("update")
          : [];
        if (row.replaces) {
          if (
            !replaced ||
            !isLiveAt(replaced, at) ||
            (base !== undefined && contentSha256(replaced.text) !== base)
          ) {
            throw conflict("memory.changed", "The replaced memory changed since this review was queued");
          }
        }
        const created = await createMemory(
          inner,
          at,
          {
            workspaceId: row.workspaceId,
            agentId: row.scope === "workspace" ? null : row.agentId,
            scope: row.scope,
            ownerUserId: row.scope === "person" ? row.ownerUserId : null,
            path: row.path,
            text: row.text,
            kind: row.kind,
            about: row.about,
            source: row.tool === "memory" ? "memory_tool" : "conversation",
            origin: row.origin,
            originMessageId: null,
            untrustedSource: fromUntrusted,
            verified: true,
            channelId: row.channelId ?? replaced?.channelId ?? null,
            replaces: row.replaces,
            validFrom: at,
          },
          meta,
        );
        if (replaced) {
          await changeMemory(
            inner,
            at,
            replaced.id,
            { archived: true, supersededBy: created.id },
            { ...meta, op: "archive", expectArchived: false, store },
          );
        }
        return created;
      });
    }
    case "update":
      return changeMemory(
        deps.db,
        at,
        row.memoryId ?? "",
        { text: row.text, untrustedSource: fromUntrusted },
        {
          ...meta,
          op: "update",
          expectedSha256: base,
          ...expectedPath,
          store,
        },
      );
    case "archive":
      return changeMemory(
        deps.db,
        at,
        row.memoryId ?? "",
        { archived: true },
        {
          ...meta,
          op: "archive",
          expectedSha256: base,
          ...expectedPath,
          store,
        },
      );
    case "rename":
      return changeMemory(
        deps.db,
        at,
        row.memoryId ?? "",
        { path: row.newPath },
        {
          ...meta,
          op: "rename",
          expectedSha256: base,
          ...expectedPath,
          store,
        },
      );
    default: {
      const _never: never = row.op;
      return _never;
    }
  }
}

/**
 * Approving locks the request (`FOR UPDATE`), applies it (including atomic supersession when resolving a
 * contradiction) and closes it in the same transaction: two clicks, or approving and rejecting at the same
 * time, apply at most once, and a crash in the middle doesn't leave the memory written with the request still
 * pending.
 */
export async function approveReview(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  resolution?: MemoryReviewResolution,
): Promise<MemoryReviewRow> {
  await reviewFor(deps.db, me, id);
  const out = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(memoryReviews)
      .where(and(eq(memoryReviews.id, id), eq(memoryReviews.status, "pending")))
      .for("update");
    if (!row) throw conflict("memory_review.decided", "Already decided");
    // Approving writes into the agent's store, which is read-only once it is archived (rejecting stays open).
    if (row.scope === "agent") {
      const [agent] = await tx
        .select({ archivedAt: schema.agents.archivedAt })
        .from(schema.agents)
        .where(eq(schema.agents.id, row.agentId))
        .for("share");
      if (agent) requireActiveAgent(agent);
    }
    const effectiveResolution =
      resolution ?? (row.reason === "contradiction" && row.conflictingMemoryId ? "supersede" : undefined);
    try {
      // Each write of the writer is a nested transaction (a savepoint): if it fails, only it rolls back.
      const mem = await apply({ ...deps, db: tx }, row, me, effectiveResolution);
      return close(tx, row.id, {
        status: "approved",
        note: effectiveResolution ?? row.note,
        resultMemoryId: mem.id,
        deciderUserId: me.userId,
        decidedAt: deps.now(),
      });
    } catch (err) {
      if (err instanceof HttpError && (err.code === "memory.changed" || err.code === "not_found")) {
        await close(tx, row.id, {
          status: "failed",
          note: "changed_since",
          deciderUserId: me.userId,
          decidedAt: deps.now(),
        });
        return null;
      }
      throw err;
    }
  });
  if (!out)
    throw conflict("memory_review.changed", "The memory changed since the agent asked; nothing was applied");
  return out;
}

export async function rejectReview(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  note: string | null,
): Promise<MemoryReviewRow> {
  const row = await reviewFor(deps.db, me, id);
  // Waits for an approval in progress (which locks the request) and only rejects what is still pending.
  return deps.db.transaction(async (tx) => {
    const [pending] = await tx
      .select({ id: memoryReviews.id })
      .from(memoryReviews)
      .where(and(eq(memoryReviews.id, row.id), eq(memoryReviews.status, "pending")))
      .for("update");
    if (!pending) throw conflict("memory_review.decided", "Already decided");
    return close(tx, row.id, {
      status: "rejected",
      note,
      deciderUserId: me.userId,
      decidedAt: deps.now(),
    });
  });
}
