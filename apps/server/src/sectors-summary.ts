import { type CoverageWindow, can, type KnowledgeCoverage, type SectorStatus } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, count, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { type BatchCoveragePort, WINDOW_DAYS } from "./decisions/coverage";
import { countOpenDecisionsBySector } from "./decisions/service";
import { notFound } from "./http";
import type { BatchSectorBudgetPort } from "./sectors";

const { sectors, sectorMembers, processRuns } = schema;

const UNFINISHED = ["queued", "running", "waiting", "paused"] as const;

const DECISIONS_PAGE = 100;

export interface SectorActivityPorts {
  budget: BatchSectorBudgetPort;
  coverage(viewer: { workspaceId: string; userId: string }): BatchCoveragePort;
}

export interface SectorActivity {
  sectorId: string;
  name: string;
  slug: string;
  status: SectorStatus;
  pausedReason: string | null;
  activeRuns: number;
  succeeded: number;
  failed: number;
  pendingDecisions: number;
  pendingDecisionsMore: boolean;
  coverage: KnowledgeCoverage;
  spendUsd?: number;
  capUsd?: number | null;
}

export async function summarizeSectorActivity(
  db: Db,
  ports: SectorActivityPorts,
  me: WorkspaceMember,
  opts: { sectorId?: string; window: CoverageWindow; at: Date },
): Promise<SectorActivity[]> {
  const all = can(me.role, "configure");
  const rows = await db
    .select()
    .from(sectors)
    .where(
      and(
        eq(sectors.workspaceId, me.workspaceId),
        isNull(sectors.archivedAt),
        opts.sectorId ? eq(sectors.id, opts.sectorId) : undefined,
        all
          ? undefined
          : inArray(
              sectors.id,
              db
                .select({ id: sectorMembers.sectorId })
                .from(sectorMembers)
                .where(
                  and(eq(sectorMembers.workspaceId, me.workspaceId), eq(sectorMembers.userId, me.userId)),
                ),
            ),
      ),
    )
    .orderBy(sectors.name)
    .limit(100);
  if (opts.sectorId && rows.length === 0) throw notFound("Sector not found");
  if (rows.length === 0) return [];
  const ids = rows.map((s) => s.id);
  const since = new Date(opts.at.getTime() - WINDOW_DAYS[opts.window] * 86_400_000);
  const live = and(
    eq(processRuns.workspaceId, me.workspaceId),
    inArray(processRuns.sectorId, ids),
    eq(processRuns.mode, "live"),
  );
  const unfinished = await db
    .select({ sectorId: processRuns.sectorId, n: count() })
    .from(processRuns)
    .where(and(live, inArray(processRuns.status, [...UNFINISHED])))
    .groupBy(processRuns.sectorId);
  const finished = await db
    .select({ sectorId: processRuns.sectorId, status: processRuns.status, n: count() })
    .from(processRuns)
    .where(
      and(
        live,
        inArray(processRuns.status, ["succeeded", "failed"]),
        gt(processRuns.finishedAt, since),
        lte(processRuns.finishedAt, opts.at),
      ),
    )
    .groupBy(processRuns.sectorId, processRuns.status);
  const active = new Map(unfinished.map((r) => [r.sectorId, r.n]));
  const succeededBySector = new Map<string, number>();
  const failedBySector = new Map<string, number>();
  for (const r of finished) {
    if (r.status === "succeeded") succeededBySector.set(r.sectorId, r.n);
    else if (r.status === "failed") failedBySector.set(r.sectorId, r.n);
  }
  const openDecisions = await countOpenDecisionsBySector(db, me, ids);
  const money = can(me.role, "view_usage");
  const coveragePort = ports.coverage({ workspaceId: me.workspaceId, userId: me.userId });
  const batchedCoverage = coveragePort.coverageBatch
    ? await coveragePort.coverageBatch({
        workspaceId: me.workspaceId,
        sectorIds: ids,
        window: opts.window,
        at: opts.at,
      })
    : null;
  const batchedBudgets =
    money && ports.budget.statuses
      ? await ports.budget.statuses({
          workspaceId: me.workspaceId,
          sectorIds: ids,
          at: opts.at,
        })
      : null;
  const out: SectorActivity[] = [];
  for (const s of rows) {
    const rawOpen = openDecisions.get(s.id) ?? 0;
    const coverage =
      batchedCoverage?.get(s.id) ??
      (await coveragePort.coverage({
        workspaceId: me.workspaceId,
        sectorId: s.id,
        window: opts.window,
        at: opts.at,
      }));
    const item: SectorActivity = {
      sectorId: s.id,
      name: s.name,
      slug: s.slug,
      status: s.status,
      pausedReason: s.pausedReason,
      activeRuns: active.get(s.id) ?? 0,
      succeeded: succeededBySector.get(s.id) ?? 0,
      failed: failedBySector.get(s.id) ?? 0,
      pendingDecisions: Math.min(rawOpen, DECISIONS_PAGE),
      pendingDecisionsMore: rawOpen > DECISIONS_PAGE,
      coverage,
    };
    if (money) {
      const b =
        batchedBudgets?.get(s.id) ??
        (await ports.budget.status({ workspaceId: me.workspaceId, sectorId: s.id, at: opts.at }));
      item.spendUsd = b.spentUsd;
      item.capUsd = b.limitUsd;
    }
    out.push(item);
  }
  return out;
}
