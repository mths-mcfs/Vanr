// The decision queue: everything that waits for a person, in one list.

import type { EffectClass } from "./approvals.ts";
import type { ActorRef } from "./common.ts";

export type DecisionKind =
  | "action_approval"
  | "cross_sector_debate"
  | "desk_handoff"
  | "knowledge_gap"
  | "premise_challenged"
  | "process_ask"
  | "wiki_promote_conflict";

export type DecisionStatus = "canceled" | "dismissed" | "expired" | "pending" | "resolved";

export type DeskKnowledgeAction = "none" | "base_record" | "faq_external" | "policy";

export type WikiPromotionOutcome = "promoted" | "conflicts" | "over_budget" | "failed";

export interface DeskBaseRecordRef {
  databaseId?: string | null;
  rowId?: string | null;
  summary?: string | null;
}

export interface DeskDecisionActions {
  replyCustomer?: { text: string } | null;
  knowledgeAction?: DeskKnowledgeAction;
  baseRecord?: DeskBaseRecordRef | null;
  resumeAi?: boolean;
  overrideOperatorPause?: boolean;
}

export interface DecisionResolution {
  choice: string;
  note: string | null;
  precedentId?: string | null;
  wikiPageId?: string | null;
  wikiPromotion?: WikiPromotionOutcome | null;
  deskActions?: DeskDecisionActions | null;
}

export interface DecisionItem {
  id: string;
  approvalId: string | null;
  createdAt: string;
  createdBy: ActorRef | null;
  dueAt: string | null;
  effect: EffectClass | null;
  kind: DecisionKind;
  payload: Record<string, unknown>;
  processRunId: string | null;
  resolution: DecisionResolution | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  sectorId: string | null;
  status: DecisionStatus;
  subjectId: string | null;
  subjectKind: string | null;
  summary: string;
  title: string;
  updatedAt: string;
}

export type CoverageWindow = "7d" | "30d";

/** How much of a sector's work decided itself in the window: automatic, blocked, or a knowledge gap. */
export interface KnowledgeCoverage {
  automatic: number;
  blocked: number;
  gaps: number;
  sectorId: string | null;
  total: number;
  window: CoverageWindow;
}

export interface DecisionBriefOption {
  choice: string;
  consequence?: string | null;
  label: string;
  recommended?: boolean;
}

export interface DecisionBriefEvidence {
  excerpt?: string | null;
  href?: string | null;
  kind: string;
  label: string;
  refId?: string | null;
}

export interface DecisionBrief {
  evidence: DecisionBriefEvidence[];
  ifIgnored: string;
  options: DecisionBriefOption[];
  question: string;
  recommendation: string | null;
  whyNow: string;
}

export type DecisionOutcomeStatus = "ambiguous" | "canceled" | "failed" | "pending" | "succeeded";

export interface DecisionOutcomeRecord {
  id: string;
  createdAt: string;
  decisionItemId: string;
  detail: string | null;
  effectKind: string;
  recordedAt: string;
  status: DecisionOutcomeStatus;
  targetId: string | null;
  targetKind: string | null;
}

export interface ActionableDecisionsSummary {
  byKind: Partial<Record<DecisionKind, number>>;
  bySector: { count: number; sectorId: string | null }[];
  groupCount: number;
  overdue: number;
  total: number;
  updatedAt: string;
}
