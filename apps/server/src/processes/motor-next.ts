import type { ProcessSpec } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  allowedServicesFor,
  effectContextFor,
  effectTools,
  policiesFor,
  provenanceOf,
  riskBefore,
  toolPoliciesFor,
} from "./motor-policies";
import {
  backoffMs,
  isApprovedPluginStep,
  isTerminal,
  isWaitKind,
  type MotorAction,
  type MotorConfig,
  maxAttempts,
  outputsOf,
  type RunRow,
  stepOf,
} from "./motor-ports";
import { finishRun, latestSteps, pauseFor, pinnedSpec, runById, stopReason } from "./motor-read";
import { releaseStagings } from "./motor-staged";
import { openWait, settleWait } from "./motor-waits";
import { type EffectContext, outcomeOf, type StepState, simulateProcess, walk } from "./simulate";

const { processRuns, processRunSteps } = schema;
async function execAction(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  stepId: string,
  attempt: number,
  delayMs: number,
): Promise<MotorAction | null> {
  const step = stepOf(spec, stepId);
  const stop = await stopReason(deps, cfg, run, spec, step);
  if (stop) return pauseFor(deps, run, stop);
  if (run.status === "paused" || run.status === "queued")
    await deps.db
      .update(processRuns)
      .set({ status: "running", error: null, errorCode: null, startedAt: run.startedAt ?? deps.now() })
      .where(and(eq(processRuns.id, run.id), inArray(processRuns.status, ["paused", "queued"])));
  return {
    type: "exec",
    stepId,
    attempt,
    delayMs,
    sectorId: run.sectorId,
    ...(step ? { stepKind: step.kind } : {}),
  };
}

export async function stepNext(deps: AppDeps, cfg: MotorConfig, runId: string): Promise<MotorAction> {
  const { db } = deps;
  for (let guard = 0; guard < 1_000; guard++) {
    const run = await runById(db, runId);
    if (!run) return { type: "end", status: "canceled" };
    if (isTerminal(run.status)) {
      await releaseStagings(deps, cfg, run);
      return { type: "end", status: run.status };
    }
    const spec = await pinnedSpec(db, run);
    if (!spec) {
      await finishRun(deps, run, "failed", {
        errorCode: "process.spec_invalid",
        error: "The run's version no longer validates",
      });
      continue;
    }
    if (run.mode === "dry_run") {
      await finishDryRun(deps, cfg, run, spec);
      continue;
    }
    const latest = await latestSteps(db, run);
    const rows = [...latest.values()];

    const waiting = rows.find((r) => r.status === "waiting");
    if (waiting) {
      const res = await settleWait(deps, cfg, run, spec, waiting);
      if (res) return res;
      continue;
    }

    const failed = rows.find((r) => r.status === "failed");
    if (failed) {
      const step = stepOf(spec, failed.stepId);
      if (
        step &&
        !isApprovedPluginStep(step, failed) &&
        failed.output?.retryable === true &&
        failed.attempt < maxAttempts(spec, step)
      ) {
        const a = await execAction(
          deps,
          cfg,
          run,
          spec,
          step.id,
          failed.attempt + 1,
          backoffMs(failed.attempt),
        );
        if (a) return a;
        continue;
      }
      await finishRun(deps, run, "failed", {
        output: { steps: Object.fromEntries(outputsOf(latest)) },
        errorCode:
          typeof failed.output?.errorCode === "string" ? failed.output.errorCode : "process.step_failed",
        error: failed.error ?? `Step ${failed.stepId} failed`,
      });
      continue;
    }

    const open = rows.find((r) => r.status === "running" || r.status === "pending");
    if (open) {
      const a = await execAction(deps, cfg, run, spec, open.stepId, open.attempt, 0);
      if (a) return a;
      continue;
    }

    const states = new Map<string, StepState>(
      rows.map((r) => [
        r.stepId,
        { status: r.status === "canceled" ? "failed" : r.status, outcome: outcomeOf(r.output) },
      ]),
    );
    const next = walk(spec, states);
    if (next.skipped.length > 0) await recordSkips(deps, run, spec, next.skipped);
    if (!next.ready) {
      if (next.complete) {
        const untrusted = (await riskBefore(deps, cfg, run, spec, latest)).flags.has("A");
        await finishRun(deps, run, "succeeded", {
          output: { steps: Object.fromEntries(outputsOf(latest)) },
          spec,
          untrusted,
        });
      } else {
        await finishRun(deps, run, "failed", { errorCode: "process.stuck", error: "No step can run" });
      }
      continue;
    }
    if (isWaitKind(next.ready)) {
      const stop = await stopReason(deps, cfg, run, spec, next.ready);
      if (stop) {
        const a = await pauseFor(deps, run, stop);
        if (a) return a;
        continue;
      }
      await openWait(deps, run, spec, next.ready);
      continue;
    }
    const a = await execAction(deps, cfg, run, spec, next.ready.id, 1, 0);
    if (a) return a;
  }
  throw new Error(`process motor: run ${runId} made no progress`);
}

async function recordSkips(deps: AppDeps, run: RunRow, spec: ProcessSpec, ids: string[]) {
  const at = deps.now();
  await deps.db
    .insert(processRunSteps)
    .values(
      ids.map((stepId) => ({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId,
        kind: stepOf(spec, stepId)?.kind ?? "unknown",
        status: "skipped" as const,
        finishedAt: at,
      })),
    )
    .onConflictDoNothing();
}

async function finishDryRun(deps: AppDeps, cfg: MotorConfig, run: RunRow, spec: ProcessSpec) {
  const scope = { workspaceId: run.workspaceId, sectorId: run.sectorId };
  const provenance = await provenanceOf(deps.db, run);
  const effectContexts: Record<string, EffectContext> = {};
  for (const s of spec.steps) {
    if (s.kind === "connector_action" && s.config.service.startsWith("plugin:")) {
      effectContexts[s.id] = await effectContextFor(deps, cfg, run, s);
    }
  }
  const sim = simulateProcess({
    spec,
    input: run.input,
    policies: await policiesFor(deps.db, scope, spec, null),
    toolPolicies: await toolPoliciesFor(deps.db, scope, effectTools(spec), null),
    allowedServices: await allowedServicesFor(deps.db, scope),
    effectContexts,
    trigger: run.trigger,
    untrusted: provenance.untrusted,
    untrustedSource: provenance.source,
  });
  const failedStep = sim.steps.find((s) => s.status === "failed");
  await finishRun(deps, run, sim.status, {
    output: { steps: sim.output },
    wouldDo: sim.wouldDo,
    ...(failedStep ? { errorCode: "process.step_failed", error: failedStep.error } : {}),
  });
}
