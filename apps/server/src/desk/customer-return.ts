import type { TrustProvenance, ValueBinding } from "@vanr/contract";
import type { RiskFlag } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { fromDeskHandoff } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { log } from "../logger";
import { readStepRisk } from "../processes/motor-ports";
import { decisionChanged } from "../realtime/signals";
import { lockBridgeSectorShare, lockWorkspaceKeyShare } from "./access";
import { sendDeskMessageWithEffect } from "./effects";
import {
  DeskRiskSession,
  deskIntentReturnEffectKey,
  extractProcessReturnMessage,
  type SendDeskMessageEffectOpts,
  type SendDeskMessageEffectResult,
} from "./effects-policy";
import type { DeskIntentRow } from "./intent-queries";
import { notifyDeskProcessHandoff } from "./notify";

const {
  decisionItems,
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  processRunSteps,
  sectors,
} = schema;

export const DESK_PROCESS_CUSTOMER_RETURN_EVENT = "desk.process_customer_return";

const PRIVATE_STEP_KINDS: ReadonlySet<string> = new Set(["query_base", "agent_task", "fan_out"]);

export const deskIntentCustomerReturnDedupeKey = (intentId: string): string =>
  `desk_intent_return:${intentId}`;

export const deskIntentHandoffDedupeKey = (intentId: string): string => `desk_intent_handoff:${intentId}`;

type JsonRecord = Record<string, unknown>;

export type CustomerReturnInvalidReason =
  | "invalid_customer_return"
  | "invalid_handoff_reason"
  | "invalid_handoff_summary"
  | "invalid_reply_text"
  | "unresolved_value_binding";

const INVALID_REASONS: ReadonlySet<string> = new Set<CustomerReturnInvalidReason>([
  "invalid_customer_return",
  "invalid_handoff_reason",
  "invalid_handoff_summary",
  "invalid_reply_text",
  "unresolved_value_binding",
]);

const readInvalidReason = (value: unknown): CustomerReturnInvalidReason => {
  const text = cleanText(value);
  return text && INVALID_REASONS.has(text)
    ? (text as CustomerReturnInvalidReason)
    : "invalid_customer_return";
};

export type ParsedProcessCustomerReturn =
  | { explicit: boolean; kind: "none"; reason: string | null }
  | { explicit: boolean; kind: "reply"; text: string }
  | { explicit: true; kind: "handoff"; reason: string; summary: string | null }
  | { explicit: true; kind: "invalid"; reason: CustomerReturnInvalidReason };

export interface DeskProcessCustomerReturnInput {
  intent: DeskIntentRow;
  processRunId: string;
  output: JsonRecord | null | undefined;
  eventPayload?: JsonRecord | null;
}

export type DeskProcessCustomerReturnResult =
  | { kind: "none"; explicit: boolean; reason: string | null; recordedEventId: string | null }
  | { kind: "invalid"; reason: CustomerReturnInvalidReason; recordedEventId: string | null }
  | { kind: "reply"; effect: SendDeskMessageEffectResult; provenance: TrustProvenance }
  | {
      kind: "handoff";
      decisionId: string | null;
      queued: boolean;
      notifiedUserIds: string[];
      provenance: TrustProvenance;
      recordedEventId: string | null;
    };

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValueBinding = (value: unknown): value is ValueBinding =>
  isRecord(value) && (typeof value.fromInput === "string" || typeof value.fromStep === "string");

const cleanText = (value: unknown): string | null =>
  typeof value === "string" && !value.includes("\0") ? value.trim() || null : null;

const invalid = (reason: CustomerReturnInvalidReason): ParsedProcessCustomerReturn => ({
  explicit: true,
  kind: "invalid",
  reason,
});

function ownCustomerReturn(source: JsonRecord | null | undefined): unknown {
  return isRecord(source) && Object.hasOwn(source, "customerReturn") ? source.customerReturn : undefined;
}

function parseReply(value: unknown): ParsedProcessCustomerReturn {
  if (isValueBinding(value)) return invalid("unresolved_value_binding");
  const text = cleanText(value);
  return text ? { explicit: true, kind: "reply", text } : invalid("invalid_reply_text");
}

function parseHandoff(raw: JsonRecord): ParsedProcessCustomerReturn {
  if (isValueBinding(raw.reason) || isValueBinding(raw.summary)) return invalid("unresolved_value_binding");
  const reason = cleanText(raw.reason);
  if (!reason) return invalid("invalid_handoff_reason");
  if (
    raw.summary !== undefined &&
    raw.summary !== null &&
    (typeof raw.summary !== "string" || raw.summary.includes("\0"))
  ) {
    return invalid("invalid_handoff_summary");
  }
  return { explicit: true, kind: "handoff", reason, summary: cleanText(raw.summary) };
}

export function parseProcessCustomerReturn(
  output: JsonRecord | null | undefined,
  eventPayload?: JsonRecord | null,
  stepOrder?: readonly string[],
): ParsedProcessCustomerReturn {
  const raw = ownCustomerReturn(eventPayload) ?? ownCustomerReturn(output);
  if (raw === undefined || raw === null) {
    const text = extractProcessReturnMessage(output, eventPayload, stepOrder);
    return text ? { explicit: false, kind: "reply", text } : { explicit: false, kind: "none", reason: null };
  }
  if (typeof raw === "string") return parseReply(raw);
  if (!isRecord(raw)) return invalid("invalid_customer_return");
  switch (raw.kind) {
    case "none":
      return { explicit: true, kind: "none", reason: cleanText(raw.reason) };
    case "reply":
      return parseReply(raw.text);
    case "handoff":
      return parseHandoff(raw);
    default:
      return invalid("invalid_customer_return");
  }
}

const loadRunSteps = (db: Db, workspaceId: string, runId: string) =>
  db
    .select({
      stepId: processRunSteps.stepId,
      kind: processRunSteps.kind,
      status: processRunSteps.status,
      output: processRunSteps.output,
    })
    .from(processRunSteps)
    .where(and(eq(processRunSteps.workspaceId, workspaceId), eq(processRunSteps.runId, runId)))
    .orderBy(asc(processRunSteps.finishedAt), asc(processRunSteps.id));

function buildRiskSession(
  input: DeskProcessCustomerReturnInput,
  steps: Awaited<ReturnType<typeof loadRunSteps>>,
): DeskRiskSession {
  const risk = new DeskRiskSession({
    origin: "process",
    conversationId: input.intent.conversationId,
    untrusted: true,
    sourceLabel: `desk:intent:${input.intent.id}`,
  });
  const recordPrivate = (resourceId: string) =>
    risk.recordSource({ kind: "process_step_private", resourceId });
  for (const step of steps) {
    if (step.status === "skipped") continue;
    if (PRIVATE_STEP_KINDS.has(step.kind) || readStepRisk(step.output)?.readPrivate === true) {
      recordPrivate(`${step.kind}:${step.stepId}`);
    }
  }
  if (readStepRisk(input.output)?.readPrivate === true) recordPrivate("process_output");
  if (readStepRisk(input.eventPayload)?.readPrivate === true) recordPrivate("process_event");
  return risk;
}

interface ReturnContext {
  deps: AppDeps;
  input: DeskProcessCustomerReturnInput;
  provenance: TrustProvenance;
  flags: readonly RiskFlag[];
}

async function recordReturnEvent(
  db: Db,
  { deps, input, provenance, flags }: ReturnContext,
  details: JsonRecord,
): Promise<string | null> {
  const { intent, processRunId } = input;
  const dedupeKey = deskIntentCustomerReturnDedupeKey(intent.id);
  const [sector] = intent.sectorId
    ? await db
        .select({ id: sectors.id })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, intent.workspaceId), eq(sectors.id, intent.sectorId)))
        .limit(1)
    : [];
  const now = deps.now();
  const [inserted] = await db
    .insert(domainEvents)
    .values({
      id: newId("evt"),
      workspaceId: intent.workspaceId,
      sectorId: sector?.id ?? null,
      type: DESK_PROCESS_CUSTOMER_RETURN_EVENT,
      subjectKind: "desk_conversation",
      subjectId: intent.conversationId,
      payload: {
        intentId: intent.id,
        processRunId,
        conversationId: intent.conversationId,
        bridgeId: intent.bridgeId,
        ...details,
        flags: [...flags],
        trustProvenance: provenance,
      },
      untrusted: true,
      source: "desk.customer_return",
      dedupeKey,
      status: "delivered",
      deliveredAt: now,
      occurredAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: domainEvents.id });
  if (inserted) return inserted.id;
  const [existing] = await db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(and(eq(domainEvents.workspaceId, intent.workspaceId), eq(domainEvents.dedupeKey, dedupeKey)))
    .limit(1);
  return existing?.id ?? null;
}

async function loadHandoffTargetInTx(tx: Db, intent: DeskIntentRow) {
  const [convRef] = await tx
    .select({ id: convs.id, bridgeId: convs.bridgeId })
    .from(convs)
    .where(and(eq(convs.workspaceId, intent.workspaceId), eq(convs.id, intent.conversationId)))
    .limit(1);
  if (!convRef) return { ok: false as const, reason: "conversation_not_found" };
  if (convRef.bridgeId !== intent.bridgeId) return { ok: false as const, reason: "bridge_mismatch" };
  const lockedSectorId = await lockBridgeSectorShare(tx, intent.workspaceId, convRef.bridgeId);
  const [bridge] = await tx
    .select()
    .from(bridges)
    .where(and(eq(bridges.workspaceId, intent.workspaceId), eq(bridges.id, convRef.bridgeId)))
    .limit(1)
    .for("share");
  if (!bridge) return { ok: false as const, reason: "bridge_not_found" };
  if (bridge.sectorId !== lockedSectorId) return { ok: false as const, reason: "bridge_sector_changed" };
  const [conv] = await tx
    .select()
    .from(convs)
    .where(and(eq(convs.workspaceId, intent.workspaceId), eq(convs.id, intent.conversationId)))
    .limit(1)
    .for("share");
  if (!conv) return { ok: false as const, reason: "conversation_not_found" };
  if (conv.bridgeId !== intent.bridgeId || conv.bridgeId !== bridge.id) {
    return { ok: false as const, reason: "bridge_mismatch" };
  }
  if (
    conv.destinationEpoch !== intent.destinationEpoch ||
    bridge.destinationEpoch !== intent.destinationEpoch
  ) {
    return { ok: false as const, reason: "destination_epoch_mismatch" };
  }
  return { ok: true as const, conv };
}

async function queueHandoffOnce(
  db: Db,
  ctx: ReturnContext,
  parsed: Extract<ParsedProcessCustomerReturn, { kind: "handoff" }>,
  conv: typeof convs.$inferSelect,
  contactLabel: string,
  dedupeKey: string,
): Promise<{ decisionId: string; queued: boolean; pending: boolean }> {
  const { intent, processRunId } = ctx.input;
  const [existing] = await db
    .select({ id: decisionItems.id, status: decisionItems.status })
    .from(decisionItems)
    .where(and(eq(decisionItems.workspaceId, intent.workspaceId), eq(decisionItems.dedupeKey, dedupeKey)))
    .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
    .limit(1);
  if (existing) return { decisionId: existing.id, queued: false, pending: existing.status === "pending" };
  const { row, queued } = await enqueueDecision(db, {
    ...fromDeskHandoff({
      workspaceId: intent.workspaceId,
      sectorId: intent.sectorId,
      bridgeId: conv.bridgeId,
      conversationId: conv.id,
      destinationEpoch: conv.destinationEpoch,
      reason: parsed.summary ?? parsed.reason,
      title: contactLabel,
    }),
    processRunId,
    dedupeKey,
    payload: {
      bridgeId: conv.bridgeId,
      conversationId: conv.id,
      destinationEpoch: conv.destinationEpoch,
      intentId: intent.id,
      processRunId,
      reason: parsed.reason,
      summary: parsed.summary,
      untrusted: true,
      trustProvenance: ctx.provenance,
    },
  });
  return { decisionId: row.id, queued, pending: queued || row.status === "pending" };
}

async function loadAuthoritativeRunCompletedPayload(
  db: Db,
  workspaceId: string,
  processRunId: string,
): Promise<JsonRecord | null> {
  const [row] = await db
    .select({ payload: domainEvents.payload })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, workspaceId),
        eq(domainEvents.type, "process.run_completed"),
        eq(domainEvents.subjectKind, "process_run"),
        eq(domainEvents.subjectId, processRunId),
      ),
    )
    .orderBy(desc(domainEvents.createdAt), desc(domainEvents.id))
    .limit(1);
  return row && isRecord(row.payload) ? row.payload : null;
}

type ReturnTxOutcome =
  | { kind: "quiet" }
  | { kind: "already_replied"; recordedEventId: string }
  | { kind: "none_explicit"; reason: string | null; recordedEventId: string | null }
  | { kind: "invalid"; reason: CustomerReturnInvalidReason; recordedEventId: string | null; isNew: boolean }
  | { kind: "proceed_reply"; text: string }
  | { kind: "handoff_skipped"; recordedEventId: string | null }
  | { kind: "handoff_settled"; decisionId: string | null; recordedEventId: string }
  | {
      kind: "handoff_ready";
      conversationId: string;
      bridgeId: string;
      contactLabel: string;
      reason: string;
      summary: string | null;
      decisionId: string;
      queued: boolean;
      pending: boolean;
      recordedEventId: string | null;
    };

async function resolveExistingDispositionInTx(
  tx: Db,
  intent: DeskIntentRow,
  parsed: ParsedProcessCustomerReturn,
  existing: { id: string; payload: unknown },
): Promise<ReturnTxOutcome> {
  const payload = isRecord(existing.payload) ? existing.payload : {};
  const outcome = cleanText(payload.outcome);
  if (outcome === "no_reply") {
    return { kind: "none_explicit", reason: cleanText(payload.reason), recordedEventId: existing.id };
  }
  if (outcome === "invalid") {
    return {
      kind: "invalid",
      reason: readInvalidReason(payload.reason),
      recordedEventId: existing.id,
      isNew: false,
    };
  }
  if (outcome === "handoff_skipped") {
    return { kind: "handoff_skipped", recordedEventId: existing.id };
  }
  if (outcome === "handoff") {
    const existingDecisionId = cleanText(payload.decisionId);
    const [decision] = existingDecisionId
      ? await tx
          .select({ id: decisionItems.id, status: decisionItems.status })
          .from(decisionItems)
          .where(
            and(eq(decisionItems.workspaceId, intent.workspaceId), eq(decisionItems.id, existingDecisionId)),
          )
          .limit(1)
      : await tx
          .select({ id: decisionItems.id, status: decisionItems.status })
          .from(decisionItems)
          .where(
            and(
              eq(decisionItems.workspaceId, intent.workspaceId),
              eq(decisionItems.dedupeKey, deskIntentHandoffDedupeKey(intent.id)),
            ),
          )
          .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
          .limit(1);
    if (!decision) {
      return { kind: "handoff_settled", decisionId: existingDecisionId, recordedEventId: existing.id };
    }
    if (decision.status !== "pending") {
      return { kind: "handoff_settled", decisionId: decision.id, recordedEventId: existing.id };
    }
    const [conv] = await tx
      .select({
        id: convs.id,
        bridgeId: convs.bridgeId,
        contactName: convs.contactName,
        contactHandle: convs.contactHandle,
      })
      .from(convs)
      .where(and(eq(convs.workspaceId, intent.workspaceId), eq(convs.id, intent.conversationId)))
      .limit(1);
    if (!conv) {
      return { kind: "handoff_settled", decisionId: decision.id, recordedEventId: existing.id };
    }
    const contactLabel = conv.contactName?.trim() || conv.contactHandle;
    const reason = cleanText(payload.reason) ?? (parsed.kind === "handoff" ? parsed.reason : "handoff");
    const summary = Object.hasOwn(payload, "summary")
      ? cleanText(payload.summary)
      : parsed.kind === "handoff"
        ? parsed.summary
        : null;
    return {
      kind: "handoff_ready",
      conversationId: conv.id,
      bridgeId: conv.bridgeId,
      contactLabel,
      reason,
      summary,
      decisionId: decision.id,
      queued: false,
      pending: true,
      recordedEventId: existing.id,
    };
  }
  if (outcome === "reply") {
    return parsed.kind === "reply"
      ? { kind: "proceed_reply", text: parsed.text }
      : { kind: "already_replied", recordedEventId: existing.id };
  }
  return {
    kind: "invalid",
    reason: "invalid_customer_return",
    recordedEventId: existing.id,
    isNew: false,
  };
}

export async function executeDeskProcessCustomerReturn(
  deps: AppDeps,
  input: DeskProcessCustomerReturnInput,
  opts?: SendDeskMessageEffectOpts,
): Promise<DeskProcessCustomerReturnResult> {
  const { intent, processRunId } = input;
  const resolvedEventPayload =
    input.eventPayload === undefined || input.eventPayload === null
      ? await loadAuthoritativeRunCompletedPayload(deps.db, intent.workspaceId, processRunId)
      : input.eventPayload;
  const resolvedInput: DeskProcessCustomerReturnInput = { ...input, eventPayload: resolvedEventPayload };
  const steps = await loadRunSteps(deps.db, intent.workspaceId, processRunId);
  const stepOrder = steps.filter((s) => s.status === "succeeded").map((s) => s.stepId);
  const parsed = parseProcessCustomerReturn(
    resolvedInput.output,
    resolvedEventPayload,
    steps.length > 0 ? stepOrder : undefined,
  );
  const risk = buildRiskSession(resolvedInput, steps);
  const provenance: TrustProvenance = {
    trust: "untrusted",
    originKind: "process",
    originRef: processRunId,
    reason: `desk:intent:${intent.id}`,
    markedAt: deps.now().toISOString(),
  };
  const ctx: ReturnContext = { deps, input: resolvedInput, provenance, flags: risk.flags };
  const dedupeKey = deskIntentCustomerReturnDedupeKey(intent.id);
  const handoffDedupeKey = deskIntentHandoffDedupeKey(intent.id);

  const txOut: ReturnTxOutcome = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, intent.workspaceId);
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${intent.workspaceId}:${dedupeKey}`}, 0))`,
    );
    const [existing] = await tx
      .select({ id: domainEvents.id, payload: domainEvents.payload })
      .from(domainEvents)
      .where(and(eq(domainEvents.workspaceId, intent.workspaceId), eq(domainEvents.dedupeKey, dedupeKey)))
      .limit(1);
    if (existing) {
      return resolveExistingDispositionInTx(tx, intent, parsed, existing);
    }
    if (parsed.kind === "none" && !parsed.explicit) {
      return { kind: "quiet" };
    }
    if (parsed.kind === "none") {
      const recordedEventId = await recordReturnEvent(tx, ctx, {
        outcome: "no_reply",
        customerReturnKind: "none",
        reason: parsed.reason ?? "customer_return_none",
      });
      return { kind: "none_explicit", reason: parsed.reason, recordedEventId };
    }
    if (parsed.kind === "invalid") {
      const recordedEventId = await recordReturnEvent(tx, ctx, {
        outcome: "invalid",
        reason: parsed.reason,
      });
      return { kind: "invalid", reason: parsed.reason, recordedEventId, isNew: true };
    }
    if (parsed.kind === "reply") {
      await recordReturnEvent(tx, ctx, {
        outcome: "reply",
        customerReturnKind: parsed.explicit ? "reply" : "legacy_reply",
      });
      return { kind: "proceed_reply", text: parsed.text };
    }
    const target = await loadHandoffTargetInTx(tx, intent);
    if (!target.ok) {
      const recordedEventId = await recordReturnEvent(tx, ctx, {
        outcome: "handoff_skipped",
        customerReturnKind: "handoff",
        reason: target.reason,
      });
      return { kind: "handoff_skipped", recordedEventId };
    }
    const { conv } = target;
    const contactLabel = conv.contactName?.trim() || conv.contactHandle;
    const decision = await queueHandoffOnce(tx, ctx, parsed, conv, contactLabel, handoffDedupeKey);
    const recordedEventId = await recordReturnEvent(tx, ctx, {
      outcome: "handoff",
      customerReturnKind: "handoff",
      decisionId: decision.decisionId,
      reason: parsed.reason,
      summary: parsed.summary,
    });
    return {
      kind: "handoff_ready",
      conversationId: conv.id,
      bridgeId: conv.bridgeId,
      contactLabel,
      reason: parsed.reason,
      summary: parsed.summary,
      decisionId: decision.decisionId,
      queued: decision.queued,
      pending: decision.pending,
      recordedEventId,
    };
  });

  switch (txOut.kind) {
    case "quiet":
      return { kind: "none", explicit: false, reason: null, recordedEventId: null };
    case "already_replied":
      return {
        kind: "none",
        explicit: false,
        reason: "already_replied",
        recordedEventId: txOut.recordedEventId,
      };
    case "none_explicit":
      return { kind: "none", explicit: true, reason: txOut.reason, recordedEventId: txOut.recordedEventId };
    case "invalid":
      if (txOut.isNew) {
        log.warn("desk.customer_return_invalid", { intentId: intent.id, processRunId, reason: txOut.reason });
      }
      return { kind: "invalid", reason: txOut.reason, recordedEventId: txOut.recordedEventId };
    case "handoff_skipped":
      return {
        kind: "handoff",
        decisionId: null,
        queued: false,
        notifiedUserIds: [],
        provenance,
        recordedEventId: txOut.recordedEventId,
      };
    case "handoff_settled":
      return {
        kind: "handoff",
        decisionId: txOut.decisionId,
        queued: false,
        notifiedUserIds: [],
        provenance,
        recordedEventId: txOut.recordedEventId,
      };
    case "handoff_ready": {
      if (txOut.queued) {
        await decisionChanged(deps, intent.workspaceId, {
          decisionId: txOut.decisionId,
          sectorId: intent.sectorId,
        }).catch((err) =>
          log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: txOut.decisionId, err }),
        );
      }
      let notifiedUserIds: string[] = [];
      if (txOut.pending) {
        notifiedUserIds = await notifyDeskProcessHandoff(deps, {
          workspaceId: intent.workspaceId,
          conversationId: txOut.conversationId,
          bridgeId: txOut.bridgeId,
          sectorId: intent.sectorId,
          decisionId: txOut.decisionId,
          eventId: `intent:${intent.id}`,
          reason: txOut.reason,
          summary: txOut.summary,
          contactLabel: txOut.contactLabel,
        }).catch((err) => {
          log.warn("desk.notify_failed", {
            kind: "desk_handoff",
            conversationId: txOut.conversationId,
            intentId: intent.id,
            err,
          });
          return [];
        });
      }
      return {
        kind: "handoff",
        decisionId: txOut.decisionId,
        queued: txOut.queued,
        notifiedUserIds,
        provenance,
        recordedEventId: txOut.recordedEventId,
      };
    }
    case "proceed_reply": {
      const effect = await sendDeskMessageWithEffect(
        deps,
        {
          workspaceId: intent.workspaceId,
          conversationId: intent.conversationId,
          effectKey: deskIntentReturnEffectKey(intent.id),
          origin: "process",
          body: txOut.text,
          risk,
          expectedBridgeId: intent.bridgeId,
          expectedDestinationEpoch: intent.destinationEpoch,
          expectedBindingRevision: intent.bindingRevision,
          processRunId,
          originSectorId: intent.sectorId,
          intentId: intent.id,
        },
        opts,
      );
      return { kind: "reply", effect, provenance };
    }
  }
}

export async function deliverDeskIntentProcessReturn(
  deps: AppDeps,
  input: DeskProcessCustomerReturnInput,
  opts?: SendDeskMessageEffectOpts,
): Promise<SendDeskMessageEffectResult | null> {
  const result = await executeDeskProcessCustomerReturn(deps, input, opts);
  return result.kind === "reply" ? result.effect : null;
}
