import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { emitDeskConversationEvent, lockWorkspaceKeyShare } from "./access";
import {
  type ChannelDeliveryStatus,
  type ChannelStatusEvent,
  detectAutomatedChannelReason,
  extractProviderMessageId,
  extractWhatsAppReplyToId,
  isTruthyChannelFlag,
  matchesAutoGreetingPattern,
  normalizeComparableText,
  parseMetaMessagingPayload,
  parseWhatsAppStatusEvents,
  sanitizeProviderId,
} from "./channel-parse";
import { notifyDeskDeliveryFailed } from "./notify";

export {
  type ChannelDeliveryStatus,
  type ChannelStatusEvent,
  detectAutomatedChannelReason,
  extractProviderMessageId,
  extractWhatsAppReplyToId,
  isTruthyChannelFlag,
  matchesAutoGreetingPattern,
  normalizeComparableText,
  parseMetaMessagingPayload,
  parseWhatsAppStatusEvents,
  sanitizeProviderId,
};

const {
  deskDeliveryParts: deliveryParts,
  deskPendingStatusEvents: pendingStatuses,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type DeliveryAttemptRecord = MsgRow["deliveryAttemptsJson"][number];

const PENDING_STATUS_TTL_MS = 15 * 60_000;

const CONFIRMED_DELIVERY_RANK: Readonly<Partial<Record<T.DeskDeliveryStatus, number>>> = {
  pending: 0,
  sending: 1,
  ambiguous: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

export function deliveryStatusRank(status: T.DeskDeliveryStatus): number {
  return CONFIRMED_DELIVERY_RANK[status] ?? -1;
}

export function canTransitionChannelDeliveryStatus(
  current: T.DeskDeliveryStatus,
  incoming: ChannelDeliveryStatus,
): boolean {
  if (current === "pending" || current === "received" || current === "internal" || current === "revoked") {
    return false;
  }
  if (incoming === "failed") {
    return current === "sending" || current === "ambiguous" || current === "sent";
  }
  const curRank = deliveryStatusRank(current);
  const nextRank = deliveryStatusRank(incoming);
  if (curRank < 0 || nextRank < 0) return false;
  return nextRank > curRank;
}

export async function lockProviderStatusKeysInTx(
  tx: Db,
  bridgeId: string,
  destinationEpoch: number,
  providerMessageIds: readonly string[],
): Promise<void> {
  const scopeKey = `desk_status:${bridgeId}:${destinationEpoch}`;
  const keys = [
    ...new Set(
      providerMessageIds.map((id) => sanitizeProviderId(id)).filter((id): id is string => Boolean(id)),
    ),
  ].sort();
  for (const key of keys) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${scopeKey}), hashtext(${key}))`);
  }
}

export function resolveExpectedPartCount(
  attemptsJson: readonly DeliveryAttemptRecord[] | null | undefined,
  attemptNo: number,
  actualPartCount: number,
): number {
  const list = attemptsJson ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry && entry.attempt === attemptNo && typeof entry.expectedPartCount === "number") {
      return Math.max(entry.expectedPartCount, actualPartCount, 1);
    }
  }
  return Math.max(actualPartCount, 1);
}

function aggregatePartsStatus(
  parts: readonly { deliveryStatus: ChannelDeliveryStatus; deliveryError: string | null }[],
  expectedPartCount: number,
  baseStatus: T.DeskDeliveryStatus,
  baseError: string | null,
): { status: T.DeskDeliveryStatus; error: string | null } {
  const failed = parts.find((p) => p.deliveryStatus === "failed");
  if (failed) return { status: "failed", error: failed.deliveryError ?? "channel_delivery_failed" };
  if (parts.length < Math.max(1, expectedPartCount)) {
    return {
      status: baseStatus === "ambiguous" ? "ambiguous" : baseStatus,
      error: baseStatus === "ambiguous" ? (baseError ?? "partial_multipart_delivery") : baseError,
    };
  }
  if (parts.length > 0 && parts.every((p) => p.deliveryStatus === "read")) {
    return { status: "read", error: null };
  }
  if (
    parts.length > 0 &&
    parts.every((p) => p.deliveryStatus === "delivered" || p.deliveryStatus === "read")
  ) {
    return { status: "delivered", error: null };
  }
  return { status: "sent", error: null };
}

export async function resolveReplyToMessageIdInTx(
  tx: Db,
  input: { workspaceId: string; conversationId: string; replyToExternalMessageId?: string | null },
): Promise<string | null> {
  const ref = sanitizeProviderId(input.replyToExternalMessageId);
  if (!ref) return null;
  const [direct] = await tx
    .select({ id: msgs.id })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, input.workspaceId),
        eq(msgs.conversationId, input.conversationId),
        or(eq(msgs.externalMessageId, ref), eq(msgs.providerMessageId, ref)),
      ),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(1);
  if (direct) return direct.id;
  const [byPart] = await tx
    .select({ messageId: deliveryParts.messageId })
    .from(deliveryParts)
    .where(
      and(
        eq(deliveryParts.workspaceId, input.workspaceId),
        eq(deliveryParts.conversationId, input.conversationId),
        eq(deliveryParts.providerMessageId, ref),
      ),
    )
    .orderBy(desc(deliveryParts.deliveryAttempt), desc(deliveryParts.createdAt))
    .limit(1);
  return byPart?.messageId ?? null;
}

export function appendChannelStatusRecord(
  existing: readonly DeliveryAttemptRecord[] | null | undefined,
  next: DeliveryAttemptRecord,
): DeliveryAttemptRecord[] {
  const list = existing ?? [];
  const dup = list.some(
    (entry) =>
      entry.claimToken === next.claimToken &&
      entry.attempt === next.attempt &&
      entry.outcome === next.outcome &&
      entry.providerMessageId === next.providerMessageId,
  );
  return dup ? [...list] : [...list, next];
}

export function hasChannelStatusAccountMismatch(
  bridge: Pick<BridgeRow, "provider" | "accountRef">,
  statuses: readonly ChannelStatusEvent[],
): boolean {
  if (statuses.length === 0) return false;
  const isMeta =
    bridge.provider === "whatsapp_cloud" ||
    bridge.provider === "instagram_meta" ||
    bridge.provider === "messenger_meta";
  if (isMeta) {
    return !bridge.accountRef || statuses.some((s) => !s.accountRef || s.accountRef !== bridge.accountRef);
  }
  return statuses.some((s) => s.accountRef && bridge.accountRef && s.accountRef !== bridge.accountRef);
}

const STATUS_APPLY_ORDER: Readonly<Record<ChannelDeliveryStatus, number>> = {
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

export async function recordDeliveryPartsAndReconcilePendingInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    messageId: string;
    destinationEpoch: number;
    deliveryAttempt: number;
    providerMessageIds: readonly string[];
    expectedPartCount?: number;
    baseStatus: T.DeskDeliveryStatus;
    baseError: string | null;
    attemptsJson: readonly DeliveryAttemptRecord[];
    recordedAt: string;
  },
): Promise<{
  status: T.DeskDeliveryStatus;
  error: string | null;
  attemptsJson: DeliveryAttemptRecord[];
  reconciledPending: boolean;
}> {
  const cleanIds = input.providerMessageIds
    .map((id) => sanitizeProviderId(id))
    .filter((id): id is string => Boolean(id));
  if (cleanIds.length === 0) {
    return {
      status: input.baseStatus,
      error: input.baseError,
      attemptsJson: [...input.attemptsJson],
      reconciledPending: false,
    };
  }

  const attemptNo = Math.max(1, input.deliveryAttempt);
  const expectedParts = Math.max(input.expectedPartCount ?? cleanIds.length, cleanIds.length, 1);
  for (const [partIndex, providerMessageId] of cleanIds.entries()) {
    await tx
      .insert(deliveryParts)
      .values({
        id: newId("ddp"),
        workspaceId: input.workspaceId,
        bridgeId: input.bridgeId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        destinationEpoch: input.destinationEpoch,
        deliveryAttempt: attemptNo,
        partIndex,
        providerMessageId,
        deliveryStatus: input.baseStatus === "failed" ? "failed" : "sent",
        deliveryError: input.baseStatus === "failed" ? input.baseError : null,
        createdAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({
        target: [deliveryParts.messageId, deliveryParts.deliveryAttempt, deliveryParts.partIndex],
      });
  }

  const buffered = await tx
    .delete(pendingStatuses)
    .where(
      and(
        eq(pendingStatuses.workspaceId, input.workspaceId),
        eq(pendingStatuses.bridgeId, input.bridgeId),
        eq(pendingStatuses.destinationEpoch, input.destinationEpoch),
        inArray(pendingStatuses.providerMessageId, cleanIds),
        gt(pendingStatuses.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning();

  if (buffered.length === 0) {
    return {
      status: input.baseStatus,
      error: input.baseError,
      attemptsJson: [...input.attemptsJson],
      reconciledPending: false,
    };
  }

  const parts = await tx
    .select()
    .from(deliveryParts)
    .where(and(eq(deliveryParts.messageId, input.messageId), eq(deliveryParts.deliveryAttempt, attemptNo)))
    .for("update");

  const sortedBuffered = [...buffered].sort(
    (a, b) => STATUS_APPLY_ORDER[a.status] - STATUS_APPLY_ORDER[b.status],
  );
  let nextAttempts = [...input.attemptsJson];
  let anyChanged = false;

  for (const ev of sortedBuffered) {
    const matchingParts = parts.filter((p) => p.providerMessageId === ev.providerMessageId);
    for (const part of matchingParts) {
      if (!canTransitionChannelDeliveryStatus(part.deliveryStatus, ev.status)) continue;
      const errText = ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null;
      part.deliveryStatus = ev.status;
      part.deliveryError = errText;
      await tx
        .update(deliveryParts)
        .set({
          deliveryStatus: ev.status,
          deliveryError: errText,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(deliveryParts.id, part.id));
      nextAttempts = appendChannelStatusRecord(nextAttempts, {
        attempt: attemptNo,
        claimToken: "channel:buffered",
        outcome: ev.status,
        status: null,
        error: errText,
        providerMessageId: ev.providerMessageId,
        recordedAt: input.recordedAt,
      });
      anyChanged = true;
    }
  }

  if (!anyChanged) {
    return {
      status: input.baseStatus,
      error: input.baseError,
      attemptsJson: nextAttempts,
      reconciledPending: false,
    };
  }

  const agg = aggregatePartsStatus(parts, expectedParts, input.baseStatus, input.baseError);
  if (input.baseStatus === "ambiguous" && agg.status === "sent") {
    return {
      status: "ambiguous",
      error: input.baseError,
      attemptsJson: nextAttempts,
      reconciledPending: true,
    };
  }
  return {
    status: agg.status,
    error: agg.error,
    attemptsJson: nextAttempts,
    reconciledPending: true,
  };
}

export async function pruneExpiredPendingStatusEvents(db: Db): Promise<number> {
  const deleted = await db
    .delete(pendingStatuses)
    .where(lte(pendingStatuses.expiresAt, sql`clock_timestamp()`))
    .returning({ id: pendingStatuses.id });
  return deleted.length;
}

export async function reconcilePendingStatusEvents(
  deps: AppDeps,
  opts?: { limit?: number },
): Promise<number> {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 50), 1), 200);
  const due = await deps.db
    .select({
      id: pendingStatuses.id,
      workspaceId: pendingStatuses.workspaceId,
      bridgeId: pendingStatuses.bridgeId,
      destinationEpoch: pendingStatuses.destinationEpoch,
      providerMessageId: pendingStatuses.providerMessageId,
      status: pendingStatuses.status,
      error: pendingStatuses.error,
      provider: bridges.provider,
    })
    .from(pendingStatuses)
    .innerJoin(
      bridges,
      and(
        eq(bridges.workspaceId, pendingStatuses.workspaceId),
        eq(bridges.id, pendingStatuses.bridgeId),
        eq(bridges.destinationEpoch, pendingStatuses.destinationEpoch),
      ),
    )
    .where(
      and(
        gt(pendingStatuses.expiresAt, sql`clock_timestamp()`),
        sql`(exists (
          select 1 from ${deliveryParts} p
          where p.workspace_id = ${pendingStatuses.workspaceId}
            and p.bridge_id = ${pendingStatuses.bridgeId}
            and p.destination_epoch = ${pendingStatuses.destinationEpoch}
            and p.provider_message_id = ${pendingStatuses.providerMessageId}
        ) or exists (
          select 1 from ${msgs} m
          where m.workspace_id = ${pendingStatuses.workspaceId}
            and m.bridge_id = ${pendingStatuses.bridgeId}
            and m.destination_epoch = ${pendingStatuses.destinationEpoch}
            and m.direction = 'outbound'
            and (m.provider_message_id = ${pendingStatuses.providerMessageId}
              or m.external_message_id = ${pendingStatuses.providerMessageId})
        ))`,
      ),
    )
    .orderBy(asc(pendingStatuses.createdAt), asc(pendingStatuses.id))
    .limit(limit);

  let applied = 0;
  for (const row of due) {
    const res = await applyChannelStatusEvents(
      deps,
      {
        id: row.bridgeId,
        workspaceId: row.workspaceId,
        destinationEpoch: row.destinationEpoch,
        provider: row.provider,
      },
      [{ providerMessageId: row.providerMessageId, status: row.status, error: row.error }],
    );
    await deps.db.delete(pendingStatuses).where(eq(pendingStatuses.id, row.id));
    applied += res.updated;
  }
  return applied;
}

export async function applyChannelStatusEvents(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "provider">,
  events: readonly ChannelStatusEvent[],
): Promise<{ updated: number; buffered: number; failedNotified: number }> {
  let updated = 0;
  let buffered = 0;
  let failedNotified = 0;
  const touchedConversations = new Set<string>();
  const failedNotifications: Array<{
    conversationId: string;
    messageId: string;
    attempt: number;
    error: string;
  }> = [];

  for (const ev of events) {
    const providerId = sanitizeProviderId(ev.providerMessageId);
    if (!providerId) continue;

    const result = await deps.db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await lockProviderStatusKeysInTx(tx, bridge.id, bridge.destinationEpoch, [providerId]);
      await lockWorkspaceKeyShare(tx, bridge.workspaceId);
      const [lockedBridge] = await tx
        .select({ id: bridges.id })
        .from(bridges)
        .where(
          and(
            eq(bridges.workspaceId, bridge.workspaceId),
            eq(bridges.id, bridge.id),
            eq(bridges.destinationEpoch, bridge.destinationEpoch),
          ),
        )
        .for("key share");
      if (!lockedBridge) return { kind: "noop" as const };

      const [matchedPart] = await tx
        .select()
        .from(deliveryParts)
        .where(
          and(
            eq(deliveryParts.workspaceId, bridge.workspaceId),
            eq(deliveryParts.bridgeId, bridge.id),
            eq(deliveryParts.destinationEpoch, bridge.destinationEpoch),
            eq(deliveryParts.providerMessageId, providerId),
          ),
        )
        .orderBy(desc(deliveryParts.deliveryAttempt), desc(deliveryParts.createdAt))
        .limit(1);

      let targetMsgId: string | null = matchedPart?.messageId ?? null;
      let targetConvId: string | null = matchedPart?.conversationId ?? null;
      if (!targetMsgId) {
        const [peekMsg] = await tx
          .select({ id: msgs.id, conversationId: msgs.conversationId })
          .from(msgs)
          .where(
            and(
              eq(msgs.workspaceId, bridge.workspaceId),
              eq(msgs.bridgeId, bridge.id),
              eq(msgs.destinationEpoch, bridge.destinationEpoch),
              eq(msgs.direction, "outbound"),
              or(eq(msgs.providerMessageId, providerId), eq(msgs.externalMessageId, providerId)),
            ),
          )
          .orderBy(desc(msgs.updatedAt), desc(msgs.createdAt))
          .limit(1);
        targetMsgId = peekMsg?.id ?? null;
        targetConvId = peekMsg?.conversationId ?? null;
      }

      if (targetConvId) {
        await tx
          .select({ id: convs.id })
          .from(convs)
          .where(and(eq(convs.workspaceId, bridge.workspaceId), eq(convs.id, targetConvId)))
          .for("key share");
      }

      const [found] = targetMsgId
        ? await tx.select().from(msgs).where(eq(msgs.id, targetMsgId)).for("update")
        : [];

      if (!found) {
        const errText = ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null;
        await tx
          .insert(pendingStatuses)
          .values({
            id: newId("dps"),
            workspaceId: bridge.workspaceId,
            bridgeId: bridge.id,
            destinationEpoch: bridge.destinationEpoch,
            providerMessageId: providerId,
            status: ev.status,
            error: errText,
            expiresAt: sql`clock_timestamp() + ${PENDING_STATUS_TTL_MS} * interval '1 millisecond'`,
            createdAt: sql`clock_timestamp()`,
            updatedAt: sql`clock_timestamp()`,
          })
          .onConflictDoUpdate({
            target: [
              pendingStatuses.workspaceId,
              pendingStatuses.bridgeId,
              pendingStatuses.destinationEpoch,
              pendingStatuses.providerMessageId,
              pendingStatuses.status,
            ],
            set: {
              error: errText,
              expiresAt: sql`clock_timestamp() + ${PENDING_STATUS_TTL_MS} * interval '1 millisecond'`,
              updatedAt: sql`clock_timestamp()`,
            },
          });
        return { kind: "buffered" as const };
      }

      if (
        found.deliveryStatus === "pending" ||
        found.deliveryStatus === "revoked" ||
        found.deliveryStatus === "received" ||
        found.deliveryStatus === "internal"
      ) {
        return { kind: "noop" as const };
      }

      const activeAttempt = Math.max(1, found.deliveryAttempt || found.deliveryAttempts || 1);
      if (matchedPart && matchedPart.deliveryAttempt !== activeAttempt) {
        if (canTransitionChannelDeliveryStatus(matchedPart.deliveryStatus, ev.status)) {
          await tx
            .update(deliveryParts)
            .set({
              deliveryStatus: ev.status,
              deliveryError: ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(deliveryParts.id, matchedPart.id));
        }
        return { kind: "stale_attempt" as const };
      }

      if (matchedPart) {
        const allParts = await tx
          .select()
          .from(deliveryParts)
          .where(and(eq(deliveryParts.messageId, found.id), eq(deliveryParts.deliveryAttempt, activeAttempt)))
          .for("update");
        const targetPart = allParts.find((p) => p.id === matchedPart.id);
        if (!targetPart || !canTransitionChannelDeliveryStatus(targetPart.deliveryStatus, ev.status)) {
          return { kind: "noop" as const };
        }
        const errText = ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null;
        targetPart.deliveryStatus = ev.status;
        targetPart.deliveryError = errText;
        await tx
          .update(deliveryParts)
          .set({
            deliveryStatus: ev.status,
            deliveryError: errText,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(deliveryParts.id, targetPart.id));

        const expectedParts = resolveExpectedPartCount(
          found.deliveryAttemptsJson,
          activeAttempt,
          allParts.length,
        );
        const agg = aggregatePartsStatus(allParts, expectedParts, found.deliveryStatus, found.deliveryError);
        const nextAttempts = appendChannelStatusRecord(found.deliveryAttemptsJson, {
          attempt: activeAttempt,
          claimToken: `channel:${bridge.provider}`,
          outcome: ev.status,
          status: null,
          error: errText,
          providerMessageId: providerId,
          recordedAt: deps.now().toISOString(),
        });
        const wasFailed = found.deliveryStatus === "failed";
        const shouldUpdateMsg =
          agg.status !== found.deliveryStatus ||
          (agg.status === "failed" && agg.error !== found.deliveryError);
        await tx
          .update(msgs)
          .set({
            ...(shouldUpdateMsg
              ? {
                  deliveryStatus: agg.status,
                  deliveryError: agg.status === "failed" ? agg.error : agg.error,
                  deliveryClaimToken: null,
                  deliveryClaimedAt: null,
                }
              : {}),
            deliveryAttemptsJson: nextAttempts,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(msgs.id, found.id));

        return {
          kind: "changed" as const,
          conversationId: found.conversationId,
          messageId: found.id,
          attempt: activeAttempt,
          notifyFailed: agg.status === "failed" && !wasFailed,
          error: agg.error ?? "channel_delivery_failed",
        };
      }

      const expectedParts = resolveExpectedPartCount(found.deliveryAttemptsJson, activeAttempt, 1);
      if (expectedParts > 1 && ev.status !== "failed") {
        const nextAttempts = appendChannelStatusRecord(found.deliveryAttemptsJson, {
          attempt: activeAttempt,
          claimToken: `channel:${bridge.provider}`,
          outcome: ev.status,
          status: null,
          error: null,
          providerMessageId: providerId,
          recordedAt: deps.now().toISOString(),
        });
        await tx
          .update(msgs)
          .set({ deliveryAttemptsJson: nextAttempts, updatedAt: sql`clock_timestamp()` })
          .where(eq(msgs.id, found.id));
        return { kind: "noop" as const };
      }

      if (!canTransitionChannelDeliveryStatus(found.deliveryStatus, ev.status)) {
        return { kind: "noop" as const };
      }

      const errorText = ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null;
      const nextAttempts = appendChannelStatusRecord(found.deliveryAttemptsJson, {
        attempt: activeAttempt,
        claimToken: `channel:${bridge.provider}`,
        outcome: ev.status,
        status: null,
        error: errorText,
        providerMessageId: providerId,
        recordedAt: deps.now().toISOString(),
      });

      const wasTerminalFailure = found.deliveryStatus === "failed";
      await tx
        .update(msgs)
        .set({
          deliveryStatus: ev.status,
          deliveryError: ev.status === "failed" ? errorText : null,
          deliveryClaimToken: null,
          deliveryClaimedAt: null,
          providerMessageId: found.providerMessageId ?? providerId,
          deliveryAttemptsJson: nextAttempts,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(msgs.id, found.id));

      return {
        kind: "changed" as const,
        conversationId: found.conversationId,
        messageId: found.id,
        attempt: activeAttempt,
        notifyFailed: ev.status === "failed" && !wasTerminalFailure,
        error: errorText ?? "channel_delivery_failed",
      };
    });

    if (result.kind === "buffered") {
      buffered++;
    } else if (result.kind === "changed") {
      updated++;
      touchedConversations.add(result.conversationId);
      if (result.notifyFailed) {
        failedNotifications.push({
          conversationId: result.conversationId,
          messageId: result.messageId,
          attempt: result.attempt,
          error: result.error,
        });
      }
    }
  }

  for (const conversationId of touchedConversations) {
    await emitDeskConversationEvent(deps, bridge.workspaceId, {
      type: "desk.conversation_updated",
      conversationId,
      bridgeId: bridge.id,
    });
  }

  for (const item of failedNotifications) {
    const notified = await notifyDeskDeliveryFailed(deps, {
      workspaceId: bridge.workspaceId,
      conversationId: item.conversationId,
      bridgeId: bridge.id,
      messageId: item.messageId,
      attempt: item.attempt,
      status: "failed",
      error: item.error,
    }).catch((err) => {
      log.warn("desk.notify_failed", {
        kind: "desk_delivery_failed",
        messageId: item.messageId,
        err,
      });
      return [] as string[];
    });
    if (notified.length > 0) failedNotified++;
  }

  return { updated, buffered, failedNotified };
}
