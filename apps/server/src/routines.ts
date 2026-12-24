// Routines: an agent gets the same request on a schedule (a recurrence rule), once, on a workspace event, on an
// email or on a webhook (up to 8 triggers per routine). The result goes to a channel, to the DM or a new
// conversation with whoever created it, to a document in the Drive or to a debate. Each publication is a version;
// an edit can wait as a draft, and a test run runs it with every write turned into "would do".
//
// Executing reaches the runtime by the target: a document asks for a text (`complete`), a conversation runs the
// agent (`runFor`); a debate only opens one (its turns are the debate's own); a process target starts a durable
// process run through the `ProcessLaunchPort` the server binds (`bindRoutineProcessLaunch`). A routine can belong
// to a sector: the sector's pause stops it. Domain events reach routines through `handleDomainEventForRoutines`.
import { DBOS } from "@dbos-inc/dbos-sdk";
import {
  type ActorRef,
  can,
  type DomainEvent,
  type ProcessLaunchInput,
  type ProcessLaunchPort,
  type ProcessLaunchResult,
  type ProcessRoutineTarget,
  type RecurrenceRule,
  type Role,
  type Routine,
  type RoutineContent,
  type RoutineDraft,
  type RoutineEventFilter,
  type RoutinePolicy,
  type RoutineRun,
  type RoutineRunTrigger,
  type RoutineTarget,
  type RoutineTrigger,
  type RoutineVersion,
  type RoutineWouldDo,
  type SectorMemberRole,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { canonicalJson } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { occurrences, validateRule } from "@vanr/engine/recurrence";
import { PRODUCT } from "@vanr/product";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import type { AgentRow } from "./agents";
import {
  canReadChannel,
  channelInWorkspace,
  existingDm,
  isPublicChannel,
  openDm,
  openDmTx,
  readableChannelsSql,
} from "./channels";
import { claim as claimEffect } from "./claims";
import type { AppDeps, WorkspaceMember } from "./context";
import { debateWorkflowId, openDebate, registerDebateWorkflow } from "./debates";
import { createFile } from "./drive";
import {
  canUseDurable,
  durableVersion,
  findLatestWorkflow,
  getDurableDeps,
  isDurableStopping,
  partitionPendingWorkflows,
  trackDurableWorkflow,
} from "./durable";
import { forbidden, HttpError, notFound } from "./http";
import { mailboxesOf } from "./integrations/mail";
import { addressOrDomain } from "./integrations/mail-rules";
import { log } from "./logger";
import { ensureThread, postMessage } from "./messages";
import { notify } from "./notifications";
import { readableRuns } from "./run-access";
import { PERSONAL_PLAN_TEXT, withPlanOwner } from "./runners/plans";
import type { RunLimits } from "./runtime/runtime";
import { seesIssue } from "./work-access";

const {
  routines,
  routineExecutions,
  routineVersions,
  agents,
  channels,
  channelMemberships,
  messages,
  runs,
  mailConnections,
  members,
  sectors,
  sectorMembers,
  processes,
  processRuns,
} = schema;
export type RoutineRow = typeof routines.$inferSelect;
type ExecutionRow = typeof routineExecutions.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * `pausedReason` of a routine that turned itself off because its series ended (the last time of a schedule, or the
 * one time of "once"). It isn't a pause: a fire recorded before the end still runs.
 */
export const SERIES_ENDED = "ended";

/**
 * Events that fire a routine. Only what people do fires one (keeps a routine from firing a routine). The producers:
 * a debate that concludes (`debates.ts`) and an issue created (routes/issues, a later slice).
 */
export const ROUTINE_EVENTS = ["issue.created", "debate.concluded"] as const;
/**
 * A domain event type an event trigger may name (`<area>.<what happened>`: `base.row_created`,
 * `knowledge.premise_challenged`). The two above are its oldest ones; `handleDomainEventForRoutines` delivers any.
 */
export const EVENT_TYPE = /^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39}){1,3}$/;
const RECENT = 14;

/** The default rules of a routine (whatever the routine didn't set). */
export const DEFAULT_POLICY: RoutinePolicy = {
  missed: "once",
  missedWindowMin: 60,
  overlap: "skip",
  maxCostUsd: 2,
  maxSteps: 12,
  maxMinutes: 30,
  retries: 2,
  pauseAfterFailures: 3,
  alert: "dm",
  review: false,
};

export const policySchema = z
  .object({
    missed: z.enum(["once", "skip"]),
    missedWindowMin: z
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60),
    overlap: z.enum(["skip", "queue"]),
    maxCostUsd: z.number().min(0.01).max(100),
    maxSteps: z.number().int().min(1).max(50),
    maxMinutes: z.number().int().min(1).max(240),
    retries: z.number().int().min(0).max(5),
    pauseAfterFailures: z.number().int().min(0).max(20),
    alert: z.enum(["dm", "channel", "off"]),
    review: z.boolean(),
  })
  .strict()
  .partial();

/** The rules in effect: the saved ones over the default (what doesn't pass the schema falls back to the default). */
export function policyOf(row: Pick<RoutineRow, "policy">): RoutinePolicy {
  const parsed = policySchema.safeParse(row.policy ?? {});
  return { ...DEFAULT_POLICY, ...(parsed.success ? parsed.data : {}) };
}

export const ruleSchema = z
  .object({
    freq: z.enum(["minutely", "hourly", "daily", "weekly", "monthly", "yearly"]),
    interval: z.number().int().min(1).max(1000).optional(),
    weekdays: z
      .array(z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]))
      .max(7)
      .optional(),
    byMonthDay: z.array(z.number().int().min(-31).max(31)).max(31).optional(),
    bySetPos: z.array(z.number().int().min(-5).max(5)).max(5).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).max(12).optional(),
    times: z.array(z.string().max(5)).max(24).optional(),
    timezone: z.string().min(1).max(64),
    start: z.string().max(40).optional(),
    until: z.string().max(40).optional(),
    count: z.number().int().min(1).max(10_000).optional(),
  })
  .strict() satisfies z.ZodType<RecurrenceRule>;

/** A valid rule, or 400 with the code the screen translates (`rule.timezone`, `rule.too_often`...). */
export function checkRule(rule: RecurrenceRule): RecurrenceRule {
  const code = validateRule(rule);
  if (code) throw new HttpError(400, code, "Invalid recurrence rule", { code });
  return rule;
}

export const triggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("schedule"), rule: ruleSchema }),
  z.object({
    kind: z.literal("once"),
    at: z.iso.datetime({ offset: true }),
    timezone: z.string().min(1).max(64),
  }),
  z
    .object({
      kind: z.literal("event"),
      event: z.string().max(120).regex(EVENT_TYPE),
      filter: z
        .object({
          authors: z
            .array(z.string().regex(/^(person|agent):[\w-]{1,80}$/))
            .max(50)
            .optional(),
          labels: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
          match: z.string().max(200).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({
    kind: z.literal("email"),
    accountId: z.string().min(1),
    folder: z.string().min(1).max(200),
    filter: z
      .object({
        from: z.array(addressOrDomain).max(50).optional(),
        subject: z.string().trim().max(200).optional(),
        text: z.string().trim().max(200).optional(),
      })
      .strict()
      .optional(),
  }),
  z.object({ kind: z.literal("webhook") }),
]) satisfies z.ZodType<RoutineTrigger>;

const baseTargetSchemas = [
  z.object({ kind: z.literal("channel"), channelId: z.string().min(1) }),
  z.object({ kind: z.literal("dm") }),
  z.object({ kind: z.literal("file") }),
  // A debate seats sectors (`sectorIds`, the Principal Agent sums it up); `agentIds` only on a routine made before.
  z
    .object({
      kind: z.literal("debate"),
      agentIds: z.array(z.string().min(1)).max(8).default([]),
      sectorIds: z.array(z.string().min(1)).min(1).max(8).optional(),
      roundLimit: z.number().int().min(1).max(10),
    })
    .refine((t) => t.agentIds.length > 0 !== (t.sectorIds !== undefined), {
      message: "A debate seats either sectors or (made before sectors) agents",
    }),
  z.object({ kind: z.literal("conversation") }),
] as const;

/** Path segments that would reach an object's prototype: never read, never written. */
export const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
/** A run input's field name. */
const INPUT_FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** One step of a path into the fire's payload: a key or an array index. */
const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
export const MAPPING_MAX_FIELDS = 50;
export const MAPPING_MAX_DEPTH = 12;

const safeName = (s: string) => !FORBIDDEN_SEGMENTS.has(s);
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const mappingPath = z
  .string()
  .max(400)
  .refine((path) => {
    const parts = path.split(".");
    return parts.length <= MAPPING_MAX_DEPTH && parts.every((p) => PATH_SEGMENT.test(p) && safeName(p));
  }, "Invalid input path");

export const processTargetSchema = z
  .object({
    kind: z.literal("process"),
    processId: z.string().min(1).max(80),
    // Checked on the raw object too: the record itself would drop an own `__proto__` key without a word.
    inputMapping: z
      .custom<Record<string, unknown>>(
        (raw) =>
          isPlainObject(raw) &&
          Object.keys(raw).length <= MAPPING_MAX_FIELDS &&
          Object.keys(raw).every(safeName),
        "Invalid input mapping",
      )
      .pipe(z.record(z.string().regex(INPUT_FIELD), mappingPath)),
  })
  .strict() satisfies z.ZodType<ProcessRoutineTarget>;

export const targetSchema = z.discriminatedUnion("kind", [
  ...baseTargetSchemas,
  processTargetSchema,
]) satisfies z.ZodType<RoutineTarget>;

/** A routine's target as it is stored and run (matches the widened contract union). */
export type StoredTarget = RoutineTarget;
export type StoredContent = RoutineContent;
export type StoredDraft = RoutineDraft;

export const storedTargetSchema = targetSchema;

const contractView = <T extends { target: StoredTarget }>(v: T): T => v;

/** Only one per routine (`nextFireAt` is its). */
export const isTimed = (t: RoutineTrigger): t is Extract<RoutineTrigger, { kind: "schedule" | "once" }> =>
  t.kind === "schedule" || t.kind === "once";

/**
 * A routine's triggers: at most one timed (schedule or "once"), one email (the mailbox's cursor) and one webhook
 * (the secret); events, any number (with different filters).
 */
export const triggersSchema = z
  .array(triggerSchema)
  .min(1)
  .max(8)
  .superRefine((list, ctx) => {
    const many = (pred: (t: RoutineTrigger) => boolean) => list.filter(pred).length > 1;
    if (many(isTimed)) ctx.addIssue({ code: "custom", message: "Only one schedule per routine" });
    if (many((t) => t.kind === "email"))
      ctx.addIssue({ code: "custom", message: "Only one inbox per routine" });
    if (many((t) => t.kind === "webhook"))
      ctx.addIssue({ code: "custom", message: "Only one webhook per routine" });
  });

/** The first saved trigger, read through its schema (the row is outside data for this code). */
export function triggerOf(row: Pick<RoutineRow, "id" | "trigger">): RoutineTrigger {
  const parsed = triggerSchema.safeParse(row.trigger);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid trigger`);
  return parsed.data;
}

export function triggersOf(row: Pick<RoutineRow, "id" | "trigger" | "extraTriggers">): RoutineTrigger[] {
  const parsed = z.array(triggerSchema).safeParse(row.extraTriggers ?? []);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid trigger`);
  return [triggerOf(row), ...parsed.data];
}

export function splitTriggers(list: RoutineTrigger[]): {
  trigger: Record<string, unknown>;
  extraTriggers: Record<string, unknown>[];
} {
  const [first, ...rest] = list;
  if (!first) throw new HttpError(400, "routine.no_trigger", "Give the routine a trigger");
  return { trigger: json(first), extraTriggers: rest.map(json) };
}

/** For a jsonb column (the column's type is generic). */
function json(value: object): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

export const timedTrigger = (list: RoutineTrigger[]) => list.find(isTimed) ?? null;
export const emailTrigger = (list: RoutineTrigger[]) =>
  list.find((t): t is Extract<RoutineTrigger, { kind: "email" }> => t.kind === "email") ?? null;
export const hasWebhook = (list: RoutineTrigger[]) => list.some((t) => t.kind === "webhook");

/** The saved target, read through its schema. */
export function targetOf(row: Pick<RoutineRow, "id" | "target">): RoutineTarget {
  const parsed = targetSchema.safeParse(row.target);
  if (!parsed.success) throw new Error(`routine ${row.id} has an invalid target`);
  return parsed.data;
}

/** Alias kept for callers within this module. */
export function storedTargetOf(row: Pick<RoutineRow, "id" | "target">): StoredTarget {
  return targetOf(row);
}

/**
 * The next scheduled execution (only a schedule and "once" have a time). `anchor` is the start of the series (the
 * routine's creation): without it, `count` and the hourly step would count again on every fire and the series
 * would never end.
 */
export function nextRunFor(trigger: RoutineTrigger, after: Date, anchor?: Date): Date | null {
  if (trigger.kind === "schedule") {
    const from = anchor ?? after;
    return (
      occurrences(seriesRule(trigger.rule, from), {
        from: new Date(after.getTime() + 1),
        limit: 1,
        anchor: from,
      })[0] ?? null
    );
  }
  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    return at > after ? at : null;
  }
  return null;
}

/**
 * The rule as the routine counts it: without `start`, the series begins at the instant of creation, and the
 * occurrence that falls exactly on it (hourly step, a rule without a fixed time) never runs, because the next time
 * is always after now. In RFC 5545 it counts in `count`; here `count` is the number of executions, so it stays out.
 */
export function seriesRule(rule: RecurrenceRule, anchor: Date): RecurrenceRule {
  if (!rule.count || rule.start) return rule;
  const first = occurrences(rule, { from: anchor, limit: 1, anchor })[0];
  return first?.getTime() === anchor.getTime() ? { ...rule, count: rule.count + 1 } : rule;
}

/** The start of the series (a rule with `start` uses its own): the last trigger change, or the creation. */
export const anchorOf = (row: Pick<RoutineRow, "createdAt" | "scheduleFrom">) =>
  row.scheduleFrom ?? row.createdAt;

export const nextRunOf = (list: RoutineTrigger[], after: Date, anchor: Date) => {
  const t = timedTrigger(list);
  return t ? nextRunFor(t, after, anchor) : null;
};

/**
 * The webhook's address. It carries only the public hook id, never the secret: the request proves itself with the
 * signature (webhook-signature.ts), which the hook's route checks.
 */
export function webhookUrl(deps: AppDeps, row: RoutineRow): string | null {
  return hasWebhook(triggersOf(row)) && row.hookId
    ? `${deps.config.publicUrl}/api/v1/hooks/routines/${row.hookId}`
    : null;
}

/**
 * The runs of a routine the person may see, beyond seeing the routine: each run follows the channel it was fired
 * for or answered in, which can differ from the routine's target now (the target moved from a private channel). A
 * run of a channel they don't read doesn't show at all, not its reply, its channel or when and how it went. A run
 * with no channel (a file's or a debate's) follows the routine's own visibility: the callers only reach here once
 * `canSeeRoutine` let the person in. Once an execution has its agent run, that run must also be one the person
 * reads (`readableRuns`), so the history, `running` and the estimate's `recent` all keep the same runs out.
 */
export function visibleRunsSql(
  db: Db,
  viewer: { workspaceId: string; userId: string },
  at: {
    channelId: SQL | typeof routineExecutions.channelId;
    runId: SQL | typeof routineExecutions.runId;
  } = routineExecutions,
): SQL {
  const readable = db.select({ id: runs.id }).from(runs).where(readableRuns(db, viewer));
  return sql`((${at.channelId} is null or ${at.channelId} in ${readableChannelsSql(viewer)}) and (${at.runId} is null or ${at.runId} in ${readable}))`;
}

type RecentFireRow = Pick<ExecutionRow, "id" | "routineId" | "at" | "status">;

/** The latest executions up to now (a "skip this one" marked for later hasn't happened yet). */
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

/** The routines with a run in progress the person sees: a run in a channel they can't read doesn't show as running. */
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

export const contentOf = (row: RoutineRow): StoredContent => ({
  name: row.name,
  prompt: row.prompt,
  agentId: row.agentId,
  target: storedTargetOf(row),
  triggers: triggersOf(row),
  policy: policyOf(row),
});

/** The saved draft; one that fails its schemas reads as none. */
export function draftOf(row: Pick<RoutineRow, "draft">): StoredDraft | null {
  const d = row.draft as Partial<StoredDraft> | null;
  if (!d) return null;
  const triggers = triggersSchema.safeParse(d.triggers);
  const target = storedTargetSchema.safeParse(d.target);
  if (!triggers.success || !target.success || typeof d.prompt !== "string") return null;
  return {
    name: String(d.name ?? ""),
    prompt: d.prompt,
    agentId: typeof d.agentId === "string" && d.agentId !== "" ? d.agentId : null,
    target: target.data,
    triggers: triggers.data,
    policy: policyOf({ policy: (d.policy ?? {}) as Record<string, unknown> }),
    baseVersion: Number(d.baseVersion ?? 0),
    revision: String(d.revision ?? ""),
    updatedBy: String(d.updatedBy ?? ""),
    updatedAt: String(d.updatedAt ?? ""),
  };
}

/**
 * Who changes, runs and holds the secret of the routine (and sees its draft and its test runs), among those who see
 * it: an admin, or its creator, who for a routine in a sector must still lead it (`leadsSector`, which
 * `editsRoutine` reads). It runs as its creator, so another lead never puts their text in the creator's name, and a
 * creator demoted or taken out of the sector no longer operates it.
 */
export const canEditRoutine = (
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  leadsSector = false,
) => can(me.role, "configure") || (row.createdBy === me.userId && (!row.sectorId || leadsSector));

/** `canEditRoutine`, with whether the person leads the routine's sector read from the database. */
export async function editsRoutine(
  db: Db,
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
): Promise<boolean> {
  if (can(me.role, "configure") || !row.sectorId || row.createdBy !== me.userId)
    return canEditRoutine(me, row);
  return canEditRoutine(me, row, (await sectorRole(db, me.workspaceId, row.sectorId, me.userId)) === "lead");
}

/**
 * Who stops the routine (turns it off or deletes it), among those who see it: whoever changes it, its creator
 * always (demoted or out of the sector, they can still stop what runs in their name), and any lead of its sector.
 */
export async function stopsRoutine(
  db: Db,
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
): Promise<boolean> {
  if (can(me.role, "configure") || row.createdBy === me.userId) return true;
  return !!row.sectorId && (await sectorRole(db, me.workspaceId, row.sectorId, me.userId)) === "lead";
}

/** Preloaded channel readability and sector roles for batching routine ACL checks in O(1) queries. */
export interface RoutineAccess {
  readableChannels: ReadonlySet<string>;
  sectorRoles: ReadonlyMap<string, SectorMemberRole>;
}

const EMPTY_ROUTINE_ACCESS: RoutineAccess = {
  readableChannels: new Set(),
  sectorRoles: new Map(),
};

export interface RoutineAccessSubject {
  row: Pick<RoutineRow, "createdBy" | "sectorId">;
  targets: readonly StoredTarget[];
}

/**
 * Preloads channel readability and sector membership roles for a batch of routines (and any targets to check,
 * such as published targets, draft targets, or version targets) in at most 2 queries.
 */
export async function loadRoutineAccess(
  db: Db,
  me: WorkspaceMember,
  subjects: readonly RoutineAccessSubject[],
): Promise<RoutineAccess> {
  const channelIds = new Set<string>();
  const sectorIds = new Set<string>();
  const configures = can(me.role, "configure");
  for (const { row, targets } of subjects) {
    if (!configures && row.sectorId) sectorIds.add(row.sectorId);
    if (row.createdBy !== me.userId) {
      for (const target of targets) {
        if (target.kind === "channel") channelIds.add(target.channelId);
      }
    }
  }
  const [channelRows, sectorRows] = await Promise.all([
    channelIds.size
      ? db
          .select({ id: channels.id })
          .from(channels)
          .where(
            and(
              eq(channels.workspaceId, me.workspaceId),
              inArray(channels.id, [...channelIds]),
              or(
                and(eq(channels.kind, "channel"), eq(channels.visibility, "public")),
                sql`${channels.id} in (
                  select ${channelMemberships.channelId} from ${channelMemberships}
                  where ${channelMemberships.memberType} = 'person' and ${channelMemberships.memberId} = ${me.userId}
                )`,
              ),
            ),
          )
      : Promise.resolve([]),
    sectorIds.size
      ? db
          .select({ sectorId: sectorMembers.sectorId, role: sectorMembers.role })
          .from(sectorMembers)
          .where(
            and(
              eq(sectorMembers.workspaceId, me.workspaceId),
              eq(sectorMembers.userId, me.userId),
              inArray(sectorMembers.sectorId, [...sectorIds]),
            ),
          )
      : Promise.resolve([]),
  ]);
  return {
    readableChannels: new Set(channelRows.map((c) => c.id)),
    sectorRoles: new Map(sectorRows.map((s) => [s.sectorId, s.role])),
  };
}

/** `editsRoutine`, evaluated synchronously against preloaded `RoutineAccess`. */
export function editsRoutineWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  access: RoutineAccess,
): boolean {
  return canEditRoutine(me, row, !!row.sectorId && access.sectorRoles.get(row.sectorId) === "lead");
}

/** `canSeeRoutine`, evaluated synchronously against preloaded `RoutineAccess`. */
export function canSeeRoutineWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  target: StoredTarget,
  access: RoutineAccess,
): boolean {
  const inSector = !!row.sectorId && access.sectorRoles.has(row.sectorId);
  if (
    row.createdBy === me.userId &&
    (!row.sectorId || target.kind !== "process" || can(me.role, "configure") || inSector)
  )
    return true;
  if (target.kind === "process") return can(me.role, "configure") || inSector;
  if (target.kind === "channel") return access.readableChannels.has(target.channelId);
  return target.kind === "file" || target.kind === "debate";
}

/** `readsContent`, evaluated synchronously against preloaded `RoutineAccess`. */
export function readsContentWithAccess(
  me: WorkspaceMember,
  row: Pick<RoutineRow, "createdBy" | "sectorId">,
  target: StoredTarget,
  access: RoutineAccess,
): boolean {
  return editsRoutineWithAccess(me, row, access) && canSeeRoutineWithAccess(me, row, target, access);
}

/**
 * The routines as the person sees them: their recent runs only as far as `visibleRunsSql` lets, and the draft only
 * for whoever may change the routine.
 */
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

const iso = (d: Date | null) => d?.toISOString() ?? null;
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

interface Outcome {
  status: "ok" | "silent" | "failed" | "skipped";
  /** Why it was skipped or failed; decides whether the failure gets a retry (`RETRYABLE`). */
  reason?: string | null;
  summary: string | null;
  summaryKey: string | null;
  summaryVars?: Record<string, string | number>;
  channelId?: string | null;
  threadId?: string | null;
  messageId?: string | null;
  runId?: string | null;
  /** A test run: the writes the execution would do. */
  wouldDo?: RoutineWouldDo[];
}

/**
 * A process launch checked and built inside the execution, still to be sent to the motor (`sendLaunch`). The motor
 * may start a DBOS workflow, which DBOS refuses inside a step, so the routine's workflow sends it from its body.
 */
interface PendingLaunch {
  launch: ProcessLaunchInput;
  missing: string[];
}

/** What `execute` hands back: the run's outcome, or a process launch still to send. */
type Executed = Outcome | PendingLaunch;

const fail = (
  summaryKey: string,
  summary: string,
  reason: string,
  params?: Record<string, string | number>,
): Outcome => ({
  status: "failed",
  reason,
  summary,
  summaryKey,
  ...(params ? { summaryVars: params } : {}),
});

/**
 * Failures worth another attempt: the model or the network, the agent busy in the conversation, a server error, a
 * stop in the middle and the agent out of the channel (someone may put it back; an attempt that fails before the
 * model costs nothing). An archived agent, a deleted channel, the personal plan, a person's "stop" and the caps
 * (spend, turns, time) don't get better by trying again.
 */
const RETRYABLE = new Set(["model", "busy", "error", "interrupted", "agent_not_in_channel"]);
/** The wait before attempt n+1: 1 min, 4 min, 16 min... */
export const RETRY_BASE_MS = 60_000;
export const retryDelayMs = (attempt: number) => RETRY_BASE_MS * 4 ** (attempt - 1);
/** "Once" recovers a missed time up to 7 days; older than that becomes `missed`. */
export const CATCH_UP_MAX_MS = 7 * 24 * 60 * 60_000;
/** Slack over the time cap before an execution counts as interrupted (the server fell in the middle). */
export const STALE_GRACE_MS = 5 * 60_000;
/** A lock and an execution saved without a deadline (before this version) were worth 30 min. */
const LEGACY_LOCK_MS = 30 * 60_000;
/** A `pending` record stopped for longer than this: the process fell before it began. */
export const PENDING_STALE_MS = 2 * 60_000;

/**
 * The trigger's context pasted into the request. `untrusted` says where the outside part came from (email,
 * webhook): the run that reads the request raises flag A with that source.
 */
export interface RoutineContext {
  text: string;
  untrusted?: string;
  /** The channel the text comes from: checked again when the run starts, since the target may have changed. */
  channelId?: string;
  /** The sector the event came from: checked again when the run starts, since the creator may have left it. */
  sectorId?: string;
  /** The project-scoped issue the event came from: revalidated when the run starts. */
  issueId?: string;
  /**
   * The fire's structured payload (`event`, `webhook`, a test's sample), within FIRE_DATA_CHARS: what a process
   * target's `inputMapping` reads (`fireRoot`).
   */
  data?: Record<string, unknown>;
}

/**
 * Ceiling of what comes from outside with the request (the webhook's body, an email, an event). The webhook
 * already rejects more than 10 thousand bytes and the email cuts the text at 4 thousand, but a header and an event
 * had no limit. With the ceiling, the routine's cost estimate (estimates.ts) stays an upper bound.
 */
export const ROUTINE_CONTEXT_CHARS = 12_000;
const CONTEXT_SEPARATOR = "\n\n---\n";

/** Triggers that bring outside content into the request. */
export const carriesContext = (trigger: RoutineTrigger) =>
  trigger.kind === "webhook" || trigger.kind === "email" || trigger.kind === "event";

/** How many characters the request can gain from the outside content, at most (the largest of its triggers). */
export const contextChars = (triggers: RoutineTrigger[]) =>
  triggers.some(carriesContext) ? ROUTINE_CONTEXT_CHARS + CONTEXT_SEPARATOR.length : 0;

const emailBindingSchema = z.object({
  version: z.number().int(),
  agentId: z.string().min(1),
  sectorId: z.string().nullable(),
  accountId: z.string().min(1),
  folder: z.string().min(1),
  target: z.string().min(1),
});
type EmailBinding = z.infer<typeof emailBindingSchema>;

function parseEmailKeyBinding(key: string | null | undefined): { accountId: string; folder: string } | null {
  if (!key?.startsWith("email:")) return null;
  const parts = key.split(":");
  const accountId = parts[1];
  if (!accountId || !parts[2]) return null;
  try {
    const folder = decodeURIComponent(parts[2]);
    return folder ? { accountId, folder } : null;
  } catch {
    return null;
  }
}

function buildEmailBinding(routine: RoutineRow, key: string | null | undefined): string {
  let bound = parseEmailKeyBinding(key);
  if (!bound && !key?.startsWith("email:")) {
    const emailTriggers = triggersOf(routine).filter((t) => t.kind === "email");
    const only = emailTriggers[0];
    if (emailTriggers.length === 1 && only) {
      bound = { accountId: only.accountId, folder: only.folder };
    }
  }
  if (!bound || !routine.agentId) return "";
  return JSON.stringify({
    version: routine.version,
    agentId: routine.agentId,
    sectorId: routine.sectorId,
    accountId: bound.accountId,
    folder: bound.folder,
    target: canonicalJson(storedTargetOf(routine)),
  } satisfies EmailBinding);
}

/** Routine binding snapshot checked atomically inside the fire transaction to prevent TOCTOU redirection. */
export interface FireSnapshot {
  version: number;
  active?: boolean;
  agentId: string | null;
  sectorId: string | null;
  target: unknown;
  trigger: unknown;
  extraTriggers: unknown;
  policy: unknown;
}

/** A fire: what fired it, the dedupe key and the scheduled time (schedule and "once"). */
export interface Fire {
  trigger: RoutineRunTrigger;
  /** The fire's key (event id, `webhook-id`, email UID, client key). */
  key?: string | null;
  scheduledFor?: Date | null;
  context?: RoutineContext;
  params?: Record<string, string | number>;
  replayOf?: string;
  /** When set, `fireRoutine` locks the routine row and aborts without inserting if any field changed. */
  expectSnapshot?: FireSnapshot;
  /** Extra authorization check run inside the same transaction that inserts the execution row. */
  verifyInTx?: (tx: Tx, routine: RoutineRow) => Promise<boolean>;
}

/**
 * Records the fire before running: a `pending` row in `routine_executions`, unique per (routine, scheduled time) and
 * per (routine, key). A second fire with the same time or the same key writes nothing and comes back `duplicate`
 * with the row that exists. The context is cut to ROUTINE_CONTEXT_CHARS here, before it is saved.
 */
async function registerFireChecked(
  deps: AppDeps,
  routineId: string,
  fire: Fire,
): Promise<
  | { run: ExecutionRow; duplicate: false }
  | { run: ExecutionRow | null; duplicate: true }
  | { run: null; duplicate: false; aborted: true }
> {
  const { db } = deps;
  if (fire.expectSnapshot || fire.verifyInTx) {
    const snap = fire.expectSnapshot;
    const outcome = await db.transaction(async (tx) => {
      const [routine] = await tx
        .select()
        .from(routines)
        .where(
          and(
            eq(routines.id, routineId),
            snap ? eq(routines.version, snap.version) : undefined,
            snap && snap.active !== undefined ? eq(routines.active, snap.active) : undefined,
            snap
              ? snap.agentId === null
                ? isNull(routines.agentId)
                : eq(routines.agentId, snap.agentId)
              : undefined,
            snap
              ? snap.sectorId === null
                ? isNull(routines.sectorId)
                : eq(routines.sectorId, snap.sectorId)
              : undefined,
            snap ? sql`${routines.target} = ${JSON.stringify(snap.target)}::jsonb` : undefined,
            snap ? sql`${routines.trigger} = ${JSON.stringify(snap.trigger)}::jsonb` : undefined,
            snap ? sql`${routines.extraTriggers} = ${JSON.stringify(snap.extraTriggers)}::jsonb` : undefined,
            snap ? sql`${routines.policy} = ${JSON.stringify(snap.policy)}::jsonb` : undefined,
          ),
        )
        .for("no key update");
      if (!routine) return { aborted: true as const };
      if (fire.verifyInTx && !(await fire.verifyInTx(tx, routine))) return { aborted: true as const };
      const channelId = await fireChannel(tx, routine, fire, { inTx: true });
      const emailBinding = fire.trigger === "email" ? buildEmailBinding(routine, fire.key) : undefined;
      const run = await insertFire(tx, deps.now(), routineId, fire, channelId, routine.version, emailBinding);
      if (run) return { aborted: false as const, run, duplicate: false as const };
      const [existing] = await tx
        .select()
        .from(routineExecutions)
        .where(
          and(
            eq(routineExecutions.routineId, routineId),
            fire.scheduledFor
              ? eq(routineExecutions.scheduledFor, fire.scheduledFor)
              : eq(routineExecutions.dedupeKey, fire.key ?? ""),
          ),
        );
      return { aborted: false as const, run: existing ?? null, duplicate: true as const };
    });
    if (outcome.aborted) return { run: null, duplicate: false, aborted: true };
    return outcome.duplicate ? { run: outcome.run, duplicate: true } : { run: outcome.run, duplicate: false };
  }
  const [routine] = await db.select().from(routines).where(eq(routines.id, routineId));
  const channelId = routine ? await fireChannel(db, routine, fire) : null;
  const emailBinding = routine && fire.trigger === "email" ? buildEmailBinding(routine, fire.key) : undefined;
  const run = await insertFire(db, deps.now(), routineId, fire, channelId, routine?.version, emailBinding);
  if (run) return { run, duplicate: false };
  const [existing] = await db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        fire.scheduledFor
          ? eq(routineExecutions.scheduledFor, fire.scheduledFor)
          : eq(routineExecutions.dedupeKey, fire.key ?? ""),
      ),
    );
  return { run: existing ?? null, duplicate: true };
}

export async function registerFire(
  deps: AppDeps,
  routineId: string,
  fire: Fire,
): Promise<{ run: ExecutionRow; duplicate: false } | { run: ExecutionRow | null; duplicate: true }> {
  const reg = await registerFireChecked(deps, routineId, fire);
  if ("aborted" in reg) throw new HttpError(409, "action.changed_since", "The routine changed before firing");
  return reg;
}

/**
 * The channel a fire answers in, as the routine's target says now: the run keeps it from the start, so a run that
 * ends early, or a skipped one, stays with that channel's readers after the target moves (`visibleRunsSql`). A DM
 * routine's run is in its creator's DM with the agent; a file or a debate has none. A test run answers in the
 * tester's DM with the agent of the content it tests (the target channel sees nothing of it).
 */
async function fireChannel(
  db: Db | Tx,
  published: RoutineRow,
  fire?: Pick<Fire, "trigger" | "params">,
  { open = true, inTx = false }: { open?: boolean; inTx?: boolean } = {},
): Promise<string | null> {
  const test = fire?.trigger === "test";
  const tested = test ? fire?.params?.content : undefined;
  const row = typeof tested === "string" ? withContent(published, tested) : published;
  const target = storedTargetOf(row);
  // A process run has no conversation: the run follows the routine's own visibility.
  if (target.kind === "process") return null;
  if (target.kind === "channel" && !test) return target.channelId;
  // Only a process routine runs without an agent, and it has no conversation (above).
  const agentId = row.agentId;
  if (
    agentId &&
    (test || target.kind === "dm" || target.kind === "conversation" || target.kind === "channel")
  ) {
    const dm = {
      workspaceId: row.workspaceId,
      userId: test ? testerOf(row, fire?.params) : row.createdBy,
      other: { type: "agent" as const, id: agentId },
    };
    // An archived agent's fire fails (`agent_gone`): it keeps a DM that exists and doesn't open a new one.
    const [agent] = await db
      .select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!open || !agent || agent.archivedAt) return existingDm(db, dm);
    return inTx ? openDmTx(db as Tx, dm) : openDm(db as Db, dm);
  }
  return null;
}

/** The `pending` row of a fire, or null when one with the same time or key exists (in the caller's transaction). */
async function insertFire(
  db: Db | Tx,
  at: Date,
  routineId: string,
  fire: Fire,
  channelId: string | null,
  version?: number | null,
  emailBinding?: string,
): Promise<ExecutionRow | null> {
  const payload = fire.context
    ? { ...fire.context, text: fire.context.text.slice(0, ROUTINE_CONTEXT_CHARS) }
    : null;
  const summaryVars =
    emailBinding !== undefined ? { ...(fire.params ?? {}), emailBinding } : (fire.params ?? null);
  const [run] = await db
    .insert(routineExecutions)
    .values({
      id: newId("rrun"),
      routineId,
      at,
      status: "pending",
      trigger: fire.trigger,
      scheduledFor: fire.scheduledFor ?? null,
      dedupeKey: fire.key ?? null,
      payload,
      summaryVars,
      replayOf: fire.replayOf ?? null,
      channelId,
      version: version ?? null,
    })
    .onConflictDoNothing()
    .returning();
  return run ?? null;
}

/** Reason of an execution a person skipped ahead of time. */
export const USER_SKIP = "user";

/** Whether the active routine runs at that time (its schedule or its one-off time, wherever the trigger sits). */
export function runsAt(row: RoutineRow, at: Date): boolean {
  if (!row.active) return false;
  const trigger = timedTrigger(triggersOf(row));
  if (!trigger) return false;
  if (trigger.kind === "once") return Date.parse(trigger.at) === at.getTime();
  const anchor = anchorOf(row);
  const [hit] = occurrences(seriesRule(trigger.rule, anchor), {
    from: at,
    to: new Date(at.getTime() + 1),
    anchor,
    limit: 1,
  });
  return hit?.getTime() === at.getTime();
}

/**
 * "Skip this one": records that time's execution as `skipped` before it comes. The scheduler records the planned
 * time under a key unique per routine, so it finds the row and doesn't run. The row's `at` is the time itself:
 * until then it shows neither in the history nor as the latest run. It carries the channel the run would answer in,
 * so the history keeps it with that channel's readers. Skipping again changes nothing; a time that already has an
 * execution recorded (queue, retry) gives 409.
 */
export async function skipRun(deps: AppDeps, row: RoutineRow, at: Date, by: string) {
  const trigger = timedTrigger(triggersOf(row));
  // A run that won't happen doesn't open a conversation: only one that exists keeps it.
  const channelId = await fireChannel(deps.db, row, undefined, { open: false });
  // Checked right before the write: the time may have come while the request waited (a lock, the line above).
  if (at <= deps.now()) throw new HttpError(400, "routine.skip_past", "That time has already passed");
  await deps.db
    .insert(routineExecutions)
    .values({
      id: newId("rrun"),
      routineId: row.id,
      at,
      status: "skipped",
      trigger: trigger?.kind === "once" ? "once" : "schedule",
      scheduledFor: at,
      reason: USER_SKIP,
      summary: `Skipped by ${by}`,
      summaryKey: "routines.run.userSkipped",
      summaryVars: { name: by },
      finishedAt: at,
      channelId,
    })
    .onConflictDoNothing();
  const [slot] = await deps.db
    .select({ status: routineExecutions.status, reason: routineExecutions.reason })
    .from(routineExecutions)
    .where(and(eq(routineExecutions.routineId, row.id), eq(routineExecutions.scheduledFor, at)));
  if (slot?.status !== "skipped" || slot.reason !== USER_SKIP)
    throw new HttpError(409, "routine.skip_taken", "That run is already registered");
}

/**
 * Undoes "skip this one" (or every skip marked, without `at`) while the time hasn't come: after it the scheduler has
 * passed and the row is history.
 */
export async function unskipRuns(deps: AppDeps, routineId: string, at?: Date): Promise<number> {
  const gone = await deps.db
    .delete(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        eq(routineExecutions.status, "skipped"),
        eq(routineExecutions.reason, USER_SKIP),
        gt(routineExecutions.scheduledFor, deps.now()),
        at ? eq(routineExecutions.scheduledFor, at) : undefined,
      ),
    )
    .returning({ id: routineExecutions.id });
  return gone.length;
}

/** Records and runs (waits for the end). For whoever needs the result: email, tests. */
export async function fireRoutine(deps: AppDeps, routineId: string, fire: Fire) {
  const reg = await registerFireChecked(deps, routineId, fire);
  if ("aborted" in reg) return { run: null, duplicate: false as const, aborted: true as const };
  if (reg.duplicate) return reg;
  return { run: await startRoutineRun(deps, reg.run), duplicate: false as const };
}

/** Writes to the execution; with `from`, only if it is still in one of those statuses. */
async function updateRun(
  deps: AppDeps,
  id: string,
  set: Partial<ExecutionRow>,
  from?: ExecutionRow["status"][],
): Promise<ExecutionRow | null> {
  const [row] = await deps.db
    .update(routineExecutions)
    .set(set)
    .where(and(eq(routineExecutions.id, id), from ? inArray(routineExecutions.status, from) : undefined))
    .returning();
  return row ?? null;
}

/**
 * The owner of a recorded execution: whoever marks `notBefore` first takes it. Whoever recorded it marks it at once;
 * the queue's sweep only takes the one nobody marked for `PENDING_STALE_MS` (the owner fell), and two sweeps at
 * the same time don't take the same one (one conditional UPDATE).
 */
async function own(deps: AppDeps, run: ExecutionRow): Promise<ExecutionRow | null> {
  const now = deps.now();
  const [row] = await deps.db
    .update(routineExecutions)
    .set({ notBefore: now })
    .where(
      and(
        eq(routineExecutions.id, run.id),
        eq(routineExecutions.status, "pending"),
        or(
          isNull(routineExecutions.notBefore),
          lt(routineExecutions.notBefore, new Date(now.getTime() - PENDING_STALE_MS)),
        ),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * The routine's lock: one execution at a time (one conditional UPDATE). A lock past its holder's deadline and the
 * slack (the server fell) counts as free. The deadline is the time cap as of when the execution began.
 */
async function claim(
  deps: AppDeps,
  row: RoutineRow,
  policy: RoutinePolicy,
  test: boolean,
): Promise<{ at: Date; until: Date } | null> {
  const at = deps.now();
  const until = new Date(at.getTime() + policy.maxMinutes * 60_000);
  // A test doesn't hold the routine: "skip if already running" counts real runs only, so none is lost to a test.
  if (test) return { at, until };
  const expired = new Date(at.getTime() - STALE_GRACE_MS);
  const [claimed] = await deps.db
    .update(routines)
    .set({ runningSince: at, runningUntil: until })
    .where(
      and(
        eq(routines.id, row.id),
        or(
          isNull(routines.runningSince),
          lt(routines.runningUntil, expired),
          // A lock from before the saved deadline: it was worth 30 min.
          and(
            isNull(routines.runningUntil),
            lt(routines.runningSince, new Date(expired.getTime() - LEGACY_LOCK_MS)),
          ),
        ),
      ),
    )
    .returning({ id: routines.id });
  return claimed ? { at, until } : null;
}

/** Deterministic DBOS workflow ID for a routine execution (`rtn:<id>` or `rtn:<id>:f<N>`). */
export const routineWorkflowId = (executionId: string, fork = 0) =>
  fork ? `rtn:${executionId}:f${fork}` : `rtn:${executionId}`;

/**
 * DBOS workflow for one routine execution (rule 2 in durable.ts): fixed three-step shape
 * (`claim` -> `execute` -> `complete`); all table reads and writes happen inside `DBOS.runStep`, while
 * child workflow launches (opening a debate workflow or starting the next queued routine execution)
 * happen strictly in the workflow body outside any step.
 */
async function routineWorkflowFn(executionId: string): Promise<string> {
  return trackDurableWorkflow(async () => {
    const claimed = await DBOS.runStep(() => stepClaimRoutine(getDurableDeps(), executionId), {
      name: "routine_claim",
    });
    if (!claimed.run) return claimed.status;
    const executed = await DBOS.runStep(() => stepExecuteRoutine(getDurableDeps(), executionId), {
      name: "routine_execute",
    });
    if (!executed) return "already_finished";
    // The motor may start the process run's own workflow, which DBOS refuses inside a step: the launch checked
    // and built in `routine_execute` goes out from here. A replay after a fall sends it again with the same
    // dedupe key, and the motor answers with the run it already started.
    const outcome = "launch" in executed ? await sendLaunch(getDurableDeps(), executed) : executed;
    const debateId =
      outcome.status === "ok" && typeof outcome.summaryVars?.debateId === "string"
        ? outcome.summaryVars.debateId
        : null;
    if (debateId && !isDurableStopping()) {
      // Launch the debate workflow directly from the workflow body (never inside a step) and do NOT
      // call `handle.getResult()` without awaiting it: an unawaited `getResult()` on a child handle
      // races `recordOperationResult` against `routineWorkflowFn` completion.
      await DBOS.startWorkflow(registerDebateWorkflow(), {
        workflowID: debateWorkflowId(debateId),
      })(debateId);
    }
    const completed = await DBOS.runStep(() => stepCompleteRoutine(getDurableDeps(), executionId, outcome), {
      name: "routine_complete",
    });
    if (completed.nextExecutionId && completed.nextWorkflowId && !isDurableStopping()) {
      await DBOS.startWorkflow(registerRoutineWorkflow(), {
        workflowID: completed.nextWorkflowId,
      })(completed.nextExecutionId);
    }
    return completed.status;
  });
}

let registeredRoutineWorkflow: ((executionId: string) => Promise<string>) | null = null;
export function registerRoutineWorkflow() {
  registeredRoutineWorkflow ??= DBOS.registerWorkflow(routineWorkflowFn, { name: "routine" });
  return registeredRoutineWorkflow;
}

const recordedFileSchema = z.object({ fileId: z.string(), title: z.string(), runId: z.string() });

function applyRoutineContent(row: RoutineRow, content: StoredContent, version: number): RoutineRow {
  return {
    ...row,
    name: content.name,
    prompt: content.prompt,
    agentId: content.agentId,
    target: json(content.target),
    ...splitTriggers(content.triggers),
    policy: json(content.policy),
    version,
  };
}

/**
 * Loads the execution along with the exact routine definition selected at `routine_claim`:
 * - Test runs with a draft snapshot preserve `summaryVars.content`.
 * - Published runs whose routine was later edited reload the claimed historical version from `routine_versions`.
 */
async function loadRunningContext(deps: AppDeps, executionId: string) {
  const [run] = await deps.db.select().from(routineExecutions).where(eq(routineExecutions.id, executionId));
  if (!run) return null;
  const [fresh] = await deps.db.select().from(routines).where(eq(routines.id, run.routineId));
  if (!fresh) return null;
  const vars = run.trigger === "test" ? run.summaryVars : null;
  let routine = fresh;
  if (typeof vars?.content === "string") {
    routine = withContent(fresh, vars.content);
  } else if (run.version !== null && run.version !== fresh.version) {
    const [hist] = await deps.db
      .select()
      .from(routineVersions)
      .where(and(eq(routineVersions.routineId, fresh.id), eq(routineVersions.n, run.version)));
    if (hist) {
      routine = applyRoutineContent(fresh, versionContent(hist.content, fresh.id), run.version);
    }
  }
  return { run, routine, policy: policyOf(routine) };
}

async function markRoutineHandoff(deps: AppDeps, executionId: string): Promise<boolean> {
  const [updated] = await deps.db
    .update(routineExecutions)
    .set({ durableHandoffAt: deps.now() })
    .where(
      and(
        eq(routineExecutions.id, executionId),
        inArray(routineExecutions.status, ["pending", "queued", "running"]),
      ),
    )
    .returning({ id: routineExecutions.id });
  return !!updated;
}

async function clearRoutineHandoff(db: Db, executionId: string): Promise<void> {
  await db
    .update(routineExecutions)
    .set({ durableHandoffAt: null })
    .where(and(eq(routineExecutions.id, executionId), isNotNull(routineExecutions.durableHandoffAt)));
}

const HANDOFF_PAGE_SIZE = 50;

/**
 * Resumes routine executions whose old-version DBOS workflow was cancelled during a version upgrade
 * right before the replacement workflow started. Called on boot after DBOS launches; `drainQueues`
 * also sweeps these markers on every tick. Keyset-paginates all marked rows so large upgrades never
 * leave overflow executions stranded.
 */
export async function resumeRoutineHandoffs(deps: AppDeps): Promise<number> {
  if (!canUseDurable(deps) || isDurableStopping()) return 0;
  const activeVersion = durableVersion();
  if (!activeVersion) return 0;
  const { active } = await partitionPendingWorkflows("rtn:", activeVersion);
  let resumed = 0;
  let cursor: string | null = null;
  for (;;) {
    if (isDurableStopping()) break;
    const page = await deps.db
      .select()
      .from(routineExecutions)
      .where(
        cursor
          ? and(isNotNull(routineExecutions.durableHandoffAt), gt(routineExecutions.id, cursor))
          : isNotNull(routineExecutions.durableHandoffAt),
      )
      .orderBy(asc(routineExecutions.id))
      .limit(HANDOFF_PAGE_SIZE);
    if (page.length === 0) break;
    for (const row of page) {
      cursor = row.id;
      if (isDurableStopping()) break;
      if (row.status !== "pending" && row.status !== "queued" && row.status !== "running") {
        await clearRoutineHandoff(deps.db, row.id);
        continue;
      }
      if (active.has(row.id)) {
        await clearRoutineHandoff(deps.db, row.id);
        continue;
      }
      deps.runtime.track(startRoutineRun(deps, row), "routine.version_handoff");
      resumed++;
    }
    if (page.length < HANDOFF_PAGE_SIZE) break;
  }
  return resumed;
}

async function stepClaimRoutine(
  deps: AppDeps,
  executionId: string,
): Promise<{ run: boolean; status: string }> {
  const [current] = await deps.db
    .select()
    .from(routineExecutions)
    .where(eq(routineExecutions.id, executionId));
  if (!current) return { run: false, status: "missing" };
  if (current.durableHandoffAt !== null) {
    await clearRoutineHandoff(deps.db, executionId);
  }
  // Recovery re-entry path: a persisted `running` execution already claimed by this workflow continues into execute.
  if (current.status === "running") return { run: true, status: "running" };
  if (current.status !== "pending" && current.status !== "queued") {
    return { run: false, status: current.status };
  }
  const claimed = await claimRoutineExecution(deps, current);
  if (claimed.kind === "claimed" && claimed.running) return { run: true, status: "running" };
  return { run: false, status: claimed.kind === "skipped" ? claimed.row.status : current.status };
}

async function stepExecuteRoutine(deps: AppDeps, executionId: string): Promise<Executed | null> {
  const loaded = await loadRunningContext(deps, executionId);
  if (loaded?.run.status !== "running") return null;
  try {
    return await execute(deps, loaded.routine, loaded.run, loaded.policy, { deferDebateAdvance: true });
  } catch (err) {
    log.error("routine.failed", { routineId: loaded.routine.id, err });
    return fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
}

async function stepCompleteRoutine(
  deps: AppDeps,
  executionId: string,
  outcome: Outcome,
): Promise<{ status: string; nextExecutionId: string | null; nextWorkflowId: string | null }> {
  const loaded = await loadRunningContext(deps, executionId);
  if (!loaded) return { status: "missing", nextExecutionId: null, nextWorkflowId: null };
  const done = (await completeRun(deps, loaded.routine, loaded.policy, loaded.run, outcome)) ?? loaded.run;
  const [next] = await deps.db
    .select({ id: routineExecutions.id })
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, loaded.routine.id),
        eq(routineExecutions.status, "queued"),
        lte(routineExecutions.notBefore, deps.now()),
      ),
    )
    .orderBy(asc(routineExecutions.notBefore), asc(routineExecutions.at))
    .limit(1);
  if (!next) return { status: done.status, nextExecutionId: null, nextWorkflowId: null };
  // A queued execution (`overlap: "queue"`) typically already ran its base workflow `rtn:<id>` to
  // `SUCCESS` when `stepClaimRoutine` parked it as `queued`. Compute a fresh fork ID when the latest
  // workflow already terminated so launching it from the workflow body executes immediately.
  const baseId = routineWorkflowId(next.id);
  const latest = await findLatestWorkflow(baseId);
  let nextWorkflowId: string | null = baseId;
  if (latest) {
    if (latest.status === "PENDING" || latest.status === "ENQUEUED") {
      if (latest.applicationVersion === durableVersion()) {
        nextWorkflowId = null;
      } else {
        const handoffActive = await markRoutineHandoff(deps, next.id);
        await DBOS.cancelWorkflow(latest.workflowID);
        nextWorkflowId = handoffActive ? routineWorkflowId(next.id, latest.fork + 1) : null;
      }
    } else {
      nextWorkflowId = routineWorkflowId(next.id, latest.fork + 1);
    }
  }
  return {
    status: done.status,
    nextExecutionId: nextWorkflowId ? next.id : null,
    nextWorkflowId,
  };
}

/**
 * Claims a `pending` or `queued` execution for running (owning `notBefore`, locking the routine row
 * `FOR NO KEY UPDATE`, checking pause/overlap, and transitioning the execution row to `running`).
 */
async function claimRoutineExecution(deps: AppDeps, registered: ExecutionRow) {
  const { db } = deps;
  const [before] = await db.select().from(routines).where(eq(routines.id, registered.routineId));
  if (!before) return { kind: "gone" as const, row: registered };
  let run = registered;
  if (run.status === "pending") {
    const owned = await own(deps, run);
    if (!owned) return { kind: "gone" as const, row: run };
    run = owned;
  }
  const mine = run;
  // The definition the execution runs with is read under the routine's row lock, in the transaction that claims
  // it: an edit or a pause committed before this point is seen, and one that comes later waits for the claim. Read
  // before the transaction, a concurrent edit or pause could run the fire with the old definition. FOR NO KEY
  // UPDATE: an execution inserted at the same time (its foreign key takes KEY SHARE on this row) doesn't wait.
  const decided = await db.transaction(async (tx) => {
    const scoped = { ...deps, db: tx };
    const [fresh] = await tx
      .select()
      .from(routines)
      .where(eq(routines.id, mine.routineId))
      .for("no key update");
    if (!fresh) return { kind: "gone" as const };
    // A test runs the content (draft or published) and version chosen when it was asked; everything else, the
    // published version.
    const vars = mine.trigger === "test" ? mine.summaryVars : null;
    const definition = typeof vars?.content === "string" ? withContent(fresh, vars.content) : fresh;
    const version = typeof vars?.version === "number" ? vars.version : fresh.version;
    // Reject an email fire (or any retry originating from one) if its bound routine/agent/mailbox changed.
    const retryRoot =
      mine.trigger === "retry" && mine.retryOf
        ? (
            await tx
              .select({
                trigger: routineExecutions.trigger,
                summaryVars: routineExecutions.summaryVars,
                version: routineExecutions.version,
              })
              .from(routineExecutions)
              .where(eq(routineExecutions.id, mine.retryOf))
          )[0]
        : null;
    const isEmailOriginated =
      mine.trigger === "email" ||
      (mine.trigger === "retry" &&
        (retryRoot?.trigger === "email" ||
          typeof mine.summaryVars?.emailBinding === "string" ||
          typeof retryRoot?.summaryVars?.emailBinding === "string"));
    if (isEmailOriginated) {
      const rawBinding =
        typeof mine.summaryVars?.emailBinding === "string"
          ? mine.summaryVars.emailBinding
          : typeof retryRoot?.summaryVars?.emailBinding === "string"
            ? retryRoot.summaryVars.emailBinding
            : null;
      let bindingChanged = false;
      let bound: EmailBinding | null = null;
      if (rawBinding) {
        try {
          const parsed = emailBindingSchema.safeParse(JSON.parse(rawBinding));
          if (parsed.success) bound = parsed.data;
          else bindingChanged = true;
        } catch {
          bindingChanged = true;
        }
      } else {
        bindingChanged = true;
      }
      if (bound && !bindingChanged) {
        const expectedVersion = mine.version ?? retryRoot?.version ?? bound.version;
        const agentId = fresh.agentId;
        if (
          !agentId ||
          fresh.version !== bound.version ||
          fresh.version !== expectedVersion ||
          agentId !== bound.agentId ||
          fresh.sectorId !== bound.sectorId ||
          canonicalJson(storedTargetOf(fresh)) !== bound.target ||
          !triggersOf(fresh).some(
            (t) => t.kind === "email" && t.accountId === bound.accountId && t.folder === bound.folder,
          )
        ) {
          bindingChanged = true;
        }
        if (!bindingChanged && mine.channelId !== null) {
          const target = storedTargetOf(fresh);
          if (target.kind === "channel" && target.channelId !== mine.channelId) bindingChanged = true;
        }
        if (!bindingChanged && agentId) {
          const [agent] = await tx
            .select({ archivedAt: agents.archivedAt })
            .from(agents)
            .where(eq(agents.id, agentId));
          if (!agent || agent.archivedAt) bindingChanged = true;
        }
        if (!bindingChanged) {
          const [account] = await tx
            .select()
            .from(mailConnections)
            .where(
              and(
                eq(mailConnections.id, bound.accountId),
                eq(mailConnections.workspaceId, fresh.workspaceId),
              ),
            );
          if (account?.status !== "active" || (account.via !== "imap" && account.via !== "composio")) {
            bindingChanged = true;
          }
        }
        if (!bindingChanged && agentId) {
          const box = (await mailboxesOf(tx as unknown as Db, agentId)).find(
            (b) => b.accountId === bound.accountId,
          );
          if (
            !box ||
            box.level === "none" ||
            (box.policy.folders.length > 0 && !box.policy.folders.includes(bound.folder))
          ) {
            bindingChanged = true;
          }
        }
      }
      if (bindingChanged) {
        const skipped = await finishRun(
          scoped,
          mine,
          {
            status: "skipped",
            reason: "changed",
            summary: "The routine changed before the email ran",
            summaryKey: "routines.run.paused",
            dedupeKey: null,
          },
          [mine.status],
        );
        return { kind: "skipped" as const, row: skipped ?? mine };
      }
    }
    const policy = policyOf(definition);
    // A fire from before a person's pause doesn't run any more, and the key goes (the sender delivers again once
    // it is turned on). A routine whose series ended isn't paused: the fire recorded before the end (in the same
    // transaction that turned it off) runs, even as an orphan after a fall. "Run now" and "once" (and their
    // retries) were asked for already, so they run with the routine paused.
    const paused = !fresh.active && fresh.pausedReason !== SERIES_ENDED;
    if (paused && !(await askedExplicitly(scoped, mine))) {
      const skipped = await finishRun(
        scoped,
        mine,
        {
          status: "skipped",
          reason: "paused",
          summary: "The routine was paused",
          summaryKey: "routines.run.paused",
          dedupeKey: null,
        },
        [mine.status],
      );
      return { kind: "skipped" as const, row: skipped ?? mine };
    }
    // The sector's kill switch stops every run of its routines, asked for or not (a test too). The key stays: a
    // redelivered event doesn't run it again once the sector resumes.
    const stopped = await sectorStop(tx, fresh.workspaceId, fresh.sectorId, { lock: true });
    if (stopped) {
      const skipped = await finishRun(
        scoped,
        mine,
        {
          status: "skipped",
          reason: stopped,
          summary: stopped === "sector_paused" ? "The sector is paused" : "The sector was archived",
          summaryKey: `routines.run.${stopped}`,
        },
        [mine.status],
      );
      return { kind: "skipped" as const, row: skipped ?? mine };
    }
    const lock = await claim(scoped, fresh, policy, mine.trigger === "test");
    if (!lock) return { kind: "busy" as const, policy };
    const running = await updateRun(
      scoped,
      mine.id,
      { status: "running", startedAt: lock.at, deadlineAt: lock.until, version },
      ["pending", "queued"],
    );
    if (!running && mine.trigger !== "test") await release(scoped, fresh.id, lock.at);
    return { kind: "claimed" as const, routine: definition, policy, running };
  });
  if (decided.kind === "gone") return { kind: "gone" as const, row: run };
  if (decided.kind === "skipped") return decided;
  if (decided.kind === "busy") {
    const { policy } = decided;
    if (run.status === "queued") return { kind: "skipped" as const, row: run };
    if (policy.overlap === "queue" && run.trigger !== "retry") {
      try {
        const queued = await updateRun(deps, run.id, { status: "queued", notBefore: deps.now() }, [
          run.status,
        ]);
        if (queued) return { kind: "skipped" as const, row: queued };
      } catch {
        // There is one in the queue already (unique index): this one skips.
      }
    }
    // Skipped: the key goes, so the sender (webhook, email) can deliver again.
    const row =
      (await finishRun(
        deps,
        run,
        {
          status: "skipped",
          reason: "overlap",
          summary: "Still running the previous time",
          summaryKey: "routines.run.busy",
          dedupeKey: null,
        },
        [run.status],
      )) ?? run;
    return { kind: "skipped" as const, row };
  }
  return decided;
}

/**
 * Takes a recorded (`pending`) or queued (`queued`) execution to its end. On Postgres with DBOS active
 * it runs as a deterministic DBOS workflow (`rtn:<executionId>`); locally or under instrumented test
 * doubles it runs in-process.
 */
export async function startRoutineRun(deps: AppDeps, registered: ExecutionRow): Promise<ExecutionRow> {
  if (canUseDurable(deps)) {
    const baseId = routineWorkflowId(registered.id);
    const latest = await findLatestWorkflow(baseId);
    const activeVersion = durableVersion();
    if (latest && (latest.status === "PENDING" || latest.status === "ENQUEUED")) {
      if (latest.applicationVersion === activeVersion) {
        await clearRoutineHandoff(deps.db, registered.id);
        await DBOS.retrieveWorkflow<string>(latest.workflowID).getResult();
      } else {
        // Persist durable handoff intent BEFORE cancelling the old-version workflow so a crash right
        // after `cancelWorkflow` is always resumed on restart (`resumeRoutineHandoffs`) or `drainQueues`.
        const handoffActive = await markRoutineHandoff(deps, registered.id);
        await DBOS.cancelWorkflow(latest.workflowID);
        if (handoffActive) {
          const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
            workflowID: routineWorkflowId(registered.id, latest.fork + 1),
          })(registered.id);
          await clearRoutineHandoff(deps.db, registered.id);
          await handle.getResult();
        }
      }
    } else if (!latest) {
      const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
        workflowID: baseId,
      })(registered.id);
      if (registered.durableHandoffAt !== null) {
        await clearRoutineHandoff(deps.db, registered.id);
      }
      await handle.getResult();
    } else {
      const [current] = await deps.db
        .select()
        .from(routineExecutions)
        .where(eq(routineExecutions.id, registered.id));
      if (
        current &&
        (current.status === "pending" || current.status === "queued" || current.status === "running")
      ) {
        const handle = await DBOS.startWorkflow(registerRoutineWorkflow(), {
          workflowID: routineWorkflowId(registered.id, latest.fork + 1),
        })(registered.id);
        if (current.durableHandoffAt !== null) {
          await clearRoutineHandoff(deps.db, registered.id);
        }
        await handle.getResult();
      } else if (current?.durableHandoffAt !== null) {
        await clearRoutineHandoff(deps.db, registered.id);
      }
    }
    const [fresh] = await deps.db
      .select()
      .from(routineExecutions)
      .where(eq(routineExecutions.id, registered.id));
    return fresh ?? registered;
  }

  const decided = await claimRoutineExecution(deps, registered);
  if (decided.kind === "gone") return decided.row;
  if (decided.kind === "skipped") return decided.row;
  const { routine, policy, running } = decided;
  if (!running) return registered;
  let outcome: Outcome;
  try {
    const executed = await execute(deps, routine, running, policy);
    outcome = "launch" in executed ? await sendLaunch(deps, executed) : executed;
  } catch (err) {
    log.error("routine.failed", { routineId: routine.id, err });
    outcome = fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
  const done = (await completeRun(deps, routine, policy, running, outcome)) ?? running;
  // The next one of the queue (overlap or a retry that came due) runs now, in the background.
  deps.runtime.track(drainRoutine(deps, routine.id), "routine.queue");
  return done;
}

async function askedExplicitly(deps: AppDeps, run: ExecutionRow): Promise<boolean> {
  const { trigger } = await originOf(deps, run);
  return trigger === "manual" || trigger === "once" || trigger === "test" || trigger === "replay";
}

/** The routine with the content the test was asked for, as it was then (`snapshot`, saved with the fire). */
function withContent(row: RoutineRow, snapshot: string): RoutineRow {
  const d = draftOf({ draft: JSON.parse(snapshot) });
  if (!d) return row;
  return {
    ...row,
    name: d.name,
    prompt: d.prompt,
    agentId: d.agentId,
    target: json(d.target),
    ...splitTriggers(d.triggers),
    policy: json(d.policy),
  };
}

async function release(deps: AppDeps, routineId: string, claimedAt: Date) {
  await deps.db
    .update(routines)
    .set({ runningSince: null, runningUntil: null })
    .where(and(eq(routines.id, routineId), eq(routines.runningSince, claimedAt)));
}

/**
 * Writes the end, only if the execution hasn't ended yet (the recovery and the normal end don't run each other
 * over). `from` narrows it: whoever skips writes only if the row is still in the status it read, so as not to
 * close the execution another process already began.
 */
async function finishRun(
  deps: AppDeps,
  run: ExecutionRow,
  outcome: Outcome & { dedupeKey?: null },
  from: ExecutionRow["status"][] = ["pending", "queued", "running"],
): Promise<ExecutionRow | null> {
  const [row] = await deps.db
    .update(routineExecutions)
    .set({
      status: outcome.status,
      reason: outcome.reason ?? null,
      summary: outcome.summary,
      summaryKey: outcome.summaryKey,
      summaryVars: { ...(run.summaryVars ?? {}), ...(outcome.summaryVars ?? {}) },
      // Where it answered; a run that ended before posting keeps the channel it was fired for.
      channelId: outcome.channelId ?? run.channelId,
      threadId: outcome.threadId ?? null,
      messageId: outcome.messageId ?? null,
      runId: outcome.runId ?? null,
      wouldDo: outcome.wouldDo ?? null,
      finishedAt: deps.now(),
      ...(outcome.dedupeKey === null ? { dedupeKey: null } : {}),
    })
    .where(and(eq(routineExecutions.id, run.id), inArray(routineExecutions.status, from)))
    .returning();
  return row ?? null;
}

/** The result, release and retry/pause commit together; notifications and the alert run only after the commit. */
async function completeRun(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
  outcome: Outcome,
) {
  const result = await deps.db.transaction(async (tx) => {
    const scoped = { ...deps, db: tx };
    const done = await finishRun(scoped, run, outcome);
    if (!done) return null;
    if (run.startedAt && run.trigger !== "test") await release(scoped, routine.id, run.startedAt);
    return { done, after: await afterRun(scoped, routine, policy, done) };
  });
  if (result?.after?.notice) await notify(deps, result.after.notice);
  if (result?.after?.failed)
    await alertFailure(deps, routine, policy, result.done, result.after.failed.paused);
  return result?.done ?? null;
}

/** After the end: the retry, the notice and the pause after N failures in a row; `failed` asks for the alert. */
async function afterRun(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
): Promise<{ notice: Parameters<typeof notify>[1] | null; failed?: { paused: boolean } } | null> {
  const { db } = deps;
  const target = storedTargetOf(routine);
  // A test run shows its result in the history: no retry, no notice, and it doesn't count toward the pause.
  if (run.trigger === "test") return null;
  if (run.status === "failed" && RETRYABLE.has(run.reason ?? "") && run.attempt <= policy.retries) {
    const root = run.retryOf ?? run.id;
    const attempt = run.attempt + 1;
    const retryVars =
      typeof run.summaryVars?.emailBinding === "string"
        ? { emailBinding: run.summaryVars.emailBinding }
        : null;
    await db
      .insert(routineExecutions)
      .values({
        id: newId("rrun"),
        routineId: routine.id,
        at: deps.now(),
        status: "queued",
        trigger: "retry",
        dedupeKey: `retry:${root}:${attempt}`,
        notBefore: new Date(deps.now().getTime() + retryDelayMs(run.attempt)),
        attempt,
        retryOf: root,
        payload: run.payload,
        summaryVars: retryVars,
        channelId: run.channelId,
        version: run.version,
      })
      .onConflictDoNothing();
    await updateRun(deps, run.id, { retried: true });
    return null;
  }
  if (run.status === "failed") {
    const paused = await pauseAfterFailures(deps, routine, policy);
    const notice: Parameters<typeof notify>[1] = {
      workspaceId: routine.workspaceId,
      userId: routine.createdBy,
      kind: "routine_alert",
      groupKey: `routine:${routine.id}`,
      ...(routine.agentId ? { actor: { type: "agent" as const, id: routine.agentId } } : {}),
      source: { routineId: routine.id, label: routine.name },
      latest: {
        title: routine.name,
        text: (paused
          ? `Paused after ${policy.pauseAfterFailures} failed runs in a row. ${run.summary ?? ""}`
          : (run.summary ?? "")
        ).slice(0, 160),
      },
    };
    return { notice, failed: { paused } };
  }
  if (run.status === "ok" && (target.kind === "file" || target.kind === "debate"))
    return {
      notice: {
        workspaceId: routine.workspaceId,
        userId: routine.createdBy,
        kind: "routine_report",
        groupKey: `routine:${routine.id}`,
        ...(routine.agentId ? { actor: { type: "agent" as const, id: routine.agentId } } : {}),
        source: { routineId: routine.id, label: routine.name },
        latest: { title: routine.name, ...(run.summary ? { text: run.summary.slice(0, 160) } : {}) },
      },
    };
  return null;
}

/** Failed executions in a row up to this one (a retry chain counts once; a test run doesn't count). */
async function failureStreak(deps: AppDeps, routineId: string): Promise<number> {
  const ended = sql`coalesce(${routineExecutions.finishedAt}, ${routineExecutions.at})`;
  const counted = and(
    eq(routineExecutions.routineId, routineId),
    eq(routineExecutions.retried, false),
    sql`coalesce(${routineExecutions.trigger}, '') <> 'test'`,
  );
  const [good] = await deps.db
    .select({ at: sql<string | null>`max(${ended})` })
    .from(routineExecutions)
    .where(and(counted, inArray(routineExecutions.status, ["ok", "silent"])));
  const [streak] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(routineExecutions)
    .where(
      and(
        counted,
        eq(routineExecutions.status, "failed"),
        ...(good?.at ? [sql`${ended} > ${good.at}::timestamptz`] : []),
      ),
    );
  return streak?.n ?? 0;
}

/**
 * The failure alert: the routine's agent writes in its creator's DM or in the routine's channel (`policy.alert`).
 * It alerts on the first failure, every 3 in a row and when the routine pauses itself, so a routine that fails every
 * 15 minutes without pausing doesn't flood the conversation. The text goes out in the reader's language
 * (`bodyTemplate`). Posting it in the creator's DM keeps the failure summary (which can quote the event's text)
 * where only the creator reads it; the routine's channel already reads what the routine posts.
 */
async function alertFailure(
  deps: AppDeps,
  routine: RoutineRow,
  policy: RoutinePolicy,
  run: ExecutionRow,
  paused: boolean,
) {
  if (policy.alert === "off") return;
  const streak = await failureStreak(deps, routine.id);
  if (!paused && streak !== 1 && streak % 3 !== 0) return;
  const { db } = deps;
  // A sector's process routine has no agent to write the alert: whoever answers for the sector is told instead.
  if (!routine.agentId) return alertOverseers(deps, routine, run, streak, paused);
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, routine.agentId), isNull(agents.archivedAt)));
  if (!agent) return;
  const target = storedTargetOf(routine);
  const channelId =
    policy.alert === "channel" && target.kind === "channel"
      ? target.channelId
      : await openDm(db, {
          workspaceId: routine.workspaceId,
          userId: routine.createdBy,
          other: { type: "agent", id: agent.id },
        });
  const channel = await channelInWorkspace(db, routine.workspaceId, channelId);
  if (!channel || channel.archivedAt) return;
  const summary = (run.summary ?? "").slice(0, 300);
  const template = paused ? "routine.paused" : streak > 1 ? "routine.failedStreak" : "routine.failed";
  const body = paused
    ? `The routine "${routine.name}" failed ${streak} times in a row and paused itself. ${summary}`
    : streak > 1
      ? `The routine "${routine.name}" failed ${streak} times in a row. ${summary}`
      : `The routine "${routine.name}" failed. ${summary}`;
  try {
    await postMessage(deps, {
      workspaceId: routine.workspaceId,
      channel,
      author: { type: "agent", id: agent.id },
      body: body.trim(),
      // One alert per execution, even if the end runs again.
      clientId: `routine-alert:${run.id}`,
      meta: {
        bodyTemplate: template,
        templateVars: { name: routine.name, count: streak, summary },
        routineAlert: { routineId: routine.id, runId: run.id, streak, paused },
      },
    });
  } catch (err) {
    // The agent left the channel (someone changed it): the notification still tells.
    log.warn("routine.alert_failed", { routineId: routine.id, err });
  }
}

/**
 * The failure alert of a routine with no agent: a notification to its sector's leads, or to the workspace's admins
 * when it has no sector or the sector has no lead. Its creator already has the run's notice (`afterRun`). The
 * summary can quote the event's text, and both read the sector's work.
 */
async function alertOverseers(
  deps: AppDeps,
  routine: RoutineRow,
  run: ExecutionRow,
  streak: number,
  paused: boolean,
) {
  const { db } = deps;
  const leads = routine.sectorId
    ? await db
        .select({ userId: sectorMembers.userId })
        .from(sectorMembers)
        .innerJoin(
          members,
          and(eq(members.workspaceId, sectorMembers.workspaceId), eq(members.userId, sectorMembers.userId)),
        )
        .where(
          and(
            eq(sectorMembers.workspaceId, routine.workspaceId),
            eq(sectorMembers.sectorId, routine.sectorId),
            eq(sectorMembers.role, "lead"),
          ),
        )
    : [];
  const overseers = leads.length
    ? leads.map((l) => l.userId)
    : (
        await db
          .select({ userId: members.userId, role: members.role })
          .from(members)
          .where(eq(members.workspaceId, routine.workspaceId))
      )
        .filter((m) => can(m.role, "configure"))
        .map((m) => m.userId);
  const summary = (run.summary ?? "").slice(0, 160);
  const text = paused
    ? `Failed ${streak} times in a row and paused itself. ${summary}`
    : streak > 1
      ? `Failed ${streak} times in a row. ${summary}`
      : summary;
  for (const userId of overseers) {
    if (userId === routine.createdBy) continue;
    await notify(deps, {
      workspaceId: routine.workspaceId,
      userId,
      kind: "routine_alert",
      groupKey: `routine:${routine.id}`,
      source: { routineId: routine.id, label: routine.name },
      latest: { title: routine.name, text: text.trim().slice(0, 160) },
    });
  }
}

/**
 * N executions in a row that failed (a failure that already has a retry doesn't count: the chain counts once, on
 * its last attempt) turn the routine off with `pausedReason: failures`.
 */
async function pauseAfterFailures(deps: AppDeps, routine: RoutineRow, policy: RoutinePolicy) {
  const n = policy.pauseAfterFailures;
  if (n <= 0) return false;
  const last = await deps.db
    .select({ status: routineExecutions.status })
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routine.id),
        inArray(routineExecutions.status, ["ok", "silent", "failed"]),
        eq(routineExecutions.retried, false),
        sql`coalesce(${routineExecutions.trigger}, '') <> 'test'`,
      ),
    )
    // An old row (without `finished_at`) goes in the order by the fire's time, not at the top (NULL comes first in
    // Postgres in descending order).
    .orderBy(desc(sql`coalesce(${routineExecutions.finishedAt}, ${routineExecutions.at})`))
    .limit(n);
  if (last.length < n || last.some((r) => r.status !== "failed")) return false;
  const [paused] = await deps.db
    .update(routines)
    .set({ active: false, nextFireAt: null, pausedReason: "failures" })
    .where(and(eq(routines.id, routine.id), eq(routines.active, true)))
    .returning({ id: routines.id });
  return !!paused;
}

/** Runs the next one of this routine's queue, if its time has come. */
async function drainRoutine(deps: AppDeps, routineId: string): Promise<void> {
  const [next] = await deps.db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.routineId, routineId),
        eq(routineExecutions.status, "queued"),
        lte(routineExecutions.notBefore, deps.now()),
      ),
    )
    .orderBy(asc(routineExecutions.notBefore), asc(routineExecutions.at))
    .limit(1);
  if (next) await startRoutineRun(deps, next);
}

/** The runtime's tick: queues that came due (retries and overlap) and executions the server left in the middle. */
export async function drainQueues(deps: AppDeps): Promise<number> {
  const activeVersion = canUseDurable(deps) ? durableVersion() : null;
  // Partition all `PENDING`/`ENQUEUED` DBOS routine workflows once:
  // - `active` (current version) + `staleVersion` (older version) are excluded BEFORE `limit(50)`
  //   so legacy sweepers never starve and never misclassify older-version DBOS executions as legacy.
  // - `staleVersion` executions are routed through `startRoutineRun`, which cancels the older-version
  //   workflow and forks it onto `activeVersion`.
  const partitioned = activeVersion
    ? await partitionPendingWorkflows("rtn:", activeVersion)
    : { active: new Set<string>(), staleVersion: new Set<string>() };
  const dispatched = new Set<string>();
  if (partitioned.staleVersion.size > 0) {
    const staleIds = [...partitioned.staleVersion];
    const staleRows = await deps.db
      .select()
      .from(routineExecutions)
      .where(inArray(routineExecutions.id, staleIds));
    const byId = new Map(staleRows.map((r) => [r.id, r]));
    for (const id of staleIds) {
      const row = byId.get(id);
      if (row && (row.status === "pending" || row.status === "queued" || row.status === "running")) {
        dispatched.add(id);
        deps.runtime.track(startRoutineRun(deps, row), "routine.version_fork");
      } else {
        const latest = await findLatestWorkflow(routineWorkflowId(id));
        if (
          latest &&
          latest.applicationVersion !== activeVersion &&
          (latest.status === "PENDING" || latest.status === "ENQUEUED")
        ) {
          await DBOS.cancelWorkflow(latest.workflowID).catch(() => {});
        }
      }
    }
  }
  // Resume every execution whose old-version workflow was cancelled right before a crash/error prevented
  // starting the replacement fork. Keyset-paginate all marked handoffs so bursts past 50 never stall, and
  // exclude ALL `durable_handoff_at IS NOT NULL` rows in SQL before legacy recovery / orphan sweeps run.
  if (activeVersion) {
    let handoffCursor: string | null = null;
    for (;;) {
      if (isDurableStopping()) break;
      const handoffPage = await deps.db
        .select()
        .from(routineExecutions)
        .where(
          handoffCursor
            ? and(isNotNull(routineExecutions.durableHandoffAt), gt(routineExecutions.id, handoffCursor))
            : isNotNull(routineExecutions.durableHandoffAt),
        )
        .orderBy(asc(routineExecutions.id))
        .limit(HANDOFF_PAGE_SIZE);
      if (handoffPage.length === 0) break;
      for (const row of handoffPage) {
        handoffCursor = row.id;
        if (isDurableStopping()) break;
        if (row.status !== "pending" && row.status !== "queued" && row.status !== "running") {
          await clearRoutineHandoff(deps.db, row.id);
          continue;
        }
        if (partitioned.active.has(row.id)) {
          await clearRoutineHandoff(deps.db, row.id);
          continue;
        }
        if (!dispatched.has(row.id)) {
          dispatched.add(row.id);
          deps.runtime.track(startRoutineRun(deps, row), "routine.version_handoff");
        }
      }
      if (handoffPage.length < HANDOFF_PAGE_SIZE) break;
    }
  }
  const protectedIds = [...new Set([...partitioned.active, ...partitioned.staleVersion, ...dispatched])];
  await recoverInterrupted(deps, protectedIds, activeVersion !== null);
  // Recorded and never begun: the process fell between recording and running. The row holds the key (the
  // redelivery comes back `duplicate`), so it is the one that runs; `own` decides who takes it.
  const stale = new Date(deps.now().getTime() - PENDING_STALE_MS);
  const orphans = await deps.db
    .select()
    .from(routineExecutions)
    .where(
      and(
        eq(routineExecutions.status, "pending"),
        lt(routineExecutions.at, stale),
        or(isNull(routineExecutions.notBefore), lt(routineExecutions.notBefore, stale)),
        activeVersion ? isNull(routineExecutions.durableHandoffAt) : undefined,
        protectedIds.length > 0 ? notInArray(routineExecutions.id, protectedIds) : undefined,
      ),
    )
    .orderBy(asc(routineExecutions.at))
    .limit(50);
  for (const run of orphans) {
    deps.runtime.track(startRoutineRun(deps, run), "routine.orphan");
  }
  const due = await deps.db
    .selectDistinct({ routineId: routineExecutions.routineId })
    .from(routineExecutions)
    .where(and(eq(routineExecutions.status, "queued"), lte(routineExecutions.notBefore, deps.now())))
    .limit(50);
  for (const { routineId } of due) deps.runtime.track(drainRoutine(deps, routineId), "routine.queue");
  return due.length;
}

/**
 * A `running` execution older than its time cap plus the slack: the process fell in the middle. It closes as
 * `failed` (`interrupted`), the lock is released and a retry is marked like any failure.
 * DBOS-owned (`PENDING`/`ENQUEUED` on active version) executions are excluded before `LIMIT` so one
 * recovery owner holds each execution and legacy rows are never starved.
 */
async function recoverInterrupted(deps: AppDeps, protectedIds: readonly string[], excludeHandoffs = false) {
  const { db } = deps;
  const now = deps.now().getTime();
  const expired = new Date(now - STALE_GRACE_MS);
  const rows = await db
    .select({ run: routineExecutions, routine: routines })
    .from(routineExecutions)
    .innerJoin(routines, eq(routines.id, routineExecutions.routineId))
    .where(
      and(
        eq(routineExecutions.status, "running"),
        excludeHandoffs ? isNull(routineExecutions.durableHandoffAt) : undefined,
        protectedIds.length > 0 ? notInArray(routineExecutions.id, [...protectedIds]) : undefined,
        // The deadline saved when it began (changing the cap later doesn't shorten a live execution).
        or(
          lt(routineExecutions.deadlineAt, expired),
          and(
            isNull(routineExecutions.deadlineAt),
            lt(routineExecutions.startedAt, new Date(expired.getTime() - LEGACY_LOCK_MS)),
          ),
        ),
      ),
    )
    .limit(50);
  for (const { run, routine } of rows) {
    const policy = policyOf(routine);
    if (!run.startedAt) continue;
    await completeRun(
      deps,
      routine,
      policy,
      run,
      fail("routines.run.interrupted", "The server stopped in the middle of this run", "interrupted"),
    );
  }
}

// ---- Process target ----

const launchers = new WeakMap<object, ProcessLaunchPort>();

/**
 * Binds the process motor that process routines start runs with. The binding follows `deps.config`, which every
 * copy of the deps keeps (a transaction's, the durable workflow's), so the DBOS step finds it too. C0 binds the
 * real `ProcessMotor` at startup; without one, a process routine fails with `process_unavailable`.
 */
export function bindRoutineProcessLaunch(deps: Pick<AppDeps, "config">, port: ProcessLaunchPort | null) {
  if (port) launchers.set(deps.config, port);
  else launchers.delete(deps.config);
}

/**
 * Reads a dot path (`event.payload.rowId`, `webhook.body.items.0.sku`) from the fire's payload. Only own keys of
 * plain objects and array indexes are followed, never a prototype: a path through `__proto__`, `constructor` or
 * `prototype`, a malformed or too deep path, or one that runs out reads as missing (`undefined`).
 */
export function readPath(root: unknown, path: string): unknown {
  const parts = path.split(".");
  if (parts.length > MAPPING_MAX_DEPTH) return undefined;
  let at: unknown = root;
  for (const part of parts) {
    if (!PATH_SEGMENT.test(part) || FORBIDDEN_SEGMENTS.has(part)) return undefined;
    if (Array.isArray(at)) {
      if (!/^\d{1,6}$/.test(part)) return undefined;
      at = at[Number(part)];
    } else if (isPlainObject(at) && Object.hasOwn(at, part)) at = at[part];
    else return undefined;
  }
  return at;
}

/**
 * The run's input: each field read from its path, in field order, as plain JSON. A path that reads nothing leaves
 * its field out (the process's own input schema decides whether it was required) and is listed in `missing`.
 */
export function mapProcessInput(
  mapping: Record<string, string>,
  root: unknown,
): { input: Record<string, unknown>; missing: string[] } {
  const input: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const field of Object.keys(mapping).sort().slice(0, MAPPING_MAX_FIELDS)) {
    const path = mapping[field];
    if (!INPUT_FIELD.test(field) || FORBIDDEN_SEGMENTS.has(field) || typeof path !== "string") continue;
    const value = readPath(root, path);
    if (value === undefined) missing.push(field);
    else input[field] = JSON.parse(JSON.stringify(value)) as unknown;
  }
  return { input, missing };
}

/** The most a fire keeps of its structured payload (`RoutineContext.data`); past it, the payload is left out. */
export const FIRE_DATA_CHARS = 16_000;

/** The payload as plain JSON within FIRE_DATA_CHARS, or null when it doesn't fit (or isn't an object). */
export function fireData(value: unknown): Record<string, unknown> | null {
  let text: string;
  try {
    text = JSON.stringify(value) ?? "";
  } catch {
    return null;
  }
  if (text.length > FIRE_DATA_CHARS) return null;
  const parsed = JSON.parse(text || "null") as unknown;
  return isPlainObject(parsed) ? parsed : null;
}

/** What fired a retry chain first, and when: a retry answers with its first attempt's trigger and times. */
interface Origin {
  trigger: string | null;
  at: Date;
  scheduledFor: Date | null;
}

/**
 * What a process routine's `inputMapping` reads from: the fire's structured payload (`event`, `webhook`, a test's
 * sample) under the fire's own facts, which the payload can't overwrite: `trigger`, `firedAt` and `scheduledFor`
 * (of the chain's first attempt, so a retry maps the same input), `routine` and `text` (the context the agent
 * would read).
 */
function fireRoot(
  row: RoutineRow,
  origin: Origin,
  context: RoutineContext | undefined,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  if (isPlainObject(context?.data))
    for (const [key, value] of Object.entries(context.data))
      if (!FORBIDDEN_SEGMENTS.has(key)) root[key] = value;
  return Object.assign(root, {
    trigger: origin.trigger,
    firedAt: origin.at.toISOString(),
    scheduledFor: iso(origin.scheduledFor),
    routine: { id: row.id, name: row.name },
    text: context?.text ?? null,
  });
}

/** What fired the execution first: a retry answers for the attempt it retries (its trigger and its times). */
async function originOf(deps: AppDeps, run: ExecutionRow): Promise<Origin> {
  if (run.trigger !== "retry" || !run.retryOf)
    return { trigger: run.trigger, at: run.at, scheduledFor: run.scheduledFor };
  const [root] = await deps.db
    .select({
      trigger: routineExecutions.trigger,
      at: routineExecutions.at,
      scheduledFor: routineExecutions.scheduledFor,
    })
    .from(routineExecutions)
    .where(eq(routineExecutions.id, run.retryOf));
  return root ?? { trigger: null, at: run.at, scheduledFor: null };
}

/**
 * Whoever a routine runs as (its creator, or the tester of a process's dry run) may still run it: a member of the
 * workspace, and for a routine in a sector an admin or the sector's lead (who may scope a routine to it). A creator
 * demoted or taken out of the sector keeps no way to run it, not even through a webhook secret they already hold.
 */
export async function launchAuthority(
  db: Db,
  row: Pick<RoutineRow, "workspaceId" | "sectorId">,
  userId: string,
): Promise<"creator_gone" | "sector_authority_lost" | null> {
  const role = await memberRole(db, row.workspaceId, userId);
  if (!role) return "creator_gone";
  if (!row.sectorId || can(role, "configure")) return null;
  return (await sectorRole(db, row.workspaceId, row.sectorId, userId)) === "lead"
    ? null
    : "sector_authority_lost";
}

const authorityFailure = (authority: "creator_gone" | "sector_authority_lost"): Outcome =>
  authority === "creator_gone"
    ? fail("routines.run.creator_gone", "Who runs this routine left the workspace", "creator_gone")
    : fail(
        "routines.run.sector_authority_lost",
        "Who runs this routine no longer leads its sector",
        "sector_authority_lost",
      );

/**
 * Checks and builds the process launch; `sendLaunch` sends it. A test run starts a dry run (its writes become
 * "would do" in the process run). The launch key is the retry chain's first execution, so a retried attempt gets
 * the run the first one started. Whoever starts it must still hold the sector (`launchAuthority`), and the process
 * must still be live and of the routine's sector: a process archived or moved since the routine was saved, or a
 * routine moved to another sector, fails without a retry. Only a real event's run carries its id
 * (`sourceEventId`), never a test's sample.
 */
async function prepareLaunch(
  deps: AppDeps,
  row: RoutineRow,
  run: ExecutionRow,
  target: ProcessRoutineTarget,
  context: RoutineContext | undefined,
): Promise<Executed> {
  if (!launchers.get(deps.config))
    return fail(
      "routines.run.process_unavailable",
      "This server can't start processes yet",
      "process_unavailable",
    );
  const test = run.trigger === "test";
  const startedBy = test ? testerOf(row, run.summaryVars) : row.createdBy;
  const authority = await launchAuthority(deps.db, row, startedBy);
  if (authority) return authorityFailure(authority);
  const [process] = await deps.db
    .select({ sectorId: processes.sectorId, status: processes.status })
    .from(processes)
    .where(and(eq(processes.workspaceId, row.workspaceId), eq(processes.id, target.processId)));
  if (!process || process.status === "archived")
    return fail("routines.run.process_not_found", "The process no longer exists", "process_not_found");
  if (process.sectorId !== row.sectorId)
    return fail(
      "routines.run.process_sector_mismatch",
      "The process is no longer of the routine's sector",
      "process_sector_mismatch",
    );
  const origin = await originOf(deps, run);
  const { input, missing } = mapProcessInput(target.inputMapping, fireRoot(row, origin, context));
  const event = isPlainObject(context?.data?.event) ? context.data.event : null;
  const fromEvent = !test && (origin.trigger === "event" || origin.trigger === "replay");
  return {
    launch: {
      workspaceId: row.workspaceId,
      processId: target.processId,
      input,
      mode: test ? "dry_run" : "live",
      trigger: origin.trigger === "event" ? "event" : "routine",
      dedupeKey: `routine_exec:${run.retryOf ?? run.id}`,
      routineId: row.id,
      routineExecutionId: run.id,
      sourceEventId: fromEvent && typeof event?.id === "string" ? event.id : null,
      // The motor reads flag A back from the fire (`routineExecutionId`): its trigger and its payload's `untrusted`.
      untrusted: !!context?.untrusted || origin.trigger === "webhook" || origin.trigger === "email",
      startedBy: { type: "person", id: startedBy },
    },
    missing,
  };
}

/**
 * Sends a prepared launch to the motor and maps its answer. A paused sector or process and an exhausted budget skip
 * (no retry, and they don't count toward the routine's pause after failures); a process gone or never published
 * fails, as a broken routine does; a motor that throws fails with a retry.
 */
async function sendLaunch(deps: AppDeps, { launch, missing }: PendingLaunch): Promise<Outcome> {
  const port = launchers.get(deps.config);
  if (!port)
    return fail(
      "routines.run.process_unavailable",
      "This server can't start processes yet",
      "process_unavailable",
    );
  const test = launch.mode === "dry_run";
  let result: ProcessLaunchResult;
  try {
    result = await port.launch(launch);
  } catch (err) {
    log.error("routine.process_launch_failed", { routineId: launch.routineId, err });
    return fail("routines.run.error", err instanceof Error ? err.message : String(err), "error");
  }
  if (result.ok)
    return {
      status: "ok",
      summary: `${test ? "Dry run" : "Run"} ${result.run.id} of the process`,
      summaryKey: test ? "routines.run.processDryRun" : "routines.run.process",
      summaryVars: {
        processId: result.run.processId,
        processRunId: result.run.id,
        // Not `version`: a test run keeps the routine's tested version under that name.
        processVersion: result.run.version,
        ...(result.duplicate ? { duplicate: 1 } : {}),
        ...(missing.length ? { missing: missing.join(",") } : {}),
      },
    };
  switch (result.reason) {
    case "sector_paused":
      return {
        status: "skipped",
        reason: result.reason,
        summary: "The sector is paused",
        summaryKey: "routines.run.sector_paused",
      };
    case "process_paused":
      return {
        status: "skipped",
        reason: result.reason,
        summary: "The process is paused",
        summaryKey: "routines.run.process_paused",
      };
    case "budget":
      return {
        status: "skipped",
        reason: "budget",
        summary: "The sector's budget is used up",
        summaryKey: "routines.run.budget",
      };
    case "not_found":
      return fail("routines.run.process_not_found", "The process no longer exists", "process_not_found");
    case "not_published":
      return fail(
        "routines.run.process_not_published",
        "The process has no published version",
        "process_not_published",
      );
  }
}

// ---- Sectors ----

async function memberRole(db: Db, workspaceId: string, userId: string): Promise<Role | null> {
  const [m] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return m?.role ?? null;
}

async function sectorRole(
  db: Db,
  workspaceId: string,
  sectorId: string,
  userId: string,
): Promise<SectorMemberRole | null> {
  const [m] = await db
    .select({ role: sectorMembers.role })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, workspaceId),
        eq(sectorMembers.sectorId, sectorId),
        eq(sectorMembers.userId, userId),
      ),
    );
  return m?.role ?? null;
}

/** Whether a person reads a sector's work: an admin, or one of its members. */
export async function readsSector(
  db: Db,
  workspaceId: string,
  userId: string,
  sectorId: string,
): Promise<boolean> {
  const role = await memberRole(db, workspaceId, userId);
  if (!role) return false;
  return can(role, "configure") || (await sectorRole(db, workspaceId, sectorId, userId)) !== null;
}

/**
 * Why the routine's sector keeps it from running now, or null. With `lock`, the sector's row is read `FOR SHARE`:
 * a pause committed first is seen, and one that comes later waits for the claim. A sector row that is gone counts
 * as archived (the foreign key clears `sector_id` first, so it shouldn't happen).
 */
export async function sectorStop(
  db: Db,
  workspaceId: string,
  sectorId: string | null,
  { lock = false }: { lock?: boolean } = {},
): Promise<"sector_archived" | "sector_paused" | null> {
  if (!sectorId) return null;
  const query = db
    .select({ status: sectors.status, pausedAt: sectors.pausedAt, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)));
  const [sector] = lock ? await query.for("share") : await query;
  if (!sector || sector.archivedAt) return "sector_archived";
  return sector.status === "paused" || sector.pausedAt ? "sector_paused" : null;
}

/**
 * A sector a person may scope a routine to: in the workspace, not archived, and one they manage (its lead, or an
 * admin), as the sectors module rules for the sector's own settings.
 */
export async function requireRoutineSector(
  db: Db,
  me: WorkspaceMember,
  sectorId: string,
  /** `allowArchived`: the sector a routine leaves, so an archived sector doesn't trap its routines. */
  { allowArchived = false }: { allowArchived?: boolean } = {},
): Promise<void> {
  const [sector] = await db
    .select({ archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, sectorId)));
  if (!sector || (sector.archivedAt && !allowArchived)) throw notFound("Sector not found");
  if (can(me.role, "configure")) return;
  if ((await sectorRole(db, me.workspaceId, sectorId, me.userId)) !== "lead")
    throw forbidden("Only the sector's lead or an admin can attach a routine to it");
}

/**
 * The process a routine may start: in the workspace, not archived, one the person reads (an admin, or a member of
 * its sector), and of the routine's own sector. A process of a sector the person doesn't read answers 404, the same
 * as one that doesn't exist, before the sector is compared: the 400 would tell a foreign process's sector.
 */
export async function requireRoutineProcess(
  db: Db,
  workspaceId: string,
  userId: string,
  target: ProcessRoutineTarget,
  sectorId: string | null,
): Promise<void> {
  const [process] = await db
    .select({ sectorId: processes.sectorId, status: processes.status })
    .from(processes)
    .where(and(eq(processes.workspaceId, workspaceId), eq(processes.id, target.processId)));
  if (!process || process.status === "archived") throw notFound("Process not found");
  if (!(await readsSector(db, workspaceId, userId, process.sectorId))) throw notFound("Process not found");
  if (process.sectorId !== sectorId)
    throw new HttpError(
      400,
      "routine.process_sector",
      "A routine that starts a process belongs to the process's sector",
      { sectorId: process.sectorId },
    );
}

/** What the model receives in a routine that writes a document (the cost estimate starts from the same text). */
export function fileRoutineSystem(agent: Pick<AgentRow, "name" | "handle" | "instructions">): string {
  return (
    `You are ${agent.name} (@${agent.handle}), an AI agent on ${PRODUCT.name}. A routine asks you to ` +
    `write a document. Answer only with the document, in markdown.\n\n# Your instructions\n${agent.instructions.trim() || "-"}`
  );
}

async function execute(
  deps: AppDeps,
  row: RoutineRow,
  run: ExecutionRow,
  policy: RoutinePolicy,
  opts?: { deferDebateAdvance?: boolean },
): Promise<Executed> {
  const { db } = deps;
  // The column's type predates `data`; the row holds a whole `RoutineContext`.
  const context = (run.payload as RoutineContext | null) ?? undefined;
  const target = storedTargetOf(row);
  // A sector's process routine runs with no agent (the process gates its own steps). Any other routine answers
  // through its agent, and one archived (or none) fails. Only the agent's checks depend on it: the context checks
  // below hold for every routine.
  let agent: AgentRow | undefined;
  if (row.agentId !== null) {
    [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, row.agentId), isNull(agents.archivedAt)));
    if (!agent) return fail("routines.run.agent_gone", "The agent was archived", "agent_gone");
    // A personal-plan agent only runs the routine of whoever paired its runner (before posting the request).
    const planOwner = (await withPlanOwner(db, agent)).planOwnerUserId;
    if (planOwner !== null && planOwner !== row.createdBy)
      return fail("routines.run.personal_plan", `${agent.name} ${PERSONAL_PLAN_TEXT}`, "personal_plan");
  }
  // A run waiting (queued, retrying) when its routine was pointed elsewhere doesn't carry a private channel's text there.
  if (context?.channelId && !(await contextReaches(db, row, context.channelId)))
    return fail(
      "routines.run.private_context",
      "The routine now answers where the event's channel can't be read",
      "private_context",
    );
  const issueRef = contextIssueRef(context, run);
  if (issueRef) {
    const issue = await issueScopeOf(db, row.workspaceId, issueRef.id);
    if (issue ? !(await issueReachesRoutine(db, row, issue)) : issueRef.explicit)
      return fail(
        "routines.run.private_context",
        "The routine now answers where the event's issue can't be read",
        "private_context",
      );
  }
  // Nor a sector's event to a creator who no longer reads that sector, or to a routine moved out of it.
  if (
    context?.sectorId &&
    ((row.sectorId && row.sectorId !== context.sectorId) ||
      !(await readsSector(db, row.workspaceId, row.createdBy, context.sectorId)))
  )
    return fail(
      "routines.run.sector_context",
      "Who created the routine no longer reads the event's sector",
      "sector_context",
    );
  if (target.kind === "process") return prepareLaunch(deps, row, run, target, context);
  if (!agent) return fail("routines.run.agent_gone", "The agent was archived", "agent_gone");
  // A sector's routine runs as its creator only while they still hold the sector, whatever fired it (a held webhook
  // secret, a schedule set before they were demoted).
  if (row.sectorId) {
    const authority = await launchAuthority(db, row, row.createdBy);
    if (authority) return authorityFailure(authority);
  }
  const prompt = context
    ? `${row.prompt}${CONTEXT_SEPARATOR}${context.text.slice(0, ROUTINE_CONTEXT_CHARS)}`
    : row.prompt;
  const stamp = deps.now().toISOString().slice(0, 16).replace("T", " ");
  // A hard cap: the spend counts for the whole chain (the retries share the same cap).
  const root = run.retryOf ?? run.id;
  const fullTimeoutMs =
    run.deadlineAt && run.startedAt
      ? run.deadlineAt.getTime() - run.startedAt.getTime()
      : policy.maxMinutes * 60_000;
  const remainingTimeoutMs = (): number => {
    if (!run.deadlineAt) return fullTimeoutMs;
    const remaining = run.deadlineAt.getTime() - deps.now().getTime();
    return Math.min(fullTimeoutMs, remaining);
  };
  const runDeadlineAt = run.deadlineAt ?? new Date(deps.now().getTime() + fullTimeoutMs);
  const limits: RunLimits = {
    scopes: [{ kind: "routine_run", id: root, limitUsd: policy.maxCostUsd, period: "total" }],
    maxTurns: policy.maxSteps,
    timeoutMs: fullTimeoutMs,
    deadlineAt: runDeadlineAt,
    effectKey: `rrun:${root}`,
  };
  // A test run: a write becomes "would do"; review mode: every write asks a person.
  const test = run.trigger === "test";
  const wouldDo: RoutineWouldDo[] = [];
  if (test) limits.mode = { simulate: (e) => wouldDo.push(e) };
  else if (policy.review) limits.mode = { review: true };

  if (target.kind === "file") {
    // A test with no DM to be read in doesn't run: its model run would show to the whole workspace.
    if (test && !run.channelId)
      return fail(
        "routines.run.channel_gone",
        "The tester has no conversation with the agent",
        "channel_gone",
      );
    // Non-test file writes are guarded by `effect_keys` so a crash after `createFile` commits never
    // duplicates the document or re-pays the model on DBOS recovery.
    const fileEffectKey = `routine-file:${root}`;
    let fileClaimToken: string | null = null;
    if (!test) {
      const got = await claimEffect(db, {
        key: fileEffectKey,
        workspaceId: row.workspaceId,
        tool: "routine.file",
        leaseMs: Math.max(limits.timeoutMs ?? 30 * 60_000, 60_000) + STALE_GRACE_MS,
        now: deps.now(),
      });
      if (got === "held") {
        return fail("routines.run.busy", "Routine file generation is already in progress", "busy");
      }
      if ("done" in got) {
        const parsed = recordedFileSchema.safeParse(got.done ? JSON.parse(got.done.content) : null);
        if (parsed.success) {
          return {
            status: "ok",
            summary: parsed.data.title,
            summaryKey: "routines.run.file",
            summaryVars: { fileId: parsed.data.fileId, title: parsed.data.title },
            runId: parsed.data.runId,
          };
        }
      } else {
        fileClaimToken = got.token;
      }
    }
    // Atomic conditional DELETE so a release can NEVER erase a receipt that already committed `done`
    // (or a claim taken over by another attempt).
    const releaseFileClaim = async () => {
      if (!fileClaimToken) return;
      const token = fileClaimToken;
      fileClaimToken = null;
      await db
        .delete(schema.effectKeys)
        .where(
          and(
            eq(schema.effectKeys.key, fileEffectKey),
            eq(schema.effectKeys.runId, token),
            eq(schema.effectKeys.status, "pending"),
          ),
        )
        .catch(() => {});
    };
    try {
      const fileTimeoutMs = remainingTimeoutMs();
      if (fileTimeoutMs <= 0) {
        await releaseFileClaim();
        return fail("routines.run.time_limit", "The routine reached its time limit", "time_limit");
      }
      const result = await deps.runtime.complete({
        agent,
        initiatedBy: row.createdBy,
        source: "routine",
        what: `Routine: ${row.name}`,
        // A test run is read where it ran (the tester's DM), never by every member.
        ...(test && run.channelId ? { sourceChannelId: run.channelId } : {}),
        system: fileRoutineSystem(agent),
        prompt,
        scopes: limits.scopes,
        timeoutMs: fileTimeoutMs,
      });
      if (!result.ok) {
        await releaseFileClaim();
        return result.code === "budget"
          ? { status: "skipped", reason: "budget", summary: result.error, summaryKey: "routines.run.budget" }
          : result.code === "routine_budget"
            ? {
                status: "failed",
                reason: "routine_budget",
                summary: result.error,
                summaryKey: "routines.run.routine_budget",
              }
            : result.code === "personal_plan"
              ? fail("routines.run.personal_plan", result.error, "personal_plan")
              : fail("routines.run.model", result.error, "model");
      }
      if (!result.text) {
        await releaseFileClaim();
        return { status: "silent", summary: null, summaryKey: "routines.run.silent", runId: result.runId };
      }
      if (test) {
        const title = `${row.name} · ${stamp}`;
        return {
          status: "ok",
          summary: result.text.slice(0, 200),
          summaryKey: "routines.run.wouldFile",
          summaryVars: { title },
          runId: result.runId,
          wouldDo: [
            { tool: "create_file", title: `Create the file "${title}"`, effect: "K1", decision: "allow" },
          ],
        };
      }
      // An archive that landed while the model wrote: the file doesn't go in the archived agent's name.
      const [still] = await db
        .select({ archivedAt: agents.archivedAt })
        .from(agents)
        .where(eq(agents.id, agent.id));
      if (!still || still.archivedAt) {
        await releaseFileClaim();
        return {
          ...fail("routines.run.agent_gone", "The agent was archived", "agent_gone"),
          runId: result.runId,
        };
      }
      // Commit the file row AND the `effect_keys` receipt in the SAME transaction (`createFile.inTx`).
      // If post-commit `reindex` throws or the process crashes after commit, the receipt is already
      // `done` and recovery reuses the committed file without calling the model or creating a duplicate.
      const claimToken = fileClaimToken;
      const { row: file } = await createFile(deps, {
        workspaceId: row.workspaceId,
        title: `${row.name} · ${stamp}`,
        author: { type: "agent", id: agent.id },
        content: { kind: "document", markdown: result.text },
        ...(claimToken
          ? {
              inTx: async (tx, created) => {
                const settled = await tx
                  .update(schema.effectKeys)
                  .set({
                    status: "done",
                    output: {
                      content: JSON.stringify({
                        fileId: created.id,
                        title: created.title,
                        runId: result.runId,
                      }),
                      isError: false,
                    },
                  })
                  .where(
                    and(
                      eq(schema.effectKeys.key, fileEffectKey),
                      eq(schema.effectKeys.runId, claimToken),
                      eq(schema.effectKeys.status, "pending"),
                    ),
                  )
                  .returning({ key: schema.effectKeys.key });
                if (settled.length === 0) {
                  throw new Error(`routine file claim ${fileEffectKey} lost or expired before commit`);
                }
              },
            }
          : {}),
      });
      fileClaimToken = null;
      return {
        status: "ok",
        summary: file.title,
        summaryKey: "routines.run.file",
        summaryVars: { fileId: file.id, title: file.title },
        runId: result.runId,
      };
    } catch (err) {
      await releaseFileClaim();
      throw err;
    }
  }

  if (target.kind === "debate" && test)
    return {
      status: "ok",
      summary: row.name,
      summaryKey: "routines.run.wouldDebate",
      summaryVars: { title: row.name },
      wouldDo: [
        { tool: "open_debate", title: `Open the debate "${row.name}"`, effect: "K1", decision: "allow" },
      ],
    };
  if (target.kind === "debate") {
    const debateId = `deb_${root}`;
    const [existingDebate] = await db
      .select({ id: schema.debates.id })
      .from(schema.debates)
      .where(and(eq(schema.debates.workspaceId, row.workspaceId), eq(schema.debates.id, debateId)));
    if (!existingDebate && remainingTimeoutMs() <= 0) {
      return fail("routines.run.time_limit", "The routine reached its time limit", "time_limit");
    }
    // The debate spends from each seated sector's month in its creator's name: only while each is active (a paused
    // one skips its turns) and they still read it.
    const sectorIds = target.sectorIds ?? [];
    if (!existingDebate)
      for (const sectorId of sectorIds)
        if (
          (await sectorStop(db, row.workspaceId, sectorId)) === "sector_archived" ||
          !(await readsSector(db, row.workspaceId, row.createdBy, sectorId))
        )
          return fail(
            "routines.run.debate_sector",
            "Who created the routine no longer reads a sector seated at its debate",
            "sector_context",
          );
    const debate = await openDebate(deps, {
      id: debateId,
      workspaceId: row.workspaceId,
      title: row.name,
      goal: prompt,
      agentIds: target.agentIds,
      sectorIds,
      // A cross-sector debate is summed up by the routine's own agent (the Principal Agent by default).
      ...(sectorIds.length > 0 ? { leadAgentId: agent.id } : {}),
      roundLimit: target.roundLimit,
      createdBy: { type: "agent", id: agent.id },
      requesterUserId: row.createdBy,
      deferAdvance: opts?.deferDebateAdvance === true,
      // The goal carries the outside text (email, webhook): the origin is marked, and the search raises flag A.
      origin: {
        kind: "routine",
        agentId: agent.id,
        routineId: row.id,
        ...(context?.untrusted ? { untrusted: context.untrusted } : {}),
      },
    });
    return {
      status: "ok",
      summary: debate.title,
      summaryKey: "routines.run.debate",
      summaryVars: { debateId: debate.id, title: debate.title },
    };
  }

  // A conversation: the routine posts the request in its creator's name, and the agent answers there. A test run
  // runs in the tester's DM with the agent, in the tester's name (the target channel sees nothing), in a thread of
  // its own: it never shares the agent's turn with a real run in that DM.
  const tester = test ? testerOf(row, run.summaryVars) : row.createdBy;
  const dm = (userId: string) =>
    openDm(db, {
      workspaceId: row.workspaceId,
      userId,
      other: { type: "agent", id: agent.id },
    });
  const channelId = target.kind === "channel" ? target.channelId : await dm(row.createdBy);
  const channel = await channelInWorkspace(db, row.workspaceId, channelId);
  if (!channel || channel.archivedAt)
    return fail("routines.run.channel_gone", "The channel no longer exists", "channel_gone");
  const room = test ? await channelInWorkspace(db, row.workspaceId, await dm(tester)) : channel;
  if (!room) return fail("routines.run.channel_gone", "The channel no longer exists", "channel_gone");
  // The run is where it posts, from now on: its target may have moved since the fire, and whoever sees the run in
  // progress (`running`, the history) is whoever reads this channel.
  await db.update(routineExecutions).set({ channelId: room.id }).where(eq(routineExecutions.id, run.id));
  const [inChannel] = await db
    .select({ id: schema.channelMemberships.memberId })
    .from(schema.channelMemberships)
    .where(
      and(
        eq(schema.channelMemberships.channelId, channel.id),
        eq(schema.channelMemberships.memberType, "agent"),
        eq(schema.channelMemberships.memberId, agent.id),
      ),
    );
  if (!inChannel)
    return fail(
      "routines.run.agent_not_in_channel",
      `${agent.name} is not in this channel`,
      "agent_not_in_channel",
    );
  const routineRef = { routineId: row.id, name: row.name };
  // A routine in the Principal Agent's DM opens a thread of its own, listed in `/agent` like a conversation there.
  const principalDm = target.kind === "dm" && agent.isPrimary;
  const ownThread = test || target.kind === "conversation" || principalDm;
  const { message } = await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel: room,
    author: { type: "person", id: tester },
    body: prompt,
    // One message per attempt: resending the same attempt doesn't post twice.
    clientId: `routine:${run.id}`,
    meta: {
      routine: { ...routineRef, ...(test ? { test: true } : {}) },
      ...(ownThread ? { spawnsThread: true } : {}),
      ...(context?.untrusted ? { untrusted: context.untrusted } : {}),
    },
  });
  const session = {
    channelId: room.id,
    threadId: message.threadId ?? (ownThread ? message.id : null),
    messageId: message.id,
  };
  const [trigger] = await db.select().from(messages).where(eq(messages.id, message.id));
  if (!trigger) return { ...fail("routines.run.error", "Message not saved", "error"), ...session };
  // A test's or the Principal DM's thread exists from its opener on: the run history and `/agent` list it even when
  // the agent stays silent.
  if (test || principalDm)
    await ensureThread(db, { root: trigger, by: { type: "person", id: tester }, at: deps.now() });
  // Crash recovery check:
  // - If the prior run ended in a terminal failure or user/archived cancellation (`errorCode !== "interrupted"`),
  //   preserve that terminal outcome (using the same mapping as the uninterrupted path) without calling `runFor` again.
  // - If the prior run completed (`status === "done"`), reuse its reply (or silent outcome) without re-running.
  // - Only if the prior run was interrupted by crash/shutdown (`errorCode === "interrupted"`) do we fall through
  //   to start a fresh run (never treating a pre-crash failure notice posted under an interrupted run as `ok`).
  const [priorRun] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.sourceMessageId, trigger.id), eq(runs.agentId, agent.id)))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  if (
    priorRun &&
    (priorRun.status === "failed" || priorRun.status === "canceled") &&
    priorRun.errorCode !== "interrupted"
  ) {
    const code = priorRun.errorCode ?? "";
    const reason = LIMIT_REASONS[code] ?? (priorRun.status === "canceled" ? "canceled" : "model");
    const restoredWouldDo: RoutineWouldDo[] = [...((priorRun.wouldDo as RoutineWouldDo[] | null) ?? [])];
    return {
      ...fail(`routines.run.${reason}`, priorRun.error ?? "The agent failed", reason),
      ...session,
      runId: priorRun.id,
      ...(test ? { wouldDo: restoredWouldDo } : {}),
    };
  }
  if (priorRun?.status === "done") {
    const completedReply = await loadFinalReply(db, priorRun);
    const withRun = { ...session, runId: priorRun.id };
    const restoredWouldDo: RoutineWouldDo[] = [...((priorRun.wouldDo as RoutineWouldDo[] | null) ?? [])];
    if (!completedReply) {
      return {
        status: "silent",
        summary: null,
        summaryKey: "routines.run.silent",
        ...withRun,
        ...(test ? { wouldDo: restoredWouldDo } : {}),
      };
    }
    if (test && room.id !== channel.id) {
      restoredWouldDo.push({
        tool: "reply",
        title: `Reply in #${channel.name}`,
        effect: "K1",
        decision: "allow",
      });
    }
    return {
      status: "ok",
      summary: completedReply.body.slice(0, 200),
      summaryKey: null,
      ...withRun,
      messageId: completedReply.id,
      ...(test ? { wouldDo: restoredWouldDo } : {}),
    };
  }
  const runTimeoutMs = remainingTimeoutMs();
  if (runTimeoutMs <= 0) {
    return {
      ...fail("routines.run.time_limit", "The routine reached its time limit", "time_limit"),
      ...session,
    };
  }
  limits.timeoutMs = fullTimeoutMs;
  limits.deadlineAt = runDeadlineAt;
  const started = await deps.runtime.runFor({
    agent,
    channel: room,
    trigger,
    replyMeta: { fromRoutine: routineRef },
    limits,
  });
  if (!started.ok && started.code === "archived")
    return { ...fail("routines.run.agent_gone", "The agent was archived", "agent_gone"), ...session };
  if (!started.ok && started.code === "personal_plan")
    return {
      ...fail("routines.run.personal_plan", `${agent.name} ${PERSONAL_PLAN_TEXT}`, "personal_plan"),
      ...session,
    };
  if (!started.ok && started.code === "busy")
    return {
      ...fail("routines.run.agent_busy", `${agent.name} was busy in this conversation`, "busy"),
      ...session,
    };
  if (!started.ok)
    return {
      status: "skipped",
      reason: "budget",
      summary: `${agent.name} is out of budget`,
      summaryKey: "routines.run.budget",
      ...session,
    };
  await started.done;
  const withRun = { ...session, runId: started.runId };
  const [agentRun] = await db.select().from(runs).where(eq(runs.id, started.runId));
  const recordedWouldDo: RoutineWouldDo[] = [...((agentRun?.wouldDo as RoutineWouldDo[] | null) ?? wouldDo)];
  if (agentRun?.status === "failed" || agentRun?.status === "canceled") {
    const code = agentRun.errorCode ?? "";
    const reason =
      code === "interrupted"
        ? "interrupted"
        : (LIMIT_REASONS[code] ?? (agentRun.status === "canceled" ? "canceled" : "model"));
    return {
      ...fail(`routines.run.${reason}`, agentRun.error ?? "The agent failed", reason),
      ...withRun,
      ...(test ? { wouldDo: recordedWouldDo } : {}),
    };
  }
  const reply = agentRun ? await loadFinalReply(db, agentRun) : null;
  if (!reply)
    return {
      status: "silent",
      summary: null,
      summaryKey: "routines.run.silent",
      ...withRun,
      ...(test ? { wouldDo: recordedWouldDo } : {}),
    };
  // In a test run the reply stayed in the DM; in a channel it would go out there.
  if (test && room.id !== channel.id)
    recordedWouldDo.push({
      tool: "reply",
      title: `Reply in #${channel.name}`,
      effect: "K1",
      decision: "allow",
    });
  return {
    status: "ok",
    summary: reply.body.slice(0, 200),
    summaryKey: null,
    ...withRun,
    messageId: reply.id,
    ...(test ? { wouldDo: recordedWouldDo } : {}),
  };
}

function isErrorOrCanceledReply(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  if (meta.canceled === true || meta.harnessUnavailable !== undefined) return true;
  const template = meta.bodyTemplate;
  return typeof template === "string" && (template.startsWith("run.") || template.startsWith("harness."));
}

async function loadFinalReply(
  db: Db,
  run: Pick<typeof runs.$inferSelect, "id" | "status" | "finalMessageId">,
): Promise<{ id: string; body: string } | null> {
  if (run.status !== "done") return null;
  if (run.finalMessageId) {
    const [row] = await db
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(eq(messages.id, run.finalMessageId))
      .limit(1);
    return row ?? null;
  }
  // Fallback for pre-0018 `done` runs where `final_message_id` did not exist.
  const rows = await db
    .select({ id: messages.id, body: messages.body, meta: messages.meta })
    .from(messages)
    .where(eq(messages.runId, run.id))
    .orderBy(desc(messages.createdAt), desc(messages.id));
  const reply = rows.find((r) => !isErrorOrCanceledReply(r.meta));
  return reply ? { id: reply.id, body: reply.body } : null;
}

/** A run's error code → why the execution failed (the caps get no retry). */
const LIMIT_REASONS: Record<string, string> = {
  budget_exhausted: "budget",
  routine_budget: "routine_budget",
  step_limit: "step_limit",
  time_limit: "time_limit",
};

/** The most occurrences counted one by one for the record of the times missed in a row (past it: "at least"). */
export const MISSED_COUNT_CAP = 1000;

/**
 * The latest occurrence of the rule in [notBefore, before), or null. It looks back in windows that double (1 minute,
 * 2, 4...), so a routine late by months costs a few dozen small expansions, never one per missed time.
 */
function latestBefore(rule: RecurrenceRule, anchor: Date, before: Date, notBefore: Date): Date | null {
  const end = before.getTime();
  const floor = notBefore.getTime();
  for (let span = 60_000; ; span *= 2) {
    const from = Math.max(floor, end - span);
    const found = occurrences(rule, { from: new Date(from), to: before, anchor, limit: 100_000 });
    const last = found.at(-1);
    if (last) return last;
    if (from <= floor) return null;
  }
}

/**
 * How many occurrences fall in [first, last] (both occurrences of the rule). A fixed step (minutely, hourly) is
 * counted by arithmetic; the rest one by one up to MISSED_COUNT_CAP.
 */
function countBetween(
  rule: RecurrenceRule,
  anchor: Date,
  first: Date,
  last: Date,
): { count: number; atLeast: boolean } {
  if ((rule.freq === "minutely" || rule.freq === "hourly") && !rule.count) {
    const step = Math.max(1, rule.interval ?? 1) * (rule.freq === "minutely" ? 60_000 : 3_600_000);
    return { count: Math.round((last.getTime() - first.getTime()) / step) + 1, atLeast: false };
  }
  const found = occurrences(rule, {
    from: first,
    to: new Date(last.getTime() + 1),
    anchor,
    limit: MISSED_COUNT_CAP,
  });
  return { count: found.length, atLeast: found.length >= MISSED_COUNT_CAP };
}

/**
 * Routines that came due (the runtime's tick). For each one, moving its next time and recording what it owes
 * happen in one transaction (the compare-and-swap on `nextFireAt` keeps two instances apart): after a fall at any
 * point, either the time is still due or its fire is recorded. The time that runs is the latest one already due;
 * the older ones missed while the server was off become one `missed` record with how many and from when to when.
 * The latest one itself, missed beyond the window, is `missed` under `skip`; under `once` it runs late, up to 7 days.
 */
export async function dueRoutines(deps: AppDeps): Promise<number> {
  const { db } = deps;
  const at = deps.now();
  const due = await db
    .select()
    .from(routines)
    .where(and(eq(routines.active, true), lte(routines.nextFireAt, at)))
    .orderBy(asc(routines.nextFireAt))
    .limit(50);
  let started = 0;
  for (const row of due) {
    const first = row.nextFireAt;
    const trigger = timedTrigger(triggersOf(row));
    if (!first || !trigger) continue;
    const policy = policyOf(row);
    const anchor = anchorOf(row);
    const rule = trigger.kind === "schedule" ? seriesRule(trigger.rule, anchor) : null;
    const after = new Date(at.getTime() + 1);
    const latest = rule ? (latestBefore(rule, anchor, after, first) ?? first) : first;
    const previous = rule && latest > first ? (latestBefore(rule, anchor, latest, first) ?? first) : null;
    const next = trigger.kind === "schedule" ? nextRunFor(trigger, at, anchor) : null;
    const kind = trigger.kind === "once" ? "once" : "schedule";
    const lateMs = at.getTime() - latest.getTime();
    const late = lateMs > policy.missedWindowMin * 60_000;
    const skipLatest = late && (policy.missed === "skip" || lateMs > CATCH_UP_MAX_MS);
    const channelId = await fireChannel(db, row);
    const fire = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(routines)
        // Without a next time ("once", a series that ended), the routine turns itself off: nothing more to run.
        .set({
          nextFireAt: next,
          ...(next || triggersOf(row).some((t) => !isTimed(t))
            ? {}
            : { active: false, pausedReason: SERIES_ENDED }),
        })
        .where(
          and(eq(routines.id, row.id), sql`${routines.nextFireAt} = ${first.toISOString()}::timestamptz`),
        )
        .returning({ id: routines.id });
      if (!claimed) return null;
      const missed = (
        scheduledFor: Date,
        vars: Record<string, string | number>,
        count: number,
        atLeast = false,
      ) =>
        tx
          .insert(routineExecutions)
          .values({
            id: newId("rrun"),
            routineId: row.id,
            at,
            status: "skipped",
            trigger: kind,
            scheduledFor,
            reason: "missed",
            summary: `Missed ${atLeast ? "at least " : ""}${count} time(s) while the server was off`,
            summaryKey: "routines.run.missed",
            summaryVars: vars,
            finishedAt: at,
            channelId,
          })
          .onConflictDoNothing();
      if (rule && previous) {
        const { count, atLeast } = countBetween(rule, anchor, first, previous);
        await missed(
          previous,
          {
            count,
            from: first.toISOString(),
            to: previous.toISOString(),
            ...(atLeast ? { atLeast: 1 } : {}),
          },
          count,
          atLeast,
        );
      }
      if (skipLatest) {
        await missed(latest, { count: 1 }, 1);
        return null;
      }
      return insertFire(
        tx,
        at,
        row.id,
        {
          trigger: kind,
          scheduledFor: latest,
          ...(late ? { params: { lateMin: Math.round(lateMs / 60_000) } } : {}),
        },
        channelId,
      );
    });
    if (!fire) continue;
    // A fall from here on leaves the fire `pending`: the queue's sweep runs it after PENDING_STALE_MS.
    deps.runtime.track(startRoutineRun(deps, fire), "routine.scheduled");
    started++;
  }
  return started;
}

/** What an event's filter looks at: who did it, the labels and the text (title and body). */
export interface EventFacts {
  author: ActorRef | null;
  labels: string[];
  text: string;
}

/** The most text a filter's expression runs over. */
export const EVENT_MATCH_CHARS = 4000;

/** The ceiling of one filter check in Postgres; past it, the event doesn't match. */
export const EVENT_MATCH_TIMEOUT_MS = 500;

/** Checks cut by the `statement_timeout` (the test proves the cut by this count, not by the clock). */
export const eventMatchStats = { timeouts: 0 };

const isQueryCanceled = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "57014" || e?.cause?.code === "57014";
};

/**
 * The filter's expression runs in Postgres (`~*`), not in JavaScript: without a group reference or a lookaround,
 * Postgres matches by automaton, without the exponential backtracking of `(a+)+$`. A group reference (`\1`) and a
 * lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`) are refused before (`patternProblem`): a nested lookaround costs n⁴. The
 * `statement_timeout` is the second lock, on real Postgres (PGlite doesn't apply it).
 */
async function textMatches(db: Db, pattern: string, text: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${EVENT_MATCH_TIMEOUT_MS}`));
    const rows = (await tx.execute(
      sql`select ${text.slice(0, EVENT_MATCH_CHARS)} ~* ${pattern} as m`,
    )) as unknown as { rows?: { m: boolean }[] } | { m: boolean }[];
    const list = Array.isArray(rows) ? rows : (rows.rows ?? []);
    return list[0]?.m === true;
  });
}

/** Whether the filter's expression can be used: null if so, otherwise the error's code. */
export async function patternProblem(db: Db, pattern: string): Promise<string | null> {
  if (/\\[1-9]|\\k</.test(pattern)) return "routine.pattern_backref";
  if (/\(\?<?[=!]/.test(pattern)) return "routine.pattern_lookaround";
  try {
    await textMatches(db, pattern, "");
    return null;
  } catch {
    return "routine.pattern_invalid";
  }
}

/** Whether the event passes the trigger's filter: every condition present must match. */
export async function eventMatches(db: Db, filter: RoutineEventFilter | undefined, facts: EventFacts) {
  if (!filter) return true;
  if (filter.authors?.length) {
    const who = facts.author ? `${facts.author.type}:${facts.author.id}` : "";
    if (!filter.authors.includes(who)) return false;
  }
  if (filter.labels?.length) {
    const have = new Set(facts.labels.map((l) => l.toLowerCase()));
    if (!filter.labels.some((l) => have.has(l.toLowerCase()))) return false;
  }
  if (filter.match) {
    try {
      if (!(await textMatches(db, filter.match, facts.text))) return false;
    } catch (err) {
      if (isQueryCanceled(err)) eventMatchStats.timeouts++;
      log.warn("routine.match_failed", { err });
      return false;
    }
  }
  return true;
}

/**
 * A workspace event that fires routines (only what people do). The event's id is the dedupe key. Each trigger's
 * filter (author, label, expression) decides before anything is recorded, so an event that doesn't pass doesn't
 * even wake the agent; and the channel the event comes from decides first which routines it may reach at all
 * (`keptInChannel`), whatever their filters say.
 */
export async function fireRoutineEvent(
  deps: AppDeps,
  input: {
    workspaceId: string;
    event: (typeof ROUTINE_EVENTS)[number];
    eventId: string;
    context: string;
    /** The channel the context comes from: a private one or a DM keeps it among the people who read it. */
    channelId?: string | null;
    /** Issue subject ID when firing an issue event (resolved automatically for `issue.created`). */
    issueId?: string | null;
    /** What the filters look at; without it, no author, no labels and the context as the text. */
    facts?: EventFacts;
    /** The domain event as structured data (`domainEventData`): a process target maps its input from it. */
    data?: Record<string, unknown> | null;
  },
  opts?: { deferStart?: boolean },
): Promise<ExecutionRow[]> {
  const probe = JSON.stringify([{ kind: "event", event: input.event }]);
  const candidates = await deps.db
    .select()
    .from(routines)
    .where(
      and(
        eq(routines.workspaceId, input.workspaceId),
        eq(routines.active, true),
        sql`((${routines.trigger}->>'kind' = 'event' and ${routines.trigger}->>'event' = ${input.event}) or ${routines.extraTriggers} @> ${probe}::jsonb)`,
      ),
    );
  const candidateIssueId = input.issueId ?? (input.event === "issue.created" ? input.eventId : null);
  const issueRow = candidateIssueId ? await issueScopeOf(deps.db, input.workspaceId, candidateIssueId) : null;
  const effectiveChannelId = input.channelId ?? issueRow?.channelId ?? null;
  let rows: RoutineRow[];
  if (issueRow) {
    const scoped = { ...issueRow, channelId: effectiveChannelId };
    rows = [];
    for (const row of candidates) if (await issueReachesRoutine(deps.db, row, scoped)) rows.push(row);
  } else {
    rows = await keptInChannel(deps.db, candidates, effectiveChannelId);
  }
  const facts = input.facts ?? { author: null, labels: [], text: input.context };
  const triggered: ExecutionRow[] = [];
  for (const row of rows) {
    const mine = triggersOf(row).filter(
      (t): t is Extract<RoutineTrigger, { kind: "event" }> => t.kind === "event" && t.event === input.event,
    );
    let pass = false;
    for (const t of mine) {
      pass = await eventMatches(deps.db, t.filter, facts);
      if (pass) break;
    }
    if (!pass) continue;
    const reg = await registerFire(deps, row.id, {
      trigger: "event",
      key: `event:${input.event}:${input.eventId}`,
      context: {
        text: input.context,
        ...(effectiveChannelId ? { channelId: effectiveChannelId } : {}),
        ...(issueRow?.projectId ? { issueId: issueRow.id } : {}),
        ...(row.target.kind === "process" && input.data ? { data: input.data } : {}),
      },
    });
    if (!reg.duplicate) {
      triggered.push(reg.run);
      if (!opts?.deferStart) deps.runtime.track(startRoutineRun(deps, reg.run), "routine.event");
    } else if (opts?.deferStart && reg.run?.status === "pending") {
      // Recovery re-entry after a crash between `registerFire` and clearing the outbox: return the
      // still-pending execution so the workflow body starts its deterministic `rtn:<id>` workflow immediately.
      triggered.push(reg.run);
    }
  }
  return triggered;
}

// ---- Domain events ----

/**
 * Whether a routine produced the event, directly or through a process run it started, or an agent did: such an
 * event fires no routine, or two routines could feed each other forever (the oldest events' rule: only what people
 * do fires one). People, outside content (a desk's customer) and the system itself (a calendar reminder) fire.
 */
async function routineMade(db: Db, event: DomainEvent): Promise<boolean> {
  if (event.actor?.type === "agent") return true;
  if (event.source?.startsWith("routine:")) return true;
  const p = event.payload;
  if (typeof p.routineId === "string" || typeof p.routineExecutionId === "string") return true;
  if (isPlainObject(p.origin) && p.origin.kind === "routine") return true;
  const processRunId =
    event.subjectKind === "process_run" && event.subjectId
      ? event.subjectId
      : typeof p.processRunId === "string"
        ? p.processRunId
        : null;
  if (!processRunId) return false;
  const [run] = await db
    .select({ routineId: processRuns.routineId })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, event.workspaceId), eq(processRuns.id, processRunId)));
  return !!run?.routineId;
}

/**
 * Whether the event may reach this routine. Whoever created the routine must still be in the workspace. A sector's
 * event reaches only its own sector's routines, or a routine with no sector, and only while the creator reads that
 * sector. A routine in a sector hears nothing once its creator no longer reads the sector, or while the sector is
 * paused or archived (its runs would only skip).
 */
async function eventReaches(db: Db, row: RoutineRow, event: DomainEvent): Promise<boolean> {
  if (!(await memberRole(db, row.workspaceId, row.createdBy))) return false;
  if (event.sectorId && row.sectorId && event.sectorId !== row.sectorId) return false;
  const sectorId = row.sectorId ?? event.sectorId;
  if (sectorId && !(await readsSector(db, row.workspaceId, row.createdBy, sectorId))) return false;
  return (await sectorStop(db, row.workspaceId, row.sectorId)) === null;
}

/**
 * The channel an event's content comes from: the payload's `channelId`, else, for an issue's event (B3 puts the
 * channel on `issue.created` only), the issue's own channel, read here and not from the payload.
 */
async function eventChannel(db: Db, event: DomainEvent): Promise<string | null> {
  if (typeof event.payload.channelId === "string") return event.payload.channelId;
  if (event.subjectKind !== "issue" || !event.subjectId) return null;
  const [issue] = await db
    .select({ channelId: schema.issues.channelId })
    .from(schema.issues)
    .where(and(eq(schema.issues.workspaceId, event.workspaceId), eq(schema.issues.id, event.subjectId)));
  return issue?.channelId ?? null;
}

const textField = (v: unknown) => (typeof v === "string" ? v : "");

/** What a trigger's filter looks at in a domain event: its actor, the payload's labels and its text fields. */
function domainEventFacts(event: DomainEvent): EventFacts {
  const p = event.payload;
  const labels = Array.isArray(p.labels) ? p.labels.filter((l): l is string => typeof l === "string") : [];
  const text = ["title", "name", "description", "body", "text", "summary"]
    .map((k) => textField(p[k]))
    .filter(Boolean)
    .join("\n");
  return { author: event.actor, labels, text: text.slice(0, EVENT_MATCH_CHARS) };
}

/** The event as a fire's data (`{ event }`): what a process target maps its input from, with the run's `sourceEventId`. */
export function domainEventData(event: DomainEvent): Record<string, unknown> | null {
  const meta = {
    id: event.id,
    type: event.type,
    occurredAt: event.occurredAt,
    sectorId: event.sectorId,
    subjectKind: event.subjectKind,
    subjectId: event.subjectId,
    actor: event.actor,
    source: event.source,
    untrusted: event.untrusted,
  };
  return (
    fireData({ event: { ...meta, payload: event.payload } }) ??
    fireData({ event: { ...meta, payload: null } })
  );
}

/**
 * The fire of a domain event: the agent reads the event as context (marked as outside data when the event carries
 * outside content, flag A, with its source), and a process target maps its input from `event`.
 */
function domainEventContext(
  event: DomainEvent,
  channelId: string | null,
  issueId?: string | null,
): RoutineContext {
  const data = domainEventData(event);
  const subject = event.subjectKind
    ? ` (${[event.subjectKind, event.subjectId].filter(Boolean).join(" ")})`
    : "";
  return {
    text: `Event ${event.type}${subject}\n${JSON.stringify(event.payload, null, 1) ?? ""}`,
    ...(event.untrusted ? { untrusted: event.source ?? `event ${event.type}` } : {}),
    ...(channelId ? { channelId } : {}),
    ...(event.sectorId ? { sectorId: event.sectorId } : {}),
    ...(issueId ? { issueId } : {}),
    ...(data ? { data } : {}),
  };
}

/**
 * The domain event subscriber: fires the active routines of the event's workspace with an event trigger on its type,
 * whose filters (authors, labels, expression) pass. `issue.created` and `debate.concluded` keep their own producers
 * (`fireRoutineEvent`), whose visibility rules know their content; every other type comes here. The fire's key is
 * the event's id, so a redelivered event (the bus delivers at least once) runs each routine once. An event a
 * routine or an agent made fires nothing (`routineMade`); a private channel's event (`eventChannel`) reaches
 * only the routines `keptInChannel` lets it; an issue's event also checks project scope (`issueReachesRoutine`);
 * and a sector's event stays within what `eventReaches` allows.
 * `processLaunch` binds the process motor for these deps (`bindRoutineProcessLaunch`).
 */
export async function handleDomainEventForRoutines(
  deps: AppDeps,
  event: DomainEvent,
  opts?: { processLaunch?: ProcessLaunchPort; deferStart?: boolean },
): Promise<ExecutionRow[]> {
  if (opts?.processLaunch) bindRoutineProcessLaunch(deps, opts.processLaunch);
  if ((ROUTINE_EVENTS as readonly string[]).includes(event.type) || !EVENT_TYPE.test(event.type)) return [];
  if (await routineMade(deps.db, event)) return [];
  const probe = JSON.stringify([{ kind: "event", event: event.type }]);
  const candidates = await deps.db
    .select()
    .from(routines)
    .where(
      and(
        eq(routines.workspaceId, event.workspaceId),
        eq(routines.active, true),
        sql`((${routines.trigger}->>'kind' = 'event' and ${routines.trigger}->>'event' = ${event.type}) or ${routines.extraTriggers} @> ${probe}::jsonb)`,
      ),
    );
  const issueRow =
    event.subjectKind === "issue" && event.subjectId
      ? await issueScopeOf(deps.db, event.workspaceId, event.subjectId)
      : null;
  const channelId = issueRow
    ? ((typeof event.payload.channelId === "string" ? event.payload.channelId : null) ?? issueRow.channelId)
    : await eventChannel(deps.db, event);
  let rows: RoutineRow[];
  if (issueRow) {
    const scoped = { ...issueRow, channelId };
    rows = [];
    for (const row of candidates) if (await issueReachesRoutine(deps.db, row, scoped)) rows.push(row);
  } else {
    rows = await keptInChannel(deps.db, candidates, channelId);
  }
  const facts = domainEventFacts(event);
  const context = domainEventContext(event, channelId, issueRow?.projectId ? issueRow.id : null);
  const triggered: ExecutionRow[] = [];
  for (const row of rows) {
    if (!(await eventReaches(deps.db, row, event))) continue;
    const mine = triggersOf(row).filter(
      (t): t is Extract<RoutineTrigger, { kind: "event" }> => t.kind === "event" && t.event === event.type,
    );
    let pass = false;
    for (const t of mine) {
      pass = await eventMatches(deps.db, t.filter, facts);
      if (pass) break;
    }
    if (!pass) continue;
    const reg = await registerFire(deps, row.id, {
      trigger: "event",
      key: `event:${event.type}:${event.id}`,
      context,
    });
    if (!reg.duplicate) {
      triggered.push(reg.run);
      if (!opts?.deferStart) deps.runtime.track(startRoutineRun(deps, reg.run), "routine.domain_event");
    } else if (opts?.deferStart && reg.run?.status === "pending") triggered.push(reg.run);
  }
  return triggered;
}

/**
 * The routines an event's context may reach. A public channel's (or no channel's) reaches them all. A private
 * channel's or a DM's reaches only a routine whose creator reads that channel and that answers back in it or in
 * the creator's own DM with the agent, so its text never lands where someone outside the channel reads it.
 */
async function keptInChannel(db: Db, rows: RoutineRow[], channelId: string | null): Promise<RoutineRow[]> {
  if (channelId === null) return rows;
  const kept: RoutineRow[] = [];
  for (const row of rows) if (await contextReaches(db, row, channelId)) kept.push(row);
  return kept;
}

/** Whether text from `channelId` may reach this routine, by the rule of `keptInChannel`. */
async function contextReaches(db: Db, row: RoutineRow, channelId: string): Promise<boolean> {
  const channel = await channelInWorkspace(db, row.workspaceId, channelId);
  if (channel?.kind === "channel" && channel.visibility === "public") return true;
  const target = storedTargetOf(row);
  const ownDm = target.kind === "dm" || target.kind === "conversation";
  if (!ownDm && !(target.kind === "channel" && target.channelId === channelId)) return false;
  return canReadChannel(db, { workspaceId: row.workspaceId, userId: row.createdBy, channelId });
}

async function issueScopeOf(db: Db, workspaceId: string, issueId: string) {
  const [issue] = await db
    .select({
      id: schema.issues.id,
      workspaceId: schema.issues.workspaceId,
      projectId: schema.issues.projectId,
      channelId: schema.issues.channelId,
    })
    .from(schema.issues)
    .where(and(eq(schema.issues.workspaceId, workspaceId), eq(schema.issues.id, issueId)));
  return issue ?? null;
}

function contextIssueRef(
  context: RoutineContext | undefined,
  run: ExecutionRow,
): { id: string; explicit: boolean } | null {
  if (typeof context?.issueId === "string" && context.issueId) return { id: context.issueId, explicit: true };
  const ev = isPlainObject(context?.data) && isPlainObject(context.data.event) ? context.data.event : null;
  if (ev && ev.subjectKind === "issue" && typeof ev.subjectId === "string" && ev.subjectId) {
    return { id: ev.subjectId, explicit: false };
  }
  if (run.dedupeKey?.startsWith("event:issue.created:")) {
    const id = run.dedupeKey.slice("event:issue.created:".length);
    if (id) return { id, explicit: false };
  }
  return null;
}

/**
 * Whether an issue event may reach this routine. Channel restrictions apply first. For an issue inside a
 * restricted (`sector` / `private`) project, delivery is blocked unless recipient and destination stay within
 * the issue's audience: creator's own DM (while the creator sees the issue), or a process routine of the same
 * sector for a `sector` project with no private channel.
 */
async function issueReachesRoutine(
  db: Db,
  row: RoutineRow,
  issue: { id: string; workspaceId: string; projectId: string | null; channelId: string | null },
): Promise<boolean> {
  if (issue.channelId && !(await contextReaches(db, row, issue.channelId))) return false;
  if (!issue.projectId) return true;
  const [project] = await db
    .select({ visibility: schema.projects.visibility, sectorId: schema.projects.sectorId })
    .from(schema.projects)
    .where(and(eq(schema.projects.workspaceId, row.workspaceId), eq(schema.projects.id, issue.projectId)));
  if (!project) return false;
  if (project.visibility === "workspace") return true;
  const target = storedTargetOf(row);
  const ownDm = target.kind === "dm" || target.kind === "conversation";
  if (ownDm) {
    return seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.createdBy });
  }
  if (
    project.visibility === "sector" &&
    project.sectorId !== null &&
    target.kind === "process" &&
    row.sectorId === project.sectorId
  ) {
    if (issue.channelId && !(await isPublicChannel(db, row.workspaceId, issue.channelId))) return false;
    return seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.createdBy });
  }
  return false;
}

/**
 * Who sees it and its runs: whoever created it (one that starts a sector's process, while they still read the
 * sector; any other stays theirs to see and stop); and everyone who reads the target channel or sees the
 * workspace's Drive and debates. A routine that answers in its creator's DM with the agent (`dm`, `conversation`)
 * is the creator's alone. Configuring the workspace doesn't open
 * another person's DM or a private channel one doesn't read. A routine that starts a process is seen by whoever
 * reads its sector's work (its members, and the admins).
 */
export async function canSeeRoutine(deps: AppDeps, me: WorkspaceMember, row: RoutineRow): Promise<boolean> {
  const target = storedTargetOf(row);
  if (
    row.createdBy === me.userId &&
    (!row.sectorId ||
      target.kind !== "process" ||
      (await readsSector(deps.db, me.workspaceId, me.userId, row.sectorId)))
  )
    return true;
  if (target.kind === "process")
    return (
      can(me.role, "configure") ||
      (!!row.sectorId && (await sectorRole(deps.db, me.workspaceId, row.sectorId, me.userId)) !== null)
    );
  if (target.kind === "channel")
    return canReadChannel(deps.db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      channelId: target.channelId,
    });
  return target.kind === "file" || target.kind === "debate";
}

/**
 * Turning on needs a next time: a "once" that already passed and a series that ended (`until`, `count`) would stay
 * on without ever running. A routine without a timed trigger (event, email, webhook) has none.
 */
export function nextRunToActivate(list: RoutineTrigger[], now: Date, anchor: Date): Date | null {
  const t = timedTrigger(list);
  if (!t) return null;
  const next = nextRunFor(t, now, anchor);
  // E12: another trigger (event, email, webhook) still runs it, so it turns on without a next time.
  if (!next && list.some((each) => !isTimed(each))) return null;
  if (!next)
    throw t.kind === "once"
      ? new HttpError(400, "rule.past", "That time has passed", { code: "rule.past" })
      : new HttpError(400, "rule.ended", "This schedule has no more runs", { code: "rule.ended" });
  return next;
}

/** Creates the routine with its version 1 (`author` published it). */
export async function insertRoutine(
  deps: AppDeps,
  values: {
    workspaceId: string;
    content: StoredContent;
    active: boolean;
    createdBy: string;
    author: ActorRef;
    /** The sector it runs for (the caller checked it: `requireRoutineSector`). */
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
  /** A person's explicit pause: no reason is left over (a fire recorded at the series' end doesn't run). */
  paused?: boolean;
  /** Different triggers were sent: the series starts again now (and so does the `count`). */
  restart: boolean;
  restoredFrom?: number | null;
  clearDraft?: boolean;
  /** Another sector (null: none); left out, it stays. A setting of the routine, outside its versions. */
  sectorId?: string | null;
}

/** Equal regardless of key order (Postgres' jsonb reorders what the screen sent). */
const sameJson = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
/** The same triggers as published: sending them again doesn't restart the series. */
export const sameTriggers = (a: RoutineTrigger[], b: RoutineTrigger[]) => sameJson(a, b);

/**
 * E13: a draft kept over a newer version carries only the fields (each policy setting on its own) it changed from
 * its base; the rest stay current.
 */
export function rebased(base: StoredContent, draft: StoredContent, current: StoredContent): StoredContent {
  const fields = ["name", "prompt", "agentId", "target", "triggers"] as const;
  const untouched = fields.filter((field) => sameJson(draft[field], base[field]));
  const policy = { ...draft.policy };
  for (const key of Object.keys(policy) as (keyof RoutinePolicy)[])
    if (sameJson(draft.policy[key], base.policy[key])) Object.assign(policy, { [key]: current.policy[key] });
  return { ...draft, ...Object.fromEntries(untouched.map((field) => [field, current[field]])), policy };
}

/**
 * Saves an edit. Content that differs from the published one becomes a new version (`version` + 1, a row in
 * `routine_versions`); the swap is conditioned on the version read, so two edits at once don't write the same
 * version (the second gets 409 `routine.changed`). Turning on, off and the next time follow the usual rules.
 */
export async function saveRoutine(
  deps: AppDeps,
  row: RoutineRow,
  edit: RoutineEdit,
  author: ActorRef,
): Promise<RoutineRow> {
  // An agent's tool can't tell who in the sector asked (or whether anyone did): a sector's routine changes over HTTP.
  // Load `ToolInputError` lazily to avoid a `content-undo -> routines -> runtime/tools -> control -> content-undo`
  // module cycle while still reporting a clean tool error instead of failing the run as internal.
  if (row.sectorId && author.type === "agent") {
    const { ToolInputError } = await import("./runtime/tools");
    throw new ToolInputError("Sector routines cannot be modified by an agent tool");
  }
  const now = deps.now();
  const before = contentOf(row);
  const { content } = edit;
  const changed = !sameJson(before, content);
  const turnedOn = edit.active && !row.active;
  const scheduleChanged = edit.restart || turnedOn;
  const anchor = edit.restart ? now : anchorOf(row);
  // Turning on again (or changing the time of one that is on) without a next time is an error, not a routine left
  // on and stopped.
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
        // Another inbox or folder: the cursor starts again (the first check only marks the position).
        ...(sameJson(emailTrigger(before.triggers), emailTrigger(content.triggers)) ? {} : { cursor: null }),
        ...(edit.clearDraft ? { draft: null } : {}),
        ...(edit.sectorId !== undefined ? { sectorId: edit.sectorId } : {}),
      })
      .where(and(eq(routines.id, row.id), eq(routines.version, row.version)))
      .returning();
    if (!updated)
      throw new HttpError(409, "routine.changed", "Someone changed this routine; reload and try again");
    if (changed) {
      // A routine from before versions: the version in effect goes into the history before the new one.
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
    // A new schedule: the skips marked were for the old series.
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

function versionContent(raw: Record<string, unknown>, routineId: string): StoredContent {
  const d = draftOf({ draft: { ...raw, updatedBy: "", updatedAt: "" } });
  if (!d) throw new Error(`routine ${routineId} has an invalid version`);
  const { updatedBy: _by, updatedAt: _at, baseVersion: _base, revision: _rev, ...content } = d;
  return content;
}

/**
 * A5 (pending card): an older version's or a draft's content is shown only to an editor who reads where it answers;
 * other viewers see the version's number, author and date.
 */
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

/** The versions, newest first (a routine from before versions shows the one in effect). */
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

/** One version at any age, as the list shows it: the editor names a stale draft's conflicts against its base (E13). */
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
  // A current version saved before versions were stored is the one the list makes up first.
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

/** Saves the draft over `baseVersion` when the screen sent the version it is on, else over the draft's base. */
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

/** Who asked for a test run (`by`, saved with the fire); its sample goes to their DM with the agent (A6). */
function testerOf(row: RoutineRow, vars: Record<string, string | number> | null | undefined): string {
  return typeof vars?.by === "string" ? vars.by : row.createdBy;
}

/** A run's summary variables without what the fire kept for itself (the tested content and version, who tested). */
function publicVars(vars: Record<string, string | number>): Record<string, string | number> {
  const { content: _content, version: _version, by: _by, emailBinding: _emailBinding, ...rest } = vars;
  return rest;
}
