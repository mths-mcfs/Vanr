import { createHash } from "node:crypto";
import type * as T from "@vanr/contract";
import type { DeskTurnOutcome, DeskTurnResult } from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromKnowledgeGap } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import type { BusEvent, Subscriber } from "../events/bus";
import { log } from "../logger";
import { notify } from "../notify/notifications";
import { decisionChanged } from "../realtime/signals";
import { DESK_HANDOFF_SLA_MS, notifyDeskGap, resolveDeskProviderAlertTargets } from "./notify";

const { decisionItems, domainEvents, externalConversations: convs, notifications } = schema;

export const DESK_TEAM_CONSULT_REQUESTED = "desk.team_consult_requested";
export const DESK_NO_REPLY = "desk.no_reply";
export const DESK_CONFIGURATION_ERROR = "desk.configuration_error";

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

export function normalizeConsultQuestion(question: string): string {
  const normalized = question
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized || question.trim().toLowerCase().replace(/\s+/g, " ");
}

export function consultQuestionHash(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

export function deskTurnOutcomeKind(outcome: DeskTurnOutcome): string {
  return outcome.kind === "no_reply" ? `no_reply:${outcome.reason}` : outcome.kind;
}

export function deskConsultAndNoReplyEvents(input: {
  base: Omit<T.DomainEventInput, "type" | "dedupeKey" | "payload">;
  meta: Record<string, unknown>;
  key: string;
  turnId: string | null;
  result: Pick<DeskTurnResult, "outcome" | "leadFields" | "consult">;
}): T.DomainEventInput[] {
  const events: T.DomainEventInput[] = [];
  const o = input.result.outcome;
  if (o.kind === "no_reply") {
    events.push({
      ...input.base,
      type: DESK_NO_REPLY,
      dedupeKey: `${input.key}:no_reply`,
      payload: {
        ...input.meta,
        turnId: input.turnId,
        reason: o.reason,
        summary: o.summary,
      },
    });
  }
  const consult = input.result.consult;
  if (
    consult &&
    !(o.kind === "gap" && normalizeConsultQuestion(o.question) === normalizeConsultQuestion(consult.question))
  ) {
    events.push({
      ...input.base,
      type: DESK_TEAM_CONSULT_REQUESTED,
      dedupeKey: `${input.key}:consult`,
      payload: {
        ...input.meta,
        turnId: input.turnId,
        question: consult.question,
        summary: consult.summary,
        leadFields: input.result.leadFields,
      },
    });
  }
  return events;
}

async function trustedDeskConversation(db: Db, event: BusEvent) {
  const bridgeId = nonEmpty(event.payload.bridgeId);
  if (
    event.subjectKind !== "desk_conversation" ||
    !event.subjectId ||
    !event.sectorId ||
    event.actor !== null ||
    !bridgeId ||
    event.source !== `desk:${bridgeId}`
  ) {
    return null;
  }
  const [conv] = await db
    .select({
      id: convs.id,
      bridgeId: convs.bridgeId,
      destinationEpoch: convs.destinationEpoch,
      contactName: convs.contactName,
      contactHandle: convs.contactHandle,
    })
    .from(convs)
    .where(
      and(
        eq(convs.workspaceId, event.workspaceId),
        eq(convs.id, event.subjectId),
        eq(convs.bridgeId, bridgeId),
      ),
    );
  return conv ?? null;
}

export async function handleDeskTeamConsultRequested(deps: AppDeps, event: BusEvent): Promise<void> {
  const conv = await trustedDeskConversation(deps.db, event);
  if (!conv || !event.sectorId) return;
  const sectorId = event.sectorId;
  const question = nonEmpty(event.payload.question) ?? nonEmpty(event.payload.summary);
  if (!question) return;
  const summary = nonEmpty(event.payload.summary) ?? "";
  const normalizedQuestion = normalizeConsultQuestion(question);
  const questionHash = consultQuestionHash(normalizedQuestion);
  const dedupeKey = `desk_consult:${conv.id}:${questionHash}`;

  const result = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`desk-consult:${event.workspaceId}:${conv.id}`}, 0))`,
    );
    const [liveConv] = await tx
      .select({ id: convs.id })
      .from(convs)
      .where(
        and(
          eq(convs.workspaceId, event.workspaceId),
          eq(convs.id, conv.id),
          eq(convs.bridgeId, conv.bridgeId),
        ),
      )
      .for("share");
    if (!liveConv) return null;
    const [redactedEvent] = await tx
      .select({ id: domainEvents.id })
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.workspaceId, event.workspaceId),
          eq(domainEvents.id, event.id),
          sql`${domainEvents.payload}->>'redacted' = 'true'`,
        ),
      )
      .limit(1);
    if (redactedEvent) return null;
    const [byEvent] = await tx
      .select({ id: decisionItems.id, status: decisionItems.status })
      .from(decisionItems)
      .where(
        and(
          eq(decisionItems.workspaceId, event.workspaceId),
          eq(decisionItems.kind, "knowledge_gap"),
          eq(decisionItems.subjectKind, "desk_conversation"),
          eq(decisionItems.subjectId, conv.id),
          sql`${decisionItems.payload}->>'eventId' = ${event.id}`,
        ),
      )
      .limit(1);
    if (byEvent) {
      return { decisionId: byEvent.id, queued: false, shouldNotify: byEvent.status === "pending" };
    }
    const pending = await tx
      .select({ id: decisionItems.id, title: decisionItems.title, payload: decisionItems.payload })
      .from(decisionItems)
      .where(
        and(
          eq(decisionItems.workspaceId, event.workspaceId),
          eq(decisionItems.kind, "knowledge_gap"),
          eq(decisionItems.subjectKind, "desk_conversation"),
          eq(decisionItems.subjectId, conv.id),
          eq(decisionItems.status, "pending"),
        ),
      );
    const existing = pending.find((row) => {
      const storedHash = nonEmpty(row.payload.questionHash);
      if (storedHash && storedHash === questionHash) return true;
      return normalizeConsultQuestion(row.title) === normalizedQuestion;
    });
    if (existing) {
      const sameEvent = nonEmpty(existing.payload.eventId) === event.id;
      return { decisionId: existing.id, queued: false, shouldNotify: sameEvent };
    }
    const item = fromKnowledgeGap({
      workspaceId: event.workspaceId,
      sectorId,
      gap: "gap_evidence",
      question,
      detail: summary,
      bridgeId: conv.bridgeId,
      destinationEpoch: conv.destinationEpoch,
      subjectKind: "desk_conversation",
      subjectId: conv.id,
    });
    const { row, queued } = await enqueueDecision(tx, {
      ...item,
      dedupeKey,
      payload: {
        ...item.payload,
        bridgeId: conv.bridgeId,
        conversationId: conv.id,
        sectorId,
        eventId: event.id,
        consult: true,
        normalizedQuestion,
        questionHash,
      },
    });
    const sameEvent = nonEmpty(row.payload.eventId) === event.id;
    return { decisionId: row.id, queued, shouldNotify: queued || sameEvent };
  });

  if (!result) return;
  if (result.queued) {
    await decisionChanged(deps, event.workspaceId, { decisionId: result.decisionId, sectorId }).catch((err) =>
      log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: result.decisionId, err }),
    );
  }
  if (!result.shouldNotify) return;
  await notifyDeskGap(deps, {
    workspaceId: event.workspaceId,
    conversationId: conv.id,
    bridgeId: conv.bridgeId,
    sectorId,
    decisionId: result.decisionId,
    eventId: `consult:${result.decisionId}`,
    question,
    summary: summary || question,
    contactLabel: conv.contactName ?? conv.contactHandle,
  }).catch((err) =>
    log.warn("desk.notify_failed", {
      kind: "desk_gap",
      conversationId: conv.id,
      eventId: event.id,
      err,
    }),
  );
}

async function handleDeskConfigurationError(deps: AppDeps, event: BusEvent): Promise<void> {
  const code = nonEmpty(event.payload.code);
  if (code !== "prefix_too_large") return;
  const conv = await trustedDeskConversation(deps.db, event);
  if (!conv || !event.sectorId) return;
  const summary =
    nonEmpty(event.payload.summary) ??
    "The sector's external FAQ and publishable policies exceed the desk prefix limit.";
  const targets = await resolveDeskProviderAlertTargets(deps.db, event.workspaceId, {
    credentialKey: "",
    sectorId: event.sectorId,
  });
  if (targets.length === 0) return;
  const groupKey = `desk_config_error:${conv.bridgeId}:${event.sectorId}:${code}`;
  const dedupeToken = `${groupKey}:${event.id}`;
  const remindAt = new Date(deps.now().getTime() + DESK_HANDOFF_SLA_MS);
  const text = summary.length > 180 ? `${summary.slice(0, 179)}…` : summary;
  for (const target of targets) {
    const [open] = await deps.db
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.workspaceId, event.workspaceId),
          eq(notifications.userId, target.userId),
          eq(notifications.groupKey, groupKey),
          isNull(notifications.doneAt),
        ),
      )
      .limit(1);
    if (open) continue;
    await notify(deps, {
      workspaceId: event.workspaceId,
      userId: target.userId,
      kind: "desk_handoff",
      reason: "desk_handoff",
      priority: "action_needed",
      groupKey,
      dedupeToken,
      remindAt,
      autoReminder: true,
      replaceSource: true,
      source: {
        conversationId: conv.id,
        bridgeId: conv.bridgeId,
        sectorId: event.sectorId,
        label: conv.contactName ?? conv.contactHandle,
      },
      latest: { title: "Desk prefix over budget", text },
    }).catch((err) =>
      log.warn("desk.notify_failed", {
        kind: "desk_handoff",
        reason: code,
        conversationId: conv.id,
        eventId: event.id,
        err,
      }),
    );
  }
}

export function deskConsult(deps: AppDeps): Subscriber {
  return {
    name: "desk.consult",
    types: [DESK_TEAM_CONSULT_REQUESTED, DESK_CONFIGURATION_ERROR],
    untrusted: true,
    async handle(event) {
      if (event.type === DESK_TEAM_CONSULT_REQUESTED) {
        await handleDeskTeamConsultRequested(deps, event);
      } else if (event.type === DESK_CONFIGURATION_ERROR) {
        await handleDeskConfigurationError(deps, event);
      }
    },
  };
}
