import type {
  ActorRef,
  DecisionBrief,
  DecisionBriefEvidence,
  DecisionItem,
  DecisionKind,
  DecisionStatus,
  EffectClass,
} from "@vanr/contract";
import type { schema } from "@vanr/engine/db";
import { badRequest } from "../http";
import { buildDecisionBrief } from "./brief";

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

export const fromApproval = (
  a: ApprovalRow,
  processRunId: string | null = null,
  brief?: Partial<DecisionBrief>,
): DecisionInput => {
  const evidence: DecisionBriefEvidence[] = [];
  if (a.channelId) evidence.push({ kind: "channel", label: "Channel", refId: a.channelId });
  if (processRunId) evidence.push({ kind: "process_run", label: "Process run", refId: processRunId });
  return {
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
    payload: {
      tool: a.tool,
      agentId: a.agentId,
      brief: buildDecisionBrief(
        {
          question: a.title,
          whyNow: a.detail || `Agent requested permission to run ${a.tool}.`,
          ifIgnored: "The action stays paused until approved, rejected, or expired.",
          options: [
            { choice: "approve", label: "Approve", consequence: "Allows the requested action to run." },
            { choice: "reject", label: "Reject", consequence: "Blocks the requested action." },
          ],
          recommendation: null,
          evidence,
        },
        brief,
      ),
    },
    dedupeKey: `approval:${a.id}`,
    dueAt: a.expiresAt,
    createdBy: { type: "agent", id: a.agentId },
  };
};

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
  brief?: Partial<DecisionBrief>;
}): DecisionInput => {
  const evidence: DecisionBriefEvidence[] = [];
  if (g.channelId) evidence.push({ kind: "channel", label: "Channel", refId: g.channelId });
  if (g.subjectKind === "desk_conversation") {
    evidence.push({
      kind: "desk_conversation",
      label: "Desk conversation",
      refId: g.subjectId,
      ...(g.detail ? { excerpt: g.detail } : {}),
    });
  }
  if (g.processRunId) evidence.push({ kind: "process_run", label: "Process run", refId: g.processRunId });
  const options =
    g.subjectKind === "process_step"
      ? [
          {
            choice: "approve",
            label: "Approve",
            consequence: "Records the resolution and resumes the process step.",
          },
          {
            choice: "reject",
            label: "Reject",
            consequence: "Stops the step with this gap unresolved.",
          },
        ]
      : [];
  return {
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
      brief: buildDecisionBrief(
        {
          question: g.question,
          whyNow:
            g.detail ||
            (g.gap === "gap_criterion"
              ? "No published policy covers the decision criterion."
              : "Required evidence is missing to decide automatically."),
          ifIgnored: g.processRunId
            ? "The waiting process step remains paused until a decision is recorded."
            : "Automated handling stays blocked until this gap is answered.",
          options,
          recommendation: null,
          evidence,
        },
        g.brief,
      ),
    },
    dedupeKey: g.processRunId
      ? `gap:${g.processRunId}:${g.subjectKind}:${g.subjectId}${typeof g.attempt === "number" ? `:${g.attempt}` : ""}`
      : `gap:${g.subjectKind}:${g.subjectId}`,
    createdBy: g.createdBy ?? null,
  };
};

export const fromWikiPromoteConflict = (w: {
  workspaceId: string;
  sectorId: string | null;
  pageId: string;
  pageTitle: string;
  version: number;
  conflicts: { pageId: string; title: string; reason: string }[];
  createdBy?: ActorRef | null;
  brief?: Partial<DecisionBrief>;
}): DecisionInput => ({
  workspaceId: w.workspaceId,
  kind: "wiki_promote_conflict",
  title: w.pageTitle,
  summary: "",
  sectorId: w.sectorId,
  subjectKind: "page",
  subjectId: w.pageId,
  payload: {
    version: w.version,
    conflicts: w.conflicts,
    brief: buildDecisionBrief(
      {
        question: w.pageTitle,
        whyNow:
          "This draft conflicts with existing official wiki content and cannot be promoted automatically.",
        ifIgnored: "The page remains in draft and the previous official version stays active.",
        options: [
          {
            choice: "promote",
            label: "Promote anyway",
            consequence: "Promotes this version despite overlapping official pages.",
          },
          {
            choice: "revise",
            label: "Revise draft",
            consequence: "Keeps the page in draft until conflicts are resolved.",
            recommended: true,
          },
        ],
        recommendation: "revise",
        evidence: [{ kind: "wiki_page", label: w.pageTitle, refId: w.pageId }],
      },
      w.brief,
    ),
  },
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
    brief?: Partial<DecisionBrief>;
  },
): DecisionInput => {
  const isStep = d.subjectKind === "process_step";
  const evidence: DecisionBriefEvidence[] = [
    { kind: "objection", label: "Objection", excerpt: d.objection },
    ...(isStep
      ? [{ kind: "process_run", label: `Step ${d.stepId}`, refId: d.processRunId }]
      : [
          { kind: "debate", label: "Cross-sector debate", refId: d.debateId },
          ...(d.processRunId ? [{ kind: "process_run", label: "Process run", refId: d.processRunId }] : []),
        ]),
  ];
  const brief = buildDecisionBrief(
    {
      question: d.question,
      whyNow: d.synthesis || d.objection,
      ifIgnored: isStep
        ? "The process step stays paused until the cross-sector disagreement is resolved."
        : "The cross-sector disagreement remains open without a binding decision.",
      options: isStep
        ? [
            {
              choice: "approve",
              label: "Approve",
              consequence: "Applies the synthesis and resumes the process step.",
            },
            {
              choice: "reject",
              label: "Reject",
              consequence: "Holds the step on the raised objection.",
            },
          ]
        : [
            {
              choice: "accept_synthesis",
              label: "Accept synthesis",
              consequence: "Adopts the proposed cross-sector resolution.",
            },
            {
              choice: "uphold_objection",
              label: "Uphold objection",
              consequence: "Keeps the raised objection in effect.",
            },
          ],
      recommendation: null,
      evidence,
    },
    d.brief,
  );
  return {
    workspaceId: d.workspaceId,
    kind: "cross_sector_debate",
    title: d.question,
    summary: d.synthesis,
    sectorId: d.sectorId,
    processRunId: d.processRunId ?? null,
    effect: d.effect ?? null,
    ...(isStep
      ? {
          subjectKind: "process_step",
          subjectId: d.stepId,
          payload: {
            objection: d.objection,
            sectors: d.sectors,
            processId: d.processId,
            stepId: d.stepId,
            attempt: d.attempt,
            brief,
          },
          dedupeKey: `debate:${d.processRunId}:${d.stepId}:${d.attempt}`,
        }
      : {
          subjectKind: "debate",
          subjectId: d.debateId,
          payload: { objection: d.objection, sectors: d.sectors, brief },
          dedupeKey: `debate:${d.debateId}`,
        }),
    createdBy: null,
  };
};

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
  brief?: Partial<DecisionBrief>;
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
    depDatabaseIds: [...new Set(p.depDatabaseIds ?? [])],
    ...(p.hostPageId ? { hostPageId: p.hostPageId } : {}),
    ...(p.sourceHostPageId ? { sourceHostPageId: p.sourceHostPageId } : {}),
    brief: buildDecisionBrief(
      {
        question: p.title,
        whyNow: p.observed || "New evidence may contradict this wiki page.",
        ifIgnored: "Agents may continue relying on a premise that is no longer accurate.",
        options: [
          {
            choice: "update_page",
            label: "Update page",
            consequence: "Reviews and updates the wiki page to match the observed fact.",
          },
          {
            choice: "keep_page",
            label: "Keep page",
            consequence: "Keeps the current page as authoritative.",
          },
        ],
        recommendation: null,
        evidence: [
          {
            kind: "wiki_page",
            label: p.title,
            refId: p.pageId,
            ...(p.observed ? { excerpt: p.observed } : {}),
          },
        ],
      },
      p.brief,
    ),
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
  brief?: Partial<DecisionBrief>;
}): DecisionInput => {
  const options = (s.options ?? []).map(answerOption);
  return {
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
      options,
      allowFreeText: s.allowFreeText ?? false,
      brief: buildDecisionBrief(
        {
          question: s.question,
          whyNow: `Process step ${s.stepId} is waiting for input before continuing.`,
          ifIgnored: "The process run stays waiting until answered or expired.",
          options: options.map((choice) => ({ choice, label: choice })),
          recommendation: null,
          evidence: [{ kind: "process_run", label: `Step ${s.stepId}`, refId: s.processRunId }],
        },
        s.brief,
      ),
    },
    dedupeKey: `ask:${s.processRunId}:${s.stepId}:${s.attempt}`,
    dueAt: s.dueAt ?? null,
    createdBy: null,
  };
};

export const fromDeskHandoff = (h: {
  workspaceId: string;
  sectorId: string | null;
  bridgeId: string;
  conversationId: string;
  destinationEpoch?: number | null;
  reason: string;
  title: string;
  brief?: Partial<DecisionBrief>;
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
    brief: buildDecisionBrief(
      {
        question: h.title,
        whyNow: h.reason || "This conversation was handed off to a human.",
        ifIgnored: "The customer remains waiting for a human response.",
        options: [
          {
            choice: "taken",
            label: "Take over conversation",
            consequence: "Assigns the handoff and records how the customer should be answered.",
            recommended: true,
          },
        ],
        recommendation: "taken",
        evidence: [
          {
            kind: "desk_conversation",
            label: "Desk conversation",
            refId: h.conversationId,
            ...(h.reason ? { excerpt: h.reason } : {}),
          },
        ],
      },
      h.brief,
    ),
  },
  dedupeKey: `handoff:${h.bridgeId}:${h.conversationId}:${h.sectorId}`,
  createdBy: null,
});

export function approvalStatus(status: ApprovalRow["status"]): DecisionStatus {
  if (status === "pending") return "pending";
  if (status === "approved" || status === "rejected") return "resolved";
  return status;
}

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
