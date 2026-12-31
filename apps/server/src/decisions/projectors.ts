import type { ActorRef, DecisionItem, DecisionKind, DecisionStatus, EffectClass } from "@vanr/contract";
import type { schema } from "@vanr/engine/db";
import { badRequest } from "../http";

export type DecisionRow = typeof schema.decisionItems.$inferSelect;
type ApprovalRow = typeof schema.approvals.$inferSelect;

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

export const fromKnowledgeGap = (g: {
  workspaceId: string;
  sectorId: string | null;
  processRunId?: string | null;
  gap: "gap_criterion" | "gap_evidence";
  question: string;
  detail?: string;
  channelId?: string | null;
  bridgeId?: string | null;
  destinationEpoch?: number | null;
  subjectKind: string;
  subjectId: string;
  attempt?: number | null;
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
    ...(g.bridgeId ? { bridgeId: g.bridgeId } : {}),
    ...(typeof g.destinationEpoch === "number" ? { destinationEpoch: g.destinationEpoch } : {}),
    ...(g.processId ? { processId: g.processId } : {}),
    ...(typeof g.attempt === "number" ? { attempt: g.attempt } : {}),
  },
  dedupeKey: g.processRunId
    ? `gap:${g.processRunId}:${g.subjectKind}:${g.subjectId}${typeof g.attempt === "number" ? `:${g.attempt}` : ""}`
    : `gap:${g.subjectKind}:${g.subjectId}`,
  createdBy: g.createdBy ?? null,
});

export const fromWikiPromoteConflict = (w: {
  workspaceId: string;
  sectorId: string | null;
  pageId: string;
  pageTitle: string;
  version: number;
  conflicts: { pageId: string; title: string; reason: string }[];
  createdBy?: ActorRef | null;
}): DecisionInput => ({
  workspaceId: w.workspaceId,
  kind: "wiki_promote_conflict",
  title: w.pageTitle,
  // Keep conflicting page details in payload so the queue filters them per reader.
  summary: "",
  sectorId: w.sectorId,
  subjectKind: "page",
  subjectId: w.pageId,
  payload: { version: w.version, conflicts: w.conflicts },
  dedupeKey: `promote:${w.pageId}:${w.version}`,
  createdBy: w.createdBy ?? null,
});

type DebateSubject =
  | { subjectKind?: "debate"; debateId: string; processRunId?: string | null }
  | { subjectKind: "process_step"; processRunId: string; processId: string; stepId: string; attempt: number };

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

export const fromPremiseChallenged = (p: {
  workspaceId: string;
  sectorId: string | null;
  watcherId: string;
  pageId: string;
  databaseId?: string | null;
  sourceDatabaseId?: string | null;
  depDatabaseIds?: string[] | null;
  hostPageId?: string | null;
  sourceHostPageId?: string | null;
  title: string;
  observed: string;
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
    ...(p.databaseId ? { databaseId: p.databaseId } : {}),
    ...(p.sourceDatabaseId ? { sourceDatabaseId: p.sourceDatabaseId } : {}),
    ...(p.depDatabaseIds?.length ? { depDatabaseIds: [...new Set(p.depDatabaseIds)] } : {}),
    ...(p.hostPageId ? { hostPageId: p.hostPageId } : {}),
    ...(p.sourceHostPageId ? { sourceHostPageId: p.sourceHostPageId } : {}),
  },
  dedupeKey: `premise:${p.eventId}`,
  createdBy: null,
});

function answerOption(option: string): string {
  const out = option.trim();
  if (out.length === 0 || out.length > 200)
    throw badRequest("Each option of a process question has 1 to 200 characters", { field: "options" });
  return out;
}

export const fromProcessAsk = (s: {
  workspaceId: string;
  sectorId: string;
  processRunId: string;
  stepId: string;
  attempt: number;
  question: string;
  options?: string[];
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

export const fromDeskHandoff = (h: {
  workspaceId: string;
  sectorId: string | null;
  bridgeId: string;
  conversationId: string;
  destinationEpoch?: number | null;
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
  payload: {
    bridgeId: h.bridgeId,
    ...(typeof h.destinationEpoch === "number" ? { destinationEpoch: h.destinationEpoch } : {}),
  },
  dedupeKey: `handoff:${h.bridgeId}:${h.conversationId}:${h.sectorId}`,
  createdBy: null,
});

export function approvalStatus(status: ApprovalRow["status"]): DecisionStatus {
  if (status === "pending") return "pending";
  if (status === "approved" || status === "rejected") return "resolved";
  return status;
}

/** Reads approval status/effect live; `seesWork` false hides sector/run from outside readers. */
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
