import type * as T from "@vanr/contract";
import * as C from "../contract-schemas.ts";
import { endpoint as e } from "../endpoint.ts";
import * as s from "../schema.ts";

export interface AiAccountWithGrants {
  account: T.AiExecutionAccount;
  grants: T.AiExecutionGrant[];
}

export interface AiAccountRunnerSummary {
  id: string;
  name: string;
  scope: "personal" | "workspace";
  maxConcurrentHarnesses: number;
  pairedByUserId: string;
  online: boolean;
  paused: boolean;
  revokedAt: string | null;
  executors: T.HarnessExecutor[];
}

export interface ListAiAccountsResponse {
  accounts: AiAccountWithGrants[];
  runners: AiAccountRunnerSummary[];
  policy: { allowPaidFallbackByDefault: boolean };
}

export interface EligibleAiAccount {
  account: T.AiExecutionAccount;
  grant: T.AiExecutionGrant | null;
}

export interface CreateAiAccountBody {
  label: string;
  kind: T.AiAccountKind;
  sharing?: T.AiAccountSharing;
  ownerUserId?: string;
  credentialId?: string | null;
  runnerId?: string | null;
  executor?: T.HarnessExecutor | null;
  model?: string | null;
  maxConcurrency?: number | null;
}

export interface GrantAiAccountBody {
  purposes: T.ExecutionPurpose[];
  sectorId?: string | null;
  maxConcurrency?: number | null;
  maxDailyRuns?: number | null;
  maxMonthlyUsd?: number | null;
}

const AiAccountWithGrantsSchema: s.Schema<AiAccountWithGrants> = s.object({
  account: C.AiExecutionAccount,
  grants: s.array(C.AiExecutionGrant),
});

const AiAccountRunnerSummarySchema: s.Schema<AiAccountRunnerSummary> = s.object({
  id: s.string,
  name: s.string,
  scope: C.AiAccountSharing,
  maxConcurrentHarnesses: s.number,
  pairedByUserId: s.string,
  online: s.boolean,
  paused: s.boolean,
  revokedAt: s.nullable(s.string),
  executors: s.array(C.HarnessExecutor),
});

const ListAiAccountsResponseSchema: s.Schema<ListAiAccountsResponse> = s.object({
  accounts: s.array(AiAccountWithGrantsSchema),
  runners: s.array(AiAccountRunnerSummarySchema),
  policy: s.object({ allowPaidFallbackByDefault: s.boolean }),
});

const EligibleAiAccountSchema: s.Schema<EligibleAiAccount> = s.object({
  account: C.AiExecutionAccount,
  grant: s.nullable(C.AiExecutionGrant),
});

const BASE = "/api/v1/workspaces/:workspaceId/ai-accounts";

export const aiAccounts = {
  listAiAccounts: e("GET", BASE, ListAiAccountsResponseSchema),
  listEligibleAiAccounts: e(
    "GET",
    `${BASE}/eligible`,
    s.field("accounts", s.array(EligibleAiAccountSchema)),
  ).query<{ purpose: T.ExecutionPurpose; sectorId?: string }>(),
  createAiAccount: e("POST", BASE, s.field("account", C.AiExecutionAccount)).body<CreateAiAccountBody>(),
  consentAiAccount: e("POST", `${BASE}/:accountId/consent`, s.field("account", C.AiExecutionAccount)),
  revokeAiAccountConsent: e("DELETE", `${BASE}/:accountId/consent`, s.field("account", C.AiExecutionAccount)),
  grantAiAccount: e(
    "POST",
    `${BASE}/:accountId/grants`,
    s.field("grant", C.AiExecutionGrant),
  ).body<GrantAiAccountBody>(),
  revokeAiAccountGrant: e(
    "DELETE",
    `${BASE}/:accountId/grants/:grantId`,
    s.field("grant", C.AiExecutionGrant),
  ),
};
