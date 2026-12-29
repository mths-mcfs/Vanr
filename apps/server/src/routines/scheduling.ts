import type { RecurrenceRule } from "@vanr/contract";
import { occurrences } from "@vanr/core/recurrence";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { CATCH_UP_MAX_MS } from "./common";
import { startRoutineRun } from "./execution";
import { fireChannel, insertFire } from "./fire";
import { anchorOf, nextRunFor, seriesRule } from "./schedule";
import { isTimed, policyOf, SERIES_ENDED, timedTrigger, triggersOf } from "./schemas";

const { routines, routineExecutions } = schema;
export const MISSED_COUNT_CAP = 1000;

function latestBefore(rule: RecurrenceRule, anchor: Date, before: Date, notBefore: Date): Date | null {
  const end = before.getTime();
  const floor = notBefore.getTime();
  for (let span = 60_000; ; span *= 2) {
    const from = Math.max(floor, end - span);
    const found = occurrences(rule, { from: new Date(from), to: before, anchor, limit: 100_000 });
    const last = found.at(-1);
    if (last) return last;
    if (from <= floor) return null;
  }
}

function countBetween(
  rule: RecurrenceRule,
  anchor: Date,
  first: Date,
  last: Date,
): { count: number; atLeast: boolean } {
  if ((rule.freq === "minutely" || rule.freq === "hourly") && !rule.count) {
    const step = Math.max(1, rule.interval ?? 1) * (rule.freq === "minutely" ? 60_000 : 3_600_000);
    return { count: Math.round((last.getTime() - first.getTime()) / step) + 1, atLeast: false };
  }
  const found = occurrences(rule, {
    from: first,
    to: new Date(last.getTime() + 1),
    anchor,
    limit: MISSED_COUNT_CAP,
  });
  return { count: found.length, atLeast: found.length >= MISSED_COUNT_CAP };
}

export async function dueRoutines(deps: AppDeps): Promise<number> {
  const { db } = deps;
  const at = deps.now();
  const due = await db
    .select()
    .from(routines)
    .where(and(eq(routines.active, true), lte(routines.nextFireAt, at)))
    .orderBy(asc(routines.nextFireAt))
    .limit(50);
  let started = 0;
  for (const row of due) {
    const first = row.nextFireAt;
    const trigger = timedTrigger(triggersOf(row));
    if (!first || !trigger) continue;
    const policy = policyOf(row);
    const anchor = anchorOf(row);
    const rule = trigger.kind === "schedule" ? seriesRule(trigger.rule, anchor) : null;
    const after = new Date(at.getTime() + 1);
    const latest = rule ? (latestBefore(rule, anchor, after, first) ?? first) : first;
    const previous = rule && latest > first ? (latestBefore(rule, anchor, latest, first) ?? first) : null;
    const next = trigger.kind === "schedule" ? nextRunFor(trigger, at, anchor) : null;
    const kind = trigger.kind === "once" ? "once" : "schedule";
    const lateMs = at.getTime() - latest.getTime();
    const late = lateMs > policy.missedWindowMin * 60_000;
    const skipLatest = late && (policy.missed === "skip" || lateMs > CATCH_UP_MAX_MS);
    const channelId = await fireChannel(db, row);
    const fire = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(routines)
        .set({
          nextFireAt: next,
          ...(next || triggersOf(row).some((t) => !isTimed(t))
            ? {}
            : { active: false, pausedReason: SERIES_ENDED }),
        })
        .where(
          and(eq(routines.id, row.id), sql`${routines.nextFireAt} = ${first.toISOString()}::timestamptz`),
        )
        .returning({ id: routines.id });
      if (!claimed) return null;
      const missed = (
        scheduledFor: Date,
        vars: Record<string, string | number>,
        count: number,
        atLeast = false,
      ) =>
        tx
          .insert(routineExecutions)
          .values({
            id: newId("rrun"),
            routineId: row.id,
            at,
            status: "skipped",
            trigger: kind,
            scheduledFor,
            reason: "missed",
            summary: `Missed ${atLeast ? "at least " : ""}${count} time(s) while the server was off`,
            summaryKey: "routines.run.missed",
            summaryVars: vars,
            finishedAt: at,
            channelId,
          })
          .onConflictDoNothing();
      if (rule && previous) {
        const { count, atLeast } = countBetween(rule, anchor, first, previous);
        await missed(
          previous,
          {
            count,
            from: first.toISOString(),
            to: previous.toISOString(),
            ...(atLeast ? { atLeast: 1 } : {}),
          },
          count,
          atLeast,
        );
      }
      if (skipLatest) {
        await missed(latest, { count: 1 }, 1);
        return null;
      }
      return insertFire(
        tx,
        at,
        row.id,
        {
          trigger: kind,
          scheduledFor: latest,
          ...(late ? { params: { lateMin: Math.round(lateMs / 60_000) } } : {}),
        },
        channelId,
      );
    });
    if (!fire) continue;
    deps.runtime.track(startRoutineRun(deps, fire), "routine.scheduled");
    started++;
  }
  return started;
}
