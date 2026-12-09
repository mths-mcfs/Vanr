// What each producer puts in the decision queue, and how a queue row reads in the API. Producers (the gate's
// approvals, the wiki's promotion check and watchers, debates, process steps, desk bridges) build their item
// here and enqueue it with `enqueueDecision` inside their own transaction.
import type { ActorRef, DecisionItem, DecisionKind, DecisionStatus, EffectClass } from "@vanr/contract";
import type { schema } from "@vanr/engine/db";
import { badRequest } from "../http";

export type DecisionRow = typeof schema.decisionItems.$inferSelect;
type ApprovalRow = typeof schema.approvals.$inferSelect;

/** An item to queue. With a `dedupeKey`, a producer that retries while the item is open queues it once. */
export interface DecisionInput {
  workspaceId: string;
  kind: DecisionKind;
  title: string;
  summary?: string;
  sectorId?: string | null;
  processRunId?: string | null;
  effect?: EffectClass | null;
  subjectKind?: string | null;
  subjectId?: string | null;
  approvalId?: string | null;
  payload?: Record<string, unknown>;
  dedupeKey?: string | null;
  dueAt?: Date | null;
  createdBy?: ActorRef | null;
}

/** An agent's approval request: the item only lists it; the approval keeps deciding the effect. */
export const fromApproval = (a: ApprovalRow, processRunId: string | null = null): DecisionInput => ({
  workspaceId: a.workspaceId,
  kind: "action_approval",
  title: a.title,
  summary: a.detail,
  sectorId: a.sectorId,
  processRunId,
  effect: a.effect,
  subjectKind: "approval",
  subjectId: a.id,
  approvalId: a.id,
  payload: { tool: a.tool, agentId: a.agentId },
  dedupeKey: `approval:${a.id}`,
  dueAt: a.expiresAt,
  createdBy: { type: "agent", id: a.agentId },
});

/** Business CI could not decide: the evidence or the criterion is missing from the official knowledge. */
export const fromKnowledgeGap = (g: {
  workspaceId: string;
  sectorId: string | null;
  processRunId?: string | null;
  gap: "gap_criterion" | "gap_evidence";
  question: string;
  detail?: string;
  /** The channel the action came from: only its readers see the item. */
  channelId?: string | null;
  /** What the evaluator was deciding (a step, an action), for the dedupe key. */
  subjectKind: string;
  subjectId: string;
  /** A process step's attempt: each attempt asks once, and a later one gets its own item. */
  attempt?: number | null;
  /** The process of `processRunId`, so the queue links to the run. */
  processId?: string | null;
  createdBy?: ActorRef | null;
}): DecisionInput => ({
  workspaceId: g.workspaceId,
  kind: "knowledge_gap",
  title: g.question,
  summary: g.detail ?? "",
  sectorId: g.sectorId,
  processRunId: g.processRunId ?? null,
  subjectKind: g.subjectKind,
  subjectId: g.subjectId,
  payload: {
    gap: g.gap,
    ...(g.channelId ? { channelId: g.channelId } : {}),
    ...(g.processId ? { processId: g.processId } : {}),
    ...(typeof g.attempt === "number" ? { attempt: g.attempt } : {}),
  },
  // Per waiting run: two runs at the same step each get their item; a retry of one run finds its own.
  dedupeKey: g.processRunId
    ? `gap:${g.processRunId}:${g.subjectKind}:${g.subjectId}${typeof g.attempt === "number" ? `:${g.attempt}` : ""}`
    : `gap:${g.subjectKind}:${g.subjectId}`,
  createdBy: g.createdBy ?? null,
});

/** Promoting a page to official found broken links or a contradicting official page. */
export const fromWikiPromoteConflict = (w: {
  workspaceId: string;
  sectorId: string | null;
  pageId: string;
  pageTitle: string;
  /** The page version the check ran on: a new version is a new check. */
  version: number;
  conflicts: { pageId: string; title: string; reason: string }[];
  createdBy?: ActorRef | null;
}): DecisionInput => ({
  workspaceId: w.workspaceId,
  kind: "wiki_promote_conflict",
  title: w.pageTitle,
  // The conflicting pages may be ones a reader of this page does not read: their details stay in the
  // payload, which the queue filters per reader.
  summary: "",
  sectorId: w.sectorId,
  subjectKind: "page",
  subjectId: w.pageId,
  payload: { version: w.version, conflicts: w.conflicts },
  dedupeKey: `promote:${w.pageId}:${w.version}`,
  createdBy: w.createdBy ?? null,
});

/** What a cross-sector objection is about: a debate of its own, or a process step's `debate_check`. */
type DebateSubject =
  | { subjectKind?: "debate"; debateId: string; processRunId?: string | null }
  | { subjectKind: "process_step"; processRunId: string; processId: string; stepId: string; attempt: number };

/**
 * A headless debate between sectors concluded with an objection a person settles. A process step's objection
 * is an item of the step (`process_step`), one per attempt, that links to the run: there is no debate page.
 */
export const fromCrossSectorDebate = (
  d: DebateSubject & {
    workspaceId: string;
    sectorId: string | null;
    question: string;
    synthesis: string;
    objection: string;
    sectors: string[];
    effect?: EffectClass | null;
  },
): DecisionInput => ({
  workspaceId: d.workspaceId,
  kind: "cross_sector_debate",
  title: d.question,
  summary: d.synthesis,
  sectorId: d.sectorId,
  processRunId: d.processRunId ?? null,
  effect: d.effect ?? null,
  ...(d.subjectKind === "process_step"
    ? {
        subjectKind: "process_step",
        subjectId: d.stepId,
        payload: {
          objection: d.objection,
          sectors: d.sectors,
          processId: d.processId,
          stepId: d.stepId,
          attempt: d.attempt,
        },
        dedupeKey: `debate:${d.processRunId}:${d.stepId}:${d.attempt}`,
      }
    : {
        subjectKind: "debate",
        subjectId: d.debateId,
        payload: { objection: d.objection, sectors: d.sectors },
        dedupeKey: `debate:${d.debateId}`,
      }),
  createdBy: null,
});

/** A knowledge watcher saw a base fact contradict an official page. */
export const fromPremiseChallenged = (p: {
  workspaceId: string;
  sectorId: string | null;
  watcherId: string;
  pageId: string;
  /** The Base's host page when distinct from `pageId`: readers must also read it. */
  hostPageId?: string | null;
  /** On a linked view, the source Base's host page when distinct from both: readers must also read it. */
  sourceHostPageId?: string | null;
  title: string;
  observed: string;
  /** The domain event that carried it: one item per event. */
  eventId: string;
}): DecisionInput => ({
  workspaceId: p.workspaceId,
  kind: "premise_challenged",
  title: p.title,
  summary: p.observed,
  sectorId: p.sectorId,
  subjectKind: "page",
  subjectId: p.pageId,
  payload: {
    watcherId: p.watcherId,
    eventId: p.eventId,
    ...(p.hostPageId ? { hostPageId: p.hostPageId } : {}),
    ...(p.sourceHostPageId ? { sourceHostPageId: p.sourceHostPageId } : {}),
  },
  dedupeKey: `premise:${p.eventId}`,
  createdBy: null,
});

/** An answer as the resolve route takes it: trimmed, 1 to 200 characters. */
function answerOption(option: string): string {
  const out = option.trim();
  if (out.length === 0 || out.length > 200)
    throw badRequest("Each option of a process question has 1 to 200 characters", { field: "options" });
  return out;
}

/** A process step waits for a person's answer. */
export const fromProcessAsk = (s: {
  workspaceId: string;
  sectorId: string;
  processRunId: string;
  stepId: string;
  attempt: number;
  question: string;
  options?: string[];
  /** With options, whether an answer outside them is also taken. */
  allowFreeText?: boolean;
  dueAt?: Date | null;
}): DecisionInput => ({
  workspaceId: s.workspaceId,
  kind: "process_ask",
  title: s.question,
  sectorId: s.sectorId,
  processRunId: s.processRunId,
  subjectKind: "process_step",
  subjectId: s.stepId,
  payload: {
    stepId: s.stepId,
    attempt: s.attempt,
    options: (s.options ?? []).map(answerOption),
    allowFreeText: s.allowFreeText ?? false,
  },
  dedupeKey: `ask:${s.processRunId}:${s.stepId}:${s.attempt}`,
  dueAt: s.dueAt ?? null,
  createdBy: null,
});

/** A desk conversation the runtime handed to a person. */
export const fromDeskHandoff = (h: {
  workspaceId: string;
  sectorId: string | null;
  bridgeId: string;
  conversationId: string;
  reason: string;
  title: string;
}): DecisionInput => ({
  workspaceId: h.workspaceId,
  kind: "desk_handoff",
  title: h.title,
  summary: h.reason,
  sectorId: h.sectorId,
  subjectKind: "desk_conversation",
  subjectId: h.conversationId,
  payload: { bridgeId: h.bridgeId },
  // Per sector: after a rebind, the new sector gets its own item while the old one is still open.
  dedupeKey: `handoff:${h.bridgeId}:${h.conversationId}:${h.sectorId}`,
  createdBy: null,
});

/**
 * Where an approval's item stands. The approval is the source of truth (it may be decided from its own card),
 * so the item reads its status from there.
 */
export function approvalStatus(status: ApprovalRow["status"]): DecisionStatus {
  if (status === "pending") return "pending";
  if (status === "approved" || status === "rejected") return "resolved";
  return status;
}

/**
 * The row as the API shows it. An approval's item reads its status, effect and text from the approval as it
 * is now (an edit before approving changes them); `seesWork` false hides the sector and run of an approval
 * from a reader outside that work.
 */
export function toDecisionItem(
  row: DecisionRow,
  approval?: Pick<ApprovalRow, "detail" | "effect" | "status" | "title"> | null,
  seesWork = true,
): DecisionItem {
  const a = row.kind === "action_approval" ? approval : null;
  return {
    id: row.id,
    approvalId: row.approvalId,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy ?? null,
    dueAt: row.dueAt?.toISOString() ?? null,
    effect: a ? a.effect : (row.effect ?? null),
    kind: row.kind,
    payload: row.payload,
    processRunId: seesWork ? row.processRunId : null,
    resolution: row.resolution ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    sectorId: seesWork ? row.sectorId : null,
    status: a ? approvalStatus(a.status) : row.status,
    subjectId: row.subjectId,
    subjectKind: row.subjectKind,
    summary: a ? a.detail : row.summary,
    title: a ? a.title : row.title,
    updatedAt: row.updatedAt.toISOString(),
  };
}
