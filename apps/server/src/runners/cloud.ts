// The session and the bill of the agent's cloud machine. The machine opens on first use, stays on while the agent
// works and pauses on its own after the workspace's idle time (the provider does that; here we only work out when
// it did). Each closed session becomes minutes per day in `cloud_usage`; before every op the server checks the
// workspace's daily limit and the agent's monthly budget.
import type { CloudEnvironmentUsage } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import type { OpArgs } from "@vanr/engine/runner-protocol";
import { and, eq, like, sql } from "drizzle-orm";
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

const { agentEnvironments, cloudUsage, sandboxPolicies } = schema;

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

/** Adds `from`..`to` to the days (UTC) it fell on. */
async function charge(db: Db | Tx, workspaceId: string, agentId: string, from: Date, to: Date) {
  let at = from.getTime();
  const end = to.getTime();
  while (at < end) {
    const day = dayOf(new Date(at));
    const next = Math.min(end, Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * MIN);
    const seconds = Math.round((next - at) / 1000);
    if (seconds > 0)
      await db
        .insert(cloudUsage)
        .values({ agentId, workspaceId, day, seconds })
        .onConflictDoUpdate({
          target: [cloudUsage.agentId, cloudUsage.day],
          set: { seconds: sql`${cloudUsage.seconds} + ${seconds}` },
        });
    at = next;
  }
}

/** Ops in progress per agent, in this process: with one running, the machine didn't pause for being idle. */
const inflight = new Map<string, number>();
const busy = (agentId: string) => (inflight.get(agentId) ?? 0) > 0;
/** The furthest pause deadline an op in progress was given, per agent: a later, shorter op doesn't move it closer. */
const deadlines = new Map<string, number>();
/**
 * The auto-pause deadline last confirmed with the provider for an active session, so changing `cloudIdleMinutes`
 * mid-session doesn't alter when `settle` closes and bills a VM still running under its previous timeout.
 */
const appliedDeadlines = new Map<string, { sandboxId: string; since: number; pauseAt: number }>();

const setAppliedDeadline = (agentId: string, sandboxId: string, since: Date, pauseAt: number) => {
  appliedDeadlines.set(agentId, { sandboxId, since: since.getTime(), pauseAt });
};

const pauseDeadlineFor = (row: EnvironmentRow, idleMs: number) => {
  const entry = appliedDeadlines.get(row.agentId);
  if (
    entry &&
    entry.sandboxId === row.cloudSandboxId &&
    row.cloudSince &&
    entry.since === row.cloudSince.getTime()
  )
    return entry.pauseAt;
  return (row.cloudSeenAt?.getTime() ?? 0) + idleMs;
};

/**
 * Closes the session that started at `since` and charges `since`..`until`, once: whoever comes later (another screen
 * read, another command at the same time) finds the session already closed and doesn't charge again.
 */
async function closeSession(
  deps: AppDeps,
  row: EnvironmentRow,
  since: Date,
  until: Date,
): Promise<EnvironmentRow | null> {
  const closed = await deps.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(agentEnvironments)
      .set({ cloudSince: null, updatedAt: deps.now() })
      .where(and(eq(agentEnvironments.agentId, row.agentId), eq(agentEnvironments.cloudSince, since)))
      .returning();
    if (!updated) return null;
    await charge(tx, row.workspaceId, row.agentId, since, until);
    return updated;
  });
  if (closed && appliedDeadlines.get(row.agentId)?.since === since.getTime()) {
    appliedDeadlines.delete(row.agentId);
  }
  return closed;
}

/** An open session whose automatic pause has passed: closes it and charges up to the pause. */
async function settleIfOpen(
  deps: AppDeps,
  workspaceId: string,
  row: EnvironmentRow,
): Promise<EnvironmentRow> {
  if (!row.cloudSince || !row.cloudSeenAt || busy(row.agentId)) return row;
  const limits = await readCloudLimits(deps.db, workspaceId, row.monthlyMinutes);
  const pausedAt = pauseDeadlineFor(row, limits.idleMinutes * MIN);
  if (deps.now().getTime() < pausedAt) return row;
  const closed = await closeSession(deps, row, row.cloudSince, new Date(pausedAt));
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
 * Reads the session row, limits, and consolidated usage from one REPEATABLE READ READ ONLY snapshot, so a
 * concurrent `closeSession` never leaves the open session and the newly charged interval both counted.
 */
async function usageSnapshot(deps: AppDeps, workspaceId: string, agentId: string) {
  const now = deps.now();
  return deps.db.transaction(
    async (tx) => {
      const [row] = await tx.select().from(agentEnvironments).where(eq(agentEnvironments.agentId, agentId));
      const limits = await readCloudLimits(tx, workspaceId, row?.monthlyMinutes ?? null);
      const usage = await readUsed(tx, row, agentId, now);
      return { row, limits, now, ...usage };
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

async function closeNow(deps: AppDeps, row: EnvironmentRow, how: "pause" | "kill"): Promise<boolean> {
  const { agentId } = row;
  const id = row.cloudSandboxId;
  if (!id) return true;
  const done = deps.cloud
    ? await (how === "pause" ? deps.cloud.pause(id) : deps.cloud.kill(id)).then(
        () => true,
        (err) => {
          log.warn(`cloud.${how}_failed`, { err, agentId });
          return false;
        },
      )
    : false;
  if (!done) return false;
  const current = await settleIfOpen(deps, row.workspaceId, row);
  const now = deps.now();
  if (current.cloudSince) await closeSession(deps, current, current.cloudSince, now);
  await deps.db
    .update(agentEnvironments)
    .set({ cloudSince: null, ...(how === "kill" ? { cloudSandboxId: null } : {}), updatedAt: now })
    .where(and(eq(agentEnvironments.agentId, agentId), eq(agentEnvironments.cloudSandboxId, id)));
  return true;
}

/** What the screen shows: the machine's state and the minutes used against the day's limit and the month's budget. */
export async function cloudUsageOf(
  deps: AppDeps,
  workspaceId: string,
  agentId: string,
): Promise<CloudEnvironmentUsage> {
  const [found] = await deps.db
    .select()
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, agentId));
  if (found) await settleIfOpen(deps, workspaceId, found);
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
 * Opening the session (checking the limit, starting or creating the machine), closing it and an op's end are one at
 * a time per agent, in this process: two calls at once without an open session would create two machines, one left
 * running with no owner, and a close that read the id before an open wrote it would leave that machine on.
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
 * and was made again.
 */
async function withCloud<T>(
  deps: AppDeps,
  input: { workspaceId: string; agentId: string; opMs: number },
  fn: (provider: ComputerProvider, id: string) => Promise<T>,
): Promise<{ data: T; note: string | null }> {
  const provider = deps.cloud;
  if (!provider) throw new ToolInputError("This installation has no cloud environment.");
  const { workspaceId, agentId } = input;
  const { id, note } = await oneAtATime(agentId, async () => {
    const [found] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(eq(agentEnvironments.agentId, agentId));
    if (!found?.cloud)
      throw new ToolInputError("You have no environment. Ask a person to give you one in your settings.");
    // Read in the same turn as every other admission: an op that waited behind environment_stop doesn't run.
    if (found.status === "stopped")
      throw new ToolInputError("Your environment is stopped. Call environment_start first.");
    const settled = await settleIfOpen(deps, workspaceId, found);
    const snap = await usageSnapshot(deps, workspaceId, agentId);
    const row = snap.row ?? settled;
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
    const network = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
    let id = row.cloudSandboxId;
    let note: string | null = null;
    // Never longer than what is left of the day's limit or the month's budget, never shorter than an op in
    // progress was promised.
    const leftMs =
      Math.min(limits.monthlyMinutes * 60 - snap.month, limits.dailyMinutes * 60 - snap.day) * 1000;
    const promised = Math.max(0, (deadlines.get(agentId) ?? 0) - now.getTime());
    const awake = Math.min(Math.max(idleMs, input.opMs, promised), leftMs);
    deadlines.set(agentId, now.getTime() + awake);
    if (!row.cloudSince) {
      if (id && !(await provider.resume(id, awake))) {
        id = null;
        note = "Your cloud environment was made again: the files from before are gone.";
      }
      if (!id) id = await provider.create({ idleMs: awake, network, metadata: { workspaceId, agentId } });
      await deps.db
        .update(agentEnvironments)
        .set({ cloudSandboxId: id, cloudSince: now, cloudSeenAt: now, updatedAt: now })
        .where(eq(agentEnvironments.agentId, agentId));
      setAppliedDeadline(agentId, id, now, now.getTime() + awake);
    } else if (id) {
      await provider.keepAlive(id, awake);
      setAppliedDeadline(agentId, id, row.cloudSince, now.getTime() + awake);
    }
    if (!id) throw new Error("cloud sandbox missing");
    // The network may have changed since the last time (a domain allowed, a workspace that turned it off).
    try {
      await provider.setNetwork(id, network);
    } catch (err) {
      // Left on with the rules from before, what was running inside would go on under them: paused again.
      const [fresh] = await deps.db
        .select()
        .from(agentEnvironments)
        .where(eq(agentEnvironments.agentId, agentId));
      if (fresh && !busy(agentId)) await closeNow(deps, fresh, "pause");
      throw err;
    }
    // Counts the op before letting go of the turn: whoever comes next doesn't close the session as idle mid-op.
    inflight.set(agentId, (inflight.get(agentId) ?? 0) + 1);
    return { id, note };
  });
  try {
    return { data: await fn(provider, id), note };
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
  const leftMs =
    Math.min(limits.monthlyMinutes * 60 - snap.month, limits.dailyMinutes * 60 - snap.day) * 1000;
  if (leftMs < idleMs) await closeNow(deps, row, "pause");
  else {
    const keepAt = deps.now().getTime();
    const ok = await provider.keepAlive(id, idleMs).then(
      () => true,
      () => false,
    );
    if (ok) setAppliedDeadline(agentId, id, row.cloudSince, keepAt + idleMs);
  }
}

/** A file or command op on the agent's machine (the same ones a paired runner takes). */
export async function cloudCall<O extends CloudOp>(
  deps: AppDeps,
  input: { workspaceId: string; agentId: string; op: O; args: OpArgs<O>; timeoutMs?: number } & CloudCallOpts,
): Promise<CloudResults[O]> {
  const opMs = input.op === "exec" ? (input.timeoutMs ?? 60_000) + EXEC_MARGIN_MS : 0;
  const { data, note } = await withCloud(deps, { ...input, opMs }, (provider, id) =>
    provider.call(id, input.op, input.args, {
      ...(input.onOutput ? { onOutput: input.onOutput } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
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
    const { data, note } = await withCloud(deps, { ...input, opMs }, (provider, id) =>
      provider.screen(id, input.action, input.signal ? { signal: input.signal } : {}),
    );
    return note ? { ...data, text: `${note}\n${data.text}` } : data;
  } catch (err) {
    if (err instanceof ScreenActionError) throw new ToolInputError(err.message);
    throw err;
  }
}
