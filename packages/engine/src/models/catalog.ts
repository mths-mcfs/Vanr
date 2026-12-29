import {
  ADVISOR_MAX_TOKENS,
  ADVISOR_MAX_USES,
  ADVISOR_PAIRS,
  advisorPairOk,
  type CatalogModel,
  contextWindowOf,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MODEL,
  findModel,
  MODELS,
  type NativeCredentialProvider,
  utilityModel,
} from "@vanr/core/model-catalog";
import { costUsd } from "@vanr/core/usage";
import { PRICES } from "./prices";
import type { ModelProvider, Usage } from "./types";

export {
  ADVISOR_MAX_TOKENS,
  ADVISOR_MAX_USES,
  ADVISOR_PAIRS,
  advisorPairOk,
  type CatalogModel,
  contextWindowOf,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MODEL,
  findModel,
  MODELS,
  type NativeCredentialProvider,
  utilityModel,
};

export function utilityModelFor(provider: ModelProvider, claudeModel: string): string {
  if (provider.utilityModel) return provider.utilityModel(claudeModel);
  return provider.kind === "custom" ? claudeModel : utilityModel(provider.kind, claudeModel);
}

export function callCostUsd(modelId: string, usage: Usage): number {
  return costUsd(PRICES, { model: modelId, usage, at: new Date() });
}
