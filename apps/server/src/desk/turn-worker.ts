import {
  type DeskHistoryEntry,
  type DeskTurnResult,
  type FunnelStage,
  PrefixTooLargeError,
  runDeskTurn,
} from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import type { Usage } from "@vanr/engine/models/types";
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  autoReplyOn,
  compileDeskPrefix,
  type DeskTurnHooks,
  deskAutoReplies,
  deskDebounceMs,
  deskKnownLeadFields,
  deskModelOf,
  deskReserveStep,
  deskRuntimePortsOf,
  deskToolsetFor,
  type Snapshot,
  saveDeskOutcome,
} from "../integrations/desk-compiler";
import {
  buildDeskTurnBatch,
  formatDeskHistoryText,
  modelSupportsVision,
  prepareTurnInboundMedia,
} from "../integrations/desk-inbound-media";
import type { DeskOutboundTarget } from "../integrations/desk-turn-helpers";
import { log } from "../logger";
import { sectorStopped } from "../sectors";
import { emitDeskConversationEvent } from "./access";
import {
  buildDeskTurnContext,
  extractUntrustedPromptMeta,
  prefixTooLargeOutcome,
  resolveDeskPrefixLimit,
} from "./context";
import {
  canRetryTurnBeforeDeadline,
  handleDeskTurnExecutionError,
  MAX_TRACKED_DELAY_MS,
  replanOrCancelBridgeTurn,
  requeueIfSupersededBeforeMaxWait,
  settleFencedDeskTurn,
  usageCostUsd,
} from "./turn-errors";
import {
  cancelClaimedDeskTurn,
  claimNextDeskTurn,
  type DeskTurnAttemptToolCall,
  type DeskTurnRow,
  escalateClaimedDeskTurn,
  getDeskTurnLimits,
  nextPendingDeskTurnDelayMs,
  recordDeskTurnAttempt,
  registerDeskWorkerLifecycle,
  renewDeskTurnLease,
  requeueDeskTurn,
  spawnFollowUpTurnInTx,
} from "./turns";

const {
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  sectors,
  workspaces,
} = schema;

type MsgRow = typeof msgs.$inferSelect;

const TURN_TIMEOUT_MS = 120_000;
const HISTORY_LIMIT = 30;
const DEFAULT_BATCH_LIMIT = 20;

export type DeskTurnHooksFactory = (deps: AppDeps) => DeskTurnHooks;

let defaultHooksFactory: DeskTurnHooksFactory | null = null;

export function registerDefaultDeskTurnHooks(factory: DeskTurnHooksFactory): void {
  defaultHooksFactory = factory;
}

const isInbound = (m: Pick<MsgRow, "direction">) => m.direction === "inbound";

interface LocalInFlight {
  turnId: string;
  bridgeId: string;
  conversationId: string;
  saving: boolean;
  controller: AbortController;
  done: Promise<void>;
}

interface ScheduledWake {
  timer: ReturnType<typeof setTimeout>;
  done: () => void;
}

class DeskTurnWorker {
  private readonly wakes = new Map<string, ScheduledWake>();
  private readonly inFlight = new Set<LocalInFlight>();
  private readonly hooksByConv = new Map<string, DeskTurnHooks>();
  private closed = false;

  constructor(private readonly deps: AppDeps) {}

  hooksFor(conversationId: string, override?: DeskTurnHooks): DeskTurnHooks | null {
    if (override) return override;
    const pinned = this.hooksByConv.get(conversationId);
    if (pinned) return pinned;
    return defaultHooksFactory ? defaultHooksFactory(this.deps) : null;
  }

  nudge(
    conversationId: string,
    delayMs: number,
    opts?: { abortInFlight?: boolean; hooks?: DeskTurnHooks; track?: boolean },
  ): void {
    if (this.closed) return;
    if (opts?.hooks) this.hooksByConv.set(conversationId, opts.hooks);
    if (opts?.abortInFlight) {
      for (const entry of this.inFlight) {
        if (entry.conversationId === conversationId && !entry.saving) {
          entry.controller.abort("superseded");
        }
      }
    }
    const existing = this.wakes.get(conversationId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.done();
      this.wakes.delete(conversationId);
    }
    const clamped = Math.max(0, Math.trunc(delayMs));
    let finish!: () => void;
    const tracked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const timer = setTimeout(() => {
      this.wakes.delete(conversationId);
      const work = this.drain({ conversationId })
        .catch((err) => log.warn("desk.turn_worker_failed", { conversationId, err }))
        .finally(finish);
      if (opts?.track !== false && clamped <= MAX_TRACKED_DELAY_MS) {
        this.deps.runtime.track(work, "desk.turn_worker");
      }
    }, clamped);
    timer.unref?.();
    this.wakes.set(conversationId, { timer, done: finish });
    if (opts?.track !== false && clamped <= MAX_TRACKED_DELAY_MS) {
      this.deps.runtime.track(tracked, "desk.turn_wait");
    }
  }

  nudgeAllDue(): void {
    if (this.closed) return;
    const work = this.drain({}).catch((err) => log.warn("desk.turn_sweep_failed", { err }));
    this.deps.runtime.track(work, "desk.turn_sweep");
  }

  abortBridge(bridgeId: string, reason: string): void {
    for (const entry of this.inFlight) {
      if (entry.bridgeId === bridgeId && !entry.saving) {
        entry.controller.abort(reason);
      }
    }
  }

  abortConversation(conversationId: string, reason: string): void {
    const existing = this.wakes.get(conversationId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.done();
      this.wakes.delete(conversationId);
    }
    for (const entry of this.inFlight) {
      if (entry.conversationId === conversationId && !entry.saving) {
        entry.controller.abort(reason);
      }
    }
  }

  async drain(opts?: {
    conversationId?: string;
    turnId?: string;
    limit?: number;
    leaseMs?: number;
    hooks?: DeskTurnHooks;
  }): Promise<number> {
    if (this.closed) return 0;
    const max = Math.max(1, opts?.limit ?? DEFAULT_BATCH_LIMIT);
    let processed = 0;
    for (let i = 0; i < max; i++) {
      if (this.closed) break;
      const turn = await claimNextDeskTurn(this.deps.db, {
        leaseMs: opts?.leaseMs,
        turnId: opts?.turnId,
        conversationId: opts?.conversationId,
      });
      if (!turn) break;
      processed++;
      const hooks = this.hooksFor(turn.conversationId, opts?.hooks);
      if (!hooks) {
        await requeueDeskTurn(this.deps.db, {
          turnId: turn.id,
          claimToken: turn.claimToken ?? "",
          status: "pending",
          delayMs: 1_000,
        });
        break;
      }
      await this.runClaimed(turn, hooks, opts?.leaseMs);
    }
    if (!this.closed && opts?.conversationId) {
      const nextDelay = await nextPendingDeskTurnDelayMs(this.deps.db, opts.conversationId);
      if (nextDelay !== null && nextDelay <= MAX_TRACKED_DELAY_MS) {
        this.nudge(opts.conversationId, nextDelay, { hooks: opts.hooks });
      }
    }
    return processed;
  }

  async runClaimed(turn: DeskTurnRow, hooks: DeskTurnHooks, leaseMsOverride?: number): Promise<void> {
    const controller = new AbortController();
    const entry: LocalInFlight = {
      turnId: turn.id,
      bridgeId: turn.bridgeId,
      conversationId: turn.conversationId,
      saving: false,
      controller,
      done: Promise.resolve(),
    };
    this.inFlight.add(entry);
    const exec = executeClaimedDeskTurn(this.deps, turn, hooks, {
      signal: controller.signal,
      leaseMs: leaseMsOverride,
      isShuttingDown: () => this.closed,
      markSaving: () => {
        entry.saving = true;
      },
      scheduleWake: (convId, delayMs, track) => this.nudge(convId, delayMs, { hooks, track }),
    });
    entry.done = exec.finally(() => {
      this.inFlight.delete(entry);
    });
    await entry.done;
  }

  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight].map((e) => e.done));
    }
  }

  async stop(): Promise<void> {
    this.closed = true;
    for (const wake of this.wakes.values()) {
      clearTimeout(wake.timer);
      wake.done();
    }
    this.wakes.clear();
    for (const entry of this.inFlight) {
      if (!entry.saving) entry.controller.abort("desk_runtime_stopped");
    }
    await this.idle();
    this.hooksByConv.clear();
  }

  reset(): void {
    this.closed = true;
    for (const wake of this.wakes.values()) {
      clearTimeout(wake.timer);
      wake.done();
    }
    this.wakes.clear();
    for (const entry of this.inFlight) {
      entry.controller.abort("desk_runtime_reset");
    }
    this.inFlight.clear();
    this.hooksByConv.clear();
  }
}

const workers = new WeakMap<object, DeskTurnWorker>();

function workerOf(deps: AppDeps): DeskTurnWorker {
  let w = workers.get(deps.config);
  if (!w) {
    w = new DeskTurnWorker(deps);
    workers.set(deps.config, w);
  }
  return w;
}

registerDeskWorkerLifecycle({
  cancelBridge(deps, bridgeId, reason) {
    workers.get(deps.config)?.abortBridge(bridgeId, reason);
  },
  cancelConversation(deps, _bridgeId, _epoch, conversationId, reason) {
    workers.get(deps.config)?.abortConversation(conversationId, reason);
  },
  async idle(deps) {
    await workers.get(deps.config)?.idle();
  },
  async stop(deps) {
    const w = workers.get(deps.config);
    if (w) await w.stop();
    if (workers.get(deps.config) === w) workers.delete(deps.config);
  },
  reset(deps) {
    workers.get(deps.config)?.reset();
    workers.delete(deps.config);
  },
});

export function nudgeDeskTurnWorker(
  deps: AppDeps,
  input: {
    conversationId: string;
    delayMs: number;
    abortInFlight?: boolean;
    hooks?: DeskTurnHooks;
    track?: boolean;
  },
): void {
  workerOf(deps).nudge(input.conversationId, input.delayMs, {
    abortInFlight: input.abortInFlight,
    hooks: input.hooks,
    track: input.track,
  });
}

export function nudgeDeskBridgeTurns(deps: AppDeps): void {
  workerOf(deps).nudgeAllDue();
}

export async function processDueDeskTurns(
  deps: AppDeps,
  opts?: {
    conversationId?: string;
    turnId?: string;
    limit?: number;
    leaseMs?: number;
    hooks?: DeskTurnHooks;
  },
): Promise<number> {
  return workerOf(deps).drain(opts);
}

export async function executeClaimedDeskTurn(
  deps: AppDeps,
  turn: DeskTurnRow,
  hooks: DeskTurnHooks,
  opts?: {
    signal?: AbortSignal;
    leaseMs?: number;
    isShuttingDown?: () => boolean;
    markSaving?: () => void;
    scheduleWake?: (conversationId: string, delayMs: number, track?: boolean) => void;
  },
): Promise<void> {
  const claimToken = turn.claimToken;
  const claimedSeq = turn.claimedSeq ?? turn.lastInboundSeq;
  if (!claimToken) return;
  const limits = getDeskTurnLimits();
  const leaseMs = Math.max(50, Math.trunc(opts?.leaseMs ?? limits.leaseMs));
  const startedAt = Date.now();
  const elapsedMs = () => Math.max(0, Date.now() - startedAt);
  const heartbeatEvery = Math.max(500, Math.floor(leaseMs / 3));
  const heartbeat = setInterval(() => {
    void renewDeskTurnLease(deps.db, turn.id, claimToken, leaseMs).catch(() => {});
  }, heartbeatEvery);
  heartbeat.unref?.();

  const localSignal = opts?.signal ?? new AbortController().signal;
  const turnSignal = AbortSignal.any([localSignal, AbortSignal.timeout(TURN_TIMEOUT_MS)]);

  const loadBatchMessages = () =>
    deps.db
      .select()
      .from(msgs)
      .where(
        and(
          eq(msgs.workspaceId, turn.workspaceId),
          eq(msgs.conversationId, turn.conversationId),
          eq(msgs.direction, "inbound"),
          eq(msgs.admissionStatus, "eligible"),
          gte(msgs.inboundSeq, turn.firstInboundSeq),
          lte(msgs.inboundSeq, claimedSeq),
        ),
      )
      .orderBy(asc(msgs.inboundSeq), asc(msgs.id));

  try {
    const [deadlineCheck] = await deps.db
      .select({
        expired: sql<boolean>`clock_timestamp() > ${deskTurns.autoReplyDeadlineAt}`,
      })
      .from(deskTurns)
      .where(eq(deskTurns.id, turn.id));
    if (deadlineCheck?.expired) {
      const batchRows = await loadBatchMessages();
      const messageIds = batchRows.map((m) => m.id);
      const escalated = await escalateClaimedDeskTurn(deps.db, {
        turn,
        claimToken,
        reason: "auto_reply_deadline",
        summary: "Auto-reply deadline elapsed before this turn could be answered.",
        errorCode: "auto_reply_deadline_exceeded",
        messageIds,
        attempt: {
          status: "fatal_error",
          errorCode: "auto_reply_deadline_exceeded",
          latencyMs: elapsedMs(),
          messageIds,
        },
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

    const [bridge] = await deps.db
      .select()
      .from(bridges)
      .where(and(eq(bridges.workspaceId, turn.workspaceId), eq(bridges.id, turn.bridgeId)));
    const [conv] = await deps.db
      .select()
      .from(convs)
      .where(and(eq(convs.workspaceId, turn.workspaceId), eq(convs.id, turn.conversationId)));

    const cancelWithAttempt = async (reason: string, messageIds: string[] = []) => {
      const canceled = await cancelClaimedDeskTurn(deps.db, { turnId: turn.id, claimToken, reason });
      if (canceled) {
        await recordDeskTurnAttempt(deps.db, {
          workspaceId: turn.workspaceId,
          turnId: turn.id,
          attemptNo: turn.attempts,
          status: "canceled",
          errorCode: reason,
          latencyMs: elapsedMs(),
          messageIds,
        });
      }
    };

    if (
      !bridge ||
      !conv ||
      conv.bridgeId !== bridge.id ||
      bridge.destinationEpoch !== turn.destinationEpoch ||
      conv.destinationEpoch !== turn.destinationEpoch
    ) {
      await cancelWithAttempt(!bridge ? "bridge_deleted" : "conversation_deleted");
      return;
    }
    if (!deskAutoReplies(bridge) || !bridge.sectorId) {
      await cancelWithAttempt(!bridge.enabled ? "bridge_paused" : "bridge_unbound");
      return;
    }
    if (!autoReplyOn(bridge, conv)) {
      await cancelWithAttempt("auto_reply_disabled");
      return;
    }
    if (conv.automationGeneration !== turn.automationGeneration) {
      await cancelWithAttempt("turn_canceled");
      return;
    }
    const [sector] = await deps.db
      .select()
      .from(sectors)
      .where(and(eq(sectors.workspaceId, bridge.workspaceId), eq(sectors.id, bridge.sectorId)));
    if (!sector || sectorStopped(sector)) {
      await cancelWithAttempt("sector_paused");
      return;
    }
    const admitted = await hooks.admit(bridge, conv);
    if (!admitted) {
      await cancelWithAttempt("admission_revoked");
      return;
    }
    const out: DeskOutboundTarget = { ...admitted, sectorName: sector.name };
    const quietMs = deskDebounceMs(bridge);
    const credentialId = sector.executionProfile.credentialId ?? null;

    const inbound = await prepareTurnInboundMedia(
      loadBatchMessages,
      hooks.ingestMedia
        ? (messageId, s) => hooks.ingestMedia?.(bridge, conv, messageId, s) ?? Promise.resolve()
        : undefined,
      turnSignal,
    );
    const last = inbound.at(-1);
    if (!last) {
      await cancelWithAttempt("empty_batch");
      return;
    }
    const inboundIds = inbound.map((m) => m.id);
    const earlier = (
      await deps.db
        .select()
        .from(msgs)
        .where(
          and(
            eq(msgs.conversationId, conv.id),
            ne(msgs.direction, "internal_note"),
            notInArray(msgs.id, inboundIds),
            or(
              and(isNotNull(msgs.inboundSeq), lt(msgs.inboundSeq, turn.firstInboundSeq)),
              and(isNull(msgs.inboundSeq), lt(msgs.createdAt, last.createdAt)),
            ),
          ),
        )
        .orderBy(desc(msgs.createdAt), desc(msgs.id))
        .limit(HISTORY_LIMIT)
    ).reverse();
    const history: DeskHistoryEntry[] = earlier.map((m) => ({
      from: isInbound(m) ? "customer" : "support",
      text: formatDeskHistoryText(m.body, m.attachmentsJson),
      ...(isInbound(m) ? extractUntrustedPromptMeta(m.untrustedMetaJson) : {}),
    }));
    const stage: FunnelStage = earlier.some((m) => !isInbound(m)) ? "discovery" : "greeting";

    const snap: Snapshot = {
      workspaceId: bridge.workspaceId,
      bridgeId: bridge.id,
      version: bridge.version,
      epoch: bridge.destinationEpoch,
      sectorId: sector.id,
      conversationId: conv.id,
    };

    const model = await deskRuntimePortsOf(deps).model.resolve({
      workspaceId: snap.workspaceId,
      sectorId: snap.sectorId,
      model: deskModelOf(bridge, sector),
    });
    if ("error" in model) {
      log.warn("desk.model_unavailable", { bridgeId: bridge.id, turnId: turn.id, error: model.error });
      if (await canRetryTurnBeforeDeadline(deps, turn.id, limits.providerRetryDelayMs)) {
        await recordDeskTurnAttempt(deps.db, {
          workspaceId: turn.workspaceId,
          turnId: turn.id,
          attemptNo: turn.attempts,
          credentialId,
          status: "retryable_error",
          errorCode: "model_unavailable",
          latencyMs: elapsedMs(),
          messageIds: inboundIds,
        });
        await requeueDeskTurn(deps.db, {
          turnId: turn.id,
          claimToken,
          status: "waiting_provider",
          delayMs: limits.providerRetryDelayMs,
          lastErrorCode: "model_unavailable",
        });
      } else {
        await escalateClaimedDeskTurn(deps.db, {
          turn,
          claimToken,
          reason: "provider_unavailable",
          summary: `Model provider unavailable: ${model.error}`,
          errorCode: "model_unavailable",
          messageIds: inboundIds,
          attempt: {
            credentialId,
            status: "fatal_error",
            errorCode: "model_unavailable",
            latencyMs: elapsedMs(),
            messageIds: inboundIds,
          },
        });
      }
      return;
    }

    const [ws] = await deps.db
      .select({ timezone: workspaces.timezone })
      .from(workspaces)
      .where(eq(workspaces.id, snap.workspaceId));
    const prefixResult = await compileDeskPrefix(deps, {
      workspaceId: snap.workspaceId,
      sector,
      persona: bridge.outboundPersona ?? null,
      limit: resolveDeskPrefixLimit(model, bridge.deskConfig),
    }).then(
      (prefix) => ({ ok: true as const, prefix }),
      (err: unknown) => {
        if (err instanceof PrefixTooLargeError) return { ok: false as const, error: err };
        throw err;
      },
    );
    const { toolset, processIds } = await deskToolsetFor(deps, bridge, snap);

    let result: Pick<DeskTurnResult, "outcome" | "leadFields" | "stopReason" | "toolCalls"> & {
      usage?: Usage;
    };
    try {
      result = prefixResult.ok
        ? await runDeskTurn({
            provider: model.provider,
            model: model.model,
            prefix: prefixResult.prefix,
            tools: toolset,
            history,
            batch: await buildDeskTurnBatch(deps, conv.workspaceId, inbound),
            stage,
            known: await deskKnownLeadFields(deps.db, snap),
            turnContext: buildDeskTurnContext(deps.now(), bridge.deskConfig, ws?.timezone),
            reserve: deskReserveStep(deps, snap, model),
            signal: turnSignal,
            supportsVision: modelSupportsVision(model.model, model.provider.kind),
          })
        : {
            outcome: prefixTooLargeOutcome(prefixResult.error, {
              bridgeId: bridge.id,
              sectorId: sector.id,
              conversationId: conv.id,
              model: model.model,
            }),
            leadFields: {},
          };
    } catch (err) {
      await handleDeskTurnExecutionError(deps, {
        err,
        turn,
        claimToken,
        claimedSeq,
        quietMs,
        hooks,
        model,
        credentialId,
        inboundIds,
        latencyMs: elapsedMs(),
        turnSignal,
        isShuttingDown: opts?.isShuttingDown,
        scheduleWake: opts?.scheduleWake,
      });
      return;
    }

    const usage = result.usage;
    const toolCalls: readonly DeskTurnAttemptToolCall[] = result.toolCalls ?? [];
    const attemptPayload = {
      model: model.model,
      credentialId,
      status: (result.outcome.kind === "configuration_error" ? "config_error" : "ok") as
        | "config_error"
        | "ok",
      stopReason: result.stopReason ?? null,
      errorCode: result.outcome.kind === "configuration_error" ? result.outcome.code : null,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cachedTokens ?? 0,
      cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
      costUsd: usage ? usageCostUsd(model, usage, deps.now()) : 0,
      latencyMs: elapsedMs(),
      toolCalls,
      messageIds: inboundIds,
    };

    if (localSignal.aborted && !opts?.isShuttingDown?.()) {
      const superseded = await requeueIfSupersededBeforeMaxWait(deps, {
        turn,
        claimToken,
        claimedSeq,
        quietMs,
        attempt: attemptPayload,
        scheduleWake: opts?.scheduleWake,
      });
      if (superseded) return;
      await replanOrCancelBridgeTurn(deps, {
        turn,
        claimToken,
        hooks,
        credentialId,
        attemptStatus: "fenced",
        errorCode: "bridge_config_changed",
        latencyMs: elapsedMs(),
        messageIds: inboundIds,
        modelName: model.model,
        scheduleWake: opts?.scheduleWake,
      });
      return;
    }

    opts?.markSaving?.();
    const saved = await saveDeskOutcome(deps, {
      snap,
      out,
      batch: inbound,
      result,
      processIds,
      turn: {
        turnId: turn.id,
        claimToken,
        claimedSeq,
        automationGeneration: turn.automationGeneration,
        quietMs,
        attempt: attemptPayload,
      },
    });

    if (saved.kind === "saved") {
      if (saved.messageId) {
        await emitDeskConversationEvent(deps, snap.workspaceId, {
          type: "desk.message_created",
          conversationId: conv.id,
          messageId: saved.messageId,
          bridgeId: bridge.id,
        });
      }
      await emitDeskConversationEvent(deps, snap.workspaceId, {
        type: "desk.conversation_updated",
        conversationId: conv.id,
        bridgeId: bridge.id,
      });
      if (saved.messageId) await hooks.dispatch(saved.messageId);
      if (saved.followUpTurnId) {
        opts?.scheduleWake?.(conv.id, quietMs, true);
      }
      return;
    }

    if (saved.kind === "duplicate") {
      let followUpId: string | null = null;
      await deps.db.transaction(async (tx) => {
        const [closed] = await tx
          .update(deskTurns)
          .set({
            status: "done",
            outcomeKind: result.outcome.kind,
            claimToken: null,
            leaseUntil: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(deskTurns.id, turn.id),
              eq(deskTurns.status, "running"),
              eq(deskTurns.claimToken, claimToken),
            ),
          )
          .returning();
        if (closed && closed.wantedSeq > claimedSeq) {
          const followUp = await spawnFollowUpTurnInTx(tx as unknown as typeof deps.db, closed, quietMs);
          followUpId = followUp?.id ?? null;
        }
      });
      await recordDeskTurnAttempt(deps.db, {
        workspaceId: turn.workspaceId,
        turnId: turn.id,
        attemptNo: turn.attempts,
        ...attemptPayload,
      });
      if (followUpId) opts?.scheduleWake?.(conv.id, quietMs, true);
      return;
    }

    await settleFencedDeskTurn(deps, {
      turn,
      claimToken,
      reason: saved.reason,
      quietMs,
      hooks,
      credentialId,
      modelName: model.model,
      inboundIds,
      latencyMs: elapsedMs(),
      attemptPayload,
      scheduleWake: opts?.scheduleWake,
    });
  } finally {
    clearInterval(heartbeat);
  }
}
