// The server's domain event subscribers, in one list the boot subscribes to the bus.
//
// - `issue.created` fires routines through `issueRoutines`, whose visibility rules know an issue's channel.
// - `debate.concluded` fires routines through the debates' effect-key outbox (debates.ts `drainConcludedOutbox`), as
//   before the bus: `handleDomainEventForRoutines` skips it, so a concluded debate fires each routine once.
// - Every other type reaches the routines' event triggers, untrusted ones included: the fire keeps their provenance.
// - A resolved decision wakes the process run waiting on it (`decisionWakeRelay` through the motor's wake target),
//   and any event a `wait_event` step waits for reaches its run (`processEventWaits`).
// - A Base's row writes check the knowledge watchers that read that Base.
// - A process run's start and end, and a challenged premise, reach the workspace's browsers as id-only signals.
// - The desk runtime's handoff queues a decision, and its process request starts the intake process (desk.ts).
import type { AppDeps } from "../context";
import { deskOutcomes } from "../desk";
import { issueRoutines } from "../issues";
import { type ProcessMotor, processEventWaits } from "../processes/motor";
import { premiseChallenged, processRunChanged } from "../realtime/signals";
import { handleDomainEventForRoutines } from "../routines";
import { checkWatchersForDatabase } from "../wiki-watchers";
import { decisionWakeRelay, type Subscriber } from "./bus";

/** The row writes of a Base, one event per row and one per import. */
export const BASE_ROW_EVENTS = [
  "base.row_created",
  "base.row_updated",
  "base.row_deleted",
  "base.rows_imported",
] as const;

export function routineEvents(deps: AppDeps): Subscriber {
  return {
    name: "routines.domain_event",
    untrusted: true,
    async handle(event) {
      await handleDomainEventForRoutines(deps, event);
    },
  };
}

export function baseWatchers(deps: AppDeps): Subscriber {
  return {
    name: "wiki.base_watchers",
    types: BASE_ROW_EVENTS,
    async handle(event) {
      const databaseId = event.payload.databaseId;
      if (typeof databaseId === "string") await checkWatchersForDatabase(deps, event.workspaceId, databaseId);
    },
  };
}

/** The run events the motor records (`RUN_EVENT` in motor.ts). */
export const PROCESS_RUN_EVENTS = [
  "process.run_started",
  "process.run_completed",
  "process.run_failed",
  "process.run_canceled",
] as const;

const str = (v: unknown) => (typeof v === "string" ? v : null);

/** Relays what the motor and the watchers record to the browsers, after the commit that recorded it. */
export function browserSignals(deps: AppDeps): Subscriber {
  return {
    name: "realtime.signals",
    types: [...PROCESS_RUN_EVENTS, "knowledge.premise_challenged"],
    async handle(event) {
      const p = event.payload;
      if (event.type === "knowledge.premise_challenged") {
        const watcherId = str(p.watcherId);
        if (watcherId)
          await premiseChallenged(deps, event.workspaceId, {
            watcherId,
            pageId: str(p.pageId),
            sectorId: event.sectorId,
          });
        return;
      }
      const runId = str(p.processRunId);
      const processId = str(p.processId);
      if (!runId || !processId) return;
      await processRunChanged(deps, event.workspaceId, {
        processId,
        runId,
        sectorId: event.sectorId,
        ...(str(p.status) ? { status: str(p.status) as string } : {}),
      });
    },
  };
}

export function serverSubscribers(deps: AppDeps, motor: ProcessMotor): Subscriber[] {
  return [
    issueRoutines(deps),
    routineEvents(deps),
    decisionWakeRelay(motor.wakeTarget()),
    processEventWaits(motor, () => deps.db),
    baseWatchers(deps),
    browserSignals(deps),
    deskOutcomes(deps, motor),
  ];
}
