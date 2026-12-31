import type { DecisionBrief } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import type { BusEvent } from "../events/bus";
import type { DecisionRow } from "./projectors";
import { enqueueDecision } from "./service";

const { decisionItems: di, processes: prc, processRuns: pr, processRunSteps: prs } = schema;

export const FAILURE_INCIDENT_SUBJECT_KIND = "process_failure_group";
export const EFFECT_UNKNOWN_ERROR_CODE = "process.effect_unknown";
export const MAX_AFFECTED_RUN_IDS = 20;
export const MAX_RECENT_EVENT_IDS = 50;

export interface FailureIncidentGroup {
  errorCode: string;
  resource: string;
  occurrenceCount: number;
  affectedRunIds: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  bulkRetryAllowed: boolean;
}

const clean = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const asStrings = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
const countLabel = (n: number) => (n === 1 ? "1 occurrence" : `${n} occurrences`);

export function normalizeIncidentSegment(value: string, fallback = "unknown"): string {
  return value.trim().replace(/[:\s]+/g, "_") || fallback;
}

export function failureIncidentDedupeKey(sectorId: string | null, errorCode: string, resource: string) {
  const code = normalizeIncidentSegment(errorCode, "process.run_failed");
  return `failure:${sectorId ?? "ws"}:${code}:${normalizeIncidentSegment(resource, "unknown")}`;
}

function appendCapped(list: string[], value: string | null, max: number): string[] {
  if (!value || list.includes(value)) return list;
  const next = [...list, value];
  return next.length > max ? next.slice(-max) : next;
}

function pickTime(a: string | null, b: string, pick: "min" | "max"): string {
  const [ta, tb] = [a ? Date.parse(a) : Number.NaN, Date.parse(b)];
  if (!a || Number.isNaN(ta)) return b;
  if (Number.isNaN(tb)) return a;
  return pick === "min" ? (ta <= tb ? a : b) : tb >= ta ? b : a;
}

async function resolveFailureContext({ db }: Pick<AppDeps, "db">, event: BusEvent) {
  const p = event.payload;
  const ws = event.workspaceId;
  const processRunId = clean(p.processRunId);
  const pProcessId = clean(p.processId);
  const pCode = clean(p.errorCode);
  const pError = clean(p.error);
  const pStepId = clean(p.stepId);
  const pResource = clean(p.resource) ?? clean(p.connectorId) ?? clean(p.tool);

  const [run] =
    processRunId && (!pCode || !pError || !pProcessId || !event.sectorId)
      ? await db
          .select({
            processId: pr.processId,
            sectorId: pr.sectorId,
            errorCode: pr.errorCode,
            error: pr.error,
          })
          .from(pr)
          .where(and(eq(pr.workspaceId, ws), eq(pr.id, processRunId)))
          .limit(1)
      : [];

  const [step] =
    processRunId && ((!pResource && !pStepId) || (!pError && !run?.error))
      ? await db
          .select({ stepId: prs.stepId, error: prs.error })
          .from(prs)
          .where(and(eq(prs.workspaceId, ws), eq(prs.runId, processRunId), eq(prs.status, "failed")))
          .orderBy(sql`${prs.finishedAt} desc nulls last`, desc(prs.attempt), desc(prs.createdAt))
          .limit(1)
      : [];

  const processId = pProcessId ?? clean(run?.processId);
  const [proc] = processId
    ? await db
        .select({ name: prc.name })
        .from(prc)
        .where(and(eq(prc.workspaceId, ws), eq(prc.id, processId)))
        .limit(1)
    : [];

  const errorCode = normalizeIncidentSegment(
    pCode ?? clean(run?.errorCode) ?? "process.run_failed",
    "process.run_failed",
  );
  const resource = normalizeIncidentSegment(
    pResource ?? pStepId ?? clean(step?.stepId) ?? processId ?? "unknown",
  );
  const sectorId = event.sectorId ?? run?.sectorId ?? null;
  return {
    sectorId,
    processRunId,
    processId,
    processName: clean(proc?.name),
    stepId: pStepId ?? clean(step?.stepId),
    lastError: pError ?? clean(run?.error) ?? clean(step?.error),
    errorCode,
    resource,
    dedupeKey: failureIncidentDedupeKey(sectorId, errorCode, resource),
    subjectId: `${errorCode}:${resource}`,
  };
}

function buildIncidentState(
  ctx: Awaited<ReturnType<typeof resolveFailureContext>>,
  eventId: string,
  at: string,
  prevPayload: Record<string, unknown> | null,
) {
  const prev = prevPayload ?? {};
  const pg = (
    prev.incidentGroup && typeof prev.incidentGroup === "object" && !Array.isArray(prev.incidentGroup)
      ? prev.incidentGroup
      : {}
  ) as Record<string, unknown>;
  const raw = pg.occurrenceCount;
  const count =
    (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : prevPayload ? 1 : 0) + 1;
  const affectedRunIds = appendCapped(asStrings(pg.affectedRunIds), ctx.processRunId, MAX_AFFECTED_RUN_IDS);
  const recentEventIds = appendCapped(asStrings(prev.recentEventIds), eventId, MAX_RECENT_EVENT_IDS);
  const allowBulk = ctx.errorCode !== EFFECT_UNKNOWN_ERROR_CODE;
  const processId = ctx.processId ?? clean(prev.processId);
  const stepId = ctx.stepId ?? clean(prev.stepId);
  const lastError = ctx.lastError ?? clean(prev.error);
  const n = countLabel(count);
  const primary = {
    choice: allowBulk ? "retry_all" : "inspect_manually",
    label: allowBulk ? "Retry all" : "Inspect manually",
    consequence: allowBulk ? "Eligible runs can be retried." : "Verify per run; bulk retry is disabled.",
    recommended: true,
  };
  const ev = (kind: string, label: string, excerpt: string | null, refId: string | null = null) => ({
    kind,
    label,
    excerpt,
    refId,
  });
  const lastRun = affectedRunIds.at(-1) ?? null;
  const evidence: DecisionBrief["evidence"] = [
    ev("error_code", "Error code", ctx.errorCode),
    ev("resource", "Resource", ctx.resource),
    ev("incident_group", "Occurrences", `${n} (${affectedRunIds.length} recent)`, lastRun),
  ];
  const stepNote = stepId ? `Step: ${stepId}` : null;
  if (processId) evidence.push(ev("process", ctx.processName ?? processId, stepNote, processId));
  if (lastError) evidence.push(ev("error", "Latest error", lastError.slice(0, 400), ctx.processRunId));
  const incidentGroup: FailureIncidentGroup = {
    errorCode: ctx.errorCode,
    resource: ctx.resource,
    occurrenceCount: count,
    affectedRunIds,
    firstSeenAt: pickTime(clean(pg.firstSeenAt), at, "min"),
    lastSeenAt: pickTime(clean(pg.lastSeenAt), at, "max"),
    bulkRetryAllowed: allowBulk,
  };
  const brief: DecisionBrief = {
    whyNow: allowBulk
      ? `${n} failed on ${ctx.resource} with ${ctx.errorCode}.`
      : `External effect state is unknown across ${n} on ${ctx.resource}; bulk retry is disabled to prevent duplicate side effects.`,
    question: allowBulk
      ? `How should we resolve ${n} on ${ctx.resource} (${ctx.errorCode})?`
      : `How should we handle ${n} on ${ctx.resource} with unknown external effect?`,
    recommendation: primary.choice,
    ifIgnored: allowBulk
      ? "Affected runs stay failed and matching failures keep accumulating on this incident."
      : "Affected runs stay failed and external side effects remain unverified until inspected manually.",
    options: [primary, { choice: "dismiss", label: "Dismiss", consequence: "Close without retrying runs." }],
    evidence,
  };
  return {
    title: `${allowBulk ? "Process failures" : "Unknown effect"} on ${ctx.resource} (${ctx.errorCode})`,
    summary: `${n} on ${ctx.resource} (${ctx.errorCode})`,
    payload: {
      errorCode: ctx.errorCode,
      resource: ctx.resource,
      bulkRetryAllowed: allowBulk,
      options: [primary.choice, "dismiss"],
      allowFreeText: false,
      ...(processId ? { processId } : {}),
      ...(stepId ? { stepId } : {}),
      ...(lastError ? { error: lastError } : {}),
      recentEventIds,
      incidentGroup,
      brief,
    },
  };
}

export async function recordProcessFailureIncident(
  deps: Pick<AppDeps, "db" | "now">,
  event: BusEvent,
): Promise<{ row: DecisionRow; created: boolean; updated: boolean }> {
  const ctx = await resolveFailureContext(deps, event);
  const parsed = Date.parse(event.occurredAt);
  const ws = event.workspaceId;
  return deps.db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`failure-incident:${ws}:${ctx.dedupeKey}`}, 0))`,
    );
    const [existing] = await tx
      .select()
      .from(di)
      .where(and(eq(di.workspaceId, ws), eq(di.dedupeKey, ctx.dedupeKey), eq(di.status, "pending")))
      .for("update")
      .limit(1);
    if (existing && asStrings(existing.payload.recentEventIds).includes(event.id)) {
      return { row: existing, created: false, updated: false };
    }
    if (!existing) {
      const closed = await tx
        .select()
        .from(di)
        .where(and(eq(di.workspaceId, ws), eq(di.dedupeKey, ctx.dedupeKey), ne(di.status, "pending")))
        .orderBy(desc(di.updatedAt))
        .limit(5);
      const matched = closed.find((row) => asStrings(row.payload.recentEventIds).includes(event.id));
      if (matched) return { row: matched, created: false, updated: false };
    }
    const now = deps.now();
    const at = Number.isNaN(parsed) ? now.toISOString() : new Date(parsed).toISOString();
    const next = buildIncidentState(ctx, event.id, at, existing?.payload ?? null);
    if (existing) {
      const nextUpdatedAt =
        now.getTime() <= existing.updatedAt.getTime() ? new Date(existing.updatedAt.getTime() + 1) : now;
      const [updated] = await tx
        .update(di)
        .set({ ...next, updatedAt: nextUpdatedAt })
        .where(and(eq(di.workspaceId, ws), eq(di.id, existing.id), eq(di.status, "pending")))
        .returning();
      return { row: updated ?? existing, created: false, updated: Boolean(updated) };
    }
    const queued = await enqueueDecision(tx, {
      workspaceId: ws,
      sectorId: ctx.sectorId,
      processRunId: null,
      kind: "process_ask",
      ...next,
      subjectKind: FAILURE_INCIDENT_SUBJECT_KIND,
      subjectId: ctx.subjectId,
      dedupeKey: ctx.dedupeKey,
      createdBy: null,
    });
    return { row: queued.row, created: queued.queued, updated: false };
  });
}
