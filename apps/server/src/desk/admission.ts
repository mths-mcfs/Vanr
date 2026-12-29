import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  checkOpenDailyContactCapInTx,
  checkOpenSenderRateLimit,
  evaluateAudienceGate,
} from "../integrations/desk-audience";
import { sectorStopped } from "../sectors";
import { persistInboundConversationMessage } from "./delivery";
import { type DeskTurnRow, upsertEligibleDeskTurnInTx } from "./turns";

const { externalBridges: bridges, externalConversations: convs, externalMessages: msgs, sectors } = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

export type DeskInboundAdmissionStatus = NonNullable<MsgRow["admissionStatus"]>;

export interface DeskInboundAdmissionDecision {
  admissionStatus: DeskInboundAdmissionStatus;
  mediaAllowed: boolean;
  reason: string | null;
}

export type PersistedInboundAdmission =
  | { kind: "duplicate"; cid: string; mid?: string }
  | {
      kind: "created";
      bridge: BridgeRow;
      conv: ConvRow;
      msg: MsgRow;
      admissionStatus: DeskInboundAdmissionStatus;
      mediaAllowed: boolean;
      reason: string | null;
      turn: DeskTurnRow | null;
      turnAction: "created" | "coalesced" | "queued_behind_running" | "resumed_config" | null;
      shouldAbortInFlight: boolean;
    };

const autoReplyEnabledOn = (b: Pick<BridgeRow, "autoReplyEnabled">, c: Pick<ConvRow, "autoReplyOverride">) =>
  c.autoReplyOverride === "on" || (c.autoReplyOverride === "inherit" && b.autoReplyEnabled);

const bridgeAutoReplies = (b: Pick<BridgeRow, "sectorId" | "enabled">) => b.enabled && b.sectorId !== null;

const resolveQuietMs = (b: Pick<BridgeRow, "deskConfig">) =>
  Math.min(Math.max(Math.trunc(b.deskConfig.debounceMs ?? 1_500), 0), 60_000);

export async function evaluateInboundAdmissionInTx(
  tx: Db,
  deps: Pick<AppDeps, "now" | "rateLimitStore">,
  input: {
    bridge: BridgeRow;
    conv: ConvRow;
    target: string;
    isGroup: boolean;
    hasMedia: boolean;
    now: Date;
    requireSenderAuth?: boolean;
    senderAuthenticated?: boolean;
    precheckedRateLimit?: { ok: true } | { ok: false; reason: "sender_rate_limited" };
    expectedAutomationGeneration?: number | null;
  },
): Promise<DeskInboundAdmissionDecision> {
  const { bridge, conv, target, isGroup, hasMedia } = input;
  if (input.requireSenderAuth && !input.senderAuthenticated) {
    return {
      admissionStatus: "unauthenticated",
      mediaAllowed: false,
      reason: "sender_unauthenticated",
    };
  }
  const gate = evaluateAudienceGate(bridge, target, isGroup);
  if (!gate.ok) {
    const admissionStatus: DeskInboundAdmissionStatus =
      gate.reason === "sender_blocked" ? "blocked" : gate.reason === "invalid_sender" ? "ignored" : "manual";
    return { admissionStatus, mediaAllowed: false, reason: gate.reason };
  }

  if (
    input.expectedAutomationGeneration !== undefined &&
    input.expectedAutomationGeneration !== null &&
    conv.automationGeneration !== input.expectedAutomationGeneration
  ) {
    return { admissionStatus: "manual", mediaAllowed: false, reason: "turn_canceled" };
  }

  const wantsAutoReply = bridgeAutoReplies(bridge) && autoReplyEnabledOn(bridge, conv);
  if (bridge.audienceMode === "open" && (wantsAutoReply || hasMedia)) {
    const cap = await checkOpenDailyContactCapInTx(tx, bridge, conv, input.now);
    if (!cap.ok) {
      return { admissionStatus: "rate_limited", mediaAllowed: false, reason: cap.reason };
    }
    const rate =
      input.precheckedRateLimit ??
      (await checkOpenSenderRateLimit(deps, bridge, target, {
        preserveCase: bridge.provider === "plugin_adapter",
        take: true,
      }));
    if (!rate.ok) {
      return { admissionStatus: "rate_limited", mediaAllowed: false, reason: rate.reason };
    }
  }

  if (!wantsAutoReply || !bridge.sectorId) {
    return { admissionStatus: "manual", mediaAllowed: true, reason: "auto_reply_disabled" };
  }

  const [sector] = await tx
    .select({ status: sectors.status, archivedAt: sectors.archivedAt })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, bridge.workspaceId), eq(sectors.id, bridge.sectorId)));
  if (!sector || sectorStopped(sector)) {
    return { admissionStatus: "manual", mediaAllowed: true, reason: "sector_paused" };
  }

  return { admissionStatus: "eligible", mediaAllowed: true, reason: null };
}

export async function persistAndAdmitInboundMessage(
  tx: Db,
  deps: Pick<AppDeps, "now" | "rateLimitStore">,
  input: {
    bridge: BridgeRow;
    externalMessageId: string;
    existingConversationId?: string | null;
    externalKey: string;
    contactHandle: string;
    contactName: string | null;
    subject?: string | null;
    body: string;
    preview: string;
    attachments: T.DeskAttachment[];
    meta: T.DeskUntrustedMeta;
    target: string;
    isGroup: boolean;
    requireSenderAuth?: boolean;
    senderAuthenticated?: boolean;
    precheckedRateLimit?: { ok: true } | { ok: false; reason: "sender_rate_limited" };
    expectedAutomationGeneration?: number | null;
    now: Date;
  },
): Promise<PersistedInboundAdmission> {
  const persisted = await persistInboundConversationMessage(tx, {
    bridge: input.bridge,
    externalMessageId: input.externalMessageId,
    existingConversationId: input.existingConversationId,
    externalKey: input.externalKey,
    contactHandle: input.contactHandle,
    contactName: input.contactName,
    subject: input.subject,
    body: input.body,
    preview: input.preview,
    attachments: input.attachments,
    meta: input.meta,
    admissionStatus: "pending",
    now: input.now,
  });
  if (persisted.kind === "duplicate") return persisted;

  const decision = await evaluateInboundAdmissionInTx(tx, deps, {
    bridge: input.bridge,
    conv: persisted.conv,
    target: input.target,
    isGroup: input.isGroup,
    hasMedia: persisted.msg.attachmentsJson.length > 0,
    now: input.now,
    requireSenderAuth: input.requireSenderAuth,
    senderAuthenticated: input.senderAuthenticated,
    precheckedRateLimit: input.precheckedRateLimit,
    expectedAutomationGeneration: input.expectedAutomationGeneration,
  });

  const [updatedMsg] = await tx
    .update(msgs)
    .set({ admissionStatus: decision.admissionStatus })
    .where(eq(msgs.id, persisted.msg.id))
    .returning();
  const msg = updatedMsg ?? { ...persisted.msg, admissionStatus: decision.admissionStatus };

  let turn: DeskTurnRow | null = null;
  let turnAction: "created" | "coalesced" | "queued_behind_running" | "resumed_config" | null = null;
  let shouldAbortInFlight = false;

  if (decision.admissionStatus === "eligible" && input.bridge.sectorId && msg.inboundSeq !== null) {
    const queued = await upsertEligibleDeskTurnInTx(tx, {
      workspaceId: input.bridge.workspaceId,
      sectorId: input.bridge.sectorId,
      bridgeId: input.bridge.id,
      conversationId: persisted.conv.id,
      destinationEpoch: input.bridge.destinationEpoch,
      bindingRevision: input.bridge.version,
      automationGeneration: persisted.conv.automationGeneration,
      inboundSeq: msg.inboundSeq,
      quietMs: resolveQuietMs(input.bridge),
    });
    turn = queued.turn;
    turnAction = queued.action;
    shouldAbortInFlight = queued.shouldAbortInFlight;
  }

  return {
    kind: "created",
    bridge: input.bridge,
    conv: persisted.conv,
    msg,
    admissionStatus: decision.admissionStatus,
    mediaAllowed: decision.mediaAllowed,
    reason: decision.reason,
    turn,
    turnAction,
    shouldAbortInFlight,
  };
}
