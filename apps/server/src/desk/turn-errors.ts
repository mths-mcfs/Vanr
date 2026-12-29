import { costUsd } from "@vanr/core/usage";
import { schema } from "@vanr/engine/db";
import { PRICES } from "@vanr/engine/models/prices";
import { billedUsage, ModelError, type Usage } from "@vanr/engine/models/types";
import { and, eq, sql } from "drizzle-orm";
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
  type DeskTurnRow,
  escalateClaimedDeskTurn,
  getDeskTurnLimits,
  type RecordDeskTurnAttemptInput,
  recordDeskTurnAttempt,
  requeueDeskTurn,
  TRANSIENT_DESK_ERROR_CODES,
} from "./turns";

const { deskTurns, externalBridges: bridges, externalConversations: convs, sectors } = schema;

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
  await recordDeskTurnAttempt(deps.db, {
    workspaceId: turn.workspaceId,
    turnId: turn.id,
    attemptNo: turn.attempts,
    model: input.modelName ?? null,
    credentialId: input.credentialId,
    status: compatible ? input.attemptStatus : "canceled",
    errorCode: input.errorCode,
    latencyMs: input.latencyMs,
    messageIds: input.messageIds,
  });
  if (compatible && liveBridge) {
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: 0,
      lastErrorCode: null,
      bindingRevision: liveBridge.version,
    });
    if (requeued) input.scheduleWake?.(turn.conversationId, 0, true);
    return;
  }
  await cancelClaimedDeskTurn(deps.db, { turnId: turn.id, claimToken, reason: input.errorCode });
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
  await recordDeskTurnAttempt(deps.db, {
    workspaceId: turn.workspaceId,
    turnId: turn.id,
    attemptNo: turn.attempts,
    ...input.attempt,
    status: "fenced",
    errorCode: "superseded",
  });
  const requeued = await requeueDeskTurn(deps.db, {
    turnId: turn.id,
    claimToken,
    status: "pending",
    delayMs: quietMs,
    capAtMaxWait: true,
    lastErrorCode: null,
  });
  if (requeued) input.scheduleWake?.(turn.conversationId, quietMs, true);
  return true;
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
    model: {
      model: string;
      test: boolean;
      provider: { priceBook?: typeof PRICES; keySource?: "platform" | "workspace" | "plan" };
    };
    credentialId: string | null;
    inboundIds: readonly string[];
    latencyMs: number;
    turnSignal: AbortSignal;
    isShuttingDown?: () => boolean;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const { err, turn, claimToken, claimedSeq, quietMs, hooks, model, credentialId, inboundIds } = input;
  const limits = getDeskTurnLimits();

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
      modelName: model.model,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  if (input.turnSignal.aborted) {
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
        model: model.model,
        credentialId,
        status: "fenced",
        errorCode: "superseded",
        latencyMs: input.latencyMs,
        messageIds: inboundIds,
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
      modelName: model.model,
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  const errorCode = err instanceof ModelError ? err.code : "unexpected_error";
  const billed = billedUsage(err);
  const attemptMetrics = {
    model: model.model,
    credentialId,
    errorCode,
    inputTokens: billed?.inputTokens ?? 0,
    outputTokens: billed?.outputTokens ?? 0,
    cacheReadTokens: billed?.cachedTokens ?? 0,
    cacheWriteTokens: billed?.cacheWriteTokens ?? 0,
    costUsd: billed ? usageCostUsd(model, billed, deps.now()) : 0,
    latencyMs: input.latencyMs,
    messageIds: inboundIds,
  };

  if (errorCode === "auth") {
    if (await canRetryTurnBeforeDeadline(deps, turn.id, limits.providerRetryDelayMs)) {
      await recordDeskTurnAttempt(deps.db, {
        workspaceId: turn.workspaceId,
        turnId: turn.id,
        attemptNo: turn.attempts,
        status: "retryable_error",
        ...attemptMetrics,
      });
      await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "waiting_provider",
        delayMs: limits.providerRetryDelayMs,
        lastErrorCode: errorCode,
      });
    } else {
      await escalateClaimedDeskTurn(deps.db, {
        turn,
        claimToken,
        reason: "provider_error",
        summary: `Provider authentication failed (${errorCode}).`,
        errorCode,
        messageIds: inboundIds,
        attempt: { status: "fatal_error", ...attemptMetrics },
      });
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
      await recordDeskTurnAttempt(deps.db, {
        workspaceId: turn.workspaceId,
        turnId: turn.id,
        attemptNo: turn.attempts,
        status: "retryable_error",
        ...attemptMetrics,
      });
      const requeued = await requeueDeskTurn(deps.db, {
        turnId: turn.id,
        claimToken,
        status: "pending",
        delayMs: backoff,
        lastErrorCode: errorCode,
      });
      if (requeued && backoff <= MAX_TRACKED_DELAY_MS) {
        input.scheduleWake?.(turn.conversationId, backoff, backoff <= 2_000);
      }
      return;
    }
    const escalated = await escalateClaimedDeskTurn(deps.db, {
      turn,
      claimToken,
      reason: "provider_error",
      summary: `Transient provider failures exhausted (${errorCode}).`,
      errorCode,
      messageIds: inboundIds,
      attempt: { status: "fatal_error", ...attemptMetrics },
    });
    if (escalated) {
      await emitDeskConversationEvent(deps, turn.workspaceId, {
        type: "desk.conversation_updated",
        conversationId: turn.conversationId,
        bridgeId: turn.bridgeId,
      });
    }
    return;
  }

  const priorFatal = await countDeskTurnErrorAttempts(deps.db, turn.id, "fatal");
  if (
    priorFatal < limits.maxFatalRetries &&
    (await canRetryTurnBeforeDeadline(deps, turn.id, limits.fatalRetryDelayMs))
  ) {
    await recordDeskTurnAttempt(deps.db, {
      workspaceId: turn.workspaceId,
      turnId: turn.id,
      attemptNo: turn.attempts,
      status: "retryable_error",
      ...attemptMetrics,
    });
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: limits.fatalRetryDelayMs,
      lastErrorCode: errorCode,
    });
    if (requeued && limits.fatalRetryDelayMs <= MAX_TRACKED_DELAY_MS) {
      input.scheduleWake?.(turn.conversationId, limits.fatalRetryDelayMs, true);
    }
    return;
  }

  const escalated = await escalateClaimedDeskTurn(deps.db, {
    turn,
    claimToken,
    reason: "runtime_error",
    summary: `Desk turn failed after retry (${errorCode}).`,
    errorCode,
    messageIds: inboundIds,
    attempt: { status: "fatal_error", ...attemptMetrics },
  });
  if (escalated) {
    await emitDeskConversationEvent(deps, turn.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: turn.conversationId,
      bridgeId: turn.bridgeId,
    });
  }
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
    await recordDeskTurnAttempt(deps.db, {
      workspaceId: turn.workspaceId,
      turnId: turn.id,
      attemptNo: turn.attempts,
      ...attemptPayload,
      status: "fenced",
      errorCode: "superseded",
    });
    const requeued = await requeueDeskTurn(deps.db, {
      turnId: turn.id,
      claimToken,
      status: "pending",
      delayMs: quietMs,
      capAtMaxWait: true,
      lastErrorCode: null,
    });
    if (requeued) input.scheduleWake?.(turn.conversationId, quietMs, true);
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
      scheduleWake: input.scheduleWake,
    });
    return;
  }

  await recordDeskTurnAttempt(deps.db, {
    workspaceId: turn.workspaceId,
    turnId: turn.id,
    attemptNo: turn.attempts,
    ...attemptPayload,
    status: "fenced",
    errorCode: reason,
  });
  await cancelClaimedDeskTurn(deps.db, { turnId: turn.id, claimToken, reason });
}
