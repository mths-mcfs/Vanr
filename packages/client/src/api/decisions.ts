import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e } from "../endpoint.ts";
import * as s from "../schema.ts";
import { ActionableDecisionSummary, BatchDecisionResult, DecisionPage } from "./shapes.ts";

const W = "/api/v1/workspaces/:workspaceId/decisions" as const;
const D = `${W}/:decisionId` as const;

export interface ResolveDecisionBody {
  choice: string;
  note?: string;
  payloadHash?: string;
  wiki?: {
    pageId: string | null;
    title: string;
    body: string;
    docKind?: T.WikiDocKind;
    version?: number;
  };
  precedent?: {
    text: string;
    kind?: "decision" | "fact" | "lesson" | "preference";
    path?: string | null;
    supersedes?: string | null;
    scope?: "sector" | "process";
  };
  desk?: T.DeskDecisionActions;
}

export interface BatchResolveDecisionBody {
  items: { id: string; updatedAt: string }[];
  outcome: "resolved" | "dismissed";
  choice: string;
  note?: string | null;
}

export const decisions = {
  listDecisions: e("GET", W, DecisionPage).query<{
    status?: "open" | "closed";
    sectorId?: string;
    kind?: T.DecisionKind;
    order?: "oldest" | "newest";
    urgent?: "1" | "true";
    cursor?: string;
    limit?: number;
  }>(),
  getActionableDecisionSummary: e("GET", `${W}/actionable-summary`, ActionableDecisionSummary),
  getDecisionCoverage: e("GET", `${W}/coverage`, C.KnowledgeCoverage).query<{
    window?: T.CoverageWindow;
    sectorId?: string;
  }>(),
  batchResolveDecisions: e(
    "POST",
    `${W}/batch-resolve`,
    BatchDecisionResult,
  ).body<BatchResolveDecisionBody>(),
  getDecision: e("GET", D, C.DecisionItem),
  getDecisionOutcomes: e("GET", `${D}/outcomes`, s.array(C.DecisionOutcomeRecord)),
  resolveDecision: e("POST", `${D}/resolve`, C.DecisionItem).body<ResolveDecisionBody>(),
  dismissDecision: e("POST", `${D}/dismiss`, C.DecisionItem).body<{ note?: string }>(),
};
