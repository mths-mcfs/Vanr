import type { RiskTracker } from "@vanr/core/effects";
import {
  BindingResolutionError,
  type ProcessSpec,
  type ProcessStep,
  type ResolvedBrowserTaskConfig,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, inArray, isNull, notInArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import { buildBrowserGateCall, evaluateBrowserToolPolicies, parseHttpUrl } from "./browser-simulate";
import {
  type BrowserTaskOutcome,
  type BrowserTaskRefusalCode,
  classifyBrowserTaskEffect,
  type SectorBrowserPort,
} from "./browser-step";
import { releaseBrowserInterventionById } from "./motor-browser-cleanup";
import { effectKeyOf, effectUnknown, fromKey, keyOutput, writeSuccess } from "./motor-effects";
import { toolPoliciesFor } from "./motor-policies";
import {
  errorText,
  type KindResult,
  type MotorConfig,
  missing,
  type RunRow,
  readStepRisk,
  type StepContext,
  StepError,
  type StepResult,
  type StepRow,
  TERMINAL,
  tooLarge,
  withServerRisk,
} from "./motor-ports";
import { lockLiveRun } from "./motor-read";
import { isPlain, outputTooLarge, stricter } from "./simulate";

export {
  createProcessBrowserResumeHandler,
  executeApprovedBrowserStep,
  settleBrowserWait,
} from "./motor-browser-resume";

const { browserInterventions, browserLogEntries, decisionItems, effectKeys, processRuns, processRunSteps } =
  schema;

const PRE_DISPATCH_RETRYABLE_REFUSALS: ReadonlySet<BrowserTaskRefusalCode> = new Set([
  "runner_offline",
  "no_slot",
  "profile_busy",
]);

export function browserPort(getDeps: () => AppDeps): SectorBrowserPort {
  return {
    executeTask(input) {
      const port = getDeps().sectorBrowser;
      if (!port) throw missing("browser runner");
      return port.executeTask(input);
    },
    executeApprovedTask(input) {
      const port = getDeps().sectorBrowser;
      if (!port?.executeApprovedTask) throw missing("browser runner");
      return port.executeApprovedTask(input);
    },
    verifyResume(input) {
      const port = getDeps().sectorBrowser;
      if (!port) throw missing("browser runner");
      return port.verifyResume(input);
    },
  };
}

export const failedKeyOutput = (errorCode: string, message: string) => ({
  content: JSON.stringify({ errorCode, message }),
  isError: true,
});

export function failedEffectError(
  output: { content: string; isError: boolean } | null | undefined,
): StepError {
  if (output?.content) {
    try {
      const parsed = JSON.parse(output.content) as unknown;
      if (isPlain(parsed) && typeof parsed.errorCode === "string" && typeof parsed.message === "string") {
        return new StepError(parsed.errorCode, parsed.message, false);
      }
    } catch {}
  }
  return effectUnknown();
}

export function isResolvedBrowserTask(value: unknown): value is ResolvedBrowserTaskConfig {
  return (
    isPlain(value) &&
    typeof value.profileId === "string" &&
    typeof value.action === "string" &&
    typeof value.url === "string"
  );
}

async function resolveAndPersistBrowserTask(
  deps: AppDeps,
  spec: Pick<ProcessSpec, "version">,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  ctx: StepContext,
): Promise<ResolvedBrowserTaskConfig> {
  if (!specUsesBindings(spec)) {
    try {
      return resolveBrowserTaskConfig(step.config, { input: ctx.input, steps: ctx.steps }, false);
    } catch (err) {
      if (err instanceof BindingResolutionError) {
        throw new StepError("process.binding_error", err.message, false);
      }
      throw err;
    }
  }
  return deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ input: processRunSteps.input, status: processRunSteps.status })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    if (cur?.status !== "running") {
      throw new StepError("process.run_ended", "The step is no longer running", false);
    }
    const stored = isPlain(cur.input) ? cur.input : {};
    if (Object.hasOwn(stored, "resolvedBrowserTask") && isResolvedBrowserTask(stored.resolvedBrowserTask)) {
      return stored.resolvedBrowserTask;
    }
    let resolved: ResolvedBrowserTaskConfig;
    try {
      resolved = resolveBrowserTaskConfig(step.config, { input: ctx.input, steps: ctx.steps }, true);
    } catch (err) {
      if (err instanceof BindingResolutionError) {
        throw new StepError("process.binding_error", err.message, false);
      }
      throw err;
    }
    await tx
      .update(processRunSteps)
      .set({ input: { ...stored, resolvedBrowserTask: resolved } })
      .where(eq(processRunSteps.id, row.id));
    return resolved;
  });
}

export function buildCompletedOutput(
  stepId: string,
  resolved: ResolvedBrowserTaskConfig,
  outcome: Extract<BrowserTaskOutcome, { kind: "completed" }>,
): { persistedOutput: Record<string, unknown>; persistedResult: StepResult } {
  const initialEffect = classifyBrowserTaskEffect({
    action: resolved.action,
    url: resolved.url,
    submits: resolved.submits,
    irreversible: resolved.irreversible,
  });
  const landedEffect = outcome.url
    ? classifyBrowserTaskEffect({
        action: resolved.action,
        url: outcome.url,
        submits: resolved.submits,
        irreversible: resolved.irreversible,
      })
    : initialEffect;
  const effectClass = stricter(initialEffect, landedEffect);
  const sources = [...(outcome.result.risk?.sources ?? []), ...(outcome.url ? [outcome.url] : [])];
  const rawOutput: Record<string, unknown> = {
    ...outcome.result.output,
    ...(outcome.url && !Object.hasOwn(outcome.result.output, "url") ? { url: outcome.url } : {}),
    ...(outcome.pageFingerprint !== null && !Object.hasOwn(outcome.result.output, "pageFingerprint")
      ? { pageFingerprint: outcome.pageFingerprint }
      : {}),
  };
  const persistedOutput = withServerRisk(rawOutput, {
    ...outcome.result.risk,
    readExternal: true,
    ...(effectClass !== "K0" ? { externalEffect: true } : {}),
    sources: sources.length > 0 ? [...new Set(sources)] : [`browser_task ${stepId}`],
  });
  return {
    persistedOutput,
    persistedResult: { ...outcome.result, output: persistedOutput },
  };
}

async function suspendBrowserIntervention(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  ctx: StepContext,
  outcome: Extract<BrowserTaskOutcome, { kind: "intervention_required" }>,
  clearEffectKey?: string,
): Promise<"waiting"> {
  if (ctx.signal.aborted) {
    await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, outcome.payload.interventionId);
    throw new StepError("process.step_timeout", "The browser step ran past its limit", false);
  }
  const { payload, effectClass } = outcome;
  try {
    await deps.db.transaction(async (tx) => {
      if (clearEffectKey) {
        await tx
          .delete(effectKeys)
          .where(and(eq(effectKeys.key, clearEffectKey), eq(effectKeys.status, "pending")));
      }
      const [cur] = await tx
        .select({ status: processRunSteps.status, input: processRunSteps.input })
        .from(processRunSteps)
        .where(eq(processRunSteps.id, row.id))
        .for("update");
      if (!(await lockLiveRun(tx, run.id))) throw new StepError("process.run_ended", "The run ended");
      if (cur?.status !== "running") {
        throw new StepError("process.step_timeout", "The browser step ran past its limit", false);
      }
      const [decision] = await tx
        .select({ id: decisionItems.id, dueAt: decisionItems.dueAt })
        .from(decisionItems)
        .where(
          and(
            eq(decisionItems.workspaceId, run.workspaceId),
            eq(decisionItems.sectorId, run.sectorId),
            eq(decisionItems.subjectKind, "browser_intervention"),
            eq(decisionItems.subjectId, payload.interventionId),
          ),
        )
        .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
        .limit(1);
      if (!decision) {
        throw new StepError(
          "process.browser_decision_missing",
          "The browser intervention decision item was not found",
          false,
        );
      }
      const untilIso = decision.dueAt ? decision.dueAt.toISOString() : null;
      const storedInput = isPlain(cur.input) ? cur.input : {};
      const [mine] = await tx
        .update(processRunSteps)
        .set({
          status: "waiting",
          decisionItemId: decision.id,
          input: untilIso ? { ...storedInput, until: untilIso } : storedInput,
          output: { intervention: payload, effectClass },
        })
        .where(and(eq(processRunSteps.id, row.id), eq(processRunSteps.status, "running")))
        .returning({ id: processRunSteps.id });
      if (!mine) throw new StepError("process.step_timeout", "The browser step ran past its limit", false);
      await tx
        .update(processRuns)
        .set({
          status: "waiting",
          wait: { kind: "decision", stepId: row.stepId, decisionItemId: decision.id, until: untilIso },
          waitUntil: decision.dueAt ?? null,
          updatedAt: deps.now(),
        })
        .where(and(eq(processRuns.id, run.id), notInArray(processRuns.status, [...TERMINAL])));
    });
    return "waiting";
  } catch (err) {
    await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, payload.interventionId);
    throw err;
  }
}

async function recoverExistingIntervention(
  deps: AppDeps,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  ctx: StepContext,
): Promise<"waiting" | null> {
  const [existingBi] = await deps.db
    .select()
    .from(browserInterventions)
    .where(
      and(
        eq(browserInterventions.workspaceId, run.workspaceId),
        eq(browserInterventions.sectorId, run.sectorId),
        eq(browserInterventions.processRunId, run.id),
        eq(browserInterventions.stepId, row.stepId),
        isNull(browserInterventions.agentId),
        inArray(browserInterventions.status, ["pending", "active"]),
      ),
    )
    .orderBy(desc(browserInterventions.createdAt), desc(browserInterventions.id))
    .limit(1);
  if (!existingBi?.profileId || !existingBi.leaseId) return null;
  const [dec] = await deps.db
    .select({ payload: decisionItems.payload, effect: decisionItems.effect })
    .from(decisionItems)
    .where(
      and(
        eq(decisionItems.workspaceId, run.workspaceId),
        eq(decisionItems.sectorId, run.sectorId),
        eq(decisionItems.subjectKind, "browser_intervention"),
        eq(decisionItems.subjectId, existingBi.id),
      ),
    )
    .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
    .limit(1);
  if (!dec || typeof dec.payload.generation !== "number") return null;
  const key = effectKeyOf(run, step);
  const [priorKey] = await deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
  const logs = await deps.db
    .select({ outcome: browserLogEntries.outcome, action: browserLogEntries.action })
    .from(browserLogEntries)
    .where(
      and(
        eq(browserLogEntries.workspaceId, run.workspaceId),
        eq(browserLogEntries.processRunId, run.id),
        eq(browserLogEntries.stepId, row.stepId),
      ),
    );
  const logDispatched = logs.some((entry) => entry.outcome === "ok" || entry.action?.dispatched === true);
  const priorMeta = priorKey?.output ? fromKey(priorKey.output) : null;
  const provenPreDispatch = priorKey?.status === "pending" && priorMeta?.phase === "pre_dispatch";
  if (logDispatched || !provenPreDispatch) {
    const message =
      "Browser action dispatch state could not be proven pre-dispatch during recovery; manual verification required";
    if (priorKey?.status === "pending") {
      await deps.db
        .update(effectKeys)
        .set({
          status: "failed",
          output: failedKeyOutput("process.browser_post_action_sensitive", message),
        })
        .where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
    }
    await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, existingBi.id);
    throw new StepError("process.browser_post_action_sensitive", message, false);
  }
  return suspendBrowserIntervention(
    deps,
    run,
    row,
    ctx,
    {
      kind: "intervention_required",
      effectClass: dec.effect ?? "K3",
      payload: {
        interventionId: existingBi.id,
        runnerId: existingBi.runnerId,
        profileId: existingBi.profileId,
        leaseId: existingBi.leaseId,
        processRunId: run.id,
        stepId: row.stepId,
        kind: existingBi.kind,
        instructions: existingBi.instructions,
        url: existingBi.url,
        pageFingerprint: typeof dec.payload.pageFingerprint === "string" ? dec.payload.pageFingerprint : null,
        generation: dec.payload.generation,
        actionLabel: typeof dec.payload.actionLabel === "string" ? dec.payload.actionLabel : null,
        effectClass: dec.effect ?? "K3",
      },
    },
    key,
  );
}

export async function browserTaskStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
): Promise<KindResult> {
  const port = cfg.executors.browser ?? deps.sectorBrowser;
  if (!port) throw missing("browser runner");
  const resolved = await resolveAndPersistBrowserTask(deps, spec, step, row, ctx);

  const recovered = await recoverExistingIntervention(deps, run, step, row, ctx);
  if (recovered) return recovered;

  const normalizedUrl = parseHttpUrl(resolved.url).toString();
  const call = buildBrowserGateCall(step.title, resolved, normalizedUrl);
  const policies = await toolPoliciesFor(
    deps.db,
    { workspaceId: run.workspaceId, sectorId: run.sectorId },
    [call.tool],
    null,
  );
  const policyRes = evaluateBrowserToolPolicies(call, ctx, policies, risk, { dry: false });
  if (policyRes.kind === "blocked") {
    throw new StepError("process.policy_blocked", policyRes.message, false);
  }
  const requireApproval = policyRes.kind === "ask";

  const { db } = deps;
  const key = effectKeyOf(run, step);
  const claimed = await db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({
        key,
        workspaceId: run.workspaceId,
        tool: call.tool,
        runId: run.id,
        status: "pending",
        createdAt: deps.now(),
        output: keyOutput({ phase: "pre_dispatch" }),
      })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
    return !!mine;
  });
  if (!claimed) {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") {
      const output = fromKey(prior.output);
      if (output.truncated === true) {
        throw new StepError(
          "process.output_too_large",
          "The browser step's output exceeds the size limit",
          false,
        );
      }
      const cachedRisk = readStepRisk(output);
      const persistedOutput = withServerRisk(output, {
        ...cachedRisk,
        readExternal: true,
        ...(cachedRisk?.externalEffect || call.effect !== "K0" ? { externalEffect: true } : {}),
        sources: cachedRisk?.sources?.length ? cachedRisk.sources : [normalizedUrl],
      });
      tooLarge(persistedOutput);
      await db.transaction(async (tx) => {
        await writeSuccess(tx, deps, run, row, { output: persistedOutput }, { effectKey: key });
      });
      return "recorded";
    }
    throw prior?.status === "failed" ? failedEffectError(prior.output) : effectUnknown();
  }

  let outcome: BrowserTaskOutcome;
  try {
    outcome = await port.executeTask({
      ctx,
      ...resolved,
      ...(requireApproval ? { requireApproval: true } : {}),
      idempotencyKey: key,
      onBeforeAct: async () => {
        await db
          .update(effectKeys)
          .set({ output: keyOutput({ phase: "dispatched", dispatched: true }) })
          .where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      },
    });
  } catch (err) {
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(err), isError: true } })
      .where(eq(effectKeys.key, key));
    throw new StepError("process.effect_unknown", errorText(err), false);
  }

  if (outcome.kind === "completed") {
    const { persistedOutput, persistedResult } = buildCompletedOutput(step.id, resolved, outcome);
    const big = outputTooLarge(persistedOutput);
    if (big) {
      await db
        .update(effectKeys)
        .set({
          status: "failed",
          output: failedKeyOutput(
            "process.output_too_large",
            "The browser step's output exceeds the size limit",
          ),
        })
        .where(eq(effectKeys.key, key));
      tooLarge(persistedOutput);
    }
    await db.transaction(async (tx) => {
      await tx
        .update(effectKeys)
        .set({ status: "done", output: keyOutput(persistedOutput) })
        .where(eq(effectKeys.key, key));
      await writeSuccess(tx, deps, run, row, persistedResult, { effectKey: key });
    });
    return "recorded";
  }

  if (outcome.kind === "intervention_required") {
    if (outcome.dispatched) {
      await releaseBrowserInterventionById(
        deps,
        run.workspaceId,
        run.sectorId,
        outcome.payload.interventionId,
      );
      await db
        .update(effectKeys)
        .set({
          status: "failed",
          output: failedKeyOutput(
            "process.browser_post_action_sensitive",
            "Browser action dispatched before sensitive page load",
          ),
        })
        .where(eq(effectKeys.key, key));
      throw new StepError(
        "process.browser_post_action_sensitive",
        "Browser action already dispatched before landing on a sensitive page; refusing to re-run",
        false,
      );
    }
    return suspendBrowserIntervention(deps, run, row, ctx, outcome, key);
  }

  const preDispatch = outcome.dispatched !== true && outcome.code !== "runner_error";
  if (preDispatch) {
    await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
  } else {
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(outcome.message), isError: true } })
      .where(eq(effectKeys.key, key));
  }
  throw new StepError(
    `process.browser_${outcome.code}`,
    outcome.message,
    preDispatch && PRE_DISPATCH_RETRYABLE_REFUSALS.has(outcome.code),
  );
}
