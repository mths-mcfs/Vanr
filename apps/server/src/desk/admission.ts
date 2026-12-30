import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { AppDeps } from "../context";
import { HttpError } from "../http";
import {
  checkOpenDailyContactCapInTx,
  checkOpenSenderRateLimit,
  evaluateAudienceGate,
  resolveOpenPolicy,
  takeOpenSenderRateLimitWithCount,
} from "../integrations/desk-audience";
import type { DeskTurnHooks } from "../integrations/desk-compiler";
import { hasPendingDeskMedia } from "../integrations/desk-inbound-media-helpers";
import { requireActiveDeskPlugin } from "../plugins/desk-adapter";
import { sectorStopped } from "../sectors";
import {
  InboundDuplicateRollbackError,
  lookupDuplicateInbound,
  persistInboundConversationMessage,
} from "./delivery";
import { targetFromConversation, withLockedBridgeShare } from "./inbound-persist";

export { withLockedBridgeShare };

import { resolveDeskAutoReplyDeadlineMs } from "./context";
import {
  type DeskPauseNotificationTask,
  hasExpiredHumanReplyPauseInTx,
  maybeLazyResumeExpiredHumanReplyInTx,
} from "./escalation";
import { notifyDeskHandoff } from "./notify";
import {
  type DeskTurnRow,
  getDefaultDeskTurnHooks,
  getDeskTurnLimits,
  upsertEligibleDeskTurnInTx,
} from "./turns";

const {
  deskTurns,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  sectors,
} = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

export type DeskInboundAdmissionStatus = NonNullable<MsgRow["admissionStatus"]>;

export interface DeskInboundAdmissionDecision {
  admissionStatus: DeskInboundAdmissionStatus;
  mediaAllowed: boolean;
  reason: string | null;
}

export interface PendingRateLimitAdmission {
  kind: "needs_rate_limit";
  bridge: BridgeRow;
  conv: ConvRow;
  msg: MsgRow;
  target: string;
  isGroup: boolean;
  expectedAutomationGeneration: number;
  autoReplyEligibleAtReceipt: boolean;
  lazyResumeEligibleAtReceipt: boolean;
  claimToken: string;
}

export type PersistedInboundAdmission =
  | { kind: "duplicate"; cid: string; mid?: string }
  | PendingRateLimitAdmission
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
      nudgeExistingTurn: boolean;
      ttlPendingAlert?: DeskPauseNotificationTask | null;
    };

export type OpenRateLimitVerdict =
  | { ok: true; count?: number }
  | { ok: false; reason: "sender_rate_limited"; count?: number };

const autoReplyEnabledOn = (b: Pick<BridgeRow, "autoReplyEnabled">, c: Pick<ConvRow, "autoReplyOverride">) =>
  c.autoReplyOverride === "on" || (c.autoReplyOverride === "inherit" && b.autoReplyEnabled);

const bridgeAutoReplies = (b: Pick<BridgeRow, "sectorId" | "enabled">) => b.enabled && b.sectorId !== null;

const resolveQuietMs = (b: Pick<BridgeRow, "deskConfig">) =>
  Math.min(Math.max(Math.trunc(b.deskConfig.debounceMs ?? 1_500), 0), 60_000);

const PENDING_RECOVERY_AGE_MS = 10_000;
const PENDING_RECOVERY_LIMIT = 50;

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
    precheckedRateLimit?: OpenRateLimitVerdict;
    expectedAutomationGeneration?: number | null;
    autoReplyEligibleAtReceipt?: boolean;
    lazyResumeEligibleAtReceipt?: boolean;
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

  const effectiveConvForAutoReply = input.lazyResumeEligibleAtReceipt
    ? { autoReplyOverride: "inherit" as const }
    : conv;
  const wantsAutoReply =
    input.autoReplyEligibleAtReceipt !== false &&
    bridgeAutoReplies(bridge) &&
    autoReplyEnabledOn(bridge, effectiveConvForAutoReply);
  if (bridge.audienceMode === "open" && (wantsAutoReply || hasMedia)) {
    const rate =
      input.precheckedRateLimit ??
      (await checkOpenSenderRateLimit(deps, bridge, target, {
        preserveCase: bridge.provider === "plugin_adapter",
        take: true,
      }));
    const liveMax = resolveOpenPolicy(bridge.deskConfig).maxMessagesPerContactPerMin;
    const count = "count" in rate && typeof rate.count === "number" ? rate.count : undefined;
    if (!rate.ok || (count !== undefined && count > liveMax)) {
      return { admissionStatus: "rate_limited", mediaAllowed: false, reason: "sender_rate_limited" };
    }
    const cap = await checkOpenDailyContactCapInTx(tx, bridge, conv, input.now);
    if (!cap.ok) {
      return { admissionStatus: "rate_limited", mediaAllowed: false, reason: cap.reason };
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

async function hasPendingTurnForConvInTx(tx: Db, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: deskTurns.id })
    .from(deskTurns)
    .where(
      and(
        eq(deskTurns.conversationId, conversationId),
        inArray(deskTurns.status, ["pending", "waiting_provider"]),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function markPendingAdmissionTerminalInTx(
  tx: Db,
  messageId: string,
  admissionStatus: Exclude<DeskInboundAdmissionStatus, "pending" | "eligible">,
  claimToken?: string,
): Promise<{ updated: boolean; nudgeExistingTurn: boolean }> {
  const [updated] = await tx
    .update(msgs)
    .set({
      admissionStatus,
      deliveryClaimToken: null,
      deliveryClaimedAt: null,
      deliveryPayloadJson: null,
    })
    .where(
      and(
        eq(msgs.id, messageId),
        eq(msgs.admissionStatus, "pending"),
        claimToken ? eq(msgs.deliveryClaimToken, claimToken) : undefined,
      ),
    )
    .returning({ id: msgs.id, conversationId: msgs.conversationId });
  if (!updated) return { updated: false, nudgeExistingTurn: false };
  return {
    updated: true,
    nudgeExistingTurn: await hasPendingTurnForConvInTx(tx, updated.conversationId),
  };
}

export async function finalizePendingAdmissionInTx(
  tx: Db,
  deps: Pick<AppDeps, "now" | "rateLimitStore">,
  input: {
    bridge: BridgeRow;
    conv: ConvRow;
    msg: MsgRow;
    target: string;
    isGroup: boolean;
    requireSenderAuth?: boolean;
    senderAuthenticated?: boolean;
    expectedAutomationGeneration: number;
    autoReplyEligibleAtReceipt?: boolean;
    lazyResumeEligibleAtReceipt?: boolean;
    claimToken?: string;
    rateVerdict?: OpenRateLimitVerdict;
    now: Date;
  },
): Promise<Extract<PersistedInboundAdmission, { kind: "created" }> | null> {
  const pendingCond = and(
    eq(msgs.id, input.msg.id),
    eq(msgs.admissionStatus, "pending"),
    input.claimToken ? eq(msgs.deliveryClaimToken, input.claimToken) : undefined,
  );
  const [pending] = await tx.select({ id: msgs.id }).from(msgs).where(pendingCond).for("update");
  if (!pending) return null;

  let effectiveConv = input.conv;
  let ttlPendingAlert: DeskPauseNotificationTask | null = null;
  const decision = await evaluateInboundAdmissionInTx(tx, deps, {
    bridge: input.bridge,
    conv: effectiveConv,
    target: input.target,
    isGroup: input.isGroup,
    hasMedia: input.msg.attachmentsJson.length > 0,
    now: input.now,
    requireSenderAuth: input.requireSenderAuth,
    senderAuthenticated: input.senderAuthenticated,
    precheckedRateLimit: input.rateVerdict,
    expectedAutomationGeneration: input.expectedAutomationGeneration,
    autoReplyEligibleAtReceipt: input.autoReplyEligibleAtReceipt,
    lazyResumeEligibleAtReceipt: input.lazyResumeEligibleAtReceipt,
  });
  if (decision.admissionStatus === "eligible" && input.lazyResumeEligibleAtReceipt) {
    const resumed = await maybeLazyResumeExpiredHumanReplyInTx(tx, effectiveConv, {
      excludeMessageId: input.msg.id,
      sectorId: input.bridge.sectorId,
    });
    effectiveConv = resumed.conv;
    ttlPendingAlert = resumed.ttlPendingAlert;
  }
  const [updatedMsg] = await tx
    .update(msgs)
    .set({
      admissionStatus: decision.admissionStatus,
      deliveryClaimToken: null,
      deliveryClaimedAt: null,
      deliveryPayloadJson: null,
    })
    .where(pendingCond)
    .returning();
  if (!updatedMsg) return null;

  let turn: DeskTurnRow | null = null;
  let turnAction: "created" | "coalesced" | "queued_behind_running" | "resumed_config" | null = null;
  let shouldAbortInFlight = false;
  let nudgeExistingTurn = false;
  if (decision.admissionStatus === "eligible" && input.bridge.sectorId && updatedMsg.inboundSeq !== null) {
    const ageMs = Math.max(0, input.now.getTime() - updatedMsg.createdAt.getTime());
    const deadlineMs =
      resolveDeskAutoReplyDeadlineMs(input.bridge, getDeskTurnLimits().autoReplyDeadlineMs) - ageMs;
    const queued = await upsertEligibleDeskTurnInTx(tx, {
      workspaceId: input.bridge.workspaceId,
      sectorId: input.bridge.sectorId,
      bridgeId: input.bridge.id,
      conversationId: effectiveConv.id,
      destinationEpoch: input.bridge.destinationEpoch,
      bindingRevision: input.bridge.version,
      automationGeneration: effectiveConv.automationGeneration,
      inboundSeq: updatedMsg.inboundSeq,
      quietMs: resolveQuietMs(input.bridge),
      deadlineMs,
    });
    turn = queued.turn;
    turnAction = queued.action;
    shouldAbortInFlight = queued.shouldAbortInFlight;
  } else {
    nudgeExistingTurn = await hasPendingTurnForConvInTx(tx, effectiveConv.id);
  }

  return {
    kind: "created",
    bridge: input.bridge,
    conv: effectiveConv,
    msg: updatedMsg,
    admissionStatus: decision.admissionStatus,
    mediaAllowed: decision.mediaAllowed,
    reason: decision.reason,
    turn,
    turnAction,
    shouldAbortInFlight,
    nudgeExistingTurn,
    ttlPendingAlert,
  };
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
    replyToExternalMessageId?: string | null;
    target: string;
    isGroup: boolean;
    requireSenderAuth?: boolean;
    senderAuthenticated?: boolean;
    precheckedRateLimit?: OpenRateLimitVerdict;
    deferOpenRateLimit?: boolean;
    expectedAutomationGeneration?: number | null;
    expectedWebhookSecretHash?: string | null;
    expectedManifestHash?: string | null;
    expectedMailConnectionId?: string | null;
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
    replyToExternalMessageId: input.replyToExternalMessageId,
    now: input.now,
  });
  if (persisted.kind === "duplicate") return persisted;

  const effectiveConv = persisted.conv;
  const hasMedia = persisted.msg.attachmentsJson.length > 0;
  const authOk = !input.requireSenderAuth || Boolean(input.senderAuthenticated);
  const gateOk = evaluateAudienceGate(input.bridge, input.target, input.isGroup).ok;
  const genOk =
    input.expectedAutomationGeneration === undefined ||
    input.expectedAutomationGeneration === null ||
    effectiveConv.automationGeneration === input.expectedAutomationGeneration;
  const lazyResumeEligibleAtReceipt =
    authOk && gateOk && genOk && (await hasExpiredHumanReplyPauseInTx(tx, effectiveConv));
  const wantsAutoReply =
    bridgeAutoReplies(input.bridge) &&
    autoReplyEnabledOn(
      input.bridge,
      lazyResumeEligibleAtReceipt ? { autoReplyOverride: "inherit" } : effectiveConv,
    );
  if (
    input.deferOpenRateLimit &&
    authOk &&
    gateOk &&
    genOk &&
    input.bridge.audienceMode === "open" &&
    (wantsAutoReply || hasMedia)
  ) {
    const claimToken = newId("dac");
    await tx
      .update(msgs)
      .set({
        deliveryClaimToken: claimToken,
        deliveryClaimedAt: input.now,
        deliveryPayloadJson: {
          expectedVersion: input.bridge.version,
          target: input.target,
          isGroup: input.isGroup,
          pendingAdmission: {
            expectedAutomationGeneration: effectiveConv.automationGeneration,
            autoReplyEligibleAtReceipt: wantsAutoReply,
            lazyResumeEligibleAtReceipt,
            webhookSecretHash: input.expectedWebhookSecretHash ?? null,
            expectedManifestHash: input.expectedManifestHash ?? null,
            mailConnectionId: input.expectedMailConnectionId ?? null,
            requireSenderAuth: Boolean(input.requireSenderAuth),
            senderAuthenticated: Boolean(input.senderAuthenticated),
          },
        },
      })
      .where(eq(msgs.id, persisted.msg.id));
    return {
      kind: "needs_rate_limit",
      bridge: input.bridge,
      conv: effectiveConv,
      msg: persisted.msg,
      target: input.target,
      isGroup: input.isGroup,
      expectedAutomationGeneration: effectiveConv.automationGeneration,
      autoReplyEligibleAtReceipt: wantsAutoReply,
      lazyResumeEligibleAtReceipt,
      claimToken,
    };
  }

  const finalized = await finalizePendingAdmissionInTx(tx, deps, {
    bridge: input.bridge,
    conv: effectiveConv,
    msg: persisted.msg,
    target: input.target,
    isGroup: input.isGroup,
    requireSenderAuth: input.requireSenderAuth,
    senderAuthenticated: input.senderAuthenticated,
    expectedAutomationGeneration: input.expectedAutomationGeneration ?? effectiveConv.automationGeneration,
    autoReplyEligibleAtReceipt: wantsAutoReply,
    lazyResumeEligibleAtReceipt,
    rateVerdict: input.precheckedRateLimit,
    now: input.now,
  });
  if (!finalized) throw new Error("Failed to finalize inbound admission");
  return finalized;
}

export async function recoverPendingAdmissions(
  deps: Pick<AppDeps, "db" | "now" | "rateLimitStore"> & Partial<Pick<AppDeps, "runtime">>,
  opts?: { hooks?: DeskTurnHooks },
) {
  const now = deps.now();
  const cutoff = new Date(now.getTime() - PENDING_RECOVERY_AGE_MS);
  const claimed = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const rows = await tx
      .select({
        id: msgs.id,
        workspaceId: msgs.workspaceId,
        bridgeId: msgs.bridgeId,
        conversationId: msgs.conversationId,
        destinationEpoch: msgs.destinationEpoch,
        externalMessageId: msgs.externalMessageId,
        deliveryPayloadJson: msgs.deliveryPayloadJson,
      })
      .from(msgs)
      .where(
        and(
          eq(msgs.direction, "inbound"),
          eq(msgs.admissionStatus, "pending"),
          lte(msgs.createdAt, cutoff),
          or(isNull(msgs.deliveryClaimedAt), lte(msgs.deliveryClaimedAt, cutoff)),
        ),
      )
      .orderBy(asc(msgs.createdAt), asc(msgs.id))
      .limit(PENDING_RECOVERY_LIMIT)
      .for("update", { skipLocked: true });
    const out: Array<(typeof rows)[number] & { claimToken: string }> = [];
    for (const row of rows) {
      const claimToken = newId("dac");
      await tx
        .update(msgs)
        .set({ deliveryClaimToken: claimToken, deliveryClaimedAt: now })
        .where(eq(msgs.id, row.id));
      out.push({ ...row, claimToken });
    }
    return out;
  });

  let recovered = 0;
  for (const row of claimed) {
    const payload = row.deliveryPayloadJson;
    const ctx = payload?.pendingAdmission;
    const [pre] = await deps.db
      .select({ bridge: bridges, conv: convs })
      .from(convs)
      .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
      .where(and(eq(convs.workspaceId, row.workspaceId), eq(convs.id, row.conversationId)))
      .limit(1);
    if (!pre?.bridge.enabled || pre.bridge.destinationEpoch !== row.destinationEpoch) {
      await deps.db.transaction((tx) =>
        markPendingAdmissionTerminalInTx(tx as unknown as Db, row.id, "manual", row.claimToken),
      );
      recovered++;
      continue;
    }
    if (ctx?.webhookSecretHash && pre.bridge.webhookSecretHash !== ctx.webhookSecretHash) {
      await deps.db.transaction((tx) =>
        markPendingAdmissionTerminalInTx(tx as unknown as Db, row.id, "unauthenticated", row.claimToken),
      );
      recovered++;
      continue;
    }
    if (ctx?.mailConnectionId && pre.bridge.mailConnectionId !== ctx.mailConnectionId) {
      await deps.db.transaction((tx) =>
        markPendingAdmissionTerminalInTx(tx as unknown as Db, row.id, "manual", row.claimToken),
      );
      recovered++;
      continue;
    }
    const target = payload?.target ?? targetFromConversation(pre.conv).target;
    const rateVerdict =
      pre.bridge.audienceMode === "open"
        ? await takeOpenSenderRateLimitWithCount(deps, pre.bridge, target, {
            preserveCase: pre.bridge.provider === "plugin_adapter",
            idempotencyKey: row.id,
          })
        : ({ ok: true as const } as const);
    const outcome = await withLockedBridgeShare<
      | { kind: "terminal" }
      | { kind: "finalized"; result: Extract<PersistedInboundAdmission, { kind: "created" }> }
      | { kind: "noop" }
    >(
      deps.db,
      row.workspaceId,
      row.bridgeId,
      async (tx, locked) => {
        if (!locked?.enabled || locked.destinationEpoch !== row.destinationEpoch) {
          await markPendingAdmissionTerminalInTx(tx, row.id, "manual", row.claimToken);
          return { kind: "terminal" as const };
        }
        if (ctx?.webhookSecretHash && locked.webhookSecretHash !== ctx.webhookSecretHash) {
          await markPendingAdmissionTerminalInTx(tx, row.id, "unauthenticated", row.claimToken);
          return { kind: "terminal" as const };
        }
        if (ctx?.mailConnectionId && locked.mailConnectionId !== ctx.mailConnectionId) {
          await markPendingAdmissionTerminalInTx(tx, row.id, "manual", row.claimToken);
          return { kind: "terminal" as const };
        }
        if (locked.provider === "plugin_adapter") {
          try {
            await requireActiveDeskPlugin(tx, locked.workspaceId, locked.pluginInstallationId, {
              lock: "share",
              expectedManifestHash: ctx?.expectedManifestHash ?? undefined,
            });
          } catch (err) {
            const status =
              err instanceof HttpError && err.code === "plugin.manifest_changed"
                ? "unauthenticated"
                : "manual";
            await markPendingAdmissionTerminalInTx(tx, row.id, status, row.claimToken);
            return { kind: "terminal" as const };
          }
        }
        const [liveConv] = await tx
          .select()
          .from(convs)
          .where(and(eq(convs.workspaceId, row.workspaceId), eq(convs.id, row.conversationId)))
          .for("no key update");
        const [liveMsg] = await tx
          .select()
          .from(msgs)
          .where(
            and(
              eq(msgs.id, row.id),
              eq(msgs.admissionStatus, "pending"),
              eq(msgs.deliveryClaimToken, row.claimToken),
            ),
          );
        if (!liveConv || !liveMsg) return { kind: "noop" as const };
        const isEmail = locked.provider === "email_imap";
        const fallback = targetFromConversation(liveConv);
        const finalized = await finalizePendingAdmissionInTx(tx, deps, {
          bridge: locked,
          conv: liveConv,
          msg: liveMsg,
          target: payload?.target ?? fallback.target,
          isGroup: payload?.isGroup ?? liveMsg.untrustedMetaJson?.isGroup ?? fallback.isGroup,
          requireSenderAuth: ctx?.requireSenderAuth ?? isEmail,
          senderAuthenticated: ctx
            ? Boolean(ctx.senderAuthenticated)
            : !isEmail || !liveConv.externalKey.startsWith("email-unauth:"),
          expectedAutomationGeneration: ctx?.expectedAutomationGeneration ?? liveConv.automationGeneration,
          autoReplyEligibleAtReceipt: ctx?.autoReplyEligibleAtReceipt,
          lazyResumeEligibleAtReceipt: ctx?.lazyResumeEligibleAtReceipt,
          claimToken: row.claimToken,
          rateVerdict,
          now: deps.now(),
        });
        return finalized ? { kind: "finalized" as const, result: finalized } : { kind: "noop" as const };
      },
      () => ({ kind: "noop" as const }),
    );
    if (outcome.kind === "finalized") {
      const { result } = outcome;
      if (result.ttlPendingAlert && "hub" in deps && deps.hub) {
        await notifyDeskHandoff(deps as unknown as AppDeps, result.ttlPendingAlert).catch(() => {});
      }
      if (result.mediaAllowed && hasPendingDeskMedia(result.msg.attachmentsJson)) {
        const hooks = opts?.hooks ?? getDefaultDeskTurnHooks()?.(deps as AppDeps);
        if (hooks?.ingestMedia) {
          const work = hooks
            .ingestMedia(result.bridge, result.conv, result.msg.id, new AbortController().signal)
            .catch(() => {});
          if (deps.runtime) deps.runtime.track(work, "desk.media_ingest");
        }
      }
      recovered++;
    } else if (outcome.kind === "terminal") {
      recovered++;
    }
  }
  return recovered;
}

export type WebhookInboundAdmissionResult =
  | { kind: "paused" }
  | { kind: "revoked" }
  | { kind: "plugin_unavailable" }
  | { kind: "duplicate"; cid?: string; mid?: string }
  | Extract<PersistedInboundAdmission, { kind: "created" }>;

export async function admitWebhookInboundEvent(
  deps: Pick<AppDeps, "db" | "now" | "rateLimitStore">,
  input: {
    bridge: Pick<BridgeRow, "id" | "workspaceId" | "destinationEpoch" | "webhookSecretHash">;
    externalMessageId: string;
    externalKey: string;
    contactHandle: string;
    contactName: string | null;
    body: string;
    preview: string;
    attachments: T.DeskAttachment[];
    meta: T.DeskUntrustedMeta;
    replyToExternalMessageId?: string | null;
    targetOf: (c: { platform: BridgeRow["platform"]; externalKey: string; contactHandle: string }) => {
      target: string;
      isGroup: boolean;
    };
    isGroup?: boolean;
    expectedManifestHash?: string;
  },
): Promise<WebhookInboundAdmissionResult> {
  const { bridge } = input;
  const checkPlugin = async (tx: Db, locked: BridgeRow) => {
    if (locked.provider !== "plugin_adapter") return true;
    try {
      await requireActiveDeskPlugin(tx, locked.workspaceId, locked.pluginInstallationId, {
        lock: "share",
        expectedManifestHash: input.expectedManifestHash,
      });
      return true;
    } catch {
      return false;
    }
  };
  let phase1:
    | { kind: "paused" }
    | { kind: "revoked" }
    | { kind: "plugin_unavailable" }
    | PersistedInboundAdmission;
  try {
    phase1 = await withLockedBridgeShare(
      deps.db,
      bridge.workspaceId,
      bridge.id,
      async (tx, locked) => {
        if (!locked?.enabled) return { kind: "paused" as const };
        if (
          locked.destinationEpoch !== bridge.destinationEpoch ||
          locked.webhookSecretHash !== bridge.webhookSecretHash
        )
          return { kind: "revoked" as const };
        if (!(await checkPlugin(tx, locked))) return { kind: "plugin_unavailable" as const };
        const target = input.targetOf({
          platform: locked.platform,
          externalKey: input.externalKey,
          contactHandle: input.contactHandle,
        });
        return persistAndAdmitInboundMessage(tx, deps, {
          bridge: locked,
          externalMessageId: input.externalMessageId,
          externalKey: input.externalKey,
          contactHandle: input.contactHandle,
          contactName: input.contactName,
          body: input.body,
          preview: input.preview,
          attachments: input.attachments,
          meta: input.meta,
          replyToExternalMessageId: input.replyToExternalMessageId,
          target: target.target,
          isGroup: input.isGroup ?? target.isGroup,
          deferOpenRateLimit: true,
          expectedWebhookSecretHash: locked.webhookSecretHash,
          expectedManifestHash: input.expectedManifestHash ?? null,
          now: deps.now(),
        });
      },
      () => ({ kind: "revoked" as const }),
    );
  } catch (err) {
    if (err instanceof InboundDuplicateRollbackError) {
      const dup = await lookupDuplicateInbound(
        deps.db,
        bridge.id,
        bridge.destinationEpoch,
        input.externalMessageId,
      );
      return { kind: "duplicate" as const, cid: dup.cid, mid: dup.mid };
    }
    throw err;
  }
  if (phase1.kind !== "needs_rate_limit") {
    if (phase1.kind === "created" && phase1.ttlPendingAlert && "hub" in deps && deps.hub) {
      await notifyDeskHandoff(deps as unknown as AppDeps, phase1.ttlPendingAlert).catch(() => {});
    }
    return phase1;
  }
  const rateVerdict = await takeOpenSenderRateLimitWithCount(deps, phase1.bridge, phase1.target, {
    preserveCase: phase1.bridge.provider === "plugin_adapter",
    idempotencyKey: phase1.msg.id,
  });
  const phase2 = await withLockedBridgeShare(
    deps.db,
    bridge.workspaceId,
    bridge.id,
    async (tx, locked) => {
      if (!locked?.enabled) {
        await markPendingAdmissionTerminalInTx(tx, phase1.msg.id, "manual", phase1.claimToken);
        return { kind: "paused" as const };
      }
      if (
        locked.destinationEpoch !== phase1.bridge.destinationEpoch ||
        locked.webhookSecretHash !== phase1.bridge.webhookSecretHash
      ) {
        const status =
          locked.webhookSecretHash !== phase1.bridge.webhookSecretHash ? "unauthenticated" : "manual";
        await markPendingAdmissionTerminalInTx(tx, phase1.msg.id, status, phase1.claimToken);
        return { kind: "revoked" as const };
      }
      if (!(await checkPlugin(tx, locked))) {
        await markPendingAdmissionTerminalInTx(tx, phase1.msg.id, "manual", phase1.claimToken);
        return { kind: "plugin_unavailable" as const };
      }
      const [liveConv] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, locked.workspaceId), eq(convs.id, phase1.conv.id)))
        .for("no key update");
      if (!liveConv) return { kind: "revoked" as const };
      const finalized = await finalizePendingAdmissionInTx(tx, deps, {
        bridge: locked,
        conv: liveConv,
        msg: phase1.msg,
        target: phase1.target,
        isGroup: phase1.isGroup,
        expectedAutomationGeneration: phase1.expectedAutomationGeneration,
        autoReplyEligibleAtReceipt: phase1.autoReplyEligibleAtReceipt,
        lazyResumeEligibleAtReceipt: phase1.lazyResumeEligibleAtReceipt,
        claimToken: phase1.claimToken,
        rateVerdict,
        now: deps.now(),
      });
      return finalized ?? { kind: "duplicate" as const, cid: phase1.conv.id, mid: phase1.msg.id };
    },
    () => ({ kind: "revoked" as const }),
  );
  if (phase2.kind === "created" && phase2.ttlPendingAlert && "hub" in deps && deps.hub) {
    await notifyDeskHandoff(deps as unknown as AppDeps, phase2.ttlPendingAlert).catch(() => {});
  }
  return phase2;
}
