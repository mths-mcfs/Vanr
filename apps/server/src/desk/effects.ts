import type * as T from "@vanr/contract";
import { approvalMatches, type Destination, payloadHash } from "@vanr/core/effects";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { enqueueDecision } from "../decisions/service";
import { badRequest, conflict, notFound } from "../http";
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
  denyUnauthorized,
  deskEffectStorageKey,
  deskIntentReturnEffectKey,
  destMismatch,
  evaluateDeskSendGate,
  extractProcessReturnMessage,
  gateFlags,
  intVal,
  loadApprovalCheck,
  readDoneEffect,
  type SendDeskMessageEffectInput,
  type SendDeskMessageEffectOpts,
  type SendDeskMessageEffectResult,
  settlePendingDecision,
  str,
  type TxResult,
} from "./effects-policy";
import type { DeskIntentRow } from "./intents";
import { notifyDeskEffectApproval, notifyDeskEffectBlocked } from "./notify";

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
  const preDone = await readDoneEffect(deps.db, input.workspaceId, storageKey);
  if (preDone) {
    if (input.approval?.decisionId && preDone.payloadHash === input.approval.approvedHash) {
      const check = await loadApprovalCheck(deps, input);
      if (check.ok && check.wasPending) {
        await settlePendingDecision(deps, input.workspaceId, input.approval, true);
      }
    }
    return {
      kind: "sent",
      deduplicated: true,
      messageId: preDone.messageId,
      effectKey,
      payloadHash: preDone.payloadHash,
      flags: preDone.flags ?? gateFlags(runRisk),
      effect: "K2",
    };
  }

  const approvalCheck = await loadApprovalCheck(deps, input);
  if (!approvalCheck.ok) {
    return {
      kind: "denied",
      reason: "approval_not_approved",
      gateReason: "rule_of_two",
      flags: gateFlags(runRisk),
      effect: "K2",
      notifiedHuman: false,
    };
  }
  const approvalWasPending = approvalCheck.wasPending;

  const txResult: TxResult = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await lockWorkspaceKeyShare(tx, input.workspaceId);
    const existingTop = await readDoneEffect(tx, input.workspaceId, storageKey);
    if (existingTop) {
      return {
        kind: "sent",
        deduplicated: true,
        messageId: existingTop.messageId,
        payloadHash: existingTop.payloadHash,
        flags: existingTop.flags ?? gateFlags(runRisk),
        conversationId: input.conversationId,
        bridgeId: input.expectedBridgeId ?? "",
      };
    }

    const deny = (reason: string, meta: DenyMeta) =>
      denyUnauthorized(input, runRisk, effectKey, body, attachments, reason, meta);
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
    const [conv] = await tx
      .select()
      .from(convs)
      .where(and(eq(convs.workspaceId, input.workspaceId), eq(convs.id, input.conversationId)))
      .limit(1)
      .for("no key update");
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
    if (decision.kind === "deny") {
      return {
        kind: "denied",
        reason: decision.reason,
        gateReason: decision.reason,
        flags: decision.flags,
        ...meta,
      };
    }
    if (decision.kind === "ask" && !input.approval) {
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
      if (!approvalMatches(input.approval.approvedHash, DESK_SEND_MESSAGE_TOOL, payload)) {
        return {
          kind: "denied",
          reason: "approval_payload_mismatch",
          gateReason,
          flags: decision.flags,
          ...meta,
        };
      }
      if (input.approval.decisionId) {
        const liveApproval = await loadApprovalCheck(deps, input, { db: tx, lock: "share" });
        if (!liveApproval.ok) {
          return {
            kind: "denied",
            reason: "approval_not_approved",
            gateReason,
            flags: decision.flags,
            ...meta,
          };
        }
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
        return {
          kind: "denied",
          reason: "approver_not_authorized",
          gateReason,
          flags: decision.flags,
          ...meta,
        };
      }
    }

    const msgId = newId("ems");
    const currentHash =
      decision.kind === "ask" ? decision.payloadHash : payloadHash(DESK_SEND_MESSAGE_TOOL, payload);
    const now = deps.now();
    const [claimed] = await tx
      .insert(effectKeys)
      .values({
        key: storageKey,
        workspaceId: input.workspaceId,
        tool: DESK_SEND_MESSAGE_TOOL,
        runId: input.processRunId ?? input.turnId ?? null,
        status: "done",
        output: {
          content: JSON.stringify({ messageId: msgId, payloadHash: currentHash, flags: decision.flags }),
          isError: false,
        },
        createdAt: now,
      })
      .onConflictDoNothing({ target: effectKeys.key })
      .returning({ key: effectKeys.key });
    if (!claimed) {
      const winner = await readDoneEffect(tx, input.workspaceId, storageKey);
      if (!winner) throw conflict("effect.key_conflict", "Effect key already exists");
      return {
        kind: "sent",
        deduplicated: true,
        messageId: winner.messageId,
        payloadHash: winner.payloadHash,
        flags: winner.flags ?? decision.flags,
        conversationId: conv.id,
        bridgeId: bridge.id,
      };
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
      runId: input.processRunId ?? input.turnId ?? null,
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
    if (input.origin === "process" && txResult.conversationExists) {
      try {
        const recipients = await notifyDeskEffectBlocked(deps, {
          workspaceId: input.workspaceId,
          conversationId: input.conversationId,
          bridgeId: txResult.bridgeId ?? "",
          ...(txResult.sectorId !== null ? { sectorId: txResult.sectorId } : {}),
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

  if (txResult.kind === "needs_approval") {
    let validProcessRunId: string | null = null;
    if (txResult.sectorId !== null && input.processRunId) {
      const [run] = await deps.db
        .select({ id: processRuns.id })
        .from(processRuns)
        .where(
          and(
            eq(processRuns.workspaceId, input.workspaceId),
            eq(processRuns.id, input.processRunId),
            eq(processRuns.sectorId, txResult.sectorId),
          ),
        )
        .limit(1);
      if (run) validProcessRunId = run.id;
    }
    const summary = txResult.decision.preview.body ?? body.slice(0, 500);
    const { row, queued } = await enqueueDecision(deps.db, {
      workspaceId: input.workspaceId,
      kind: "desk_handoff",
      title: txResult.decision.preview.title,
      summary,
      sectorId: txResult.sectorId,
      processRunId: validProcessRunId,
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
        origin: input.origin,
        conversationId: txResult.conversationId,
        bridgeId: txResult.bridgeId,
        destinationEpoch: txResult.payload.destinationEpoch,
        bindingRevision: txResult.payload.bindingRevision,
        externalKey: txResult.payload.externalKey,
        target: txResult.payload.target,
        body,
        attachments,
        intentId: input.intentId ?? null,
        processRunId: input.processRunId ?? null,
      },
    });
    await decisionChanged(deps, input.workspaceId, { decisionId: row.id, sectorId: row.sectorId }).catch(
      (err) => log.warn("realtime.signal_failed", { type: "decision.updated", decisionId: row.id, err }),
    );
    await notifyDeskEffectApproval(deps, {
      workspaceId: input.workspaceId,
      conversationId: txResult.conversationId,
      bridgeId: txResult.bridgeId,
      sectorId: txResult.sectorId,
      decisionId: row.id,
      effectKey,
      reason: txResult.decision.reason,
      summary,
      contactLabel: txResult.contactLabel,
    }).catch((err) =>
      log.warn("desk.notify_failed", {
        kind: "desk_effect_approval",
        conversationId: txResult.conversationId,
        decisionId: row.id,
        err,
      }),
    );
    return {
      kind: "approval_required",
      decisionId: row.id,
      queued,
      effectKey,
      payloadHash: txResult.decision.payloadHash,
      reason: txResult.decision.reason,
      flags: txResult.decision.flags,
      effect: txResult.decision.effect,
      preview: txResult.decision.preview,
    };
  }

  if (input.approval && approvalWasPending) {
    await settlePendingDecision(deps, input.workspaceId, input.approval, true);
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
  const session = new DeskRiskSession({ origin, conversationId, untrusted: true });
  if (Array.isArray(p.flags) && p.flags.includes("B")) session.raisePrivate("approved_effect_context");
  return sendDeskMessageWithEffect(
    deps,
    {
      workspaceId: input.workspaceId,
      conversationId,
      effectKey: str(p.effectKey) ?? "",
      origin,
      body: input.bodyOverride ?? str(p.body) ?? "",
      attachments:
        input.attachmentsOverride ??
        (Array.isArray(p.attachments) ? (p.attachments as T.DeskAttachment[]) : []),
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
    },
    opts,
  );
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
  const body = extractProcessReturnMessage(input.output, input.eventPayload);
  if (!body) return null;
  const risk = new DeskRiskSession({
    origin: "process",
    conversationId: input.intent.conversationId,
    untrusted: true,
    sourceLabel: `desk:intent:${input.intent.id}`,
  });
  const steps = await deps.db
    .select({ stepId: processRunSteps.stepId, output: processRunSteps.output })
    .from(processRunSteps)
    .where(
      and(
        eq(processRunSteps.workspaceId, input.intent.workspaceId),
        eq(processRunSteps.runId, input.processRunId),
      ),
    );
  for (const step of steps) {
    if (readStepRisk(step.output)?.readPrivate === true) {
      risk.recordSource({ kind: "process_step_private", resourceId: step.stepId });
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
      intentId: input.intent.id,
    },
    opts,
  );
}
