import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e } from "../endpoint.ts";
import { DecisionPage } from "./shapes.ts";

const W = "/api/v1/workspaces/:workspaceId/decisions" as const;
const D = `${W}/:decisionId` as const;

export interface ResolveDecisionBody {
  choice: string;
  note?: string;
  /** Returns 409 if the item changed since approval. */
  payloadHash?: string;
  /** Written in the same transaction (`pageId: null` creates one). */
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
}

export const decisions = {
  listDecisions: e("GET", W, DecisionPage).query<{
    status?: "open" | "closed";
    sectorId?: string;
    kind?: T.DecisionKind;
    cursor?: string;
    limit?: number;
  }>(),
  getDecisionCoverage: e("GET", `${W}/coverage`, C.KnowledgeCoverage).query<{
    window?: T.CoverageWindow;
    sectorId?: string;
  }>(),
  getDecision: e("GET", D, C.DecisionItem),
  resolveDecision: e("POST", `${D}/resolve`, C.DecisionItem).body<ResolveDecisionBody>(),
  dismissDecision: e("POST", `${D}/dismiss`, C.DecisionItem).body<{ note?: string }>(),
};
