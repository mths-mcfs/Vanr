import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { emitDeskConversationEvent } from "./access";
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

const { externalBridges: bridges, externalMessages: msgs } = schema;

type BridgeRow = typeof bridges.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type DeliveryAttemptRecord = MsgRow["deliveryAttemptsJson"][number];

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
  if (current === "received" || current === "internal" || current === "revoked") return false;
  if (incoming === "failed") {
    return current === "sending" || current === "ambiguous" || current === "sent";
  }
  const curRank = deliveryStatusRank(current);
  const nextRank = deliveryStatusRank(incoming);
  if (curRank < 0 || nextRank < 0) return false;
  return nextRank > curRank;
}

export async function resolveReplyToMessageIdInTx(
  tx: Db,
  input: { workspaceId: string; conversationId: string; replyToExternalMessageId?: string | null },
): Promise<string | null> {
  const ref = sanitizeProviderId(input.replyToExternalMessageId);
  if (!ref) return null;
  const [found] = await tx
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
  return found?.id ?? null;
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

export async function applyChannelStatusEvents(
  deps: AppDeps,
  bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "provider">,
  events: readonly ChannelStatusEvent[],
): Promise<{ updated: number; failedNotified: number }> {
  let updated = 0;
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
      const [found] = await tx
        .select()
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
        .limit(1)
        .for("update");
      if (!found) return null;
      if (!canTransitionChannelDeliveryStatus(found.deliveryStatus, ev.status)) {
        return { changed: false as const };
      }

      const attemptNo = Math.max(1, found.deliveryAttempt || found.deliveryAttempts || 1);
      const errorText = ev.status === "failed" ? ev.error?.trim() || "channel_delivery_failed" : null;
      const nextAttempts = appendChannelStatusRecord(found.deliveryAttemptsJson, {
        attempt: attemptNo,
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
        changed: true as const,
        conversationId: found.conversationId,
        messageId: found.id,
        attempt: attemptNo,
        notifyFailed: ev.status === "failed" && !wasTerminalFailure,
        error: errorText ?? "channel_delivery_failed",
      };
    });

    if (result?.changed) {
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

  return { updated, failedNotified };
}
