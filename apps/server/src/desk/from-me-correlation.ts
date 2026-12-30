import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { attachmentSummary } from "../integrations/desk-media";
import { lockBridgeSectorShare, lockWorkspaceKeyShare } from "./access";
import {
  appendChannelStatusRecord,
  canTransitionChannelDeliveryStatus,
  lockProviderStatusKeysInTx,
  normalizeComparableText,
  recordDeliveryPartsAndReconcilePendingInTx,
  resolveExpectedPartCount,
  resolveReplyToMessageIdInTx,
  sanitizeProviderId,
} from "./channel-events";
import { applyConversationPauseInTx, resolveHumanReplyPauseTtlMs } from "./escalation";
import { recordOutboundAskedQuestionsInTx } from "./facts";
import { cancelConversationTurnsInTx } from "./turn-lifecycle";

const {
  deskDeliveryParts: deliveryParts,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

export type BridgeRow = typeof bridges.$inferSelect;
export type ConvRow = typeof convs.$inferSelect;
export type MsgRow = typeof msgs.$inferSelect;
export type PartRow = typeof deliveryParts.$inferSelect;

const ECHO_BODY_CORRELATION_WINDOW_MS = 10 * 60_000;

class BridgeSectorRaced extends Error {}

export async function withLockedBridgeShareOrdered<R>(
  db: Db,
  workspaceId: string,
  bridgeId: string,
  fn: (tx: Db, bridge: BridgeRow | null) => Promise<R>,
  onRace: () => R,
  advisory?: { destinationEpoch: number; providerMessageIds: readonly string[] },
): Promise<R> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        if (advisory?.providerMessageIds.length) {
          await lockProviderStatusKeysInTx(
            tx,
            bridgeId,
            advisory.destinationEpoch,
            advisory.providerMessageIds,
          );
        }
        await lockWorkspaceKeyShare(tx, workspaceId);
        const lockedSectorId = await lockBridgeSectorShare(tx, workspaceId, bridgeId);
        const [bridge] = await tx
          .select()
          .from(bridges)
          .where(and(eq(bridges.workspaceId, workspaceId), eq(bridges.id, bridgeId)))
          .for("share");
        if (bridge && bridge.sectorId !== lockedSectorId) throw new BridgeSectorRaced();
        return fn(tx, bridge ?? null);
      });
    } catch (err) {
      if (err instanceof BridgeSectorRaced) {
        if (attempt === 0) continue;
        return onRace();
      }
      throw err;
    }
  }
  return onRace();
}

export async function peekConversationIdByProviderIdInTx(
  tx: Db,
  workspaceId: string,
  bridgeId: string,
  destinationEpoch: number,
  externalMessageId: string,
): Promise<string | null> {
  const [part] = await tx
    .select({ conversationId: deliveryParts.conversationId })
    .from(deliveryParts)
    .where(
      and(
        eq(deliveryParts.workspaceId, workspaceId),
        eq(deliveryParts.bridgeId, bridgeId),
        eq(deliveryParts.destinationEpoch, destinationEpoch),
        eq(deliveryParts.providerMessageId, externalMessageId),
      ),
    )
    .orderBy(desc(deliveryParts.deliveryAttempt), desc(deliveryParts.createdAt))
    .limit(1);
  if (part) return part.conversationId;

  const [msg] = await tx
    .select({ conversationId: msgs.conversationId })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, workspaceId),
        eq(msgs.bridgeId, bridgeId),
        eq(msgs.destinationEpoch, destinationEpoch),
        or(eq(msgs.providerMessageId, externalMessageId), eq(msgs.externalMessageId, externalMessageId)),
      ),
    )
    .limit(1);
  return msg?.conversationId ?? null;
}

export async function findCorrelatedOutboundByIdInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    destinationEpoch: number;
    externalMessageId: string;
  },
): Promise<{ msg: MsgRow; part: PartRow | null } | null> {
  const [part] = await tx
    .select()
    .from(deliveryParts)
    .where(
      and(
        eq(deliveryParts.workspaceId, input.workspaceId),
        eq(deliveryParts.bridgeId, input.bridgeId),
        eq(deliveryParts.destinationEpoch, input.destinationEpoch),
        eq(deliveryParts.providerMessageId, input.externalMessageId),
      ),
    )
    .orderBy(desc(deliveryParts.deliveryAttempt), desc(deliveryParts.createdAt))
    .limit(1);
  if (part) {
    const [msg] = await tx
      .select()
      .from(msgs)
      .where(
        and(
          eq(msgs.id, part.messageId),
          eq(msgs.workspaceId, input.workspaceId),
          eq(msgs.direction, "outbound"),
        ),
      )
      .limit(1);
    if (msg) return { msg, part };
  }

  const [byId] = await tx
    .select()
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, input.workspaceId),
        eq(msgs.bridgeId, input.bridgeId),
        eq(msgs.destinationEpoch, input.destinationEpoch),
        eq(msgs.direction, "outbound"),
        or(
          eq(msgs.providerMessageId, input.externalMessageId),
          eq(msgs.externalMessageId, input.externalMessageId),
        ),
      ),
    )
    .orderBy(desc(msgs.updatedAt), desc(msgs.createdAt))
    .limit(1);
  return byId ? { msg: byId, part: null } : null;
}

export async function findUnambiguousBodyFallbackInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    destinationEpoch: number;
    conversationId: string;
    body: string;
  },
): Promise<MsgRow | null> {
  const targetBody = normalizeComparableText(input.body);
  if (!targetBody) return null;
  const recentCandidates = await tx
    .select()
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, input.workspaceId),
        eq(msgs.conversationId, input.conversationId),
        eq(msgs.bridgeId, input.bridgeId),
        eq(msgs.destinationEpoch, input.destinationEpoch),
        eq(msgs.direction, "outbound"),
        inArray(msgs.deliveryStatus, ["ambiguous", "sent", "delivered", "read"]),
        isNull(msgs.providerMessageId),
        sql`not exists (
          select 1 from ${deliveryParts} p
          where p.message_id = ${msgs.id}
            and p.delivery_attempt = ${msgs.deliveryAttempt}
        )`,
        gte(
          msgs.createdAt,
          sql`clock_timestamp() - ${ECHO_BODY_CORRELATION_WINDOW_MS} * interval '1 millisecond'`,
        ),
      ),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(10);

  const matches = recentCandidates.filter((cand) => normalizeComparableText(cand.body) === targetBody);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

export async function reconcileEchoOutboundInTx(
  tx: Db,
  outboundId: string,
  externalMessageId: string,
  provider: T.DeskProvider,
  recordedAt: string,
  matchedPart: PartRow | null,
): Promise<{ reconciled: boolean; failedError: string | null; attempt: number }> {
  const [outbound] = await tx.select().from(msgs).where(eq(msgs.id, outboundId)).for("update");
  if (!outbound) return { reconciled: false, failedError: null, attempt: 1 };
  const activeAttempt = Math.max(1, outbound.deliveryAttempt || outbound.deliveryAttempts || 1);
  if (outbound.deliveryStatus === "sending" || outbound.deliveryStatus === "pending") {
    return { reconciled: false, failedError: null, attempt: activeAttempt };
  }
  if (matchedPart && matchedPart.deliveryAttempt !== activeAttempt) {
    return { reconciled: false, failedError: null, attempt: activeAttempt };
  }

  const existingParts = await tx
    .select({ id: deliveryParts.id })
    .from(deliveryParts)
    .where(and(eq(deliveryParts.messageId, outbound.id), eq(deliveryParts.deliveryAttempt, activeAttempt)));
  const expectedParts = resolveExpectedPartCount(
    outbound.deliveryAttemptsJson,
    activeAttempt,
    Math.max(existingParts.length, 1),
  );
  const needsProviderId = !matchedPart && !outbound.providerMessageId;
  const totalPartsAfter = existingParts.length + (needsProviderId ? 1 : 0);
  const incompleteMultipart = expectedParts > 1 && totalPartsAfter < expectedParts;
  const canAdvance =
    !incompleteMultipart && canTransitionChannelDeliveryStatus(outbound.deliveryStatus, "sent");
  if (!canAdvance && !needsProviderId) {
    return { reconciled: false, failedError: null, attempt: activeAttempt };
  }

  const baseAttempts = canAdvance
    ? appendChannelStatusRecord(outbound.deliveryAttemptsJson, {
        attempt: activeAttempt,
        claimToken: `echo:${provider}`,
        outcome: "sent",
        status: null,
        error: null,
        providerMessageId: externalMessageId,
        recordedAt,
      })
    : outbound.deliveryAttemptsJson;

  const baseStatus = canAdvance ? ("sent" as const) : outbound.deliveryStatus;
  const baseError = canAdvance ? null : outbound.deliveryError;
  const reconciledParts = needsProviderId
    ? await recordDeliveryPartsAndReconcilePendingInTx(tx, {
        workspaceId: outbound.workspaceId,
        bridgeId: outbound.bridgeId,
        conversationId: outbound.conversationId,
        messageId: outbound.id,
        destinationEpoch: outbound.destinationEpoch,
        deliveryAttempt: activeAttempt,
        providerMessageIds: [externalMessageId],
        expectedPartCount: expectedParts,
        baseStatus,
        baseError,
        attemptsJson: baseAttempts,
        recordedAt,
      })
    : { status: baseStatus, error: baseError, attemptsJson: baseAttempts, reconciledPending: false };

  const statusChanged = reconciledParts.status !== outbound.deliveryStatus;
  const wasFailed = outbound.deliveryStatus === "failed";
  await tx
    .update(msgs)
    .set({
      ...(canAdvance || statusChanged || reconciledParts.reconciledPending
        ? {
            deliveryStatus: reconciledParts.status,
            deliveryError: reconciledParts.error,
            deliveryClaimToken: null,
            deliveryClaimedAt: null,
            deliveryAttemptsJson: reconciledParts.attemptsJson,
          }
        : {}),
      ...(!matchedPart ? { providerMessageId: outbound.providerMessageId ?? externalMessageId } : {}),
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(msgs.id, outbound.id));

  return {
    reconciled: canAdvance || statusChanged || reconciledParts.reconciledPending,
    failedError:
      reconciledParts.status === "failed" && !wasFailed
        ? (reconciledParts.error ?? "channel_delivery_failed")
        : null,
    attempt: activeAttempt,
  };
}

export async function findExistingByExtIdInTx(
  tx: Db,
  bridgeId: string,
  destinationEpoch: number,
  externalMessageId: string,
): Promise<MsgRow | undefined> {
  const [row] = await tx
    .select()
    .from(msgs)
    .where(
      and(
        eq(msgs.bridgeId, bridgeId),
        eq(msgs.destinationEpoch, destinationEpoch),
        eq(msgs.externalMessageId, externalMessageId),
      ),
    )
    .limit(1);
  return row;
}

export async function hasSendingOutboundInTx(
  tx: Db,
  workspaceId: string,
  bridgeId: string,
  conversationId: string,
  destinationEpoch: number,
  liveLeaseMs?: number,
): Promise<boolean> {
  const leaseCond =
    liveLeaseMs !== undefined
      ? or(
          isNull(msgs.deliveryClaimedAt),
          sql`${msgs.deliveryClaimedAt} > clock_timestamp() - ${Math.max(1, liveLeaseMs)} * interval '1 millisecond'`,
        )
      : undefined;
  const [row] = await tx
    .select({ id: msgs.id })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, workspaceId),
        eq(msgs.conversationId, conversationId),
        eq(msgs.bridgeId, bridgeId),
        eq(msgs.destinationEpoch, destinationEpoch),
        eq(msgs.direction, "outbound"),
        eq(msgs.deliveryStatus, "sending"),
        leaseCond,
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function promoteExternalHumanReplyInTx(
  tx: Db,
  bridge: BridgeRow,
  conv: ConvRow,
  input: {
    externalMessageId: string;
    senderName: string | null;
    body: string;
    attachments: T.DeskAttachment[];
    replyToExternalMessageId?: string | null;
  },
  now: Date,
): Promise<{ msg: MsgRow; conv: ConvRow; paused: boolean; duplicate: boolean }> {
  const already = await findExistingByExtIdInTx(
    tx,
    bridge.id,
    bridge.destinationEpoch,
    input.externalMessageId,
  );
  if (already) return { msg: already, conv, paused: false, duplicate: true };

  await cancelConversationTurnsInTx(tx, bridge.workspaceId, conv.id, "human_replied");
  const replyToExternalMessageId = sanitizeProviderId(input.replyToExternalMessageId);
  const replyToMessageId = await resolveReplyToMessageIdInTx(tx, {
    workspaceId: bridge.workspaceId,
    conversationId: conv.id,
    replyToExternalMessageId,
  });
  const preview = (input.body || attachmentSummary(input.attachments)).slice(0, 160);
  const [inserted] = await tx
    .insert(msgs)
    .values({
      id: newId("ems"),
      workspaceId: bridge.workspaceId,
      conversationId: conv.id,
      bridgeId: bridge.id,
      destinationEpoch: bridge.destinationEpoch,
      direction: "outbound",
      senderType: "person",
      senderId: null,
      senderName: input.senderName,
      body: input.body,
      attachmentsJson: input.attachments,
      externalMessageId: input.externalMessageId,
      providerMessageId: input.externalMessageId,
      replyToExternalMessageId,
      replyToMessageId,
      deliveryStatus: "sent",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  if (!inserted) {
    const existing = await findExistingByExtIdInTx(
      tx,
      bridge.id,
      bridge.destinationEpoch,
      input.externalMessageId,
    );
    if (!existing) throw new Error("Failed to insert external human reply");
    return { msg: existing, conv, paused: false, duplicate: true };
  }

  if (inserted.body.trim()) {
    await recordOutboundAskedQuestionsInTx(tx, {
      workspaceId: bridge.workspaceId,
      bridgeId: bridge.id,
      conversationId: conv.id,
      destinationEpoch: bridge.destinationEpoch,
      body: inserted.body,
      sourceMessageId: inserted.id,
      sourceTurnId: null,
    });
  }
  const pauseDisabledExplicitly = bridge.deskConfig?.openPolicy?.pauseOnHumanReply === false;
  let updatedConv = conv;
  let paused = false;
  if (!pauseDisabledExplicitly) {
    const ttlMs = resolveHumanReplyPauseTtlMs(bridge.deskConfig);
    const res = await applyConversationPauseInTx(tx, {
      workspaceId: bridge.workspaceId,
      conversation: conv,
      reason: "human_reply",
      pausedByUserId: null,
      ttlMs,
      extraPatch: { lastMessageAt: now, lastMessagePreview: preview, unreadCount: 0 },
    });
    updatedConv = res.conv;
    paused = res.applied;
  } else {
    const [touched] = await tx
      .update(convs)
      .set({
        lastMessageAt: now,
        lastMessagePreview: preview,
        unreadCount: 0,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(convs.id, conv.id), eq(convs.workspaceId, bridge.workspaceId)))
      .returning();
    if (touched) updatedConv = touched;
  }

  return { msg: inserted, conv: updatedConv, paused, duplicate: false };
}
