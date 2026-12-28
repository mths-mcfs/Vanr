// 30-day "always allow" rules (K1/K2, no flag A); never applies to the Principal Agent.
import { createHash } from "node:crypto";
import { type ApprovalRule, can, PERMISSIONS } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { STANDING_RULE_TTL_MS } from "@vanr/engine/effects";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { WorkspaceMember } from "./context";
import { ownersOf } from "./control";

const { approvalRules, agents, members } = schema;

export type ApprovalRuleRow = typeof approvalRules.$inferSelect;

const keyOf = (key: string) => createHash("sha256").update(key).digest("hex");

/** Uncached DB lookup so revocations/expiries apply immediately; matches and increments count atomically. */
export async function matchRule(
  db: Db,
  q: { workspaceId: string; agentId: string; tool: string; key: string; at: Date },
): Promise<{ id: string } | null> {
  const [row] = await db
    .update(approvalRules)
    .set({ uses: sql`${approvalRules.uses} + 1`, lastUsedAt: q.at })
    .where(
      and(
        eq(approvalRules.workspaceId, q.workspaceId),
        eq(approvalRules.agentId, q.agentId),
        eq(approvalRules.tool, q.tool),
        eq(approvalRules.ruleKey, keyOf(q.key)),
        isNull(approvalRules.revokedAt),
        gt(approvalRules.expiresAt, q.at),
        // Void once creator loses agent authority or while agent is the Principal Agent.
        exists(
          db
            .select({ one: sql`1` })
            .from(members)
            .innerJoin(agents, eq(agents.id, approvalRules.agentId))
            .where(
              and(
                eq(agents.isPrimary, false),
                eq(members.workspaceId, approvalRules.workspaceId),
                eq(members.userId, approvalRules.createdByUserId),
                or(
                  eq(agents.ownerUserId, members.userId),
                  inArray(members.role, [...PERMISSIONS.manage_agents]),
                ),
              ),
            ),
        ),
      ),
    )
    .returning({ id: approvalRules.id });
  return row ?? null;
}

export async function rememberRule(
  db: Db,
  r: {
    workspaceId: string;
    agentId: string;
    tool: string;
    key: string;
    label: string;
    approvalId: string;
    actorUserId: string;
    at: Date;
  },
): Promise<ApprovalRuleRow> {
  const expiresAt = new Date(r.at.getTime() + STANDING_RULE_TTL_MS);
  const [row] = await db
    .insert(approvalRules)
    .values({
      id: newId("rule"),
      workspaceId: r.workspaceId,
      agentId: r.agentId,
      tool: r.tool,
      ruleKey: keyOf(r.key),
      label: r.label,
      approvalId: r.approvalId,
      createdByUserId: r.actorUserId,
      createdAt: r.at,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: [approvalRules.agentId, approvalRules.tool, approvalRules.ruleKey],
      targetWhere: sql`revoked_at is null`,
      set: {
        label: r.label,
        approvalId: r.approvalId,
        createdByUserId: r.actorUserId,
        createdAt: r.at,
        expiresAt,
      },
    })
    .returning();
  if (!row) throw new Error("approval rule upsert returned nothing");
  return row;
}

function mayManage(me: WorkspaceMember, ownerUserId: string | undefined): boolean {
  return ownerUserId === me.userId || can(me.role, "manage_agents");
}

export async function rulesView(
  db: Db,
  me: WorkspaceMember,
  at: Date,
  agentId?: string,
): Promise<ApprovalRule[]> {
  const rows = await db
    .select()
    .from(approvalRules)
    .where(
      and(
        eq(approvalRules.workspaceId, me.workspaceId),
        isNull(approvalRules.revokedAt),
        gt(approvalRules.expiresAt, at),
        agentId ? eq(approvalRules.agentId, agentId) : undefined,
        can(me.role, "manage_agents")
          ? undefined
          : inArray(
              approvalRules.agentId,
              db
                .select({ id: agents.id })
                .from(agents)
                .where(and(eq(agents.workspaceId, me.workspaceId), eq(agents.ownerUserId, me.userId))),
            ),
      ),
    )
    .orderBy(desc(approvalRules.createdAt))
    .limit(500);
  const owners = await ownersOf(
    db,
    me.workspaceId,
    rows.map((r) => r.agentId),
  );
  return rows
    .filter((r) => mayManage(me, owners.get(r.agentId)?.ownerUserId))
    .map((r) => ({
      id: r.id,
      agentId: r.agentId,
      tool: r.tool,
      label: r.label,
      createdByUserId: r.createdByUserId,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      uses: r.uses,
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    }));
}

export async function revokeRule(
  db: Db,
  me: WorkspaceMember,
  id: string,
  at: Date,
): Promise<"ok" | "not_found" | "forbidden"> {
  const [row] = await db
    .select()
    .from(approvalRules)
    .where(
      and(
        eq(approvalRules.workspaceId, me.workspaceId),
        eq(approvalRules.id, id),
        isNull(approvalRules.revokedAt),
      ),
    );
  if (!row) return "not_found";
  const owner = (await ownersOf(db, me.workspaceId, [row.agentId])).get(row.agentId);
  if (!mayManage(me, owner?.ownerUserId)) return "forbidden";
  const done = await db
    .update(approvalRules)
    .set({ revokedAt: at, revokedByUserId: me.userId })
    .where(and(eq(approvalRules.id, id), isNull(approvalRules.revokedAt)))
    .returning({ id: approvalRules.id });
  return done.length > 0 ? "ok" : "not_found";
}
