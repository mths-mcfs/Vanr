// The decision queue: every item that waits for a person, whatever produced it, read and resolved in one place.
//
// Who sees and who resolves:
// - `action_approval`: the approval decides, as on its own card (control.ts): the agent's owner, or whoever has
//   `manage_agents` once the owner left; others see it only when they read its channel.
// - An item of a sector: its members see it; its leads and workspace admins (`configure`) resolve it.
// - An item with no sector: every member sees it; workspace admins resolve it.
//
// Resolving is one transaction under the item's row lock: the wiki page and the precedent the person chose to
// write, the item's new status and, for an item of a process run, the `process.decision_resolved` wake intent
// in `domain_events`. The run is woken from that row by the event relay, so a crash after the commit loses
// nothing. Whatever must wait for the commit (search index, live editors) runs after it.
import {
  type ActorRef,
  can,
  type DecisionItem,
  type DecisionKind,
  type DecisionResolution,
  type MemoryKind,
  type MemoryTxWriterPort,
  type SectorMemberRole,
  type WikiDocKind,
  type WikiTxWriterPort,
} from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, sql } from "drizzle-orm";
import { lockActiveAgent } from "../agent-memory";
import { canReadChannel } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import {
  type ApprovalRow,
  approvalInWorkspace,
  canDecideFor,
  ownersOf,
  publishApproval,
  recordDecision,
  trailEntry,
} from "../control";
import { badRequest, conflict, forbidden, notFound } from "../http";
import { log } from "../logger";
import { actorName } from "../messages";
import { approvalStatus, type DecisionInput, type DecisionRow, toDecisionItem } from "./projectors";

const { approvals, decisionItems, processRuns, processRunSteps, sectorMembers } = schema;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The writers a resolution composes in its transaction; the server binds the wiki's and memory's. */
export interface DecisionPorts {
  wiki: WikiTxWriterPort<Tx>;
  memory: MemoryTxWriterPort<Tx>;
}

/** The wake intent of a process run waiting on an item. */
export const DECISION_RESOLVED = "process.decision_resolved";

const alreadyResolved = () => conflict("decision.already_resolved", "Already decided");

// ---- queueing ----

/**
 * Queues an item in the caller's transaction. A producer that retries while its item is open (same
 * `dedupeKey`, or the same approval) gets the open item back with `queued: false`.
 */
export async function enqueueDecision(
  tx: Db | Tx,
  input: DecisionInput,
): Promise<{ row: DecisionRow; queued: boolean }> {
  const [row] = await tx
    .insert(decisionItems)
    .values({
      id: newId("dec"),
      workspaceId: input.workspaceId,
      sectorId: input.sectorId ?? null,
      processRunId: input.processRunId ?? null,
      kind: input.kind,
      title: input.title,
      summary: input.summary ?? "",
      effect: input.effect ?? null,
      subjectKind: input.subjectKind ?? null,
      subjectId: input.subjectId ?? null,
      approvalId: input.approvalId ?? null,
      payload: input.payload ?? {},
      dedupeKey: input.dedupeKey ?? null,
      dueAt: input.dueAt ?? null,
      createdBy: input.createdBy ?? null,
    })
    .onConflictDoNothing()
    .returning();
  if (row) return { row, queued: true };
  const [open] = await tx
    .select()
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, input.workspaceId),
        input.approvalId
          ? eq(decisionItems.approvalId, input.approvalId)
          : and(eq(decisionItems.dedupeKey, input.dedupeKey ?? ""), eq(decisionItems.status, "pending")),
      ),
    )
    .limit(1);
  // The open item was resolved between the insert and this read: the producer retries and queues a new one.
  if (!open) throw conflict("decision.changed", "The item changed while it was queued; try again");
  return { row: open, queued: false };
}

// ---- who sees, who resolves ----

/** The viewer's sector roles in the workspace. */
async function sectorRoles(db: Db, me: WorkspaceMember): Promise<Map<string, SectorMemberRole>> {
  const rows = await db
    .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
    .from(sectorMembers)
    .where(and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)));
  return new Map(rows.map((r) => [r.sectorId, r.role]));
}

/** Whether the viewer may read the sector's items and coverage. */
export async function seesSector(db: Db, me: WorkspaceMember, sectorId: string): Promise<boolean> {
  if (can(me.role, "configure")) return true;
  return (await sectorRoles(db, me)).has(sectorId);
}

const mayResolve = (me: WorkspaceMember, roles: Map<string, SectorMemberRole>, row: DecisionRow) =>
  can(me.role, "configure") || (row.sectorId !== null && roles.get(row.sectorId) === "lead");

type Listed = { row: DecisionRow; approval: ApprovalRow | null };

/** The items the viewer may see, in the order given. */
async function visible(db: Db, me: WorkspaceMember, list: Listed[]): Promise<Listed[]> {
  const roles = await sectorRoles(db, me);
  const owners = await ownersOf(
    db,
    me.workspaceId,
    list.flatMap((l) => (l.approval ? [l.approval.agentId] : [])),
  );
  const readable = new Map<string, boolean>();
  const out: Listed[] = [];
  for (const l of list) {
    if (l.row.kind === "action_approval") {
      const a = l.approval;
      if (!a) continue;
      const owner = owners.get(a.agentId);
      let ok = owner?.ownerUserId === me.userId || canDecideFor(me, owner) || !a.channelId;
      if (!ok && a.channelId) {
        let seen = readable.get(a.channelId);
        if (seen === undefined) {
          seen = await canReadChannel(db, {
            workspaceId: me.workspaceId,
            userId: me.userId,
            channelId: a.channelId,
          });
          readable.set(a.channelId, seen);
        }
        ok = seen;
      }
      if (ok) out.push(l);
      continue;
    }
    if (l.row.sectorId === null || can(me.role, "configure") || roles.has(l.row.sectorId)) out.push(l);
  }
  return out;
}

// ---- reading ----

/** An approval item's status lives on its approval: the list filters on whichever applies. */
const effectiveStatus = sql`(case when ${decisionItems.kind} = 'action_approval' then ${approvals.status} else ${decisionItems.status} end)`;

export interface DecisionFilter {
  /** `open`: still waiting for a person; `closed`: everything else. */
  status?: "closed" | "open";
  sectorId?: string;
  kind?: DecisionKind;
}

export async function listDecisions(
  db: Db,
  me: WorkspaceMember,
  filter: DecisionFilter = {},
): Promise<DecisionItem[]> {
  const rows = await db
    .select({ row: decisionItems, approval: approvals })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        filter.sectorId ? eq(decisionItems.sectorId, filter.sectorId) : undefined,
        filter.kind ? eq(decisionItems.kind, filter.kind) : undefined,
        filter.status === "open" ? sql`${effectiveStatus} = 'pending'` : undefined,
        filter.status === "closed" ? sql`${effectiveStatus} <> 'pending'` : undefined,
      ),
    )
    .orderBy(desc(decisionItems.createdAt))
    .limit(300);
  return (await visible(db, me, rows)).map((l) => toDecisionItem(l.row, l.approval));
}

/** The item as the viewer may see it; 404 for another workspace's or one they may not see. */
async function itemFor(db: Db, me: WorkspaceMember, id: string): Promise<Listed> {
  const [found] = await db
    .select({ row: decisionItems, approval: approvals })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .where(and(eq(decisionItems.id, id), eq(decisionItems.workspaceId, me.workspaceId)));
  const [seen] = found ? await visible(db, me, [found]) : [];
  if (!seen) throw notFound("Decision not found");
  return seen;
}

export async function getDecision(db: Db, me: WorkspaceMember, id: string): Promise<DecisionItem> {
  const { row, approval } = await itemFor(db, me, id);
  return toDecisionItem(row, approval);
}

// ---- the wake intent ----

/**
 * Records `process.decision_resolved` for an item of a process run, in the transaction that closed it. One
 * event per item (its dedupe key), so a retried close records it once.
 */
async function wakeIntent(tx: Tx, item: DecisionRow, actor: ActorRef | null): Promise<string | null> {
  if (!item.processRunId) return null;
  const [run] = await tx
    .select({ workflowId: processRuns.workflowId })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, item.workspaceId), eq(processRuns.id, item.processRunId)));
  const [step] = await tx
    .select({ stepId: processRunSteps.stepId, attempt: processRunSteps.attempt })
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.workspaceId, item.workspaceId),
        eq(processRunSteps.runId, item.processRunId),
        eq(processRunSteps.decisionItemId, item.id),
      ),
    )
    .limit(1);
  return insertDomainEvent(tx, {
    workspaceId: item.workspaceId,
    sectorId: item.sectorId,
    type: DECISION_RESOLVED,
    subjectKind: "decision_item",
    subjectId: item.id,
    actor,
    payload: {
      decisionItemId: item.id,
      kind: item.kind,
      status: item.status,
      choice: item.resolution?.choice ?? null,
      processRunId: item.processRunId,
      workflowId: run?.workflowId ?? null,
      stepId: step?.stepId ?? null,
      attempt: step?.attempt ?? null,
    },
    dedupeKey: `decision_resolved:${item.id}`,
  });
}

/**
 * Closes an approval's item once its approval left pending, with the wake intent of its process run. The
 * approval's own routes call it in the transaction that decided the approval; the decision route calls it in
 * its own. Null when the item was already closed (or the approval has none).
 */
export async function settleApprovalItem(
  tx: Tx,
  approval: ApprovalRow,
  at: Date,
  note: string | null = approval.reason,
): Promise<DecisionRow | null> {
  const status = approvalStatus(approval.status);
  if (status === "pending") return null;
  const choice =
    approval.status === "approved" ? "approve" : approval.status === "rejected" ? "reject" : approval.status;
  const [item] = await tx
    .update(decisionItems)
    .set({
      status,
      resolution: { choice, note },
      resolvedBy: approval.deciderUserId,
      resolvedAt: approval.decidedAt ?? at,
      updatedAt: at,
    })
    .where(
      and(
        eq(decisionItems.workspaceId, approval.workspaceId),
        eq(decisionItems.approvalId, approval.id),
        eq(decisionItems.status, "pending"),
      ),
    )
    .returning();
  if (!item) return null;
  await wakeIntent(tx, item, approval.deciderUserId ? { type: "person", id: approval.deciderUserId } : null);
  return item;
}

// ---- resolving ----

export interface ResolveInput {
  /** `dismissed`: closed without an answer (the item no longer applies). */
  outcome: "dismissed" | "resolved";
  /** The option chosen; on an approval, `approve` or `reject`. */
  choice: string;
  note: string | null;
  /** Approving an approval: the hash of the effect the person saw. */
  payloadHash?: string;
  /** A rule or FAQ written with the decision. */
  wiki?: { pageId: string | null; title: string; body: string; docKind?: WikiDocKind; version?: number };
  /** A precedent kept in the sector's memory, or the process's. */
  precedent?: {
    text: string;
    kind: MemoryKind;
    path?: string | null;
    supersedes?: string | null;
    scope: "process" | "sector";
  };
}

/** Resolves or dismisses an item. A second resolution of the same item gets 409 and writes nothing. */
export async function resolveDecision(
  deps: AppDeps,
  ports: DecisionPorts,
  me: WorkspaceMember,
  id: string,
  input: ResolveInput,
): Promise<DecisionItem> {
  const { db } = deps;
  const { row } = await itemFor(db, me, id);
  if (row.kind === "action_approval") return resolveApprovalItem(deps, me, row, input);
  if (!mayResolve(me, await sectorRoles(db, me), row))
    throw forbidden("Only the sector's leads and workspace admins decide this");
  if (input.outcome === "dismissed" && (input.wiki || input.precedent))
    throw badRequest("A dismissed item writes nothing");
  if (input.precedent && !row.sectorId)
    throw badRequest("A precedent needs the item's sector", { field: "precedent" });
  if (input.precedent?.scope === "process" && !row.processRunId)
    throw badRequest("Only an item of a process run keeps a process precedent", { field: "precedent" });
  const at = deps.now();
  const actor: ActorRef = { type: "person", id: me.userId };
  const { next, after } = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.id, row.id), eq(decisionItems.workspaceId, me.workspaceId)))
      .for("update");
    if (!locked) throw notFound("Decision not found");
    if (locked.status !== "pending") throw alreadyResolved();
    const after: (() => Promise<void>)[] = [];
    const resolution: DecisionResolution = { choice: input.choice, note: input.note };
    if (input.wiki) {
      const page = await ports.wiki.writePage(tx, {
        actor,
        workspaceId: me.workspaceId,
        sectorId: locked.sectorId,
        pageId: input.wiki.pageId,
        title: input.wiki.title,
        body: input.wiki.body,
        ...(input.wiki.docKind ? { docKind: input.wiki.docKind } : {}),
        ...(input.wiki.version !== undefined ? { version: input.wiki.version } : {}),
      });
      after.push(page.afterCommit);
      resolution.wikiPageId = page.value.pageId;
    }
    if (input.precedent && locked.sectorId) {
      const processId =
        input.precedent.scope === "process" && locked.processRunId
          ? await runProcess(tx, me.workspaceId, locked.processRunId)
          : null;
      const memory = await ports.memory.writePrecedent(tx, {
        actor,
        workspaceId: me.workspaceId,
        sectorId: locked.sectorId,
        processId,
        kind: input.precedent.kind,
        path: input.precedent.path ?? null,
        text: input.precedent.text,
        supersedes: input.precedent.supersedes ?? null,
        validFrom: at,
      });
      after.push(memory.afterCommit);
      resolution.precedentId = memory.value.memoryId;
    }
    // Under the row lock the status read above still holds: the write needs no condition of its own.
    const [next] = await tx
      .update(decisionItems)
      .set({ status: input.outcome, resolution, resolvedBy: me.userId, resolvedAt: at, updatedAt: at })
      .where(and(eq(decisionItems.id, locked.id), eq(decisionItems.workspaceId, me.workspaceId)))
      .returning();
    if (!next) throw notFound("Decision not found");
    await wakeIntent(tx, next, actor);
    return { next, after };
  });
  // Committed: the search index and the live editors catch up. A failure there leaves the decision standing.
  for (const run of after) {
    try {
      await run();
    } catch (err) {
      log.error("decision.after_commit_failed", { decisionId: next.id, err });
    }
  }
  return toDecisionItem(next);
}

async function runProcess(tx: Tx, workspaceId: string, runId: string): Promise<string> {
  const [run] = await tx
    .select({ processId: processRuns.processId })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, workspaceId), eq(processRuns.id, runId)));
  if (!run) throw notFound("Process run not found");
  return run.processId;
}

/**
 * An approval's item is decided by the approval's own path (control.ts): the owner's authority, the hash of the
 * effect the person saw, the agent's row lock, the conditional write that lets one of two decisions win, and
 * waking the run that waits. Either entry point wins once; the other gets 409.
 */
async function resolveApprovalItem(
  deps: AppDeps,
  me: WorkspaceMember,
  row: DecisionRow,
  input: ResolveInput,
): Promise<DecisionItem> {
  const { db, runtime } = deps;
  if (input.outcome !== "resolved" || (input.choice !== "approve" && input.choice !== "reject"))
    throw badRequest("An approval is approved or rejected", { field: "choice" });
  if (input.wiki || input.precedent) throw badRequest("An approval writes nothing else");
  if (!row.approvalId) throw notFound("Approval not found");
  const approval = await approvalInWorkspace(db, me.workspaceId, row.approvalId);
  const owner = (await ownersOf(db, me.workspaceId, [approval.agentId])).get(approval.agentId);
  if (!canDecideFor(me, owner)) throw forbidden("Only the agent's owner decides");
  const at = deps.now();
  if (approval.status !== "pending") {
    await db.transaction((tx) => settleApprovalItem(tx, approval, at));
    throw alreadyResolved();
  }
  const decision = input.choice === "approve" ? "approved" : "rejected";
  // Rejecting runs nothing; approving only counts for the effect the person saw.
  if (decision === "approved" && approval.payloadHash && input.payloadHash !== approval.payloadHash)
    throw conflict("approval.changed", "What would run is not what you saw; reload and decide again");
  if (!runtime.awaitsApproval(approval.id)) {
    // The run that asked already ended: the approval and its item close as canceled, as on the card.
    const entry = trailEntry(at, "canceled", "The work stopped before a decision");
    const ended = await db.transaction(async (tx) => {
      const [ended] = await tx
        .update(approvals)
        .set({
          status: "canceled",
          decidedAt: at,
          trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
        })
        .where(and(eq(approvals.id, approval.id), eq(approvals.status, "pending")))
        .returning();
      if (ended) await settleApprovalItem(tx, ended, at);
      return ended;
    });
    if (ended) await publishApproval(deps, ended, "approval.resolved");
    throw conflict("approval.gone", "The agent is no longer waiting for this");
  }
  const name = await actorName(db, me.workspaceId, { type: "person", id: me.userId });
  const entries =
    decision === "approved"
      ? [trailEntry(at, "approved", `Approved by ${name}`, { name })]
      : [trailEntry(at, "rejected", `Rejected by ${name}`, { name, reason: input.note ?? "" })];
  const { next, item } = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: decisionItems.status })
      .from(decisionItems)
      .where(and(eq(decisionItems.id, row.id), eq(decisionItems.workspaceId, me.workspaceId)))
      .for("update");
    if (locked?.status !== "pending") throw alreadyResolved();
    // Approving runs the agent's action: an archived agent's is refused, under its row lock.
    if (decision === "approved") await lockActiveAgent(tx, approval.agentId);
    const next = await recordDecision(tx, approval, {
      status: decision,
      deciderUserId: me.userId,
      at,
      reason: input.note,
      entries,
    });
    if (!next) throw alreadyResolved();
    const item = await settleApprovalItem(tx, next, at, input.note);
    if (!item) throw alreadyResolved();
    return { next, item };
  });
  // The run gets the decision first: the event is a side effect and must not keep it waiting.
  runtime.resolveApproval(approval.id, {
    id: approval.id,
    decision,
    reason: input.note,
    byName: name,
    ...(decision === "approved" && approval.payloadHash ? { payloadHash: approval.payloadHash } : {}),
  });
  await publishApproval(deps, next, "approval.resolved");
  return toDecisionItem(item, next);
}
