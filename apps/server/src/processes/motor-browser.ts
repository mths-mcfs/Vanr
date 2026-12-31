import {
  BindingResolutionError,
  type ProcessSpec,
  type ProcessStep,
  type ResolvedBrowserTaskConfig,
  resolveBrowserTaskConfig,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, notInArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import { enqueueDecision } from "../decisions/service";
import type { BrowserTaskOutcome, BrowserTaskRefusalCode, SectorBrowserPort } from "./browser-step";
import {
  type KindResult,
  type MotorAction,
  type MotorConfig,
  missing,
  type RunRow,
  type StepContext,
  StepError,
  type StepRow,
  TERMINAL,
  withServerRisk,
} from "./motor-ports";
import { decisionOf, lockLiveRun } from "./motor-read";
import { isPlain } from "./simulate";

const { browserInterventions, decisionItems, processRuns, processRunSteps } = schema;

const RETRYABLE_BROWSER_REFUSALS: ReadonlySet<BrowserTaskRefusalCode> = new Set([
  "runner_offline",
  "no_slot",
  "profile_busy",
  "runner_error",
]);

export function browserPort(getDeps: () => AppDeps): SectorBrowserPort {
  return {
    executeTask(input) {
      const port = getDeps().sectorBrowser;
      if (!port) throw missing("browser runner");
      return port.executeTask(input);
    },
    verifyResume(input) {
      const port = getDeps().sectorBrowser;
      if (!port) throw missing("browser runner");
      return port.verifyResume(input);
    },
  };
}

function isResolvedBrowserTask(value: unknown): value is ResolvedBrowserTaskConfig {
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

async function suspendBrowserIntervention(
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  ctx: StepContext,
  outcome: Extract<BrowserTaskOutcome, { kind: "intervention_required" }>,
): Promise<"waiting"> {
  if (ctx.signal.aborted) {
    throw new StepError("process.step_timeout", "The browser step ran past its limit", false);
  }
  const { payload, effectClass } = outcome;
  await deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ status: processRunSteps.status, input: processRunSteps.input })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    if (!(await lockLiveRun(tx, run.id))) throw new StepError("process.run_ended", "The run ended");
    if (cur?.status !== "running") {
      throw new StepError("process.step_timeout", "The browser step ran past its limit", false);
    }
    const [existing] = await tx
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
    const decision =
      existing ??
      (
        await enqueueDecision(tx, {
          workspaceId: run.workspaceId,
          sectorId: run.sectorId,
          processRunId: run.id,
          kind: "process_ask",
          title: payload.actionLabel
            ? `Browser intervention required: ${payload.actionLabel}`.slice(0, 200)
            : `Browser intervention required (${payload.kind})`,
          summary: payload.instructions,
          effect: effectClass,
          subjectKind: "browser_intervention",
          subjectId: payload.interventionId,
          payload: { ...payload, options: ["approve", "reject"], allowFreeText: false },
          dedupeKey: `browser_intervention:${payload.leaseId}:${payload.generation}`,
          dueAt: null,
          createdBy: null,
        })
      ).row;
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
}

export async function browserTaskStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  row: StepRow,
  ctx: StepContext,
): Promise<KindResult> {
  const port = cfg.executors.browser ?? deps.sectorBrowser;
  if (!port) throw missing("browser runner");
  const resolved = await resolveAndPersistBrowserTask(deps, spec, step, row, ctx);
  const outcome = await port.executeTask({
    ctx,
    ...resolved,
    idempotencyKey: `process:${run.id}:${step.id}:${row.attempt}`,
  });
  if (outcome.kind === "completed") {
    const sources = [...(outcome.result.risk?.sources ?? []), ...(outcome.url ? [outcome.url] : [])];
    return {
      ...outcome.result,
      output: {
        ...outcome.result.output,
        ...(outcome.url && !Object.hasOwn(outcome.result.output, "url") ? { url: outcome.url } : {}),
        ...(outcome.pageFingerprint !== null && !Object.hasOwn(outcome.result.output, "pageFingerprint")
          ? { pageFingerprint: outcome.pageFingerprint }
          : {}),
      },
      risk: {
        ...outcome.result.risk,
        readExternal: true,
        sources: sources.length > 0 ? [...new Set(sources)] : [`browser_task ${step.id}`],
      },
    };
  }
  if (outcome.kind === "intervention_required") {
    return suspendBrowserIntervention(deps, run, row, ctx, outcome);
  }
  throw new StepError(
    `process.browser_${outcome.code}`,
    outcome.message,
    RETRYABLE_BROWSER_REFUSALS.has(outcome.code),
  );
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

  const rawInt = isPlain(row.output?.intervention) ? row.output.intervention : null;
  const interventionId =
    typeof rawInt?.interventionId === "string"
      ? rawInt.interventionId
      : typeof d.payload.interventionId === "string"
        ? d.payload.interventionId
        : null;

  if (interventionId) {
    const readIntervention = async () => {
      const [found] = await db
        .select({ id: browserInterventions.id, status: browserInterventions.status })
        .from(browserInterventions)
        .where(
          and(
            eq(browserInterventions.workspaceId, run.workspaceId),
            eq(browserInterventions.sectorId, run.sectorId),
            eq(browserInterventions.id, interventionId),
          ),
        );
      return found ?? null;
    };
    const biRow = await readIntervention();
    if (biRow) {
      if (biRow.status === "expired") {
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
    }
  }

  const url =
    typeof rawInt?.url === "string" ? rawInt.url : typeof d.payload.url === "string" ? d.payload.url : null;
  const pageFingerprint =
    typeof rawInt?.pageFingerprint === "string"
      ? rawInt.pageFingerprint
      : typeof d.payload.pageFingerprint === "string"
        ? d.payload.pageFingerprint
        : null;
  const output = withServerRisk(
    {
      outcome: "approved",
      resumed: true,
      ...(interventionId ? { interventionId } : {}),
      ...(url ? { url } : {}),
      ...(pageFingerprint ? { pageFingerprint } : {}),
      note: d.resolution?.note ?? null,
    },
    {
      readExternal: true,
      sources: url ? [url] : [`browser_task ${step.id}`],
    },
  );
  await callbacks.succeedWait(deps, run, row, output, true);
  return null;
}
