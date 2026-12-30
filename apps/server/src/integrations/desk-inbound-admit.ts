import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  assertDeskConversationAccess,
  type DeskViewer,
  emitDeskConversationEvent,
  lockBridgeSectorShare,
  lockWorkspaceKeyShare,
  requireDeskConversationAccess,
} from "../desk/access";
import { applyConversationPauseInTx, resolveHumanReplyPauseTtlMs } from "../desk/escalation";
import { recordOutboundAskedQuestionsInTx } from "../desk/facts";
import { cancelConversationTurnsInTx } from "../desk/turns";
import { badRequest, HttpError, notFound } from "../http";
import { requireActiveDeskPlugin } from "../plugins/desk-adapter";
import { activeImapConn } from "./desk-email";
import { attachmentSummary, normalizeKind } from "./desk-media";

const { externalBridges: bridges, externalConversations: convs, externalMessages: msgs } = schema;
type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

export async function checkWritableDeskBridge(
  db: Db,
  wsId: string,
  conv: Pick<ConvRow, "bridgeId" | "destinationEpoch">,
  assertProvider: (platform: T.DeskPlatform, provider: T.DeskProvider) => void,
  lock: boolean,
): Promise<BridgeRow> {
  const bq = db
    .select()
    .from(bridges)
    .where(and(eq(bridges.id, conv.bridgeId), eq(bridges.workspaceId, wsId)));
  const [bridge] = lock ? await bq.for("share") : await bq;
  if (!bridge) throw notFound("Bridge not found");
  assertProvider(bridge.platform, bridge.provider);
  if (!bridge.enabled) throw new HttpError(409, "desk.bridge_paused", "This bridge is paused");
  if (bridge.destinationEpoch !== conv.destinationEpoch)
    throw new HttpError(409, "desk.destination_changed", "Conversation belongs to a previous destination");
  if (bridge.provider === "email_imap" && !(await activeImapConn(db, wsId, bridge.mailConnectionId, lock)))
    throw new HttpError(409, "desk.mail_connection_unavailable", "The linked mail connection is unavailable");
  if (bridge.provider === "plugin_adapter") {
    try {
      await requireActiveDeskPlugin(db, wsId, bridge.pluginInstallationId, {
        lock: lock ? "share" : undefined,
      });
    } catch (err) {
      throw new HttpError(
        409,
        "desk.plugin_unavailable",
        err instanceof Error ? err.message : "The linked plugin is unavailable",
      );
    }
  }
  return bridge;
}

export async function saveAuthorizedDeskNote(
  deps: AppDeps,
  me: DeskViewer,
  conversationId: string,
  fields: Omit<
    typeof msgs.$inferInsert,
    | "id"
    | "workspaceId"
    | "conversationId"
    | "bridgeId"
    | "destinationEpoch"
    | "direction"
    | "deliveryStatus"
    | "createdAt"
    | "updatedAt"
  >,
  opts?: { expectedSectorId?: string },
): Promise<MsgRow> {
  const msg = await deps.db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const { conversation, bridge } = await requireDeskConversationAccess(txDb, me, conversationId, {
      lock: "share",
    });
    if (opts?.expectedSectorId !== undefined && bridge.sectorId !== opts.expectedSectorId) {
      throw notFound("Conversation not found");
    }
    const now = deps.now();
    const [row] = await tx
      .insert(msgs)
      .values({
        id: newId("ems"),
        workspaceId: conversation.workspaceId,
        conversationId: conversation.id,
        bridgeId: bridge.id,
        destinationEpoch: conversation.destinationEpoch,
        direction: "internal_note",
        deliveryStatus: "internal",
        createdAt: now,
        updatedAt: now,
        ...fields,
      })
      .returning();
    if (!row) throw new Error("Failed to insert Desk message");
    return row;
  });
  await emitDeskConversationEvent(deps, me.workspaceId, {
    type: "desk.message_created",
    conversationId: msg.conversationId,
    messageId: msg.id,
    bridgeId: msg.bridgeId,
  });
  return msg;
}

export async function saveHumanOutboundDeskMessage(
  deps: AppDeps,
  me: DeskViewer,
  conv: Pick<ConvRow, "id" | "workspaceId" | "bridgeId" | "destinationEpoch">,
  fields: {
    senderType: "person";
    senderId: string;
    senderName: string;
    body: string;
    attachmentsJson: T.DeskAttachment[];
  },
  target: { target: string; isGroup: boolean },
  assertProvider: (platform: T.DeskPlatform, provider: T.DeskProvider) => void,
  shouldPause: (bridge: Pick<BridgeRow, "audienceMode" | "deskConfig">) => boolean,
): Promise<{ msg: MsgRow; bridge: BridgeRow; pausedAutoReply: boolean }> {
  const now = deps.now();
  const preview = (fields.body || attachmentSummary(fields.attachmentsJson)).slice(0, 160);
  return deps.db.transaction(async (tx) => {
    const db = tx as unknown as Db;
    await lockWorkspaceKeyShare(db, me.workspaceId);
    const lockedSectorId = await lockBridgeSectorShare(db, me.workspaceId, conv.bridgeId);
    const bridge = await checkWritableDeskBridge(db, me.workspaceId, conv, assertProvider, true);
    const [liveConv] = await tx
      .select()
      .from(convs)
      .where(
        and(
          eq(convs.id, conv.id),
          eq(convs.workspaceId, me.workspaceId),
          eq(convs.bridgeId, bridge.id),
          eq(convs.destinationEpoch, bridge.destinationEpoch),
        ),
      )
      .for("no key update");
    if (!liveConv) throw notFound("Conversation not found");
    await assertDeskConversationAccess(db, me, liveConv, bridge, { lock: "share", lockedSectorId });
    if (
      bridge.provider === "instagram_meta" &&
      fields.attachmentsJson.some((a) => normalizeKind(a.kind) === "document")
    )
      throw badRequest("Instagram attachments must be image, audio or video", { field: "attachments" });
    if (bridge.provider === "email_imap" && fields.attachmentsJson.length > 0)
      throw badRequest("Email bridges do not support outbound URL attachments yet", {
        field: "attachments",
      });
    const pauseAutoReply = shouldPause(bridge);
    let touchedOverride = liveConv.autoReplyOverride;
    let appliedHumanPause = false;
    if (pauseAutoReply) {
      const pauseRes = await applyConversationPauseInTx(db, {
        workspaceId: me.workspaceId,
        conversation: liveConv,
        reason: "human_reply",
        pausedByUserId: fields.senderId,
        ttlMs: resolveHumanReplyPauseTtlMs(bridge.deskConfig),
        preserveAutoReplyOn: true,
        extraPatch: {
          lastMessageAt: now,
          lastMessagePreview: preview,
          unreadCount: 0,
        },
      });
      touchedOverride = pauseRes.conv.autoReplyOverride;
      appliedHumanPause = pauseRes.applied || pauseRes.downgradedBlocked;
    } else {
      const [touched] = await tx
        .update(convs)
        .set({
          lastMessageAt: now,
          lastMessagePreview: preview,
          unreadCount: 0,
          updatedAt: now,
        })
        .where(and(eq(convs.id, conv.id), eq(convs.workspaceId, me.workspaceId)))
        .returning({ id: convs.id, autoReplyOverride: convs.autoReplyOverride });
      if (!touched) throw notFound("Conversation not found");
      touchedOverride = touched.autoReplyOverride;
    }
    const pausedAutoReply = Boolean(pauseAutoReply && appliedHumanPause && touchedOverride === "off");
    if (pausedAutoReply) {
      await cancelConversationTurnsInTx(db, me.workspaceId, conv.id, "human_replied");
    }
    const [msg] = await tx
      .insert(msgs)
      .values({
        id: newId("ems"),
        workspaceId: conv.workspaceId,
        conversationId: conv.id,
        bridgeId: bridge.id,
        destinationEpoch: bridge.destinationEpoch,
        direction: "outbound",
        deliveryStatus: "pending",
        authorizedByUserId: fields.senderId,
        deliveryPayloadJson: {
          expectedVersion: bridge.version,
          target: target.target,
          isGroup: target.isGroup,
          isAutoReply: false,
          authorizedByUserId: fields.senderId,
        },
        createdAt: now,
        updatedAt: now,
        ...fields,
      })
      .returning();
    if (!msg) throw new Error("Failed to insert Desk message");
    if (msg.body.trim()) {
      await recordOutboundAskedQuestionsInTx(db, {
        workspaceId: conv.workspaceId,
        bridgeId: bridge.id,
        conversationId: conv.id,
        destinationEpoch: bridge.destinationEpoch,
        body: msg.body,
        sourceMessageId: msg.id,
        sourceTurnId: null,
      });
    }
    return {
      msg,
      bridge,
      pausedAutoReply,
    };
  });
}
