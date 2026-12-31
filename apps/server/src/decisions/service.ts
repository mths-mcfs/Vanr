import {
  type ActorRef,
  can,
  type DecisionItem,
  type DecisionResolution,
  type DeskDecisionActions,
  type DeskKnowledgeAction,
  type MemoryKind,
  type MemoryTxWriterPort,
  type SectorMemberRole,
  type WikiDocKind,
  type WikiPromotionOutcome,
  type WikiTxWriterPort,
} from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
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
import { ratifyDebateVerdict } from "../debates/ratify";
import { lockWorkspaceWikiPromotions } from "../desk/faq-budget";
import { badRequest, conflict, forbidden, notFound } from "../http";
import { log } from "../logger";
import { actorName } from "../messages";
import { promotePage } from "../wiki/official";
import { governs } from "../wiki/wiki";
import { approvalStatus, type DecisionInput, type DecisionRow, toDecisionItem } from "./projectors";
import {
  countOpenDecisionsBySector,
  type DecisionFilter,
  getDecision,
  itemFor,
  listDecisions,
  visibleSql,
  withoutUnreadPages,
} from "./query";

export { countOpenDecisionsBySector, type DecisionFilter, getDecision, listDecisions };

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

export interface DecisionPorts {
  wiki: WikiTxWriterPort<Tx>;
  memory: MemoryTxWriterPort<Tx>;
}

export const DECISION_RESOLVED = "process.decision_resolved";
export const DESK_DECISION_RESOLVED = "desk.decision_resolved";

export const isDeskDecision = (row: Pick<DecisionRow, "kind" | "subjectKind" | "subjectId">): boolean =>
  (row.kind === "desk_handoff" || row.kind === "knowledge_gap") &&
  row.subjectKind === "desk_conversation" &&
  row.subjectId !== null;

export const isDeskEffectApproval = (
  r: Pick<DecisionRow, "kind" | "subjectKind" | "subjectId" | "payload">,
) => isDeskDecision(r) && r.payload.tool === "desk.send_message" && typeof r.payload.payloadHash === "string";

const alreadyResolved = () => conflict("decision.already_resolved", "Already decided");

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
  if (!open) throw conflict("decision.changed", "The item changed while it was queued; try again");
  return { row: open, queued: false };
}

async function sectorRoles(db: Db | Tx, me: WorkspaceMember): Promise<Map<string, SectorMemberRole>> {
  const rows = await db
    .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
    .from(sectorMembers)
    .where(and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)));
  return new Map(rows.map((r) => [r.sectorId, r.role]));
}

export async function seesSector(db: Db, me: WorkspaceMember, sectorId: string): Promise<boolean> {
  if (can(me.role, "configure")) return true;
  return (await sectorRoles(db, me)).has(sectorId);
}

const namesOtherSector = (row: DecisionRow) =>
  row.kind === "cross_sector_debate" &&
  Array.isArray(row.payload.sectors) &&
  row.payload.sectors.some((id) => id !== row.sectorId);

const mayResolve = (me: WorkspaceMember, roles: Map<string, SectorMemberRole>, row: DecisionRow) =>
  can(me.role, "configure") ||
  (row.sectorId !== null && roles.get(row.sectorId) === "lead" && !namesOtherSector(row));

const stepCheck = (row: DecisionRow) =>
  row.subjectKind === "process_step" && (row.kind === "knowledge_gap" || row.kind === "cross_sector_debate");

function normalizeDeskActions(
  desk: DeskDecisionActions | undefined,
  wiki: ResolveInput["wiki"] | undefined,
): DeskDecisionActions {
  const replyText = desk?.replyCustomer?.text?.trim() ?? "";
  const replyCustomer = replyText ? { text: replyText } : null;
  const inferredAction: DeskKnowledgeAction =
    desk?.knowledgeAction ??
    (wiki?.docKind === "faq_external" ? "faq_external" : wiki?.docKind === "policy" ? "policy" : "none");
  const baseRecord =
    inferredAction === "base_record" && desk?.baseRecord
      ? {
          databaseId: desk.baseRecord.databaseId?.trim() || null,
          rowId: desk.baseRecord.rowId?.trim() || null,
          summary: desk.baseRecord.summary?.trim() || null,
        }
      : null;
  return {
    replyCustomer,
    knowledgeAction: inferredAction,
    ...(baseRecord ? { baseRecord } : {}),
    resumeAi: desk?.resumeAi === true,
    ...(desk?.overrideOperatorPause === true ? { overrideOperatorPause: true } : {}),
  };
}

async function emitDeskDecisionResolved(
  tx: Tx,
  item: DecisionRow,
  actor: ActorRef | null,
): Promise<string | null> {
  if (!isDeskDecision(item) || !item.subjectId) return null;
  const desk = item.status === "resolved" ? item.resolution?.deskActions : null;
  const knowledgeAction: DeskKnowledgeAction =
    item.status === "resolved" ? (desk?.knowledgeAction ?? "none") : "none";
  const bridgeId =
    typeof item.payload.bridgeId === "string" && item.payload.bridgeId.trim() !== ""
      ? item.payload.bridgeId
      : null;
  const destinationEpoch =
    typeof item.payload.destinationEpoch === "number" && Number.isInteger(item.payload.destinationEpoch)
      ? item.payload.destinationEpoch
      : null;
  return insertDomainEvent(tx, {
    workspaceId: item.workspaceId,
    sectorId: item.sectorId,
    type: DESK_DECISION_RESOLVED,
    subjectKind: "decision_item",
    subjectId: item.id,
    actor,
    source: "decisions",
    payload: {
      decisionId: item.id,
      kind: item.kind,
      outcome: item.status,
      choice: item.status === "resolved" ? (item.resolution?.choice ?? null) : null,
      resolvedByUserId: item.resolvedBy,
      conversationId: item.subjectId,
      bridgeId,
      destinationEpoch,
      replyCustomer: item.status === "resolved" ? (desk?.replyCustomer ?? null) : null,
      knowledgeAction,
      wikiPageId: item.status === "resolved" ? (item.resolution?.wikiPageId ?? null) : null,
      baseRecord: item.status === "resolved" ? (desk?.baseRecord ?? null) : null,
      resumeAi: item.status === "resolved" ? desk?.resumeAi === true : false,
      overrideOperatorPause: item.status === "resolved" ? desk?.overrideOperatorPause === true : false,
      ...(typeof item.payload.tool === "string" ? { tool: item.payload.tool } : {}),
      ...(typeof item.payload.payloadHash === "string" ? { payloadHash: item.payload.payloadHash } : {}),
    },
    dedupeKey: `desk_decision_resolved:${item.id}`,
  });
}

async function wakeIntent(tx: Tx, item: DecisionRow, actor: ActorRef | null): Promise<string | null> {
  let emitted: string | null = null;
  if (isDeskDecision(item)) {
    emitted = await emitDeskDecisionResolved(tx, item, actor);
  }
  if (!item.processRunId) return emitted;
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

export interface ResolveInput {
  outcome: "dismissed" | "resolved";
  choice: string;
  note: string | null;
  payloadHash?: string;
  wiki?: { pageId: string | null; title: string; body: string; docKind?: WikiDocKind; version?: number };
  precedent?: {
    text: string;
    kind: MemoryKind;
    path?: string | null;
    supersedes?: string | null;
    scope: "process" | "sector";
  };
  desk?: DeskDecisionActions;
  expectedUpdatedAt?: string;
  assertLocked?: (locked: DecisionRow, approval: ApprovalRow | null) => void;
}

async function lockPendingItem(
  tx: Tx,
  row: DecisionRow,
  approval: ApprovalRow | null,
  input: ResolveInput,
): Promise<DecisionRow> {
  const [locked] = await tx
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.id, row.id), eq(decisionItems.workspaceId, row.workspaceId)))
    .for("update");
  if (!locked) throw notFound("Decision not found");
  if (locked.status !== "pending") throw alreadyResolved();
  if (input.expectedUpdatedAt !== undefined && locked.updatedAt.toISOString() !== input.expectedUpdatedAt)
    throw conflict("decision.stale", "The item changed since you loaded it");
  input.assertLocked?.(locked, approval);
  return locked;
}

async function runAfterCommit(decisionId: string, after: readonly (() => Promise<void>)[]) {
  for (const run of after) {
    try {
      await run();
    } catch (err) {
      log.error("decision.after_commit_failed", { decisionId, err });
    }
  }
}

async function writeDecisionExtras(
  tx: Tx,
  ports: DecisionPorts,
  me: WorkspaceMember,
  locked: DecisionRow,
  input: ResolveInput,
  resolution: DecisionResolution,
  at: Date,
  shouldPromoteFaqExternal = false,
): Promise<(() => Promise<void>)[]> {
  const actor: ActorRef = { type: "person", id: me.userId };
  const after: (() => Promise<void>)[] = [];
  if (input.wiki) {
    let keepOfficial = false;
    if (input.wiki.pageId !== null && resolution.choice === "approve" && !shouldPromoteFaqExternal) {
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
        resolution.choice === "approve" &&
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
  return after;
}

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
  const deskItem = isDeskDecision(row);
  const deskEffect = isDeskEffectApproval(row);
  if (deskEffect && (input.wiki || input.precedent || input.desk))
    throw badRequest("Effect approval cannot attach wiki, precedent or desk actions");
  if (input.desk && !deskItem)
    throw badRequest("Desk actions apply only to desk decisions", { field: "desk" });
  if (input.outcome === "dismissed" && (input.wiki || input.precedent || input.desk))
    throw badRequest("A dismissed item writes nothing");
  if (input.precedent && !row.sectorId)
    throw badRequest("A precedent needs the item's sector", { field: "precedent" });
  if (input.precedent?.scope === "process" && !row.processRunId)
    throw badRequest("Only an item of a process run keeps a process precedent", { field: "precedent" });
  if (row.kind === "cross_sector_debate" && row.subjectKind === "debate" && row.subjectId) {
    const hasExtras = Boolean(input.wiki || input.precedent);
    const out = await ratifyDebateVerdict(deps, me, {
      source: "decision",
      debateId: row.subjectId,
      decisionId: row.id,
      outcome: input.outcome,
      choice: input.choice.trim(),
      note: input.note,
      ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      ...(input.assertLocked ? { assertLocked: input.assertLocked } : {}),
      ...(hasExtras
        ? {
            lockWorkspace: async (tx) => {
              await tx
                .select({ id: workspaces.id })
                .from(workspaces)
                .where(eq(workspaces.id, me.workspaceId))
                .for("no key update");
              if (input.wiki) await lockWorkspaceWikiPromotions(tx, me.workspaceId);
            },
            writeExtras: (tx, locked, resolution, at) =>
              writeDecisionExtras(tx, ports, me, locked, input, resolution, at),
          }
        : {}),
    });
    if (!out.decision) throw notFound("Decision not found");
    await runAfterCommit(out.decision.id, out.after);
    return out.decision;
  }
  if (input.desk?.knowledgeAction === "none" && input.wiki)
    throw badRequest("Wiki draft is not allowed when knowledgeAction is none", { field: "wiki" });
  if (input.desk?.knowledgeAction === "base_record" && input.wiki)
    throw badRequest("Wiki draft is not allowed when knowledgeAction is base_record", { field: "wiki" });
  if (input.desk?.knowledgeAction === "faq_external" && input.wiki?.docKind !== "faq_external")
    throw badRequest("faq_external knowledgeAction requires a faq_external wiki draft", { field: "wiki" });
  if (input.desk?.knowledgeAction === "policy" && input.wiki?.docKind !== "policy")
    throw badRequest("policy knowledgeAction requires a policy wiki draft", { field: "wiki" });
  const deskActions =
    deskItem && input.outcome === "resolved" ? normalizeDeskActions(input.desk, input.wiki) : null;
  const options =
    row.kind === "process_ask" && Array.isArray(row.payload.options)
      ? row.payload.options
      : stepCheck(row) || deskEffect
        ? ["approve", "reject"]
        : [];
  const choice = input.choice.trim();
  if (
    deskEffect &&
    input.outcome === "resolved" &&
    choice === "approve" &&
    input.payloadHash !== row.payload.payloadHash
  )
    throw conflict("approval.changed", "What would run is not what you saw; reload and decide again");
  if (
    input.outcome === "resolved" &&
    options.length > 0 &&
    row.payload.allowFreeText !== true &&
    !options.includes(choice)
  )
    throw badRequest("Pick one of the question's options", { field: "choice" });
  const shouldPromoteFaqExternal =
    deskItem &&
    input.outcome === "resolved" &&
    choice !== "reject" &&
    input.wiki?.docKind === "faq_external" &&
    deskActions?.knowledgeAction === "faq_external";
  const at = deps.now();
  const actor: ActorRef = { type: "person", id: me.userId };
  const { next, after } = await db.transaction(async (tx) => {
    if (input.wiki || input.precedent)
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, me.workspaceId))
        .for("no key update");
    if (input.wiki) await lockWorkspaceWikiPromotions(tx, me.workspaceId);
    const locked = await lockPendingItem(tx, row, null, input);
    const [currentMember] = await tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)));
    if (!currentMember) throw forbidden();
    const currentMe: WorkspaceMember = { ...me, role: currentMember.role };
    const [stillVisible] = await tx
      .select({ id: decisionItems.id })
      .from(decisionItems)
      .leftJoin(
        approvals,
        and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
      )
      .leftJoin(agents, eq(agents.id, approvals.agentId))
      .where(
        and(
          eq(decisionItems.id, locked.id),
          eq(decisionItems.workspaceId, currentMe.workspaceId),
          visibleSql(currentMe),
        ),
      );
    if (!stillVisible) throw notFound("Decision not found");
    if (!mayResolve(currentMe, await sectorRoles(tx, currentMe), locked))
      throw forbidden("Only the sector's leads and workspace admins decide this");
    const resolution: DecisionResolution = {
      choice,
      note: input.note,
      ...(deskActions ? { deskActions } : {}),
    };
    const after = await writeDecisionExtras(
      tx,
      ports,
      me,
      locked,
      input,
      resolution,
      at,
      shouldPromoteFaqExternal,
    );
    const [next] = await tx
      .update(decisionItems)
      .set({ status: input.outcome, resolution, resolvedBy: me.userId, resolvedAt: at, updatedAt: at })
      .where(and(eq(decisionItems.id, locked.id), eq(decisionItems.workspaceId, me.workspaceId)))
      .returning();
    if (!next) throw notFound("Decision not found");
    await wakeIntent(tx, next, actor);
    return { next, after };
  });
  await runAfterCommit(next.id, after);
  if (
    deps.sectorBrowser &&
    next.subjectKind === "browser_intervention" &&
    next.subjectId !== null &&
    next.sectorId !== null
  ) {
    try {
      const resumed = await deps.sectorBrowser.resumeIntervention({
        workspaceId: me.workspaceId,
        sectorId: next.sectorId,
        interventionId: next.subjectId,
        decisionItemId: next.id,
        now: deps.now(),
      });
      if (!resumed.ok && resumed.reason !== "decision_rejected") {
        log.warn("decision.browser_intervention_resume_failed", {
          decisionId: next.id,
          interventionId: next.subjectId,
          reason: resumed.reason,
          requireReapproval: resumed.requireReapproval,
        });
      }
    } catch (err) {
      log.warn("decision.browser_intervention_resume_error", {
        decisionId: next.id,
        interventionId: next.subjectId,
        err,
      });
    }
  }
  let finalRow = next;
  if (shouldPromoteFaqExternal && next.resolution?.wikiPageId) {
    const [written] = await db
      .select()
      .from(knowledgePages)
      .where(
        and(
          eq(knowledgePages.id, next.resolution.wikiPageId),
          eq(knowledgePages.workspaceId, me.workspaceId),
          isNull(knowledgePages.deletedAt),
        ),
      );
    if (written && written.docKind === "faq_external" && written.docStatus === "draft") {
      let wikiPromotion: WikiPromotionOutcome | null = null;
      try {
        const promoted = await promotePage(deps, {
          row: written,
          me,
          parentVersion: written.version,
        });
        if (promoted.outcome === "promoted") {
          wikiPromotion = "promoted";
        } else if (promoted.outcome === "conflicts") {
          wikiPromotion = promoted.report.faqBudget?.overBudget ? "over_budget" : "conflicts";
        }
      } catch (err) {
        wikiPromotion = "failed";
        log.warn("decision.faq_promotion_failed", {
          decisionId: next.id,
          pageId: written.id,
          err,
        });
      }
      if (wikiPromotion !== null) {
        const nextResolution: DecisionResolution = { ...next.resolution, wikiPromotion };
        const [updated] = await db
          .update(decisionItems)
          .set({ resolution: nextResolution, updatedAt: deps.now() })
          .where(and(eq(decisionItems.id, next.id), eq(decisionItems.workspaceId, me.workspaceId)))
          .returning();
        if (updated) finalRow = updated;
      }
    }
  }
  const [out] = await withoutUnreadPages(db, me, [{ row: finalRow, approval: null, seesWork: true }]);
  if (!out) throw notFound("Decision not found");
  return out;
}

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

async function lockApprovalForUpdate(tx: Tx, workspaceId: string, approvalId: string): Promise<ApprovalRow> {
  const [lockedApproval] = await tx
    .select()
    .from(approvals)
    .where(and(eq(approvals.id, approvalId), eq(approvals.workspaceId, workspaceId)))
    .for("update");
  if (!lockedApproval) throw notFound("Approval not found");
  return lockedApproval;
}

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
  const guardLocked = input.expectedUpdatedAt !== undefined || input.assertLocked !== undefined;
  if (approval.status !== "pending") {
    await db.transaction(async (tx) => {
      const lockedApproval = await lockApprovalForUpdate(tx, me.workspaceId, approval.id);
      if (guardLocked) await lockPendingItem(tx, row, lockedApproval, input);
      await settleApprovalItem(tx, lockedApproval, at);
    });
    throw alreadyResolved();
  }
  const decision = input.choice === "approve" ? "approved" : "rejected";
  if (decision === "approved" && approval.payloadHash && input.payloadHash !== approval.payloadHash)
    throw conflict("approval.changed", "What would run is not what you saw; reload and decide again");
  if (!runtime.awaitsApproval(approval.id)) {
    const entry = trailEntry(at, "canceled", "The work stopped before a decision");
    const ended = await db.transaction(async (tx) => {
      const lockedApproval = await lockApprovalForUpdate(tx, me.workspaceId, approval.id);
      if (guardLocked) await lockPendingItem(tx, row, lockedApproval, input);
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
    if (decision === "approved" && agent.archivedAt)
      throw conflict("agent.archived", "This agent was archived");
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
    const lockedApproval = await lockApprovalForUpdate(tx, me.workspaceId, approval.id);
    await lockPendingItem(tx, row, lockedApproval, input);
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
