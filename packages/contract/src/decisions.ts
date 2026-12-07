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

/** How a person resolved an item, and what it wrote down so the next case decides itself. */
export interface DecisionResolution {
  choice: string;
  note: string | null;
  /** A precedent saved with the decision (memory item id). */
  precedentId?: string | null;
  /** A wiki page written with the decision. */
  wikiPageId?: string | null;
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
