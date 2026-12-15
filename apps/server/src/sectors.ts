// Sectors: the parts of a workspace that own a monthly budget, grants on workspace resources, local policies and
// a kill switch. This module holds the service (CRUD, members, grants, pause and resume) and the two ports the
// rest of the server binds: the sector's budget (`SectorBudgetPort`) and its credentials (`SectorCredentialPort`).
//
// Who may do what: any workspace member reads; an admin creates, archives, deletes, sets the budget and the
// policy, and grants resources; a sector lead (or an admin) renames it, pauses and resumes it and manages its
// members. Money (the cap, the spend, the holds) is only for whoever has `view_usage`, as for agents.
//
// Deleting: the ledger, the wiki, memories, runs, routines, integration usage, gate decisions, domain events,
// decisions and process runs keep their sector (`ON DELETE RESTRICT`), and so do its processes and a model call in
// flight, so a sector with any of that is archived, never deleted. One without deletes cleanly: its members, grants,
// runner secrets, network requests, secret prompts and browser interventions go with it, and the channels, bases,
// approvals and desk bridges that pointed at it keep their workspace and lose only the sector. An archived
// sector takes no more edits, members or grants; removing a member or revoking a grant still works.
import type {
  CredentialCandidate,
  Sector,
  SectorBudgetCheck,
  SectorBudgetPort,
  SectorBudgetStatus,
  SectorCredentialPort,
  SectorExecutionProfile,
  SectorGrant,
  SectorGrantKind,
  SectorGrantMode,
  SectorInput,
  SectorMember,
  SectorMemberRole,
  SectorPatch,
  SectorPolicy,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { rankCredentials, serviceKey } from "@vanr/engine/action-credential";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { slugify } from "@vanr/engine/text";
import { type BudgetScope, periodKey } from "@vanr/engine/usage";
import { and, asc, eq, gt, gte, inArray, isNull, lt, ne, type SQL, sql } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { pgCode } from "./db-errors";
import { conflict, forbidden, HttpError, notFound } from "./http";
import {
  activeConnections,
  agentConnections,
  grantsOf as agentGrantsOf,
  allowance,
} from "./integrations/access";
import { estimateMicros, sectorMonth } from "./usage-ledger";

const { sectors, sectorMembers, sectorGrants, usageLines, usageReservations, usageReservationScopes } =
  schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type SectorRow = typeof sectors.$inferSelect;
type GrantRow = typeof sectorGrants.$inferSelect;

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** `money`: whoever may `view_usage`; for anyone else the cap reads as null, like an agent's budget. */
export function toSector(row: SectorRow, money: boolean): Sector {
  return {
    id: row.id,
    archivedAt: iso(row.archivedAt),
    budgetPerMonthUsd: money ? row.budgetPerMonthUsd : null,
    createdAt: row.createdAt.toISOString(),
    description: row.description,
    executionProfile: row.executionProfile,
    name: row.name,
    pausedAt: iso(row.pausedAt),
    pausedReason: row.pausedReason,
    policy: row.policy,
    slug: row.slug,
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toSectorMember(row: typeof sectorMembers.$inferSelect): SectorMember {
  return {
    createdAt: row.createdAt.toISOString(),
    role: row.role,
    sectorId: row.sectorId,
    userId: row.userId,
  };
}

export function toSectorGrant(row: GrantRow): SectorGrant {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    mode: row.mode,
    policy: row.policy,
    resourceId: row.resourceId,
    resourceKind: row.resourceKind,
    revokedAt: iso(row.revokedAt),
    sectorId: row.sectorId,
  };
}

/** The sector's ledger scope, or null when it has no monthly cap. */
export function sectorScope(row: Pick<SectorRow, "id" | "budgetPerMonthUsd">): BudgetScope | null {
  if (row.budgetPerMonthUsd === null) return null;
  return { kind: "sector", id: row.id, limitUsd: row.budgetPerMonthUsd, period: "month" };
}

/** A paused or archived sector runs nothing: the kill switch. */
export const sectorStopped = (row: Pick<SectorRow, "status" | "archivedAt">) =>
  row.status === "paused" || row.archivedAt !== null;

// ---- Reading ----

export async function sectorsOf(
  db: Db,
  workspaceId: string,
  opts: { archived?: boolean } = {},
): Promise<SectorRow[]> {
  return db
    .select()
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), opts.archived ? undefined : isNull(sectors.archivedAt)))
    .orderBy(asc(sectors.name), asc(sectors.id));
}

/** The sector, only inside its workspace: another workspace's sector does not exist for the caller. */
export async function sectorIn(
  db: Db | Tx,
  workspaceId: string,
  sectorId: string,
): Promise<SectorRow | null> {
  const [row] = await db
    .select()
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)));
  return row ?? null;
}

const sectorNotFound = () => notFound("Sector not found");
const archived = () => conflict("sector.archived", "The sector is archived");

const hasHistory = () =>
  conflict(
    "sector.has_history",
    "This sector has history (spend, runs, routines, processes, pages, memories or decisions): archive it instead",
  );

/**
 * Updates the sector only while it is live: the archive check is part of the write, so an archive that committed
 * after the caller read the sector wins (409). When `set` is a function, it runs inside a transaction with the
 * sector row locked (`FOR NO KEY UPDATE`) so partial JSON writes merge against the committed row atomically.
 * When nothing changed for another reason (`extra`), the row as saved.
 */
async function updateLive(
  db: Db,
  sector: SectorRow,
  set:
    | Partial<typeof sectors.$inferInsert>
    | ((tx: Tx, live: SectorRow) => Promise<Partial<typeof sectors.$inferInsert>>),
  extra?: SQL,
): Promise<SectorRow> {
  const where = and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId));
  if (typeof set === "function") {
    return db.transaction(async (tx) => {
      const [live] = await tx.select().from(sectors).where(where).for("no key update");
      if (!live) throw sectorNotFound();
      if (live.archivedAt) throw archived();
      const values = await set(tx, live);
      const [row] = await tx
        .update(sectors)
        .set(values)
        .where(and(where, isNull(sectors.archivedAt), extra))
        .returning();
      if (row) return row;
      const now = await sectorIn(tx, sector.workspaceId, sector.id);
      if (!now) throw sectorNotFound();
      if (now.archivedAt) throw archived();
      return now;
    });
  }
  const [row] = await db
    .update(sectors)
    .set(set)
    .where(and(where, isNull(sectors.archivedAt), extra))
    .returning();
  if (row) return row;
  const now = await sectorIn(db, sector.workspaceId, sector.id);
  if (!now) throw sectorNotFound();
  if (now.archivedAt) throw archived();
  return now;
}

/** Runs `write` with the sector's row share-locked and live: an archive waits for it, or it sees the archive. */
async function inLiveSector<T>(db: Db, sector: SectorRow, write: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ archivedAt: sectors.archivedAt })
      .from(sectors)
      .where(and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId)))
      .for("share");
    if (!row) throw sectorNotFound();
    if (row.archivedAt) throw archived();
    return write(tx);
  });
}

/** What the member may do on the sector. */
export interface SectorAccess {
  sector: SectorRow;
  /** Workspace admin or owner. */
  admin: boolean;
  /** A member or lead of the sector, or an admin. */
  member: boolean;
  /** The sector's lead, or an admin. */
  manage: boolean;
}

export async function sectorAccess(db: Db, me: WorkspaceMember, sectorId: string): Promise<SectorAccess> {
  const sector = await sectorIn(db, me.workspaceId, sectorId);
  if (!sector) throw sectorNotFound();
  const admin = can(me.role, "configure");
  if (admin) return { sector, admin, member: true, manage: true };
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(and(eq(sectorMembers.sectorId, sector.id), eq(sectorMembers.userId, me.userId)));
  return { sector, admin, member: m !== undefined, manage: m?.role === "lead" };
}

// ---- Writing ----

function slugFor(input: { name: string; slug?: string }): string {
  if (input.slug !== undefined) {
    if (!SLUG_RE.test(input.slug))
      throw new HttpError(400, "sector.bad_slug", "Use lowercase letters, digits and dashes for the slug");
    return input.slug;
  }
  return slugify(input.name).slice(0, 63).replace(/-+$/, "") || "sector";
}

const slugTaken = (slug: string) =>
  conflict("sector.slug_taken", "Another sector of the workspace has this slug", { slug });

export async function createSector(
  db: Db,
  input: SectorInput & { workspaceId: string; by: string; at: Date },
): Promise<SectorRow> {
  const slug = slugFor(input);
  try {
    const [row] = await db
      .insert(sectors)
      .values({
        id: newId("sec"),
        workspaceId: input.workspaceId,
        name: input.name,
        slug,
        description: input.description ?? "",
        budgetPerMonthUsd: input.budgetPerMonthUsd ?? null,
        policy: input.policy ?? {},
        executionProfile: await nextProfile(db, null, {}, input.executionProfile ?? {}),
        createdBy: input.by,
        createdAt: input.at,
        updatedAt: input.at,
      })
      .returning();
    if (!row) throw new Error("sector insert returned nothing");
    return row;
  } catch (err) {
    if (pgCode(err) === "23505") throw slugTaken(slug);
    throw err;
  }
}

/**
 * The execution profile a write leaves. Model, fast model, effort and token cap are replaced as sent. The credential,
 * runner and concurrency limit are an admin's: one left out keeps the current one, null clears it, and a credential or
 * runner set must be live and granted to the sector for use (`sectorUses`), or the write is refused (fail closed). A
 * new sector holds no grants yet, so it starts with no credential or runner. The run checks the credential's grant
 * again, so a later revoke still stops it.
 */
async function nextProfile(
  db: Db | Tx,
  access: Pick<SectorAccess, "sector" | "admin"> | null,
  current: SectorExecutionProfile,
  asked: SectorExecutionProfile,
): Promise<SectorExecutionProfile> {
  const { credentialId, runnerId, maxConcurrency, ...rest } = asked;
  if (
    (credentialId !== undefined || runnerId !== undefined || maxConcurrency !== undefined) &&
    access?.admin === false
  )
    throw forbidden("Only an admin sets a sector's credential, runner and concurrency limit");
  const granted = async (kind: "credential" | "runner", id: string) => {
    const sector = access?.sector;
    if (sector && (await sectorUses(db, sector, kind, id))) return;
    throw new HttpError(400, "sector.not_granted", `Grant the ${kind} to the sector for use first`, {
      field: `${kind}Id`,
    });
  };
  if (credentialId) await granted("credential", credentialId);
  if (runnerId) await granted("runner", runnerId);
  const next: SectorExecutionProfile = { ...rest };
  const credential = credentialId === undefined ? current.credentialId : credentialId;
  const runner = runnerId === undefined ? current.runnerId : runnerId;
  const concurrency = maxConcurrency === undefined ? current.maxConcurrency : maxConcurrency;
  if (credential) next.credentialId = credential;
  if (runner) next.runnerId = runner;
  if (concurrency != null) next.maxConcurrency = concurrency;
  return next;
}

/**
 * Name, description and the profile's model, effort and tokens: the lead's. Budget, policy and the profile's
 * credential, runner and concurrency limit: an admin's.
 */
export async function updateSector(db: Db, access: SectorAccess, patch: SectorPatch, at: Date) {
  const { sector } = access;
  if (!access.manage) throw forbidden();
  if ((patch.budgetPerMonthUsd !== undefined || patch.policy !== undefined) && !access.admin)
    throw forbidden("Only an admin sets a sector's budget and policy");
  const set: Partial<typeof sectors.$inferInsert> = { updatedAt: at };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.budgetPerMonthUsd !== undefined) set.budgetPerMonthUsd = patch.budgetPerMonthUsd;
  if (patch.policy !== undefined) set.policy = patch.policy satisfies SectorPolicy;
  const profile = patch.executionProfile;
  if (profile === undefined) return updateLive(db, sector, set);
  if (
    (profile.credentialId !== undefined ||
      profile.runnerId !== undefined ||
      profile.maxConcurrency !== undefined) &&
    !access.admin
  )
    throw forbidden("Only an admin sets a sector's credential, runner and concurrency limit");
  return updateLive(db, sector, async (tx, live) => ({
    ...set,
    executionProfile: await nextProfile(tx, { ...access, sector: live }, live.executionProfile, profile),
  }));
}

/** The kill switch. Pausing a paused sector keeps the first pause (its time, author and reason). */
export async function pauseSector(
  db: Db,
  access: SectorAccess,
  input: { by: string; reason: string | null; at: Date },
): Promise<SectorRow> {
  if (!access.manage) throw forbidden();
  const set = {
    status: "paused" as const,
    pausedAt: input.at,
    pausedBy: input.by,
    pausedReason: input.reason,
    updatedAt: input.at,
  };
  return updateLive(db, access.sector, set, eq(sectors.status, "active"));
}

export async function resumeSector(db: Db, access: SectorAccess, at: Date): Promise<SectorRow> {
  if (!access.manage) throw forbidden();
  const set = {
    status: "active" as const,
    pausedAt: null,
    pausedBy: null,
    pausedReason: null,
    updatedAt: at,
  };
  return updateLive(db, access.sector, set);
}

/** Archiving always works and keeps the history. Archiving again keeps the first time. */
export async function archiveSector(db: Db, access: SectorAccess, at: Date): Promise<SectorRow> {
  if (!access.admin) throw forbidden();
  const { sector } = access;
  if (sector.archivedAt) return sector;
  const [row] = await db
    .update(sectors)
    .set({ archivedAt: at, updatedAt: at })
    .where(
      and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId), isNull(sectors.archivedAt)),
    )
    .returning();
  if (row) return row;
  const now = await sectorIn(db, sector.workspaceId, sector.id);
  if (!now) throw sectorNotFound();
  return now;
}

/**
 * Deletes a sector with no history. With the row locked first (the order `reserve` takes it in, `FOR SHARE`), a
 * reservation either committed and shows here as open, or waits and then finds no sector. An open reservation, even
 * an expired one (a late settle still writes its lines), answers 409 `sector.in_use`; processes, drafts included,
 * and any RESTRICT history answer 409 `sector.has_history`.
 */
export async function deleteSector(db: Db, access: SectorAccess): Promise<void> {
  if (!access.admin) throw forbidden();
  const { sector } = access;
  const where = and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId));
  const { usageReservations: res, usageReservationScopes: resScopes, processes } = schema;
  try {
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ id: sectors.id }).from(sectors).where(where).for("update");
      if (!row) throw sectorNotFound();
      const [open] = await tx
        .select({ id: res.id })
        .from(resScopes)
        .innerJoin(res, eq(res.id, resScopes.reservationId))
        .where(and(eq(resScopes.scope, `sector:${sector.id}`), eq(res.status, "open")))
        .limit(1);
      if (open)
        throw conflict(
          "sector.in_use",
          "A model call of this sector is in flight: archive it or try again later",
        );
      const [process] = await tx
        .select({ id: processes.id })
        .from(processes)
        .where(and(eq(processes.workspaceId, sector.workspaceId), eq(processes.sectorId, sector.id)))
        .limit(1);
      if (process) throw hasHistory();
      await tx.delete(sectors).where(where);
    });
  } catch (err) {
    // RESTRICT (23001) from the history tables; NO ACTION (23503) from any FK a later migration adds.
    const code = pgCode(err);
    if (code === "23001" || code === "23503") throw hasHistory();
    throw err;
  }
}

// ---- Members ----

export async function membersOf(db: Db, sector: SectorRow) {
  return db
    .select()
    .from(sectorMembers)
    .where(and(eq(sectorMembers.workspaceId, sector.workspaceId), eq(sectorMembers.sectorId, sector.id)))
    .orderBy(asc(sectorMembers.createdAt), asc(sectorMembers.userId));
}

/** Adds the person or changes their role. Only a member of the sector's workspace can join it. */
export async function setSectorMember(
  db: Db,
  access: SectorAccess,
  input: { userId: string; role: SectorMemberRole; at: Date },
) {
  if (!access.manage) throw forbidden();
  const { sector } = access;
  return inLiveSector(db, sector, async (tx) => {
    const [member] = await tx
      .select({ userId: schema.members.userId })
      .from(schema.members)
      .where(
        and(eq(schema.members.workspaceId, sector.workspaceId), eq(schema.members.userId, input.userId)),
      );
    if (!member) throw notFound("Member not found");
    const [row] = await tx
      .insert(sectorMembers)
      .values({
        workspaceId: sector.workspaceId,
        sectorId: sector.id,
        userId: input.userId,
        role: input.role,
        createdAt: input.at,
      })
      .onConflictDoUpdate({
        target: [sectorMembers.sectorId, sectorMembers.userId],
        set: { role: input.role },
      })
      .returning();
    if (!row) throw new Error("sector member upsert returned nothing");
    return row;
  });
}

export async function removeSectorMember(db: Db, access: SectorAccess, userId: string): Promise<void> {
  if (!access.manage) throw forbidden();
  const { sector } = access;
  const gone = await db
    .delete(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, sector.workspaceId),
        eq(sectorMembers.sectorId, sector.id),
        eq(sectorMembers.userId, userId),
      ),
    )
    .returning({ userId: sectorMembers.userId });
  if (gone.length === 0) throw notFound("Member not found");
}

// ---- Grants ----

export async function grantsOf(db: Db, sector: SectorRow, opts: { revoked?: boolean } = {}) {
  return db
    .select()
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, sector.workspaceId),
        eq(sectorGrants.sectorId, sector.id),
        opts.revoked ? undefined : isNull(sectorGrants.revokedAt),
      ),
    )
    .orderBy(asc(sectorGrants.createdAt), asc(sectorGrants.id));
}

/**
 * Whether the resource exists in the workspace and can be granted. A connection must be a workspace account (an
 * agent's own account stays the agent's); a data source is an external SQL database; a runner folder is
 * `<runnerId>:<path>`, one of the runner's folders.
 */
async function grantable(
  db: Db | Tx,
  workspaceId: string,
  kind: SectorGrantKind,
  id: string,
): Promise<boolean> {
  const one = async (rows: Promise<unknown[]>) => (await rows).length > 0;
  switch (kind) {
    case "connection": {
      const t = schema.connections;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(
            and(
              eq(t.workspaceId, workspaceId),
              eq(t.id, id),
              isNull(t.agentId),
              isNull(t.revokedAt),
              // The wiki's own sync account is internal, as on the connectors page.
              ne(t.connector, "wiki_git"),
            ),
          ),
      );
    }
    case "credential": {
      const t = schema.credentials;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id), isNull(t.revokedAt))),
      );
    }
    case "data_source": {
      const t = schema.dataSources;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id))),
      );
    }
    case "database": {
      const t = schema.dbDatabases;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id))),
      );
    }
    case "mail_connection": {
      const t = schema.mailConnections;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id))),
      );
    }
    case "runner":
    case "runner_folder": {
      const at = id.indexOf(":");
      const runnerId = kind === "runner" ? id : at > 0 ? id.slice(0, at) : "";
      const t = schema.runners;
      const [runner] = await db
        .select({ access: t.access })
        .from(t)
        .where(
          and(eq(t.workspaceId, workspaceId), eq(t.id, runnerId), isNull(t.revokedAt), isNull(t.removedAt)),
        );
      if (!runner) return false;
      return kind === "runner" || runner.access.folders.some((f) => f.path === id.slice(at + 1));
    }
  }
}

export async function grantToSector(
  db: Db,
  access: SectorAccess,
  input: {
    resourceKind: SectorGrantKind;
    resourceId: string;
    mode: SectorGrantMode;
    policy?: Record<string, unknown>;
    by: string;
    at: Date;
  },
): Promise<GrantRow> {
  if (!access.admin) throw forbidden("Only an admin grants resources to a sector");
  const { sector } = access;
  try {
    return await inLiveSector(db, sector, async (tx) => {
      if (!(await grantable(tx, sector.workspaceId, input.resourceKind, input.resourceId)))
        throw notFound("Resource not found");
      const [row] = await tx
        .insert(sectorGrants)
        .values({
          id: newId("sgr"),
          workspaceId: sector.workspaceId,
          sectorId: sector.id,
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
          mode: input.mode,
          policy: input.policy ?? {},
          createdBy: input.by,
          createdAt: input.at,
        })
        .returning();
      if (!row) throw new Error("sector grant insert returned nothing");
      return row;
    });
  } catch (err) {
    if (pgCode(err) === "23505")
      throw conflict("sector.grant_exists", "The sector already has this resource; revoke it first");
    throw err;
  }
}

/** A live grant's limits, replaced as sent: an admin's, like the grant itself. */
export async function setSectorGrantPolicy(
  db: Db,
  access: SectorAccess,
  input: { grantId: string; policy: Record<string, unknown> },
): Promise<GrantRow> {
  if (!access.admin) throw forbidden("Only an admin sets a sector grant's limits");
  const { sector } = access;
  return inLiveSector(db, sector, async (tx) => {
    const [row] = await tx
      .update(sectorGrants)
      .set({ policy: input.policy })
      .where(
        and(
          eq(sectorGrants.id, input.grantId),
          eq(sectorGrants.workspaceId, sector.workspaceId),
          eq(sectorGrants.sectorId, sector.id),
          isNull(sectorGrants.revokedAt),
        ),
      )
      .returning();
    if (!row) throw notFound("Grant not found");
    return row;
  });
}

export async function revokeSectorGrant(
  db: Db,
  access: SectorAccess,
  input: { grantId: string; by: string; at: Date },
): Promise<GrantRow> {
  if (!access.admin) throw forbidden("Only an admin revokes a sector's grants");
  const { sector } = access;
  const where = and(
    eq(sectorGrants.id, input.grantId),
    eq(sectorGrants.workspaceId, sector.workspaceId),
    eq(sectorGrants.sectorId, sector.id),
  );
  const [row] = await db
    .update(sectorGrants)
    .set({ revokedAt: input.at, revokedBy: input.by })
    .where(and(where, isNull(sectorGrants.revokedAt)))
    .returning();
  if (row) return row;
  const [already] = await db.select().from(sectorGrants).where(where);
  if (!already) throw notFound("Grant not found");
  return already;
}

/**
 * Whether the sector holds a live grant on the resource that lets it use it (`use` or `write`; `read` doesn't run a
 * key or a runner). The execution profile's credential and runner are checked with this on every write of the profile
 * and on every use, so a revoked grant stops the sector at once.
 */
export async function sectorUses(
  db: Db | Tx,
  sector: Pick<SectorRow, "id" | "workspaceId">,
  kind: "credential" | "runner",
  resourceId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, sector.workspaceId),
        eq(sectorGrants.sectorId, sector.id),
        eq(sectorGrants.resourceKind, kind),
        eq(sectorGrants.resourceId, resourceId),
        isNull(sectorGrants.revokedAt),
        inArray(sectorGrants.mode, ["use", "write"]),
      ),
    )
    .limit(1);
  // The grant outlives a purged key or a removed runner: the resource must still be live.
  return row !== undefined && (await grantable(db, sector.workspaceId, kind, resourceId));
}

// ---- Budget port ----

export interface BatchSectorBudgetPort extends SectorBudgetPort {
  statuses?(input: {
    workspaceId: string;
    sectorIds: readonly string[];
    at: Date;
  }): Promise<Map<string, SectorBudgetStatus>>;
}

const toBudgetStatus = (
  sector: Pick<SectorRow, "id" | "status" | "archivedAt" | "budgetPerMonthUsd">,
  spent: number,
  reserved: number,
  period: string,
): { status: SectorBudgetStatus; used: number; limit: number | null } => {
  const limit = sector.budgetPerMonthUsd === null ? null : Math.round(sector.budgetPerMonthUsd * 1_000_000);
  return {
    status: {
      limitUsd: sector.budgetPerMonthUsd,
      paused: sectorStopped(sector),
      period,
      remainingUsd: limit === null ? null : Math.max(0, limit - spent - reserved) / 1_000_000,
      reservedUsd: reserved / 1_000_000,
      sectorId: sector.id,
      spentUsd: spent / 1_000_000,
    },
    used: spent + reserved,
    limit,
  };
};

/**
 * The sector's month: spend and holds read in one statement (one snapshot, so a settle in between never shows the
 * same money as neither), compared in whole micros the way `reserve` compares them.
 */
export function sectorBudget(db: Db): BatchSectorBudgetPort {
  const month = async (workspaceId: string, sectorId: string, at: Date) => {
    const sector = await sectorIn(db, workspaceId, sectorId);
    if (!sector) throw sectorNotFound();
    const { spent, reserved } = await sectorMonth(db, sector.id, at);
    return toBudgetStatus(sector, spent, reserved, periodKey({ period: "month" }, at));
  };
  return {
    status: async ({ workspaceId, sectorId, at }) => (await month(workspaceId, sectorId, at)).status,
    async statuses({ workspaceId, sectorIds, at }): Promise<Map<string, SectorBudgetStatus>> {
      const ids = [...new Set(sectorIds)];
      if (ids.length === 0) return new Map();
      const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
      const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
      const scopes = ids.map((id) => `sector:${id}`);
      const spent = db
        .select({
          sectorId: usageLines.sectorId,
          total: sql<number | string | null>`sum(${usageLines.costMicros})`.as("spent_micros"),
        })
        .from(usageLines)
        .where(and(inArray(usageLines.sectorId, ids), gte(usageLines.at, start), lt(usageLines.at, end)))
        .groupBy(usageLines.sectorId)
        .as("spent");
      const reserved = db
        .select({
          scope: usageReservationScopes.scope,
          total: sql<number | string | null>`sum(${usageReservations.estimateMicros})`.as("reserved_micros"),
        })
        .from(usageReservationScopes)
        .innerJoin(usageReservations, eq(usageReservations.id, usageReservationScopes.reservationId))
        .where(
          and(
            inArray(usageReservationScopes.scope, scopes),
            eq(usageReservations.status, "open"),
            gt(usageReservations.expiresAt, at),
          ),
        )
        .groupBy(usageReservationScopes.scope)
        .as("reserved");
      const rows = await db
        .select({
          id: sectors.id,
          status: sectors.status,
          archivedAt: sectors.archivedAt,
          budgetPerMonthUsd: sectors.budgetPerMonthUsd,
          spent: spent.total,
          reserved: reserved.total,
        })
        .from(sectors)
        .leftJoin(spent, eq(spent.sectorId, sectors.id))
        .leftJoin(reserved, eq(reserved.scope, sql`'sector:' || ${sectors.id}`))
        .where(and(eq(sectors.workspaceId, workspaceId), inArray(sectors.id, ids)));
      const period = periodKey({ period: "month" }, at);
      const out = new Map<string, SectorBudgetStatus>();
      for (const sector of rows) {
        out.set(
          sector.id,
          toBudgetStatus(sector, Number(sector.spent ?? 0), Number(sector.reserved ?? 0), period).status,
        );
      }
      return out;
    },
    async check({ workspaceId, sectorId, estimateUsd, at }): Promise<SectorBudgetCheck> {
      if (!Number.isFinite(estimateUsd) || estimateUsd < 0)
        throw new RangeError(`estimateUsd must be a finite number of at least 0 (got ${estimateUsd})`);
      const { status, used, limit } = await month(workspaceId, sectorId, at);
      if (status.paused) return { ok: false, reason: "paused", status };
      if (limit !== null && used + estimateMicros(estimateUsd) > limit)
        return { ok: false, reason: "budget", status };
      return { ok: true, status };
    },
  };
}

// ---- Credential port ----

/**
 * Connector credentials by precedence (P10), on the connector boundary's own sets (`integrations/access.ts`): the
 * workspace's accounts without the wiki's internal one, and the agent's own. The identity comes first and hides the
 * others for the service, as `credentialsFor` does: with a sector, its granted accounts (`read`, `use` or `write`;
 * `use`/`write` rank ahead of `read` inside the sector tier, and a sector `read` grant still hides an agent's own
 * write account under the most-specific-identity rule), else the agent's own, else the workspace's; without one,
 * the agent's own, else the workspace's. Then whether it can act: the account active (one needing a new sign-in
 * hides the others and yields nothing), and a workspace account granted to the agent (`agent_grants`); without an
 * agent, only a sector's account can act.
 *
 * Strict: a sector of another workspace, a paused or archived one, an agent of another workspace or archived, and an
 * agent asking with a sector all get none, so a continuation queued before any of those changes fails its
 * revalidation, which runs the same lookup.
 */
export function sectorCredentials(db: Db): SectorCredentialPort {
  const candidates = async (input: {
    workspaceId: string;
    sectorId: string | null;
    agentId: string | null;
    service: string;
  }): Promise<CredentialCandidate[]> => {
    const { workspaceId, sectorId, agentId } = input;
    let granted = new Map<string, SectorGrantMode>();
    if (sectorId !== null) {
      // A sector runs on itself: no agent works with its accounts.
      if (agentId !== null) return [];
      const sector = await sectorIn(db, workspaceId, sectorId);
      if (!sector || sectorStopped(sector)) return [];
      const grants = await db
        .select({ id: sectorGrants.resourceId, mode: sectorGrants.mode })
        .from(sectorGrants)
        .where(
          and(
            eq(sectorGrants.workspaceId, workspaceId),
            eq(sectorGrants.sectorId, sectorId),
            isNull(sectorGrants.revokedAt),
            eq(sectorGrants.resourceKind, "connection"),
          ),
        );
      granted = new Map(grants.map((g) => [g.id, g.mode]));
    }
    let allow: ReturnType<typeof allowance> | null = null;
    if (agentId !== null) {
      const t = schema.agents;
      const [agent] = await db
        .select({ id: t.id })
        .from(t)
        .where(and(eq(t.workspaceId, workspaceId), eq(t.id, agentId), isNull(t.archivedAt)));
      if (!agent) return [];
      allow = allowance(await agentGrantsOf(db, agentId));
    }
    const rows = [
      ...(await activeConnections(db, workspaceId)),
      ...(agentId === null ? [] : await agentConnections(db, agentId)),
    ]
      .filter(
        (r) => r.workspaceId === workspaceId && r.status !== "pending" && serviceKey(r) === input.service,
      )
      .map((r) => ({ ...r, sectorGranted: granted.has(r.id) }));
    return rankCredentials(rows, { agentId, sectorId })
      .filter((r) => r.status === "active" && (r.tier !== "workspace" || !!allow?.connection(r)))
      .sort((a, b) =>
        a.tier === "sector" && b.tier === "sector"
          ? Number(granted.get(a.id) === "read") - Number(granted.get(b.id) === "read")
          : 0,
      )
      .map((r) => {
        const mode = r.tier === "sector" ? granted.get(r.id) : undefined;
        return {
          id: r.id,
          kind: "connection",
          label: r.label,
          ...(mode ? { mode } : {}),
          owner: r.tier,
          service: input.service,
        };
      });
  };
  return {
    candidates,
    async revalidate({ workspaceId, sectorId, agentId, credential }) {
      if (credential.kind !== "connection") return false;
      const now = await candidates({ workspaceId, sectorId, agentId, service: credential.service });
      return now.some(
        (c) =>
          c.id === credential.id &&
          c.owner === credential.owner &&
          (!credential.mode || c.mode === credential.mode),
      );
    },
  };
}
