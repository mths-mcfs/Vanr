import type {
  ActorRef,
  DomainEvent,
  ProcessLaunchPort,
  RoutineEventFilter,
  RoutineTrigger,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import type { RoutineContext } from "./common";
import { startRoutineRun } from "./execution";
import { registerFire } from "./fire";
import { bindRoutineProcessLaunch, fireData } from "./process-target";
import type { ExecutionRow, RoutineRow } from "./schemas";
import { EVENT_TYPE, isPlainObject, ROUTINE_EVENTS, triggersOf } from "./schemas";
import { memberRole, readsSector, sectorStop } from "./sectors";
import { issueReachesRoutine, issueScopeOf, keptInChannel } from "./visibility";

const { routines, processRuns } = schema;
export interface EventFacts {
  author: ActorRef | null;
  labels: string[];
  text: string;
}

export const EVENT_MATCH_CHARS = 4000;

export const EVENT_MATCH_TIMEOUT_MS = 500;

export const eventMatchStats = { timeouts: 0 };

const isQueryCanceled = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "57014" || e?.cause?.code === "57014";
};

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

export async function fireRoutineEvent(
  deps: AppDeps,
  input: {
    workspaceId: string;
    event: (typeof ROUTINE_EVENTS)[number];
    eventId: string;
    context: string;
    channelId?: string | null;
    issueId?: string | null;
    facts?: EventFacts;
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
      triggered.push(reg.run);
    }
  }
  return triggered;
}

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

async function eventReaches(db: Db, row: RoutineRow, event: DomainEvent): Promise<boolean> {
  if (!(await memberRole(db, row.workspaceId, row.createdBy))) return false;
  if (event.sectorId && row.sectorId && event.sectorId !== row.sectorId) return false;
  const sectorId = row.sectorId ?? event.sectorId;
  if (sectorId && !(await readsSector(db, row.workspaceId, row.createdBy, sectorId))) return false;
  return (await sectorStop(db, row.workspaceId, row.sectorId)) === null;
}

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

function domainEventFacts(event: DomainEvent): EventFacts {
  const p = event.payload;
  const labels = Array.isArray(p.labels) ? p.labels.filter((l): l is string => typeof l === "string") : [];
  const text = ["title", "name", "description", "body", "text", "summary"]
    .map((k) => textField(p[k]))
    .filter(Boolean)
    .join("\n");
  return { author: event.actor, labels, text: text.slice(0, EVENT_MATCH_CHARS) };
}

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
