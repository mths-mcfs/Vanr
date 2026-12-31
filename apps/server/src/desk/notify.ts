import { can, type NotificationPriority } from "@vanr/contract";
import { storableText } from "@vanr/core/props";
import { type Db, schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { notify, publishNotifications } from "../notify/notifications";
import { canAccessDeskConversation } from "./access";

const {
  deskCredentialHealth,
  domainEvents,
  externalBridges: bridges,
  externalConversations: convs,
  members,
  notifications,
  sectorMembers,
  sectors,
  workspaces,
} = schema;

export const DESK_PROVIDER_INCIDENT = "desk.provider_incident";
export const DESK_PROVIDER_RECOVERED = "desk.provider_recovered";

export const DESK_HANDOFF_SLA_MS = 15 * 60_000;
export const DESK_GAP_SLA_MS = 30 * 60_000;
export const DESK_DELIVERY_FAILED_SLA_MS = 10 * 60_000;
export const DESK_PROVIDER_INCIDENT_SLA_MS = 15 * 60_000;
export const DESK_INTENT_FAILED_SLA_MS = 15 * 60_000;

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

async function loadConversationBridge(db: Db, workspaceId: string, conversationId: string) {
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
  return row ?? null;
}

async function resolveFallbackRecipients(
  db: Db,
  workspaceId: string,
  base: { sectorId: string | null; bridgeId: string; contactLabel: string },
): Promise<DeskNotificationTarget> {
  if (base.sectorId) {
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
          eq(sectorMembers.sectorId, base.sectorId),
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

export async function resolveDeskApprovalRecipients(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<DeskNotificationTarget | null> {
  const row = await loadConversationBridge(db, workspaceId, conversationId);
  if (!row) return null;
  const contactLabel = row.conv.contactName?.trim() || row.conv.contactHandle;
  return resolveFallbackRecipients(db, workspaceId, {
    sectorId: row.bridge.sectorId,
    bridgeId: row.bridge.id,
    contactLabel,
  });
}

export async function resolveDeskNotificationRecipients(
  db: Db,
  workspaceId: string,
  conversationId: string,
): Promise<DeskNotificationTarget | null> {
  const row = await loadConversationBridge(db, workspaceId, conversationId);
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

  return resolveFallbackRecipients(db, workspaceId, base);
}

async function decisionVisibleRecipients(
  db: Db,
  workspaceId: string,
  sectorId: string | null,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const wsMembers = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), inArray(members.userId, [...userIds])));
  const visible = new Set(wsMembers.filter((m) => can(m.role, "configure")).map((m) => m.userId));
  if (!sectorId) return visible;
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
    eventId?: string | null;
    contactLabel?: string | null;
    title?: string;
    text: string;
    target?: DeskNotificationTarget;
    contentFor?: (userId: string) => { title?: string; text: string };
  },
): Promise<string[]> {
  const target =
    input.target ??
    (await resolveDeskNotificationRecipients(deps.db, input.workspaceId, input.conversationId));
  if (!target || target.userIds.length === 0) return [];
  if (input.sectorId !== undefined && target.sectorId !== input.sectorId) return [];
  const label = input.contactLabel?.trim() || target.contactLabel;
  const sectorId = target.sectorId;
  const decisionVisibility =
    input.decisionId && sectorId
      ? await decisionVisibleRecipients(deps.db, input.workspaceId, sectorId, target.userIds)
      : null;
  const remindAt = new Date(deps.now().getTime() + input.slaMs);
  const notified: string[] = [];
  for (const userId of target.userIds) {
    const content = input.contentFor?.(userId) ?? { title: input.title, text: input.text };
    const includeDecisionId =
      Boolean(input.decisionId) && (!decisionVisibility || decisionVisibility.has(userId));
    let guardPassed = true;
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
      latest: { ...(content.title ? { title: content.title } : {}), text: excerpt(content.text) },
      guardInTx: async (tx) => {
        const [liveConv] = await tx
          .select({ id: convs.id })
          .from(convs)
          .where(
            and(
              eq(convs.workspaceId, input.workspaceId),
              eq(convs.id, input.conversationId),
              eq(convs.bridgeId, target.bridgeId),
            ),
          )
          .for("share");
        if (!liveConv) {
          guardPassed = false;
          return false;
        }
        if (input.eventId) {
          const [ev] = await tx
            .select({
              redacted: sql<boolean>`coalesce((${domainEvents.payload}->>'redacted')::boolean, false)`,
            })
            .from(domainEvents)
            .where(and(eq(domainEvents.workspaceId, input.workspaceId), eq(domainEvents.id, input.eventId)))
            .limit(1);
          if (ev?.redacted) {
            guardPassed = false;
            return false;
          }
        }
        return true;
      },
    });
    if (!guardPassed) break;
    notified.push(userId);
  }
  return notified;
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
    eventId: input.eventId,
    contactLabel: input.contactLabel,
    text: input.summary?.trim() || input.reason,
  });
}

export function notifyDeskProcessHandoff(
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
    eventId: input.eventId,
    contactLabel: input.contactLabel,
    text: "A linked workflow requested human handoff for this conversation. Review the conversation to follow up.",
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
    eventId: input.eventId,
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

export async function notifyDeskIntentFailure(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    intentId: string;
    status: "rejected" | "failed";
    reason: string;
    summary?: string | null;
    processName?: string | null;
    processSectorId?: string | null;
    contactLabel?: string | null;
  },
): Promise<string[]> {
  const target = await resolveDeskNotificationRecipients(deps.db, input.workspaceId, input.conversationId);
  if (!target || target.userIds.length === 0) return [];
  const visible = await decisionVisibleRecipients(
    deps.db,
    input.workspaceId,
    input.processSectorId ?? null,
    target.userIds,
  );
  const processName = input.processName?.trim();
  const title = excerpt(processName ? `${processName} (${input.status})` : `Process ${input.status}`);
  const text = [input.reason.trim(), input.summary?.trim()].filter(Boolean).join(": ") || input.status;
  const redactedTitle = "Workflow needs attention";
  const redactedText =
    "A linked workflow could not complete for this conversation. Review the conversation to follow up.";
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_handoff",
    priority: "critical",
    dedupeToken: `desk_intent:${input.intentId}`,
    slaMs: DESK_INTENT_FAILED_SLA_MS,
    contactLabel: input.contactLabel,
    title,
    text,
    target,
    contentFor: (userId) =>
      visible.has(userId) ? { title, text } : { title: redactedTitle, text: redactedText },
  });
}

export interface DeskProviderAlertTarget {
  userId: string;
  sectorId?: string;
}

export async function resolveDeskProviderAlertTargets(
  db: Db,
  workspaceId: string,
  input: { credentialKey: string; credentialId?: string | null; sectorId?: string | null },
): Promise<DeskProviderAlertTarget[]> {
  const credId =
    input.credentialId ?? (input.credentialKey.startsWith("cred:") ? input.credentialKey.slice(5) : null);
  let isWorkspaceWide =
    input.credentialKey.startsWith("platform:") || input.credentialKey === "workspace:primary";
  if (!isWorkspaceWide && credId) {
    const [ws] = await db
      .select({ primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    isWorkspaceWide = ws?.primaryCredentialId === credId;
  }

  const affectedSectorIds = new Set<string>();
  if (input.sectorId) affectedSectorIds.add(input.sectorId);

  if (credId) {
    const boundSectors = await db
      .select({ id: sectors.id })
      .from(sectors)
      .where(
        and(
          eq(sectors.workspaceId, workspaceId),
          isNull(sectors.archivedAt),
          sql`${sectors.executionProfile}->>'credentialId' = ${credId}`,
        ),
      );
    for (const s of boundSectors) affectedSectorIds.add(s.id);

    const fallbackBridges = await db
      .select({ sectorId: bridges.sectorId })
      .from(bridges)
      .where(
        and(
          eq(bridges.workspaceId, workspaceId),
          sql`${bridges.sectorId} is not null`,
          sql`jsonb_typeof(${bridges.deskConfig}->'fallbackModels') = 'array'`,
          sql`exists (
            select 1 from jsonb_array_elements(${bridges.deskConfig}->'fallbackModels') fb
            where fb->>'credentialId' = ${credId}
          )`,
        ),
      );
    for (const b of fallbackBridges) if (b.sectorId) affectedSectorIds.add(b.sectorId);
  }

  if (isWorkspaceWide) {
    const wsSectors = await db
      .select({ id: sectors.id })
      .from(bridges)
      .innerJoin(sectors, and(eq(sectors.workspaceId, bridges.workspaceId), eq(sectors.id, bridges.sectorId)))
      .where(
        and(
          eq(bridges.workspaceId, workspaceId),
          eq(bridges.enabled, true),
          isNull(sectors.archivedAt),
          sql`${sectors.executionProfile}->>'credentialId' is null`,
        ),
      );
    for (const s of wsSectors) affectedSectorIds.add(s.id);
  }

  const wsMembers = await db
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(eq(members.workspaceId, workspaceId));
  const adminIds = [
    ...new Set(wsMembers.filter((m) => can(m.role, "configure")).map((m) => m.userId)),
  ].sort();
  const adminSet = new Set(adminIds);
  const targets: DeskProviderAlertTarget[] = adminIds.map((userId) => ({
    userId,
    ...(input.sectorId ? { sectorId: input.sectorId } : {}),
  }));

  if (affectedSectorIds.size > 0) {
    const leads = await db
      .select({ userId: sectorMembers.userId, sectorId: sectorMembers.sectorId })
      .from(sectorMembers)
      .innerJoin(
        members,
        and(eq(members.workspaceId, sectorMembers.workspaceId), eq(members.userId, sectorMembers.userId)),
      )
      .where(
        and(
          eq(sectorMembers.workspaceId, workspaceId),
          inArray(sectorMembers.sectorId, [...affectedSectorIds]),
          eq(sectorMembers.role, "lead"),
        ),
      )
      .orderBy(asc(sectorMembers.userId), asc(sectorMembers.sectorId));
    const seen = new Set(adminSet);
    for (const lead of leads) {
      if (seen.has(lead.userId)) continue;
      seen.add(lead.userId);
      targets.push({ userId: lead.userId, sectorId: lead.sectorId });
    }
  }
  return targets;
}

export async function resolveDeskProviderAlertRecipients(
  db: Db,
  workspaceId: string,
  sectorId?: string | null,
): Promise<string[]> {
  const targets = await resolveDeskProviderAlertTargets(db, workspaceId, {
    credentialKey: "",
    sectorId,
  });
  return targets.map((t) => t.userId).sort();
}

export async function closeDeskProviderIncidentNotifications(
  deps: AppDeps,
  workspaceId: string,
  credentialKey: string,
  incidentId: string,
): Promise<void> {
  const at = deps.now();
  const rows = await deps.db
    .update(notifications)
    .set({
      doneAt: sql`coalesce(${notifications.doneAt}, ${at.toISOString()}::timestamptz)`,
      waiting: false,
      critical: false,
      remindAt: null,
      updatedAt: at,
    })
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.groupKey, `desk_provider_incident:${credentialKey}:${incidentId}`),
        sql`${notifications.source}->>'incidentId' = ${incidentId}`,
        or(isNull(notifications.doneAt), eq(notifications.waiting, true)),
      ),
    )
    .returning();
  await publishNotifications(deps, rows);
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
  const targets = await resolveDeskProviderAlertTargets(deps.db, input.workspaceId, input);
  const groupKey = `${alert.kind}:${input.credentialKey}:${input.incidentId}`;
  for (const target of targets) {
    await notify(deps, {
      workspaceId: input.workspaceId,
      userId: target.userId,
      kind: alert.kind,
      reason: alert.kind,
      priority: alert.priority,
      groupKey,
      dedupeToken: groupKey,
      ...(alert.slaMs !== undefined
        ? { remindAt: new Date(deps.now().getTime() + alert.slaMs), autoReminder: true }
        : {}),
      replaceSource: true,
      source: {
        credentialKey: input.credentialKey,
        incidentId: input.incidentId,
        ...(input.credentialId ? { credentialId: input.credentialId } : {}),
        ...(target.sectorId ? { sectorId: target.sectorId } : {}),
        label: input.label,
      },
      latest: { title: input.label, text: excerpt(alert.text) },
    });
  }
  return targets.map((t) => t.userId);
}

export async function notifyDeskProviderIncident(
  deps: AppDeps,
  input: DeskProviderAlertInput & { errorCode?: string | null; errorStatus?: number | null },
): Promise<string[]> {
  const [live] = await deps.db
    .select({ state: deskCredentialHealth.state, incidentId: deskCredentialHealth.incidentId })
    .from(deskCredentialHealth)
    .where(
      and(
        eq(deskCredentialHealth.workspaceId, input.workspaceId),
        eq(deskCredentialHealth.credentialKey, input.credentialKey),
      ),
    );
  if (!live || live.state === "healthy" || live.incidentId !== input.incidentId) return [];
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
  await closeDeskProviderIncidentNotifications(
    deps,
    input.workspaceId,
    input.credentialKey,
    input.incidentId,
  );
  return emitDeskProviderAlert(deps, input, {
    kind: "desk_provider_recovered",
    priority: "fyi",
    text: input.summary?.trim() || input.label,
  });
}

export async function notifyDeskEffectApproval(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    sectorId?: string | null;
    decisionId: string;
    effectKey: string;
    reason: string;
    summary?: string | null;
    contactLabel?: string | null;
  },
): Promise<string[]> {
  const target = await resolveDeskApprovalRecipients(deps.db, input.workspaceId, input.conversationId);
  if (!target || target.userIds.length === 0) return [];
  const visSectorId = input.sectorId === undefined ? target.sectorId : input.sectorId;
  const visible = await decisionVisibleRecipients(deps.db, input.workspaceId, visSectorId, target.userIds);
  const title = "Approval needed to send message";
  const text = input.summary?.trim() || input.reason;
  const redactedText = "A pending outbound message requires approval. Open the decision to review.";
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_handoff",
    priority: "critical",
    dedupeToken: `desk_effect_approval:${input.decisionId}`,
    slaMs: DESK_HANDOFF_SLA_MS,
    sectorId: input.sectorId,
    decisionId: input.decisionId,
    contactLabel: input.contactLabel,
    title,
    text,
    target,
    contentFor: (userId) => (visible.has(userId) ? { title, text } : { title, text: redactedText }),
  });
}

export async function notifyDeskEffectBlocked(
  deps: AppDeps,
  input: {
    workspaceId: string;
    conversationId: string;
    bridgeId: string;
    sectorId?: string | null;
    effectKey: string;
    reason: string;
    summary?: string | null;
    contactLabel?: string | null;
  },
): Promise<string[]> {
  const target = await resolveDeskNotificationRecipients(deps.db, input.workspaceId, input.conversationId);
  if (!target || target.userIds.length === 0) return [];
  const visSectorId = input.sectorId === undefined ? target.sectorId : input.sectorId;
  const visible = await decisionVisibleRecipients(deps.db, input.workspaceId, visSectorId, target.userIds);
  const title = "Outbound message blocked";
  const text = input.summary?.trim() || input.reason;
  const redactedText =
    "An automated outbound message could not be delivered for this conversation. Review the conversation to follow up.";
  return emitDeskNotification(deps, {
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    kind: "desk_handoff",
    priority: "critical",
    dedupeToken: `desk_effect_blocked:${input.conversationId}:${input.effectKey}`,
    slaMs: DESK_HANDOFF_SLA_MS,
    contactLabel: input.contactLabel,
    title,
    text,
    target,
    contentFor: (userId) => (visible.has(userId) ? { title, text } : { title, text: redactedText }),
  });
}
