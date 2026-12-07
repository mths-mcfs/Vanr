// Knowledge coverage: how much of a sector's work decided itself in the last 7 or 30 days.
//
// - automatic: calls the effect gate let through without a person (its rules, an "always allow", the reviewer);
// - blocked: calls it stopped, denied or sent to a person;
// - gaps: knowledge gaps queued (the official knowledge had no criterion or no evidence to decide).
//
// Without a sector it counts the whole workspace. Every count is filtered by the workspace first: no tenant
// sees another's numbers. The gate's calls count only where the viewer reads their conversation (or the call
// had none), as in the approval stats: the coordinator binds the port for the person it acts for.
import type { CoveragePort, CoverageWindow, KnowledgeCoverage } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { readableChannelsSql } from "../channels";

const { approvals, decisionItems, gateDecisions, runs } = schema;

export const WINDOW_DAYS: Record<CoverageWindow, number> = { "7d": 7, "30d": 30 };

export function coverageFor(db: Db, viewer: { workspaceId: string; userId: string }): CoveragePort {
  return {
    async coverage({ workspaceId, sectorId, window, at }): Promise<KnowledgeCoverage> {
      const since = new Date(at.getTime() - WINDOW_DAYS[window] * 86_400_000);
      const channel = sql`coalesce(${runs.channelId}, ${runs.sourceChannelId}, ${approvals.channelId})`;
      const [gate] = await db
        .select({
          automatic: sql<number>`count(*) filter (where ${gateDecisions.decision} = 'allow')::int`,
          blocked: sql<number>`count(*) filter (where ${gateDecisions.decision} in ('ask', 'deny'))::int`,
        })
        .from(gateDecisions)
        .leftJoin(approvals, eq(approvals.id, gateDecisions.approvalId))
        .leftJoin(runs, eq(runs.id, gateDecisions.runId))
        .where(
          and(
            eq(gateDecisions.workspaceId, workspaceId),
            sql`(${channel} is null or ${channel} in ${readableChannelsSql(viewer)})`,
            sectorId ? eq(gateDecisions.sectorId, sectorId) : undefined,
            gt(gateDecisions.createdAt, since),
            lte(gateDecisions.createdAt, at),
          ),
        );
      const [gaps] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, workspaceId),
            eq(decisionItems.kind, "knowledge_gap"),
            sectorId ? eq(decisionItems.sectorId, sectorId) : undefined,
            gt(decisionItems.createdAt, since),
            lte(decisionItems.createdAt, at),
          ),
        );
      const automatic = Number(gate?.automatic ?? 0);
      const blocked = Number(gate?.blocked ?? 0);
      const gapCount = Number(gaps?.n ?? 0);
      return {
        automatic,
        blocked,
        gaps: gapCount,
        sectorId,
        total: automatic + blocked + gapCount,
        window,
      };
    },
  };
}
