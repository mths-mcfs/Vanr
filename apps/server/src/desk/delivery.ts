import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { assertDeskConversationAccess, lockBridgeSectorShare, lockWorkspaceKeyShare } from "./access";
import {
  deliveryStatusRank,
  lockProviderStatusKeysInTx,
  recordDeliveryPartsAndReconcilePendingInTx,
} from "./channel-events";
import {
  InboundDuplicateRollbackError,
  lookupDuplicateInbound,
  persistInboundConversationMessage,
} from "./inbound-persist";

export { InboundDuplicateRollbackError, lookupDuplicateInbound, persistInboundConversationMessage };

const {
  deskFromMeReconciliations,
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;
type DeliveryPayload = NonNullable<MsgRow["deliveryPayloadJson"]>;
type DeliveryAttemptRecord = MsgRow["deliveryAttemptsJson"][number];

export interface DeliveryOwnership {
  messageId: string;
  claimToken: string;
  attempt: number;
}

export type FencedDeliveryResult<R = Response> =
  | { kind: "response"; res: R }
  | { kind: "revoked"; reason: string; deleted: boolean }
  | { kind: "deferred"; reason: string }
  | { kind: "ownership_lost" };

export type DeliveryGateResult =
  | { ok: true }
  | { ok: false; reason: string; deleted: boolean; defer?: boolean };

export type DeliverySettlementOutcome = {
  applied: boolean;
  promotedFromAmbiguous: boolean;
  status: T.DeskDeliveryStatus | null;
  error?: string | null;
};

export const deliveryLeaseExpired = (leaseMs: number, force?: boolean) =>
  force
    ? sql`true`
    : or(
        isNull(msgs.deliveryClaimedAt),
        lte(
          msgs.deliveryClaimedAt,
          sql`clock_timestamp() - ${Math.max(1, leaseMs)} * interval '1 millisecond'`,
        ),
      );

const deliveryLeaseLive = (leaseMs: number) =>
  and(
    isNotNull(msgs.deliveryClaimedAt),
    gt(msgs.deliveryClaimedAt, sql`clock_timestamp() - ${Math.max(1, leaseMs)} * interval '1 millisecond'`),
  );

const appendAttemptRecord = (
  existing: readonly DeliveryAttemptRecord[] | null | undefined,
  next: DeliveryAttemptRecord,
): DeliveryAttemptRecord[] => {
  const list = existing ?? [];
  const dup =
    next.outcome === "sent" &&
    list.some(
      (entry) =>
        entry.claimToken === next.claimToken && entry.attempt === next.attempt && entry.outcome === "sent",
    );
  return dup ? [...list] : [...list, next];
};

const ownedMsgWhere = (ownership: DeliveryOwnership, status?: "pending" | "sending") =>
  and(
    eq(msgs.id, ownership.messageId),
    status ? eq(msgs.deliveryStatus, status) : undefined,
    eq(msgs.deliveryClaimToken, ownership.claimToken),
    eq(msgs.deliveryAttempt, ownership.attempt),
  );

export async function claimPendingDelivery(
  db: Db,
  id: string,
  opts: { leaseMs: number; force?: boolean; localClaims?: Set<string> },
): Promise<{ row: MsgRow; ownership: DeliveryOwnership } | null> {
  if (opts.localClaims?.has(id)) return null;
  const claimToken = newId("dcl");
  const [row] = await db
    .update(msgs)
    .set({
      deliveryClaimToken: claimToken,
      deliveryAttempt: sql`${msgs.deliveryAttempt} + 1`,
      deliveryClaimedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(msgs.id, id),
        eq(msgs.direction, "outbound"),
        eq(msgs.deliveryStatus, "pending"),
        isNotNull(msgs.deliveryPayloadJson),
        deliveryLeaseExpired(opts.leaseMs, opts.force),
      ),
    )
    .returning();
  if (!row?.deliveryClaimToken) return null;
  opts.localClaims?.add(row.id);
  return {
    row,
    ownership: {
      messageId: row.id,
      claimToken: row.deliveryClaimToken,
      attempt: row.deliveryAttempt,
    },
  };
}

export async function fencedDeliveryLaunch<R>(input: {
  db: Db;
  ownership: DeliveryOwnership;
  leaseMs: number;
  prevAttempts: number;
  alreadySending: boolean;
  signal: AbortSignal;
  abortReason: (err: unknown, sig?: AbortSignal) => string;
  checkGate: (tx: Db) => Promise<DeliveryGateResult>;
  launch: () => Promise<R>;
  onSending: () => void;
  extraSendingPatch?: Partial<typeof msgs.$inferInsert>;
}): Promise<FencedDeliveryResult<R>> {
  const { ownership, leaseMs, signal } = input;
  const rev = (reason: string, deleted = reason === "bridge_deleted") => ({
    kind: "revoked" as const,
    reason,
    deleted,
  });
  if (signal.aborted) return rev(input.abortReason(null, signal));
  const stepA = await input.db.transaction(async (tx) => {
    const gate = await input.checkGate(tx as unknown as Db);
    if (!gate.ok) {
      if (gate.defer && !input.alreadySending) {
        return { kind: "deferred" as const, reason: gate.reason };
      }
      return { kind: "revoked" as const, reason: gate.reason, deleted: gate.deleted };
    }
    const expectedStatus = input.alreadySending ? "sending" : "pending";
    const [locked] = await tx
      .select({ id: msgs.id })
      .from(msgs)
      .where(ownedMsgWhere(ownership, expectedStatus))
      .for("update");
    if (!locked) return { kind: "ownership_lost" as const };
    const [updated] = await tx
      .update(msgs)
      .set({
        deliveryStatus: "sending",
        ...(input.alreadySending ? {} : { deliveryAttempts: input.prevAttempts + 1 }),
        deliveryClaimedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
        ...input.extraSendingPatch,
      })
      .where(and(ownedMsgWhere(ownership, expectedStatus), deliveryLeaseLive(leaseMs)))
      .returning({ id: msgs.id });
    if (!updated) return { kind: "ownership_lost" as const };
    return { kind: "ok" as const };
  });
  if (stepA.kind !== "ok") return stepA;
  input.onSending();
  let launchedPromise: Promise<R> | null = null;
  let stepB:
    | { kind: "launched" }
    | { kind: "revoked"; reason: string; deleted: boolean }
    | { kind: "deferred"; reason: string }
    | { kind: "ownership_lost" };
  try {
    stepB = await input.db.transaction(async (tx) => {
      const gate = await input.checkGate(tx as unknown as Db);
      if (!gate.ok) {
        if (gate.defer && !input.alreadySending) return { kind: "deferred" as const, reason: gate.reason };
        return rev(gate.reason, gate.deleted);
      }
      const [locked] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(ownedMsgWhere(ownership, "sending"))
        .for("share");
      if (!locked) return { kind: "ownership_lost" as const };
      const [live] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(and(ownedMsgWhere(ownership, "sending"), deliveryLeaseLive(leaseMs)));
      if (!live) return { kind: "ownership_lost" as const };
      if (signal.aborted) return rev(input.abortReason(null, signal));
      launchedPromise = input.launch();
      launchedPromise.catch(() => {});
      return { kind: "launched" as const };
    });
  } catch (err) {
    if (!launchedPromise) throw err;
    return { kind: "response" as const, res: await launchedPromise };
  }
  if (stepB.kind !== "launched") return stepB;
  if (!launchedPromise) return { kind: "ownership_lost" as const };
  return { kind: "response" as const, res: await launchedPromise };
}

export async function requeueRetryableDelivery(
  db: Db,
  ownership: DeliveryOwnership,
  input: { leaseMs: number; error: string; httpStatus: number | null; recordedAt: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [cur] = await tx
      .select({
        id: msgs.id,
        deliveryStatus: msgs.deliveryStatus,
        deliveryClaimToken: msgs.deliveryClaimToken,
        deliveryAttempt: msgs.deliveryAttempt,
        deliveryAttemptsJson: msgs.deliveryAttemptsJson,
      })
      .from(msgs)
      .where(eq(msgs.id, ownership.messageId))
      .for("update");
    if (
      cur?.deliveryStatus !== "sending" ||
      cur.deliveryClaimToken !== ownership.claimToken ||
      cur.deliveryAttempt !== ownership.attempt
    ) {
      return false;
    }
    const nextAttempts = appendAttemptRecord(cur.deliveryAttemptsJson, {
      attempt: ownership.attempt,
      claimToken: ownership.claimToken,
      outcome: "retryable",
      status: input.httpStatus,
      error: input.error,
      recordedAt: input.recordedAt,
    });
    const [updated] = await tx
      .update(msgs)
      .set({
        deliveryStatus: "pending",
        deliveryError: input.error,
        deliveryClaimedAt: sql`clock_timestamp()`,
        deliveryAttemptsJson: nextAttempts,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(ownedMsgWhere(ownership, "sending"), deliveryLeaseLive(input.leaseMs)))
      .returning({ id: msgs.id });
    return Boolean(updated);
  });
}

export async function settleOutboundDelivery(
  db: Db,
  ownership: DeliveryOwnership,
  input: {
    status: "sent" | "failed" | "ambiguous" | "revoked";
    attempts: number;
    error: string | null;
    httpStatus: number | null;
    launched: boolean;
    leaseMs: number;
    recordedAt: string;
    providerMessageId?: string | null;
    providerMessageIds?: string[];
    expectedPartCount?: number;
  },
): Promise<DeliverySettlementOutcome> {
  const allProviderIds = (
    input.providerMessageIds?.length
      ? input.providerMessageIds
      : input.providerMessageId
        ? [input.providerMessageId]
        : []
  )
    .map((id) => id.trim())
    .filter(Boolean);
  const [parent] = await db
    .select({
      workspaceId: msgs.workspaceId,
      bridgeId: msgs.bridgeId,
      conversationId: msgs.conversationId,
      destinationEpoch: msgs.destinationEpoch,
    })
    .from(msgs)
    .where(eq(msgs.id, ownership.messageId))
    .limit(1);
  if (!parent) return { applied: false, promotedFromAmbiguous: false, status: null };

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    if (allProviderIds.length > 0) {
      await lockProviderStatusKeysInTx(txDb, parent.bridgeId, parent.destinationEpoch, allProviderIds);
    }
    await lockWorkspaceKeyShare(txDb, parent.workspaceId);
    await tx
      .select({ id: bridges.id })
      .from(bridges)
      .where(and(eq(bridges.workspaceId, parent.workspaceId), eq(bridges.id, parent.bridgeId)))
      .for("key share");
    await tx
      .select({ id: convs.id })
      .from(convs)
      .where(and(eq(convs.workspaceId, parent.workspaceId), eq(convs.id, parent.conversationId)))
      .for("key share");

    const [cur] = await tx
      .select({
        id: msgs.id,
        workspaceId: msgs.workspaceId,
        bridgeId: msgs.bridgeId,
        conversationId: msgs.conversationId,
        destinationEpoch: msgs.destinationEpoch,
        deliveryStatus: msgs.deliveryStatus,
        deliveryError: msgs.deliveryError,
        deliveryAttempts: msgs.deliveryAttempts,
        deliveryAttempt: msgs.deliveryAttempt,
        deliveryClaimToken: msgs.deliveryClaimToken,
        deliveryAttemptsJson: msgs.deliveryAttemptsJson,
        providerMessageId: msgs.providerMessageId,
      })
      .from(msgs)
      .where(eq(msgs.id, ownership.messageId))
      .for("update");
    if (!cur) return { applied: false, promotedFromAmbiguous: false, status: null };

    const [liveRow] = await tx
      .select({
        live: sql<boolean>`(${msgs.deliveryClaimedAt} is not null and ${msgs.deliveryClaimedAt} > clock_timestamp() - ${Math.max(1, input.leaseMs)} * interval '1 millisecond')`,
      })
      .from(msgs)
      .where(eq(msgs.id, ownership.messageId));
    const leaseLive = Boolean(liveRow?.live);

    const tokenAndAttemptMatch =
      cur.deliveryClaimToken === ownership.claimToken &&
      cur.deliveryAttempt === ownership.attempt &&
      (cur.deliveryStatus === "pending" || cur.deliveryStatus === "sending");
    const stillOwned = tokenAndAttemptMatch && leaseLive;
    const resolvedProviderId = allProviderIds[0] ?? null;

    const record: DeliveryAttemptRecord = {
      attempt: ownership.attempt,
      claimToken: ownership.claimToken,
      outcome: input.status,
      status: input.httpStatus,
      error: input.error,
      ...(resolvedProviderId ? { providerMessageId: resolvedProviderId } : {}),
      ...(allProviderIds.length ? { providerMessageIds: allProviderIds } : {}),
      ...(input.expectedPartCount !== undefined ? { expectedPartCount: input.expectedPartCount } : {}),
      ...(input.status === "sent" && input.launched && !stillOwned ? { lateConfirmation: true } : {}),
      recordedAt: input.recordedAt,
    };
    const nextAttempts = appendAttemptRecord(cur.deliveryAttemptsJson, record);

    if (stillOwned) {
      const reconciled =
        input.launched && allProviderIds.length > 0
          ? await recordDeliveryPartsAndReconcilePendingInTx(txDb, {
              workspaceId: cur.workspaceId,
              bridgeId: cur.bridgeId,
              conversationId: cur.conversationId,
              messageId: cur.id,
              destinationEpoch: cur.destinationEpoch,
              deliveryAttempt: ownership.attempt,
              providerMessageIds: allProviderIds,
              expectedPartCount: input.expectedPartCount,
              baseStatus: input.status,
              baseError: input.error,
              attemptsJson: nextAttempts,
              recordedAt: input.recordedAt,
            })
          : {
              status: input.status,
              error: input.error,
              attemptsJson: nextAttempts,
              reconciledPending: false,
            };
      await tx
        .update(msgs)
        .set({
          deliveryStatus: reconciled.status,
          deliveryAttempts: input.attempts,
          deliveryError: reconciled.error,
          deliveryClaimToken: null,
          deliveryClaimedAt: null,
          providerMessageId: resolvedProviderId ?? cur.providerMessageId,
          deliveryAttemptsJson: reconciled.attemptsJson,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(ownedMsgWhere(ownership));
      return {
        applied: true,
        promotedFromAmbiguous: false,
        status: reconciled.status,
        ...(reconciled.error ? { error: reconciled.error } : {}),
      };
    }

    if (input.status === "sent" && input.launched) {
      const isCurrentAttempt = cur.deliveryAttempt === ownership.attempt;
      const alreadyConfirmedHigher =
        isCurrentAttempt &&
        (cur.deliveryStatus === "sent" ||
          cur.deliveryStatus === "delivered" ||
          cur.deliveryStatus === "read");
      if (alreadyConfirmedHigher && deliveryStatusRank(cur.deliveryStatus) >= deliveryStatusRank("sent")) {
        await tx
          .update(msgs)
          .set({
            deliveryAttempts: Math.max(cur.deliveryAttempts, input.attempts),
            deliveryClaimToken: null,
            deliveryClaimedAt: null,
            providerMessageId: cur.providerMessageId ?? resolvedProviderId,
            deliveryAttemptsJson: nextAttempts,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(msgs.id, ownership.messageId));
        return { applied: false, promotedFromAmbiguous: false, status: cur.deliveryStatus };
      }
      const canPromote =
        isCurrentAttempt &&
        (cur.deliveryStatus === "ambiguous" || (tokenAndAttemptMatch && cur.deliveryStatus === "sending"));
      if (canPromote) {
        const reconciled =
          allProviderIds.length > 0
            ? await recordDeliveryPartsAndReconcilePendingInTx(txDb, {
                workspaceId: cur.workspaceId,
                bridgeId: cur.bridgeId,
                conversationId: cur.conversationId,
                messageId: cur.id,
                destinationEpoch: cur.destinationEpoch,
                deliveryAttempt: ownership.attempt,
                providerMessageIds: allProviderIds,
                expectedPartCount: input.expectedPartCount,
                baseStatus: "sent",
                baseError: null,
                attemptsJson: nextAttempts,
                recordedAt: input.recordedAt,
              })
            : { status: "sent" as const, error: null, attemptsJson: nextAttempts, reconciledPending: false };
        await tx
          .update(msgs)
          .set({
            deliveryStatus: reconciled.status,
            deliveryAttempts: Math.max(cur.deliveryAttempts, input.attempts),
            deliveryError: reconciled.error,
            deliveryClaimToken: null,
            deliveryClaimedAt: null,
            providerMessageId: resolvedProviderId ?? cur.providerMessageId,
            deliveryAttemptsJson: reconciled.attemptsJson,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(msgs.id, ownership.messageId));
        return {
          applied: true,
          promotedFromAmbiguous: cur.deliveryStatus === "ambiguous",
          status: reconciled.status,
          ...(reconciled.error ? { error: reconciled.error } : {}),
        };
      }
      await tx
        .update(msgs)
        .set({
          ...(isCurrentAttempt ? { providerMessageId: cur.providerMessageId ?? resolvedProviderId } : {}),
          deliveryAttemptsJson: nextAttempts,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(msgs.id, ownership.messageId));
      return { applied: false, promotedFromAmbiguous: false, status: cur.deliveryStatus };
    }

    if (input.launched) {
      const isCurrentAttempt = cur.deliveryAttempt === ownership.attempt;
      const reconciled =
        isCurrentAttempt && allProviderIds.length > 0
          ? await recordDeliveryPartsAndReconcilePendingInTx(txDb, {
              workspaceId: cur.workspaceId,
              bridgeId: cur.bridgeId,
              conversationId: cur.conversationId,
              messageId: cur.id,
              destinationEpoch: cur.destinationEpoch,
              deliveryAttempt: ownership.attempt,
              providerMessageIds: allProviderIds,
              expectedPartCount: input.expectedPartCount,
              baseStatus: cur.deliveryStatus,
              baseError: cur.deliveryError,
              attemptsJson: nextAttempts,
              recordedAt: input.recordedAt,
            })
          : null;
      await tx
        .update(msgs)
        .set({
          ...(isCurrentAttempt ? { providerMessageId: cur.providerMessageId ?? resolvedProviderId } : {}),
          ...(reconciled?.status === "failed" && cur.deliveryStatus !== "failed"
            ? { deliveryStatus: "failed" as const, deliveryError: reconciled.error }
            : {}),
          deliveryAttemptsJson: reconciled ? reconciled.attemptsJson : nextAttempts,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(msgs.id, ownership.messageId));
    }
    return { applied: false, promotedFromAmbiguous: false, status: cur.deliveryStatus };
  });
}

export async function releaseDeferredDeliveryClaim(
  db: Db,
  ownership: DeliveryOwnership,
  prevAttempts: number,
): Promise<boolean> {
  return db
    .transaction(async (tx) => {
      const [cur] = await tx
        .select({
          id: msgs.id,
          deliveryStatus: msgs.deliveryStatus,
          deliveryClaimToken: msgs.deliveryClaimToken,
          deliveryAttempt: msgs.deliveryAttempt,
        })
        .from(msgs)
        .where(eq(msgs.id, ownership.messageId))
        .for("update");
      if (
        !cur ||
        cur.deliveryClaimToken !== ownership.claimToken ||
        cur.deliveryAttempt !== ownership.attempt ||
        (cur.deliveryStatus !== "pending" && cur.deliveryStatus !== "sending")
      ) {
        return false;
      }
      const [updated] = await tx
        .update(msgs)
        .set({
          deliveryStatus: "pending",
          deliveryAttempts: prevAttempts,
          deliveryClaimToken: null,
          deliveryClaimedAt: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(ownedMsgWhere(ownership))
        .returning({ id: msgs.id });
      return Boolean(updated);
    })
    .catch(() => false);
}

export async function cleanupAbandonedDelivery(
  db: Db,
  ownership: DeliveryOwnership,
  sending: boolean,
  leaseMs: number,
): Promise<boolean> {
  const expectedStatus = sending ? "sending" : "pending";
  const patch = sending
    ? {
        deliveryStatus: "ambiguous" as const,
        deliveryError: "ambiguous_send_after_crash",
        deliveryClaimToken: null,
        deliveryClaimedAt: null,
        updatedAt: sql`clock_timestamp()`,
      }
    : {
        deliveryClaimToken: null,
        deliveryClaimedAt: null,
        updatedAt: sql`clock_timestamp()`,
      };
  return db
    .transaction(async (tx) => {
      const [locked] = await tx
        .select({ id: msgs.id })
        .from(msgs)
        .where(ownedMsgWhere(ownership, expectedStatus))
        .for("update");
      if (!locked) return false;
      const [updated] = await tx
        .update(msgs)
        .set(patch)
        .where(
          sending
            ? ownedMsgWhere(ownership, "sending")
            : and(ownedMsgWhere(ownership, "pending"), deliveryLeaseLive(leaseMs)),
        )
        .returning({ id: msgs.id });
      return sending && Boolean(updated);
    })
    .catch(() => false);
}

export async function recoverStaleSendingDeliveries(
  db: Db,
  opts: { leaseMs: number; limit: number; forceExpired?: boolean; localClaims?: Set<string> },
): Promise<{ id: string; wsId: string; cid: string; bid: string; attempt: number }[]> {
  const lease = deliveryLeaseExpired(opts.leaseMs, opts.forceExpired);
  const stale = await db
    .select({
      id: msgs.id,
      wsId: msgs.workspaceId,
      cid: msgs.conversationId,
      bid: msgs.bridgeId,
      attempt: msgs.deliveryAttempt,
    })
    .from(msgs)
    .where(and(eq(msgs.direction, "outbound"), eq(msgs.deliveryStatus, "sending"), lease))
    .orderBy(asc(msgs.createdAt))
    .limit(opts.limit);
  const transitioned: { id: string; wsId: string; cid: string; bid: string; attempt: number }[] = [];
  for (const r of stale) {
    if (opts.localClaims?.has(r.id)) continue;
    const [m] = await db
      .update(msgs)
      .set({
        deliveryStatus: "ambiguous",
        deliveryError: "ambiguous_send_after_crash",
        deliveryClaimToken: null,
        deliveryClaimedAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(msgs.id, r.id), eq(msgs.deliveryStatus, "sending"), lease))
      .returning({ id: msgs.id, attempt: msgs.deliveryAttempt });
    if (m) transitioned.push({ ...r, attempt: m.attempt });
  }
  return transitioned;
}

export async function selectDuePendingDeliveryIds(
  db: Db,
  opts: { leaseMs: number; limit: number; forceExpired?: boolean; conversationId?: string },
): Promise<string[]> {
  const lease = deliveryLeaseExpired(opts.leaseMs, opts.forceExpired);
  const noAutoReplyHold = sql`(coalesce((${msgs.deliveryPayloadJson}->>'isAutoReply')::boolean, false) = false or not exists (
    select 1 from ${deskFromMeReconciliations} r
    where r.conversation_id = ${msgs.conversationId}
      and r.status = 'pending'
  ))`;
  const due = await db
    .select({ id: msgs.id })
    .from(msgs)
    .where(
      and(
        eq(msgs.direction, "outbound"),
        eq(msgs.deliveryStatus, "pending"),
        isNotNull(msgs.deliveryPayloadJson),
        opts.conversationId ? eq(msgs.conversationId, opts.conversationId) : undefined,
        noAutoReplyHold,
        lease,
      ),
    )
    .orderBy(asc(msgs.createdAt))
    .limit(opts.limit);
  return due.map((r) => r.id);
}

export async function authorizeManualRetry(
  deps: AppDeps,
  me: WorkspaceMember,
  convRef: Pick<
    ConvRow,
    "id" | "workspaceId" | "bridgeId" | "destinationEpoch" | "platform" | "externalKey" | "contactHandle"
  >,
  messageId: string,
  checkWritableBridge: (tx: Db) => Promise<BridgeRow>,
  resolveTarget: (
    db: Db,
    c: Pick<ConvRow, "id" | "workspaceId" | "platform" | "externalKey" | "contactHandle">,
  ) => Promise<{ target: string; isGroup: boolean }>,
): Promise<{ reset: MsgRow; bridge: BridgeRow; conv: ConvRow }> {
  if (!me.userId?.trim()) throw forbidden("A workspace member is required to authorize manual retry");
  return deps.db.transaction(async (tx) => {
    const db = tx as unknown as Db;
    await lockWorkspaceKeyShare(db, me.workspaceId);
    const lockedSectorId = await lockBridgeSectorShare(db, me.workspaceId, convRef.bridgeId);
    const bridge = await checkWritableBridge(db);
    const [conv] = await tx
      .select()
      .from(convs)
      .where(
        and(
          eq(convs.id, convRef.id),
          eq(convs.workspaceId, me.workspaceId),
          eq(convs.bridgeId, bridge.id),
          eq(convs.destinationEpoch, bridge.destinationEpoch),
        ),
      )
      .for("share");
    if (!conv) throw notFound("Conversation not found");
    await assertDeskConversationAccess(db, me, conv, bridge, { lock: "share", lockedSectorId });
    const [existing] = await tx
      .select()
      .from(msgs)
      .where(
        and(
          eq(msgs.id, messageId),
          eq(msgs.conversationId, conv.id),
          eq(msgs.workspaceId, me.workspaceId),
          eq(msgs.bridgeId, bridge.id),
          eq(msgs.destinationEpoch, bridge.destinationEpoch),
        ),
      )
      .for("update");
    if (!existing) throw notFound("Message not found");
    if (existing.direction !== "outbound" || existing.deliveryStatus !== "failed")
      throw new HttpError(409, "desk.retry_not_allowed", "Only failed outbound messages can be retried");
    const { target, isGroup } = await resolveTarget(db, conv);
    const payload: DeliveryPayload = {
      expectedVersion: bridge.version,
      target: existing.deliveryPayloadJson?.target ?? target,
      isGroup: existing.deliveryPayloadJson?.isGroup ?? isGroup,
      isAutoReply: false,
      authorizedByUserId: me.userId,
    };
    const [reset] = await tx
      .update(msgs)
      .set({
        deliveryStatus: "pending",
        deliveryAttempts: 0,
        deliveryError: null,
        deliveryClaimToken: null,
        deliveryClaimedAt: null,
        providerMessageId: null,
        authorizedByUserId: me.userId,
        deliveryPayloadJson: payload,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(msgs.id, existing.id), eq(msgs.deliveryStatus, "failed")))
      .returning();
    if (!reset) throw new HttpError(409, "desk.retry_not_allowed", "Message is no longer failed");
    log.info("desk.outbound_retry_authorized", {
      workspaceId: me.workspaceId,
      bridgeId: bridge.id,
      conversationId: conv.id,
      messageId: reset.id,
      authorizedByUserId: me.userId,
      previousSenderType: existing.senderType,
    });
    return { reset, bridge, conv };
  });
}

export async function isAuthorizedClosingReply(
  db: Db,
  msg: Pick<MsgRow, "workspaceId" | "bridgeId" | "destinationEpoch" | "runId" | "deliveryPayloadJson">,
  b: Pick<BridgeRow, "id" | "workspaceId">,
  c: Pick<ConvRow, "id" | "workspaceId" | "bridgeId" | "destinationEpoch" | "autoReplyOverride">,
): Promise<boolean> {
  const payload = msg.deliveryPayloadJson;
  if (!payload?.isClosingReply) return false;
  const batchKey = payload.closingBatchKey?.trim();
  if (!batchKey?.startsWith("desk-batch:") || msg.runId !== batchKey) return false;
  if (c.autoReplyOverride !== "off") return false;
  if (
    b.workspaceId !== msg.workspaceId ||
    c.workspaceId !== msg.workspaceId ||
    c.bridgeId !== msg.bridgeId ||
    b.id !== msg.bridgeId ||
    c.destinationEpoch !== msg.destinationEpoch
  ) {
    return false;
  }
  const [ev] = await db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, msg.workspaceId),
        eq(domainEvents.subjectKind, "desk_conversation"),
        eq(domainEvents.subjectId, c.id),
        eq(domainEvents.source, `desk:${msg.bridgeId}`),
        inArray(domainEvents.type, ["desk.handoff_requested", "desk.knowledge_gap"]),
        inArray(domainEvents.dedupeKey, [`${batchKey}:handoff`, `${batchKey}:gap`]),
      ),
    )
    .limit(1);
  return Boolean(ev);
}
