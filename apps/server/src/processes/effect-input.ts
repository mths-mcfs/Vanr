import { type BusinessCIOutcome, worstOutcome } from "@vanr/core/business-ci";
import {
  BindingResolutionError,
  type BindingScope,
  collectBindings,
  type ProcessSpec,
  resolveInputBindings,
  runnerOfService,
  specUsesBindings,
} from "@vanr/core/process-spec";
import type { EffectStep } from "./motor-ports";

export interface UnresolvedBindingFinding {
  outcome: "gap_evidence";
  message: string;
  policyId: null;
  ruleId: null;
}

export type EffectPreview =
  | { kind: "static" }
  | { kind: "resolved"; input: Record<string, unknown> }
  | { kind: "unresolved"; finding: UnresolvedBindingFinding };

export const isStagedWrite = (step: EffectStep) =>
  step.kind === "connector_action" && runnerOfService(step.config.service) !== null;

export function resolveEffectInput(
  spec: Pick<ProcessSpec, "version">,
  step: EffectStep,
  scope: BindingScope,
): Record<string, unknown> {
  return !specUsesBindings(spec) || isStagedWrite(step)
    ? (step.config.input ?? {})
    : resolveInputBindings(step.config.input, scope);
}

export const withPreviewInput = <T extends object>(
  ec: T,
  resolvedInput: Record<string, unknown> | undefined,
) => (resolvedInput === undefined ? ec : { ...ec, resolvedInput });

export function buildGatedCalls<T>(
  spec: Pick<ProcessSpec, "version">,
  steps: readonly EffectStep[],
  scope: BindingScope,
  build: (step: EffectStep, resolvedInput: Record<string, unknown> | undefined) => T,
): { calls: T[]; unresolved: UnresolvedBindingFinding[] } {
  const { inputs, unresolved } = prepareGatedPreviews(spec, steps, scope);
  return { calls: steps.map((s) => build(s, inputs.get(s.id))), unresolved };
}

export function previewInputOf(
  spec: Pick<ProcessSpec, "version">,
  step: EffectStep,
  scope: BindingScope,
): EffectPreview {
  if (!specUsesBindings(spec) || isStagedWrite(step)) return { kind: "static" };
  const bindings = collectBindings(step.config.input);
  if (bindings.length === 0) return { kind: "static" };
  const pending = bindings.find(
    ({ binding }) => binding.fromStep !== undefined && !Object.hasOwn(scope.steps, binding.fromStep),
  );
  if (pending) {
    return {
      kind: "unresolved",
      finding: {
        outcome: "gap_evidence",
        message: `Step "${step.id}" binds to "${pending.binding.fromStep}", which has not run yet`,
        policyId: null,
        ruleId: null,
      },
    };
  }
  try {
    return { kind: "resolved", input: resolveInputBindings(step.config.input, scope) };
  } catch (err) {
    if (err instanceof BindingResolutionError) {
      return {
        kind: "unresolved",
        finding: {
          outcome: "gap_evidence",
          message: `Step "${step.id}" binding could not be resolved: ${err.message}`,
          policyId: null,
          ruleId: null,
        },
      };
    }
    throw err;
  }
}

export function prepareGatedPreviews(
  spec: Pick<ProcessSpec, "version">,
  steps: readonly EffectStep[],
  scope: BindingScope,
): {
  inputs: Map<string, Record<string, unknown> | undefined>;
  unresolved: UnresolvedBindingFinding[];
} {
  const inputs = new Map<string, Record<string, unknown> | undefined>();
  const unresolved: UnresolvedBindingFinding[] = [];
  for (const step of steps) {
    const preview = previewInputOf(spec, step, scope);
    if (preview.kind === "resolved") inputs.set(step.id, preview.input);
    else if (preview.kind === "unresolved") {
      inputs.set(step.id, {});
      unresolved.push(preview.finding);
    }
  }
  return { inputs, unresolved };
}

export function mergeUnresolvedFindings<T extends { outcome: BusinessCIOutcome; findings: unknown[] }>(
  verdict: T,
  findings: readonly UnresolvedBindingFinding[],
): T {
  if (findings.length === 0) return verdict;
  return {
    ...verdict,
    outcome: worstOutcome([verdict.outcome, ...findings.map((f) => f.outcome)]),
    findings: [...verdict.findings, ...findings],
  };
}
