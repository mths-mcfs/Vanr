// A sector's activity as one person may see it: its runs in progress, the runs that finished in the window, the
// decisions waiting for a person, its knowledge coverage and, only for whoever may `view_usage`, its month's spend
// against its cap. A plain member reads only the sectors they belong to; whoever configures the workspace reads every
// live one. A sector the person may not see answers 404, as one that doesn't exist.
import {
  type CoveragePort,
  type CoverageWindow,
  can,
  type KnowledgeCoverage,
  type SectorBudgetPort,
  type SectorStatus,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, count, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { WINDOW_DAYS } from "./decisions/coverage";
import { listDecisions } from "./decisions/service";
import { notFound } from "./http";

const { sectors, sectorMembers, processRuns } = schema;

/** A run that hasn't finished: it may still act. */
const UNFINISHED = ["queued", "running", "waiting", "paused"] as const;

/** The decisions counted per sector: one page of the queue, so a long queue reads as "at least". */
const DECISIONS_PAGE = 100;

export interface SectorActivityPorts {
  budget: SectorBudgetPort;
  /** The coverage as the viewer sees it (only the conversations they read count). */
  coverage(viewer: { workspaceId: string; userId: string }): CoveragePort;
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
  const ended = (sectorId: string, status: "succeeded" | "failed") =>
    finished.find((r) => r.sectorId === sectorId && r.status === status)?.n ?? 0;
  const money = can(me.role, "view_usage");
  const coverage = ports.coverage({ workspaceId: me.workspaceId, userId: me.userId });
  const out: SectorActivity[] = [];
  for (const s of rows) {
    // The queue's own visibility: an approval from a conversation the viewer doesn't read doesn't count.
    const open = await listDecisions(db, me, { status: "open", sectorId: s.id, limit: DECISIONS_PAGE });
    const item: SectorActivity = {
      sectorId: s.id,
      name: s.name,
      slug: s.slug,
      status: s.status,
      pausedReason: s.pausedReason,
      activeRuns: active.get(s.id) ?? 0,
      succeeded: ended(s.id, "succeeded"),
      failed: ended(s.id, "failed"),
      pendingDecisions: open.decisions.length,
      pendingDecisionsMore: open.nextCursor !== null,
      coverage: await coverage.coverage({
        workspaceId: me.workspaceId,
        sectorId: s.id,
        window: opts.window,
        at: opts.at,
      }),
    };
    if (money) {
      const b = await ports.budget.status({ workspaceId: me.workspaceId, sectorId: s.id, at: opts.at });
      item.spendUsd = b.spentUsd;
      item.capUsd = b.limitUsd;
    }
    out.push(item);
  }
  return out;
}
