import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { notFound } from "../http";
import { log } from "../logger";

const {
  externalBridges: bridges,
  externalConversations: convs,
  members,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

type BridgeRow = typeof bridges.$inferSelect;
type ConvRow = typeof convs.$inferSelect;

export type DeskViewer = Pick<WorkspaceMember, "workspaceId" | "userId" | "role">;

export interface DeskConversationAccess {
  conversation: ConvRow;
  bridge: BridgeRow;
}

export type DeskConversationRealtimeEvent =
  | { type: "desk.message_created"; conversationId: string; messageId: string; bridgeId: string }
  | { type: "desk.conversation_updated"; conversationId: string; bridgeId: string };

export function visibleDeskConversationsSql(me: Pick<DeskViewer, "workspaceId" | "userId">): SQL {
  return sql`${convs.workspaceId} = ${me.workspaceId} and exists (
    select 1 from ${members}
    where ${members.workspaceId} = ${convs.workspaceId}
      and ${members.userId} = ${me.userId}
      and (
        ${members.role} in ('owner', 'admin')
        or exists (
          select 1 from ${bridges}
          where ${bridges.workspaceId} = ${convs.workspaceId}
            and ${bridges.id} = ${convs.bridgeId}
            and ${bridges.sectorId} is not null
            and (
              ${convs.assignedUserId} = ${me.userId}
              or exists (
                select 1 from ${sectorMembers}
                where ${sectorMembers.workspaceId} = ${bridges.workspaceId}
                  and ${sectorMembers.sectorId} = ${bridges.sectorId}
                  and ${sectorMembers.userId} = ${me.userId}
              )
            )
        )
      )
  )`;
}

export async function canAccessDeskConversation(
  db: Db,
  me: Pick<DeskViewer, "workspaceId" | "userId">,
  conv: Pick<ConvRow, "workspaceId" | "bridgeId" | "assignedUserId">,
  bridge: Pick<BridgeRow, "workspaceId" | "id" | "sectorId">,
  opts?: { lock: "share"; lockedSectorId: string | null },
): Promise<boolean> {
  if (
    conv.workspaceId !== me.workspaceId ||
    bridge.workspaceId !== me.workspaceId ||
    conv.bridgeId !== bridge.id
  ) {
    return false;
  }
  const memberQuery = db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, me.userId)))
    .limit(1);
  const [memberRow] = opts?.lock === "share" ? await memberQuery.for("share") : await memberQuery;
  if (!memberRow) return false;
  if (can(memberRow.role, "configure")) return true;
  if (bridge.sectorId === null) return false;
  if (conv.assignedUserId === me.userId) return true;
  if (opts?.lock === "share" && opts.lockedSectorId !== bridge.sectorId) return false;
  const sectorQuery = db
    .select({ userId: sectorMembers.userId })
    .from(sectorMembers)
    .where(
      and(
        eq(sectorMembers.workspaceId, me.workspaceId),
        eq(sectorMembers.sectorId, bridge.sectorId),
        eq(sectorMembers.userId, me.userId),
      ),
    )
    .limit(1);
  const [membership] = opts?.lock === "share" ? await sectorQuery.for("share") : await sectorQuery;
  return Boolean(membership);
}

export async function canAccessDeskConversationById(
  db: Db,
  workspaceId: string,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const [row] = await db
    .select({
      conv: {
        workspaceId: convs.workspaceId,
        bridgeId: convs.bridgeId,
        assignedUserId: convs.assignedUserId,
      },
      bridge: {
        workspaceId: bridges.workspaceId,
        id: bridges.id,
        sectorId: bridges.sectorId,
      },
    })
    .from(convs)
    .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
    .where(and(eq(convs.workspaceId, workspaceId), eq(convs.id, conversationId)))
    .limit(1);
  if (!row) return false;
  return canAccessDeskConversation(db, { workspaceId, userId }, row.conv, row.bridge);
}

export async function assertDeskConversationAccess(
  db: Db,
  me: Pick<DeskViewer, "workspaceId" | "userId">,
  conv: Pick<ConvRow, "workspaceId" | "bridgeId" | "assignedUserId">,
  bridge: Pick<BridgeRow, "workspaceId" | "id" | "sectorId">,
  opts?: { lock: "share"; lockedSectorId: string | null },
): Promise<void> {
  if (!(await canAccessDeskConversation(db, me, conv, bridge, opts))) {
    throw notFound("Conversation not found");
  }
}

export async function lockWorkspaceKeyShare(db: Db, workspaceId: string): Promise<void> {
  await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("key share");
}

export async function lockBridgeSectorShare(
  db: Db,
  workspaceId: string,
  bridgeId: string,
): Promise<string | null> {
  const [pre] = await db
    .select({ sectorId: bridges.sectorId })
    .from(bridges)
    .where(and(eq(bridges.workspaceId, workspaceId), eq(bridges.id, bridgeId)))
    .limit(1);
  if (!pre?.sectorId) return null;
  await db
    .select({ id: sectors.id })
    .from(sectors)
    .where(and(eq(sectors.workspaceId, workspaceId), eq(sectors.id, pre.sectorId)))
    .for("share");
  return pre.sectorId;
}

export async function requireDeskConversationAccess(
  db: Db,
  me: Pick<DeskViewer, "workspaceId" | "userId">,
  conversationId: string,
  opts?: { lock?: "share" | "update" },
): Promise<DeskConversationAccess> {
  if (opts?.lock) {
    await lockWorkspaceKeyShare(db, me.workspaceId);
    const [pre] = await db
      .select({ bridgeId: convs.bridgeId, sectorId: bridges.sectorId })
      .from(convs)
      .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
      .where(and(eq(convs.workspaceId, me.workspaceId), eq(convs.id, conversationId)))
      .limit(1);
    if (!pre) throw notFound("Conversation not found");
    if (pre.sectorId) {
      await db
        .select({ id: sectors.id })
        .from(sectors)
        .where(and(eq(sectors.workspaceId, me.workspaceId), eq(sectors.id, pre.sectorId)))
        .for("share");
    }
    const [bridge] = await db
      .select()
      .from(bridges)
      .where(and(eq(bridges.workspaceId, me.workspaceId), eq(bridges.id, pre.bridgeId)))
      .for("share");
    if (!bridge) throw notFound("Conversation not found");
    const convQuery = db
      .select()
      .from(convs)
      .where(and(eq(convs.workspaceId, me.workspaceId), eq(convs.id, conversationId)))
      .limit(1);
    const [conversation] =
      opts.lock === "update" ? await convQuery.for("no key update") : await convQuery.for("share");
    if (
      !conversation ||
      !(await canAccessDeskConversation(db, me, conversation, bridge, {
        lock: "share",
        lockedSectorId: pre.sectorId,
      }))
    ) {
      throw notFound("Conversation not found");
    }
    return { conversation, bridge };
  }
  const [row] = await db
    .select({ conversation: convs, bridge: bridges })
    .from(convs)
    .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
    .where(
      and(
        eq(convs.workspaceId, me.workspaceId),
        eq(convs.id, conversationId),
        visibleDeskConversationsSql(me),
      ),
    )
    .limit(1);
  if (!row) throw notFound("Conversation not found");
  return row;
}

export async function deskConversationAudience(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ userId: members.userId })
    .from(convs)
    .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
    .innerJoin(members, eq(members.workspaceId, convs.workspaceId))
    .where(
      and(
        eq(convs.workspaceId, workspaceId),
        eq(convs.id, conversationId),
        sql`(
          ${members.role} in ('owner', 'admin')
          or (
            ${bridges.sectorId} is not null
            and (
              ${convs.assignedUserId} = ${members.userId}
              or exists (
                select 1 from ${sectorMembers}
                where ${sectorMembers.workspaceId} = ${bridges.workspaceId}
                  and ${sectorMembers.sectorId} = ${bridges.sectorId}
                  and ${sectorMembers.userId} = ${members.userId}
              )
            )
          )
        )`,
      ),
    );
  return rows.map((r) => r.userId);
}

export async function emitDeskConversationEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  event: DeskConversationRealtimeEvent,
): Promise<void> {
  try {
    const recipients = await deskConversationAudience(deps.db, workspaceId, event.conversationId);
    for (const userId of recipients) deps.hub.toUser(workspaceId, userId, event);
  } catch (err) {
    log.warn("realtime.signal_failed", {
      type: event.type,
      conversationId: event.conversationId,
      err,
    });
  }
}

export async function emitDeskBridgeEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  workspaceId: string,
  bridgeId: string,
  opts?: { deletedSectorId?: string | null },
): Promise<void> {
  try {
    const rows =
      opts && "deletedSectorId" in opts
        ? await deps.db
            .selectDistinct({ userId: members.userId })
            .from(members)
            .where(
              and(
                eq(members.workspaceId, workspaceId),
                opts.deletedSectorId
                  ? sql`(${members.role} in ('owner', 'admin') or exists (
                      select 1 from ${sectorMembers}
                      where ${sectorMembers.workspaceId} = ${members.workspaceId}
                        and ${sectorMembers.userId} = ${members.userId}
                        and ${sectorMembers.sectorId} = ${opts.deletedSectorId}
                    ))`
                  : inArray(members.role, ["owner", "admin"]),
              ),
            )
        : await deps.db
            .selectDistinct({ userId: members.userId })
            .from(bridges)
            .innerJoin(members, eq(members.workspaceId, bridges.workspaceId))
            .where(
              and(
                eq(bridges.workspaceId, workspaceId),
                eq(bridges.id, bridgeId),
                sql`(${members.role} in ('owner', 'admin') or (
                  ${bridges.sectorId} is not null
                  and exists (
                    select 1 from ${sectorMembers}
                    where ${sectorMembers.workspaceId} = ${bridges.workspaceId}
                      and ${sectorMembers.sectorId} = ${bridges.sectorId}
                      and ${sectorMembers.userId} = ${members.userId}
                  )
                ))`,
              ),
            );
    for (const row of rows) {
      deps.hub.toUser(workspaceId, row.userId, { type: "desk.bridge_updated", bridgeId });
    }
  } catch (err) {
    log.warn("realtime.signal_failed", { type: "desk.bridge_updated", bridgeId, err });
  }
}
