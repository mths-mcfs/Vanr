import { DBOS } from "@dbos-inc/dbos-sdk";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, gt, inArray, isNotNull, lte } from "drizzle-orm";
import type { AppDeps } from "../context";
import { debateWorkflowId, registerDebateWorkflow } from "../debates";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  getDurableDeps,
  isDurableStopping,
  partitionPendingWorkflows,
  trackDurableWorkflow,
} from "../durable";
import { log } from "../logger";
import { claimRoutineExecution } from "./claim";
import { type Executed, type Fire, fail, type Outcome } from "./common";
import { versionContent } from "./crud";
import { execute } from "./execution-run";
import { registerFireChecked } from "./fire";
import { completeRun } from "./lifecycle";
import { sendLaunch } from "./process-target";
import type { ExecutionRow, RoutineRow, StoredContent } from "./schemas";
import { json, policyOf, splitTriggers, withContent } from "./schemas";

const { routines, routineExecutions, routineVersions } = schema;
export async function fireRoutine(deps: AppDeps, routineId: string, fire: Fire) {
  const reg = await registerFireChecked(deps, routineId, fire);
  if ("aborted" in reg) return { run: null, duplicate: false as const, aborted: true as const };
  if (reg.duplicate) return reg;
  return { run: await startRoutineRun(deps, reg.run), duplicate: false as const };
}
export const routineWorkflowId = (executionId: string, fork = 0) =>
  fork ? `rtn:${executionId}:f${fork}` : `rtn:${executionId}`;

async function routineWorkflowFn(executionId: string): Promise<string> {
  return trackDurableWorkflow(async () => {
    const claimed = await DBOS.runStep(() => stepClaimRoutine(getDurableDeps(), executionId), {
      name: "routine_claim",
    });
    if (!claimed.run) return claimed.status;
    const executed = await DBOS.runStep(() => stepExecuteRoutine(getDurableDeps(), executionId), {
      name: "routine_execute",
    });
    if (!executed) return "already_finished";
    const outcome = "launch" in executed ? await sendLaunch(getDurableDeps(), executed) : executed;
    const debateId =
      outcome.status === "ok" && typeof outcome.summaryVars?.debateId === "string"
        ? outcome.summaryVars.debateId
        : null;
    if (debateId && !isDurableStopping()) {
      await DBOS.startWorkflow(registerDebateWorkflow(), {
        workflowID: debateWorkflowId(debateId),
      })(debateId);
    }
    const completed = await DBOS.runStep(() => stepCompleteRoutine(getDurableDeps(), executionId, outcome), {
      name: "routine_complete",
    });
    if (completed.nextExecutionId && completed.nextWorkflowId && !isDurableStopping()) {
      await DBOS.startWorkflow(registerRoutineWorkflow(), {
        workflowID: completed.nextWorkflowId,
      })(completed.nextExecutionId);
    }
    return completed.status;
  });
}

let registeredRoutineWorkflow: ((executionId: string) => Promise<string>) | null = null;
export function registerRoutineWorkflow() {
  registeredRoutineWorkflow ??= DBOS.registerWorkflow(routineWorkflowFn, { name: "routine" });
  return registeredRoutineWorkflow;
}

function applyRoutineContent(row: RoutineRow, content: StoredContent, version: number): RoutineRow {
  return {
    ...row,
    name: content.name,
    prompt: content.prompt,
    agentId: content.agentId,
    target: json(content.target),
    ...splitTriggers(content.triggers),
    policy: json(content.policy),
    version,
  };
}

async function loadRunningContext(deps: AppDeps, executionId: string) {
  const [run] = await deps.db.select().from(routineExecutions).where(eq(routineExecutions.id, executionId));
  if (!run) return null;
  const [fresh] = await deps.db.select().from(routines).where(eq(routines.id, run.routineId));
  if (!fresh) return null;
  const vars = run.trigger === "test" ? run.summaryVars : null;
  let routine = fresh;
  if (typeof vars?.content === "string") {
    routine = withContent(fresh, vars.content);
  } else if (run.version !== null && run.version !== fresh.version) {
    const [hist] = await deps.db
      .select()
      .from(routineVersions)
      .where(and(eq(routineVersions.routineId, fresh.id), eq(routineVersions.n, run.version)));
    if (hist) {
      routine = applyRoutineContent(fresh, versionContent(hist.content, fresh.id), run.version);
    }
  }
  return { run, routine, policy: policyOf(routine) };
}

async function markRoutineHandoff(deps: AppDeps, executionId: string): Promise<boolean> {
  const [updated] = await deps.db
    .update(routineExecutions)
    .set({ durableHandoffAt: deps.now() })
    .where(
      and(
        eq(routineExecutions.id, executionId),
        inArray(routineExecutions.status, ["pending", "queued", "running"]),
      ),
    )
    .returning({ id: routineExecutions.id });
  return !!updated;
}

export async function clearRoutineHandoff(db: Db, executionId: string): Promise<void> {
  await db
    .update(routineExecutions)
    .set({ durableHandoffAt: null })
    .where(and(eq(routineExecutions.id, executionId), isNotNull(routineExecutions.durableHandoffAt)));
}

export const HANDOFF_PAGE_SIZE = 50;

export async function resumeRoutineHandoffs(deps: AppDeps): Promise<number> {
  if (!canUseDurable(deps) || isDurableStopping()) return 0;
  const activeVersion = durableVersion();
  if (!activeVersion) return 0;
  const { active } = await partitionPendingWorkflows("rtn:", activeVersion);
  let resumed = 0;
  let cursor: string | null = null;
  for (;;) {
    if (isDurableStopping()) break;
    const page = await deps.db
      .select()
      .from(routineExecutions)
      .where(
        cursor
          ? and(isNotNull(routineExecutions.durableHandoffAt), gt(routineExecutions.id, cursor))
          : isNotNull(routineExecutions.durableHandoffAt),
      )
      .orderBy(asc(routineExecutions.id))
      .limit(HANDOFF_PAGE_SIZE);
    if (page.length === 0) break;
    for (const row of page) {
      cursor = row.id;
      if (isDurableStopping()) break;
      if (row.status !== "pending" && row.status !== "queued" && row.status !== "running") {
        await clearRoutineHandoff(deps.db, row.id);
        continue;
      }
      if (active.has(row.id)) {
        await clearRoutineHandoff(deps.db, row.id);
        continue;
      }
      deps.runtime.track(startRoutineRun(deps, row), "routine.version_handoff");
      resumed++;
    }
    if (page.length < HANDOFF_PAGE_SIZE) break;
  }
  return resumed;
}

async function stepClaimRoutine(
  deps: AppDeps,
  executionId: string,
): Promise<{ run: boolean; status: string }> {
  const [current] = await deps.db
    .select()
    .from(routineExecutions)
    .where(eq(routineExecutions.id, executionId));
  if (!current) return { run: false, status: "missing" };
  if (current.durableHandoffAt !== null) {
    await clearRoutineHandoff(deps.db, executionId);
  }
  if (current.status === "running") return { run: true, status: "running" };
  if (current.status !== "pending" && current.status !== "queued") {
    return { run: false, status: current.status };
  }
  const claimed = await claimRoutineExecution(deps, current);
  if (claimed.kind === "claimed" && claimed.running) return { run: true, status: "running" };
  return { run: false, status: claimed.kind === "skipped" ? claimed.row.status : current.status };
}

async function stepExecuteRoutine(deps: AppDeps, executionId: string): Promise<Executed | null> {
  const loaded = await loadRunningContext(deps, executionId);
  if (loaded?.run.status !== "running") return null;
  try {
    return await execute(deps, loaded.routine, loaded.run, loaded.policy, { deferDebateAdvance: true });
  } catch (err) {
    log.error("routine.failed", { routineId: loaded.routine.id, err });
    return fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
}

async function stepCompleteRoutine(
  deps: AppDeps,
  executionId: string,
  outcome: Outcome,
): Promise<{ status: string; nextExecutionId: string | null; nextWorkflowId: string | null }> {
  const loaded = await loadRunningContext(deps, executionId);
  if (!loaded) return { status: "missing", nextExecutionId: null, nextWorkflowId: null };
  const done = (await completeRun(deps, loaded.routine, loaded.policy, loaded.run, outcome)) ?? loaded.run;
  const [next] = await deps.db
    .select({ id: routineExecutions.id })
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, loaded.routine.id),
        eq(routineExecutions.status, "queued"),
        lte(routineExecutions.notBefore, deps.now()),
      ),
    )
    .orderBy(asc(routineExecutions.notBefore), asc(routineExecutions.at))
    .limit(1);
  if (!next) return { status: done.status, nextExecutionId: null, nextWorkflowId: null };
  const baseId = routineWorkflowId(next.id);
  const latest = await findLatestWorkflow(baseId);
  let nextWorkflowId: string | null = baseId;
  if (latest) {
    if (latest.status === "PENDING" || latest.status === "ENQUEUED") {
      if (latest.applicationVersion === durableVersion()) {
        nextWorkflowId = null;
      } else {
        const handoffActive = await markRoutineHandoff(deps, next.id);
        await DBOS.cancelWorkflow(latest.workflowID);
        nextWorkflowId = handoffActive ? routineWorkflowId(next.id, latest.fork + 1) : null;
      }
    } else {
      nextWorkflowId = routineWorkflowId(next.id, latest.fork + 1);
    }
  }
  return {
    status: done.status,
    nextExecutionId: nextWorkflowId ? next.id : null,
    nextWorkflowId,
  };
}
export async function startRoutineRun(deps: AppDeps, registered: ExecutionRow): Promise<ExecutionRow> {
  if (canUseDurable(deps)) {
    const baseId = routineWorkflowId(registered.id);
    const latest = await findLatestWorkflow(baseId);
    const activeVersion = durableVersion();
    if (latest && (latest.status === "PENDING" || latest.status === "ENQUEUED")) {
      if (latest.applicationVersion === activeVersion) {
        await clearRoutineHandoff(deps.db, registered.id);
        await DBOS.retrieveWorkflow<string>(latest.workflowID).getResult();
      } else {
        const handoffActive = await markRoutineHandoff(deps, registered.id);
        await DBOS.cancelWorkflow(latest.workflowID);
        if (handoffActive) {
          const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
            workflowID: routineWorkflowId(registered.id, latest.fork + 1),
          })(registered.id);
          await clearRoutineHandoff(deps.db, registered.id);
          await handle.getResult();
        }
      }
    } else if (!latest) {
      const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
        workflowID: baseId,
      })(registered.id);
      if (registered.durableHandoffAt !== null) {
        await clearRoutineHandoff(deps.db, registered.id);
      }
      await handle.getResult();
    } else {
      const [current] = await deps.db
        .select()
        .from(routineExecutions)
        .where(eq(routineExecutions.id, registered.id));
      if (
        current &&
        (current.status === "pending" || current.status === "queued" || current.status === "running")
      ) {
        const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
          workflowID: routineWorkflowId(registered.id, latest.fork + 1),
        })(registered.id);
        if (current.durableHandoffAt !== null) {
          await clearRoutineHandoff(deps.db, registered.id);
        }
        await handle.getResult();
      } else if (current?.durableHandoffAt !== null) {
        await clearRoutineHandoff(deps.db, registered.id);
      }
    }
    const [fresh] = await deps.db
      .select()
      .from(routineExecutions)
      .where(eq(routineExecutions.id, registered.id));
    return fresh ?? registered;
  }

  const decided = await claimRoutineExecution(deps, registered);
  if (decided.kind === "gone") return decided.row;
  if (decided.kind === "skipped") return decided.row;
  const { routine, policy, running } = decided;
  if (!running) return registered;
  let outcome: Outcome;
  try {
    const executed = await execute(deps, routine, running, policy);
    outcome = "launch" in executed ? await sendLaunch(deps, executed) : executed;
  } catch (err) {
    log.error("routine.failed", { routineId: routine.id, err });
    outcome = fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
  const done = (await completeRun(deps, routine, policy, running, outcome)) ?? running;
  deps.runtime.track(drainRoutine(deps, routine.id), "routine.queue");
  return done;
}
export async function drainRoutine(deps: AppDeps, routineId: string): Promise<void> {
  const [next] = await deps.db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        eq(routineExecutions.status, "queued"),
        lte(routineExecutions.notBefore, deps.now()),
      ),
    )
    .orderBy(asc(routineExecutions.notBefore), asc(routineExecutions.at))
    .limit(1);
  if (next) await startRoutineRun(deps, next);
}
