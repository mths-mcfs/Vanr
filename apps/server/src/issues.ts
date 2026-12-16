// The workspace's issues: a short number per workspace, a board with columns by stage, acceptance criteria,
// a timeline (comments and events) and notices for whoever is assigned or opened the issue.
import type { ActorRef, Issue, IssueActivity, IssueColumn, IssueRef, IssueStage, Role } from "@vanr/contract";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, gte, inArray, isNull, lt, max, ne, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "./context";
import { type BusEvent, deliverNow, type Subscriber } from "./events/bus";
import { HttpError, notFound } from "./http";
import { patchFields } from "./issue-fields";
import { latestSessions, seesSessionSpend } from "./issue-sessions";
import { log } from "./logger";
import { notify } from "./notifications";
import { domainEventData, fireRoutineEvent } from "./routines";
import { reindex } from "./search-index";
import {
  issueAudience,
  seesIssue,
  visibleIssuesSql,
  visibleProjectsSql,
  type WorkViewer,
} from "./work-access";

const {
  issues,
  projects,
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
  processRuns,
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

/** Columns belonging to one board: workspace default columns when `projectId` is null, else that project's. */
export async function columnsForBoard(
  db: Db | Tx,
  workspaceId: string,
  projectId: string | null,
): Promise<ColumnRow[]> {
  if (!projectId) return columnsOf(db, workspaceId);
  return db
    .select()
    .from(boardColumns)
    .where(and(eq(boardColumns.workspaceId, workspaceId), eq(boardColumns.projectId, projectId)))
    .orderBy(asc(boardColumns.position));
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
const lockColumns = (tx: Tx, workspaceId: string) =>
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
      await tx.execute(sql`
        update ${issues} set "column_id" = ${target.id}, "board_position" = m.top + v.rn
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
  const cols = new Map((await columnsOf(db, workspaceId)).map((c) => [c.id, c]));
  const ids = rows.map((r) => r.id);
  const seen = and(eq(issues.workspaceId, workspaceId), visibleIssuesSql(viewer));
  const brief = { id: issues.id, number: issues.number, title: issues.title, columnId: issues.columnId };
  const children = await db
    .select({ ...brief, parentId: issues.parentId })
    .from(issues)
    .where(and(seen, inArray(issues.parentId, ids)));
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
      .where(
        and(
          eq(boardColumns.workspaceId, workspaceId),
          inArray(boardColumns.id, missingColIds),
          sql`(${boardColumns.projectId} is null or ${boardColumns.projectId} in (
            select ${projects.id} from ${projects} where ${visibleProjectsSql(viewer)}
          ))`,
        ),
      );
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
      dueDate: r.dueDate,
      labels: r.labels,
      source: source.success ? source.data : null,
      channelId: r.channelId,
      pullRequests: r.pullRequests,
      files: r.fileIds,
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
  const event = { type: "issue.updated", issueId };
  const audience = await issueAudience(deps.db, row);
  if (audience === "workspace") {
    deps.hub.toWorkspace(row.workspaceId, event);
    return;
  }
  for (const userId of audience) deps.hub.toUser(row.workspaceId, userId, event);
}

/**
 * The issue's parent: of the same workspace, seen by the person, not the issue itself and with no cycle (the
 * parent can't descend from it).
 */
export async function checkParent(db: Db, viewer: IssueReader, parentId: string): Promise<void> {
  await issueSeenBy(db, viewer, parentId).catch((err: unknown) => {
    throw err instanceof HttpError && err.status === 404 ? notFound("Parent issue not found") : err;
  });
}

/**
 * Putting `issueId` under `parentId` mustn't close a loop. Under the workspace's lock on parents, two moves at the
 * same time (A under B, B under A) run one after the other, and the second one sees the first.
 */
async function refuseParentCycle(tx: Tx, workspaceId: string, issueId: string, parentId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-parents:${workspaceId}`}))`);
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

export function toActivity(r: typeof issueTimeline.$inferSelect): IssueActivity {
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
    attachments: r.attachments,
  };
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
export async function logEvent(deps: AppDeps, input: TimelineEvent) {
  await deps.db.insert(issueTimeline).values(eventValues(deps.now(), input));
}

interface NewIssue {
  workspaceId: string;
  title: string;
  description?: string;
  criteria?: string[];
  assignee?: ActorRef | null;
  delegate?: ActorRef | null;
  delegation?: Record<string, string> | null;
  sessionCapUsd?: number | null;
  fields?: Record<string, string | number | boolean>;
  priority?: IssueRow["priority"];
  dueDate?: string | null;
  labels?: string[];
  columnId?: string;
  channelId?: string | null;
  parentId?: string | null;
  source?: Issue["source"];
  author: ActorRef;
}

/**
 * The board's lock of a workspace: every creation (the number and the position) and every change of where an issue
 * sits (its column or its position) takes it first, before any row lock, so they happen one after another and the
 * lock order is always the same.
 */
const lockBoard = (tx: Tx, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`issue-board:${workspaceId}`}))`);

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
}

/**
 * Checks, in the transaction that writes, that every id the issue points to is of its workspace: the column, the
 * channel, the parent issue, the assignee (a member, or an agent that isn't archived), what it came from and its
 * files. One that isn't answers "not found" for its kind, the same as an id that doesn't exist anywhere.
 */
async function checkLinks(tx: Tx, workspaceId: string, links: Links): Promise<void> {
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
  if (wanted.length > 0) {
    const found = await tx
      .select({ id: files.id })
      .from(files)
      .where(and(inArray(files.id, wanted), eq(files.workspaceId, workspaceId), isNull(files.deletedAt)));
    if (found.length !== wanted.length) throw notFound("File not found");
  }
}

/** Where in a column: right under another issue of it (`after`, null = on top) or at a position asked for. */
type Spot = { after: string | null } | { position: number };

/**
 * Where an issue lands in a column, under the board's lock. Without a spot it goes on top. With `after` it goes
 * right under that issue; with a position, right before the first other card at or past it. Only the two cards
 * around the spot are read. When the gap between them is used up (the position would equal a neighbor's: the
 * halves ran out of precision), the column is renumbered 0, 1, 2... in its order with the issue in its slot, in one
 * statement. Every creation and move goes through here under the same lock, so positions in a column stay unique.
 */
async function placeIn(tx: Tx, columnId: string, issueId: string | null, spot?: Spot): Promise<number> {
  const inColumn = and(eq(issues.columnId, columnId), issueId ? ne(issues.id, issueId) : undefined);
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
      .where(and(inColumn, eq(issues.id, spot.after)));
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
  let afterCommit: () => Promise<void> = async () => {};
  const row = await deps.db.transaction(async (tx) => {
    const created = await createIssueTx(deps, tx, input);
    afterCommit = created.afterCommit;
    return created.row;
  });
  await afterCommit();
  return row;
}

/**
 * `createIssue` inside the caller's transaction (a process step's, which commits with its effect key). `afterCommit`
 * notifies, publishes, indexes and tells the routines: run it once the transaction committed, never after a rollback.
 * `processRunId` marks an issue a process wrote: when a routine started that run, its `issue.created` fires no
 * routine, so a routine that starts the process again can't feed itself.
 */
export async function createIssueTx(
  deps: AppDeps,
  tx: Tx,
  input: NewIssue & { processRunId?: string },
): Promise<{ row: IssueRow; afterCommit: () => Promise<void> }> {
  // The board's lock before the columns' (the order `changeColumns` takes them in).
  await lockBoard(tx, input.workspaceId);
  const cols = await columnsOf(tx, input.workspaceId);
  const column = input.columnId
    ? cols.find((c) => c.id === input.columnId)
    : cols.find((c) => c.stage === "todo");
  if (!column) throw notFound("Column not found");
  const at = deps.now();
  const [top] = await tx
    .select({ n: max(issues.number) })
    .from(issues)
    .where(eq(issues.workspaceId, input.workspaceId));
  await checkLinks(tx, input.workspaceId, {
    columnId: column.id,
    columnProjectId: null,
    channelId: input.channelId,
    parentId: input.parentId,
    assignee: input.assignee,
    delegate: input.delegate,
    source: input.source,
  });
  const position = await placeIn(tx, column.id, null);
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
      sessionCapUsd: input.sessionCapUsd ?? null,
      fields: input.fields ?? {},
      createdBy: input.author,
      dueDate: input.dueDate ?? null,
      labels: input.labels ?? [],
      source: input.source ?? null,
      channelId: input.channelId ?? null,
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

/** A comment on the timeline (with the files it attaches, already checked) and a notice to whoever follows the issue. */
export async function addComment(
  deps: AppDeps,
  row: IssueRow,
  input: { text: string; attachments: string[] },
  by: ActorRef,
): Promise<IssueActivity> {
  const at = deps.now();
  const act = await deps.db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(issueTimeline)
      .values({
        id: newId("iact"),
        issueId: row.id,
        kind: "comment",
        text: input.text,
        author: by,
        attachments: input.attachments,
        createdAt: at,
      })
      .returning();
    if (!inserted) throw new Error("comment insert returned nothing");
    await tx.update(issues).set({ updatedAt: at }).where(eq(issues.id, row.id));
    await issueEvent(tx, row, by, "issue.commented", { activityId: inserted.id });
    return inserted;
  });
  // The comment is saved: a failed notice is logged, not answered as a failure the client would retry (and
  // post the comment twice).
  await notifyComment(deps, row, by, input.text).catch((err) =>
    log.error("issue.comment_notify_failed", { issueId: row.id, err }),
  );
  // The comment is saved: a failed live update doesn't turn it into an error the person would post again.
  await publishIssue(deps, row.id).catch((err) =>
    log.error("issue.publish_failed", { issueId: row.id, err }),
  );
  return toActivity(act);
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
  for (const userId of await watchers(deps.db, row, by)) {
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
  assignee?: ActorRef | null;
  delegate?: ActorRef | null;
  delegation?: Record<string, string> | null;
  sessionCapUsd?: number | null;
  /**
   * Field values to set (`null` clears one), already checked (`checkFieldPatch`), with the fields' names for the
   * timeline. They go over the values as they are under the row's lock, so two edits of different fields both stay.
   */
  fieldPatch?: { values: Record<string, string | number | boolean | null>; names: Record<string, string> };
  parentId?: string | null;
  priority?: IssueRow["priority"];
  dueDate?: string | null;
  labels?: string[];
  pullRequests?: string[];
  fileIds?: string[];
  triage?: IssueRow["triage"];
}

const sameActor = (a: ActorRef | null | undefined, b: ActorRef | null | undefined) =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.type === b.type && a.id === b.id);

/**
 * Applies the change, records one event per field that changed and tells whoever follows the issue. The row is
 * read again under its lock in the same transaction as the write and the events, so two changes at the same
 * time are compared each with the issue as the other one left it (a move from "todo" then from "in progress",
 * never two moves from "todo"). `row` only names the issue. The lock is FOR NO KEY UPDATE: a comment going into
 * the timeline at the same time (a foreign key to the issue) doesn't wait for it. A change of column or position
 * takes the board's lock before it and places the issue in its column there (`placeIn`); every id the change
 * points to is checked against the workspace in the same transaction.
 */
export async function updateIssue(
  deps: AppDeps,
  row: IssueRow,
  change: IssueChange,
  by: ActorRef,
  /** Runs in the edit's transaction, on the row as written and as it was: what it throws rolls the edit back. */
  within?: (tx: Tx, next: IssueRow, current: IssueRow) => Promise<void>,
): Promise<IssueRow> {
  const { db } = deps;
  const at = deps.now();
  const { after, fieldPatch, ...fields } = change;
  const places = change.columnId !== undefined || change.boardPosition !== undefined || after !== undefined;
  const { before, updated, progress } = await db.transaction(async (tx) => {
    if (places) await lockBoard(tx, row.workspaceId);
    const [current] = await tx
      .select()
      .from(issues)
      .where(and(eq(issues.id, row.id), eq(issues.workspaceId, row.workspaceId)))
      .for("no key update");
    if (!current) throw notFound("Issue not found");
    if (change.parentId) await refuseParentCycle(tx, current.workspaceId, current.id, change.parentId);
    await checkLinks(tx, current.workspaceId, {
      columnId: change.columnId,
      columnProjectId: current.projectId,
      assignee: change.assignee,
      delegate: change.delegate,
      parentId: change.parentId,
      fileIds: change.fileIds,
    });
    const columnId = change.columnId ?? current.columnId;
    const cols = await tx
      .select()
      .from(boardColumns)
      .where(
        and(
          eq(boardColumns.workspaceId, current.workspaceId),
          inArray(boardColumns.id, [...new Set([current.columnId, columnId])]),
        ),
      );
    const spot: Spot | undefined =
      after !== undefined
        ? { after }
        : change.boardPosition !== undefined
          ? { position: change.boardPosition }
          : undefined;
    const staysPut = columnId === current.columnId && spot === undefined;
    const boardPosition =
      places && !staysPut ? await placeIn(tx, columnId, current.id, spot) : current.boardPosition;
    // An issue from before the delegate kept its agent in the assignee's place: a new assignee moves that
    // agent to the delegate instead of dropping it.
    const keeps =
      change.assignee !== undefined &&
      change.delegate === undefined &&
      current.delegate === null &&
      current.assignee?.type === "agent"
        ? { delegate: current.assignee }
        : {};
    const values = fieldPatch && patchFields(current.fields, fieldPatch.values);
    const fieldNames = fieldPatch
      ? Object.keys(fieldPatch.values)
          .filter((id) => current.fields[id] !== values?.[id])
          .map((id) => fieldPatch.names[id] ?? id)
      : [];
    const [next] = await tx
      .update(issues)
      .set({
        ...fields,
        ...(values ? { fields: values } : {}),
        ...keeps,
        // Every write of the delegate (the same agent again too) is a new delegation: the session goes with it.
        ...(change.delegate !== undefined ? { delegationRev: current.delegationRev + 1 } : {}),
        columnId,
        boardPosition,
        updatedAt: at,
      })
      .where(eq(issues.id, current.id))
      .returning();
    if (!next) throw notFound("Issue not found");
    const events: TimelineValues[] = [];
    const log = (event: string, text: string, vars?: Record<string, string | number>) =>
      events.push(eventValues(at, { issueId: current.id, author: by, event, text, vars }));
    if (change.title !== undefined && change.title !== current.title)
      log("title", `renamed the issue to "${change.title}"`, { from: current.title, to: change.title });
    if (change.description !== undefined && change.description !== current.description)
      log("description", "edited the description");
    const fromCol = cols.find((c) => c.id === current.columnId);
    const toCol = cols.find((c) => c.id === next.columnId);
    let moved: { from: IssueStage; to: IssueStage } | null = null;
    if (fromCol && toCol && toCol.id !== fromCol.id) {
      if (toCol.stage !== fromCol.stage) {
        log("status", `moved from ${fromCol.stage} to ${toCol.stage}`, {
          from: fromCol.stage,
          to: toCol.stage,
        });
        moved = { from: fromCol.stage, to: toCol.stage };
      } else {
        log("column", `moved to ${toCol.name || toCol.stage}`, { column: toCol.name || toCol.stage });
      }
    }
    if (change.assignee !== undefined && !sameActor(change.assignee, current.assignee)) {
      if (change.assignee)
        log("assigned", "changed the assignee", { type: change.assignee.type, id: change.assignee.id });
      else log("unassigned", "removed the assignee");
    }
    const before = peopleOf(current).delegate;
    if (change.delegate !== undefined && !sameActor(change.delegate, before)) {
      if (change.delegate)
        log("delegated", "delegated the issue to an agent", {
          type: change.delegate.type,
          id: change.delegate.id,
        });
      else log("undelegated", "took the issue back from the agent");
    }
    if (
      change.delegation !== undefined &&
      JSON.stringify(change.delegation) !== JSON.stringify(current.delegation ?? null)
    )
      log("delegation", "changed the delegation limit");
    for (const name of fieldNames) log("field", `changed ${name}`, { name });
    if (change.sessionCapUsd !== undefined && change.sessionCapUsd !== current.sessionCapUsd) {
      log(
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
      log(
        change.parentId ? "parent" : "unparent",
        change.parentId ? "moved under another issue" : "made it a top issue",
      );
    if (change.priority !== undefined && change.priority !== current.priority)
      log("priority", `set priority to ${change.priority}`, { from: current.priority, to: change.priority });
    if (change.dueDate !== undefined && change.dueDate !== current.dueDate)
      log("due", change.dueDate ? `set the due date to ${change.dueDate}` : "removed the due date", {
        date: change.dueDate ?? "",
      });
    if (change.labels !== undefined && change.labels.join("\u0000") !== current.labels.join("\u0000"))
      log("labels", "changed the labels", { labels: change.labels.join(", ") });
    if (change.triage && change.triage.state !== current.triage?.state)
      log(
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
      await issueEvent(tx, next, by, "issue.updated", { changes, ...(moved ? { stage: moved } : {}) });
    if (within) await within(tx, next, current);
    return { before: current, updated: next, progress: moved };
  });
  if (progress) await notifyProgress(deps, updated, by, progress.from, progress.to);
  if (change.assignee !== undefined && !sameActor(change.assignee, before.assignee))
    await notifyAssigned(deps, updated, by);
  await publishIssue(deps, updated.id);
  await reindex(deps, { kind: "issue", id: updated.id });
  return updated;
}
