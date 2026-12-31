import type { RiskTracker } from "@vanr/core/effects";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { recordStepArtifacts } from "./artifacts";
import {
  effectKeyOf,
  effectUnknown,
  fromKey,
  gateEffect,
  keyOutput,
  resolveAndPersistStepInput,
  writeSuccess,
} from "./motor-effects";
import { effectContextFor } from "./motor-policies";
import {
  type EffectProgress,
  errorText,
  isApprovedPluginStep,
  isRetryableNotSent,
  type KindResult,
  type MotorConfig,
  missing,
  notSent,
  type RunRow,
  readStepRisk,
  type StepContext,
  StepError,
  type StepResult,
  type StepRow,
  tooLarge,
  withServerRisk,
} from "./motor-ports";
import { stagedEffect } from "./motor-staged";
import { stagedWriteOf } from "./runner-port";
import { outputTooLarge } from "./simulate";

const { effectKeys, processRunSteps } = schema;
export async function connectorEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
): Promise<KindResult> {
  const staged = stagedWriteOf(step);
  if (staged && !staged.ok) throw new StepError("process.runner_input_invalid", staged.error);
  if (staged) return stagedEffect(deps, cfg, run, step, row, ctx, risk, effect, staged.write);
  const port = cfg.executors.connector;
  if (!port) throw missing("connector runner");
  const resolvedInput = await resolveAndPersistStepInput(deps, spec, step, row, ctx);
  const ec = await effectContextFor(deps, cfg, run, step, resolvedInput);
  const call = await gateEffect(deps, cfg, run, step, row, ctx, risk, undefined, ec);
  if (!call) return "waiting";
  const { db } = deps;
  const key = effectKeyOf(run, step);
  const tool = `${step.config.service}.${step.config.action}`;
  if (ctx.signal.aborted)
    throw new StepError(
      "process.step_timeout",
      "The step ran past its limit",
      !isApprovedPluginStep(step, row),
    );
  const readSources = (call.raises ?? []).filter((r) => r.flag === "A").map((r) => r.source);
  const isReadConnector =
    ec.pluginAccess === "read" ||
    ec.serverEffect === "K0" ||
    (ec.serverEffect == null && (call.effect === "K0" || step.config.effect === "K0"));
  const externalReadSources =
    readSources.length > 0
      ? readSources
      : isReadConnector
        ? [`${step.config.service}.${step.config.action}`]
        : [];
  const artifactEffect = isReadConnector ? "K0" : call.effect;
  const claimed = await db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({ key, workspaceId: run.workspaceId, tool, runId: run.id, status: "pending" })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
    return !!mine;
  });
  if (!claimed) {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") {
      const output = fromKey(prior.output);
      const cachedRisk = readStepRisk(output);
      const replayRisk =
        cachedRisk || externalReadSources.length > 0
          ? {
              ...cachedRisk,
              ...(cachedRisk?.readExternal || externalReadSources.length > 0 ? { readExternal: true } : {}),
              sources: [...(cachedRisk?.sources ?? []), ...externalReadSources],
            }
          : undefined;
      const finalOutput = withServerRisk(output, replayRisk);
      const stepUntrusted =
        ctx.untrusted || externalReadSources.length > 0 || readStepRisk(finalOutput)?.readExternal === true;
      tooLarge(finalOutput);
      await db.transaction(async (tx) => {
        const wrote = await writeSuccess(tx, deps, run, row, { output: finalOutput });
        if (wrote) {
          await recordStepArtifacts(tx, {
            run,
            step,
            output: finalOutput,
            untrusted: stepUntrusted,
            effect: artifactEffect,
            at: deps.now(),
          });
        }
      });
      return "recorded";
    }
    throw effectUnknown();
  }
  effect.claimed = true;
  let result: StepResult;
  try {
    result = await port.execute({
      ...ctx,
      service: step.config.service,
      action: step.config.action,
      effect: call.effect,
      input: resolvedInput,
      idempotencyKey: key,
      ...(ec.pluginManifestHash ? { expectedManifestHash: ec.pluginManifestHash } : {}),
      ...(ec.pluginAccess ? { expectedAccess: ec.pluginAccess } : {}),
    });
  } catch (err) {
    if (notSent(err)) {
      await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      const retryable = isRetryableNotSent(err) && !isApprovedPluginStep(step, row);
      throw new StepError("process.effect_failed", errorText(err), retryable);
    }
    await db
      .update(effectKeys)
      .set({ status: "failed", output: { content: errorText(err), isError: true } })
      .where(eq(effectKeys.key, key));
    throw new StepError(
      "process.effect_unknown",
      `The action failed after it may have gone out: ${errorText(err)}`.slice(0, 2_000),
    );
  }
  const effectiveRisk =
    result.risk || externalReadSources.length > 0
      ? {
          ...result.risk,
          ...(result.risk?.readExternal || externalReadSources.length > 0 ? { readExternal: true } : {}),
          sources: [...(result.risk?.sources ?? []), ...externalReadSources],
        }
      : undefined;
  const persistedOutput = withServerRisk(result.output, effectiveRisk);
  const persistedResult: StepResult = { ...result, output: persistedOutput };
  const stepUntrusted =
    ctx.untrusted ||
    externalReadSources.length > 0 ||
    effectiveRisk?.readExternal === true ||
    readStepRisk(persistedOutput)?.readExternal === true;
  const big = outputTooLarge(persistedOutput);
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(big ? { truncated: true } : persistedOutput) })
      .where(eq(effectKeys.key, key));
    if (!big) {
      const wrote = await writeSuccess(tx, deps, run, row, persistedResult);
      if (wrote) {
        await recordStepArtifacts(tx, {
          run,
          step,
          output: persistedOutput,
          untrusted: stepUntrusted,
          effect: artifactEffect,
          at: deps.now(),
        });
      }
    }
  });
  if (big) tooLarge(persistedOutput);
  return "recorded";
}
