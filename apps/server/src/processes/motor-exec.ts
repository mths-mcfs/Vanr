import type { RiskTracker } from "@vanr/core/effects";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { runWithLogContext } from "../log-context";
import { log } from "../logger";
import { browserTaskStep } from "./motor-browser";
import { businessCiStep, debateStep } from "./motor-checks";
import { connectorEffect } from "./motor-connector";
import { workspaceEffect, writeSuccess } from "./motor-effects";
import { provenanceOf, riskBefore } from "./motor-policies";
import {
  type ClaimResult,
  DEFAULT_STEP_TIMEOUT_MS,
  type EffectProgress,
  type ExecOutcome,
  isApprovedPluginStep,
  isTerminal,
  type KindResult,
  type MotorConfig,
  missing,
  outputsOf,
  type RunRow,
  StepCanceled,
  type StepContext,
  StepError,
  StepPaused,
  type StepRow,
  sectorConcurrencyCap,
  stepOf,
  TERMINAL,
  tooLarge,
  withServerRisk,
} from "./motor-ports";
import { latestSteps, pauseFor, pinnedSpec, runById, sectorCapFor, stepRow, stopReason } from "./motor-read";
import { defaultWorkerSlots } from "./motor-slots";
import { failStep } from "./motor-waits";
import { contextOf, evaluateTemplate, TemplateError } from "./simulate";

const { processRuns, processRunSteps, sectors, runs } = schema;
async function claimStep(
  db: Db,
  run: RunRow,
  step: ProcessStep,
  attempt: number,
  ctxData: { input: Record<string, unknown>; steps: Record<string, Record<string, unknown>> },
  at: Date,
  hardCap: number,
): Promise<ClaimResult> {
  return db.transaction(async (tx) => {
    const [sectorRow] = await tx
      .select({ id: sectors.id, executionProfile: sectors.executionProfile })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, run.workspaceId), eq(sectors.id, run.sectorId)))
      .for("no key update");
    if (!sectorRow) return { kind: "gone" };

    const [liveRun] = await tx
      .select({ status: processRuns.status })
      .from(processRuns)
      .where(eq(processRuns.id, run.id));
    if (!liveRun || isTerminal(liveRun.status)) return { kind: "gone" };

    await tx
      .insert(processRunSteps)
      .values({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId: step.id,
        attempt,
        kind: step.kind,
        status: "pending",
        input: ctxData,
      })
      .onConflictDoNothing();
    const row = await stepRow(tx, run.id, step.id, attempt);
    if (!row) return { kind: "gone" };
    if (row.status === "running") {
      if (row.startedAt) return { kind: "admitted", row };
      const [claimed] = await tx
        .update(processRunSteps)
        .set({ startedAt: at })
        .where(eq(processRunSteps.id, row.id))
        .returning();
      return claimed ? { kind: "admitted", row: claimed } : { kind: "gone" };
    }
    if (row.status !== "pending")
      return { kind: "settled", outcome: row.status === "waiting" ? "waiting" : "done" };

    const cap = sectorConcurrencyCap(sectorRow.executionProfile, hardCap);
    const [active] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(processRunSteps)
      .innerJoin(
        processRuns,
        and(
          eq(processRuns.workspaceId, processRunSteps.workspaceId),
          eq(processRuns.id, processRunSteps.runId),
        ),
      )
      .where(
        and(
          eq(processRuns.workspaceId, run.workspaceId),
          eq(processRuns.sectorId, run.sectorId),
          notInArray(processRuns.status, [...TERMINAL]),
          eq(processRunSteps.status, "running"),
          ne(processRunSteps.id, row.id),
        ),
      );
    if ((active?.n ?? 0) >= cap) return { kind: "busy" };

    const [claimed] = await tx
      .update(processRunSteps)
      .set({ status: "running", startedAt: row.startedAt ?? at })
      .where(eq(processRunSteps.id, row.id))
      .returning();
    if (!claimed) return { kind: "gone" };
    return { kind: "admitted", row: claimed };
  });
}
export async function stepExecute(
  deps: AppDeps,
  cfg: MotorConfig,
  runId: string,
  stepId: string,
  attempt: number,
): Promise<ExecOutcome> {
  const { db } = deps;
  const run = await runById(db, runId);
  if (!run || isTerminal(run.status)) return "gone";
  return runWithLogContext({ processRunId: runId, workspaceId: run.workspaceId }, async () => {
    const spec = await pinnedSpec(db, run);
    const step = spec ? stepOf(spec, stepId) : null;
    if (!spec || !step) return "gone";
    const stop = await stopReason(deps, cfg, run, spec, step);
    if (stop) {
      await pauseFor(deps, run, stop);
      return "paused";
    }
    const latest = await latestSteps(db, run);
    const ctxData = contextOf(spec, step, run.input, outputsOf(latest));
    const at = deps.now();
    const claim = await claimStep(db, run, step, attempt, ctxData, at, cfg.stepsPerSector);
    if (claim.kind === "gone") return "gone";
    if (claim.kind === "busy") return "busy";
    if (claim.kind === "settled") return claim.outcome;
    const { row } = claim;

    const controller = new AbortController();
    const activeSet = cfg.controllers?.get(runId) ?? new Set<AbortController>();
    if (cfg.controllers) {
      activeSet.add(controller);
      cfg.controllers.set(runId, activeSet);
    }
    const limit = step.caps?.timeoutMs ?? spec.caps?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const risk = await riskBefore(deps, cfg, run, spec, latest);
      const provenance = await provenanceOf(db, run);
      const ctx: StepContext = {
        workspaceId: run.workspaceId,
        sectorId: run.sectorId,
        processId: run.processId,
        runId: run.id,
        version: run.version,
        stepId,
        attempt,
        input: ctxData.input,
        steps: ctxData.steps,
        trigger: run.trigger,
        actor: run.startedBy ?? null,
        untrusted: provenance.untrusted || risk.flags.has("A"),
        risk: { flags: [...risk.flags], reasons: [...risk.reasons] },
        signal: controller.signal,
      };
      const effect: EffectProgress = { claimed: false };
      const work = runKind(deps, cfg, run, spec, step, row, ctx, risk, effect);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(timedOut(step, limit, effect, row));
        }, limit);
      });
      let result: KindResult;
      try {
        result = await Promise.race([work, timeout]);
      } catch (raceErr) {
        if (step.kind === "fan_out") {
          await Promise.race([work.catch(() => {}), Bun.sleep(5_000)]);
        }
        throw raceErr;
      }
      if (result === "waiting" || result === "recorded") return result === "waiting" ? "waiting" : "done";
      const output = withServerRisk(result.output, result.risk);
      tooLarge(output);
      await deps.db.transaction((tx) => writeSuccess(tx, deps, run, row, { ...result, output }));
      return "done";
    } catch (err) {
      if (err instanceof StepPaused) {
        await recordStepTransition(deps, run, row, "pending", err.costUsd);
        await pauseFor(deps, run, err.reason);
        return "paused";
      }
      if (err instanceof StepCanceled) {
        await recordStepTransition(deps, run, row, "canceled", err.costUsd);
        return "gone";
      }
      if (!(err instanceof StepError)) log.warn("process.step_failed", { runId, stepId, attempt, err });
      await failStep(deps, run, row, err, ["pending", "running"]);
      return "failed";
    } finally {
      if (timer) clearTimeout(timer);
      if (cfg.controllers) {
        activeSet.delete(controller);
        if (activeSet.size === 0) cfg.controllers.delete(runId);
      }
    }
  });
}

async function recordStepTransition(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  nextStatus: "pending" | "canceled",
  reportedCost: number,
) {
  const cost = Number.isFinite(reportedCost) ? Math.max(0, reportedCost) : 0;
  await deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ costUsd: processRunSteps.costUsd })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    const prevCost = cur?.costUsd ?? 0;
    const nextCost = Math.max(prevCost, cost);
    const delta = Math.max(0, nextCost - prevCost);
    await tx
      .update(processRunSteps)
      .set({
        status: nextStatus,
        costUsd: nextCost,
        ...(nextStatus === "canceled" ? { finishedAt: deps.now() } : {}),
      })
      .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, ["pending", "running"])));
    if (delta > 0) {
      await tx
        .update(processRuns)
        .set({ costUsd: sql`${processRuns.costUsd} + ${delta}` })
        .where(eq(processRuns.id, run.id));
    }
  });
}
function timedOut(step: ProcessStep, limit: number, effect: EffectProgress, row: StepRow): StepError {
  if (step.kind === "browser_task")
    return new StepError("process.step_timeout", `The browser step ran past ${limit} ms`, false);
  if (step.kind === "connector_action" && effect.claimed)
    return new StepError(
      "process.effect_unknown",
      `The action ran past ${limit} ms and may have gone out: check it before running the process again`,
    );
  if (step.kind === "mutate_workspace")
    return new StepError("process.step_timeout", `The workspace write ran past ${limit} ms`);
  if (isApprovedPluginStep(step, row))
    return new StepError("process.step_timeout", `The approved action ran past ${limit} ms`, false);
  return new StepError("process.step_timeout", `The step ran past ${limit} ms`, true);
}
async function runKind(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: ProcessStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
): Promise<KindResult> {
  const ex = cfg.executors;
  switch (step.kind) {
    case "deterministic_code": {
      if (ex.code) return ex.code.run({ ...ctx, source: step.config.source });
      try {
        return { output: evaluateTemplate(step.config.source, { input: ctx.input, steps: ctx.steps }) };
      } catch (err) {
        if (err instanceof TemplateError) throw new StepError("process.code_error", err.message);
        throw err;
      }
    }
    case "query_base":
      if (!ex.queryBase) throw missing("Base reader");
      return ex.queryBase.query({
        ...ctx,
        baseId: step.config.baseId,
        viewId: step.config.viewId ?? null,
        limit: step.config.limit ?? 100,
      });
    case "agent_task": {
      if (!ex.agentTask) throw missing("agent runner");
      const res = await ex.agentTask.run({
        ...ctx,
        instructions: step.config.instructions,
        agentId: null,
        ...(step.config.tools ? { tools: step.config.tools } : {}),
        ...(step.config.skills ? { skills: step.config.skills } : {}),
        ...(step.config.maxTurns !== undefined ? { maxTurns: step.config.maxTurns } : {}),
        model: step.model ?? null,
        idempotencyKey: `process:${run.id}:${step.id}:${row.attempt}`,
        stepRowId: row.id,
        checkpoint: row.output ?? null,
      });
      if (res.agentRunId) await requireLinkedAgentRun(deps.db, run, res.agentRunId);
      return res;
    }
    case "fan_out": {
      if (!ex.fanOut) throw missing("fan-out runner");
      const sectorCap = await sectorCapFor(deps.db, run.sectorId, cfg.stepsPerSector);
      const slots = cfg.slots ?? defaultWorkerSlots;
      return ex.fanOut.execute({
        ...ctx,
        mode: step.config.mode,
        ...(step.config.itemsPath !== undefined ? { itemsPath: step.config.itemsPath } : {}),
        instructions: step.config.instructions,
        ...(step.config.tools ? { tools: step.config.tools } : {}),
        ...(step.config.skills ? { skills: step.config.skills } : {}),
        ...(step.config.maxTurns !== undefined ? { maxTurns: step.config.maxTurns } : {}),
        ...(step.config.maxConcurrency !== undefined ? { maxConcurrency: step.config.maxConcurrency } : {}),
        maxItems: step.config.maxItems ?? 50,
        onItemError: step.config.onItemError ?? "continue",
        ...(step.config.reduceInstructions !== undefined
          ? { reduceInstructions: step.config.reduceInstructions }
          : {}),
        model: step.model ?? null,
        idempotencyKey: `process:${run.id}:${step.id}:${row.attempt}`,
        sectorCap,
        admitWorker: (sectorId, cap, fn, signal) => slots.run(sectorId, cap, fn, signal),
        stepRowId: row.id,
        checkpoint: row.output ?? null,
      });
    }
    case "business_ci":
      return businessCiStep(deps, cfg, run, spec, step, row, ctx, risk);
    case "debate_check":
      return debateStep(deps, cfg, run, spec, step, row, ctx);
    case "connector_action":
      return connectorEffect(deps, cfg, run, spec, step, row, ctx, risk, effect);
    case "mutate_workspace":
      return workspaceEffect(deps, cfg, run, spec, step, row, ctx, risk);
    case "browser_task":
      return browserTaskStep(deps, cfg, run, spec, step, row, ctx, risk);
    case "wait_decision":
    case "wait_duration":
    case "wait_event":
      throw new StepError("process.bad_step", "A wait does not execute");
  }
}
async function requireLinkedAgentRun(db: Db, run: RunRow, agentRunId: string) {
  const [linked] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(eq(runs.workspaceId, run.workspaceId), eq(runs.id, agentRunId), eq(runs.processRunId, run.id)),
    );
  if (!linked)
    throw new StepError("process.agent_run_unlinked", "The agent run does not carry this process run's id");
}
