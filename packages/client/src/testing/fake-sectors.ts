import type * as T from "@vanr/contract";
import { can } from "@vanr/contract";

export interface FakeSector {
  id: string;
  workspaceId: string;
  name: string;
  archivedAt: string | null;
  memberIds: string[];
  leadIds: string[];
}

export function fakeSectorSummaries(
  sectors: readonly FakeSector[],
  member: Pick<T.Person, "role" | "userId"> & { workspaceId: string },
  query: URLSearchParams,
) {
  const window = query.get("window") ?? "7d";
  if (window !== "7d" && window !== "30d") return null;
  const all = can(member.role, "configure");
  const money = can(member.role, "view_usage");
  return {
    summaries: sectors
      .filter(
        (sec) =>
          sec.workspaceId === member.workspaceId &&
          sec.archivedAt === null &&
          (all || sec.memberIds.includes(member.userId)),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((sec) => ({
        sectorId: sec.id,
        name: sec.name,
        slug: sec.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        status: "active" as const,
        pausedReason: null,
        activeRuns: 0,
        succeeded: 0,
        failed: 0,
        pendingDecisions: 0,
        pendingDecisionsMore: false,
        coverage: { automatic: 0, blocked: 0, gaps: 0, sectorId: sec.id, total: 0, window },
        ...(money ? { spendUsd: 0, capUsd: null } : {}),
      })),
  };
}
