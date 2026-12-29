import type {
  ActorRef,
  Routine,
  RoutinePolicy,
  RoutineRun,
  RoutineRunTrigger,
  RoutineTrigger,
  RoutineVersion,
  RoutineWouldDo,
} from "@vanr/contract";
import { canonicalJson } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps, WorkspaceMember } from "../context";
import { HttpError, notFound } from "../http";
import { iso, publicVars } from "./common";
import {
  anchorOf,
  EMPTY_ROUTINE_ACCESS,
  editsRoutine,
  loadRoutineAccess,
  nextRunFor,
  type RoutineAccess,
  readsContentWithAccess,
  visibleRunsSql,
} from "./schedule";
import type { ExecutionRow, RoutineRow, StoredContent, StoredDraft, StoredTarget } from "./schemas";
import {
  contentOf,
  contractView,
  draftOf,
  emailTrigger,
  hasWebhook,
  isTimed,
  json,
  policyOf,
  RECENT,
  splitTriggers,
  storedTargetOf,
  timedTrigger,
  triggerOf,
  triggersOf,
  USER_SKIP,
} from "./schemas";
import { canSeeRoutine } from "./sectors";

const { routines, routineExecutions, routineVersions, mailConnections } = schema;
type RecentFireRow = Pick<ExecutionRow, "id" | "routineId" | "at" | "status">;

async function recentFires(
  db: Db,
  viewer: { workspaceId: string; userId: string },
  ids: string[],
  now: Date,
): Promise<Map<string, RecentFireRow[]>> {
  const out = new Map<string, RecentFireRow[]>();
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return out;
  const ranked = db
    .select({
      id: routineExecutions.id,
      routineId: routineExecutions.routineId,
      at: routineExecutions.at,
      status: routineExecutions.status,
      rn: sql<number>`row_number() over (partition by ${routineExecutions.routineId} order by ${routineExecutions.at} desc, ${routineExecutions.id} desc)`.as(
        "rn",
      ),
    })
    .from(routineExecutions)
    .where(
      and(
        inArray(routineExecutions.routineId, uniqueIds),
        sql`(${routineExecutions.trigger} is distinct from 'test' or ${routineExecutions.channelId} is not null)`,
        lte(routineExecutions.at, now),
        visibleRunsSql(db, viewer),
      ),
    )
    .as("ranked");
  const rows = await db
    .select({
      id: ranked.id,
      routineId: ranked.routineId,
      at: ranked.at,
      status: ranked.status,
    })
    .from(ranked)
    .where(sql`${ranked.rn} <= ${RECENT}`)
    .orderBy(desc(ranked.at), desc(ranked.id));
  for (const r of rows) {
    const list = out.get(r.routineId);
    if (list) list.push(r);
    else out.set(r.routineId, [r]);
  }
  return out;
}

async function visiblyRunning(
  db: Db,
  viewer: { workspaceId: string; userId: string },
  ids: string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ routineId: routineExecutions.routineId })
    .from(routineExecutions)
    .where(
      and(
        inArray(routineExecutions.routineId, uniqueIds),
        eq(routineExecutions.status, "running"),
        sql`(${routineExecutions.trigger} is distinct from 'test' or ${routineExecutions.channelId} is not null)`,
        visibleRunsSql(db, viewer),
      ),
    );
  return new Set(rows.map((r) => r.routineId));
}

async function withMailStatus(
  db: Db,
  rows: RoutineRow[],
  parsedTriggers?: ReadonlyMap<string, RoutineTrigger[]>,
): Promise<Map<string, RoutineTrigger[]>> {
  const triggerMap = parsedTriggers ?? new Map(rows.map((r) => [r.id, triggersOf(r)]));
  const idSet = new Set<string>();
  for (const row of rows) {
    const t = emailTrigger(triggerMap.get(row.id) ?? triggersOf(row));
    if (t) idSet.add(t.accountId);
  }
  const ids = [...idSet];
  const accounts = ids.length
    ? await db
        .select({ id: mailConnections.id, status: mailConnections.status })
        .from(mailConnections)
        .where(inArray(mailConnections.id, ids))
    : [];
  const accountStatus = new Map(accounts.map((a) => [a.id, a.status]));
  const out = new Map<string, RoutineTrigger[]>();
  for (const row of rows) {
    const list = triggerMap.get(row.id) ?? triggersOf(row);
    out.set(
      row.id,
      list.map((t) => {
        if (t.kind !== "email") return t;
        const status = accountStatus.get(t.accountId);
        return { ...t, status: status === "active" ? "active" : status ? "reauth_required" : "disconnected" };
      }),
    );
  }
  return out;
}
export async function toRoutines(
  deps: AppDeps,
  viewer: WorkspaceMember,
  rows: RoutineRow[],
  access?: RoutineAccess,
): Promise<Routine[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const parsedTriggers = new Map<string, RoutineTrigger[]>();
  const parsedTargets = new Map<string, StoredTarget>();
  const parsedDrafts = new Map<string, StoredDraft>();
  for (const row of rows) {
    parsedTriggers.set(row.id, triggersOf(row));
    parsedTargets.set(row.id, storedTargetOf(row));
    const d = draftOf(row);
    if (d) parsedDrafts.set(row.id, d);
  }
  const [byRoutine, triggers, running, resolvedAccess] = await Promise.all([
    recentFires(deps.db, viewer, ids, deps.now()),
    withMailStatus(deps.db, rows, parsedTriggers),
    visiblyRunning(deps.db, viewer, ids),
    access
      ? Promise.resolve(access)
      : parsedDrafts.size > 0
        ? loadRoutineAccess(
            deps.db,
            viewer,
            rows.flatMap((row) => {
              const d = parsedDrafts.get(row.id);
              return d ? [{ row, targets: [d.target] }] : [];
            }),
          )
        : Promise.resolve(EMPTY_ROUTINE_ACCESS),
  ]);
  return rows.map((row) => {
    const recent = (byRoutine.get(row.id) ?? []).map((r) => ({ at: r.at.toISOString(), status: r.status }));
    const list = triggers.get(row.id) ?? parsedTriggers.get(row.id) ?? triggersOf(row);
    const rawDraft = parsedDrafts.get(row.id);
    const draft =
      rawDraft && readsContentWithAccess(viewer, row, rawDraft.target, resolvedAccess) ? rawDraft : null;
    const target = parsedTargets.get(row.id) ?? storedTargetOf(row);
    return {
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      agentId: row.agentId,
      target: contractView({ target }).target,
      trigger: list[0] ?? triggerOf(row),
      triggers: list,
      policy: policyOf(row),
      version: row.version,
      draft: draft ? contractView(draft) : null,
      sectorId: row.sectorId,
      active: row.active,
      pausedReason: row.pausedReason === "failures" ? "failures" : null,
      running: running.has(row.id),
      nextFireAt: row.active ? (row.nextFireAt?.toISOString() ?? null) : null,
      lastRun: recent[0] ?? null,
      recentFires: recent,
      webhookUrl:
        hasWebhook(list) && row.hookId
          ? `${deps.config.publicUrl}/api/v1/hooks/routines/${row.hookId}`
          : null,
      webhookHasSecret: !!row.webhookSecret,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

export async function toRoutine(deps: AppDeps, viewer: WorkspaceMember, row: RoutineRow): Promise<Routine> {
  const [r] = await toRoutines(deps, viewer, [row]);
  if (!r) throw new Error("toRoutines returned nothing");
  return r;
}

const runTrigger = z.enum([
  "email",
  "event",
  "manual",
  "once",
  "replay",
  "retry",
  "schedule",
  "test",
  "webhook",
]) satisfies z.ZodType<RoutineRunTrigger>;

export function toRun(r: ExecutionRow): RoutineRun {
  const trigger = runTrigger.safeParse(r.trigger);
  return {
    id: r.id,
    at: r.at.toISOString(),
    status: r.status,
    trigger: trigger.success ? trigger.data : null,
    scheduledFor: iso(r.scheduledFor),
    reason: r.reason,
    attempt: r.attempt,
    notBefore: r.status === "queued" ? iso(r.notBefore) : null,
    startedAt: iso(r.startedAt),
    finishedAt: iso(r.finishedAt),
    summary: r.summary,
    summaryKey: r.summaryKey,
    summaryVars: r.summaryVars ? publicVars(r.summaryVars) : null,
    channelId: r.channelId,
    threadId: r.threadId,
    messageId: r.messageId,
    runId: r.runId,
    version: r.version,
    replayOf: r.replayOf,
    wouldDo: (r.wouldDo as RoutineWouldDo[] | null) ?? null,
  };
}

export async function routineById(db: Db, workspaceId: string, id: string): Promise<RoutineRow> {
  const [row] = await db
    .select()
    .from(routines)
    .where(and(eq(routines.id, id), eq(routines.workspaceId, workspaceId)));
  if (!row) throw notFound("Routine not found");
  return row;
}
export function nextRunToActivate(list: RoutineTrigger[], now: Date, anchor: Date): Date | null {
  const t = timedTrigger(list);
  if (!t) return null;
  const next = nextRunFor(t, now, anchor);
  if (!next && list.some((each) => !isTimed(each))) return null;
  if (!next)
    throw t.kind === "once"
      ? new HttpError(400, "rule.past", "That time has passed", { code: "rule.past" })
      : new HttpError(400, "rule.ended", "This schedule has no more runs", { code: "rule.ended" });
  return next;
}
export async function insertRoutine(
  deps: AppDeps,
  values: {
    workspaceId: string;
    content: StoredContent;
    active: boolean;
    createdBy: string;
    author: ActorRef;
    sectorId?: string | null;
  },
): Promise<RoutineRow> {
  const now = deps.now();
  const { content } = values;
  return deps.db.transaction(async (tx) => {
    const [created] = await tx
      .insert(routines)
      .values({
        id: newId("rtn"),
        workspaceId: values.workspaceId,
        name: content.name,
        prompt: content.prompt,
        agentId: content.agentId,
        target: json(content.target),
        ...splitTriggers(content.triggers),
        policy: json(content.policy),
        active: values.active,
        nextFireAt: values.active ? nextRunToActivate(content.triggers, now, now) : null,
        hookId: hasWebhook(content.triggers) ? newId("hook") : null,
        version: 1,
        sectorId: values.sectorId ?? null,
        createdBy: values.createdBy,
        createdAt: now,
      })
      .returning();
    if (!created) throw new Error("routine insert failed");
    await tx.insert(routineVersions).values({
      id: newId("rver"),
      routineId: created.id,
      n: 1,
      content: json(content),
      author: values.author,
      createdAt: now,
    });
    return created;
  });
}

export interface RoutineEdit {
  content: StoredContent;
  active: boolean;
  paused?: boolean;
  restart: boolean;
  restoredFrom?: number | null;
  clearDraft?: boolean;
  sectorId?: string | null;
}

const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
export const sameTriggers = (a: RoutineTrigger[], b: RoutineTrigger[]) => sameJson(a, b);

export function rebased(base: StoredContent, draft: StoredContent, current: StoredContent): StoredContent {
  const fields = ["name", "prompt", "agentId", "target", "triggers"] as const;
  const untouched = fields.filter((field) => sameJson(draft[field], base[field]));
  const policy = { ...draft.policy };
  for (const key of Object.keys(policy) as (keyof RoutinePolicy)[])
    if (sameJson(draft.policy[key], base.policy[key])) Object.assign(policy, { [key]: current.policy[key] });
  return { ...draft, ...Object.fromEntries(untouched.map((field) => [field, current[field]])), policy };
}

export async function saveRoutine(
  deps: AppDeps,
  row: RoutineRow,
  edit: RoutineEdit,
  author: ActorRef,
): Promise<RoutineRow> {
  if (row.sectorId && author.type === "agent") {
    const { ToolInputError } = await import("../runtime/tools");
    throw new ToolInputError("Sector routines cannot be modified by an agent tool");
  }
  const now = deps.now();
  const before = contentOf(row);
  const { content } = edit;
  const changed = !sameJson(before, content);
  const turnedOn = edit.active && !row.active;
  const scheduleChanged = edit.restart || turnedOn;
  const anchor = edit.restart ? now : anchorOf(row);
  const nextFireAt = scheduleChanged && edit.active ? nextRunToActivate(content.triggers, now, anchor) : null;
  const webhook = hasWebhook(content.triggers);
  const version = changed ? row.version + 1 : row.version;
  return deps.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(routines)
      .set({
        name: content.name,
        prompt: content.prompt,
        agentId: content.agentId,
        target: json(content.target),
        ...splitTriggers(content.triggers),
        policy: json(content.policy),
        active: edit.active,
        version,
        ...(scheduleChanged ? { nextFireAt } : {}),
        ...(edit.restart ? { scheduleFrom: anchor } : {}),
        ...(edit.active ? {} : { nextFireAt: null }),
        ...(turnedOn || edit.paused ? { pausedReason: null } : {}),
        ...(webhook && !row.hookId ? { hookId: newId("hook") } : {}),
        ...(webhook ? {} : { hookId: null, webhookSecret: null }),
        ...(sameJson(emailTrigger(before.triggers), emailTrigger(content.triggers)) ? {} : { cursor: null }),
        ...(edit.clearDraft ? { draft: null } : {}),
        ...(edit.sectorId !== undefined ? { sectorId: edit.sectorId } : {}),
      })
      .where(and(eq(routines.id, row.id), eq(routines.version, row.version)))
      .returning();
    if (!updated)
      throw new HttpError(409, "routine.changed", "Someone changed this routine; reload and try again");
    if (changed) {
      await tx
        .insert(routineVersions)
        .values({
          id: newId("rver"),
          routineId: row.id,
          n: row.version,
          content: json(before),
          author: { type: "person", id: row.createdBy },
          createdAt: row.createdAt,
        })
        .onConflictDoNothing();
      await tx.insert(routineVersions).values({
        id: newId("rver"),
        routineId: row.id,
        n: version,
        content: json(content),
        author,
        restoredFrom: edit.restoredFrom ?? null,
        createdAt: now,
      });
    }
    if (edit.restart)
      await tx
        .delete(routineExecutions)
        .where(
          and(
            eq(routineExecutions.routineId, row.id),
            eq(routineExecutions.status, "skipped"),
            eq(routineExecutions.reason, USER_SKIP),
            gt(routineExecutions.scheduledFor, now),
          ),
        );
    return updated;
  });
}

export function versionContent(raw: Record<string, unknown>, routineId: string): StoredContent {
  const d = draftOf({ draft: { ...raw, updatedBy: "", updatedAt: "" } });
  if (!d) throw new Error(`routine ${routineId} has an invalid version`);
  const { updatedBy: _by, updatedAt: _at, baseVersion: _base, revision: _rev, ...content } = d;
  return content;
}

export async function readsContent(
  deps: AppDeps,
  viewer: WorkspaceMember,
  row: RoutineRow,
  target: StoredTarget,
) {
  return (
    (await editsRoutine(deps.db, viewer, row)) &&
    (await canSeeRoutine(deps, viewer, { ...row, target: json(target) }))
  );
}

export async function versionsOf(db: Db, row: RoutineRow): Promise<RoutineVersion[]> {
  const rows = await db
    .select()
    .from(routineVersions)
    .where(eq(routineVersions.routineId, row.id))
    .orderBy(desc(routineVersions.n))
    .limit(100);
  const list: RoutineVersion[] = rows.map((v) => ({
    n: v.n,
    content: contractView(versionContent(v.content, row.id)),
    author: v.author,
    restoredFrom: v.restoredFrom,
    createdAt: v.createdAt.toISOString(),
  }));
  if (!list.some((v) => v.n === row.version))
    list.unshift({
      n: row.version,
      content: contractView(contentOf(row)),
      author: { type: "person", id: row.createdBy },
      restoredFrom: null,
      createdAt: row.createdAt.toISOString(),
    });
  return list;
}

export async function listedVersionOf(db: Db, row: RoutineRow, n: number): Promise<RoutineVersion> {
  const [v] = await db
    .select()
    .from(routineVersions)
    .where(and(eq(routineVersions.routineId, row.id), eq(routineVersions.n, n)));
  if (v)
    return {
      n: v.n,
      author: v.author,
      restoredFrom: v.restoredFrom,
      content: contractView(versionContent(v.content, row.id)),
      createdAt: v.createdAt.toISOString(),
    };
  const [current] = n === row.version ? await versionsOf(db, row) : [];
  if (current) return current;
  throw notFound("Version not found");
}

export async function versionOf(db: Db, row: RoutineRow, n: number): Promise<StoredContent> {
  if (n === row.version) return contentOf(row);
  const [v] = await db
    .select()
    .from(routineVersions)
    .where(and(eq(routineVersions.routineId, row.id), eq(routineVersions.n, n)));
  if (!v) throw notFound("Version not found");
  return versionContent(v.content, row.id);
}

export async function saveDraft(
  deps: AppDeps,
  row: RoutineRow,
  content: StoredContent,
  userId: string,
  baseVersion?: number,
) {
  const draft: StoredDraft = {
    ...content,
    baseVersion: baseVersion ?? draftOf(row)?.baseVersion ?? row.version,
    revision: newId("rdr"),
    updatedBy: userId,
    updatedAt: deps.now().toISOString(),
  };
  const [updated] = await deps.db
    .update(routines)
    .set({ draft: json(draft) })
    .where(eq(routines.id, row.id))
    .returning();
  if (!updated) throw notFound("Routine not found");
  return updated;
}
