import type { ProcessRoutineTarget, Role, SectorMemberRole } from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import { canReadChannel } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound } from "../http";
import type { RoutineRow } from "./schemas";
import { storedTargetOf } from "./schemas";

const { members, sectorMembers, sectors, processes } = schema;
export async function memberRole(db: Db, workspaceId: string, userId: string): Promise<Role | null> {
  const [m] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return m?.role ?? null;
}

export async function sectorRole(
  db: Db,
  workspaceId: string,
  sectorId: string,
  userId: string,
): Promise<SectorMemberRole | null> {
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, userId),
      ),
    );
  return m?.role ?? null;
}

export async function readsSector(
  db: Db,
  workspaceId: string,
  userId: string,
  sectorId: string,
): Promise<boolean> {
  const role = await memberRole(db, workspaceId, userId);
  if (!role) return false;
  return can(role, "configure") || (await sectorRole(db, workspaceId, sectorId, userId)) !== null;
}

export async function sectorStop(
  db: Db,
  workspaceId: string,
  sectorId: string | null,
  { lock = false }: { lock?: boolean } = {},
): Promise<"sector_archived" | "sector_paused" | null> {
  if (!sectorId) return null;
  const query = db
    .select({ status: sectors.status, pausedAt: sectors.pausedAt, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)));
  const [sector] = lock ? await query.for("share") : await query;
  if (!sector || sector.archivedAt) return "sector_archived";
  return sector.status === "paused" || sector.pausedAt ? "sector_paused" : null;
}

export async function requireRoutineSector(
  db: Db,
  me: WorkspaceMember,
  sectorId: string,
  { allowArchived = false }: { allowArchived?: boolean } = {},
): Promise<void> {
  const [sector] = await db
    .select({ archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)));
  if (!sector || (sector.archivedAt && !allowArchived)) throw notFound("Sector not found");
  if (can(me.role, "configure")) return;
  if ((await sectorRole(db, me.workspaceId, sectorId, me.userId)) !== "lead")
    throw forbidden("Only the sector's lead or an admin can attach a routine to it");
}

export async function requireRoutineProcess(
  db: Db,
  workspaceId: string,
  userId: string,
  target: ProcessRoutineTarget,
  sectorId: string | null,
): Promise<void> {
  const [process] = await db
    .select({ sectorId: processes.sectorId, status: processes.status })
    .from(processes)
    .where(and(eq(processes.workspaceId, workspaceId), eq(processes.id, target.processId)));
  if (!process || process.status === "archived") throw notFound("Process not found");
  if (!(await readsSector(db, workspaceId, userId, process.sectorId))) throw notFound("Process not found");
  if (process.sectorId !== sectorId)
    throw new HttpError(
      400,
      "routine.process_sector",
      "A routine that starts a process belongs to the process's sector",
      { sectorId: process.sectorId },
    );
}

export async function canSeeRoutine(deps: AppDeps, me: WorkspaceMember, row: RoutineRow): Promise<boolean> {
  const target = storedTargetOf(row);
  if (
    row.createdBy === me.userId &&
    (!row.sectorId ||
      target.kind !== "process" ||
      (await readsSector(deps.db, me.workspaceId, me.userId, row.sectorId)))
  )
    return true;
  if (target.kind === "process")
    return (
      can(me.role, "configure") ||
      (!!row.sectorId && (await sectorRole(deps.db, me.workspaceId, row.sectorId, me.userId)) !== null)
    );
  if (target.kind === "channel")
    return canReadChannel(deps.db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      channelId: target.channelId,
    });
  return target.kind === "file" || target.kind === "debate";
}
