// Issues: list, open by number, create, edit (with the parent, the delegate and its limit), criteria,
// blocking, timeline, comment (an @agent starts its session), ask an agent, the agent's sessions and the
// board's columns (issue_column.list_updated tells the workspace when they change; issue.updated, whoever
// sees the issue).
import type {
  ActorRef,
  IssueActivity,
  IssueColumnInput,
  IssueColumnPatch,
  IssueCommentInput,
  IssueCriteriaInput,
  IssueInput,
  IssuePageRef,
  IssuePatch,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { parseMentions } from "@vanr/engine/text";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { type AgentRow, agentInWorkspace } from "../agents";
import { writableChannel } from "../channels";
import type { AppDeps, AppEnv, Ctx, WorkspaceMember } from "../context";
import { conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { PRIORITIES } from "../issue-ai";
import { checkFieldPatch, fieldValuesSchema, mergeFieldValues } from "../issue-fields";
import {
  cleanDelegation,
  endSessionsIfUndelegated,
  mySessions,
  requireInScope,
  sessionsOfIssue,
  startSession,
  updateAndStartSession,
} from "../issue-sessions";
import {
  addBlock,
  addColumn,
  addComment,
  assertParentScope,
  ColumnAgentChangedError,
  changeColumn,
  checkParent,
  columnsForBoard,
  columnsOf,
  createIssue,
  deleteColumn,
  type IssueChange,
  type IssueRow,
  issueNumberSeenBy,
  issueSeenBy,
  logEvent,
  peopleOf,
  publishColumns,
  publishIssue,
  removeCommentAttachment,
  STAGES,
  setCriteria,
  setCriterion,
  toActivities,
  toColumn,
  toIssue,
  toIssues,
  updateIssue,
  visibleIssuesSql,
} from "../issues";
import { log } from "../logger";
import { requireCanTalk } from "../runners/plans";
import { snapshot } from "../wiki";
import {
  projectAllowsAgentDelegation,
  requireProjectAccess,
  requireTaskAccess,
  type TaskAction,
} from "../work-access";
import { requireMember, WORKSPACE } from "../workspace-scope";

const { issues, issueTimeline, issueBlocks, agents } = schema;
const me$ = (me: WorkspaceMember): ActorRef => ({ type: "person", id: me.userId });

/** Longest issue list one request answers. */
export const ISSUE_LIST_LIMIT = 1000;
/** Files one comment attaches at most. */
export const COMMENT_FILES_MAX = 10;
/** Typed Wiki page references one comment attaches at most. */
export const COMMENT_PAGE_REFS_MAX = 20;

const actorSchema = z.object({ type: z.enum(["person", "agent"]), id: z.string().min(1).max(64) }).strict();
const agentRef = z.object({ type: z.literal("agent"), id: z.string().min(1).max(64) }).strict();
const id64 = z.string().min(1).max(64);
const limitField = z.string().trim().max(2000).optional();
/** The delegation limit in 5 fields: objective, scope, allowed actions, constraints, when to escalate. */
const delegationSchema = z
  .object({
    objective: limitField,
    scope: limitField,
    actions: limitField,
    constraints: limitField,
    escalate: limitField,
  })
  .strict()
  .nullable();
/** The spending cap per agent session on the issue (US$); `null` takes it away. */
const sessionCap = z.number().finite().positive().max(1000).nullable();
/** The largest board position a client may write. */
export const BOARD_POSITION_MAX = 2 ** 40;
const positionNumber = z.number().finite().min(-BOARD_POSITION_MAX).max(BOARD_POSITION_MAX);
const isoDate = z.iso.date().nullable();
const labels = z.array(z.string().trim().min(1).max(40)).max(20);
const fileIdsSchema = z.array(id64).max(50);
/** A short number as the URL carries it: digits only, no sign, no leading zero. */
export const issueSeq = /^[1-9][0-9]{0,9}$/;
/** The issue number is a Postgres integer: anything above it can't be one. */
export const ISSUE_SEQ_MAX = 2_147_483_647;

export const createIssueBody = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(50_000).optional(),
    criteria: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
    assignee: actorSchema.nullable().optional(),
    delegate: agentRef.nullable().optional(),
    delegation: delegationSchema.optional(),
    delegatedSectorId: id64.nullable().optional(),
    sessionCapUsd: sessionCap.optional(),
    fields: fieldValuesSchema.optional(),
    priority: z.enum(PRIORITIES).optional(),
    projectId: id64.nullable().optional(),
    startDate: isoDate.optional(),
    dueDate: isoDate.optional(),
    subtaskPosition: positionNumber.nullable().optional(),
    labels: labels.optional(),
    fileIds: fileIdsSchema.optional(),
    columnId: id64.optional(),
    channelId: id64.optional(),
    parentId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<IssueInput>;

export const updateIssueBody = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(50_000).optional(),
    columnId: z.string().min(1).max(64).optional(),
    // Bounded far below 2^53, so the positions the board adds after the last one stay distinct.
    boardPosition: positionNumber.optional(),
    after: id64.nullable().optional(),
    archived: z.boolean().optional(),
    assignee: actorSchema.nullable().optional(),
    delegate: agentRef.nullable().optional(),
    delegation: delegationSchema.optional(),
    delegatedSectorId: id64.nullable().optional(),
    sessionCapUsd: sessionCap.optional(),
    fields: fieldValuesSchema.optional(),
    parentId: id64.nullable().optional(),
    priority: z.enum(PRIORITIES).optional(),
    projectId: id64.nullable().optional(),
    startDate: isoDate.optional(),
    dueDate: isoDate.optional(),
    subtaskPosition: positionNumber.nullable().optional(),
    labels: labels.optional(),
    fileIds: fileIdsSchema.optional(),
    addFileIds: fileIdsSchema.optional(),
    removeFileIds: fileIdsSchema.optional(),
    triage: z.enum(["accepted", "dismissed"]).optional(),
  })
  .strict() satisfies z.ZodType<IssuePatch>;

const listIssuesQuery = z.object({
  q: z.string().trim().max(200).optional(),
  projectId: id64.optional(),
  includeArchived: z.enum(["true", "false", "1", "0"]).optional(),
  limit: z.coerce.number().int().min(1).max(ISSUE_LIST_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

const criteriaBody = z
  .object({
    criteria: z
      .array(z.object({ id: id64.optional(), text: z.string().trim().min(1).max(500) }).strict())
      .max(50),
  })
  .strict() satisfies z.ZodType<IssueCriteriaInput>;

const pageRefInput = z
  .object({
    pageId: id64,
    slug: z.string().trim().max(200).optional(),
    title: z.string().max(300),
  })
  .strict() satisfies z.ZodType<IssuePageRef>;

const commentBody = z
  .object({
    text: z.string().trim().min(1).max(20_000),
    attachedFileIds: z.array(z.string().min(1).max(64)).max(COMMENT_FILES_MAX).optional(),
    pageRefs: z.array(pageRefInput).max(COMMENT_PAGE_REFS_MAX).optional(),
  })
  .strict() satisfies z.ZodType<IssueCommentInput>;
const columnBody = z
  .object({
    name: z.string().trim().max(40),
    stage: z.enum(STAGES),
    afterId: z.string().min(1).max(64).optional(),
  })
  .strict() satisfies z.ZodType<IssueColumnInput>;
const columnPatch = z
  .object({
    name: z.string().trim().max(40).optional(),
    index: z.number().int().min(0).optional(),
    agentId: id64.nullable().optional(),
  })
  .strict() satisfies z.ZodType<IssueColumnPatch>;

/**
 * The delegate: an active agent of the workspace the person can talk to (it starts working right away). The
 * agent's workspace is checked again in the transaction that writes (`checkLinks` in issues.ts).
 */
async function checkDelegate(
  deps: AppDeps,
  me: WorkspaceMember,
  agentId: string,
  /** The issue's channel/project: the agent has to be allowed in its scope, checked before writing. */
  scope?: { channelId: string | null; projectId?: string | null },
): Promise<AgentRow> {
  const agent = await agentInWorkspace(deps.db, me.workspaceId, agentId);
  if (agent.archivedAt) throw notFound("Agent not found");
  await requireCanTalk(deps.db, agent, me.userId);
  if (scope) {
    const issueScope = {
      workspaceId: me.workspaceId,
      channelId: scope.channelId,
      projectId: scope.projectId ?? null,
    };
    await requireInScope(deps.db, issueScope, me.userId, agent.id);
  }
  return agent;
}

const closedStage = (stage: string) => stage === "done" || stage === "canceled";
const closedForAgent = () => conflict("issue.closed", "This issue is closed: reopen it before delegating");

/** The older field took an agent as the `assignee`: an agent there becomes the delegate. */
function splitPeople(input: { assignee?: ActorRef | null; delegate?: ActorRef | null }) {
  const legacy = input.assignee?.type === "agent" ? input.assignee : undefined;
  return {
    assignee: legacy ? undefined : input.assignee,
    delegate: input.delegate !== undefined ? input.delegate : legacy,
  };
}

/** The issue in the path, checked for visibility (404) and capability for `action` (403). */
async function issueOf(c: Ctx, me: WorkspaceMember, action: TaskAction = "view") {
  return (await requireTaskAccess(c.get("deps").db, me, param(c, "issueId"), action)).issue;
}

function columnsReply(c: Ctx, workspaceId: string, cols: Awaited<ReturnType<typeof columnsOf>>) {
  publishColumns(c.get("deps"), workspaceId, cols);
  return c.json({ columns: cols.map(toColumn) });
}

/** The issue as the person sees it, read again (a session may have changed it meanwhile). */
const reply = async (c: Ctx, me: WorkspaceMember, row: IssueRow, status: 200 | 201 = 200) => {
  const deps = c.get("deps");
  return c.json(await toIssue(deps, me, await issueSeenBy(deps.db, me, row.id)), status);
};

export function registerIssues(app: Hono<AppEnv>) {
  app.get(`${WORKSPACE}/issues`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { q, projectId, includeArchived, limit, offset } = readQuery(c, listIssuesQuery);
    const like = q ? `%${q.replace(/^#/, "").replace(/[%_\\]/g, "\\$&")}%` : null;
    const showArchived = includeArchived === "true" || includeArchived === "1";
    const rows = await deps.db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.workspaceId, me.workspaceId),
          visibleIssuesSql(me),
          showArchived ? undefined : isNull(issues.archivedAt),
          projectId === "none"
            ? isNull(issues.projectId)
            : projectId
              ? eq(issues.projectId, projectId)
              : undefined,
          like
            ? or(
                ilike(issues.title, like),
                ilike(issues.description, like),
                sql`${issues.number}::text ilike ${like}`,
              )
            : undefined,
        ),
      )
      .orderBy(asc(issues.boardPosition), desc(issues.number))
      .limit(limit ?? ISSUE_LIST_LIMIT)
      .offset(offset ?? 0);
    return c.json({ issues: await toIssues(deps, me, rows) });
  });

  // A number of another workspace, one that doesn't exist and one that isn't a number answer the same 404.
  app.get(`${WORKSPACE}/issues/seq/:issueSeq`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const raw = param(c, "issueSeq");
    if (!issueSeq.test(raw) || Number(raw) > ISSUE_SEQ_MAX) throw notFound("Issue not found");
    return c.json(await toIssue(deps, me, await issueNumberSeenBy(deps.db, me, Number(raw))));
  });

  app.post(`${WORKSPACE}/issues`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(c, createIssueBody);
    const { assignee, delegate } = splitPeople(input);
    const parent = input.parentId ? await checkParent(deps.db, me, input.parentId) : null;
    const effectiveProjectId =
      parent && input.projectId === undefined ? parent.projectId : (input.projectId ?? null);
    const effectiveChannelId =
      parent && input.channelId === undefined ? parent.channelId : (input.channelId ?? null);
    if (parent) {
      assertParentScope(parent, { projectId: effectiveProjectId, channelId: effectiveChannelId });
    }
    if (effectiveProjectId !== null) {
      const projAccess = await requireProjectAccess(deps.db, me, effectiveProjectId, "create_task");
      if (delegate && !projAccess.canDelegate) {
        throw forbidden("You don't have permission to delegate tasks in this project");
      }
    }
    if (effectiveChannelId)
      await writableChannel(deps.db, {
        workspaceId: me.workspaceId,
        userId: me.userId,
        channelId: effectiveChannelId,
      });
    // Before creating: if the agent can't start, the issue isn't left halfway.
    const agent = delegate
      ? await checkDelegate(deps, me, delegate.id, {
          channelId: effectiveChannelId,
          projectId: effectiveProjectId,
        })
      : null;
    if (agent && input.columnId) {
      const column = (await columnsForBoard(deps.db, me.workspaceId, effectiveProjectId)).find(
        (x) => x.id === input.columnId,
      );
      if (column && closedStage(column.stage)) throw closedForAgent();
    }
    const delegation = cleanDelegation(input.delegation);
    const fields = input.fields ? await mergeFieldValues(deps.db, me.workspaceId, {}, input.fields) : {};
    const row = await createIssue(deps, {
      workspaceId: me.workspaceId,
      ...input,
      fields,
      // Whoever delegates stays the owner of the result: with no assignee, the creator is.
      assignee: assignee ?? (agent ? me$(me) : null),
      delegate: agent ? { type: "agent", id: agent.id } : null,
      delegation,
      source: { kind: "manual" },
      author: me$(me),
      viewer: me,
    });
    // An agent delegate starts working right away.
    if (agent) await startSession(deps, { issue: row, agent, trigger: "create", by: me });
    return reply(c, me, row, 201);
  });

  app.patch(`${WORKSPACE}/issues/:issueId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const issueId = param(c, "issueId");
    const initial = await requireTaskAccess(deps.db, me, issueId, "edit");
    const input = await readJson(c, updateIssueBody);
    if (
      input.fileIds !== undefined &&
      (input.addFileIds !== undefined || input.removeFileIds !== undefined)
    ) {
      throw new HttpError(400, "invalid_request", "Cannot combine fileIds with addFileIds or removeFileIds");
    }
    const { delegation: rawDelegation, fields: rawFields, triage: closeTriage, ...rest } = input;
    const { assignee, delegate: asked } = splitPeople(input);
    const fieldPatch =
      rawFields !== undefined ? await checkFieldPatch(deps.db, me.workspaceId, rawFields) : undefined;
    const { assignee: _legacy, delegate: _asked, ...plain } = rest;

    // S19: re-plan if the destination column's auto-delegation agent changes between pre-tx read and `lockColumns`.
    for (let attempt = 0; attempt < 4; attempt++) {
      const { issue: row, project } =
        attempt === 0 ? initial : await requireTaskAccess(deps.db, me, issueId, "edit");
      if (closeTriage && row.triage?.state !== "pending")
        throw conflict("issue.triage_closed", "There's no pending suggestion");
      const targetProjectId = input.projectId !== undefined ? input.projectId : row.projectId;
      const projectChanged = targetProjectId !== row.projectId;
      const targetProject = projectChanged
        ? targetProjectId !== null
          ? await requireProjectAccess(deps.db, me, targetProjectId, "edit_task")
          : null
        : project;
      if (input.parentId) {
        const parent = await checkParent(deps.db, me, input.parentId);
        assertParentScope(parent, { projectId: targetProjectId, channelId: row.channelId });
      }
      const targetCols = await columnsForBoard(deps.db, me.workspaceId, targetProjectId);
      let target = input.columnId ? targetCols.find((x) => x.id === input.columnId) : undefined;
      if (input.columnId === undefined) {
        if (projectChanged) {
          const prevCols = await columnsForBoard(deps.db, me.workspaceId, row.projectId);
          const prevCol = prevCols.find((x) => x.id === row.columnId);
          target =
            targetCols.find((x) => x.stage === (prevCol?.stage ?? "todo")) ??
            targetCols.find((x) => x.stage === "todo") ??
            targetCols[0];
        } else {
          target = targetCols.find((x) => x.id === row.columnId);
        }
      }
      if (!target) throw notFound("Column not found");
      const current = peopleOf(row).delegate;
      const targetAllowsAgents =
        targetProject === null || projectAllowsAgentDelegation(targetProject.project);
      const nextArchived = input.archived === undefined ? row.archivedAt !== null : input.archived;
      // The column's trigger: entering another open column with an agent delegates to it (including stage-remapped
      // columns on project move), unless the edit picked another delegate, the task is archived, or the destination
      // forbids agents (D4).
      const fromColumn =
        asked === undefined &&
        !nextArchived &&
        targetAllowsAgents &&
        (!targetProject || targetProject.canDelegate) &&
        target.id !== row.columnId &&
        target.agentId &&
        !closedStage(target.stage)
          ? ({ type: "agent", id: target.agentId } as const)
          : undefined;
      const delegate = asked !== undefined ? asked : fromColumn;
      if (delegate && targetProject && !targetProject.canDelegate) {
        throw forbidden("You don't have permission to delegate tasks in this project");
      }
      const changesAgent = delegate !== undefined && (delegate?.id ?? null) !== (current?.id ?? null);
      // Asking again for the agent already delegated starts its session if it has none open.
      const agent =
        delegate && (changesAgent || fromColumn || asked !== undefined)
          ? await checkDelegate(deps, me, delegate.id, {
              channelId: row.channelId,
              projectId: targetProjectId,
            })
          : null;
      // Before writing: an agent can't start on a closed issue, and the edit isn't left half done.
      if (agent && closedStage(target.stage)) throw closedForAgent();
      const change: IssueChange = {
        ...plain,
        ...(assignee !== undefined ? { assignee } : {}),
        ...(delegate !== undefined ? { delegate } : {}),
        ...(rawDelegation !== undefined ? { delegation: cleanDelegation(rawDelegation) } : {}),
        ...(fieldPatch !== undefined ? { fieldPatch } : {}),
      };
      if (closeTriage && row.triage) change.triage = { ...row.triage, state: closeTriage };
      // Delegated with no assignee: whoever delegated becomes the assignee.
      if (agent && !peopleOf(row).assignee && change.assignee === undefined) change.assignee = me$(me);
      // An issue from before the delegate keeps its agent in the assignee's place: taking the delegate off takes
      // that agent off too, or it would read as the delegate again.
      if (delegate === null && change.assignee === undefined && row.assignee?.type === "agent")
        change.assignee = null;
      // S19: validate destination column auto-delegation for any PATCH without an explicit delegate that names
      // `projectId` or `columnId`, even when `input.projectId === row.projectId` on the initial read.
      const expectedColumnAgentId =
        asked === undefined && (input.projectId !== undefined || input.columnId !== undefined)
          ? (fromColumn?.id ?? null)
          : undefined;
      try {
        // A delegation commits with its session, in the edit's transaction: refused there (closed), nothing is saved.
        // The same agent already working on it (moved to the column again) keeps its session.
        const updated = agent
          ? await updateAndStartSession(
              deps,
              row,
              change,
              me$(me),
              {
                agent,
                trigger: asked !== undefined ? "assign" : "column",
                by: me,
                keepOpen: !changesAgent,
              },
              { expectedColumnAgentId },
            )
          : await updateIssue(deps, row, change, me$(me), undefined, {
              viewer: me,
              expectedColumnAgentId,
            });
        // Ending the old sessions happens under the issue's lock: an edit that lost a race to a newer delegation ends
        // nothing of it.
        if (delegate === null) await endSessionsIfUndelegated(deps, updated);
        return reply(c, me, updated);
      } catch (err) {
        if (err instanceof ColumnAgentChangedError) continue;
        throw err;
      }
    }
    throw conflict("version.stale", "The destination column changed concurrently; try again");
  });

  app.put(`${WORKSPACE}/issues/:issueId/criteria/:criterionId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "edit");
    const { done } = await readJson(c, z.object({ done: z.boolean() }).strict());
    const updated = await setCriterion(deps, row, param(c, "criterionId"), done, me$(me));
    return reply(c, me, updated);
  });

  // The whole list of criteria: one with an `id` keeps its check mark; one without is born unchecked.
  app.put(`${WORKSPACE}/issues/:issueId/criteria`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "edit");
    const { criteria } = await readJson(c, criteriaBody);
    return reply(c, me, await setCriteria(deps, row, criteria, me$(me)));
  });

  /**
   * How the timeline names a blocker: by number, unless the blocker is kept to a channel this issue isn't, since
   * whoever reads this issue may not read that one.
   */
  const blockerRef = (
    row: IssueRow,
    blocker: IssueRow,
    said: string,
  ): { text: string; vars?: Record<string, number> } =>
    (blocker.channelId !== null && blocker.channelId !== row.channelId) ||
    (blocker.projectId !== null && blocker.projectId !== row.projectId)
      ? { text: `${said} a private issue` }
      : { text: `${said} #${blocker.number}`, vars: { number: blocker.number } };

  // Blocking: the issue of the body blocks this one. Both have to be issues the person sees.
  app.post(`${WORKSPACE}/issues/:issueId/blocked-by`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "edit");
    const { issueId } = await readJson(c, z.object({ issueId: id64 }).strict());
    const blocker = await issueSeenBy(deps.db, me, issueId);
    if (await addBlock(deps.db, me.workspaceId, blocker.id, row.id, me$(me))) {
      await logEvent(deps, {
        issueId: row.id,
        author: me$(me),
        event: "blocked_by",
        ...blockerRef(row, blocker, "marked as blocked by"),
      });
      await publishIssue(deps, blocker.id);
      await publishIssue(deps, row.id);
    }
    return reply(c, me, row);
  });

  app.delete(`${WORKSPACE}/issues/:issueId/blocked-by/:blockerId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "edit");
    const blocker = await issueSeenBy(deps.db, me, param(c, "blockerId"));
    const gone = await deps.db
      .delete(issueBlocks)
      .where(and(eq(issueBlocks.blockerId, blocker.id), eq(issueBlocks.blockedId, row.id)))
      .returning();
    if (gone.length) {
      await logEvent(deps, {
        issueId: row.id,
        author: me$(me),
        event: "unblocked_by",
        ...blockerRef(row, blocker, "no longer blocked by"),
      });
      await publishIssue(deps, blocker.id);
      await publishIssue(deps, row.id);
    }
    return reply(c, me, row);
  });

  app.get(`${WORKSPACE}/issues/:issueId/activity`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const issueId = param(c, "issueId");
    const activity = await snapshot(deps.db, async (tx) => {
      const txDb = tx as unknown as AppDeps["db"];
      const row = (await requireTaskAccess(txDb, me, issueId, "view")).issue;
      const rows = await tx
        .select()
        .from(issueTimeline)
        .where(eq(issueTimeline.issueId, row.id))
        .orderBy(asc(issueTimeline.seq));
      return redactBlockerActivity(txDb, me, await toActivities(txDb, me, rows));
    });
    return c.json({ activity });
  });

  app.delete(`${WORKSPACE}/issues/:issueId/activity/:activityId/attachments/:fileId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const activity = await removeCommentAttachment(
      deps,
      me,
      param(c, "issueId"),
      param(c, "activityId"),
      param(c, "fileId"),
    );
    return c.json(activity);
  });

  app.get(`${WORKSPACE}/issues/:issueId/sessions`, async (c) => {
    const me = requireMember(c);
    const row = await issueOf(c, me);
    return c.json({ sessions: await sessionsOfIssue(c.get("deps"), me, row) });
  });

  app.get(`${WORKSPACE}/issue-sessions`, async (c) => {
    const me = requireMember(c);
    return c.json({ sessions: await mySessions(c.get("deps"), me) });
  });

  app.post(`${WORKSPACE}/issues/:issueId/comments`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "comment");
    const input = await readJson(c, commentBody);
    const act = await addComment(
      deps,
      row,
      { text: input.text, attachments: input.attachedFileIds ?? [], pageRefs: input.pageRefs },
      me$(me),
    );
    // An @agent in the comment text opens its session on the issue (without changing the delegate). Typed
    // `pageRefs` stay completely outside `parseMentions` so referencing a page named after an agent never
    // starts an agent session. An agent the person can't talk to, or a closed issue, starts nothing.
    const handles = parseMentions(input.text);
    if (handles.length) {
      const named = await deps.db
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, me.workspaceId),
            inArray(agents.handle, handles),
            isNull(agents.archivedAt),
          ),
        );
      for (const agent of named) {
        try {
          await startSession(deps, { issue: row, agent, trigger: "mention", by: me });
        } catch (err) {
          // The comment is saved either way; posting it again would repeat it. A refusal (the agent outside the
          // issue's channel, one the person can't talk to) is logged too, as a refusal.
          if (err instanceof HttpError)
            log.info("issue.mention_session_refused", { issueId: row.id, agentId: agent.id, code: err.code });
          else log.error("issue.mention_session_failed", { issueId: row.id, agentId: agent.id, err });
        }
      }
    }
    return c.json(act, 201);
  });

  app.post(`${WORKSPACE}/issues/:issueId/ask-agent`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const row = await issueOf(c, me, "delegate");
    const input = await readJson(
      c,
      z.object({ agentId: id64, delegation: delegationSchema.optional() }).strict(),
    );
    return reply(c, me, await askAgent(deps, me, row, input.agentId, input.delegation));
  });

  // ---- columns ----

  app.get(`${WORKSPACE}/issue-columns`, async (c) => {
    const me = requireMember(c);
    const cols = await columnsOf(c.get("deps").db, me.workspaceId);
    return c.json({ columns: cols.map(toColumn) });
  });

  app.post(`${WORKSPACE}/issue-columns`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const input = await readJson(c, columnBody);
    return columnsReply(c, me.workspaceId, await addColumn(db, me.workspaceId, input));
  });

  app.patch(`${WORKSPACE}/issue-columns/:issueColumnId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const input = await readJson(c, columnPatch);
    if (input.agentId !== undefined) {
      // A column that delegates starts work for whoever moves an issue into it: only an admin turns it on.
      if (!can(me.role, "configure")) throw forbidden("Only an admin sets the agent of a column");
      if (input.agentId) await checkDelegate(deps, me, input.agentId);
    }
    const cols = await changeColumn(deps.db, me.workspaceId, param(c, "issueColumnId"), input);
    return columnsReply(c, me.workspaceId, cols);
  });

  app.delete(`${WORKSPACE}/issue-columns/:issueColumnId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const { moveTo } = readQuery(c, z.object({ moveTo: id64 }));
    const cols = await deleteColumn(db, me.workspaceId, param(c, "issueColumnId"), moveTo);
    return columnsReply(c, me.workspaceId, cols);
  });
}

/** Extracts a blocker issue number from `textVars.number` or legacy `#N` text so read-time ACL can revalidate it. */
function blockerRefNumber(
  act: IssueActivity,
): { kind: "none" } | { kind: "invalid" } | { kind: "number"; value: number } {
  if (act.textVars && Object.hasOwn(act.textVars, "number")) {
    const raw = act.textVars.number;
    const num =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && issueSeq.test(raw)
          ? Number(raw)
          : Number.NaN;
    if (Number.isSafeInteger(num) && num >= 1 && num <= ISSUE_SEQ_MAX) {
      return { kind: "number", value: num };
    }
    return { kind: "invalid" };
  }
  const match = /#([1-9][0-9]*)\b/.exec(act.text);
  if (match?.[1]) {
    const num = Number(match[1]);
    if (Number.isSafeInteger(num) && num >= 1 && num <= ISSUE_SEQ_MAX) {
      return { kind: "number", value: num };
    }
    return { kind: "invalid" };
  }
  return act.text.includes("#") ? { kind: "invalid" } : { kind: "none" };
}

/**
 * Revalidates blocker numbers in `blocked_by`/`unblocked_by` activity events against what `me` currently sees,
 * in a single batched query, neutralizing any hidden or unverifiable reference (e.g. after moving a task out of
 * a private project).
 */
async function redactBlockerActivity(
  db: AppDeps["db"],
  me: WorkspaceMember,
  list: IssueActivity[],
): Promise<IssueActivity[]> {
  const refs = list.map((act) =>
    act.event === "blocked_by" || act.event === "unblocked_by" ? blockerRefNumber(act) : null,
  );
  const numbers = [...new Set(refs.flatMap((r) => (r?.kind === "number" ? [r.value] : [])))];
  const visible = new Set(
    numbers.length > 0
      ? (
          await db
            .select({ number: issues.number })
            .from(issues)
            .where(
              and(
                eq(issues.workspaceId, me.workspaceId),
                inArray(issues.number, numbers),
                visibleIssuesSql(me),
              ),
            )
        ).map((x) => x.number)
      : [],
  );
  return list.map((act, i) => {
    const ref = refs[i];
    if (!ref || ref.kind === "none") return act;
    if (ref.kind === "number" && visible.has(ref.value)) return act;
    const said = act.event === "blocked_by" ? "marked as blocked by" : "no longer blocked by";
    const restVars = act.textVars ? { ...act.textVars } : null;
    if (restVars) delete restVars.number;
    return {
      ...act,
      text: `${said} a private issue`,
      textVars: restVars && Object.keys(restVars).length > 0 ? restVars : null,
    };
  });
}

/**
 * "Ask an agent": it becomes the delegate (the person stays the assignee, or becomes it if there was nobody),
 * the issue goes to "in progress" and the session starts in the person's DM with the agent.
 */
async function askAgent(
  deps: AppDeps,
  me: WorkspaceMember,
  row: IssueRow,
  agentId: string,
  rawDelegation: z.infer<typeof delegationSchema> | undefined,
) {
  const { db } = deps;
  const agent = await checkDelegate(deps, me, agentId, row);
  const cols = await columnsForBoard(db, me.workspaceId, row.projectId);
  const current = cols.find((x) => x.id === row.columnId);
  if (current && closedStage(current.stage)) throw closedForAgent();
  const working = current?.stage === "todo" ? cols.find((x) => x.stage === "in_progress") : current;
  const delegation = rawDelegation !== undefined ? cleanDelegation(rawDelegation) : undefined;
  return updateAndStartSession(
    deps,
    row,
    {
      delegate: { type: "agent", id: agent.id },
      ...(peopleOf(row).assignee ? {} : { assignee: me$(me) }),
      ...(working && working.id !== row.columnId ? { columnId: working.id } : {}),
      ...(delegation !== undefined ? { delegation } : {}),
    },
    me$(me),
    { agent, trigger: "ask", by: me },
  );
}
