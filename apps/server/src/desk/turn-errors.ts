import { costUsd } from "@vanr/core/usage";
import { type DeskToolCallSummary, deskTurnErrorTelemetry } from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { PRICES } from "@vanr/engine/models/prices";
import { billedUsage, ModelError, type Usage } from "@vanr/engine/models/types";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { autoReplyOn, type DeskTurnHooks, isGrantRevokedError } from "../integrations/desk-compiler";
import type { DeskFenceReason } from "../integrations/desk-turn-helpers";
import { log } from "../logger";
import { sectorStopped } from "../sectors";
import { emitDeskConversationEvent } from "./access";
import {
  cancelClaimedDeskTurn,
  computeTransientBackoffMs,
  countDeskTurnErrorAttempts,
  type DeskEscalationResult,
  type DeskTurnRow,
  escalateClaimedDeskTurn,
  getDeskTurnLimits,
  PROVIDER_BLOCKED_STOP_REASON,
  type RecordDeskTurnAttemptInput,
  recordDeskTurnAttempt,
  requeueDeskTurn,
  spawnFollowUpTurnInTx,
  TRANSIENT_DESK_ERROR_CODES,
} from "./turns";

const {
  deskCredentialHealth,
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  sectors,
} = schema;

export const MAX_TRACKED_DELAY_MS = 5_000;

export function usageCostUsd(
  model: {
    model: string;
    test: boolean;
    provider: { priceBook?: typeof PRICES; keySource?: "platform" | "workspace" | "plan" };
  },
  usage: Usage,
  at: Date,
): number {
  if (model.test) return 0;
  try {
    return costUsd(model.provider.priceBook ?? PRICES, {
      model: model.model,
      usage,
      keySource: model.provider.keySource,
      at,
    });
  } catch {
    return 0;
  }
}

export async function canRetryTurnBeforeDeadline(
  deps: Pick<AppDeps, "db">,
  turnId: string,
  delayMs: number,
): Promise<boolean> {
  const [row] = await deps.db
    .select({
      ok: sql<boolean>`clock_timestamp() + ${Math.max(0, Math.trunc(delayMs))} * interval '1 millisecond' < ${deskTurns.autoReplyDeadlineAt}`,
    })
    .from(deskTurns)
    .where(eq(deskTurns.id, turnId));
  return Boolean(row?.ok);
}

export async function replanOrCancelBridgeTurn(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    hooks: DeskTurnHooks;
    credentialId: string | null;
    attemptStatus: "fenced" | "canceled";
    errorCode: string;
    latencyMs: number;
    messageIds: readonly string[];
    modelName?: string | null;
    metrics?: Partial<
      Pick<
        RecordDeskTurnAttemptInput,
        "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "toolCalls"
      >
    >;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const { turn, claimToken, hooks } = input;
  const [liveBridge] = await deps.db
    .select()
    .from(bridges)
    .where(and(eq(bridges.workspaceId, turn.workspaceId), eq(bridges.id, turn.bridgeId)));
  const [liveConv] = await deps.db
    .select()
    .from(convs)
    .where(and(eq(convs.workspaceId, turn.workspaceId), eq(convs.id, turn.conversationId)));
  const liveSector = liveBridge?.sectorId
    ? (
        await deps.db
          .select()
          .from(sectors)
          .where(and(eq(sectors.workspaceId, liveBridge.workspaceId), eq(sectors.id, liveBridge.sectorId)))
      )[0]
    : undefined;
  const compatible =
    liveBridge !== undefined &&
    liveConv !== undefined &&
    liveSector !== undefined &&
    liveBridge.enabled &&
    liveBridge.destinationEpoch === turn.destinationEpoch &&
    liveBridge.sectorId === turn.sectorId &&
    liveConv.destinationEpoch === turn.destinationEpoch &&
    liveConv.automationGeneration === turn.automationGeneration &&
    autoReplyOn(liveBridge, liveConv) &&
    !sectorStopped(liveSector) &&
    Boolean(await hooks.admit(liveBridge, liveConv));
  const attempt = {
    model: input.modelName ?? null,
    credentialId: input.credentialId,
    status: compatible ? input.attemptStatus : ("canceled" as const),
    errorCode: input.errorCode,
    inputTokens: input.metrics?.inputTokens ?? 0,
    outputTokens: input.metrics?.outputTokens ?? 0,
    cacheReadTokens: input.metrics?.cacheReadTokens ?? 0,
    cacheWriteTokens: input.metrics?.cacheWriteTokens ?? 0,
    costUsd: input.metrics?.costUsd ?? 0,
    toolCalls: input.metrics?.toolCalls ?? [],
    latencyMs: input.latencyMs,
    messageIds: input.messageIds,
  };
  if (compatible && liveBridge) {
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: 0,
      lastErrorCode: null,
      bindingRevision: liveBridge.version,
      attempt,
    });
    if (requeued) input.scheduleWake?.(turn.conversationId, 0, true);
    return;
  }
  await cancelClaimedDeskTurn(deps.db, { turnId: turn.id, claimToken, reason: input.errorCode, attempt });
}

export async function requeueIfSupersededBeforeMaxWait(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    claimedSeq: number;
    quietMs: number;
    attempt: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<boolean> {
  const { turn, claimToken, claimedSeq, quietMs } = input;
  const [freshTurn] = await deps.db
    .select({
      wantedSeq: deskTurns.wantedSeq,
      beforeMaxWait: sql<boolean>`clock_timestamp() < ${deskTurns.maxWaitAt}`,
    })
    .from(deskTurns)
    .where(eq(deskTurns.id, turn.id));
  if (!freshTurn || freshTurn.wantedSeq <= claimedSeq || !freshTurn.beforeMaxWait) return false;
  const requeued = await requeueDeskTurn(deps.db, {
    turnId: turn.id,
    claimToken,
    status: "pending",
    delayMs: quietMs,
    capAtMaxWait: true,
    lastErrorCode: null,
    attempt: { ...input.attempt, status: "fenced", errorCode: "superseded" },
  });
  if (requeued) input.scheduleWake?.(turn.conversationId, quietMs, true);
  return requeued;
}

export async function settleEscalationResult(
  deps: AppDeps,
  res: DeskEscalationResult,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    claimedSeq: number;
    quietMs: number;
    hooks: DeskTurnHooks;
    credentialId: string | null;
    modelName: string | null;
    inboundIds: readonly string[];
    latencyMs: number;
    attempt: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  if (res.kind === "escalated") {
    await emitDeskConversationEvent(deps, input.turn.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: input.turn.conversationId,
      bridgeId: input.turn.bridgeId,
    });
    return;
  }
  if (res.kind === "bridge_changed") {
    await replanOrCancelBridgeTurn(deps, {
      turn: input.turn,
      claimToken: input.claimToken,
      hooks: input.hooks,
      credentialId: input.credentialId,
      attemptStatus: "fenced",
      errorCode: "bridge_config_changed",
      latencyMs: input.latencyMs,
      messageIds: input.inboundIds,
      modelName: input.modelName,
      metrics: input.attempt,
      scheduleWake: input.scheduleWake,
    });
    return;
  }
  if (res.kind === "superseded") {
    const requeued = await requeueIfSupersededBeforeMaxWait(deps, {
      turn: input.turn,
      claimToken: input.claimToken,
      claimedSeq: input.claimedSeq,
      quietMs: input.quietMs,
      attempt: input.attempt,
      scheduleWake: input.scheduleWake,
    });
    if (!requeued) {
      const fallback = await requeueDeskTurn(deps.db, {
        turnId: input.turn.id,
        claimToken: input.claimToken,
        status: "pending",
        delayMs: input.quietMs,
        capAtMaxWait: true,
        lastErrorCode: null,
        attempt: { ...input.attempt, status: "fenced", errorCode: "superseded" },
      });
      if (fallback) input.scheduleWake?.(input.turn.conversationId, input.quietMs, true);
    }
  }
}

type ExecutionModel = Parameters<typeof usageCostUsd>[0];

function executionMetrics(
  deps: AppDeps,
  model: ExecutionModel | null,
  err: unknown,
  fallback?: { usage?: Usage; toolCalls?: readonly DeskToolCallSummary[] },
) {
  const telemetry = deskTurnErrorTelemetry(err);
  const billed = fallback?.usage ?? telemetry?.usage ?? billedUsage(err);
  return {
    model: model?.model ?? null,
    inputTokens: billed?.inputTokens ?? 0,
    outputTokens: billed?.outputTokens ?? 0,
    cacheReadTokens: billed?.cachedTokens ?? 0,
    cacheWriteTokens: billed?.cacheWriteTokens ?? 0,
    costUsd: model && billed ? usageCostUsd(model, billed, deps.now()) : 0,
    toolCalls: fallback?.toolCalls ?? telemetry?.toolCalls ?? [],
  };
}

export async function handleDeskTurnExecutionError(
  deps: AppDeps,
  input: {
    err: unknown;
    turn: DeskTurnRow;
    claimToken: string;
    claimedSeq: number;
    quietMs: number;
    hooks: DeskTurnHooks;
    model: ExecutionModel | null;
    credentialId: string | null;
    inboundIds: readonly string[];
    latencyMs: number;
    localSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    expectedBridgeVersion?: number;
    expectedAutomationGeneration?: number;
    fallbackTelemetry?: { usage?: Usage; toolCalls?: readonly DeskToolCallSummary[] };
    isShuttingDown?: () => boolean;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const { err, turn, claimToken, claimedSeq, quietMs, hooks, model, credentialId, inboundIds } = input;
  const limits = getDeskTurnLimits();
  const modelName = model?.model ?? null;
  const baseMetrics = {
    ...executionMetrics(deps, model, err, input.fallbackTelemetry),
    credentialId,
    latencyMs: input.latencyMs,
    messageIds: inboundIds,
  };

  if (isGrantRevokedError(err)) {
    await replanOrCancelBridgeTurn(deps, {
      turn,
      claimToken,
      hooks,
      credentialId,
      attemptStatus: "fenced",
      errorCode: "bridge_config_changed",
      latencyMs: input.latencyMs,
      messageIds: inboundIds,
      modelName,
      metrics: baseMetrics,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  if (input.localSignal.aborted) {
    if (input.isShuttingDown?.()) {
      await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "pending",
        delayMs: 0,
      });
      return;
    }
    const superseded = await requeueIfSupersededBeforeMaxWait(deps, {
      turn,
      claimToken,
      claimedSeq,
      quietMs,
      attempt: {
        ...baseMetrics,
        status: "fenced",
        errorCode: "superseded",
      },
      scheduleWake: input.scheduleWake,
    });
    if (superseded) return;
    await replanOrCancelBridgeTurn(deps, {
      turn,
      claimToken,
      hooks,
      credentialId,
      attemptStatus: "fenced",
      errorCode: "bridge_config_changed",
      latencyMs: input.latencyMs,
      messageIds: inboundIds,
      modelName,
      metrics: baseMetrics,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  const timedOut = input.timeoutSignal.aborted && !input.localSignal.aborted;
  const errorCode = timedOut ? "timeout" : err instanceof ModelError ? err.code : "unexpected_error";
  const attemptMetrics = { ...baseMetrics, errorCode };

  const escalateWith = async (reason: string, summary: string) => {
    const attempt = { status: "fatal_error" as const, ...attemptMetrics };
    const res = await escalateClaimedDeskTurn(deps.db, {
      turn,
      claimToken,
      reason,
      summary,
      errorCode,
      messageIds: inboundIds,
      expectedBridgeVersion: input.expectedBridgeVersion,
      expectedAutomationGeneration: input.expectedAutomationGeneration,
      attempt,
    });
    await settleEscalationResult(deps, res, {
      turn,
      claimToken,
      claimedSeq,
      quietMs,
      hooks,
      credentialId,
      modelName,
      inboundIds,
      latencyMs: input.latencyMs,
      attempt,
      scheduleWake: input.scheduleWake,
    });
  };

  if (errorCode === "auth") {
    if (await canRetryTurnBeforeDeadline(deps, turn.id, 0)) {
      await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "waiting_provider",
        delayMs: limits.providerRetryDelayMs,
        capAtDeadline: true,
        lastErrorCode: errorCode,
        attempt: { status: "retryable_error", ...attemptMetrics },
      });
    } else {
      await escalateExpiredDeskTurn(deps, turn, claimToken, inboundIds, input.latencyMs);
    }
    return;
  }

  if (TRANSIENT_DESK_ERROR_CODES.has(errorCode)) {
    const prior = await countDeskTurnErrorAttempts(deps.db, turn.id, "transient");
    const nextErrorCount = prior + 1;
    const backoff = computeTransientBackoffMs(nextErrorCount);
    if (
      nextErrorCount <= limits.maxTransientRetries &&
      (await canRetryTurnBeforeDeadline(deps, turn.id, backoff))
    ) {
      const requeued = await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "pending",
        delayMs: backoff,
        lastErrorCode: errorCode,
        attempt: { status: "retryable_error", ...attemptMetrics },
      });
      if (requeued && backoff <= MAX_TRACKED_DELAY_MS) {
        input.scheduleWake?.(turn.conversationId, backoff, backoff <= 2_000);
      }
      return;
    }
    await escalateWith("provider_error", `Transient provider failures exhausted (${errorCode}).`);
    return;
  }

  const priorFatal = await countDeskTurnErrorAttempts(deps.db, turn.id, "fatal");
  if (
    priorFatal < limits.maxFatalRetries &&
    (await canRetryTurnBeforeDeadline(deps, turn.id, limits.fatalRetryDelayMs))
  ) {
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: limits.fatalRetryDelayMs,
      lastErrorCode: errorCode,
      attempt: { status: "retryable_error", ...attemptMetrics },
    });
    if (requeued && limits.fatalRetryDelayMs <= MAX_TRACKED_DELAY_MS) {
      input.scheduleWake?.(turn.conversationId, limits.fatalRetryDelayMs, true);
    }
    return;
  }

  await escalateWith("runtime_error", `Desk turn failed after retry (${errorCode}).`);
}

export async function settleFencedDeskTurn(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    reason: DeskFenceReason;
    quietMs: number;
    hooks: DeskTurnHooks;
    credentialId: string | null;
    modelName: string;
    inboundIds: readonly string[];
    latencyMs: number;
    attemptPayload: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const { turn, claimToken, reason, quietMs, attemptPayload } = input;
  log.info("desk.turn_dropped", {
    bridgeId: turn.bridgeId,
    conversationId: turn.conversationId,
    turnId: turn.id,
    outcome: "fenced",
    reason,
  });

  if (reason === "ownership_lost") {
    await recordDeskTurnAttempt(deps.db, {
      workspaceId: turn.workspaceId,
      turnId: turn.id,
      attemptNo: turn.attempts,
      ...attemptPayload,
      status: "fenced",
      errorCode: "ownership_lost",
    });
    return;
  }

  if (reason === "superseded") {
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: quietMs,
      capAtMaxWait: true,
      lastErrorCode: null,
      attempt: { ...attemptPayload, status: "fenced", errorCode: "superseded" },
    });
    if (requeued) input.scheduleWake?.(turn.conversationId, quietMs, true);
    return;
  }

  if (reason === "deadline_exceeded") {
    const attempt = {
      ...attemptPayload,
      status: "fatal_error" as const,
      errorCode: "auto_reply_deadline_exceeded",
    };
    const res = await escalateClaimedDeskTurn(deps.db, {
      turn,
      claimToken,
      reason: "auto_reply_deadline",
      summary: "Auto-reply deadline elapsed before this turn could be answered.",
      errorCode: "auto_reply_deadline_exceeded",
      outcomeKind: "deadline_expired",
      messageIds: input.inboundIds,
      attempt,
    });
    await settleEscalationResult(deps, res, {
      turn,
      claimToken,
      claimedSeq: turn.claimedSeq ?? turn.lastInboundSeq,
      quietMs,
      hooks: input.hooks,
      credentialId: input.credentialId,
      modelName: input.modelName,
      inboundIds: input.inboundIds,
      latencyMs: input.latencyMs,
      attempt,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  if (reason === "bridge_config_changed") {
    await replanOrCancelBridgeTurn(deps, {
      turn,
      claimToken,
      hooks: input.hooks,
      credentialId: input.credentialId,
      attemptStatus: "fenced",
      errorCode: "bridge_config_changed",
      latencyMs: input.latencyMs,
      messageIds: input.inboundIds,
      modelName: input.modelName,
      metrics: attemptPayload,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  await cancelClaimedDeskTurn(deps.db, {
    turnId: turn.id,
    claimToken,
    reason,
    attempt: { ...attemptPayload, status: "fenced", errorCode: reason },
  });
}

export async function escalateExpiredDeskTurn(
  deps: AppDeps,
  turn: DeskTurnRow,
  claimToken: string,
  messageIds: readonly string[],
  latencyMs: number,
): Promise<void> {
  const res = await escalateClaimedDeskTurn(deps.db, {
    turn,
    claimToken,
    reason: "auto_reply_deadline",
    summary: "Auto-reply deadline elapsed before this turn could be answered.",
    errorCode: "auto_reply_deadline_exceeded",
    outcomeKind: "deadline_expired",
    messageIds,
    expectedAutomationGeneration: turn.automationGeneration,
    attempt: { status: "fatal_error", errorCode: "auto_reply_deadline_exceeded", latencyMs, messageIds },
  });
  if (res.kind === "escalated") {
    await emitDeskConversationEvent(deps, turn.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: turn.conversationId,
      bridgeId: turn.bridgeId,
    });
  }
}

export async function closeDuplicateDeskTurn(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    claimedSeq: number;
    quietMs: number;
    deadlineMs?: number;
    outcomeKind: string;
    configErrorCode: string | null;
    attemptPayload: Omit<RecordDeskTurnAttemptInput, "workspaceId" | "turnId" | "attemptNo">;
    followUpTurnId?: string;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  if (input.followUpTurnId) {
    input.scheduleWake?.(input.turn.conversationId, input.quietMs, true);
    return;
  }
  let followUpId: string | null = null;
  const finalStatus = input.outcomeKind === "configuration_error" ? "waiting_config" : "done";
  await deps.db.transaction(async (tx) => {
    const [closed] = await tx
      .update(deskTurns)
      .set({
        status: finalStatus,
        outcomeKind: input.outcomeKind,
        lastErrorCode: input.configErrorCode,
        claimToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(deskTurns.id, input.turn.id),
          eq(deskTurns.status, "running"),
          eq(deskTurns.claimToken, input.claimToken),
        ),
      )
      .returning();
    if (closed) {
      await recordDeskTurnAttempt(tx as unknown as typeof deps.db, {
        workspaceId: input.turn.workspaceId,
        turnId: input.turn.id,
        attemptNo: closed.attempts,
        ...input.attemptPayload,
      });
      if (finalStatus === "done" && closed.wantedSeq > input.claimedSeq) {
        followUpId =
          (
            await spawnFollowUpTurnInTx(
              tx as unknown as typeof deps.db,
              closed,
              input.quietMs,
              undefined,
              input.deadlineMs,
            )
          )?.id ?? null;
      }
    }
  });
  if (followUpId) input.scheduleWake?.(input.turn.conversationId, input.quietMs, true);
}

export async function settleUnavailableModel(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    claimedSeq: number;
    quietMs: number;
    hooks: DeskTurnHooks;
    credentialId: string | null;
    inboundIds: readonly string[];
    latencyMs: number;
    error: string;
    expectedBridgeVersion: number;
    expectedAutomationGeneration: number;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const limits = getDeskTurnLimits();
  log.warn("desk.model_unavailable", {
    bridgeId: input.turn.bridgeId,
    turnId: input.turn.id,
    error: input.error,
  });
  if (await canRetryTurnBeforeDeadline(deps, input.turn.id, limits.providerRetryDelayMs)) {
    await requeueDeskTurn(deps.db, {
      turnId: input.turn.id,
      claimToken: input.claimToken,
      status: "waiting_provider",
      delayMs: limits.providerRetryDelayMs,
      lastErrorCode: "model_unavailable",
      attempt: {
        credentialId: input.credentialId,
        status: "retryable_error",
        errorCode: "model_unavailable",
        latencyMs: input.latencyMs,
        messageIds: input.inboundIds,
      },
    });
    return;
  }
  const attempt = {
    credentialId: input.credentialId,
    status: "fatal_error" as const,
    errorCode: "model_unavailable",
    latencyMs: input.latencyMs,
    messageIds: input.inboundIds,
  };
  const res = await escalateClaimedDeskTurn(deps.db, {
    turn: input.turn,
    claimToken: input.claimToken,
    reason: "provider_unavailable",
    summary: `Model provider unavailable: ${input.error}`,
    errorCode: "model_unavailable",
    messageIds: input.inboundIds,
    expectedBridgeVersion: input.expectedBridgeVersion,
    expectedAutomationGeneration: input.expectedAutomationGeneration,
    attempt,
  });
  await settleEscalationResult(deps, res, {
    turn: input.turn,
    claimToken: input.claimToken,
    claimedSeq: input.claimedSeq,
    quietMs: input.quietMs,
    hooks: input.hooks,
    credentialId: input.credentialId,
    modelName: null,
    inboundIds: input.inboundIds,
    latencyMs: input.latencyMs,
    attempt,
    scheduleWake: input.scheduleWake,
  });
}

export async function settleProviderBlockedTurn(
  deps: AppDeps,
  input: {
    turn: DeskTurnRow;
    claimToken: string;
    errorCode: string;
    retryAfterMs: number;
    credentialId: string | null;
    model: ExecutionModel | null;
    err: unknown;
    blockedKeys?: readonly string[];
    usage?: Usage;
    toolCalls?: readonly DeskToolCallSummary[];
    inboundIds: readonly string[];
    latencyMs: number;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const { turn, claimToken, errorCode, inboundIds, latencyMs } = input;
  if (!(await canRetryTurnBeforeDeadline(deps, turn.id, 0))) {
    await escalateExpiredDeskTurn(deps, turn, claimToken, inboundIds, latencyMs);
    return;
  }
  const fallbackTelemetry =
    input.usage !== undefined || input.toolCalls !== undefined
      ? { usage: input.usage, toolCalls: input.toolCalls }
      : undefined;
  const attempt = {
    ...executionMetrics(deps, input.model, input.err, fallbackTelemetry),
    credentialId: input.credentialId,
    status: "retryable_error" as const,
    stopReason: PROVIDER_BLOCKED_STOP_REASON,
    errorCode,
    latencyMs,
    messageIds: inboundIds,
  };
  if (input.blockedKeys && input.blockedKeys.length > 0) {
    const [recovered] = await deps.db
      .select({ id: deskCredentialHealth.id })
      .from(deskCredentialHealth)
      .where(
        and(
          eq(deskCredentialHealth.workspaceId, turn.workspaceId),
          inArray(deskCredentialHealth.credentialKey, [...input.blockedKeys]),
          eq(deskCredentialHealth.state, "healthy"),
        ),
      )
      .limit(1);
    if (recovered) {
      const requeued = await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "pending",
        delayMs: 0,
        lastErrorCode: null,
        attempt,
      });
      if (requeued) input.scheduleWake?.(turn.conversationId, 0, true);
      return;
    }
  }
  await requeueDeskTurn(deps.db, {
    turnId: turn.id,
    claimToken,
    status: "waiting_provider",
    delayMs: Math.max(50, input.retryAfterMs),
    capAtDeadline: true,
    lastErrorCode: errorCode,
    attempt,
  });
}
