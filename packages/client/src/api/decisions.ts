// Decisions: one queue for what waits on a person (approvals, knowledge gaps, process asks, handoffs).
import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e } from "../endpoint.ts";
import { DecisionPage } from "./shapes.ts";

const W = "/api/v1/workspaces/:workspaceId/decisions" as const;
const D = `${W}/:decisionId` as const;

export interface ResolveDecisionBody {
  choice: string;
  note?: string;
  /** The payload the person saw; a changed item answers 409. */
  payloadHash?: string;
  /** A wiki page written in the same transaction as the resolution (`pageId: null` creates one). */
  wiki?: {
    pageId: string | null;
    title: string;
    body: string;
    docKind?: T.WikiDocKind;
    version?: number;
  };
  /** A precedent for the sector or the process, written in the same transaction. */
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
  /** How much the official knowledge decided alone, for a sector or the workspace. */
  getDecisionCoverage: e("GET", `${W}/coverage`, C.KnowledgeCoverage).query<{
    window?: T.CoverageWindow;
    sectorId?: string;
  }>(),
  getDecision: e("GET", D, C.DecisionItem),
  resolveDecision: e("POST", `${D}/resolve`, C.DecisionItem).body<ResolveDecisionBody>(),
  dismissDecision: e("POST", `${D}/dismiss`, C.DecisionItem).body<{ note?: string }>(),
};
