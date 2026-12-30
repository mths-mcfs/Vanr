import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { canAccessDeskConversationById, visibleDeskConversationsSql } from "../desk/access";
import { seesIssue, visibleIssuesSql } from "../work-access";

const { decisionItems, externalConversations, issues, members, notifications, sectorMembers } = schema;
type NotificationRow = typeof notifications.$inferSelect;

export const DESK_NOTIFICATION_KINDS = ["desk_handoff", "desk_gap", "desk_delivery_failed"] as const;
const DESK_KIND_SET: ReadonlySet<string> = new Set(DESK_NOTIFICATION_KINDS);
export const DESK_PROVIDER_NOTIFICATION_KINDS = [
  "desk_provider_incident",
  "desk_provider_recovered",
] as const;
const DESK_PROVIDER_KIND_SET: ReadonlySet<string> = new Set(DESK_PROVIDER_NOTIFICATION_KINDS);

export function isDeskNotificationKind(kind: string): boolean {
  return DESK_KIND_SET.has(kind);
}

function validConversationId(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw : null;
}

export function accessibleSourceSql(workspaceId: string, userId: string): SQL {
  const issueId = sql`case when jsonb_typeof(${notifications.source} -> 'issueId') = 'string' then ${notifications.source} ->> 'issueId' else null end`;
  const hasConversationRef = sql`(${notifications.source} ? 'conversationId' and jsonb_typeof(${notifications.source} -> 'conversationId') <> 'null')`;
  const isDeskKind = sql`${notifications.kind} in ('desk_handoff', 'desk_gap', 'desk_delivery_failed')`;
  const isProviderKind = sql`${notifications.kind} in ('desk_provider_incident', 'desk_provider_recovered')`;
  const validConversationSql = sql`(
    jsonb_typeof(${notifications.source} -> 'conversationId') = 'string'
    and btrim(${notifications.source} ->> 'conversationId') <> ''
    and exists (
      select 1 from ${externalConversations}
      where ${externalConversations.id} = ${notifications.source} ->> 'conversationId'
        and ${visibleDeskConversationsSql({ workspaceId, userId })}
    )
  )`;
  const validProviderAccessSql = sql`(
    exists (
      select 1 from ${members}
      where ${members.workspaceId} = ${workspaceId}
        and ${members.userId} = ${userId}
        and ${members.role} in ('owner', 'admin')
    )
    or (
      jsonb_typeof(${notifications.source} -> 'sectorId') = 'string'
      and btrim(${notifications.source} ->> 'sectorId') = ${notifications.source} ->> 'sectorId'
      and ${notifications.source} ->> 'sectorId' <> ''
      and exists (
        select 1 from ${sectorMembers}
        inner join ${members}
          on ${members.workspaceId} = ${sectorMembers.workspaceId}
         and ${members.userId} = ${sectorMembers.userId}
        where ${sectorMembers.workspaceId} = ${workspaceId}
          and ${sectorMembers.userId} = ${userId}
          and ${sectorMembers.sectorId} = ${notifications.source} ->> 'sectorId'
          and ${sectorMembers.role} = 'lead'
      )
    )
  )`;
  return sql`(${issueId} is null or exists (
    select 1 from ${issues}
    where ${issues.id} = ${issueId}
      and ${visibleIssuesSql({ workspaceId, userId })}
  )) and (
    (not ${isDeskKind} and not ${hasConversationRef})
    or ${validConversationSql}
  ) and (
    not ${isProviderKind}
    or ${validProviderAccessSql}
  )`;
}

export async function seesNotificationSource(
  db: Db,
  row: Pick<NotificationRow, "workspaceId" | "userId" | "kind" | "source">,
): Promise<{ ok: true } | { ok: false; reason: "issue_access" | "desk_access" }> {
  const issueId = typeof row.source.issueId === "string" ? row.source.issueId : null;
  if (issueId) {
    const [issue] = await db
      .select({ workspaceId: issues.workspaceId, projectId: issues.projectId, channelId: issues.channelId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.workspaceId, row.workspaceId)));
    if (!issue || !(await seesIssue(db, issue, { workspaceId: row.workspaceId, userId: row.userId }))) {
      return { ok: false, reason: "issue_access" };
    }
  }
  const rawConversationId = row.source.conversationId;
  const hasConversationRef =
    Object.hasOwn(row.source, "conversationId") &&
    rawConversationId !== undefined &&
    rawConversationId !== null;
  if (isDeskNotificationKind(row.kind) || hasConversationRef) {
    const conversationId = validConversationId(rawConversationId);
    if (
      !conversationId ||
      !(await canAccessDeskConversationById(db, row.workspaceId, row.userId, conversationId))
    ) {
      return { ok: false, reason: "desk_access" };
    }
  }
  if (DESK_PROVIDER_KIND_SET.has(row.kind)) {
    const [m] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.workspaceId, row.workspaceId), eq(members.userId, row.userId)))
      .limit(1);
    if (!m) return { ok: false, reason: "desk_access" };
    if (!can(m.role, "configure")) {
      const rawSectorId = row.source.sectorId;
      const sectorId =
        typeof rawSectorId === "string" && rawSectorId.length > 0 && rawSectorId === rawSectorId.trim()
          ? rawSectorId
          : "";
      if (!sectorId) return { ok: false, reason: "desk_access" };
      const [lead] = await db
        .select({ userId: sectorMembers.userId })
        .from(sectorMembers)
        .where(
          and(
            eq(sectorMembers.workspaceId, row.workspaceId),
            eq(sectorMembers.userId, row.userId),
            eq(sectorMembers.sectorId, sectorId),
            eq(sectorMembers.role, "lead"),
          ),
        )
        .limit(1);
      if (!lead) return { ok: false, reason: "desk_access" };
    }
  }
  return { ok: true };
}

export async function seesNotificationIssue(
  db: Db,
  row: Pick<NotificationRow, "workspaceId" | "userId" | "kind" | "source">,
): Promise<boolean> {
  return (await seesNotificationSource(db, row)).ok;
}

export async function sanitizeNotificationRows<
  R extends Pick<NotificationRow, "workspaceId" | "userId" | "source">,
>(db: Db, rows: readonly R[]): Promise<R[]> {
  const decisionIds = [
    ...new Set(
      rows
        .map((r) => (typeof r.source.decisionId === "string" ? r.source.decisionId.trim() : ""))
        .filter((id) => id.length > 0),
    ),
  ];
  if (decisionIds.length === 0) return [...rows];

  const workspaceIds = [...new Set(rows.map((r) => r.workspaceId))];
  const userIds = [...new Set(rows.map((r) => r.userId))];

  const [decisions, wsMembers, secMembers] = await Promise.all([
    db
      .select({
        id: decisionItems.id,
        workspaceId: decisionItems.workspaceId,
        sectorId: decisionItems.sectorId,
      })
      .from(decisionItems)
      .where(and(inArray(decisionItems.workspaceId, workspaceIds), inArray(decisionItems.id, decisionIds))),
    db
      .select({ workspaceId: members.workspaceId, userId: members.userId, role: members.role })
      .from(members)
      .where(and(inArray(members.workspaceId, workspaceIds), inArray(members.userId, userIds))),
    db
      .select({
        workspaceId: sectorMembers.workspaceId,
        userId: sectorMembers.userId,
        sectorId: sectorMembers.sectorId,
      })
      .from(sectorMembers)
      .where(and(inArray(sectorMembers.workspaceId, workspaceIds), inArray(sectorMembers.userId, userIds))),
  ]);

  const decisionByKey = new Map(decisions.map((d) => [`${d.workspaceId}|${d.id}`, d.sectorId]));
  const memberRoleByKey = new Map(wsMembers.map((m) => [`${m.workspaceId}|${m.userId}`, m.role]));
  const sectorsByKey = new Map<string, Set<string>>();
  for (const sm of secMembers) {
    const k = `${sm.workspaceId}|${sm.userId}`;
    const set = sectorsByKey.get(k) ?? new Set<string>();
    set.add(sm.sectorId);
    sectorsByKey.set(k, set);
  }

  return rows.map((row) => {
    const rawDecisionId = row.source.decisionId;
    if (typeof rawDecisionId !== "string" || rawDecisionId.trim().length === 0) return row;
    const role = memberRoleByKey.get(`${row.workspaceId}|${row.userId}`);
    const sectorId = decisionByKey.get(`${row.workspaceId}|${rawDecisionId.trim()}`);
    const canSee =
      role !== undefined &&
      sectorId !== undefined &&
      (can(role, "configure") ||
        sectorId === null ||
        sectorsByKey.get(`${row.workspaceId}|${row.userId}`)?.has(sectorId) === true);
    if (canSee) return row;
    const { decisionId: _dropped, ...restSource } = row.source;
    return { ...row, source: restSource };
  });
}
