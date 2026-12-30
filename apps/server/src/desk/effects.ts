import type * as T from "@vanr/contract";
import { approvalMatches, type Destination, payloadHash, type RiskFlag } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { badRequest, notFound } from "../http";
import { dispatchDeskOutboundMessage, resolveDeskConversationTarget } from "../integrations/desk-bridges";
import { log } from "../logger";
import { readStepRisk } from "../processes/motor-ports";
import { decisionChanged } from "../realtime/signals";
import { emitDeskConversationEvent, lockBridgeSectorShare, lockWorkspaceKeyShare } from "./access";
import { insertGovernedOutboundInTx } from "./delivery";
import {
  buildEffectiveRunRisk,
  canApproveInTx,
  checkBridgeAvailable,
  classifyDeskEffectSource,
  DESK_EFFECT_APPROVAL_SUBKIND,
  DESK_SEND_MESSAGE_TOOL,
  type DenyMeta,
  type DeskEffectSource,
  type DeskEffectSourceClassification,
  DeskRiskSession,
  type DeskSendCanonicalPayload,
  type DeskSendOrigin,
  denyResult,
  denyUnauthorized,
  deskEffectStorageKey,
  deskIntentReturnEffectKey,
  destMismatch,
  evaluateDeskSendGate,
  extractProcessReturnMessage,
  gateFlags,
  intVal,
  loadApprovalCheck,
  readEffectState,
  type SendDeskMessageEffectInput,
  type SendDeskMessageEffectOpts,
  type SendDeskMessageEffectResult,
  type StoredDeskEffect,
  str,
  type TxResult,
} from "./effects-policy";
import {
  finalizeBlockedApprovedEffect,
  queueOrRecoverPendingApproval,
  resolvePendingOutcome,
  transitionEffectApprovalDecision,
} from "./effects-store";
import type { DeskIntentRow } from "./intents";
import { notifyDeskEffectBlocked } from "./notify";

export {
  classifyDeskEffectSource,
  DESK_EFFECT_APPROVAL_SUBKIND,
  DESK_SEND_MESSAGE_TOOL,
  type DeskEffectSource,
  type DeskEffectSourceClassification,
  DeskRiskSession,
  type DeskSendCanonicalPayload,
  type DeskSendOrigin,
  deskEffectStorageKey,
  deskIntentReturnEffectKey,
  evaluateDeskSendGate,
  extractProcessReturnMessage,
  type SendDeskMessageEffectInput,
  type SendDeskMessageEffectOpts,
  type SendDeskMessageEffectResult,
};

const {
  decisionItems,
  effectKeys,
  externalBridges: bridges,
  externalConversations: convs,
  processRuns,
  processRunSteps,
} = schema;

async function loadAuthorizedSendContext(
  tx: Db,
  input: SendDeskMessageEffectInput,
  runRisk: ReturnType<typeof buildEffectiveRunRisk>,
  storageKey: string,
  effectKey: string,
  body: string,
  attachments: T.DeskAttachment[],
  convLock: "share" | "no key update",
) {
  await lockWorkspaceKeyShare(tx, input.workspaceId);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${storageKey}, 0))`);
  const deny = (reason: string, meta: DenyMeta) => ({
    ok: false as const,
    result: denyUnauthorized(input, runRisk, effectKey, body, attachments, reason, meta),
  });
  const [convRef] = await tx
    .select({ id: convs.id, bridgeId: convs.bridgeId })
    .from(convs)
    .where(and(eq(convs.workspaceId, input.workspaceId), eq(convs.id, input.conversationId)))
    .limit(1);
  if (!convRef) {
    return deny("conversation_not_found", {
      conversationExists: false,
      bridgeId: null,
      sectorId: null,
      contactLabel: null,
    });
  }
  const lockedSectorId = await lockBridgeSectorShare(tx, input.workspaceId, convRef.bridgeId);
  const [bridge] = await tx
    .select()
    .from(bridges)
    .where(and(eq(bridges.workspaceId, input.workspaceId), eq(bridges.id, convRef.bridgeId)))
    .limit(1)
    .for("share");
  const providerError = await checkBridgeAvailable(tx, input.workspaceId, bridge);
  const convQuery = tx
    .select()
    .from(convs)
    .where(and(eq(convs.workspaceId, input.workspaceId), eq(convs.id, input.conversationId)))
    .limit(1);
  const [conv] = convLock === "share" ? await convQuery.for("share") : await convQuery.for("no key update");
  if (!conv) {
    return deny("conversation_not_found", {
      conversationExists: false,
      bridgeId: bridge?.id ?? convRef.bridgeId,
      sectorId: bridge?.sectorId ?? null,
      contactLabel: null,
    });
  }
  const contactLabel = conv.contactName?.trim() || conv.contactHandle;
  const meta: DenyMeta = {
    conversationExists: true,
    bridgeId: bridge?.id ?? conv.bridgeId,
    sectorId: bridge?.sectorId ?? null,
    contactLabel,
  };
  const violation = destMismatch(input, bridge, conv, lockedSectorId, providerError);
  if (violation || !bridge) {
    return deny(
      violation ?? "bridge_not_found",
      violation === "bridge_sector_changed" ? { ...meta, sectorId: null } : meta,
    );
  }
  const resolvedTarget = await resolveDeskConversationTarget(tx, conv);
  const reqTarget = input.requestedTarget?.trim();
  if (reqTarget && reqTarget !== resolvedTarget.target && reqTarget !== conv.externalKey) {
    return deny("destination_mismatch", meta);
  }
  const destination: Extract<Destination, { kind: "external" }> = {
    kind: "external",
    allowed: true,
    target: `desk:${bridge.id}:e${conv.destinationEpoch}:${conv.externalKey}`,
  };
  const payload: DeskSendCanonicalPayload = {
    workspaceId: input.workspaceId,
    conversationId: conv.id,
    bridgeId: bridge.id,
    destinationEpoch: conv.destinationEpoch,
    bindingRevision: bridge.version,
    externalKey: conv.externalKey,
    target: resolvedTarget.target,
    origin: input.origin,
    effectKey,
    body,
    attachments,
  };
  const { decision } = evaluateDeskSendGate({ risk: runRisk, destination, payload });
  return {
    ok: true as const,
    conv,
    bridge,
    lockedSectorId,
    contactLabel,
    meta,
    resolvedTarget,
    destination,
    payload,
    decision,
  };
}

const deniedTx = (reason: string, gateReason: T.GateReason, flags: RiskFlag[], meta: DenyMeta): TxResult => ({
  kind: "denied",
  reason,
  gateReason,
  flags,
  ...meta,
});

export async function sendDeskMessageWithEffect(
  deps: AppDeps,
  input: SendDeskMessageEffectInput,
  opts?: SendDeskMessageEffectOpts,
): Promise<SendDeskMessageEffectResult> {
  const storageKey = deskEffectStorageKey(input.workspaceId, input.conversationId, input.effectKey);
  const effectKey = input.effectKey.trim();
  const attachments = input.attachments ?? [];
  if (input.body.includes("\0")) throw badRequest("Message body must not contain NUL bytes");
  const body = input.body.trim();
  if (!body && attachments.length === 0) throw badRequest("Message body or attachments required");

  const runRisk = buildEffectiveRunRisk(input);
  if (!(await loadApprovalCheck(deps, input)).ok) {
    return denyResult("approval_not_approved", gateFlags(runRisk));
  }

  const txResult: TxResult = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const ctx = await loadAuthorizedSendContext(
      tx,
      input,
      runRisk,
      storageKey,
      effectKey,
      body,
      attachments,
      "no key update",
    );
    if (!ctx.ok) return ctx.result;
    const {
      conv,
      bridge,
      lockedSectorId,
      contactLabel,
      meta,
      resolvedTarget,
      destination,
      payload,
      decision,
    } = ctx;
    if (decision.kind === "deny") return deniedTx(decision.reason, decision.reason, decision.flags, meta);

    const currentHash =
      decision.kind === "ask" ? decision.payloadHash : payloadHash(DESK_SEND_MESSAGE_TOOL, payload);
    const existing = await readEffectState(tx, input.workspaceId, storageKey);
    const sentDup = (e: Extract<StoredDeskEffect, { kind: "done" }>): TxResult =>
      e.payloadHash !== currentHash
        ? deniedTx("effect_key_payload_conflict", "rule_of_two", e.flags ?? decision.flags, meta)
        : {
            kind: "sent",
            deduplicated: true,
            messageId: e.messageId,
            payloadHash: e.payloadHash,
            flags: e.flags ?? decision.flags,
            conversationId: conv.id,
            bridgeId: bridge.id,
          };
    const pendingRes = (e: Extract<StoredDeskEffect, { kind: "pending" }>): TxResult =>
      e.payloadHash !== currentHash
        ? deniedTx("effect_key_payload_conflict", "rule_of_two", e.flags, meta)
        : {
            kind: "existing_pending",
            pending: e,
            destination,
            payload,
            bridgeId: bridge.id,
            sectorId: bridge.sectorId,
            conversationId: conv.id,
            contactLabel,
          };
    const blockedTx = (e: Extract<StoredDeskEffect, { kind: "blocked" }>): TxResult => ({
      kind: "denied",
      reason: e.reason,
      gateReason: "rule_of_two",
      flags: e.flags,
      alreadyBlocked: true,
      ...meta,
    });

    if (existing?.kind === "blocked") return blockedTx(existing);
    if (existing?.kind === "done") return sentDup(existing);
    if (existing?.kind === "pending" && !input.approval) return pendingRes(existing);
    if (decision.kind === "ask" && !input.approval) {
      const now = deps.now();
      const [reserved] = await tx
        .insert(effectKeys)
        .values({
          key: storageKey,
          workspaceId: input.workspaceId,
          tool: DESK_SEND_MESSAGE_TOOL,
          runId: input.processRunId ?? input.turnId ?? null,
          status: "pending",
          output: {
            content: JSON.stringify({
              state: "pending_approval",
              decisionId: null,
              payloadHash: decision.payloadHash,
              flags: decision.flags,
              reason: decision.reason,
              preview: decision.preview,
            }),
            isError: false,
          },
          createdAt: now,
        })
        .onConflictDoNothing({ target: effectKeys.key })
        .returning({ key: effectKeys.key });
      if (!reserved) {
        const winner = await readEffectState(tx, input.workspaceId, storageKey);
        if (winner?.kind === "blocked") return blockedTx(winner);
        if (winner?.kind === "done") return sentDup(winner);
        if (winner?.kind === "pending") return pendingRes(winner);
        return deniedTx("effect_key_payload_conflict", "rule_of_two", decision.flags, meta);
      }
      return {
        kind: "needs_approval",
        decision,
        destination,
        payload,
        bridgeId: bridge.id,
        sectorId: bridge.sectorId,
        conversationId: conv.id,
        contactLabel,
      };
    }
    if (input.approval) {
      const gateReason: T.GateReason = decision.kind === "ask" ? decision.reason : "rule_of_two";
      if (
        existing?.kind === "pending" &&
        (existing.decisionId !== input.approval.decisionId || existing.payloadHash !== currentHash)
      ) {
        return deniedTx("effect_key_payload_conflict", gateReason, existing.flags, meta);
      }
      if (!approvalMatches(input.approval.approvedHash, DESK_SEND_MESSAGE_TOOL, payload)) {
        return deniedTx("approval_payload_mismatch", gateReason, decision.flags, meta);
      }
      if (
        !(await canApproveInTx(
          tx,
          input.workspaceId,
          input.approval.approverUserId,
          conv,
          bridge,
          lockedSectorId,
        ))
      ) {
        return deniedTx("approver_not_authorized", gateReason, decision.flags, meta);
      }
    }

    const msgId = newId("ems");
    const now = deps.now();
    const runId = input.processRunId ?? input.turnId ?? null;
    const output = {
      content: JSON.stringify({ messageId: msgId, payloadHash: currentHash, flags: decision.flags }),
      isError: false,
    };
    const [claimed] =
      existing?.kind === "pending"
        ? await tx
            .update(effectKeys)
            .set({ runId, status: "done", output })
            .where(
              and(
                eq(effectKeys.key, storageKey),
                eq(effectKeys.workspaceId, input.workspaceId),
                eq(effectKeys.tool, DESK_SEND_MESSAGE_TOOL),
                eq(effectKeys.status, "pending"),
              ),
            )
            .returning({ key: effectKeys.key })
        : await tx
            .insert(effectKeys)
            .values({
              key: storageKey,
              workspaceId: input.workspaceId,
              tool: DESK_SEND_MESSAGE_TOOL,
              runId,
              status: "done",
              output,
              createdAt: now,
            })
            .onConflictDoNothing({ target: effectKeys.key })
            .returning({ key: effectKeys.key });
    if (!claimed) {
      const winner = await readEffectState(tx, input.workspaceId, storageKey);
      if (winner?.kind === "blocked") return blockedTx(winner);
      if (winner?.kind === "done") return sentDup(winner);
      if (winner?.kind === "pending") return pendingRes(winner);
      return deniedTx("effect_key_payload_conflict", "rule_of_two", decision.flags, meta);
    }

    const approvedBy = input.approval?.approverUserId ?? null;
    await insertGovernedOutboundInTx(tx, {
      id: msgId,
      workspaceId: input.workspaceId,
      conversationId: conv.id,
      bridgeId: bridge.id,
      destinationEpoch: conv.destinationEpoch,
      senderType: input.origin === "process" ? "system" : "agent",
      senderId: approvedBy,
      senderName: input.senderName ?? null,
      body,
      attachmentsJson: attachments,
      authorizedByUserId: approvedBy,
      runId,
      deliveryPayloadJson: {
        expectedVersion: bridge.version,
        ...(input.origin === "customer" ? { expectedAutomationGeneration: conv.automationGeneration } : {}),
        target: resolvedTarget.target,
        isGroup: resolvedTarget.isGroup,
        isAutoReply: input.origin === "customer" && !approvedBy,
        ...(approvedBy ? { authorizedByUserId: approvedBy } : {}),
      },
      createdAt: now,
      updatedAt: now,
    });
    await tx
      .update(convs)
      .set({
        lastMessageAt: now,
        lastMessagePreview: (body || "[attachment]").slice(0, 160),
        updatedAt: now,
      })
      .where(and(eq(convs.id, conv.id), eq(convs.workspaceId, input.workspaceId)));
    return {
      kind: "sent",
      deduplicated: false,
      messageId: msgId,
      payloadHash: currentHash,
      flags: decision.flags,
      conversationId: conv.id,
      bridgeId: bridge.id,
    };
  });

  if (txResult.kind === "denied") {
    let notifiedHuman = false;
    if (!txResult.alreadyBlocked && input.origin === "process" && txResult.conversationExists) {
      try {
        let visSectorId: string | null = txResult.sectorId;
        if (input.originSectorId !== undefined) {
          visSectorId = input.originSectorId;
        } else if (input.processRunId) {
          const [runRow] = await deps.db
            .select({ sectorId: processRuns.sectorId })
            .from(processRuns)
            .where(
              and(eq(processRuns.workspaceId, input.workspaceId), eq(processRuns.id, input.processRunId)),
            )
            .limit(1);
          visSectorId = runRow?.sectorId ?? null;
        } else if (
          txResult.reason === "binding_revision_mismatch" ||
          txResult.reason === "bridge_sector_changed" ||
          txResult.reason === "bridge_mismatch"
        ) {
          visSectorId = null;
        }
        const recipients = await notifyDeskEffectBlocked(deps, {
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          bridgeId: txResult.bridgeId ?? "",
          sectorId: visSectorId,
          effectKey,
          reason: txResult.reason,
          summary: `${txResult.reason}: ${body}`,
          contactLabel: txResult.contactLabel,
        });
        notifiedHuman = recipients.length > 0;
      } catch (err) {
        log.warn("desk.notify_failed", {
          kind: "desk_effect_blocked",
          conversationId: input.conversationId,
          effectKey,
          err,
        });
      }
    }
    return {
      kind: "denied",
      reason: txResult.reason,
      gateReason: txResult.gateReason,
      flags: txResult.flags,
      effect: "K2",
      notifiedHuman,
    };
  }
  if (txResult.kind === "existing_pending" || txResult.kind === "needs_approval") {
    const recovery = {
      storageKey,
      effectKey,
      origin: input.origin,
      body,
      attachments,
      conversationId: txResult.conversationId,
      bridgeId: txResult.bridgeId,
      sectorId: txResult.sectorId,
      contactLabel: txResult.contactLabel,
      destination: txResult.destination,
      payload: txResult.payload,
      processRunId: input.processRunId ?? null,
      turnId: input.turnId ?? null,
      intentId: input.intentId ?? null,
    };
    return txResult.kind === "existing_pending"
      ? resolvePendingOutcome(deps, input.workspaceId, effectKey, txResult.pending, recovery)
      : queueOrRecoverPendingApproval(deps, {
          workspaceId: input.workspaceId,
          effectKey,
          recovery,
          gate: {
            payloadHash: txResult.decision.payloadHash,
            flags: txResult.decision.flags,
            reason: txResult.decision.reason,
            preview: txResult.decision.preview,
          },
        });
  }
  if (!txResult.deduplicated) {
    const base = { conversationId: txResult.conversationId, bridgeId: txResult.bridgeId };
    await emitDeskConversationEvent(deps, input.workspaceId, {
      type: "desk.message_created",
      messageId: txResult.messageId,
      ...base,
    });
    await emitDeskConversationEvent(deps, input.workspaceId, { type: "desk.conversation_updated", ...base });
    await (opts?.dispatch ?? dispatchDeskOutboundMessage)(deps, txResult.messageId);
  }
  return {
    kind: "sent",
    deduplicated: txResult.deduplicated,
    messageId: txResult.messageId,
    effectKey,
    payloadHash: txResult.payloadHash,
    flags: txResult.flags,
    effect: "K2",
  };
}

export async function approveDeskSendEffect(
  deps: AppDeps,
  input: {
    workspaceId: string;
    decisionId: string;
    approverUserId: string;
    approvedHash: string;
    bodyOverride?: string;
    attachmentsOverride?: T.DeskAttachment[];
  },
  opts?: SendDeskMessageEffectOpts,
): Promise<SendDeskMessageEffectResult> {
  if (!input.decisionId.trim() || !input.approverUserId.trim()) {
    return denyResult("approval_not_approved", ["A", "B", "C"]);
  }
  const [row] = await deps.db
    .select()
    .from(decisionItems)
    .where(and(eq(decisionItems.id, input.decisionId), eq(decisionItems.workspaceId, input.workspaceId)))
    .limit(1);
  if (!row) throw notFound("Decision not found");
  if (
    row.subjectKind !== "desk_conversation" ||
    typeof row.subjectId !== "string" ||
    !row.subjectId.trim() ||
    row.payload.tool !== DESK_SEND_MESSAGE_TOOL
  ) {
    throw badRequest("Decision is not a desk effect approval");
  }
  const p = row.payload;
  const conversationId = str(p.conversationId)?.trim() || row.subjectId;
  const origin: DeskSendOrigin = p.origin === "process" ? "process" : "customer";
  const effectKey = str(p.effectKey) ?? "";
  const bodyRaw = input.bodyOverride ?? str(p.body) ?? "";
  if (bodyRaw.includes("\0")) throw badRequest("Message body must not contain NUL bytes");
  const body = bodyRaw.trim();
  const attachments =
    input.attachmentsOverride ?? (Array.isArray(p.attachments) ? (p.attachments as T.DeskAttachment[]) : []);
  if (!body && attachments.length === 0) throw badRequest("Message body or attachments required");
  const session = new DeskRiskSession({ origin, conversationId, untrusted: true });
  if (Array.isArray(p.flags) && p.flags.includes("B")) session.raisePrivate("approved_effect_context");
  const effectInput: SendDeskMessageEffectInput = {
    workspaceId: input.workspaceId,
    conversationId,
    effectKey,
    origin,
    body,
    attachments,
    risk: session,
    expectedBridgeId: str(p.bridgeId),
    expectedDestinationEpoch: intVal(p.destinationEpoch),
    expectedBindingRevision: intVal(p.bindingRevision),
    expectedExternalKey: str(p.externalKey),
    processRunId: str(p.processRunId) ?? null,
    intentId: str(p.intentId) ?? null,
    approval: {
      decisionId: input.decisionId,
      approvedHash: input.approvedHash,
      approverUserId: input.approverUserId,
    },
  };
  const storedFlags: RiskFlag[] = Array.isArray(p.flags)
    ? p.flags.filter((f): f is RiskFlag => f === "A" || f === "B" || f === "C")
    : gateFlags(buildEffectiveRunRisk(effectInput));
  const storedPayloadHash = str(p.payloadHash);
  if (!storedPayloadHash || storedPayloadHash !== input.approvedHash) {
    return denyResult("approval_payload_mismatch", storedFlags);
  }
  const alreadyApproved = row.status === "resolved" && row.resolution?.choice === "approve";
  const replayAllowed = alreadyApproved && row.resolvedBy === input.approverUserId;
  if (row.status !== "pending" && !replayAllowed) {
    return denyResult("approval_not_approved", storedFlags);
  }
  const storageKey = deskEffectStorageKey(input.workspaceId, conversationId, effectKey);
  const runRisk = buildEffectiveRunRisk(effectInput);
  const preflight = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const ctx = await loadAuthorizedSendContext(
      tx,
      effectInput,
      runRisk,
      storageKey,
      effectKey.trim(),
      body,
      attachments,
      "share",
    );
    if (!ctx.ok) {
      return {
        ok: false as const,
        reason: ctx.result.reason,
        gateReason: ctx.result.gateReason,
        flags: ctx.result.flags,
        conversationExists: ctx.result.conversationExists,
      };
    }
    if (ctx.decision.kind === "deny") {
      return {
        ok: false as const,
        reason: ctx.decision.reason,
        gateReason: ctx.decision.reason,
        flags: ctx.decision.flags,
        conversationExists: ctx.meta.conversationExists,
      };
    }
    const gateReason: T.GateReason = ctx.decision.kind === "ask" ? ctx.decision.reason : "rule_of_two";
    if (!approvalMatches(input.approvedHash, DESK_SEND_MESSAGE_TOOL, ctx.payload)) {
      return {
        ok: false as const,
        reason: "approval_payload_mismatch",
        gateReason,
        flags: ctx.decision.flags,
        conversationExists: ctx.meta.conversationExists,
      };
    }
    if (
      !(await canApproveInTx(
        tx,
        input.workspaceId,
        input.approverUserId,
        ctx.conv,
        ctx.bridge,
        ctx.lockedSectorId,
      ))
    ) {
      return {
        ok: false as const,
        reason: "approver_not_authorized",
        gateReason,
        flags: ctx.decision.flags,
        conversationExists: ctx.meta.conversationExists,
      };
    }
    return { ok: true as const };
  });
  const blockArgs = {
    workspaceId: input.workspaceId,
    storageKey,
    conversationId,
    bridgeId: str(p.bridgeId) ?? null,
    sectorId: row.sectorId,
    effectKey: effectKey.trim(),
    decisionId: input.decisionId,
    payloadHash: storedPayloadHash,
    body,
  };
  if (!preflight.ok) {
    const denied: Extract<SendDeskMessageEffectResult, { kind: "denied" }> = {
      kind: "denied",
      reason: preflight.reason,
      gateReason: preflight.gateReason,
      flags: preflight.flags,
      effect: "K2",
      notifiedHuman: false,
    };
    return alreadyApproved
      ? finalizeBlockedApprovedEffect(deps, {
          ...blockArgs,
          denied,
          conversationExists: preflight.conversationExists,
        })
      : denied;
  }
  const transition = await transitionEffectApprovalDecision(deps, {
    workspaceId: input.workspaceId,
    decisionId: input.decisionId,
    approverUserId: input.approverUserId,
    conversationId,
    storedPayloadHash,
    bridgeId: str(p.bridgeId) ?? null,
    destinationEpoch: intVal(p.destinationEpoch) ?? null,
  });
  if (!transition.ok) return denyResult("approval_not_approved", storedFlags);
  if (transition.transitioned) {
    await decisionChanged(deps, input.workspaceId, {
      decisionId: input.decisionId,
      sectorId: transition.sectorId,
    }).catch((err) =>
      log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: input.decisionId, err }),
    );
  }
  const result = await sendDeskMessageWithEffect(deps, effectInput, opts);
  return result.kind === "denied"
    ? finalizeBlockedApprovedEffect(deps, { ...blockArgs, denied: result })
    : result;
}

export async function deliverDeskIntentProcessReturn(
  deps: AppDeps,
  input: {
    intent: DeskIntentRow;
    processRunId: string;
    output: Record<string, unknown> | null | undefined;
    eventPayload?: Record<string, unknown> | null;
  },
  opts?: SendDeskMessageEffectOpts,
): Promise<SendDeskMessageEffectResult | null> {
  const steps = await deps.db
    .select({
      id: processRunSteps.id,
      stepId: processRunSteps.stepId,
      kind: processRunSteps.kind,
      status: processRunSteps.status,
      output: processRunSteps.output,
      finishedAt: processRunSteps.finishedAt,
    })
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.workspaceId, input.intent.workspaceId),
        eq(processRunSteps.runId, input.processRunId),
      ),
    )
    .orderBy(asc(processRunSteps.finishedAt), asc(processRunSteps.id));
  const stepOrder = steps.filter((s) => s.status === "succeeded").map((s) => s.stepId);
  const body = extractProcessReturnMessage(
    input.output,
    input.eventPayload,
    steps.length > 0 ? stepOrder : undefined,
  );
  if (!body) return null;
  const risk = new DeskRiskSession({
    origin: "process",
    conversationId: input.intent.conversationId,
    untrusted: true,
    sourceLabel: `desk:intent:${input.intent.id}`,
  });
  for (const step of steps) {
    if (step.status === "skipped") continue;
    if (
      step.kind === "query_base" ||
      step.kind === "agent_task" ||
      step.kind === "fan_out" ||
      readStepRisk(step.output)?.readPrivate === true
    ) {
      risk.recordSource({ kind: "process_step_private", resourceId: `${step.kind}:${step.stepId}` });
    }
  }
  if (readStepRisk(input.output)?.readPrivate === true) {
    risk.recordSource({ kind: "process_step_private", resourceId: "process_output" });
  }
  return sendDeskMessageWithEffect(
    deps,
    {
      workspaceId: input.intent.workspaceId,
      conversationId: input.intent.conversationId,
      effectKey: deskIntentReturnEffectKey(input.intent.id),
      origin: "process",
      body,
      risk,
      expectedBridgeId: input.intent.bridgeId,
      expectedDestinationEpoch: input.intent.destinationEpoch,
      expectedBindingRevision: input.intent.bindingRevision,
      processRunId: input.processRunId,
      originSectorId: input.intent.sectorId,
      intentId: input.intent.id,
    },
    opts,
  );
}
