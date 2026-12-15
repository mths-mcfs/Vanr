// A sector's activity as one person may see it: its runs in progress, the runs that finished in the window, the
// decisions waiting for a person, its knowledge coverage and, only for whoever may `view_usage`, its month's spend
// against its cap. A plain member reads only the sectors they belong to; whoever configures the workspace reads every
// live one. A sector the person may not see answers 404, as one that doesn't exist.
import { type CoverageWindow, can, type KnowledgeCoverage, type SectorStatus } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, count, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { type BatchCoveragePort, WINDOW_DAYS } from "./decisions/coverage";
import { countOpenDecisionsBySector } from "./decisions/service";
import { notFound } from "./http";
import type { BatchSectorBudgetPort } from "./sectors";

const { sectors, sectorMembers, processRuns } = schema;

/** A run that hasn't finished: it may still act. */
const UNFINISHED = ["queued", "running", "waiting", "paused"] as const;

/** The decisions counted per sector: one page of the queue, so a long queue reads as "at least". */
const DECISIONS_PAGE = 100;

export interface SectorActivityPorts {
  budget: BatchSectorBudgetPort;
  /** The coverage as the viewer sees it (only the conversations they read count). */
  coverage(viewer: { workspaceId: string; userId: string }): BatchCoveragePort;
}

export interface SectorActivity {
  sectorId: string;
  name: string;
  slug: string;
  status: SectorStatus;
  pausedReason: string | null;
  /** Live runs not finished yet (queued, running, waiting or paused). */
  activeRuns: number;
  /** Live runs that finished in the window. */
  succeeded: number;
  failed: number;
  /** Open decisions the viewer sees; `pendingDecisionsMore` when there are more than this. */
  pendingDecisions: number;
  pendingDecisionsMore: boolean;
  coverage: KnowledgeCoverage;
  /** Only for whoever may `view_usage`: the month's spend and cap (null = no cap). */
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
