import { batchIdempotencyKey } from "@vanr/desk-runtime";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm";

const {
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

type BridgeRow = typeof bridges.$inferSelect;

export const ACTIVE_DESK_TURN_STATUSES = [
  "pending",
  "running",
  "waiting_provider",
  "waiting_config",
] as const;

export const CLAIMABLE_DESK_TURN_STATUSES = ["pending", "waiting_provider"] as const;

export const TRANSIENT_DESK_ERROR_CODES = new Set(["overloaded", "network", "rate_limit"]);

export interface DeskTurnLimits {
  leaseMs: number;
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

const afterClock = (ms: number) =>
  sql`clock_timestamp() + ${Math.max(0, Math.trunc(ms))} * interval '1 millisecond'`;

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
        availableAt: afterClock(quietMs),
        maxWaitAt: afterClock(maxWaitMs),
        autoReplyDeadlineAt: afterClock(deadlineMs),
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
        lastInboundSeq: sql`greatest(${deskTurns.lastInboundSeq}, ${input.inboundSeq})`,
        wantedSeq: sql`greatest(${deskTurns.wantedSeq}, ${input.inboundSeq})`,
        claimedSeq: null,
        claimToken: null,
        leaseUntil: null,
        status: "pending",
        lastErrorCode: null,
        availableAt: afterClock(quietMs),
        maxWaitAt: afterClock(maxWaitMs),
        autoReplyDeadlineAt: afterClock(deadlineMs),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, existing.id))
      .returning();
    if (!updated) throw new Error("Failed to resume waiting_config desk turn");
    return { turn: updated, action: "resumed_config", shouldAbortInFlight: false };
  }

  const [updated] = await tx
    .update(deskTurns)
    .set({
      sectorId: input.sectorId,
      bindingRevision: input.bindingRevision,
      automationGeneration: input.automationGeneration,
      lastInboundSeq: sql`greatest(${deskTurns.lastInboundSeq}, ${input.inboundSeq})`,
      wantedSeq: sql`greatest(${deskTurns.wantedSeq}, ${input.inboundSeq})`,
      status: "pending",
      availableAt: sql`least(${afterClock(quietMs)}, ${deskTurns.maxWaitAt})`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(deskTurns.id, existing.id))
    .returning();
  if (!updated) throw new Error("Failed to coalesce desk turn");
  return { turn: updated, action: "coalesced", shouldAbortInFlight: false };
}

function claimableCondition(opts?: { turnId?: string; conversationId?: string }): SQL {
  const dueReady = and(
    inArray(deskTurns.status, [...CLAIMABLE_DESK_TURN_STATUSES]),
    lte(deskTurns.availableAt, sql`clock_timestamp()`),
  );
  const expiredRunning = and(eq(deskTurns.status, "running"), deskTurnLeaseExpiredSql());
  const parts: (SQL | undefined)[] = [or(dueReady, expiredRunning)];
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
  const [row] = await db
    .update(deskTurns)
    .set({
      leaseUntil: afterClock(Math.max(50, Math.trunc(leaseMs))),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.id, turnId),
        eq(deskTurns.status, "running"),
        eq(deskTurns.claimToken, claimToken),
        deskTurnLeaseLiveSql(),
      ),
    )
    .returning({ id: deskTurns.id });
  return Boolean(row);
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
      createdAt: sql`clock_timestamp()`,
    })
    .onConflictDoNothing({ target: [deskTurnAttempts.turnId, deskTurnAttempts.attemptNo] });
}

export async function countDeskTurnErrorAttempts(
  db: Db,
  turnId: string,
  kind: "transient" | "fatal",
): Promise<number> {
  const rows = await db
    .select({ errorCode: deskTurnAttempts.errorCode, status: deskTurnAttempts.status })
    .from(deskTurnAttempts)
    .where(
      and(
        eq(deskTurnAttempts.turnId, turnId),
        inArray(deskTurnAttempts.status, ["retryable_error", "fatal_error"]),
      ),
    );
  let count = 0;
  for (const r of rows) {
    const isTransient = r.errorCode !== null && TRANSIENT_DESK_ERROR_CODES.has(r.errorCode);
    if (kind === "transient" ? isTransient : !isTransient) count++;
  }
  return count;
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
  },
): Promise<boolean> {
  const nextAvailable = input.capAtMaxWait
    ? sql`least(${afterClock(input.delayMs)}, ${deskTurns.maxWaitAt})`
    : afterClock(input.delayMs);
  const [row] = await db
    .update(deskTurns)
    .set({
      status: input.status,
      claimToken: null,
      leaseUntil: null,
      claimedSeq: null,
      lastInboundSeq: sql`${deskTurns.wantedSeq}`,
      availableAt: nextAvailable,
      ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : {}),
      ...(input.bindingRevision !== undefined ? { bindingRevision: input.bindingRevision } : {}),
      ...(input.sectorId !== undefined ? { sectorId: input.sectorId } : {}),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.id, input.turnId),
        eq(deskTurns.status, "running"),
        eq(deskTurns.claimToken, input.claimToken),
      ),
    )
    .returning({ id: deskTurns.id });
  return Boolean(row);
}

export async function cancelClaimedDeskTurn(
  db: Db,
  input: { turnId: string; claimToken: string; reason: string },
): Promise<boolean> {
  const [row] = await db
    .update(deskTurns)
    .set({
      status: "canceled",
      lastErrorCode: input.reason.slice(0, 120),
      claimToken: null,
      leaseUntil: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.id, input.turnId),
        eq(deskTurns.status, "running"),
        eq(deskTurns.claimToken, input.claimToken),
      ),
    )
    .returning({ id: deskTurns.id });
  return Boolean(row);
}

export async function escalateClaimedDeskTurn(
  db: Db,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    reason: string;
    summary: string;
    errorCode: string;
    messageIds: readonly string[];
    attempt?: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
  },
): Promise<boolean> {
  const { turn } = input;
  const batchKey =
    input.messageIds.length > 0
      ? batchIdempotencyKey(turn.conversationId, input.messageIds)
      : `desk-turn:${turn.id}`;
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    if (turn.sectorId) {
      await tx
        .select({ id: sectors.id })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, turn.workspaceId), eq(sectors.id, turn.sectorId)))
        .for("share");
    }
    const [b] = await tx
      .select({ id: bridges.id, sectorId: bridges.sectorId, destinationEpoch: bridges.destinationEpoch })
      .from(bridges)
      .where(and(eq(bridges.workspaceId, turn.workspaceId), eq(bridges.id, turn.bridgeId)))
      .for("share");
    const [c] = await tx
      .select({ id: convs.id })
      .from(convs)
      .where(and(eq(convs.workspaceId, turn.workspaceId), eq(convs.id, turn.conversationId)))
      .for("no key update");
    const [locked] = await tx
      .select()
      .from(deskTurns)
      .where(
        and(
          eq(deskTurns.id, turn.id),
          eq(deskTurns.status, "running"),
          eq(deskTurns.claimToken, input.claimToken),
          deskTurnLeaseLiveSql(),
        ),
      )
      .for("update");
    if (!locked) return false;

    await tx
      .update(deskTurns)
      .set({
        status: "escalated",
        outcomeKind: "handoff",
        lastErrorCode: input.errorCode.slice(0, 120),
        batchKey,
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(deskTurns.id, locked.id));

    if (c) {
      await tx
        .update(convs)
        .set({ status: "pending", updatedAt: sql`clock_timestamp()` })
        .where(eq(convs.id, c.id));
    }

    const effectiveSectorId = b?.sectorId ?? locked.sectorId;
    if (b && c && effectiveSectorId) {
      await insertDomainEvent(txDb, {
        workspaceId: turn.workspaceId,
        sectorId: effectiveSectorId,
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
          messageIds: [...input.messageIds],
          batchKey,
          turnId: locked.id,
          reason: input.reason,
          summary: input.summary,
          errorCode: input.errorCode,
          leadFields: {},
        },
      });
    }

    if (input.attempt) {
      await recordDeskTurnAttempt(txDb, {
        workspaceId: turn.workspaceId,
        turnId: locked.id,
        attemptNo: locked.attempts,
        ...input.attempt,
      });
    }
    return true;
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
    .select({ seq: msgs.inboundSeq })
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
  if (firstSeq === null || firstSeq === undefined) return null;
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
      autoReplyDeadlineAt: afterClock(dl),
      createdAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .returning();
  return created ?? null;
}

export async function cancelConversationTurnsInTx(
  tx: Db,
  workspaceId: string,
  conversationId: string,
  reason: string,
): Promise<number> {
  await tx
    .update(convs)
    .set({
      automationGeneration: sql`${convs.automationGeneration} + 1`,
    })
    .where(and(eq(convs.workspaceId, workspaceId), eq(convs.id, conversationId)));

  const canceled = await tx
    .update(deskTurns)
    .set({
      status: "canceled",
      lastErrorCode: reason.slice(0, 120),
      claimToken: null,
      leaseUntil: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.workspaceId, workspaceId),
        eq(deskTurns.conversationId, conversationId),
        inArray(deskTurns.status, [...ACTIVE_DESK_TURN_STATUSES]),
      ),
    )
    .returning({ id: deskTurns.id });
  return canceled.length;
}

export async function reconcileDeskTurnsOnBridgeUpdateInTx(
  tx: Db,
  prev: Pick<
    BridgeRow,
    "id" | "workspaceId" | "sectorId" | "destinationEpoch" | "enabled" | "autoReplyEnabled"
  >,
  next: Pick<
    BridgeRow,
    "id" | "workspaceId" | "sectorId" | "destinationEpoch" | "enabled" | "autoReplyEnabled" | "version"
  >,
  reason: string,
): Promise<{ replanned: number; canceled: number }> {
  const incompatible =
    !next.enabled ||
    next.sectorId === null ||
    next.sectorId !== prev.sectorId ||
    next.destinationEpoch !== prev.destinationEpoch;

  if (incompatible) {
    const canceled = await tx
      .update(deskTurns)
      .set({
        status: "canceled",
        lastErrorCode: reason.slice(0, 120),
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(deskTurns.workspaceId, next.workspaceId),
          eq(deskTurns.bridgeId, next.id),
          inArray(deskTurns.status, [...ACTIVE_DESK_TURN_STATUSES]),
        ),
      )
      .returning({ id: deskTurns.id });
    return { replanned: 0, canceled: canceled.length };
  }

  let canceledCount = 0;
  if (!next.autoReplyEnabled) {
    const offConvs = tx
      .select({ id: convs.id })
      .from(convs)
      .where(
        and(
          eq(convs.workspaceId, next.workspaceId),
          eq(convs.bridgeId, next.id),
          ne(convs.autoReplyOverride, "on"),
        ),
      );
    const canceled = await tx
      .update(deskTurns)
      .set({
        status: "canceled",
        lastErrorCode: "auto_reply_disabled",
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(deskTurns.workspaceId, next.workspaceId),
          eq(deskTurns.bridgeId, next.id),
          inArray(deskTurns.conversationId, offConvs),
          inArray(deskTurns.status, [...ACTIVE_DESK_TURN_STATUSES]),
        ),
      )
      .returning({ id: deskTurns.id });
    canceledCount = canceled.length;
  }

  const replanned = await tx
    .update(deskTurns)
    .set({
      bindingRevision: next.version,
      status: "pending",
      lastErrorCode: null,
      availableAt: sql`case when ${deskTurns.status} = 'waiting_config' then clock_timestamp() else least(${deskTurns.availableAt}, ${deskTurns.maxWaitAt}) end`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(deskTurns.workspaceId, next.workspaceId),
        eq(deskTurns.bridgeId, next.id),
        inArray(deskTurns.status, ["pending", "waiting_provider", "waiting_config"]),
      ),
    )
    .returning({ id: deskTurns.id });
  return { replanned: replanned.length, canceled: canceledCount };
}

export interface DeskWorkerLifecycle {
  cancelBridge(deps: { config: object }, bridgeId: string, reason: string): void;
  cancelConversation(
    deps: { config: object },
    bridgeId: string,
    epoch: number,
    conversationId: string,
    reason: string,
  ): void;
  idle(deps: { config: object }): Promise<void>;
  stop(deps: { config: object }): Promise<void>;
  reset(deps: { config: object }): void;
}

let workerLifecycle: DeskWorkerLifecycle | null = null;

export function registerDeskWorkerLifecycle(lc: DeskWorkerLifecycle): void {
  workerLifecycle = lc;
}

export function getDeskWorkerLifecycle(): DeskWorkerLifecycle | null {
  return workerLifecycle;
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
