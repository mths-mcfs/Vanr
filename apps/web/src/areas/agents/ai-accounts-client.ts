import type { CallOptions, VanrClient, Verb } from "@vanr/client";
import {
  AI_ACCOUNT_SHARINGS,
  type AiAccountKind,
  type AiAccountSharing,
  type AiExecutionAccount,
  type AiExecutionGrant,
  EXECUTION_PURPOSES,
  type ExecutionPurpose,
  HARNESS_EXECUTORS,
  type HarnessExecutor,
} from "@vanr/contract";
import { z } from "zod";

export interface AiAccountWithGrants {
  account: AiExecutionAccount;
  grants: AiExecutionGrant[];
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
  executors: HarnessExecutor[];
}

export interface ListAiAccountsResponse {
  accounts: AiAccountWithGrants[];
  runners: AiAccountRunnerSummary[];
  policy: { allowPaidFallbackByDefault: boolean };
}

export interface CreateAiAccountBody {
  label: string;
  kind: AiAccountKind;
  sharing?: AiAccountSharing;
  credentialId?: string | null;
  runnerId?: string | null;
  executor?: HarnessExecutor | null;
  model?: string | null;
  maxConcurrency?: number | null;
}

export interface GrantAiAccountBody {
  purposes: ExecutionPurpose[];
  sectorId?: string | null;
  maxConcurrency?: number | null;
  maxDailyRuns?: number | null;
  maxMonthlyUsd?: number | null;
}

const accountSchema: z.ZodType<AiExecutionAccount> = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["api_credential", "runner_harness"]),
  sharing: z.enum(AI_ACCOUNT_SHARINGS),
  status: z.enum(["active", "paused", "revoked"]),
  ownerUserId: z.string(),
  runnerId: z.string().nullable(),
  credentialId: z.string().nullable(),
  executor: z.enum(HARNESS_EXECUTORS).nullable(),
  model: z.string().nullable(),
  maxConcurrency: z.number().nullable(),
  ownerConsentAt: z.string().nullable(),
  ownerRevokedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const grantSchema: z.ZodType<AiExecutionGrant> = z.object({
  id: z.string(),
  accountId: z.string(),
  sectorId: z.string().nullable(),
  purposes: z.array(z.enum(EXECUTION_PURPOSES)),
  maxConcurrency: z.number().nullable(),
  maxDailyRuns: z.number().nullable(),
  maxMonthlyUsd: z.number().nullable(),
  grantedByUserId: z.string(),
  revokedAt: z.string().nullable(),
  revokedByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const listResponseSchema: z.ZodType<ListAiAccountsResponse> = z.object({
  accounts: z.array(z.object({ account: accountSchema, grants: z.array(grantSchema) })),
  runners: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      scope: z.enum(["personal", "workspace"]),
      maxConcurrentHarnesses: z.number(),
      pairedByUserId: z.string(),
      online: z.boolean(),
      paused: z.boolean(),
      revokedAt: z.string().nullable(),
      executors: z.array(z.enum(HARNESS_EXECUTORS)),
    }),
  ),
  policy: z.object({ allowPaidFallbackByDefault: z.boolean() }),
});

const accountEnvelope = z.object({ account: accountSchema });
const grantEnvelope = z.object({ grant: grantSchema });

type TransportClient = Pick<VanrClient, "transport">;

function callJson<T>(
  client: TransportClient,
  verb: Verb,
  path: string,
  schema: z.ZodType<T>,
  args: Record<string, unknown>,
  options?: CallOptions,
): Promise<T> {
  return client.transport.call(
    {
      verb,
      path,
      send: "body" in args ? "json" : "none",
      reply: {
        kind: "json",
        schema: {
          expected: "json",
          check: (value: unknown, jsonPath: string) => {
            const parsed = schema.safeParse(value);
            return parsed.success
              ? { ok: true as const, value: parsed.data }
              : { ok: false as const, issue: { path: jsonPath, expected: "valid ai-accounts payload" } };
          },
        },
      },
      nullOn: [],
    },
    args,
    options,
  ) as Promise<T>;
}

const BASE = "/api/v1/workspaces/:workspaceId/ai-accounts";

export const aiAccountsQueryKey = (workspaceId: string) => ["aiAccounts", workspaceId] as const;

export const listAiAccounts = (client: TransportClient, workspaceId: string, options?: CallOptions) =>
  callJson(client, "GET", BASE, listResponseSchema, { workspaceId }, options);

export const createAiAccount = async (
  client: TransportClient,
  workspaceId: string,
  body: CreateAiAccountBody,
) => (await callJson(client, "POST", BASE, accountEnvelope, { workspaceId, body })).account;

export const consentAiAccount = async (client: TransportClient, workspaceId: string, accountId: string) =>
  (
    await callJson(client, "POST", `${BASE}/:accountId/consent`, accountEnvelope, {
      workspaceId,
      accountId,
      body: {},
    })
  ).account;

export const revokeAiAccountConsent = async (
  client: TransportClient,
  workspaceId: string,
  accountId: string,
) =>
  (
    await callJson(client, "DELETE", `${BASE}/:accountId/consent`, accountEnvelope, {
      workspaceId,
      accountId,
    })
  ).account;

export const grantAiAccount = async (
  client: TransportClient,
  workspaceId: string,
  accountId: string,
  body: GrantAiAccountBody,
) =>
  (
    await callJson(client, "POST", `${BASE}/:accountId/grants`, grantEnvelope, {
      workspaceId,
      accountId,
      body,
    })
  ).grant;

export const revokeAiAccountGrant = async (
  client: TransportClient,
  workspaceId: string,
  accountId: string,
  grantId: string,
) =>
  (
    await callJson(client, "DELETE", `${BASE}/:accountId/grants/:grantId`, grantEnvelope, {
      workspaceId,
      accountId,
      grantId,
    })
  ).grant;
