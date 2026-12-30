import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, sql } from "drizzle-orm";
import { lockBridgeSectorShare } from "./access";
import { resolveReplyToMessageIdInTx } from "./channel-events";

const {
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  externalMessages: msgs,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;
type MsgRow = typeof msgs.$inferSelect;

class BridgeSectorRaced extends Error {}

export async function withLockedBridgeShare<R>(
  db: Db,
  workspaceId: string,
  bridgeId: string,
  fn: (tx: Db, bridge: BridgeRow | null, lockedSectorId: string | null) => Promise<R>,
  onRace: () => R,
): Promise<R> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const lockedSectorId = await lockBridgeSectorShare(tx, workspaceId, bridgeId);
        const [locked] = await tx
          .select()
          .from(bridges)
          .where(and(eq(bridges.workspaceId, workspaceId), eq(bridges.id, bridgeId)))
          .for("share");
        if (locked && locked.sectorId !== lockedSectorId) throw new BridgeSectorRaced();
        return fn(tx, locked ?? null, lockedSectorId);
      });
    } catch (err) {
      if (err instanceof BridgeSectorRaced) {
        if (attempt === 0) continue;
        return onRace();
      }
      throw err;
    }
  }
  return onRace();
}

export function targetFromConversation(c: Pick<ConvRow, "platform" | "externalKey" | "contactHandle">) {
  if (c.platform === "plugin") return { target: c.externalKey, isGroup: false };
  if (c.platform === "email") return { target: c.contactHandle.trim().toLowerCase(), isGroup: false };
  if (c.externalKey.startsWith("group:")) return { target: c.externalKey.slice(6), isGroup: true };
  if (c.externalKey.startsWith("chat:")) return { target: c.externalKey.slice(5), isGroup: false };
  if (c.externalKey.startsWith("ig:") || c.externalKey.startsWith("fb:")) {
    return { target: c.externalKey.slice(3), isGroup: false };
  }
  return { target: c.contactHandle, isGroup: false };
}

export class InboundDuplicateRollbackError extends Error {
  constructor() {
    super("Inbound duplicate rollback");
  }
}

export async function lookupDuplicateInbound(
  db: Db,
  bridgeId: string,
  destinationEpoch: number,
  externalMessageId: string,
): Promise<{ cid?: string; mid?: string }> {
  const [dup] = await db
    .select({ id: msgs.id, cid: msgs.conversationId })
    .from(msgs)
    .where(
      and(
        eq(msgs.bridgeId, bridgeId),
        eq(msgs.destinationEpoch, destinationEpoch),
        eq(msgs.externalMessageId, externalMessageId),
      ),
    );
  return { cid: dup?.cid, mid: dup?.id };
}

export async function persistInboundConversationMessage(
  tx: Db,
  input: {
    bridge: Pick<BridgeRow, "id" | "workspaceId" | "platform" | "destinationEpoch"> & { version?: number };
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
    admissionStatus?: MsgRow["admissionStatus"];
    replyToExternalMessageId?: string | null;
    now: Date;
  },
): Promise<
  { kind: "created"; conv: ConvRow; msg: MsgRow } | { kind: "duplicate"; cid: string; mid?: string }
> {
  const { bridge, now } = input;
  const dup = await lookupDuplicateInbound(tx, bridge.id, bridge.destinationEpoch, input.externalMessageId);
  if (dup.cid && dup.mid) return { kind: "duplicate", cid: dup.cid, mid: dup.mid };

  let conv: ConvRow | undefined;
  let createdConv = false;
  if (input.existingConversationId) {
    [conv] = await tx
      .select()
      .from(convs)
      .where(
        and(
          eq(convs.id, input.existingConversationId),
          eq(convs.workspaceId, bridge.workspaceId),
          eq(convs.bridgeId, bridge.id),
          eq(convs.destinationEpoch, bridge.destinationEpoch),
        ),
      )
      .for("no key update");
  }
  if (!conv) {
    const [insertedConv] = await tx
      .insert(convs)
      .values({
        id: newId("ecv"),
        workspaceId: bridge.workspaceId,
        bridgeId: bridge.id,
        platform: bridge.platform,
        destinationEpoch: bridge.destinationEpoch,
        bindingRevision: Math.max(1, bridge.version ?? 1),
        externalKey: input.externalKey,
        contactName: input.contactName,
        contactHandle: input.contactHandle,
        ...(input.subject ? { subject: input.subject } : {}),
        unreadCount: 0,
        inboundSeq: 0,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [convs.bridgeId, convs.destinationEpoch, convs.externalKey],
      })
      .returning({ id: convs.id });
    createdConv = Boolean(insertedConv);
    [conv] = await tx
      .select()
      .from(convs)
      .where(
        and(
          eq(convs.bridgeId, bridge.id),
          eq(convs.destinationEpoch, bridge.destinationEpoch),
          eq(convs.externalKey, input.externalKey),
        ),
      )
      .for("no key update");
  }
  if (!conv) throw new Error("Failed to upsert conversation");

  const nextInboundSeq = conv.inboundSeq + 1;
  const replyToExternalMessageId = input.replyToExternalMessageId?.trim() || null;
  const replyToMessageId = replyToExternalMessageId
    ? await resolveReplyToMessageIdInTx(tx, {
        workspaceId: bridge.workspaceId,
        conversationId: conv.id,
        replyToExternalMessageId,
      })
    : null;
  const [msg] = await tx
    .insert(msgs)
    .values({
      id: newId("ems"),
      workspaceId: bridge.workspaceId,
      conversationId: conv.id,
      bridgeId: bridge.id,
      destinationEpoch: bridge.destinationEpoch,
      direction: "inbound",
      senderType: "contact",
      senderId: input.contactHandle,
      senderName: input.contactName,
      body: input.body,
      attachmentsJson: input.attachments,
      externalMessageId: input.externalMessageId,
      replyToExternalMessageId,
      replyToMessageId,
      inboundSeq: nextInboundSeq,
      admissionStatus: input.admissionStatus ?? null,
      untrustedMetaJson: input.meta,
      deliveryStatus: "received",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning();

  if (!msg) {
    if (createdConv) throw new InboundDuplicateRollbackError();
    const existing = await lookupDuplicateInbound(
      tx,
      bridge.id,
      bridge.destinationEpoch,
      input.externalMessageId,
    );
    return { kind: "duplicate", cid: existing.cid ?? conv.id, mid: existing.mid };
  }

  const [updatedConv] = await tx
    .update(convs)
    .set({
      ...(input.contactName ? { contactName: input.contactName } : {}),
      ...(input.subject ? { subject: sql`coalesce(${convs.subject}, ${input.subject})` } : {}),
      status: sql`case when ${convs.status} = 'resolved' then 'open' else ${convs.status} end`,
      unreadCount: sql`${convs.unreadCount} + 1`,
      inboundSeq: nextInboundSeq,
      lastMessageAt: now,
      lastMessagePreview: input.preview,
      updatedAt: now,
    })
    .where(eq(convs.id, conv.id))
    .returning();
  if (!updatedConv) throw new Error("Failed to update conversation after inbound insert");
  return { kind: "created", conv: updatedConv, msg };
}

export async function isAuthorizedClosingReply(
  db: Db,
  msg: Pick<MsgRow, "workspaceId" | "bridgeId" | "destinationEpoch" | "runId" | "deliveryPayloadJson">,
  b: Pick<BridgeRow, "id" | "workspaceId">,
  c: Pick<ConvRow, "id" | "workspaceId" | "bridgeId" | "destinationEpoch" | "autoReplyOverride">,
): Promise<boolean> {
  const payload = msg.deliveryPayloadJson;
  if (!payload?.isClosingReply) return false;
  const batchKey = payload.closingBatchKey?.trim();
  if (!batchKey?.startsWith("desk-batch:") || msg.runId !== batchKey) return false;
  if (c.autoReplyOverride !== "off") return false;
  if (
    b.workspaceId !== msg.workspaceId ||
    c.workspaceId !== msg.workspaceId ||
    c.bridgeId !== msg.bridgeId ||
    b.id !== msg.bridgeId ||
    c.destinationEpoch !== msg.destinationEpoch
  ) {
    return false;
  }
  const [ev] = await db
    .select({ id: domainEvents.id })
    .from(domainEvents)
    .where(
      and(
        eq(domainEvents.workspaceId, msg.workspaceId),
        eq(domainEvents.subjectKind, "desk_conversation"),
        eq(domainEvents.subjectId, c.id),
        eq(domainEvents.source, `desk:${msg.bridgeId}`),
        inArray(domainEvents.type, ["desk.handoff_requested", "desk.knowledge_gap"]),
        inArray(domainEvents.dedupeKey, [`${batchKey}:handoff`, `${batchKey}:gap`]),
      ),
    )
    .limit(1);
  return Boolean(ev);
}
