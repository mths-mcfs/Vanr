import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { DESK_DECISION_RESOLVED } from "../decisions/service";
import type { BusEvent, Subscriber } from "../events/bus";
import { shouldPauseOnHumanReply } from "../integrations/desk-audience";
import {
  assertDeskProvider,
  dispatchDeskOutboundMessage,
  resolveDeskConversationTarget,
} from "../integrations/desk-bridges";
import { activeImapConn } from "../integrations/desk-email";
import { log } from "../logger";
import { requireActiveDeskPlugin } from "../plugins/desk-adapter";
import {
  canAccessDeskConversation,
  emitDeskConversationEvent,
  lockBridgeSectorShare,
  lockWorkspaceKeyShare,
} from "./access";
import {
  DESK_DECISION_RELAY_APPLIED,
  DESK_DECISION_RELAY_EFFECT_KIND,
  type DeskDecisionRelaySkipReason,
  deskDecisionRelayDedupeKey,
  skipDeskDecisionRelayInTx,
} from "./decision-relay-outcomes";
import { approveDeskSendEffect, DESK_SEND_MESSAGE_TOOL } from "./effects";
import {
  applyConversationPauseInTx,
  clearConversationPauseInTx,
  effectivePauseReason,
  resolveHumanReplyPauseTtlMs,
} from "./escalation";
import { recordOutboundAskedQuestionsInTx } from "./facts";
import { cancelConversationTurnsInTx, getDeskWorkerLifecycle } from "./turn-lifecycle";

export {
  DESK_DECISION_RELAY_APPLIED,
  DESK_DECISION_RELAY_EFFECT_KIND,
  DESK_DECISION_RELAY_SKIPPED,
  type DeskDecisionRelayOutcome,
  type DeskDecisionRelaySkipReason,
  listDeskDecisionRelayOutcomes,
  readDeskDecisionRelayOutcome,
} from "./decision-relay-outcomes";

const {
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
  users,
} = schema;

type RelayResult =
  | { kind: "skipped" | "duplicate" }
  | {
      kind: "applied";
      conversationId: string;
      bridgeId: string;
      destinationEpoch: number;
      messageId: string | null;
      resumedAi: boolean;
      canceledTurns: boolean;
      cancelReason: string;
    };

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const readReplyText = (value: unknown): string => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const text = (value as Record<string, unknown>).text;
  return typeof text === "string" ? text.trim() : "";
};

function parseRelayEvent(event: BusEvent): {
  decisionId: string;
  conversationId: string;
  bridgeId: string | null;
  destinationEpoch: number | null;
  destinationEpochInvalid: boolean;
  resolvedByUserId: string;
  replyText: string;
  resumeAi: boolean;
  overrideOperatorPause: boolean;
  tool: string | null;
  choice: string | null;
  payloadHash: string | null;
} | null {
  if (
    event.actor?.type !== "person" ||
    event.subjectKind !== "decision_item" ||
    event.source !== "decisions" ||
    event.payload.outcome !== "resolved"
  ) {
    return null;
  }
  const decisionId = nonEmptyString(event.payload.decisionId);
  const conversationId = nonEmptyString(event.payload.conversationId);
  const resolvedByUserId = nonEmptyString(event.payload.resolvedByUserId);
  if (!decisionId || !conversationId || !resolvedByUserId || resolvedByUserId !== event.actor.id) {
    return null;
  }
  const rawEpoch = event.payload.destinationEpoch;
  const destinationEpochInvalid =
    rawEpoch !== undefined &&
    rawEpoch !== null &&
    (typeof rawEpoch !== "number" || !Number.isInteger(rawEpoch));
  return {
    decisionId,
    conversationId,
    bridgeId: nonEmptyString(event.payload.bridgeId),
    destinationEpoch: !destinationEpochInvalid && typeof rawEpoch === "number" ? rawEpoch : null,
    destinationEpochInvalid,
    resolvedByUserId,
    replyText: readReplyText(event.payload.replyCustomer),
    resumeAi: event.payload.resumeAi === true,
    overrideOperatorPause: event.payload.overrideOperatorPause === true,
    tool: nonEmptyString(event.payload.tool),
    choice: nonEmptyString(event.payload.choice),
    payloadHash: nonEmptyString(event.payload.payloadHash),
  };
}

export function deskDecisionRelay(
  deps: AppDeps,
  opts?: { dispatch?: (deps: AppDeps, messageId: string) => Promise<boolean> },
): Subscriber {
  return {
    name: "desk.decision_relay",
    types: [DESK_DECISION_RESOLVED],
    untrusted: false,
    async handle(event) {
      const input = parseRelayEvent(event);
      if (!input) return;
      if (input.destinationEpochInvalid) {
        await deps.db.transaction(async (rawTx) => {
          const tx = rawTx as unknown as typeof deps.db;
          await lockWorkspaceKeyShare(tx, event.workspaceId);
          await skipDeskDecisionRelayInTx(tx, {
            workspaceId: event.workspaceId,
            sectorId: null,
            decisionId: input.decisionId,
            conversationId: input.conversationId,
            bridgeId: input.bridgeId,
            destinationEpoch: null,
            sourceEventId: event.id,
            resolvedByUserId: input.resolvedByUserId,
            replyText: input.replyText,
            resumeAi: input.resumeAi,
            reason: "destination_epoch_invalid",
            now: deps.now(),
          });
        });
        return;
      }
      if (input.tool === DESK_SEND_MESSAGE_TOOL) {
        if (input.choice === "approve" && input.payloadHash !== null) {
          await approveDeskSendEffect(
            deps,
            {
              workspaceId: event.workspaceId,
              decisionId: input.decisionId,
              approverUserId: input.resolvedByUserId,
              approvedHash: input.payloadHash,
            },
            { dispatch: opts?.dispatch },
          );
        }
        return;
      }
      if (!input.replyText && !input.resumeAi) return;
      const result: RelayResult = await deps.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as typeof deps.db;
        const skip = async (
          reason: DeskDecisionRelaySkipReason,
          sectorId: string | null,
          conversationId: string,
          bridgeId: string | null,
          destinationEpoch: number | null,
          extra?: Record<string, unknown>,
        ): Promise<RelayResult> => {
          await skipDeskDecisionRelayInTx(tx, {
            workspaceId: event.workspaceId,
            sectorId,
            decisionId: input.decisionId,
            conversationId,
            bridgeId,
            destinationEpoch,
            sourceEventId: event.id,
            resolvedByUserId: input.resolvedByUserId,
            replyText: input.replyText,
            resumeAi: input.resumeAi,
            reason,
            now: deps.now(),
            extra,
          });
          return { kind: "skipped" };
        };
        await lockWorkspaceKeyShare(tx, event.workspaceId);

        const [convRef] = await tx
          .select({ id: convs.id, bridgeId: convs.bridgeId })
          .from(convs)
          .where(and(eq(convs.workspaceId, event.workspaceId), eq(convs.id, input.conversationId)))
          .limit(1);
        if (!convRef) {
          return skip(
            "conversation_not_found",
            null,
            input.conversationId,
            input.bridgeId,
            input.destinationEpoch,
          );
        }
        if (input.bridgeId && convRef.bridgeId !== input.bridgeId) {
          return skip("bridge_mismatch", null, convRef.id, convRef.bridgeId, input.destinationEpoch, {
            expectedBridgeId: input.bridgeId,
          });
        }

        const lockedSectorId = await lockBridgeSectorShare(tx, event.workspaceId, convRef.bridgeId);
        const [bridge] = await tx
          .select()
          .from(bridges)
          .where(and(eq(bridges.workspaceId, event.workspaceId), eq(bridges.id, convRef.bridgeId)))
          .for("share");
        if (!bridge || bridge.sectorId !== lockedSectorId) {
          return skip(
            bridge ? "bridge_sector_changed" : "bridge_not_found",
            null,
            convRef.id,
            convRef.bridgeId,
            input.destinationEpoch,
          );
        }

        let replySkipReason: string | null = null;
        if (input.replyText) {
          if (!bridge.enabled) {
            replySkipReason = "bridge_paused";
          } else {
            try {
              assertDeskProvider(bridge.platform, bridge.provider);
            } catch {
              replySkipReason = "invalid_provider";
            }
          }
          if (replySkipReason === null && bridge.provider === "email_imap") {
            const conn = await activeImapConn(tx, event.workspaceId, bridge.mailConnectionId, true);
            if (!conn) replySkipReason = "mail_connection_unavailable";
          }
          if (replySkipReason === null && bridge.provider === "plugin_adapter") {
            try {
              await requireActiveDeskPlugin(tx, event.workspaceId, bridge.pluginInstallationId, {
                lock: "share",
              });
            } catch {
              replySkipReason = "plugin_unavailable";
            }
          }
        }

        const [conv] = await tx
          .select()
          .from(convs)
          .where(and(eq(convs.workspaceId, event.workspaceId), eq(convs.id, input.conversationId)))
          .limit(1)
          .for("no key update");
        if (!conv) {
          return skip(
            "conversation_not_found",
            null,
            input.conversationId,
            bridge.id,
            input.destinationEpoch,
          );
        }
        if (conv.bridgeId !== bridge.id || (input.bridgeId && conv.bridgeId !== input.bridgeId)) {
          return skip("bridge_mismatch", null, conv.id, conv.bridgeId, input.destinationEpoch, {
            expectedBridgeId: input.bridgeId ?? bridge.id,
          });
        }

        const epochMismatch =
          bridge.destinationEpoch !== conv.destinationEpoch ||
          (input.destinationEpoch !== null &&
            (bridge.destinationEpoch !== input.destinationEpoch ||
              conv.destinationEpoch !== input.destinationEpoch));
        if (epochMismatch) {
          return skip(
            "destination_epoch_mismatch",
            bridge.sectorId,
            conv.id,
            bridge.id,
            conv.destinationEpoch,
            {
              bridgeEpoch: bridge.destinationEpoch,
              conversationEpoch: conv.destinationEpoch,
              eventDestinationEpoch: input.destinationEpoch,
            },
          );
        }

        const allowed = await canAccessDeskConversation(
          tx,
          { workspaceId: event.workspaceId, userId: input.resolvedByUserId },
          conv,
          bridge,
          { lock: "share", lockedSectorId },
        );
        if (!allowed) {
          return skip("access_denied", bridge.sectorId, conv.id, bridge.id, conv.destinationEpoch, {
            userId: input.resolvedByUserId,
          });
        }

        const now = deps.now();
        const [claimed] = await tx
          .insert(domainEvents)
          .values({
            id: newId("evt"),
            workspaceId: event.workspaceId,
            sectorId: bridge.sectorId,
            type: DESK_DECISION_RELAY_APPLIED,
            subjectKind: "decision_item",
            subjectId: input.decisionId,
            payload: {
              decisionId: input.decisionId,
              conversationId: conv.id,
              bridgeId: bridge.id,
              destinationEpoch: conv.destinationEpoch,
              sourceEventId: event.id,
            },
            actor: { type: "person", id: input.resolvedByUserId },
            untrusted: false,
            source: DESK_DECISION_RELAY_EFFECT_KIND,
            dedupeKey: deskDecisionRelayDedupeKey(input.decisionId),
            status: "delivered",
            deliveredAt: now,
            occurredAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: domainEvents.id });
        if (!claimed) {
          return { kind: "duplicate" };
        }

        let currentConv = conv;
        let resumedAi = false;
        let canceledTurns = false;
        let cancelReason = "decision_resume_ai";

        let resumeStatus: "none" | "resumed" | "blocked" = "none";
        let resumeBlockReason: string | null = null;

        if (input.resumeAi) {
          const currentPause = effectivePauseReason(currentConv);
          if ((currentPause === "operator" || currentPause === "takeover") && !input.overrideOperatorPause) {
            resumeStatus = "blocked";
            resumeBlockReason =
              currentPause === "operator" ? "operator_pause_protected" : "takeover_pause_protected";
            log.info("desk.decision_relay_resume_blocked", {
              eventId: event.id,
              decisionId: input.decisionId,
              conversationId: currentConv.id,
              bridgeId: bridge.id,
              reason: resumeBlockReason,
            });
          } else {
            const nextOverride =
              currentPause === null && currentConv.autoReplyOverride === "on" ? "on" : "inherit";
            const cleared = await clearConversationPauseInTx(
              tx,
              event.workspaceId,
              currentConv.id,
              nextOverride,
              currentConv.status === "pending" ? { status: "open" } : undefined,
            );
            if (cleared) {
              currentConv = cleared;
              resumedAi = true;
              resumeStatus = "resumed";
            }
            await cancelConversationTurnsInTx(tx, event.workspaceId, currentConv.id, "decision_resume_ai");
            canceledTurns = true;
            cancelReason = "decision_resume_ai";
          }
        }

        let replyStatus: "none" | "enqueued" | "skipped" = "none";
        let messageId: string | null = null;
        if (input.replyText) {
          if (replySkipReason !== null) {
            replyStatus = "skipped";
            log.info("desk.decision_relay_reply_skipped", {
              eventId: event.id,
              decisionId: input.decisionId,
              conversationId: currentConv.id,
              bridgeId: bridge.id,
              reason: replySkipReason,
            });
          } else {
            const preview = input.replyText.slice(0, 160);
            const shouldApplyHumanPause = !input.resumeAi && shouldPauseOnHumanReply(bridge);
            if (shouldApplyHumanPause) {
              const pauseRes = await applyConversationPauseInTx(tx, {
                workspaceId: event.workspaceId,
                conversation: currentConv,
                reason: "human_reply",
                pausedByUserId: input.resolvedByUserId,
                ttlMs: resolveHumanReplyPauseTtlMs(bridge.deskConfig),
                preserveAutoReplyOn: true,
                extraPatch: {
                  lastMessageAt: now,
                  lastMessagePreview: preview,
                  unreadCount: 0,
                },
              });
              currentConv = pauseRes.conv;
              if (
                (pauseRes.applied || pauseRes.downgradedBlocked) &&
                pauseRes.conv.autoReplyOverride === "off"
              ) {
                await cancelConversationTurnsInTx(tx, event.workspaceId, currentConv.id, "human_replied");
                canceledTurns = true;
                cancelReason = "human_replied";
              }
            } else {
              await tx
                .update(convs)
                .set({
                  lastMessageAt: now,
                  lastMessagePreview: preview,
                  unreadCount: 0,
                  updatedAt: now,
                })
                .where(and(eq(convs.id, currentConv.id), eq(convs.workspaceId, event.workspaceId)));
            }

            const target = await resolveDeskConversationTarget(tx, currentConv);
            const [sender] = await tx
              .select({ name: users.name })
              .from(users)
              .where(eq(users.id, input.resolvedByUserId))
              .limit(1);
            const senderName = sender?.name?.trim() || "Team";
            const [msg] = await tx
              .insert(msgs)
              .values({
                id: newId("ems"),
                workspaceId: event.workspaceId,
                conversationId: currentConv.id,
                bridgeId: bridge.id,
                destinationEpoch: currentConv.destinationEpoch,
                direction: "outbound",
                senderType: "person",
                senderId: input.resolvedByUserId,
                senderName,
                body: input.replyText,
                attachmentsJson: [],
                externalMessageId:
                  bridge.provider === "email_imap" ? null : `decision_reply:${input.decisionId}`,
                deliveryStatus: "pending",
                authorizedByUserId: input.resolvedByUserId,
                deliveryPayloadJson: {
                  expectedVersion: bridge.version,
                  target: target.target,
                  isGroup: target.isGroup,
                  isAutoReply: false,
                  authorizedByUserId: input.resolvedByUserId,
                },
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: msgs.id });
            messageId = msg?.id ?? null;
            if (messageId) {
              await recordOutboundAskedQuestionsInTx(tx as unknown as typeof deps.db, {
                workspaceId: event.workspaceId,
                bridgeId: bridge.id,
                conversationId: currentConv.id,
                destinationEpoch: currentConv.destinationEpoch,
                body: input.replyText,
                sourceMessageId: messageId,
                sourceTurnId: null,
              });
            }
            replyStatus = messageId ? "enqueued" : "skipped";
          }
        }

        await tx
          .update(domainEvents)
          .set({
            payload: {
              decisionId: input.decisionId,
              conversationId: currentConv.id,
              bridgeId: bridge.id,
              destinationEpoch: currentConv.destinationEpoch,
              sourceEventId: event.id,
              replyStatus,
              replySkipReason,
              messageId,
              resumeStatus,
              resumeBlockReason,
            },
          })
          .where(eq(domainEvents.id, claimed.id));

        return {
          kind: "applied",
          conversationId: currentConv.id,
          bridgeId: bridge.id,
          destinationEpoch: currentConv.destinationEpoch,
          messageId,
          resumedAi,
          canceledTurns,
          cancelReason,
        };
      });

      if (result.kind !== "applied") return;

      if (result.canceledTurns) {
        getDeskWorkerLifecycle()?.cancelConversation(
          deps,
          result.bridgeId,
          result.destinationEpoch,
          result.conversationId,
          result.cancelReason,
        );
      }
      if (result.messageId) {
        await emitDeskConversationEvent(deps, event.workspaceId, {
          type: "desk.message_created",
          conversationId: result.conversationId,
          messageId: result.messageId,
          bridgeId: result.bridgeId,
        });
        await emitDeskConversationEvent(deps, event.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: result.conversationId,
          bridgeId: result.bridgeId,
        });
        await (opts?.dispatch ?? dispatchDeskOutboundMessage)(deps, result.messageId);
      } else if (result.resumedAi) {
        await emitDeskConversationEvent(deps, event.workspaceId, {
          type: "desk.conversation_updated",
          conversationId: result.conversationId,
          bridgeId: result.bridgeId,
        });
      }
    },
  };
}
