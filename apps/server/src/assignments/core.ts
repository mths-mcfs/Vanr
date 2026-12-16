// Assignments: a goal with its own thread, owner, participants, plan, decisions, reviews, commands that need
// a person, and the submission. The executor is the agent itself (on the server, through the thread) or
// Claude Code / Codex on the lent runner (one job at a time, resumable by its session).
// The messages' meta keeps only pointers; the state comes from here and the `assignment.updated` event tells.
import type {
  Assignment,
  AssignmentCommand,
  AssignmentDecision,
  AssignmentReview,
  AssignmentRole,
  AssignmentSubmission,
  AssignmentUsage,
  HarnessExecutor,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { assignmentWorkState } from "@vanr/engine/work-state";
import { and, asc, eq, inArray, max, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { type AgentRow, seesSpend } from "../agents";
import { canReadChannel, channelInWorkspace } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { HttpError } from "../http";
import { postMessage } from "../messages";
import { canUseRunner } from "../runners/runners";
import { type PlanItemRow, planOf, toPlanItem } from "./plan";
import { isStale, itemStuck, waitingOnPerson } from "./state";

const {
  assignments,
  assignmentParticipants,
  assignmentJoinRequests,
  assignmentDecisions,
  assignmentReviews,
  assignmentCommands,
  assignmentSubmissions,
  assignmentPlanItems,
  assignmentEvents,
  assignmentSeen,
  assignmentWork,
  budgetCounters,
  channels,
  channelMemberships,
  messages,
  runnerJobs,
  runners,
  agents,
  users,
} = schema;

type RunnerRow = typeof runners.$inferSelect;

export type AssignmentRow = typeof assignments.$inferSelect;
export type DecisionRow = typeof assignmentDecisions.$inferSelect;
export type ReviewRow = typeof assignmentReviews.$inferSelect;
export type CommandRow = typeof assignmentCommands.$inferSelect;
export type SubmissionRow = typeof assignmentSubmissions.$inferSelect;

export const OPEN_STATUSES = ["proposed", "active", "paused", "wrapping_up"] as const;
export const isClosed = (row: AssignmentRow) => row.status === "done" || row.status === "canceled";

export const notFoundAssignment = () => new HttpError(404, "assignment.not_found", "Assignment not found");

export async function assignmentInWorkspace(db: Db, workspaceId: string, id: string): Promise<AssignmentRow> {
  const [row] = await db
    .select()
    .from(assignments)
    .where(and(eq(assignments.id, id), eq(assignments.workspaceId, workspaceId)));
  if (!row) throw notFoundAssignment();
  return row;
}

export async function assignmentOfThread(db: Db, threadId: string): Promise<AssignmentRow | null> {
  const [row] = await db.select().from(assignments).where(eq(assignments.threadId, threadId));
  return row ?? null;
}

/**
 * The viewer's role: owner, participant, or read-only (who reads the channel). null = doesn't see the assignment.
 * A participant who can't read the channel (left the private channel, or never was in it) doesn't see it either:
 * the assignment's plan and decisions stay with the channel's members.
 */
export async function roleOf(
  db: Db,
  me: { workspaceId: string; userId: string },
  row: AssignmentRow,
): Promise<AssignmentRole | null> {
  if (row.workspaceId !== me.workspaceId) return null;
  if (row.ownerId === me.userId) return "owner";
  if (
    !(await canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId }))
  )
    return null;
  const [p] = await db
    .select({ role: assignmentParticipants.role })
    .from(assignmentParticipants)
    .where(
      and(eq(assignmentParticipants.assignmentId, row.id), eq(assignmentParticipants.userId, me.userId)),
    );
  return p?.role ?? "view";
}

const QUERY_CHUNK = 10_000;

async function rolesOf(
  db: Db,
  me: { workspaceId: string; userId: string },
  rows: readonly AssignmentRow[],
): Promise<Map<string, AssignmentRole>> {
  const roles = new Map<string, AssignmentRole>();
  const nonOwned = rows.filter((r) => {
    if (r.workspaceId !== me.workspaceId) return false;
    if (r.ownerId === me.userId) {
      roles.set(r.id, "owner");
      return false;
    }
    return true;
  });
  if (!nonOwned.length) return roles;
  const channelIds = [...new Set(nonOwned.map((r) => r.channelId))];
  const readable = new Set<string>();
  for (let i = 0; i < channelIds.length; i += QUERY_CHUNK) {
    const chunk = channelIds.slice(i, i + QUERY_CHUNK);
    const memberCh = db
      .select({ id: channelMemberships.channelId })
      .from(channelMemberships)
      .where(
        and(
          inArray(channelMemberships.channelId, chunk),
          eq(channelMemberships.memberType, "person"),
          eq(channelMemberships.memberId, me.userId),
        ),
      );
    const found = await db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.workspaceId, me.workspaceId),
          inArray(channels.id, chunk),
          or(
            and(eq(channels.kind, "channel"), eq(channels.visibility, "public")),
            inArray(channels.id, memberCh),
          ),
        ),
      );
    for (const c of found) readable.add(c.id);
  }
  const visible = nonOwned.filter((r) => readable.has(r.channelId));
  if (!visible.length) return roles;
  const visibleIds = visible.map((r) => r.id);
  const partMap = new Map<string, AssignmentRole>();
  for (let i = 0; i < visibleIds.length; i += QUERY_CHUNK) {
    const parts = await db
      .select({ assignmentId: assignmentParticipants.assignmentId, role: assignmentParticipants.role })
      .from(assignmentParticipants)
      .where(
        and(
          inArray(assignmentParticipants.assignmentId, visibleIds.slice(i, i + QUERY_CHUNK)),
          eq(assignmentParticipants.userId, me.userId),
        ),
      );
    for (const p of parts) partMap.set(p.assignmentId, p.role);
  }
  for (const r of visible) roles.set(r.id, partMap.get(r.id) ?? "view");
  return roles;
}

export const canActRole = (role: AssignmentRole | null) => role === "owner" || role === "decide";
/**
 * Who manages the assignment: its owner, or whoever has the workspace's `configure`. Only they let people in, so the
 * join requests are theirs to list, answer and count as waiting.
 */
export const managesAssignment = (me: Pick<WorkspaceMember, "userId" | "role">, row: AssignmentRow) =>
  row.ownerId === me.userId || can(me.role, "configure");

/** The assignment as the person may see it; 404 for whoever neither reads the channel nor takes part. */
export async function viewAssignment(deps: AppDeps, me: WorkspaceMember, id: string) {
  const row = await assignmentInWorkspace(deps.db, me.workspaceId, id);
  const role = await roleOf(deps.db, me, row);
  if (!role) throw notFoundAssignment();
  return { row, role };
}

/** Who may act (the owner or who decides); everyone else gets 403. */
export async function actOn(deps: AppDeps, me: WorkspaceMember, id: string) {
  const v = await viewAssignment(deps, me, id);
  if (!canActRole(v.role))
    throw new HttpError(403, "assignment.forbidden", "Only the owner and who decides can do that");
  return v;
}

export function requireOpen(row: AssignmentRow) {
  if (isClosed(row)) throw new HttpError(409, "assignment.closed", "This assignment is closed");
}

/**
 * The assignment's runner: the one chosen (or lent on the handover) or, with no choice, the agent's,
 * as long as the assignment's owner may use that runner. Only a runner paired to the assignment's workspace and
 * neither removed nor revoked: an id that points at another workspace's runner finds none.
 */
export async function runnerOfAssignment(
  db: Db,
  row: Pick<AssignmentRow, "runnerId" | "agentId" | "workspaceId" | "ownerId">,
) {
  const inWorkspace = (id: string) =>
    db
      .select()
      .from(runners)
      .where(and(eq(runners.id, id), eq(runners.workspaceId, row.workspaceId)));
  if (row.runnerId) {
    const [m] = await inWorkspace(row.runnerId);
    return m && !m.removedAt && !m.revokedAt ? m : null;
  }
  const [a] = await db
    .select({ environmentId: agents.environmentId })
    .from(agents)
    .where(eq(agents.id, row.agentId));
  if (!a?.environmentId) return null;
  const [m] = await inWorkspace(a.environmentId);
  if (!m || m.removedAt || m.revokedAt) return null;
  const [owner] = await db
    .select({ role: schema.members.role })
    .from(schema.members)
    .where(and(eq(schema.members.workspaceId, row.workspaceId), eq(schema.members.userId, row.ownerId)));
  return owner && canUseRunner({ userId: row.ownerId, role: owner.role }, m) ? m : null;
}

export async function agentOf(db: Db, row: AssignmentRow): Promise<AgentRow> {
  const [a] = await db.select().from(agents).where(eq(agents.id, row.agentId));
  if (!a) throw notFoundAssignment();
  return a;
}

type JobExecutor = "claude_code" | "codex";

const isJobExecutor = (executor: HarnessExecutor): executor is JobExecutor =>
  executor === "claude_code" || executor === "codex";

export const executorsOf = (m: {
  executors: readonly HarnessExecutor[];
  access: { tools: { claude: boolean; codex: boolean } };
}): JobExecutor[] =>
  m.executors
    .filter(isJobExecutor)
    .filter((e) => (e === "claude_code" ? m.access.tools.claude : m.access.tools.codex));

export async function runningJobsOf(db: Db, assignmentId: string) {
  return db
    .select()
    .from(runnerJobs)
    .where(and(eq(runnerJobs.assignmentId, assignmentId), inArray(runnerJobs.status, ["queued", "running"])));
}

export async function toAssignment(
  deps: AppDeps,
  row: AssignmentRow,
  me: Pick<WorkspaceMember, "workspaceId" | "userId" | "role">,
): Promise<Assignment> {
  const roleMap = await rolesOf(deps.db, me, [row]);
  const shared = await loadSharedBatch(deps.db, [row.id], me.userId);
  const [item] = await enrichAssignments(deps, me, [row], roleMap, shared);
  return item as Assignment;
}

export type AssignmentChange =
  | "created"
  | "status"
  | "plan"
  | "settings"
  | "participants"
  | "decision"
  | "review"
  | "command"
  | "submission"
  | "report"
  | "suggestion"
  | "job"
  | "join";

/** Tells the channel the assignment changed; `extra` carries what the client applies directly (e.g. the answered suggestion). */
export function publishAssignment(
  deps: AppDeps,
  row: AssignmentRow,
  change: AssignmentChange,
  extra: Record<string, unknown> = {},
) {
  deps.hub.toChannel(row.channelId, {
    type: "assignment.updated",
    assignmentId: row.id,
    threadId: row.threadId,
    channelId: row.channelId,
    change,
    ...extra,
  });
}

export async function updateAssignment(
  deps: AppDeps,
  row: AssignmentRow,
  set: Partial<typeof assignments.$inferInsert>,
  change: AssignmentChange,
): Promise<AssignmentRow> {
  const [next] = await deps.db
    .update(assignments)
    .set({ ...set, updatedAt: deps.now() })
    .where(eq(assignments.id, row.id))
    .returning();
  const out = next ?? row;
  publishAssignment(deps, out, change);
  return out;
}

/** Changes the status only if it is still one of the expected ones (two people clicking at once). */
export async function moveAssignment(
  deps: AppDeps,
  row: AssignmentRow,
  from: readonly AssignmentRow["status"][],
  set: Partial<typeof assignments.$inferInsert>,
  change: AssignmentChange,
): Promise<AssignmentRow | null> {
  const [next] = await deps.db
    .update(assignments)
    .set({ ...set, updatedAt: deps.now() })
    .where(and(eq(assignments.id, row.id), inArray(assignments.status, [...from])))
    .returning();
  if (next) publishAssignment(deps, next, change);
  return next ?? null;
}

// ---- API formats ----

export function toDecision(row: DecisionRow): AssignmentDecision {
  return {
    id: row.id,
    question: row.question,
    options: row.options,
    status: row.status,
    chosen: row.chosen,
    selectedBy: row.selectedBy,
    selectedAt: row.selectedAt?.toISOString() ?? null,
    blocking: row.blocking,
    recommendation: row.recommendation,
    why: row.why,
    impact: row.impact,
    opinions: row.opinions,
    messageId: row.messageId,
  };
}

export function toReview(row: ReviewRow): AssignmentReview {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    status: row.status,
    note: row.note,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    fileIds: row.fileIds,
    prUrl: row.prUrl,
  };
}

export function toCommand(row: CommandRow): AssignmentCommand {
  return {
    id: row.id,
    command: row.command,
    jobId: row.jobId ?? "",
    tool: row.tool,
    state: row.state,
    rules: row.rules,
    always: row.always,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toSubmission(row: SubmissionRow): AssignmentSubmission {
  return {
    id: row.id,
    status: row.status,
    changesNote: row.changesNote,
    auto: row.auto,
    note: row.note,
    fileIds: row.fileIds,
    checklist: row.checklist,
    createdAt: row.createdAt.toISOString(),
  };
}

// ---- the assignment's files ----

const STATUS_MARK: Record<string, string> = {
  todo: " ",
  doing: "~",
  blocked_on_you: "?",
  done: "x",
  dropped: "-",
};

export async function assignmentFiles(deps: AppDeps, row: AssignmentRow) {
  const decisions = await deps.db
    .select()
    .from(assignmentDecisions)
    .where(eq(assignmentDecisions.assignmentId, row.id))
    .orderBy(assignmentDecisions.createdAt);
  const names = await nameMap(
    deps.db,
    decisions.map((d) => d.selectedBy).filter((x): x is string => !!x),
  );
  const items = await planOf(deps, row.id);
  const plan = items.length
    ? items
        .map((i) => {
          const verdict =
            i.passes === true ? " (passed)" : i.passes === false ? ` (failed: ${i.verdict ?? ""})` : "";
          return `- [${STATUS_MARK[i.status] ?? " "}] ${i.id}: ${i.title}${i.criteria ? ` — done when: ${i.criteria}` : ""}${verdict}`;
        })
        .join("\n")
    : "_No plan yet._";
  const assignment = `# ${row.title}\n\n${row.goal}\n\nStatus: ${row.status}\n\n## Plan\n\n${plan}\n`;
  const decided = decisions.length
    ? decisions
        .map((d) => {
          const who = d.selectedBy ? ` by ${names.get(d.selectedBy) ?? "someone"}` : "";
          const state =
            d.status === "taken"
              ? `Chosen: ${d.chosen}${who}`
              : d.status === "provisional"
                ? `Provisional: ${d.chosen ?? d.recommendation ?? "?"}`
                : "Waiting for a decision";
          return `## ${d.question}\n\nOptions: ${d.options.join(" | ")}\n${state}${d.why ? `\nWhy: ${d.why}` : ""}`;
        })
        .join("\n\n")
    : "_No decisions yet._";
  const notes = row.findings.length
    ? row.findings
        .map((f) => `- ${f.at.slice(0, 16).replace("T", " ")} ${f.text}${f.prUrl ? ` (${f.prUrl})` : ""}`)
        .join("\n")
    : "_Nothing reported yet._";
  const at = row.updatedAt.toISOString();
  return [
    { name: "assignment.md", content: assignment, updatedAt: at },
    { name: "decisions.md", content: `# Decisions\n\n${decided}\n`, updatedAt: at },
    { name: "notes.md", content: `# Notes\n\n${notes}\n`, updatedAt: at },
  ];
}

export async function nameMap(db: Db, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ---- messages in the thread ----

/**
 * A person's message in the assignment's thread, which the agent receives (start, resume, ask for changes).
 * The runtime hands it to the agent after it is saved.
 */
export async function personSays(
  deps: AppDeps,
  row: AssignmentRow,
  userId: string,
  text: string,
  meta: Record<string, unknown> = {},
) {
  const channel = await channelInWorkspace(deps.db, row.workspaceId, row.channelId);
  if (!channel) throw notFoundAssignment();
  const agent = await agentOf(deps.db, row);
  const { message } = await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel,
    author: { type: "person", id: userId },
    body: `@${agent.handle} ${text}`,
    clientId: newId("ak"),
    threadId: row.threadId,
    meta,
  });
  await deps.runtime.onPersonMessage({ workspaceId: row.workspaceId, channel, message });
  return message;
}

/** The agent's message in the thread (decision card, report, submission). */
export async function agentSays(
  deps: AppDeps,
  row: AssignmentRow,
  text: string,
  meta: Record<string, unknown>,
  /** A fixed client id makes the post idempotent: posting it again returns the same message. */
  clientId: string = newId("am"),
) {
  const channel = await channelInWorkspace(deps.db, row.workspaceId, row.channelId);
  if (!channel) throw notFoundAssignment();
  const { message } = await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel,
    author: { type: "agent", id: row.agentId },
    body: text,
    clientId,
    threadId: row.threadId,
    meta,
  });
  return message;
}

function isWaitingOnViewer(
  me: Pick<WorkspaceMember, "userId" | "role">,
  row: AssignmentRow,
  role: AssignmentRole | null,
  shared: Awaited<ReturnType<typeof loadSharedBatch>>,
): boolean {
  if (isClosed(row)) return false;
  const manages = managesAssignment(me, row);
  const acts = canActRole(role);
  if (manages && (shared.joinStats.get(row.id)?.pending ?? 0) > 0) return true;
  if (!acts) return false;
  if (row.status === "paused" && row.ceiling && row.ownerId === me.userId) return true;
  const oth = shared.pendingOther.get(row.id);
  if (
    (shared.decisionStats.get(row.id)?.decisions ?? 0) +
      (oth?.reviews ?? 0) +
      (oth?.commands ?? 0) +
      (oth?.submissions ?? 0) >
    0
  )
    return true;
  return (shared.planMap.get(row.id) ?? []).some(
    (i) => i.status === "blocked_on_you" || itemStuck(i) !== null,
  );
}

/**
 * Whether something in the open assignment waits on the person: a request to take part, on whoever lets people in;
 * anything else, on who decides.
 */
export async function waitingFor(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId" | "role">,
  row: AssignmentRow,
) {
  if (isClosed(row)) return false;
  const manages = managesAssignment(me, row);
  const role = await roleOf(db, me, row);
  if (!manages && !canActRole(role)) return false;
  return isWaitingOnViewer(me, row, role, await loadSharedBatch(db, [row.id], me.userId));
}

const toDate = (v: Date | string | null | undefined): Date | null =>
  v instanceof Date ? v : typeof v === "string" ? new Date(v) : null;

async function runnersOfAssignments(
  db: Db,
  workspaceId: string,
  rows: readonly AssignmentRow[],
): Promise<Map<string, RunnerRow>> {
  const out = new Map<string, RunnerRow>();
  if (!rows.length) return out;
  const agentIds = [...new Set(rows.filter((r) => !r.runnerId).map((r) => r.agentId))];
  const agentEnv = new Map(
    agentIds.length
      ? (
          await db
            .select({ id: agents.id, environmentId: agents.environmentId })
            .from(agents)
            .where(inArray(agents.id, agentIds))
        ).map((a) => [a.id, a.environmentId] as const)
      : [],
  );
  const runnerIds = [
    ...new Set(
      rows.flatMap((r) => {
        const id = r.runnerId ?? agentEnv.get(r.agentId);
        return id ? [id] : [];
      }),
    ),
  ];
  if (!runnerIds.length) return out;
  const activeRunners = new Map(
    (
      await db
        .select()
        .from(runners)
        .where(and(eq(runners.workspaceId, workspaceId), inArray(runners.id, runnerIds)))
    )
      .filter((m) => !m.removedAt && !m.revokedAt)
      .map((m) => [m.id, m] as const),
  );
  if (!activeRunners.size) return out;
  const ownerIds = [
    ...new Set(
      rows
        .filter((r) => !r.runnerId && activeRunners.has(agentEnv.get(r.agentId) ?? ""))
        .map((r) => r.ownerId),
    ),
  ];
  const ownerRoles = new Map(
    ownerIds.length
      ? (
          await db
            .select({ userId: schema.members.userId, role: schema.members.role })
            .from(schema.members)
            .where(and(eq(schema.members.workspaceId, workspaceId), inArray(schema.members.userId, ownerIds)))
        ).map((m) => [m.userId, m.role] as const)
      : [],
  );
  for (const r of rows) {
    if (r.runnerId) {
      const m = activeRunners.get(r.runnerId);
      if (m) out.set(r.id, m);
      continue;
    }
    const m = activeRunners.get(agentEnv.get(r.agentId) ?? "");
    const ownerRole = ownerRoles.get(r.ownerId);
    if (m && ownerRole && canUseRunner({ userId: r.ownerId, role: ownerRole }, m)) out.set(r.id, m);
  }
  return out;
}

async function fetchVisible(
  db: Db,
  me: Pick<WorkspaceMember, "workspaceId" | "userId">,
  opts: { channelId?: string; agentId?: string },
) {
  const rows = await db
    .select()
    .from(assignments)
    .where(
      and(
        eq(assignments.workspaceId, me.workspaceId),
        opts.channelId ? eq(assignments.channelId, opts.channelId) : undefined,
        opts.agentId ? eq(assignments.agentId, opts.agentId) : undefined,
      ),
    )
    .orderBy(assignments.createdAt);
  const roles = await rolesOf(db, me, rows);
  return { rows: rows.filter((r) => roles.has(r.id)).reverse(), roles };
}

/** The assignments the person sees (channels they read and the ones they take part in). */
export async function visibleAssignments(
  deps: AppDeps,
  me: WorkspaceMember,
  opts: { channelId?: string; agentId?: string },
) {
  return (await fetchVisible(deps.db, me, opts)).rows;
}

type SharedBatch = {
  decisionStats: Map<string, { decisions: number; provisional: number; blockingQuestion: string | null }>;
  pendingOther: Map<string, { reviews: number; commands: number; submissions: number; steps: number }>;
  joinStats: Map<string, { pending: number; myPending: boolean }>;
  planMap: Map<string, PlanItemRow[]>;
};

async function loadSharedBatch(db: Db, ids: string[], userId: string): Promise<SharedBatch> {
  const out: SharedBatch = {
    decisionStats: new Map(),
    pendingOther: new Map(),
    joinStats: new Map(),
    planMap: new Map(),
  };
  const uniqueIds = ids.length > QUERY_CHUNK ? [...new Set(ids)] : ids;
  for (let i = 0; i < uniqueIds.length; i += QUERY_CHUNK) {
    await loadSharedChunk(db, uniqueIds.slice(i, i + QUERY_CHUNK), userId, out);
  }
  return out;
}

async function loadSharedChunk(db: Db, ids: string[], userId: string, out: SharedBatch) {
  const { decisionStats, pendingOther, joinStats, planMap } = out;
  const [decRows, otherRows, joinRows, planRows] = await Promise.all([
    db
      .select({
        assignmentId: assignmentDecisions.assignmentId,
        decisions: sql<number>`count(*) filter (where ${assignmentDecisions.status} = 'pending')::int`,
        provisional: sql<number>`count(*) filter (where ${assignmentDecisions.status} = 'provisional')::int`,
        blockingQuestion: sql<
          string | null
        >`(array_agg(${assignmentDecisions.question}) filter (where ${assignmentDecisions.status} = 'pending' and ${assignmentDecisions.blocking} = true))[1]`,
      })
      .from(assignmentDecisions)
      .where(
        and(
          inArray(assignmentDecisions.assignmentId, ids),
          inArray(assignmentDecisions.status, ["pending", "provisional"]),
        ),
      )
      .groupBy(assignmentDecisions.assignmentId),
    unionAll(
      db
        .select({
          kind: sql<string>`'reviews'`,
          assignmentId: assignmentReviews.assignmentId,
          n: sql<number>`count(*)::int`,
        })
        .from(assignmentReviews)
        .where(and(inArray(assignmentReviews.assignmentId, ids), eq(assignmentReviews.status, "pending")))
        .groupBy(assignmentReviews.assignmentId),
      db
        .select({
          kind: sql<string>`'commands'`,
          assignmentId: assignmentCommands.assignmentId,
          n: sql<number>`count(*)::int`,
        })
        .from(assignmentCommands)
        .where(and(inArray(assignmentCommands.assignmentId, ids), eq(assignmentCommands.state, "pending")))
        .groupBy(assignmentCommands.assignmentId),
      db
        .select({
          kind: sql<string>`'submissions'`,
          assignmentId: assignmentSubmissions.assignmentId,
          n: sql<number>`count(*)::int`,
        })
        .from(assignmentSubmissions)
        .where(
          and(inArray(assignmentSubmissions.assignmentId, ids), eq(assignmentSubmissions.status, "pending")),
        )
        .groupBy(assignmentSubmissions.assignmentId),
      db
        .select({
          kind: sql<string>`'steps'`,
          assignmentId: assignmentWork.assignmentId,
          n: sql<number>`count(*)::int`,
        })
        .from(assignmentWork)
        .where(
          and(
            inArray(assignmentWork.assignmentId, ids),
            inArray(assignmentWork.kind, ["plan", "run", "task"]),
          ),
        )
        .groupBy(assignmentWork.assignmentId),
    ),
    db
      .select({
        assignmentId: assignmentJoinRequests.assignmentId,
        pending: sql<number>`count(*)::int`,
        myPending: sql<boolean>`bool_or(${assignmentJoinRequests.userId} = ${userId})`,
      })
      .from(assignmentJoinRequests)
      .where(
        and(inArray(assignmentJoinRequests.assignmentId, ids), eq(assignmentJoinRequests.status, "pending")),
      )
      .groupBy(assignmentJoinRequests.assignmentId),
    db
      .select()
      .from(assignmentPlanItems)
      .where(inArray(assignmentPlanItems.assignmentId, ids))
      .orderBy(asc(assignmentPlanItems.ord), asc(assignmentPlanItems.createdAt)),
  ]);
  for (const r of decRows)
    decisionStats.set(r.assignmentId, {
      decisions: Number(r.decisions ?? 0),
      provisional: Number(r.provisional ?? 0),
      blockingQuestion: r.blockingQuestion ?? null,
    });
  for (const r of otherRows) {
    const entry = pendingOther.get(r.assignmentId) ?? { reviews: 0, commands: 0, submissions: 0, steps: 0 };
    if (r.kind === "reviews" || r.kind === "commands" || r.kind === "submissions" || r.kind === "steps")
      entry[r.kind] = Number(r.n ?? 0);
    pendingOther.set(r.assignmentId, entry);
  }
  for (const r of joinRows)
    joinStats.set(r.assignmentId, { pending: Number(r.pending ?? 0), myPending: Boolean(r.myPending) });
  for (const item of planRows) {
    const list = planMap.get(item.assignmentId);
    if (list) list.push(item);
    else planMap.set(item.assignmentId, [item]);
  }
}

async function enrichAssignments(
  deps: AppDeps,
  me: Pick<WorkspaceMember, "workspaceId" | "userId" | "role">,
  page: readonly AssignmentRow[],
  roleMap: ReadonlyMap<string, AssignmentRole>,
  shared: Awaited<ReturnType<typeof loadSharedBatch>>,
): Promise<Assignment[]> {
  if (!page.length) return [];
  const { db } = deps;
  const now = deps.now();
  const nowIso = now.toISOString();
  const pageIds = page.map((r) => r.id);
  const threadIds = [...new Set(page.map((r) => r.threadId))];
  const canViewSpend = seesSpend(me);
  const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
  const workspaceId = page[0]?.workspaceId ?? me.workspaceId;

  const [runnerMap, eventRows, msgRows, jobRows, spendRows] = await Promise.all([
    runnersOfAssignments(db, workspaceId, page),
    db
      .select({
        assignmentId: assignmentEvents.assignmentId,
        lastAt: max(assignmentEvents.at),
        unseen: sql<number>`count(*) filter (where ${assignmentEvents.seq} > coalesce(${assignmentSeen.seq}, 0))::int`,
        total: sql<number>`count(*)::int`,
      })
      .from(assignmentEvents)
      .leftJoin(
        assignmentSeen,
        and(
          eq(assignmentSeen.assignmentId, assignmentEvents.assignmentId),
          eq(assignmentSeen.userId, me.userId),
        ),
      )
      .where(inArray(assignmentEvents.assignmentId, pageIds))
      .groupBy(assignmentEvents.assignmentId),
    db
      .select({ threadId: threadKey, at: max(messages.createdAt) })
      .from(messages)
      .where(or(inArray(messages.threadId, threadIds), inArray(messages.id, threadIds)))
      .groupBy(threadKey),
    db
      .select({
        assignmentId: runnerJobs.assignmentId,
        lastSignalAt: max(runnerJobs.lastSignalAt),
        running: sql<number>`count(*) filter (where ${runnerJobs.status} in ('queued', 'running'))::int`,
        seconds: sql<number>`coalesce(sum(extract(epoch from (coalesce(${runnerJobs.endedAt}, ${nowIso}::timestamptz) - ${runnerJobs.startedAt}))), 0)::float`,
        tokens: sql<number>`coalesce(sum(((${runnerJobs.usage} ->> 'inputTokens')::bigint) + ((${runnerJobs.usage} ->> 'outputTokens')::bigint)), 0)::float`,
        unmeasured: sql<number>`count(*) filter (where ${runnerJobs.usage} is null and ${runnerJobs.status} in ('done','failed','interrupted','canceled'))::int`,
      })
      .from(runnerJobs)
      .where(inArray(runnerJobs.assignmentId, pageIds))
      .groupBy(runnerJobs.assignmentId),
    canViewSpend
      ? db
          .select({ scope: budgetCounters.scope, spent: budgetCounters.spentMicros })
          .from(budgetCounters)
          .where(
            and(
              inArray(
                budgetCounters.scope,
                pageIds.map((id) => `assignment:${id}`),
              ),
              eq(budgetCounters.period, "total"),
            ),
          )
      : Promise.resolve([]),
  ]);

  const eventMap = new Map(
    eventRows.map((r) => [
      r.assignmentId,
      { lastAt: toDate(r.lastAt), unseen: Number(r.unseen ?? 0), total: Number(r.total ?? 0) },
    ]),
  );
  const msgMap = new Map(
    msgRows.flatMap((r) => {
      const at = toDate(r.at);
      return at ? [[r.threadId, at] as const] : [];
    }),
  );
  const jobMap = new Map(
    jobRows
      .filter((r): r is typeof r & { assignmentId: string } => r.assignmentId !== null)
      .map((r) => [
        r.assignmentId,
        {
          lastSignalAt: toDate(r.lastSignalAt),
          running: Number(r.running ?? 0),
          seconds: Number(r.seconds ?? 0),
          tokens: Number(r.tokens ?? 0),
          unmeasured: Number(r.unmeasured ?? 0),
        },
      ]),
  );
  const spendMap = new Map(spendRows.map((r) => [r.scope, Number(r.spent ?? 0)]));

  return page.map((row) => {
    const role = roleMap.get(row.id) ?? null;
    const runner = runnerMap.get(row.id) ?? null;
    const items = shared.planMap.get(row.id) ?? [];
    const live = items.filter((i) => i.status !== "dropped");
    const manages = managesAssignment(me, row);
    const dec = shared.decisionStats.get(row.id);
    const oth = shared.pendingOther.get(row.id);
    const join = shared.joinStats.get(row.id);
    const ev = eventMap.get(row.id);
    const jobs = jobMap.get(row.id);
    const pending = {
      decisions: dec?.decisions ?? 0,
      provisional: dec?.provisional ?? 0,
      reviews: oth?.reviews ?? 0,
      commands: oth?.commands ?? 0,
      submissions: oth?.submissions ?? 0,
      joinRequests: manages ? (join?.pending ?? 0) : 0,
    };
    const dates = [ev?.lastAt, msgMap.get(row.threadId), jobs?.lastSignalAt, row.startedAt].filter(
      (d): d is Date => d instanceof Date,
    );
    const lastActivity = dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null;
    const person = {
      decisions: Array.from({ length: pending.decisions }, () => ({ id: "", deadlineAt: null })),
      others: pending.reviews + pending.commands,
      submission: pending.submissions > 0,
    };
    const waiting =
      waitingOnPerson({ person, items: live }) || (row.status === "paused" && row.ceiling !== null);
    const stale = isStale({ status: row.status, person, items: live, wakeAt: row.wakeAt, lastActivity }, now);
    const base = assignmentWorkState(row.status, { waitingOnPerson: waiting, stale });
    const state = base === "running" && row.wakeAt && row.wakeAt > now ? "due" : base;
    const spentUsd = (spendMap.get(`assignment:${row.id}`) ?? 0) / 1_000_000;
    const usage: AssignmentUsage = {
      dollars: canViewSpend ? Math.round(spentUsd * 10_000) / 10_000 : null,
      minutes: Math.round(((jobs?.seconds ?? 0) / 60) * 10) / 10,
      steps: oth?.steps ?? 0,
      jobTokens: canViewSpend ? Math.round(jobs?.tokens ?? 0) : null,
      unmeasuredJobs: jobs?.unmeasured ?? 0,
    };
    return {
      id: row.id,
      title: row.title,
      goal: row.goal,
      status: row.status,
      agentId: row.agentId,
      channelId: row.channelId,
      threadId: row.threadId,
      executor: row.executor,
      runner: runner
        ? {
            id: runner.id,
            name: runner.name,
            online: deps.runners.isOnline(runner.id),
            executors: ["agent", ...executorsOf(runner)],
          }
        : null,
      ownerId: row.ownerId,
      role,
      actionable: canActRole(role),
      manageable: manages,
      needsEnvironment: row.executor !== "agent" && !runner,
      commandPolicy: row.commandPolicy,
      resumeJobs: row.resumeJobs,
      plan: {
        items: items.map(toPlanItem),
        version: row.planVersion,
        total: live.length,
        done: live.filter((i) => i.status === "done").length,
        passed: live.filter((i) => i.passes === true).length,
        waiting: live.filter((i) => i.status === "blocked_on_you").length,
      },
      state,
      stale,
      lastTouchedAt: lastActivity?.toISOString() ?? null,
      dueAt: row.dueAt?.toISOString() ?? null,
      overdue: !!row.dueAt && row.dueAt <= now && !isClosed(row),
      wakeAt: row.wakeAt?.toISOString() ?? null,
      waitReason: (row.waitReason as Assignment["waitReason"]) ?? null,
      limits: row.limits,
      usage,
      ceiling: row.ceiling,
      unseen: ev ? (role ? ev.unseen : ev.total) : 0,
      runningJobs: jobs?.running ?? 0,
      pending,
      findings: row.findings.map((f) => f.text),
      pendingQuestion: dec?.blockingQuestion ?? null,
      checkoutPath: row.checkoutPath,
      pendingJoin: join?.myPending ?? false,
      outcome: row.outcome,
      createdAt: row.createdAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      pausedAt: row.pausedAt?.toISOString() ?? null,
      closedAt: row.closedAt?.toISOString() ?? null,
    };
  });
}

/** Lists visible assignments with batched visibility, waiting counts and page enrichment. */
export async function listAssignments(
  deps: AppDeps,
  me: WorkspaceMember,
  q: {
    status?: "open" | "closed" | "blocked_on_you";
    channelId?: string;
    agentId?: string;
    q?: string;
    limit: number;
  },
): Promise<{ assignments: Assignment[]; counts: { active: number; blockedOnYou: number; closed: number } }> {
  const { db } = deps;
  const { rows: all, roles: roleMap } = await fetchVisible(db, me, q);
  const active = all.filter((r) => (OPEN_STATUSES as readonly string[]).includes(r.status)).length;
  const closed = all.filter(isClosed).length;
  if (!all.length) return { assignments: [], counts: { active, blockedOnYou: 0, closed } };

  const text = q.q?.trim().toLowerCase();
  const matchesText = (r: AssignmentRow) => !text || `${r.title}\n${r.goal}`.toLowerCase().includes(text);
  const waitingCandidates = all.filter(
    (r) => !isClosed(r) && (managesAssignment(me, r) || canActRole(roleMap.get(r.id) ?? null)),
  );
  const earlyPage =
    q.status === "blocked_on_you"
      ? []
      : all
          .filter(
            (r) =>
              !(q.status === "open" && isClosed(r)) &&
              !(q.status === "closed" && !isClosed(r)) &&
              matchesText(r),
          )
          .slice(0, q.limit);

  const sharedIds = [...new Set([...waitingCandidates.map((r) => r.id), ...earlyPage.map((r) => r.id)])];
  const shared = await loadSharedBatch(db, sharedIds, me.userId);
  const waiting = new Set<string>();
  for (const r of waitingCandidates) {
    if (isWaitingOnViewer(me, r, roleMap.get(r.id) ?? null, shared)) waiting.add(r.id);
  }

  const page =
    q.status === "blocked_on_you"
      ? all.filter((r) => waiting.has(r.id) && matchesText(r)).slice(0, q.limit)
      : earlyPage;
  const counts = { active, blockedOnYou: waiting.size, closed };
  return { assignments: await enrichAssignments(deps, me, page, roleMap, shared), counts };
}
