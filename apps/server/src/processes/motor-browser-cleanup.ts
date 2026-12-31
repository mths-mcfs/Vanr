import { schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { type CloseProfileTarget, closeRunnerProfileIfIdle } from "../runners/browser-interventions-runner";

const { browserInterventions: bi, browserProfiles: bp, browserSessions: bs, decisionItems: di } = schema;
const OPEN = ["pending", "active"] as const;

async function closeReleasedTarget(
  deps: Pick<AppDeps, "db" | "runners">,
  target: CloseProfileTarget,
): Promise<void> {
  try {
    await closeRunnerProfileIfIdle({ db: deps.db, runners: deps.runners }, target);
  } catch (err) {
    log.warn("process_browser.cleanup_close_failed", { interventionId: target.interventionId, err });
  }
}

export async function releaseBrowserInterventionById(
  deps: Pick<AppDeps, "db" | "now" | "runners">,
  workspaceId: string,
  sectorId: string,
  interventionId: string,
): Promise<void> {
  const at = deps.now();
  const target = await deps.db.transaction<CloseProfileTarget | null>(async (tx) => {
    const [row] = await tx
      .select()
      .from(bi)
      .where(
        and(
          eq(bi.workspaceId, workspaceId),
          eq(bi.sectorId, sectorId),
          eq(bi.id, interventionId),
          isNull(bi.agentId),
        ),
      )
      .for("update");
    if (!row) return null;
    if (row.status === "pending" || row.status === "active") {
      await tx
        .update(bi)
        .set({ status: "canceled", handledAt: at })
        .where(and(eq(bi.workspaceId, workspaceId), eq(bi.id, row.id)));
    }
    await tx
      .update(di)
      .set({ status: "canceled", updatedAt: at })
      .where(
        and(
          eq(di.workspaceId, workspaceId),
          eq(di.sectorId, sectorId),
          eq(di.subjectKind, "browser_intervention"),
          eq(di.subjectId, row.id),
          eq(di.status, "pending"),
        ),
      );
    if (!row.leaseId) return null;
    const [lease] = await tx
      .select()
      .from(bs)
      .where(and(eq(bs.workspaceId, workspaceId), eq(bs.sectorId, sectorId), eq(bs.id, row.leaseId)))
      .for("update");
    if (lease?.state !== "waiting_human") return null;
    await tx.update(bs).set({ state: "released", releasedAt: at }).where(eq(bs.id, lease.id));
    const [profile] = row.profileId
      ? await tx
          .select({ profileKey: bp.profileKey })
          .from(bp)
          .where(and(eq(bp.workspaceId, workspaceId), eq(bp.id, row.profileId)))
      : [];
    return {
      interventionId: row.id,
      workspaceId,
      sectorId,
      runnerId: row.runnerId,
      profileId: row.profileId,
      profileKey: profile?.profileKey ?? null,
      leaseId: row.leaseId,
    };
  });
  if (!target) return;
  await closeReleasedTarget(deps, target);
}

export async function releaseWaitingLease(
  deps: Pick<AppDeps, "db" | "now" | "runners">,
  input: {
    workspaceId: string;
    sectorId: string;
    runId: string;
    leaseId?: string | null;
    profileId?: string | null;
    generation?: number | null;
    interventionId?: string | null;
  },
): Promise<void> {
  const at = deps.now();
  const targets = await deps.db.transaction<CloseProfileTarget[]>(async (tx) => {
    const conds = [
      eq(bs.workspaceId, input.workspaceId),
      eq(bs.sectorId, input.sectorId),
      eq(bs.holderRunId, input.runId),
      eq(bs.state, "waiting_human"),
      ...(input.leaseId ? [eq(bs.id, input.leaseId)] : []),
      ...(input.profileId ? [eq(bs.profileId, input.profileId)] : []),
      ...(typeof input.generation === "number" ? [eq(bs.generation, input.generation)] : []),
    ];
    const leases = await tx
      .select()
      .from(bs)
      .where(and(...conds))
      .for("update");
    const out: CloseProfileTarget[] = [];
    for (const lease of leases) {
      await tx.update(bs).set({ state: "released", releasedAt: at }).where(eq(bs.id, lease.id));
      const [profile] = await tx
        .select({ profileKey: bp.profileKey })
        .from(bp)
        .where(and(eq(bp.workspaceId, input.workspaceId), eq(bp.id, lease.profileId)));
      out.push({
        interventionId: input.interventionId ?? lease.id,
        workspaceId: input.workspaceId,
        sectorId: input.sectorId,
        runnerId: lease.runnerId,
        profileId: lease.profileId,
        profileKey: profile?.profileKey ?? null,
        leaseId: lease.id,
      });
    }
    return out;
  });
  for (const target of targets) {
    await closeReleasedTarget(deps, target);
  }
}

export async function releaseRunBrowserInterventions(
  deps: Pick<AppDeps, "db" | "now" | "runners">,
  workspaceId: string,
  runId: string,
): Promise<void> {
  const rows = await deps.db
    .select({ id: bi.id, sectorId: bi.sectorId })
    .from(bi)
    .where(
      and(
        eq(bi.workspaceId, workspaceId),
        eq(bi.processRunId, runId),
        isNull(bi.agentId),
        inArray(bi.status, [...OPEN]),
      ),
    );
  for (const row of rows) {
    if (!row.sectorId) continue;
    await releaseBrowserInterventionById(deps, workspaceId, row.sectorId, row.id);
  }
  const stranded = await deps.db
    .select({ sectorId: bs.sectorId })
    .from(bs)
    .where(and(eq(bs.workspaceId, workspaceId), eq(bs.holderRunId, runId), eq(bs.state, "waiting_human")));
  for (const sectorId of new Set(stranded.map((s) => s.sectorId))) {
    await releaseWaitingLease(deps, { workspaceId, sectorId, runId });
  }
}
