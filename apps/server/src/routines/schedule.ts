import type { RecurrenceRule, RoutineTrigger, SectorMemberRole } from "@vanr/contract";
import { can } from "@vanr/contract";
import { occurrences } from "@vanr/core/recurrence";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { readableChannelsSql } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { readableRuns } from "../run-access";
import type { RoutineRow, StoredTarget } from "./schemas";
import { hasWebhook, timedTrigger, triggersOf } from "./schemas";
import { sectorRole } from "./sectors";

const { channels, channelMemberships, sectorMembers, runs, routineExecutions } = schema;
export function nextRunFor(trigger: RoutineTrigger, after: Date, anchor?: Date): Date | null {
  if (trigger.kind === "schedule") {
    const from = anchor ?? after;
    return (
      occurrences(seriesRule(trigger.rule, from), {
        from: new Date(after.getTime() + 1),
        limit: 1,
        anchor: from,
      })[0] ?? null
    );
  }
  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    return at > after ? at : null;
  }
  return null;
}

export function seriesRule(rule: RecurrenceRule, anchor: Date): RecurrenceRule {
  if (!rule.count || rule.start) return rule;
  const first = occurrences(rule, { from: anchor, limit: 1, anchor })[0];
  return first?.getTime() === anchor.getTime() ? { ...rule, count: rule.count + 1 } : rule;
}

export const anchorOf = (row: Pick<RoutineRow, "createdAt" | "scheduleFrom">) =>
  row.scheduleFrom ?? row.createdAt;

export const nextRunOf = (list: RoutineTrigger[], after: Date, anchor: Date) => {
  const t = timedTrigger(list);
  return t ? nextRunFor(t, after, anchor) : null;
};

export function webhookUrl(deps: AppDeps, row: RoutineRow): string | null {
  return hasWebhook(triggersOf(row)) && row.hookId
    ? `${deps.config.publicUrl}/api/v1/hooks/routines/${row.hookId}`
    : null;
}

export function visibleRunsSql(
  db: Db,
  viewer: { workspaceId: string; userId: string },
  at: {
    channelId: SQL | typeof routineExecutions.channelId;
    runId: SQL | typeof routineExecutions.runId;
  } = routineExecutions,
): SQL {
  const readable = db.select({ id: runs.id }).from(runs).where(readableRuns(db, viewer));
  return sql`((${at.channelId} is null or ${at.channelId} in ${readableChannelsSql(viewer)}) and (${at.runId} is null or ${at.runId} in ${readable}))`;
}
export const canEditRoutine = (
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  leadsSector = false,
) => can(me.role, "configure") || (row.createdBy === me.userId && (!row.sectorId || leadsSector));

export async function editsRoutine(
  db: Db,
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
): Promise<boolean> {
  if (can(me.role, "configure") || !row.sectorId || row.createdBy !== me.userId)
    return canEditRoutine(me, row);
  return canEditRoutine(me, row, (await sectorRole(db, me.workspaceId, row.sectorId, me.userId)) === "lead");
}

export async function stopsRoutine(
  db: Db,
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
): Promise<boolean> {
  if (can(me.role, "configure") || row.createdBy === me.userId) return true;
  return !!row.sectorId && (await sectorRole(db, me.workspaceId, row.sectorId, me.userId)) === "lead";
}

export interface RoutineAccess {
  readableChannels: ReadonlySet<string>;
  sectorRoles: ReadonlyMap<string, SectorMemberRole>;
}

export const EMPTY_ROUTINE_ACCESS: RoutineAccess = {
  readableChannels: new Set(),
  sectorRoles: new Map(),
};

export interface RoutineAccessSubject {
  row: Pick<RoutineRow, "createdBy" | "sectorId">;
  targets: readonly StoredTarget[];
}

export async function loadRoutineAccess(
  db: Db,
  me: WorkspaceMember,
  subjects: readonly RoutineAccessSubject[],
): Promise<RoutineAccess> {
  const channelIds = new Set<string>();
  const sectorIds = new Set<string>();
  const configures = can(me.role, "configure");
  for (const { row, targets } of subjects) {
    if (!configures && row.sectorId) sectorIds.add(row.sectorId);
    if (row.createdBy !== me.userId) {
      for (const target of targets) {
        if (target.kind === "channel") channelIds.add(target.channelId);
      }
    }
  }
  const [channelRows, sectorRows] = await Promise.all([
    channelIds.size
      ? db
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, me.workspaceId),
              inArray(channels.id, [...channelIds]),
              or(
                and(eq(channels.kind, "channel"), eq(channels.visibility, "public")),
                sql`${channels.id} in (
                  select ${channelMemberships.channelId} from ${channelMemberships}
                  where ${channelMemberships.memberType} = 'person' and ${channelMemberships.memberId} = ${me.userId}
                )`,
              ),
            ),
          )
      : Promise.resolve([]),
    sectorIds.size
      ? db
          .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
          .from(sectorMembers)
          .where(
            and(
              eq(sectorMembers.workspaceId, me.workspaceId),
              eq(sectorMembers.userId, me.userId),
              inArray(sectorMembers.sectorId, [...sectorIds]),
            ),
          )
      : Promise.resolve([]),
  ]);
  return {
    readableChannels: new Set(channelRows.map((c) => c.id)),
    sectorRoles: new Map(sectorRows.map((s) => [s.sectorId, s.role])),
  };
}

export function editsRoutineWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  access: RoutineAccess,
): boolean {
  return canEditRoutine(me, row, !!row.sectorId && access.sectorRoles.get(row.sectorId) === "lead");
}

export function canSeeRoutineWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  target: StoredTarget,
  access: RoutineAccess,
): boolean {
  const inSector = !!row.sectorId && access.sectorRoles.has(row.sectorId);
  if (
    row.createdBy === me.userId &&
    (!row.sectorId || target.kind !== "process" || can(me.role, "configure") || inSector)
  )
    return true;
  if (target.kind === "process") return can(me.role, "configure") || inSector;
  if (target.kind === "channel") return access.readableChannels.has(target.channelId);
  return target.kind === "file" || target.kind === "debate";
}

export function readsContentWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  target: StoredTarget,
  access: RoutineAccess,
): boolean {
  return editsRoutineWithAccess(me, row, access) && canSeeRoutineWithAccess(me, row, target, access);
}
