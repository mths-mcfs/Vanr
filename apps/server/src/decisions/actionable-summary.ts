import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { WorkspaceMember } from "../context";
import { effectiveStatus, visibleSql } from "./query";

const { agents, approvals, decisionItems, members, sectorMembers } = schema;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ActionableDecisionSummary {
  actionable: number;
  urgent: number;
  approvals: number;
  other: number;
}

function canDecideApprovalSql(me: WorkspaceMember): SQL {
  const ownerLeft = can(me.role, "manage_agents")
    ? sql`or not exists (select 1 from ${members} where ${members.workspaceId} = ${me.workspaceId} and ${members.userId} = ${agents.ownerUserId})`
    : sql``;
  return sql`(${agents.id} is not null and coalesce(case when ${agents.isPrimary} then ${approvals.requesterUserId} = ${me.userId} else (${agents.ownerUserId} = ${me.userId} ${ownerLeft}) end, false))`;
}

function mayResolveOtherSql(me: WorkspaceMember): SQL {
  if (can(me.role, "configure")) return sql`true`;
  const isLead = sql`exists (select 1 from ${sectorMembers} where ${sectorMembers.workspaceId} = ${me.workspaceId} and ${sectorMembers.userId} = ${me.userId} and ${sectorMembers.sectorId} = ${decisionItems.sectorId} and ${sectorMembers.role} = 'lead')`;
  const namesOtherSector = sql`coalesce(${decisionItems.kind} = 'cross_sector_debate' and jsonb_typeof(${decisionItems.payload}->'sectors') = 'array' and exists (select 1 from jsonb_array_elements(${decisionItems.payload}->'sectors') as elem(val) where elem.val is distinct from to_jsonb(${decisionItems.sectorId})), false)`;
  return sql`(${decisionItems.sectorId} is not null and ${isLead} and not ${namesOtherSector})`;
}

export async function getActionableDecisionSummary(
  db: Db,
  me: WorkspaceMember,
  now: Date,
): Promise<ActionableDecisionSummary> {
  const soon = new Date(now.getTime() + DAY_MS).toISOString();
  const isApproval = sql`${decisionItems.kind} = 'action_approval'`;
  const actionable = sql`(case when ${isApproval} then ${canDecideApprovalSql(me)} else ${mayResolveOtherSql(me)} end)`;
  const [row] = await db
    .select({
      approvals: sql<number>`count(*) filter (where ${isApproval})::int`,
      other: sql<number>`count(*) filter (where not ${isApproval})::int`,
      urgentOther: sql<number>`count(*) filter (where not ${isApproval} and ${decisionItems.dueAt} is not null and ${decisionItems.dueAt} <= ${soon}::timestamptz)::int`,
    })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(
      agents,
      and(eq(agents.id, approvals.agentId), eq(agents.workspaceId, decisionItems.workspaceId)),
    )
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        visibleSql(me),
        sql`${effectiveStatus} = 'pending'`,
        actionable,
      ),
    );
  const approvalCount = Number(row?.approvals ?? 0);
  const other = Number(row?.other ?? 0);
  const urgentOther = Number(row?.urgentOther ?? 0);
  return {
    actionable: approvalCount + other,
    urgent: approvalCount + urgentOther,
    approvals: approvalCount,
    other,
  };
}
