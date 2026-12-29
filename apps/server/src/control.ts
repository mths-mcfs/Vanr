// Agent action control: Principal Agent approvals belong solely to the requester; other approvals belong to owner (or manage_agents after owner leaves).
import {
  type AgentActionKind,
  type AgentQuestion,
  type Approval,
  type ApprovalTrailEntry,
  can,
  type GateReason,
  type Proposal,
  type ProposalTrailEntry,
  type RiskReason,
} from "@vanr/contract";
import { contentSha256 } from "@vanr/core/memory";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { lockPrincipal } from "./agents";
import { cancelJobs } from "./assignments/engine";
import { BASE_UNDOERS } from "./bases/undo";
import { canSeeEvent } from "./calendar/calendar";
import { canReadChannel } from "./channels";
import { CONTENT_UNDOERS } from "./content-undo";
import type { AppDeps, WorkspaceMember } from "./context";
import { conflict, HttpError, notFound } from "./http";
import { seesIssue } from "./issues";
import { log } from "./logger";
import {
  changeMemory,
  createMemory,
  itemAtPath,
  lockActiveAgent,
  storeWhere,
  writeInstructions,
} from "./memory/agent-memory";
import { reviewsFor } from "./memory/reviews";
import { forgetMessageText, republishMessage } from "./messages";
import { closeNotifications, notify, publishNotifications } from "./notify/notifications";
import { cancelQueued } from "./outbox";
import { publishMemory } from "./routes/memories";
import { canSeeRoutine } from "./routines";
import { reindex, unindex } from "./search-index";
import { canReadPage } from "./wiki/access";

const {
  approvals,
  proposals,
  questions,
  reversibleActions,
  agents,
  members,
  workspaces,
  memories,
  reminders,
  calendarEntries,
} = schema;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const { files, issues, knowledgePages, messages, outbox, routines, users } = schema;

export type ApprovalRow = typeof approvals.$inferSelect;
export type ProposalRow = typeof proposals.$inferSelect;
export type QuestionRow = typeof questions.$inferSelect;
export type ActionRow = typeof reversibleActions.$inferSelect;

export const DECISION_TTL_MS = 24 * 60 * 60_000;
export const UNDO_WINDOW_MS = 24 * 60 * 60_000;

const APPROVAL_TRAIL_CODES: ReadonlySet<string> = new Set<NonNullable<ApprovalTrailEntry["code"]>>([
  "approved",
  "canceled",
  "edited",
  "executed",
  "expired",
  "failed",
  "rejected",
  "remembered",
  "requested",
  "reviewed",
]);
const PROPOSAL_TRAIL_CODES: ReadonlySet<string> = new Set<NonNullable<ProposalTrailEntry["code"]>>([
  "accepted",
  "proposed",
  "redone",
  "rejected",
  "undone",
]);
const GATE_REASONS: ReadonlySet<string> = new Set<GateReason>([
  "destination_not_allowed",
  "irreversible",
  "policy",
  "rule_of_two",
  "untrusted_public",
  "untrusted_to_external",
]);
const isApprovalCode = (c: string | undefined): c is NonNullable<ApprovalTrailEntry["code"]> =>
  c !== undefined && APPROVAL_TRAIL_CODES.has(c);
const isProposalCode = (c: string | undefined): c is NonNullable<ProposalTrailEntry["code"]> =>
  c !== undefined && PROPOSAL_TRAIL_CODES.has(c);
const isGateReason = (r: string | null): r is GateReason => r !== null && GATE_REASONS.has(r);
const isFlag = (f: { flag: string; source: string }): f is RiskReason =>
  f.flag === "A" || f.flag === "B" || f.flag === "C";

type StoredTrail = { at: string; text: string; code?: string; params?: Record<string, string> };

export function trailEntry(
  at: Date,
  code: NonNullable<ApprovalTrailEntry["code"]>,
  text: string,
  params: Record<string, string> = {},
): ApprovalTrailEntry {
  return { at: at.toISOString(), text, code, params };
}

export interface ApprovalDecider {
  ownerUserId: string;
  ownerIsMember: boolean;
  isPrimary: boolean;
}

export async function ownersOf(db: Db, workspaceId: string, agentIds: string[]) {
  const out = new Map<string, ApprovalDecider>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({
      id: agents.id,
      ownerUserId: agents.ownerUserId,
      isPrimary: agents.isPrimary,
      member: members.userId,
    })
    .from(agents)
    .leftJoin(members, and(eq(members.workspaceId, workspaceId), eq(members.userId, agents.ownerUserId)))
    .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, [...new Set(agentIds)])));
  for (const r of rows)
    out.set(r.id, { ownerUserId: r.ownerUserId, ownerIsMember: r.member !== null, isPrimary: r.isPrimary });
  return out;
}

/** Principal Agent approvals are decided strictly by `requesterUserId`; other agents by owner, or `manage_agents` if owner left. */
export function canDecideFor(
  me: Pick<WorkspaceMember, "userId" | "role">,
  owner: ApprovalDecider | undefined,
  approval: { requesterUserId: string | null },
): boolean {
  if (!owner) return false;
  if (owner.isPrimary) return approval.requesterUserId !== null && approval.requesterUserId === me.userId;
  if (owner.ownerUserId === me.userId) return true;
  return !owner.ownerIsMember && can(me.role, "manage_agents");
}

export const deciderOf = (owner: ApprovalDecider | undefined, approval: { requesterUserId: string | null }) =>
  (owner?.isPrimary ? approval.requesterUserId : owner?.ownerUserId) ?? "";

const approvalTrail = (trail: StoredTrail[]): ApprovalTrailEntry[] =>
  trail.map(({ code, ...t }) => (isApprovalCode(code) ? { ...t, code } : t));

export function toApproval(row: ApprovalRow, ownerUserId: string, decidable: boolean): Approval {
  return {
    id: row.id,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    messageId: row.messageId,
    runId: row.runId,
    tool: row.tool,
    scope: row.scope,
    title: row.title,
    detail: row.detail,
    params: row.params,
    why: row.why,
    issue: row.issue ?? null,
    connector: row.connector,
    linkedAccount: row.linkedAccount,
    status: row.status,
    decidable: decidable && row.status === "pending",
    ownerUserId,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    deciderUserId: row.deciderUserId,
    reason: row.reason,
    appliedAt: row.appliedAt?.toISOString() ?? null,
    result: row.result ?? null,
    trail: approvalTrail(row.trail),
    effect: row.effect,
    gateReason: isGateReason(row.gateReason) ? row.gateReason : null,
    flags: row.flags.filter(isFlag),
    preview: row.preview ?? null,
    payloadHash: row.payloadHash,
    input: isRecord(row.input) ? row.input : null,
    editable: row.editable,
    edited: row.edited,
    rememberLabel: row.status === "pending" ? row.ruleLabel : null,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export async function approvalsView(db: Db, me: WorkspaceMember, rows: ApprovalRow[]): Promise<Approval[]> {
  const owners = await ownersOf(
    db,
    me.workspaceId,
    rows.map((r) => r.agentId),
  );
  return rows.map((r) => {
    const owner = owners.get(r.agentId);
    return toApproval(r, deciderOf(owner, r), canDecideFor(me, owner, r));
  });
}

export async function publishApproval(
  deps: AppDeps,
  row: ApprovalRow,
  type: "approval.requested" | "approval.resolved",
) {
  const { db, hub } = deps;
  const owner = (await ownersOf(db, row.workspaceId, [row.agentId])).get(row.agentId);
  const ownerUserId = deciderOf(owner, row);
  if (row.channelId) hub.toChannel(row.channelId, { type, approval: toApproval(row, ownerUserId, false) });
  const deciders = new Set<string>();
  if (owner?.isPrimary) {
    const [requester] = row.requesterUserId
      ? await db
          .select({ userId: members.userId })
          .from(members)
          .where(and(eq(members.workspaceId, row.workspaceId), eq(members.userId, row.requesterUserId)))
      : [];
    if (requester) deciders.add(requester.userId);
  } else if (owner?.ownerIsMember) deciders.add(owner.ownerUserId);
  else {
    const admins = await db
      .select({ userId: members.userId, role: members.role })
      .from(members)
      .where(eq(members.workspaceId, row.workspaceId));
    for (const a of admins) if (can(a.role, "manage_agents")) deciders.add(a.userId);
  }
  for (const userId of deciders) {
    hub.toUser(row.workspaceId, userId, { type, approval: toApproval(row, ownerUserId, true) });
  }
  const groupKey = `approval:${row.id}`;
  if (row.status !== "pending") {
    await closeNotifications(deps, row.workspaceId, groupKey);
    return;
  }
  if (type !== "approval.requested") return;
  for (const userId of deciders) {
    await notify(deps, {
      workspaceId: row.workspaceId,
      userId,
      kind: "approval",
      groupKey,
      waiting: true,
      actor: { type: "agent", id: row.agentId },
      source: {
        approvalId: row.id,
        ...(row.payloadHash ? { payloadHash: row.payloadHash } : {}),
        ...(row.channelId ? { channelId: row.channelId } : {}),
        ...(row.threadId ? { threadId: row.threadId } : {}),
        ...(row.messageId ? { messageId: row.messageId } : {}),
      },
      latest: { title: row.title, text: row.detail, expiresAt: row.expiresAt.toISOString() },
    });
  }
}

export async function approvalInWorkspace(db: Db, workspaceId: string, id: string): Promise<ApprovalRow> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.id, id), eq(approvals.workspaceId, workspaceId)));
  if (!row) throw notFound("Approval not found");
  return row;
}

export function proposalTrail(
  at: Date,
  code: NonNullable<ProposalTrailEntry["code"]>,
  text: string,
  params: Record<string, string> = {},
): ProposalTrailEntry {
  return { at: at.toISOString(), text, code, params };
}

const inWindow = (action: ActionRow | undefined, at: Date): boolean =>
  !!action?.revertibleUntil && action.revertibleUntil.getTime() > at.getTime();

function decidesTarget(
  me: Pick<WorkspaceMember, "userId" | "role">,
  kind: ProposalRow["targetKind"],
  targetOwnerUserId: string | undefined,
): boolean {
  if (kind === "workspace_context") return can(me.role, "configure");
  if (kind === "workspace_memory") return can(me.role, "manage_agents");
  return can(me.role, "manage_agents") || targetOwnerUserId === me.userId;
}

async function proposalActions(db: Db, ids: string[]): Promise<Map<string, ActionRow>> {
  const out = new Map<string, ActionRow>();
  if (ids.length === 0) return out;
  const rows = await db
    .select()
    .from(reversibleActions)
    .where(
      and(
        eq(reversibleActions.kind, "proposal_applied"),
        inArray(sql<string>`${reversibleActions.target}->>'id'`, ids),
      ),
    );
  for (const r of rows) out.set(r.target.id, r);
  return out;
}

const proposalTrailOf = (trail: StoredTrail[]): ProposalTrailEntry[] =>
  trail.map(({ code, ...t }) => (isProposalCode(code) ? { ...t, code } : t));

export async function proposalsView(
  db: Db,
  me: WorkspaceMember,
  rows: ProposalRow[],
  at: Date,
): Promise<Proposal[]> {
  const actions = await proposalActions(
    db,
    rows.filter((r) => r.status === "accepted").map((r) => r.id),
  );
  const agentIds = rows.flatMap((r) => (r.recipientAgentId ? [r.recipientAgentId] : []));
  const targets = agentIds.length
    ? await db
        .select({ id: agents.id, instructions: agents.instructions, ownerUserId: agents.ownerUserId })
        .from(agents)
        .where(and(eq(agents.workspaceId, me.workspaceId), inArray(agents.id, agentIds)))
    : [];
  const byId = new Map(targets.map((t) => [t.id, t]));
  const [workspace] = await db
    .select({ context: workspaces.context })
    .from(workspaces)
    .where(eq(workspaces.id, me.workspaceId));
  const paths = rows.flatMap((r) =>
    r.targetKind === "workspace_memory" && r.targetPath ? [r.targetPath] : [],
  );
  const workspaceFiles = paths.length
    ? await db
        .select({ path: memories.path, text: memories.text })
        .from(memories)
        .where(
          and(
            storeWhere({ scope: "workspace", workspaceId: me.workspaceId }),
            eq(memories.archived, false),
            inArray(memories.path, paths),
          ),
        )
    : [];
  const fileText = new Map(workspaceFiles.map((f) => [f.path ?? "", f.text]));
  return rows.map((r) => {
    const target = r.recipientAgentId ? byId.get(r.recipientAgentId) : undefined;
    const current =
      r.targetKind === "workspace_context"
        ? (workspace?.context ?? "")
        : r.targetKind === "workspace_memory"
          ? (fileText.get(r.targetPath ?? "") ?? "")
          : (target?.instructions ?? "");
    const decidable = decidesTarget(me, r.targetKind, target?.ownerUserId);
    const action = actions.get(r.id);
    return {
      id: r.id,
      agentId: r.agentId,
      title: r.title,
      target:
        r.targetKind === "workspace_context"
          ? { kind: "workspace_context" }
          : r.targetKind === "workspace_memory"
            ? { kind: "workspace_memory", path: r.targetPath ?? "" }
            : { kind: "agent_prompt", agentId: r.recipientAgentId ?? r.agentId },
      before: r.before,
      after: r.after,
      status: r.status,
      stale: r.status === "pending" && current !== r.before,
      decidable: decidable && r.status === "pending",
      why: r.why,
      evidence: r.evidence,
      decidedBy: r.decidedBy,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      trail: proposalTrailOf(r.trail),
      actionId: action?.id ?? null,
      undone: !!action?.revertedAt,
      canUndo: decidable && inWindow(action, at),
    };
  });
}

export async function publishProposal(
  deps: AppDeps,
  row: ProposalRow,
  type: "proposal.created" | "proposal.decided",
) {
  const { db, hub } = deps;
  const at = deps.now();
  const anyone: WorkspaceMember = { workspaceId: row.workspaceId, userId: "", role: "member", handle: "" };
  const [shared] = await proposalsView(db, anyone, [row], at);
  if (row.channelId && shared)
    hub.toChannel(row.channelId, { type, proposal: { ...shared, decidable: false } });
  const deciders = new Set<string>();
  if (row.targetKind === "agent_prompt") {
    const [target] = await db
      .select({ ownerUserId: agents.ownerUserId })
      .from(agents)
      .where(eq(agents.id, row.recipientAgentId ?? row.agentId));
    if (target) deciders.add(target.ownerUserId);
  }
  const admins = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(eq(members.workspaceId, row.workspaceId));
  for (const m of admins) {
    const perm = row.targetKind === "workspace_context" ? "configure" : "manage_agents";
    if (can(m.role, perm)) deciders.add(m.userId);
  }
  for (const userId of deciders) {
    const member = admins.find((m) => m.userId === userId);
    if (!member) continue;
    const [view] = await proposalsView(
      db,
      { workspaceId: row.workspaceId, userId, role: member.role, handle: "" },
      [row],
      at,
    );
    if (view) hub.toUser(row.workspaceId, userId, { type, proposal: view });
  }
}

export interface Asked {
  agentId: string;
  askedOwner: boolean;
  askedUserId: string | null;
}

/** Resolves who may answer under `FOR SHARE` so ownership changes serialize with answers; null allows any channel reader. */
export async function answererNow(db: Db | Tx, asked: Asked): Promise<string | null> {
  if (!asked.askedOwner) return asked.askedUserId;
  const [agent] = await db
    .select({ ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(eq(agents.id, asked.agentId))
    .for("share");
  return agent?.ownerUserId ?? "";
}

export const mayAnswer = async (db: Db | Tx, asked: Asked, userId: string) => {
  const who = await answererNow(db, asked);
  return who === null || who === userId;
};

export function toQuestion(row: QuestionRow): AgentQuestion {
  return {
    id: row.id,
    agentId: row.agentId,
    channelId: row.channelId,
    threadId: row.threadId,
    text: row.text,
    choices: row.choices,
    status: row.status,
    answer: row.answer,
    responderUserId: row.responderUserId,
    askedUserId: row.askedUserId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Archives under `FOR UPDATE`, canceling pending approvals and expiring open questions; serializes with `lockActiveAgent`. */
export async function archiveAgent(deps: AppDeps, workspaceId: string, agentId: string, actorUserId: string) {
  const at = deps.now();
  const closed = await deps.db.transaction(async (tx) => {
    // The Principal Agent's lock first, then the row: the order every agent write takes, so they never deadlock.
    await lockPrincipal(tx, workspaceId);
    const [row] = await tx
      .select({ archivedAt: agents.archivedAt, isPrimary: agents.isPrimary })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
      .for("update");
    if (!row) throw notFound("Agent not found");
    if (!row.archivedAt && row.isPrimary)
      throw conflict("agent.principal", "The Principal Agent can't be archived");
    if (!row.archivedAt) await tx.update(agents).set({ archivedAt: at }).where(eq(agents.id, agentId));
    else if (row.isPrimary) await tx.update(agents).set({ isPrimary: false }).where(eq(agents.id, agentId));
    const entry = trailEntry(at, "canceled", "The agent was archived");
    const canceled = await tx
      .update(approvals)
      .set({
        status: "canceled",
        decidedAt: at,
        trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
      })
      .where(and(eq(approvals.agentId, agentId), eq(approvals.status, "pending")))
      .returning();
    const expired = await tx
      .update(questions)
      .set({ status: "expired" })
      .where(and(eq(questions.agentId, agentId), eq(questions.status, "open")))
      .returning();
    await tx
      .update(reminders)
      .set({ status: "canceled" })
      .where(and(eq(reminders.agentId, agentId), eq(reminders.status, "scheduled")));
    return { canceled, expired };
  });
  for (const run of deps.runtime.activeRuns({ workspaceId }))
    if (run.agentId === agentId) deps.runtime.cancel(run.runId, actorUserId);
  // Waits on `withAssignmentJobs` so no assignment job starts after archive.
  const owned = await deps.db
    .select()
    .from(schema.assignments)
    .where(and(eq(schema.assignments.agentId, agentId), eq(schema.assignments.workspaceId, workspaceId)));
  for (const row of owned)
    await cancelJobs(deps, row).catch((err) =>
      log.error("agent.archive_cancel_jobs_failed", { agentId, assignmentId: row.id, err }),
    );
  const publish = (what: Promise<unknown>) =>
    what.catch((err) => log.error("agent.archive_publish_failed", { agentId, err }));
  for (const row of closed.canceled) await publish(publishApproval(deps, row, "approval.resolved"));
  for (const row of closed.expired) await publish(publishQuestion(deps, row, "question.closed"));
}

export async function publishQuestion(
  deps: AppDeps,
  row: QuestionRow,
  type: "question.raised" | "question.closed",
) {
  const question = toQuestion(row);
  if (row.messageId) {
    // Update only `question` so a stale meta copy cannot drop `retracted`.
    await deps.db
      .update(messages)
      .set({
        meta: sql`jsonb_set(coalesce(${messages.meta}, '{}'::jsonb), '{question}', ${JSON.stringify(question)}::jsonb)`,
      })
      .where(eq(messages.id, row.messageId));
  }
  deps.hub.toChannel(row.channelId, { type, question, messageId: row.messageId, runId: row.runId });
  const groupKey = `question:${row.id}`;
  if (row.status !== "open") {
    await closeNotifications(deps, row.workspaceId, groupKey);
    return;
  }
  if (!row.askedUserId) return;
  await notify(deps, {
    workspaceId: row.workspaceId,
    userId: row.askedUserId,
    kind: "question_for_you",
    groupKey,
    waiting: true,
    actor: { type: "agent", id: row.agentId },
    source: {
      questionId: row.id,
      channelId: row.channelId,
      ...(row.threadId ? { threadId: row.threadId } : {}),
      ...(row.messageId ? { messageId: row.messageId } : {}),
    },
    latest: { text: row.text, suggestions: row.choices },
  });
}

export { publishActions } from "./messages";

const actionError = (status: 403 | 409, code: string, message: string) =>
  new HttpError(status, code, message);

export type AfterCommit = (deps: AppDeps) => void | Promise<void>;

/** Runs inside `applyUndo`'s transaction; locks content row before comparing and returns post-commit work. */
export type Undoer = {
  // biome-ignore lint/suspicious/noConfusingVoidType: an undoer with nothing to run after the commit returns nothing
  undo(deps: AppDeps, row: ActionRow, actorUserId: string): Promise<void | AfterCommit>;
  // biome-ignore lint/suspicious/noConfusingVoidType: an undoer with nothing to run after the commit returns nothing
  redo(deps: AppDeps, row: ActionRow, actorUserId: string): Promise<void | AfterCommit>;
};

async function lockedMessage(deps: AppDeps, row: ActionRow) {
  const [msg] = await deps.db
    .select()
    .from(messages)
    .where(and(eq(messages.id, row.target.id), eq(messages.workspaceId, row.workspaceId)))
    .for("no key update");
  if (!msg) throw actionError(409, "action.gone", "The message no longer exists");
  return msg;
}

/** Locks the queued row first so an undo before deadline beats the conditional send claim. */
async function cancelInWindow(deps: AppDeps, row: ActionRow, actorUserId: string) {
  await deps.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(eq(outbox.id, row.target.id), eq(outbox.workspaceId, row.workspaceId)))
    .for("update");
  await cancelQueued(deps, row.workspaceId, row.target.id, actorUserId);
}

const UNDOERS: Partial<Record<AgentActionKind, Undoer>> = {
  ...CONTENT_UNDOERS,
  ...BASE_UNDOERS,
  mail_sent: {
    async undo(deps, row, actorUserId) {
      await cancelInWindow(deps, row, actorUserId);
    },
    async redo() {
      throw notSent();
    },
  },
  memory_recorded: {
    async undo(deps, row, actorUserId) {
      return flipMemory(deps, row, true, actorUserId);
    },
    async redo(deps, row, actorUserId) {
      return flipMemory(deps, row, false, actorUserId);
    },
  },
  reminder_created: {
    async undo(deps, row) {
      const done = await deps.db
        .update(reminders)
        .set({ status: "canceled" })
        .where(
          and(
            eq(reminders.id, row.target.id),
            eq(reminders.workspaceId, row.workspaceId),
            eq(reminders.status, "scheduled"),
          ),
        )
        .returning({ id: reminders.id });
      if (done.length === 0) throw actionError(409, "action.changed_since", "The reminder already ran");
    },
    async redo(deps, row) {
      const done = await deps.db
        .update(reminders)
        .set({ status: "scheduled" })
        .where(
          and(
            eq(reminders.id, row.target.id),
            eq(reminders.workspaceId, row.workspaceId),
            eq(reminders.status, "canceled"),
            sql`${reminders.at} > ${deps.now()}`,
          ),
        )
        .returning({ id: reminders.id });
      if (done.length === 0) throw actionError(409, "action.changed_since", "The reminder can't come back");
    },
  },
  proposal_applied: {
    async undo(deps, row, actorUserId) {
      await swapProposal(deps, row, "undo", actorUserId);
    },
    async redo(deps, row, actorUserId) {
      await swapProposal(deps, row, "redo", actorUserId);
    },
  },
  message_posted: {
    async undo(deps, row, actorUserId) {
      if (row.target.type === "outbox") return cancelInWindow(deps, row, actorUserId);
      const msg = await lockedMessage(deps, row);
      const meta = { ...msg.meta, retracted: { actorUserId: actorUserId, at: deps.now().toISOString() } };
      // Unindex in the same commit as retracting so retracted text is never searchable.
      await deps.db.update(messages).set({ meta }).where(eq(messages.id, msg.id));
      await unindex(deps.db, deps, { kind: "message", id: msg.id });
      const notices = await forgetMessageText(deps.db, msg);
      return async (after) => {
        await republishMessage(after, msg.id);
        await publishNotifications(after, notices);
      };
    },
    async redo(deps, row) {
      if (row.target.type === "outbox") throw notSent();
      const msg = await lockedMessage(deps, row);
      const { retracted: _drop, ...meta } = msg.meta;
      await deps.db.update(messages).set({ meta }).where(eq(messages.id, msg.id));
      await reindex(deps, { kind: "message", id: msg.id });
      return (after) => republishMessage(after, msg.id);
    },
  },
};

async function flipMemory(
  deps: AppDeps,
  row: ActionRow,
  archived: boolean,
  actorUserId: string,
): Promise<AfterCommit> {
  try {
    const mem = await changeMemory(
      deps.db,
      deps.now(),
      row.target.id,
      { archived },
      {
        op: archived ? "archive" : "unarchive",
        author: { type: "person", id: actorUserId },
        reason: archived ? "undo" : "redo",
        expectArchived: !archived,
        store: { scope: "agent", workspaceId: row.workspaceId, agentId: row.agentId },
      },
    );
    return (after) => publishMemory(after, mem);
  } catch (err) {
    if (err instanceof HttpError && err.code !== "agent.archived")
      throw actionError(409, "action.changed_since", "The memory changed since");
    throw err;
  }
}

export async function applyProposalText(
  deps: AppDeps,
  row: ProposalRow,
  from: string,
  to: string,
  author: { type: "person"; id: string },
  source: "proposal" | "undo" | "redo",
): Promise<boolean> {
  const { db } = deps;
  const at = deps.now();
  if (row.targetKind === "workspace_context") {
    const done = await db
      .update(workspaces)
      .set({ context: to })
      .where(and(eq(workspaces.id, row.workspaceId), eq(workspaces.context, from)))
      .returning({ id: workspaces.id });
    return done.length > 0;
  }
  if (row.targetKind === "workspace_memory") {
    const store = { scope: "workspace" as const, workspaceId: row.workspaceId };
    const path = row.targetPath ?? "";
    const reason = `${source}: ${row.title}`;
    const current = await itemAtPath(db, store, path);
    try {
      if (from === "") {
        if (current) return false;
        const old =
          source === "redo"
            ? (
                await db
                  .select()
                  .from(memories)
                  .where(
                    and(
                      storeWhere(store),
                      eq(memories.path, path),
                      eq(memories.archived, true),
                      eq(memories.text, to),
                    ),
                  )
                  .orderBy(desc(memories.updatedAt))
                  .limit(1)
              )[0]
            : undefined;
        if (old)
          await changeMemory(
            db,
            at,
            old.id,
            { archived: false },
            {
              op: "unarchive",
              author,
              reason,
              expectArchived: true,
              expectedSha256: contentSha256(to),
              store,
            },
          );
        else
          await createMemory(
            db,
            at,
            {
              workspaceId: row.workspaceId,
              agentId: null,
              scope: "workspace",
              path,
              text: to,
              source: "proposal",
              verified: true,
              origin: {
                by: { type: "agent", id: row.agentId },
                name: null,
                channel: null,
                at: at.toISOString(),
                runId: row.runId,
              },
            },
            { author, reason },
          );
        return true;
      }
      if (!current || current.text !== from) return false;
      // Checked again under the item's lock: still this store, this path, active and the same text.
      const unchanged = {
        expectedSha256: contentSha256(from),
        expectedPath: path,
        expectArchived: false,
        store,
      };
      if (to === "")
        await changeMemory(
          db,
          at,
          current.id,
          { archived: true },
          { op: "archive", author, reason, ...unchanged },
        );
      else
        await changeMemory(db, at, current.id, { text: to }, { op: "update", author, reason, ...unchanged });
      return true;
    } catch (err) {
      if (err instanceof HttpError && (err.code === "memory.changed" || err.code === "memory.exists"))
        return false;
      throw err;
    }
  }
  const done = await writeInstructions(db, at, {
    agentId: row.recipientAgentId ?? row.agentId,
    text: to,
    expected: from,
    author,
    reason: source === "proposal" ? row.title : `${source}: ${row.title}`,
    source,
    proposalId: row.id,
  });
  return done !== null;
}

const notSent = () => actionError(409, "action.changed_since", "It was not sent; ask the agent again");

async function swapProposal(
  deps: AppDeps,
  action: ActionRow,
  direction: "undo" | "redo",
  actorUserId: string,
) {
  const { db } = deps;
  const [row] = await db
    .select()
    .from(proposals)
    .where(and(eq(proposals.id, action.target.id), eq(proposals.workspaceId, action.workspaceId)))
    .for("no key update");
  if (row?.status !== "accepted") throw actionError(409, "action.gone", "The proposal is gone");
  const [from, to] = direction === "undo" ? [row.after, row.before] : [row.before, row.after];
  const done = await applyProposalText(deps, row, from, to, { type: "person", id: actorUserId }, direction);
  if (!done) throw actionError(409, "action.changed_since", "The text changed since");
  const [who] = await db.select({ name: users.name }).from(users).where(eq(users.id, actorUserId));
  const name = who?.name ?? "";
  const entry = proposalTrail(
    deps.now(),
    direction === "undo" ? "undone" : "redone",
    `${direction === "undo" ? "Undone" : "Redone"} by ${name}`,
    { name },
  );
  await db
    .update(proposals)
    .set({ trail: sql`${proposals.trail} || ${JSON.stringify([entry])}::jsonb` })
    .where(eq(proposals.id, row.id));
}

export async function actionInWorkspace(db: Db, workspaceId: string, id: string): Promise<ActionRow> {
  const [row] = await db
    .select()
    .from(reversibleActions)
    .where(and(eq(reversibleActions.id, id), eq(reversibleActions.workspaceId, workspaceId)));
  if (!row) throw notFound("Action not found");
  return row;
}

export async function decidesProposal(
  db: Db,
  me: WorkspaceMember,
  proposal: Pick<ProposalRow, "targetKind" | "recipientAgentId">,
): Promise<boolean> {
  const [target] = proposal.recipientAgentId
    ? await db
        .select({ ownerUserId: agents.ownerUserId })
        .from(agents)
        .where(and(eq(agents.id, proposal.recipientAgentId), eq(agents.workspaceId, me.workspaceId)))
    : [];
  return decidesTarget(me, proposal.targetKind, target?.ownerUserId);
}

export async function canUndo(db: Db, me: WorkspaceMember, row: ActionRow): Promise<boolean> {
  if (row.kind === "proposal_applied") {
    const [proposal] = await db
      .select({ targetKind: proposals.targetKind, recipientAgentId: proposals.recipientAgentId })
      .from(proposals)
      .where(and(eq(proposals.id, row.target.id), eq(proposals.workspaceId, row.workspaceId)));
    if (!proposal) return true;
    return decidesProposal(db, me, proposal);
  }
  if (row.requesterUserId === me.userId || can(me.role, "manage_agents")) return true;
  const [agent] = await db
    .select({ ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.id, row.agentId), eq(agents.workspaceId, row.workspaceId)));
  return agent?.ownerUserId === me.userId;
}

/** Checks live visibility under the action lock before undo/redo; invisible targets return 404. */
async function assertSees(deps: AppDeps, me: WorkspaceMember, row: ActionRow): Promise<void> {
  const { db } = deps;
  const reads = (channelId: string) =>
    canReadChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId });
  const channelOf = async (messageId: string) =>
    (
      await db
        .select({ channelId: messages.channelId })
        .from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.workspaceId, row.workspaceId)))
    )[0]?.channelId;
  const hidden = () => notFound("Action not found");
  if (row.messageId) {
    const channelId = await channelOf(row.messageId);
    if (channelId && !(await reads(channelId))) throw hidden();
  }
  const { type, id } = row.target;
  if (type === "message") {
    const channelId = await channelOf(id);
    if (channelId && !(await reads(channelId))) throw hidden();
  } else if (type === "outbox") {
    const [queued] = await db
      .select({ payload: outbox.payload })
      .from(outbox)
      .where(and(eq(outbox.id, id), eq(outbox.workspaceId, row.workspaceId)));
    const channelId = queued?.payload.channelId;
    if (typeof channelId === "string" && !(await reads(channelId))) throw hidden();
  } else if (type === "reminder" || type === "file") {
    const table = type === "reminder" ? reminders : files;
    const [scoped] = await db
      .select({ channelId: table.channelId })
      .from(table)
      .where(and(eq(table.id, id), eq(table.workspaceId, row.workspaceId)));
    if (scoped?.channelId && !(await reads(scoped.channelId))) throw hidden();
  } else if (type === "issue") {
    const [issue] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, id), eq(issues.workspaceId, row.workspaceId)));
    if (issue && !(await seesIssue(db, issue, me))) throw hidden();
  } else if (type === "routine") {
    const [routine] = await db
      .select()
      .from(routines)
      .where(and(eq(routines.id, id), eq(routines.workspaceId, row.workspaceId)));
    if (routine && !(await canSeeRoutine(deps, me, routine))) throw hidden();
  } else if (type === "event") {
    const [event] = await db
      .select()
      .from(calendarEntries)
      .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, row.workspaceId)));
    if (event && !canSeeEvent(event, me)) throw hidden();
  } else if (type === "wiki") {
    const [page] = await db
      .select({ workspaceId: knowledgePages.workspaceId, access: knowledgePages.access })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.id, id), eq(knowledgePages.workspaceId, row.workspaceId)));
    if (page && !(await canReadPage(db, { workspaceId: me.workspaceId, userId: me.userId }, page)))
      throw hidden();
  }
}

/** Undoes/redoes in one tx locking the action row (`FOR UPDATE`) and target content row so concurrent undos/edits serialize. */
export async function applyUndo(
  deps: AppDeps,
  me: WorkspaceMember,
  row: ActionRow,
  direction: "undo" | "redo",
): Promise<ActionRow> {
  if (!(await canUndo(deps.db, me, row))) throw actionError(403, "action.not_yours", "Not your action");
  const undoer = isKind(row.kind) ? UNDOERS[row.kind] : undefined;
  if (!undoer) throw actionError(409, "action.expired", "This action can't be undone");
  const { next, after } = await deps.db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(reversibleActions)
      .where(and(eq(reversibleActions.id, row.id), eq(reversibleActions.workspaceId, row.workspaceId)))
      .for("update");
    if (!locked) throw notFound("Action not found");
    const scoped = { ...deps, db: tx };
    await assertSees(scoped, me, locked);
    const now = deps.now();
    if (!locked.revertibleUntil || locked.revertibleUntil.getTime() <= now.getTime()) {
      throw actionError(409, "action.expired", "Too late to undo");
    }
    // biome-ignore lint/suspicious/noConfusingVoidType: what the undoer returned (nothing, or work for after the commit)
    let after: void | AfterCommit;
    if (direction === "undo") {
      if (locked.revertedAt) throw actionError(409, "action.already_undone", "Already undone");
      after = await undoer.undo(scoped, locked, me.userId);
    } else {
      if (!locked.revertedAt) throw conflict("action.not_undone", "Not undone");
      await lockActiveAgent(tx, locked.agentId);
      after = await undoer.redo(scoped, locked, me.userId);
    }
    const [next] = await tx
      .update(reversibleActions)
      .set(
        direction === "undo"
          ? { revertedAt: now, reverterUserId: me.userId }
          : { revertedAt: null, reverterUserId: null },
      )
      .where(eq(reversibleActions.id, locked.id))
      .returning();
    if (!next) throw notFound("Action not found");
    return { next, after };
  });
  // Side events fail softly after commit so retries cannot see a fake failure on an already-undone action.
  try {
    if (after) await after(deps);
    if (next.kind === "proposal_applied") {
      const [p] = await deps.db.select().from(proposals).where(eq(proposals.id, next.target.id));
      if (p) await publishProposal(deps, p, "proposal.decided");
    }
  } catch (err) {
    log.error("undo.publish_failed", { actionId: next.id, direction, err });
  }
  return next;
}

const isKind = (kind: string): kind is AgentActionKind => Object.hasOwn(UNDOERS, kind);

export async function approvalsWaitingFor(
  db: Db,
  me: WorkspaceMember,
  agentId?: string,
): Promise<ApprovalRow[]> {
  const rows = await db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.workspaceId, me.workspaceId),
        eq(approvals.status, "pending"),
        agentId ? eq(approvals.agentId, agentId) : undefined,
      ),
    )
    .orderBy(asc(approvals.expiresAt));
  const owners = await ownersOf(
    db,
    me.workspaceId,
    rows.map((r) => r.agentId),
  );
  return rows.filter((r) => canDecideFor(me, owners.get(r.agentId), r));
}

export async function waitingForMe(db: Db, me: WorkspaceMember, agentId: string, at: Date) {
  const out: {
    kind: "approval" | "question" | "proposal" | "memory_review";
    id: string;
    title: string;
    at: string;
  }[] = [];
  for (const a of await approvalsWaitingFor(db, me, agentId)) {
    out.push({ kind: "approval", id: a.id, title: a.title, at: a.createdAt.toISOString() });
  }
  const qs = await db
    .select()
    .from(questions)
    .where(
      and(
        eq(questions.workspaceId, me.workspaceId),
        eq(questions.agentId, agentId),
        eq(questions.status, "open"),
        eq(questions.askedUserId, me.userId),
      ),
    );
  for (const q of qs) out.push({ kind: "question", id: q.id, title: q.text, at: q.createdAt.toISOString() });
  const props = await db
    .select()
    .from(proposals)
    .where(
      and(
        eq(proposals.workspaceId, me.workspaceId),
        eq(proposals.agentId, agentId),
        eq(proposals.status, "pending"),
      ),
    );
  for (const p of await proposalsView(db, me, props, at)) {
    if (p.decidable) out.push({ kind: "proposal", id: p.id, title: p.title, at: p.createdAt });
  }
  for (const r of await reviewsFor(db, me, agentId)) {
    out.push({ kind: "memory_review", id: r.id, title: r.text.slice(0, 120), at: r.createdAt.toISOString() });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Atomic conditional update requiring still-pending status and matching `payloadHash` so one decision wins. */
export async function recordDecision(
  db: Db,
  row: ApprovalRow,
  decision: {
    status: "approved" | "rejected";
    deciderUserId: string;
    at: Date;
    reason: string | null;
    entries: ApprovalTrailEntry[];
    edit?: {
      seenHash: string;
      set: Partial<
        Pick<
          ApprovalRow,
          | "originalInput"
          | "input"
          | "preview"
          | "detail"
          | "payloadHash"
          | "effect"
          | "ruleKey"
          | "ruleLabel"
          | "edited"
        >
      >;
    };
  },
): Promise<ApprovalRow | null> {
  const seen = decision.edit ? decision.edit.seenHash : row.payloadHash;
  const [next] = await db
    .update(approvals)
    .set({
      status: decision.status,
      decidedAt: decision.at,
      deciderUserId: decision.deciderUserId,
      reason: decision.reason,
      ...decision.edit?.set,
      trail: sql`${approvals.trail} || ${JSON.stringify(decision.entries)}::jsonb`,
    })
    .where(
      and(
        eq(approvals.id, row.id),
        eq(approvals.workspaceId, row.workspaceId),
        eq(approvals.status, "pending"),
        seen ? eq(approvals.payloadHash, seen) : undefined,
      ),
    )
    .returning();
  return next ?? null;
}
