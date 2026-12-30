import type { ProcessLaunchPort, ProcessLaunchResult } from "@vanr/contract";
import { storableText } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AppDeps } from "../context";
import type { BusEvent } from "../events/bus";
import { HttpError } from "../http";
import { log } from "../logger";
import { notifyDeskIntentFailure } from "./notify";

const {
  deskIntents,
  externalBridges: bridges,
  externalConversations: convs,
  processes,
  processRuns,
  sectors,
} = schema;

export type DeskIntentRow = typeof deskIntents.$inferSelect;
export type DeskIntentStatus = DeskIntentRow["status"];

export const ACTIVE_DESK_INTENT_STATUSES = ["requested", "started"] as const;

export interface DeskIntentSummary {
  id: string;
  processId: string | null;
  processName: string | null;
  status: DeskIntentStatus;
  summary: string;
  rejectionReason: string | null;
  errorCode: string | null;
  processRunId: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

const MAX_INTENT_SUMMARY = 500;
const MAX_FORMATTED_SUMMARY = 160;

const launchLocks = new Map<string, Promise<void>>();

async function withIntentLaunchLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = launchLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  launchLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (launchLocks.get(key) === tail) launchLocks.delete(key);
  }
}

const isTerminalRunStatus = (status: string): status is "succeeded" | "failed" | "canceled" =>
  status === "succeeded" || status === "failed" || status === "canceled";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const posInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;

function clampText(value: string, limit: number): string {
  const chars = Array.from(storableText(value).trim());
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

function clampSummary(value: string): string {
  return Array.from(storableText(value).trim()).slice(0, MAX_INTENT_SUMMARY).join("");
}

function sanitizeFields(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") continue;
    const key = storableText(k);
    if (!key) continue;
    out[key] = storableText(v);
  }
  return out;
}

export async function createDeskIntentInTx(
  tx: Db,
  input: {
    workspaceId: string;
    sectorId: string | null;
    bridgeId: string;
    conversationId: string;
    turnId: string | null;
    processId: string;
    destinationEpoch: number;
    bindingRevision: number;
    summary: string;
    fields: Record<string, string>;
  },
): Promise<DeskIntentRow> {
  const [row] = await tx
    .insert(deskIntents)
    .values({
      id: newId("din"),
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      bridgeId: input.bridgeId,
      conversationId: input.conversationId,
      turnId: input.turnId,
      processId: input.processId,
      destinationEpoch: input.destinationEpoch,
      bindingRevision: input.bindingRevision,
      status: "requested",
      summary: clampSummary(input.summary),
      fieldsJson: sanitizeFields(input.fields),
      createdAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .returning();
  if (!row) throw new Error("Failed to insert desk intent");
  return row;
}

export async function loadConversationDeskIntents(
  db: Db,
  workspaceId: string,
  conversationId: string,
  limit = 5,
): Promise<DeskIntentSummary[]> {
  if (limit <= 0) return [];
  const rows = await db
    .select({
      id: deskIntents.id,
      processId: deskIntents.processId,
      processName: processes.name,
      status: deskIntents.status,
      summary: deskIntents.summary,
      rejectionReason: deskIntents.rejectionReason,
      errorCode: deskIntents.errorCode,
      processRunId: deskIntents.processRunId,
      createdAt: deskIntents.createdAt,
      completedAt: deskIntents.completedAt,
    })
    .from(deskIntents)
    .leftJoin(
      processes,
      and(eq(processes.workspaceId, deskIntents.workspaceId), eq(processes.id, deskIntents.processId)),
    )
    .where(and(eq(deskIntents.workspaceId, workspaceId), eq(deskIntents.conversationId, conversationId)))
    .orderBy(
      sql`case when ${deskIntents.status} in ('requested', 'started') then 0 else 1 end asc`,
      desc(deskIntents.createdAt),
      desc(deskIntents.id),
    )
    .limit(Math.max(1, Math.trunc(limit)));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

export function activeDeskIntentProcessIds(
  intents: readonly Pick<DeskIntentSummary, "processId" | "status">[],
): Set<string> {
  const active = new Set<string>();
  for (const intent of intents) {
    if (intent.processId && (intent.status === "requested" || intent.status === "started")) {
      active.add(intent.processId);
    }
  }
  return active;
}

export async function loadActiveDeskIntentProcessIds(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ processId: deskIntents.processId })
    .from(deskIntents)
    .where(
      and(
        eq(deskIntents.workspaceId, workspaceId),
        eq(deskIntents.conversationId, conversationId),
        inArray(deskIntents.status, [...ACTIVE_DESK_INTENT_STATUSES]),
        isNotNull(deskIntents.processId),
      ),
    );
  const active = new Set<string>();
  for (const row of rows) {
    if (row.processId) active.add(row.processId);
  }
  return active;
}

export function formatDeskIntentsSummary(intents: readonly DeskIntentSummary[]): string | null {
  if (intents.length === 0) return null;
  let hasActive = false;
  const parts = intents.map((intent) => {
    const label = intent.processName?.trim() || intent.processId || "process";
    const details: string[] = [];
    const summary = intent.summary.trim();
    if (summary) details.push(clampText(summary, MAX_FORMATTED_SUMMARY));
    if (intent.status === "rejected" && intent.rejectionReason) {
      details.push(`reason=${intent.rejectionReason}`);
    }
    if (intent.status === "failed" && intent.errorCode) {
      details.push(`error=${intent.errorCode}`);
    }
    if (intent.status === "requested" || intent.status === "started") hasActive = true;
    return `${label}: ${intent.status}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
  });
  const base = parts.join("; ");
  return hasActive ? `${base} (active — do not trigger this process again)` : base;
}

async function processInfoFor(
  db: Db,
  workspaceId: string,
  processId: string | null,
): Promise<{ name: string; sectorId: string } | null> {
  if (!processId) return null;
  const [row] = await db
    .select({ name: processes.name, sectorId: processes.sectorId })
    .from(processes)
    .where(and(eq(processes.workspaceId, workspaceId), eq(processes.id, processId)))
    .limit(1);
  return row ?? null;
}

async function sectorExists(db: Db, workspaceId: string, sectorId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, sectorId)))
    .limit(1);
  return Boolean(row);
}

async function notifyAndMarkIntent(
  deps: AppDeps,
  intent: DeskIntentRow,
  opts: {
    status: "rejected" | "failed";
    reason: string;
    summary?: string | null;
    contactLabel?: string | null;
  },
): Promise<void> {
  if (intent.notifiedAt !== null) return;
  const processInfo = await processInfoFor(deps.db, intent.workspaceId, intent.processId);
  const notified = await notifyDeskIntentFailure(deps, {
    workspaceId: intent.workspaceId,
    conversationId: intent.conversationId,
    bridgeId: intent.bridgeId,
    intentId: intent.id,
    status: opts.status,
    reason: opts.reason,
    summary: opts.summary ?? (intent.summary || null),
    processName: processInfo?.name ?? null,
    processSectorId: processInfo?.sectorId ?? intent.sectorId,
    contactLabel: opts.contactLabel ?? null,
  });
  if (notified.length === 0) return;
  const at = deps.now();
  await deps.db
    .update(deskIntents)
    .set({ notifiedAt: at, updatedAt: at })
    .where(
      and(
        eq(deskIntents.workspaceId, intent.workspaceId),
        eq(deskIntents.id, intent.id),
        isNull(deskIntents.notifiedAt),
      ),
    );
}

async function loadIntentByRunId(db: Db, workspaceId: string, runId: string) {
  const [row] = await db
    .select()
    .from(deskIntents)
    .where(and(eq(deskIntents.workspaceId, workspaceId), eq(deskIntents.processRunId, runId)))
    .limit(1);
  return row ?? null;
}

async function linkRequestedIntent(db: Db, workspaceId: string, intentId: string, runId: string, now: Date) {
  const [row] = await db
    .update(deskIntents)
    .set({ status: "started", processRunId: runId, updatedAt: now })
    .where(
      and(
        eq(deskIntents.workspaceId, workspaceId),
        eq(deskIntents.id, intentId),
        eq(deskIntents.status, "requested"),
      ),
    )
    .returning();
  return row ?? null;
}

async function reconcileIfRunTerminal(deps: AppDeps, workspaceId: string, runId: string): Promise<void> {
  const [liveRun] = await deps.db
    .select({ status: processRuns.status, errorCode: processRuns.errorCode, error: processRuns.error })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, workspaceId), eq(processRuns.id, runId)))
    .limit(1);
  if (!liveRun || !isTerminalRunStatus(liveRun.status)) return;
  await reconcileDeskIntentRunTerminal(deps, {
    workspaceId,
    processRunId: runId,
    runStatus: liveRun.status,
    errorCode: liveRun.errorCode,
    error: liveRun.error,
  });
}

async function linkRunAndReconcile(
  deps: AppDeps,
  workspaceId: string,
  intentId: string,
  runId: string,
): Promise<void> {
  await linkRequestedIntent(deps.db, workspaceId, intentId, runId, deps.now());
  await reconcileIfRunTerminal(deps, workspaceId, runId);
}

export async function handleDeskProcessRequested(
  deps: AppDeps,
  launcher: ProcessLaunchPort,
  event: BusEvent,
  conv: {
    id: string;
    bridgeId: string;
    destinationEpoch: number;
    bindingRevision: number;
    contactName: string | null;
    contactHandle: string;
  },
): Promise<void> {
  const intentId = str(event.payload.intentId);
  const processId = str(event.payload.processId);
  const eventEpoch = posInt(event.payload.destinationEpoch);
  const eventBindingRev = posInt(event.payload.bindingRevision ?? event.payload.bridgeVersion);
  const contactLabel = conv.contactName?.trim() || conv.contactHandle;

  const findIntent = async (id: string) => {
    const [row] = await deps.db
      .select()
      .from(deskIntents)
      .where(
        and(
          eq(deskIntents.workspaceId, event.workspaceId),
          eq(deskIntents.id, id),
          eq(deskIntents.conversationId, conv.id),
          eq(deskIntents.bridgeId, conv.bridgeId),
        ),
      )
      .limit(1);
    return row ?? null;
  };

  let initialIntent: DeskIntentRow | null;
  if (intentId) {
    initialIntent = await findIntent(intentId);
    if (!initialIntent) return;
  } else {
    const derivedId = `din_ev_${event.id}`;
    initialIntent = await findIntent(derivedId);
    if (!initialIntent) {
      const validProcessId =
        processId && (await processInfoFor(deps.db, event.workspaceId, processId)) !== null
          ? processId
          : null;
      const validSectorId =
        event.sectorId && (await sectorExists(deps.db, event.workspaceId, event.sectorId))
          ? event.sectorId
          : null;
      await deps.db
        .insert(deskIntents)
        .values({
          id: derivedId,
          workspaceId: event.workspaceId,
          sectorId: validSectorId,
          bridgeId: conv.bridgeId,
          conversationId: conv.id,
          turnId: null,
          processId: validProcessId,
          destinationEpoch: conv.destinationEpoch,
          bindingRevision: eventBindingRev ?? conv.bindingRevision,
          status: "requested",
          summary: clampSummary(str(event.payload.summary) ?? ""),
          fieldsJson: sanitizeFields(event.payload.fields),
          createdAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .onConflictDoNothing();
      initialIntent = await findIntent(derivedId);
      if (!initialIntent) return;
    }
  }

  const lockKey = `${event.workspaceId}:${conv.id}:${initialIntent.processId ?? initialIntent.id}`;
  await withIntentLaunchLock(lockKey, async () => {
    const intent = await findIntent(initialIntent.id);
    if (!intent) return;

    const settleExistingTerminal = async (row: DeskIntentRow): Promise<boolean> => {
      if (row.status === "completed") return true;
      if (row.status === "started") {
        if (row.processRunId) await reconcileIfRunTerminal(deps, event.workspaceId, row.processRunId);
        return true;
      }
      if (row.status === "rejected" || row.status === "failed") {
        if (row.notifiedAt === null) {
          let failureSummary = row.summary || str(event.payload.summary);
          if (row.status === "failed" && row.processRunId) {
            const [run] = await deps.db
              .select({ error: processRuns.error })
              .from(processRuns)
              .where(
                and(eq(processRuns.workspaceId, event.workspaceId), eq(processRuns.id, row.processRunId)),
              )
              .limit(1);
            if (run?.error?.trim()) failureSummary = run.error.trim();
          }
          await notifyAndMarkIntent(deps, row, {
            status: row.status,
            reason:
              row.status === "rejected"
                ? (row.rejectionReason ?? row.errorCode ?? "rejected")
                : (row.errorCode ?? "process_failed"),
            summary: failureSummary,
            contactLabel,
          });
        }
        return true;
      }
      return false;
    };

    if (await settleExistingTerminal(intent)) return;

    const [existingRun] = await deps.db
      .select({ id: processRuns.id })
      .from(processRuns)
      .where(
        and(
          eq(processRuns.workspaceId, event.workspaceId),
          eq(processRuns.trigger, "desk"),
          ...(intent.processId ? [eq(processRuns.processId, intent.processId)] : []),
          or(
            eq(processRuns.dedupeKey, `desk:${event.id}`),
            eq(processRuns.sourceEventId, event.id),
            sql`${processRuns.input}->>'intentId' = ${intent.id}`,
          ),
        ),
      )
      .orderBy(desc(processRuns.createdAt), desc(processRuns.id))
      .limit(1);
    if (existingRun) {
      await linkRunAndReconcile(deps, event.workspaceId, intent.id, existingRun.id);
      return;
    }

    const rejectIntent = async (reason: string): Promise<void> => {
      const now = deps.now();
      await deps.db
        .update(deskIntents)
        .set({
          status: "rejected",
          rejectionReason: reason,
          errorCode: reason,
          completedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(deskIntents.workspaceId, event.workspaceId),
            eq(deskIntents.id, intent.id),
            eq(deskIntents.status, "requested"),
          ),
        );
      const [latest] = await deps.db
        .select()
        .from(deskIntents)
        .where(and(eq(deskIntents.workspaceId, event.workspaceId), eq(deskIntents.id, intent.id)))
        .limit(1);
      if (latest?.status !== "rejected" || latest.notifiedAt !== null) return;
      const effectiveReason = latest.rejectionReason ?? reason;
      log.info("desk.intent_rejected", { intentId: latest.id, eventId: event.id, reason: effectiveReason });
      await notifyAndMarkIntent(deps, latest, {
        status: "rejected",
        reason: effectiveReason,
        summary: latest.summary || str(event.payload.summary),
        contactLabel,
      });
    };

    const [bridge] = await deps.db
      .select({
        sectorId: bridges.sectorId,
        intakeProcessId: bridges.intakeProcessId,
        enabled: bridges.enabled,
        deskConfig: bridges.deskConfig,
        destinationEpoch: bridges.destinationEpoch,
        version: bridges.version,
      })
      .from(bridges)
      .where(and(eq(bridges.workspaceId, event.workspaceId), eq(bridges.id, conv.bridgeId)))
      .limit(1);
    const [convRow] = await deps.db
      .select({ destinationEpoch: convs.destinationEpoch })
      .from(convs)
      .where(and(eq(convs.workspaceId, event.workspaceId), eq(convs.id, conv.id)))
      .limit(1);

    if (!intent.processId) {
      await rejectIntent("process_removed");
      return;
    }
    const targetProcessId = intent.processId;
    if (!processId || processId !== targetProcessId) {
      await rejectIntent("invalid_payload");
      return;
    }
    if (!bridge || !convRow) {
      await rejectIntent("bridge_deleted");
      return;
    }
    if (
      bridge.destinationEpoch !== intent.destinationEpoch ||
      convRow.destinationEpoch !== intent.destinationEpoch ||
      (eventEpoch !== null && eventEpoch !== bridge.destinationEpoch)
    ) {
      await rejectIntent("destination_epoch_mismatch");
      return;
    }
    if (
      bridge.sectorId !== event.sectorId ||
      bridge.sectorId !== intent.sectorId ||
      bridge.intakeProcessId !== targetProcessId
    ) {
      await rejectIntent("rebound");
      return;
    }
    if (
      bridge.version !== intent.bindingRevision ||
      (eventBindingRev !== null && eventBindingRev !== bridge.version)
    ) {
      await rejectIntent("binding_revision_mismatch");
      return;
    }
    if (!bridge.enabled) {
      await rejectIntent("bridge_paused");
      return;
    }
    if (!(bridge.deskConfig.tools ?? []).includes("trigger_sector_process")) {
      await rejectIntent("tool_withdrawn");
      return;
    }

    const gate = await deps.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`desk-intent:${conv.id}`}, 0))`);
      const [current] = await tx
        .select()
        .from(deskIntents)
        .where(and(eq(deskIntents.workspaceId, event.workspaceId), eq(deskIntents.id, intent.id)))
        .limit(1);
      if (!current) return { kind: "missing" as const };
      if (current.status !== "requested") return { kind: "changed" as const, row: current };
      const cur = alias(deskIntents, "cur");
      const other = alias(deskIntents, "other");
      const [conflict] = await tx
        .select({ id: other.id })
        .from(cur)
        .innerJoin(
          other,
          and(
            eq(other.workspaceId, cur.workspaceId),
            eq(other.conversationId, cur.conversationId),
            eq(other.processId, cur.processId),
            ne(other.id, cur.id),
          ),
        )
        .where(
          and(
            eq(cur.workspaceId, event.workspaceId),
            eq(cur.id, intent.id),
            or(
              eq(other.status, "started"),
              and(
                eq(other.status, "requested"),
                or(
                  lt(other.createdAt, cur.createdAt),
                  and(eq(other.createdAt, cur.createdAt), lt(other.id, cur.id)),
                ),
              ),
            ),
          ),
        )
        .limit(1);
      if (conflict) return { kind: "duplicate" as const };
      return { kind: "proceed" as const };
    });

    if (gate.kind === "missing") return;
    if (gate.kind === "changed") {
      await settleExistingTerminal(gate.row);
      return;
    }
    if (gate.kind === "duplicate") {
      await rejectIntent("duplicate_active_intent");
      return;
    }

    let out: ProcessLaunchResult;
    try {
      out = await launcher.launch({
        workspaceId: event.workspaceId,
        processId: targetProcessId,
        trigger: "desk",
        untrusted: true,
        sourceEventId: event.id,
        dedupeKey: `desk:${event.id}`,
        startedBy: null,
        input: {
          conversationId: conv.id,
          bridgeId: conv.bridgeId,
          intentId: intent.id,
          summary: str(event.payload.summary) ?? intent.summary,
          fields: obj(event.payload.fields),
          leadFields: obj(event.payload.leadFields),
        },
      });
    } catch (err) {
      if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
        await rejectIntent(err.code || "validation_error");
        return;
      }
      throw err;
    }
    if (!out.ok) {
      await rejectIntent(out.reason);
      return;
    }

    await linkRunAndReconcile(deps, event.workspaceId, intent.id, out.run.id);
  });
}

export async function handleDeskProcessRunTerminal(deps: AppDeps, event: BusEvent): Promise<void> {
  if (event.subjectKind !== "process_run") return;
  const runStatus =
    event.type === "process.run_completed"
      ? "succeeded"
      : event.type === "process.run_failed"
        ? "failed"
        : event.type === "process.run_canceled"
          ? "canceled"
          : null;
  if (!runStatus) return;
  const processRunId = str(event.payload.processRunId) ?? event.subjectId;
  if (!processRunId) return;
  const [liveRun] = await deps.db
    .select({ errorCode: processRuns.errorCode, error: processRuns.error })
    .from(processRuns)
    .where(and(eq(processRuns.workspaceId, event.workspaceId), eq(processRuns.id, processRunId)))
    .limit(1);
  await reconcileDeskIntentRunTerminal(deps, {
    workspaceId: event.workspaceId,
    processRunId,
    runStatus,
    errorCode: liveRun?.errorCode ?? null,
    error: liveRun?.error ?? null,
  });
}

export async function reconcileDeskIntentRunTerminal(
  deps: AppDeps,
  input: {
    workspaceId: string;
    processRunId: string;
    runStatus: "succeeded" | "failed" | "canceled";
    errorCode?: string | null;
    error?: string | null;
  },
): Promise<void> {
  let intent = await loadIntentByRunId(deps.db, input.workspaceId, input.processRunId);
  let fallbackErrorCode: string | null = null;
  let fallbackError: string | null = null;
  if (!intent) {
    const [liveRun] = await deps.db
      .select({
        trigger: processRuns.trigger,
        processId: processRuns.processId,
        input: processRuns.input,
        errorCode: processRuns.errorCode,
        error: processRuns.error,
      })
      .from(processRuns)
      .where(and(eq(processRuns.workspaceId, input.workspaceId), eq(processRuns.id, input.processRunId)))
      .limit(1);
    if (liveRun?.trigger !== "desk") return;
    fallbackErrorCode = liveRun.errorCode;
    fallbackError = liveRun.error;
    const rawIntentId = obj(liveRun.input).intentId;
    const linkedIntentId = typeof rawIntentId === "string" ? rawIntentId.trim() : "";
    if (!linkedIntentId) return;
    const [candidate] = await deps.db
      .select()
      .from(deskIntents)
      .where(and(eq(deskIntents.workspaceId, input.workspaceId), eq(deskIntents.id, linkedIntentId)))
      .limit(1);
    if (!candidate || (candidate.processId && candidate.processId !== liveRun.processId)) return;
    if (candidate.status === "requested") {
      intent =
        (await linkRequestedIntent(
          deps.db,
          input.workspaceId,
          candidate.id,
          input.processRunId,
          deps.now(),
        )) ?? (await loadIntentByRunId(deps.db, input.workspaceId, input.processRunId));
    } else if (candidate.processRunId === input.processRunId) {
      intent = candidate;
    }
  }
  if (!intent) return;
  const now = deps.now();
  if (input.runStatus === "succeeded") {
    await deps.db
      .update(deskIntents)
      .set({ status: "completed", completedAt: now, updatedAt: now })
      .where(
        and(
          eq(deskIntents.workspaceId, input.workspaceId),
          eq(deskIntents.id, intent.id),
          eq(deskIntents.status, "started"),
        ),
      );
    return;
  }
  const code =
    input.errorCode?.trim() ||
    fallbackErrorCode?.trim() ||
    (input.runStatus === "canceled" ? "process_canceled" : "process_failed");
  await deps.db
    .update(deskIntents)
    .set({ status: "failed", errorCode: code, completedAt: now, updatedAt: now })
    .where(
      and(
        eq(deskIntents.workspaceId, input.workspaceId),
        eq(deskIntents.id, intent.id),
        eq(deskIntents.status, "started"),
      ),
    );
  const [latest] = await deps.db
    .select()
    .from(deskIntents)
    .where(and(eq(deskIntents.workspaceId, input.workspaceId), eq(deskIntents.id, intent.id)))
    .limit(1);
  if (latest?.status !== "failed" || latest.notifiedAt !== null) return;
  await notifyAndMarkIntent(deps, latest, {
    status: "failed",
    reason: latest.errorCode ?? code,
    summary: input.error?.trim() || fallbackError?.trim() || latest.summary || null,
  });
}
