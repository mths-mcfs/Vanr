import { can, type NotificationPriority } from "@vanr/contract";
import { storableText } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDeps } from "../context";
import { closeNotifications, notify } from "../notify/notifications";
import { canAccessDeskConversation } from "./access";

const { externalBridges: bridges, externalConversations: convs, members, sectorMembers } = schema;

export const DESK_HANDOFF_SLA_MS = 15 * 60_000;
export const DESK_GAP_SLA_MS = 30 * 60_000;
export const DESK_DELIVERY_FAILED_SLA_MS = 10 * 60_000;
export const DESK_PROVIDER_INCIDENT_SLA_MS = 15 * 60_000;

const URGENT_HANDOFF_REASONS = new Set(["sensitive", "customer_request", "budget"]);
const EXCERPT_LIMIT = 180;

const excerpt = (text: string): string => {
  const chars = Array.from(storableText(text).trim());
  return chars.length > EXCERPT_LIMIT ? `${chars.slice(0, EXCERPT_LIMIT - 1).join("")}…` : chars.join("");
};

export type DeskRecipientTier = "assignee" | "sector_lead" | "admin";

export interface DeskNotificationTarget {
  tier: DeskRecipientTier;
  userIds: string[];
  sectorId: string | null;
  bridgeId: string;
  contactLabel: string;
}

export async function resolveDeskNotificationRecipients(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<DeskNotificationTarget | null> {
  const [row] = await db
    .select({
      conv: {
        id: convs.id,
        workspaceId: convs.workspaceId,
        bridgeId: convs.bridgeId,
        assignedUserId: convs.assignedUserId,
        contactName: convs.contactName,
        contactHandle: convs.contactHandle,
      },
      bridge: {
        id: bridges.id,
        workspaceId: bridges.workspaceId,
        sectorId: bridges.sectorId,
      },
    })
    .from(convs)
    .innerJoin(bridges, and(eq(bridges.workspaceId, convs.workspaceId), eq(bridges.id, convs.bridgeId)))
    .where(and(eq(convs.workspaceId, workspaceId), eq(convs.id, conversationId)))
    .limit(1);
  if (!row) return null;

  const contactLabel = row.conv.contactName?.trim() || row.conv.contactHandle;
  const base = { sectorId: row.bridge.sectorId, bridgeId: row.bridge.id, contactLabel };

  if (row.conv.assignedUserId) {
    const allowed = await canAccessDeskConversation(
      db,
      { workspaceId, userId: row.conv.assignedUserId },
      row.conv,
      row.bridge,
    );
    if (allowed) return { ...base, tier: "assignee", userIds: [row.conv.assignedUserId] };
  }

  if (row.bridge.sectorId) {
    const leads = await db
      .select({ userId: sectorMembers.userId })
      .from(sectorMembers)
      .innerJoin(
        members,
        and(eq(members.workspaceId, sectorMembers.workspaceId), eq(members.userId, sectorMembers.userId)),
      )
      .where(
        and(
          eq(sectorMembers.workspaceId, workspaceId),
          eq(sectorMembers.sectorId, row.bridge.sectorId),
          eq(sectorMembers.role, "lead"),
        ),
      )
      .orderBy(asc(sectorMembers.userId));
    const leadIds = [...new Set(leads.map((l) => l.userId))];
    if (leadIds.length > 0) return { ...base, tier: "sector_lead", userIds: leadIds };
  }

  const wsMembers = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(eq(members.workspaceId, workspaceId))
    .orderBy(asc(members.userId));
  const adminIds = [...new Set(wsMembers.filter((m) => can(m.role, "configure")).map((m) => m.userId))];
  return { ...base, tier: "admin", userIds: adminIds };
}

async function decisionVisibleRecipients(
  db: Db,
  workspaceId: string,
  sectorId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const wsMembers = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, [...userIds])));
  const visible = new Set(wsMembers.filter((m) => can(m.role, "configure")).map((m) => m.userId));
  const remaining = userIds.filter((id) => !visible.has(id));
  if (remaining.length > 0) {
    const inSector = await db
      .select({ userId: sectorMembers.userId })
      .from(sectorMembers)
      .where(
        and(
          eq(sectorMembers.workspaceId, workspaceId),
          eq(sectorMembers.sectorId, sectorId),
          inArray(sectorMembers.userId, remaining),
        ),
      );
    for (const row of inSector) visible.add(row.userId);
  }
  return visible;
}

async function emitDeskNotification(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    kind: "desk_handoff" | "desk_gap" | "desk_delivery_failed";
    priority: NotificationPriority;
    dedupeToken: string;
    slaMs: number;
    sectorId?: string | null;
    decisionId?: string | null;
    contactLabel?: string | null;
    title?: string;
    text: string;
  },
): Promise<string[]> {
  const target = await resolveDeskNotificationRecipients(deps.db, input.workspaceId, input.conversationId);
  if (!target || target.userIds.length === 0) return [];
  if (input.sectorId !== undefined && target.sectorId !== input.sectorId) return [];
  const label = input.contactLabel?.trim() || target.contactLabel;
  const sectorId = target.sectorId;
  const decisionVisibility =
    input.decisionId && sectorId
      ? await decisionVisibleRecipients(deps.db, input.workspaceId, sectorId, target.userIds)
      : null;
  const remindAt = new Date(deps.now().getTime() + input.slaMs);
  for (const userId of target.userIds) {
    const includeDecisionId =
      Boolean(input.decisionId) && (!decisionVisibility || decisionVisibility.has(userId));
    await notify(deps, {
      workspaceId: input.workspaceId,
      userId,
      kind: input.kind,
      reason: input.kind,
      priority: input.priority,
      groupKey: `${input.kind}:${input.conversationId}`,
      dedupeToken: input.dedupeToken,
      remindAt,
      autoReminder: true,
      replaceSource: true,
      source: {
        conversationId: input.conversationId,
        bridgeId: target.bridgeId,
        ...(sectorId ? { sectorId } : {}),
        ...(includeDecisionId && input.decisionId ? { decisionId: input.decisionId } : {}),
        label,
      },
      latest: { ...(input.title ? { title: input.title } : {}), text: excerpt(input.text) },
    });
  }
  return target.userIds;
}

export function notifyDeskHandoff(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    sectorId?: string | null;
    decisionId?: string | null;
    eventId: string;
    reason: string;
    summary?: string | null;
    contactLabel?: string | null;
    urgent?: boolean;
  },
): Promise<string[]> {
  const urgent = input.urgent ?? URGENT_HANDOFF_REASONS.has(input.reason);
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_handoff",
    priority: urgent ? "critical" : "action_needed",
    dedupeToken: `desk_handoff:${input.eventId}`,
    slaMs: DESK_HANDOFF_SLA_MS,
    sectorId: input.sectorId,
    decisionId: input.decisionId,
    contactLabel: input.contactLabel,
    text: input.summary?.trim() || input.reason,
  });
}

export function notifyDeskGap(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    sectorId?: string | null;
    decisionId?: string | null;
    eventId: string;
    question: string;
    summary?: string | null;
    contactLabel?: string | null;
  },
): Promise<string[]> {
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_gap",
    priority: "action_needed",
    dedupeToken: `desk_gap:${input.eventId}`,
    slaMs: DESK_GAP_SLA_MS,
    sectorId: input.sectorId,
    decisionId: input.decisionId,
    contactLabel: input.contactLabel,
    title: excerpt(input.question),
    text: input.summary?.trim() || input.question,
  });
}

export function notifyDeskDeliveryFailed(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    messageId: string;
    attempt: number;
    status: "failed" | "ambiguous";
    error?: string | null;
  },
): Promise<string[]> {
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_delivery_failed",
    priority: "critical",
    dedupeToken: `desk_delivery:${input.messageId}:a${input.attempt}:${input.status}`,
    slaMs: DESK_DELIVERY_FAILED_SLA_MS,
    text: input.error?.trim() || input.status,
  });
}

export async function resolveDeskProviderAlertRecipients(
  db: Db,
  workspaceId: string,
  sectorId?: string | null,
): Promise<string[]> {
  const wsMembers = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(eq(members.workspaceId, workspaceId));
  const recipients = new Set(wsMembers.filter((m) => can(m.role, "configure")).map((m) => m.userId));
  if (sectorId) {
    const leads = await db
      .select({ userId: sectorMembers.userId })
      .from(sectorMembers)
      .innerJoin(
        members,
        and(eq(members.workspaceId, sectorMembers.workspaceId), eq(members.userId, sectorMembers.userId)),
      )
      .where(
        and(
          eq(sectorMembers.workspaceId, workspaceId),
          eq(sectorMembers.sectorId, sectorId),
          eq(sectorMembers.role, "lead"),
        ),
      );
    for (const lead of leads) recipients.add(lead.userId);
  }
  return [...recipients].sort();
}

interface DeskProviderAlertInput {
  workspaceId: string;
  credentialKey: string;
  credentialId?: string | null;
  incidentId: string;
  label: string;
  sectorId?: string | null;
  summary?: string | null;
}

async function emitDeskProviderAlert(
  deps: AppDeps,
  input: DeskProviderAlertInput,
  alert: {
    kind: "desk_provider_incident" | "desk_provider_recovered";
    priority: NotificationPriority;
    text: string;
    slaMs?: number;
  },
): Promise<string[]> {
  const userIds = await resolveDeskProviderAlertRecipients(deps.db, input.workspaceId, input.sectorId);
  const groupKey = `${alert.kind}:${input.credentialKey}`;
  for (const userId of userIds) {
    await notify(deps, {
      workspaceId: input.workspaceId,
      userId,
      kind: alert.kind,
      reason: alert.kind,
      priority: alert.priority,
      groupKey,
      dedupeToken: `${groupKey}:${input.incidentId}`,
      ...(alert.slaMs !== undefined
        ? { remindAt: new Date(deps.now().getTime() + alert.slaMs), autoReminder: true }
        : {}),
      replaceSource: true,
      source: {
        credentialKey: input.credentialKey,
        ...(input.credentialId ? { credentialId: input.credentialId } : {}),
        ...(input.sectorId ? { sectorId: input.sectorId } : {}),
        label: input.label,
      },
      latest: { title: input.label, text: excerpt(alert.text) },
    });
  }
  return userIds;
}

export function notifyDeskProviderIncident(
  deps: AppDeps,
  input: DeskProviderAlertInput & { errorCode?: string | null; errorStatus?: number | null },
): Promise<string[]> {
  const cause = [input.errorCode, input.errorStatus ? `(${input.errorStatus})` : null]
    .filter(Boolean)
    .join(" ");
  return emitDeskProviderAlert(deps, input, {
    kind: "desk_provider_incident",
    priority: "critical",
    text: input.summary?.trim() || cause || input.label,
    slaMs: DESK_PROVIDER_INCIDENT_SLA_MS,
  });
}

export async function notifyDeskProviderRecovered(
  deps: AppDeps,
  input: DeskProviderAlertInput,
): Promise<string[]> {
  await closeNotifications(deps, input.workspaceId, `desk_provider_incident:${input.credentialKey}`);
  return emitDeskProviderAlert(deps, input, {
    kind: "desk_provider_recovered",
    priority: "fyi",
    text: input.summary?.trim() || input.label,
  });
}
