import { DBOS } from "@dbos-inc/dbos-sdk";
import type { DebateEndReason } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, asc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  getDurableDeps,
  isDurableStopping,
  trackDurableWorkflow,
} from "../durable";
import { log } from "../logger";
import { closeNotifications } from "../notify/notifications";
import { registerRoutineWorkflow, routineWorkflowId } from "../routines";
import { changeDebate, dropOutside } from "./crud";
import { CONCLUDED_OUTBOX_PREFIX, hasPendingConcludedOutbox } from "./outbox";
import { step } from "./rounds";
import { type DebateRow, turnKey } from "./types";

const { debates } = schema;

export const debateWorkflowId = (debateId: string, fork = 0) =>
  fork ? `deb:${debateId}:f${fork}` : `deb:${debateId}`;

async function debateWorkflowFn(debateId: string): Promise<string> {
  return trackDurableWorkflow(async () => {
    for (let guard = 0; guard < 500; guard++) {
      const res = await DBOS.runStep(
        () => step(getDurableDeps(), debateId, { deferRoutineStart: true, clearStartIntent: true }),
        {
          name: "debate_step",
        },
      );
      if (!isDurableStopping()) {
        for (const execId of res.triggeredRoutineExecutions) {
          await DBOS.startWorkflow(registerRoutineWorkflow(), {
            workflowID: routineWorkflowId(execId),
          })(execId);
        }
      }
      if (!res.more || isDurableStopping()) return "idle";
    }
    return "limit";
  });
}

let registeredDebateWorkflow: ((debateId: string) => Promise<string>) | null = null;
export function registerDebateWorkflow() {
  registeredDebateWorkflow ??= DBOS.registerWorkflow(debateWorkflowFn, { name: "debate" });
  return registeredDebateWorkflow;
}

const SWEEP_PAGE_SIZE = 50;
const MAX_INSPECT_PER_TICK = 100;
const MAX_RECOVER_PER_TICK = 20;

const loops = new WeakMap<
  object,
  { running: Set<string>; again: Set<string>; sweepCursor: string | null; startIntentCursor: string | null }
>();
function loopState(deps: AppDeps) {
  let state = loops.get(deps.hub);
  if (!state) {
    state = { running: new Set(), again: new Set(), sweepCursor: null, startIntentCursor: null };
    loops.set(deps.hub, state);
  }
  return state;
}

export function scheduleAdvance(deps: AppDeps, debateId: string) {
  const state = loopState(deps);
  if (state.running.has(debateId)) {
    state.again.add(debateId);
    return;
  }
  if (canUseDurable(deps)) {
    deps.runtime.track(advanceDurable(deps, debateId), "debate.advance");
    return;
  }
  deps.runtime.track(advanceLocal(deps, debateId), "debate.advance");
}

async function advanceLocal(deps: AppDeps, debateId: string) {
  const state = loopState(deps);
  state.running.add(debateId);
  try {
    do {
      state.again.delete(debateId);
      for (let guard = 0; guard < 500; guard++) if (!(await step(deps, debateId)).more) break;
    } while (state.again.has(debateId));
  } finally {
    state.running.delete(debateId);
  }
}

async function debateNeedsAction(deps: AppDeps, debateId: string): Promise<boolean> {
  const [row] = await deps.db.select().from(debates).where(eq(debates.id, debateId));
  if (!row) return false;
  if (row.status === "done") return hasPendingConcludedOutbox(deps.db, debateId);
  if (row.status !== "open") return false;
  if (row.phase !== "concluding" && (await dropOutside(deps, row))) return true;
  if (
    row.phase === "human_turn" &&
    row.pendingSpeakers.every((s) => s.type === "person") &&
    row.pendingSpeakers.length > 0
  ) {
    return false;
  }
  return true;
}

async function advanceDurable(deps: AppDeps, debateId: string) {
  const state = loopState(deps);
  state.running.add(debateId);
  let waitRetries = 0;
  try {
    do {
      state.again.delete(debateId);
      if (!canUseDurable(deps)) {
        for (let guard = 0; guard < 500; guard++) if (!(await step(deps, debateId)).more) break;
        continue;
      }
      const baseId = debateWorkflowId(debateId);
      const latest = await findLatestWorkflow(baseId);
      const activeVersion = durableVersion();
      if (latest && (latest.status === "PENDING" || latest.status === "ENQUEUED")) {
        if (latest.applicationVersion === activeVersion) {
          try {
            await DBOS.retrieveWorkflow<string>(latest.workflowID).getResult();
          } catch (err) {
            log.warn("debate.workflow_wait_failed", { debateId, workflowID: latest.workflowID, err });
            if (isDurableStopping() || waitRetries >= 1) break;
            if (!(await debateNeedsAction(deps, debateId))) break;
            waitRetries++;
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (isDurableStopping()) break;
            state.again.add(debateId);
            continue;
          }
          if (await debateNeedsAction(deps, debateId)) state.again.add(debateId);
          continue;
        }
        await DBOS.cancelWorkflow(latest.workflowID);
      }
      if (!(await debateNeedsAction(deps, debateId))) break;
      const nextFork = latest ? latest.fork + 1 : 0;
      const workflowID = debateWorkflowId(debateId, nextFork);
      const handle = await DBOS.startWorkflow(registerDebateWorkflow(), { workflowID })(debateId);
      await handle.getResult();
    } while (state.again.has(debateId));
  } finally {
    state.running.delete(debateId);
    state.again.delete(debateId);
  }
}

export async function stopDebate(
  deps: AppDeps,
  row: DebateRow,
  reason: Extract<DebateEndReason, "concluded" | "deadline">,
): Promise<DebateRow | null> {
  const saved = await changeDebate(deps, row.id, (fresh) => {
    const stoppable =
      reason === "deadline"
        ? fresh.status === "open" &&
          fresh.phase !== "concluding" &&
          !!fresh.deadline &&
          fresh.deadline.getTime() <= deps.now().getTime()
        : fresh.status === "open" || fresh.status === "stalled";
    return stoppable
      ? { status: "open", stallInfo: null, pendingSpeakers: [], phase: "concluding", endReason: reason }
      : null;
  });
  if (!saved) return null;
  await closeNotifications(deps, row.workspaceId, turnKey(row.id));
  scheduleAdvance(deps, row.id);
  return saved;
}

export async function resumeDebates(deps: AppDeps): Promise<number> {
  const open = await deps.db.select().from(debates).where(eq(debates.status, "open"));
  const pendingOutboxes = await deps.db
    .select({ key: schema.effectKeys.key })
    .from(schema.effectKeys)
    .where(and(eq(schema.effectKeys.tool, "debate.concluded"), eq(schema.effectKeys.status, "pending")));
  const outboxDebateIds = pendingOutboxes
    .map((o) =>
      o.key.startsWith(CONCLUDED_OUTBOX_PREFIX) ? o.key.slice(CONCLUDED_OUTBOX_PREFIX.length) : "",
    )
    .filter((id) => id.length > 0);
  if (!canUseDurable(deps)) {
    const ids = new Set([...open.map((r) => r.id), ...outboxDebateIds]);
    for (const id of ids) scheduleAdvance(deps, id);
    return ids.size;
  }
  const activeVersion = durableVersion();
  let resumed = 0;
  const openIds = new Set(open.map((r) => r.id));
  for (const row of open) {
    const latest = await findLatestWorkflow(debateWorkflowId(row.id));
    if (!latest) {
      if (row.durableStartIntentAt !== null) {
        if (await debateNeedsAction(deps, row.id)) {
          scheduleAdvance(deps, row.id);
          resumed++;
        }
        continue;
      }
      const state = loopState(deps);
      if (!state.running.has(row.id)) {
        deps.runtime.track(advanceLocal(deps, row.id), "debate.legacy_resume");
      }
      resumed++;
      continue;
    }
    if (row.durableStartIntentAt !== null) {
      await deps.db
        .update(debates)
        .set({ durableStartIntentAt: null })
        .where(and(eq(debates.id, row.id), isNotNull(debates.durableStartIntentAt)));
    }
    if (
      (latest.status === "PENDING" || latest.status === "ENQUEUED") &&
      latest.applicationVersion === activeVersion
    ) {
      const dropped = row.phase !== "concluding" && (await dropOutside(deps, row));
      if (dropped || row.pendingSpeakers.length === 0) {
        scheduleAdvance(deps, row.id);
        resumed++;
      }
      continue;
    }
    if (latest.status === "SUCCESS") {
      if (!(await debateNeedsAction(deps, row.id))) continue;
    }
    scheduleAdvance(deps, row.id);
    resumed++;
  }
  for (const debateId of outboxDebateIds) {
    if (openIds.has(debateId)) continue;
    const latest = await findLatestWorkflow(debateWorkflowId(debateId));
    if (
      latest &&
      (latest.status === "PENDING" || latest.status === "ENQUEUED") &&
      latest.applicationVersion === activeVersion
    ) {
      scheduleAdvance(deps, debateId);
      resumed++;
      continue;
    }
    if (!latest) {
      const state = loopState(deps);
      if (!state.running.has(debateId)) {
        deps.runtime.track(advanceLocal(deps, debateId), "debate.legacy_resume");
      }
      resumed++;
      continue;
    }
    scheduleAdvance(deps, debateId);
    resumed++;
  }
  return resumed;
}

export async function debateDeadlines(deps: AppDeps) {
  const due = await deps.db
    .select()
    .from(debates)
    .where(
      and(
        eq(debates.status, "open"),
        lte(debates.deadline, deps.now()),
        sql`${debates.phase} is distinct from 'concluding'`,
      ),
    )
    .limit(50);
  for (const row of due) {
    await stopDebate(deps, row, "deadline");
  }
  const pendingOutboxes = await deps.db
    .select({ key: schema.effectKeys.key })
    .from(schema.effectKeys)
    .where(and(eq(schema.effectKeys.tool, "debate.concluded"), eq(schema.effectKeys.status, "pending")))
    .limit(20);
  for (const { key } of pendingOutboxes) {
    if (!key.startsWith(CONCLUDED_OUTBOX_PREFIX)) continue;
    const debateId = key.slice(CONCLUDED_OUTBOX_PREFIX.length);
    if (!debateId) continue;
    const [row] = await deps.db
      .select({ status: debates.status })
      .from(debates)
      .where(eq(debates.id, debateId));
    if (row?.status === "done") {
      scheduleAdvance(deps, debateId);
    } else if (!row) {
      await deps.db.delete(schema.effectKeys).where(eq(schema.effectKeys.key, key));
    }
  }
  if (canUseDurable(deps) && !isDurableStopping()) {
    const activeVersion = durableVersion();
    const state = loopState(deps);
    const seenInTick = new Set<string>();
    const intentStartCursor = state.startIntentCursor;
    let intentCursor = intentStartCursor;
    let intentWrapped = false;
    let intentInspected = 0;
    let intentRecovered = 0;
    while (
      intentInspected < MAX_INSPECT_PER_TICK &&
      intentRecovered < MAX_RECOVER_PER_TICK &&
      !isDurableStopping()
    ) {
      const pageLimit = Math.min(SWEEP_PAGE_SIZE, MAX_INSPECT_PER_TICK - intentInspected);
      const intentFilter = intentWrapped
        ? intentCursor !== null && intentStartCursor !== null
          ? and(gt(debates.id, intentCursor), lte(debates.id, intentStartCursor))
          : intentStartCursor !== null
            ? lte(debates.id, intentStartCursor)
            : undefined
        : intentCursor !== null
          ? gt(debates.id, intentCursor)
          : undefined;
      const intentWhere = intentFilter
        ? and(eq(debates.status, "open"), isNotNull(debates.durableStartIntentAt), intentFilter)
        : and(eq(debates.status, "open"), isNotNull(debates.durableStartIntentAt));
      const pendingStarts = await deps.db
        .select({ id: debates.id })
        .from(debates)
        .where(intentWhere)
        .orderBy(asc(debates.id))
        .limit(pageLimit);
      for (const { id } of pendingStarts) {
        if (
          isDurableStopping() ||
          intentInspected >= MAX_INSPECT_PER_TICK ||
          intentRecovered >= MAX_RECOVER_PER_TICK
        ) {
          break;
        }
        intentCursor = id;
        state.startIntentCursor = id;
        seenInTick.add(id);
        intentInspected++;
        if (state.running.has(id)) continue;
        const latest = await findLatestWorkflow(debateWorkflowId(id));
        if (latest) {
          await deps.db
            .update(debates)
            .set({ durableStartIntentAt: null })
            .where(and(eq(debates.id, id), isNotNull(debates.durableStartIntentAt)));
          if (
            (latest.status === "PENDING" || latest.status === "ENQUEUED") &&
            latest.applicationVersion === activeVersion
          ) {
            continue;
          }
        }
        if (!(await debateNeedsAction(deps, id))) continue;
        scheduleAdvance(deps, id);
        intentRecovered++;
      }
      if (
        isDurableStopping() ||
        intentInspected >= MAX_INSPECT_PER_TICK ||
        intentRecovered >= MAX_RECOVER_PER_TICK
      ) {
        break;
      }
      if (intentWrapped && intentCursor === intentStartCursor) {
        break;
      }
      if (pendingStarts.length < pageLimit) {
        if (!intentWrapped) {
          state.startIntentCursor = null;
          intentCursor = null;
          if (intentStartCursor !== null) {
            intentWrapped = true;
            continue;
          }
        }
        break;
      }
    }
    let recovered = 0;
    const startCursor = state.sweepCursor;
    let cursor = startCursor;
    let wrapped = false;
    let inspected = 0;
    while (inspected < MAX_INSPECT_PER_TICK && recovered < MAX_RECOVER_PER_TICK && !isDurableStopping()) {
      const pageLimit = Math.min(SWEEP_PAGE_SIZE, MAX_INSPECT_PER_TICK - inspected);
      const cursorFilter = wrapped
        ? cursor !== null && startCursor !== null
          ? and(gt(debates.id, cursor), lte(debates.id, startCursor))
          : startCursor !== null
            ? lte(debates.id, startCursor)
            : undefined
        : cursor !== null
          ? gt(debates.id, cursor)
          : undefined;
      const where = cursorFilter ? and(eq(debates.status, "open"), cursorFilter) : eq(debates.status, "open");
      const page = await deps.db
        .select({ id: debates.id })
        .from(debates)
        .where(where)
        .orderBy(asc(debates.id))
        .limit(pageLimit);
      for (const { id } of page) {
        if (isDurableStopping() || inspected >= MAX_INSPECT_PER_TICK || recovered >= MAX_RECOVER_PER_TICK) {
          break;
        }
        cursor = id;
        state.sweepCursor = id;
        if (seenInTick.has(id)) continue;
        inspected++;
        if (state.running.has(id)) continue;
        const latest = await findLatestWorkflow(debateWorkflowId(id));
        if (!latest) continue;
        if (
          (latest.status === "PENDING" || latest.status === "ENQUEUED") &&
          latest.applicationVersion === activeVersion
        ) {
          continue;
        }
        if (!(await debateNeedsAction(deps, id))) continue;
        scheduleAdvance(deps, id);
        recovered++;
      }
      if (isDurableStopping() || inspected >= MAX_INSPECT_PER_TICK || recovered >= MAX_RECOVER_PER_TICK) {
        break;
      }
      if (wrapped && cursor === startCursor) {
        break;
      }
      if (page.length < pageLimit) {
        if (!wrapped) {
          state.sweepCursor = null;
          cursor = null;
          if (startCursor !== null) {
            wrapped = true;
            continue;
          }
        }
        break;
      }
    }
  }
}
