import type { HarnessExecutor } from "./agents.ts";

export type ExecutionMode = "completion" | "harness_managed_loop" | "server_managed_loop";

export const EXECUTION_MODES = [
  "completion",
  "server_managed_loop",
  "harness_managed_loop",
] as const satisfies readonly ExecutionMode[];

export type InferenceFailureClass = "not_started" | "refused" | "unknown";

export const INFERENCE_FAILURE_CLASSES = [
  "not_started",
  "refused",
  "unknown",
] as const satisfies readonly InferenceFailureClass[];

export type ExecutionPurpose = "debate" | "desk" | "principal" | "process" | "sector" | "utility";

export const EXECUTION_PURPOSES = [
  "principal",
  "sector",
  "process",
  "debate",
  "desk",
  "utility",
] as const satisfies readonly ExecutionPurpose[];

export type AiAccountSharing = "personal" | "workspace";

export const AI_ACCOUNT_SHARINGS = ["personal", "workspace"] as const satisfies readonly AiAccountSharing[];

export type AiAccountKind = "api_credential" | "runner_harness";

export type AiAccountStatus = "active" | "paused" | "revoked";

export interface AiExecutionAccount {
  id: string;
  createdAt: string;
  credentialId: string | null;
  executor: HarnessExecutor | null;
  kind: AiAccountKind;
  label: string;
  maxConcurrency: number | null;
  model: string | null;
  ownerConsentAt: string | null;
  ownerRevokedAt: string | null;
  ownerUserId: string;
  runnerId: string | null;
  sharing: AiAccountSharing;
  status: AiAccountStatus;
  updatedAt: string;
}

export interface AiExecutionGrant {
  id: string;
  accountId: string;
  createdAt: string;
  grantedByUserId: string;
  maxConcurrency: number | null;
  maxDailyRuns: number | null;
  maxMonthlyUsd: number | null;
  purposes: ExecutionPurpose[];
  revokedAt: string | null;
  revokedByUserId: string | null;
  sectorId: string | null;
  updatedAt: string;
}

export type AiLaneKind = "api" | "harness";

export interface AiLane {
  accountId?: string | null;
  credentialId?: string | null;
  effort?: "high" | "low" | "medium" | null;
  executor?: HarnessExecutor | null;
  kind: AiLaneKind;
  mode?: ExecutionMode;
  model?: string | null;
  priority: number;
  runnerId?: string | null;
}

export interface AiRoute {
  allowPaidFallback: boolean;
  lanes: AiLane[];
  purpose: ExecutionPurpose;
  sectorId: string | null;
}
