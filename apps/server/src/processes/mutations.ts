// Workspace mutations of a process step (`mutate_workspace`), in the motor's transaction under the same access,
// scope and lock rules as the routes: every target/operation the spec allows, an unknown pair fails closed.
import { type ActorRef, can, type MemoryKind, type RecurrenceRule } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { MemoryPathError } from "@vanr/engine/memory";
import { isStorable, type PropDef } from "@vanr/engine/props";
import { isTimezone } from "@vanr/engine/recurrence";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { type Author, changeMemory, memoryFilePath, memoryTxWriter, storeOf } from "../agent-memory";
import { namesOf, publishRows } from "../bases/core";
import {
  createRowTx,
  deleteRowsTx,
  settleLinks,
  touchDatabase,
  updateRowTx,
  type WriteCtx,
} from "../bases/write";
import {
  canSeeEvent,
  type EventRow,
  endAfterMove,
  localDate,
  publishDeleted,
  publishEvent,
  recordChange,
  ruleOf,
  timesFit,
  timezoneOf,
} from "../calendar";
import { ruleHereIfShared } from "../calendar-google";
import { readsOtherBases } from "../ci/evaluator";
import type { AppDeps } from "../context";
import { forbidden, HttpError, notFound } from "../http";
import { PRIORITIES } from "../issue-ai";
import { createIssueTx, type IssueChange, type IssueRow, updateIssueTx } from "../issues";
import { createEventBody } from "../routes/calendar";
import { createIssueBody } from "../routes/issues";
import { checkRule } from "../routines";
import { reindexRows, unindex } from "../search-index";
import {
  governedSectors,
  governorOnly,
  governs,
  isGovernedStatus,
  memberLock,
  pageLock,
  pageLocked,
  pinnedOfficialMeta,
  requireReader,
} from "../wiki";
import { logChange } from "../wiki-changes";
import { reresolveLinks, namesOf as wikiNamesOf } from "../wiki-links";
import { wikiTxWriter } from "../wiki-official";
import { assertTaskAccess } from "../work-access";
import { type StepContext, StepError, type WorkspaceMutationPort } from "./motor";
import type { Tx } from "./service";

const {
  agents,
  calendarEntries,
  dbDatabases,
  dbTables,
  knowledgePages,
  members,
  memories,
  pageRevisions,
  sectorGrants,
  workspaces,
} = schema;
const id = z.string().trim().min(1).max(64);
const wikiCreateInput = z
  .object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(200_000),
    docKind: z.enum(["doc", "faq_external", "policy"]).optional(),
    version: z.number().int().min(0).optional(),
  })
  .strict();
const wikiUpdateInput = wikiCreateInput.extend({ pageId: id }).strict();
const wikiDeleteInput = z.object({ pageId: id }).strict();
const KINDS = ["decision", "fact", "lesson", "preference"] as const satisfies readonly MemoryKind[];
const memoryInput = z
  .object({
    kind: z.enum(KINDS),
    text: z.string().trim().min(1).max(20_000),
    path: z.string().min(1).max(500).nullable().optional(),
    scope: z.enum(["sector", "process"]).default("process"),
  })
  .strict();
const memoryUpdateInput = z
  .object({
    memoryId: id,
    text: z.string().trim().min(1).max(20_000).optional(),
    path: z.string().min(1).max(500).nullable().optional(),
  })
  .strict()
  .refine((v) => v.text !== undefined || v.path !== undefined, "Nothing to change");
const memoryDeleteInput = z.object({ memoryId: id }).strict();
const issueCreateInput = createIssueBody
  .pick({ title: true, description: true, criteria: true, priority: true, dueDate: true, labels: true })
  .strict();
const ISSUE_STAGES = ["todo", "in_progress", "reviewing", "done", "canceled"] as const;
const issueUpdateInput = z
  .object({
    issueId: id,
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(50_000).optional(),
    priority: z.enum(PRIORITIES).optional(),
    labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    columnId: id.optional(),
    status: z.enum(ISSUE_STAGES).optional(),
  })
  .strict()
  .refine((v) => Object.entries(v).some(([k, x]) => k !== "issueId" && x !== undefined), "Nothing to change")
  .refine((v) => !(v.columnId && v.status), "Name either columnId or status");
const issueDeleteInput = z.object({ issueId: id }).strict();
const rowBase = { baseId: id, tableId: id.optional() };
const rowCreateInput = z
  .object({
    ...rowBase,
    props: z.record(z.string().min(1).max(200), z.unknown()).default({}),
    body: z.string().max(100_000).optional(),
  })
  .strict();
const rowUpdateInput = z
  .object({
    ...rowBase,
    rowId: id,
    props: z.record(z.string().min(1).max(200), z.unknown()).optional(),
    body: z.string().max(100_000).optional(),
  })
  .strict()
  .refine((v) => v.props !== undefined || v.body !== undefined, "Nothing to change");
const rowDeleteInput = z.object({ ...rowBase, rowId: id }).strict();
const eventId = z.string().trim().min(1).max(100);
const calendarUpdateInput = createEventBody
  .partial()
  .extend({ eventId })
  .strict()
  .refine((v) => Object.entries(v).some(([k, x]) => k !== "eventId" && x !== undefined), "Nothing to change");
const calendarDeleteInput = z.object({ eventId }).strict();
function parse<T>(schemaOf: z.ZodType<T>, input: unknown): T {
  const parsed = schemaOf.safeParse(input);
  if (!parsed.success) throw new StepError("process.mutation_invalid", z.prettifyError(parsed.error));
  if (!isStorable(parsed.data))
    throw new StepError("process.mutation_invalid", "Text with a NUL or a broken character");
  return parsed.data;
}
async function baseWritable(
  tx: Tx,
  where: { workspaceId: string; sectorId: string },
  databaseId: string,
): Promise<boolean> {
  const [base] = await tx
    .select({ sectorId: dbDatabases.sectorId, pageId: dbDatabases.pageId })
    .from(dbDatabases)
    .where(and(eq(dbDatabases.workspaceId, where.workspaceId), eq(dbDatabases.id, databaseId)))
    .for("share");
  if (!base) return false;
  if (base.pageId) {
    const [page] = await tx
      .select({ access: knowledgePages.access, deletedAt: knowledgePages.deletedAt })
      .from(knowledgePages)
      .where(and(eq(knowledgePages.workspaceId, where.workspaceId), eq(knowledgePages.id, base.pageId)))
      .for("share");
    if (!page || page.deletedAt || page.access !== null) return false;
  }
  if (base.sectorId === where.sectorId) return true;
  const [grant] = await tx
    .select({ id: sectorGrants.id })
    .from(sectorGrants)
    .where(
      and(
        eq(sectorGrants.workspaceId, where.workspaceId),
        eq(sectorGrants.sectorId, where.sectorId),
        eq(sectorGrants.resourceKind, "database"),
        eq(sectorGrants.resourceId, databaseId),
        eq(sectorGrants.mode, "write"),
        isNull(sectorGrants.revokedAt),
      ),
    )
    .limit(1)
    .for("share");
  return !!grant;
}
async function actorActive(tx: Tx, workspaceId: string, actor: ActorRef): Promise<boolean> {
  if (actor.type === "person") {
    // The workspace row first, as `members.ts#lockedRoles` does (`workspaces -> members`).
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("key share");
    const [m] = await tx
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, actor.id)))
      .for("share");
    return !!m;
  }
  const [a] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, actor.id), isNull(agents.archivedAt)))
    .for("share");
  return !!a;
}
async function requireActiveActor(tx: Tx, ctx: StepContext, actor: ActorRef) {
  if (!(await actorActive(tx, ctx.workspaceId, actor)))
    throw new StepError("process.mutation_actor", "Whoever started the run is no longer in the workspace");
}
async function deleteWikiPage(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(wikiDeleteInput, ctx.input);
  if (actor.type !== "person")
    throw new StepError("process.mutation_actor", "Only a person can send a page to the trash");
  const at = deps.now();
  const row = await pageLock.row(tx, input.pageId);
  if (!row || row.deletedAt || row.workspaceId !== ctx.workspaceId) throw notFound("Page not found");
  await requireReader(tx, row, actor);
  const role = await memberLock.role(tx, ctx.workspaceId, actor.id);
  if (!role) throw forbidden("You are not a member of this workspace any more");
  const admin = can(role, "configure");
  if (row.locked && !admin) throw pageLocked();
  if (isGovernedStatus(row)) {
    const pinned = await pinnedOfficialMeta(tx, row);
    for (const sectorId of governedSectors(row, pinned)) {
      if (!(await governs(tx, ctx.workspaceId, actor, sectorId))) throw governorOnly(sectorId);
    }
  } else {
    const [first] = await tx
      .select({ author: pageRevisions.author })
      .from(pageRevisions)
      .where(eq(pageRevisions.pageId, row.id))
      .orderBy(asc(pageRevisions.version))
      .limit(1);
    const a = first?.author;
    if (!admin && !(a?.type === "person" && a.id === actor.id))
      throw forbidden("Only who created the page or an admin can delete it");
  }
  const [trashed] = await tx
    .update(knowledgePages)
    .set({ deletedAt: at, deletedBy: actor, expungeAt: new Date(at.getTime() + 30 * 86_400_000) })
    .where(eq(knowledgePages.id, row.id))
    .returning();
  if (!trashed) throw notFound("Page not found");
  await unindex(tx as unknown as Db, deps, { kind: "wiki", id: trashed.id });
  await logChange(tx, { page: trashed, action: "trash", author: actor, at });
  return {
    output: { pageId: trashed.id, deletedAt: trashed.deletedAt?.toISOString() ?? null },
    afterCommit: async () => {
      deps.wikiLive.pageClosed(trashed);
      await reresolveLinks(deps.db, trashed.workspaceId, wikiNamesOf(trashed));
    },
  };
}
function precedentPath(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  try {
    return memoryFilePath(raw);
  } catch (err) {
    if (err instanceof MemoryPathError)
      throw new StepError("process.mutation_invalid", `Invalid path: ${err.message}`);
    throw err;
  }
}
async function scopedMemory(tx: Tx, ctx: StepContext, memoryId: string) {
  const [row] = await tx
    .select()
    .from(memories)
    .where(and(eq(memories.workspaceId, ctx.workspaceId), eq(memories.id, memoryId)));
  if (!row) throw notFound("Memory not found");
  const inScope =
    (row.scope === "sector" && row.sectorId === ctx.sectorId) ||
    (row.scope === "process" && row.sectorId === ctx.sectorId && row.processId === ctx.processId);
  if (!inScope) throw notFound("Memory not found");
  return row;
}
async function changeProcessMemory(
  tx: Tx,
  deps: AppDeps,
  ctx: StepContext,
  actor: ActorRef,
  op: "update" | "delete",
) {
  const update = op === "update";
  const input = parse(update ? memoryUpdateInput : memoryDeleteInput, ctx.input);
  const row = await scopedMemory(tx, ctx, input.memoryId);
  const author = (
    actor.type === "agent" ? { type: "agent", id: actor.id, runId: null } : { type: "person", id: actor.id }
  ) satisfies Author;
  const meta = { author, reason: "process", store: storeOf(row) };
  if (!update) {
    const archived = await changeMemory(
      tx,
      deps.now(),
      row.id,
      { archived: true },
      {
        ...meta,
        op: "archive",
      },
    );
    return { output: { memoryId: archived.id, archived: archived.archived }, afterCommit: async () => {} };
  }
  const u = input as z.infer<typeof memoryUpdateInput>;
  const path = precedentPath(u.path);
  const change = {
    ...(u.text !== undefined
      ? {
          text: u.text,
          editorUserId: actor.type === "person" ? actor.id : null,
          verified: true,
        }
      : {}),
    ...(u.path !== undefined ? { path: path ?? null } : {}),
  };
  const updated = await changeMemory(tx, deps.now(), row.id, change, {
    ...meta,
    op: "update",
    dropNoopText: true,
  });
  return { output: { memoryId: updated.id, kind: updated.kind, path: updated.path, text: updated.text } };
}
const taskViewer = (workspaceId: string, actor: ActorRef) =>
  actor.type === "person" ? { workspaceId, userId: actor.id } : { workspaceId, agentId: actor.id };
type MutationCtx = StepContext & { lockProjectIds?: readonly string[] };
async function updateProcessIssue(tx: Tx, deps: AppDeps, ctx: MutationCtx, actor: ActorRef) {
  const input = parse(issueUpdateInput, ctx.input);
  const { issueId, status, ...changeInput } = input;
  await requireActiveActor(tx, ctx, actor);
  const change: IssueChange = { ...changeInput };
  const opts = {
    ...(ctx.lockProjectIds !== undefined ? { lockProjectIds: ctx.lockProjectIds } : {}),
    ...(status !== undefined ? { status } : {}),
    processRunId: ctx.runId,
    within: async (t: Tx) => requireActiveActor(t, ctx, actor),
  };
  const target = { id: issueId, workspaceId: ctx.workspaceId };
  const updated = await updateIssueTx(deps, tx, target, change, actor, opts);
  return {
    output: { id: updated.row.id, number: updated.row.number, title: updated.row.title },
    afterCommit: updated.afterCommit,
  };
}
async function deleteProcessIssue(tx: Tx, deps: AppDeps, ctx: MutationCtx, actor: ActorRef) {
  const input = parse(issueDeleteInput, ctx.input);
  await requireActiveActor(tx, ctx, actor);
  const target = { id: input.issueId, workspaceId: ctx.workspaceId };
  const updated = await updateIssueTx(deps, tx, target, { archived: true }, actor, {
    ...(ctx.lockProjectIds !== undefined ? { lockProjectIds: ctx.lockProjectIds } : {}),
    processRunId: ctx.runId,
    within: async (t, _next, before: IssueRow) => {
      await requireActiveActor(t, ctx, actor);
      await assertTaskAccess(t as unknown as Db, taskViewer(ctx.workspaceId, actor), before, "delete");
    },
  });
  return {
    output: { id: updated.row.id, archived: updated.row.archivedAt !== null },
    afterCommit: updated.afterCommit,
  };
}
function rowProps(defs: readonly PropDef[], props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    const def = defs.find((d) => d.id === key) ?? defs.find((d) => d.name === key);
    if (!def) throw new StepError("process.mutation_invalid", `The table has no column "${key}"`);
    if (readsOtherBases(def))
      throw new StepError("process.mutation_invalid", `The column "${def.name}" reads another Base`);
    out[def.id] = value;
  }
  return out;
}
async function lockBaseTable(tx: Tx, ctx: StepContext, input: { baseId: string; tableId?: string }) {
  const [table] = await tx
    .select()
    .from(dbTables)
    .where(
      and(
        eq(dbTables.workspaceId, ctx.workspaceId),
        eq(dbTables.databaseId, input.baseId),
        input.tableId ? eq(dbTables.id, input.tableId) : undefined,
      ),
    )
    .orderBy(asc(dbTables.createdAt))
    .limit(1)
    .for("update");
  if (!table) throw new StepError("process.base_not_found", "The Base has no such table");
  return table;
}
type RowInput = { baseId: string; tableId?: string };
async function mutableRow(tx: Tx, ctx: StepContext, actor: ActorRef, input: RowInput) {
  if (!(await baseWritable(tx, ctx, input.baseId)))
    throw new StepError("process.base_not_writable", "The sector may not write this Base");
  await requireActiveActor(tx, ctx, actor);
  return lockBaseTable(tx, ctx, input);
}
async function updateProcessRow(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(rowUpdateInput, ctx.input);
  const table = await mutableRow(tx, ctx, actor, input);
  const patch = input.props ? rowProps(table.defs, input.props) : undefined;
  const at = deps.now();
  const w: WriteCtx = { actor, names: await namesOf(tx, table.workspaceId), at, processRunId: ctx.runId };
  const write = {
    ...(patch !== undefined ? { props: patch } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
  };
  const { row: saved } = await updateRowTx(tx, table, input.rowId, write, w);
  return {
    output: { id: saved.id, baseId: input.baseId, tableId: table.id, version: saved.version },
    afterCommit: async () => {
      publishRows(deps, table.workspaceId, table, { rowIds: [saved.id], by: actor });
      await reindexRows(deps, [saved.id]);
      await settleLinks(deps, true);
      await touchDatabase(deps.db, table.databaseId, at);
    },
  };
}
async function deleteProcessRow(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(rowDeleteInput, ctx.input);
  const table = await mutableRow(tx, ctx, actor, input);
  const at = deps.now();
  const gone = await deleteRowsTx(tx, table, [input.rowId], actor, ctx.runId);
  const row = gone[0];
  if (!row) throw notFound("Row not found");
  return {
    output: { id: row.id, baseId: input.baseId, tableId: table.id, deleted: true },
    afterCommit: async () => {
      publishRows(deps, table.workspaceId, table, { deleted: [row.id], by: actor });
      await settleLinks(deps, true);
      await touchDatabase(deps.db, table.databaseId, at);
    },
  };
}
function checkEventTimes(start: Date, end: Date, allDay: boolean, timezone: string) {
  if (end <= start)
    throw new HttpError(400, "calendar.end_before_start", "The event must end after it starts");
  if (allDay && localDate(end, timezone) <= localDate(start, timezone))
    throw new HttpError(400, "calendar.all_day_span", "An all-day event ends on a later day than it starts");
}
async function checkEventParticipants(tx: Tx, workspaceId: string, list: readonly ActorRef[]) {
  const people = [...new Set(list.filter((p) => p.type === "person").map((p) => p.id))];
  const bots = [...new Set(list.filter((p) => p.type === "agent").map((p) => p.id))];
  if (people.length) {
    const rows = await tx
      .select({ id: members.userId })
      .from(members)
      .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, people)));
    if (rows.length !== people.length) throw notFound("Member not found");
  }
  if (bots.length) {
    const rows = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), inArray(agents.id, bots), isNull(agents.archivedAt)));
    if (rows.length !== bots.length) throw notFound("Agent not found");
  }
}
async function defaultTimezone(tx: Tx, workspaceId: string, actor: ActorRef): Promise<string> {
  if (actor.type === "person") return timezoneOf(tx as unknown as Db, workspaceId, actor.id);
  const [ws] = await tx
    .select({ tz: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return ws?.tz ?? "UTC";
}
function eventRule(rule: EventRow["rule"], timezone: string) {
  if (!rule) return null;
  return checkRule({ ...rule, timezone: rule.timezone || timezone });
}
const withoutTimes = ({ times: _t, ...rule }: RecurrenceRule): RecurrenceRule => rule;
const calendarFamily = (workspaceId: string, root: string) =>
  and(
    eq(calendarEntries.workspaceId, workspaceId),
    or(eq(calendarEntries.id, root), eq(calendarEntries.seriesId, root)),
  );
async function lockCalendarFamily(tx: Tx, row: EventRow) {
  const root = row.seriesId ?? row.id;
  await tx
    .select({ id: calendarEntries.id })
    .from(calendarEntries)
    .where(calendarFamily(row.workspaceId, root))
    .orderBy(asc(calendarEntries.id))
    .for("update");
  return root;
}
async function assertCalendarEditor(tx: Tx, workspaceId: string, row: EventRow, actor: ActorRef) {
  if (actor.type === "person" && !canSeeEvent(row, { userId: actor.id })) throw notFound("Event not found");
  const role = actor.type === "person" ? await memberLock.role(tx, workspaceId, actor.id) : null;
  if (actor.type === "person" && !role) throw forbidden("You are not a member of this workspace any more");
  const mine = row.createdBy.type === actor.type && row.createdBy.id === actor.id;
  const participating = row.participants.some((p) => p.type === actor.type && p.id === actor.id);
  if (mine || participating || (role && can(role, "configure"))) return;
  throw forbidden("Only who created the event, its participants or an admin can change it");
}
async function lockedEditableEvent(tx: Tx, ctx: StepContext, actor: ActorRef, id: string) {
  const [initial] = await tx
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, ctx.workspaceId)));
  if (!initial) throw notFound("Event not found");
  const root = await lockCalendarFamily(tx, initial);
  const [current] = await tx
    .select()
    .from(calendarEntries)
    .where(and(eq(calendarEntries.id, id), eq(calendarEntries.workspaceId, ctx.workspaceId)))
    .for("update");
  if (!current) throw notFound("Event not found");
  await requireActiveActor(tx, ctx, actor);
  await assertCalendarEditor(tx, ctx.workspaceId, current, actor);
  return { current, root };
}
const eventOutput = (row: EventRow) => ({
  id: row.id,
  eventId: row.id,
  title: row.title,
  start: row.start.toISOString(),
  end: row.end.toISOString(),
});
async function logCalendarChange(
  deps: AppDeps,
  tx: Tx,
  actor: ActorRef,
  kind: "created" | "updated" | "deleted",
  row: EventRow,
  before: EventRow | null,
  processRunId?: string,
) {
  await recordChange(
    { ...deps, db: tx as unknown as Db },
    {
      workspaceId: row.workspaceId,
      entryId: row.id,
      actor,
      kind,
      before,
      after: kind === "deleted" ? null : row,
      ...(processRunId ? { processRunId } : {}),
    },
    { emit: true },
  );
}
async function createProcessEvent(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(createEventBody, ctx.input);
  await requireActiveActor(tx, ctx, actor);
  const timezone = input.timezone ?? (await defaultTimezone(tx, ctx.workspaceId, actor));
  if (!isTimezone(timezone)) throw new HttpError(400, "rule.timezone", "Unknown time zone");
  const start = new Date(input.start);
  const end = new Date(input.end);
  const allDay = input.allDay ?? false;
  checkEventTimes(start, end, allDay, timezone);
  const rule = eventRule(input.rule ?? null, timezone);
  const participants = input.participants ?? [];
  await checkEventParticipants(tx, ctx.workspaceId, participants);
  const at = deps.now();
  const [row] = await tx
    .insert(calendarEntries)
    .values({
      id: newId("evt"),
      workspaceId: ctx.workspaceId,
      title: input.title,
      start,
      end,
      allDay,
      timezone,
      rule,
      participants,
      createdBy: actor,
      location: input.location ?? null,
      description: input.description ?? null,
      createdAt: at,
      updatedAt: at,
    })
    .returning();
  if (!row) throw new Error("event insert returned nothing");
  await logCalendarChange(deps, tx, actor, "created", row, null, ctx.runId);
  return { output: eventOutput(row), afterCommit: async () => publishEvent(deps, row) };
}
async function updateProcessEvent(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(calendarUpdateInput, ctx.input);
  const { eventId: id, ...patch } = input;
  const { current, root } = await lockedEditableEvent(tx, ctx, actor, id);
  const timezone = patch.timezone ?? current.timezone;
  if (patch.timezone !== undefined && !isTimezone(patch.timezone))
    throw new HttpError(400, "rule.timezone", "Unknown time zone");
  const allDay = patch.allDay ?? current.allDay;
  const start = patch.start ? new Date(patch.start) : current.start;
  const end = patch.end
    ? new Date(patch.end)
    : patch.start
      ? endAfterMove(current, start, allDay, timezone, current.timezone)
      : current.end;
  checkEventTimes(start, end, allDay, timezone);
  const participants = patch.participants ?? current.participants;
  if (patch.participants) await checkEventParticipants(tx, ctx.workspaceId, participants);
  const series = ruleOf(current);
  const retimed = patch.start !== undefined || patch.timezone !== undefined;
  const retime = (rule: RecurrenceRule): RecurrenceRule => ({
    ...withoutTimes(rule),
    ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
  });
  const keepTimes = (rule: RecurrenceRule | null | undefined, times: string[] | undefined, atStart: Date) =>
    rule &&
    times?.length &&
    !retimed &&
    rule.timezone === (series?.timezone || current.timezone) &&
    timesFit(rule, times, atStart, rule.timezone)
      ? { ...rule, times }
      : rule;
  const rule =
    patch.rule !== undefined
      ? eventRule(keepTimes(patch.rule, series?.times, current.start) ?? null, timezone)
      : series && (patch.timezone !== undefined || (series.times && retimed))
        ? eventRule(retime(series), timezone)
        : eventRule(current.rule, timezone);
  const shared = {
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.participants !== undefined ? { participants: patch.participants } : {}),
    ...(patch.location !== undefined ? { location: patch.location } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
  };
  const at = deps.now();
  let updatedParts: EventRow[] = [];
  if (series && Object.keys(shared).length > 0) {
    const where = and(calendarFamily(ctx.workspaceId, root), ne(calendarEntries.id, current.id));
    const parts = await tx.select().from(calendarEntries).where(where);
    for (const part of parts) await assertCalendarEditor(tx, ctx.workspaceId, part, actor);
    const beforeById = new Map(parts.map((part) => [part.id, part]));
    updatedParts = await tx
      .update(calendarEntries)
      .set({ ...shared, updatedAt: at })
      .where(where)
      .returning();
    for (const part of updatedParts) {
      const before = beforeById.get(part.id) ?? null;
      await logCalendarChange(deps, tx, actor, "updated", part, before, ctx.runId);
      await ruleHereIfShared(tx as unknown as Db, part);
    }
  }
  const [saved] = await tx
    .update(calendarEntries)
    .set({
      title: patch.title ?? current.title,
      start,
      end,
      allDay,
      timezone,
      rule,
      participants,
      location: patch.location !== undefined ? patch.location : current.location,
      description: patch.description !== undefined ? patch.description : current.description,
      updatedAt: at,
    })
    .where(eq(calendarEntries.id, current.id))
    .returning();
  if (!saved) throw notFound("Event not found");
  await logCalendarChange(deps, tx, actor, "updated", saved, current, ctx.runId);
  await ruleHereIfShared(tx as unknown as Db, saved);
  const savedRows = [saved, ...updatedParts];
  const afterCommit = async () => {
    for (const row of savedRows) publishEvent(deps, row);
  };
  return { output: eventOutput(saved), afterCommit };
}
async function deleteProcessEvent(tx: Tx, deps: AppDeps, ctx: StepContext, actor: ActorRef) {
  const input = parse(calendarDeleteInput, ctx.input);
  const { current, root } = await lockedEditableEvent(tx, ctx, actor, input.eventId);
  const series = ruleOf(current);
  let gone: EventRow[];
  if (!series) {
    gone = await tx.delete(calendarEntries).where(eq(calendarEntries.id, current.id)).returning();
  } else {
    const family = await tx.select().from(calendarEntries).where(calendarFamily(ctx.workspaceId, root));
    for (const part of family) await assertCalendarEditor(tx, ctx.workspaceId, part, actor);
    gone = await tx.delete(calendarEntries).where(calendarFamily(ctx.workspaceId, root)).returning();
  }
  for (const row of gone) await logCalendarChange(deps, tx, actor, "deleted", row, row, ctx.runId);
  return {
    output: { ...eventOutput(current), deleted: true, removed: gone.length },
    afterCommit: async () => {
      publishDeleted(
        deps,
        current,
        "all",
        null,
        gone.filter((r) => r.id !== current.id),
      );
    },
  };
}
export function mutationPort(getDeps: () => AppDeps): WorkspaceMutationPort {
  return {
    async apply(tx, ctx) {
      const deps = getDeps();
      const actor = ctx.actor;
      if (!actor) throw new StepError("process.mutation_actor", "A run nobody started writes nothing");
      try {
        if (ctx.target === "wiki_page") {
          if (ctx.operation === "create" || ctx.operation === "update") {
            const update = ctx.operation === "update";
            const input: { pageId?: string } & z.infer<typeof wikiCreateInput> = update
              ? parse(wikiUpdateInput, ctx.input)
              : parse(wikiCreateInput, ctx.input);
            const page = await wikiTxWriter(deps).writePage(tx, {
              actor,
              workspaceId: ctx.workspaceId,
              ...(update ? {} : { sectorId: ctx.sectorId }),
              pageId: input.pageId ?? null,
              title: input.title,
              body: input.body,
              ...(input.docKind ? { docKind: input.docKind } : {}),
              ...(input.version !== undefined ? { version: input.version } : {}),
            });
            return { output: { ...page.value }, afterCommit: page.afterCommit };
          }
          if (ctx.operation === "delete") return await deleteWikiPage(tx, deps, ctx, actor);
        }
        if (ctx.target === "memory") {
          if (ctx.operation === "create") {
            const input = parse(memoryInput, ctx.input);
            const memory = await memoryTxWriter(deps).writePrecedent(tx, {
              actor,
              workspaceId: ctx.workspaceId,
              sectorId: ctx.sectorId,
              processId: input.scope === "process" ? ctx.processId : null,
              kind: input.kind,
              path: input.path ?? null,
              text: input.text,
            });
            return { output: { ...memory.value }, afterCommit: memory.afterCommit };
          }
          if (ctx.operation === "update" || ctx.operation === "delete")
            return await changeProcessMemory(tx, deps, ctx, actor, ctx.operation);
        }
        if (ctx.target === "issue") {
          if (ctx.operation === "create") {
            const input = parse(issueCreateInput, ctx.input);
            await requireActiveActor(tx, ctx, actor);
            const issue = await createIssueTx(deps, tx, {
              ...input,
              workspaceId: ctx.workspaceId,
              author: actor,
              source: null,
              processRunId: ctx.runId,
            });
            const { id: issueId, number, title } = issue.row;
            return { output: { id: issueId, number, title }, afterCommit: issue.afterCommit };
          }
          if (ctx.operation === "update") return await updateProcessIssue(tx, deps, ctx, actor);
          if (ctx.operation === "delete") return await deleteProcessIssue(tx, deps, ctx, actor);
        }
        if (ctx.target === "base_row") {
          if (ctx.operation === "create") {
            const input = parse(rowCreateInput, ctx.input);
            if (!(await baseWritable(tx, ctx, input.baseId)))
              throw new StepError("process.base_not_writable", "The sector may not write this Base");
            await requireActiveActor(tx, ctx, actor);
            const table = await lockBaseTable(tx, ctx, input);
            const created = await createRowTx(deps, tx, table.id, {
              props: rowProps(table.defs, input.props),
              ...(input.body !== undefined ? { body: input.body } : {}),
              actor,
              processRunId: ctx.runId,
            });
            return {
              output: { id: created.row.id, baseId: input.baseId, tableId: table.id },
              afterCommit: created.afterCommit,
            };
          }
          if (ctx.operation === "update") return await updateProcessRow(tx, deps, ctx, actor);
          if (ctx.operation === "delete") return await deleteProcessRow(tx, deps, ctx, actor);
        }
        if (ctx.target === "calendar_event") {
          if (ctx.operation === "create") return await createProcessEvent(tx, deps, ctx, actor);
          if (ctx.operation === "update") return await updateProcessEvent(tx, deps, ctx, actor);
          if (ctx.operation === "delete") return await deleteProcessEvent(tx, deps, ctx, actor);
        }
      } catch (err) {
        const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
        if (typeof e?.status === "number" && typeof e.code === "string" && typeof e.message === "string") {
          const code =
            e.code === "issue.column_missing" ? "process.mutation_invalid" : `process.mutation_${e.code}`;
          throw new StepError(code, e.message);
        }
        throw err;
      }
      throw new StepError(
        "process.mutation_unsupported",
        `A process can't ${ctx.operation} a ${ctx.target.replace("_", " ")} yet`,
      );
    },
  };
}
