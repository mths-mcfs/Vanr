// Transitions lock the assignment row in one transaction so concurrent writes converge.
import type {
  AssignmentExecutor,
  AssignmentHarness,
  AssignmentJoinRequest,
  AssignmentParticipants,
  AssignmentSettings,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { MODELS } from "@vanr/engine/models/catalog";
import { and, eq, inArray } from "drizzle-orm";
import type { AgentRow } from "../agents";
import type { AppDeps, WorkspaceMember } from "../context";
import { badRequest, conflict, HttpError } from "../http";
import { log } from "../logger";
import { closeNotificationGroups, closeNotifications } from "../notify/notifications";
import { canUsePlan, EXECUTOR_MODELS, executorModelOk, executorProblem } from "../runners/plans";
import type { RunnerRow } from "../runners/runners";
import {
  type AssignmentRow,
  agentOf,
  isClosed,
  managesAssignment,
  nameMap,
  personSays,
  publishAssignment,
  runnerOfAssignment,
  runningJobsOf,
} from "./core";
import {
  cancelJobs,
  copyToWiki,
  rulesOf,
  startAssignmentJob,
  stopAgentRun,
  withAssignmentJobs,
} from "./engine";
import { assignmentEvent } from "./events";
import { writePlan } from "./plan";

const {
  assignments,
  assignmentParticipants,
  assignmentJoinRequests,
  assignmentCommands,
  assignmentCommandStats,
  assignmentSubmissions,
} = schema;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const person = (me: { userId: string }) => ({ type: "person" as const, id: me.userId });

export const closedError = () => new HttpError(409, "assignment.closed", "This assignment is closed");
const submissionClosed = () =>
  conflict("assignment.submission_closed", "This submission was already answered");

async function lockAssignment(tx: Tx, id: string): Promise<AssignmentRow> {
  const [row] = await tx.select().from(assignments).where(eq(assignments.id, id)).for("update");
  if (!row || isClosed(row)) throw closedError();
  return row;
}

export const editsAgent = (me: WorkspaceMember, agent: AgentRow) =>
  can(me.role, "manage_agents") || agent.ownerUserId === me.userId;

export function requireManager(me: WorkspaceMember, row: AssignmentRow) {
  if (!managesAssignment(me, row))
    throw new HttpError(403, "assignment.forbidden", "Only the owner can change this assignment");
}

export function executorAvailable(
  runner: RunnerRow | null,
  executor: "claude_code" | "codex",
  userId: string,
): runner is RunnerRow {
  return !!runner && executorProblem(runner, executor) === null && canUsePlan(userId, runner);
}

const EXECUTOR_LABEL = { claude_code: "Claude Code", codex: "Codex" } as const;

export function requireExecutor(runner: RunnerRow | null, executor: "claude_code" | "codex", userId: string) {
  if (!runner) throw conflict("assignment.needs_environment", "Pick a runner for this assignment");
  if (!executorAvailable(runner, executor, userId))
    throw conflict(
      "assignment.executor_unavailable",
      `${EXECUTOR_LABEL[executor]} is not available on that runner`,
      {
        reason: executorProblem(runner, executor) ?? "personal_plan",
      },
    );
}

export async function environmentReady(deps: AppDeps, row: AssignmentRow) {
  const runner = await runnerOfAssignment(deps.db, row);
  if (!runner) throw conflict("assignment.needs_environment", "Pick a runner for this assignment");
  if (!deps.runners.isOnline(runner.id)) throw conflict("runner.offline", "The runner is offline");
  if (!canUsePlan(row.ownerId, runner))
    throw conflict("assignment.personal_plan", "That runner's plan is personal to who paired it");
  if (row.executor !== "agent") requireExecutor(runner, row.executor, row.ownerId);
}

const queues = new Map<string, Promise<unknown>>();

/** Per-key in-memory mutex (single process), matching engine.ts job queue. */
export function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export async function patchAssignment(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: {
    resumeJobs?: boolean;
    limits?: { dollars?: number | null; minutes?: number | null; steps?: number | null };
    dueAt?: string | null;
    commandPolicy?: AssignmentRow["commandPolicy"];
  },
): Promise<AssignmentRow> {
  const next = await deps.db.transaction(async (tx) => {
    const [fresh] = await tx.select().from(assignments).where(eq(assignments.id, row.id)).for("update");
    if (!fresh) throw closedError();
    requireManager(me, fresh);
    const given = input.limits;
    const pick = (v: number | null | undefined, was: number | null) => (v !== undefined ? v : was);
    const limits = given
      ? {
          dollars: pick(given.dollars, fresh.limits.dollars),
          minutes: pick(given.minutes, fresh.limits.minutes),
          steps: pick(
            given.steps === undefined || given.steps === null ? given.steps : Math.floor(given.steps),
            fresh.limits.steps,
          ),
        }
      : undefined;
    const [moved] = await tx
      .update(assignments)
      .set({
        ...(input.resumeJobs !== undefined ? { resumeJobs: input.resumeJobs } : {}),
        ...(input.commandPolicy !== undefined ? { commandPolicy: input.commandPolicy } : {}),
        ...(limits ? { limits } : {}),
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt ? new Date(input.dueAt) : null } : {}),
        updatedAt: deps.now(),
      })
      .where(eq(assignments.id, row.id))
      .returning();
    return moved ?? fresh;
  });
  publishAssignment(deps, next, "settings");
  return next;
}

export async function participantsOf(deps: AppDeps, row: AssignmentRow): Promise<AssignmentParticipants> {
  const list = await deps.db
    .select()
    .from(assignmentParticipants)
    .where(eq(assignmentParticipants.assignmentId, row.id))
    .orderBy(assignmentParticipants.createdAt);
  const names = await nameMap(deps.db, [row.ownerId, ...list.map((p) => p.userId)]);
  return {
    owner: { userId: row.ownerId, name: names.get(row.ownerId) ?? "" },
    participants: list.map((p) => ({ userId: p.userId, name: names.get(p.userId) ?? "", role: p.role })),
  };
}

export async function joinRequestsOf(deps: AppDeps, assignmentId: string): Promise<AssignmentJoinRequest[]> {
  const rows = await deps.db
    .select()
    .from(assignmentJoinRequests)
    .where(eq(assignmentJoinRequests.assignmentId, assignmentId))
    .orderBy(assignmentJoinRequests.createdAt);
  const names = await nameMap(
    deps.db,
    rows.map((r) => r.userId),
  );
  return rows.map((r) => ({
    userId: r.userId,
    name: names.get(r.userId) ?? "",
    role: r.role,
    status: r.status,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function harnessOf(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
): Promise<AssignmentHarness> {
  const agent = await agentOf(deps.db, row);
  const runner = await runnerOfAssignment(deps.db, row);
  const options: AssignmentHarness["options"] = [
    {
      kind: "agent",
      models: MODELS.map((m) => ({
        value: m.id,
        label: m.label,
        ...(m.recommended ? { recommended: true } : {}),
      })),
    },
  ];
  for (const kind of ["claude_code", "codex"] as const)
    if (executorAvailable(runner, kind, row.ownerId)) options.push({ kind, models: EXECUTOR_MODELS[kind] });
  return {
    options,
    effectiveHarness: row.executor,
    resolvedModel: row.model ?? (row.executor === "agent" ? agent.model : ""),
    modelAdjustable: managesAssignment(me, row),
  };
}

const jobRunning = () => conflict("assignment.job_running", "Wait for the running job or stop it first");

async function hasRunningJob(tx: Tx, assignmentId: string) {
  const [running] = await tx
    .select({ id: schema.runnerJobs.id })
    .from(schema.runnerJobs)
    .where(
      and(
        eq(schema.runnerJobs.assignmentId, assignmentId),
        inArray(schema.runnerJobs.status, ["queued", "running"]),
      ),
    )
    .limit(1);
  return !!running;
}

/** Locks row, rechecks manager role, and rejects stale decision fields (`assignment.changed`). */
async function lockForSettings(
  tx: Tx,
  me: WorkspaceMember,
  row: AssignmentRow,
  same: readonly ("executor" | "runnerId" | "ownerId")[],
) {
  const [fresh] = await tx.select().from(assignments).where(eq(assignments.id, row.id)).for("update");
  if (!fresh) throw closedError();
  requireManager(me, fresh);
  if (same.some((k) => fresh[k] !== row[k]))
    throw conflict("assignment.changed", "This assignment changed meanwhile; open it again");
  if (await hasRunningJob(tx, row.id)) throw jobRunning();
  return fresh;
}

export async function setHarness(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  harness: AssignmentExecutor,
  model?: string,
) {
  if (harness !== "agent") requireExecutor(await runnerOfAssignment(deps.db, row), harness, row.ownerId);
  if (model) {
    const ok = harness === "agent" ? MODELS.some((m) => m.id === model) : executorModelOk(harness, model);
    if (!ok) throw badRequest("Unknown model for this harness", { field: "model" });
  }
  const next = await withAssignmentJobs(row.id, () =>
    setHarnessOnLockedRow(deps, me, row, { harness, model }),
  );
  publishAssignment(deps, next, "settings");
  return next;
}

export function setHarnessOnLockedRow(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: { harness: AssignmentExecutor; model?: string },
): Promise<AssignmentRow> {
  return deps.db.transaction(async (tx) => {
    await lockForSettings(tx, me, row, ["runnerId", "ownerId"]);
    const [moved] = await tx
      .update(assignments)
      .set({ executor: input.harness, model: input.model || null, updatedAt: deps.now() })
      .where(eq(assignments.id, row.id))
      .returning();
    if (!moved) throw closedError();
    return moved;
  });
}

export async function setRunner(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  runner: RunnerRow,
  checkoutPath?: string,
) {
  if (row.executor !== "agent") requireExecutor(runner, row.executor, row.ownerId);
  const next = await withAssignmentJobs(row.id, () =>
    setRunnerOnLockedRow(deps, me, row, { runnerId: runner.id, checkoutPath }),
  );
  publishAssignment(deps, next, "settings");
  return next;
}

export function setRunnerOnLockedRow(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: { runnerId: string; checkoutPath?: string },
): Promise<AssignmentRow> {
  return deps.db.transaction(async (tx) => {
    await lockForSettings(tx, me, row, ["executor", "ownerId"]);
    const [moved] = await tx
      .update(assignments)
      .set({
        runnerId: input.runnerId,
        ...(input.checkoutPath !== undefined ? { checkoutPath: input.checkoutPath || null } : {}),
        updatedAt: deps.now(),
      })
      .where(eq(assignments.id, row.id))
      .returning();
    if (!moved) throw closedError();
    return moved;
  });
}

export async function settingsOf(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
): Promise<AssignmentSettings> {
  const rules = await rulesOf(deps, row.id);
  const names = await nameMap(
    deps.db,
    rules.map((r) => r.by),
  );
  const [stats] = await deps.db
    .select()
    .from(assignmentCommandStats)
    .where(eq(assignmentCommandStats.assignmentId, row.id));
  const agent = await agentOf(deps.db, row);
  return {
    rules: rules.map((r) => ({
      id: r.id,
      rule: r.rule,
      by: names.get(r.by) ?? "",
      createdAt: r.createdAt.toISOString(),
    })),
    stats: { auto: stats?.auto ?? 0, asked: stats?.asked ?? 0, blocked: stats?.blocked ?? 0 },
    agentBaseline: { commandPolicy: agent.assignmentCommandPolicy, adjustable: editsAgent(me, agent) },
  };
}

export async function tell(
  deps: AppDeps,
  row: AssignmentRow,
  userId: string,
  text: string,
): Promise<{ delivered: boolean; jobId?: string }> {
  if (row.executor === "agent") {
    await personSays(deps, row, userId, text);
    return { delivered: true };
  }
  if ((await runningJobsOf(deps.db, row.id)).length > 0) return { delivered: false };
  try {
    const job = await startAssignmentJob(deps, row, { extra: text });
    return { delivered: true, jobId: job.id };
  } catch (err) {
    if (err instanceof HttpError && err.code === "assignment.job_running") return { delivered: false };
    throw err;
  }
}

/** Evaluates `when` on post-answer state; offline runner logs without failing the answer. */
export async function tellIfPossible(
  deps: AppDeps,
  assignmentId: string,
  userId: string,
  text: string,
  when: (row: AssignmentRow) => boolean,
): Promise<boolean> {
  const [fresh] = await deps.db.select().from(assignments).where(eq(assignments.id, assignmentId));
  if (!fresh || !when(fresh)) return false;
  try {
    return (await tell(deps, fresh, userId, text)).delivered;
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    log.warn("assignment.tell_failed", { assignmentId, code: err.code });
    return false;
  }
}

export async function finishAssignment(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: { outcome: "done" | "canceled"; wiki: boolean; note?: string; submissionId?: string },
): Promise<AssignmentRow> {
  const now = deps.now();
  let next = await deps.db.transaction(async (tx) => {
    const fresh = await lockAssignment(tx, row.id);
    const pending = and(
      eq(assignmentSubmissions.assignmentId, row.id),
      eq(assignmentSubmissions.status, "pending"),
    );
    const accept = { status: "accepted" as const, decidedBy: me.userId, decidedAt: now };
    if (input.submissionId) {
      const [accepted] = await tx
        .update(assignmentSubmissions)
        .set(accept)
        .where(and(pending, eq(assignmentSubmissions.id, input.submissionId)))
        .returning();
      if (!accepted) throw submissionClosed();
    } else if (input.outcome === "done") await tx.update(assignmentSubmissions).set(accept).where(pending);
    await tx.update(assignmentSubmissions).set({ status: "superseded" }).where(pending);
    await tx
      .update(assignmentCommands)
      .set({ state: "expired" })
      .where(and(eq(assignmentCommands.assignmentId, row.id), eq(assignmentCommands.state, "pending")));
    const findings = input.note
      ? [...fresh.findings, { text: input.note, at: now.toISOString() }].slice(-100)
      : fresh.findings;
    const [moved] = await tx
      .update(assignments)
      .set({ status: input.outcome, outcome: input.outcome, closedAt: now, findings, updatedAt: now })
      .where(eq(assignments.id, row.id))
      .returning();
    if (!moved) throw closedError();
    return moved;
  });
  publishAssignment(deps, next, "status");
  stopAgentRun(deps, next, me);
  await cancelJobs(deps, next);
  if (input.wiki) {
    await copyToWiki(deps, next, me.userId).catch((err) =>
      log.error("assignment.wiki_copy_failed", { assignmentId: row.id, err }),
    );
    next = (await deps.db.select().from(assignments).where(eq(assignments.id, row.id)))[0] ?? next;
  }
  await closeNotificationGroups(deps, row.workspaceId, `assignment:${row.id}:`);
  await assignmentEvent(deps, next, { kind: "closed", actor: person(me), data: { outcome: input.outcome } });
  deps.assignmentEngine.wake(row.id);
  return next;
}

export async function requestSubmissionChanges(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  submissionId: string,
  note: string,
): Promise<AssignmentRow> {
  const now = deps.now();
  const { answered, next } = await deps.db.transaction(async (tx) => {
    await lockAssignment(tx, row.id);
    const [answered] = await tx
      .update(assignmentSubmissions)
      .set({ status: "changes_requested", changesNote: note, decidedBy: me.userId, decidedAt: now })
      .where(
        and(
          eq(assignmentSubmissions.id, submissionId),
          eq(assignmentSubmissions.assignmentId, row.id),
          eq(assignmentSubmissions.status, "pending"),
        ),
      )
      .returning();
    if (!answered) throw submissionClosed();
    const [next] = await tx
      .update(assignments)
      .set({ status: "active", pausedAt: null, updatedAt: now })
      .where(eq(assignments.id, row.id))
      .returning();
    if (!next) throw closedError();
    return { answered, next };
  });
  publishAssignment(deps, next, "submission");
  await closeNotifications(deps, row.workspaceId, `assignment:${row.id}:assignment_finished`);
  const w = await writePlan(deps, row.id, {
    author: person(me),
    mode: "append",
    items: [
      { id: `change-${answered.id.slice(-8)}`, title: note.slice(0, 300), criteria: note, kind: "change" },
    ],
    note: "changes requested",
  });
  await assignmentEvent(deps, next, {
    kind: "plan_edited",
    actor: person(me),
    data: { version: w.version, added: w.added, removed: [], edited: [], submissionId: answered.id },
  });
  deps.assignmentEngine.wake(row.id);
  return next;
}

export async function transferAssignment(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: { userId: string; runnerId: { set: string | null } | null },
): Promise<AssignmentRow> {
  // Inside assignment job queue so in-flight starts see either old or new owner/runner.
  const next = await withAssignmentJobs(row.id, () => transferOnLockedRow(deps, me, row, input));
  publishAssignment(deps, next, "participants");
  return next;
}

export function transferOnLockedRow(
  deps: AppDeps,
  me: WorkspaceMember,
  row: AssignmentRow,
  input: { userId: string; runnerId: { set: string | null } | null },
): Promise<AssignmentRow> {
  return deps.db.transaction(async (tx) => {
    const fresh = await lockAssignment(tx, row.id);
    if (fresh.ownerId !== row.ownerId || fresh.runnerId !== row.runnerId || fresh.executor !== row.executor)
      throw conflict("assignment.changed", "This assignment changed meanwhile; open it again");
    if (input.runnerId?.set === null && (await hasRunningJob(tx, row.id))) throw jobRunning();
    await tx
      .delete(assignmentParticipants)
      .where(
        and(eq(assignmentParticipants.assignmentId, row.id), eq(assignmentParticipants.userId, input.userId)),
      );
    await tx
      .insert(assignmentParticipants)
      .values({ assignmentId: row.id, userId: fresh.ownerId, role: "decide", addedBy: me.userId })
      .onConflictDoUpdate({
        target: [assignmentParticipants.assignmentId, assignmentParticipants.userId],
        set: { role: "decide" },
      });
    const [moved] = await tx
      .update(assignments)
      .set({
        ownerId: input.userId,
        ...(input.runnerId ? { runnerId: input.runnerId.set } : {}),
        updatedAt: deps.now(),
      })
      .where(eq(assignments.id, row.id))
      .returning();
    if (!moved) throw closedError();
    return moved;
  });
}
