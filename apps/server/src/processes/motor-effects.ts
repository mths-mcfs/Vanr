import { type GateCall, gate, type Preview, payloadHash, type RiskTracker } from "@vanr/core/effects";
import {
  BindingResolutionError,
  type ProcessSpec,
  type ProcessStep,
  resolveInputBindings,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromProcessAsk } from "../decisions/projectors";
import { conflict } from "../http";
import { ProjectLockRetryError } from "../issues";
import { log } from "../logger";
import { recordStepArtifacts } from "./artifacts";
import { effectContextFor, toolPoliciesFor } from "./motor-policies";
import {
  type EffectStep,
  isTerminal,
  type KindResult,
  type MotorConfig,
  missing,
  type RunRow,
  type StepContext,
  StepError,
  type StepResult,
  type StepRow,
  tooLarge,
} from "./motor-ports";
import { decisionOf, suspendStep } from "./motor-read";
import type { Tx } from "./service";
import { type EffectContext, effectCall, isPlain, policyVerdict } from "./simulate";

const { effectKeys, processRuns, processRunSteps } = schema;
export const effectKeyOf = (run: RunRow, step: ProcessStep) => `process:${run.id}:${step.id}`;
export interface StagedGate {
  input: Record<string, unknown>;
  preview: Preview;
  output: Record<string, unknown>;
}

export async function gateEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: EffectStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  staged?: StagedGate,
  preloadedContext?: EffectContext,
): Promise<GateCall | null> {
  const effectiveEc = preloadedContext ?? (await effectContextFor(deps, cfg, run, step));
  if (
    step.kind === "connector_action" &&
    step.config.service.startsWith("plugin:") &&
    (!effectiveEc.pluginManifestHash || !effectiveEc.pluginAccess)
  ) {
    throw new StepError("process.effect_denied", "The sector holds no active authorization for this plugin");
  }
  let call = effectCall(step, effectiveEc);
  if (staged) call = { ...call, input: staged.input, preview: staged.preview, policy: "ask" };
  const policies = await toolPoliciesFor(
    deps.db,
    { workspaceId: run.workspaceId, sectorId: run.sectorId },
    [call.tool],
    null,
  );
  if (policies.length > 0) {
    const verdict = policyVerdict({
      calls: [call],
      ctx,
      policies,
      risk,
    });
    if (verdict.outcome === "blocked")
      throw new StepError(
        "process.policy_blocked",
        `A policy blocks ${call.tool}: ${verdict.findings.map((f) => f.message).join("; ")}`.slice(0, 1_000),
      );
    if (verdict.outcome !== "approved") call = { ...call, policy: "ask" };
  }
  const decision = gate(risk, call);
  if (decision.kind === "deny")
    throw new StepError("process.effect_denied", `The effect gate denies this action: ${decision.reason}`);
  if (row.decisionItemId) {
    const d = await decisionOf(deps.db, run, row.decisionItemId);
    const currentHash = decision.kind === "ask" ? decision.payloadHash : payloadHash(call.tool, call.input);
    if (
      d?.status === "resolved" &&
      d.resolution?.choice === "approve" &&
      d.payload.payloadHash === currentHash
    )
      return call;
    if (d?.status === "pending") return null;
    throw new StepError("process.effect_rejected", "A person did not approve the action");
  }
  if (decision.kind === "allow") return call;
  const destination = call.destination.kind === "external" ? call.destination.target : call.destination.kind;
  await suspendStep(
    deps,
    run,
    row,
    ctx,
    {
      ...fromProcessAsk({
        workspaceId: run.workspaceId,
        sectorId: run.sectorId,
        processRunId: run.id,
        stepId: step.id,
        attempt: row.attempt,
        question: `Approve: ${step.title}`,
        options: ["approve", "reject"],
      }),
      summary: `${call.tool} → ${destination}`,
      effect: decision.effect,
      payload: {
        stepId: step.id,
        attempt: row.attempt,
        options: ["approve", "reject"],
        allowFreeText: false,
        payloadHash: decision.payloadHash,
        reason: decision.reason,
        flags: decision.flags,
        tool: call.tool,
        destination,
        preview: decision.preview,
      },
    },
    staged?.output,
  );
  return null;
}

type KeyOutput = { content: string; isError: boolean };
export const keyOutput = (output: Record<string, unknown>): KeyOutput => ({
  content: JSON.stringify(output),
  isError: false,
});
export const fromKey = (o: KeyOutput | null): Record<string, unknown> => {
  try {
    const v = JSON.parse(o?.content ?? "{}");
    return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

export const effectUnknown = () =>
  new StepError(
    "process.effect_unknown",
    "The action may have gone out: check it before running the process again",
  );

export async function resolveAndPersistStepInput(
  deps: AppDeps,
  spec: Pick<ProcessSpec, "version">,
  step: EffectStep,
  row: StepRow,
  ctx: StepContext,
): Promise<Record<string, unknown>> {
  if (!specUsesBindings(spec)) return step.config.input ?? {};
  return deps.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({ input: processRunSteps.input, status: processRunSteps.status })
      .from(processRunSteps)
      .where(eq(processRunSteps.id, row.id))
      .for("update");
    if (!cur || cur.status !== "running")
      throw new StepError("process.run_ended", "The step is no longer running", false);
    const stored = isPlain(cur.input) ? cur.input : {};
    if (Object.hasOwn(stored, "resolvedInput") && isPlain(stored.resolvedInput)) return stored.resolvedInput;
    let resolvedInput: Record<string, unknown>;
    try {
      resolvedInput = resolveInputBindings(step.config.input, { input: ctx.input, steps: ctx.steps });
    } catch (err) {
      if (err instanceof BindingResolutionError)
        throw new StepError("process.binding_error", err.message, false);
      throw err;
    }
    await tx
      .update(processRunSteps)
      .set({ input: { ...stored, resolvedInput } })
      .where(eq(processRunSteps.id, row.id));
    return resolvedInput;
  });
}

export async function workspaceEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "mutate_workspace" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
): Promise<KindResult> {
  const port = cfg.executors.mutate;
  if (!port) throw missing("workspace writer");
  const resolvedInput = await resolveAndPersistStepInput(deps, spec, step, row, ctx);
  const ec = await effectContextFor(deps, cfg, run, step, resolvedInput);
  if (!(await gateEffect(deps, cfg, run, step, row, ctx, risk, undefined, ec))) return "waiting";
  const key = effectKeyOf(run, step);
  const tool = `workspace.${step.config.target}.${step.config.operation}`;
  if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit");
  const lockProjectIds = new Set<string>();
  let afterCommit: (() => Promise<void>) | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      afterCommit = await deps.db.transaction(async (tx) => {
        const [claimed] = await tx
          .insert(effectKeys)
          .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
          .onConflictDoNothing()
          .returning({ key: effectKeys.key });
        let result: StepResult;
        let commit: (() => Promise<void>) | undefined;
        if (claimed) {
          const applied = await port.apply(tx, {
            ...ctx,
            target: step.config.target,
            operation: step.config.operation,
            input: resolvedInput,
            idempotencyKey: key,
            lockProjectIds: [...lockProjectIds].sort(),
          });
          commit = applied.afterCommit;
          result = {
            output: applied.output,
            ...(applied.costUsd !== undefined ? { costUsd: applied.costUsd } : {}),
          };
          tooLarge(result.output);
          await tx
            .update(effectKeys)
            .set({ status: "done", output: keyOutput(result.output) })
            .where(eq(effectKeys.key, key));
        } else {
          const [prior] = await tx.select().from(effectKeys).where(eq(effectKeys.key, key));
          if (prior?.status !== "done") throw effectUnknown();
          result = { output: fromKey(prior.output) };
        }
        const wrote = await writeSuccess(tx, deps, run, row, result, { effectKey: key });
        if (wrote) {
          await recordStepArtifacts(tx, {
            run,
            step,
            output: result.output,
            untrusted: ctx.untrusted,
            at: deps.now(),
          });
        } else if (claimed) {
          throw new StepError("process.run_ended", "The step is no longer running", false);
        }
        return commit;
      });
      break;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        for (const projectId of err.projectIds) lockProjectIds.add(projectId);
        if (attempt >= 4) throw conflict("version.stale", "This issue changed concurrently; try again");
        continue;
      }
      throw err;
    }
  }
  await afterCommit?.().catch((err) => log.error("process.after_commit_failed", { runId: run.id, err }));
  return "recorded";
}

export async function writeSuccess(
  tx: Tx,
  deps: AppDeps,
  run: RunRow,
  row: StepRow,
  result: StepResult & { agentRunId?: string | null },
  extra?: { effectKey?: string },
): Promise<boolean> {
  const cost = Number.isFinite(result.costUsd) ? Math.max(0, result.costUsd ?? 0) : 0;
  const [cur] = await tx
    .select({ costUsd: processRunSteps.costUsd, status: processRunSteps.status })
    .from(processRunSteps)
    .where(eq(processRunSteps.id, row.id))
    .for("update");
  if (!cur || (cur.status !== "pending" && cur.status !== "running")) return false;
  const [liveRun] = await tx
    .select({ status: processRuns.status })
    .from(processRuns)
    .where(eq(processRuns.id, run.id))
    .for("no key update");
  if (!liveRun || isTerminal(liveRun.status)) return false;
  const prevCost = cur.costUsd;
  const nextCost = Math.max(prevCost, cost);
  const delta = Math.max(0, nextCost - prevCost);
  const [done] = await tx
    .update(processRunSteps)
    .set({
      status: "succeeded",
      output: result.output,
      costUsd: nextCost,
      finishedAt: deps.now(),
      ...(result.agentRunId ? { agentRunId: result.agentRunId } : {}),
      ...(extra?.effectKey !== undefined ? { effectKey: extra.effectKey } : {}),
    })
    .where(and(eq(processRunSteps.id, row.id), inArray(processRunSteps.status, ["pending", "running"])))
    .returning({ id: processRunSteps.id });
  if (!done) return false;
  if (delta > 0)
    await tx
      .update(processRuns)
      .set({ costUsd: sql`${processRuns.costUsd} + ${delta}` })
      .where(eq(processRuns.id, run.id));
  return true;
}
