// Daily quota of the integrations (emails sent, database queries), counted in `integration_usage`
// over a 24 h window. Checking and recording happen together, in a transaction that holds a lock per
// (principal, resource, kind): without it, N parallel calls read the same total before any of them
// records and all of them go over the limit.
//
// The principal is an agent, or a sector using a resource granted to it with no agent (a process run): a sector's
// rows carry `agent_id` null and count apart from every agent's, so one sector's quota never spends another's.
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, count, eq, gte, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";

const { integrationUsage } = schema;
type Kind = (typeof integrationUsage.$inferInsert)["kind"];

const WINDOW_MS = 24 * 3600_000;

/** Who spends the quota: an agent, or a sector on its own (no agent). */
export type UsagePrincipal = { agentId: string; sectorId?: never } | { sectorId: string; agentId?: never };

type UsageInput = UsagePrincipal & { workspaceId: string; resourceId: string; kind: Kind };

/** The principal's columns, its lock key and the rows that count against it. */
function scopeOf(input: UsageInput) {
  if (input.sectorId !== undefined)
    return {
      columns: { agentId: null, sectorId: input.sectorId },
      key: `usage:sector:${input.sectorId}:${input.resourceId}:${input.kind}`,
      rows: and(eq(integrationUsage.sectorId, input.sectorId), isNull(integrationUsage.agentId)),
    };
  return {
    columns: { agentId: input.agentId, sectorId: null },
    // The agent's key as it always was: a server of the previous version still locks the same key.
    key: `usage:${input.agentId}:${input.resourceId}:${input.kind}`,
    rows: eq(integrationUsage.agentId, input.agentId),
  };
}

/** Reserves one use within the quota. Returns the reservation id, or null when the day's quota is used up. */
export async function reserveUsage(
  deps: AppDeps,
  input: UsageInput & { cap: number },
): Promise<string | null> {
  if (!(input.cap > 0)) return null;
  const at = deps.now();
  const since = new Date(at.getTime() - WINDOW_MS);
  const scope = scopeOf(input);
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.key}, 0))`);
    const [used] = await tx
      .select({ n: count() })
      .from(integrationUsage)
      .where(
        and(
          scope.rows,
          eq(integrationUsage.resourceId, input.resourceId),
          eq(integrationUsage.kind, input.kind),
          gte(integrationUsage.at, since),
        ),
      );
    if ((used?.n ?? 0) >= input.cap) return null;
    const id = newId("use");
    await tx.insert(integrationUsage).values({
      id,
      workspaceId: input.workspaceId,
      ...scope.columns,
      resourceId: input.resourceId,
      kind: input.kind,
      at,
    });
    return id;
  });
}

/** Gives the reservation back (the send failed before it went out). */
export async function releaseUsage(deps: AppDeps, id: string): Promise<void> {
  await deps.db.delete(integrationUsage).where(eq(integrationUsage.id, id));
}

/** Recording without a quota (a query with no configured limit: the use still shows on the screen). */
export async function recordUsage(deps: AppDeps, input: UsageInput): Promise<void> {
  await deps.db.insert(integrationUsage).values({
    id: newId("use"),
    workspaceId: input.workspaceId,
    ...scopeOf(input).columns,
    resourceId: input.resourceId,
    kind: input.kind,
    at: deps.now(),
  });
}
