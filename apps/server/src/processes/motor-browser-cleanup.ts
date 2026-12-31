import type { ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq, gte, inArray, isNull } from "drizzle-orm";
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
      ...(typeof input.generation === "number" ? [gte(bs.generation, input.generation)] : []),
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
): Promise<{ state: string; expiresAt: Date; generation: number; releasedAt: Date | null } | null> {
  if (!leaseId) return null;
  const [row] = await deps.db
    .select({
      state: bs.state,
      expiresAt: bs.expiresAt,
      generation: bs.generation,
      releasedAt: bs.releasedAt,
    })
    .from(bs)
    .where(and(eq(bs.workspaceId, workspaceId), eq(bs.sectorId, sectorId), eq(bs.id, leaseId)));
  return row ?? null;
}

export async function transitionOwnedEffectKey(
  deps: Pick<AppDeps, "db" | "now">,
  key: string,
  ownerId: string,
  status: "done" | "failed",
  output: { content: string; isError: boolean },
  parseMeta: (raw: { content: string; isError: boolean } | null) => Record<string, unknown> = fromKey,
): Promise<"ok" | "expired" | "lost"> {
  const { effectKeys } = schema;
  return deps.db.transaction(async (tx) => {
    const [row] = await tx.select().from(effectKeys).where(eq(effectKeys.key, key)).for("update");
    const meta = row?.output ? parseMeta(row.output) : null;
    if (row?.status !== "pending" || meta?.ownerId !== ownerId) return "lost";
    if (status === "done") {
      const expMs = typeof meta.expiresAt === "string" ? Date.parse(meta.expiresAt) : Number.NaN;
      if (Number.isFinite(expMs) && deps.now().getTime() >= expMs) {
        await tx
          .update(effectKeys)
          .set({
            status: "failed",
            output: {
              content: JSON.stringify({
                errorCode: "process.step_timeout",
                message: "Approved browser execution claim expired before completion",
              }),
              isError: true,
            },
          })
          .where(eq(effectKeys.key, key));
        return "expired";
      }
    }
    await tx.update(effectKeys).set({ status, output }).where(eq(effectKeys.key, key));
    return "ok";
  });
}

export async function assertApprovedDispatchEligible(
  deps: Pick<AppDeps, "db" | "now">,
  input: {
    workspaceId: string;
    sectorId: string;
    runId: string;
    stepRowId: string;
    key: string;
    ownerId: string;
    leaseId: string;
    leaseGeneration: number;
  },
): Promise<void> {
  const { effectKeys } = schema;
  const [snap] = await deps.db
    .select({
      runStatus: processRuns.status,
      stepStatus: processRunSteps.status,
      keyStatus: effectKeys.status,
      keyOutput: effectKeys.output,
      leaseState: bs.state,
      leaseReleasedAt: bs.releasedAt,
      leaseGeneration: bs.generation,
      leaseExpiresAt: bs.expiresAt,
    })
    .from(processRuns)
    .leftJoin(processRunSteps, eq(processRunSteps.id, input.stepRowId))
    .leftJoin(effectKeys, eq(effectKeys.key, input.key))
    .leftJoin(
      bs,
      and(eq(bs.workspaceId, input.workspaceId), eq(bs.sectorId, input.sectorId), eq(bs.id, input.leaseId)),
    )
    .where(eq(processRuns.id, input.runId));
  const nowMs = deps.now().getTime();
  if (!snap || isTerminal(snap.runStatus)) {
    throw new StepError("process.run_ended", "The run ended before browser dispatch", false);
  }
  if (snap.stepStatus !== "waiting") {
    throw new StepError("process.run_ended", "The step is no longer waiting for browser dispatch", false);
  }
  const curMeta = snap.keyOutput ? fromKey(snap.keyOutput) : null;
  if (snap.keyStatus !== "pending" || curMeta?.ownerId !== input.ownerId) {
    throw new StepError("process.effect_unknown", "Approved execution lost ownership before dispatch", false);
  }
  const expMs = typeof curMeta.expiresAt === "string" ? Date.parse(curMeta.expiresAt) : Number.NaN;
  if (Number.isFinite(expMs) && nowMs >= expMs) {
    throw new StepError("process.step_timeout", "Approved execution claim expired before dispatch", false);
  }
  if (
    snap.leaseState !== "active" ||
    snap.leaseReleasedAt !== null ||
    snap.leaseGeneration !== input.leaseGeneration ||
    !snap.leaseExpiresAt ||
    snap.leaseExpiresAt.getTime() <= nowMs
  ) {
    throw new StepError("process.run_ended", "Browser lease is no longer active before dispatch", false);
  }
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
      const outcome = await transitionOwnedEffectKey(deps, key, ownerId, "failed", {
        content: JSON.stringify({ errorCode: "process.output_too_large", message: bigMsg }),
        isError: true,
      });
      await finalizeLease?.();
      if (outcome !== "ok") return;
    } else {
      await finalizeLease?.();
    }
    await failWaitingStep(deps, run, row, new StepError("process.output_too_large", bigMsg, false));
    return;
  }
  if (ownerId) {
    const outcome = await transitionOwnedEffectKey(deps, key, ownerId, "done", keyOutput(persistedOutput));
    await finalizeLease?.();
    if (outcome === "expired") {
      await failWaitingStep(
        deps,
        run,
        row,
        new StepError(
          "process.step_timeout",
          "Approved browser execution claim expired before completion",
          false,
        ),
      );
      return;
    }
    if (outcome !== "ok") return;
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
