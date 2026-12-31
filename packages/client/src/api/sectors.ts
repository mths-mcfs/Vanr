import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e, NOTHING } from "../endpoint.ts";
import * as s from "../schema.ts";
import { SectorActivitySummary, SectorBudgetStatus } from "./shapes.ts";

const W = "/api/v1/workspaces/:workspaceId/sectors" as const;
const S = `${W}/:sectorId` as const;
const One = s.field("sector", C.Sector);

export interface CreateSectorGrantBody {
  resourceKind: T.SectorGrantKind;
  resourceId: string;
  mode?: T.SectorGrantMode;
  policy?: Record<string, unknown>;
}

export const sectors = {
  listSectors: e("GET", W, s.field("sectors", s.array(C.Sector))).query<{ archived?: "0" | "1" }>(),
  listSectorSummaries: e("GET", `${W}/summary`, s.field("summaries", s.array(SectorActivitySummary))).query<{
    window?: T.CoverageWindow;
  }>(),
  createSector: e("POST", W, One).body<T.SectorInput>(),
  getSector: e("GET", S, One),
  updateSector: e("PATCH", S, One).body<T.SectorPatch>(),
  /** Fails with 409 `sector.has_history` if the sector has history. */
  deleteSector: e("DELETE", S, NOTHING),
  archiveSector: e("POST", `${S}/archive`, One),
  pauseSector: e("POST", `${S}/pause`, One).body<{ reason?: string | null }>(),
  resumeSector: e("POST", `${S}/resume`, One),
  getSectorBudget: e("GET", `${S}/budget`, s.field("budget", SectorBudgetStatus)),
  listSectorMembers: e("GET", `${S}/members`, s.field("members", s.array(C.SectorMember))),
  setSectorMember: e("PUT", `${S}/members/:userId`, s.field("member", C.SectorMember)).body<{
    role: T.SectorMemberRole;
  }>(),
  deleteSectorMember: e("DELETE", `${S}/members/:userId`, NOTHING),
  listSectorGrants: e("GET", `${S}/grants`, s.field("grants", s.array(C.SectorGrant))).query<{
    revoked?: "0" | "1";
  }>(),
  createSectorGrant: e("POST", `${S}/grants`, s.field("grant", C.SectorGrant)).body<CreateSectorGrantBody>(),
  revokeSectorGrant: e("DELETE", `${S}/grants/:grantId`, s.field("grant", C.SectorGrant)),
};
