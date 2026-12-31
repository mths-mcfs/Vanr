import {
  AI_ACCOUNT_SHARINGS,
  type AiAccountKind,
  type AiExecutionAccount,
  type AiExecutionGrant,
  can,
  EXECUTION_PURPOSES,
  type ExecutionPurpose,
  HARNESS_EXECUTORS,
  type Role,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { badRequest, conflict, forbidden, notFound } from "../http";

const { aiExecutionAccounts: accounts, aiExecutionGrants: grants } = schema;
const { credentials: creds, members, runners, sectors, workspaces } = schema;
const ACCOUNT_KINDS = ["api_credential", "runner_harness"] as const satisfies readonly AiAccountKind[];
const SHARED_PURPOSES = new Set<ExecutionPurpose>(["sector", "process", "desk"]);
const PG_INT_MAX = 2_147_483_647;

const nonEmptyId = z.string().trim().min(1);
const optionalId = nonEmptyId.nullable().optional();
const positiveInt = z.number().int().min(1).max(PG_INT_MAX);
const optionalPositiveInt = positiveInt.nullable().optional();
const validDate = z.date().refine((value) => Number.isFinite(value.getTime()));

const actorInput = z.object({ workspaceId: nonEmptyId, actorUserId: nonEmptyId });
const ownerConsentSchema = actorInput.extend({ accountId: nonEmptyId, now: validDate.optional() });
const revokeGrantSchema = actorInput.extend({ grantId: nonEmptyId, now: validDate.optional() });
const purposesSchema = z
  .array(z.enum(EXECUTION_PURPOSES))
  .min(1)
  .transform((items) => [...new Set(items)].sort());
const grantAccountSchema = actorInput.extend({
  accountId: nonEmptyId,
  sectorId: optionalId,
  purposes: purposesSchema,
  maxConcurrency: optionalPositiveInt,
  maxDailyRuns: optionalPositiveInt,
  maxMonthlyUsd: z.number().finite().positive().nullable().optional(),
  now: validDate.optional(),
});
const createAccountSchema = actorInput
  .extend({
    ownerUserId: nonEmptyId.optional(),
    label: nonEmptyId,
    kind: z.enum(ACCOUNT_KINDS),
    sharing: z.enum(AI_ACCOUNT_SHARINGS).optional(),
    runnerId: optionalId,
    credentialId: optionalId,
    executor: z.enum(HARNESS_EXECUTORS).nullable().optional(),
    model: optionalId,
    maxConcurrency: optionalPositiveInt,
  })
  .superRefine((data, ctx) => {
    const validApi =
      data.kind === "api_credential" && !!data.credentialId && data.runnerId == null && data.executor == null;
    const validHarness =
      data.kind === "runner_harness" && !!data.runnerId && !!data.executor && data.credentialId == null;
    if (!validApi && !validHarness) {
      ctx.addIssue({ code: "custom", message: "Invalid AI execution account binding" });
    }
  });
const listEligibleSchema = z.object({
  workspaceId: nonEmptyId,
  purpose: z.enum(EXECUTION_PURPOSES),
  sectorId: optionalId,
  actorUserId: optionalId,
});
const accessCheckSchema = listEligibleSchema.extend({ accountId: nonEmptyId });

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AccountRow = typeof accounts.$inferSelect;
type GrantRow = typeof grants.$inferSelect;
interface LiveRunnerInfo {
  id: string;
  scope: "personal" | "workspace";
  pairedByUserId: string;
}

export type CreateAiExecutionAccountInput = z.input<typeof createAccountSchema>;
export type OwnerConsentInput = z.input<typeof ownerConsentSchema>;
export type GrantAiExecutionAccountInput = z.input<typeof grantAccountSchema>;
export type RevokeAiExecutionGrantInput = z.input<typeof revokeGrantSchema>;
export type AiAccountAccessInput = z.input<typeof accessCheckSchema>;
export type ListEligibleAccountsInput = z.input<typeof listEligibleSchema>;
export type AiAccountAccessRefusal =
  | "invalid_input"
  | "not_found"
  | "account_inactive"
  | "backing_resource_unavailable"
  | "actor_not_member"
  | "personal_sector_forbidden"
  | "personal_purpose_forbidden"
  | "personal_owner_mismatch"
  | "owner_consent_missing"
  | "owner_consent_revoked"
  | "sector_unavailable"
  | "no_active_grant";
export type AiAccountAccessResult =
  | { ok: true; account: AiExecutionAccount; grant: AiExecutionGrant | null }
  | { ok: false; reason: AiAccountAccessRefusal };
export interface EligibleAiAccount {
  account: AiExecutionAccount;
  grant: AiExecutionGrant | null;
}

const uniqueIds = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => v !== null))];
const compareByAge = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const accountWhere = (workspaceId: string, accountId: string) =>
  and(eq(accounts.id, accountId), eq(accounts.workspaceId, workspaceId));

function parseInput<T extends z.ZodType>(validator: T, input: unknown): z.infer<T> {
  const result = validator.safeParse(input);
  if (!result.success) throw badRequest("Invalid AI account input", { issues: z.treeifyError(result.error) });
  return result.data;
}

function toAccount(row: AccountRow): AiExecutionAccount {
  const { workspaceId: _, ownerConsentAt, ownerRevokedAt, createdAt, updatedAt, ...rest } = row;
  return {
    ...rest,
    ownerConsentAt: ownerConsentAt?.toISOString() ?? null,
    ownerRevokedAt: ownerRevokedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function toGrant(row: GrantRow): AiExecutionGrant {
  const { workspaceId: _, purposes, revokedAt, createdAt, updatedAt, ...rest } = row;
  return {
    ...rest,
    purposes: [...purposes],
    revokedAt: revokedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
}

function sameGrantSpec(
  existing: GrantRow,
  next: {
    purposes: readonly ExecutionPurpose[];
    maxConcurrency?: number | null;
    maxDailyRuns?: number | null;
    maxMonthlyUsd?: number | null;
  },
): boolean {
  const existingPurposes = [...new Set(existing.purposes)].sort();
  if (existingPurposes.length !== next.purposes.length) return false;
  for (let i = 0; i < existingPurposes.length; i++) {
    if (existingPurposes[i] !== next.purposes[i]) return false;
  }
  return (
    existing.maxConcurrency === (next.maxConcurrency ?? null) &&
    existing.maxDailyRuns === (next.maxDailyRuns ?? null) &&
    existing.maxMonthlyUsd === (next.maxMonthlyUsd ?? null)
  );
}

async function lockWorkspace(tx: Tx, workspaceId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("key share");
  return !!row;
}

async function lockMemberRole(tx: Tx, workspaceId: string, userId: string): Promise<Role | null> {
  if (!(await lockWorkspace(tx, workspaceId))) return null;
  const where = and(eq(members.workspaceId, workspaceId), eq(members.userId, userId));
  const [row] = await tx.select({ role: members.role }).from(members).where(where).for("share");
  return (row?.role as Role | undefined) ?? null;
}

async function requireWorkspaceAdmin(tx: Tx, workspaceId: string, userId: string, message: string) {
  const role = await lockMemberRole(tx, workspaceId, userId);
  if (!role || !can(role, "manage_credentials")) throw forbidden(message);
}

async function lockAccount(tx: Tx, workspaceId: string, accountId: string): Promise<AccountRow> {
  const [row] = await tx.select().from(accounts).where(accountWhere(workspaceId, accountId)).for("update");
  if (!row) throw notFound("AI execution account not found");
  return row;
}

async function updateAccount(
  tx: Tx,
  workspaceId: string,
  accountId: string,
  patch: Partial<typeof accounts.$inferInsert>,
): Promise<AiExecutionAccount> {
  const [row] = await tx.update(accounts).set(patch).where(accountWhere(workspaceId, accountId)).returning();
  if (!row) throw notFound("AI execution account not found");
  return toAccount(row);
}

function isBackingResourceLive(
  account: AccountRow,
  liveCredentials: ReadonlySet<string>,
  liveRunners: ReadonlyMap<string, LiveRunnerInfo>,
): boolean {
  if (account.kind === "api_credential") {
    return (
      !!account.credentialId &&
      !account.runnerId &&
      !account.executor &&
      liveCredentials.has(account.credentialId)
    );
  }
  if (!account.runnerId || !account.executor || account.credentialId) return false;
  const runner = liveRunners.get(account.runnerId);
  if (!runner) return false;
  return runner.scope !== "personal" || runner.pairedByUserId === account.ownerUserId;
}

function selectActiveGrant(
  account: AccountRow,
  accountGrants: readonly GrantRow[],
  purpose: ExecutionPurpose,
  sectorId: string | null,
): GrantRow | null {
  const matching = accountGrants.filter(
    (g) =>
      !g.revokedAt &&
      g.workspaceId === account.workspaceId &&
      g.accountId === account.id &&
      g.purposes.includes(purpose),
  );
  const sectorGrant =
    sectorId !== null ? matching.filter((g) => g.sectorId === sectorId).sort(compareByAge)[0] : undefined;
  return sectorGrant ?? matching.filter((g) => g.sectorId === null).sort(compareByAge)[0] ?? null;
}

function evaluateAccountEligibility(
  account: AccountRow,
  accountGrants: readonly GrantRow[],
  purpose: ExecutionPurpose,
  sectorId: string | null,
  actorUserId: string | null,
  backingLive: boolean,
  ownerIsMember: boolean,
  actorIsMember: boolean,
  sectorActive: boolean,
): AiAccountAccessResult {
  if (account.status !== "active") return { ok: false, reason: "account_inactive" };
  if (!backingLive) return { ok: false, reason: "backing_resource_unavailable" };
  if (account.sharing === "personal") {
    if (sectorId !== null) return { ok: false, reason: "personal_sector_forbidden" };
    if (SHARED_PURPOSES.has(purpose)) return { ok: false, reason: "personal_purpose_forbidden" };
    if (!actorUserId || actorUserId !== account.ownerUserId || !ownerIsMember) {
      return { ok: false, reason: "personal_owner_mismatch" };
    }
    return { ok: true, account: toAccount(account), grant: null };
  }
  if (account.sharing !== "workspace") return { ok: false, reason: "invalid_input" };
  if (actorUserId !== null && !actorIsMember) return { ok: false, reason: "actor_not_member" };
  if (account.ownerConsentAt === null) return { ok: false, reason: "owner_consent_missing" };
  if (account.ownerRevokedAt !== null) return { ok: false, reason: "owner_consent_revoked" };
  if (sectorId !== null && !sectorActive) return { ok: false, reason: "sector_unavailable" };
  const grant = selectActiveGrant(account, accountGrants, purpose, sectorId);
  return grant
    ? { ok: true, account: toAccount(account), grant: toGrant(grant) }
    : { ok: false, reason: "no_active_grant" };
}

export async function createAiExecutionAccount(
  db: Db,
  input: CreateAiExecutionAccountInput,
): Promise<AiExecutionAccount> {
  const data = parseInput(createAccountSchema, input);
  const ownerUserId = data.ownerUserId ?? data.actorUserId;
  const isApi = data.kind === "api_credential";
  const now = new Date();
  return db.transaction(async (tx) => {
    if (!(await lockWorkspace(tx, data.workspaceId))) {
      throw forbidden("Actor and account owner must be workspace members");
    }
    const memberIds = uniqueIds([data.actorUserId, ownerUserId]).sort();
    const memberRows = await tx
      .select({ id: members.userId, role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, data.workspaceId), inArray(members.userId, memberIds)))
      .orderBy(asc(members.userId))
      .for("share");
    const actor = memberRows.find((row) => row.id === data.actorUserId);
    if (!actor || !memberRows.some((row) => row.id === ownerUserId)) {
      throw forbidden("Actor and account owner must be workspace members");
    }
    const actorRole = actor.role as Role;
    if (data.actorUserId !== ownerUserId && !can(actorRole, "manage_credentials")) {
      throw forbidden("Only workspace admins can create accounts for another member");
    }
    if (isApi) {
      if (!can(actorRole, "manage_credentials")) {
        throw forbidden("Only workspace admins can bind API credentials");
      }
      const credWhere = and(
        eq(creds.id, data.credentialId ?? ""),
        eq(creds.workspaceId, data.workspaceId),
        isNull(creds.revokedAt),
      );
      const [cred] = await tx.select({ id: creds.id }).from(creds).where(credWhere).for("share");
      if (!cred) throw notFound("Credential not found");
    } else {
      const runnerWhere = and(
        eq(runners.id, data.runnerId ?? ""),
        eq(runners.workspaceId, data.workspaceId),
        isNull(runners.revokedAt),
        isNull(runners.removedAt),
      );
      const [runner] = await tx
        .select({ pairedByUserId: runners.pairedByUserId, scope: runners.scope })
        .from(runners)
        .where(runnerWhere)
        .for("share");
      if (!runner) throw notFound("Runner not found");
      if (runner.pairedByUserId !== data.actorUserId && !can(actorRole, "manage_agents")) {
        throw forbidden("Only the runner owner or workspace admins can bind this runner");
      }
      if (runner.scope === "personal" && ownerUserId !== runner.pairedByUserId) {
        throw forbidden("Personal runner accounts must be owned by the user who paired the runner");
      }
    }
    const [created] = await tx
      .insert(accounts)
      .values({
        id: newId("aia"),
        workspaceId: data.workspaceId,
        label: data.label,
        kind: data.kind,
        sharing: data.sharing ?? "personal",
        status: "active",
        ownerUserId,
        runnerId: isApi ? null : (data.runnerId ?? null),
        credentialId: isApi ? (data.credentialId ?? null) : null,
        executor: isApi ? null : (data.executor ?? null),
        model: data.model ?? null,
        maxConcurrency: data.maxConcurrency ?? null,
        ownerConsentAt: null,
        ownerRevokedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new Error("AI execution account insert returned nothing");
    return toAccount(created);
  });
}

export async function setOwnerWorkspaceConsent(
  db: Db,
  input: OwnerConsentInput,
): Promise<AiExecutionAccount> {
  const data = parseInput(ownerConsentSchema, input);
  const now = data.now ?? new Date();
  return db.transaction(async (tx) => {
    const role = await lockMemberRole(tx, data.workspaceId, data.actorUserId);
    if (!role) throw forbidden("Only the account owner can consent to workspace sharing");
    const account = await lockAccount(tx, data.workspaceId, data.accountId);
    if (account.ownerUserId !== data.actorUserId) {
      throw forbidden("Only the account owner can consent to workspace sharing");
    }
    if (account.status !== "active") {
      throw conflict("ai_account.inactive", "Only active accounts can be offered to the workspace");
    }
    if (
      account.sharing === "workspace" &&
      account.ownerConsentAt !== null &&
      account.ownerRevokedAt === null
    ) {
      return toAccount(account);
    }
    return updateAccount(tx, data.workspaceId, account.id, {
      sharing: "workspace",
      ownerConsentAt: now,
      ownerRevokedAt: null,
      updatedAt: now,
    });
  });
}

export async function revokeOwnerConsent(db: Db, input: OwnerConsentInput): Promise<AiExecutionAccount> {
  const data = parseInput(ownerConsentSchema, input);
  const now = data.now ?? new Date();
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, data.workspaceId, data.accountId);
    if (account.ownerUserId !== data.actorUserId) {
      throw forbidden("Only the account owner can revoke workspace consent");
    }
    if (account.ownerRevokedAt !== null) return toAccount(account);
    return updateAccount(tx, data.workspaceId, account.id, { ownerRevokedAt: now, updatedAt: now });
  });
}

export async function grantAiExecutionAccount(
  db: Db,
  input: GrantAiExecutionAccountInput,
): Promise<AiExecutionGrant> {
  const data = parseInput(grantAccountSchema, input);
  const sectorId = data.sectorId ?? null;
  const now = data.now ?? new Date();
  return db.transaction(async (tx) => {
    await requireWorkspaceAdmin(
      tx,
      data.workspaceId,
      data.actorUserId,
      "Only workspace admins can grant AI execution accounts",
    );
    const account = await lockAccount(tx, data.workspaceId, data.accountId);
    if (account.sharing !== "workspace") {
      throw conflict("ai_account.not_shared", "Personal accounts cannot be granted to the workspace");
    }
    if (account.status !== "active") {
      throw conflict("ai_account.inactive", "Inactive accounts cannot be granted");
    }
    if (account.ownerConsentAt === null) {
      throw conflict(
        "ai_account.owner_consent_required",
        "Account owner consent is required before granting",
      );
    }
    if (account.ownerRevokedAt !== null) {
      throw conflict("ai_account.owner_consent_revoked", "Account owner consent has been revoked");
    }
    if (sectorId !== null) {
      const sectorWhere = and(
        eq(sectors.id, sectorId),
        eq(sectors.workspaceId, data.workspaceId),
        isNull(sectors.archivedAt),
      );
      const [sector] = await tx.select({ id: sectors.id }).from(sectors).where(sectorWhere).for("share");
      if (!sector) throw notFound("Sector not found");
    }
    const existingWhere = and(
      eq(grants.workspaceId, data.workspaceId),
      eq(grants.accountId, account.id),
      sectorId === null ? isNull(grants.sectorId) : eq(grants.sectorId, sectorId),
      isNull(grants.revokedAt),
    );
    const [existing] = await tx.select().from(grants).where(existingWhere);
    if (existing) {
      if (sameGrantSpec(existing, data)) return toGrant(existing);
      throw conflict("ai_account.grant_exists", "An active grant already exists for this account and scope");
    }
    const [created] = await tx
      .insert(grants)
      .values({
        id: newId("aig"),
        workspaceId: data.workspaceId,
        accountId: account.id,
        sectorId,
        purposes: data.purposes,
        maxConcurrency: data.maxConcurrency ?? null,
        maxDailyRuns: data.maxDailyRuns ?? null,
        maxMonthlyUsd: data.maxMonthlyUsd ?? null,
        grantedByUserId: data.actorUserId,
        revokedAt: null,
        revokedByUserId: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new Error("AI execution grant insert returned nothing");
    return toGrant(created);
  });
}

export async function revokeAiExecutionGrant(
  db: Db,
  input: RevokeAiExecutionGrantInput,
): Promise<AiExecutionGrant> {
  const data = parseInput(revokeGrantSchema, input);
  const now = data.now ?? new Date();
  return db.transaction(async (tx) => {
    await requireWorkspaceAdmin(
      tx,
      data.workspaceId,
      data.actorUserId,
      "Only workspace admins can revoke AI execution grants",
    );
    const grantWhere = and(eq(grants.id, data.grantId), eq(grants.workspaceId, data.workspaceId));
    const [grant] = await tx.select().from(grants).where(grantWhere).for("update");
    if (!grant) throw notFound("AI execution grant not found");
    if (grant.revokedAt !== null) return toGrant(grant);
    const [updated] = await tx
      .update(grants)
      .set({ revokedAt: now, revokedByUserId: data.actorUserId, updatedAt: now })
      .where(grantWhere)
      .returning();
    if (!updated) throw notFound("AI execution grant not found");
    return toGrant(updated);
  });
}

function inReadSnapshot<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function evaluateAccountsBatch(
  tx: Tx,
  accountRows: readonly AccountRow[],
  query: {
    workspaceId: string;
    purpose: ExecutionPurpose;
    sectorId?: string | null;
    actorUserId?: string | null;
  },
) {
  const { workspaceId, purpose } = query;
  const sectorId = query.sectorId ?? null;
  const actorUserId = query.actorUserId ?? null;
  const credIds = uniqueIds(accountRows.map((r) => r.credentialId));
  const runnerIds = uniqueIds(accountRows.map((r) => r.runnerId));
  const accountIds = accountRows.map((r) => r.id);
  const memberIds = uniqueIds([...accountRows.map((r) => r.ownerUserId), actorUserId]);

  const credRows = credIds.length
    ? await tx
        .select({ id: creds.id })
        .from(creds)
        .where(and(eq(creds.workspaceId, workspaceId), inArray(creds.id, credIds), isNull(creds.revokedAt)))
    : [];
  const runnerRows = runnerIds.length
    ? await tx
        .select({ id: runners.id, scope: runners.scope, pairedByUserId: runners.pairedByUserId })
        .from(runners)
        .where(
          and(
            eq(runners.workspaceId, workspaceId),
            inArray(runners.id, runnerIds),
            isNull(runners.revokedAt),
            isNull(runners.removedAt),
          ),
        )
    : [];
  const grantRows = accountIds.length
    ? await tx
        .select()
        .from(grants)
        .where(
          and(
            eq(grants.workspaceId, workspaceId),
            inArray(grants.accountId, accountIds),
            isNull(grants.revokedAt),
          ),
        )
    : [];
  const memberRows = memberIds.length
    ? await tx
        .select({ id: members.userId })
        .from(members)
        .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, memberIds)))
    : [];
  const sectorRows =
    sectorId !== null
      ? await tx
          .select({ id: sectors.id })
          .from(sectors)
          .where(
            and(
              eq(sectors.workspaceId, workspaceId),
              eq(sectors.id, sectorId),
              isNull(sectors.archivedAt),
              eq(sectors.status, "active"),
            ),
          )
      : [];

  const liveCredentials = new Set(credRows.map((r) => r.id));
  const liveRunners = new Map<string, LiveRunnerInfo>(runnerRows.map((r) => [r.id, r]));
  const liveMembers = new Set(memberRows.map((r) => r.id));
  const actorIsMember = actorUserId === null || liveMembers.has(actorUserId);
  const sectorActive = sectorId === null || sectorRows.length > 0;
  const grantsByAccount = new Map<string, GrantRow[]>();
  for (const grant of grantRows) {
    const existing = grantsByAccount.get(grant.accountId);
    if (existing) existing.push(grant);
    else grantsByAccount.set(grant.accountId, [grant]);
  }

  return accountRows.map((account) => ({
    account,
    result: evaluateAccountEligibility(
      account,
      grantsByAccount.get(account.id) ?? [],
      purpose,
      sectorId,
      actorUserId,
      isBackingResourceLive(account, liveCredentials, liveRunners),
      liveMembers.has(account.ownerUserId),
      actorIsMember,
      sectorActive,
    ),
  }));
}

export async function canUseAiExecutionAccount(
  db: Db,
  input: AiAccountAccessInput,
): Promise<AiAccountAccessResult> {
  const parsed = accessCheckSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid_input" };
  return inReadSnapshot(db, async (tx) => {
    const [account] = await tx
      .select()
      .from(accounts)
      .where(accountWhere(parsed.data.workspaceId, parsed.data.accountId));
    if (!account) return { ok: false, reason: "not_found" };
    const [evaluated] = await evaluateAccountsBatch(tx, [account], parsed.data);
    return evaluated?.result ?? { ok: false, reason: "not_found" };
  });
}

export async function listEligibleAccountsForPurpose(
  db: Db,
  input: ListEligibleAccountsInput,
): Promise<EligibleAiAccount[]> {
  const parsed = listEligibleSchema.safeParse(input);
  if (!parsed.success) return [];
  return inReadSnapshot(db, async (tx) => {
    const accountRows = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.workspaceId, parsed.data.workspaceId), eq(accounts.status, "active")));
    if (accountRows.length === 0) return [];
    const rank = (item: EligibleAiAccount) => (!item.grant ? 2 : item.grant.sectorId !== null ? 0 : 1);
    const evaluated = await evaluateAccountsBatch(tx, accountRows, parsed.data);
    return evaluated
      .flatMap(({ account, result }) =>
        result.ok
          ? [
              {
                item: { account: result.account, grant: result.grant },
                createdAt: account.createdAt,
                id: account.id,
              },
            ]
          : [],
      )
      .sort((a, b) => rank(a.item) - rank(b.item) || compareByAge(a, b))
      .map((entry) => entry.item);
  });
}
