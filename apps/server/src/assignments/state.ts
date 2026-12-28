// Shared state helpers kept free of engine/DBOS imports so the UI can import them.
import { schema } from "@vanr/engine/db";
import { eq, max, or } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { AssignmentRow } from "./core";
import type { PlanItemRow } from "./plan";

const { assignmentEvents, messages, runnerJobs } = schema;

export const STALE_MS = 30 * 60_000;
export const MAX_TURNS = 4;
export const MAX_ROUNDS = 3;

export type StateItem = Pick<PlanItemRow, "status" | "passes" | "checks" | "turns" | "kind">;

export interface PersonPending {
  decisions: { id: string; deadlineAt: Date | null }[];
  others: number;
  submission: boolean;
}

export function itemStuck(i: StateItem): "turns" | "rounds" | null {
  if (i.status === "dropped") return null;
  if (i.status !== "done") return i.turns >= MAX_TURNS ? "turns" : null;
  return i.kind !== "fix" && i.passes !== true && i.checks >= MAX_ROUNDS ? "rounds" : null;
}

export function waitingOnPerson(s: { person: PersonPending; items: readonly StateItem[] }): boolean {
  return (
    s.person.decisions.length > 0 ||
    s.person.others > 0 ||
    s.person.submission ||
    s.items.some((i) => i.status === "blocked_on_you" || itemStuck(i) !== null)
  );
}

export function isStale(
  s: {
    status: AssignmentRow["status"];
    person: PersonPending;
    items: readonly StateItem[];
    wakeAt: Date | null;
    lastActivity: Date | null;
  },
  now: Date,
): boolean {
  return (
    s.status === "active" &&
    !waitingOnPerson(s) &&
    !(s.wakeAt && s.wakeAt > now) &&
    s.lastActivity !== null &&
    now.getTime() - s.lastActivity.getTime() > STALE_MS
  );
}

export async function lastActivityOf(
  deps: Pick<AppDeps, "db">,
  row: AssignmentRow,
  jobs?: { lastSignalAt: Date | null }[],
): Promise<Date | null> {
  const [ev] = await deps.db
    .select({ at: max(assignmentEvents.at) })
    .from(assignmentEvents)
    .where(eq(assignmentEvents.assignmentId, row.id));
  const [msg] = await deps.db
    .select({ at: max(messages.createdAt) })
    .from(messages)
    .where(or(eq(messages.threadId, row.threadId), eq(messages.id, row.threadId)));
  const jobTimes =
    jobs ??
    (await deps.db
      .select({ lastSignalAt: runnerJobs.lastSignalAt })
      .from(runnerJobs)
      .where(eq(runnerJobs.assignmentId, row.id)));
  const all = [ev?.at, msg?.at, ...jobTimes.map((t) => t.lastSignalAt), row.startedAt].filter(
    (d): d is Date => d instanceof Date,
  );
  return all.length ? new Date(Math.max(...all.map((d) => d.getTime()))) : null;
}
