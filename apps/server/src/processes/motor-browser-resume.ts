import {
  type ProcessStep,
  type ResolvedBrowserTaskConfig,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import type { ResumeProcessBrowserInterventionResult } from "../runners/browser-interventions";
import { recordStepArtifacts } from "./artifacts";
import type { BrowserTaskOutcome } from "./browser-step";
import { buildCompletedOutput, isResolvedBrowserTask } from "./motor-browser";
import { releaseBrowserInterventionById } from "./motor-browser-cleanup";
import { effectKeyOf, effectUnknown, fromKey, keyOutput } from "./motor-effects";
import {
  errorText,
  isTerminal,
  type MotorAction,
  missing,
  outputsOf,
  type RunRow,
  readStepRisk,
  type StepContext,
  StepError,
  type StepRow,
  stepOf,
  withServerRisk,
} from "./motor-ports";
import { decisionOf, latestSteps, pinnedSpec, runById } from "./motor-read";
import { contextOf, isPlain, outputTooLarge } from "./simulate";

const { browserInterventions, decisionItems, effectKeys, processRuns, processRunSteps } = schema;

async function failWaitingStep(deps: AppDeps, run: RunRow, row: StepRow, err: StepError): Promise<void> {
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

async function completeWaitingStep(
  deps: AppDeps,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  key: string,
  persistedOutput: Record<string, unknown>,
): Promise<void> {
  const at = deps.now();
  const big = outputTooLarge(persistedOutput);
  await deps.db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(big ? { truncated: true } : persistedOutput) })
      .where(eq(effectKeys.key, key));
    if (big) return;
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
  if (big) {
    await failWaitingStep(
      deps,
      run,
      row,
      new StepError("process.output_too_large", "The browser step's output exceeds the size limit", false),
    );
  }
}

export async function executeApprovedBrowserStep(
  deps: AppDeps,
  resumed: Extract<ResumeProcessBrowserInterventionResult, { ok: true }>,
): Promise<void> {
  const { processRunId, stepId } = resumed.payload;
  if (!processRunId || !stepId) return;
  const run = await runById(deps.db, processRunId);
  if (!run || isTerminal(run.status) || run.workspaceId !== resumed.intervention.workspaceId) return;
  const [stepRow] = await deps.db
    .select()
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.workspaceId, run.workspaceId),
        eq(processRunSteps.runId, run.id),
        eq(processRunSteps.stepId, stepId),
        eq(processRunSteps.status, "waiting"),
      ),
    )
    .orderBy(desc(processRunSteps.attempt))
    .limit(1);
  if (!stepRow) return;
  const spec = await pinnedSpec(deps.db, run);
  const step = spec ? stepOf(spec, stepId) : null;
  if (!spec || step?.kind !== "browser_task") return;

  const latest = await latestSteps(deps.db, run);
  const ctxData = contextOf(spec, step, run.input, outputsOf(latest));
  let resolved: ResolvedBrowserTaskConfig;
  if (isPlain(stepRow.input) && isResolvedBrowserTask(stepRow.input.resolvedBrowserTask)) {
    resolved = stepRow.input.resolvedBrowserTask;
  } else {
    try {
      resolved = resolveBrowserTaskConfig(step.config, ctxData, specUsesBindings(spec));
    } catch (err) {
      await failWaitingStep(
        deps,
        run,
        stepRow,
        new StepError("process.binding_error", errorText(err), false),
      );
      return;
    }
  }

  const key = effectKeyOf(run, step);
  const tool = `browser.${resolved.action}`;
  const claimed = await deps.db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) {
      await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, stepRow.id));
    }
    return !!mine;
  });
  if (!claimed) {
    const [prior] = await deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") {
      const output = fromKey(prior.output);
      const cachedRisk = readStepRisk(output);
      const persistedOutput = withServerRisk(output, {
        ...cachedRisk,
        readExternal: true,
        ...(cachedRisk?.externalEffect ? { externalEffect: true } : {}),
        sources: cachedRisk?.sources?.length ? cachedRisk.sources : [resolved.url],
      });
      await completeWaitingStep(deps, run, step, stepRow, key, persistedOutput);
      return;
    }
    if (prior?.status === "failed") {
      await failWaitingStep(deps, run, stepRow, effectUnknown());
    }
    return;
  }

  const port = deps.sectorBrowser;
  if (!port?.executeApprovedTask) {
    await deps.db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
    await failWaitingStep(deps, run, stepRow, missing("browser runner"));
    return;
  }

  const ctx: StepContext = {
    workspaceId: run.workspaceId,
    sectorId: run.sectorId,
    processId: run.processId,
    runId: run.id,
    version: run.version,
    stepId: step.id,
    attempt: stepRow.attempt,
    input: ctxData.input,
    steps: ctxData.steps,
    trigger: run.trigger,
    actor: run.startedBy ?? null,
    untrusted: true,
    risk: { flags: ["A"], reasons: [] },
    signal: new AbortController().signal,
  };

  let outcome: BrowserTaskOutcome;
  try {
    outcome = await port.executeApprovedTask({
      ctx,
      ...resolved,
      lease: resumed.lease,
      profile: resumed.profile,
      expectedFingerprint: resumed.lease.pageFingerprint,
      allowSensitive: resumed.payload.kind === "login",
      idempotencyKey: key,
    });
  } catch (err) {
    await deps.db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(err), isError: true } })
      .where(eq(effectKeys.key, key));
    await failWaitingStep(deps, run, stepRow, new StepError("process.effect_unknown", errorText(err), false));
    return;
  }

  if (outcome.kind === "completed") {
    const { persistedOutput } = buildCompletedOutput(step.id, resolved, outcome);
    await completeWaitingStep(deps, run, step, stepRow, key, persistedOutput);
    return;
  }

  const message = outcome.kind === "refused" ? outcome.message : "Browser action still requires intervention";
  const code =
    outcome.kind === "refused" ? `process.browser_${outcome.code}` : "process.browser_not_executed";
  await deps.db
    .update(effectKeys)
    .set({ status: "failed", output: { content: errorText(message), isError: true } })
    .where(eq(effectKeys.key, key));
  await failWaitingStep(deps, run, stepRow, new StepError(code, message, false));
}

export function createProcessBrowserResumeHandler(
  getDeps: () => AppDeps,
  wakeRun?: (runId: string) => Promise<void>,
) {
  return async (resumed: Extract<ResumeProcessBrowserInterventionResult, { ok: true }>) => {
    try {
      await executeApprovedBrowserStep(getDeps(), resumed);
    } catch (err) {
      log.error("process_browser.resume_execute_failed", {
        runId: resumed.payload.processRunId,
        stepId: resumed.payload.stepId,
        err,
      });
    }
    if (resumed.payload.processRunId && wakeRun) {
      await wakeRun(resumed.payload.processRunId).catch((err) =>
        log.error("process_browser.wake_failed", { runId: resumed.payload.processRunId, err }),
      );
    }
  };
}

export async function settleBrowserWait(
  deps: AppDeps,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  until: number | null,
  now: number,
  waitFor: (topic: "decision" | "wake") => MotorAction,
  callbacks: {
    succeedWait: (
      deps: AppDeps,
      run: RunRow,
      row: StepRow,
      output: Record<string, unknown>,
      untrusted?: boolean,
    ) => Promise<void>;
    failStep: (deps: AppDeps, run: RunRow, row: StepRow, err: unknown) => Promise<void>;
  },
): Promise<MotorAction | null> {
  const { db } = deps;
  let d = await decisionOf(db, run, row.decisionItemId);
  if (!d) {
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_decision_missing",
        "The browser intervention decision is missing",
        false,
      ),
    );
    return null;
  }
  const rawInt = isPlain(row.output?.intervention) ? row.output.intervention : null;
  const interventionId =
    typeof rawInt?.interventionId === "string"
      ? rawInt.interventionId
      : typeof d.payload.interventionId === "string"
        ? d.payload.interventionId
        : null;

  if (d.status === "pending") {
    if (until === null || now < until) return waitFor("decision");
    if (deps.sectorBrowser) {
      await deps.sectorBrowser.expireInterventions({
        workspaceId: run.workspaceId,
        sectorId: run.sectorId,
        now: deps.now(),
      });
    }
    d = await decisionOf(db, run, row.decisionItemId);
    if (d?.status === "pending" && row.decisionItemId) {
      await db
        .update(decisionItems)
        .set({ status: "expired", updatedAt: deps.now() })
        .where(and(eq(decisionItems.id, row.decisionItemId), eq(decisionItems.status, "pending")));
      d = await decisionOf(db, run, row.decisionItemId);
    }
    if (!d || d.status === "pending") {
      if (interventionId) {
        await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, interventionId);
      }
      await callbacks.failStep(
        deps,
        run,
        row,
        new StepError(
          "process.browser_intervention_expired",
          `${step.title}: browser intervention expired`,
          false,
        ),
      );
      return null;
    }
  }
  if (d.status === "expired") {
    if (interventionId) {
      await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, interventionId);
    }
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_intervention_expired",
        `${step.title}: browser intervention expired`,
        false,
      ),
    );
    return null;
  }
  if (d.status !== "resolved" || d.resolution?.choice !== "approve") {
    if (interventionId) {
      await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, interventionId);
    }
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_intervention_rejected",
        `${step.title}: a person did not approve the browser intervention`,
        false,
      ),
    );
    return null;
  }

  if (!interventionId) {
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError("process.browser_intervention_not_found", "Browser intervention id is missing", false),
    );
    return null;
  }

  const readIntervention = async () => {
    const [found] = await db
      .select({ id: browserInterventions.id, status: browserInterventions.status })
      .from(browserInterventions)
      .where(
        and(
          eq(browserInterventions.workspaceId, run.workspaceId),
          eq(browserInterventions.sectorId, run.sectorId),
          eq(browserInterventions.id, interventionId),
          isNull(browserInterventions.agentId),
        ),
      );
    return found ?? null;
  };
  const biRow = await readIntervention();
  if (!biRow) {
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_intervention_not_found",
        "Browser intervention record was not found",
        false,
      ),
    );
    return null;
  }
  if (biRow.status === "expired") {
    await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, biRow.id);
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_intervention_expired",
        `${step.title}: browser intervention expired`,
        false,
      ),
    );
    return null;
  }
  if (biRow.status === "canceled") {
    await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, biRow.id);
    await callbacks.failStep(
      deps,
      run,
      row,
      new StepError(
        "process.browser_intervention_rejected",
        `${step.title}: browser intervention was canceled`,
        false,
      ),
    );
    return null;
  }
  if (biRow.status === "pending" || biRow.status === "active") {
    if (!deps.sectorBrowser) {
      await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, biRow.id);
      await callbacks.failStep(
        deps,
        run,
        row,
        new StepError(
          "process.browser_resume_unavailable",
          "Browser runtime is unavailable to verify intervention resume",
          false,
        ),
      );
      return null;
    }
    const settled = await deps.sectorBrowser.settleInterventionDecision({
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      interventionId: biRow.id,
      ...(row.decisionItemId ? { decisionItemId: row.decisionItemId } : {}),
    });
    if (!settled.ok) {
      if (settled.reason === "decision_pending") return waitFor("decision");
      const latestBi = settled.reason === "intervention_closed" ? await readIntervention() : null;
      if (latestBi?.status !== "done") {
        await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, biRow.id);
        await callbacks.failStep(
          deps,
          run,
          row,
          new StepError(`process.browser_${settled.reason}`, settled.message, false),
        );
        return null;
      }
    }
  }

  const [freshStep] = await db
    .select({ status: processRunSteps.status })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id));
  if (freshStep?.status !== "waiting") return null;

  const key = effectKeyOf(run, step);
  const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
  if (prior?.status === "done") {
    const output = fromKey(prior.output);
    const cachedRisk = readStepRisk(output);
    const persistedOutput = withServerRisk(output, {
      ...cachedRisk,
      readExternal: true,
      ...(cachedRisk?.externalEffect ? { externalEffect: true } : {}),
      sources: cachedRisk?.sources?.length ? cachedRisk.sources : [`browser_task ${step.id}`],
    });
    await callbacks.succeedWait(deps, run, row, persistedOutput, true);
    return null;
  }
  if (prior?.status === "pending") {
    return { type: "wait", topic: "decision", ms: 500 };
  }

  await callbacks.failStep(
    deps,
    run,
    row,
    new StepError(
      "process.browser_not_executed",
      "Browser intervention was settled without executing the approved action",
      false,
    ),
  );
  return null;
}
