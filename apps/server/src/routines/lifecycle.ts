import type { RoutinePolicy } from "@vanr/contract";
import { can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { channelInWorkspace, openDm } from "../channels";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { postMessage } from "../messages";
import { notify } from "../notify/notifications";
import { type Outcome, RETRYABLE, retryDelayMs } from "./common";
import type { ExecutionRow, RoutineRow } from "./schemas";
import { storedTargetOf } from "./schemas";

const { routineExecutions, routines, agents, members, sectorMembers } = schema;
export async function updateRun(
  deps: AppDeps,
  id: string,
  set: Partial<ExecutionRow>,
  from?: ExecutionRow["status"][],
): Promise<ExecutionRow | null> {
  const [row] = await deps.db
    .update(routineExecutions)
    .set(set)
    .where(and(eq(routineExecutions.id, id), from ? inArray(routineExecutions.status, from) : undefined))
    .returning();
  return row ?? null;
}
export async function release(deps: AppDeps, routineId: string, claimedAt: Date) {
  await deps.db
    .update(routines)
    .set({ runningSince: null, runningUntil: null })
    .where(and(eq(routines.id, routineId), eq(routines.runningSince, claimedAt)));
}

export async function finishRun(
  deps: AppDeps,
  run: ExecutionRow,
  outcome: Outcome & { dedupeKey?: null },
  from: ExecutionRow["status"][] = ["pending", "queued", "running"],
): Promise<ExecutionRow | null> {
  const [row] = await deps.db
    .update(routineExecutions)
    .set({
      status: outcome.status,
      reason: outcome.reason ?? null,
      summary: outcome.summary,
      summaryKey: outcome.summaryKey,
      summaryVars: { ...(run.summaryVars ?? {}), ...(outcome.summaryVars ?? {}) },
      channelId: outcome.channelId ?? run.channelId,
      threadId: outcome.threadId ?? null,
      messageId: outcome.messageId ?? null,
      runId: outcome.runId ?? null,
      wouldDo: outcome.wouldDo ?? null,
      finishedAt: deps.now(),
      ...(outcome.dedupeKey === null ? { dedupeKey: null } : {}),
    })
    .where(and(eq(routineExecutions.id, run.id), inArray(routineExecutions.status, from)))
    .returning();
  return row ?? null;
}

export async function completeRun(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
  outcome: Outcome,
) {
  const result = await deps.db.transaction(async (tx) => {
    const scoped = { ...deps, db: tx };
    const done = await finishRun(scoped, run, outcome);
    if (!done) return null;
    if (run.startedAt && run.trigger !== "test") await release(scoped, routine.id, run.startedAt);
    return { done, after: await afterRun(scoped, routine, policy, done) };
  });
  if (result?.after?.notice) await notify(deps, result.after.notice);
  if (result?.after?.failed)
    await alertFailure(deps, routine, policy, result.done, result.after.failed.paused);
  return result?.done ?? null;
}

async function afterRun(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
): Promise<{ notice: Parameters<typeof notify>[1] | null; failed?: { paused: boolean } } | null> {
  const { db } = deps;
  const target = storedTargetOf(routine);
  if (run.trigger === "test") return null;
  if (run.status === "failed" && RETRYABLE.has(run.reason ?? "") && run.attempt <= policy.retries) {
    const root = run.retryOf ?? run.id;
    const attempt = run.attempt + 1;
    const retryVars =
      typeof run.summaryVars?.emailBinding === "string"
        ? { emailBinding: run.summaryVars.emailBinding }
        : null;
    await db
      .insert(routineExecutions)
      .values({
        id: newId("rrun"),
        routineId: routine.id,
        at: deps.now(),
        status: "queued",
        trigger: "retry",
        dedupeKey: `retry:${root}:${attempt}`,
        notBefore: new Date(deps.now().getTime() + retryDelayMs(run.attempt)),
        attempt,
        retryOf: root,
        payload: run.payload,
        summaryVars: retryVars,
        channelId: run.channelId,
        version: run.version,
      })
      .onConflictDoNothing();
    await updateRun(deps, run.id, { retried: true });
    return null;
  }
  if (run.status === "failed") {
    const paused = await pauseAfterFailures(deps, routine, policy);
    const notice: Parameters<typeof notify>[1] = {
      workspaceId: routine.workspaceId,
      userId: routine.createdBy,
      kind: "routine_alert",
      groupKey: `routine:${routine.id}`,
      ...(routine.agentId ? { actor: { type: "agent" as const, id: routine.agentId } } : {}),
      source: { routineId: routine.id, label: routine.name },
      latest: {
        title: routine.name,
        text: (paused
          ? `Paused after ${policy.pauseAfterFailures} failed runs in a row. ${run.summary ?? ""}`
          : (run.summary ?? "")
        ).slice(0, 160),
      },
    };
    return { notice, failed: { paused } };
  }
  if (run.status === "ok" && (target.kind === "file" || target.kind === "debate"))
    return {
      notice: {
        workspaceId: routine.workspaceId,
        userId: routine.createdBy,
        kind: "routine_report",
        groupKey: `routine:${routine.id}`,
        ...(routine.agentId ? { actor: { type: "agent" as const, id: routine.agentId } } : {}),
        source: { routineId: routine.id, label: routine.name },
        latest: { title: routine.name, ...(run.summary ? { text: run.summary.slice(0, 160) } : {}) },
      },
    };
  return null;
}

async function failureStreak(deps: AppDeps, routineId: string): Promise<number> {
  const ended = sql`coalesce(${routineExecutions.finishedAt}, ${routineExecutions.at})`;
  const counted = and(
    eq(routineExecutions.routineId, routineId),
    eq(routineExecutions.retried, false),
    sql`coalesce(${routineExecutions.trigger}, '') <> 'test'`,
  );
  const [good] = await deps.db
    .select({ at: sql<string | null>`max(${ended})` })
    .from(routineExecutions)
    .where(and(counted, inArray(routineExecutions.status, ["ok", "silent"])));
  const [streak] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(routineExecutions)
    .where(
      and(
        counted,
        eq(routineExecutions.status, "failed"),
        ...(good?.at ? [sql`${ended} > ${good.at}::timestamptz`] : []),
      ),
    );
  return streak?.n ?? 0;
}

async function alertFailure(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
  paused: boolean,
) {
  if (policy.alert === "off") return;
  const streak = await failureStreak(deps, routine.id);
  if (!paused && streak !== 1 && streak % 3 !== 0) return;
  const { db } = deps;
  if (!routine.agentId) return alertOverseers(deps, routine, run, streak, paused);
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, routine.agentId), isNull(agents.archivedAt)));
  if (!agent) return;
  const target = storedTargetOf(routine);
  const channelId =
    policy.alert === "channel" && target.kind === "channel"
      ? target.channelId
      : await openDm(db, {
          workspaceId: routine.workspaceId,
          userId: routine.createdBy,
          other: { type: "agent", id: agent.id },
        });
  const channel = await channelInWorkspace(db, routine.workspaceId, channelId);
  if (!channel || channel.archivedAt) return;
  const summary = (run.summary ?? "").slice(0, 300);
  const template = paused ? "routine.paused" : streak > 1 ? "routine.failedStreak" : "routine.failed";
  const body = paused
    ? `The routine "${routine.name}" failed ${streak} times in a row and paused itself. ${summary}`
    : streak > 1
      ? `The routine "${routine.name}" failed ${streak} times in a row. ${summary}`
      : `The routine "${routine.name}" failed. ${summary}`;
  try {
    await postMessage(deps, {
      workspaceId: routine.workspaceId,
      channel,
      author: { type: "agent", id: agent.id },
      body: body.trim(),
      clientId: `routine-alert:${run.id}`,
      meta: {
        bodyTemplate: template,
        templateVars: { name: routine.name, count: streak, summary },
        routineAlert: { routineId: routine.id, runId: run.id, streak, paused },
      },
    });
  } catch (err) {
    log.warn("routine.alert_failed", { routineId: routine.id, err });
  }
}

async function alertOverseers(
  deps: AppDeps,
  routine: RoutineRow,
  run: ExecutionRow,
  streak: number,
  paused: boolean,
) {
  const { db } = deps;
  const leads = routine.sectorId
    ? await db
        .select({ userId: sectorMembers.userId })
        .from(sectorMembers)
        .innerJoin(
          members,
          and(eq(members.workspaceId, sectorMembers.workspaceId), eq(members.userId, sectorMembers.userId)),
        )
        .where(
          and(
            eq(sectorMembers.workspaceId, routine.workspaceId),
            eq(sectorMembers.sectorId, routine.sectorId),
            eq(sectorMembers.role, "lead"),
          ),
        )
    : [];
  const overseers = leads.length
    ? leads.map((l) => l.userId)
    : (
        await db
          .select({ userId: members.userId, role: members.role })
          .from(members)
          .where(eq(members.workspaceId, routine.workspaceId))
      )
        .filter((m) => can(m.role, "configure"))
        .map((m) => m.userId);
  const summary = (run.summary ?? "").slice(0, 160);
  const text = paused
    ? `Failed ${streak} times in a row and paused itself. ${summary}`
    : streak > 1
      ? `Failed ${streak} times in a row. ${summary}`
      : summary;
  for (const userId of overseers) {
    if (userId === routine.createdBy) continue;
    await notify(deps, {
      workspaceId: routine.workspaceId,
      userId,
      kind: "routine_alert",
      groupKey: `routine:${routine.id}`,
      source: { routineId: routine.id, label: routine.name },
      latest: { title: routine.name, text: text.trim().slice(0, 160) },
    });
  }
}

async function pauseAfterFailures(deps: AppDeps, routine: RoutineRow, policy: RoutinePolicy) {
  const n = policy.pauseAfterFailures;
  if (n <= 0) return false;
  const last = await deps.db
    .select({ status: routineExecutions.status })
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routine.id),
        inArray(routineExecutions.status, ["ok", "silent", "failed"]),
        eq(routineExecutions.retried, false),
        sql`coalesce(${routineExecutions.trigger}, '') <> 'test'`,
      ),
    )
    .orderBy(desc(sql`coalesce(${routineExecutions.finishedAt}, ${routineExecutions.at})`))
    .limit(n);
  if (last.length < n || last.some((r) => r.status !== "failed")) return false;
  const [paused] = await deps.db
    .update(routines)
    .set({ active: false, nextFireAt: null, pausedReason: "failures" })
    .where(and(eq(routines.id, routine.id), eq(routines.active, true)))
    .returning({ id: routines.id });
  return !!paused;
}
