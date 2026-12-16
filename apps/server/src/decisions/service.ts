// The decision queue: every item that waits for a person, whatever produced it, read and resolved in one place.
//
// Who sees and who resolves:
// - `action_approval`: the approval decides, as on its own card (control.ts): the agent's owner, or whoever has
//   `manage_agents` once the owner left; for the Principal Agent, only the person who asked. Others see it only when
//   they read its channel; one with no channel but a sector, only the sector's members and leads and admins.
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
import { and, count, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { readableChannelsSql } from "../channels";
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
import { governs } from "../wiki";
import { readablePagesSql } from "../wiki-access";
import { approvalStatus, type DecisionInput, type DecisionRow, toDecisionItem } from "./projectors";

const {
  agents,
  approvals,
  decisionItems,
  knowledgePages,
  members,
  processRuns,
  processRunSteps,
  sectorMembers,
  workspaces,
} = schema;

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

/** Another sector's objection is no lead's to overrule: only an admin settles a debate that names one. */
const namesOtherSector = (row: DecisionRow) =>
  row.kind === "cross_sector_debate" &&
  Array.isArray(row.payload.sectors) &&
  row.payload.sectors.some((id) => id !== row.sectorId);

const mayResolve = (me: WorkspaceMember, roles: Map<string, SectorMemberRole>, row: DecisionRow) =>
  can(me.role, "configure") ||
  (row.sectorId !== null && roles.get(row.sectorId) === "lead" && !namesOtherSector(row));

/** A process step's gap or objection: the step goes on only on `approve`, so a person answers that or `reject`. */
const stepCheck = (row: DecisionRow) =>
  row.subjectKind === "process_step" && (row.kind === "knowledge_gap" || row.kind === "cross_sector_debate");

type Listed = { row: DecisionRow; approval: ApprovalRow | null; seesWork: boolean };

/**
 * The items the viewer sees, as one SQL condition, so a limit counts only those. An approval's item: its
 * owner, whoever decides for it, or a reader of its channel. Any other item: the sector's members (admins:
 * every sector), only readers of its wiki page (and the Base's host pages, when named) and only readers of the
 * channel it came from when it names one.
 */
function visibleSql(me: WorkspaceMember): SQL {
  const admin = can(me.role, "configure");
  const mySectors = sql`(select ${sectorMembers.sectorId} from ${sectorMembers} where ${sectorMembers.workspaceId} = ${me.workspaceId} and ${sectorMembers.userId} = ${me.userId})`;
  const inSector = admin
    ? sql`true`
    : sql`(${decisionItems.sectorId} is null or ${decisionItems.sectorId} in ${mySectors})`;
  // A page in the trash has no readers: its items leave the queue with it.
  const readsPage = sql`(${decisionItems.subjectKind} is distinct from 'page' or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.subjectId} and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  // A challenged premise on a Base hosted inside another wiki page requires read access to that host page too.
  const readsHostPage = sql`(${decisionItems.payload}->>'hostPageId' is null or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.payload}->>'hostPageId' and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  // A premise read through a linked view requires read access to the source Base's host page as well.
  const readsSourceHostPage = sql`(${decisionItems.payload}->>'sourceHostPageId' is null or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.payload}->>'sourceHostPageId' and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  // canDecideFor: the Principal Agent's requester; any other agent's owner, or whoever has manage_agents once the owner
  // left the workspace.
  const ownerLeft = can(me.role, "manage_agents")
    ? sql`or not exists (select 1 from ${members} where ${members.workspaceId} = ${me.workspaceId} and ${members.userId} = ${agents.ownerUserId})`
    : sql``;
  const decides = sql`(case when ${agents.isPrimary} then ${approvals.requesterUserId} is not distinct from ${me.userId} else (${agents.ownerUserId} = ${me.userId} ${ownerLeft}) end)`;
  // Asked outside any conversation: a sector's approval is its members' and leads' (and admins'), never the whole
  // workspace's.
  const noChannel = admin
    ? sql`${approvals.channelId} is null`
    : sql`(${approvals.channelId} is null and (${approvals.sectorId} is null or ${approvals.sectorId} in ${mySectors}))`;
  const readsApproval = sql`(${decides} or ${noChannel} or ${approvals.channelId} in ${readableChannelsSql(me)})`;
  // An item raised from a channel (a Business CI gap) quotes it: only the channel's readers see it.
  const readsChannel = sql`(${decisionItems.payload}->>'channelId' is null or ${decisionItems.payload}->>'channelId' in ${readableChannelsSql(me)})`;
  return sql`(case when ${decisionItems.kind} = 'action_approval' then coalesce(${readsApproval}, false) else (${inSector} and ${readsPage} and ${readsHostPage} and ${readsSourceHostPage} and ${readsChannel}) end)`;
}

/** Whether an approval's reader also sees its sector and process run: its decider, the sector, or an admin. */
function seesWorkSql(me: WorkspaceMember): SQL {
  if (can(me.role, "configure")) return sql<boolean>`true`;
  const decider = sql`(case when ${agents.isPrimary} then ${approvals.requesterUserId} is not distinct from ${me.userId} else ${agents.ownerUserId} = ${me.userId} end)`;
  return sql<boolean>`(${decisionItems.kind} <> 'action_approval' or ${decisionItems.sectorId} is null or ${decider} or ${decisionItems.sectorId} in (select ${sectorMembers.sectorId} from ${sectorMembers} where ${sectorMembers.workspaceId} = ${me.workspaceId} and ${sectorMembers.userId} = ${me.userId}))`;
}

const listed = (db: Db, me: WorkspaceMember) =>
  db
    .select({ row: decisionItems, approval: approvals, seesWork: seesWorkSql(me).mapWith(Boolean) })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(agents, eq(agents.id, approvals.agentId));

/** A promotion conflict's pages the viewer does not read, or that are in the trash, drop out of the item. */
async function withoutUnreadPages(db: Db, me: WorkspaceMember, items: Listed[]): Promise<DecisionItem[]> {
  const conflictsOf = (l: Listed) =>
    l.row.kind === "wiki_promote_conflict" && Array.isArray(l.row.payload.conflicts)
      ? (l.row.payload.conflicts as { pageId?: unknown }[])
      : [];
  const ids = [...new Set(items.flatMap((l) => conflictsOf(l).map((c) => String(c.pageId))))];
  const readable = new Set(
    ids.length === 0
      ? []
      : (
          await db
            .select({ id: knowledgePages.id })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, me.workspaceId),
                inArray(knowledgePages.id, ids),
                isNull(knowledgePages.deletedAt),
                readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId }),
              ),
            )
        ).map((r) => r.id),
  );
  return items.map((l) => {
    const item = toDecisionItem(l.row, l.approval, l.seesWork);
    if (l.row.kind !== "wiki_promote_conflict") return item;
    const conflicts = conflictsOf(l).filter((c) => readable.has(String(c.pageId)));
    return { ...item, payload: { ...item.payload, conflicts } };
  });
}

// ---- reading ----

/** An approval item's status lives on its approval: the list filters on whichever applies. */
const effectiveStatus = sql`(case when ${decisionItems.kind} = 'action_approval' then ${approvals.status} else ${decisionItems.status} end)`;
/** The list's order and cursor, in milliseconds: the cursor carries a JS date, the column microseconds. */
const createdMs = sql`date_trunc('milliseconds', ${decisionItems.createdAt})`;

export interface DecisionFilter {
  /** `open`: still waiting for a person; `closed`: everything else. */
  status?: "closed" | "open";
  sectorId?: string;
  kind?: DecisionKind;
  /** The `nextCursor` of the page before. */
  cursor?: string;
  limit?: number;
}

const encodeCursor = (row: DecisionRow) =>
  Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");

function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!at || !id || Number.isNaN(new Date(at).getTime()))
    throw badRequest("Invalid cursor", { field: "cursor" });
  return { at: new Date(at).toISOString(), id };
}

export async function listDecisions(
  db: Db,
  me: WorkspaceMember,
  filter: DecisionFilter = {},
): Promise<{ decisions: DecisionItem[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
  const cur = filter.cursor ? decodeCursor(filter.cursor) : null;
  const rows = await listed(db, me)
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        visibleSql(me),
        // An approval's sector filters only for those who see it (D3).
        filter.sectorId ? and(eq(decisionItems.sectorId, filter.sectorId), seesWorkSql(me)) : undefined,
        filter.kind ? eq(decisionItems.kind, filter.kind) : undefined,
        filter.status === "open" ? sql`${effectiveStatus} = 'pending'` : undefined,
        filter.status === "closed" ? sql`${effectiveStatus} <> 'pending'` : undefined,
        cur ? sql`(${createdMs}, ${decisionItems.id}) < (${cur.at}::timestamptz, ${cur.id})` : undefined,
      ),
    )
    .orderBy(sql`${createdMs} desc, ${decisionItems.id} desc`)
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    decisions: await withoutUnreadPages(db, me, page),
    nextCursor: rows.length > limit && last ? encodeCursor(last.row) : null,
  };
}

/**
 * Counts open decisions visible to `me` per sector in one grouped query, matching `listDecisions` with
 * `{ status: "open", sectorId }`: approval items follow their approval's status and visibility, and require
 * `seesWorkSql(me)` to be attributed to the sector.
 */
export async function countOpenDecisionsBySector(
  db: Db,
  me: WorkspaceMember,
  sectorIds: readonly string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(sectorIds)];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      sectorId: decisionItems.sectorId,
      n: count(),
    })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(agents, eq(agents.id, approvals.agentId))
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        inArray(decisionItems.sectorId, ids),
        visibleSql(me),
        seesWorkSql(me),
        sql`${effectiveStatus} = 'pending'`,
      ),
    )
    .groupBy(decisionItems.sectorId);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.sectorId !== null) counts.set(row.sectorId, Number(row.n));
  }
  return counts;
}

/** The item as the viewer may see it; 404 for another workspace's or one they may not see. */
async function itemFor(db: Db, me: WorkspaceMember, id: string): Promise<Listed> {
  const [found] = await listed(db, me).where(
    and(eq(decisionItems.id, id), eq(decisionItems.workspaceId, me.workspaceId), visibleSql(me)),
  );
  if (!found) throw notFound("Decision not found");
  return found;
}

export async function getDecision(db: Db, me: WorkspaceMember, id: string): Promise<DecisionItem> {
  const [item] = await withoutUnreadPages(db, me, [await itemFor(db, me, id)]);
  if (!item) throw notFound("Decision not found");
  return item;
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
      // A dismissal carries no answer: `outcome` says which it was, never an empty choice.
      outcome: item.status,
      choice: item.status === "resolved" ? (item.resolution?.choice ?? null) : null,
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
  // A process question with options takes one of them, unless it also allows a free answer; a step's gap or
  // objection takes approve or reject.
  const options =
    row.kind === "process_ask" && Array.isArray(row.payload.options)
      ? row.payload.options
      : stepCheck(row)
        ? ["approve", "reject"]
        : [];
  const choice = input.choice.trim();
  if (
    input.outcome === "resolved" &&
    options.length > 0 &&
    row.payload.allowFreeText !== true &&
    !options.includes(choice)
  )
    throw badRequest("Pick one of the question's options", { field: "choice" });
  const at = deps.now();
  const actor: ActorRef = { type: "person", id: me.userId };
  const { next, after } = await db.transaction(async (tx) => {
    // The writers lock the workspace's row on their own (the precedent's writer FOR NO KEY UPDATE, before
    // `members`), after rows whose foreign keys already took KEY SHARE on it. Taking the stronger lock first keeps
    // that upgrade from queueing behind a role change waiting on our KEY SHARE: the same order as members.ts.
    if (input.wiki || input.precedent)
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, me.workspaceId))
        .for("no key update");
    const [locked] = await tx
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.id, row.id), eq(decisionItems.workspaceId, me.workspaceId)))
      .for("update");
    if (!locked) throw notFound("Decision not found");
    if (locked.status !== "pending") throw alreadyResolved();
    const after: (() => Promise<void>)[] = [];
    const resolution: DecisionResolution = { choice, note: input.note };
    if (input.wiki) {
      // A new policy approved as the answer to a step's gap is the rule its Business CI was missing: official,
      // under the wiki's own governor check, so the check that waits on it reads it. Approving a decision that
      // edits a clean official page keeps it official only when the resolver governs that page; rejecting or
      // editing without authority writes a draft revision while preserving the previous official version.
      let keepOfficial = false;
      if (input.wiki.pageId !== null && choice === "approve") {
        const [existing] = await tx
          .select({ docStatus: knowledgePages.docStatus, sectorId: knowledgePages.sectorId })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.id, input.wiki.pageId),
              eq(knowledgePages.workspaceId, me.workspaceId),
              isNull(knowledgePages.deletedAt),
            ),
          )
          .for("update");
        keepOfficial =
          existing?.docStatus === "official" && (await governs(tx, me.workspaceId, actor, existing.sectorId));
      }
      const makeOfficial =
        keepOfficial ||
        (stepCheck(locked) &&
          locked.kind === "knowledge_gap" &&
          choice === "approve" &&
          input.wiki.docKind === "policy" &&
          input.wiki.pageId === null);
      const page = await ports.wiki.writePage(tx, {
        actor,
        workspaceId: me.workspaceId,
        ...(input.wiki.pageId === null ? { sectorId: locked.sectorId } : {}),
        pageId: input.wiki.pageId,
        title: input.wiki.title,
        body: input.wiki.body,
        ...(input.wiki.docKind ? { docKind: input.wiki.docKind } : {}),
        ...(makeOfficial ? { docStatus: "official" as const } : {}),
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
  // The same projection as a read: conflicts on pages the caller does not read stay out of the answer.
  const [out] = await withoutUnreadPages(db, me, [{ row: next, approval: null, seesWork: true }]);
  if (!out) throw notFound("Decision not found");
  return out;
}

/** Who the refusal names: the requester for the Principal Agent's approvals, the owner for any other agent's. */
const notDecider = (owner: { isPrimary: boolean } | undefined) =>
  owner?.isPrimary ? "Only the person who asked decides" : "Only the agent's owner decides";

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
  if (!canDecideFor(me, owner, approval)) throw forbidden(notDecider(owner));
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
  // The same lock order as the approval's own routes: the agent, then the approval (whose conditional write
  // picks the one winner), then the item. An opposite order between the two entry points could deadlock. The
  // workspace's row comes first: role changes and removals lock it (members.ts), so the roles read below are
  // the ones that hold when the decision commits.
  const { next, item } = await db.transaction(async (tx) => {
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, me.workspaceId))
      .for("share");
    const [agent] = await tx
      .select({ ownerUserId: agents.ownerUserId, archivedAt: agents.archivedAt, isPrimary: agents.isPrimary })
      .from(agents)
      .where(and(eq(agents.id, approval.agentId), eq(agents.workspaceId, me.workspaceId)))
      .for("share");
    if (!agent) throw notFound("Agent not found");
    // Approving runs the agent's action: an archived agent's is refused.
    if (decision === "approved" && agent.archivedAt)
      throw conflict("agent.archived", "This agent was archived");
    // The owner and the caller's role as of these locks: a change of owner, role or membership after the
    // checks above does not let the old authority decide.
    const rows = await tx
      .select({ userId: members.userId, role: members.role })
      .from(members)
      .where(
        and(eq(members.workspaceId, me.workspaceId), inArray(members.userId, [agent.ownerUserId, me.userId])),
      );
    const role = rows.find((r) => r.userId === me.userId)?.role;
    const owner = {
      ownerUserId: agent.ownerUserId,
      ownerIsMember: rows.some((r) => r.userId === agent.ownerUserId),
      isPrimary: agent.isPrimary,
    };
    if (!role || !canDecideFor({ ...me, role }, owner, approval)) throw forbidden(notDecider(owner));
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
  return toDecisionItem(item, next, true);
}
