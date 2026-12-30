import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { attachmentSummary } from "../integrations/desk-media";
import { emitDeskConversationEvent, lockBridgeSectorShare } from "./access";
import {
  appendChannelStatusRecord,
  canTransitionChannelDeliveryStatus,
  matchesAutoGreetingPattern,
  normalizeComparableText,
  resolveReplyToMessageIdInTx,
  sanitizeProviderId,
} from "./channel-events";
import { applyConversationPauseInTx, resolveHumanReplyPauseTtlMs } from "./escalation";
import { cancelConversationTurnsInTx, getDeskWorkerLifecycle } from "./turn-lifecycle";

const {
  deskFromMeReconciliations: reconciliations,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

export interface ChannelFromMeEvent {
  externalMessageId: string;
  externalKey: string;
  contactHandle: string;
  senderId: string;
  senderName: string | null;
  body: string;
  attachments: T.DeskAttachment[];
  wasSentByApi: boolean;
  replyToExternalMessageId?: string;
  automatedReason?: string | null;
  accountRef?: string | null;
}

export type FromMeClassificationResult =
  | { kind: "paused" }
  | { kind: "revoked" }
  | { kind: "ignored"; reason: string }
  | { kind: "duplicate"; cid?: string; mid?: string }
  | { kind: "echo"; conversationId: string; messageId: string; reconciled: boolean }
  | { kind: "human_reply"; conversationId: string; messageId: string; paused: boolean }
  | { kind: "reconciliation_pending"; conversationId: string; reconciliationId: string };

const DEFAULT_RECONCILE_WINDOW_MS = 15_000;
const ECHO_BODY_CORRELATION_WINDOW_MS = 10 * 60_000;

let reconcileWindowMs = DEFAULT_RECONCILE_WINDOW_MS;

export function configureFromMeReconcileWindowForTest(ms?: number): void {
  reconcileWindowMs = ms === undefined ? DEFAULT_RECONCILE_WINDOW_MS : Math.max(0, Math.trunc(ms));
}

export async function hasPendingFromMeReconciliationInTx(tx: Db, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: reconciliations.id })
    .from(reconciliations)
    .where(and(eq(reconciliations.conversationId, conversationId), eq(reconciliations.status, "pending")))
    .limit(1);
  return Boolean(row);
}

async function findCorrelatedOutboundInTx(
  tx: Db,
  input: {
    workspaceId: string;
    bridgeId: string;
    destinationEpoch: number;
    conversationId?: string | null;
    externalMessageId: string;
    body: string;
    wasSentByApi: boolean;
  },
): Promise<MsgRow | null> {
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
  if (byId) return byId;

  if (!input.wasSentByApi || !input.conversationId) return null;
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
        inArray(msgs.deliveryStatus, ["sending", "ambiguous", "sent", "delivered", "read"]),
        isNull(msgs.providerMessageId),
        gte(
          msgs.createdAt,
          sql`clock_timestamp() - ${ECHO_BODY_CORRELATION_WINDOW_MS} * interval '1 millisecond'`,
        ),
      ),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(10);

  const targetBody = normalizeComparableText(input.body);
  for (const cand of recentCandidates) {
    if (normalizeComparableText(cand.body) === targetBody) return cand;
  }
  return null;
}

async function reconcileEchoOutboundInTx(
  tx: Db,
  outboundId: string,
  externalMessageId: string,
  provider: T.DeskProvider,
  recordedAt: string,
): Promise<boolean> {
  const [outbound] = await tx.select().from(msgs).where(eq(msgs.id, outboundId)).for("update");
  if (!outbound) return false;
  const canAdvance = canTransitionChannelDeliveryStatus(outbound.deliveryStatus, "sent");
  const needsProviderId = !outbound.providerMessageId;
  if (!canAdvance && !needsProviderId) return false;

  const attemptNo = Math.max(1, outbound.deliveryAttempt || outbound.deliveryAttempts || 1);
  const nextAttempts = canAdvance
    ? appendChannelStatusRecord(outbound.deliveryAttemptsJson, {
        attempt: attemptNo,
        claimToken: `echo:${provider}`,
        outcome: "sent",
        status: null,
        error: null,
        providerMessageId: externalMessageId,
        recordedAt,
      })
    : outbound.deliveryAttemptsJson;

  await tx
    .update(msgs)
    .set({
      ...(canAdvance
        ? {
            deliveryStatus: "sent" as const,
            deliveryError: null,
            deliveryClaimToken: null,
            deliveryClaimedAt: null,
            deliveryAttemptsJson: nextAttempts,
          }
        : {}),
      providerMessageId: outbound.providerMessageId ?? externalMessageId,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(msgs.id, outbound.id));
  return canAdvance;
}

async function findExistingByExtIdInTx(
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

async function hasSendingOutboundInTx(
  tx: Db,
  workspaceId: string,
  bridgeId: string,
  conversationId: string,
  destinationEpoch: number,
): Promise<boolean> {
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
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function promoteExternalHumanReplyInTx(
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

export async function handleChannelFromMeEvent(
  deps: AppDeps,
  bridgeRef: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "webhookSecretHash">,
  ev: ChannelFromMeEvent,
): Promise<FromMeClassificationResult> {
  if (ev.automatedReason) {
    return { kind: "ignored", reason: ev.automatedReason };
  }
  const externalMessageId = sanitizeProviderId(ev.externalMessageId);
  if (!externalMessageId) return { kind: "ignored", reason: "invalid_message_id" };
  const now = deps.now();

  const txResult = await deps.db.transaction(async (rawTx): Promise<FromMeClassificationResult> => {
    const tx = rawTx as unknown as Db;
    await lockBridgeSectorShare(tx, bridgeRef.workspaceId, bridgeRef.id);
    const [bridge] = await tx
      .select()
      .from(bridges)
      .where(and(eq(bridges.workspaceId, bridgeRef.workspaceId), eq(bridges.id, bridgeRef.id)))
      .for("share");
    if (!bridge?.enabled) return { kind: "paused" };
    if (
      bridge.destinationEpoch !== bridgeRef.destinationEpoch ||
      bridge.webhookSecretHash !== bridgeRef.webhookSecretHash
    ) {
      return { kind: "revoked" };
    }

    if (!ev.wasSentByApi && matchesAutoGreetingPattern(ev.body, bridge.deskConfig?.autoGreetingPatterns)) {
      return { kind: "ignored", reason: "auto_greeting" };
    }

    const [byExtIdPeek] = await tx
      .select({ conversationId: msgs.conversationId })
      .from(msgs)
      .where(
        and(
          eq(msgs.workspaceId, bridge.workspaceId),
          eq(msgs.bridgeId, bridge.id),
          eq(msgs.destinationEpoch, bridge.destinationEpoch),
          or(eq(msgs.providerMessageId, externalMessageId), eq(msgs.externalMessageId, externalMessageId)),
        ),
      )
      .limit(1);

    let conv: ConvRow | undefined;
    if (byExtIdPeek) {
      [conv] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, bridge.workspaceId), eq(convs.id, byExtIdPeek.conversationId)))
        .for("no key update");
    }
    if (!conv) {
      [conv] = await tx
        .select()
        .from(convs)
        .where(
          and(
            eq(convs.bridgeId, bridge.id),
            eq(convs.destinationEpoch, bridge.destinationEpoch),
            eq(convs.externalKey, ev.externalKey),
          ),
        )
        .for("no key update");
    }

    const correlated = await findCorrelatedOutboundInTx(tx, {
      workspaceId: bridge.workspaceId,
      bridgeId: bridge.id,
      destinationEpoch: bridge.destinationEpoch,
      conversationId: conv?.id ?? null,
      externalMessageId,
      body: ev.body,
      wasSentByApi: ev.wasSentByApi,
    });
    if (correlated) {
      const reconciled = await reconcileEchoOutboundInTx(
        tx,
        correlated.id,
        externalMessageId,
        bridge.provider,
        now.toISOString(),
      );
      await tx
        .update(reconciliations)
        .set({
          status: "matched_echo",
          matchedMessageId: correlated.id,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(reconciliations.bridgeId, bridge.id),
            eq(reconciliations.destinationEpoch, bridge.destinationEpoch),
            eq(reconciliations.externalMessageId, externalMessageId),
          ),
        );
      return {
        kind: "echo",
        conversationId: correlated.conversationId,
        messageId: correlated.id,
        reconciled,
      };
    }

    const dupMsg = await findExistingByExtIdInTx(tx, bridge.id, bridge.destinationEpoch, externalMessageId);
    if (dupMsg) return { kind: "duplicate", cid: dupMsg.conversationId, mid: dupMsg.id };

    const [existingRec] = await tx
      .select()
      .from(reconciliations)
      .where(
        and(
          eq(reconciliations.bridgeId, bridge.id),
          eq(reconciliations.destinationEpoch, bridge.destinationEpoch),
          eq(reconciliations.externalMessageId, externalMessageId),
        ),
      )
      .limit(1);
    if (existingRec) {
      if (existingRec.status === "pending") {
        return {
          kind: "reconciliation_pending",
          conversationId: existingRec.conversationId,
          reconciliationId: existingRec.id,
        };
      }
      return {
        kind: "duplicate",
        cid: existingRec.conversationId,
        mid: existingRec.matchedMessageId ?? undefined,
      };
    }

    if (!conv) {
      await tx
        .insert(convs)
        .values({
          id: newId("ecv"),
          workspaceId: bridge.workspaceId,
          bridgeId: bridge.id,
          platform: bridge.platform,
          destinationEpoch: bridge.destinationEpoch,
          bindingRevision: Math.max(1, bridge.version),
          externalKey: ev.externalKey,
          contactName: null,
          contactHandle: ev.contactHandle,
          unreadCount: 0,
          inboundSeq: 0,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({
          target: [convs.bridgeId, convs.destinationEpoch, convs.externalKey],
        });
      [conv] = await tx
        .select()
        .from(convs)
        .where(
          and(
            eq(convs.bridgeId, bridge.id),
            eq(convs.destinationEpoch, bridge.destinationEpoch),
            eq(convs.externalKey, ev.externalKey),
          ),
        )
        .for("no key update");
    }
    if (!conv) throw new Error("Failed to resolve conversation for fromMe event");

    const inFlightSending = await hasSendingOutboundInTx(
      tx,
      bridge.workspaceId,
      bridge.id,
      conv.id,
      bridge.destinationEpoch,
    );

    if (inFlightSending || ev.wasSentByApi) {
      const [createdRec] = await tx
        .insert(reconciliations)
        .values({
          id: newId("dfr"),
          workspaceId: bridge.workspaceId,
          bridgeId: bridge.id,
          conversationId: conv.id,
          destinationEpoch: bridge.destinationEpoch,
          externalMessageId,
          senderId: ev.senderId || null,
          senderName: ev.senderName,
          body: ev.body,
          attachmentsJson: ev.attachments,
          replyToExternalMessageId: sanitizeProviderId(ev.replyToExternalMessageId),
          wasSentByApi: ev.wasSentByApi,
          status: "pending",
          reconcileAfter: sql`clock_timestamp() + ${reconcileWindowMs} * interval '1 millisecond'`,
          createdAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .onConflictDoNothing({
          target: [
            reconciliations.bridgeId,
            reconciliations.destinationEpoch,
            reconciliations.externalMessageId,
          ],
        })
        .returning({ id: reconciliations.id });
      return {
        kind: "reconciliation_pending",
        conversationId: conv.id,
        reconciliationId: createdRec?.id ?? externalMessageId,
      };
    }

    const promoted = await promoteExternalHumanReplyInTx(
      tx,
      bridge,
      conv,
      {
        externalMessageId,
        senderName: ev.senderName,
        body: ev.body,
        attachments: ev.attachments,
        replyToExternalMessageId: ev.replyToExternalMessageId,
      },
      now,
    );
    if (promoted.duplicate) {
      return { kind: "duplicate", cid: conv.id, mid: promoted.msg.id };
    }
    return {
      kind: "human_reply",
      conversationId: conv.id,
      messageId: promoted.msg.id,
      paused: promoted.paused,
    };
  });

  if (txResult.kind === "echo" && txResult.reconciled) {
    await emitDeskConversationEvent(deps, bridgeRef.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
    });
  } else if (txResult.kind === "human_reply") {
    getDeskWorkerLifecycle()?.cancelConversation(
      deps,
      bridgeRef.id,
      bridgeRef.destinationEpoch,
      txResult.conversationId,
      "human_replied",
    );
    await emitDeskConversationEvent(deps, bridgeRef.workspaceId, {
      type: "desk.message_created",
      conversationId: txResult.conversationId,
      messageId: txResult.messageId,
      bridgeId: bridgeRef.id,
    });
    await emitDeskConversationEvent(deps, bridgeRef.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
    });
  }

  return txResult;
}

export async function reconcilePendingFromMeForConversation(
  deps: AppDeps,
  input: {
    workspaceId: string;
    bridgeId: string;
    conversationId: string;
    destinationEpoch: number;
    forceExpired?: boolean;
    fromSweep?: boolean;
  },
): Promise<{ matchedEcho: number; promotedHuman: number }> {
  const now = deps.now();
  const outcome = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockBridgeSectorShare(tx, input.workspaceId, input.bridgeId);
    const [bridge] = await tx
      .select()
      .from(bridges)
      .where(and(eq(bridges.workspaceId, input.workspaceId), eq(bridges.id, input.bridgeId)))
      .for("share");
    if (!bridge || bridge.destinationEpoch !== input.destinationEpoch) {
      return { matchedEcho: 0, promotedHuman: 0, createdMsgIds: [] as string[], changed: false };
    }
    const [conv] = await tx
      .select()
      .from(convs)
      .where(
        and(
          eq(convs.workspaceId, input.workspaceId),
          eq(convs.id, input.conversationId),
          eq(convs.bridgeId, input.bridgeId),
          eq(convs.destinationEpoch, input.destinationEpoch),
        ),
      )
      .for("no key update");
    if (!conv) {
      return { matchedEcho: 0, promotedHuman: 0, createdMsgIds: [] as string[], changed: false };
    }

    const pendingRows = await tx
      .select()
      .from(reconciliations)
      .where(
        and(
          eq(reconciliations.workspaceId, input.workspaceId),
          eq(reconciliations.conversationId, conv.id),
          eq(reconciliations.status, "pending"),
        ),
      )
      .orderBy(asc(reconciliations.createdAt), asc(reconciliations.id));
    if (pendingRows.length === 0) {
      return { matchedEcho: 0, promotedHuman: 0, createdMsgIds: [] as string[], changed: false };
    }

    const stillSending = await hasSendingOutboundInTx(
      tx,
      input.workspaceId,
      input.bridgeId,
      conv.id,
      input.destinationEpoch,
    );

    let matchedEcho = 0;
    let promotedHuman = 0;
    const createdMsgIds: string[] = [];
    let currentConv = conv;

    for (const row of pendingRows) {
      const correlated = await findCorrelatedOutboundInTx(tx, {
        workspaceId: bridge.workspaceId,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        conversationId: conv.id,
        externalMessageId: row.externalMessageId,
        body: row.body,
        wasSentByApi: row.wasSentByApi,
      });
      if (correlated) {
        await reconcileEchoOutboundInTx(
          tx,
          correlated.id,
          row.externalMessageId,
          bridge.provider,
          now.toISOString(),
        );
        await tx
          .update(reconciliations)
          .set({
            status: "matched_echo",
            matchedMessageId: correlated.id,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(and(eq(reconciliations.id, row.id), eq(reconciliations.status, "pending")));
        matchedEcho++;
        continue;
      }

      const [clockRow] = await tx
        .select({ expired: sql<boolean>`${reconciliations.reconcileAfter} <= clock_timestamp()` })
        .from(reconciliations)
        .where(eq(reconciliations.id, row.id));
      const expired = input.forceExpired === true || Boolean(clockRow?.expired);
      if (stillSending && !expired) continue;
      if (row.wasSentByApi && input.fromSweep && !expired) continue;

      const promoted = await promoteExternalHumanReplyInTx(
        tx,
        bridge,
        currentConv,
        {
          externalMessageId: row.externalMessageId,
          senderName: row.senderName,
          body: row.body,
          attachments: row.attachmentsJson,
          replyToExternalMessageId: row.replyToExternalMessageId,
        },
        now,
      );
      currentConv = promoted.conv;
      await tx
        .update(reconciliations)
        .set({
          status: "promoted_human",
          matchedMessageId: promoted.msg.id,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(and(eq(reconciliations.id, row.id), eq(reconciliations.status, "pending")));
      if (!promoted.duplicate) createdMsgIds.push(promoted.msg.id);
      promotedHuman++;
    }

    return {
      matchedEcho,
      promotedHuman,
      createdMsgIds,
      changed: matchedEcho > 0 || promotedHuman > 0,
    };
  });

  if (outcome.promotedHuman > 0) {
    getDeskWorkerLifecycle()?.cancelConversation(
      deps,
      input.bridgeId,
      input.destinationEpoch,
      input.conversationId,
      "human_replied",
    );
    for (const messageId of outcome.createdMsgIds) {
      await emitDeskConversationEvent(deps, input.workspaceId, {
        type: "desk.message_created",
        conversationId: input.conversationId,
        messageId,
        bridgeId: input.bridgeId,
      });
    }
  }
  if (outcome.changed) {
    await emitDeskConversationEvent(deps, input.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: input.conversationId,
      bridgeId: input.bridgeId,
    });
  }
  return { matchedEcho: outcome.matchedEcho, promotedHuman: outcome.promotedHuman };
}

export async function sweepPendingFromMeReconciliations(
  deps: AppDeps,
  opts?: { limit?: number; forceExpired?: boolean },
): Promise<{ matchedEcho: number; promotedHuman: number }> {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 50), 1), 200);
  const dueConvs = await deps.db
    .selectDistinct({
      workspaceId: reconciliations.workspaceId,
      bridgeId: reconciliations.bridgeId,
      conversationId: reconciliations.conversationId,
      destinationEpoch: reconciliations.destinationEpoch,
    })
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.status, "pending"),
        opts?.forceExpired
          ? undefined
          : or(
              lte(reconciliations.reconcileAfter, sql`clock_timestamp()`),
              sql`not exists (
                select 1 from ${msgs} m
                where m.conversation_id = ${reconciliations.conversationId}
                  and m.direction = 'outbound'
                  and m.delivery_status = 'sending'
              )`,
            ),
      ),
    )
    .limit(limit);

  let matchedEcho = 0;
  let promotedHuman = 0;
  for (const row of dueConvs) {
    const res = await reconcilePendingFromMeForConversation(deps, {
      ...row,
      forceExpired: opts?.forceExpired,
      fromSweep: true,
    });
    matchedEcho += res.matchedEcho;
    promotedHuman += res.promotedHuman;
  }
  return { matchedEcho, promotedHuman };
}
