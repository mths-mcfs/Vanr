// My Work personal task overview and atomic bulk issue updates.
//
// `getMyWork` returns open, non-archived tasks in non-archived visible projects assigned to the signed-in
// person, bucketed into overdue / today / upcoming / noDate against either an explicit YYYY-MM-DD `today`
// parameter or the viewer's local date (`timezoneOf`).
//
// `bulkUpdateIssues` applies one patch to up to 100 distinct issues in a single atomic transaction via
// `updateIssueTx`, preserving the canonical lock order:
//   `projects (asc id FOR SHARE)` -> `issue-board` -> `board-columns` -> `issue-parents`
//   -> `issues (asc id FOR NO KEY UPDATE)` -> `issue_sessions`.
// Any failure (invisible ID -> 404, forbidden -> 403, validation/conflict -> 400/409) rolls back the entire
// batch with zero writes, zero realtime events, zero opened sessions, and zero search reindexing.
import type {
  ActorRef,
  BulkUpdateIssuesInput,
  BulkUpdateIssuesResult,
  Issue,
  MyWorkResponse,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentInWorkspace } from "./agents";
import { localDate, timezoneOf } from "./calendar";
import type { AppDeps, WorkspaceMember } from "./context";
import { badRequest, conflict, HttpError, notFound } from "./http";
import {
  deliverSession,
  type Locked,
  openLocked,
  planSession,
  requireInScope,
  type SessionPlan,
} from "./issue-sessions";
import {
  assertParentScope,
  ColumnAgentChangedError,
  columnsForBoard,
  type IssueChange,
  type IssueRow,
  lockBoard,
  lockColumns,
  lockParents,
  lockProjectsShare,
  ProjectLockRetryError,
  peopleOf,
  toIssues,
  updateIssueTx,
} from "./issues";
import { requireCanTalk } from "./runners/plans";
import {
  assertTaskAccess,
  openIssueStageSql,
  type ProjectAccess,
  projectAllowsAgentDelegation,
  requireProjectAccess,
  visibleIssuesSql,
} from "./work-access";

const { issues, members, projects } = schema;

export const BULK_UPDATE_MAX = 100;
const MY_WORK_LIMIT = 1000;
const MAX_LABELS = 20;

const closedStage = (stage: string | undefined) => stage === "done" || stage === "canceled";

function mergeBulkLabels(
  current: readonly string[],
  labelsAdd?: readonly string[],
  labelsRemove?: readonly string[],
): string[] {
  const removeSet = new Set(labelsRemove ?? []);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const label of current) {
    if (removeSet.has(label) || seen.has(label)) continue;
    seen.add(label);
    next.push(label);
  }
  for (const label of labelsAdd ?? []) {
    if (seen.has(label)) continue;
    seen.add(label);
    next.push(label);
  }
  if (next.length > MAX_LABELS) {
    throw badRequest(`An issue can have at most ${MAX_LABELS} labels`);
  }
  return next;
}

export async function getMyWork(
  deps: AppDeps,
  me: WorkspaceMember,
  opts: { today?: string } = {},
): Promise<MyWorkResponse> {
  const refToday = opts.today ?? localDate(deps.now(), await timezoneOf(deps.db, me.workspaceId, me.userId));
  const rows = await deps.db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.workspaceId, me.workspaceId),
        visibleIssuesSql(me),
        isNull(issues.archivedAt),
        openIssueStageSql(me.workspaceId),
        sql`${issues.assignee}->>'type' = 'person' and ${issues.assignee}->>'id' = ${me.userId}`,
        sql`(${issues.projectId} is null or exists (
          select 1 from ${projects}
          where ${projects.id} = ${issues.projectId}
            and ${projects.workspaceId} = ${me.workspaceId}
            and ${isNull(projects.archivedAt)}
        ))`,
      ),
    )
    .orderBy(
      sql`coalesce(${issues.dueDate}, ${issues.startDate}) asc nulls last`,
      asc(issues.boardPosition),
      desc(issues.number),
    )
    .limit(MY_WORK_LIMIT);

  const hydrated = await toIssues(deps, me, rows);
  const overdue: Issue[] = [];
  const today: Issue[] = [];
  const upcoming: Issue[] = [];
  const noDate: Issue[] = [];

  for (const issue of hydrated) {
    const due = issue.dueDate ?? null;
    const start = issue.startDate ?? null;
    if (due === null && start === null) {
      noDate.push(issue);
    } else if (due !== null) {
      if (due < refToday) overdue.push(issue);
      else if (due === refToday) today.push(issue);
      else upcoming.push(issue);
    } else if (start !== null) {
      if (start <= refToday) today.push(issue);
      else upcoming.push(issue);
    }
  }

  return { overdue, today, upcoming, noDate };
}

interface PlannedBulkSession {
  agentId: string;
  plan: SessionPlan;
}

export async function bulkUpdateIssues(
  deps: AppDeps,
  me: WorkspaceMember,
  input: BulkUpdateIssuesInput,
): Promise<BulkUpdateIssuesResult> {
  const uniqueIds = [...new Set(input.issueIds)];
  if (uniqueIds.length === 0) throw badRequest("Provide at least one issueId");
  if (uniqueIds.length > BULK_UPDATE_MAX) {
    throw badRequest(`At most ${BULK_UPDATE_MAX} issues can be updated at once`);
  }
  if (input.startDate && input.dueDate && input.startDate > input.dueDate) {
    throw new HttpError(400, "issue.date_range", "Start date must be on or before due date");
  }

  const sortedIds = [...uniqueIds].sort();
  const by: ActorRef = { type: "person", id: me.userId };
  const touchesColumns = input.columnId !== undefined || input.projectId !== undefined;
  const touchesParents = input.projectId !== undefined;

  let hintProjectIds: string[] = [];

  for (let attempt = 0; attempt < 5; attempt++) {
    const probed = await deps.db
      .select()
      .from(issues)
      .where(and(eq(issues.workspaceId, me.workspaceId), inArray(issues.id, sortedIds)))
      .orderBy(asc(issues.id));
    if (probed.length !== sortedIds.length) throw notFound("Issue not found");

    // Pre-validate access and cheap constraints before planning any column-triggered DM session so a bad
    // batch never opens an unused DM channel as a side effect.
    const projectAccessByIssue = new Map<string, ProjectAccess | null>();
    for (const row of probed) {
      const access = await assertTaskAccess(deps.db, me, row, "edit");
      projectAccessByIssue.set(row.id, access);
    }
    const explicitDestProject =
      input.projectId !== undefined && input.projectId !== null
        ? await requireProjectAccess(deps.db, me, input.projectId, "edit_task")
        : null;
    if (input.assigneeId !== undefined && input.assigneeId !== null) {
      const [member] = await deps.db
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, input.assigneeId)));
      if (!member) throw notFound("Member not found");
    }
    if (input.labelsAdd !== undefined || input.labelsRemove !== undefined) {
      for (const row of probed) {
        mergeBulkLabels(row.labels, input.labelsAdd, input.labelsRemove);
      }
    }

    const plannedByIssue = new Map<string, PlannedBulkSession>();
    if (touchesColumns) {
      const colsCache = new Map<string, Awaited<ReturnType<typeof columnsForBoard>>>();
      const getCols = async (projectId: string | null) => {
        const key = projectId ?? "__workspace__";
        const cached = colsCache.get(key);
        if (cached) return cached;
        const loaded = await columnsForBoard(deps.db, me.workspaceId, projectId);
        colsCache.set(key, loaded);
        return loaded;
      };

      const pendingPlans: {
        row: IssueRow;
        targetProjectId: string | null;
        targetColId: string;
        agentId: string;
        keepOpen: boolean;
      }[] = [];

      for (const row of probed) {
        const targetProjectId = input.projectId !== undefined ? input.projectId : row.projectId;
        const projectChanged = targetProjectId !== row.projectId;
        if (projectChanged && row.parentId !== null) {
          const [parent] = await deps.db
            .select({ id: issues.id, projectId: issues.projectId, channelId: issues.channelId })
            .from(issues)
            .where(and(eq(issues.id, row.parentId), eq(issues.workspaceId, me.workspaceId)));
          if (parent) assertParentScope(parent, { projectId: targetProjectId, channelId: row.channelId });
        }
        if (projectChanged) {
          const [child] = await deps.db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.workspaceId, me.workspaceId), eq(issues.parentId, row.id)))
            .limit(1);
          if (child) {
            throw conflict(
              "issue.has_subtasks",
              "Detach or move sub-issues before changing this issue's project",
            );
          }
        }
        const finalStart = input.startDate !== undefined ? input.startDate : row.startDate;
        const finalDue = input.dueDate !== undefined ? input.dueDate : row.dueDate;
        if (finalStart !== null && finalDue !== null && finalStart > finalDue) {
          throw new HttpError(400, "issue.date_range", "Start date must be on or before due date");
        }
        const targetCols = await getCols(targetProjectId);
        let targetCol = input.columnId ? targetCols.find((c) => c.id === input.columnId) : undefined;
        if (input.columnId === undefined) {
          if (projectChanged) {
            const prevCols = await getCols(row.projectId);
            const prevCol = prevCols.find((c) => c.id === row.columnId);
            targetCol =
              targetCols.find((c) => c.stage === (prevCol?.stage ?? "todo")) ??
              targetCols.find((c) => c.stage === "todo") ??
              targetCols[0];
          } else {
            targetCol = targetCols.find((c) => c.id === row.columnId);
          }
        }
        if (!targetCol) throw notFound("Column not found");

        const targetAccess = projectChanged
          ? explicitDestProject
          : (projectAccessByIssue.get(row.id) ?? null);
        const targetAllowsAgents =
          targetAccess === null || projectAllowsAgentDelegation(targetAccess.project);
        const nextArchived = input.archived === undefined ? row.archivedAt !== null : input.archived;
        if (
          !nextArchived &&
          targetAllowsAgents &&
          (!targetAccess || targetAccess.canDelegate) &&
          targetCol.id !== row.columnId &&
          targetCol.agentId &&
          !closedStage(targetCol.stage)
        ) {
          const currentDelegate = peopleOf(row).delegate;
          pendingPlans.push({
            row,
            targetProjectId,
            targetColId: targetCol.id,
            agentId: targetCol.agentId,
            keepOpen: currentDelegate?.id === targetCol.agentId,
          });
        }
      }

      if (pendingPlans.length > 0) {
        const agentCache = new Map<string, Awaited<ReturnType<typeof agentInWorkspace>>>();
        for (const item of pendingPlans) {
          let agent = agentCache.get(item.agentId);
          if (!agent) {
            agent = await agentInWorkspace(deps.db, me.workspaceId, item.agentId);
            if (agent.archivedAt) throw notFound("Agent not found");
            await requireCanTalk(deps.db, agent, me.userId);
            agentCache.set(item.agentId, agent);
          }
          await requireInScope(
            deps.db,
            {
              workspaceId: me.workspaceId,
              channelId: item.row.channelId,
              projectId: item.targetProjectId,
            },
            me.userId,
            agent.id,
          );
        }
        for (const item of pendingPlans) {
          const agent = agentCache.get(item.agentId);
          if (!agent) throw notFound("Agent not found");
          const plan = await planSession(
            deps,
            {
              issue: { ...item.row, projectId: item.targetProjectId },
              agent,
              trigger: "column",
              by: me,
              keepOpen: item.keepOpen,
            },
            item.targetColId,
          );
          plannedByIssue.set(item.row.id, { agentId: agent.id, plan });
        }
      }
    }

    const lockProjectIds = [
      ...new Set([
        ...hintProjectIds,
        ...probed.flatMap((r) => (r.projectId ? [r.projectId] : [])),
        ...(input.projectId ? [input.projectId] : []),
      ]),
    ].sort();

    try {
      const committed = await deps.db.transaction(async (tx) => {
        // Canonical lock order: projects (asc id FOR SHARE) -> issue-board -> board-columns -> issue-parents
        // -> issues (asc id FOR NO KEY UPDATE) -> issue_sessions.
        const lockedProjects = await lockProjectsShare(tx, me.workspaceId, lockProjectIds);
        if (touchesColumns) {
          await lockBoard(tx, me.workspaceId);
          await lockColumns(tx, me.workspaceId);
        }
        if (touchesParents) {
          await lockParents(tx, me.workspaceId);
        }

        const lockedRows = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.workspaceId, me.workspaceId), inArray(issues.id, sortedIds)))
          .orderBy(asc(issues.id))
          .for("no key update");
        if (lockedRows.length !== sortedIds.length) {
          throw notFound("Issue not found");
        }

        const missingProjects = [
          ...new Set(
            [
              ...lockedRows.flatMap((r) => (r.projectId ? [r.projectId] : [])),
              ...(input.projectId ? [input.projectId] : []),
            ].filter((id) => !lockedProjects.has(id)),
          ),
        ];
        if (missingProjects.length > 0) {
          throw new ProjectLockRetryError([...lockedProjects, ...missingProjects]);
        }

        const afterCommits: (() => Promise<void>)[] = [];
        const openedSessions: { plan: SessionPlan; locked: Locked }[] = [];

        for (const current of lockedRows) {
          const planned = plannedByIssue.get(current.id);
          const change: IssueChange = {};
          if (input.columnId !== undefined) change.columnId = input.columnId;
          if (input.projectId !== undefined) change.projectId = input.projectId;
          if (input.priority !== undefined) change.priority = input.priority;
          if (input.startDate !== undefined) change.startDate = input.startDate;
          if (input.dueDate !== undefined) change.dueDate = input.dueDate;
          if (input.archived !== undefined) change.archived = input.archived;
          if (input.assigneeId !== undefined) {
            change.assignee = input.assigneeId === null ? null : { type: "person", id: input.assigneeId };
          }
          if (input.labelsAdd !== undefined || input.labelsRemove !== undefined) {
            change.labels = mergeBulkLabels(current.labels, input.labelsAdd, input.labelsRemove);
          }
          if (planned) {
            change.delegate = { type: "agent", id: planned.agentId };
            if (!peopleOf(current).assignee && change.assignee === undefined) {
              change.assignee = by;
            }
          }

          const res = await updateIssueTx(deps, tx, current, change, by, {
            viewer: me,
            lockedProjectIds: lockedProjects,
            boardLocked: touchesColumns,
            columnsLocked: touchesColumns,
            parentsLocked: touchesParents,
            ...(touchesColumns ? { expectedColumnAgentId: planned?.agentId ?? null } : {}),
            ...(planned
              ? {
                  within: async (innerTx, saved, before) => {
                    const locked = await openLocked(
                      innerTx as unknown as Db,
                      deps,
                      planned.plan,
                      saved,
                      before,
                    );
                    openedSessions.push({ plan: planned.plan, locked });
                  },
                }
              : {}),
          });
          afterCommits.push(res.afterCommit);
        }

        return { afterCommits, openedSessions };
      });

      for (const fn of committed.afterCommits) {
        await fn();
      }
      for (const { plan, locked } of committed.openedSessions) {
        await deliverSession(deps, plan, locked);
      }
      return { updatedIds: uniqueIds };
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      if (err instanceof ColumnAgentChangedError) {
        continue;
      }
      throw err;
    }
  }

  throw conflict("version.stale", "One of the issues or columns changed concurrently; try again");
}
