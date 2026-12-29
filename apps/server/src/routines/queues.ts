import { DBOS } from "@dbos-inc/dbos-sdk";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, notInArray, or } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  isDurableStopping,
  partitionPendingWorkflows,
} from "../durable";
import { fail, LEGACY_LOCK_MS, PENDING_STALE_MS, STALE_GRACE_MS } from "./common";
import {
  clearRoutineHandoff,
  drainRoutine,
  HANDOFF_PAGE_SIZE,
  routineWorkflowId,
  startRoutineRun,
} from "./execution";
import { completeRun } from "./lifecycle";
import { policyOf } from "./schemas";

const { routineExecutions, routines } = schema;
export async function drainQueues(deps: AppDeps): Promise<number> {
  const activeVersion = canUseDurable(deps) ? durableVersion() : null;
  const partitioned = activeVersion
    ? await partitionPendingWorkflows("rtn:", activeVersion)
    : { active: new Set<string>(), staleVersion: new Set<string>() };
  const dispatched = new Set<string>();
  if (partitioned.staleVersion.size > 0) {
    const staleIds = [...partitioned.staleVersion];
    const staleRows = await deps.db
      .select()
      .from(routineExecutions)
      .where(inArray(routineExecutions.id, staleIds));
    const byId = new Map(staleRows.map((r) => [r.id, r]));
    for (const id of staleIds) {
      const row = byId.get(id);
      if (row && (row.status === "pending" || row.status === "queued" || row.status === "running")) {
        dispatched.add(id);
        deps.runtime.track(startRoutineRun(deps, row), "routine.version_fork");
      } else {
        const latest = await findLatestWorkflow(routineWorkflowId(id));
        if (
          latest &&
          latest.applicationVersion !== activeVersion &&
          (latest.status === "PENDING" || latest.status === "ENQUEUED")
        ) {
          await DBOS.cancelWorkflow(latest.workflowID).catch(() => {});
        }
      }
    }
  }
  if (activeVersion) {
    let handoffCursor: string | null = null;
    for (;;) {
      if (isDurableStopping()) break;
      const handoffPage = await deps.db
        .select()
        .from(routineExecutions)
        .where(
          handoffCursor
            ? and(isNotNull(routineExecutions.durableHandoffAt), gt(routineExecutions.id, handoffCursor))
            : isNotNull(routineExecutions.durableHandoffAt),
        )
        .orderBy(asc(routineExecutions.id))
        .limit(HANDOFF_PAGE_SIZE);
      if (handoffPage.length === 0) break;
      for (const row of handoffPage) {
        handoffCursor = row.id;
        if (isDurableStopping()) break;
        if (row.status !== "pending" && row.status !== "queued" && row.status !== "running") {
          await clearRoutineHandoff(deps.db, row.id);
          continue;
        }
        if (partitioned.active.has(row.id)) {
          await clearRoutineHandoff(deps.db, row.id);
          continue;
        }
        if (!dispatched.has(row.id)) {
          dispatched.add(row.id);
          deps.runtime.track(startRoutineRun(deps, row), "routine.version_handoff");
        }
      }
      if (handoffPage.length < HANDOFF_PAGE_SIZE) break;
    }
  }
  const protectedIds = [...new Set([...partitioned.active, ...partitioned.staleVersion, ...dispatched])];
  await recoverInterrupted(deps, protectedIds, activeVersion !== null);
  const stale = new Date(deps.now().getTime() - PENDING_STALE_MS);
  const orphans = await deps.db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.status, "pending"),
        lt(routineExecutions.at, stale),
        or(isNull(routineExecutions.notBefore), lt(routineExecutions.notBefore, stale)),
        activeVersion ? isNull(routineExecutions.durableHandoffAt) : undefined,
        protectedIds.length > 0 ? notInArray(routineExecutions.id, protectedIds) : undefined,
      ),
    )
    .orderBy(asc(routineExecutions.at))
    .limit(50);
  for (const run of orphans) {
    deps.runtime.track(startRoutineRun(deps, run), "routine.orphan");
  }
  const due = await deps.db
    .selectDistinct({ routineId: routineExecutions.routineId })
    .from(routineExecutions)
    .where(and(eq(routineExecutions.status, "queued"), lte(routineExecutions.notBefore, deps.now())))
    .limit(50);
  for (const { routineId } of due) deps.runtime.track(drainRoutine(deps, routineId), "routine.queue");
  return due.length;
}

async function recoverInterrupted(deps: AppDeps, protectedIds: readonly string[], excludeHandoffs = false) {
  const { db } = deps;
  const now = deps.now().getTime();
  const expired = new Date(now - STALE_GRACE_MS);
  const rows = await db
    .select({ run: routineExecutions, routine: routines })
    .from(routineExecutions)
    .innerJoin(routines, eq(routines.id, routineExecutions.routineId))
    .where(
      and(
        eq(routineExecutions.status, "running"),
        excludeHandoffs ? isNull(routineExecutions.durableHandoffAt) : undefined,
        protectedIds.length > 0 ? notInArray(routineExecutions.id, [...protectedIds]) : undefined,
        or(
          lt(routineExecutions.deadlineAt, expired),
          and(
            isNull(routineExecutions.deadlineAt),
            lt(routineExecutions.startedAt, new Date(expired.getTime() - LEGACY_LOCK_MS)),
          ),
        ),
      ),
    )
    .limit(50);
  for (const { run, routine } of rows) {
    const policy = policyOf(routine);
    if (!run.startedAt) continue;
    await completeRun(
      deps,
      routine,
      policy,
      run,
      fail("routines.run.interrupted", "The server stopped in the middle of this run", "interrupted"),
    );
  }
}
