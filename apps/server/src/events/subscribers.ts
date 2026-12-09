// The server's domain event subscribers, in one list the boot subscribes to the bus.
//
// - `issue.created` fires routines through `issueRoutines`, whose visibility rules know an issue's channel.
// - `debate.concluded` fires routines through the debates' effect-key outbox (debates.ts `drainConcludedOutbox`), as
//   before the bus: `handleDomainEventForRoutines` skips it, so a concluded debate fires each routine once.
// - Every other type reaches the routines' event triggers, untrusted ones included: the fire keeps their provenance.
// - A resolved decision wakes the process run waiting on it (`decisionWakeRelay` through the motor's wake target),
//   and any event a `wait_event` step waits for reaches its run (`processEventWaits`).
// - A Base's row writes check the knowledge watchers that read that Base.
// - A challenged premise queues a `premise_challenged` item in Decisions once per event, and relays the signal.
// - A process run's start and end, and a challenged premise, reach the workspace's browsers as id-only signals.
// - The desk runtime's handoff queues a decision, and its process request starts the intake process (desk.ts).
import { schema } from "@vanr/engine/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromPremiseChallenged } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { deskOutcomes } from "../desk";
import { HttpError } from "../http";
import { issueRoutines } from "../issues";
import { log } from "../logger";
import { type ProcessMotor, processEventWaits } from "../processes/motor";
import { decisionChanged, premiseChallenged, processRunChanged } from "../realtime/signals";
import { handleDomainEventForRoutines } from "../routines";
import { checkWatchersForDatabase } from "../wiki-watchers";
import { decisionWakeRelay, type Subscriber } from "./bus";

const { dbDatabases, dbTables, decisionItems, knowledgePages, knowledgeWatchers } = schema;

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
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

const ASSERTION_SYMBOL: Record<string, string> = {
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
  eq: "=",
  neq: "!=",
};

/** `min(Margin) = 12 (expected >= 30)`: the column by its name (`columnName`), its id only once it is gone. */
function formatObservedPremise(payload: Record<string, unknown>, columnName: string | null): string {
  const agg = str(payload.agg);
  const value = num(payload.value);
  const assertion =
    payload.assertion && typeof payload.assertion === "object"
      ? (payload.assertion as Record<string, unknown>)
      : null;
  const op = assertion ? str(assertion.op) : null;
  const expected = assertion ? num(assertion.value) : null;
  if (!agg || value === null || !op || expected === null) return "";
  const prop = columnName ?? str(payload.prop);
  const metric = prop ? `${agg}(${prop})` : agg;
  return `${metric} = ${value} (expected ${ASSERTION_SYMBOL[op] ?? op} ${expected})`;
}

/** Opens one `premise_challenged` Decision item per `knowledge.premise_challenged` domain event. */
export function premiseChallengedDecisions(deps: AppDeps): Subscriber {
  return {
    name: "decisions.premise_challenged",
    types: ["knowledge.premise_challenged"],
    async handle(event) {
      const watcherId = str(event.payload.watcherId);
      if (!watcherId) return;
      const dedupeKey = `premise:${event.id}`;

      const [watcher] = await deps.db
        .select({
          id: knowledgeWatchers.id,
          name: knowledgeWatchers.name,
          sectorId: knowledgeWatchers.sectorId,
          pageId: knowledgeWatchers.pageId,
          databaseId: knowledgeWatchers.databaseId,
        })
        .from(knowledgeWatchers)
        .where(and(eq(knowledgeWatchers.workspaceId, event.workspaceId), eq(knowledgeWatchers.id, watcherId)))
        .limit(1);
      if (!watcher) return;

      const [base] = await deps.db
        .select({ pageId: dbDatabases.pageId })
        .from(dbDatabases)
        .where(and(eq(dbDatabases.workspaceId, event.workspaceId), eq(dbDatabases.id, watcher.databaseId)))
        .limit(1);
      if (!base) return;

      const livePage = async (pageId: string) => {
        const [found] = await deps.db
          .select({ id: knowledgePages.id, title: knowledgePages.title })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, event.workspaceId),
              eq(knowledgePages.id, pageId),
              isNull(knowledgePages.deletedAt),
            ),
          )
          .limit(1);
        return found ?? null;
      };

      const watchedPage = watcher.pageId !== null ? await livePage(watcher.pageId) : null;
      if (watcher.pageId !== null && !watchedPage) return;

      // A database hosted inside a wiki page always enforces that host page's read ACL, even when the watcher
      // also names its own premise page.
      const hostPage = base.pageId !== null ? await livePage(base.pageId) : null;
      if (base.pageId !== null && !hostPage) return;

      // The table the check read, and on a linked view the Base it belongs to: its host page is read too, so a
      // restricted source never shows its column or its number to someone who doesn't read it.
      const tableId = str(event.payload.tableId);
      const [table] = tableId
        ? await deps.db
            .select({ databaseId: dbTables.databaseId, defs: dbTables.defs })
            .from(dbTables)
            .where(and(eq(dbTables.workspaceId, event.workspaceId), eq(dbTables.id, tableId)))
            .limit(1)
        : [];
      if (tableId && !table) return;
      let sourceHostPage: { id: string; title: string } | null = null;
      if (table && table.databaseId !== watcher.databaseId) {
        const [source] = await deps.db
          .select({ pageId: dbDatabases.pageId })
          .from(dbDatabases)
          .where(and(eq(dbDatabases.workspaceId, event.workspaceId), eq(dbDatabases.id, table.databaseId)))
          .limit(1);
        if (!source) return;
        if (source.pageId !== null) {
          sourceHostPage = await livePage(source.pageId);
          if (!sourceHostPage) return;
        }
      }

      // Every page a reader must read, once each: the first is the item's subject, the others its payload's.
      const pages = [watchedPage, hostPage, sourceHostPage]
        .filter((p): p is { id: string; title: string } => p !== null)
        .filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i);
      const [subjectPage = null, host = null, sourceHost = null] = pages;
      const title = watcher.name.trim() || subjectPage?.title || "Premise challenged";
      const prop = str(event.payload.prop);
      const observed = formatObservedPremise(
        event.payload,
        (prop && table?.defs.find((d) => d.id === prop)?.name) || null,
      );
      const input =
        subjectPage !== null
          ? fromPremiseChallenged({
              workspaceId: event.workspaceId,
              sectorId: watcher.sectorId,
              watcherId: watcher.id,
              pageId: subjectPage.id,
              hostPageId: host?.id ?? null,
              sourceHostPageId: sourceHost?.id ?? null,
              title,
              observed,
              eventId: event.id,
            })
          : {
              workspaceId: event.workspaceId,
              kind: "premise_challenged" as const,
              title,
              summary: observed,
              sectorId: watcher.sectorId,
              subjectKind: null,
              subjectId: null,
              payload: { watcherId: watcher.id, eventId: event.id },
              dedupeKey,
              createdBy: null,
            };

      // Serialize concurrent or redelivered handlers for the same event so an overlapping delivery after
      // resolution or dismissal can never reopen the premise.
      const queued = await deps.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`premise-decision:${event.workspaceId}:${event.id}`}, 0))`,
        );
        const [seen] = await tx
          .select({ id: decisionItems.id })
          .from(decisionItems)
          .where(
            and(
              eq(decisionItems.workspaceId, event.workspaceId),
              eq(decisionItems.kind, "premise_challenged"),
              eq(decisionItems.dedupeKey, dedupeKey),
            ),
          )
          .limit(1);
        if (seen) return null;
        try {
          return await enqueueDecision(tx, input);
        } catch (err) {
          if (err instanceof HttpError && err.code === "decision.changed") return null;
          throw err;
        }
      });
      if (!queued?.queued) return;
      await decisionChanged(deps, event.workspaceId, {
        decisionId: queued.row.id,
        sectorId: queued.row.sectorId,
      }).catch((err) =>
        log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: queued.row.id, err }),
      );
    },
  };
}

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
    premiseChallengedDecisions(deps),
    browserSignals(deps),
    deskOutcomes(deps, motor),
  ];
}
