// Signals for the sectors, processes, decisions and knowledge areas: ids only, sent after the write committed.
// Sector directory changes (`sector.updated`) go to the workspace; sector-owned process, run, decision and watcher
// signals go only to workspace admins and members of that sector so outsiders learn nothing of a sector's activity.
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import type { RealtimeEvent } from "./hub";

const { members, sectorMembers } = schema;

type Hub = {
  hub: {
    toWorkspace(workspaceId: string, event: RealtimeEvent): void;
    toUser(workspaceId: string, userId: string, event: RealtimeEvent): void;
  };
};

type SignalDeps = Hub & { db: Db };

async function toSectorAudience(
  deps: SignalDeps,
  workspaceId: string,
  sectorId: string | null,
  event: RealtimeEvent,
): Promise<void> {
  if (sectorId === null) {
    deps.hub.toWorkspace(workspaceId, event);
    return;
  }
  const [admins, sectorRows] = await Promise.all([
    deps.db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), inArray(members.role, ["owner", "admin"]))),
    deps.db
      .select({ userId: sectorMembers.userId })
      .from(sectorMembers)
      .where(and(eq(sectorMembers.workspaceId, workspaceId), eq(sectorMembers.sectorId, sectorId))),
  ]);
  const recipients = new Set<string>();
  for (const r of admins) recipients.add(r.userId);
  for (const r of sectorRows) recipients.add(r.userId);
  for (const userId of recipients) deps.hub.toUser(workspaceId, userId, event);
}

export function sectorChanged(
  deps: { hub: { toWorkspace(workspaceId: string, event: RealtimeEvent): void } },
  workspaceId: string,
  sectorId: string,
) {
  deps.hub.toWorkspace(workspaceId, { type: "sector.updated", sectorId });
}

export async function processChanged(
  deps: SignalDeps,
  workspaceId: string,
  p: { processId: string; sectorId: string },
) {
  await toSectorAudience(deps, workspaceId, p.sectorId, {
    type: "process.updated",
    processId: p.processId,
    sectorId: p.sectorId,
  });
}

export async function processRunChanged(
  deps: SignalDeps,
  workspaceId: string,
  r: { processId: string; runId: string; sectorId: string | null; status?: string },
) {
  await toSectorAudience(deps, workspaceId, r.sectorId, {
    type: "process.run_updated",
    processId: r.processId,
    runId: r.runId,
    sectorId: r.sectorId,
    ...(r.status ? { status: r.status } : {}),
  });
}

export async function decisionChanged(
  deps: SignalDeps,
  workspaceId: string,
  d: { decisionId: string; sectorId: string | null },
) {
  await toSectorAudience(deps, workspaceId, d.sectorId, {
    type: "decision.updated",
    decisionId: d.decisionId,
    sectorId: d.sectorId,
  });
}

export async function premiseChallenged(
  deps: SignalDeps,
  workspaceId: string,
  w: { watcherId: string; pageId: string | null; sectorId: string | null },
) {
  await toSectorAudience(deps, workspaceId, w.sectorId, {
    type: "knowledge.premise_challenged",
    watcherId: w.watcherId,
    pageId: w.pageId,
    sectorId: w.sectorId,
  });
}
