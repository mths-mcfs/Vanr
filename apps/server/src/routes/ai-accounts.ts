import {
  AI_ACCOUNT_SHARINGS,
  type AiAccountKind,
  type AiExecutionAccount,
  type AiExecutionGrant,
  can,
  EXECUTION_PURPOSES,
  HARNESS_EXECUTORS,
  type HarnessExecutor,
} from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import {
  badRequest,
  conflict,
  forbidden,
  type HttpError,
  notFound,
  param,
  readJson,
  readQuery,
} from "../http";
import {
  type AiAccountAccessRefusal,
  createAiExecutionAccount,
  type EligibleAiAccount,
  grantAiExecutionAccount,
  listEligibleAccountsForPurpose,
  revokeAiExecutionGrant,
  revokeOwnerConsent,
  setOwnerWorkspaceConsent,
} from "../runners/ai-accounts";
import { EXECUTOR_SPECS } from "../runners/plans";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

const { aiExecutionAccounts: accounts, aiExecutionGrants: grants, runners } = schema;
const ACCOUNT_KINDS = ["api_credential", "runner_harness"] as const satisfies readonly AiAccountKind[];
const PG_INT_MAX = 2_147_483_647;

const id = z.string().trim().min(1).max(64);
const optionalId = id.nullable().optional();
const optionalPositiveInt = z.number().int().min(1).max(PG_INT_MAX).nullable().optional();

const createAccountBody = z
  .object({
    label: z.string().trim().min(1).max(120),
    kind: z.enum(ACCOUNT_KINDS),
    sharing: z.enum(AI_ACCOUNT_SHARINGS).optional(),
    ownerUserId: id.optional(),
    credentialId: optionalId,
    runnerId: optionalId,
    executor: z.enum(HARNESS_EXECUTORS).nullable().optional(),
    model: z.string().trim().min(1).max(160).nullable().optional(),
    maxConcurrency: optionalPositiveInt,
  })
  .strict();

const emptyBody = z.object({}).strict();

const grantAccountBody = z
  .object({
    purposes: z.array(z.enum(EXECUTION_PURPOSES)).min(1),
    sectorId: optionalId,
    maxConcurrency: optionalPositiveInt,
    maxDailyRuns: optionalPositiveInt,
    maxMonthlyUsd: z.number().finite().positive().nullable().optional(),
  })
  .strict();

const eligibleQuery = z
  .object({
    purpose: z.enum(EXECUTION_PURPOSES),
    sectorId: id.optional(),
  })
  .strict();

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
  policy: { allowPaidFallbackByDefault: false };
}

const REFUSAL_HTTP_MAP: Record<AiAccountAccessRefusal, () => HttpError> = {
  invalid_input: () => badRequest("Invalid AI account request"),
  not_found: () => notFound("AI execution account not found"),
  sector_unavailable: () => notFound("Sector not found"),
  actor_not_member: () => forbidden("Actor must be a workspace member"),
  personal_sector_forbidden: () => forbidden("Personal accounts cannot be used for sector workloads"),
  personal_purpose_forbidden: () => forbidden("Personal accounts cannot be used for shared purposes"),
  personal_owner_mismatch: () => forbidden("Only the account owner can use a personal account"),
  account_inactive: () => conflict("ai_account.inactive", "AI execution account is inactive"),
  backing_resource_unavailable: () =>
    conflict("ai_account.backing_resource_unavailable", "Backing credential or runner is unavailable"),
  owner_consent_missing: () =>
    conflict("ai_account.owner_consent_required", "Account owner consent is required"),
  owner_consent_revoked: () =>
    conflict("ai_account.owner_consent_revoked", "Account owner consent has been revoked"),
  no_active_grant: () => conflict("ai_account.no_active_grant", "No active grant allows this usage"),
};

export function mapAiAccountRefusal(reason: AiAccountAccessRefusal): HttpError {
  return REFUSAL_HTTP_MAP[reason]();
}

function toAccountDto(row: typeof accounts.$inferSelect): AiExecutionAccount {
  const { workspaceId: _, ownerConsentAt, ownerRevokedAt, createdAt, updatedAt, ...rest } = row;
  return {
    ...rest,
    ownerConsentAt: ownerConsentAt?.toISOString() ?? null,
    ownerRevokedAt: ownerRevokedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function toGrantDto(row: typeof grants.$inferSelect): AiExecutionGrant {
  const { workspaceId: _, purposes, revokedAt, createdAt, updatedAt, ...rest } = row;
  return {
    ...rest,
    purposes: [...purposes],
    revokedAt: revokedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function executorsOfRunner(row: typeof runners.$inferSelect): HarnessExecutor[] {
  return row.executors.filter((executor) => {
    const spec = EXECUTOR_SPECS[executor];
    return spec ? Boolean(row.access.tools[spec.tool]) : false;
  });
}

export function registerAiAccounts(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/ai-accounts`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const isAdmin = can(me.role, "manage_credentials");
    const data = await deps.db.transaction(
      async (tx) => {
        const visibility = isAdmin
          ? or(eq(accounts.sharing, "workspace"), eq(accounts.ownerUserId, me.userId))
          : eq(accounts.ownerUserId, me.userId);
        const accountRows = await tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.workspaceId, me.workspaceId), visibility))
          .orderBy(asc(accounts.createdAt), asc(accounts.id));
        const accountIds = accountRows.map((row) => row.id);
        const grantRows = accountIds.length
          ? await tx
              .select()
              .from(grants)
              .where(and(eq(grants.workspaceId, me.workspaceId), inArray(grants.accountId, accountIds)))
              .orderBy(asc(grants.createdAt), asc(grants.id))
          : [];
        const runnerRows = await tx
          .select()
          .from(runners)
          .where(and(eq(runners.workspaceId, me.workspaceId), isNull(runners.removedAt)))
          .orderBy(asc(runners.createdAt), asc(runners.id));
        const grantsByAccount = new Map<string, AiExecutionGrant[]>();
        for (const row of grantRows) {
          const list = grantsByAccount.get(row.accountId) ?? [];
          list.push(toGrantDto(row));
          grantsByAccount.set(row.accountId, list);
        }
        const workspaceOwnersByRunner = new Map<string, Set<string>>();
        for (const row of accountRows) {
          if (row.sharing !== "workspace" || row.runnerId === null) continue;
          const owners = workspaceOwnersByRunner.get(row.runnerId) ?? new Set<string>();
          owners.add(row.ownerUserId);
          workspaceOwnersByRunner.set(row.runnerId, owners);
        }
        return {
          accounts: accountRows.map((row) => ({
            account: toAccountDto(row),
            grants: grantsByAccount.get(row.id) ?? [],
          })),
          runners: runnerRows
            .filter(
              (row) =>
                row.scope === "workspace" ||
                row.pairedByUserId === me.userId ||
                (workspaceOwnersByRunner.get(row.id)?.has(row.pairedByUserId) ?? false),
            )
            .map((row) => ({
              id: row.id,
              name: row.name,
              scope: row.scope,
              maxConcurrentHarnesses: row.maxConcurrentHarnesses,
              pairedByUserId: row.pairedByUserId,
              online: deps.runners.isOnline(row.id),
              paused: row.paused,
              revokedAt: row.revokedAt?.toISOString() ?? null,
              executors: executorsOfRunner(row),
            })),
          policy: { allowPaidFallbackByDefault: false as const },
        } satisfies ListAiAccountsResponse;
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    return c.json(data);
  });

  app.get(`${WORKSPACE}/ai-accounts/eligible`, async (c) => {
    const me = requireMember(c);
    const query = readQuery(c, eligibleQuery);
    const eligible = await listEligibleAccountsForPurpose(c.get("deps").db, {
      workspaceId: me.workspaceId,
      purpose: query.purpose,
      sectorId: query.sectorId ?? null,
      actorUserId: me.userId,
    });
    return c.json({ accounts: eligible } satisfies { accounts: EligibleAiAccount[] });
  });

  app.post(`${WORKSPACE}/ai-accounts`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(c, createAccountBody);
    const targetOwner = body.ownerUserId ?? me.userId;
    const sharing = body.sharing ?? "personal";
    if (sharing === "personal" && targetOwner !== me.userId) {
      throw forbidden("Personal accounts can only be created by their owner");
    }
    const account = await createAiExecutionAccount(c.get("deps").db, {
      ...body,
      workspaceId: me.workspaceId,
      actorUserId: me.userId,
    });
    return c.json({ account }, 201);
  });

  app.post(`${WORKSPACE}/ai-accounts/:accountId/consent`, async (c) => {
    const me = requireMember(c);
    await readJson(c, emptyBody);
    const deps = c.get("deps");
    const account = await setOwnerWorkspaceConsent(deps.db, {
      workspaceId: me.workspaceId,
      actorUserId: me.userId,
      accountId: param(c, "accountId"),
      now: deps.now(),
    });
    return c.json({ account });
  });

  app.delete(`${WORKSPACE}/ai-accounts/:accountId/consent`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const account = await revokeOwnerConsent(deps.db, {
      workspaceId: me.workspaceId,
      actorUserId: me.userId,
      accountId: param(c, "accountId"),
      now: deps.now(),
    });
    return c.json({ account });
  });

  app.post(`${WORKSPACE}/ai-accounts/:accountId/grants`, async (c) => {
    const me = requireMember(c);
    const body = await readJson(c, grantAccountBody);
    const deps = c.get("deps");
    const grant = await grantAiExecutionAccount(deps.db, {
      ...body,
      workspaceId: me.workspaceId,
      actorUserId: me.userId,
      accountId: param(c, "accountId"),
      now: deps.now(),
    });
    return c.json({ grant }, 201);
  });

  app.delete(`${WORKSPACE}/ai-accounts/:accountId/grants/:grantId`, async (c) => {
    const me = requirePermission(c, "manage_credentials");
    const accountId = param(c, "accountId");
    const grantId = param(c, "grantId");
    const deps = c.get("deps");
    const [existing] = await deps.db
      .select({ id: grants.id })
      .from(grants)
      .where(
        and(eq(grants.id, grantId), eq(grants.accountId, accountId), eq(grants.workspaceId, me.workspaceId)),
      );
    if (!existing) throw notFound("AI execution grant not found");
    const grant = await revokeAiExecutionGrant(deps.db, {
      workspaceId: me.workspaceId,
      actorUserId: me.userId,
      grantId,
      now: deps.now(),
    });
    return c.json({ grant });
  });
}
