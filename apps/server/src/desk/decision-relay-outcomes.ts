import type { DecisionOutcomeRecord, DecisionOutcomeStatus, DeskDeliveryStatus } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray } from "drizzle-orm";
import { log } from "../logger";

const { domainEvents, externalMessages } = schema;

export const DESK_DECISION_RELAY_APPLIED = "desk.decision_relay_applied";
export const DESK_DECISION_RELAY_SKIPPED = "desk.decision_relay_skipped";
export const DESK_DECISION_RELAY_EFFECT_KIND = "desk.decision_relay";

export const deskDecisionRelayDedupeKey = (decisionId: string): string => `desk_decision_relay:${decisionId}`;

export type DeskDecisionRelaySkipReason =
  | "destination_epoch_invalid"
  | "conversation_not_found"
  | "bridge_mismatch"
  | "bridge_sector_changed"
  | "bridge_not_found"
  | "destination_epoch_mismatch"
  | "access_denied";

export type DeskDecisionRelayReplyStatus = "none" | "enqueued" | "skipped";
export type DeskDecisionRelayResumeStatus = "none" | "resumed" | "blocked";

const VALID_SKIP_REASONS: ReadonlySet<string> = new Set<DeskDecisionRelaySkipReason>([
  "destination_epoch_invalid",
  "conversation_not_found",
  "bridge_mismatch",
  "bridge_sector_changed",
  "bridge_not_found",
  "destination_epoch_mismatch",
  "access_denied",
]);

const VALID_DELIVERY_STATUSES: ReadonlySet<string> = new Set<DeskDeliveryStatus>([
  "received",
  "pending",
  "sending",
  "sent",
  "delivered",
  "read",
  "failed",
  "ambiguous",
  "revoked",
  "internal",
]);

const SECTOR_VALIDATED_SKIP_REASONS: ReadonlySet<DeskDecisionRelaySkipReason> =
  new Set<DeskDecisionRelaySkipReason>(["destination_epoch_mismatch", "access_denied"]);

export interface DeskDecisionRelayOutcome {
  eventId: string;
  eventType: typeof DESK_DECISION_RELAY_APPLIED | typeof DESK_DECISION_RELAY_SKIPPED;
  decisionId: string;
  conversationId: string | null;
  bridgeId: string | null;
  destinationEpoch: number | null;
  sourceEventId: string | null;
  replyStatus: DeskDecisionRelayReplyStatus;
  replySkipReason: string | null;
  messageId: string | null;
  deliveryStatus: DeskDeliveryStatus | null;
  deliveryError: string | null;
  resumeStatus: DeskDecisionRelayResumeStatus;
  resumeBlockReason: string | null;
  skipReason: DeskDecisionRelaySkipReason | null;
  occurredAt: string;
  recordedAt: string;
  record: DecisionOutcomeRecord;
}

export interface RecordDeskDecisionRelaySkipInput {
  workspaceId: string;
  sectorId: string | null;
  decisionId: string;
  conversationId: string | null;
  bridgeId: string | null;
  destinationEpoch: number | null;
  sourceEventId: string;
  resolvedByUserId: string;
  replyText: string;
  resumeAi: boolean;
  reason: DeskDecisionRelaySkipReason;
  now: Date;
  extra?: Record<string, unknown>;
}

interface LiveMessageRow {
  id: string;
  deliveryStatus: DeskDeliveryStatus;
  deliveryError: string | null;
  updatedAt: Date;
}

interface RelayEventRow {
  id: string;
  type: string;
  subjectId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
  deliveredAt: Date | null;
}

const readNullableString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const readNullableInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

const readReplyStatus = (value: unknown): DeskDecisionRelayReplyStatus =>
  value === "enqueued" || value === "skipped" ? value : "none";

const readResumeStatus = (value: unknown): DeskDecisionRelayResumeStatus =>
  value === "resumed" || value === "blocked" ? value : "none";

const readSkipReason = (value: unknown): DeskDecisionRelaySkipReason | null =>
  typeof value === "string" && VALID_SKIP_REASONS.has(value) ? (value as DeskDecisionRelaySkipReason) : null;

const readErasedDeliveryStatus = (value: unknown): DeskDeliveryStatus | null =>
  typeof value === "string" && VALID_DELIVERY_STATUSES.has(value) ? (value as DeskDeliveryStatus) : null;

export async function skipDeskDecisionRelayInTx(
  tx: Db,
  input: RecordDeskDecisionRelaySkipInput,
): Promise<boolean> {
  log.info("desk.decision_relay_skipped", {
    eventId: input.sourceEventId,
    decisionId: input.decisionId,
    conversationId: input.conversationId,
    ...(input.bridgeId !== null ? { bridgeId: input.bridgeId } : {}),
    ...(input.extra ?? {}),
    reason: input.reason,
  });
  const sectorId = SECTOR_VALIDATED_SKIP_REASONS.has(input.reason) ? input.sectorId : null;
  const hasReply = input.replyText.length > 0;
  const [inserted] = await tx
    .insert(domainEvents)
    .values({
      id: newId("evt"),
      workspaceId: input.workspaceId,
      sectorId,
      type: DESK_DECISION_RELAY_SKIPPED,
      subjectKind: "decision_item",
      subjectId: input.decisionId,
      source: DESK_DECISION_RELAY_EFFECT_KIND,
      dedupeKey: deskDecisionRelayDedupeKey(input.decisionId),
      actor: { type: "person", id: input.resolvedByUserId },
      untrusted: false,
      status: "delivered",
      deliveredAt: input.now,
      occurredAt: input.now,
      payload: {
        ...(input.extra ?? {}),
        decisionId: input.decisionId,
        conversationId: input.conversationId,
        bridgeId: input.bridgeId,
        destinationEpoch: input.destinationEpoch,
        sourceEventId: input.sourceEventId,
        replyStatus: hasReply ? "skipped" : "none",
        replySkipReason: hasReply ? input.reason : null,
        messageId: null,
        resumeStatus: input.resumeAi ? "blocked" : "none",
        resumeBlockReason: input.resumeAi ? input.reason : null,
        skipReason: input.reason,
      },
    })
    .onConflictDoNothing()
    .returning({ id: domainEvents.id });
  return Boolean(inserted);
}

function resolveStatusAndDetail(input: {
  eventType: typeof DESK_DECISION_RELAY_APPLIED | typeof DESK_DECISION_RELAY_SKIPPED;
  replyStatus: DeskDecisionRelayReplyStatus;
  replySkipReason: string | null;
  resumeStatus: DeskDecisionRelayResumeStatus;
  resumeBlockReason: string | null;
  skipReason: DeskDecisionRelaySkipReason | null;
  deliveryStatus: DeskDeliveryStatus | null;
  deliveryError: string | null;
}): { status: DecisionOutcomeStatus; detail: string | null } {
  if (input.eventType === DESK_DECISION_RELAY_SKIPPED) {
    return { status: "failed", detail: input.skipReason };
  }
  if (input.replyStatus === "enqueued") {
    switch (input.deliveryStatus) {
      case "pending":
      case "sending":
        return { status: "pending", detail: input.resumeBlockReason ?? null };
      case "ambiguous":
        return { status: "ambiguous", detail: input.deliveryError ?? "delivery_ambiguous" };
      case "revoked":
        return { status: "canceled", detail: input.deliveryError ?? "delivery_revoked" };
      case "failed":
        return { status: "failed", detail: input.deliveryError ?? "delivery_failed" };
      case "sent":
      case "delivered":
      case "read":
        return input.resumeStatus === "blocked"
          ? { status: "failed", detail: input.resumeBlockReason }
          : { status: "succeeded", detail: null };
      case null:
        return { status: "failed", detail: "message_not_found" };
      default:
        return {
          status: "failed",
          detail: input.deliveryError ?? `unexpected_delivery_status:${input.deliveryStatus}`,
        };
    }
  }
  if (input.replyStatus === "skipped") {
    const parts = [
      input.replySkipReason,
      input.resumeStatus === "blocked" ? input.resumeBlockReason : null,
    ].filter((part): part is string => part !== null);
    return { status: "failed", detail: parts.length > 0 ? parts.join(";") : "reply_skipped" };
  }
  return input.resumeStatus === "blocked"
    ? { status: "failed", detail: input.resumeBlockReason }
    : { status: "succeeded", detail: null };
}

function projectOutcome(event: RelayEventRow, liveMsg: LiveMessageRow | undefined): DeskDecisionRelayOutcome {
  const payload = event.payload ?? {};
  const eventType =
    event.type === DESK_DECISION_RELAY_SKIPPED ? DESK_DECISION_RELAY_SKIPPED : DESK_DECISION_RELAY_APPLIED;
  const decisionId = readNullableString(payload.decisionId) ?? event.subjectId ?? "";
  const conversationId = readNullableString(payload.conversationId);
  const bridgeId = readNullableString(payload.bridgeId);
  const destinationEpoch = readNullableInteger(payload.destinationEpoch);
  const sourceEventId = readNullableString(payload.sourceEventId);
  const replyStatus = readReplyStatus(payload.replyStatus);
  const replySkipReason = readNullableString(payload.replySkipReason);
  const messageId = readNullableString(payload.messageId);
  const resumeStatus = readResumeStatus(payload.resumeStatus);
  const resumeBlockReason = readNullableString(payload.resumeBlockReason);
  const skipReason = readSkipReason(payload.skipReason);
  const erasedDeliveryStatus =
    messageId && !liveMsg && payload.redacted === true
      ? readErasedDeliveryStatus(payload.erasedDeliveryStatus)
      : null;
  const deliveryStatus = messageId ? (liveMsg?.deliveryStatus ?? erasedDeliveryStatus) : null;
  const deliveryError = messageId
    ? (liveMsg?.deliveryError ??
      (erasedDeliveryStatus === "failed" ||
      erasedDeliveryStatus === "ambiguous" ||
      erasedDeliveryStatus === "revoked"
        ? "erased_lgpd"
        : null))
    : null;
  const occurredAt = event.occurredAt.toISOString();
  const recordedAt = (liveMsg?.updatedAt ?? event.deliveredAt ?? event.occurredAt).toISOString();
  const { status, detail } = resolveStatusAndDetail({
    eventType,
    replyStatus,
    replySkipReason,
    resumeStatus,
    resumeBlockReason,
    skipReason,
    deliveryStatus,
    deliveryError,
  });

  return {
    eventId: event.id,
    eventType,
    decisionId,
    conversationId,
    bridgeId,
    destinationEpoch,
    sourceEventId,
    replyStatus,
    replySkipReason,
    messageId,
    deliveryStatus,
    deliveryError,
    resumeStatus,
    resumeBlockReason,
    skipReason,
    occurredAt,
    recordedAt,
    record: {
      id: event.id,
      decisionItemId: decisionId,
      effectKind: DESK_DECISION_RELAY_EFFECT_KIND,
      targetKind: messageId ? "desk_message" : "desk_conversation",
      targetId: messageId ?? conversationId,
      status,
      detail,
      createdAt: occurredAt,
      recordedAt,
    },
  };
}

export async function listDeskDecisionRelayOutcomes(
  db: Db,
  workspaceId: string,
  decisionIds: readonly string[],
): Promise<Map<string, DeskDecisionRelayOutcome>> {
  const uniqueIds = [...new Set(decisionIds.filter((id) => id.length > 0))];
  const result = new Map<string, DeskDecisionRelayOutcome>();
  if (uniqueIds.length === 0) return result;

  const events = await db
    .select({
      id: domainEvents.id,
      type: domainEvents.type,
      subjectId: domainEvents.subjectId,
      payload: domainEvents.payload,
      occurredAt: domainEvents.occurredAt,
      deliveredAt: domainEvents.deliveredAt,
    })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.source, DESK_DECISION_RELAY_EFFECT_KIND),
        inArray(domainEvents.type, [DESK_DECISION_RELAY_APPLIED, DESK_DECISION_RELAY_SKIPPED]),
        inArray(domainEvents.dedupeKey, uniqueIds.map(deskDecisionRelayDedupeKey)),
      ),
    );
  if (events.length === 0) return result;

  const messageIds = [
    ...new Set(
      events.map((ev) => readNullableString(ev.payload?.messageId)).filter((id): id is string => id !== null),
    ),
  ];
  const liveById = new Map<string, LiveMessageRow>();
  if (messageIds.length > 0) {
    const rows = await db
      .select({
        id: externalMessages.id,
        deliveryStatus: externalMessages.deliveryStatus,
        deliveryError: externalMessages.deliveryError,
        updatedAt: externalMessages.updatedAt,
      })
      .from(externalMessages)
      .where(and(eq(externalMessages.workspaceId, workspaceId), inArray(externalMessages.id, messageIds)));
    for (const row of rows) liveById.set(row.id, row);
  }

  for (const event of events) {
    const messageId = readNullableString(event.payload?.messageId);
    const outcome = projectOutcome(event, messageId ? liveById.get(messageId) : undefined);
    if (outcome.decisionId) result.set(outcome.decisionId, outcome);
  }
  return result;
}

export async function readDeskDecisionRelayOutcome(
  db: Db,
  workspaceId: string,
  decisionId: string,
): Promise<DeskDecisionRelayOutcome | null> {
  if (!decisionId) return null;
  const outcomes = await listDeskDecisionRelayOutcomes(db, workspaceId, [decisionId]);
  return outcomes.get(decisionId) ?? null;
}
