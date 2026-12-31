import type { ProcessWait } from "@vanr/contract";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromProcessAsk } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { sectorStopped } from "../sectors";
import { recordStepArtifacts } from "./artifacts";
import { settleBrowserWait } from "./motor-browser";
import { riskBefore } from "./motor-policies";
import {
  errorText,
  isWaitKind,
  MAX_WAIT_MS,
  type MotorAction,
  type MotorConfig,
  type RunRow,
  StepError,
  type StepRow,
  stepOf,
  TERMINAL,
} from "./motor-ports";
import { decisionOf, latestSteps, lockLiveRun } from "./motor-read";
import { discardStaging } from "./motor-staged";
import { pinOf } from "./runner-port";
import type { Tx } from "./service";
import { hasEdgeFor, isAffirmative, outcomeOf } from "./simulate";

const { processRuns, processRunSteps, decisionItems, sectors } = schema;
function waitMs(step: Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>) {
  return step.kind === "wait_duration" ? step.config.durationMs : step.config.timeoutMs;
}

export async function openWait(deps: AppDeps, run: RunRow, spec: ProcessSpec, step: ProcessStep) {
  if (!isWaitKind(step)) return;
  const s = step as Extract<ProcessStep, { kind: "wait_decision" | "wait_duration" | "wait_event" }>;
  const at = deps.now();
  const until = new Date(at.getTime() + waitMs(s));
  await deps.db.transaction(async (tx) => {
    if (!(await lockLiveRun(tx, run.id))) return;
    let decisionItemId: string | null = null;
    let wait: ProcessWait;
    if (s.kind === "wait_decision") {
      const labeled = spec.edges
        .filter((e) => e.from === s.id && e.when !== undefined && e.when !== "timeout")
        .map((e) => e.when as string);
      const options = [...new Set(["approve", "reject", ...labeled])];
      const { row } = await enqueueDecision(
        tx,
        fromProcessAsk({
          workspaceId: run.workspaceId,
          sectorId: run.sectorId,
          processRunId: run.id,
          stepId: s.id,
          attempt: 1,
          question: s.config.question,
          options,
          allowFreeText: false,
          dueAt: until,
        }),
      );
      decisionItemId = row.id;
      wait = { kind: "decision", stepId: s.id, decisionItemId: row.id, until: until.toISOString() };
    } else if (s.kind === "wait_event") {
      wait = { kind: "event", stepId: s.id, eventType: s.config.event, until: until.toISOString() };
    } else {
      wait = { kind: "duration", stepId: s.id, until: until.toISOString() };
    }
    await tx
      .insert(processRunSteps)
      .values({
        id: newId("pstep"),
        workspaceId: run.workspaceId,
        runId: run.id,
        stepId: s.id,
        kind: s.kind,
        status: "waiting",
        input: { until: until.toISOString() },
        decisionItemId,
        startedAt: at,
      })
      .onConflictDoNothing();
    await tx
      .update(processRuns)
      .set({
        status: "waiting",
        wait,
        waitUntil: until,
        error: null,
        errorCode: null,
        startedAt: run.startedAt ?? at,
        updatedAt: at,
      })
      .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
  });
}
export async function settleWait(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  row: StepRow,
): Promise<MotorAction | null> {
  const { db } = deps;
  const step = stepOf(spec, row.stepId);
  const now = deps.now().getTime();
  const untilText = typeof row.input?.until === "string" ? row.input.until : null;
  const until = untilText ? new Date(untilText).getTime() : null;
  const waitFor = (topic: "decision" | "wake"): MotorAction => ({
    type: "wait",
    topic,
    ms: Math.max(1, Math.min(MAX_WAIT_MS, until === null ? MAX_WAIT_MS : until - now)),
  });
  if (!step) {
    await failStep(deps, run, row, new StepError("process.step_missing", "The step left the pinned version"));
    return null;
  }

  if (step.kind === "browser_task") {
    return settleBrowserWait(deps, run, spec, step, row, until, now, waitFor, { succeedWait, failStep });
  }

  if (step.kind === "connector_action" || step.kind === "mutate_workspace") {
    const d = await decisionOf(db, run, row.decisionItemId);
    if (d?.status === "pending") return waitFor("decision");
    if (d?.status === "resolved" && d.resolution?.choice === "approve") {
      await reopenStep(deps, run, row);
      return null;
    }
    await failStep(
      deps,
      run,
      row,
      new StepError("process.effect_rejected", "A person did not approve the action"),
    );
    const pin = pinOf(row.output);
    if (pin) await discardStaging(deps, cfg, run, row.id, pin);
    return null;
  }

  if (step.kind === "business_ci" || step.kind === "debate_check") {
    const d = await decisionOf(db, run, row.decisionItemId);
    if (d?.status === "pending") return waitFor("decision");
    if (d?.status !== "resolved" || d.resolution?.choice !== "approve") {
      await failStep(
        deps,
        run,
        row,
        new StepError("process.decision_rejected", `${step.title}: a person did not approve going on`),
      );
      return null;
    }
    if (step.kind === "business_ci") await reopenStep(deps, run, row);
    else if (await consultedStopped(deps, cfg, run, step))
      await failStep(
        deps,
        run,
        row,
        new StepError("debate.blocked", `${step.title}: a consulted sector is paused or out of budget`),
      );
    else {
      const untrusted = await waitUntrusted(deps, cfg, run, spec, row);
      await succeedWait(
        deps,
        run,
        row,
        {
          ...row.output,
          outcome: "approved",
          objection: outcomeOf(row.output),
          note: d.resolution?.note ?? null,
        },
        untrusted,
      );
    }
    return null;
  }

  if (step.kind === "wait_duration") {
    if (until !== null && now < until) return waitFor("wake");
    await succeedWait(deps, run, row, { outcome: "done" });
    return null;
  }

  if (step.kind === "wait_event") {
    if (row.output && "event" in row.output) {
      await succeedWait(deps, run, row, { ...row.output, outcome: "matched" });
      return null;
    }
    if (until !== null && now < until) return waitFor("wake");
    await db.transaction((tx) => timeoutWait(tx, deps, run, spec, row));
    return null;
  }

  if (step.kind === "wait_decision") {
    const d = await decisionOf(db, run, row.decisionItemId);
    if (!d || d.status === "pending") {
      if (until !== null && now < until) return waitFor("decision");
      const untrusted = await waitUntrusted(deps, cfg, run, spec, row);
      await db.transaction(async (tx) => {
        if (row.decisionItemId) {
          const [expired] = await tx
            .update(decisionItems)
            .set({ status: "expired", updatedAt: deps.now() })
            .where(and(eq(decisionItems.id, row.decisionItemId), eq(decisionItems.status, "pending")))
            .returning({ id: decisionItems.id });
          if (!expired) return;
        }
        await timeoutWait(tx, deps, run, spec, row, untrusted);
      });
      return null;
    }
    if (d.status === "expired") {
      const untrusted = await waitUntrusted(deps, cfg, run, spec, row);
      await db.transaction((tx) => timeoutWait(tx, deps, run, spec, row, untrusted));
      return null;
    }
    const outcome = d.status === "resolved" ? (d.resolution?.choice ?? "resolved") : d.status;
    if (!isAffirmative(outcome) && !hasEdgeFor(spec, step.id, outcome)) {
      await failStep(
        deps,
        run,
        row,
        new StepError("process.decision_rejected", `${step.title}: the answer was ${outcome.slice(0, 200)}`),
      );
      return null;
    }
    const untrusted = await waitUntrusted(deps, cfg, run, spec, row);
    await succeedWait(deps, run, row, { outcome, note: d.resolution?.note ?? null }, untrusted);
    return null;
  }

  await failStep(deps, run, row, new StepError("process.bad_wait", `A ${step.kind} step can't wait`));
  return null;
}

async function consultedStopped(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "debate_check" }>,
): Promise<boolean> {
  const ids = step.config.sectorIds?.length ? step.config.sectorIds : [run.sectorId];
  for (const sectorId of ids) {
    const [row] = await deps.db
      .select({ status: sectors.status, archivedAt: sectors.archivedAt })
      .from(sectors)
      .where(and(eq(sectors.workspaceId, run.workspaceId), eq(sectors.id, sectorId)));
    if (!row || sectorStopped(row)) return true;
    const check = await cfg.budget.check({
      workspaceId: run.workspaceId,
      sectorId,
      estimateUsd: 0,
      at: deps.now(),
    });
    if (!check.ok) return true;
  }
  return false;
}

const reopenStep = (deps: AppDeps, run: RunRow, row: StepRow) =>
  deps.db.transaction(async (tx) => {
    await tx
      .update(processRunSteps)
      .set({ status: "pending" })
      .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")));
    await tx
      .update(processRuns)
      .set({ status: "running", wait: null, waitUntil: null, updatedAt: deps.now() })
      .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
  });

async function waitUntrusted(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  row: StepRow,
): Promise<boolean> {
  if (!row.decisionItemId) return false;
  const risk = await riskBefore(deps, cfg, run, spec, await latestSteps(deps.db, run));
  return risk.flags.has("A");
}

async function succeedWaitIn(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  output: Record<string, unknown>,
  untrusted: boolean,
) {
  const at = deps.now();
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
  if (liveRun?.status !== "waiting") return;
  const [done] = await tx
    .update(processRunSteps)
    .set({ status: "succeeded", output, finishedAt: at })
    .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "waiting")))
    .returning({ id: processRunSteps.id });
  if (!done) return;
  const [updatedRun] = await tx
    .update(processRuns)
    .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
    .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")))
    .returning({ id: processRuns.id });
  if (!updatedRun) return;
  if (row.decisionItemId) {
    await recordStepArtifacts(tx, {
      run,
      step: { id: row.stepId, kind: row.kind },
      output,
      decisionItemId: row.decisionItemId,
      untrusted,
      at,
    });
  }
}

const succeedWait = (
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  output: Record<string, unknown>,
  untrusted = false,
) => deps.db.transaction((tx) => succeedWaitIn(tx, deps, run, row, output, untrusted));

async function timeoutWait(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  spec: ProcessSpec,
  row: StepRow,
  untrusted = false,
) {
  if (hasEdgeFor(spec, row.stepId, "timeout"))
    await succeedWaitIn(tx, deps, run, row, { outcome: "timeout" }, untrusted);
  else
    await failStepIn(
      tx,
      deps,
      run,
      row,
      new StepError("process.wait_timeout", "The wait ran past its deadline"),
    );
}

async function failStepIn(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  err: unknown,
  from: StepRow["status"][] = ["pending", "running", "waiting"],
) {
  const at = deps.now();
  const code = err instanceof StepError ? err.code : "process.step_error";
  const retryable = err instanceof StepError ? err.retryable : true;
  const reportedCost =
    err instanceof StepError && Number.isFinite(err.costUsd) ? Math.max(0, err.costUsd) : 0;
  const [cur] = await tx
    .select({ costUsd: processRunSteps.costUsd })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id))
    .for("update");
  const prevCost = cur?.costUsd ?? 0;
  const nextCost = Math.max(prevCost, reportedCost);
  const costDelta = Math.max(0, nextCost - prevCost);
  const [failed] = await tx
    .update(processRunSteps)
    .set({
      status: "failed",
      error: errorText(err),
      costUsd: nextCost,
      output: sql`jsonb_build_object('errorCode', ${code}::text, 'retryable', ${retryable}::boolean) || case when ${processRunSteps.output} -> 'staging' is null then '{}'::jsonb else jsonb_build_object('staging', ${processRunSteps.output} -> 'staging') end`,
      finishedAt: at,
    })
    .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, from)))
    .returning({ id: processRunSteps.id });
  if (!failed) return;
  if (costDelta > 0) {
    await tx
      .update(processRuns)
      .set({ costUsd: sql`${processRuns.costUsd} + ${costDelta}` })
      .where(eq(processRuns.id, run.id));
  }
  await tx
    .update(processRuns)
    .set({ status: "running", wait: null, waitUntil: null, updatedAt: at })
    .where(and(eq(processRuns.id, run.id), eq(processRuns.status, "waiting")));
}

export const failStep = (
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  err: unknown,
  from?: StepRow["status"][],
) => deps.db.transaction((tx) => failStepIn(tx, deps, run, row, err, from));
