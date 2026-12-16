// Models offered to agents and the cost of each call. The prices are in prices.ts.
import type { CredentialProvider } from "@vanr/contract";
import { costUsd } from "../usage";
import { PRICES } from "./prices";
import type { ModelProvider, Usage } from "./types";

export type NativeCredentialProvider = Exclude<CredentialProvider, "custom">;

export interface CatalogModel {
  id: string;
  label: string;
  /** The credential that runs it. */
  provider: NativeCredentialProvider;
  /** Maximum input + output context window in tokens. */
  contextWindow: number;
  recommended?: boolean;
}

/** Safe fallback context window when a model id is not in the static catalog. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

export const MODELS: readonly CatalogModel[] = [
  {
    id: "claude-haiku-5-5",
    label: "Claude Haiku 5.5",
    provider: "anthropic",
    contextWindow: 200_000,
    recommended: true,
  },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", provider: "anthropic", contextWindow: 200_000 },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic", contextWindow: 200_000 },
  { id: "gpt-6-luna", label: "GPT-6 Luna", provider: "openai", contextWindow: 200_000 },
  { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", provider: "openai", contextWindow: 400_000 },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", provider: "openai", contextWindow: 400_000 },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", provider: "google", contextWindow: 1_000_000 },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", provider: "google", contextWindow: 1_000_000 },
  { id: "gemini-4-neon", label: "Gemini 4 Neon", provider: "google", contextWindow: 1_000_000 },
  {
    id: "openai/gpt-6-luna",
    label: "GPT-6 Luna (OpenRouter)",
    provider: "openrouter",
    contextWindow: 200_000,
  },
  {
    id: "openai/gpt-6.1-sol",
    label: "GPT-6.1 Sol (OpenRouter)",
    provider: "openrouter",
    contextWindow: 400_000,
  },
  { id: "x-ai/grok-4.7", label: "Grok 4.7 (OpenRouter)", provider: "openrouter", contextWindow: 256_000 },
  {
    id: "z-ai/glm-5.3-flash",
    label: "GLM 5.3 Flash (OpenRouter)",
    provider: "openrouter",
    contextWindow: 128_000,
  },
  { id: "grok-4.3", label: "Grok 4.3", provider: "xai", contextWindow: 1_000_000 },
  { id: "grok-4.5", label: "Grok 4.5", provider: "xai", contextWindow: 500_000 },
  { id: "grok-4.6", label: "Grok 4.6", provider: "xai", contextWindow: 500_000 },
  { id: "grok-4.7", label: "Grok 4.7", provider: "xai", contextWindow: 500_000 },
  { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", provider: "deepseek", contextWindow: 1_000_000 },
  { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", provider: "deepseek", contextWindow: 1_000_000 },
  { id: "mistral-small-latest", label: "Mistral Small", provider: "mistral", contextWindow: 262_144 },
  { id: "mistral-medium-latest", label: "Mistral Medium", provider: "mistral", contextWindow: 262_144 },
  { id: "mistral-large-4", label: "Mistral Large 4", provider: "mistral", contextWindow: 1_048_576 },
  { id: "codestral-2508", label: "Codestral 25.08", provider: "mistral", contextWindow: 256_000 },
  { id: "ministral-14b-2512", label: "Ministral 3 14B", provider: "mistral", contextWindow: 262_144 },
  { id: "kimi-k2.6", label: "Kimi K2.6", provider: "kimi", contextWindow: 262_144 },
  { id: "kimi-k2.7-code", label: "Kimi K2.7 Code", provider: "kimi", contextWindow: 262_144 },
  { id: "kimi-k3", label: "Kimi K3", provider: "kimi", contextWindow: 1_048_576 },
  { id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", provider: "kimi", contextWindow: 1_048_576 },
  { id: "mercury-2", label: "Mercury 2", provider: "inception", contextWindow: 128_000 },
  { id: "mercury-2.5", label: "Mercury 2.5", provider: "inception", contextWindow: 260_000 },
  { id: "mercury-3", label: "Mercury 3", provider: "inception", contextWindow: 1_000_000 },
  { id: "muse-ember-1.0", label: "Muse Ember", provider: "muse", contextWindow: 1_048_576 },
  { id: "muse-spark-1.2", label: "Muse Spark 1.2", provider: "muse", contextWindow: 1_048_576 },
  { id: "muse-spark-1.3", label: "Muse Spark 1.3", provider: "muse", contextWindow: 1_048_576 },
  { id: "muse-wonder-1.0", label: "Muse Wonder", provider: "muse", contextWindow: 1_048_576 },
];

export const DEFAULT_MODEL = "claude-haiku-5-5";

/** Each other native provider's fast model, for the product's own calls (triage, recap, checks, drafts). */
const UTILITY_MODELS: Readonly<Record<Exclude<NativeCredentialProvider, "anthropic">, string>> = {
  openai: "gpt-6-luna",
  google: "gemini-3.8-flash",
  openrouter: "openai/gpt-6-luna",
  xai: "grok-4.3",
  deepseek: "deepseek-flash",
  mistral: "mistral-small-latest",
  kimi: "kimi-k2.6",
  inception: "mercury-2",
  muse: "muse-ember-1.0",
};

/** The model of a product call written for `claudeModel`, on a native provider that answers the workspace. */
export function utilityModel(kind: Exclude<ModelProvider["kind"], "custom">, claudeModel: string): string {
  return kind === "anthropic" || kind === "fake" ? claudeModel : UTILITY_MODELS[kind];
}

/** The utility model for any resolved provider, deferring to credential-scoped resolvers (custom providers). */
export function utilityModelFor(provider: ModelProvider, claudeModel: string): string {
  if (provider.utilityModel) return provider.utilityModel(claudeModel);
  return provider.kind === "custom" ? claudeModel : utilityModel(provider.kind, claudeModel);
}

/**
 * Advisors each executor accepts. The product picks the pair itself, so it follows the model rule:
 * Haiku executes and Opus advises. Sonnet stays in the catalog for whoever picks it for an agent, but
 * never enters a pair. Opus has no advisor: the only model more capable than it is outside the catalog.
 */
export const ADVISOR_PAIRS: Readonly<Record<string, readonly string[] | undefined>> = Object.assign(
  Object.create(null),
  { "claude-haiku-5-5": ["claude-opus-5-5"] },
);
/** Ceiling of advisor calls in one request. */
export const ADVISOR_MAX_USES = 5;
/** Output of each advisor call (the advice is short: a plan, a change of course). */
export const ADVISOR_MAX_TOKENS = 2048;

export function advisorPairOk(executor: string, advisor: string): boolean {
  return ADVISOR_PAIRS[executor]?.includes(advisor) ?? false;
}

export function findModel(id: string): CatalogModel | null {
  return MODELS.find((m) => m.id === id) ?? null;
}

export function contextWindowOf(id: string): number {
  return findModel(id)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

/** Cost of a call. The long prompt tier applies per call, not to the run's total. Throws on a model with no price. */
export function callCostUsd(modelId: string, usage: Usage): number {
  return costUsd(PRICES, { model: modelId, usage, at: new Date() });
}
