import {
  BindingResolutionError,
  type BindingScope,
  collectBindings,
  resolveInputBindings,
  runnerOfService,
} from "@vanr/core/process-spec";
import type { EffectStep } from "./motor-ports";

export const isStagedWrite = (step: EffectStep) =>
  step.kind === "connector_action" && runnerOfService(step.config.service) !== null;

export function previewInputOf(step: EffectStep, scope: BindingScope): Record<string, unknown> | undefined {
  if (isStagedWrite(step)) return undefined;
  const pending = collectBindings(step.config.input).some(
    ({ binding }) => binding.fromStep !== undefined && !Object.hasOwn(scope.steps, binding.fromStep),
  );
  if (pending) return undefined;
  try {
    return resolveInputBindings(step.config.input, scope);
  } catch (err) {
    if (err instanceof BindingResolutionError) return undefined;
    throw err;
  }
}
