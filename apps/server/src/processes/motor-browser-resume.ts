import {
  type ProcessSpec,
  type ProcessStep,
  type ResolvedBrowserTaskConfig,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import type { ResumeProcessBrowserInterventionResult } from "../runners/browser-interventions";
import { DEFAULT_LEASE_TTL_MS } from "../runners/browser-profiles";
import { buildBrowserGateCall, evaluateBrowserToolPolicies, parseHttpUrl } from "./browser-simulate";
import type { BrowserTaskOutcome } from "./browser-step";
import {
  buildCompletedOutput,
  failedEffectError,
  failedKeyOutput,
  isResolvedBrowserTask,
} from "./motor-browser";
import {
  completeWaitingStep,
  failWaitingStep,
  readLeaseStatus,
  releaseBrowserInterventionById,
  releaseWaitingLease,
  transitionOwnedEffectKey,
} from "./motor-browser-cleanup";
import { effectKeyOf, effectUnknown, fromKey, keyOutput } from "./motor-effects";
import { riskBefore, toolPoliciesFor } from "./motor-policies";
import {
  DEFAULT_STEP_TIMEOUT_MS,
  errorText,
  isTerminal,
  type MotorAction,
  type MotorConfig,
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
import { decisionOf, finishRun, latestSteps, pinnedSpec, runById, stopReason } from "./motor-read";
import { contextOf, isPlain, stricter } from "./simulate";

const { browserInterventions, decisionItems, effectKeys, processRuns, processRunSteps } = schema;

const RESUME_CLAIM_GRACE_MS = 10_000;
const APPROVED_EXECUTION_GRACE_MS = 15_000;

export async function executeApprovedBrowserStep(
  deps: AppDeps,
  resumed: Extract<ResumeProcessBrowserInterventionResult, { ok: true }>,
  cfg?: MotorConfig,
  finalizeLease?: () => Promise<void>,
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

  const key = effectKeyOf(run, step);
  if (cfg) {
    const stop = await stopReason(deps, cfg, run, spec, step);
    if (stop === "archived") {
      await finalizeLease?.();
      await finishRun(deps, run, "canceled", {
        errorCode: "process.archived",
        error: "The process was archived",
      });
      return;
    }
    if (stop) {
      await finalizeLease?.();
      await failWaitingStep(
        deps,
        run,
        stepRow,
        new StepError(`process.${stop}`, `Cannot execute approved browser step while ${stop}`, false),
      );
      return;
    }
  }

  const latest = await latestSteps(deps.db, run);
  const ctxData = contextOf(spec, step, run.input, outputsOf(latest));
  let resolved: ResolvedBrowserTaskConfig;
  if (isPlain(stepRow.input) && isResolvedBrowserTask(stepRow.input.resolvedBrowserTask)) {
    resolved = stepRow.input.resolvedBrowserTask;
  } else {
    try {
      resolved = resolveBrowserTaskConfig(step.config, ctxData, specUsesBindings(spec));
    } catch (err) {
      await finalizeLease?.();
      await failWaitingStep(
        deps,
        run,
        stepRow,
        new StepError("process.binding_error", errorText(err), false),
      );
      return;
    }
  }

  const risk = cfg ? await riskBefore(deps, cfg, run, spec, latest) : null;
  const normalizedUrl = parseHttpUrl(resolved.url).toString();
  const baseCall = buildBrowserGateCall(step.title, resolved, normalizedUrl);
  const escalatedEffect = resumed.payload.effectClass
    ? stricter(baseCall.effect, resumed.payload.effectClass)
    : baseCall.effect;
  const call = escalatedEffect === baseCall.effect ? baseCall : { ...baseCall, effect: escalatedEffect };
  const policies = await toolPoliciesFor(
    deps.db,
    { workspaceId: run.workspaceId, sectorId: run.sectorId },
    [call.tool],
    null,
  );
  if (policies.length > 0) {
    const policyTracker =
      risk ??
      (await riskBefore(deps, { budget: {} as never, executors: {}, stepsPerSector: 1 }, run, spec, latest));
    const policyRes = evaluateBrowserToolPolicies(call, ctxData, policies, policyTracker, { dry: false });
    if (policyRes.kind === "blocked") {
      await finalizeLease?.();
      await failWaitingStep(
        deps,
        run,
        stepRow,
        new StepError("process.policy_blocked", policyRes.message, false),
      );
      return;
    }
  }

  const limit = step.caps?.timeoutMs ?? spec.caps?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const startedMs = deps.now().getTime();
  const leaseExpMs = Date.parse(resumed.lease.expiresAt);
  const durableExpiryMs = Number.isFinite(leaseExpMs)
    ? Math.min(startedMs + limit, leaseExpMs) + APPROVED_EXECUTION_GRACE_MS
    : startedMs + Math.min(limit, DEFAULT_LEASE_TTL_MS) + APPROVED_EXECUTION_GRACE_MS;
  const ownerId = newId("bex");
  const tool = `browser.${resolved.action}`;
  const claimed = await deps.db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({
        key,
        workspaceId: run.workspaceId,
        tool,
        runId: run.id,
        status: "pending",
        createdAt: new Date(startedMs),
        output: keyOutput({
          phase: "approved_executing",
          ownerId,
          leaseId: resumed.lease.id,
          expiresAt: new Date(durableExpiryMs).toISOString(),
        }),
      })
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
      if (output.truncated === true) {
        await finalizeLease?.();
        await failWaitingStep(
          deps,
          run,
          stepRow,
          new StepError(
            "process.output_too_large",
            "The browser step's output exceeds the size limit",
            false,
          ),
        );
        return;
      }
      const cachedRisk = readStepRisk(output);
      const persistedOutput = withServerRisk(output, {
        ...cachedRisk,
        readExternal: true,
        ...(cachedRisk?.externalEffect ? { externalEffect: true } : {}),
        sources: cachedRisk?.sources?.length ? cachedRisk.sources : [resolved.url],
      });
      await completeWaitingStep(deps, run, step, stepRow, key, persistedOutput, finalizeLease);
      return;
    }
    if (prior?.status === "failed") {
      await finalizeLease?.();
      await failWaitingStep(deps, run, stepRow, failedEffectError(prior.output));
    }
    return;
  }

  const port = deps.sectorBrowser;
  if (!port?.executeApprovedTask) {
    await deps.db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
    await finalizeLease?.();
    await failWaitingStep(deps, run, stepRow, missing("browser runner"));
    return;
  }

  const controller = new AbortController();
  const activeSet = cfg?.controllers?.get(run.id) ?? new Set<AbortController>();
  if (cfg?.controllers) {
    activeSet.add(controller);
    cfg.controllers.set(run.id, activeSet);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const [liveCheck] = await deps.db
      .select({ status: processRuns.status })
      .from(processRuns)
      .where(eq(processRuns.id, run.id));
    if (!liveCheck || isTerminal(liveCheck.status)) {
      await deps.db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      await finalizeLease?.();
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
      untrusted: risk ? risk.flags.has("A") : true,
      risk: risk ? { flags: [...risk.flags], reasons: [...risk.reasons] } : { flags: ["A"], reasons: [] },
      signal: controller.signal,
    };

    let policyBlockedError: string | null = null;
    const work = port.executeApprovedTask({
      ctx,
      ...resolved,
      lease: resumed.lease,
      profile: resumed.profile,
      expectedFingerprint: resumed.lease.pageFingerprint,
      allowSensitive: resumed.payload.kind === "login",
      ...(resumed.payload.url ? { approvedUrl: resumed.payload.url } : {}),
      approvedEffectClass: escalatedEffect,
      idempotencyKey: key,
      onEscalatedEffect: async (effect, targetUrl) => {
        const latestPolicies = await toolPoliciesFor(
          deps.db,
          { workspaceId: run.workspaceId, sectorId: run.sectorId },
          [call.tool],
          null,
        );
        if (latestPolicies.length === 0) return { ok: true };
        const tracker =
          risk ??
          (await riskBefore(
            deps,
            { budget: {} as never, executors: {}, stepsPerSector: 1 },
            run,
            spec,
            latest,
          ));
        const nextCall = {
          ...buildBrowserGateCall(step.title, resolved, targetUrl),
          effect: stricter(escalatedEffect, effect),
        };
        const res = evaluateBrowserToolPolicies(nextCall, ctxData, latestPolicies, tracker, { dry: false });
        if (res.kind === "blocked") {
          policyBlockedError = res.message;
          return { ok: false, message: res.message };
        }
        return { ok: true };
      },
      onBeforeAct: async () => {
        const [curRun] = await deps.db
          .select({ status: processRuns.status })
          .from(processRuns)
          .where(eq(processRuns.id, run.id));
        if (!curRun || isTerminal(curRun.status)) {
          throw new StepError("process.run_ended", "The run ended before browser dispatch", false);
        }
        const [curStep] = await deps.db
          .select({ status: processRunSteps.status })
          .from(processRunSteps)
          .where(eq(processRunSteps.id, stepRow.id));
        if (curStep?.status !== "waiting") {
          throw new StepError(
            "process.run_ended",
            "The step is no longer waiting for browser dispatch",
            false,
          );
        }
        const [curKey] = await deps.db.select().from(effectKeys).where(eq(effectKeys.key, key));
        const curMeta = curKey?.output ? fromKey(curKey.output) : null;
        if (curKey?.status !== "pending" || curMeta?.ownerId !== ownerId) {
          throw new StepError(
            "process.effect_unknown",
            "Approved execution lost ownership before dispatch",
            false,
          );
        }
        const expMs = typeof curMeta.expiresAt === "string" ? Date.parse(curMeta.expiresAt) : Number.NaN;
        if (Number.isFinite(expMs) && deps.now().getTime() >= expMs) {
          throw new StepError(
            "process.step_timeout",
            "Approved execution claim expired before dispatch",
            false,
          );
        }
        if (cfg) {
          const stop = await stopReason(deps, cfg, run, spec, step);
          if (stop) {
            throw new StepError(
              `process.${stop}`,
              `Cannot execute approved browser step while ${stop}`,
              false,
            );
          }
        }
      },
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new StepError("process.step_timeout", `The browser step ran past ${limit} ms`, false));
      }, limit);
    });

    let outcome: BrowserTaskOutcome;
    try {
      outcome = await Promise.race([work, timeout]);
    } catch (err) {
      const code = err instanceof StepError ? err.code : "process.effect_unknown";
      const owned = await transitionOwnedEffectKey(
        deps,
        key,
        ownerId,
        "failed",
        failedKeyOutput(code, errorText(err)),
        fromKey,
      );
      await finalizeLease?.();
      if (owned) await failWaitingStep(deps, run, stepRow, new StepError(code, errorText(err), false));
      return;
    }

    if (outcome.kind === "completed") {
      const { persistedOutput } = buildCompletedOutput(step.id, resolved, outcome);
      await completeWaitingStep(deps, run, step, stepRow, key, persistedOutput, finalizeLease, ownerId);
      return;
    }

    const message =
      policyBlockedError ??
      (outcome.kind === "refused" ? outcome.message : "Browser action still requires intervention");
    const code = policyBlockedError
      ? "process.policy_blocked"
      : outcome.kind === "refused"
        ? `process.browser_${outcome.code}`
        : "process.browser_not_executed";
    const owned = await transitionOwnedEffectKey(
      deps,
      key,
      ownerId,
      "failed",
      failedKeyOutput(code, errorText(message)),
      fromKey,
    );
    await finalizeLease?.();
    if (owned) await failWaitingStep(deps, run, stepRow, new StepError(code, message, false));
  } finally {
    if (timer) clearTimeout(timer);
    if (cfg?.controllers) {
      activeSet.delete(controller);
      if (activeSet.size === 0) cfg.controllers.delete(run.id);
    }
  }
}

export function createProcessBrowserResumeHandler(
  getDeps: () => AppDeps,
  opts?: { wakeRun?: (runId: string) => Promise<void>; getConfig?: () => MotorConfig },
) {
  return async (
    resumed: Extract<ResumeProcessBrowserInterventionResult, { ok: true }>,
    finalizeLease?: () => Promise<void>,
  ) => {
    try {
      await executeApprovedBrowserStep(getDeps(), resumed, opts?.getConfig?.(), finalizeLease);
    } catch (err) {
      log.error("process_browser.resume_execute_failed", {
        runId: resumed.payload.processRunId,
        stepId: resumed.payload.stepId,
        err,
      });
    } finally {
      await finalizeLease?.().catch((err) =>
        log.error("process_browser.finalize_lease_failed", {
          runId: resumed.payload.processRunId,
          err,
        }),
      );
    }
    if (resumed.payload.processRunId && opts?.wakeRun) {
      await opts
        .wakeRun(resumed.payload.processRunId)
        .catch((err) =>
          log.error("process_browser.wake_failed", { runId: resumed.payload.processRunId, err }),
        );
    }
  };
}

function leaseInfoOf(rawInt: Record<string, unknown> | null, payload: Record<string, unknown>) {
  const str = (key: string) =>
    typeof rawInt?.[key] === "string"
      ? (rawInt[key] as string)
      : typeof payload[key] === "string"
        ? (payload[key] as string)
        : null;
  const gen =
    typeof rawInt?.generation === "number"
      ? rawInt.generation
      : typeof payload.generation === "number"
        ? payload.generation
        : null;
  return {
    interventionId: str("interventionId"),
    leaseId: str("leaseId"),
    profileId: str("profileId"),
    generation: gen,
  };
}

export async function settleBrowserWait(
  deps: AppDeps,
  run: RunRow,
  spec: ProcessSpec,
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
  const rawInt = isPlain(row.output?.intervention) ? row.output.intervention : null;
  const info = leaseInfoOf(rawInt, d?.payload ?? {});

  const releaseAll = async () => {
    if (info.interventionId) {
      await releaseBrowserInterventionById(deps, run.workspaceId, run.sectorId, info.interventionId);
    }
    await releaseWaitingLease(deps, {
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      runId: run.id,
      leaseId: info.leaseId,
      profileId: info.profileId,
      generation: info.generation,
      interventionId: info.interventionId,
    });
  };

  if (!d) {
    await releaseAll();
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
      await releaseAll();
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
    await releaseAll();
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
    await releaseAll();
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

  if (!info.interventionId) {
    await releaseAll();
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
      .select({
        id: browserInterventions.id,
        status: browserInterventions.status,
        handledAt: browserInterventions.handledAt,
      })
      .from(browserInterventions)
      .where(
        and(
          eq(browserInterventions.workspaceId, run.workspaceId),
          eq(browserInterventions.sectorId, run.sectorId),
          eq(browserInterventions.id, info.interventionId as string),
          isNull(browserInterventions.agentId),
        ),
      );
    return found ?? null;
  };
  let biRow = await readIntervention();
  if (!biRow) {
    await releaseAll();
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
    await releaseAll();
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
    await releaseAll();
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
      await releaseAll();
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
        await releaseAll();
        await callbacks.failStep(
          deps,
          run,
          row,
          new StepError(`process.browser_${settled.reason}`, settled.message, false),
        );
        return null;
      }
      biRow = latestBi;
    } else {
      biRow = (await readIntervention()) ?? biRow;
    }
  }

  const [freshStep] = await db
    .select({ status: processRunSteps.status })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id));
  if (freshStep?.status !== "waiting") return null;

  const key = effectKeyOf(run, step);
  const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
  const stepLimit = step.caps?.timeoutMs ?? spec.caps?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  if (prior?.status === "done" || prior?.status === "failed") {
    const liveLease = await readLeaseStatus(deps, run.workspaceId, run.sectorId, info.leaseId);
    if (liveLease?.state === "active") {
      const baseMs = Math.max(biRow.handledAt?.getTime() ?? 0, prior.createdAt?.getTime() ?? 0);
      const finalizeCap = Math.min(
        liveLease.expiresAt.getTime(),
        baseMs + Math.min(stepLimit, DEFAULT_LEASE_TTL_MS) + APPROVED_EXECUTION_GRACE_MS,
      );
      if (now < finalizeCap) {
        return { type: "wait", topic: "decision", ms: Math.min(250, finalizeCap - now) };
      }
    }
    await releaseAll();
    if (prior.status === "failed") {
      await callbacks.failStep(deps, run, row, failedEffectError(prior.output));
      return null;
    }
    const output = fromKey(prior.output);
    if (output.truncated === true) {
      await callbacks.failStep(
        deps,
        run,
        row,
        new StepError("process.output_too_large", "The browser step's output exceeds the size limit", false),
      );
      return null;
    }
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
    const out = prior.output ? fromKey(prior.output) : null;
    const leaseId = typeof out?.leaseId === "string" ? out.leaseId : info.leaseId;
    const leaseRow = await readLeaseStatus(deps, run.workspaceId, run.sectorId, leaseId);
    const leaseStillLive =
      !leaseId || (!!leaseRow && leaseRow.state !== "released" && leaseRow.state !== "expired");
    const durableExp = typeof out?.expiresAt === "string" ? Date.parse(out.expiresAt) : Number.NaN;
    const startedMs = prior.createdAt?.getTime() ?? biRow.handledAt?.getTime() ?? 0;
    const expiresAtMs = Number.isFinite(durableExp)
      ? durableExp
      : startedMs + Math.min(stepLimit, DEFAULT_LEASE_TTL_MS) + APPROVED_EXECUTION_GRACE_MS;
    const remaining = expiresAtMs - now;
    if (leaseStillLive && remaining > 0) {
      return { type: "wait", topic: "decision", ms: Math.min(2_000, remaining) };
    }
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: "Approved browser execution timed out", isError: true } })
      .where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
    await releaseAll();
    await callbacks.failStep(deps, run, row, effectUnknown());
    return null;
  }

  const handledMs = biRow.handledAt?.getTime() ?? null;
  if (handledMs !== null && now - handledMs < RESUME_CLAIM_GRACE_MS) {
    return { type: "wait", topic: "decision", ms: Math.min(250, RESUME_CLAIM_GRACE_MS - (now - handledMs)) };
  }

  await releaseAll();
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
