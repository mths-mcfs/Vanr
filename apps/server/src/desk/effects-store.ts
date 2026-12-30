import type * as T from "@vanr/contract";
import type { Destination, Preview, RiskFlag } from "@vanr/core/effects";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { DESK_DECISION_RESOLVED, enqueueDecision } from "../decisions/service";
import { log } from "../logger";
import { decisionChanged } from "../realtime/signals";
import {
  DESK_EFFECT_APPROVAL_SUBKIND,
  DESK_SEND_MESSAGE_TOOL,
  type DeskSendCanonicalPayload,
  type DeskSendOrigin,
  denyResult,
  readEffectState,
  type SendDeskMessageEffectResult,
  type StoredDeskEffect,
} from "./effects-policy";
import { notifyDeskEffectApproval, notifyDeskEffectBlocked } from "./notify";

const { decisionItems, effectKeys, externalConversations: convs, processRuns } = schema;

class EffectKeyRaceError extends Error {}

const NON_BLOCKING_REASONS = new Set([
  "approval_payload_mismatch",
  "effect_key_payload_conflict",
  "approval_not_approved",
]);

export interface PendingApprovalRecoveryContext {
  storageKey: string;
  effectKey: string;
  origin: DeskSendOrigin;
  body: string;
  attachments: T.DeskAttachment[];
  conversationId: string;
  bridgeId: string;
  sectorId: string | null;
  contactLabel: string;
  destination: Extract<Destination, { kind: "external" }>;
  payload: DeskSendCanonicalPayload;
  processRunId: string | null;
  turnId: string | null;
  intentId: string | null;
}

export type PendingEffectWriteResult =
  | {
      kind: "created";
      row: typeof decisionItems.$inferSelect;
      queued: boolean;
      payloadHash: string;
      reason: T.GateReason;
      flags: RiskFlag[];
      preview: Preview;
    }
  | { kind: "existing_pending"; pending: Extract<StoredDeskEffect, { kind: "pending" }> }
  | { kind: "done"; effect: Extract<StoredDeskEffect, { kind: "done" }> }
  | { kind: "blocked"; effect: Extract<StoredDeskEffect, { kind: "blocked" }> }
  | { kind: "conflict"; flags: RiskFlag[] };

function pendingStatusResult(
  effectKey: string,
  pending: Extract<StoredDeskEffect, { kind: "pending" }> & { decisionId: string },
  dec: { status: string; resolution: { choice: string } | null } | undefined,
): SendDeskMessageEffectResult {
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

export async function recordBlockedApprovedEffect(
  deps: AppDeps,
  args: {
    workspaceId: string;
    storageKey: string;
    decisionId: string | null;
    payloadHash: string;
    reason: string;
    flags: RiskFlag[];
  },
): Promise<void> {
  const output = {
    content: JSON.stringify({
      state: "blocked_after_approval",
      decisionId: args.decisionId,
      payloadHash: args.payloadHash,
      reason: args.reason,
      flags: args.flags,
    }),
    isError: true,
  };
  await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${args.storageKey}, 0))`);
    const [updated] = await tx
      .update(effectKeys)
      .set({ status: "failed", output })
      .where(
        and(
          eq(effectKeys.key, args.storageKey),
          eq(effectKeys.workspaceId, args.workspaceId),
          eq(effectKeys.tool, DESK_SEND_MESSAGE_TOOL),
          eq(effectKeys.status, "pending"),
        ),
      )
      .returning({ key: effectKeys.key });
    if (updated) return;
    await tx
      .insert(effectKeys)
      .values({
        key: args.storageKey,
        workspaceId: args.workspaceId,
        tool: DESK_SEND_MESSAGE_TOOL,
        runId: null,
        status: "failed",
        output,
        createdAt: deps.now(),
      })
      .onConflictDoNothing({ target: effectKeys.key });
  });
}

export async function finalizeBlockedApprovedEffect(
  deps: AppDeps,
  args: {
    workspaceId: string;
    storageKey: string;
    conversationId: string;
    bridgeId: string | null;
    sectorId: string | null;
    effectKey: string;
    decisionId: string;
    payloadHash: string;
    body: string;
    denied: Extract<SendDeskMessageEffectResult, { kind: "denied" }>;
    conversationExists?: boolean;
  },
): Promise<Extract<SendDeskMessageEffectResult, { kind: "denied" }>> {
  if (NON_BLOCKING_REASONS.has(args.denied.reason)) return args.denied;
  await recordBlockedApprovedEffect(deps, {
    workspaceId: args.workspaceId,
    storageKey: args.storageKey,
    decisionId: args.decisionId,
    payloadHash: args.payloadHash,
    reason: args.denied.reason,
    flags: args.denied.flags,
  });
  let notifiedHuman = args.denied.notifiedHuman;
  if (!notifiedHuman) {
    let exists = args.conversationExists;
    if (exists === undefined) {
      const [conv] = await deps.db
        .select({ id: convs.id })
        .from(convs)
        .where(and(eq(convs.workspaceId, args.workspaceId), eq(convs.id, args.conversationId)))
        .limit(1);
      exists = Boolean(conv);
    }
    if (exists) {
      try {
        const recipients = await notifyDeskEffectBlocked(deps, {
          workspaceId: args.workspaceId,
          conversationId: args.conversationId,
          bridgeId: args.bridgeId ?? "",
          sectorId: args.sectorId,
          effectKey: args.effectKey,
          reason: args.denied.reason,
          summary: `${args.denied.reason}: ${args.body}`,
        });
        notifiedHuman = recipients.length > 0;
      } catch (err) {
        log.warn("desk.notify_failed", {
          kind: "desk_effect_blocked",
          conversationId: args.conversationId,
          effectKey: args.effectKey,
          err,
        });
      }
    }
  }
  return { ...args.denied, notifiedHuman };
}

async function resolveValidProcessRunId(
  deps: AppDeps,
  workspaceId: string,
  sectorId: string | null,
  processRunId: string | null,
): Promise<string | null> {
  if (sectorId === null || !processRunId) return null;
  const [run] = await deps.db
    .select({ id: processRuns.id })
    .from(processRuns)
    .where(
      and(
        eq(processRuns.workspaceId, workspaceId),
        eq(processRuns.id, processRunId),
        eq(processRuns.sectorId, sectorId),
      ),
    )
    .limit(1);
  return run?.id ?? null;
}

export async function emitQueuedEffectApproval(
  deps: AppDeps,
  args: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    sectorId: string | null;
    contactLabel: string;
    effectKey: string;
    summary: string;
    created: Extract<PendingEffectWriteResult, { kind: "created" }>;
  },
): Promise<SendDeskMessageEffectResult> {
  const { row, queued, payloadHash, reason, flags, preview } = args.created;
  await decisionChanged(deps, args.workspaceId, { decisionId: row.id, sectorId: row.sectorId }).catch((err) =>
    log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: row.id, err }),
  );
  await notifyDeskEffectApproval(deps, {
    workspaceId: args.workspaceId,
    conversationId: args.conversationId,
    bridgeId: args.bridgeId,
    sectorId: args.sectorId,
    decisionId: row.id,
    effectKey: args.effectKey,
    reason,
    summary: args.summary,
    contactLabel: args.contactLabel,
  }).catch((err) =>
    log.warn("desk.notify_failed", {
      kind: "desk_effect_approval",
      conversationId: args.conversationId,
      decisionId: row.id,
      err,
    }),
  );
  return {
    kind: "approval_required",
    decisionId: row.id,
    queued,
    effectKey: args.effectKey,
    payloadHash,
    reason,
    flags,
    effect: "K2",
    preview,
  };
}

export async function queueOrRecoverPendingApproval(
  deps: AppDeps,
  args: {
    workspaceId: string;
    effectKey: string;
    recovery: PendingApprovalRecoveryContext;
    gate: {
      payloadHash: string;
      flags: RiskFlag[];
      reason: T.GateReason;
      preview: Preview;
    };
  },
): Promise<SendDeskMessageEffectResult> {
  const { workspaceId, effectKey, recovery, gate } = args;
  const validProcessRunId = await resolveValidProcessRunId(
    deps,
    workspaceId,
    recovery.sectorId,
    recovery.processRunId,
  );
  const summary = gate.preview.body ?? recovery.body;
  const outcome = await persistPendingEffectApproval(deps, {
    workspaceId,
    storageKey: recovery.storageKey,
    effectKey,
    origin: recovery.origin,
    body: recovery.body,
    attachments: recovery.attachments,
    summary,
    validProcessRunId,
    processRunId: recovery.processRunId,
    turnId: recovery.turnId,
    intentId: recovery.intentId,
    gate: {
      ...gate,
      destination: recovery.destination,
      payload: recovery.payload,
      bridgeId: recovery.bridgeId,
      sectorId: recovery.sectorId,
      conversationId: recovery.conversationId,
      contactLabel: recovery.contactLabel,
    },
  });
  if (outcome.kind === "conflict") return denyResult("effect_key_payload_conflict", outcome.flags);
  if (outcome.kind === "blocked") return denyResult(outcome.effect.reason, outcome.effect.flags);
  if (outcome.kind === "done") {
    return {
      kind: "sent",
      deduplicated: true,
      messageId: outcome.effect.messageId,
      effectKey,
      payloadHash: outcome.effect.payloadHash,
      flags: outcome.effect.flags ?? gate.flags,
      effect: "K2",
    };
  }
  if (outcome.kind === "existing_pending") {
    if (outcome.pending.decisionId === null) {
      return denyResult("effect_key_payload_conflict", outcome.pending.flags);
    }
    const [dec] = await deps.db
      .select({ status: decisionItems.status, resolution: decisionItems.resolution })
      .from(decisionItems)
      .where(
        and(eq(decisionItems.id, outcome.pending.decisionId), eq(decisionItems.workspaceId, workspaceId)),
      )
      .limit(1);
    return pendingStatusResult(
      effectKey,
      { ...outcome.pending, decisionId: outcome.pending.decisionId },
      dec,
    );
  }
  return emitQueuedEffectApproval(deps, {
    workspaceId,
    conversationId: recovery.conversationId,
    bridgeId: recovery.bridgeId,
    sectorId: recovery.sectorId,
    contactLabel: recovery.contactLabel,
    effectKey,
    summary,
    created: outcome,
  });
}

export async function resolvePendingOutcome(
  deps: AppDeps,
  workspaceId: string,
  effectKey: string,
  pending: Extract<StoredDeskEffect, { kind: "pending" }>,
  recovery?: PendingApprovalRecoveryContext,
): Promise<SendDeskMessageEffectResult> {
  if (pending.decisionId !== null) {
    const [dec] = await deps.db
      .select({ status: decisionItems.status, resolution: decisionItems.resolution })
      .from(decisionItems)
      .where(and(eq(decisionItems.id, pending.decisionId), eq(decisionItems.workspaceId, workspaceId)))
      .limit(1);
    return pendingStatusResult(effectKey, { ...pending, decisionId: pending.decisionId }, dec);
  }
  if (!recovery) return denyResult("effect_key_payload_conflict", pending.flags);
  return queueOrRecoverPendingApproval(deps, {
    workspaceId,
    effectKey,
    recovery,
    gate: {
      payloadHash: pending.payloadHash,
      flags: pending.flags,
      reason: pending.reason,
      preview: pending.preview,
    },
  });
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
    gate: {
      payloadHash: string;
      flags: RiskFlag[];
      reason: T.GateReason;
      preview: Preview;
      destination: Extract<Destination, { kind: "external" }>;
      payload: DeskSendCanonicalPayload;
      bridgeId: string;
      sectorId: string | null;
      conversationId: string;
      contactLabel: string;
    };
  },
): Promise<PendingEffectWriteResult> {
  const { gate, storageKey, effectKey, workspaceId } = args;
  const dedupeKey = `desk_effect_approval:${gate.conversationId}:${effectKey}`;
  try {
    return await deps.db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${storageKey}, 0))`);
      const existing = await readEffectState(tx, workspaceId, storageKey);
      if (existing?.kind === "blocked") {
        return { kind: "blocked" as const, effect: existing };
      }
      if (existing) {
        if (existing.payloadHash !== gate.payloadHash) {
          return { kind: "conflict" as const, flags: existing.flags ?? gate.flags };
        }
        if (existing.kind === "done") return { kind: "done" as const, effect: existing };
        if (existing.decisionId !== null) return { kind: "existing_pending" as const, pending: existing };
      }
      const effFlags = existing?.kind === "pending" ? existing.flags : gate.flags;
      const effReason = existing?.kind === "pending" ? existing.reason : gate.reason;
      const effPreview = existing?.kind === "pending" ? existing.preview : gate.preview;
      const [existingDec] = await tx
        .select()
        .from(decisionItems)
        .where(and(eq(decisionItems.workspaceId, workspaceId), eq(decisionItems.dedupeKey, dedupeKey)))
        .orderBy(desc(decisionItems.createdAt), desc(decisionItems.id))
        .limit(1);
      if (
        existingDec &&
        existingDec.subjectKind === "desk_conversation" &&
        existingDec.subjectId === gate.conversationId &&
        existingDec.payload.tool === DESK_SEND_MESSAGE_TOOL &&
        existingDec.payload.payloadHash === gate.payloadHash
      ) {
        const content = JSON.stringify({
          state: "pending_approval",
          decisionId: existingDec.id,
          payloadHash: gate.payloadHash,
          flags: effFlags,
          reason: effReason,
          preview: effPreview,
        });
        if (existing?.kind === "pending") {
          await tx
            .update(effectKeys)
            .set({ output: { content, isError: false } })
            .where(
              and(
                eq(effectKeys.key, storageKey),
                eq(effectKeys.workspaceId, workspaceId),
                eq(effectKeys.tool, DESK_SEND_MESSAGE_TOOL),
                eq(effectKeys.status, "pending"),
              ),
            );
        } else {
          await tx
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
            .onConflictDoNothing({ target: effectKeys.key });
        }
        return {
          kind: "existing_pending" as const,
          pending: {
            kind: "pending" as const,
            decisionId: existingDec.id,
            payloadHash: gate.payloadHash,
            flags: effFlags,
            reason: effReason,
            preview: effPreview,
          },
        };
      }
      const { row, queued } = await enqueueDecision(tx, {
        workspaceId,
        kind: "desk_handoff",
        title: effPreview.title,
        summary: effPreview.body ?? args.summary,
        sectorId: gate.sectorId,
        processRunId: args.validProcessRunId,
        effect: "K2",
        subjectKind: "desk_conversation",
        subjectId: gate.conversationId,
        dedupeKey,
        payload: {
          subKind: DESK_EFFECT_APPROVAL_SUBKIND,
          tool: DESK_SEND_MESSAGE_TOOL,
          effectKey,
          payloadHash: gate.payloadHash,
          reason: effReason,
          flags: effFlags,
          preview: effPreview,
          destination: gate.destination.target,
          origin: args.origin,
          conversationId: gate.conversationId,
          bridgeId: gate.bridgeId,
          destinationEpoch: gate.payload.destinationEpoch,
          bindingRevision: gate.payload.bindingRevision,
          externalKey: gate.payload.externalKey,
          target: gate.payload.target,
          body: args.body,
          attachments: args.attachments,
          intentId: args.intentId,
          processRunId: args.processRunId,
        },
      });
      const content = JSON.stringify({
        state: "pending_approval",
        decisionId: row.id,
        payloadHash: gate.payloadHash,
        flags: effFlags,
        reason: effReason,
        preview: effPreview,
      });
      const [linked] =
        existing?.kind === "pending"
          ? await tx
              .update(effectKeys)
              .set({ output: { content, isError: false } })
              .where(
                and(
                  eq(effectKeys.key, storageKey),
                  eq(effectKeys.workspaceId, workspaceId),
                  eq(effectKeys.tool, DESK_SEND_MESSAGE_TOOL),
                  eq(effectKeys.status, "pending"),
                ),
              )
              .returning({ key: effectKeys.key })
          : await tx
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
      if (!linked) throw new EffectKeyRaceError();
      return {
        kind: "created" as const,
        row,
        queued,
        payloadHash: gate.payloadHash,
        reason: effReason,
        flags: effFlags,
        preview: effPreview,
      };
    });
  } catch (err) {
    if (!(err instanceof EffectKeyRaceError)) throw err;
    const winner = await readEffectState(deps.db, workspaceId, storageKey);
    if (winner?.kind === "blocked") return { kind: "blocked", effect: winner };
    if (!winner || winner.payloadHash !== gate.payloadHash) {
      return { kind: "conflict", flags: winner?.flags ?? gate.flags };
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
