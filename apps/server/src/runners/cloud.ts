// The session and the bill of the agent's cloud machine. The machine opens on first use, stays on while the agent
// works and pauses on its own after the workspace's idle time (the provider does that; here we persist the
// confirmed deadline in `cloud_pause_at`). Each closed session becomes minutes per day in `cloud_usage`; before
// every op the server checks the workspace's daily limit, the agent's monthly budget, and the network policy.
import type { CloudEnvironmentUsage } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import type { NetworkPolicyFrame, OpArgs } from "@vanr/engine/runner-protocol";
import { and, eq, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { ToolInputError } from "../runtime/tools";
import {
  type CloudCallOpts,
  type CloudOp,
  type CloudResults,
  type ComputerProvider,
  type ScreenAction,
  ScreenActionError,
  type ScreenResult,
} from "./cloud-provider";
import { networkPolicyFor } from "./network";

const { agents, agentEnvironments, cloudUsage, sandboxPolicies } = schema;

const MIN = 60_000;
/** Slack past the command's time before the automatic pause (a command can't pause halfway). */
const EXEC_MARGIN_MS = 60_000;

interface CloudLimits {
  idleMinutes: number;
  dailyMinutes: number;
  monthlyMinutes: number;
}

type EnvironmentRow = typeof agentEnvironments.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

const isNotFoundError = (err: unknown) => {
  const name = (err as { name?: string })?.name;
  return name === "NotFoundError" || name === "SandboxNotFoundError";
};

function normalizeDomains(domains: readonly string[]): string[] {
  return [...new Set(domains.map((d) => d.trim().toLowerCase()))].sort();
}

export function sameNetworkPolicy(a: NetworkPolicyFrame | null, b: NetworkPolicyFrame): boolean {
  if (!a || a.mode !== b.mode) return false;
  if (a.mode !== "allowlist") return true;
  const da = normalizeDomains(a.domains);
  const db = normalizeDomains(b.domains);
  return da.length === db.length && da.every((d, i) => d === db[i]);
}

/** True when `next` may forbid traffic that `prev` (or an unknown legacy policy) allowed. */
export function isNetworkTightened(prev: NetworkPolicyFrame | null, next: NetworkPolicyFrame): boolean {
  if (!prev) return true;
  if (sameNetworkPolicy(prev, next)) return false;
  if (next.mode === "open") return false;
  if (prev.mode === "open") return true;
  if (next.mode === "off") return true;
  if (prev.mode === "off") return false;
  const allowed = new Set(normalizeDomains(next.domains));
  return normalizeDomains(prev.domains).some((d) => !allowed.has(d));
}

async function readCloudLimits(
  db: Db | Tx,
  workspaceId: string,
  agentMonthlyMinutes: number | null,
): Promise<CloudLimits> {
  const [s] = await db.select().from(sandboxPolicies).where(eq(sandboxPolicies.workspaceId, workspaceId));
  return {
    idleMinutes: s?.cloudIdleMinutes ?? 10,
    dailyMinutes: s?.minutesPerDay ?? 120,
    monthlyMinutes: agentMonthlyMinutes ?? s?.cloudMonthlyMinutes ?? 600,
  };
}

/** Splits `[from, to]` into UTC day buckets whose integer seconds sum to `round((to - from) / 1000)`. */
export function splitByDay(from: Date, to: Date): { day: string; seconds: number }[] {
  const startMs = from.getTime();
  const endMs = to.getTime();
  if (endMs <= startMs) return [];
  const totalSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  const slices: { day: string; whole: number; fracMs: number; index: number }[] = [];
  let at = startMs;
  let index = 0;
  let wholeSum = 0;
  while (at < endMs) {
    const day = dayOf(new Date(at));
    const next = Math.min(endMs, Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * MIN);
    const ms = next - at;
    const whole = Math.floor(ms / 1000);
    slices.push({ day, whole, fracMs: ms % 1000, index });
    wholeSum += whole;
    index++;
    at = next;
  }
  const remainder = totalSeconds - wholeSum;
  if (remainder > 0) {
    const order = [...slices].sort((a, b) => b.fracMs - a.fracMs || a.index - b.index);
    for (let i = 0; i < remainder && i < order.length; i++) {
      const target = order[i];
      if (target) target.whole += 1;
    }
  }
  return slices.filter((s) => s.whole > 0).map((s) => ({ day: s.day, seconds: s.whole }));
}

/** Adds `from`..`to` to the days (UTC) it fell on. */
async function charge(db: Db | Tx, workspaceId: string, agentId: string, from: Date, to: Date) {
  for (const { day, seconds } of splitByDay(from, to)) {
    await db
      .insert(cloudUsage)
      .values({ agentId, workspaceId, day, seconds })
      .onConflictDoUpdate({
        target: [cloudUsage.agentId, cloudUsage.day],
        set: { seconds: sql`${cloudUsage.seconds} + ${seconds}` },
      });
  }
}

/** Ops in progress per agent, in this process: with one running, the machine didn't pause for being idle. */
const inflight = new Map<string, number>();
const busy = (agentId: string) => (inflight.get(agentId) ?? 0) > 0;
/** The furthest pause deadline an op in progress was given, per agent: a later, shorter op doesn't move it closer. */
const deadlines = new Map<string, number>();
/** Sandboxes whose last `setNetwork` failed ambiguously before confirmed destruction in DB. */
const uncertainNetworkSandboxes = new Set<string>();
const effectiveCloudNetwork = (row: EnvironmentRow): NetworkPolicyFrame | null =>
  row.cloudSandboxId && uncertainNetworkSandboxes.has(row.cloudSandboxId) ? null : row.cloudNetwork;

/** Test-only hook to simulate a process restart dropping in-memory uncertain sandbox tracking. */
export function resetUncertainNetworkSandboxesForTest() {
  uncertainNetworkSandboxes.clear();
}

/** Confirmed persisted deadline when present; legacy rows (`cloudPauseAt IS NULL`) fall back to `cloudSeenAt + idleMs`. */
const pauseDeadlineFor = (row: EnvironmentRow, idleMs: number) =>
  row.cloudPauseAt ? row.cloudPauseAt.getTime() : (row.cloudSeenAt?.getTime() ?? 0) + idleMs;

/**
 * Closes the session that started at `since` and charges `since`..`until`, once: whoever comes later (another screen
 * read, another command at the same time) finds the session already closed and doesn't charge again.
 * When `expectedPauseAt` is supplied, the close also requires `cloud_pause_at` to match so a concurrently extended
 * deadline is never closed out from under an admission.
 */
async function closeSession(
  deps: AppDeps,
  row: EnvironmentRow,
  since: Date,
  until: Date,
  expectedPauseAt: Date | null | "any",
): Promise<EnvironmentRow | null> {
  return deps.db.transaction(async (tx) => {
    const conds = [eq(agentEnvironments.agentId, row.agentId), eq(agentEnvironments.cloudSince, since)];
    if (expectedPauseAt !== "any") {
      conds.push(
        expectedPauseAt === null
          ? isNull(agentEnvironments.cloudPauseAt)
          : eq(agentEnvironments.cloudPauseAt, expectedPauseAt),
      );
    }
    const [updated] = await tx
      .update(agentEnvironments)
      .set({ cloudSince: null, cloudPauseAt: null, updatedAt: deps.now() })
      .where(and(...conds))
      .returning();
    if (!updated) return null;
    await charge(tx, row.workspaceId, row.agentId, since, until);
    return updated;
  });
}

/** An open session whose automatic pause has passed: closes it and charges up to the pause. */
async function settleIfOpen(
  deps: AppDeps,
  workspaceId: string,
  row: EnvironmentRow,
): Promise<EnvironmentRow> {
  if (!row.cloudSince || (!row.cloudPauseAt && !row.cloudSeenAt) || busy(row.agentId)) return row;
  const limits = await readCloudLimits(deps.db, workspaceId, row.monthlyMinutes);
  const pausedAt = pauseDeadlineFor(row, limits.idleMinutes * MIN);
  if (deps.now().getTime() < pausedAt) return row;
  const closed = await closeSession(deps, row, row.cloudSince, new Date(pausedAt), row.cloudPauseAt);
  if (closed) return closed;
  const [fresh] = await deps.db
    .select()
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, row.agentId));
  return fresh ?? row;
}

/** Seconds used in the day and in the month, with the open session up to `now`. */
async function readUsed(db: Db | Tx, row: EnvironmentRow | undefined, agentId: string, now: Date) {
  const [today] = await db
    .select({ s: cloudUsage.seconds })
    .from(cloudUsage)
    .where(and(eq(cloudUsage.agentId, agentId), eq(cloudUsage.day, dayOf(now))));
  const [month] = await db
    .select({ s: sql<number>`coalesce(sum(${cloudUsage.seconds}), 0)::int` })
    .from(cloudUsage)
    .where(and(eq(cloudUsage.agentId, agentId), like(cloudUsage.day, `${monthOf(now)}-%`)));
  // The open session may have started last month: the month counts only this month's part.
  const monthStart = Date.parse(`${monthOf(now)}-01T00:00:00.000Z`);
  const open = row?.cloudSince
    ? Math.max(0, Math.round((now.getTime() - Math.max(monthStart, row.cloudSince.getTime())) / 1000))
    : 0;
  // The open session may have started yesterday: the day counts only today's part.
  const midnight = Date.parse(`${dayOf(now)}T00:00:00.000Z`);
  const openToday = row?.cloudSince
    ? Math.max(0, Math.round((now.getTime() - Math.max(midnight, row.cloudSince.getTime())) / 1000))
    : 0;
  return { day: (today?.s ?? 0) + openToday, month: Number(month?.s ?? 0) + open };
}

/**
 * Reads the session row, agent active state, limits, and consolidated usage from one REPEATABLE READ READ ONLY
 * snapshot, so a concurrent `closeSession` never leaves the open session and the newly charged interval both counted.
 */
async function usageSnapshot(deps: AppDeps, workspaceId: string, agentId: string) {
  const now = deps.now();
  return deps.db.transaction(
    async (tx) => {
      const [row] = await tx.select().from(agentEnvironments).where(eq(agentEnvironments.agentId, agentId));
      const [agent] = await tx
        .select({ workspaceId: agents.workspaceId, archivedAt: agents.archivedAt })
        .from(agents)
        .where(eq(agents.id, agentId));
      const limits = await readCloudLimits(tx, workspaceId, row?.monthlyMinutes ?? null);
      const usage = await readUsed(tx, row, agentId, now);
      return { row, agent, limits, now, ...usage };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Pauses or deletes the machine and, once the provider confirmed it, closes the open session and charges up to now.
 * When the provider refuses (or the installation has none now), nothing is forgotten: the session keeps counting
 * until the machine's own idle pause, and a machine that wasn't deleted keeps its id, so the next close tries again.
 * In the agent's turn with the admissions: a machine an op is opening is closed once it has its id, and the
 * decision reads the environment again there (a delete skips an agent back on the cloud, a pause one started
 * again). Returns whether the machine is closed.
 */
export function closeCloud(deps: AppDeps, agentId: string, how: "pause" | "kill"): Promise<boolean> {
  return oneAtATime(agentId, async () => {
    const [row] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(eq(agentEnvironments.agentId, agentId));
    if (!row?.cloudSandboxId) return true;
    if (how === "kill" ? row.cloud : row.status !== "stopped") return true;
    return closeNow(deps, row, how);
  });
}

async function closeNow(
  deps: AppDeps,
  row: EnvironmentRow,
  how: "pause" | "kill",
  onClosed?: (at: Date) => void,
): Promise<boolean> {
  const { agentId } = row;
  const id = row.cloudSandboxId;
  if (!id) return true;
  const done = deps.cloud
    ? await (how === "pause" ? deps.cloud.pause(id) : deps.cloud.kill(id)).then(
        () => true,
        (err) => {
          if (how === "kill" && isNotFoundError(err)) return true;
          log.warn(`cloud.${how}_failed`, { err, agentId });
          return false;
        },
      )
    : false;
  if (!done) return false;
  const current = await settleIfOpen(deps, row.workspaceId, row);
  const now = deps.now();
  if (current.cloudSince) {
    const closed = await closeSession(deps, current, current.cloudSince, now, "any");
    if (!closed) {
      const [fresh] = await deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, agentId));
      if (fresh?.cloudSince && fresh.cloudSandboxId === id) {
        await closeSession(deps, fresh, fresh.cloudSince, now, "any");
      }
    }
  }
  await deps.db
    .update(agentEnvironments)
    .set({
      cloudSince: null,
      cloudPauseAt: null,
      ...(how === "kill" ? { cloudSandboxId: null, cloudNetwork: null } : {}),
      updatedAt: now,
    })
    .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
  if (how === "kill") uncertainNetworkSandboxes.delete(id);
  onClosed?.(now);
  return true;
}

/**
 * Reconciles a cloud agent's machine against the current effective network policy.
 * - Widening on a running machine writes `cloudNetwork: null` before calling `setNetwork` (write-ahead
 *   invalidation) and updates `cloudNetwork` after success; if write-ahead fails, `setNetwork` is never called.
 *   On `setNetwork` or final DB write failure it pauses (or kills) fail-closed while DB already holds `null`.
 * - Tightening on a running machine pauses immediately (falling back to kill) and preserves the previous
 *   `cloudNetwork` so the next admission kills and recreates cleanly.
 * - Unknown (`cloudNetwork === null`) or uncertain sandboxes are always killed when the effective policy is not
 *   `open`, even if paused/idle-settled or after a server restart; under `open` (when not uncertain in memory)
 *   a running sandbox with `cloudNetwork === null` applies `setNetwork(id, open)` and persists `open`.
 * - Orphaned/retained sandboxes (`!row.cloud && row.cloudSandboxId`) left behind after a failed delete kill
 *   are always force-killed regardless of network mode or idle expiry.
 */
export function reconcileCloudNetwork(deps: AppDeps, workspaceId: string, agentId: string): Promise<boolean> {
  return oneAtATime(agentId, async () => {
    const [row] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.workspaceId, workspaceId)));
    if (!row || (!row.cloud && !row.cloudSandboxId)) return true;
    const id = row.cloudSandboxId;
    if (!id) return true;
    if (!row.cloud) return closeNow(deps, row, "kill");
    const uncertain = uncertainNetworkSandboxes.has(id);
    const storedNetwork = effectiveCloudNetwork(row);
    const network = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
    if (sameNetworkPolicy(storedNetwork, network)) return true;
    if (uncertain || (row.cloudNetwork === null && network.mode !== "open")) {
      // Previous widening failed ambiguously or DB holds unknown `cloudNetwork: null`: always kill when the
      // policy is not `open` (or still uncertain in memory), even if paused/idle-settled or after a restart.
      const killed = await closeNow(deps, row, "kill");
      if (!killed && row.cloudNetwork !== null) {
        await deps.db
          .update(agentEnvironments)
          .set({ cloudNetwork: null, updatedAt: deps.now() })
          .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)))
          .catch((retryDbErr) => {
            log.warn("cloud.invalidate_network_retry_failed", { err: retryDbErr, agentId });
          });
      }
      return killed;
    }
    if (!row.cloudSince) return true;
    if (network.mode !== "open" && isNetworkTightened(storedNetwork, network)) {
      return (await closeNow(deps, row, "pause")) || (await closeNow(deps, row, "kill"));
    }
    if (!deps.cloud) return false;
    // Write-ahead invalidation: durably persist `cloudNetwork: null` before mutating the provider.
    // If this write fails, abort without calling `setNetwork` so DB stays 100% truthful across restarts.
    if (row.cloudNetwork !== null) {
      try {
        await deps.db
          .update(agentEnvironments)
          .set({ cloudNetwork: null, updatedAt: deps.now() })
          .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
      } catch (dbErr) {
        log.warn("cloud.invalidate_network_failed", { err: dbErr, agentId });
        return false;
      }
    }
    try {
      await deps.cloud.setNetwork(id, network);
      await deps.db
        .update(agentEnvironments)
        .set({ cloudNetwork: network, updatedAt: deps.now() })
        .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
      return true;
    } catch (err) {
      log.warn("cloud.reconcile_network_failed", { err, agentId });
      // DB already durably contains `cloudNetwork: null` from the write-ahead step above.
      uncertainNetworkSandboxes.add(id);
      const closed = (await closeNow(deps, row, "pause")) || (await closeNow(deps, row, "kill"));
      if (closed) uncertainNetworkSandboxes.delete(id);
      return closed;
    }
  });
}

/** Reconciles every cloud sandbox in `workspaceId` after a workspace network/sandbox policy update. */
export async function reconcileWorkspaceCloudNetwork(deps: AppDeps, workspaceId: string): Promise<boolean> {
  // Include rows whose cloudSandboxId is still null so admissions mid-create queue and reconcile right after,
  // and rows whose cloud flag was cleared while a cloudSandboxId is still retained after a failed kill.
  const rows = await deps.db
    .select({ agentId: agentEnvironments.agentId })
    .from(agentEnvironments)
    .where(
      and(
        eq(agentEnvironments.workspaceId, workspaceId),
        or(eq(agentEnvironments.cloud, true), isNotNull(agentEnvironments.cloudSandboxId)),
      ),
    );
  const results = await Promise.all(rows.map((r) => reconcileCloudNetwork(deps, workspaceId, r.agentId)));
  return results.every(Boolean);
}

/** What the screen shows: the machine's state and the minutes used against the day's limit and the month's budget. */
export async function cloudUsageOf(
  deps: AppDeps,
  workspaceId: string,
  agentId: string,
): Promise<CloudEnvironmentUsage> {
  // Serialize settlement with admission (`withCloud`) and `endOp` so an in-flight `keepAlive` is never closed.
  await oneAtATime(agentId, async () => {
    const [found] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(eq(agentEnvironments.agentId, agentId));
    if (found) await settleIfOpen(deps, workspaceId, found);
  });
  const snap = await usageSnapshot(deps, workspaceId, agentId);
  return {
    state: !snap.row?.cloudSandboxId ? "none" : snap.row.cloudSince ? "running" : "paused",
    usedTodayMinutes: Math.floor(snap.day / 60),
    usedMonthMinutes: Math.floor(snap.month / 60),
    dailyMinutes: snap.limits.dailyMinutes,
    monthlyMinutes: snap.limits.monthlyMinutes,
    agentMonthlyMinutes: snap.row?.monthlyMinutes ?? null,
    idleMinutes: snap.limits.idleMinutes,
  };
}

/**
 * Opening the session (checking the limit, starting or creating the machine), closing it, settling usage,
 * reconciling network policies and an op's end are one at a time per agent, in this process.
 */
const opening = new Map<string, Promise<unknown>>();
async function oneAtATime<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const before = opening.get(agentId) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(fn);
  const tail = mine.catch(() => {});
  opening.set(agentId, tail);
  try {
    return await mine;
  } finally {
    if (opening.get(agentId) === tail) opening.delete(agentId);
  }
}

/**
 * A session on the agent's machine: checks the limit, opens the session (creates or starts the machine again),
 * applies the workspace's and the agent's network, runs `fn` and moves the automatic pause back to the idle time.
 * `opMs`: how long the op may take (the machine doesn't pause in the middle of it). `note`: the machine was gone
 * or replaced under a tightened network policy.
 */
async function withCloud<T>(
  deps: AppDeps,
  input: { workspaceId: string; agentId: string; opMs: number; signal?: AbortSignal },
  fn: (provider: ComputerProvider, id: string, remainingMs: () => number) => Promise<T>,
): Promise<{ data: T; note: string | null }> {
  const provider = deps.cloud;
  if (!provider) throw new ToolInputError("This installation has no cloud environment.");
  const { workspaceId, agentId, signal } = input;
  const { id, note, deadlineAt } = await oneAtATime(agentId, async () => {
    if (signal?.aborted) throw new ToolInputError("The run was stopped before the cloud command started.");
    const [found] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(eq(agentEnvironments.agentId, agentId));
    if (!found || found.workspaceId !== workspaceId || !found.cloud)
      throw new ToolInputError("You have no environment. Ask a person to give you one in your settings.");
    // Read in the same turn as every other admission: an op that waited behind environment_stop doesn't run.
    if (found.status === "stopped")
      throw new ToolInputError("Your environment is stopped. Call environment_start first.");
    if (found.status === "archived") throw new ToolInputError("Not done: this agent was archived.");
    await settleIfOpen(deps, workspaceId, found);
    const snap = await usageSnapshot(deps, workspaceId, agentId);
    // Revalidate the authoritative snapshot row (never fall back to the stale pre-settle `found` row).
    const row = snap.row;
    if (!row || row.workspaceId !== workspaceId || !row.cloud)
      throw new ToolInputError("You have no environment. Ask a person to give you one in your settings.");
    if (row.status === "stopped")
      throw new ToolInputError("Your environment is stopped. Call environment_start first.");
    if (row.status === "archived") throw new ToolInputError("Not done: this agent was archived.");
    if (!snap.agent || snap.agent.workspaceId !== workspaceId || snap.agent.archivedAt !== null)
      throw new ToolInputError("Not done: this agent was archived.");
    if (signal?.aborted) throw new ToolInputError("The run was stopped before the cloud command started.");
    const { limits, now } = snap;
    const idleMs = limits.idleMinutes * MIN;
    const monthly = snap.month >= limits.monthlyMinutes * 60;
    if (monthly || snap.day >= limits.dailyMinutes * 60) {
      // An op still running keeps its machine: the idle pause comes after it ends.
      if (row.cloudSince && !busy(agentId)) await closeNow(deps, row, "pause");
      throw new ToolInputError(
        monthly
          ? `Your cloud environment used this month's ${limits.monthlyMinutes} minutes. Tell the person; whoever edits you can raise it in your environment settings.`
          : `Your cloud environment used today's ${limits.dailyMinutes} minutes. It works again tomorrow (UTC), or a person can raise the daily limit.`,
      );
    }
    let network = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
    let id = row.cloudSandboxId;
    let note: string | null = null;
    // Never longer than what is left of the day's limit or the month's budget, never shorter than an op in
    // progress was promised.
    const leftMs =
      Math.min(limits.monthlyMinutes * 60 - snap.month, limits.dailyMinutes * 60 - snap.day) * 1000;
    const promised = Math.max(0, (deadlines.get(agentId) ?? 0) - now.getTime());
    const awake = Math.min(Math.max(idleMs, input.opMs, promised), leftMs);
    if (awake <= 0)
      throw new ToolInputError("Your cloud environment has no time left under its daily or monthly budget.");
    let activeDeadlineAt = now.getTime() + awake;
    let closedAt = 0;
    let createdUnderNetwork: NetworkPolicyFrame | null = null;
    let dbCloudNetwork: NetworkPolicyFrame | null = row.cloudNetwork;
    const markClosed = (at: Date) => {
      closedAt = Math.max(closedAt, at.getTime());
    };
    const prevDeadline = deadlines.get(agentId);
    let admitted = false;
    deadlines.set(agentId, activeDeadlineAt);
    try {
      const createFresh = async (createNetwork: NetworkPolicyFrame) => {
        let freshAwake = awake;
        if (closedAt > 0) {
          // Re-read the ledger after closing the previous session so rounding never exceeds the budget.
          const postSnap = await usageSnapshot(deps, workspaceId, agentId);
          const postLeftMs =
            Math.min(
              postSnap.limits.monthlyMinutes * 60 - postSnap.month,
              postSnap.limits.dailyMinutes * 60 - postSnap.day,
            ) * 1000;
          if (postLeftMs <= 0)
            throw new ToolInputError(
              "Your cloud environment has no time left under its daily or monthly budget.",
            );
          freshAwake = Math.min(Math.max(idleMs, input.opMs, promised), postLeftMs);
        }
        const startedAtMs = Math.max(deps.now().getTime(), closedAt);
        const startedAt = new Date(startedAtMs);
        if (freshAwake <= 0)
          throw new ToolInputError(
            "Your cloud environment has no time left under its daily or monthly budget.",
          );
        const freshDeadlineAt = startedAtMs + freshAwake;
        const freshId = await provider.create({
          idleMs: freshAwake,
          network: createNetwork,
          metadata: { workspaceId, agentId },
        });
        try {
          await deps.db
            .update(agentEnvironments)
            .set({
              cloudSandboxId: freshId,
              cloudSince: startedAt,
              cloudSeenAt: startedAt,
              cloudPauseAt: new Date(freshDeadlineAt),
              cloudNetwork: null,
              updatedAt: startedAt,
            })
            .where(eq(agentEnvironments.agentId, agentId));
        } catch (dbErr) {
          await provider.kill(freshId).catch(() => {});
          throw dbErr;
        }
        activeDeadlineAt = freshDeadlineAt;
        deadlines.set(agentId, freshDeadlineAt);
        createdUnderNetwork = createNetwork;
        dbCloudNetwork = null;
        return freshId;
      };

      const storedNetwork = effectiveCloudNetwork(row);
      if (id && !isNetworkTightened(storedNetwork, network) && dbCloudNetwork !== null) {
        // Write-ahead invalidation: durably persist `cloudNetwork: null` before calling resume/keepAlive/setNetwork.
        // If this write fails, abort immediately with zero provider mutations.
        await deps.db
          .update(agentEnvironments)
          .set({ cloudNetwork: null, updatedAt: deps.now() })
          .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
        dbCloudNetwork = null;
      }
      if (!row.cloudSince) {
        if (id && isNetworkTightened(storedNetwork, network)) {
          // Never resume processes under a previously more permissive (or unknown) network policy.
          await provider.kill(id).catch((err) => {
            if (!isNotFoundError(err)) throw err;
          });
          await deps.db
            .update(agentEnvironments)
            .set({
              cloudSandboxId: null,
              cloudSince: null,
              cloudPauseAt: null,
              cloudNetwork: null,
              updatedAt: now,
            })
            .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
          uncertainNetworkSandboxes.delete(id);
          id = null;
          note =
            "Your cloud environment was made again with the new network policy: the files from before are gone.";
        } else if (id) {
          let resumed: boolean;
          try {
            resumed = await provider.resume(id, awake);
          } catch (err) {
            // Ambiguous resume failure: try pausing; if pause also fails, record worst-case billing window.
            const paused = await provider.pause(id).then(
              () => true,
              (pauseErr) => isNotFoundError(pauseErr),
            );
            if (!paused) {
              log.warn("cloud.resume_ambiguous", { err, agentId });
              await deps.db
                .update(agentEnvironments)
                .set({
                  cloudSince: now,
                  cloudSeenAt: now,
                  cloudPauseAt: new Date(activeDeadlineAt),
                  updatedAt: now,
                })
                .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
            }
            throw err;
          }
          if (!resumed) {
            id = null;
            note = "Your cloud environment was made again: the files from before are gone.";
          }
        }
        if (!id) {
          id = await createFresh(network);
        } else {
          try {
            await deps.db
              .update(agentEnvironments)
              .set({
                cloudSandboxId: id,
                cloudSince: now,
                cloudSeenAt: now,
                cloudPauseAt: new Date(activeDeadlineAt),
                updatedAt: now,
              })
              .where(eq(agentEnvironments.agentId, agentId));
          } catch (dbErr) {
            // Sandbox is already running on the provider; pause (or kill) so it never runs unbilled.
            let stopped = await provider.pause(id).then(
              () => true,
              (pauseErr) => isNotFoundError(pauseErr),
            );
            if (!stopped) {
              stopped = await provider.kill(id).then(
                () => true,
                (killErr) => {
                  if (isNotFoundError(killErr)) return true;
                  log.warn("cloud.resume_rollback_kill_failed", { err: killErr, agentId });
                  return false;
                },
              );
            }
            if (!stopped) {
              // Both pause and kill failed: persist the worst-case billing window and invalidate cloudNetwork.
              log.warn("cloud.resume_rollback_ambiguous", { err: dbErr, agentId });
              try {
                await deps.db
                  .update(agentEnvironments)
                  .set({
                    cloudSince: now,
                    cloudSeenAt: now,
                    cloudPauseAt: new Date(activeDeadlineAt),
                    cloudNetwork: null,
                    updatedAt: now,
                  })
                  .where(
                    and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)),
                  );
              } catch (fallbackErr) {
                log.warn("cloud.resume_rollback_persist_failed", { err: fallbackErr, agentId });
              }
            }
            throw dbErr;
          }
        }
      } else if (id && isNetworkTightened(storedNetwork, network)) {
        // Active sandbox with tighter or unknown policy: close/kill immediately and create a clean one.
        if (!(await closeNow(deps, row, "kill", markClosed))) {
          throw new Error("Could not replace the cloud sandbox after a network policy restriction.");
        }
        note =
          "Your cloud environment was made again with the new network policy: the files from before are gone.";
        id = await createFresh(network);
      } else if (id) {
        try {
          await provider.keepAlive(id, awake);
          await deps.db
            .update(agentEnvironments)
            .set({ cloudPauseAt: new Date(activeDeadlineAt), cloudSeenAt: now, updatedAt: now })
            .where(
              and(
                eq(agentEnvironments.agentId, agentId),
                eq(agentEnvironments.cloudSandboxId, id),
                eq(agentEnvironments.cloudSince, row.cloudSince),
              ),
            );
        } catch (err) {
          if (isNotFoundError(err)) {
            await closeSession(deps, row, row.cloudSince, now, "any");
            markClosed(now);
            await deps.db
              .update(agentEnvironments)
              .set({ cloudSandboxId: null, cloudNetwork: null, updatedAt: now })
              .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
            uncertainNetworkSandboxes.delete(id);
            note = "Your cloud environment was made again: the files from before are gone.";
            id = await createFresh(network);
          } else {
            const paused = !busy(agentId) && (await closeNow(deps, row, "pause"));
            if (!paused) {
              // Ambiguous keepAlive failure: preserve worst-case deadline so we never underbill.
              const worstCase = new Date(Math.max(row.cloudPauseAt?.getTime() ?? 0, activeDeadlineAt));
              log.warn("cloud.keep_alive_ambiguous", { err, agentId });
              await deps.db
                .update(agentEnvironments)
                .set({ cloudPauseAt: worstCase, updatedAt: now })
                .where(
                  and(
                    eq(agentEnvironments.agentId, agentId),
                    eq(agentEnvironments.cloudSandboxId, id),
                    eq(agentEnvironments.cloudSince, row.cloudSince),
                  ),
                );
            }
            throw err;
          }
        }
      }
      if (!id) throw new Error("cloud sandbox missing");
      // Re-read network policy after create/resume/keepAlive so a concurrent tightening never admits under old rules.
      let latestNetwork = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
      const baseNetwork = createdUnderNetwork ?? storedNetwork;
      if (isNetworkTightened(baseNetwork, latestNetwork)) {
        const [createdRow] = await deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, agentId));
        if (createdRow?.cloudSandboxId === id) {
          if (!(await closeNow(deps, createdRow, "kill", markClosed))) {
            throw new Error("Could not replace the cloud sandbox after a network policy restriction.");
          }
        }
        note =
          "Your cloud environment was made again with the new network policy: the files from before are gone.";
        id = await createFresh(latestNetwork);
        const afterRecreate = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
        if (isNetworkTightened(latestNetwork, afterRecreate)) {
          const [secondRow] = await deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, agentId));
          if (secondRow?.cloudSandboxId === id) await closeNow(deps, secondRow, "kill");
          throw new ToolInputError(
            "The network policy changed while starting your cloud environment. Try again.",
          );
        }
        latestNetwork = afterRecreate;
      }
      network = latestNetwork;
      // Defensive write-ahead guard if any path leaves `dbCloudNetwork` non-null after resume/keepAlive.
      if (dbCloudNetwork !== null) {
        try {
          await deps.db
            .update(agentEnvironments)
            .set({ cloudNetwork: null, updatedAt: deps.now() })
            .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
          dbCloudNetwork = null;
        } catch (dbErr) {
          const [fresh] = await deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, agentId))
            .catch(() => [undefined]);
          if (fresh?.cloudSandboxId === id) {
            (await closeNow(deps, fresh, "pause").catch(() => false)) ||
              (await closeNow(deps, fresh, "kill").catch(() => false));
          } else {
            const paused = await provider.pause(id).then(
              () => true,
              (pauseErr) => isNotFoundError(pauseErr),
            );
            if (!paused) await provider.kill(id).catch(() => {});
          }
          throw dbErr;
        }
      }
      // The network may have changed since the last time (a domain allowed, a workspace that turned it off).
      try {
        await provider.setNetwork(id, network);
        await deps.db
          .update(agentEnvironments)
          .set({ cloudNetwork: network, updatedAt: deps.now() })
          .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
      } catch (err) {
        // Fail closed even when another op is in flight: never let processes continue under stale rules.
        // DB already durably contains `cloudNetwork: null` from the write-ahead step (or createFresh) above.
        uncertainNetworkSandboxes.add(id);
        try {
          const [fresh] = await deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, agentId));
          if (fresh && fresh.cloudSandboxId === id) {
            const closed = (await closeNow(deps, fresh, "pause")) || (await closeNow(deps, fresh, "kill"));
            if (closed) uncertainNetworkSandboxes.delete(id);
          }
        } catch (closeErr) {
          log.warn("cloud.set_network_close_failed", { err: closeErr, agentId });
          await provider.kill(id).catch((directErr) => {
            if (!isNotFoundError(directErr))
              log.warn("cloud.invalidate_direct_kill_failed", { err: directErr, agentId });
          });
        }
        throw err;
      }
      // Re-read network policy after setNetwork so a concurrent tightening never admits under old rules.
      const postNetwork = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
      if (isNetworkTightened(network, postNetwork)) {
        const [fresh] = await deps.db
          .select()
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, agentId));
        if (fresh?.cloudSandboxId === id && !(await closeNow(deps, fresh, "kill", markClosed))) {
          throw new Error("Could not destroy the cloud sandbox after a network policy restriction.");
        }
        throw new ToolInputError(
          "The network policy changed while starting your cloud environment. Try again.",
        );
      }
      if (signal?.aborted) {
        if (!busy(agentId)) {
          const [fresh] = await deps.db
            .select()
            .from(agentEnvironments)
            .where(eq(agentEnvironments.agentId, agentId));
          if (fresh && fresh.cloudSandboxId === id) await closeNow(deps, fresh, "pause");
        }
        throw new ToolInputError("The run was stopped before the cloud command started.");
      }
      // Counts the op before letting go of the turn: whoever comes next doesn't close the session as idle mid-op.
      inflight.set(agentId, (inflight.get(agentId) ?? 0) + 1);
      admitted = true;
      return { id, note, deadlineAt: activeDeadlineAt };
    } finally {
      if (!admitted) {
        if (!busy(agentId)) deadlines.delete(agentId);
        else if (prevDeadline !== undefined) deadlines.set(agentId, prevDeadline);
        else deadlines.delete(agentId);
      }
    }
  });
  const remainingMs = () => Math.max(0, deadlineAt - deps.now().getTime());
  try {
    return { data: await fn(provider, id, remainingMs), note };
  } finally {
    // In the agent's turn: an op admitted meanwhile sets its own deadline after this one, not before.
    await oneAtATime(agentId, () => endOp(deps, provider, { workspaceId, agentId, id })).catch((err) =>
      log.warn("cloud.end_failed", { err, agentId }),
    );
  }
}

/**
 * The end of an op: the last one moves the automatic pause back to the idle time, never past what is left of the
 * day's limit or the month's budget. With less left than that, the machine pauses now, so the bill stops there.
 */
async function endOp(
  deps: AppDeps,
  provider: ComputerProvider,
  input: { workspaceId: string; agentId: string; id: string },
) {
  const { workspaceId, agentId, id } = input;
  const left = (inflight.get(agentId) ?? 1) - 1;
  if (left > 0) inflight.set(agentId, left);
  else {
    inflight.delete(agentId);
    deadlines.delete(agentId);
  }
  await deps.db
    .update(agentEnvironments)
    .set({ cloudSeenAt: deps.now() })
    .where(eq(agentEnvironments.agentId, agentId));
  if (left > 0) return;
  const snap = await usageSnapshot(deps, workspaceId, agentId);
  const { row, limits } = snap;
  const idleMs = limits.idleMinutes * MIN;
  if (!row?.cloudSince || row.cloudSandboxId !== id) return;
  if (row.cloudNetwork === null || uncertainNetworkSandboxes.has(id)) {
    // Never extend a sandbox whose network state is unknown or uncertain; try to destroy it or let it expire.
    await closeNow(deps, row, "kill");
    return;
  }
  const leftMs =
    Math.min(limits.monthlyMinutes * 60 - snap.month, limits.dailyMinutes * 60 - snap.day) * 1000;
  if (leftMs < idleMs) await closeNow(deps, row, "pause");
  else {
    const keepAt = deps.now().getTime();
    try {
      await provider.keepAlive(id, idleMs);
      await deps.db
        .update(agentEnvironments)
        .set({ cloudPauseAt: new Date(keepAt + idleMs), updatedAt: new Date(keepAt) })
        .where(
          and(
            eq(agentEnvironments.agentId, agentId),
            eq(agentEnvironments.cloudSandboxId, id),
            eq(agentEnvironments.cloudSince, row.cloudSince),
          ),
        );
    } catch (err) {
      if (isNotFoundError(err)) {
        await closeSession(deps, row, row.cloudSince, new Date(keepAt), "any");
        await deps.db
          .update(agentEnvironments)
          .set({ cloudSandboxId: null, cloudNetwork: null, updatedAt: new Date(keepAt) })
          .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
        uncertainNetworkSandboxes.delete(id);
      } else {
        // Ambiguous failure: preserve worst-case deadline rather than shrinking below what may have applied.
        const worstCase = new Date(Math.max(row.cloudPauseAt?.getTime() ?? 0, keepAt + idleMs));
        log.warn("cloud.end_keep_alive_ambiguous", { err, agentId });
        await deps.db
          .update(agentEnvironments)
          .set({ cloudPauseAt: worstCase, updatedAt: new Date(keepAt) })
          .where(
            and(
              eq(agentEnvironments.agentId, agentId),
              eq(agentEnvironments.cloudSandboxId, id),
              eq(agentEnvironments.cloudSince, row.cloudSince),
            ),
          );
      }
    }
  }
}

/** A file or command op on the agent's machine (the same ones a paired runner takes). */
export async function cloudCall<O extends CloudOp>(
  deps: AppDeps,
  input: { workspaceId: string; agentId: string; op: O; args: OpArgs<O>; timeoutMs?: number } & CloudCallOpts,
): Promise<CloudResults[O]> {
  const opMs = input.op === "exec" ? (input.timeoutMs ?? 60_000) + EXEC_MARGIN_MS : 0;
  const { data, note } = await withCloud(deps, { ...input, opMs }, (provider, id, remainingMs) =>
    provider.call(id, input.op, input.args, {
      ...(input.onOutput ? { onOutput: input.onOutput } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      connectTimeoutMs: remainingMs(),
    }),
  );
  // The machine was made again: the command says so on stderr, as the runner warns about a read-only folder.
  if (note && input.op === "exec") {
    const r = data as CloudResults["exec"];
    r.stderr = `${note}\n${r.stderr}`;
  }
  return data;
}

/** An action on the machine's screen, in the same session and the same minute count as the commands. */
export async function cloudScreen(
  deps: AppDeps,
  input: { workspaceId: string; agentId: string; action: ScreenAction; signal?: AbortSignal },
): Promise<ScreenResult> {
  const opMs = ((input.action.duration ?? 0) + 30) * 1000 + EXEC_MARGIN_MS;
  try {
    const { data, note } = await withCloud(deps, { ...input, opMs }, (provider, id, remainingMs) =>
      provider.screen(id, input.action, {
        ...(input.signal ? { signal: input.signal } : {}),
        connectTimeoutMs: remainingMs(),
      }),
    );
    return note ? { ...data, text: `${note}\n${data.text}` } : data;
  } catch (err) {
    if (err instanceof ScreenActionError) throw new ToolInputError(err.message);
    throw err;
  }
}
