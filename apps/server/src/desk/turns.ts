import { batchIdempotencyKey } from "@vanr/desk-runtime";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, gt, gte, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { sanitizeAttemptMeta } from "./facts";
import { hasHealthyCredentialShareLockInTx, hasHumanReplySinceInTx } from "./turn-lifecycle";

const {
  deskFromMeReconciliations,
  deskTurnAttempts,
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  sectors,
} = schema;

export type DeskTurnRow = typeof deskTurns.$inferSelect;
export type DeskTurnAttemptRow = typeof deskTurnAttempts.$inferSelect;
export type DeskTurnStatus = DeskTurnRow["status"];
export type DeskTurnAttemptStatus = DeskTurnAttemptRow["status"];
export type DeskTurnAttemptToolCall = DeskTurnAttemptRow["toolCallsJson"][number];
export type DeskTurnAttemptMeta = DeskTurnAttemptRow["metaJson"];

export {
  cancelConversationTurnsInTx,
  type DeskTurnHooksFactory,
  type DeskWorkerLifecycle,
  getDefaultDeskTurnHooks,
  getDeskWorkerLifecycle,
  reconcileDeskTurnsOnBridgeUpdateInTx,
  registerDefaultDeskTurnHooks,
  registerDeskWorkerLifecycle,
} from "./turn-lifecycle";

export const ACTIVE_DESK_TURN_STATUSES = [
  "pending",
  "running",
  "waiting_provider",
  "waiting_config",
] as const;

export const CLAIMABLE_DESK_TURN_STATUSES = ["pending", "waiting_provider"] as const;

export const TRANSIENT_DESK_ERROR_CODES = new Set(["overloaded", "network", "rate_limit", "timeout"]);
export const PROVIDER_WAIT_ERROR_CODES = new Set(["auth", "model_unavailable"]);

export const PROVIDER_BLOCKED_STOP_REASON = "provider_blocked";

export type DeskEscalationResult = {
  kind: "escalated" | "bridge_changed" | "canceled" | "superseded" | "ownership_lost";
};

export interface DeskTurnLimits {
  leaseMs: number;
  turnTimeoutMs: number;
  autoReplyDeadlineMs: number;
  minMaxWaitMs: number;
  maxWaitMultiplier: number;
  transientBackoffBaseMs: number;
  transientBackoffMaxMs: number;
  maxTransientRetries: number;
  fatalRetryDelayMs: number;
  maxFatalRetries: number;
  providerRetryDelayMs: number;
}

const DEFAULT_LIMITS: DeskTurnLimits = {
  leaseMs: 60_000,
  turnTimeoutMs: 120_000,
  autoReplyDeadlineMs: 30 * 60_000,
  minMaxWaitMs: 1_000,
  maxWaitMultiplier: 4,
  transientBackoffBaseMs: 2_000,
  transientBackoffMaxMs: 60_000,
  maxTransientRetries: 5,
  fatalRetryDelayMs: 1_000,
  maxFatalRetries: 1,
  providerRetryDelayMs: 15_000,
};

let activeLimits: DeskTurnLimits = { ...DEFAULT_LIMITS };

export function getDeskTurnLimits(): Readonly<DeskTurnLimits> {
  return activeLimits;
}

export function configureDeskTurnLimitsForTest(override?: Partial<DeskTurnLimits>): void {
  activeLimits = override ? { ...DEFAULT_LIMITS, ...override } : { ...DEFAULT_LIMITS };
}

export function computeDeskMaxWaitMs(quietMs: number): number {
  const q = Math.max(0, Math.trunc(quietMs));
  return Math.max(q * activeLimits.maxWaitMultiplier, q + activeLimits.minMaxWaitMs);
}

export function computeTransientBackoffMs(errorAttemptCount: number): number {
  const base = activeLimits.transientBackoffBaseMs;
  const max = activeLimits.transientBackoffMaxMs;
  return Math.min(max, base * 2 ** Math.max(0, errorAttemptCount - 1));
}

export const afterClock = (ms: number) =>
  sql`clock_timestamp() + ${Math.max(0, Math.trunc(ms))} * interval '1 millisecond'`;

const offsetClock = (ms: number) => sql`clock_timestamp() + ${Math.trunc(ms)} * interval '1 millisecond'`;

export const deskTurnLeaseLiveSql = () =>
  and(sql`${deskTurns.leaseUntil} is not null`, gt(deskTurns.leaseUntil, sql`clock_timestamp()`));

export const deskTurnLeaseExpiredSql = () =>
  or(isNull(deskTurns.leaseUntil), lte(deskTurns.leaseUntil, sql`clock_timestamp()`));

export async function upsertEligibleDeskTurnInTx(
  tx: Db,
  input: {
    workspaceId: string;
    sectorId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    bindingRevision: number;
    automationGeneration: number;
    inboundSeq: number;
    quietMs: number;
    maxWaitMs?: number;
    deadlineMs?: number;
  },
): Promise<{
  turn: DeskTurnRow;
  action: "created" | "coalesced" | "queued_behind_running" | "resumed_config";
  shouldAbortInFlight: boolean;
}> {
  const quietMs = Math.max(0, Math.trunc(input.quietMs));
  const maxWaitMs = input.maxWaitMs ?? computeDeskMaxWaitMs(quietMs);
  const deadlineMs = input.deadlineMs ?? activeLimits.autoReplyDeadlineMs;

  const [existing] = await tx
    .select()
    .from(deskTurns)
    .where(
      and(
        eq(deskTurns.conversationId, input.conversationId),
        inArray(deskTurns.status, [...ACTIVE_DESK_TURN_STATUSES]),
      ),
    )
    .for("update");

  if (!existing) {
    const [created] = await tx
      .insert(deskTurns)
      .values({
        id: newId("dtn"),
        workspaceId: input.workspaceId,
        sectorId: input.sectorId,
        bridgeId: input.bridgeId,
        conversationId: input.conversationId,
        destinationEpoch: input.destinationEpoch,
        bindingRevision: input.bindingRevision,
        automationGeneration: input.automationGeneration,
        firstInboundSeq: input.inboundSeq,
        lastInboundSeq: input.inboundSeq,
        wantedSeq: input.inboundSeq,
        claimedSeq: null,
        status: "pending",
        availableAt: afterClock(deadlineMs <= 0 ? 0 : quietMs),
        maxWaitAt: afterClock(maxWaitMs),
        autoReplyDeadlineAt: offsetClock(deadlineMs),
        createdAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .returning();
    if (!created) throw new Error("Failed to insert desk turn");
    return { turn: created, action: "created", shouldAbortInFlight: false };
  }

  if (existing.status === "running") {
    const [check] = await tx
      .select({
        beforeMaxWait: sql<boolean>`clock_timestamp() < ${deskTurns.maxWaitAt}`,
      })
      .from(deskTurns)
      .where(eq(deskTurns.id, existing.id));
    const [updated] = await tx
      .update(deskTurns)
      .set({
        wantedSeq: sql`greatest(${deskTurns.wantedSeq}, ${input.inboundSeq})`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, existing.id))
      .returning();
    if (!updated) throw new Error("Failed to update running desk turn");
    return {
      turn: updated,
      action: "queued_behind_running",
      shouldAbortInFlight: Boolean(check?.beforeMaxWait),
    };
  }

  if (existing.status === "waiting_config") {
    const [updated] = await tx
      .update(deskTurns)
      .set({
        sectorId: input.sectorId,
        bindingRevision: input.bindingRevision,
        automationGeneration: input.automationGeneration,
        firstInboundSeq: sql`least(${deskTurns.firstInboundSeq}, ${input.inboundSeq})`,
        lastInboundSeq: sql`greatest(${deskTurns.lastInboundSeq}, ${input.inboundSeq})`,
        wantedSeq: sql`greatest(${deskTurns.wantedSeq}, ${input.inboundSeq})`,
        claimedSeq: null,
        claimToken: null,
        leaseUntil: null,
        status: "pending",
        lastErrorCode: null,
        availableAt: afterClock(deadlineMs <= 0 ? 0 : quietMs),
        maxWaitAt: afterClock(maxWaitMs),
        autoReplyDeadlineAt: sql`least(${deskTurns.autoReplyDeadlineAt}, ${offsetClock(deadlineMs)})`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, existing.id))
      .returning();
    if (!updated) throw new Error("Failed to resume waiting_config desk turn");
    return { turn: updated, action: "resumed_config", shouldAbortInFlight: false };
  }

  const isProviderWait = existing.status === "waiting_provider";
  const [updated] = await tx
    .update(deskTurns)
    .set({
      sectorId: input.sectorId,
      bindingRevision: input.bindingRevision,
      automationGeneration: input.automationGeneration,
      firstInboundSeq: sql`least(${deskTurns.firstInboundSeq}, ${input.inboundSeq})`,
      lastInboundSeq: sql`greatest(${deskTurns.lastInboundSeq}, ${input.inboundSeq})`,
      wantedSeq: sql`greatest(${deskTurns.wantedSeq}, ${input.inboundSeq})`,
      autoReplyDeadlineAt: sql`least(${deskTurns.autoReplyDeadlineAt}, ${offsetClock(deadlineMs)})`,
      ...(isProviderWait
        ? {}
        : {
            status: "pending" as const,
            availableAt:
              existing.lastErrorCode !== null
                ? sql`greatest(${deskTurns.availableAt}, least(${afterClock(quietMs)}, ${deskTurns.maxWaitAt}))`
                : sql`least(${afterClock(quietMs)}, ${deskTurns.maxWaitAt})`,
          }),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(deskTurns.id, existing.id))
    .returning();
  if (!updated) throw new Error("Failed to coalesce desk turn");
  return { turn: updated, action: "coalesced", shouldAbortInFlight: false };
}

function claimableCondition(opts?: { turnId?: string; conversationId?: string }): SQL {
  const noEarlierPending = sql`not exists (
    select 1 from ${msgs} m
    where m.conversation_id = ${deskTurns.conversationId}
      and m.direction = 'inbound'
      and m.admission_status = 'pending'
      and m.inbound_seq is not null
      and m.inbound_seq < ${deskTurns.wantedSeq}
  )`;
  const noPendingFromMe = sql`not exists (
    select 1 from ${deskFromMeReconciliations} r
    where r.conversation_id = ${deskTurns.conversationId}
      and r.status = 'pending'
  )`;
  const dueReady = and(
    inArray(deskTurns.status, [...CLAIMABLE_DESK_TURN_STATUSES]),
    lte(deskTurns.availableAt, sql`clock_timestamp()`),
    noEarlierPending,
    noPendingFromMe,
  );
  const expiredRunning = and(
    eq(deskTurns.status, "running"),
    deskTurnLeaseExpiredSql(),
    noEarlierPending,
    noPendingFromMe,
  );
  const expiredWait = and(
    inArray(deskTurns.status, ["waiting_config", "waiting_provider"]),
    lte(deskTurns.autoReplyDeadlineAt, sql`clock_timestamp()`),
    noEarlierPending,
    noPendingFromMe,
  );
  const parts: (SQL | undefined)[] = [or(dueReady, expiredRunning, expiredWait)];
  if (opts?.turnId) parts.push(eq(deskTurns.id, opts.turnId));
  if (opts?.conversationId) parts.push(eq(deskTurns.conversationId, opts.conversationId));
  return and(...parts) as SQL;
}

export async function claimNextDeskTurn(
  db: Db,
  opts?: { leaseMs?: number; turnId?: string; conversationId?: string; skipPrecheck?: boolean },
): Promise<DeskTurnRow | null> {
  const leaseMs = Math.max(50, Math.trunc(opts?.leaseMs ?? activeLimits.leaseMs));
  const cond = claimableCondition(opts);
  if (!opts?.skipPrecheck) {
    const [peek] = await db.select({ id: deskTurns.id }).from(deskTurns).where(cond).limit(1);
    if (!peek) return null;
  }
  const claimToken = newId("dtc");
  return db.transaction(async (tx) => {
    const [due] = await tx
      .select({ id: deskTurns.id })
      .from(deskTurns)
      .where(cond)
      .orderBy(asc(deskTurns.availableAt), asc(deskTurns.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [claimed] = await tx
      .update(deskTurns)
      .set({
        status: "running",
        claimToken,
        leaseUntil: afterClock(leaseMs),
        attempts: sql`${deskTurns.attempts} + 1`,
        claimedSeq: sql`${deskTurns.wantedSeq}`,
        lastInboundSeq: sql`${deskTurns.wantedSeq}`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, due.id))
      .returning();
    return claimed ?? null;
  });
}

export async function renewDeskTurnLease(
  db: Db,
  turnId: string,
  claimToken: string,
  leaseMs: number,
): Promise<boolean> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const locked = await lockLiveRunningTurnInTx(tx, turnId, claimToken);
    if (!locked) return false;
    await tx
      .update(deskTurns)
      .set({
        leaseUntil: afterClock(Math.max(50, Math.trunc(leaseMs))),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, locked.turn.id));
    return true;
  });
}

export interface RecordDeskTurnAttemptInput {
  workspaceId: string;
  turnId: string;
  attemptNo: number;
  model?: string | null;
  credentialId?: string | null;
  status: DeskTurnAttemptStatus;
  stopReason?: string | null;
  errorCode?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  toolCalls?: readonly DeskTurnAttemptToolCall[];
  messageIds?: readonly string[];
  meta?: DeskTurnAttemptMeta | null;
}

function sanitizeToolCalls(calls?: readonly DeskTurnAttemptToolCall[]): DeskTurnAttemptToolCall[] {
  if (!calls?.length) return [];
  return calls.slice(0, 32).map((c) => ({
    tool: String(c.tool).slice(0, 80),
    ok: Boolean(c.ok),
    ...(c.errorCode ? { errorCode: String(c.errorCode).slice(0, 80) } : {}),
  }));
}

export async function recordDeskTurnAttempt(db: Db, input: RecordDeskTurnAttemptInput): Promise<void> {
  await db
    .insert(deskTurnAttempts)
    .values({
      id: newId("dta"),
      workspaceId: input.workspaceId,
      turnId: input.turnId,
      attemptNo: Math.max(1, Math.trunc(input.attemptNo)),
      model: input.model ? input.model.slice(0, 120) : null,
      credentialId: input.credentialId ? input.credentialId.slice(0, 120) : null,
      status: input.status,
      stopReason: input.stopReason ? input.stopReason.slice(0, 64) : null,
      errorCode: input.errorCode ? input.errorCode.slice(0, 120) : null,
      inputTokens: Math.max(0, Math.trunc(input.inputTokens ?? 0)),
      outputTokens: Math.max(0, Math.trunc(input.outputTokens ?? 0)),
      cacheReadTokens: Math.max(0, Math.trunc(input.cacheReadTokens ?? 0)),
      cacheWriteTokens: Math.max(0, Math.trunc(input.cacheWriteTokens ?? 0)),
      costUsd: Math.max(0, Number.isFinite(input.costUsd ?? 0) ? (input.costUsd ?? 0) : 0),
      latencyMs: Math.max(0, Math.trunc(input.latencyMs ?? 0)),
      toolCallsJson: sanitizeToolCalls(input.toolCalls),
      messageIdsJson: (input.messageIds ?? []).slice(0, 200),
      metaJson: sanitizeAttemptMeta(input.meta),
      createdAt: sql`clock_timestamp()`,
    })
    .onConflictDoNothing({ target: [deskTurnAttempts.turnId, deskTurnAttempts.attemptNo] });
}

type DeskTurnAttemptDetails = Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;

const recordTurnAttempt = (db: Db, turn: DeskTurnRow, attempt: DeskTurnAttemptDetails) =>
  recordDeskTurnAttempt(db, {
    workspaceId: turn.workspaceId,
    turnId: turn.id,
    attemptNo: turn.attempts,
    ...attempt,
  });

export async function countDeskTurnErrorAttempts(
  db: Db,
  turnId: string,
  kind: "transient" | "fatal",
): Promise<number> {
  const rows = await db
    .select({ errorCode: deskTurnAttempts.errorCode, stopReason: deskTurnAttempts.stopReason })
    .from(deskTurnAttempts)
    .where(
      and(
        eq(deskTurnAttempts.turnId, turnId),
        inArray(deskTurnAttempts.status, ["retryable_error", "fatal_error"]),
      ),
    );
  let count = 0;
  for (const r of rows) {
    if (r.stopReason === PROVIDER_BLOCKED_STOP_REASON) continue;
    if (r.errorCode !== null && PROVIDER_WAIT_ERROR_CODES.has(r.errorCode)) continue;
    const isTransient = r.errorCode !== null && TRANSIENT_DESK_ERROR_CODES.has(r.errorCode);
    if (kind === "transient" ? isTransient : !isTransient) count++;
  }
  return count;
}

async function lockLiveRunningTurnInTx(
  tx: Db,
  turnId: string,
  claimToken: string,
): Promise<{ turn: DeskTurnRow; beforeMaxWait: boolean } | null> {
  const [locked] = await tx.select().from(deskTurns).where(eq(deskTurns.id, turnId)).for("update");
  if (!locked) return null;
  const [turnClock] = await tx
    .select({
      leaseLive: sql<boolean>`(${deskTurns.leaseUntil} is not null and ${deskTurns.leaseUntil} > clock_timestamp())`,
      beforeMaxWait: sql<boolean>`clock_timestamp() < ${deskTurns.maxWaitAt}`,
    })
    .from(deskTurns)
    .where(eq(deskTurns.id, locked.id));
  if (locked.status !== "running" || locked.claimToken !== claimToken || !turnClock?.leaseLive) {
    return null;
  }
  return { turn: locked, beforeMaxWait: Boolean(turnClock.beforeMaxWait) };
}

export async function requeueDeskTurn(
  db: Db,
  input: {
    turnId: string;
    claimToken: string;
    status: "pending" | "waiting_provider";
    delayMs: number;
    lastErrorCode?: string | null;
    bindingRevision?: number;
    sectorId?: string | null;
    capAtMaxWait?: boolean;
    capAtDeadline?: boolean;
    workspaceId?: string;
    blockedCredentialKeys?: readonly string[];
    onRecovered?: () => void;
    attempt?: DeskTurnAttemptDetails;
  },
): Promise<boolean> {
  const nextAvailable = input.capAtMaxWait
    ? sql`least(${afterClock(input.delayMs)}, ${deskTurns.maxWaitAt})`
    : input.capAtDeadline
      ? sql`least(${afterClock(input.delayMs)}, ${deskTurns.autoReplyDeadlineAt})`
      : afterClock(input.delayMs);
  const res = await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const recovered =
      input.status === "waiting_provider" && input.workspaceId && input.blockedCredentialKeys?.length
        ? await hasHealthyCredentialShareLockInTx(tx, input.workspaceId, input.blockedCredentialKeys)
        : false;
    const live = await lockLiveRunningTurnInTx(tx, input.turnId, input.claimToken);
    if (!live) return null;
    const lastErrorCode = recovered ? null : input.lastErrorCode;
    await tx
      .update(deskTurns)
      .set({
        status: recovered ? "pending" : input.status,
        claimToken: null,
        leaseUntil: null,
        claimedSeq: null,
        lastInboundSeq: sql`${deskTurns.wantedSeq}`,
        availableAt: recovered ? afterClock(0) : nextAvailable,
        ...(lastErrorCode !== undefined ? { lastErrorCode } : {}),
        ...(input.bindingRevision !== undefined ? { bindingRevision: input.bindingRevision } : {}),
        ...(input.sectorId !== undefined ? { sectorId: input.sectorId } : {}),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, live.turn.id));
    if (input.attempt) await recordTurnAttempt(tx, live.turn, input.attempt);
    return { recovered };
  });
  if (!res) return false;
  if (res.recovered) input.onRecovered?.();
  return true;
}

export async function cancelClaimedDeskTurn(
  db: Db,
  input: {
    turnId: string;
    claimToken: string;
    reason: string;
    attempt?: DeskTurnAttemptDetails;
  },
): Promise<boolean> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const live = await lockLiveRunningTurnInTx(tx, input.turnId, input.claimToken);
    if (!live) return false;
    await tx
      .update(deskTurns)
      .set({
        status: "canceled",
        lastErrorCode: input.reason.slice(0, 120),
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, live.turn.id));
    if (input.attempt) await recordTurnAttempt(tx, live.turn, input.attempt);
    return true;
  });
}

export async function escalateClaimedDeskTurn(
  db: Db,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    reason: string;
    summary: string;
    errorCode: string;
    outcomeKind?: string;
    messageIds: readonly string[];
    expectedBridgeVersion?: number;
    expectedAutomationGeneration?: number;
    attempt?: DeskTurnAttemptDetails;
  },
): Promise<DeskEscalationResult> {
  const { turn } = input;
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [sector] = turn.sectorId
      ? await tx
          .select({ id: sectors.id, status: sectors.status, archivedAt: sectors.archivedAt })
          .from(sectors)
          .where(and(eq(sectors.workspaceId, turn.workspaceId), eq(sectors.id, turn.sectorId)))
          .for("share")
      : [];
    const [b] = await tx
      .select({
        id: bridges.id,
        sectorId: bridges.sectorId,
        destinationEpoch: bridges.destinationEpoch,
        enabled: bridges.enabled,
        version: bridges.version,
        autoReplyEnabled: bridges.autoReplyEnabled,
      })
      .from(bridges)
      .where(and(eq(bridges.workspaceId, turn.workspaceId), eq(bridges.id, turn.bridgeId)))
      .for("share");
    const [c] = await tx
      .select({
        id: convs.id,
        bridgeId: convs.bridgeId,
        destinationEpoch: convs.destinationEpoch,
        automationGeneration: convs.automationGeneration,
        autoReplyOverride: convs.autoReplyOverride,
        pauseReason: convs.pauseReason,
        status: convs.status,
      })
      .from(convs)
      .where(and(eq(convs.workspaceId, turn.workspaceId), eq(convs.id, turn.conversationId)))
      .for("no key update");
    const lockedRow = await lockLiveRunningTurnInTx(txDb, turn.id, input.claimToken);
    if (!lockedRow) return { kind: "ownership_lost" as const };
    const locked = lockedRow.turn;
    const expectedGen = input.expectedAutomationGeneration ?? locked.automationGeneration;
    const sectorActive = sector !== undefined && sector.status !== "paused" && sector.archivedAt === null;
    const autoOn =
      c !== undefined &&
      b !== undefined &&
      (c.autoReplyOverride === "on" || (c.autoReplyOverride === "inherit" && b.autoReplyEnabled));
    const compatible =
      b?.enabled &&
      b.destinationEpoch === locked.destinationEpoch &&
      b.sectorId === locked.sectorId &&
      c !== undefined &&
      c.bridgeId === b.id &&
      c.destinationEpoch === locked.destinationEpoch &&
      c.automationGeneration === expectedGen &&
      autoOn &&
      sectorActive;
    const allEligible = await tx
      .select({ id: msgs.id, createdAt: msgs.createdAt })
      .from(msgs)
      .where(
        and(
          eq(msgs.workspaceId, turn.workspaceId),
          eq(msgs.conversationId, turn.conversationId),
          eq(msgs.direction, "inbound"),
          eq(msgs.admissionStatus, "eligible"),
          gte(msgs.inboundSeq, locked.firstInboundSeq),
          lte(msgs.inboundSeq, locked.wantedSeq),
        ),
      )
      .orderBy(asc(msgs.inboundSeq), asc(msgs.id));
    const latestInboundAt = allEligible.at(-1)?.createdAt ?? locked.createdAt;
    const humanReplied = await hasHumanReplySinceInTx(
      txDb,
      turn.workspaceId,
      turn.conversationId,
      latestInboundAt,
    );
    const resolved = c?.status === "resolved";
    const humanHandled = Boolean(c?.pauseReason) || humanReplied;
    if (!compatible || resolved || humanHandled) {
      const cancelReason = resolved
        ? "conversation_resolved"
        : humanHandled
          ? "human_handled"
          : !b
            ? "bridge_deleted"
            : !b.enabled
              ? "bridge_paused"
              : b.sectorId !== locked.sectorId || b.destinationEpoch !== locked.destinationEpoch
                ? "bridge_config_changed"
                : !c || c.bridgeId !== b.id || c.destinationEpoch !== locked.destinationEpoch
                  ? "conversation_deleted"
                  : c.automationGeneration !== expectedGen
                    ? "turn_canceled"
                    : !autoOn
                      ? "auto_reply_disabled"
                      : "sector_paused";
      await tx
        .update(deskTurns)
        .set({
          status: "canceled",
          lastErrorCode: cancelReason,
          claimToken: null,
          leaseUntil: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(deskTurns.id, locked.id));
      if (input.attempt) {
        const attempt = { ...input.attempt, status: "canceled" as const, errorCode: cancelReason };
        await recordTurnAttempt(txDb, locked, attempt);
      }
      return { kind: "canceled" as const };
    }
    if (input.expectedBridgeVersion !== undefined && b.version !== input.expectedBridgeVersion) {
      return { kind: "bridge_changed" as const };
    }
    const claimedSeq = locked.claimedSeq ?? locked.lastInboundSeq;
    if (
      input.errorCode !== "auto_reply_deadline_exceeded" &&
      locked.wantedSeq > claimedSeq &&
      lockedRow.beforeMaxWait
    ) {
      return { kind: "superseded" as const };
    }
    const messageIds = allEligible.length > 0 ? allEligible.map((m) => m.id) : [...input.messageIds];
    const batchKey =
      messageIds.length > 0 ? batchIdempotencyKey(turn.conversationId, messageIds) : `desk-turn:${locked.id}`;
    await tx
      .update(deskTurns)
      .set({
        status: "escalated",
        outcomeKind: input.outcomeKind ?? "handoff",
        lastErrorCode: input.errorCode.slice(0, 120),
        batchKey,
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, locked.id));
    await tx
      .update(convs)
      .set({ status: "pending", bindingRevision: b.version, updatedAt: sql`clock_timestamp()` })
      .where(eq(convs.id, c.id));
    if (b.sectorId) {
      await insertDomainEvent(txDb, {
        workspaceId: turn.workspaceId,
        sectorId: b.sectorId,
        type: "desk.handoff_requested",
        subjectKind: "desk_conversation",
        subjectId: c.id,
        actor: null,
        untrusted: true,
        source: `desk:${b.id}`,
        dedupeKey: `${batchKey}:handoff:turn:${locked.id}`,
        payload: {
          bridgeId: b.id,
          conversationId: c.id,
          messageIds,
          batchKey,
          turnId: locked.id,
          reason: input.reason,
          summary: input.summary,
          errorCode: input.errorCode,
          leadFields: {},
        },
      });
    }
    if (input.attempt) await recordTurnAttempt(txDb, locked, { ...input.attempt, messageIds });
    return { kind: "escalated" as const };
  });
}

export async function spawnFollowUpTurnInTx(
  tx: Db,
  completedTurn: DeskTurnRow,
  quietMs: number,
  maxWaitMs?: number,
  deadlineMs?: number,
): Promise<DeskTurnRow | null> {
  const claimedSeq = completedTurn.claimedSeq ?? completedTurn.lastInboundSeq;
  if (completedTurn.wantedSeq <= claimedSeq) return null;
  const [nextMsg] = await tx
    .select({ seq: msgs.inboundSeq, createdAt: msgs.createdAt })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, completedTurn.workspaceId),
        eq(msgs.conversationId, completedTurn.conversationId),
        eq(msgs.direction, "inbound"),
        eq(msgs.admissionStatus, "eligible"),
        gt(msgs.inboundSeq, claimedSeq),
      ),
    )
    .orderBy(asc(msgs.inboundSeq))
    .limit(1);
  const firstSeq = nextMsg?.seq;
  const firstCreatedAt = nextMsg?.createdAt;
  if (firstSeq === null || firstSeq === undefined || !firstCreatedAt) return null;
  const q = Math.max(0, Math.trunc(quietMs));
  const mw = maxWaitMs ?? computeDeskMaxWaitMs(q);
  const dl = deadlineMs ?? activeLimits.autoReplyDeadlineMs;
  const lastSeq = Math.max(firstSeq, completedTurn.wantedSeq);
  const [created] = await tx
    .insert(deskTurns)
    .values({
      id: newId("dtn"),
      workspaceId: completedTurn.workspaceId,
      sectorId: completedTurn.sectorId,
      bridgeId: completedTurn.bridgeId,
      conversationId: completedTurn.conversationId,
      destinationEpoch: completedTurn.destinationEpoch,
      bindingRevision: completedTurn.bindingRevision,
      automationGeneration: completedTurn.automationGeneration,
      firstInboundSeq: firstSeq,
      lastInboundSeq: lastSeq,
      wantedSeq: lastSeq,
      claimedSeq: null,
      status: "pending",
      availableAt: afterClock(q),
      maxWaitAt: afterClock(mw),
      autoReplyDeadlineAt: sql`${firstCreatedAt.toISOString()}::timestamptz + ${Math.trunc(dl)} * interval '1 millisecond'`,
      createdAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .returning();
  return created ?? null;
}

export async function nextPendingDeskTurnDelayMs(db: Db, conversationId?: string): Promise<number | null> {
  const where = [
    inArray(deskTurns.status, [...CLAIMABLE_DESK_TURN_STATUSES]),
    conversationId ? eq(deskTurns.conversationId, conversationId) : undefined,
  ];
  const [row] = await db
    .select({
      delayMs: sql<number>`greatest(0, ceil(extract(epoch from (${deskTurns.availableAt} - clock_timestamp())) * 1000))::int`,
    })
    .from(deskTurns)
    .where(and(...where))
    .orderBy(asc(deskTurns.availableAt))
    .limit(1);
  return row ? Number(row.delayMs) : null;
}
