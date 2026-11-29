// The agent's session tied to an issue. Delegating opens a session; it moves with the run that serves the
// request: `pending` (request posted) → `active` (run going) ⇄ `awaiting_input` (a question or an approval)
// → `complete`, `error` or `canceled`. `stale` is worked out when read: an open session with no news (a step,
// the run's ping or a change) for STALE_MS.
//
// Whoever sees the issue sees the session's state (the board shows it). Its activities come from the run's
// steps and show only to whoever reads the session's conversation: the delegator's DM doesn't leak.
import {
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
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { AgentRow } from "./agents";
import { canReadChannel, channelInWorkspace, openDm } from "./channels";
import type { AppDeps } from "./context";
import { conflict, forbidden, notFound } from "./http";
import {
  columnsOf,
  type IssueRow,
  type IssueViewer,
  peopleOf,
  publishIssue,
  seesIssue,
  visibleIssuesSql,
} from "./issues";
import { log } from "./logger";
import { postMessage } from "./messages";
import { readableRuns } from "./run-access";
import { requireCanTalk } from "./runners/plans";

const { budgetCounters, issueSessions, issues, messageDispatches, runs, runEvents } = schema;
export type SessionRow = typeof issueSessions.$inferSelect;
type StoredState = SessionRow["state"];

/** Open with no news for 30 min: stopped (the process that ran it fell or hung). */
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

/** The delegation limit without empty fields; `null` when nothing is left. */
export function cleanDelegation(d: DelegationLimit | null | undefined): Record<string, string> | null {
  if (!d) return null;
  const out: Record<string, string> = {};
  for (const [k] of DELEGATION_LABELS) {
    const v = d[k]?.trim();
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** The request the agent reads: the title, the description, the criteria and the delegation limit. */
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

/** Whether the agent has an open session on the issue. */
export async function hasOpenSession(db: Db, issueId: string, agentId: string): Promise<boolean> {
  const [open] = await db
    .select({ id: issueSessions.id })
    .from(issueSessions)
    .where(
      and(
        eq(issueSessions.issueId, issueId),
        eq(issueSessions.agentId, agentId),
        inArray(issueSessions.state, [...OPEN]),
      ),
    );
  return !!open;
}

/**
 * Delegates the issue and starts the work: opens the session, posts the request in the delegator's DM with the
 * agent and hands the message to the runtime. Whoever delegates has to be able to talk to the agent; a done or
 * canceled issue gets no new session. An open session of the same agent on the issue is replaced by the new one.
 * Null when the issue's saved delegate is another agent by now (a later delegation won).
 */
export async function startSession(
  deps: AppDeps,
  input: {
    issue: IssueRow;
    agent: AgentRow;
    trigger: IssueSessionTrigger;
    by: IssueViewer;
  },
): Promise<SessionRow | null> {
  const { db } = deps;
  const { issue, agent, by } = input;
  if (agent.archivedAt) throw notFound("Agent not found");
  await requireCanTalk(db, agent, by.userId);
  await requireInScope(db, issue, by.userId, agent.id);
  const cols = await columnsOf(db, issue.workspaceId);
  const stage = cols.find((c) => c.id === issue.columnId)?.stage;
  if (stage === "done" || stage === "canceled")
    throw conflict("issue.closed", "This issue is closed: reopen it before delegating");
  const at = deps.now();
  const channelId = await openDm(db, {
    workspaceId: by.workspaceId,
    userId: by.userId,
    other: { type: "agent", id: agent.id },
  });
  const channel = await channelInWorkspace(db, by.workspaceId, channelId);
  if (!channel) throw notFound("Channel not found");
  // Every change to an issue's sessions takes the issue's lock: two delegations at the same time leave one open
  // session, and it belongs to the delegate that was written last.
  const locked = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-session:${issue.id}`}))`);
    // The row locked as its edits lock it: the delegate and the cap read here are the saved ones.
    const [saved] = await tx.select().from(issues).where(eq(issues.id, issue.id)).for("no key update");
    if (!saved) throw notFound("Issue not found");
    // A mention asks an agent beside the delegate. Any other trigger works for the delegate: one that lost the
    // race to another delegation opens nothing, and the winner's session ends the others.
    if (input.trigger !== "mention") {
      // The delegation this request wrote is still the last one (same agent or not): its revision didn't move.
      if (saved.delegationRev !== issue.delegationRev || peopleOf(saved).delegate?.id !== agent.id)
        return null;
      await tx
        .update(issueSessions)
        .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
        .where(
          and(
            eq(issueSessions.issueId, issue.id),
            inArray(issueSessions.state, [...OPEN]),
            sql`${issueSessions.agentId} <> ${agent.id}`,
          ),
        );
    }
    const brief = cleanDelegation(saved.delegation);
    await tx
      .update(issueSessions)
      .set({ state: "canceled", reason: "replaced", updatedAt: at, endedAt: at })
      .where(
        and(
          eq(issueSessions.issueId, issue.id),
          eq(issueSessions.agentId, agent.id),
          inArray(issueSessions.state, [...OPEN]),
        ),
      );
    const [opened] = await tx
      .insert(issueSessions)
      .values({
        id: newId("ises"),
        workspaceId: issue.workspaceId,
        issueId: issue.id,
        agentId: agent.id,
        state: "pending",
        trigger: input.trigger,
        requestedBy: by.userId,
        channelId,
        brief,
        capUsd: saved.sessionCapUsd,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!opened) throw new Error("session insert returned nothing");
    return { opened, saved, brief };
  });
  if (!locked) return null;
  // What the agent reads is the issue as saved under the lock, not as this request first read it.
  const { opened: row, saved, brief } = locked;
  let message: Awaited<ReturnType<typeof postMessage>>["message"];
  try {
    ({ message } = await postMessage(deps, {
      workspaceId: by.workspaceId,
      channel,
      author: { type: "person", id: by.userId },
      body: sessionBrief(saved, brief),
      clientId: `issue-work:${row.id}`,
      meta: { workedIssue: { issueId: issue.id, number: saved.number, sessionId: row.id } },
    }));
  } catch (err) {
    // No request reached the agent: the session ends with the reason instead of waiting for a run that won't come.
    const now = deps.now();
    await db
      .update(issueSessions)
      .set({ state: "error", reason: "interrupted", updatedAt: now, endedAt: now })
      .where(eq(issueSessions.id, row.id));
    await publishIssue(deps, issue.id).catch((e) =>
      log.error("issue.publish_failed", { issueId: issue.id, err: e }),
    );
    throw err;
  }
  const [withMessage] = await db
    .update(issueSessions)
    .set({ messageId: message.id })
    .where(eq(issueSessions.id, row.id))
    .returning();
  await publishIssue(deps, issue.id);
  try {
    await deps.runtime.onPersonMessage({ workspaceId: by.workspaceId, channel, message });
  } catch (err) {
    log.error("runtime.route_failed", { messageId: message.id, err });
    // A run that took the message before the failure serves the request and settles the session at its end.
    // With none, nothing will: the session doesn't stay pending with no run behind it.
    const taken = await db
      .select({ agentId: messageDispatches.agentId })
      .from(messageDispatches)
      .where(
        and(
          eq(messageDispatches.messageId, message.id),
          inArray(messageDispatches.state, ["claimed", "handled"]),
        ),
      );
    if (taken.length === 0)
      await syncSessions(deps, {
        workspaceId: by.workspaceId,
        runId: null,
        messageIds: [message.id],
        phase: "failed",
        reason: "interrupted",
      });
  }
  return withMessage ?? row;
}

/** The agent took the issue itself in the middle of a run (its tool): the session is that run's. */
export async function sessionForRun(
  deps: AppDeps,
  input: { issue: IssueRow; agentId: string; runId: string; channelId: string; requestedBy: string | null },
): Promise<void> {
  if (await hasOpenSession(deps.db, input.issue.id, input.agentId)) return;
  const at = deps.now();
  await deps.db.insert(issueSessions).values({
    id: newId("ises"),
    workspaceId: input.issue.workspaceId,
    issueId: input.issue.id,
    agentId: input.agentId,
    state: "active",
    trigger: "agent",
    requestedBy: input.requestedBy,
    channelId: input.channelId,
    runId: input.runId,
    brief: cleanDelegation(input.issue.delegation),
    capUsd: input.issue.sessionCapUsd,
    createdAt: at,
    updatedAt: at,
  });
}

/**
 * An issue request is taken into a run only while its own session is open, and the session is tied to that run in
 * the same write: a delegation taken back before the run took it starts no work outside its cap. Any other
 * message is always taken.
 */
export async function admitIssueWork(
  deps: AppDeps,
  row: { meta: { workedIssue?: { sessionId: string } } },
  runId: string,
): Promise<boolean> {
  const sessionId = row.meta.workedIssue?.sessionId;
  if (!sessionId) return true;
  const taken = await deps.db
    .update(issueSessions)
    .set({ runId })
    .where(
      and(
        eq(issueSessions.id, sessionId),
        inArray(issueSessions.state, [...OPEN]),
        or(isNull(issueSessions.runId), eq(issueSessions.runId, runId)),
      ),
    )
    .returning({ id: issueSessions.id });
  return taken.length > 0;
}

export type RunPhase = "running" | "waiting" | "done" | "failed" | "canceled";

const PHASE_STATE: Record<RunPhase, StoredState> = {
  running: "active",
  waiting: "awaiting_input",
  done: "complete",
  failed: "error",
  canceled: "canceled",
};

/**
 * The run changed phase: its open sessions (by `runId`) or those of the request messages it took (`messageIds`)
 * move with it. Only an open session changes: one already over (or replaced) stays as it is. With no run (the
 * agent didn't even start: budget, audience, personal plan) the session closes with the reason.
 */
export async function syncSessions(
  deps: AppDeps,
  input: {
    workspaceId: string;
    runId: string | null;
    messageIds?: readonly string[];
    /** Also the sessions already tied to the run (not only the messages'). Default: yes. */
    wholeRun?: boolean;
    /** Only this agent's sessions (another agent held back from the same message leaves them alone). */
    agentId?: string;
    phase: RunPhase;
    reason?: string | null;
  },
): Promise<void> {
  const ids = [...(input.messageIds ?? [])];
  const match = or(
    input.runId && input.wholeRun !== false ? eq(issueSessions.runId, input.runId) : undefined,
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
      ...(input.runId ? { runId: input.runId } : {}),
      reason: input.reason ?? null,
      updatedAt: at,
      ...(ended ? { endedAt: at } : {}),
    })
    .where(
      and(
        eq(issueSessions.workspaceId, input.workspaceId),
        inArray(issueSessions.state, [...OPEN]),
        input.agentId ? eq(issueSessions.agentId, input.agentId) : undefined,
        // A session of another run doesn't change: one served by an earlier run keeps its own.
        input.runId ? or(isNull(issueSessions.runId), eq(issueSessions.runId, input.runId)) : undefined,
        match,
      ),
    )
    .returning({ issueId: issueSessions.issueId });
  for (const issueId of new Set(changed.map((c) => c.issueId))) await publishIssue(deps, issueId);
}

/**
 * The delegate was taken off: the issue's open sessions end, under the lock a delegation opens them with, and only
 * while no newer delegation saved another delegate.
 */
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

/**
 * The brief carries the issue's text into the person's DM with the agent: both have to be inside the issue's channel
 * (the same rule as reading the issue), or the text would leave it.
 */
export async function requireInScope(
  db: Db,
  issue: Pick<IssueRow, "workspaceId" | "channelId">,
  userId: string,
  agentId: string,
): Promise<void> {
  if (!(await seesIssue(db, issue, { workspaceId: issue.workspaceId, userId, agentId })))
    throw forbidden("The agent or you aren't in this issue's channel");
}

/**
 * At boot: a session still open on a run that already ended (the server fell between the run's end and the
 * session's) takes the run's outcome, so none stays open on a run that is over.
 */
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

/**
 * The requests a closing run didn't hear go to the next run: their open sessions let go of this run (still tied to
 * it, they would end with it), back to pending.
 */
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

/** With no cap on the issue, the scope only adds up the session's cost in the ledger. */
const NO_CAP_USD = 1_000_000_000;

export const sessionScope = (s: { id: string; capUsd: number | null }): BudgetScope => ({
  kind: "issue_session",
  id: s.id,
  limitUsd: s.capUsd ?? NO_CAP_USD,
  period: "total",
});

/**
 * The open sessions this run serves (a second request can join a run already going): each call reserves in every
 * one of them and adds up in each, so no session's cap is passed because another one still has room.
 */
export async function sessionScopesOfRun(deps: Pick<AppDeps, "db">, runId: string): Promise<BudgetScope[]> {
  const open = await deps.db
    .select({ id: issueSessions.id, capUsd: issueSessions.capUsd })
    .from(issueSessions)
    .where(and(eq(issueSessions.runId, runId), inArray(issueSessions.state, [...OPEN])));
  return open.map(sessionScope);
}

/** What each session spent in the ledger (every call of its runs, consultations included). */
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

/** The state shown: the stored one, or `stale` when the open session went without news. */
function shownState(row: SessionRow, last: Date, now: Date): IssueSessionState {
  if ((row.state === "active" || row.state === "pending") && now.getTime() - last.getTime() > STALE_MS)
    return "stale";
  return row.state;
}

/** Only who sees the workspace's spend (view_usage) reads what a session spent. */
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
      // What the ledger booked to the session: a run that served it spent part of its cost before the session.
      costUsd: seesSpend ? (spent.get(r.id) ?? 0) : null,
      capUsd: r.capUsd,
    };
  });
}

/** The latest session of each issue (for the board and `toIssues`); the rows are issues the reader sees. */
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

/** The activities of the session's run, for whoever reads its conversation; `null` for the others. */
async function activitiesFor(
  deps: AppDeps,
  viewer: IssueViewer,
  s: IssueSession,
): Promise<IssueSession["activities"]> {
  // What the agent did shows only to whoever asked for the session, and only while they read its conversation and
  // the run itself (the shared run rule). Anyone who reads the issue still sees the session's state.
  if (!s.channelId || s.requestedBy !== viewer.userId) return null;
  const readable = await canReadChannel(deps.db, { ...viewer, channelId: s.channelId });
  if (!readable) return null;
  if (!s.runId) return [];
  const [run] = await deps.db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, s.runId), readableRuns(deps.db, viewer)));
  if (!run) return null;
  const steps = await deps.db
    .select()
    .from(runEvents)
    .where(eq(runEvents.runId, s.runId))
    .orderBy(asc(runEvents.seq));
  const stored: StoredStep[] = steps.map((x) => ({
    seq: x.seq,
    kind: x.kind,
    at: x.createdAt.toISOString(),
    data: x.data as StoredStep["data"],
  }));
  return activitiesFromSteps(s.runId, stored, s.state === "error").map((a) => ({
    kind: a.kind,
    runId: a.runId,
    seq: a.seq,
    at: a.at,
    ...(a.text !== undefined ? { text: a.text } : {}),
    ...(a.tool !== undefined ? { tool: a.tool } : {}),
    ...(a.ok !== undefined ? { ok: a.ok } : {}),
  }));
}

/** The sessions of an issue the person sees, newest first, with the activities they may see. */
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
  for (const s of list) s.activities = await activitiesFor(deps, viewer, s);
  return list;
}

/**
 * "My sessions": the ones the person delegated and those of the issues they are the assignee of, among the
 * issues they still see (one of a channel they left drops out). All the open ones; of the ended, the latest 50.
 */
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
