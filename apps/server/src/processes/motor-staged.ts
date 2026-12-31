import type { RiskTracker } from "@vanr/core/effects";
import type { ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq, ne, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { recordStepArtifacts } from "./artifacts";
import {
  effectKeyOf,
  effectUnknown,
  fromKey,
  gateEffect,
  keyOutput,
  type StagedGate,
  writeSuccess,
} from "./motor-effects";
import {
  type EffectProgress,
  errorText,
  type KindResult,
  type MotorConfig,
  missing,
  type RunRow,
  type StepContext,
  StepError,
  type StepRow,
} from "./motor-ports";
import {
  pinOf,
  type RunnerPort,
  RunnerPortError,
  type StagedChange,
  type StagedWrite,
  type StagingPin,
  samePin,
} from "./runner-port";

const { processRunSteps, effectKeys } = schema;
const stageKeyOf = (run: RunRow, step: ProcessStep, attempt: number) =>
  `process:${run.id}:${step.id}:${attempt}:stage`;

const PREVIEW_DIFF_CHARS = 20_000;

function stagedGate(
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  pin: StagingPin,
  change: StagedChange | null,
): StagedGate {
  const files = pin.manifest.map((f) => `${f.change} ${f.path}`);
  const cut = change ? change.truncated || change.diff.length > PREVIEW_DIFF_CHARS : false;
  return {
    input: {
      runnerId: pin.runnerId,
      folder: pin.folder,
      stagingId: pin.stagingId,
      diffSha256: pin.diffSha256,
      files: pin.manifest,
    },
    preview: {
      title: step.title,
      body: `Tool: ${step.config.service}.${step.config.action}\nFolder: ${pin.folder}\nStaging: ${pin.stagingId}\nFiles:\n${files.join("\n")}`,
      ...(change
        ? {
            diff: `${change.diff.slice(0, PREVIEW_DIFF_CHARS)}${cut ? "\n[… diff cut; the approval pins all of it …]" : ""}`,
          }
        : {}),
    },
    output: { staging: pin },
  };
}

function runnerStepError(err: unknown): unknown {
  if (!(err instanceof RunnerPortError)) return err;
  const retryable = err.code === "runner.offline" || err.code === "runner.timeout";
  return new StepError(err.code, err.message.slice(0, 1_000), retryable);
}

export async function discardStaging(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  rowId: string | null,
  pin: Pick<StagingPin, "runnerId" | "stagingId">,
): Promise<void> {
  const port = cfg.executors.runner;
  if (!port) return;
  try {
    await port.discard({ workspaceId: run.workspaceId, sectorId: run.sectorId }, pin);
    if (rowId)
      await deps.db
        .update(processRunSteps)
        .set({ output: sql`${processRunSteps.output} - 'staging'` })
        .where(and(eq(processRunSteps.id, rowId), ne(processRunSteps.status, "succeeded")));
  } catch (err) {
    log.warn("process.staging_discard_failed", { runId: run.id, stagingId: pin.stagingId, err });
  }
}

const PROMOTE_UNCERTAIN: ReadonlySet<string> = new Set([
  "process.effect_unknown",
  "process.runner_unanswered",
]);

export async function releaseStagings(deps: AppDeps, cfg: MotorConfig, run: RunRow): Promise<void> {
  if (!cfg.executors.runner) return;
  const rows = await deps.db
    .select({ id: processRunSteps.id, output: processRunSteps.output })
    .from(processRunSteps)
    .where(and(eq(processRunSteps.runId, run.id), ne(processRunSteps.status, "succeeded")));
  for (const row of rows) {
    const pin = pinOf(row.output);
    const code = (row.output as { errorCode?: unknown } | null)?.errorCode;
    if (pin && !(typeof code === "string" && PROMOTE_UNCERTAIN.has(code)))
      await discardStaging(deps, cfg, run, row.id, pin);
  }
}

export async function stagedEffect(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
  effect: EffectProgress,
  write: StagedWrite,
): Promise<KindResult> {
  const port = cfg.executors.runner;
  if (!port) throw missing("runner");
  const { db } = deps;
  const key = effectKeyOf(run, step);
  const claimedBefore = async (): Promise<KindResult> => {
    const [prior] = await db.select().from(effectKeys).where(eq(effectKeys.key, key));
    if (prior?.status === "done") {
      const output = fromKey(prior.output);
      await db.transaction(async (tx) => {
        const wrote = await writeSuccess(tx, deps, run, row, { output });
        if (wrote) {
          await recordStepArtifacts(tx, {
            run,
            step,
            output,
            untrusted: ctx.untrusted,
            effect: "K2",
            at: deps.now(),
          });
        }
      });
      return "recorded";
    }
    const pin = prior?.status === "pending" ? pinOf(fromKey(prior.output)) : null;
    if (!pin) throw effectUnknown();
    effect.claimed = true;
    return promoteStaged(deps, cfg, port, run, step, row, ctx, pin, key, true);
  };
  const [prior] = await db.select({ key: effectKeys.key }).from(effectKeys).where(eq(effectKeys.key, key));
  if (prior) return claimedBefore();
  let pin: StagingPin | null = row.decisionItemId ? pinOf(row.output) : null;
  try {
    let change: StagedChange | null = null;
    if (!pin) {
      change = await port.stage(ctx, write, stageKeyOf(run, step, row.attempt));
      pin = change.pin;
    }
    const call = await gateEffect(deps, cfg, run, step, row, ctx, risk, stagedGate(step, pin, change));
    if (!call) return "waiting";
    const now = await port.diff(ctx, pin);
    if (!samePin(now.pin, pin))
      throw new StepError("process.staging_changed", "The staged files are no longer the ones approved");
    if (ctx.signal.aborted) throw new StepError("process.step_timeout", "The step ran past its limit", true);
  } catch (err) {
    if (pin) await discardStaging(deps, cfg, run, row.id, pin);
    throw runnerStepError(err);
  }
  const claimed = await db.transaction(async (tx) => {
    const [mine] = await tx
      .insert(effectKeys)
      .values({
        key,
        workspaceId: run.workspaceId,
        tool: `${step.config.service}.${step.config.action}`,
        runId: run.id,
        status: "pending",
        output: keyOutput({ staging: pin }),
      })
      .onConflictDoNothing()
      .returning({ key: effectKeys.key });
    if (mine) await tx.update(processRunSteps).set({ effectKey: key }).where(eq(processRunSteps.id, row.id));
    return !!mine;
  });
  if (!claimed) return claimedBefore();
  effect.claimed = true;
  return promoteStaged(deps, cfg, port, run, step, row, ctx, pin, key, false);
}

async function promoteStaged(
  deps: AppDeps,
  cfg: MotorConfig,
  port: RunnerPort,
  run: RunRow,
  step: Extract<ProcessStep, { kind: "connector_action" }>,
  row: StepRow,
  ctx: StepContext,
  pin: StagingPin,
  key: string,
  replaying: boolean,
): Promise<KindResult> {
  const { db } = deps;
  let result: Awaited<ReturnType<RunnerPort["promote"]>>;
  try {
    result = await port.promote(ctx, pin, key);
  } catch (err) {
    if (err instanceof RunnerPortError && !err.reached && !replaying) {
      await db.delete(effectKeys).where(and(eq(effectKeys.key, key), eq(effectKeys.status, "pending")));
      await discardStaging(deps, cfg, run, row.id, pin);
      throw new StepError(err.code, `The staged files were not written: ${err.message}`.slice(0, 1_000));
    }
    if (
      err instanceof RunnerPortError &&
      !err.reached &&
      err.code !== "runner.offline" &&
      err.code !== "runner.timeout"
    )
      throw new StepError(
        "process.effect_unknown",
        `The runner could not be asked again whether the staged files were written: ${err.message}`.slice(
          0,
          1_000,
        ),
      );
    throw new StepError(
      "process.runner_unanswered",
      `The runner did not confirm the write: ${errorText(err)}`.slice(0, 1_000),
      true,
    );
  }
  if (result.status !== "promoted") {
    const partial = result.status === "rolled_back_partial";
    await db
      .update(effectKeys)
      .set({
        status: "failed",
        output: { content: JSON.stringify({ staging: pin, promote: result }), isError: true },
      })
      .where(eq(effectKeys.key, key));
    if (!partial) await discardStaging(deps, cfg, run, row.id, pin);
    const why = result.conflicts.map((c) => `${c.path}: ${c.message}`).join("; ");
    throw new StepError(
      partial ? "process.effect_unknown" : "process.staging_conflicted",
      `The staged files were ${partial ? "only partly put back" : "not written"} (${result.status}): ${why}`.slice(
        0,
        2_000,
      ),
    );
  }
  const output = { staging: pin, promoted: result.promoted };
  await db.transaction(async (tx) => {
    await tx
      .update(effectKeys)
      .set({ status: "done", output: keyOutput(output) })
      .where(eq(effectKeys.key, key));
    const wrote = await writeSuccess(tx, deps, run, row, { output });
    if (wrote) {
      await recordStepArtifacts(tx, {
        run,
        step,
        output,
        untrusted: ctx.untrusted,
        effect: "K2",
        at: deps.now(),
      });
    }
  });
  await discardStaging(deps, cfg, run, null, pin);
  return "recorded";
}
