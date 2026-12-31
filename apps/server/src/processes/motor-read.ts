import type { DomainEventInput } from "@vanr/contract";
import { type ProcessSpec, type ProcessStep, validateProcessSpec } from "@vanr/core/process-spec";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq, notInArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { DecisionInput } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { sectorStopped } from "../sectors";
import {
  type DeliverableStepMeta,
  listRunArtifacts,
  resolveTerminalCustomerReturn,
  runCompletedEventExtras,
  summarizeDeliverables,
} from "./artifacts";
import { releaseRunBrowserInterventions } from "./motor-browser-cleanup";
import { provenanceOf } from "./motor-policies";
import {
  estimateUsd,
  isTerminal,
  type MotorAction,
  type MotorConfig,
  outputsOf,
  PAUSED_RECHECK_MS,
  type RunRow,
  readStepRisk,
  type StepContext,
  StepError,
  type StepRow,
  type Stop,
  sectorConcurrencyCap,
  TERMINAL,
} from "./motor-ports";
import { type Tx, versionOf } from "./service";

const { processes, processRuns, processRunSteps, sectors, decisionItems } = schema;
export async function sectorCapFor(db: Db, sectorId: string, hardCap: number): Promise<number> {
  const [row] = await db
    .select({ executionProfile: sectors.executionProfile })
    .from(sectors)
    .where(eq(sectors.id, sectorId));
  return sectorConcurrencyCap(row?.executionProfile, hardCap);
}
export async function runById(db: Db | Tx, runId: string): Promise<RunRow | null> {
  const [row] = await db.select().from(processRuns).where(eq(processRuns.id, runId));
  return row ?? null;
}

export async function pinnedSpec(db: Db, run: RunRow): Promise<ProcessSpec | null> {
  const row = await versionOf(db, run.workspaceId, run.processId, run.version);
  if (!row) return null;
  const result = validateProcessSpec(row.spec);
  return result.ok ? result.spec : null;
}

export async function latestSteps(db: Db | Tx, run: RunRow): Promise<Map<string, StepRow>> {
  const rows = await db
    .select()
    .from(processRunSteps)
    .where(and(eq(processRunSteps.workspaceId, run.workspaceId), eq(processRunSteps.runId, run.id)));
  const latest = new Map<string, StepRow>();
  for (const r of rows) {
    const cur = latest.get(r.stepId);
    if (!cur || r.attempt > cur.attempt) latest.set(r.stepId, r);
  }
  return latest;
}

export async function stepRow(
  db: Db | Tx,
  runId: string,
  stepId: string,
  attempt: number,
): Promise<StepRow | null> {
  const [row] = await db
    .select()
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.runId, runId),
        eq(processRunSteps.stepId, stepId),
        eq(processRunSteps.attempt, attempt),
      ),
    );
  return row ?? null;
}
export const RUN_EVENT = {
  started: "process.run_started",
  succeeded: "process.run_completed",
  failed: "process.run_failed",
  canceled: "process.run_canceled",
} as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function runEvent(
  run: RunRow,
  type: string,
  extraPayload?: Record<string, unknown>,
  untrusted?: boolean,
): DomainEventInput {
  return {
    workspaceId: run.workspaceId,
    sectorId: run.sectorId,
    type,
    subjectKind: "process_run",
    subjectId: run.id,
    actor: run.startedBy ?? null,
    ...(untrusted ? { untrusted: true } : {}),
    payload: {
      ...(extraPayload ?? {}),
      processRunId: run.id,
      processId: run.processId,
      version: run.version,
      status: run.status,
      mode: run.mode,
      trigger: run.trigger,
      ...(run.routineId ? { routineId: run.routineId } : {}),
      ...(run.routineExecutionId ? { routineExecutionId: run.routineExecutionId } : {}),
      origin: { kind: "process", processRunId: run.id },
    },
    dedupeKey: `${type}:${run.id}`,
  };
}

export async function finishRun(
  deps: AppDeps,
  run: RunRow,
  status: "canceled" | "failed" | "succeeded",
  extra: {
    output?: Record<string, unknown> | null;
    error?: string | null;
    errorCode?: string | null;
    wouldDo?: RunRow["wouldDo"];
    spec?: ProcessSpec;
    untrusted?: boolean;
  } = {},
): Promise<boolean> {
  const at = deps.now();
  let endedStatus: "canceled" | "failed" | "succeeded" | null = null;
  const finished = await deps.db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(processRuns)
      .where(eq(processRuns.id, run.id))
      .for("no key update");
    if (!current || isTerminal(current.status)) return false;
    let finalStatus: "canceled" | "failed" | "succeeded" = status;
    let finalOutput = extra.output ?? null;
    let finalError = extra.error ?? null;
    let finalErrorCode = extra.errorCode ?? null;
    let eventPayloadExtra: Record<string, unknown> | undefined;
    let eventUntrusted = false;
    if (status === "succeeded" && current.mode === "live") {
      const latest = await latestSteps(tx, current);
      const artifacts = await listRunArtifacts(tx, current.workspaceId, current.id);
      const stepDetails = new Map<string, DeliverableStepMeta>();
      const specSteps = new Map((extra.spec?.steps ?? []).map((s) => [s.id, s]));
      for (const [stepId, stepRow] of latest) {
        if (stepRow.status !== "succeeded") continue;
        const specStep = specSteps.get(stepId);
        const resolvedInput = isPlainRecord(stepRow.input?.resolvedInput)
          ? stepRow.input.resolvedInput
          : specStep?.kind === "mutate_workspace" || specStep?.kind === "connector_action"
            ? (specStep.config.input ?? null)
            : null;
        stepDetails.set(stepId, {
          output: stepRow.output,
          resolvedInput,
          service: specStep?.kind === "connector_action" ? specStep.config.service : null,
        });
      }
      const deliverables = extra.spec ? summarizeDeliverables(extra.spec, artifacts, stepDetails) : undefined;
      const fallbackSteps =
        finalOutput &&
        typeof finalOutput.steps === "object" &&
        finalOutput.steps !== null &&
        !Array.isArray(finalOutput.steps)
          ? (finalOutput.steps as Record<string, Record<string, unknown>>)
          : {};
      const stepOutputs = latest.size > 0 ? Object.fromEntries(outputsOf(latest)) : fallbackSteps;
      const resolved = extra.spec
        ? resolveTerminalCustomerReturn(extra.spec, current, stepOutputs)
        : ({ ok: true, value: undefined } as const);
      const baseOutput: Record<string, unknown> = finalOutput ? { ...finalOutput } : { steps: stepOutputs };
      if (latest.size > 0) baseOutput.steps = stepOutputs;
      if (artifacts.length > 0) baseOutput.artifacts = artifacts;
      if (deliverables) baseOutput.deliverables = deliverables;
      if (!resolved.ok) {
        finalStatus = "failed";
        finalErrorCode = resolved.errorCode;
        finalError = resolved.error;
        finalOutput = baseOutput;
      } else {
        if (resolved.value) baseOutput.customerReturn = resolved.value;
        finalOutput = baseOutput;
        eventUntrusted =
          Boolean(extra.untrusted) ||
          (await provenanceOf(tx, current)).untrusted ||
          artifacts.some((a) => a.untrusted) ||
          [...latest.values()].some(
            (r) => r.status === "succeeded" && readStepRisk(r.output)?.readExternal === true,
          );
        eventPayloadExtra = runCompletedEventExtras({
          artifacts,
          deliverables,
          customerReturn: resolved.value,
        });
      }
    }
    const [row] = await tx
      .update(processRuns)
      .set({
        status: finalStatus,
        finishedAt: at,
        updatedAt: at,
        wait: null,
        waitUntil: null,
        output: finalOutput,
        error: finalError,
        errorCode: finalErrorCode,
        ...(extra.wouldDo !== undefined ? { wouldDo: extra.wouldDo } : {}),
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])))
      .returning();
    if (!row) return false;
    await tx
      .update(decisionItems)
      .set({ status: "canceled", updatedAt: at })
      .where(
        and(
          eq(decisionItems.workspaceId, run.workspaceId),
          eq(decisionItems.processRunId, run.id),
          eq(decisionItems.status, "pending"),
        ),
      );
    if (row.mode !== "dry_run") {
      await insertDomainEvent(tx, runEvent(row, RUN_EVENT[finalStatus], eventPayloadExtra, eventUntrusted));
    }
    endedStatus = finalStatus;
    return true;
  });
  if (finished && endedStatus !== "succeeded") {
    await releaseRunBrowserInterventions(deps, run.workspaceId, run.id);
  }
  return finished;
}
export async function stopReason(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: ProcessStep | null,
): Promise<Stop | null> {
  const [row] = await deps.db
    .select({
      processStatus: processes.status,
      sectorStatus: sectors.status,
      sectorArchivedAt: sectors.archivedAt,
    })
    .from(processes)
    .innerJoin(
      sectors,
      and(eq(sectors.workspaceId, processes.workspaceId), eq(sectors.id, processes.sectorId)),
    )
    .where(and(eq(processes.workspaceId, run.workspaceId), eq(processes.id, run.processId)));
  if (!row || row.processStatus === "archived") return "archived";
  if (sectorStopped({ status: row.sectorStatus, archivedAt: row.sectorArchivedAt })) return "sector_paused";
  if (row.processStatus === "paused") return "process_paused";
  const check = await cfg.budget.check({
    workspaceId: run.workspaceId,
    sectorId: run.sectorId,
    estimateUsd: estimateUsd(spec, step),
    at: deps.now(),
  });
  if (!check.ok) return check.reason === "paused" ? "sector_paused" : "budget";
  return null;
}

const STOP_TEXT: Record<Stop, string> = {
  archived: "The process was archived",
  budget: "The sector's monthly budget is used up",
  process_paused: "The process is paused",
  sector_paused: "The sector is paused",
};

export async function pauseFor(deps: AppDeps, run: RunRow, stop: Stop): Promise<MotorAction | null> {
  if (stop === "archived") {
    await finishRun(deps, run, "canceled", { errorCode: "process.archived", error: STOP_TEXT.archived });
    return null;
  }
  await deps.db
    .update(processRuns)
    .set({ status: "paused", errorCode: stop, error: STOP_TEXT[stop], updatedAt: deps.now() })
    .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  return { type: "wait", topic: "wake", ms: PAUSED_RECHECK_MS };
}
export async function lockLiveRun(tx: Tx, runId: string): Promise<boolean> {
  const [row] = await tx
    .select({ status: processRuns.status })
    .from(processRuns)
    .where(eq(processRuns.id, runId))
    .for("update");
  return !!row && !isTerminal(row.status);
}

export async function decisionOf(db: Db | Tx, run: RunRow, id: string | null) {
  if (!id) return null;
  const [row] = await db
    .select({
      status: decisionItems.status,
      resolution: decisionItems.resolution,
      payload: decisionItems.payload,
    })
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, run.workspaceId), eq(decisionItems.id, id)));
  return row ?? null;
}
export async function suspendStep(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  ctx: StepContext,
  item: DecisionInput,
  output?: Record<string, unknown>,
): Promise<"waiting"> {
  if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit", true);
  await deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ status: processRunSteps.status })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    if (!(await lockLiveRun(tx, run.id))) throw new StepError("process.run_ended", "The run ended");
    if (cur?.status !== "running")
      throw new StepError("process.step_timeout", "The step ran past its limit", true);
    const [mine] = await tx
      .update(processRunSteps)
      .set({ status: "waiting", ...(output ? { output } : {}) })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "running")))
      .returning({ id: processRunSteps.id });
    if (!mine) throw new StepError("process.step_timeout", "The step ran past its limit", true);
    const { row: queued } = await enqueueDecision(tx, item);
    await tx.update(processRunSteps).set({ decisionItemId: queued.id }).where(eq(processRunSteps.id, row.id));
    await tx
      .update(processRuns)
      .set({
        status: "waiting",
        wait: { kind: "decision", stepId: row.stepId, decisionItemId: queued.id, until: null },
        waitUntil: null,
        updatedAt: deps.now(),
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
  return "waiting";
}
