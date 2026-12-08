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

async function cloudLimits(
  deps: Pick<AppDeps, "db">,
  workspaceId: string,
  agentId: string,
): Promise<CloudLimits> {
  const [s] = await deps.db
    .select()
    .from(sandboxPolicies)
    .where(eq(sandboxPolicies.workspaceId, workspaceId));
  const [c] = await deps.db
    .select({ monthlyMinutes: agentEnvironments.monthlyMinutes })
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, agentId));
  return {
    idleMinutes: s?.cloudIdleMinutes ?? 10,
    dailyMinutes: s?.minutesPerDay ?? 120,
    monthlyMinutes: c?.monthlyMinutes ?? s?.cloudMonthlyMinutes ?? 600,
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
 * Closes the session that started at `since` and charges `since`..`until`, once: whoever comes later (another screen
 * read, another command at the same time) finds the session already closed and doesn't charge again.
 */
async function closeSession(
  deps: AppDeps,
  row: EnvironmentRow,
  since: Date,
  until: Date,
): Promise<EnvironmentRow | null> {
  return deps.db.transaction(async (tx) => {
    const [closed] = await tx
      .update(agentEnvironments)
      .set({ cloudSince: null, updatedAt: deps.now() })
      .where(and(eq(agentEnvironments.agentId, row.agentId), eq(agentEnvironments.cloudSince, since)))
      .returning();
    if (!closed) return null;
    await charge(tx, row.workspaceId, row.agentId, since, until);
    return closed;
  });
}

/** An open session whose automatic pause has passed: closes it and charges up to the pause. */
async function settle(deps: AppDeps, row: EnvironmentRow, idleMs: number): Promise<EnvironmentRow> {
  if (!row.cloudSince || !row.cloudSeenAt || busy(row.agentId)) return row;
  const pausedAt = row.cloudSeenAt.getTime() + idleMs;
  if (deps.now().getTime() < pausedAt) return row;
  const closed = await closeSession(deps, row, row.cloudSince, new Date(pausedAt));
  if (closed) return closed;
  const [fresh] = await deps.db
    .select()
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, row.agentId));
  return fresh ?? row;
}

/** Seconds used in the day and in the month, with the open session up to now. */
async function used(deps: AppDeps, row: EnvironmentRow | undefined, agentId: string) {
  const now = deps.now();
  const [today] = await deps.db
    .select({ s: cloudUsage.seconds })
    .from(cloudUsage)
    .where(and(eq(cloudUsage.agentId, agentId), eq(cloudUsage.day, dayOf(now))));
  const [month] = await deps.db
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
  const limits = await cloudLimits(deps, row.workspaceId, agentId);
  const current = await settle(deps, row, limits.idleMinutes * MIN);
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
  const limits = await cloudLimits(deps, workspaceId, agentId);
  const [found] = await deps.db
    .select()
    .from(agentEnvironments)
    .where(eq(agentEnvironments.agentId, agentId));
  const row = found ? await settle(deps, found, limits.idleMinutes * MIN) : undefined;
  const u = await used(deps, row, agentId);
  return {
    state: !row?.cloudSandboxId ? "none" : row.cloudSince ? "running" : "paused",
    usedTodayMinutes: Math.floor(u.day / 60),
    usedMonthMinutes: Math.floor(u.month / 60),
    dailyMinutes: limits.dailyMinutes,
    monthlyMinutes: limits.monthlyMinutes,
    agentMonthlyMinutes: row?.monthlyMinutes ?? null,
    idleMinutes: limits.idleMinutes,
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
    const limits = await cloudLimits(deps, workspaceId, agentId);
    const idleMs = limits.idleMinutes * MIN;
    const [found] = await deps.db
      .select()
      .from(agentEnvironments)
      .where(eq(agentEnvironments.agentId, agentId));
    if (!found?.cloud)
      throw new ToolInputError("You have no environment. Ask a person to give you one in your settings.");
    // Read in the same turn as every other admission: an op that waited behind environment_stop doesn't run.
    if (found.status === "stopped")
      throw new ToolInputError("Your environment is stopped. Call environment_start first.");
    const row = await settle(deps, found, idleMs);
    const u = await used(deps, row, agentId);
    const monthly = u.month >= limits.monthlyMinutes * 60;
    if (monthly || u.day >= limits.dailyMinutes * 60) {
      // An op still running keeps its machine: the idle pause comes after it ends.
      if (row.cloudSince && !busy(agentId)) await closeNow(deps, row, "pause");
      throw new ToolInputError(
        monthly
          ? `Your cloud environment used this month's ${limits.monthlyMinutes} minutes. Tell the person; whoever edits you can raise it in your environment settings.`
          : `Your cloud environment used today's ${limits.dailyMinutes} minutes. It works again tomorrow (UTC), or a person can raise the daily limit.`,
      );
    }
    const network = await networkPolicyFor(deps, { workspaceId, agentId, sectorId: null });
    const now = deps.now();
    let id = row.cloudSandboxId;
    let note: string | null = null;
    // Never longer than what is left of the day's limit or the month's budget, never shorter than an op in
    // progress was promised.
    const leftMs = Math.min(limits.monthlyMinutes * 60 - u.month, limits.dailyMinutes * 60 - u.day) * 1000;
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
    } else if (id) {
      await provider.keepAlive(id, awake);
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
  const limits = await cloudLimits(deps, workspaceId, agentId);
  const idleMs = limits.idleMinutes * MIN;
  const [row] = await deps.db.select().from(agentEnvironments).where(eq(agentEnvironments.agentId, agentId));
  if (!row?.cloudSince || row.cloudSandboxId !== id) return;
  const u = await used(deps, row, agentId);
  const leftMs = Math.min(limits.monthlyMinutes * 60 - u.month, limits.dailyMinutes * 60 - u.day) * 1000;
  if (leftMs < idleMs) await closeNow(deps, row, "pause");
  else await provider.keepAlive(id, idleMs).catch(() => {});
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
