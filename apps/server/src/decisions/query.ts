import { can, type DecisionItem, type DecisionKind } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { and, count, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { readableDecisionBasesSql, viewerOfMember } from "../bases/access";
import { readableChannelsSql } from "../channels";
import type { WorkspaceMember } from "../context";
import type { ApprovalRow } from "../control";
import { canAccessDeskConversationById } from "../desk/access";
import { badRequest, notFound } from "../http";
import { readablePagesSql } from "../wiki/access";
import { type DecisionRow, toDecisionItem } from "./projectors";

const { agents, approvals, decisionItems, knowledgePages, members, sectorMembers } = schema;

const URGENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type DecisionOrder = "newest" | "oldest";

export interface DecisionFilter {
  status?: "closed" | "open";
  sectorId?: string;
  kind?: DecisionKind;
  order?: DecisionOrder;
  urgent?: boolean;
  now?: Date;
  cursor?: string;
  limit?: number;
}

export type Listed = { row: DecisionRow; approval: ApprovalRow | null; seesWork: boolean };

export const effectiveStatus = sql`(case when ${decisionItems.kind} = 'action_approval' then ${approvals.status} else ${decisionItems.status} end)`;
const createdMs = sql`date_trunc('milliseconds', ${decisionItems.createdAt})`;

export function visibleSql(me: WorkspaceMember): SQL {
  const admin = can(me.role, "configure");
  const mySectors = sql`(select ${sectorMembers.sectorId} from ${sectorMembers} where ${sectorMembers.workspaceId} = ${me.workspaceId} and ${sectorMembers.userId} = ${me.userId})`;
  const inSector = admin
    ? sql`true`
    : sql`(${decisionItems.sectorId} is null or ${decisionItems.sectorId} in ${mySectors})`;
  const readsPage = sql`(${decisionItems.subjectKind} is distinct from 'page' or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.subjectId} and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  const readsHostPage = sql`(${decisionItems.payload}->>'hostPageId' is null or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.payload}->>'hostPageId' and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  const readsSourceHostPage = sql`(${decisionItems.payload}->>'sourceHostPageId' is null or exists (select 1 from ${knowledgePages} where ${knowledgePages.id} = ${decisionItems.payload}->>'sourceHostPageId' and ${knowledgePages.workspaceId} = ${me.workspaceId} and ${knowledgePages.deletedAt} is null and ${readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId })}))`;
  const readsBases = readableDecisionBasesSql(
    viewerOfMember(me),
    sql`${decisionItems.kind}`,
    sql`${decisionItems.payload}`,
  );
  const ownerLeft = can(me.role, "manage_agents")
    ? sql`or not exists (select 1 from ${members} where ${members.workspaceId} = ${me.workspaceId} and ${members.userId} = ${agents.ownerUserId})`
    : sql``;
  const decides = sql`(case when ${agents.isPrimary} then ${approvals.requesterUserId} is not distinct from ${me.userId} else (${agents.ownerUserId} = ${me.userId} ${ownerLeft}) end)`;
  const noChannel = admin
    ? sql`${approvals.channelId} is null`
    : sql`(${approvals.channelId} is null and (${approvals.sectorId} is null or ${approvals.sectorId} in ${mySectors}))`;
  const readsApproval = sql`(${decides} or ${noChannel} or ${approvals.channelId} in ${readableChannelsSql(me)})`;
  const readsChannel = sql`(${decisionItems.payload}->>'channelId' is null or ${decisionItems.payload}->>'channelId' in ${readableChannelsSql(me)})`;
  return sql`(case when ${decisionItems.kind} = 'action_approval' then coalesce(${readsApproval}, false) else (${inSector} and ${readsPage} and ${readsHostPage} and ${readsSourceHostPage} and ${readsBases} and ${readsChannel}) end)`;
}

function seesWorkSql(me: WorkspaceMember): SQL {
  if (can(me.role, "configure")) return sql<boolean>`true`;
  const decider = sql`(case when ${agents.isPrimary} then ${approvals.requesterUserId} is not distinct from ${me.userId} else ${agents.ownerUserId} = ${me.userId} end)`;
  return sql<boolean>`(${decisionItems.kind} <> 'action_approval' or ${decisionItems.sectorId} is null or ${decider} or ${decisionItems.sectorId} in (select ${sectorMembers.sectorId} from ${sectorMembers} where ${sectorMembers.workspaceId} = ${me.workspaceId} and ${sectorMembers.userId} = ${me.userId}))`;
}

const listed = (db: Db, me: WorkspaceMember) =>
  db
    .select({ row: decisionItems, approval: approvals, seesWork: seesWorkSql(me).mapWith(Boolean) })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(agents, eq(agents.id, approvals.agentId));

export async function withoutUnreadPages(
  db: Db,
  me: WorkspaceMember,
  items: Listed[],
): Promise<DecisionItem[]> {
  const conflictsOf = (l: Listed) =>
    l.row.kind === "wiki_promote_conflict" && Array.isArray(l.row.payload.conflicts)
      ? (l.row.payload.conflicts as { pageId?: unknown }[])
      : [];
  const briefOf = (l: Listed): { brief: Record<string, unknown>; evidence: unknown[] } | null => {
    const raw = l.row.payload.brief;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const brief = raw as Record<string, unknown>;
    if (!Array.isArray(brief.evidence)) return null;
    return { brief, evidence: brief.evidence };
  };
  const briefRefIds = (evidence: unknown[], kind: string) =>
    evidence.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const rec = entry as { kind?: unknown; refId?: unknown };
      if (rec.kind !== kind || typeof rec.refId !== "string") return [];
      const refId = rec.refId.trim();
      return refId.length > 0 ? [refId] : [];
    });
  const ids = [
    ...new Set(
      items.flatMap((l) => [
        ...conflictsOf(l).map((c) => String(c.pageId)),
        ...briefRefIds(briefOf(l)?.evidence ?? [], "wiki_page"),
      ]),
    ),
  ];
  const deskConvIds = [
    ...new Set(items.flatMap((l) => briefRefIds(briefOf(l)?.evidence ?? [], "desk_conversation"))),
  ];
  const [readableRows, deskChecks] = await Promise.all([
    ids.length === 0
      ? Promise.resolve([])
      : db
          .select({ id: knowledgePages.id })
          .from(knowledgePages)
          .where(
            and(
              eq(knowledgePages.workspaceId, me.workspaceId),
              inArray(knowledgePages.id, ids),
              isNull(knowledgePages.deletedAt),
              readablePagesSql({ workspaceId: me.workspaceId, userId: me.userId }),
            ),
          ),
    Promise.all(
      deskConvIds.map(async (convId) =>
        (await canAccessDeskConversationById(db, me.workspaceId, me.userId, convId)) ? convId : null,
      ),
    ),
  ]);
  const readable = new Set(readableRows.map((r) => r.id));
  const readableDeskConvs = new Set(deskChecks.filter((convId): convId is string => convId !== null));
  return items.map((l) => {
    const item = toDecisionItem(l.row, l.approval, l.seesWork);
    let payload = item.payload;
    if (l.row.kind === "wiki_promote_conflict") {
      const conflicts = conflictsOf(l).filter((c) => readable.has(String(c.pageId)));
      payload = { ...payload, conflicts };
    }
    const briefInfo = briefOf(l);
    if (briefInfo) {
      const evidence = briefInfo.evidence.filter((entry) => {
        if (typeof entry !== "object" || entry === null) return false;
        const rec = entry as { kind?: unknown; refId?: unknown };
        if (rec.kind === "wiki_page") {
          const refId = typeof rec.refId === "string" ? rec.refId.trim() : "";
          return refId.length > 0 && readable.has(refId);
        }
        if (rec.kind === "desk_conversation") {
          const refId = typeof rec.refId === "string" ? rec.refId.trim() : "";
          return refId.length > 0 && readableDeskConvs.has(refId);
        }
        if (rec.kind === "process_run" && !l.seesWork) return false;
        return true;
      });
      if (evidence.length !== briefInfo.evidence.length) {
        payload = { ...payload, brief: { ...briefInfo.brief, evidence } };
      }
    }
    return payload === item.payload ? item : { ...item, payload };
  });
}

const encodeCursor = (row: DecisionRow) =>
  Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");

function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!at || !id || Number.isNaN(new Date(at).getTime()))
    throw badRequest("Invalid cursor", { field: "cursor" });
  return { at: new Date(at).toISOString(), id };
}

export async function listDecisions(
  db: Db,
  me: WorkspaceMember,
  filter: DecisionFilter = {},
): Promise<{ decisions: DecisionItem[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
  const order: DecisionOrder = filter.order ?? "newest";
  const cur = filter.cursor ? decodeCursor(filter.cursor) : null;
  const urgentCutoff = filter.urgent
    ? new Date((filter.now ?? new Date()).getTime() + URGENT_WINDOW_MS).toISOString()
    : null;
  const cursorPredicate = cur
    ? order === "oldest"
      ? sql`(${createdMs}, ${decisionItems.id}) > (${cur.at}::timestamptz, ${cur.id})`
      : sql`(${createdMs}, ${decisionItems.id}) < (${cur.at}::timestamptz, ${cur.id})`
    : undefined;
  const urgentPredicate = urgentCutoff
    ? sql`((${decisionItems.dueAt} is not null and ${decisionItems.dueAt} <= ${urgentCutoff}::timestamptz) or (${decisionItems.kind} = 'action_approval' and ${effectiveStatus} = 'pending'))`
    : undefined;
  const orderSql =
    order === "oldest"
      ? sql`${createdMs} asc, ${decisionItems.id} asc`
      : sql`${createdMs} desc, ${decisionItems.id} desc`;
  const rows = await listed(db, me)
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        visibleSql(me),
        filter.sectorId ? and(eq(decisionItems.sectorId, filter.sectorId), seesWorkSql(me)) : undefined,
        filter.kind ? eq(decisionItems.kind, filter.kind) : undefined,
        filter.status === "open" ? sql`${effectiveStatus} = 'pending'` : undefined,
        filter.status === "closed" ? sql`${effectiveStatus} <> 'pending'` : undefined,
        urgentPredicate,
        cursorPredicate,
      ),
    )
    .orderBy(orderSql)
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    decisions: await withoutUnreadPages(db, me, page),
    nextCursor: rows.length > limit && last ? encodeCursor(last.row) : null,
  };
}

export async function countOpenDecisionsBySector(
  db: Db,
  me: WorkspaceMember,
  sectorIds: readonly string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(sectorIds)];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      sectorId: decisionItems.sectorId,
      n: count(),
    })
    .from(decisionItems)
    .leftJoin(
      approvals,
      and(eq(approvals.id, decisionItems.approvalId), eq(approvals.workspaceId, decisionItems.workspaceId)),
    )
    .leftJoin(agents, eq(agents.id, approvals.agentId))
    .where(
      and(
        eq(decisionItems.workspaceId, me.workspaceId),
        inArray(decisionItems.sectorId, ids),
        visibleSql(me),
        seesWorkSql(me),
        sql`${effectiveStatus} = 'pending'`,
      ),
    )
    .groupBy(decisionItems.sectorId);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.sectorId !== null) counts.set(row.sectorId, Number(row.n));
  }
  return counts;
}

export async function itemFor(db: Db, me: WorkspaceMember, id: string): Promise<Listed> {
  const [found] = await listed(db, me).where(
    and(eq(decisionItems.id, id), eq(decisionItems.workspaceId, me.workspaceId), visibleSql(me)),
  );
  if (!found) throw notFound("Decision not found");
  return found;
}

export async function getDecision(db: Db, me: WorkspaceMember, id: string): Promise<DecisionItem> {
  const [item] = await withoutUnreadPages(db, me, [await itemFor(db, me, id)]);
  if (!item) throw notFound("Decision not found");
  return item;
}
