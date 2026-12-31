import type {
  BrowserProfile,
  BrowserProfileStatus,
  BrowserSessionLease,
  BrowserSessionLeaseState,
} from "@vanr/contract";
import { SITE_PATTERN, SITES_MAX } from "@vanr/core/browser-policy";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { isUniqueViolation, pgConstraint } from "../db-errors";
import { badRequest, conflict, forbidden, notFound } from "../http";

const { browserProfiles: profiles, browserSessions: sessions } = schema;
const { members, runners, sectorGrants, sectors, workspaces } = schema;

export const BROWSER_PROFILE_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const DEFAULT_MAX_CONCURRENT_BROWSERS = 2;
export const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_HUMAN_WAIT_TTL_MS = 15 * 60 * 1000;

const PROFILE_STATUSES = [
  "active",
  "archived",
  "disabled",
] as const satisfies readonly BrowserProfileStatus[];
const OPEN_LEASE_STATES = ["active", "waiting_human"] as const satisfies readonly BrowserSessionLeaseState[];
const USABLE_GRANT_MODES = ["use", "write"] as const;
const DUPLICATE_KEY_CONSTRAINT = "browser_profiles_workspace_sector_key_uq";
const SWEEP_BATCH_SIZE = 500;

const nonEmptyId = z.string().trim().min(1);
const validDate = z.date().refine((value) => Number.isFinite(value.getTime()));
const positiveMs = z.number().int().min(1);
const portalDomainsSchema = z
  .array(z.string().trim().toLowerCase().max(253).regex(SITE_PATTERN))
  .max(SITES_MAX)
  .transform((items) => [...new Set(items)]);
const wsScope = z.object({ workspaceId: nonEmptyId });
const sectorScope = wsScope.extend({ sectorId: nonEmptyId });
const profileScope = wsScope.extend({ profileId: nonEmptyId, sectorId: nonEmptyId.optional() });

const createBrowserProfileSchema = sectorScope.extend({
  runnerId: nonEmptyId,
  profileKey: z.string().regex(BROWSER_PROFILE_KEY_RE),
  label: nonEmptyId,
  portalDomains: portalDomainsSchema.optional(),
  headed: z.boolean().optional(),
  createdBy: nonEmptyId.nullable().optional(),
  now: validDate.optional(),
});
const listBrowserProfilesSchema = wsScope.extend({
  sectorId: nonEmptyId.optional(),
  runnerId: nonEmptyId.optional(),
  status: z.enum(PROFILE_STATUSES).optional(),
  includeArchived: z.boolean().optional(),
});
const getBrowserProfileSchema = profileScope;
const archiveBrowserProfileSchema = profileScope.extend({ now: validDate.optional() });
const updateBrowserProfileSchema = profileScope
  .extend({
    label: nonEmptyId.optional(),
    portalDomains: portalDomainsSchema.optional(),
    headed: z.boolean().optional(),
    status: z.enum(PROFILE_STATUSES).optional(),
    now: validDate.optional(),
  })
  .refine(
    (d) =>
      d.label !== undefined ||
      d.portalDomains !== undefined ||
      d.headed !== undefined ||
      d.status !== undefined,
    { message: "At least one field must be provided for update" },
  );
const expireStaleBrowserSessionsSchema = z.object({
  workspaceId: nonEmptyId.optional(),
  runnerId: nonEmptyId.optional(),
  profileId: nonEmptyId.optional(),
  now: validDate.optional(),
});
const acquireBrowserSessionLeaseSchema = sectorScope.extend({
  profileId: nonEmptyId,
  holderRunId: nonEmptyId.nullable().optional(),
  headed: z.boolean().optional(),
  ttlMs: positiveMs.optional(),
  maxConcurrentBrowsers: z.number().int().min(1).optional(),
  now: validDate.optional(),
});
const leaseTransitionSchema = sectorScope.extend({
  leaseId: nonEmptyId,
  expectedGeneration: z.number().int(),
  pageFingerprint: z.string().nullable().optional(),
  now: validDate.optional(),
});
const enterBrowserHumanWaitSchema = leaseTransitionSchema.extend({ humanWaitMs: positiveMs.optional() });
const resumeBrowserSessionLeaseSchema = leaseTransitionSchema.extend({ ttlMs: positiveMs.optional() });
const releaseBrowserSessionLeaseSchema = wsScope.extend({
  sectorId: nonEmptyId.optional(),
  leaseId: nonEmptyId,
  expectedGeneration: z.number().int(),
  now: validDate.optional(),
});

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ProfileRow = typeof profiles.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;
type SectorGrantStatus = "ok" | "sector_missing" | "sector_paused" | "no_runner_grant";
type LockedRunner = { id: string; revokedAt: Date | null; removedAt: Date | null };
type LeaseRefusal =
  | { ok: false; reason: "lease_expired"; lease: BrowserSessionLease }
  | { ok: false; reason: "stale_generation"; lease: BrowserSessionLease }
  | { ok: false; reason: "invalid_state"; lease: BrowserSessionLease };

export type CreateBrowserProfileInput = z.input<typeof createBrowserProfileSchema>;
export type ListBrowserProfilesInput = z.input<typeof listBrowserProfilesSchema>;
export type GetBrowserProfileInput = z.input<typeof getBrowserProfileSchema>;
export type UpdateBrowserProfileInput = z.input<typeof updateBrowserProfileSchema>;
export type ArchiveBrowserProfileInput = z.input<typeof archiveBrowserProfileSchema>;
export type ExpireStaleBrowserSessionsInput = z.input<typeof expireStaleBrowserSessionsSchema>;
export type AcquireBrowserSessionLeaseInput = z.input<typeof acquireBrowserSessionLeaseSchema>;
export type EnterBrowserHumanWaitInput = z.input<typeof enterBrowserHumanWaitSchema>;
export type ResumeBrowserSessionLeaseInput = z.input<typeof resumeBrowserSessionLeaseSchema>;
export type ReleaseBrowserSessionLeaseInput = z.input<typeof releaseBrowserSessionLeaseSchema>;

export type AcquireBrowserSessionLeaseResult =
  | { ok: true; lease: BrowserSessionLease; profile: BrowserProfile }
  | { ok: false; reason: "profile_not_found" }
  | { ok: false; reason: "profile_inactive"; status: BrowserProfileStatus }
  | { ok: false; reason: "sector_unavailable" | "runner_unavailable" | "no_runner_grant" }
  | { ok: false; reason: "profile_busy"; lease: BrowserSessionLease }
  | { ok: false; reason: "no_slot"; activeCount: number; maxConcurrentBrowsers: number };

export type EnterBrowserHumanWaitResult =
  | { ok: true; lease: BrowserSessionLease }
  | { ok: false; reason: "not_found" }
  | LeaseRefusal;

export type ResumeBrowserSessionLeaseResult =
  | { ok: true; lease: BrowserSessionLease }
  | {
      ok: false;
      reason:
        | "not_found"
        | "runner_unavailable"
        | "profile_inactive"
        | "sector_unavailable"
        | "no_runner_grant";
    }
  | LeaseRefusal;

export type ReleaseBrowserSessionLeaseResult =
  | { ok: true; lease: BrowserSessionLease; releasedNow: boolean }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "stale_generation"; lease: BrowserSessionLease };

function parseInput<T extends z.ZodType>(validator: T, input: unknown): z.infer<T> {
  const result = validator.safeParse(input);
  if (!result.success) {
    throw badRequest("Invalid browser profile input", { issues: z.treeifyError(result.error) });
  }
  return result.data;
}

const resolveNow = (explicit?: Date) => explicit ?? new Date();

function addMs(base: Date, durationMs: number): Date {
  const next = new Date(base.getTime() + durationMs);
  if (!Number.isFinite(next.getTime())) throw badRequest("Duration overflows valid timestamp");
  return next;
}

function toProfile(row: ProfileRow): BrowserProfile {
  const { workspaceId: _, createdAt, lastUsedAt, portalDomains, updatedAt, ...rest } = row;
  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    lastUsedAt: lastUsedAt?.toISOString() ?? null,
    portalDomains: [...portalDomains],
    updatedAt: updatedAt.toISOString(),
  };
}

function toLease(row: SessionRow): BrowserSessionLease {
  const { workspaceId: _, acquiredAt, expiresAt, humanWaitUntil, releasedAt, ...rest } = row;
  return {
    ...rest,
    acquiredAt: acquiredAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    humanWaitUntil: humanWaitUntil?.toISOString() ?? null,
    releasedAt: releasedAt?.toISOString() ?? null,
  };
}

const isRunnerLive = (runner: LockedRunner | null): runner is LockedRunner =>
  runner !== null && runner.revokedAt === null && runner.removedAt === null;

const duplicateKeyError = () =>
  conflict("browser_profile.duplicate_key", "A browser profile with this key already exists in this sector");

const profileWhere = (workspaceId: string, profileId: string, sectorId?: string) =>
  sectorId === undefined
    ? and(eq(profiles.workspaceId, workspaceId), eq(profiles.id, profileId))
    : and(eq(profiles.workspaceId, workspaceId), eq(profiles.sectorId, sectorId), eq(profiles.id, profileId));

const sessionWhere = (workspaceId: string, leaseId: string, sectorId?: string) =>
  sectorId === undefined
    ? and(eq(sessions.workspaceId, workspaceId), eq(sessions.id, leaseId))
    : and(eq(sessions.workspaceId, workspaceId), eq(sessions.sectorId, sectorId), eq(sessions.id, leaseId));

const staleOpenSessionWhere = (now: Date) =>
  or(
    and(eq(sessions.state, "active"), lte(sessions.expiresAt, now)),
    and(
      eq(sessions.state, "waiting_human"),
      or(lte(sessions.expiresAt, now), lte(sessions.humanWaitUntil, now)),
    ),
  );

const expireSessionsWhere = (tx: Tx, where: SQL | undefined, now: Date) =>
  tx.update(sessions).set({ state: "expired", releasedAt: now }).where(where).returning();

function isLeaseStale(lease: SessionRow, now: Date): boolean {
  const nowMs = now.getTime();
  return (
    lease.expiresAt.getTime() <= nowMs ||
    (lease.state === "waiting_human" &&
      (lease.humanWaitUntil === null || lease.humanWaitUntil.getTime() <= nowMs))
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

async function lockRunner(
  tx: Tx,
  workspaceId: string,
  runnerId: string,
  mode: "share" | "update",
): Promise<LockedRunner | null> {
  const [row] = await tx
    .select({ id: runners.id, revokedAt: runners.revokedAt, removedAt: runners.removedAt })
    .from(runners)
    .where(and(eq(runners.workspaceId, workspaceId), eq(runners.id, runnerId)))
    .for(mode);
  return row ?? null;
}

async function lockSectorAndGrant(
  tx: Tx,
  workspaceId: string,
  sectorId: string,
  runnerId: string,
): Promise<SectorGrantStatus> {
  const [sector] = await tx
    .select({ status: sectors.status, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)))
    .for("share");
  if (!sector || sector.archivedAt !== null) return "sector_missing";
  if (sector.status !== "active") return "sector_paused";
  const [grant] = await tx
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, workspaceId),
        eq(sectorGrants.sectorId, sectorId),
        eq(sectorGrants.resourceKind, "runner"),
        eq(sectorGrants.resourceId, runnerId),
        inArray(sectorGrants.mode, USABLE_GRANT_MODES),
        isNull(sectorGrants.revokedAt),
      ),
    )
    .for("share");
  return grant ? "ok" : "no_runner_grant";
}

function throwForSectorGrant(status: SectorGrantStatus): void {
  if (status === "sector_missing") throw notFound("Sector not found");
  if (status === "sector_paused") throw conflict("browser_profile.sector_paused", "Sector is paused");
  if (status === "no_runner_grant") throw forbidden("Runner is not granted to this sector");
}

function govRefusalReason(status: SectorGrantStatus | null): "sector_unavailable" | "no_runner_grant" | null {
  if (status === "sector_missing" || status === "sector_paused") return "sector_unavailable";
  if (status === "no_runner_grant") return "no_runner_grant";
  return null;
}

async function withLockedLease<T>(
  db: Db,
  scope: { workspaceId: string; leaseId: string; sectorId?: string; checkGovernance?: boolean },
  fn: (ctx: {
    tx: Tx;
    runner: LockedRunner;
    profile: { id: string; runnerId: string; status: BrowserProfileStatus };
    lease: SessionRow;
    gov: SectorGrantStatus | null;
  }) => Promise<T>,
): Promise<T | { ok: false; reason: "not_found" }> {
  const where = sessionWhere(scope.workspaceId, scope.leaseId, scope.sectorId);
  const [target] = await db
    .select({ profileId: sessions.profileId, runnerId: sessions.runnerId, sectorId: sessions.sectorId })
    .from(sessions)
    .where(where);
  if (!target) return { ok: false, reason: "not_found" };
  return db.transaction(async (tx) => {
    const runner = await lockRunner(tx, scope.workspaceId, target.runnerId, "share");
    const gov = scope.checkGovernance
      ? await lockSectorAndGrant(tx, scope.workspaceId, scope.sectorId ?? target.sectorId, target.runnerId)
      : null;
    const [profile] = await tx
      .select({ id: profiles.id, runnerId: profiles.runnerId, status: profiles.status })
      .from(profiles)
      .where(profileWhere(scope.workspaceId, target.profileId, scope.sectorId))
      .for("update");
    const [lease] = await tx.select().from(sessions).where(where).for("update");
    if (
      !runner ||
      !profile ||
      !lease ||
      profile.runnerId !== runner.id ||
      lease.profileId !== profile.id ||
      lease.runnerId !== runner.id ||
      lease.sectorId !== target.sectorId
    ) {
      return { ok: false, reason: "not_found" };
    }
    return fn({ tx, runner, profile, lease, gov });
  });
}

async function checkOpenLeaseTransition(
  tx: Tx,
  lease: SessionRow,
  expectedGeneration: number,
  requiredState: "active" | "waiting_human",
  now: Date,
): Promise<LeaseRefusal | null> {
  if (lease.state === "released") return { ok: false, reason: "invalid_state", lease: toLease(lease) };
  if (lease.state === "expired") return { ok: false, reason: "lease_expired", lease: toLease(lease) };
  if (isLeaseStale(lease, now)) {
    const [expired] = await expireSessionsWhere(tx, eq(sessions.id, lease.id), now);
    if (!expired) throw new Error("Browser session expiration returned nothing");
    return { ok: false, reason: "lease_expired", lease: toLease(expired) };
  }
  if (lease.generation !== expectedGeneration) {
    return { ok: false, reason: "stale_generation", lease: toLease(lease) };
  }
  if (lease.state !== requiredState) return { ok: false, reason: "invalid_state", lease: toLease(lease) };
  return null;
}

async function lockAndExpireOpenSessions(
  tx: Tx,
  scopeWhere: SQL | undefined,
  explicitNow: Date | undefined,
): Promise<{ now: Date; open: SessionRow[]; expired: SessionRow[] }> {
  const locked = await tx
    .select()
    .from(sessions)
    .where(and(scopeWhere, inArray(sessions.state, OPEN_LEASE_STATES)))
    .orderBy(asc(sessions.id))
    .for("update");
  const now = resolveNow(explicitNow);
  const staleIds = locked.filter((row) => isLeaseStale(row, now)).map((row) => row.id);
  const expired =
    staleIds.length > 0 ? await expireSessionsWhere(tx, inArray(sessions.id, staleIds), now) : [];
  const staleSet = new Set(staleIds);
  return { now, open: locked.filter((row) => !staleSet.has(row.id)), expired };
}

export async function createBrowserProfile(
  db: Db,
  input: CreateBrowserProfileInput,
): Promise<BrowserProfile> {
  const data = parseInput(createBrowserProfileSchema, input);
  const createdBy = data.createdBy ?? null;
  return db.transaction(async (tx) => {
    const workspaceExists = await lockWorkspace(tx, data.workspaceId);
    if (createdBy !== null) {
      if (!workspaceExists) throw forbidden("Creator must be a workspace member");
      const [member] = await tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.workspaceId, data.workspaceId), eq(members.userId, createdBy)))
        .for("share");
      if (!member) throw forbidden("Creator must be a workspace member");
    }
    const runner = await lockRunner(tx, data.workspaceId, data.runnerId, "share");
    if (!isRunnerLive(runner)) throw notFound("Runner not found");
    throwForSectorGrant(await lockSectorAndGrant(tx, data.workspaceId, data.sectorId, runner.id));
    const [duplicate] = await tx
      .select({ id: profiles.id })
      .from(profiles)
      .where(
        and(
          eq(profiles.workspaceId, data.workspaceId),
          eq(profiles.sectorId, data.sectorId),
          eq(profiles.profileKey, data.profileKey),
        ),
      );
    if (duplicate) throw duplicateKeyError();
    const now = resolveNow(data.now);
    let created: ProfileRow | undefined;
    try {
      [created] = await tx
        .insert(profiles)
        .values({
          id: newId("bp"),
          workspaceId: data.workspaceId,
          sectorId: data.sectorId,
          runnerId: data.runnerId,
          profileKey: data.profileKey,
          label: data.label,
          portalDomains: data.portalDomains ?? [],
          headed: data.headed ?? false,
          status: "active",
          lastUsedAt: null,
          createdBy,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err) && pgConstraint(err) === DUPLICATE_KEY_CONSTRAINT) throw duplicateKeyError();
      throw err;
    }
    if (!created) throw new Error("Browser profile insert returned nothing");
    return toProfile(created);
  });
}

export async function listBrowserProfiles(
  db: Db,
  input: ListBrowserProfilesInput,
): Promise<BrowserProfile[]> {
  const data = parseInput(listBrowserProfilesSchema, input);
  const conditions = [eq(profiles.workspaceId, data.workspaceId)];
  if (data.sectorId !== undefined) conditions.push(eq(profiles.sectorId, data.sectorId));
  if (data.runnerId !== undefined) conditions.push(eq(profiles.runnerId, data.runnerId));
  if (data.status !== undefined) conditions.push(eq(profiles.status, data.status));
  else if (!data.includeArchived) conditions.push(ne(profiles.status, "archived"));
  const rows = await db
    .select()
    .from(profiles)
    .where(and(...conditions))
    .orderBy(asc(profiles.createdAt), asc(profiles.id));
  return rows.map(toProfile);
}

export async function getBrowserProfile(
  db: Db,
  input: GetBrowserProfileInput,
): Promise<BrowserProfile | null> {
  const data = parseInput(getBrowserProfileSchema, input);
  const [row] = await db
    .select()
    .from(profiles)
    .where(profileWhere(data.workspaceId, data.profileId, data.sectorId));
  return row ? toProfile(row) : null;
}

export async function updateBrowserProfile(
  db: Db,
  input: UpdateBrowserProfileInput,
): Promise<BrowserProfile> {
  const data = parseInput(updateBrowserProfileSchema, input);
  const where = profileWhere(data.workspaceId, data.profileId, data.sectorId);
  const [target] = await db
    .select({ runnerId: profiles.runnerId, sectorId: profiles.sectorId })
    .from(profiles)
    .where(where);
  if (!target) throw notFound("Browser profile not found");
  return db.transaction(async (tx) => {
    if (!(await lockWorkspace(tx, data.workspaceId))) throw notFound("Browser profile not found");
    const runner = await lockRunner(tx, data.workspaceId, target.runnerId, "share");
    const gov =
      data.status === "active"
        ? await lockSectorAndGrant(tx, data.workspaceId, target.sectorId, target.runnerId)
        : null;
    const [profile] = await tx.select().from(profiles).where(where).for("update");
    if (!runner || !profile || profile.runnerId !== runner.id || profile.sectorId !== target.sectorId) {
      throw notFound("Browser profile not found");
    }
    const isArchivedNoOp =
      data.status === "archived" &&
      data.label === undefined &&
      data.portalDomains === undefined &&
      data.headed === undefined;
    if (profile.status === "archived") {
      if (isArchivedNoOp) return toProfile(profile);
      throw conflict("browser_profile.archived", "Archived browser profiles cannot be modified");
    }
    let now: Date;
    if (data.status === "disabled" || data.status === "archived") {
      const checked = await lockAndExpireOpenSessions(
        tx,
        and(eq(sessions.workspaceId, data.workspaceId), eq(sessions.profileId, profile.id)),
        data.now,
      );
      if (checked.open.length > 0) {
        throw conflict(
          "browser_profile.lease_active",
          "Cannot disable or archive a browser profile with an active session lease",
        );
      }
      now = checked.now;
    } else {
      now = resolveNow(data.now);
    }
    if (profile.status === "disabled" && data.status === "active") {
      if (!isRunnerLive(runner)) throw notFound("Runner not found");
      if (gov !== null) throwForSectorGrant(gov);
    }
    const [updated] = await tx
      .update(profiles)
      .set({
        updatedAt: now,
        ...(data.label !== undefined ? { label: data.label } : {}),
        ...(data.portalDomains !== undefined ? { portalDomains: data.portalDomains } : {}),
        ...(data.headed !== undefined ? { headed: data.headed } : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
      })
      .where(where)
      .returning();
    if (!updated) throw notFound("Browser profile not found");
    return toProfile(updated);
  });
}

export async function archiveBrowserProfile(
  db: Db,
  input: ArchiveBrowserProfileInput,
): Promise<BrowserProfile> {
  return updateBrowserProfile(db, { ...parseInput(archiveBrowserProfileSchema, input), status: "archived" });
}

export async function expireStaleBrowserSessions(
  db: Db,
  input: ExpireStaleBrowserSessionsInput = {},
): Promise<BrowserSessionLease[]> {
  const data = parseInput(expireStaleBrowserSessionsSchema, input);
  if (data.profileId !== undefined || data.runnerId !== undefined) {
    const target =
      data.profileId !== undefined
        ? (
            await db
              .select({ workspaceId: profiles.workspaceId, runnerId: profiles.runnerId })
              .from(profiles)
              .where(
                and(
                  data.workspaceId !== undefined ? eq(profiles.workspaceId, data.workspaceId) : undefined,
                  eq(profiles.id, data.profileId),
                ),
              )
          )[0]
        : (
            await db
              .select({ workspaceId: runners.workspaceId, runnerId: runners.id })
              .from(runners)
              .where(
                and(
                  data.workspaceId !== undefined ? eq(runners.workspaceId, data.workspaceId) : undefined,
                  eq(runners.id, data.runnerId ?? ""),
                ),
              )
          )[0];
    if (!target || (data.runnerId !== undefined && target.runnerId !== data.runnerId)) return [];
    return db.transaction(async (tx) => {
      if (!(await lockWorkspace(tx, target.workspaceId))) return [];
      const runner = await lockRunner(tx, target.workspaceId, target.runnerId, "update");
      if (!runner) return [];
      let profileId: string | undefined;
      if (data.profileId !== undefined) {
        const [profile] = await tx
          .select({ id: profiles.id, runnerId: profiles.runnerId })
          .from(profiles)
          .where(and(eq(profiles.workspaceId, target.workspaceId), eq(profiles.id, data.profileId)))
          .for("update");
        if (!profile || profile.runnerId !== runner.id) return [];
        profileId = profile.id;
      }
      const scopeWhere = and(
        eq(sessions.workspaceId, target.workspaceId),
        eq(sessions.runnerId, runner.id),
        profileId !== undefined ? eq(sessions.profileId, profileId) : undefined,
      );
      const { expired } = await lockAndExpireOpenSessions(tx, scopeWhere, data.now);
      return expired.map(toLease);
    });
  }
  return db.transaction(async (tx) => {
    const now = resolveNow(data.now);
    const where = and(
      data.workspaceId !== undefined ? eq(sessions.workspaceId, data.workspaceId) : undefined,
      staleOpenSessionWhere(now),
    );
    const expired: BrowserSessionLease[] = [];
    while (true) {
      const ids = (
        await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(where)
          .orderBy(asc(sessions.id))
          .limit(SWEEP_BATCH_SIZE)
          .for("update", { skipLocked: true })
      ).map((r) => r.id);
      if (ids.length === 0) break;
      const rows = await expireSessionsWhere(
        tx,
        and(inArray(sessions.id, ids), inArray(sessions.state, OPEN_LEASE_STATES)),
        now,
      );
      expired.push(...rows.map(toLease));
      if (ids.length < SWEEP_BATCH_SIZE) break;
    }
    return expired;
  });
}

export async function acquireBrowserSessionLease(
  db: Db,
  input: AcquireBrowserSessionLeaseInput,
): Promise<AcquireBrowserSessionLeaseResult> {
  const data = parseInput(acquireBrowserSessionLeaseSchema, input);
  const maxConcurrentBrowsers = data.maxConcurrentBrowsers ?? DEFAULT_MAX_CONCURRENT_BROWSERS;
  const where = profileWhere(data.workspaceId, data.profileId, data.sectorId);
  const [target] = await db.select({ runnerId: profiles.runnerId }).from(profiles).where(where);
  if (!target) return { ok: false, reason: "profile_not_found" };
  return db.transaction(async (tx) => {
    if (!(await lockWorkspace(tx, data.workspaceId))) return { ok: false, reason: "profile_not_found" };
    const runner = await lockRunner(tx, data.workspaceId, target.runnerId, "update");
    if (!isRunnerLive(runner)) return { ok: false, reason: "runner_unavailable" };
    const govRefusal = govRefusalReason(
      await lockSectorAndGrant(tx, data.workspaceId, data.sectorId, runner.id),
    );
    const [profile] = await tx.select().from(profiles).where(where).for("update");
    if (!profile) return { ok: false, reason: "profile_not_found" };
    if (profile.runnerId !== runner.id) return { ok: false, reason: "runner_unavailable" };
    if (profile.status !== "active") return { ok: false, reason: "profile_inactive", status: profile.status };
    if (govRefusal) return { ok: false, reason: govRefusal };
    const { now, open: openSessions } = await lockAndExpireOpenSessions(
      tx,
      and(eq(sessions.workspaceId, data.workspaceId), eq(sessions.runnerId, runner.id)),
      data.now,
    );
    const expiresAt = addMs(now, data.ttlMs ?? DEFAULT_LEASE_TTL_MS);
    const existing = openSessions.find((row) => row.profileId === profile.id);
    if (existing) return { ok: false, reason: "profile_busy", lease: toLease(existing) };
    if (openSessions.length >= maxConcurrentBrowsers) {
      return { ok: false, reason: "no_slot", activeCount: openSessions.length, maxConcurrentBrowsers };
    }
    const [genRow] = await tx
      .select({ maxGen: sql<number>`coalesce(max(${sessions.generation}), 0)::int` })
      .from(sessions)
      .where(eq(sessions.profileId, profile.id));
    const [inserted] = await tx
      .insert(sessions)
      .values({
        id: newId("bsl"),
        workspaceId: data.workspaceId,
        sectorId: data.sectorId,
        profileId: profile.id,
        runnerId: runner.id,
        state: "active",
        generation: (genRow?.maxGen ?? 0) + 1,
        holderRunId: data.holderRunId ?? null,
        headed: data.headed === true || profile.headed,
        pageFingerprint: null,
        humanWaitUntil: null,
        acquiredAt: now,
        expiresAt,
        releasedAt: null,
      })
      .returning();
    if (!inserted) throw new Error("Browser session insert returned nothing");
    const [updatedProfile] = await tx
      .update(profiles)
      .set({ lastUsedAt: now, updatedAt: now })
      .where(profileWhere(data.workspaceId, profile.id, data.sectorId))
      .returning();
    if (!updatedProfile) throw new Error("Browser profile update returned nothing");
    return { ok: true, lease: toLease(inserted), profile: toProfile(updatedProfile) };
  });
}

export async function enterBrowserHumanWait(
  db: Db,
  input: EnterBrowserHumanWaitInput,
): Promise<EnterBrowserHumanWaitResult> {
  const data = parseInput(enterBrowserHumanWaitSchema, input);
  return withLockedLease(db, data, async ({ tx, lease }) => {
    const now = resolveNow(data.now);
    const humanWaitUntil = addMs(now, data.humanWaitMs ?? DEFAULT_HUMAN_WAIT_TTL_MS);
    const refusal = await checkOpenLeaseTransition(tx, lease, data.expectedGeneration, "active", now);
    if (refusal) return refusal;
    const patch: Partial<typeof sessions.$inferInsert> = {
      state: "waiting_human",
      humanWaitUntil,
      expiresAt: new Date(Math.max(lease.expiresAt.getTime(), humanWaitUntil.getTime())),
    };
    if (data.pageFingerprint !== undefined) patch.pageFingerprint = data.pageFingerprint;
    const [updated] = await tx.update(sessions).set(patch).where(eq(sessions.id, lease.id)).returning();
    if (!updated) throw new Error("Browser session human-wait update returned nothing");
    return { ok: true, lease: toLease(updated) };
  });
}

export async function resumeBrowserSessionLease(
  db: Db,
  input: ResumeBrowserSessionLeaseInput,
): Promise<ResumeBrowserSessionLeaseResult> {
  const data = parseInput(resumeBrowserSessionLeaseSchema, input);
  return withLockedLease(
    db,
    { ...data, checkGovernance: true },
    async ({ tx, runner, profile, lease, gov }) => {
      const now = resolveNow(data.now);
      const requestedExpiresAt = addMs(now, data.ttlMs ?? DEFAULT_LEASE_TTL_MS);
      const refusal = await checkOpenLeaseTransition(
        tx,
        lease,
        data.expectedGeneration,
        "waiting_human",
        now,
      );
      if (refusal) return refusal;
      if (!isRunnerLive(runner)) return { ok: false, reason: "runner_unavailable" };
      if (profile.status !== "active") return { ok: false, reason: "profile_inactive" };
      const govRefusal = govRefusalReason(gov);
      if (govRefusal) return { ok: false, reason: govRefusal };
      const patch: Partial<typeof sessions.$inferInsert> = {
        state: "active",
        humanWaitUntil: null,
        expiresAt: new Date(Math.max(requestedExpiresAt.getTime(), lease.acquiredAt.getTime() + 1)),
        generation: lease.generation + 1,
      };
      if (data.pageFingerprint !== undefined) patch.pageFingerprint = data.pageFingerprint;
      const [updated] = await tx.update(sessions).set(patch).where(eq(sessions.id, lease.id)).returning();
      if (!updated) throw new Error("Browser session resume returned nothing");
      await tx
        .update(profiles)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(profileWhere(data.workspaceId, profile.id, data.sectorId));
      return { ok: true, lease: toLease(updated) };
    },
  );
}

export async function releaseBrowserSessionLease(
  db: Db,
  input: ReleaseBrowserSessionLeaseInput,
): Promise<ReleaseBrowserSessionLeaseResult> {
  const data = parseInput(releaseBrowserSessionLeaseSchema, input);
  return withLockedLease(db, data, async ({ tx, lease }) => {
    const now = resolveNow(data.now);
    if (lease.state === "released" || lease.state === "expired") {
      return { ok: true, lease: toLease(lease), releasedNow: false };
    }
    if (lease.generation !== data.expectedGeneration) {
      return { ok: false, reason: "stale_generation", lease: toLease(lease) };
    }
    const [updated] = await tx
      .update(sessions)
      .set({ state: "released", releasedAt: now })
      .where(eq(sessions.id, lease.id))
      .returning();
    if (!updated) throw new Error("Browser session release returned nothing");
    return { ok: true, lease: toLease(updated), releasedNow: true };
  });
}
