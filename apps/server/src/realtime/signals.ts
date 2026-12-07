// Signals for the sectors, processes, decisions and knowledge areas: ids only, to the whole workspace. A browser
// that gets one reads the thing again over HTTP, through what it may see, so the signal itself shows nothing a
// member couldn't list. Each is sent after the write committed.
import type { RealtimeEvent } from "./hub";

type Hub = { hub: { toWorkspace(workspaceId: string, event: RealtimeEvent): void } };

export function sectorChanged(deps: Hub, workspaceId: string, sectorId: string) {
  deps.hub.toWorkspace(workspaceId, { type: "sector.updated", sectorId });
}

export function processChanged(deps: Hub, workspaceId: string, p: { processId: string; sectorId: string }) {
  deps.hub.toWorkspace(workspaceId, {
    type: "process.updated",
    processId: p.processId,
    sectorId: p.sectorId,
  });
}

export function processRunChanged(
  deps: Hub,
  workspaceId: string,
  r: { processId: string; runId: string; sectorId: string | null; status?: string },
) {
  deps.hub.toWorkspace(workspaceId, {
    type: "process.run_updated",
    processId: r.processId,
    runId: r.runId,
    sectorId: r.sectorId,
    ...(r.status ? { status: r.status } : {}),
  });
}

export function decisionChanged(
  deps: Hub,
  workspaceId: string,
  d: { decisionId: string; sectorId: string | null },
) {
  deps.hub.toWorkspace(workspaceId, {
    type: "decision.updated",
    decisionId: d.decisionId,
    sectorId: d.sectorId,
  });
}

export function premiseChallenged(
  deps: Hub,
  workspaceId: string,
  w: { watcherId: string; pageId: string | null; sectorId: string | null },
) {
  deps.hub.toWorkspace(workspaceId, {
    type: "knowledge.premise_challenged",
    watcherId: w.watcherId,
    pageId: w.pageId,
    sectorId: w.sectorId,
  });
}
