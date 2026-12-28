// Issue-bound agent sessions; state is visible with the issue, run activities require session channel access.
import {
  type ActorRef,
  can,
  type DelegationLimit,
  type IssueSession,
  type IssueSessionState,
  type IssueSessionTrigger,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { BudgetScope } from "@vanr/engine/usage";
import { activitiesFromSteps, type StoredStep } from "@vanr/engine/work-state";
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import type { AgentRow } from "./agents";
import { channelInWorkspace, openDm, readableChannelsSql } from "./channels";
import type { AppDeps } from "./context";
import { conflict, forbidden, notFound } from "./http";
import {
  columnsForBoard,
  type IssueChange,
  type IssueRow,
  type IssueViewer,
  lockProjectsShare,
  ProjectLockRetryError,
  peopleOf,
  publishIssue,
  seesIssue,
  type UpdateIssueOptions,
  updateIssue,
  visibleIssuesSql,
} from "./issues";
import { log } from "./logger";
import { postMessage } from "./messages";
import { readableRuns } from "./run-access";
import { requireCanTalk } from "./runners/plans";
import { canDelegateToAgent } from "./work-access";

const { boardColumns, budgetCounters, channels, issueSessions, issues, messageDispatches, runs, runEvents } =
  schema;
export type SessionRow = typeof issueSessions.$inferSelect;
type StoredState = SessionRow["state"];

export const STALE_MS = 30 * 60_000;
const OPEN: readonly StoredState[] = ["pending", "active", "awaiting_input"];
const isOpen = (s: StoredState) => OPEN.includes(s);

const DELEGATION_LABELS: [keyof DelegationLimit, string][] = [
  ["objective", "Objective"],
  ["scope", "Scope"],
  ["actions", "Allowed actions"],
  ["constraints", "Constraints"],
  ["escalate", "When to escalate"],
];

export function cleanDelegation(d: DelegationLimit | null | undefined): Record<string, string> | null {
  if (!d) return null;
  const out: Record<string, string> = {};
  for (const [k] of DELEGATION_LABELS) {
    const v = d[k]?.trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export function sessionBrief(issue: IssueRow, delegation: Record<string, string> | null): string {
  const criteria = issue.criteria.map((x) => `- [${x.done ? "x" : " "}] ${x.text}`).join("\n");
  const limit = delegation
    ? [
        "Delegation limit (stay inside it; ask before going beyond):",
        ...DELEGATION_LABELS.filter(([k]) => delegation[k]).map(([k, label]) => `${label}: ${delegation[k]}`),
      ].join("\n")
    : "";
  return [`#${issue.number} ${issue.title}`, issue.description.trim(), criteria, limit]
    .filter(Boolean)
    .join("\n\n");
}

const isClosed = (stage: string | undefined) => stage === "done" || stage === "canceled";
const closedIssue = () => conflict("issue.closed", "This issue is closed: reopen it before delegating");

type SessionInput = {
  issue: IssueRow;
  agent: AgentRow;
  trigger: IssueSessionTrigger;
  by: IssueViewer | null;
  keepOpen?: boolean;
  run?: { runId: string; channelId: string };
};
export type SessionPlan = {
  input: SessionInput;
  channel: Awaited<ReturnType<typeof channelInWorkspace>>;
  channelId: string;
};
export type Locked = {
  opened: SessionRow;
  saved: IssueRow;
  brief: Record<string, string> | null;
  kept: boolean;
};

/** Opens/attaches a session under issue locks if `delegationRev` is still latest; null when superseded. */
export async function startSession(deps: AppDeps, input: SessionInput): Promise<SessionRow | null> {
  const { issue, agent } = input;
  const plan = await planSession(deps, input, issue.columnId);
  let hintProjectIds: string[] = [];
  let locked: Locked | null | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await deps.db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, issue.id), eq(issues.workspaceId, issue.workspaceId)));
    const lockProjectIds = [
      ...new Set([
        ...hintProjectIds,
        ...(probe?.projectId ? [probe.projectId] : []),
        ...(issue.projectId ? [issue.projectId] : []),
      ]),
    ].sort();
    try {
      locked = await deps.db.transaction(async (tx) => {
        // Canonical lock order: projects (asc id FOR SHARE) -> issue-session -> issues (FOR NO KEY UPDATE).
        const lockedProjects = await lockProjectsShare(tx, issue.workspaceId, lockProjectIds);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-session:${issue.id}`}))`);
        const [saved] = await tx.select().from(issues).where(eq(issues.id, issue.id)).for("no key update");
        if (!saved) throw notFound("Issue not found");
        if (saved.projectId !== null && !lockedProjects.has(saved.projectId)) {
          throw new ProjectLockRetryError([...lockedProjects, saved.projectId]);
        }
        if (
          input.trigger !== "mention" &&
          (saved.delegationRev !== issue.delegationRev || peopleOf(saved).delegate?.id !== agent.id)
        )
          return null;
        return openLocked(tx, deps, plan, saved);
      });
      break;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  if (locked === undefined) {
    throw conflict("version.stale", "This issue changed concurrently; try again");
  }
  return locked ? deliverSession(deps, plan, locked) : null;
}

export async function updateAndStartSession(
  deps: AppDeps,
  row: IssueRow,
  change: IssueChange,
  author: ActorRef,
  input: Omit<SessionInput, "issue" | "run">,
  updateOpts?: Omit<UpdateIssueOptions, "within" | "viewer">,
): Promise<IssueRow> {
  const targetProjectId = change.projectId !== undefined ? change.projectId : row.projectId;
  let targetColumnId = change.columnId ?? row.columnId;
  if (change.columnId === undefined && targetProjectId !== row.projectId) {
    const prevCols = await columnsForBoard(deps.db, row.workspaceId, row.projectId);
    const prevStage = prevCols.find((c) => c.id === row.columnId)?.stage ?? "todo";
    const nextCols = await columnsForBoard(deps.db, row.workspaceId, targetProjectId);
    targetColumnId =
      nextCols.find((c) => c.stage === prevStage)?.id ??
      nextCols.find((c) => c.stage === "todo")?.id ??
      nextCols[0]?.id ??
      row.columnId;
  }
  const plan = await planSession(
    deps,
    { ...input, issue: { ...row, projectId: targetProjectId } },
    targetColumnId,
  );
  let locked: Locked | undefined;
  const updated = await updateIssue(
    deps,
    row,
    change,
    author,
    async (tx, saved, current) => {
      locked = await openLocked(tx, deps, plan, saved, current);
    },
    {
      ...updateOpts,
      ...(input.by ? { viewer: input.by } : {}),
    },
  );
  if (locked) await deliverSession(deps, plan, locked);
  return updated;
}

export async function planSession(
  deps: AppDeps,
  input: SessionInput,
  columnId: string,
): Promise<SessionPlan> {
  const { db } = deps;
  const { agent, by, run } = input;
  if (agent.archivedAt) throw notFound("Agent not found");
  if (by) await requireCanTalk(db, agent, by.userId);
  const cols = await columnsForBoard(db, input.issue.workspaceId, input.issue.projectId);
  if (isClosed(cols.find((c) => c.id === columnId)?.stage)) throw closedIssue();
  let channel: SessionPlan["channel"] = null;
  if (!run) {
    if (!by) throw new Error("a request is posted by a person");
    const dm = await openDm(db, {
      workspaceId: by.workspaceId,
      userId: by.userId,
      other: { type: "agent", id: agent.id },
    });
    channel = await channelInWorkspace(db, by.workspaceId, dm);
  }
  const channelId = run?.channelId ?? channel?.id;
  if (!channelId) throw notFound("Channel not found");
  return { input, channel, channelId };
}

export async function openLocked(
  tx: Db,
  deps: AppDeps,
  plan: SessionPlan,
  saved: IssueRow,
  before: IssueRow = saved,
): Promise<Locked> {
  const { agent, by, run, trigger } = plan.input;
  const at = deps.now();
  // Abort without writing if a concurrent close won.
  const stages = new Map(
    (
      await tx
        .select({ id: boardColumns.id, stage: boardColumns.stage })
        .from(boardColumns)
        .where(inArray(boardColumns.id, [saved.columnId, before.columnId]))
    ).map((c) => [c.id, c.stage]),
  );
  const closedMeanwhile =
    before.columnId !== plan.input.issue.columnId && isClosed(stages.get(before.columnId));
  if (isClosed(stages.get(saved.columnId)) || closedMeanwhile) throw closedIssue();
  if (trigger === "mention") {
    const reader = {
      workspaceId: saved.workspaceId,
      agentId: agent.id,
      ...(by ? { userId: by.userId } : {}),
    };
    if (!(await seesIssue(tx, saved, reader))) {
      throw forbidden("The agent or you aren't in this issue's scope");
    }
  } else {
    await requireInScope(tx, saved, by?.userId ?? null, agent.id);
  }
  const mine = and(
    eq(issueSessions.issueId, saved.id),
    eq(issueSessions.agentId, agent.id),
    inArray(issueSessions.state, [...OPEN]),
  );
  if (plan.input.keepOpen) {
    const [open] = await tx.select().from(issueSessions).where(mine);
    if (open) return { opened: open, saved, brief: null, kept: true };
  }
  if (trigger !== "mention")
    await tx
      .update(issueSessions)
      .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
      .where(
        and(
          eq(issueSessions.issueId, saved.id),
          inArray(issueSessions.state, [...OPEN]),
          sql`${issueSessions.agentId} <> ${agent.id}`,
        ),
      );
  await tx
    .update(issueSessions)
    .set({ state: "canceled", reason: "replaced", updatedAt: at, endedAt: at })
    .where(mine);
  const brief = cleanDelegation(saved.delegation);
  const [opened] = await tx
    .insert(issueSessions)
    .values({
      id: newId("ises"),
      workspaceId: saved.workspaceId,
      issueId: saved.id,
      agentId: agent.id,
      state: run ? "active" : "pending",
      trigger,
      requestedBy: by?.userId ?? null,
      channelId: plan.channelId,
      runId: run?.runId ?? null,
      brief,
      capUsd: saved.sessionCapUsd,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!opened) throw new Error("session insert returned nothing");
  return { opened, saved, brief, kept: false };
}

export async function deliverSession(deps: AppDeps, plan: SessionPlan, locked: Locked): Promise<SessionRow> {
  const { channel, input } = plan;
  const { by } = input;
  const { opened: row, saved, brief, kept } = locked;
  if (kept) return row;
  const [now] = await deps.db
    .select({ state: issueSessions.state })
    .from(issueSessions)
    .where(eq(issueSessions.id, row.id));
  if (!channel || !by || !now || !isOpen(now.state)) {
    await publishIssue(deps, saved.id);
    return row;
  }
  let message: Awaited<ReturnType<typeof postMessage>>["message"];
  try {
    ({ message } = await postMessage(deps, {
      workspaceId: by.workspaceId,
      channel,
      author: { type: "person", id: by.userId },
      body: sessionBrief(saved, brief),
      clientId: `issue-work:${row.id}`,
      meta: { workedIssue: { issueId: saved.id, number: saved.number, sessionId: row.id } },
    }));
  } catch (err) {
    await endUntaken(deps, row).catch((e) =>
      log.error("issue.publish_failed", { issueId: saved.id, err: e }),
    );
    throw err;
  }
  const [withMessage] = await deps.db
    .update(issueSessions)
    .set({ messageId: message.id })
    .where(eq(issueSessions.id, row.id))
    .returning();
  await publishIssue(deps, saved.id);
  let routed = true;
  try {
    await deps.runtime.onPersonMessage({ workspaceId: by.workspaceId, channel, message });
  } catch (err) {
    log.error("runtime.route_failed", { messageId: message.id, err });
    routed = false;
  }
  const states = (
    await deps.db
      .select({ state: messageDispatches.state })
      .from(messageDispatches)
      .where(and(eq(messageDispatches.messageId, message.id), eq(messageDispatches.agentId, input.agent.id)))
  ).map((d) => d.state);
  const dispatched = routed ? states.length > 0 : states.some((st) => st === "claimed" || st === "handled");
  if (!dispatched) await endUntaken(deps, row);
  return withMessage ?? row;
}

export async function endUntaken(deps: AppDeps, row: SessionRow) {
  const at = deps.now();
  const ended = await deps.db
    .update(issueSessions)
    .set({ state: "error", reason: "interrupted", updatedAt: at, endedAt: at })
    .where(
      and(eq(issueSessions.id, row.id), inArray(issueSessions.state, [...OPEN]), isNull(issueSessions.runId)),
    )
    .returning({ id: issueSessions.id });
  if (ended.length) await publishIssue(deps, row.issueId);
}

/** Admits an issue request only while its session is open, binding `runId` atomically. */
export async function admitIssueWork(
  deps: AppDeps,
  row: { meta: { workedIssue?: { sessionId: string; issueId: string } } },
  runId: string,
  phase: "running" | "waiting" = "running",
): Promise<boolean> {
  const asked = row.meta.workedIssue;
  if (!asked) return true;
  const taken = await deps.db
    .update(issueSessions)
    .set({ runId, state: PHASE_STATE[phase], updatedAt: deps.now() })
    .where(
      and(
        eq(issueSessions.id, asked.sessionId),
        inArray(issueSessions.state, [...OPEN]),
        or(isNull(issueSessions.runId), eq(issueSessions.runId, runId)),
      ),
    )
    .returning({ id: issueSessions.id });
  if (taken.length) await publishIssue(deps, asked.issueId);
  return taken.length > 0;
}

export async function untakenRequests(
  db: Db,
  rows: { id: string; meta: { workedIssue?: { sessionId?: string } } }[],
): Promise<Set<string>> {
  const asked = new Map(
    rows.flatMap((r) => (r.meta.workedIssue?.sessionId ? [[r.meta.workedIssue.sessionId, r.id]] : [])),
  );
  if (asked.size === 0) return new Set();
  const taken = await db
    .select({ id: issueSessions.id })
    .from(issueSessions)
    .where(and(inArray(issueSessions.id, [...asked.keys()]), isNotNull(issueSessions.runId)));
  for (const s of taken) asked.delete(s.id);
  return new Set(asked.values());
}

export type RunPhase = "running" | "waiting" | "done" | "failed" | "canceled";

const PHASE_STATE: Record<RunPhase, StoredState> = {
  running: "active",
  waiting: "awaiting_input",
  done: "complete",
  failed: "error",
  canceled: "canceled",
};

/** Moves open sessions tied to this run or request messages; closed sessions stay closed. */
export async function syncSessions(
  deps: AppDeps,
  input: {
    workspaceId: string;
    runId: string | null;
    messageIds?: readonly string[];
    /** Defaults true; request-message sessions only move with their message. */
    wholeRun?: boolean;
    agentId?: string;
    phase: RunPhase;
    reason?: string | null;
  },
): Promise<void> {
  const ids = [...(input.messageIds ?? [])];
  const match = or(
    input.runId && input.wholeRun !== false
      ? and(eq(issueSessions.runId, input.runId), isNull(issueSessions.messageId))
      : undefined,
    ids.length ? inArray(issueSessions.messageId, ids) : undefined,
  );
  if (!match) return;
  const state = PHASE_STATE[input.phase];
  const at = deps.now();
  const ended = !isOpen(state);
  const changed = await deps.db
    .update(issueSessions)
    .set({
      state,
      reason: input.reason ?? null,
      updatedAt: at,
      ...(ended ? { endedAt: at } : {}),
    })
    .where(
      and(
        eq(issueSessions.workspaceId, input.workspaceId),
        inArray(issueSessions.state, [...OPEN]),
        input.agentId ? eq(issueSessions.agentId, input.agentId) : undefined,
        // Only the bound run moves a session; unbound sessions only close when dispatch fails.
        input.runId
          ? input.phase === "failed" || input.phase === "canceled"
            ? or(isNull(issueSessions.runId), eq(issueSessions.runId, input.runId))
            : eq(issueSessions.runId, input.runId)
          : undefined,
        match,
      ),
    )
    .returning({ issueId: issueSessions.issueId });
  for (const issueId of new Set(changed.map((c) => c.issueId))) await publishIssue(deps, issueId);
}

export async function endSessionsIfUndelegated(deps: AppDeps, issue: IssueRow) {
  const at = deps.now();
  const issueId = issue.id;
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-session:${issueId}`}))`);
    const [saved] = await tx
      .select({ assignee: issues.assignee, delegate: issues.delegate, rev: issues.delegationRev })
      .from(issues)
      .where(eq(issues.id, issueId))
      .for("no key update");
    if (!saved || saved.rev !== issue.delegationRev || peopleOf(saved).delegate !== null) return;
    await tx
      .update(issueSessions)
      .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
      .where(and(eq(issueSessions.issueId, issueId), inArray(issueSessions.state, [...OPEN])));
  });
}

export async function requireInScope(
  db: Db,
  issue: Pick<IssueRow, "workspaceId" | "channelId"> & { projectId?: string | null },
  userId: string | null,
  agentId: string,
): Promise<void> {
  if (!(await canDelegateToAgent(db, issue, agentId, userId)))
    throw forbidden("The agent or you aren't in this issue's scope");
}

export async function settleSessionsOfEndedRuns(
  deps: AppDeps,
  activeStatuses: readonly string[],
): Promise<void> {
  // As text: a raw query passes no Date to the Postgres driver.
  const at = deps.now().toISOString();
  await deps.db.execute(sql`
    update ${issueSessions} set
      state = case ${runs.status} when 'done' then 'complete' when 'canceled' then 'canceled' else 'error' end,
      reason = case when ${runs.status} in ('done', 'canceled') then null else 'interrupted' end,
      updated_at = ${at}::timestamptz,
      ended_at = ${at}::timestamptz
    from ${runs}
    where ${issueSessions.runId} = ${runs.id}
      and ${issueSessions.state} in (${sql.join(
        OPEN.map((s) => sql`${s}`),
        sql`, `,
      )})
      and ${runs.status} not in (${sql.join(
        activeStatuses.map((s) => sql`${s}`),
        sql`, `,
      )})
  `);
}

export async function releaseSessions(
  deps: AppDeps,
  runId: string,
  messageIds: readonly string[],
): Promise<void> {
  if (messageIds.length === 0) return;
  await deps.db
    .update(issueSessions)
    .set({ runId: null, state: "pending", updatedAt: deps.now() })
    .where(
      and(
        eq(issueSessions.runId, runId),
        inArray(issueSessions.messageId, [...messageIds]),
        inArray(issueSessions.state, [...OPEN]),
      ),
    );
}

const NO_CAP_USD = 1_000_000_000;

export const sessionScope = (s: { id: string; capUsd: number | null }): BudgetScope => ({
  kind: "issue_session",
  id: s.id,
  limitUsd: s.capUsd ?? NO_CAP_USD,
  period: "total",
});

export async function sessionScopesOfRun(deps: Pick<AppDeps, "db">, runId: string): Promise<BudgetScope[]> {
  const open = await deps.db
    .select({ id: issueSessions.id, capUsd: issueSessions.capUsd })
    .from(issueSessions)
    .where(and(eq(issueSessions.runId, runId), inArray(issueSessions.state, [...OPEN])));
  return open.map(sessionScope);
}

async function spentBySession(db: Db, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ scope: budgetCounters.scope, spent: budgetCounters.spentMicros })
    .from(budgetCounters)
    .where(
      and(
        inArray(
          budgetCounters.scope,
          ids.map((id) => `issue_session:${id}`),
        ),
        eq(budgetCounters.period, "total"),
      ),
    );
  for (const r of rows) out.set(r.scope.slice("issue_session:".length), Number(r.spent) / 1e6);
  return out;
}

interface RunInfo {
  ping: Date | null;
  lastStep: Date | null;
}

async function runInfo(db: Db, runIds: string[]): Promise<Map<string, RunInfo>> {
  const out = new Map<string, RunInfo>();
  if (runIds.length === 0) return out;
  const rows = await db
    .select({
      id: runs.id,
      ping: runs.lastPingAt,
      lastStep: sql<
        string | null
      >`(select max(${runEvents.createdAt}) from ${runEvents} where ${runEvents.runId} = ${runs.id})`,
    })
    .from(runs)
    .where(inArray(runs.id, runIds));
  for (const r of rows) out.set(r.id, { ping: r.ping, lastStep: r.lastStep ? new Date(r.lastStep) : null });
  return out;
}

const latest = (...ds: (Date | null | undefined)[]) =>
  new Date(Math.max(...ds.map((d) => (d ? d.getTime() : 0))));

function shownState(row: SessionRow, last: Date, now: Date): IssueSessionState {
  if ((row.state === "active" || row.state === "pending") && now.getTime() - last.getTime() > STALE_MS)
    return "stale";
  return row.state;
}

export const seesSessionSpend = (viewer: IssueViewer) =>
  viewer.role !== undefined && can(viewer.role, "view_usage");

export async function toSessions(
  deps: AppDeps,
  rows: SessionRow[],
  issueOf: Map<string, { number: number; title: string }>,
  seesSpend: boolean,
): Promise<IssueSession[]> {
  const info = await runInfo(deps.db, [...new Set(rows.flatMap((r) => (r.runId ? [r.runId] : [])))]);
  const spent = await spentBySession(
    deps.db,
    rows.map((r) => r.id),
  );
  const now = deps.now();
  return rows.map((r) => {
    const run = r.runId ? info.get(r.runId) : undefined;
    const last = latest(r.updatedAt, run?.ping, run?.lastStep);
    const issue = issueOf.get(r.issueId);
    return {
      id: r.id,
      issueId: r.issueId,
      issueNumber: issue?.number ?? 0,
      issueTitle: issue?.title ?? "",
      agentId: r.agentId,
      state: shownState(r, last, now),
      trigger: r.trigger,
      requestedBy: r.requestedBy,
      channelId: r.channelId,
      runId: r.runId,
      reason: r.reason,
      brief: r.brief,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      lastActivityAt: last.toISOString(),
      endedAt: r.endedAt?.toISOString() ?? null,
      costUsd: seesSpend ? (spent.get(r.id) ?? 0) : null,
      capUsd: r.capUsd,
    };
  });
}

export async function latestSessions(
  deps: AppDeps,
  issueRows: IssueRow[],
  seesSpend: boolean,
): Promise<Map<string, IssueSession>> {
  const out = new Map<string, IssueSession>();
  if (issueRows.length === 0) return out;
  const rows = await deps.db
    .selectDistinctOn([issueSessions.issueId])
    .from(issueSessions)
    .where(
      inArray(
        issueSessions.issueId,
        issueRows.map((r) => r.id),
      ),
    )
    .orderBy(issueSessions.issueId, desc(issueSessions.createdAt), desc(issueSessions.id));
  const meta = new Map(issueRows.map((r) => [r.id, { number: r.number, title: r.title }]));
  for (const s of await toSessions(deps, rows, meta, seesSpend)) out.set(s.issueId, s);
  return out;
}

async function attachActivities(deps: AppDeps, viewer: IssueViewer, list: IssueSession[]): Promise<void> {
  // Activities require requester access to the session conversation and run; state follows issue visibility.
  const candidateChannelIds = [
    ...new Set(list.flatMap((s) => (s.channelId && s.requestedBy === viewer.userId ? [s.channelId] : []))),
  ];
  const readableChannelIds = new Set(
    candidateChannelIds.length === 0
      ? []
      : (
          await deps.db
            .select({ id: channels.id })
            .from(channels)
            .where(
              and(
                inArray(channels.id, candidateChannelIds),
                sql`${channels.id} in ${readableChannelsSql(viewer)}`,
              ),
            )
        ).map((c) => c.id),
  );
  const candidateRunIds = [
    ...new Set(
      list.flatMap((s) =>
        s.channelId && s.requestedBy === viewer.userId && readableChannelIds.has(s.channelId) && s.runId
          ? [s.runId]
          : [],
      ),
    ),
  ];
  const readableRunIds = new Set(
    candidateRunIds.length === 0
      ? []
      : (
          await deps.db
            .select({ id: runs.id })
            .from(runs)
            .where(and(inArray(runs.id, candidateRunIds), readableRuns(deps.db, viewer)))
        ).map((r) => r.id),
  );
  const eventsByRun = new Map<string, StoredStep[]>();
  if (readableRunIds.size > 0) {
    const steps = await deps.db
      .select({
        runId: runEvents.runId,
        seq: runEvents.seq,
        kind: runEvents.kind,
        createdAt: runEvents.createdAt,
        data: runEvents.data,
      })
      .from(runEvents)
      .where(inArray(runEvents.runId, [...readableRunIds]))
      .orderBy(asc(runEvents.runId), asc(runEvents.seq));
    for (const x of steps) {
      let stepsForRun = eventsByRun.get(x.runId);
      if (!stepsForRun) {
        stepsForRun = [];
        eventsByRun.set(x.runId, stepsForRun);
      }
      stepsForRun.push({
        seq: x.seq,
        kind: x.kind,
        at: x.createdAt.toISOString(),
        data: x.data as StoredStep["data"],
      });
    }
  }
  for (const s of list) {
    if (!s.channelId || s.requestedBy !== viewer.userId || !readableChannelIds.has(s.channelId)) {
      s.activities = null;
      continue;
    }
    if (!s.runId) {
      s.activities = [];
      continue;
    }
    if (!readableRunIds.has(s.runId)) {
      s.activities = null;
      continue;
    }
    const stored = eventsByRun.get(s.runId) ?? [];
    s.activities = activitiesFromSteps(s.runId, stored, s.state === "error").map((a) => ({
      kind: a.kind,
      runId: a.runId,
      seq: a.seq,
      at: a.at,
      ...(a.text !== undefined ? { text: a.text } : {}),
      ...(a.tool !== undefined ? { tool: a.tool } : {}),
      ...(a.ok !== undefined ? { ok: a.ok } : {}),
    }));
  }
}

export async function sessionsOfIssue(
  deps: AppDeps,
  viewer: IssueViewer,
  issue: IssueRow,
): Promise<IssueSession[]> {
  const rows = await deps.db
    .select()
    .from(issueSessions)
    .where(eq(issueSessions.issueId, issue.id))
    .orderBy(desc(issueSessions.createdAt), desc(issueSessions.id))
    .limit(50);
  const list = await toSessions(
    deps,
    rows,
    new Map([[issue.id, { number: issue.number, title: issue.title }]]),
    seesSessionSpend(viewer),
  );
  await attachActivities(deps, viewer, list);
  return list;
}

export async function mySessions(deps: AppDeps, viewer: IssueViewer): Promise<IssueSession[]> {
  const mine = or(
    eq(issueSessions.requestedBy, viewer.userId),
    sql`${issues.assignee} @> ${JSON.stringify({ type: "person", id: viewer.userId })}::jsonb`,
  );
  const query = (state: ReturnType<typeof inArray>, limit: number) =>
    deps.db
      .select({ s: issueSessions, number: issues.number, title: issues.title })
      .from(issueSessions)
      .innerJoin(issues, eq(issues.id, issueSessions.issueId))
      .where(and(eq(issueSessions.workspaceId, viewer.workspaceId), visibleIssuesSql(viewer), mine, state))
      .orderBy(desc(issueSessions.updatedAt))
      .limit(limit);
  const open = await query(inArray(issueSessions.state, [...OPEN]), 200);
  const closed = await query(notInArray(issueSessions.state, [...OPEN]), 50);
  const all = [...open, ...closed];
  return toSessions(
    deps,
    all.map((x) => x.s),
    new Map(all.map((x) => [x.s.issueId, { number: x.number, title: x.title }])),
    seesSessionSpend(viewer),
  );
}
