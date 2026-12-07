// Sectors: the parts of a workspace that own a monthly budget, grants on workspace resources, local policies and
// a kill switch. This module holds the service (CRUD, members, grants, pause and resume) and the two ports the
// rest of the server binds: the sector's budget (`SectorBudgetPort`) and its credentials (`SectorCredentialPort`).
//
// Who may do what: any workspace member reads; an admin creates, archives, deletes, sets the budget and the
// policy, and grants resources; a sector lead (or an admin) renames it, pauses and resumes it and manages its
// members.
//
// Deleting: the ledger, the wiki, memories, runs, gate decisions, domain events, decisions and process runs keep
// their sector (`ON DELETE RESTRICT`), so a sector with any of that history is archived, never deleted. One without
// history deletes cleanly: its members, grants and processes go with it, and the channels, routines, bases,
// approvals and desk bridges that pointed at it keep their workspace and lose only the sector.
import type {
  CredentialCandidate,
  Sector,
  SectorBudgetCheck,
  SectorBudgetPort,
  SectorBudgetStatus,
  SectorCredentialPort,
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
import { rankCredentials, serviceKey, stillPreferred } from "@vanr/engine/action-credential";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { slugify } from "@vanr/engine/text";
import { type BudgetScope, periodKey, type UsageLedger } from "@vanr/engine/usage";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { pgCode } from "./db-errors";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { reservedMicros } from "./usage-ledger";

const { sectors, sectorMembers, sectorGrants } = schema;

export type SectorRow = typeof sectors.$inferSelect;
type GrantRow = typeof sectorGrants.$inferSelect;

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toSector(row: SectorRow): Sector {
  return {
    id: row.id,
    archivedAt: iso(row.archivedAt),
    budgetPerMonthUsd: row.budgetPerMonthUsd,
    createdAt: row.createdAt.toISOString(),
    description: row.description,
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
export async function sectorIn(db: Db, workspaceId: string, sectorId: string): Promise<SectorRow | null> {
  const [row] = await db
    .select()
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)));
  return row ?? null;
}

const sectorNotFound = () => notFound("Sector not found");
const archived = () => conflict("sector.archived", "The sector is archived");

/** The row as saved now, when a conditional update changed nothing (someone else got there first). */
async function current(db: Db, sector: SectorRow): Promise<SectorRow> {
  const row = await sectorIn(db, sector.workspaceId, sector.id);
  if (!row) throw sectorNotFound();
  return row;
}

/** What the member may do on the sector. */
export interface SectorAccess {
  sector: SectorRow;
  /** Workspace admin or owner. */
  admin: boolean;
  /** The sector's lead, or an admin. */
  manage: boolean;
}

export async function sectorAccess(db: Db, me: WorkspaceMember, sectorId: string): Promise<SectorAccess> {
  const sector = await sectorIn(db, me.workspaceId, sectorId);
  if (!sector) throw sectorNotFound();
  const admin = can(me.role, "configure");
  if (admin) return { sector, admin, manage: true };
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(and(eq(sectorMembers.sectorId, sector.id), eq(sectorMembers.userId, me.userId)));
  return { sector, admin, manage: m?.role === "lead" };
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

/** Name and description: the lead's. Budget and policy: an admin's. */
export async function updateSector(db: Db, access: SectorAccess, patch: SectorPatch, at: Date) {
  const { sector } = access;
  if (!access.manage) throw forbidden();
  if ((patch.budgetPerMonthUsd !== undefined || patch.policy !== undefined) && !access.admin)
    throw forbidden("Only an admin sets a sector's budget and policy");
  if (sector.archivedAt) throw archived();
  const set: Partial<typeof sectors.$inferInsert> = { updatedAt: at };
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.budgetPerMonthUsd !== undefined) set.budgetPerMonthUsd = patch.budgetPerMonthUsd;
  if (patch.policy !== undefined) set.policy = patch.policy satisfies SectorPolicy;
  const [row] = await db
    .update(sectors)
    .set(set)
    .where(and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId)))
    .returning();
  return row ?? current(db, sector);
}

/** The kill switch. Pausing a paused sector keeps the first pause (its time, author and reason). */
export async function pauseSector(
  db: Db,
  access: SectorAccess,
  input: { by: string; reason: string | null; at: Date },
): Promise<SectorRow> {
  if (!access.manage) throw forbidden();
  const { sector } = access;
  if (sector.archivedAt) throw archived();
  const [row] = await db
    .update(sectors)
    .set({
      status: "paused",
      pausedAt: input.at,
      pausedBy: input.by,
      pausedReason: input.reason,
      updatedAt: input.at,
    })
    .where(
      and(
        eq(sectors.id, sector.id),
        eq(sectors.workspaceId, sector.workspaceId),
        eq(sectors.status, "active"),
      ),
    )
    .returning();
  return row ?? current(db, sector);
}

export async function resumeSector(db: Db, access: SectorAccess, at: Date): Promise<SectorRow> {
  if (!access.manage) throw forbidden();
  const { sector } = access;
  if (sector.archivedAt) throw archived();
  const [row] = await db
    .update(sectors)
    .set({ status: "active", pausedAt: null, pausedBy: null, pausedReason: null, updatedAt: at })
    .where(and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId)))
    .returning();
  return row ?? current(db, sector);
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
  return row ?? current(db, sector);
}

/** Deletes a sector with no history; one with history answers 409 and is to be archived instead. */
export async function deleteSector(db: Db, access: SectorAccess): Promise<void> {
  if (!access.admin) throw forbidden();
  const { sector } = access;
  try {
    await db
      .delete(sectors)
      .where(and(eq(sectors.id, sector.id), eq(sectors.workspaceId, sector.workspaceId)));
  } catch (err) {
    // RESTRICT (23001) from the history tables; NO ACTION (23503) from any FK a later migration adds.
    const code = pgCode(err);
    if (code === "23001" || code === "23503")
      throw conflict(
        "sector.has_history",
        "This sector has history (spend, runs, pages, memories or decisions): archive it instead",
      );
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
  if (sector.archivedAt) throw archived();
  const [member] = await db
    .select({ userId: schema.members.userId })
    .from(schema.members)
    .where(and(eq(schema.members.workspaceId, sector.workspaceId), eq(schema.members.userId, input.userId)));
  if (!member) throw notFound("Member not found");
  const [row] = await db
    .insert(sectorMembers)
    .values({
      workspaceId: sector.workspaceId,
      sectorId: sector.id,
      userId: input.userId,
      role: input.role,
      createdAt: input.at,
    })
    .onConflictDoUpdate({ target: [sectorMembers.sectorId, sectorMembers.userId], set: { role: input.role } })
    .returning();
  if (!row) throw new Error("sector member upsert returned nothing");
  return row;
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
 * agent's own account stays the agent's); a runner folder is `<runnerId>:<path>`, one of the runner's folders.
 */
async function grantable(db: Db, workspaceId: string, kind: SectorGrantKind, id: string): Promise<boolean> {
  const one = async (rows: Promise<unknown[]>) => (await rows).length > 0;
  switch (kind) {
    case "agent": {
      const t = schema.agents;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id), isNull(t.archivedAt))),
      );
    }
    case "connection": {
      const t = schema.connections;
      return one(
        db
          .select({ id: t.id })
          .from(t)
          .where(and(eq(t.workspaceId, workspaceId), eq(t.id, id), isNull(t.agentId), isNull(t.revokedAt))),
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
        .where(and(eq(t.workspaceId, workspaceId), eq(t.id, runnerId), isNull(t.revokedAt)));
      if (!runner) return false;
      return kind === "runner" || runner.access.folders.some((f) => f.path === id.slice(at + 1));
    }
  }
}

export async function grantToSector(
  db: Db,
  access: SectorAccess,
  input: { resourceKind: SectorGrantKind; resourceId: string; mode: SectorGrantMode; by: string; at: Date },
): Promise<GrantRow> {
  if (!access.admin) throw forbidden("Only an admin grants resources to a sector");
  const { sector } = access;
  if (sector.archivedAt) throw archived();
  if (!(await grantable(db, sector.workspaceId, input.resourceKind, input.resourceId)))
    throw notFound("Resource not found");
  try {
    const [row] = await db
      .insert(sectorGrants)
      .values({
        id: newId("sgr"),
        workspaceId: sector.workspaceId,
        sectorId: sector.id,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        mode: input.mode,
        createdBy: input.by,
        createdAt: input.at,
      })
      .returning();
    if (!row) throw new Error("sector grant insert returned nothing");
    return row;
  } catch (err) {
    if (pgCode(err) === "23505")
      throw conflict("sector.grant_exists", "The sector already has this resource; revoke it first");
    throw err;
  }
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

// ---- Budget port ----

/** The sector's month in the ledger. The spend comes from the ledger; the open reservations from Postgres. */
export function sectorBudget(db: Db, ledger: UsageLedger): SectorBudgetPort {
  const status = async (workspaceId: string, sectorId: string, at: Date): Promise<SectorBudgetStatus> => {
    const sector = await sectorIn(db, workspaceId, sectorId);
    if (!sector) throw sectorNotFound();
    const scope: BudgetScope = {
      kind: "sector",
      id: sector.id,
      limitUsd: sector.budgetPerMonthUsd ?? 0,
      period: "month",
    };
    const spentUsd = await ledger.spent(scope, at);
    const reservedUsd = (await reservedMicros(db, scope, at)) / 1_000_000;
    const limitUsd = sector.budgetPerMonthUsd;
    return {
      limitUsd,
      paused: sectorStopped(sector),
      period: periodKey(scope, at),
      remainingUsd: limitUsd === null ? null : Math.max(0, limitUsd - spentUsd - reservedUsd),
      reservedUsd,
      sectorId: sector.id,
      spentUsd,
    };
  };
  return {
    status: ({ workspaceId, sectorId, at }) => status(workspaceId, sectorId, at),
    async check({ workspaceId, sectorId, estimateUsd, at }): Promise<SectorBudgetCheck> {
      const s = await status(workspaceId, sectorId, at);
      if (s.paused) return { ok: false, reason: "paused", status: s };
      if (s.limitUsd !== null && s.spentUsd + s.reservedUsd + estimateUsd > s.limitUsd)
        return { ok: false, reason: "budget", status: s };
      return { ok: true, status: s };
    },
  };
}

// ---- Credential port ----

/**
 * Connector credentials by precedence (P10). With a sector: the workspace accounts granted to it (`use` or `write`),
 * then the agent's own, then the workspace's. Without one: the agent's own, then the workspace's, as before sectors.
 * Strict: a sector of another workspace, a paused or archived one, an agent of another workspace or archived, and
 * an agent the sector was not granted all get no credential, so a continuation queued before any of those changes
 * fails its revalidation.
 */
export function sectorCredentials(db: Db): SectorCredentialPort {
  const candidates = async (input: {
    workspaceId: string;
    sectorId: string | null;
    agentId: string | null;
    service: string;
  }) => {
    const { workspaceId, sectorId, agentId } = input;
    let granted = new Set<string>();
    if (sectorId !== null) {
      const sector = await sectorIn(db, workspaceId, sectorId);
      if (!sector || sectorStopped(sector)) return [];
      const grants = await db
        .select({ kind: sectorGrants.resourceKind, id: sectorGrants.resourceId })
        .from(sectorGrants)
        .where(
          and(
            eq(sectorGrants.workspaceId, workspaceId),
            eq(sectorGrants.sectorId, sectorId),
            isNull(sectorGrants.revokedAt),
            inArray(sectorGrants.mode, ["use", "write"]),
            inArray(sectorGrants.resourceKind, ["agent", "connection"]),
          ),
        );
      if (agentId !== null && !grants.some((g) => g.kind === "agent" && g.id === agentId)) return [];
      granted = new Set(grants.filter((g) => g.kind === "connection").map((g) => g.id));
    }
    if (agentId !== null) {
      const t = schema.agents;
      const [agent] = await db
        .select({ id: t.id })
        .from(t)
        .where(and(eq(t.workspaceId, workspaceId), eq(t.id, agentId), isNull(t.archivedAt)));
      if (!agent) return [];
    }
    const c = schema.connections;
    const rows = await db
      .select()
      .from(c)
      .where(and(eq(c.workspaceId, workspaceId), eq(c.status, "active"), isNull(c.revokedAt)))
      .orderBy(asc(c.createdAt), asc(c.id));
    const forService = rows
      .filter((r) => serviceKey(r) === input.service)
      .map((r) => ({ ...r, sectorGranted: granted.has(r.id) }));
    return rankCredentials(forService, { agentId, sectorId }).map(
      (r): CredentialCandidate => ({
        id: r.id,
        kind: "connection",
        label: r.label,
        owner: r.tier,
        service: input.service,
      }),
    );
  };
  return {
    candidates,
    async revalidate({ workspaceId, sectorId, agentId, credential }) {
      if (credential.kind !== "connection") return false;
      const ranked = await candidates({ workspaceId, sectorId, agentId, service: credential.service });
      return stillPreferred(
        ranked.map((r) => ({ id: r.id, tier: r.owner })),
        { id: credential.id, tier: credential.owner },
      );
    },
  };
}
