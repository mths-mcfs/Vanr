import { schema } from "@vanr/engine/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { derivedDepDatabaseIds, filterPropIds } from "../bases/derived-access";
import type { AppDeps } from "../context";
import { recordProcessFailureIncident } from "../decisions/incidents";
import { fromPremiseChallenged } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { deskConsult } from "../desk/consult";
import { deskDecisionRelay } from "../desk/decision-relay";
import { deskOutcomes } from "../desk/outcomes";
import { HttpError } from "../http";
import { issueRoutines } from "../issues";
import { log } from "../logger";
import { pluginEventSubscriber } from "../plugins/events";
import { type ProcessMotor, processEventWaits } from "../processes/motor";
import { decisionChanged, premiseChallenged, processRunChanged } from "../realtime/signals";
import { handleDomainEventForRoutines } from "../routines";
import { checkWatchersForDatabase, watcherQuery } from "../wiki/watchers";
import { decisionWakeRelay, type Subscriber } from "./bus";

const { dbDatabases, dbTables, decisionItems, knowledgePages, knowledgeWatchers, processRuns } = schema;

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
          query: knowledgeWatchers.query,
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

      // Always enforce the hosted database's wiki page read ACL in addition to any premise page.
      const hostPage = base.pageId !== null ? await livePage(base.pageId) : null;
      if (base.pageId !== null && !hostPage) return;

      // Also enforce the source Base's host page ACL on linked views.
      const parsedQuery = watcherQuery.safeParse(watcher.query);
      if (!parsedQuery.success) return;
      const tableId = str(event.payload.tableId) ?? parsedQuery.data.tableId ?? null;
      const [table] = tableId
        ? await deps.db
            .select()
            .from(dbTables)
            .where(and(eq(dbTables.workspaceId, event.workspaceId), eq(dbTables.id, tableId)))
            .limit(1)
        : await deps.db
            .select()
            .from(dbTables)
            .where(
              and(eq(dbTables.workspaceId, event.workspaceId), eq(dbTables.databaseId, watcher.databaseId)),
            )
            .orderBy(asc(dbTables.createdAt), asc(dbTables.id))
            .limit(1);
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
      const sourceDatabaseId = table && table.databaseId !== watcher.databaseId ? table.databaseId : null;
      const refProps = [
        ...(parsedQuery.data.prop ? [parsedQuery.data.prop] : []),
        ...filterPropIds(parsedQuery.data.filter),
        ...(prop ? [prop] : []),
      ];
      const rawDepDbIds = table ? await derivedDepDatabaseIds(deps.db, table, refProps) : [];
      const eventDepDbIds = Array.isArray(event.payload.depDatabaseIds)
        ? event.payload.depDatabaseIds.filter((x): x is string => typeof x === "string")
        : [];
      const depDatabaseIds = [...new Set([...rawDepDbIds, ...eventDepDbIds])].filter(
        (id) => id !== watcher.databaseId && id !== sourceDatabaseId,
      );
      const input =
        subjectPage !== null
          ? fromPremiseChallenged({
              workspaceId: event.workspaceId,
              sectorId: watcher.sectorId,
              watcherId: watcher.id,
              pageId: subjectPage.id,
              databaseId: watcher.databaseId,
              sourceDatabaseId,
              depDatabaseIds,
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
              payload: {
                watcherId: watcher.id,
                eventId: event.id,
                databaseId: watcher.databaseId,
                ...(sourceDatabaseId ? { sourceDatabaseId } : {}),
                depDatabaseIds,
              },
              dedupeKey,
              createdBy: null,
            };

      // Serialize concurrent deliveries for the same event so late redelivery cannot reopen a resolved premise.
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

export function browserSignals(deps: AppDeps): Subscriber {
  return {
    name: "realtime.signals",
    types: [...PROCESS_RUN_EVENTS, "knowledge.premise_challenged"],
    untrusted: true,
    async handle(event) {
      const p = event.payload;
      if (event.type === "knowledge.premise_challenged") {
        if (event.untrusted) return;
        const watcherId = str(p.watcherId);
        if (watcherId)
          await premiseChallenged(deps, event.workspaceId, {
            watcherId,
            pageId: str(p.pageId),
            sectorId: event.sectorId,
          });
        return;
      }
      if (event.untrusted) {
        if (event.type !== "process.run_completed" || event.subjectKind !== "process_run") return;
        const runId = event.subjectId;
        if (!runId) return;
        const [run] = await deps.db
          .select({
            processId: processRuns.processId,
            sectorId: processRuns.sectorId,
            status: processRuns.status,
          })
          .from(processRuns)
          .where(and(eq(processRuns.workspaceId, event.workspaceId), eq(processRuns.id, runId)))
          .limit(1);
        if (!run) return;
        await processRunChanged(deps, event.workspaceId, {
          processId: run.processId,
          runId,
          sectorId: run.sectorId,
          status: run.status,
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

export function processFailureDecisions(deps: AppDeps): Subscriber {
  return {
    name: "decisions.process_failures",
    types: ["process.run_failed"],
    async handle(event) {
      if (event.type !== "process.run_failed") return;
      const result = await recordProcessFailureIncident(deps, event);
      if (!result.created && !result.updated) return;
      await decisionChanged(deps, event.workspaceId, {
        decisionId: result.row.id,
        sectorId: result.row.sectorId,
      }).catch((err) =>
        log.warn("realtime.signal_failed", {
          type: "decision.updated",
          decisionId: result.row.id,
          err,
        }),
      );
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
    processFailureDecisions(deps),
    browserSignals(deps),
    deskOutcomes(deps, motor),
    deskConsult(deps),
    deskDecisionRelay(deps),
    pluginEventSubscriber(deps),
  ];
}
