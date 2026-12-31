import { type BusinessCIOutcome, worstOutcome } from "@vanr/core/business-ci";
import type { GateCall } from "@vanr/core/effects";
import {
  BindingResolutionError,
  type BindingScope,
  collectBindings,
  isBindingCandidate,
  MAX_PAYLOAD_JSON_CHARS,
  type ProcessSpec,
  type ProcessStep,
  plainPayload,
  resolveBrowserTaskConfig,
  resolveInputBindings,
  runnerOfService,
  specUsesBindings,
} from "@vanr/core/process-spec";
import { buildBrowserGateCall, parseHttpUrl } from "./browser-simulate";
import { classifyBrowserTaskEffect } from "./browser-step";
import type { EffectStep, GatedStep } from "./motor-ports";

export interface UnresolvedBindingFinding {
  outcome: "gap_evidence";
  message: string;
  policyId: null;
  ruleId: null;
}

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

const gapFinding = (message: string): UnresolvedBindingFinding => ({
  outcome: "gap_evidence",
  message,
  policyId: null,
  ruleId: null,
});

const setField = (target: Record<string, unknown>, key: string, value: unknown) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

function pendingStepOf(value: unknown, scope: BindingScope): string | undefined {
  return collectBindings(value).find(
    ({ binding }) => binding.fromStep !== undefined && !Object.hasOwn(scope.steps, binding.fromStep),
  )?.binding.fromStep;
}

function resolvePreviewForStep(
  spec: Pick<ProcessSpec, "version">,
  step: EffectStep,
  scope: BindingScope,
): { input: Record<string, unknown> | undefined; findings: UnresolvedBindingFinding[] } {
  if (!specUsesBindings(spec) || isStagedWrite(step)) return { input: undefined, findings: [] };
  const raw = step.config.input;
  if (!raw) return { input: undefined, findings: [] };
  if (collectBindings(raw).length === 0) return { input: undefined, findings: [] };
  if (isBindingCandidate(raw)) {
    const pending = pendingStepOf(raw, scope);
    if (pending !== undefined) {
      return {
        input: {},
        findings: [gapFinding(`Step "${step.id}" binds to "${pending}", which has not run yet`)],
      };
    }
    try {
      return { input: resolveInputBindings(raw, scope), findings: [] };
    } catch (err) {
      if (err instanceof BindingResolutionError) {
        return {
          input: {},
          findings: [gapFinding(`Step "${step.id}" binding could not be resolved: ${err.message}`)],
        };
      }
      throw err;
    }
  }
  const partial: Record<string, unknown> = {};
  const findings: UnresolvedBindingFinding[] = [];
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (collectBindings(value).length === 0) {
      setField(partial, key, value);
      continue;
    }
    const pending = pendingStepOf(value, scope);
    if (pending !== undefined) {
      setField(partial, key, null);
      findings.push(gapFinding(`Step "${step.id}" binds to "${pending}", which has not run yet`));
      continue;
    }
    try {
      const entry: Record<string, unknown> = {};
      setField(entry, key, value);
      const resolved = resolveInputBindings(entry, scope);
      setField(partial, key, resolved[key]);
    } catch (err) {
      if (err instanceof BindingResolutionError) {
        setField(partial, key, null);
        findings.push(gapFinding(`Step "${step.id}" binding could not be resolved: ${err.message}`));
        continue;
      }
      throw err;
    }
  }
  if (!plainPayload.safeParse(partial).success) {
    findings.push(
      gapFinding(
        `Step "${step.id}" binding could not be resolved: Payload exceeds ${MAX_PAYLOAD_JSON_CHARS} serialized bytes`,
      ),
    );
  }
  return { input: partial, findings };
}

export function previewBrowserStepCall(
  spec: Pick<ProcessSpec, "version">,
  step: Extract<ProcessStep, { kind: "browser_task" }>,
  scope: BindingScope,
): { call: GateCall; findings: UnresolvedBindingFinding[] } {
  const fallbackCall = (): GateCall => ({
    tool: `browser.${step.config.action}`,
    effect: classifyBrowserTaskEffect({
      action: step.config.action,
      url: typeof step.config.url === "string" ? step.config.url : "https://placeholder.invalid",
      submits: step.config.submits,
      irreversible: step.config.irreversible,
    }),
    destination: { kind: "external", allowed: true, target: step.config.profileId },
    input: { profileId: step.config.profileId, action: step.config.action },
    preview: { title: step.title },
  });
  if (specUsesBindings(spec)) {
    const pending = pendingStepOf(step.config, scope);
    if (pending !== undefined) {
      return {
        call: fallbackCall(),
        findings: [gapFinding(`Step "${step.id}" binds to "${pending}", which has not run yet`)],
      };
    }
  }
  try {
    const resolved = resolveBrowserTaskConfig(step.config, scope, specUsesBindings(spec));
    const parsed = parseHttpUrl(resolved.url);
    return { call: buildBrowserGateCall(step.title, resolved, parsed.toString()), findings: [] };
  } catch (err) {
    if (err instanceof BindingResolutionError) {
      return {
        call: fallbackCall(),
        findings: [gapFinding(`Step "${step.id}" binding could not be resolved: ${err.message}`)],
      };
    }
    throw err;
  }
}

export function prepareGatedPreviews(
  spec: Pick<ProcessSpec, "version">,
  steps: readonly GatedStep[],
  scope: BindingScope,
): {
  inputs: Map<string, Record<string, unknown> | undefined>;
  browserCalls: Map<string, GateCall>;
  unresolved: UnresolvedBindingFinding[];
} {
  const inputs = new Map<string, Record<string, unknown> | undefined>();
  const browserCalls = new Map<string, GateCall>();
  const unresolved: UnresolvedBindingFinding[] = [];
  for (const step of steps) {
    if (step.kind === "browser_task") {
      const preview = previewBrowserStepCall(spec, step, scope);
      browserCalls.set(step.id, preview.call);
      unresolved.push(...preview.findings);
      continue;
    }
    const preview = resolvePreviewForStep(spec, step, scope);
    if (preview.input !== undefined) inputs.set(step.id, preview.input);
    unresolved.push(...preview.findings);
  }
  return { inputs, browserCalls, unresolved };
}

export function buildGatedCalls(
  spec: Pick<ProcessSpec, "version">,
  steps: readonly GatedStep[],
  scope: BindingScope,
  build: (step: EffectStep, resolvedInput: Record<string, unknown> | undefined) => GateCall,
): { calls: GateCall[]; unresolved: UnresolvedBindingFinding[] } {
  const { inputs, browserCalls, unresolved } = prepareGatedPreviews(spec, steps, scope);
  return {
    calls: steps.map((s) =>
      s.kind === "browser_task" ? (browserCalls.get(s.id) as GateCall) : build(s, inputs.get(s.id)),
    ),
    unresolved,
  };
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
