import { worstOutcome } from "@vanr/core/business-ci";
import type { RiskTracker } from "@vanr/core/effects";
import type { ProcessSpec, ProcessStep } from "@vanr/core/process-spec";
import { schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromCrossSectorDebate, fromKnowledgeGap } from "../decisions/projectors";
import { officialRev, officialRevisionJoinOn } from "../wiki/wiki";
import { mergeUnresolvedFindings, prepareGatedPreviews } from "./effect-input";
import { effectContextFor, officialPolicyIn, policiesById } from "./motor-policies";
import {
  type CiVerdict,
  type EvidenceLookup,
  type KindResult,
  MAX_EVIDENCE_RETRIES,
  type MotorConfig,
  missing,
  type RunRow,
  type StepContext,
  StepError,
  type StepRow,
  tooLarge,
} from "./motor-ports";
import { suspendStep } from "./motor-read";
import { type CheckRun, checkFindings } from "./runner-port";
import { businessCiVerdict, checkRouted, effectCall, gatedEffects, outcomeOf } from "./simulate";

const { decisionItems, knowledgePages } = schema;
const checkFailed = (step: ProcessStep, outcome: string, what: string) =>
  new StepError(`${what}.${outcome.slice(0, 60)}`, `${step.title}: ${outcome.slice(0, 200)}`);

type CiStep = Extract<ProcessStep, { kind: "business_ci" }>;
type DebateStep = Extract<ProcessStep, { kind: "debate_check" }>;

const isGap = (outcome: string): outcome is "gap_criterion" | "gap_evidence" =>
  outcome === "gap_criterion" || outcome === "gap_evidence";

async function ciVerdict(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: CiStep,
  ctx: StepContext,
  risk: RiskTracker,
  evidence: EvidenceLookup | null,
): Promise<CiVerdict> {
  const gated = gatedEffects(spec, step.id);
  const { inputs, browserCalls, unresolved } = prepareGatedPreviews(spec, gated, ctx);
  const calls = await Promise.all(
    gated.map(async (s) =>
      s.kind === "browser_task"
        ? (browserCalls.get(s.id) as NonNullable<ReturnType<typeof browserCalls.get>>)
        : effectCall(s, await effectContextFor(deps, cfg, run, s, inputs.get(s.id))),
    ),
  );
  const port = cfg.executors.businessCi;
  const verdict = port
    ? await port.evaluate({
        ...ctx,
        action: step.config.action,
        policyPageIds: step.config.policyPageIds,
        calls,
        model: step.model ?? null,
        ...(evidence ? { evidence } : {}),
      })
    : businessCiVerdict(
        step,
        ctx,
        await policiesById(
          deps.db,
          { workspaceId: run.workspaceId, sectorId: run.sectorId },
          step.config.policyPageIds,
          null,
        ),
        risk,
        calls,
      );
  return mergeUnresolvedFindings(verdict, unresolved);
}

async function approvedGap(deps: AppDeps, run: RunRow, row: StepRow): Promise<string[] | null> {
  if (!row.decisionItemId) return null;
  const [d] = await deps.db
    .select({ status: decisionItems.status, resolution: decisionItems.resolution })
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, run.workspaceId), eq(decisionItems.id, row.decisionItemId)));
  if (d?.status !== "resolved" || d.resolution?.choice !== "approve")
    throw new StepError("process.decision_rejected", "A person did not approve going on");
  const written = d.resolution.wikiPageId;
  if (!written) return [];
  const pages = await deps.db
    .select({ id: knowledgePages.id })
    .from(knowledgePages)
    .leftJoin(officialRev, officialRevisionJoinOn())
    .where(and(officialPolicyIn(run), eq(knowledgePages.id, written)));
  return pages.map((p) => p.id);
}

function missingEvidence(findings: readonly unknown[]): string[] {
  const out = findings.flatMap((f) => {
    const x = (typeof f === "object" && f !== null ? f : {}) as Record<string, unknown>;
    return x.outcome === "gap_evidence" && typeof x.ruleId === "string" && typeof x.message === "string"
      ? [x.message]
      : [];
  });
  return [...new Set(out)];
}

function findingText(findings: readonly unknown[], fallback: string): string {
  const lines = findings.flatMap((f) =>
    typeof f === "object" && f !== null && typeof (f as { message?: unknown }).message === "string"
      ? [(f as { message: string }).message]
      : [],
  );
  return ([...new Set(lines)].join("; ") || fallback).slice(0, 2_000);
}

async function runChecks(cfg: MotorConfig, step: CiStep, ctx: StepContext): Promise<CheckRun[]> {
  const port = cfg.executors.runner;
  const runs: CheckRun[] = [];
  for (const check of step.config.checks ?? [])
    runs.push(
      port
        ? await port.check(ctx, check)
        : { name: check.name, outcome: "unavailable", reason: "this server runs no runner checks" },
    );
  return runs;
}

function withChecks(verdict: CiVerdict, runs: readonly CheckRun[]): CiVerdict {
  const findings = checkFindings(runs);
  if (findings.length === 0) return verdict;
  return {
    ...verdict,
    outcome: worstOutcome([verdict.outcome, ...findings.map((f) => f.outcome)]),
    findings: [...verdict.findings, ...findings],
  };
}

export async function businessCiStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: CiStep,
  row: StepRow,
  ctx: StepContext,
  risk: RiskTracker,
): Promise<KindResult> {
  const brought = await approvedGap(deps, run, row);
  const checked: CiStep = brought?.length
    ? {
        ...step,
        config: { ...step.config, policyPageIds: [...new Set([...step.config.policyPageIds, ...brought])] },
      }
    : step;
  const checks = await runChecks(cfg, step, ctx);
  let verdict = withChecks(await ciVerdict(deps, cfg, run, spec, checked, ctx, risk, null), checks);
  let costUsd = verdict.costUsd;
  let lookups = 0;
  while (
    cfg.executors.businessCi &&
    verdict.outcome === "gap_evidence" &&
    lookups < MAX_EVIDENCE_RETRIES &&
    !checkRouted(spec, step, verdict.outcome)
  ) {
    const missing = missingEvidence(verdict.findings);
    if (missing.length === 0) break;
    lookups++;
    verdict = withChecks(
      await ciVerdict(deps, cfg, run, spec, checked, ctx, risk, {
        missing,
        sources: { bases: step.context?.bases ?? [], wikiPages: step.context?.wikiPages ?? [] },
        lookup: lookups,
        maxLookups: MAX_EVIDENCE_RETRIES,
      }),
      checks,
    );
    if (typeof verdict.costUsd === "number") costUsd = (costUsd ?? 0) + verdict.costUsd;
  }
  const output = {
    outcome: verdict.outcome,
    findings: verdict.findings,
    ...(checks.length > 0 ? { checks } : {}),
    ...(lookups > 0 ? { evidenceLookups: lookups } : {}),
  };
  if (checkRouted(spec, step, verdict.outcome))
    return { output, ...(typeof costUsd === "number" ? { costUsd } : {}) };
  if (!isGap(verdict.outcome)) {
    const failed = checkFailed(step, verdict.outcome, "business_ci");
    const said = checkFindings(checks).filter((f) => f.outcome === verdict.outcome);
    if (said.length === 0) throw failed;
    throw new StepError(failed.code, `${failed.message}: ${findingText(said, "")}`.slice(0, 2_000));
  }
  if (brought)
    throw new StepError(
      "business_ci.gap_unresolved",
      `${step.title}: still ${verdict.outcome} after a person approved; write the missing policy or fact as official`,
    );
  tooLarge(output);
  return suspendStep(
    deps,
    run,
    row,
    ctx,
    fromKnowledgeGap({
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      processRunId: run.id,
      processId: run.processId,
      gap: verdict.outcome,
      question: `${step.title}: ${verdict.outcome === "gap_evidence" ? "a fact is missing" : "no policy decides this"}`,
      detail: findingText(verdict.findings, verdict.outcome),
      subjectKind: "process_step",
      subjectId: step.id,
      attempt: row.attempt,
    }),
    output,
  );
}

export async function debateStep(
  deps: AppDeps,
  cfg: MotorConfig,
  run: RunRow,
  spec: ProcessSpec,
  step: DebateStep,
  row: StepRow,
  ctx: StepContext,
): Promise<KindResult> {
  const port = cfg.executors.debate;
  if (!port) throw missing("debate runner");
  const sectorIds = step.config.sectorIds ?? [];
  const res = await port.check({
    ...ctx,
    question: step.config.question,
    sectorIds,
    model: step.model ?? null,
  });
  const outcome = outcomeOf(res.output) ?? "approved";
  const result = { ...res, output: { ...res.output, outcome } };
  if (checkRouted(spec, step, outcome)) return result;
  const spoke = Array.isArray(res.output.positions) && res.output.positions.length > 0;
  if (!isGap(outcome) || !spoke) throw checkFailed(step, outcome, "debate");
  tooLarge(result.output);
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return suspendStep(
    deps,
    run,
    row,
    ctx,
    fromCrossSectorDebate({
      subjectKind: "process_step",
      workspaceId: run.workspaceId,
      sectorId: run.sectorId,
      processRunId: run.id,
      processId: run.processId,
      stepId: step.id,
      attempt: row.attempt,
      question: step.config.question,
      synthesis: text(res.output.synthesis).slice(0, 4_000),
      objection: (text(res.output.strongestObjection) || outcome).slice(0, 2_000),
      sectors: sectorIds.length > 0 ? sectorIds : [run.sectorId],
    }),
    result.output,
  );
}
