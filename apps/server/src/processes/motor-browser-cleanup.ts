import type { ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { type CloseProfileTarget, closeRunnerProfileIfIdle } from "../runners/browser-interventions-runner";
import { recordStepArtifacts } from "./artifacts";
import { fromKey, keyOutput } from "./motor-effects";
import { errorText, isTerminal, type RunRow, StepError, type StepRow } from "./motor-ports";
import { outputTooLarge } from "./simulate";

const {
  browserInterventions: bi,
  browserProfiles: bp,
  browserSessions: bs,
  decisionItems: di,
  processRuns,
  processRunSteps,
} = schema;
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
    states?: readonly ("waiting_human" | "active")[];
  },
): Promise<void> {
  const at = deps.now();
  const states = input.states ?? (["waiting_human", "active"] as const);
  const targets = await deps.db.transaction<CloseProfileTarget[]>(async (tx) => {
    const conds = [
      eq(bs.workspaceId, input.workspaceId),
      eq(bs.sectorId, input.sectorId),
      eq(bs.holderRunId, input.runId),
      inArray(bs.state, [...states]),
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
    .where(
      and(
        eq(bs.workspaceId, workspaceId),
        eq(bs.holderRunId, runId),
        inArray(bs.state, ["waiting_human", "active"]),
      ),
    );
  for (const sectorId of new Set(stranded.map((s) => s.sectorId))) {
    await releaseWaitingLease(deps, { workspaceId, sectorId, runId });
  }
}

export async function readLeaseStatus(
  deps: Pick<AppDeps, "db">,
  workspaceId: string,
  sectorId: string,
  leaseId: string | null,
): Promise<{ state: string; expiresAt: Date } | null> {
  if (!leaseId) return null;
  const [row] = await deps.db
    .select({ state: bs.state, expiresAt: bs.expiresAt })
    .from(bs)
    .where(and(eq(bs.workspaceId, workspaceId), eq(bs.sectorId, sectorId), eq(bs.id, leaseId)));
  return row ?? null;
}

export async function transitionOwnedEffectKey(
  deps: Pick<AppDeps, "db">,
  key: string,
  ownerId: string,
  status: "done" | "failed",
  output: { content: string; isError: boolean },
  parseMeta: (raw: { content: string; isError: boolean } | null) => Record<string, unknown> = fromKey,
): Promise<boolean> {
  const { effectKeys } = schema;
  return deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(effectKeys).where(eq(effectKeys.key, key)).for("update");
    const meta = row?.output ? parseMeta(row.output) : null;
    if (row?.status !== "pending" || meta?.ownerId !== ownerId) return false;
    await tx.update(effectKeys).set({ status, output }).where(eq(effectKeys.key, key));
    return true;
  });
}

export async function failWaitingStep(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  err: StepError,
): Promise<void> {
  const at = deps.now();
  await deps.db.transaction(async (tx) => {
    const [failed] = await tx
      .update(processRunSteps)
      .set({
        status: "failed",
        error: errorText(err),
        output: { errorCode: err.code, retryable: false },
        finishedAt: at,
      })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")))
      .returning({ id: processRunSteps.id });
    if (!failed) return;
    await tx
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
      .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
  });
}

export async function completeWaitingStep(
  deps: AppDeps,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  key: string,
  persistedOutput: Record<string, unknown>,
  finalizeLease?: () => Promise<void>,
  ownerId?: string,
): Promise<void> {
  const at = deps.now();
  const big = outputTooLarge(persistedOutput);
  const bigMsg = "The browser step's output exceeds the size limit";
  if (big) {
    if (ownerId) {
      const owned = await transitionOwnedEffectKey(deps, key, ownerId, "failed", {
        content: JSON.stringify({ errorCode: "process.output_too_large", message: bigMsg }),
        isError: true,
      });
      await finalizeLease?.();
      if (!owned) return;
    } else {
      await finalizeLease?.();
    }
    await failWaitingStep(deps, run, row, new StepError("process.output_too_large", bigMsg, false));
    return;
  }
  if (ownerId) {
    const owned = await transitionOwnedEffectKey(deps, key, ownerId, "done", keyOutput(persistedOutput));
    await finalizeLease?.();
    if (!owned) return;
  } else {
    await finalizeLease?.();
  }
  await deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ status: processRunSteps.status })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    if (cur?.status !== "waiting") return;
    const [liveRun] = await tx
      .select({ status: processRuns.status })
      .from(processRuns)
      .where(eq(processRuns.id, run.id))
      .for("no key update");
    if (!liveRun || isTerminal(liveRun.status)) return;
    const [done] = await tx
      .update(processRunSteps)
      .set({ status: "succeeded", output: persistedOutput, effectKey: key, finishedAt: at })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")))
      .returning({ id: processRunSteps.id });
    if (!done) return;
    await tx
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
      .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
    await recordStepArtifacts(tx, {
      run,
      step,
      output: persistedOutput,
      decisionItemId: row.decisionItemId,
      untrusted: true,
      at,
    });
  });
}
