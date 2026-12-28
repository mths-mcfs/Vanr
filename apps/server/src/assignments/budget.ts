// Caps: USD ledger (`assignment`), plus runner job time and steps (unbilled here, not USD 0).
import type { AssignmentUsage } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import type { BudgetScope } from "@vanr/engine/usage";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";

const { assignments, assignmentWork, runnerJobs } = schema;
type AssignmentLimits = schema.AssignmentLimits;

export const DEFAULT_LIMITS: AssignmentLimits = { dollars: 5, minutes: 480, steps: 30 };
export const WARN_AT = 0.8;

export type LimitKind = keyof AssignmentLimits;
export const LIMIT_KINDS: readonly LimitKind[] = ["dollars", "minutes", "steps"];

/** Keep accounting while the USD cap is disabled so enabling it includes prior spend. */
export function assignmentScope(row: { id: string; limits: AssignmentLimits }): BudgetScope {
  return {
    kind: "assignment",
    id: row.id,
    limitUsd: row.limits.dollars ?? Number.MAX_SAFE_INTEGER,
    period: "total",
  };
}

export async function assignmentOfRun(
  deps: Pick<AppDeps, "db">,
  agentId: string,
  threadId: string | null,
): Promise<{ assignmentId: string; scope: BudgetScope } | null> {
  if (!threadId) return null;
  const [row] = await deps.db
    .select({
      id: assignments.id,
      agentId: assignments.agentId,
      limits: assignments.limits,
      status: assignments.status,
    })
    .from(assignments)
    .where(eq(assignments.threadId, threadId));
  if (!row || row.agentId !== agentId || row.status === "done" || row.status === "canceled") return null;
  return { assignmentId: row.id, scope: assignmentScope(row) };
}

export type MeasuredUsage = AssignmentUsage & { dollars: number; jobTokens: number };

export async function assignmentUsage(
  deps: Pick<AppDeps, "db" | "ledger" | "now">,
  row: { id: string; limits: AssignmentLimits },
): Promise<MeasuredUsage> {
  const now = deps.now();
  const spentUsd = await deps.ledger.spent(
    { kind: "assignment", id: row.id, limitUsd: Number.MAX_SAFE_INTEGER, period: "total" },
    now,
  );
  const [t] = await deps.db
    .select({
      seconds: sql<number>`coalesce(sum(extract(epoch from (coalesce(${runnerJobs.endedAt}, ${now.toISOString()}::timestamptz) - ${runnerJobs.startedAt}))), 0)::float`,
      tokens: sql<number>`coalesce(sum(((${runnerJobs.usage} ->> 'inputTokens')::bigint) + ((${runnerJobs.usage} ->> 'outputTokens')::bigint)), 0)::float`,
      unmeasured: sql<number>`count(*) filter (where ${runnerJobs.usage} is null and ${runnerJobs.status} in ('done','failed','interrupted','canceled'))::int`,
    })
    .from(runnerJobs)
    .where(eq(runnerJobs.assignmentId, row.id));
  const [s] = await deps.db
    .select({ n: count() })
    .from(assignmentWork)
    .where(
      and(eq(assignmentWork.assignmentId, row.id), inArray(assignmentWork.kind, ["plan", "run", "task"])),
    );
  return {
    dollars: Math.round(spentUsd * 10_000) / 10_000,
    minutes: Math.round(((t?.seconds ?? 0) / 60) * 10) / 10,
    steps: s?.n ?? 0,
    jobTokens: Math.round(t?.tokens ?? 0),
    unmeasuredJobs: t?.unmeasured ?? 0,
  };
}

export function ceilingState(limits: AssignmentLimits, usage: Pick<MeasuredUsage, LimitKind>) {
  let hit: LimitKind | null = null;
  const warn: LimitKind[] = [];
  for (const k of LIMIT_KINDS) {
    const limit = limits[k];
    if (limit === null) continue;
    const used = usage[k];
    if (used >= limit && !hit) hit = k;
    else if (used >= limit * WARN_AT) warn.push(k);
  }
  return { hit, warn };
}
