import type * as T from "@vanr/contract";
import type { RiskFlag } from "@vanr/core/effects";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, eq, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { DESK_DECISION_RESOLVED, enqueueDecision } from "../decisions/service";
import {
  DESK_EFFECT_APPROVAL_SUBKIND,
  DESK_SEND_MESSAGE_TOOL,
  type DeskSendOrigin,
  denyResult,
  readEffectState,
  type SendDeskMessageEffectResult,
  type StoredDeskEffect,
  type TxResult,
} from "./effects-policy";

const { decisionItems, effectKeys } = schema;

class EffectKeyRaceError extends Error {}

export type PendingEffectWriteResult =
  | { kind: "created"; row: typeof decisionItems.$inferSelect; queued: boolean }
  | { kind: "existing_pending"; pending: Extract<StoredDeskEffect, { kind: "pending" }> }
  | { kind: "done"; effect: Extract<StoredDeskEffect, { kind: "done" }> }
  | { kind: "conflict"; flags: RiskFlag[] };

export async function resolvePendingOutcome(
  deps: AppDeps,
  workspaceId: string,
  effectKey: string,
  pending: Extract<StoredDeskEffect, { kind: "pending" }>,
): Promise<SendDeskMessageEffectResult> {
  const [dec] = await deps.db
    .select({ status: decisionItems.status, resolution: decisionItems.resolution })
    .from(decisionItems)
    .where(and(eq(decisionItems.id, pending.decisionId), eq(decisionItems.workspaceId, workspaceId)))
    .limit(1);
  if (
    !dec ||
    dec.status === "dismissed" ||
    dec.status === "expired" ||
    dec.status === "canceled" ||
    (dec.status === "resolved" && dec.resolution?.choice !== "approve")
  ) {
    return denyResult("approval_not_approved", pending.flags);
  }
  return {
    kind: "approval_required",
    decisionId: pending.decisionId,
    queued: false,
    effectKey,
    payloadHash: pending.payloadHash,
    reason: pending.reason,
    flags: pending.flags,
    effect: "K2",
    preview: pending.preview,
  };
}

export async function persistPendingEffectApproval(
  deps: AppDeps,
  args: {
    workspaceId: string;
    storageKey: string;
    effectKey: string;
    origin: DeskSendOrigin;
    body: string;
    attachments: T.DeskAttachment[];
    summary: string;
    validProcessRunId: string | null;
    processRunId: string | null;
    turnId: string | null;
    intentId: string | null;
    txResult: Extract<TxResult, { kind: "needs_approval" }>;
  },
): Promise<PendingEffectWriteResult> {
  const { txResult, storageKey, effectKey, workspaceId } = args;
  try {
    return await deps.db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${storageKey}, 0))`);
      const existing = await readEffectState(tx, workspaceId, storageKey);
      if (existing) {
        if (existing.payloadHash !== txResult.decision.payloadHash) {
          return { kind: "conflict" as const, flags: existing.flags ?? txResult.decision.flags };
        }
        return existing.kind === "done"
          ? { kind: "done" as const, effect: existing }
          : { kind: "existing_pending" as const, pending: existing };
      }
      const { row, queued } = await enqueueDecision(tx, {
        workspaceId,
        kind: "desk_handoff",
        title: txResult.decision.preview.title,
        summary: args.summary,
        sectorId: txResult.sectorId,
        processRunId: args.validProcessRunId,
        effect: "K2",
        subjectKind: "desk_conversation",
        subjectId: txResult.conversationId,
        dedupeKey: `desk_effect_approval:${txResult.conversationId}:${effectKey}`,
        payload: {
          subKind: DESK_EFFECT_APPROVAL_SUBKIND,
          tool: DESK_SEND_MESSAGE_TOOL,
          effectKey,
          payloadHash: txResult.decision.payloadHash,
          reason: txResult.decision.reason,
          flags: txResult.decision.flags,
          preview: txResult.decision.preview,
          destination: txResult.destination.target,
          origin: args.origin,
          conversationId: txResult.conversationId,
          bridgeId: txResult.bridgeId,
          destinationEpoch: txResult.payload.destinationEpoch,
          bindingRevision: txResult.payload.bindingRevision,
          externalKey: txResult.payload.externalKey,
          target: txResult.payload.target,
          body: args.body,
          attachments: args.attachments,
          intentId: args.intentId,
          processRunId: args.processRunId,
        },
      });
      const content = JSON.stringify({
        state: "pending_approval",
        decisionId: row.id,
        payloadHash: txResult.decision.payloadHash,
        flags: txResult.decision.flags,
        reason: txResult.decision.reason,
        preview: txResult.decision.preview,
      });
      const [inserted] = await tx
        .insert(effectKeys)
        .values({
          key: storageKey,
          workspaceId,
          tool: DESK_SEND_MESSAGE_TOOL,
          runId: args.processRunId ?? args.turnId,
          status: "pending",
          output: { content, isError: false },
          createdAt: deps.now(),
        })
        .onConflictDoNothing({ target: effectKeys.key })
        .returning({ key: effectKeys.key });
      if (!inserted) throw new EffectKeyRaceError();
      return { kind: "created" as const, row, queued };
    });
  } catch (err) {
    if (!(err instanceof EffectKeyRaceError)) throw err;
    const winner = await readEffectState(deps.db, workspaceId, storageKey);
    if (!winner || winner.payloadHash !== txResult.decision.payloadHash) {
      return { kind: "conflict", flags: winner?.flags ?? txResult.decision.flags };
    }
    return winner.kind === "done"
      ? { kind: "done", effect: winner }
      : { kind: "existing_pending", pending: winner };
  }
}

export async function transitionEffectApprovalDecision(
  deps: AppDeps,
  args: {
    workspaceId: string;
    decisionId: string;
    approverUserId: string;
    conversationId: string;
    storedPayloadHash: string;
    bridgeId: string | null;
    destinationEpoch: number | null;
  },
): Promise<{ ok: true; transitioned: boolean; sectorId: string | null } | { ok: false }> {
  const now = deps.now();
  return deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [locked] = await tx
      .select()
      .from(decisionItems)
      .where(and(eq(decisionItems.id, args.decisionId), eq(decisionItems.workspaceId, args.workspaceId)))
      .for("update");
    if (
      locked?.subjectKind !== "desk_conversation" ||
      locked.subjectId !== args.conversationId ||
      locked.payload.tool !== DESK_SEND_MESSAGE_TOOL ||
      locked.payload.payloadHash !== args.storedPayloadHash
    ) {
      return { ok: false as const };
    }
    if (locked.status === "pending") {
      const [updated] = await tx
        .update(decisionItems)
        .set({
          status: "resolved",
          resolution: { choice: "approve", note: null },
          resolvedBy: args.approverUserId,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(decisionItems.id, locked.id),
            eq(decisionItems.workspaceId, args.workspaceId),
            eq(decisionItems.status, "pending"),
          ),
        )
        .returning();
      if (!updated) return { ok: false as const };
      await insertDomainEvent(tx, {
        workspaceId: args.workspaceId,
        sectorId: updated.sectorId,
        type: DESK_DECISION_RESOLVED,
        subjectKind: "decision_item",
        subjectId: updated.id,
        actor: { type: "person", id: args.approverUserId },
        source: "decisions",
        dedupeKey: `desk_decision_resolved:${updated.id}`,
        payload: {
          decisionId: updated.id,
          kind: updated.kind,
          outcome: "resolved",
          choice: "approve",
          resolvedByUserId: args.approverUserId,
          conversationId: args.conversationId,
          bridgeId: args.bridgeId,
          destinationEpoch: args.destinationEpoch,
          replyCustomer: null,
          knowledgeAction: "none",
          wikiPageId: null,
          baseRecord: null,
          resumeAi: false,
          overrideOperatorPause: false,
          tool: DESK_SEND_MESSAGE_TOOL,
          payloadHash: args.storedPayloadHash,
        },
      });
      return { ok: true as const, transitioned: true, sectorId: updated.sectorId };
    }
    if (
      locked.status === "resolved" &&
      locked.resolution?.choice === "approve" &&
      locked.resolvedBy === args.approverUserId
    ) {
      return { ok: true as const, transitioned: false, sectorId: locked.sectorId };
    }
    return { ok: false as const };
  });
}
