import type * as T from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, notInArray, sql } from "drizzle-orm";
import type { AppDeps, WorkspaceMember } from "../context";
import { notFound } from "../http";
import { log } from "../logger";
import { lockBridgeSectorShare, lockWorkspaceKeyShare, requireDeskConversationAccess } from "./access";
import { DESK_HANDOFF_SLA_MS, notifyDeskHandoff } from "./notify";
import { cancelConversationTurnsInTx } from "./turn-lifecycle";

const { externalBridges: bridges, externalConversations: convs, externalMessages: msgs, members } = schema;

type ConvRow = typeof convs.$inferSelect;

export const MIN_HUMAN_REPLY_PAUSE_TTL_MINUTES = 1;
export const MAX_HUMAN_REPLY_PAUSE_TTL_MINUTES = 43_200;
export const MIN_PAUSE_SLA_MINUTES = 1;
export const MAX_PAUSE_SLA_MINUTES = 10_080;

export const PAUSE_REASON_RANK: Readonly<Record<T.DeskPauseReason, number>> = {
  human_reply: 1,
  handoff: 2,
  takeover: 3,
  operator: 4,
};

interface EscalationConfig {
  defaultPauseSlaMs: number;
  humanReplyTtlOverrideMs: number | null;
}

const DEFAULT_ESCALATION_CONFIG: EscalationConfig = {
  defaultPauseSlaMs: DESK_HANDOFF_SLA_MS,
  humanReplyTtlOverrideMs: null,
};

let activeConfig: EscalationConfig = { ...DEFAULT_ESCALATION_CONFIG };

export function configureDeskEscalationForTest(override?: Partial<EscalationConfig>): void {
  activeConfig = override ? { ...DEFAULT_ESCALATION_CONFIG, ...override } : { ...DEFAULT_ESCALATION_CONFIG };
}

export function effectivePauseReason(
  conv: Pick<ConvRow, "autoReplyOverride" | "pauseReason">,
): T.DeskPauseReason | null {
  if (conv.pauseReason) return conv.pauseReason;
  if (conv.autoReplyOverride === "off") return "operator";
  return null;
}

export function pauseReasonRank(reason: T.DeskPauseReason | null): number {
  return reason ? PAUSE_REASON_RANK[reason] : 0;
}

export function canApplyPauseReason(current: T.DeskPauseReason | null, incoming: T.DeskPauseReason): boolean {
  return pauseReasonRank(incoming) >= pauseReasonRank(current);
}

export function resolveHumanReplyPauseTtlMs(config: T.DeskConfig | null | undefined): number | null {
  if (activeConfig.humanReplyTtlOverrideMs !== null) {
    return activeConfig.humanReplyTtlOverrideMs > 0 ? activeConfig.humanReplyTtlOverrideMs : null;
  }
  const minutes = config?.humanReplyPauseTtlMinutes;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  const clamped = Math.min(
    Math.max(Math.trunc(minutes), MIN_HUMAN_REPLY_PAUSE_TTL_MINUTES),
    MAX_HUMAN_REPLY_PAUSE_TTL_MINUTES,
  );
  return clamped * 60_000;
}

export function resolvePauseSlaMs(config: T.DeskConfig | null | undefined): number {
  const minutes = config?.pauseSlaMinutes;
  if (typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0) {
    const clamped = Math.min(Math.max(Math.trunc(minutes), MIN_PAUSE_SLA_MINUTES), MAX_PAUSE_SLA_MINUTES);
    return clamped * 60_000;
  }
  return activeConfig.defaultPauseSlaMs;
}

const afterClock = (ms: number) =>
  sql`clock_timestamp() + ${Math.max(1, Math.trunc(ms))} * interval '1 millisecond'`;

export interface ApplyPauseInput {
  workspaceId: string;
  conversation: ConvRow;
  reason: T.DeskPauseReason;
  pausedByUserId?: string | null;
  ttlMs?: number | null;
  slaMs?: number | null;
  preserveAutoReplyOn?: boolean;
  extraPatch?: Partial<typeof convs.$inferInsert>;
}

export async function applyConversationPauseInTx(
  tx: Db,
  input: ApplyPauseInput,
): Promise<{ applied: boolean; downgradedBlocked: boolean; conv: ConvRow }> {
  const current = effectivePauseReason(input.conversation);
  if (input.preserveAutoReplyOn && input.conversation.autoReplyOverride === "on" && current === null) {
    if (input.extraPatch && Object.keys(input.extraPatch).length > 0) {
      const [touched] = await tx
        .update(convs)
        .set({ ...input.extraPatch, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(convs.id, input.conversation.id), eq(convs.workspaceId, input.workspaceId)))
        .returning();
      return { applied: false, downgradedBlocked: false, conv: touched ?? input.conversation };
    }
    return { applied: false, downgradedBlocked: false, conv: input.conversation };
  }

  if (!canApplyPauseReason(current, input.reason)) {
    if (input.extraPatch && Object.keys(input.extraPatch).length > 0) {
      const [touched] = await tx
        .update(convs)
        .set({ ...input.extraPatch, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(convs.id, input.conversation.id), eq(convs.workspaceId, input.workspaceId)))
        .returning();
      return { applied: false, downgradedBlocked: true, conv: touched ?? input.conversation };
    }
    return { applied: false, downgradedBlocked: true, conv: input.conversation };
  }

  const pauseExpiresAt =
    input.reason === "human_reply" && input.ttlMs && input.ttlMs > 0 ? afterClock(input.ttlMs) : null;
  const pauseSlaAt =
    (input.reason === "handoff" || input.reason === "takeover") && input.slaMs && input.slaMs > 0
      ? afterClock(input.slaMs)
      : null;

  const [updated] = await tx
    .update(convs)
    .set({
      ...input.extraPatch,
      autoReplyOverride: "off",
      pauseReason: input.reason,
      pausedAt: sql`clock_timestamp()`,
      pauseExpiresAt,
      pausedByUserId: input.pausedByUserId ?? null,
      pauseSlaAt,
      pauseSlaNotifiedAt: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(convs.id, input.conversation.id), eq(convs.workspaceId, input.workspaceId)))
    .returning();

  if (!updated) throw notFound("Conversation not found");
  return { applied: true, downgradedBlocked: false, conv: updated };
}

export async function applyDeskOutcomePauseInTx(
  tx: Db,
  input: {
    workspaceId: string;
    conversation: ConvRow;
    bridge: Pick<typeof bridges.$inferSelect, "version" | "deskConfig">;
    pausesAutoReply: boolean;
    outcomeKind: string;
    hasMessage: boolean;
    now: Date;
  },
): Promise<void> {
  if (input.pausesAutoReply) {
    await applyConversationPauseInTx(tx, {
      workspaceId: input.workspaceId,
      conversation: input.conversation,
      reason: "handoff",
      pausedByUserId: null,
      slaMs: resolvePauseSlaMs(input.bridge.deskConfig),
      extraPatch: { status: "pending", bindingRevision: input.bridge.version },
    });
    return;
  }
  if (input.outcomeKind === "handoff" || input.outcomeKind === "configuration_error") {
    await tx
      .update(convs)
      .set({
        status: "pending",
        bindingRevision: input.bridge.version,
        updatedAt: input.now,
      })
      .where(eq(convs.id, input.conversation.id));
    return;
  }
  if (!input.hasMessage && input.conversation.bindingRevision !== input.bridge.version) {
    await tx
      .update(convs)
      .set({ bindingRevision: input.bridge.version })
      .where(eq(convs.id, input.conversation.id));
  }
}

export async function clearConversationPauseInTx(
  tx: Db,
  workspaceId: string,
  conversationId: string,
  nextOverride: "inherit" | "on" = "inherit",
  extraPatch?: Partial<typeof convs.$inferInsert>,
): Promise<ConvRow | null> {
  const [updated] = await tx
    .update(convs)
    .set({
      ...extraPatch,
      autoReplyOverride: nextOverride,
      pauseReason: null,
      pausedAt: null,
      pauseExpiresAt: null,
      pausedByUserId: null,
      pauseSlaAt: null,
      pauseSlaNotifiedAt: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(convs.id, conversationId), eq(convs.workspaceId, workspaceId)))
    .returning();
  return updated ?? null;
}

export async function hasExpiredHumanReplyPauseInTx(tx: Db, conversation: ConvRow): Promise<boolean> {
  if (
    conversation.autoReplyOverride !== "off" ||
    conversation.pauseReason !== "human_reply" ||
    conversation.pauseExpiresAt === null
  ) {
    return false;
  }
  const [clockCheck] = await tx
    .select({
      expired: sql<boolean>`(${convs.pauseReason} = 'human_reply' and ${convs.pauseExpiresAt} is not null and ${convs.pauseExpiresAt} <= clock_timestamp())`,
    })
    .from(convs)
    .where(and(eq(convs.id, conversation.id), eq(convs.workspaceId, conversation.workspaceId)));
  return Boolean(clockCheck?.expired);
}

export async function maybeLazyResumeExpiredHumanReplyInTx(
  tx: Db,
  conversation: ConvRow,
  opts?: { excludeMessageId?: string; sectorId?: string | null },
): Promise<{ resumed: boolean; conv: ConvRow; ttlPendingAlert: DeskPauseNotificationTask | null }> {
  if (!(await hasExpiredHumanReplyPauseInTx(tx, conversation))) {
    return { resumed: false, conv: conversation, ttlPendingAlert: null };
  }
  let ttlPendingAlert: DeskPauseNotificationTask | null = null;
  if (conversation.pauseSlaNotifiedAt === null && conversation.status !== "resolved") {
    const hadUnanswered = await hasUnansweredCustomerMessageInTx(
      tx,
      conversation.workspaceId,
      conversation.id,
      conversation.pausedAt,
      opts?.excludeMessageId,
    );
    if (hadUnanswered) {
      const pauseKey = conversation.pausedAt?.toISOString() ?? conversation.updatedAt.toISOString();
      const contactLabel = conversation.contactName?.trim() || conversation.contactHandle;
      ttlPendingAlert = {
        workspaceId: conversation.workspaceId,
        conversationId: conversation.id,
        bridgeId: conversation.bridgeId,
        sectorId: opts?.sectorId ?? null,
        eventId: `pause_ttl_pending:${conversation.id}:${pauseKey}`,
        reason: "human_reply_ttl_expired_pending",
        summary: "Human reply pause TTL expired while a customer message remained unanswered.",
        contactLabel,
        urgent: false,
      };
    }
  }
  const cleared = await clearConversationPauseInTx(tx, conversation.workspaceId, conversation.id, "inherit");
  return cleared
    ? { resumed: true, conv: cleared, ttlPendingAlert }
    : { resumed: false, conv: conversation, ttlPendingAlert: null };
}

export async function updateDeskConversationWithProvenance(
  deps: AppDeps,
  me: WorkspaceMember,
  conversationId: string,
  input: T.UpdateDeskConversationInput,
): Promise<{ row: ConvRow; canceledTurns: boolean }> {
  return deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const { conversation: existing, bridge } = await requireDeskConversationAccess(tx, me, conversationId, {
      lock: "update",
    });
    if (input.assignedUserId) {
      const m = await tx
        .select({ u: members.userId })
        .from(members)
        .where(and(eq(members.workspaceId, me.workspaceId), eq(members.userId, input.assignedUserId)));
      if (!m[0]) throw notFound("Assignee not found in this workspace");
    }

    const basePatch: Partial<typeof convs.$inferInsert> = {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.assignedUserId !== undefined ? { assignedUserId: input.assignedUserId } : {}),
      ...(input.markRead ? { unreadCount: 0 } : {}),
    };

    if (input.autoReplyOverride === "off") {
      const requestedReason: T.DeskPauseReason =
        input.pauseReason ?? (input.assignedUserId ? "takeover" : "operator");
      const slaMs =
        requestedReason === "takeover" || requestedReason === "handoff"
          ? resolvePauseSlaMs(bridge.deskConfig)
          : null;
      const ttlMs = requestedReason === "human_reply" ? resolveHumanReplyPauseTtlMs(bridge.deskConfig) : null;
      const paused = await applyConversationPauseInTx(tx, {
        workspaceId: me.workspaceId,
        conversation: existing,
        reason: requestedReason,
        pausedByUserId: me.userId,
        ttlMs,
        slaMs,
        extraPatch: basePatch,
      });
      await cancelConversationTurnsInTx(
        tx,
        me.workspaceId,
        paused.conv.id,
        input.status === "resolved"
          ? "conversation_resolved"
          : requestedReason === "takeover"
            ? "takeover"
            : "auto_reply_disabled",
      );
      return { row: paused.conv, canceledTurns: true };
    }

    if (input.autoReplyOverride === "inherit" || input.autoReplyOverride === "on") {
      const cleared = await clearConversationPauseInTx(
        tx,
        me.workspaceId,
        existing.id,
        input.autoReplyOverride,
        basePatch,
      );
      if (!cleared) throw notFound("Conversation not found");
      if (input.status === "resolved") {
        await cancelConversationTurnsInTx(tx, me.workspaceId, existing.id, "conversation_resolved");
        return { row: cleared, canceledTurns: true };
      }
      return { row: cleared, canceledTurns: false };
    }

    const [row] = await tx
      .update(convs)
      .set({
        ...basePatch,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(eq(convs.id, existing.id), eq(convs.workspaceId, me.workspaceId)))
      .returning();
    if (!row) throw notFound("Conversation not found");
    if (input.status === "resolved") {
      await cancelConversationTurnsInTx(tx, me.workspaceId, existing.id, "conversation_resolved");
      return { row, canceledTurns: true };
    }
    return { row, canceledTurns: false };
  });
}

async function hasUnansweredCustomerMessageInTx(
  tx: Db,
  workspaceId: string,
  conversationId: string,
  since: Date | null,
  excludeMessageId?: string,
): Promise<boolean> {
  const [latestInbound] = await tx
    .select({ id: msgs.id, createdAt: msgs.createdAt })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, workspaceId),
        eq(msgs.conversationId, conversationId),
        eq(msgs.direction, "inbound"),
        eq(msgs.senderType, "contact"),
        since ? gt(msgs.createdAt, since) : undefined,
        excludeMessageId ? ne(msgs.id, excludeMessageId) : undefined,
      ),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(1);
  if (!latestInbound) return false;

  const [latestOutbound] = await tx
    .select({ id: msgs.id, createdAt: msgs.createdAt })
    .from(msgs)
    .where(
      and(
        eq(msgs.workspaceId, workspaceId),
        eq(msgs.conversationId, conversationId),
        eq(msgs.direction, "outbound"),
        notInArray(msgs.deliveryStatus, ["failed", "revoked"]),
      ),
    )
    .orderBy(desc(msgs.createdAt), desc(msgs.id))
    .limit(1);
  if (!latestOutbound) return true;
  return latestInbound.createdAt.getTime() > latestOutbound.createdAt.getTime();
}

async function hasOpenPausePendencyInTx(
  tx: Db,
  conv: Pick<ConvRow, "workspaceId" | "id" | "status" | "pausedAt">,
): Promise<boolean> {
  if (conv.status === "resolved") return false;
  if (await hasUnansweredCustomerMessageInTx(tx, conv.workspaceId, conv.id, null)) return true;
  if (conv.status === "pending") {
    const [humanReplyAfterPause] = await tx
      .select({ id: msgs.id })
      .from(msgs)
      .where(
        and(
          eq(msgs.workspaceId, conv.workspaceId),
          eq(msgs.conversationId, conv.id),
          eq(msgs.direction, "outbound"),
          eq(msgs.senderType, "person"),
          notInArray(msgs.deliveryStatus, ["failed", "revoked"]),
          conv.pausedAt ? gt(msgs.createdAt, conv.pausedAt) : undefined,
        ),
      )
      .limit(1);
    return !humanReplyAfterPause;
  }
  return false;
}

export interface DeskPauseNotificationTask {
  workspaceId: string;
  conversationId: string;
  bridgeId: string;
  sectorId: string | null;
  eventId: string;
  reason: string;
  summary: string;
  contactLabel: string;
  urgent: boolean;
}

export async function sweepDeskPauseLifecycle(
  deps: AppDeps,
  opts?: { limit?: number },
): Promise<{ slaEscalated: number; ttlPendingNotified: number }> {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 50), 1), 200);
  const notifications: DeskPauseNotificationTask[] = [];
  let slaEscalated = 0;
  let ttlPendingNotified = 0;

  const slaCandidates = await deps.db
    .select({ id: convs.id, workspaceId: convs.workspaceId, bridgeId: convs.bridgeId })
    .from(convs)
    .where(
      and(
        eq(convs.autoReplyOverride, "off"),
        inArray(convs.pauseReason, ["handoff", "takeover"]),
        ne(convs.status, "resolved"),
        isNotNull(convs.pauseSlaAt),
        lte(convs.pauseSlaAt, sql`clock_timestamp()`),
        isNull(convs.pauseSlaNotifiedAt),
      ),
    )
    .orderBy(asc(convs.pauseSlaAt), asc(convs.id))
    .limit(limit);

  const unansweredSincePauseSql = sql`exists (
    select 1 from ${msgs} m_in
    where m_in.workspace_id = ${convs.workspaceId}
      and m_in.conversation_id = ${convs.id}
      and m_in.direction = 'inbound'
      and m_in.sender_type = 'contact'
      and (${convs.pausedAt} is null or m_in.created_at > ${convs.pausedAt})
      and not exists (
        select 1 from ${msgs} m_out
        where m_out.workspace_id = ${convs.workspaceId}
          and m_out.conversation_id = ${convs.id}
          and m_out.direction = 'outbound'
          and m_out.delivery_status not in ('failed', 'revoked')
          and m_out.created_at >= m_in.created_at
      )
  )`;

  for (const cand of slaCandidates) {
    const task = await deps.db.transaction(async (rawTx): Promise<DeskPauseNotificationTask | null> => {
      const tx = rawTx as unknown as Db;
      await lockWorkspaceKeyShare(tx, cand.workspaceId);
      const lockedSectorId = await lockBridgeSectorShare(tx, cand.workspaceId, cand.bridgeId);
      const [bridge] = await tx
        .select({ id: bridges.id, sectorId: bridges.sectorId })
        .from(bridges)
        .where(and(eq(bridges.workspaceId, cand.workspaceId), eq(bridges.id, cand.bridgeId)))
        .for("share");
      if (!bridge || bridge.sectorId !== lockedSectorId) return null;
      const [locked] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, cand.workspaceId), eq(convs.id, cand.id)))
        .for("no key update");
      if (!locked) return null;
      const [due] = await tx
        .select({
          ok: sql<boolean>`(${convs.autoReplyOverride} = 'off' and ${convs.pauseReason} in ('handoff', 'takeover') and ${convs.status} <> 'resolved' and ${convs.pauseSlaAt} is not null and ${convs.pauseSlaAt} <= clock_timestamp() and ${convs.pauseSlaNotifiedAt} is null)`,
        })
        .from(convs)
        .where(eq(convs.id, locked.id));
      if (!due?.ok) return null;

      const openPendency = await hasOpenPausePendencyInTx(tx, locked);
      await tx
        .update(convs)
        .set({ pauseSlaNotifiedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
        .where(eq(convs.id, locked.id));
      if (!openPendency) return null;

      const pauseKey = locked.pausedAt?.toISOString() ?? locked.updatedAt.toISOString();
      const contactLabel = locked.contactName?.trim() || locked.contactHandle;
      return {
        workspaceId: locked.workspaceId,
        conversationId: locked.id,
        bridgeId: bridge.id,
        sectorId: bridge.sectorId,
        eventId: `pause_sla:${locked.id}:${pauseKey}`,
        reason: "pause_sla_exceeded",
        summary: `Conversation paused (${locked.pauseReason}) exceeded SLA without resolution.`,
        contactLabel,
        urgent: true,
      };
    });
    if (task) {
      notifications.push(task);
      slaEscalated++;
    }
  }

  const ttlCandidates = await deps.db
    .select({ id: convs.id, workspaceId: convs.workspaceId, bridgeId: convs.bridgeId })
    .from(convs)
    .where(
      and(
        eq(convs.autoReplyOverride, "off"),
        eq(convs.pauseReason, "human_reply"),
        ne(convs.status, "resolved"),
        isNotNull(convs.pauseExpiresAt),
        lte(convs.pauseExpiresAt, sql`clock_timestamp()`),
        isNull(convs.pauseSlaNotifiedAt),
        unansweredSincePauseSql,
      ),
    )
    .orderBy(asc(convs.pauseExpiresAt), asc(convs.id))
    .limit(limit);

  for (const cand of ttlCandidates) {
    const task = await deps.db.transaction(async (rawTx): Promise<DeskPauseNotificationTask | null> => {
      const tx = rawTx as unknown as Db;
      await lockWorkspaceKeyShare(tx, cand.workspaceId);
      const lockedSectorId = await lockBridgeSectorShare(tx, cand.workspaceId, cand.bridgeId);
      const [bridge] = await tx
        .select({ id: bridges.id, sectorId: bridges.sectorId })
        .from(bridges)
        .where(and(eq(bridges.workspaceId, cand.workspaceId), eq(bridges.id, cand.bridgeId)))
        .for("share");
      if (!bridge || bridge.sectorId !== lockedSectorId) return null;
      const [locked] = await tx
        .select()
        .from(convs)
        .where(and(eq(convs.workspaceId, cand.workspaceId), eq(convs.id, cand.id)))
        .for("no key update");
      if (!locked) return null;
      const [due] = await tx
        .select({
          ok: sql<boolean>`(${convs.autoReplyOverride} = 'off' and ${convs.pauseReason} = 'human_reply' and ${convs.status} <> 'resolved' and ${convs.pauseExpiresAt} is not null and ${convs.pauseExpiresAt} <= clock_timestamp() and ${convs.pauseSlaNotifiedAt} is null)`,
        })
        .from(convs)
        .where(eq(convs.id, locked.id));
      if (!due?.ok) return null;

      const hasPendingCustomer = await hasUnansweredCustomerMessageInTx(
        tx,
        locked.workspaceId,
        locked.id,
        locked.pausedAt,
      );
      if (!hasPendingCustomer) return null;

      await tx
        .update(convs)
        .set({
          pauseSlaNotifiedAt: sql`clock_timestamp()`,
          status: locked.status === "open" ? "pending" : locked.status,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(convs.id, locked.id));

      const pauseKey = locked.pausedAt?.toISOString() ?? locked.updatedAt.toISOString();
      const contactLabel = locked.contactName?.trim() || locked.contactHandle;
      return {
        workspaceId: locked.workspaceId,
        conversationId: locked.id,
        bridgeId: bridge.id,
        sectorId: bridge.sectorId,
        eventId: `pause_ttl_pending:${locked.id}:${pauseKey}`,
        reason: "human_reply_ttl_expired_pending",
        summary: "Human reply pause TTL expired while a customer message remained unanswered.",
        contactLabel,
        urgent: false,
      };
    });
    if (task) {
      notifications.push(task);
      ttlPendingNotified++;
    }
  }

  for (const task of notifications) {
    await notifyDeskHandoff(deps, task).catch((err) =>
      log.warn("desk.notify_failed", {
        kind: "desk_handoff",
        reason: task.reason,
        conversationId: task.conversationId,
        err,
      }),
    );
  }

  return { slaEscalated, ttlPendingNotified };
}
