// The workspace's issues: a short number per workspace, a board with columns by stage, acceptance criteria,
// a timeline (comments and events) and notices for whoever is assigned or opened the issue.
import type {
  ActorRef,
  Issue,
  IssueActivity,
  IssueColumn,
  IssuePageRef,
  IssueRef,
  IssueStage,
  Role,
} from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { parseMentions } from "@vanr/engine/text";
import { and, asc, desc, eq, gte, inArray, isNull, lt, max, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "./context";
import { fileFor, visibleFilesSql } from "./drive";
import { type BusEvent, deliverNow, type Subscriber } from "./events/bus";
import { conflict, forbidden, HttpError, notFound } from "./http";
import { patchFields } from "./issue-fields";
import { latestSessions, seesSessionSpend } from "./issue-sessions";
import { log } from "./logger";
import { notify } from "./notifications";
import { domainEventData, fireRoutineEvent } from "./routines";
import { reindex, unindexMany } from "./search-index";
import { sectorAccess } from "./sectors";
import { readablePagesSql, viewerOfActor } from "./wiki-access";
import {
  assertTaskAccess,
  canDelegateToAgent,
  issueAudience,
  type ProjectAccess,
  projectAllowsAgentDelegation,
  requireProjectAccess,
  seesIssue,
  visibleIssuesSql,
  type WorkAudience,
  type WorkViewer,
} from "./work-access";

const {
  issues,
  boardColumns,
  issueTimeline,
  issueBlocks,
  issueSessions,
  debates,
  messages,
  channels,
  members,
  agents,
  files,
  knowledgePages,
  processRuns,
  projects,
  sectors,
} = schema;
export type IssueRow = typeof issues.$inferSelect;
type ColumnRow = typeof boardColumns.$inferSelect;
type TimelineValues = typeof issueTimeline.$inferInsert;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const STAGES = [
  "todo",
  "in_progress",
  "reviewing",
  "done",
  "canceled",
] as const satisfies readonly IssueStage[];

/** Shared `completed_at` transition when moving an issue across stages (`done` sets, leaving `done` clears). */
export function nextCompletedAt(
  current: Date | null,
  fromStage: IssueStage | undefined,
  toStage: IssueStage | undefined,
  at: Date,
): Date | null {
  if (toStage === "done") return current ?? at;
  if (toStage !== undefined && (fromStage === "done" || current !== null)) return null;
  return current;
}

/** Shared SQL expression for bulk column/status remapping (`deleteColumn`, `deleteProjectStatus`). */
export function completedAtRemapSql(fromStage: IssueStage, toStage: IssueStage, atIso: string): SQL {
  if (fromStage !== "done" && toStage === "done") return sql`coalesce("completed_at", ${atIso}::timestamptz)`;
  if (fromStage === "done" && toStage !== "done") return sql`null`;
  return sql`"completed_at"`;
}

export const toColumn = (r: ColumnRow): IssueColumn => ({
  id: r.id,
  name: r.name,
  stage: r.stage,
  position: r.position,
  agentId: r.agentId,
});

/** The workspace's legacy columns (`project_id IS NULL`) in board order. A new workspace gets one per stage. */
export async function columnsOf(db: Db | Tx, workspaceId: string): Promise<ColumnRow[]> {
  const list = () =>
    db
      .select()
      .from(boardColumns)
      .where(and(eq(boardColumns.workspaceId, workspaceId), isNull(boardColumns.projectId)))
      .orderBy(asc(boardColumns.position));
  const rows = await list();
  if (rows.length > 0) return rows;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`board-columns:${workspaceId}`}))`);
    const [any] = await tx
      .select({ id: boardColumns.id })
      .from(boardColumns)
      .where(and(eq(boardColumns.workspaceId, workspaceId), isNull(boardColumns.projectId)))
      .limit(1);
    if (any) return;
    await tx.insert(boardColumns).values(
      STAGES.map((stage, position) => ({
        id: newId("col"),
        workspaceId,
        projectId: null,
        name: "",
        stage,
        position,
      })),
    );
  });
  return list();
}

/** Strictly read-only lookup of a board's columns (never lazily seeds workspace default columns). */
export async function readColumnsForBoard(
  db: Db | Tx,
  workspaceId: string,
  projectId: string | null,
): Promise<ColumnRow[]> {
  return db
    .select()
    .from(boardColumns)
    .where(
      and(
        eq(boardColumns.workspaceId, workspaceId),
        projectId === null ? isNull(boardColumns.projectId) : eq(boardColumns.projectId, projectId),
      ),
    )
    .orderBy(asc(boardColumns.position));
}

/**
 * Columns for one board inside an active transaction that already holds `lockColumns(tx, workspaceId)`:
 * seeds workspace default columns inside `tx` itself so any rollback leaves zero columns behind (S2).
 */
export async function columnsForBoardTx(
  tx: Tx,
  workspaceId: string,
  projectId: string | null,
): Promise<ColumnRow[]> {
  const existing = await readColumnsForBoard(tx, workspaceId, projectId);
  if (projectId !== null || existing.length > 0) return existing;
  const seeded = await tx
    .insert(boardColumns)
    .values(
      STAGES.map((stage, position) => ({
        id: newId("col"),
        workspaceId,
        projectId: null,
        name: "",
        stage,
        position,
      })),
    )
    .returning();
  return seeded.sort((a, b) => a.position - b.position);
}

/** Columns belonging to one board: workspace default columns when `projectId` is null, else that project's. */
export async function columnsForBoard(
  db: Db | Tx,
  workspaceId: string,
  projectId: string | null,
): Promise<ColumnRow[]> {
  if (!projectId) return columnsOf(db, workspaceId);
  return readColumnsForBoard(db, workspaceId, projectId);
}

/** Renumbers the positions and keeps the columns grouped in the order of the stages. */
export async function saveColumnOrder(db: Db | Tx, ordered: ColumnRow[]): Promise<void> {
  const sorted = [...ordered].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage));
  for (const [i, col] of sorted.entries()) {
    if (col.position !== i)
      await db.update(boardColumns).set({ position: i }).where(eq(boardColumns.id, col.id));
  }
}

export function publishColumns(deps: AppDeps, workspaceId: string, rows: ColumnRow[]) {
  const workspaceCols = rows.filter((r) => r.projectId === null);
  deps.hub.toWorkspace(workspaceId, {
    type: "issue_column.list_updated",
    columns: workspaceCols.map(toColumn),
  });
}

/**
 * The lock of a workspace's column list: every change of the columns (add, rename, move, delete) reads the list,
 * decides and writes under it, so two changes at once never lay out positions from a stale list. The seeding in
 * `columnsOf` takes the same lock. A change that also moves issues takes the board's lock first.
 */
export const lockColumns = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`board-columns:${workspaceId}`}))`);

const columnsIn = (tx: Tx, workspaceId: string) =>
  tx
    .select()
    .from(boardColumns)
    .where(and(eq(boardColumns.workspaceId, workspaceId), isNull(boardColumns.projectId)))
    .orderBy(asc(boardColumns.position));

/** Runs a change of the columns under their lock and answers the list as it ended. */
async function changeColumns(
  db: Db,
  workspaceId: string,
  change: (tx: Tx, cols: ColumnRow[]) => Promise<void>,
  opts: { movesIssues?: boolean } = {},
): Promise<ColumnRow[]> {
  await columnsOf(db, workspaceId);
  return db.transaction(async (tx) => {
    if (opts.movesIssues) await lockBoard(tx, workspaceId);
    await lockColumns(tx, workspaceId);
    await change(tx, await columnsIn(tx, workspaceId));
    return columnsIn(tx, workspaceId);
  });
}

/** A new column right after `afterId` (of the same stage), or at the end of its stage's columns. */
export function addColumn(
  db: Db,
  workspaceId: string,
  input: { name: string; stage: IssueStage; afterId?: string },
): Promise<ColumnRow[]> {
  return changeColumns(db, workspaceId, async (tx, cols) => {
    const after = input.afterId ? cols.find((x) => x.id === input.afterId) : undefined;
    if (input.afterId && (!after || after.stage !== input.stage))
      throw new HttpError(400, "issue.column_stage", "Put the column next to one of the same stage");
    const [col] = await tx
      .insert(boardColumns)
      .values({
        id: newId("col"),
        workspaceId,
        projectId: null,
        name: input.name,
        stage: input.stage,
        position: cols.length,
      })
      .returning();
    if (!col) throw new Error("column insert returned nothing");
    const sameStage = cols.filter((x) => x.stage === input.stage);
    const anchor = after ?? sameStage[sameStage.length - 1];
    const ordered = [...cols];
    ordered.splice(anchor ? ordered.indexOf(anchor) + 1 : ordered.length, 0, col);
    await saveColumnOrder(tx, ordered);
  });
}

/**
 * Renames a column, sets its agent (checked by the caller) and/or moves it to `index`; it only moves inside its
 * own stage (the board stays grouped).
 */
export function changeColumn(
  db: Db,
  workspaceId: string,
  columnId: string,
  input: { name?: string; index?: number; agentId?: string | null },
): Promise<ColumnRow[]> {
  return changeColumns(db, workspaceId, async (tx, cols) => {
    const col = cols.find((x) => x.id === columnId);
    if (!col) throw notFound("Column not found");
    if (input.name !== undefined)
      await tx
        .update(boardColumns)
        .set({ name: input.name })
        .where(
          and(
            eq(boardColumns.id, col.id),
            eq(boardColumns.workspaceId, workspaceId),
            isNull(boardColumns.projectId),
          ),
        );
    if (input.agentId !== undefined)
      await tx
        .update(boardColumns)
        .set({ agentId: input.agentId })
        .where(
          and(
            eq(boardColumns.id, col.id),
            eq(boardColumns.workspaceId, workspaceId),
            isNull(boardColumns.projectId),
          ),
        );
    if (input.index !== undefined) {
      const ordered = cols.filter((x) => x.id !== col.id);
      const first = cols.findIndex((x) => x.stage === col.stage);
      const count = cols.filter((x) => x.stage === col.stage).length;
      ordered.splice(Math.min(Math.max(input.index, first), first + count - 1), 0, col);
      await saveColumnOrder(tx, ordered);
    }
  });
}

/**
 * Deletes a column and moves its issues to `moveTo`, below the cards already there and in their order, under the
 * board's lock (positions in a column stay unique). Each stage keeps at least one column.
 */
export function deleteColumn(
  db: Db,
  workspaceId: string,
  columnId: string,
  moveTo: string,
): Promise<ColumnRow[]> {
  return changeColumns(
    db,
    workspaceId,
    async (tx, cols) => {
      const col = cols.find((x) => x.id === columnId);
      const target = cols.find((x) => x.id === moveTo);
      if (!col) throw notFound("Column not found");
      if (!target || target.id === col.id)
        throw new HttpError(400, "issue.column_move_to", "Pick another column");
      if (cols.filter((x) => x.stage === col.stage).length === 1)
        throw new HttpError(409, "issue.column_last_of_stage", "Each stage keeps at least one column");
      // Pre-lock every remapped issue in ascending `id` order (`FOR NO KEY UPDATE`) before running the
      // board-position-ordered remap UPDATE so concurrent non-column bulk edits cannot deadlock (S11).
      await tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.workspaceId, workspaceId), eq(issues.columnId, col.id)))
        .orderBy(asc(issues.id))
        .for("no key update");
      const atIso = new Date().toISOString();
      const completedExpr = completedAtRemapSql(col.stage, target.stage, atIso);
      await tx.execute(sql`
        update ${issues}
        set "column_id" = ${target.id},
            "board_position" = m.top + v.rn,
            "completed_at" = ${completedExpr},
            "updated_at" = ${atIso}::timestamptz
        from (
          select "id", row_number() over (order by "board_position", "number" desc) as rn
          from ${issues} where "workspace_id" = ${workspaceId} and "column_id" = ${col.id}
        ) as v,
        (select coalesce(max("board_position"), -1) as top from ${issues} where "workspace_id" = ${workspaceId} and "column_id" = ${target.id}) as m
        where ${issues.id} = v."id"`);
      await tx
        .delete(boardColumns)
        .where(
          and(
            eq(boardColumns.id, col.id),
            eq(boardColumns.workspaceId, workspaceId),
            isNull(boardColumns.projectId),
          ),
        );
      await saveColumnOrder(
        tx,
        cols.filter((x) => x.id !== col.id),
      );
    },
    { movesIssues: true },
  );
}

/** A person reading issues; with the role, whether they see what the agents' sessions spent. */
export type IssueViewer = { workspaceId: string; userId: string; role?: Role };

/**
 * Who reads issues: a person, an agent, or an agent for a person (a run), who then sees only what both see, as
 * for the wiki (`wikiViewer`). Delegated to `work-access.ts`.
 */
export type IssueReader = WorkViewer;

export { seesIssue, visibleIssuesSql };

async function oneIssue(db: Db, where: SQL | undefined): Promise<IssueRow> {
  const [row] = await db.select().from(issues).where(where);
  if (!row) throw notFound("Issue not found");
  return row;
}

/** The issue, whoever may see it: for the server's own work (runs, settling), never for an answer to a person. */
export function issueById(db: Db, workspaceId: string, id: string): Promise<IssueRow> {
  return oneIssue(db, and(eq(issues.id, id), eq(issues.workspaceId, workspaceId)));
}

export function issueByNumber(db: Db, workspaceId: string, number: number): Promise<IssueRow> {
  return oneIssue(db, and(eq(issues.number, number), eq(issues.workspaceId, workspaceId)));
}

/** The issue if the reader sees it: one of a channel they don't read is the same 404 as a missing one. */
export function issueSeenBy(db: Db, viewer: IssueReader, id: string): Promise<IssueRow> {
  return oneIssue(
    db,
    and(eq(issues.id, id), eq(issues.workspaceId, viewer.workspaceId), visibleIssuesSql(viewer)),
  );
}

export function issueNumberSeenBy(db: Db, viewer: IssueReader, number: number): Promise<IssueRow> {
  return oneIssue(
    db,
    and(eq(issues.number, number), eq(issues.workspaceId, viewer.workspaceId), visibleIssuesSql(viewer)),
  );
}

/** What the issue says it came from, as saved (`source`): only the kinds the contract knows reach the API. */
const issueSource = z.object({
  kind: z.enum(["agent", "debate", "manual", "message"]),
  id: z.string().optional(),
});
/** The debate's origin, as saved: only the issue it was opened from matters here. */
const debateOrigin = z.object({ issueId: z.string() });

/**
 * The assignee and the delegate: the assignee is always a person. An issue from before the delegate existed,
 * with an agent as its assignee, reads that agent as the delegate.
 */
export function peopleOf(r: Pick<IssueRow, "assignee" | "delegate">): {
  assignee: ActorRef | null;
  delegate: ActorRef | null;
} {
  const legacy = r.assignee?.type === "agent" ? r.assignee : null;
  return {
    assignee: r.assignee?.type === "person" ? r.assignee : null,
    delegate: r.delegate ?? legacy,
  };
}

/**
 * The issues in the API's shape for the person, with the stage, the parent, the sub-issues and blockers they
 * see, the latest session and the linked debates. An issue of a channel the person doesn't read never shows,
 * not even its title, as a parent, a sub-issue or a blocker.
 */
export async function toIssues(deps: AppDeps, viewer: IssueViewer, rows: IssueRow[]): Promise<Issue[]> {
  if (rows.length === 0) return [];
  const { db } = deps;
  const { workspaceId } = viewer;
  const cols = new Map((await readColumnsForBoard(db, workspaceId, null)).map((c) => [c.id, c]));
  const ids = rows.map((r) => r.id);
  const seen = and(eq(issues.workspaceId, workspaceId), visibleIssuesSql(viewer));
  const brief = { id: issues.id, number: issues.number, title: issues.title, columnId: issues.columnId };
  const children = await db
    .select({ ...brief, parentId: issues.parentId })
    .from(issues)
    .where(and(seen, inArray(issues.parentId, ids)))
    .orderBy(sql`${issues.subtaskPosition} asc nulls last`, asc(issues.number));
  const parentIds = [...new Set(rows.flatMap((r) => (r.parentId ? [r.parentId] : [])))];
  const parents = parentIds.length
    ? await db
        .select(brief)
        .from(issues)
        .where(and(seen, inArray(issues.id, parentIds)))
    : [];
  const links = await db
    .select({ blockerId: issueBlocks.blockerId, blockedId: issueBlocks.blockedId })
    .from(issueBlocks)
    .where(or(inArray(issueBlocks.blockerId, ids), inArray(issueBlocks.blockedId, ids)));
  const linkedIds = [...new Set(links.flatMap((l) => [l.blockerId, l.blockedId]))];
  const linked = new Map(
    (linkedIds.length
      ? await db
          .select(brief)
          .from(issues)
          .where(and(seen, inArray(issues.id, linkedIds)))
      : []
    ).map((x) => [x.id, x]),
  );
  // Also resolve project-scoped columns referenced by returned issues, sub-issues and blockers so their stage
  // never falls back silently to `"todo"`.
  const missingColIds = [
    ...new Set(
      [...rows, ...children, ...linked.values()].map((x) => x.columnId).filter((id) => !cols.has(id)),
    ),
  ];
  if (missingColIds.length > 0) {
    const extraCols = await db
      .select()
      .from(boardColumns)
      .where(and(eq(boardColumns.workspaceId, workspaceId), inArray(boardColumns.id, missingColIds)));
    for (const c of extraCols) cols.set(c.id, c);
  }
  const debatesLinked = await db
    .select({
      id: debates.id,
      title: debates.title,
      issueIds: debates.issueIds,
      origin: debates.origin,
    })
    .from(debates)
    .where(
      and(
        eq(debates.workspaceId, workspaceId),
        sql`(jsonb_array_length(${debates.issueIds}) > 0 or ${debates.origin}->>'issueId' is not null)`,
        // A debate of a private channel doesn't show on the issue, not even its title.
        sql`(${debates.channelId} is null or ${debates.channelId} in (
          select ${channels.id} from ${channels}
          where ${channels.kind} = 'channel' and ${channels.visibility} = 'public'))`,
      ),
    );
  const sessions = await latestSessions(deps, rows, seesSessionSpend(viewer));
  const originIssue = (origin: unknown) => {
    const parsed = debateOrigin.safeParse(origin);
    return parsed.success ? parsed.data.issueId : null;
  };
  const stageOf = (columnId: string): IssueStage => cols.get(columnId)?.stage ?? "todo";
  const ref = (x: { id: string; number: number; title: string; columnId: string }): IssueRef => ({
    id: x.id,
    number: x.number,
    title: x.title,
    status: stageOf(x.columnId),
  });
  const parentById = new Map(parents.map((p) => [p.id, { id: p.id, number: p.number, title: p.title }]));
  const childrenByParent = new Map<string, IssueRef[]>();
  for (const ch of children) {
    if (!ch.parentId) continue;
    let list = childrenByParent.get(ch.parentId);
    if (!list) {
      list = [];
      childrenByParent.set(ch.parentId, list);
    }
    list.push(ref(ch));
  }
  const blockedByMap = new Map<string, IssueRef[]>();
  const blocksMap = new Map<string, IssueRef[]>();
  for (const l of links) {
    const blocker = linked.get(l.blockerId);
    if (blocker) {
      let list = blockedByMap.get(l.blockedId);
      if (!list) {
        list = [];
        blockedByMap.set(l.blockedId, list);
      }
      list.push(ref(blocker));
    }
    const blocked = linked.get(l.blockedId);
    if (blocked) {
      let list = blocksMap.get(l.blockerId);
      if (!list) {
        list = [];
        blocksMap.set(l.blockerId, list);
      }
      list.push(ref(blocked));
    }
  }
  const idSet = new Set(ids);
  const debatesByIssue = new Map<string, { id: string; title: string }[]>();
  for (const d of debatesLinked) {
    const originId = originIssue(d.origin);
    const matched = new Set<string>(d.issueIds);
    if (originId) matched.add(originId);
    const entry = { id: d.id, title: d.title };
    for (const issueId of matched) {
      if (!idSet.has(issueId)) continue;
      let list = debatesByIssue.get(issueId);
      if (!list) {
        list = [];
        debatesByIssue.set(issueId, list);
      }
      list.push(entry);
    }
  }
  const allFileIds = [...new Set(rows.flatMap((r) => r.fileIds))];
  const visibleFileIds = new Set(
    allFileIds.length > 0
      ? (
          await db
            .select({ id: files.id })
            .from(files)
            .where(
              and(
                eq(files.workspaceId, workspaceId),
                inArray(files.id, allFileIds),
                isNull(files.deletedAt),
                visibleFilesSql({ type: "person", id: viewer.userId }, workspaceId),
              ),
            )
        ).map((f) => f.id)
      : [],
  );
  return rows.map((r) => {
    const source = issueSource.safeParse(r.source);
    const session = sessions.get(r.id) ?? null;
    return {
      id: r.id,
      number: r.number,
      title: r.title,
      description: r.description,
      criteria: r.criteria,
      status: stageOf(r.columnId),
      columnId: r.columnId,
      boardPosition: r.boardPosition,
      priority: r.priority,
      ...peopleOf(r),
      delegation: r.delegation ?? null,
      delegatedSectorId: r.delegatedSectorId,
      sessionCapUsd: r.sessionCapUsd,
      fields: r.fields,
      triage: r.triage ?? null,
      session,
      parent: r.parentId ? (parentById.get(r.parentId) ?? null) : null,
      blockedBy: blockedByMap.get(r.id) ?? [],
      blocks: blocksMap.get(r.id) ?? [],
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      projectId: r.projectId,
      startDate: r.startDate,
      dueDate: r.dueDate,
      completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
      subtaskPosition: r.subtaskPosition,
      labels: r.labels,
      source: source.success ? source.data : null,
      channelId: r.channelId,
      pullRequests: r.pullRequests,
      files: r.fileIds.filter((id) => visibleFileIds.has(id)),
      subIssues: childrenByParent.get(r.id) ?? [],
      debates: debatesByIssue.get(r.id) ?? [],
      work: workOf(session),
    };
  });
}

/** The older summary of the agent's work (the `work` field), from the latest session. */
function workOf(session: Issue["session"]): Issue["work"] {
  if (!session) return null;
  const s = session.state;
  if (s === "pending" || s === "active" || s === "awaiting_input")
    return { state: "working", reason: null, runId: session.runId };
  if (s === "complete" || s === "canceled") return { state: "idle", reason: null, runId: session.runId };
  return { state: "blocked", reason: session.reason ?? s, runId: session.runId };
}

export async function toIssue(deps: AppDeps, viewer: IssueViewer, row: IssueRow): Promise<Issue> {
  const [issue] = await toIssues(deps, viewer, [row]);
  if (!issue) throw new Error("toIssues returned nothing");
  return issue;
}

function emitIssueAudience(
  deps: Pick<AppDeps, "hub">,
  workspaceId: string,
  issueId: string,
  audience: WorkAudience,
): void {
  const event = { type: "issue.updated", issueId };
  if (audience === "workspace") {
    deps.hub.toWorkspace(workspaceId, event);
    return;
  }
  for (const userId of audience) deps.hub.toUser(workspaceId, userId, event);
}

function emitIssueTransition(
  deps: Pick<AppDeps, "hub">,
  workspaceId: string,
  issueId: string,
  before: WorkAudience,
  after: WorkAudience,
): void {
  if (before === "workspace" || after === "workspace") {
    deps.hub.toWorkspace(workspaceId, { type: "issue.updated", issueId });
    return;
  }
  const union = new Set([...before, ...after]);
  for (const userId of union) deps.hub.toUser(workspaceId, userId, { type: "issue.updated", issueId });
}

/**
 * Tells whoever sees the issue that it changed (`issue.updated`, the id only: each one reads it again through
 * their own scoped read). Only workspace-wide issues (no restricted project and no private channel/DM) go to
 * `toWorkspace`; restricted project or channel issues go exclusively via `toUser` to their exact audience.
 */
export async function publishIssue(deps: AppDeps, issueId: string): Promise<void> {
  const [row] = await deps.db
    .select({ workspaceId: issues.workspaceId, projectId: issues.projectId, channelId: issues.channelId })
    .from(issues)
    .where(eq(issues.id, issueId));
  if (!row) return;
  const audience = await issueAudience(deps.db, row);
  emitIssueAudience(deps, row.workspaceId, issueId, audience);
}

/**
 * The issue's parent: of the same workspace, seen by the person, not the issue itself and with no cycle (the
 * parent can't descend from it).
 */
export async function checkParent(db: Db, viewer: IssueReader, parentId: string): Promise<IssueRow> {
  return issueSeenBy(db, viewer, parentId).catch((err: unknown) => {
    throw err instanceof HttpError && err.status === 404 ? notFound("Parent issue not found") : err;
  });
}

export const lockParents = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-parents:${workspaceId}`}))`);

/**
 * Putting `issueId` under `parentId` mustn't close a loop. Under the workspace's lock on parents, two moves at the
 * same time (A under B, B under A) run one after the other, and the second one sees the first.
 */
async function refuseParentCycle(
  tx: Tx,
  workspaceId: string,
  issueId: string,
  parentId: string,
  alreadyLocked = false,
) {
  if (!alreadyLocked) await lockParents(tx, workspaceId);
  const seen = new Set<string>();
  let cursor: string | null = parentId;
  while (cursor) {
    if (cursor === issueId || seen.has(cursor))
      throw new HttpError(400, "issue.parent_cycle", "An issue can't be under itself");
    seen.add(cursor);
    const [up] = await tx.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, cursor));
    cursor = up?.parentId ?? null;
  }
}

function assertDateRange(startDate: string | null, dueDate: string | null): void {
  if (startDate !== null && dueDate !== null && startDate > dueDate) {
    throw new HttpError(400, "issue.date_range", "Start date must be on or before due date");
  }
}

/** Enforces that a sub-issue matches its parent's project and channel scope (including null). */
export function assertParentScope(
  parent: Pick<IssueRow, "projectId" | "channelId">,
  child: { projectId: string | null; channelId: string | null },
): void {
  if ((child.projectId ?? null) !== (parent.projectId ?? null)) {
    throw new HttpError(400, "issue.parent_scope", "A sub-issue must stay in the same project as its parent");
  }
  if ((child.channelId ?? null) !== (parent.channelId ?? null)) {
    throw new HttpError(400, "issue.parent_scope", "A sub-issue must stay in the same channel as its parent");
  }
}

async function checkDelegatedSector(
  tx: Tx,
  workspaceId: string,
  sectorId: string,
  viewer: WorkViewer,
): Promise<void> {
  const [sector] = await tx
    .select({ id: sectors.id, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)))
    .for("share");
  if (!sector) throw notFound("Sector not found");
  if (!viewer.userId) {
    throw forbidden("Only a workspace member can delegate a task to a sector");
  }
  const [member] = await tx
    .select({
      workspaceId: members.workspaceId,
      userId: members.userId,
      role: members.role,
      handle: members.handle,
    })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, viewer.userId)));
  if (!member) throw notFound("Sector not found");
  const access = await sectorAccess(tx as unknown as Db, member, sectorId);
  if (!access.member) throw notFound("Sector not found");
  if (sector.archivedAt !== null) {
    throw conflict("sector.archived", "The sector is archived");
  }
}

const viewerFromActor = (workspaceId: string, actor: ActorRef): WorkViewer =>
  actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };

/**
 * `blockerId` blocks `blockedId`. A cycle (A blocks B that blocks A, directly or through others) is refused:
 * under the workspace's lock, two writes at the same time don't close the cycle together.
 */
export async function addBlock(
  db: Db,
  workspaceId: string,
  blockerId: string,
  blockedId: string,
  by: ActorRef,
): Promise<boolean> {
  if (blockerId === blockedId) throw new HttpError(400, "issue.block_cycle", "An issue can't block itself");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-blocks:${workspaceId}`}))`);
    const seen = new Set<string>([blockerId]);
    let frontier = [blockerId];
    while (frontier.length) {
      const up = await tx
        .select({ id: issueBlocks.blockerId })
        .from(issueBlocks)
        .where(inArray(issueBlocks.blockedId, frontier));
      frontier = [];
      for (const { id } of up) {
        if (id === blockedId)
          throw new HttpError(400, "issue.block_cycle", "That would make a blocking loop");
        if (!seen.has(id)) {
          seen.add(id);
          frontier.push(id);
        }
      }
    }
    const added = await tx
      .insert(issueBlocks)
      .values({ workspaceId, blockerId, blockedId, createdBy: by })
      .onConflictDoNothing()
      .returning({ id: issueBlocks.blockerId });
    return added.length > 0;
  });
}

export function toActivity(
  r: typeof issueTimeline.$inferSelect,
  opts?: { attachments?: string[]; pageRefs?: IssuePageRef[] },
): IssueActivity {
  const pageRefs = opts?.pageRefs ?? r.pageRefs;
  return {
    id: r.id,
    kind: r.kind,
    event: r.event,
    textKey: r.textKey,
    textVars: r.textVars ?? null,
    text: r.text,
    author: r.author,
    createdAt: r.createdAt.toISOString(),
    auto: r.auto,
    attachments: opts?.attachments ?? r.attachments,
    ...(pageRefs && pageRefs.length > 0 ? { pageRefs } : {}),
  };
}

/**
 * Hydrates timeline rows in batch for `viewer`, filtering `attachments` against live file visibility
 * (`visibleFilesSql` + not trashed) and resolving `pageRefs` against `readablePagesSql` + not trashed
 * with live `{ pageId, slug, title }` — omitting deleted or inaccessible targets completely (zero N+1).
 */
export async function toActivities(
  db: Db,
  viewer: IssueViewer,
  rows: (typeof issueTimeline.$inferSelect)[],
): Promise<IssueActivity[]> {
  if (rows.length === 0) return [];
  const allFileIds = [...new Set(rows.flatMap((r) => r.attachments))];
  const visibleFileIds = new Set(
    allFileIds.length > 0
      ? (
          await db
            .select({ id: files.id })
            .from(files)
            .where(
              and(
                eq(files.workspaceId, viewer.workspaceId),
                inArray(files.id, allFileIds),
                isNull(files.deletedAt),
                visibleFilesSql({ type: "person", id: viewer.userId }, viewer.workspaceId),
              ),
            )
        ).map((f) => f.id)
      : [],
  );
  const allPageIds = [...new Set(rows.flatMap((r) => (r.pageRefs ?? []).map((p) => p.pageId)))];
  const visiblePages = new Map(
    allPageIds.length > 0
      ? (
          await db
            .select({
              id: knowledgePages.id,
              slug: knowledgePages.slug,
              title: knowledgePages.title,
            })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, viewer.workspaceId),
                isNull(knowledgePages.deletedAt),
                inArray(knowledgePages.id, allPageIds),
                readablePagesSql({ workspaceId: viewer.workspaceId, userId: viewer.userId }),
              ),
            )
        ).map((p) => [p.id, p])
      : [],
  );
  return rows.map((r) => {
    const attachments = r.attachments.filter((id) => visibleFileIds.has(id));
    const seenPages = new Set<string>();
    const pageRefs: IssuePageRef[] = [];
    for (const ref of r.pageRefs ?? []) {
      if (seenPages.has(ref.pageId)) continue;
      const live = visiblePages.get(ref.pageId);
      if (!live) continue;
      seenPages.add(ref.pageId);
      pageRefs.push({ pageId: live.id, slug: live.slug, title: live.title });
    }
    return toActivity(r, { attachments, pageRefs });
  });
}

interface TimelineEvent {
  issueId: string;
  author: ActorRef;
  event: string;
  text: string;
  vars?: Record<string, string | number>;
  auto?: boolean;
}

const eventValues = (at: Date, input: TimelineEvent): TimelineValues => ({
  id: newId("iact"),
  issueId: input.issueId,
  kind: "event",
  event: input.event,
  textKey: `issues.activity.${input.event}`,
  textVars: input.vars ?? null,
  text: input.text,
  author: input.author,
  auto: input.auto ?? false,
  createdAt: at,
});

/**
 * Records a domain event of the issue in the transaction that changes it (`issue.created`, `issue.updated`,
 * `issue.commented`): it exists exactly when the change committed. Issues belong to no sector.
 */
function issueEvent(
  tx: Tx,
  row: IssueRow,
  by: ActorRef,
  type: "issue.created" | "issue.updated" | "issue.commented",
  payload: Record<string, unknown>,
  dedupeKey: string | null = null,
) {
  return insertDomainEvent(tx, {
    workspaceId: row.workspaceId,
    type,
    subjectKind: "issue",
    subjectId: row.id,
    actor: by,
    payload: { number: row.number, ...payload },
    dedupeKey,
  });
}

/** The columns an edit changed, by name (`boardPosition`, `pullRequests`), without the edit's own timestamp. */
function changedFields(before: IssueRow, after: IssueRow): string[] {
  return (Object.keys(after) as (keyof IssueRow)[])
    .filter((k) => k !== "updatedAt" && JSON.stringify(after[k]) !== JSON.stringify(before[k]))
    .sort();
}

/** An event on the timeline: a translatable key and its variables, with the English text as the fallback. */
export async function logEvent(deps: AppDeps, input: TimelineEvent, db: Db = deps.db) {
  await db.insert(issueTimeline).values(eventValues(deps.now(), input));
}

export class ProjectLockRetryError extends Error {
  constructor(readonly projectIds: string[]) {
    super("project_lock_retry");
  }
}

export class ColumnAgentChangedError extends Error {
  constructor(readonly agentId: string | null) {
    super("column_agent_changed");
  }
}

/**
 * Locks referenced project rows in ascending `id` order (`FOR SHARE`) before acquiring board, column, parent, or
 * issue locks so all writes obey the canonical `projects -> issue-board -> board-columns -> issues` lock order (S18).
 */
export async function lockProjectsShare(
  tx: Tx,
  workspaceId: string,
  projectIds: readonly string[],
): Promise<Set<string>> {
  const sorted = [...new Set(projectIds)].sort();
  if (sorted.length > 0) {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), inArray(projects.id, sorted)))
      .orderBy(asc(projects.id))
      .for("share");
  }
  return new Set(sorted);
}

interface NewIssue {
  workspaceId: string;
  title: string;
  description?: string;
  criteria?: string[];
  assignee?: ActorRef | null;
  delegate?: ActorRef | null;
  delegation?: Record<string, string> | null;
  delegatedSectorId?: string | null;
  sessionCapUsd?: number | null;
  fields?: Record<string, string | number | boolean>;
  priority?: IssueRow["priority"];
  projectId?: string | null;
  startDate?: string | null;
  dueDate?: string | null;
  subtaskPosition?: number | null;
  labels?: string[];
  fileIds?: string[];
  columnId?: string;
  channelId?: string | null;
  parentId?: string | null;
  source?: Issue["source"];
  author: ActorRef;
  viewer?: WorkViewer;
}

/**
 * The board's lock of a workspace: every creation (the number and the position) and every change of where an issue
 * sits (its column or its position) takes it first, before any row lock, so they happen one after another and the
 * lock order is always the same.
 */
export const lockBoard = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-board:${workspaceId}`}))`);

/** Maximum number of files attached directly to one issue. */
export const ISSUE_FILES_MAX = 50;

/**
 * Ensures a newly linked file's project/channel scope does not conflict with the target task's scope:
 * global files (`projectId == null && channelId == null`) and files matching the task's own project/channel
 * are allowed; files from another project or channel are rejected so cross-scope files are never linked.
 */
export function assertFileScopeCompatible(
  file: { projectId: string | null; channelId: string | null },
  scope: { projectId: string | null; channelId: string | null },
): void {
  const projectOk = file.projectId === null || file.projectId === scope.projectId;
  const channelOk = file.channelId === null || file.channelId === scope.channelId;
  if (!projectOk || !channelOk) {
    throw new HttpError(
      400,
      "invalid_request",
      "This file belongs to a different project or channel than the task",
    );
  }
}

/** What an issue points to by id: each one has to be of the issue's workspace. */
interface Links {
  columnId?: string;
  columnProjectId?: string | null;
  channelId?: string | null;
  parentId?: string | null;
  assignee?: ActorRef | null;
  delegate?: ActorRef | null;
  source?: Issue["source"];
  fileIds?: string[];
  fileScope?: { projectId: string | null; channelId: string | null };
  existingFileIds?: ReadonlySet<string>;
}

/**
 * Checks, in the transaction that writes, that every id the issue points to is of its workspace: the column, the
 * channel, the parent issue, the assignee (a member, or an agent that isn't archived), what it came from and its
 * files (validated for visibility via `fileFor`). One that isn't answers "not found" for its kind, the same as an
 * id that doesn't exist anywhere.
 */
async function checkLinks(tx: Tx, workspaceId: string, links: Links, actor: ActorRef): Promise<void> {
  const one = async (found: Promise<unknown[]>, what: string) => {
    if ((await found).length === 0) throw notFound(`${what} not found`);
  };
  if (links.columnId !== undefined)
    await one(
      tx
        .select({ id: boardColumns.id })
        .from(boardColumns)
        .where(
          and(
            eq(boardColumns.id, links.columnId),
            eq(boardColumns.workspaceId, workspaceId),
            links.columnProjectId === undefined
              ? undefined
              : links.columnProjectId === null
                ? isNull(boardColumns.projectId)
                : eq(boardColumns.projectId, links.columnProjectId),
          ),
        ),
      "Column",
    );
  if (links.channelId)
    await one(
      tx
        .select({ id: channels.id })
        .from(channels)
        .where(and(eq(channels.id, links.channelId), eq(channels.workspaceId, workspaceId))),
      "Channel",
    );
  if (links.parentId)
    await one(
      tx
        .select({ id: issues.id })
        .from(issues)
        .where(and(eq(issues.id, links.parentId), eq(issues.workspaceId, workspaceId))),
      "Issue",
    );
  for (const a of [links.assignee, links.delegate]) {
    if (a?.type === "person")
      await one(
        tx
          .select({ id: members.userId })
          .from(members)
          .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, a.id))),
        "Member",
      );
    if (a?.type === "agent")
      await one(
        tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, a.id), eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt))),
        "Agent",
      );
  }
  const src = links.source;
  if (src?.id && src.kind === "agent")
    await one(
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, src.id), eq(agents.workspaceId, workspaceId))),
      "Agent",
    );
  if (src?.id && src.kind === "debate")
    await one(
      tx
        .select({ id: debates.id })
        .from(debates)
        .where(and(eq(debates.id, src.id), eq(debates.workspaceId, workspaceId))),
      "Debate",
    );
  if (src?.id && src.kind === "message")
    await one(
      tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.id, src.id), eq(messages.workspaceId, workspaceId))),
      "Message",
    );
  const wanted = [...new Set(links.fileIds ?? [])];
  for (const fileId of wanted) {
    const fileRow = await fileFor(tx as unknown as Db, workspaceId, fileId, actor);
    if (links.fileScope && !links.existingFileIds?.has(fileId)) {
      assertFileScopeCompatible(fileRow, links.fileScope);
    }
  }
}

/** Where in a column: right under another issue of it (`after`, null = on top) or at a position asked for. */
type Spot = { after: string | null } | { position: number };

/**
 * Where an issue lands in a column, under the board's lock. Without a spot it goes on top. With `after` it goes
 * right under that issue (validated for visibility to `viewer`); with a position, right before the first other card
 * at or past it. Only the two cards around the spot are read. When the gap between them is used up (the position
 * would equal a neighbor's: the halves ran out of precision), the column is renumbered 0, 1, 2... in its order with
 * the issue in its slot, in one statement. Every creation and move goes through here under the same lock, so
 * positions in a column stay unique.
 */
async function placeIn(
  tx: Tx,
  workspaceId: string,
  columnId: string,
  issueId: string | null,
  spot?: Spot,
  viewer?: WorkViewer,
): Promise<number> {
  const inColumn = and(
    eq(issues.workspaceId, workspaceId),
    eq(issues.columnId, columnId),
    issueId ? ne(issues.id, issueId) : undefined,
  );
  const card = { id: issues.id, position: issues.boardPosition };
  const first = (where: ReturnType<typeof and>) =>
    tx
      .select(card)
      .from(issues)
      .where(where)
      .orderBy(asc(issues.boardPosition), desc(issues.number))
      .limit(1);
  let lo: { id: string; position: number } | undefined;
  let hi: { id: string; position: number } | undefined;
  let asked: number | undefined;
  if (spot && "position" in spot && Number.isFinite(spot.position)) {
    asked = spot.position;
    [hi] = await first(and(inColumn, gte(issues.boardPosition, asked)));
    [lo] = await tx
      .select(card)
      .from(issues)
      .where(and(inColumn, lt(issues.boardPosition, asked)))
      .orderBy(desc(issues.boardPosition), asc(issues.number))
      .limit(1);
  } else if (spot && "after" in spot && spot.after !== null) {
    [lo] = await tx
      .select(card)
      .from(issues)
      .where(and(inColumn, eq(issues.id, spot.after), viewer ? visibleIssuesSql(viewer) : undefined));
    if (!lo) throw notFound("Issue not found");
    [hi] = await first(and(inColumn, sql`${issues.boardPosition} > ${lo.position}`));
  } else {
    [hi] = await first(inColumn);
  }
  const between = (p: number) => (!lo || p > lo.position) && (!hi || p < hi.position);
  const candidate =
    asked !== undefined && between(asked)
      ? asked
      : lo && hi
        ? lo.position + (hi.position - lo.position) / 2
        : lo
          ? lo.position + 1
          : hi
            ? hi.position - 1
            : 0;
  if (between(candidate)) return candidate;
  const others = await tx
    .select(card)
    .from(issues)
    .where(inColumn)
    .orderBy(asc(issues.boardPosition), desc(issues.number));
  const at = hi ? others.findIndex((o) => o.id === hi.id) : others.length;
  const renumbered = others.flatMap((o, i) => {
    const next = i < at ? i : i + 1;
    return o.position === next ? [] : [sql`(${o.id}, ${next}::double precision)`];
  });
  if (renumbered.length > 0)
    await tx.execute(
      sql`update ${issues} set "board_position" = v.p from (values ${sql.join(renumbered, sql`, `)}) as v(id, p) where ${issues.id} = v.id`,
    );
  return at;
}

/**
 * Creates the issue with the workspace's next number, on top of its column. The number and the position are read
 * and written under the board's lock (one transaction), so issues created at the same time get numbers one after
 * another, without a repeat or a hole, and positions that don't repeat; a creation that fails takes no number.
 */
export async function createIssue(deps: AppDeps, input: NewIssue): Promise<IssueRow> {
  let hintProjectIds: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidateIds = [...hintProjectIds];
    if (input.projectId) {
      candidateIds.push(input.projectId);
    } else if (input.projectId === undefined && input.parentId) {
      const [parentRow] = await deps.db
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(and(eq(issues.id, input.parentId), eq(issues.workspaceId, input.workspaceId)));
      if (parentRow?.projectId) candidateIds.push(parentRow.projectId);
    }
    const lockProjectIds = [...new Set(candidateIds)].sort();
    let afterCommit: () => Promise<void> = async () => {};
    try {
      const row = await deps.db.transaction(async (tx) => {
        const created = await createIssueTx(deps, tx, input, { lockProjectIds });
        afterCommit = created.afterCommit;
        return created.row;
      });
      await afterCommit();
      return row;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  throw conflict("version.stale", "This issue's project changed concurrently; try again");
}

/**
 * `createIssue` inside the caller's transaction (a process step's or template's). `afterCommit` notifies,
 * publishes, indexes and tells the routines: run it once the transaction committed, never after a rollback.
 * `processRunId` marks an issue a process wrote: when a routine started that run, its `issue.created` fires no
 * routine, so a routine that starts the process again can't feed itself.
 */
export async function createIssueTx(
  deps: AppDeps,
  tx: Tx,
  input: NewIssue & { processRunId?: string },
  txOpts: {
    lockProjectIds?: readonly string[];
    lockedProjectIds?: ReadonlySet<string>;
    boardLocked?: boolean;
    columnsLocked?: boolean;
    parentsLocked?: boolean;
  } = {},
): Promise<{ row: IssueRow; afterCommit: () => Promise<void> }> {
  // Canonical lock order: projects (asc id FOR SHARE) -> issue-board -> board-columns -> issue-parents -> row locks.
  const lockedProjects =
    txOpts.lockedProjectIds !== undefined
      ? txOpts.lockedProjectIds
      : await lockProjectsShare(
          tx,
          input.workspaceId,
          txOpts.lockProjectIds !== undefined
            ? txOpts.lockProjectIds
            : input.projectId
              ? [input.projectId]
              : [],
        );
  if (!txOpts.boardLocked) await lockBoard(tx, input.workspaceId);
  if (!txOpts.columnsLocked) await lockColumns(tx, input.workspaceId);
  if (input.parentId && !txOpts.parentsLocked) await lockParents(tx, input.workspaceId);

  const txDb = tx as unknown as Db;
  const viewer = input.viewer ?? viewerFromActor(input.workspaceId, input.author);
  let projectId: string | null = input.projectId ?? null;
  let channelId: string | null = input.channelId ?? null;

  if (input.parentId) {
    const [parent] = await tx
      .select({ id: issues.id, projectId: issues.projectId, channelId: issues.channelId })
      .from(issues)
      .where(
        and(
          eq(issues.id, input.parentId),
          eq(issues.workspaceId, input.workspaceId),
          input.viewer ? visibleIssuesSql(input.viewer) : undefined,
        ),
      );
    if (!parent) throw notFound(input.viewer ? "Parent issue not found" : "Issue not found");
    projectId = input.projectId === undefined ? parent.projectId : input.projectId;
    channelId = input.channelId === undefined ? parent.channelId : input.channelId;
    assertParentScope(parent, { projectId, channelId });
  }
  if (projectId !== null && !lockedProjects.has(projectId)) {
    throw new ProjectLockRetryError([...lockedProjects, projectId]);
  }

  assertDateRange(input.startDate ?? null, input.dueDate ?? null);
  if (projectId !== null) {
    const projAccess = await requireProjectAccess(txDb, viewer, projectId, "create_task");
    if (input.delegate) {
      if (!projAccess.canDelegate) {
        throw forbidden("You don't have permission to delegate tasks in this project");
      }
      const allowed = await canDelegateToAgent(
        txDb,
        { workspaceId: input.workspaceId, projectId, channelId },
        input.delegate.id,
        viewer.userId ?? null,
      );
      if (!allowed) throw forbidden("The agent or you aren't in this issue's scope");
    }
  }
  if (input.delegatedSectorId) {
    await checkDelegatedSector(tx, input.workspaceId, input.delegatedSectorId, viewer);
  }

  const cols = input.columnId
    ? await readColumnsForBoard(tx, input.workspaceId, projectId)
    : await columnsForBoardTx(tx, input.workspaceId, projectId);
  const column = input.columnId
    ? cols.find((c) => c.id === input.columnId)
    : (cols.find((c) => c.stage === "todo") ?? cols[0]);
  if (!column) throw notFound("Column not found");

  const at = deps.now();
  const [top] = await tx
    .select({ n: max(issues.number) })
    .from(issues)
    .where(eq(issues.workspaceId, input.workspaceId));
  const fileIds = input.fileIds ? [...new Set(input.fileIds)] : [];
  await checkLinks(
    tx,
    input.workspaceId,
    {
      columnId: column.id,
      columnProjectId: projectId,
      channelId,
      parentId: input.parentId,
      assignee: input.assignee,
      delegate: input.delegate,
      source: input.source,
      fileIds,
      fileScope: { projectId, channelId },
    },
    input.author,
  );
  const position = await placeIn(tx, input.workspaceId, column.id, null);
  const [row] = await tx
    .insert(issues)
    .values({
      id: newId("iss"),
      workspaceId: input.workspaceId,
      number: (top?.n ?? 0) + 1,
      title: input.title,
      description: input.description ?? "",
      criteria: (input.criteria ?? []).map((text) => ({ id: newId("crit"), text, done: false })),
      columnId: column.id,
      boardPosition: position,
      priority: input.priority ?? "none",
      assignee: input.assignee ?? null,
      delegate: input.delegate ?? null,
      delegation: input.delegation ?? null,
      delegatedSectorId: input.delegatedSectorId ?? null,
      sessionCapUsd: input.sessionCapUsd ?? null,
      fields: input.fields ?? {},
      createdBy: input.author,
      projectId,
      startDate: input.startDate ?? null,
      dueDate: input.dueDate ?? null,
      completedAt: column.stage === "done" ? at : null,
      archivedAt: null,
      subtaskPosition: input.subtaskPosition ?? null,
      labels: input.labels ?? [],
      fileIds,
      source: input.source ?? null,
      channelId,
      parentId: input.parentId ?? null,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("issue insert returned nothing");
  await tx.insert(issueTimeline).values(
    eventValues(at, {
      issueId: row.id,
      author: input.author,
      event: "created",
      text: "created the issue",
    }),
  );
  const eventId = await issueEvent(
    tx,
    row,
    input.author,
    "issue.created",
    {
      title: row.title,
      description: row.description,
      labels: row.labels,
      channelId: row.channelId,
      ...(input.processRunId ? { processRunId: input.processRunId } : {}),
    },
    `issue.created:${row.id}`,
  );
  const afterCommit = async () => {
    if (row.assignee) await notifyAssigned(deps, row, input.author);
    await publishIssue(deps, row.id);
    await reindex(deps, { kind: "issue", id: row.id });
    // The routines hear of it now; the event bus delivers it to everyone else, and retries this if it fails.
    // The issue already exists, so a failure here is logged and doesn't fail its creation.
    if (eventId)
      await deliverNow(deps.db, eventId, [issueRoutines(deps)]).catch((err) =>
        log.error("routine.issue_event_failed", { issueId: row.id, err }),
      );
  };
  return { row, afterCommit };
}

const createdPayload = z.object({
  number: z.number(),
  title: z.string(),
  description: z.string(),
  labels: z.array(z.string()),
  channelId: z.string().nullable(),
  processRunId: z.string().optional(),
});

/**
 * Tells the routines subscribed to `issue.created`, from the event the creation committed. Only an issue a
 * person opened fires: one an agent opened doesn't, nor one a process run a routine started (an agent or a process
 * that opens issues from a routine would feed itself forever), as `routineMade` rules for every other event. A
 * process run a person started fires like the person. The issue's id is the routine event's id, so a routine runs once per issue however many times the
 * event is delivered. The issue's channel keeps a private one's text among the people who read it
 * (`fireRoutineEvent`). The facts are what a trigger's filter looks at: who opened it, its labels and its text.
 */
/** Whether a routine started the process run (its issues fire no routine). */
async function routineStarted(db: Db, workspaceId: string, processRunId: string): Promise<boolean> {
  const [run] = await db
    .select({ routineId: processRuns.routineId })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, workspaceId), eq(processRuns.id, processRunId)));
  return !!run?.routineId;
}

export function issueRoutines(deps: AppDeps): Subscriber {
  return {
    name: "routines.issue_created",
    types: ["issue.created"],
    async handle(event: BusEvent) {
      const by = event.actor;
      if (by?.type !== "person" || !event.subjectId) return;
      const issue = createdPayload.parse(event.payload);
      if (issue.processRunId && (await routineStarted(deps.db, event.workspaceId, issue.processRunId)))
        return;
      await fireRoutineEvent(deps, {
        workspaceId: event.workspaceId,
        event: "issue.created",
        eventId: event.subjectId,
        channelId: issue.channelId,
        context: `Issue #${issue.number}: ${issue.title}\n\n${issue.description}`.trim(),
        facts: { author: by, labels: issue.labels, text: `${issue.title}\n${issue.description}` },
        data: domainEventData(event),
      });
    },
  };
}

/**
 * Checks or unchecks one acceptance criterion. The issue is read again under its row lock in the transaction that
 * writes the list and the event, so two criteria changed at once both stay (neither writes the list it read
 * before the other one's change).
 */
export async function setCriterion(
  deps: AppDeps,
  row: IssueRow,
  criterionId: string,
  done: boolean,
  by: ActorRef,
): Promise<IssueRow> {
  const at = deps.now();
  const result = await deps.db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)))
      .for("no key update");
    if (!current) throw notFound("Issue not found");
    const crit = current.criteria.find((x) => x.id === criterionId);
    if (!crit) throw notFound("Criterion not found");
    if (crit.done === done) return current;
    const [updated] = await tx
      .update(issues)
      .set({ criteria: current.criteria.map((x) => (x.id === crit.id ? { ...x, done } : x)), updatedAt: at })
      .where(eq(issues.id, current.id))
      .returning();
    if (!updated) throw notFound("Issue not found");
    await tx.insert(issueTimeline).values(
      eventValues(at, {
        issueId: current.id,
        author: by,
        event: done ? "criterion_done" : "criterion_undone",
        text: `${done ? "checked" : "unchecked"} "${crit.text}"`,
        vars: { text: crit.text },
      }),
    );
    await issueEvent(tx, updated, by, "issue.updated", {
      changes: [done ? "criterion_done" : "criterion_undone"],
    });
    return updated;
  });
  await publishIssue(deps, row.id);
  return result;
}

/**
 * Replaces the whole list of criteria: one with an `id` keeps its check mark (and its evidence, unless its text
 * changed: the check was of the old text); one without is born unchecked. Read again under the row lock, as
 * `setCriterion`, so a check made meanwhile isn't lost.
 */
export async function setCriteria(
  deps: AppDeps,
  row: IssueRow,
  list: { id?: string; text: string }[],
  by: ActorRef,
): Promise<IssueRow> {
  const at = deps.now();
  const result = await deps.db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)))
      .for("no key update");
    if (!current) throw notFound("Issue not found");
    const old = new Map(current.criteria.map((x) => [x.id, x]));
    const taken = new Set<string>();
    const next = list.map((x) => {
      const prev = x.id ? old.get(x.id) : undefined;
      if (x.id && !prev) throw notFound("Criterion not found");
      if (prev && taken.has(prev.id))
        throw new HttpError(400, "issue.criterion_twice", "A criterion appears twice");
      if (!prev) return { id: newId("crit"), text: x.text, done: false };
      taken.add(prev.id);
      if (prev.text === x.text) return prev;
      const { check: _old, ...rest } = prev;
      return { ...rest, text: x.text };
    });
    if (JSON.stringify(next) === JSON.stringify(current.criteria)) return current;
    const [updated] = await tx
      .update(issues)
      .set({ criteria: next, updatedAt: at })
      .where(eq(issues.id, current.id))
      .returning();
    if (!updated) throw notFound("Issue not found");
    await tx.insert(issueTimeline).values(
      eventValues(at, {
        issueId: current.id,
        author: by,
        event: "criteria",
        text: "edited the acceptance criteria",
        vars: { count: next.length },
      }),
    );
    await issueEvent(tx, updated, by, "issue.updated", { changes: ["criteria"] });
    return updated;
  });
  await publishIssue(deps, row.id);
  return result;
}

/**
 * A comment on the timeline (validating attachments and typed `pageRefs` under the canonical lock order
 * `projects FOR SHARE -> issues FOR NO KEY UPDATE`) and notices to mentioned people and followers.
 */
export async function addComment(
  deps: AppDeps,
  row: IssueRow,
  input: { text: string; attachments: string[]; pageRefs?: IssuePageRef[] },
  by: ActorRef,
): Promise<IssueActivity> {
  const at = deps.now();
  const dedupedAttachments = [...new Set(input.attachments)];
  const dedupedPageIds = [...new Set((input.pageRefs ?? []).map((p) => p.pageId))];
  let hintProjectIds: string[] = row.projectId ? [row.projectId] : [];
  let committed: {
    issue: IssueRow;
    act: typeof issueTimeline.$inferSelect;
    pageRefs: IssuePageRef[];
  } | null = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await deps.db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)));
    const lockProjectIds = [
      ...new Set([...hintProjectIds, ...(probe?.projectId ? [probe.projectId] : [])]),
    ].sort();
    try {
      committed = await deps.db.transaction(async (tx) => {
        const lockedProjects = await lockProjectsShare(tx, row.workspaceId, lockProjectIds);
        const [current] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)))
          .for("no key update");
        if (!current) throw notFound("Issue not found");
        if (current.projectId && !lockedProjects.has(current.projectId)) {
          throw new ProjectLockRetryError([...lockedProjects, current.projectId]);
        }
        const txDb = tx as unknown as Db;
        await assertTaskAccess(txDb, viewerFromActor(current.workspaceId, by), current, "comment");
        const taskScope = { projectId: current.projectId, channelId: current.channelId };
        for (const fileId of dedupedAttachments) {
          const fileRow = await fileFor(txDb, current.workspaceId, fileId, by);
          assertFileScopeCompatible(fileRow, taskScope);
        }
        let resolvedPageRefs: IssuePageRef[] = [];
        if (dedupedPageIds.length > 0) {
          const pages = await tx
            .select({
              id: knowledgePages.id,
              slug: knowledgePages.slug,
              title: knowledgePages.title,
            })
            .from(knowledgePages)
            .where(
              and(
                eq(knowledgePages.workspaceId, current.workspaceId),
                isNull(knowledgePages.deletedAt),
                inArray(knowledgePages.id, dedupedPageIds),
                readablePagesSql(viewerOfActor(current.workspaceId, by)),
              ),
            );
          const byId = new Map(pages.map((p) => [p.id, p]));
          if (byId.size !== dedupedPageIds.length) throw notFound("Page not found");
          resolvedPageRefs = dedupedPageIds.flatMap((id) => {
            const page = byId.get(id);
            return page ? [{ pageId: page.id, slug: page.slug, title: page.title }] : [];
          });
        }
        const [inserted] = await tx
          .insert(issueTimeline)
          .values({
            id: newId("iact"),
            issueId: current.id,
            kind: "comment",
            text: input.text,
            author: by,
            attachments: dedupedAttachments,
            pageRefs: resolvedPageRefs,
            createdAt: at,
          })
          .returning();
        if (!inserted) throw new Error("comment insert returned nothing");
        await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, current.id));
        await issueEvent(tx, current, by, "issue.commented", { activityId: inserted.id });
        return { issue: current, act: inserted, pageRefs: resolvedPageRefs };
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
  if (!committed) throw conflict("version.stale", "This issue changed concurrently; try again");

  // The comment is saved: a failed notice is logged, not answered as a failure the client would retry (and
  // post the comment twice).
  await notifyComment(deps, committed.issue, by, input.text).catch((err) =>
    log.error("issue.comment_notify_failed", { issueId: committed.issue.id, err }),
  );
  // The comment is saved: a failed live update doesn't turn it into an error the person would post again.
  await publishIssue(deps, committed.issue.id).catch((err) =>
    log.error("issue.publish_failed", { issueId: committed.issue.id, err }),
  );
  return toActivity(committed.act, { attachments: dedupedAttachments, pageRefs: committed.pageRefs });
}

/**
 * Unlinks one attachment from a comment without deleting the underlying Drive file.
 * Author needs `comment`; non-authors need `edit`. Rejects hidden/inaccessible files with 404 to prevent probing.
 */
export async function removeCommentAttachment(
  deps: AppDeps,
  me: WorkspaceMember,
  issueId: string,
  activityId: string,
  fileId: string,
): Promise<IssueActivity> {
  const at = deps.now();
  const actor: ActorRef = { type: "person", id: me.userId };
  let hintProjectIds: string[] = [];

  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await deps.db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.workspaceId, me.workspaceId)));
    const lockProjectIds = [
      ...new Set([...hintProjectIds, ...(probe?.projectId ? [probe.projectId] : [])]),
    ].sort();
    try {
      const hydrated = await deps.db.transaction(async (tx) => {
        const lockedProjects = await lockProjectsShare(tx, me.workspaceId, lockProjectIds);
        const [current] = await tx
          .select()
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.workspaceId, me.workspaceId)))
          .for("no key update");
        if (!current) throw notFound("Issue not found");
        if (current.projectId && !lockedProjects.has(current.projectId)) {
          throw new ProjectLockRetryError([...lockedProjects, current.projectId]);
        }
        const txDb = tx as unknown as Db;
        await assertTaskAccess(txDb, me, current, "view");
        await assertTaskAccess(txDb, me, current, "comment");

        const [act] = await tx
          .select()
          .from(issueTimeline)
          .where(and(eq(issueTimeline.id, activityId), eq(issueTimeline.issueId, current.id)))
          .for("update");
        if (!act || act.kind !== "comment") throw notFound("Comment not found");

        const isAuthor = act.author.type === "person" && act.author.id === me.userId;
        if (!isAuthor) {
          await assertTaskAccess(txDb, me, current, "edit");
        }
        if (!act.attachments.includes(fileId)) throw notFound("Attachment not found");
        // Verify the caller can see this attachment so hidden files cannot be probed or unlinked.
        await fileFor(txDb, me.workspaceId, fileId, actor);

        const nextAttachments = act.attachments.filter((id) => id !== fileId);
        const [updated] = await tx
          .update(issueTimeline)
          .set({ attachments: nextAttachments })
          .where(eq(issueTimeline.id, act.id))
          .returning();
        if (!updated) throw notFound("Comment not found");
        await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, current.id));
        await issueEvent(tx, current, actor, "issue.updated", {
          changes: ["activity_attachments"],
          activityId: act.id,
        });
        const [activity] = await toActivities(txDb, me, [updated]);
        if (!activity) throw notFound("Comment not found");
        return activity;
      });
      await publishIssue(deps, issueId).catch((err) => log.error("issue.publish_failed", { issueId, err }));
      return hydrated;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  throw conflict("version.stale", "This issue changed concurrently; try again");
}

const noticeSource = (row: IssueRow) => ({ issueId: row.id, issueSeq: row.number, label: `#${row.number}` });

async function notifyAssigned(deps: AppDeps, row: IssueRow, by: ActorRef) {
  const a = row.assignee;
  if (a?.type !== "person" || (by.type === "person" && by.id === a.id)) return;
  // A notice carries the title: never to someone the issue's channel hides it from.
  if (!(await seesIssue(deps.db, row, { workspaceId: row.workspaceId, userId: a.id }))) return;
  await notify(deps, {
    workspaceId: row.workspaceId,
    userId: a.id,
    kind: "issue_ownership",
    groupKey: `issue_ownership:${row.id}`,
    actor: by,
    source: noticeSource(row),
    latest: { title: row.title },
  });
}

/**
 * Who follows the issue: the assignee and whoever opened it (people), minus whoever made the change and anyone
 * the issue's channel hides it from.
 */
async function watchers(db: Db, row: IssueRow, by: ActorRef): Promise<string[]> {
  const out = new Set<string>();
  for (const a of [row.assignee, row.createdBy]) if (a?.type === "person") out.add(a.id);
  if (by.type === "person") out.delete(by.id);
  const seen: string[] = [];
  for (const userId of out)
    if (await seesIssue(db, row, { workspaceId: row.workspaceId, userId })) seen.push(userId);
  return seen;
}

export async function notifyComment(deps: AppDeps, row: IssueRow, by: ActorRef, text: string) {
  const notified = new Set<string>();
  const handles = parseMentions(text);
  if (handles.length > 0) {
    const activeAgents = await deps.db
      .select({ handle: agents.handle })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, row.workspaceId),
          isNull(agents.archivedAt),
          inArray(sql`lower(${agents.handle})`, handles),
        ),
      );
    const agentHandles = new Set(activeAgents.map((a) => a.handle.toLowerCase()));
    const personHandles = handles.filter((h) => !agentHandles.has(h));
    if (personHandles.length > 0) {
      const mentioned = await deps.db
        .select({ userId: members.userId })
        .from(members)
        .where(
          and(
            eq(members.workspaceId, row.workspaceId),
            inArray(sql`lower(${members.handle})`, personHandles),
          ),
        );
      for (const target of mentioned) {
        if (by.type === "person" && target.userId === by.id) continue;
        if (notified.has(target.userId)) continue;
        if (!(await seesIssue(deps.db, row, { workspaceId: row.workspaceId, userId: target.userId }))) {
          continue;
        }
        notified.add(target.userId);
        // Neutral preview (`latest: {}`): omits confidential task title and comment text outside the app;
        // `source.issueId` is revalidated on inbox read and push/email delivery if project access changes later.
        await notify(deps, {
          workspaceId: row.workspaceId,
          userId: target.userId,
          kind: "mention",
          reason: "mentioned",
          groupKey: `issue_mention:${row.id}`,
          actor: by,
          source: noticeSource(row),
          latest: {},
        });
      }
    }
  }
  for (const userId of await watchers(deps.db, row, by)) {
    if (notified.has(userId)) continue;
    await notify(deps, {
      workspaceId: row.workspaceId,
      userId,
      kind: "issue_discussion",
      groupKey: `issue_discussion:${row.id}`,
      actor: by,
      source: noticeSource(row),
      latest: { title: row.title, text: text.length > 160 ? `${text.slice(0, 159)}…` : text },
    });
  }
}

async function notifyProgress(deps: AppDeps, row: IssueRow, by: ActorRef, from: IssueStage, to: IssueStage) {
  for (const userId of await watchers(deps.db, row, by)) {
    await notify(deps, {
      workspaceId: row.workspaceId,
      userId,
      kind: "issue_progress",
      groupKey: `issue_progress:${row.id}`,
      actor: by,
      source: noticeSource(row),
      latest: { title: row.title, previousStatus: from, newStatus: to },
    });
  }
}

export interface IssueChange {
  title?: string;
  description?: string;
  columnId?: string;
  /** A position asked for in the column (ties go before the card already there). */
  boardPosition?: number;
  /** Right under this issue of the column (null: on top); the server works out the position. */
  after?: string | null;
  archived?: boolean;
  assignee?: ActorRef | null;
  delegate?: ActorRef | null;
  delegation?: Record<string, string> | null;
  delegatedSectorId?: string | null;
  sessionCapUsd?: number | null;
  /**
   * Field values to set (`null` clears one), already checked (`checkFieldPatch`), with the fields' names for the
   * timeline. They go over the values as they are under the row's lock, so two edits of different fields both stay.
   */
  fieldPatch?: { values: Record<string, string | number | boolean | null>; names: Record<string, string> };
  parentId?: string | null;
  priority?: IssueRow["priority"];
  projectId?: string | null;
  startDate?: string | null;
  dueDate?: string | null;
  subtaskPosition?: number | null;
  labels?: string[];
  pullRequests?: string[];
  fileIds?: string[];
  addFileIds?: string[];
  removeFileIds?: string[];
  triage?: IssueRow["triage"];
}

export interface UpdateIssueOptions {
  /** Revalidated against the locked row and destination project inside the transaction. */
  viewer?: WorkViewer;
  /** Caller already holds `lockBoard(tx, workspaceId)`. */
  boardLocked?: boolean;
  /** Caller already holds `lockColumns(tx, workspaceId)`. */
  columnsLocked?: boolean;
  /** Caller already holds `lockParents(tx, workspaceId)`. */
  parentsLocked?: boolean;
  /** Pre-collected project IDs to lock `FOR SHARE` first before board/column/issue locks (S18). */
  lockProjectIds?: readonly string[];
  /** Caller already holds `FOR SHARE` on these project IDs in canonical order (bulk updates). */
  lockedProjectIds?: ReadonlySet<string>;
  /**
   * When defined, revalidated against the resolved destination column's `agentId` under `lockColumns` before
   * writing; throws `ColumnAgentChangedError` on mismatch so `PATCH /issues/:issueId` re-plans cleanly (S19).
   */
  expectedColumnAgentId?: string | null;
  /** Resolves `status` to a column of the destination board inside the transaction, after the task access check. */
  status?: IssueStage;
  /** The process run that wrote: its `issue.updated` event names the run, so routines don't fire on it. */
  processRunId?: string;
  /** Runs in the edit's transaction, on the row as written and as it was: what it throws rolls the edit back. */
  within?: (tx: Tx, next: IssueRow, current: IssueRow) => Promise<void>;
}

const sameActor = (a: ActorRef | null | undefined, b: ActorRef | null | undefined) =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.type === b.type && a.id === b.id);

/**
 * Applies `change` inside the caller's transaction (`PATCH /issues/:issueId`, `POST /issues/bulk`, etc.) and
 * returns `{ row, before, afterCommit }`. Run `afterCommit` only after the transaction commits so notifications,
 * realtime events and search reindexing never leak rolled-back writes.
 *
 * Canonical lock order: `projects (asc id FOR SHARE)` -> `issue-board` -> `board-columns` -> `issue-parents`
 * -> row lock (`FOR NO KEY UPDATE` on `issues`) -> `issue_sessions`.
 */
export async function updateIssueTx(
  deps: AppDeps,
  tx: Tx,
  row: Pick<IssueRow, "id" | "workspaceId"> & { projectId?: string | null },
  change: IssueChange,
  by: ActorRef,
  opts: UpdateIssueOptions = {},
): Promise<{ row: IssueRow; before: IssueRow; afterCommit: () => Promise<void> }> {
  const at = deps.now();
  const { after, fieldPatch, archived, addFileIds, removeFileIds, ...fields } = change;
  if (change.fileIds !== undefined && (addFileIds !== undefined || removeFileIds !== undefined)) {
    throw new HttpError(400, "invalid_request", "Cannot combine fileIds with addFileIds or removeFileIds");
  }
  const places =
    change.columnId !== undefined ||
    opts.status !== undefined ||
    change.boardPosition !== undefined ||
    after !== undefined ||
    change.projectId !== undefined;
  const touchesColumns =
    change.columnId !== undefined || opts.status !== undefined || change.projectId !== undefined;
  const touchesParents = change.parentId !== undefined || change.projectId !== undefined;

  const lockedProjects =
    opts.lockedProjectIds !== undefined
      ? opts.lockedProjectIds
      : await lockProjectsShare(
          tx,
          row.workspaceId,
          opts.lockProjectIds !== undefined
            ? opts.lockProjectIds
            : [...(row.projectId ? [row.projectId] : []), ...(change.projectId ? [change.projectId] : [])],
        );

  if (places && !opts.boardLocked) await lockBoard(tx, row.workspaceId);
  if (touchesColumns && !opts.columnsLocked) await lockColumns(tx, row.workspaceId);
  if (touchesParents && !opts.parentsLocked) await lockParents(tx, row.workspaceId);

  const [current] = await tx
    .select()
    .from(issues)
    .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)))
    .for("no key update");
  if (!current) throw notFound("Issue not found");

  const nextProjectId = change.projectId !== undefined ? change.projectId : current.projectId;
  const neededProjects = [current.projectId, nextProjectId].filter((id): id is string => id !== null);
  if (neededProjects.some((id) => !lockedProjects.has(id))) {
    throw new ProjectLockRetryError([...lockedProjects, ...neededProjects]);
  }

  const txDb = tx as unknown as Db;
  const viewer = opts.viewer ?? viewerFromActor(current.workspaceId, by);
  const currentProjectAccess = await assertTaskAccess(txDb, viewer, current, "edit");

  const projectChanged = nextProjectId !== current.projectId;
  let targetProjectAccess: ProjectAccess | null = currentProjectAccess;
  if (projectChanged) {
    targetProjectAccess =
      nextProjectId !== null ? await requireProjectAccess(txDb, viewer, nextProjectId, "edit_task") : null;
  }

  let requestedColumnId = change.columnId;
  if (opts.status !== undefined) {
    if (change.columnId !== undefined)
      throw new HttpError(400, "invalid_request", "Name either columnId or status");
    const columns = await columnsForBoardTx(tx, current.workspaceId, nextProjectId);
    const column = columns.find((c) => c.stage === opts.status);
    if (!column) throw new HttpError(400, "issue.column_missing", `The board has no "${opts.status}" column`);
    requestedColumnId = column.id;
  }

  const nextParentId = change.parentId !== undefined ? change.parentId : current.parentId;
  if (change.parentId) {
    const [parent] = await tx
      .select({ id: issues.id, projectId: issues.projectId, channelId: issues.channelId })
      .from(issues)
      .where(
        and(
          eq(issues.id, change.parentId),
          eq(issues.workspaceId, current.workspaceId),
          visibleIssuesSql(viewer),
        ),
      );
    if (!parent) throw notFound("Parent issue not found");
    await refuseParentCycle(tx, current.workspaceId, current.id, change.parentId, true);
    assertParentScope(parent, { projectId: nextProjectId, channelId: current.channelId });
  } else if (projectChanged && nextParentId !== null) {
    const [parent] = await tx
      .select({ id: issues.id, projectId: issues.projectId, channelId: issues.channelId })
      .from(issues)
      .where(and(eq(issues.id, nextParentId), eq(issues.workspaceId, current.workspaceId)));
    if (parent) assertParentScope(parent, { projectId: nextProjectId, channelId: current.channelId });
  }

  if (projectChanged) {
    const [child] = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.workspaceId, current.workspaceId), eq(issues.parentId, current.id)))
      .limit(1);
    if (child) {
      throw conflict("issue.has_subtasks", "Detach or move sub-issues before changing this issue's project");
    }
  }

  const finalStartDate = change.startDate !== undefined ? change.startDate : current.startDate;
  const finalDueDate = change.dueDate !== undefined ? change.dueDate : current.dueDate;
  assertDateRange(finalStartDate, finalDueDate);

  if (change.delegatedSectorId !== undefined && change.delegatedSectorId !== null) {
    await checkDelegatedSector(tx, current.workspaceId, change.delegatedSectorId, viewer);
  }

  const [fromCol] = await tx
    .select()
    .from(boardColumns)
    .where(and(eq(boardColumns.workspaceId, current.workspaceId), eq(boardColumns.id, current.columnId)));

  let toCol: ColumnRow | undefined = fromCol;
  if (requestedColumnId !== undefined) {
    const [found] = await tx
      .select()
      .from(boardColumns)
      .where(
        and(
          eq(boardColumns.workspaceId, current.workspaceId),
          eq(boardColumns.id, requestedColumnId),
          nextProjectId === null ? isNull(boardColumns.projectId) : eq(boardColumns.projectId, nextProjectId),
        ),
      );
    if (!found) throw notFound("Column not found");
    toCol = found;
  } else if (projectChanged) {
    const targetCols = await columnsForBoardTx(tx, current.workspaceId, nextProjectId);
    toCol =
      targetCols.find((c) => c.stage === (fromCol?.stage ?? "todo")) ??
      targetCols.find((c) => c.stage === "todo") ??
      targetCols[0];
    if (!toCol) throw notFound("Column not found");
  }
  const columnId = toCol?.id ?? current.columnId;

  const archivedAt =
    archived === undefined ? current.archivedAt : archived ? (current.archivedAt ?? at) : null;
  const targetProject = targetProjectAccess?.project ?? null;
  const targetForbidsAllAgents = targetProject !== null && !projectAllowsAgentDelegation(targetProject);
  // S19: under `projects FOR SHARE -> lockColumns -> issues FOR NO KEY UPDATE`, verify the resolved column's
  // auto-delegation agent still matches what the route planned before checking delegate or writing anything.
  if (opts.expectedColumnAgentId !== undefined) {
    const liveColumnAgentId =
      archivedAt === null &&
      toCol &&
      toCol.id !== current.columnId &&
      toCol.agentId &&
      toCol.stage !== "done" &&
      toCol.stage !== "canceled" &&
      !targetForbidsAllAgents &&
      (!targetProjectAccess || targetProjectAccess.canDelegate)
        ? toCol.agentId
        : null;
    if (liveColumnAgentId !== opts.expectedColumnAgentId) {
      throw new ColumnAgentChangedError(liveColumnAgentId);
    }
  }

  const taskScope = { projectId: nextProjectId, channelId: current.channelId };
  let nextFileIds: string[] | undefined;
  if (addFileIds !== undefined || removeFileIds !== undefined) {
    const toAdd = [...new Set(addFileIds ?? [])];
    const toRemove = [...new Set(removeFileIds ?? [])];
    for (const fileId of toAdd) {
      const fileRow = await fileFor(txDb, current.workspaceId, fileId, by);
      assertFileScopeCompatible(fileRow, taskScope);
    }
    const currentSet = new Set(current.fileIds);
    for (const fileId of toRemove) {
      if (currentSet.has(fileId)) {
        // Verify caller can see the attachment before unlinking so invisible files cannot be probed or removed.
        await fileFor(txDb, current.workspaceId, fileId, by);
      }
    }
    const removeSet = new Set(toRemove);
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const id of current.fileIds) {
      if (removeSet.has(id) || seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    for (const id of toAdd) {
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    if (merged.length > ISSUE_FILES_MAX) {
      throw new HttpError(400, "invalid_request", `At most ${ISSUE_FILES_MAX} files per issue`);
    }
    nextFileIds = merged;
  } else if (change.fileIds !== undefined) {
    nextFileIds = [...new Set(change.fileIds)];
    if (nextFileIds.length > ISSUE_FILES_MAX) {
      throw new HttpError(400, "invalid_request", `At most ${ISSUE_FILES_MAX} files per issue`);
    }
  }
  await checkLinks(
    tx,
    current.workspaceId,
    {
      assignee: change.assignee,
      delegate: change.delegate,
      fileIds: change.fileIds !== undefined ? nextFileIds : undefined,
      fileScope: taskScope,
      existingFileIds: new Set(current.fileIds),
    },
    by,
  );

  if (change.delegate) {
    if (targetProjectAccess && !targetProjectAccess.canDelegate) {
      throw forbidden("You don't have permission to delegate tasks in this project");
    }
    const allowed = await canDelegateToAgent(
      txDb,
      { workspaceId: current.workspaceId, projectId: nextProjectId, channelId: current.channelId },
      change.delegate.id,
      viewer.userId ?? null,
    );
    if (!allowed) throw forbidden("The agent or you aren't in this issue's scope");
  }

  // Enforce D4 on delegate & open sessions (including @mention sessions) when moving to a restricted project.
  // S16: D4 in work-access.ts grants sector read access strictly via persisted `delegate`, never via legacy
  // `assignee.type === "agent"`. Only preserve sessions for an authorized persisted `delegate`.
  const targetIsSector =
    targetProject !== null && targetProject.visibility === "sector" && !targetForbidsAllAgents;
  const storedDelegate = current.delegate?.type === "agent" ? current.delegate : null;
  let clearedDelegateForScope = false;
  let clearedLegacyAgentAssignee = false;
  let allowedSessionAgentId: string | null | undefined;
  if (projectChanged && targetForbidsAllAgents) {
    clearedDelegateForScope = change.delegate === undefined && storedDelegate !== null;
    clearedLegacyAgentAssignee = change.assignee === undefined && current.assignee?.type === "agent";
    allowedSessionAgentId = null;
  } else if (projectChanged && targetIsSector) {
    if (change.delegate !== undefined) {
      allowedSessionAgentId = change.delegate?.type === "agent" ? change.delegate.id : null;
    } else if (storedDelegate !== null) {
      const ok = await canDelegateToAgent(
        txDb,
        { workspaceId: current.workspaceId, projectId: nextProjectId, channelId: current.channelId },
        storedDelegate.id,
      );
      if (ok) {
        allowedSessionAgentId = storedDelegate.id;
      } else {
        clearedDelegateForScope = true;
        allowedSessionAgentId = null;
      }
    } else {
      allowedSessionAgentId = null;
    }
    if (
      change.assignee === undefined &&
      current.assignee?.type === "agent" &&
      current.assignee.id !== allowedSessionAgentId
    ) {
      clearedLegacyAgentAssignee = true;
    }
  }

  const spot: Spot | undefined =
    after !== undefined
      ? { after }
      : change.boardPosition !== undefined
        ? { position: change.boardPosition }
        : undefined;
  const staysPut = columnId === current.columnId && spot === undefined;
  const boardPosition =
    places && !staysPut
      ? await placeIn(tx, current.workspaceId, columnId, current.id, spot, viewer)
      : current.boardPosition;

  // An issue from before the delegate kept its agent in the assignee's place: a new assignee moves that
  // agent to the delegate instead of dropping it, except in a restricted project where D4 forbids implicit
  // legacy promotion regardless of whether the project changed (S16).
  const targetIsRestricted = targetProject !== null && targetProject.visibility !== "workspace";
  const keeps =
    change.assignee !== undefined &&
    change.delegate === undefined &&
    !clearedDelegateForScope &&
    !targetIsRestricted &&
    current.delegate === null &&
    current.assignee?.type === "agent"
      ? { delegate: current.assignee }
      : {};
  const clearScopeDelegate =
    clearedDelegateForScope || clearedLegacyAgentAssignee
      ? {
          ...(clearedDelegateForScope ? { delegate: null } : {}),
          ...(clearedLegacyAgentAssignee ? { assignee: null } : {}),
          delegationRev: current.delegationRev + 1,
        }
      : {};

  const values = fieldPatch && patchFields(current.fields, fieldPatch.values);
  const fieldNames = fieldPatch
    ? Object.keys(fieldPatch.values)
        .filter((id) => current.fields[id] !== values?.[id])
        .map((id) => fieldPatch.names[id] ?? id)
    : [];
  const completedAt = nextCompletedAt(current.completedAt, fromCol?.stage, toCol?.stage, at);
  const beforeAudience = projectChanged ? await issueAudience(txDb, current) : null;

  const [next] = await tx
    .update(issues)
    .set({
      ...fields,
      ...(nextFileIds !== undefined ? { fileIds: nextFileIds } : {}),
      ...(values ? { fields: values } : {}),
      ...keeps,
      // Every write of the delegate (the same agent again too) is a new delegation: the session goes with it.
      ...(change.delegate !== undefined ? { delegationRev: current.delegationRev + 1 } : {}),
      ...clearScopeDelegate,
      projectId: nextProjectId,
      columnId,
      boardPosition,
      completedAt,
      archivedAt,
      updatedAt: at,
    })
    .where(eq(issues.id, current.id))
    .returning();
  if (!next) throw notFound("Issue not found");

  if (allowedSessionAgentId !== undefined) {
    await tx
      .update(issueSessions)
      .set({ state: "canceled", reason: "undelegated", updatedAt: at, endedAt: at })
      .where(
        and(
          eq(issueSessions.issueId, current.id),
          inArray(issueSessions.state, ["pending", "active", "awaiting_input"]),
          allowedSessionAgentId === null ? undefined : ne(issueSessions.agentId, allowedSessionAgentId),
        ),
      );
  }

  // Immediately purge workspace search chunks inside the transaction when moving into a restricted project.
  if (projectChanged && targetProjectAccess && targetProjectAccess.project.visibility !== "workspace") {
    await unindexMany(tx, "issue", [current.id]);
  }

  const events: TimelineValues[] = [];
  const record = (event: string, text: string, vars?: Record<string, string | number>) =>
    events.push(eventValues(at, { issueId: current.id, author: by, event, text, vars }));
  if (change.title !== undefined && change.title !== current.title)
    record("title", `renamed the issue to "${change.title}"`, { from: current.title, to: change.title });
  if (change.description !== undefined && change.description !== current.description)
    record("description", "edited the description");
  if (projectChanged) record("project", nextProjectId ? "moved to another project" : "removed from project");
  let moved: { from: IssueStage; to: IssueStage } | null = null;
  if (fromCol && toCol && toCol.id !== fromCol.id) {
    if (toCol.stage !== fromCol.stage) {
      record("status", `moved from ${fromCol.stage} to ${toCol.stage}`, {
        from: fromCol.stage,
        to: toCol.stage,
      });
      moved = { from: fromCol.stage, to: toCol.stage };
    } else {
      record("column", `moved to ${toCol.name || toCol.stage}`, { column: toCol.name || toCol.stage });
    }
  }
  if (change.assignee !== undefined && !sameActor(change.assignee, current.assignee)) {
    if (change.assignee)
      record("assigned", "changed the assignee", { type: change.assignee.type, id: change.assignee.id });
    else record("unassigned", "removed the assignee");
  }
  const prevDelegate = peopleOf(current).delegate;
  const nextDelegate = peopleOf(next).delegate;
  if (
    (change.delegate !== undefined || clearedDelegateForScope || clearedLegacyAgentAssignee) &&
    !sameActor(nextDelegate, prevDelegate)
  ) {
    if (nextDelegate)
      record("delegated", "delegated the issue to an agent", {
        type: nextDelegate.type,
        id: nextDelegate.id,
      });
    else record("undelegated", "took the issue back from the agent");
  }
  if (
    change.delegation !== undefined &&
    JSON.stringify(change.delegation) !== JSON.stringify(current.delegation ?? null)
  )
    record("delegation", "changed the delegation limit");
  if (change.delegatedSectorId !== undefined && change.delegatedSectorId !== current.delegatedSectorId) {
    if (change.delegatedSectorId)
      record("delegated_sector", "delegated the issue to a sector", { sectorId: change.delegatedSectorId });
    else record("undelegated_sector", "removed sector delegation");
  }
  for (const name of fieldNames) record("field", `changed ${name}`, { name });
  if (change.sessionCapUsd !== undefined && change.sessionCapUsd !== current.sessionCapUsd) {
    record(
      "session_cap",
      change.sessionCapUsd === null
        ? "removed the spending cap per session"
        : `set the spending cap per session to US$ ${change.sessionCapUsd}`,
      { value: change.sessionCapUsd ?? "" },
    );
    // The open session takes the new cap from its next model call on.
    await tx
      .update(issueSessions)
      .set({ capUsd: change.sessionCapUsd })
      .where(and(eq(issueSessions.issueId, current.id), isNull(issueSessions.endedAt)));
  }
  if (change.parentId !== undefined && change.parentId !== current.parentId)
    record(
      change.parentId ? "parent" : "unparent",
      change.parentId ? "moved under another issue" : "made it a top issue",
    );
  if (change.priority !== undefined && change.priority !== current.priority)
    record("priority", `set priority to ${change.priority}`, { from: current.priority, to: change.priority });
  if (change.startDate !== undefined && change.startDate !== current.startDate)
    record(
      "start_date",
      change.startDate ? `set the start date to ${change.startDate}` : "removed the start date",
      { date: change.startDate ?? "" },
    );
  if (change.dueDate !== undefined && change.dueDate !== current.dueDate)
    record("due", change.dueDate ? `set the due date to ${change.dueDate}` : "removed the due date", {
      date: change.dueDate ?? "",
    });
  if (archived !== undefined && (archivedAt !== null) !== (current.archivedAt !== null))
    record(archivedAt ? "archived" : "restored", archivedAt ? "archived the issue" : "restored the issue");
  if (change.labels !== undefined && change.labels.join("\u0000") !== current.labels.join("\u0000"))
    record("labels", "changed the labels", { labels: change.labels.join(", ") });
  if (change.triage && change.triage.state !== current.triage?.state)
    record(
      change.triage.state === "accepted" ? "triage_accepted" : "triage_dismissed",
      change.triage.state === "accepted"
        ? "accepted the triage suggestion"
        : "dismissed the triage suggestion",
    );
  if (events.length > 0) await tx.insert(issueTimeline).values(events);
  // What the edit changed on the saved row, whether or not it went into the timeline (a reorder in the
  // column, a pull request linked by an agent).
  const changes = changedFields(current, next);
  if (changes.length > 0)
    await issueEvent(tx, next, by, "issue.updated", {
      changes,
      ...(moved ? { stage: moved } : {}),
      ...(opts.processRunId ? { processRunId: opts.processRunId } : {}),
    });
  if (opts.within) await opts.within(tx, next, current);

  const afterAudience = projectChanged ? await issueAudience(txDb, next) : null;
  const afterCommit = async () => {
    if (moved) await notifyProgress(deps, next, by, moved.from, moved.to);
    if (change.assignee !== undefined && !sameActor(change.assignee, current.assignee))
      await notifyAssigned(deps, next, by);
    if (beforeAudience !== null && afterAudience !== null) {
      emitIssueTransition(deps, next.workspaceId, next.id, beforeAudience, afterAudience);
    } else {
      await publishIssue(deps, next.id);
    }
    await reindex(deps, { kind: "issue", id: next.id });
  };
  return { row: next, before: current, afterCommit };
}

/**
 * Applies the change, records one event per field that changed and tells whoever follows the issue. Runs
 * `updateIssueTx` in a transaction and executes its post-commit effects only after the commit succeeds.
 */
export async function updateIssue(
  deps: AppDeps,
  row: IssueRow,
  change: IssueChange,
  by: ActorRef,
  /** Runs in the edit's transaction, on the row as written and as it was: what it throws rolls the edit back. */
  within?: (tx: Tx, next: IssueRow, current: IssueRow) => Promise<void>,
  opts?: Omit<UpdateIssueOptions, "within">,
): Promise<IssueRow> {
  let hintProjectIds: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const [probe] = await deps.db
      .select({ projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)));
    const lockProjectIds = [
      ...new Set([
        ...hintProjectIds,
        ...(probe?.projectId ? [probe.projectId] : []),
        ...(change.projectId ? [change.projectId] : []),
      ]),
    ].sort();
    try {
      const { updated, afterCommit } = await deps.db.transaction(async (tx) => {
        const res = await updateIssueTx(deps, tx, row, change, by, {
          ...opts,
          lockProjectIds,
          within,
        });
        return { updated: res.row, afterCommit: res.afterCommit };
      });
      await afterCommit();
      return updated;
    } catch (err) {
      if (err instanceof ProjectLockRetryError) {
        hintProjectIds = [...new Set([...hintProjectIds, ...err.projectIds])];
        continue;
      }
      throw err;
    }
  }
  throw conflict("version.stale", "This issue changed concurrently; try again");
}
