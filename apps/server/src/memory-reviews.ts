// The memory review queue: a run's write with flag A doesn't count until a person approves it. Approving applies
// the operation through the single writer, with the base text as a precondition (if the item changed in the
// meantime, the review fails with `changed_since` and nothing changes). Rejecting only closes it.
import { can, type MemoryReviewResolution } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq } from "drizzle-orm";
import {
  type Author,
  changeMemory,
  createMemory,
  type MemoryRow,
  type Store,
  supersedeMemory,
} from "./agent-memory";
import { agentInWorkspace, requireActiveAgent } from "./agents";
import { canReadChannel } from "./channels";
import type { AppDeps, WorkspaceMember } from "./context";
import { badRequest, conflict, forbidden, HttpError, notFound } from "./http";

const { memoryReviews, memories, runs } = schema;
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

/**
 * Who decides (strict D5-2 audience scoping):
 * - `person`: ONLY `ownerUserId` (hidden with 404 from everyone else, including admins).
 * - `workspace`: ONLY workspace admins (`manage_agents`) who can read the source channel if any.
 * - `agent`: agent editors (admins or the agent's owner) who can read the channel the run wrote from.
 */
export async function canDecideReview(db: Db, me: WorkspaceMember, row: MemoryReviewRow): Promise<boolean> {
  if (row.workspaceId !== me.workspaceId) return false;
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

/** The pending reviews this person decides (of one agent or of all). */
export async function reviewsFor(db: Db, me: WorkspaceMember, agentId?: string): Promise<MemoryReviewRow[]> {
  const rows = await db
    .select()
    .from(memoryReviews)
    .where(
      and(
        eq(memoryReviews.workspaceId, me.workspaceId),
        eq(memoryReviews.status, "pending"),
        agentId ? eq(memoryReviews.agentId, agentId) : undefined,
      ),
    )
    .orderBy(desc(memoryReviews.createdAt))
    .limit(300);
  const out: MemoryReviewRow[] = [];
  for (const r of rows) if (await canDecideReview(db, me, r)) out.push(r);
  return out;
}

async function reviewFor(db: Db, me: WorkspaceMember, id: string): Promise<MemoryReviewRow> {
  const [row] = await db
    .select()
    .from(memoryReviews)
    .where(and(eq(memoryReviews.id, id), eq(memoryReviews.workspaceId, me.workspaceId)));
  if (!row) throw notFound("Review not found");
  if (!(await canDecideReview(db, me, row))) {
    // A person-store review doesn't even show for anyone else, nor one from a channel the person doesn't read.
    if (row.scope === "person") throw notFound("Review not found");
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
  return { scope: "agent", workspaceId: row.workspaceId, agentId: row.agentId };
}

function isFromUntrusted(row: MemoryReviewRow): boolean {
  return (
    row.reasons.some((r) => r.flag === "A") ||
    (row.origin.untrusted !== undefined && row.origin.untrusted.length > 0)
  );
}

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
  // The path the run read when it queued the change (null: the note had none): a move before approval, or a path
  // given to a note that had none, makes it change another file.
  const expectedPath = { expectedPath: row.path };

  if (resolution === "supersede") {
    if (!row.conflictingMemoryId) {
      throw badRequest("This review has no conflicting memory to supersede");
    }
    if (row.op === "create") {
      const { created } = await supersedeMemory(
        deps.db,
        at,
        row.conflictingMemoryId,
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
          channelId: row.channelId ?? undefined,
          validFrom: at,
        },
        { ...meta, expectedSha256: base, store },
      );
      return created;
    }
    if (row.op === "update" && row.memoryId) {
      const targetId = row.memoryId;
      const conflictingId = row.conflictingMemoryId;
      // Run both writes inside one savepoint so a failed precondition on either rolls back both atomically.
      return deps.db.transaction(async (inner) => {
        const [conflictRow] = await inner
          .select({ validUntil: memories.validUntil, supersededBy: memories.supersededBy })
          .from(memories)
          .where(eq(memories.id, conflictingId))
          .for("update");
        if (
          !conflictRow ||
          conflictRow.supersededBy !== null ||
          (conflictRow.validUntil !== null && conflictRow.validUntil.getTime() <= at.getTime())
        ) {
          throw conflict("memory.changed", "The conflicting memory changed since this review was queued");
        }
        await changeMemory(
          inner,
          at,
          conflictingId,
          { archived: true, validUntil: at, supersededBy: targetId },
          { ...meta, op: "archive", expectArchived: false, store },
        );
        return changeMemory(
          inner,
          at,
          targetId,
          { text: row.text, untrustedSource: fromUntrusted, verified: true },
          { ...meta, op: "update", expectedSha256: base, ...expectedPath, store },
        );
      });
    }
  }

  switch (row.op) {
    case "create": {
      // What replaces a lesson confined to its channel stays confined with it.
      const [replaced] = row.replaces
        ? await deps.db
            .select({ channelId: memories.channelId })
            .from(memories)
            .where(eq(memories.id, row.replaces))
        : [];
      const created = await createMemory(
        deps.db,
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
      if (row.replaces) {
        await changeMemory(
          deps.db,
          at,
          row.replaces,
          { archived: true, validUntil: at, supersededBy: created.id },
          { ...meta, op: "archive", store },
        ).catch(() => undefined);
      }
      return created;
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
        { archived: true, validUntil: at },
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
