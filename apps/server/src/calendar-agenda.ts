// "What the agents will do": the future runs of the routines the person sees (by the scheduler's rule, the same
// anchor and the same `count`), the ones already in the queue, the routines that only run when something happens,
// the due dates of the issues with their assignee and delegate, and the open agent sessions. The screen separates
// people from agents with it. Every issue and session here is one the person sees (`visibleIssuesSql`), and what the
// latest runs cost shows only with view_usage, among the runs the person reads.
import type { CalendarRange, RoutineTarget } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { occurrences } from "@vanr/engine/recurrence";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { seesSpend } from "./agents";
import type { AppDeps, WorkspaceMember } from "./context";
import { estimateRoutineWithSpeakers, loadRoutineSpeakers, recentRoutineCosts } from "./estimates";
import { seesSessionSpend, toSessions } from "./issue-sessions";
import { peopleOf } from "./issues";
import { log } from "./logger";
import {
  anchorOf,
  canSeeRoutineWithAccess,
  editsRoutineWithAccess,
  isTimed,
  loadRoutineAccess,
  type RoutineAccess,
  type RoutineRow,
  seriesRule,
  targetOf,
  timedTrigger,
  triggersOf,
  USER_SKIP,
  visibleRunsSql,
} from "./routines";
import { openIssueStageSql, visibleIssuesSql } from "./work-access";

const { routines, routineExecutions, issues, issueSessions } = schema;

/** Cap per routine in the range: a routine that runs every minute doesn't fill the week. */
export const ROUTINE_TIMES_MAX = 200;
const OPEN_SESSIONS = ["pending", "active", "awaiting_input"] as const;

type Slot = Omit<CalendarRange["routines"][number], "estimate" | "canSkip" | "skipped">;

/** The routine's timed trigger and target; an unreadable one is left out of the calendar instead of failing it. */
function readable(r: RoutineRow): {
  timed: ReturnType<typeof timedTrigger>;
  target: RoutineTarget;
  triggers: ReturnType<typeof triggersOf>;
} | null {
  try {
    const triggers = triggersOf(r);
    return { timed: timedTrigger(triggers), target: targetOf(r), triggers };
  } catch {
    log.warn("calendar.routine_unreadable", { routineId: r.id });
    return null;
  }
}

export async function routineSlots(
  deps: AppDeps,
  me: WorkspaceMember,
  from: Date,
  to: Date,
): Promise<Pick<CalendarRange, "routines" | "eventRoutines">> {
  const now = deps.now();
  // Only the future: what has passed ran (or didn't) and is in the routine's history.
  const start = from > now ? from : now;
  const list: Slot[] = [];
  const eventRoutines: CalendarRange["eventRoutines"] = [];
  const active = await deps.db
    .select()
    .from(routines)
    .where(and(eq(routines.workspaceId, me.workspaceId), eq(routines.active, true)));
  const parsed = active.flatMap((row) => {
    const read = readable(row);
    return read ? [{ row, ...read, targets: [read.target] }] : [];
  });
  const access = await loadRoutineAccess(deps.db, me, parsed);
  const visible: RoutineRow[] = [];
  const targets = new Map<string, RoutineTarget>();
  for (const item of parsed) {
    const { row: r, timed, target, triggers } = item;
    if (!canSeeRoutineWithAccess(me, r, target, access)) continue;
    visible.push(r);
    targets.set(r.id, target);
    const base = { routineId: r.id, name: r.name, agentId: r.agentId, target };
    if (timed?.kind === "schedule" && start < to) {
      const anchor = anchorOf(r);
      for (const at of occurrences(seriesRule(timed.rule, anchor), {
        from: start,
        to,
        limit: ROUTINE_TIMES_MAX,
        anchor,
      }))
        list.push({ ...base, at: at.toISOString() });
    } else if (timed?.kind === "once") {
      const at = new Date(timed.at);
      if (at >= start && at < to) list.push({ ...base, at: at.toISOString() });
    }
    // A routine with many triggers: the timed one goes on the calendar, each of the others under "on event".
    for (const t of triggers)
      if (!isTimed(t))
        eventRoutines.push({ routineId: r.id, name: r.name, agentId: r.agentId, kind: t.kind });
  }
  // Already recorded and waiting their turn (a retry, the "queue one" queue).
  const ids = [...targets.keys()];
  if (ids.length) {
    const when = sql<Date>`coalesce(${routineExecutions.notBefore}, ${routineExecutions.scheduledFor}, ${routineExecutions.at})`;
    const waiting = await deps.db
      .select({ routineId: routineExecutions.routineId, at: when })
      .from(routineExecutions)
      .where(
        and(
          inArray(routineExecutions.routineId, ids),
          inArray(routineExecutions.status, ["queued", "pending"]),
          sql`${routineExecutions.trigger} is distinct from 'test'`,
          // A run recorded for a conversation the reader doesn't read stays out, as in the routine's history.
          visibleRunsSql(deps.db, me),
          gte(when, from),
          lt(when, to),
        ),
      )
      .limit(500);
    const byId = new Map(visible.map((r) => [r.id, r]));
    for (const w of waiting) {
      const r = byId.get(w.routineId);
      const target = targets.get(w.routineId);
      if (r && target)
        list.push({
          routineId: r.id,
          name: r.name,
          agentId: r.agentId,
          target,
          at: new Date(w.at).toISOString(),
          queued: true,
        });
    }
  }
  return { routines: await withCosts(deps, me, visible, list, start, to, access), eventRoutines };
}

/** The runs someone chose to skip, as `routineId|ISO time`: the agenda strikes them through, the feed leaves them out. */
export async function skippedRuns(
  deps: AppDeps,
  me: WorkspaceMember,
  ids: string[],
  from: Date,
  to: Date,
): Promise<Set<string>> {
  if (ids.length === 0 || from >= to) return new Set();
  const rows = await deps.db
    .select({ routineId: routineExecutions.routineId, at: routineExecutions.scheduledFor })
    .from(routineExecutions)
    .where(
      and(
        inArray(routineExecutions.routineId, ids),
        eq(routineExecutions.status, "skipped"),
        eq(routineExecutions.reason, USER_SKIP),
        visibleRunsSql(deps.db, me),
        gte(routineExecutions.scheduledFor, from),
        lt(routineExecutions.scheduledFor, to),
      ),
    );
  return new Set(rows.map((s) => `${s.routineId}|${s.at?.toISOString()}`));
}

/**
 * Each future run with the routine's estimated cost and "skip this one": whoever may change the routine skips a
 * time, and the skipped time stays on the screen, struck through, to undo.
 */
async function withCosts(
  deps: AppDeps,
  me: WorkspaceMember,
  visible: RoutineRow[],
  list: Slot[],
  from: Date,
  to: Date,
  access: RoutineAccess,
): Promise<CalendarRange["routines"]> {
  const shownIds = new Set(list.map((x) => x.routineId));
  const shown = visible.filter((r) => shownIds.has(r.id));
  if (shown.length === 0) return [];
  const ids = shown.map((r) => r.id);
  // What the latest runs cost is spend: only with view_usage, as on the routine's own estimate.
  const [recent, speakers, skipped] = await Promise.all([
    seesSpend(me) ? recentRoutineCosts(deps.db, ids, me) : Promise.resolve(new Map<string, number[]>()),
    loadRoutineSpeakers(deps.db, me.workspaceId, shown),
    skippedRuns(deps, me, ids, from, to),
  ]);
  const at = deps.now();
  const estimates = new Map(
    shown.map((r) => [r.id, estimateRoutineWithSpeakers(r, recent.get(r.id) ?? [], at, speakers)] as const),
  );
  // A sector's routine is editable by its creator only while they lead the sector, as on the routine's routes.
  const editable = new Set<string>();
  for (const r of shown) if (editsRoutineWithAccess(me, r, access)) editable.add(r.id);
  return list
    .flatMap((x) => {
      const estimate = estimates.get(x.routineId);
      if (!estimate) return [];
      const skip = skipped.has(`${x.routineId}|${x.at}`);
      return [
        {
          ...x,
          estimate,
          canSkip: !x.queued && editable.has(x.routineId),
          ...(skip ? { skipped: true } : {}),
        },
      ];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** Due items of the open issues the person sees whose startDate..dueDate range overlaps [fromDate, toDate]. */
export async function dueSlots(
  deps: AppDeps,
  me: WorkspaceMember,
  fromDate: string,
  toDate: string,
): Promise<CalendarRange["dueItems"]> {
  const rows = await deps.db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.workspaceId, me.workspaceId),
        visibleIssuesSql(me),
        isNull(issues.archivedAt),
        openIssueStageSql(me.workspaceId),
        isNotNull(issues.dueDate),
        gte(issues.dueDate, fromDate),
        sql`coalesce(${issues.startDate}, ${issues.dueDate}) <= ${toDate}`,
      ),
    )
    .limit(1000);
  return rows.map((r) => ({
    issueId: r.id,
    number: r.number,
    title: r.title,
    date: r.dueDate ?? "",
    startDate: r.startDate,
    projectId: r.projectId,
    priority: r.priority,
    ...peopleOf(r),
  }));
}

/** Open agent sessions of the issues the person sees, at their latest news (state, without content). */
export async function sessionSlots(
  deps: AppDeps,
  me: WorkspaceMember,
  from: Date,
  to: Date,
): Promise<CalendarRange["sessions"]> {
  const rows = await deps.db
    .select({ s: issueSessions, number: issues.number, title: issues.title })
    .from(issueSessions)
    .innerJoin(issues, eq(issues.id, issueSessions.issueId))
    .where(
      and(
        eq(issueSessions.workspaceId, me.workspaceId),
        visibleIssuesSql(me),
        isNull(issues.archivedAt),
        openIssueStageSql(me.workspaceId),
        inArray(issueSessions.state, [...OPEN_SESSIONS]),
        // The latest news is never before the row's own change: a session changed after `to` is out of range.
        lt(issueSessions.updatedAt, to),
      ),
    )
    .orderBy(desc(issueSessions.updatedAt))
    .limit(200);
  const list = await toSessions(
    deps,
    rows.map((x) => x.s),
    new Map(rows.map((x) => [x.s.issueId, { number: x.number, title: x.title }])),
    seesSessionSpend(me),
  );
  return list
    .filter((s) => s.lastActivityAt >= from.toISOString() && s.lastActivityAt < to.toISOString())
    .map((s) => ({
      sessionId: s.id,
      issueId: s.issueId,
      number: s.issueNumber,
      title: s.issueTitle,
      agentId: s.agentId,
      state: s.state,
      at: s.lastActivityAt,
    }));
}
