import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, lte, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { emitDeskConversationEvent } from "./access";
import { matchesAutoGreetingPattern, sanitizeProviderId } from "./channel-events";
import {
  type BridgeRow,
  type ConvRow,
  findCorrelatedOutboundByIdInTx,
  findExistingByExtIdInTx,
  findUnambiguousBodyFallbackInTx,
  hasSendingOutboundInTx,
  peekConversationIdByProviderIdInTx,
  promoteExternalHumanReplyInTx,
  reconcileEchoOutboundInTx,
  withLockedBridgeShareOrdered,
} from "./from-me-correlation";
import { notifyDeskDeliveryFailed } from "./notify";
import { getDeskWorkerLifecycle } from "./turn-lifecycle";

const {
  deskFromMeReconciliations: reconciliations,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

export interface ChannelFromMeEvent {
  externalMessageId: string;
  externalKey: string;
  contactHandle: string;
  senderId: string;
  senderName: string | null;
  body: string;
  attachments: T.DeskAttachment[];
  fromMe?: boolean;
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
  | {
      kind: "echo";
      conversationId: string;
      messageId: string;
      reconciled: boolean;
      failedError?: string | null;
      attempt?: number;
    }
  | { kind: "human_reply"; conversationId: string; messageId: string; paused: boolean }
  | { kind: "reconciliation_pending"; conversationId: string; reconciliationId: string };

const DEFAULT_RECONCILE_WINDOW_MS = 15_000;
const DEFAULT_SENDING_LEASE_MS = 60_000;
let reconcileWindowMs = DEFAULT_RECONCILE_WINDOW_MS;
let sendingLeaseMs = DEFAULT_SENDING_LEASE_MS;

export function configureFromMeReconcileWindowForTest(ms?: number, leaseMs?: number): void {
  reconcileWindowMs = ms === undefined ? DEFAULT_RECONCILE_WINDOW_MS : Math.max(0, Math.trunc(ms));
  sendingLeaseMs = leaseMs === undefined ? DEFAULT_SENDING_LEASE_MS : Math.max(1, Math.trunc(leaseMs));
}

export function setFromMeSendingLeaseMs(ms: number): void {
  sendingLeaseMs = Math.max(1, Math.trunc(ms));
}

export async function hasPendingFromMeReconciliationInTx(tx: Db, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: reconciliations.id })
    .from(reconciliations)
    .where(and(eq(reconciliations.conversationId, conversationId), eq(reconciliations.status, "pending")))
    .limit(1);
  return Boolean(row);
}

export async function dispatchChannelFromMeOrApiEvent(
  deps: AppDeps,
  bridgeRef: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "webhookSecretHash">,
  ev: {
    externalMessageId: string;
    externalKey: string;
    contactHandle: string;
    senderId: string;
    senderName: string | null;
    text: string;
    attachments?: T.DeskAttachment[];
    fromMe?: boolean;
    wasSentByApi?: boolean;
    replyToExternalMessageId?: string;
    automatedReason?: string | null;
    accountRef?: string | null;
  },
): Promise<FromMeClassificationResult> {
  const payload: ChannelFromMeEvent = {
    externalMessageId: ev.externalMessageId,
    externalKey: ev.externalKey,
    contactHandle: ev.contactHandle,
    senderId: ev.senderId,
    senderName: ev.senderName,
    body: ev.text,
    attachments: ev.attachments ?? [],
    ...(ev.fromMe !== undefined ? { fromMe: ev.fromMe } : {}),
    wasSentByApi: ev.wasSentByApi === true,
    replyToExternalMessageId: ev.replyToExternalMessageId,
    automatedReason: ev.automatedReason ?? null,
    accountRef: ev.accountRef,
  };
  return ev.fromMe === true
    ? handleChannelFromMeEvent(deps, bridgeRef, payload)
    : handleConflictingApiOriginEvent(deps, bridgeRef, payload);
}

export async function handleConflictingApiOriginEvent(
  deps: AppDeps,
  bridgeRef: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "webhookSecretHash">,
  ev: ChannelFromMeEvent,
): Promise<FromMeClassificationResult> {
  const externalMessageId = sanitizeProviderId(ev.externalMessageId);
  if (!externalMessageId) return { kind: "ignored", reason: "invalid_message_id" };
  const now = deps.now();

  const txResult = await withLockedBridgeShareOrdered<FromMeClassificationResult>(
    deps.db,
    bridgeRef.workspaceId,
    bridgeRef.id,
    async (tx, bridge) => {
      if (!bridge?.enabled) return { kind: "paused" };
      if (
        bridge.destinationEpoch !== bridgeRef.destinationEpoch ||
        bridge.webhookSecretHash !== bridgeRef.webhookSecretHash
      ) {
        return { kind: "revoked" };
      }

      const convId = await peekConversationIdByProviderIdInTx(
        tx,
        bridge.workspaceId,
        bridge.id,
        bridge.destinationEpoch,
        externalMessageId,
      );
      if (convId) {
        await tx
          .select({ id: convs.id })
          .from(convs)
          .where(and(eq(convs.workspaceId, bridge.workspaceId), eq(convs.id, convId)))
          .for("no key update");
      }

      const correlated = await findCorrelatedOutboundByIdInTx(tx, {
        workspaceId: bridge.workspaceId,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        externalMessageId,
      });
      if (correlated) {
        const rec = await reconcileEchoOutboundInTx(
          tx,
          correlated.msg.id,
          externalMessageId,
          bridge.provider,
          now.toISOString(),
          correlated.part,
        );
        return {
          kind: "echo",
          conversationId: correlated.msg.conversationId,
          messageId: correlated.msg.id,
          reconciled: rec.reconciled,
          failedError: rec.failedError,
          attempt: rec.attempt,
        };
      }

      return {
        kind: "ignored",
        reason: ev.fromMe === false ? "conflicting_api_direction" : "ambiguous_api_direction",
      };
    },
    () => ({ kind: "revoked" }),
    { destinationEpoch: bridgeRef.destinationEpoch, providerMessageIds: [externalMessageId] },
  );

  if (txResult.kind === "echo" && txResult.reconciled) {
    await emitDeskConversationEvent(deps, bridgeRef.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
    });
  }
  if (txResult.kind === "echo" && txResult.failedError) {
    await notifyDeskDeliveryFailed(deps, {
      workspaceId: bridgeRef.workspaceId,
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
      messageId: txResult.messageId,
      attempt: txResult.attempt ?? 1,
      status: "failed",
      error: txResult.failedError,
    }).catch((err) => log.warn("desk.notify_failed", { kind: "desk_delivery_failed", err }));
  }
  return txResult;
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

  const txResult = await withLockedBridgeShareOrdered<FromMeClassificationResult>(
    deps.db,
    bridgeRef.workspaceId,
    bridgeRef.id,
    async (tx, bridge) => {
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

      const peekConvId = await peekConversationIdByProviderIdInTx(
        tx,
        bridge.workspaceId,
        bridge.id,
        bridge.destinationEpoch,
        externalMessageId,
      );

      let conv: ConvRow | undefined;
      if (peekConvId) {
        [conv] = await tx
          .select()
          .from(convs)
          .where(and(eq(convs.workspaceId, bridge.workspaceId), eq(convs.id, peekConvId)))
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

      const correlated = await findCorrelatedOutboundByIdInTx(tx, {
        workspaceId: bridge.workspaceId,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        externalMessageId,
      });
      if (correlated) {
        const rec = await reconcileEchoOutboundInTx(
          tx,
          correlated.msg.id,
          externalMessageId,
          bridge.provider,
          now.toISOString(),
          correlated.part,
        );
        await tx
          .update(reconciliations)
          .set({
            status: "matched_echo",
            matchedMessageId: correlated.msg.id,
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
          conversationId: correlated.msg.conversationId,
          messageId: correlated.msg.id,
          reconciled: rec.reconciled,
          failedError: rec.failedError,
          attempt: rec.attempt,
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
    },
    () => ({ kind: "revoked" }),
    { destinationEpoch: bridgeRef.destinationEpoch, providerMessageIds: [externalMessageId] },
  );

  if (txResult.kind === "echo" && txResult.reconciled) {
    await emitDeskConversationEvent(deps, bridgeRef.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
    });
  }
  if (txResult.kind === "echo" && txResult.failedError) {
    await notifyDeskDeliveryFailed(deps, {
      workspaceId: bridgeRef.workspaceId,
      conversationId: txResult.conversationId,
      bridgeId: bridgeRef.id,
      messageId: txResult.messageId,
      attempt: txResult.attempt ?? 1,
      status: "failed",
      error: txResult.failedError,
    }).catch((err) => log.warn("desk.notify_failed", { kind: "desk_delivery_failed", err }));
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
  const pendingIds = await deps.db
    .select({ id: reconciliations.id, externalMessageId: reconciliations.externalMessageId })
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.workspaceId, input.workspaceId),
        eq(reconciliations.bridgeId, input.bridgeId),
        eq(reconciliations.conversationId, input.conversationId),
        eq(reconciliations.destinationEpoch, input.destinationEpoch),
        eq(reconciliations.status, "pending"),
      ),
    )
    .orderBy(asc(reconciliations.createdAt), asc(reconciliations.id));
  if (pendingIds.length === 0) return { matchedEcho: 0, promotedHuman: 0 };

  let matchedEcho = 0;
  let promotedHuman = 0;
  const createdMsgIds: string[] = [];
  const failedEchoAlerts: Array<{ messageId: string; attempt: number; error: string }> = [];
  let changed = false;

  for (const { id: rowId, externalMessageId: rowExtId } of pendingIds) {
    const step = await withLockedBridgeShareOrdered<
      | { kind: "stop" }
      | { kind: "skip" }
      | { kind: "echo"; failedAlert?: { messageId: string; attempt: number; error: string } }
      | { kind: "human"; messageId: string | null }
    >(
      deps.db,
      input.workspaceId,
      input.bridgeId,
      async (tx, bridge) => {
        if (!bridge || bridge.destinationEpoch !== input.destinationEpoch) {
          await tx
            .update(reconciliations)
            .set({ status: "expired", updatedAt: sql`clock_timestamp()` })
            .where(
              and(
                eq(reconciliations.workspaceId, input.workspaceId),
                eq(reconciliations.bridgeId, input.bridgeId),
                eq(reconciliations.conversationId, input.conversationId),
                eq(reconciliations.destinationEpoch, input.destinationEpoch),
                eq(reconciliations.status, "pending"),
              ),
            );
          return { kind: "stop" };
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
        if (!conv) return { kind: "stop" };

        const [row] = await tx
          .select()
          .from(reconciliations)
          .where(and(eq(reconciliations.id, rowId), eq(reconciliations.status, "pending")))
          .limit(1);
        if (!row) return { kind: "skip" };

        const liveSending = await hasSendingOutboundInTx(
          tx,
          input.workspaceId,
          input.bridgeId,
          conv.id,
          input.destinationEpoch,
          sendingLeaseMs,
        );
        const anySending =
          liveSending ||
          (await hasSendingOutboundInTx(
            tx,
            input.workspaceId,
            input.bridgeId,
            conv.id,
            input.destinationEpoch,
          ));

        const byId = await findCorrelatedOutboundByIdInTx(tx, {
          workspaceId: bridge.workspaceId,
          bridgeId: bridge.id,
          destinationEpoch: bridge.destinationEpoch,
          externalMessageId: row.externalMessageId,
        });
        const bodyMatch =
          !byId && row.wasSentByApi && !anySending
            ? await findUnambiguousBodyFallbackInTx(tx, {
                workspaceId: bridge.workspaceId,
                bridgeId: bridge.id,
                destinationEpoch: bridge.destinationEpoch,
                conversationId: conv.id,
                body: row.body,
              })
            : null;
        const correlated = byId ?? (bodyMatch ? { msg: bodyMatch, part: null } : null);
        if (correlated) {
          const rec = await reconcileEchoOutboundInTx(
            tx,
            correlated.msg.id,
            row.externalMessageId,
            bridge.provider,
            now.toISOString(),
            correlated.part,
          );
          await tx
            .update(reconciliations)
            .set({
              status: "matched_echo",
              matchedMessageId: correlated.msg.id,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(and(eq(reconciliations.id, row.id), eq(reconciliations.status, "pending")));
          return {
            kind: "echo",
            ...(rec.failedError
              ? {
                  failedAlert: {
                    messageId: correlated.msg.id,
                    attempt: rec.attempt,
                    error: rec.failedError,
                  },
                }
              : {}),
          };
        }

        if (liveSending) return { kind: "skip" };
        const [clockRow] = await tx
          .select({ expired: sql<boolean>`${reconciliations.reconcileAfter} <= clock_timestamp()` })
          .from(reconciliations)
          .where(eq(reconciliations.id, row.id));
        const expired = input.forceExpired === true || Boolean(clockRow?.expired);
        if (anySending && !expired) return { kind: "skip" };
        if (row.wasSentByApi && input.fromSweep && !expired) return { kind: "skip" };

        const promoted = await promoteExternalHumanReplyInTx(
          tx,
          bridge,
          conv,
          {
            externalMessageId: row.externalMessageId,
            senderName: row.senderName,
            body: row.body,
            attachments: row.attachmentsJson,
            replyToExternalMessageId: row.replyToExternalMessageId,
          },
          now,
        );
        await tx
          .update(reconciliations)
          .set({
            status: "promoted_human",
            matchedMessageId: promoted.msg.id,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(and(eq(reconciliations.id, row.id), eq(reconciliations.status, "pending")));
        return { kind: "human", messageId: promoted.duplicate ? null : promoted.msg.id };
      },
      () => ({ kind: "skip" }),
      { destinationEpoch: input.destinationEpoch, providerMessageIds: [rowExtId] },
    );
    if (step.kind === "stop") break;
    if (step.kind === "echo") {
      matchedEcho++;
      changed = true;
      if (step.failedAlert) failedEchoAlerts.push(step.failedAlert);
    } else if (step.kind === "human") {
      promotedHuman++;
      changed = true;
      if (step.messageId) createdMsgIds.push(step.messageId);
    }
  }

  for (const alert of failedEchoAlerts) {
    await notifyDeskDeliveryFailed(deps, {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      bridgeId: input.bridgeId,
      messageId: alert.messageId,
      attempt: alert.attempt,
      status: "failed",
      error: alert.error,
    }).catch((err) => log.warn("desk.notify_failed", { kind: "desk_delivery_failed", err }));
  }

  if (promotedHuman > 0) {
    getDeskWorkerLifecycle()?.cancelConversation(
      deps,
      input.bridgeId,
      input.destinationEpoch,
      input.conversationId,
      "human_replied",
    );
    for (const messageId of createdMsgIds) {
      await emitDeskConversationEvent(deps, input.workspaceId, {
        type: "desk.message_created",
        conversationId: input.conversationId,
        messageId,
        bridgeId: input.bridgeId,
      });
    }
  }
  if (changed) {
    await emitDeskConversationEvent(deps, input.workspaceId, {
      type: "desk.conversation_updated",
      conversationId: input.conversationId,
      bridgeId: input.bridgeId,
    });
  }
  return { matchedEcho, promotedHuman };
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
