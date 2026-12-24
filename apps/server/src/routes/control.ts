// Approvals, proposals, questions and undo.
//
// Approving and editing send the `payloadHash` of the version the person saw: if the effect changed after that
// (another edit, another request), the route answers `approval.changed` instead of approving something else.
//
// Deciding an approval, editing it and answering a question wake the run that waits on them (the agent runtime).
import type {
  AgentAction,
  AgentQuestion,
  Approval,
  ApprovalList,
  ApprovalRuleList,
  ApprovalStats,
  Proposal,
  ProposalList,
  UndoAllResult,
} from "@vanr/contract";
import { can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, desc, eq, gte, inArray, ne, type SQL, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { createMemory } from "../agent-memory";
import { canReadChannel, readableChannel, readableChannelsSql } from "../channels";
import type { AppEnv, WorkspaceMember } from "../context";
import {
  type ActionRow,
  actionInWorkspace,
  applyProposalText,
  applyUndo,
  approvalInWorkspace,
  approvalsView,
  canDecideFor,
  canUndo,
  decidesProposal,
  ownersOf,
  type ProposalRow,
  proposalsView,
  proposalTrail,
  publishActions,
  publishApproval,
  publishProposal,
  recordDecision,
  toQuestion,
  trailEntry,
  UNDO_WINDOW_MS,
} from "../control";
import { settleApprovalItem } from "../decisions/service";
import { conflict, forbidden, HttpError, notFound, param, readJson, readQuery } from "../http";
import { log } from "../logger";
import { actorName, toAction } from "../messages";
import { rememberRule, revokeRule, rulesView } from "../standing-rules";
import { requireMember, requirePermission, WORKSPACE } from "../workspace-scope";

/** Trail: the person remembered the request for 30 days. */
const rememberedEntry = (at: Date, name: string, label: string) =>
  trailEntry(at, "remembered", `${name} allowed this for 30 days (${label})`, { name, label });

const {
  agents,
  approvals,
  channels,
  members,
  proposals,
  questions,
  reversibleActions,
  gateDecisions,
  messages,
  runs,
  workspaces,
} = schema;

const ID_CHUNK = 10_000;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The decider's authority as of the locks the decision commits under, in the decision queue's order
 * (decisions/service.ts `resolveApprovalItem`): the workspace's row (role changes and removals lock it), the agent's,
 * then the owner and the caller's role read again. A change of owner, role, membership or Principal Agent role after
 * the request's checks doesn't let the old authority decide, and either entry point decides once. Approving runs the
 * agent's action: an archived agent's is refused.
 */
async function lockDecider(
  tx: Tx,
  me: WorkspaceMember,
  approval: { agentId: string; requesterUserId: string | null },
  approving: boolean,
) {
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, me.workspaceId))
    .for("share");
  const [agent] = await tx
    .select({ ownerUserId: agents.ownerUserId, archivedAt: agents.archivedAt, isPrimary: agents.isPrimary })
    .from(agents)
    .where(and(eq(agents.id, approval.agentId), eq(agents.workspaceId, me.workspaceId)))
    .for("share");
  if (!agent) throw notFound("Agent not found");
  if (approving && agent.archivedAt) throw conflict("agent.archived", "This agent was archived");
  const rows = await tx
    .select({ userId: members.userId, role: members.role })
    .from(members)
    .where(
      and(eq(members.workspaceId, me.workspaceId), inArray(members.userId, [agent.ownerUserId, me.userId])),
    );
  const role = rows.find((r) => r.userId === me.userId)?.role;
  const owner = {
    ownerUserId: agent.ownerUserId,
    ownerIsMember: rows.some((r) => r.userId === agent.ownerUserId),
    isPrimary: agent.isPrimary,
  };
  if (!role || !canDecideFor({ ...me, role }, owner, approval)) throw forbidden(notDecider(owner));
}

/** Who the refusal names: the requester for the Principal Agent's approvals, the owner for any other agent's. */
const notDecider = (owner: { isPrimary: boolean } | undefined) =>
  owner?.isPrimary ? "Only the person who asked decides" : "Only the agent's owner decides";

const decideBody = z.object({
  reason: z.string().trim().max(1000).optional(),
  payloadHash: z.string().trim().min(1).max(128).optional(),
  remember: z.boolean().optional(),
});

const editBody = z.object({
  input: z.record(z.string(), z.unknown()),
  payloadHash: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(1000).optional(),
  remember: z.boolean().optional(),
});

const alreadyResolved = () => conflict("approval.already_resolved", "Already decided");

/**
 * "Approve and remember" only where the gate let it be remembered (the runtime saves the key only on those), and never
 * for the Principal Agent: a rule would let it act without asking for everyone, not only for the one who remembered.
 */
function rememberCheck(
  row: { ruleKey: string | null; effect: string | null },
  owner: { isPrimary: boolean } | undefined,
) {
  if (!row.ruleKey || row.effect === "K3" || owner?.isPrimary !== false)
    throw new HttpError(400, "approval.not_rememberable", "This request can't be remembered", {
      field: "remember",
    });
}

/** The person decided about another version of the effect (or without seeing the hash): it doesn't count. */
function sameEffect(row: { payloadHash: string | null }, seen: string | undefined) {
  if (row.payloadHash && seen !== row.payloadHash)
    throw conflict("approval.changed", "What would run is not what you saw; reload and decide again");
}

/** The sectors the person belongs to (as a member or a lead). */
async function sectorsOfMember(db: Db, me: WorkspaceMember): Promise<Set<string>> {
  const rows = await db
    .select({ sectorId: schema.sectorMembers.sectorId })
    .from(schema.sectorMembers)
    .where(
      and(eq(schema.sectorMembers.workspaceId, me.workspaceId), eq(schema.sectorMembers.userId, me.userId)),
    );
  return new Set(rows.map((r) => r.sectorId));
}

async function readableChannelSet(
  db: Db,
  me: WorkspaceMember,
  channelIds: Iterable<string>,
): Promise<Set<string>> {
  const unique = [...new Set(channelIds)];
  const out = new Set<string>();
  if (unique.length === 0) return out;
  for (let i = 0; i < unique.length; i += ID_CHUNK) {
    const found = await db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          inArray(channels.id, unique.slice(i, i + ID_CHUNK)),
          sql`${channels.id} in ${readableChannelsSql(me)}`,
        ),
      );
    for (const r of found) out.add(r.id);
  }
  return out;
}

/**
 * Whoever doesn't decide only sees approvals of conversations they can read. One asked outside any conversation for a
 * sector is the sector's: its members and leads and workspace admins see it, not the whole workspace.
 */
async function visibleApprovals(
  db: Db,
  me: WorkspaceMember,
  rows: { sectorId: string | null }[],
  list: Approval[],
): Promise<Approval[]> {
  const channelIds = new Set<string>();
  let needsSectors = false;
  for (const [i, a] of list.entries()) {
    if (a.ownerUserId === me.userId || a.decidable) continue;
    if (!a.channelId) {
      if ((rows[i]?.sectorId ?? null) !== null) needsSectors = true;
      continue;
    }
    channelIds.add(a.channelId);
  }
  const mySectors = needsSectors && !can(me.role, "configure") ? await sectorsOfMember(db, me) : null;
  const readable = await readableChannelSet(db, me, channelIds);
  const out: Approval[] = [];
  for (const [i, a] of list.entries()) {
    if (a.ownerUserId === me.userId || a.decidable) {
      out.push(a);
      continue;
    }
    if (!a.channelId) {
      const sectorId = rows[i]?.sectorId ?? null;
      if (sectorId === null || mySectors === null || mySectors.has(sectorId)) out.push(a);
      continue;
    }
    if (readable.has(a.channelId)) out.push(a);
  }
  return out;
}

/**
 * A proposal made in a channel (its why and its evidence quote the conversation): whoever neither decides nor
 * decided only sees it if they can read the channel, as with approvals.
 */
async function visibleProposals(
  db: Db,
  me: WorkspaceMember,
  rows: ProposalRow[],
  at: Date,
): Promise<Proposal[]> {
  const views = await proposalsView(db, me, rows, at);
  const channelIds = new Set<string>();
  for (const [i, p] of views.entries()) {
    const channelId = rows[i]?.channelId;
    if (!channelId || p.decidable || p.canUndo || p.decidedBy === me.userId) continue;
    channelIds.add(channelId);
  }
  const readable = await readableChannelSet(db, me, channelIds);
  const out: Proposal[] = [];
  for (const [i, p] of views.entries()) {
    const channelId = rows[i]?.channelId;
    if (!channelId || p.decidable || p.canUndo || p.decidedBy === me.userId || readable.has(channelId)) {
      out.push(p);
    }
  }
  return out;
}

/** The action as the API shows it (a kind this server doesn't know never gets here: applyUndo turns it down). */
function actionOut(row: ActionRow): AgentAction {
  const out = toAction(row);
  if (!out) throw notFound("Action not found");
  return out;
}

/** SQL parity with `visibleApprovals`, applied before LIMIT so unreadable channels don't crowd out visible rows. */
function visibleApprovalsSql(me: WorkspaceMember): SQL {
  const ownerLeft = can(me.role, "manage_agents")
    ? sql`or (${approvals.status} = 'pending' and not exists (select 1 from ${members} where ${members.workspaceId} = ${me.workspaceId} and ${members.userId} = ${agents.ownerUserId}))`
    : sql``;
  const deciderOrOwner = sql`(${agents.id} is not null and coalesce(case when ${agents.isPrimary} then ${approvals.requesterUserId} = ${me.userId} else (${agents.ownerUserId} = ${me.userId} ${ownerLeft}) end, false))`;
  const noChannel = can(me.role, "configure")
    ? sql`${approvals.channelId} is null`
    : sql`(${approvals.channelId} is null and (${approvals.sectorId} is null or ${approvals.sectorId} in (select ${schema.sectorMembers.sectorId} from ${schema.sectorMembers} where ${schema.sectorMembers.workspaceId} = ${me.workspaceId} and ${schema.sectorMembers.userId} = ${me.userId})))`;
  return sql`(${deciderOrOwner} or ${noChannel} or ${approvals.channelId} in ${readableChannelsSql(me)})`;
}

/** SQL parity with `visibleProposals`, applied before LIMIT so unreadable channels don't crowd out visible rows. */
function visibleProposalsSql(me: WorkspaceMember, at: Date): SQL {
  const canConfigure = can(me.role, "configure");
  const canManage = can(me.role, "manage_agents");
  const decidesTarget = sql`case ${proposals.targetKind}
    when 'workspace_context' then ${canConfigure ? sql`true` : sql`false`}
    when 'workspace_memory' then ${canManage ? sql`true` : sql`false`}
    when 'agent_prompt' then ${canManage ? sql`true` : sql`exists (select 1 from ${agents} where ${agents.id} = ${proposals.recipientAgentId} and ${agents.workspaceId} = ${me.workspaceId} and ${agents.ownerUserId} = ${me.userId})`}
    else false
  end`;
  const activeDecision = sql`(${proposals.status} = 'pending' or (${proposals.status} = 'accepted' and exists (select 1 from ${reversibleActions} where ${reversibleActions.workspaceId} = ${me.workspaceId} and ${reversibleActions.kind} = 'proposal_applied' and ${reversibleActions.target}->>'id' = ${proposals.id} and ${reversibleActions.revertibleUntil} > ${at.toISOString()}::timestamptz)))`;
  return sql`(${proposals.channelId} is null or ${proposals.decidedBy} = ${me.userId} or (${activeDecision} and (${decidesTarget})) or ${proposals.channelId} in ${readableChannelsSql(me)})`;
}

export function registerControl(app: Hono<AppEnv>) {
  // ---- approvals ----

  app.get(`${WORKSPACE}/approvals`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const { status } = readQuery(c, z.object({ status: z.enum(["pending", "decided"]).optional() }));
    const rows = (
      await db
        .select({ row: approvals })
        .from(approvals)
        .leftJoin(
          agents,
          and(eq(agents.id, approvals.agentId), eq(agents.workspaceId, approvals.workspaceId)),
        )
        .where(
          and(
            eq(approvals.workspaceId, me.workspaceId),
            status === "pending" ? eq(approvals.status, "pending") : undefined,
            status === "decided" ? ne(approvals.status, "pending") : undefined,
            visibleApprovalsSql(me),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(300)
    ).map((r) => r.row);
    return c.json({
      approvals: await visibleApprovals(db, me, rows, await approvalsView(db, me, rows)),
    } satisfies ApprovalList);
  });

  // The gate's telemetry per class: how many calls, how many asked a person, how they ended and the time to the
  // decision (p50, p90). Only whoever sees the workspace's usage.
  app.get(`${WORKSPACE}/approvals/stats`, async (c) => {
    const me = requirePermission(c, "view_usage");
    const { db, now } = c.get("deps");
    const { days } = readQuery(c, z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }));
    const since = new Date(now().getTime() - days * 86_400_000);
    const decisionChannel = sql`coalesce(${runs.channelId}, ${runs.sourceChannelId}, ${approvals.channelId})`;
    const decideMs = sql<number>`extract(epoch from (${approvals.decidedAt} - ${approvals.createdAt})) * 1000`;
    const rows = await db
      .select({
        effect: gateDecisions.effect,
        calls: sql<number>`count(*)::int`,
        auto: sql<number>`count(*) filter (where ${gateDecisions.decision} = 'allow')::int`,
        asked: sql<number>`count(*) filter (where ${gateDecisions.decision} = 'ask')::int`,
        denied: sql<number>`count(*) filter (where ${gateDecisions.decision} = 'deny')::int`,
        approved: sql<number>`count(*) filter (where ${approvals.status} = 'approved' and not ${approvals.edited})::int`,
        edited: sql<number>`count(*) filter (where ${approvals.status} = 'approved' and ${approvals.edited})::int`,
        rejected: sql<number>`count(*) filter (where ${approvals.status} = 'rejected')::int`,
        expired: sql<number>`count(*) filter (where ${approvals.status} = 'expired')::int`,
        p50: sql<
          number | null
        >`percentile_cont(0.5) within group (order by ${decideMs}) filter (where ${approvals.decidedAt} is not null and ${approvals.status} in ('approved', 'rejected'))`,
        p90: sql<
          number | null
        >`percentile_cont(0.9) within group (order by ${decideMs}) filter (where ${approvals.decidedAt} is not null and ${approvals.status} in ('approved', 'rejected'))`,
      })
      .from(gateDecisions)
      .leftJoin(approvals, eq(approvals.id, gateDecisions.approvalId))
      .leftJoin(runs, eq(runs.id, gateDecisions.runId))
      .where(
        and(
          eq(gateDecisions.workspaceId, me.workspaceId),
          gte(gateDecisions.createdAt, since),
          // Only calls made in conversations the viewer reads (or in none): seeing usage is not reading every
          // private channel and DM.
          sql`(${decisionChannel} is null or ${decisionChannel} in ${readableChannelsSql(me)})`,
        ),
      )
      .groupBy(gateDecisions.effect)
      .orderBy(gateDecisions.effect);
    const round = (v: number | string | null) => (v === null ? null : Math.round(Number(v)));
    return c.json({
      since: since.toISOString(),
      byEffect: rows.map(({ p50, p90, ...r }) => ({ ...r, p50Ms: round(p50), p90Ms: round(p90) })),
    } satisfies ApprovalStats);
  });

  app.get(`${WORKSPACE}/approvals/:approvalId`, async (c) => {
    const me = requireMember(c);
    const { db } = c.get("deps");
    const row = await approvalInWorkspace(db, me.workspaceId, param(c, "approvalId"));
    const [view] = await visibleApprovals(db, me, [row], await approvalsView(db, me, [row]));
    if (!view) throw notFound("Approval not found");
    return c.json(view satisfies Approval);
  });

  const decide = (decision: "approved" | "rejected") =>
    app.post(
      `${WORKSPACE}/approvals/:approvalId/${decision === "approved" ? "approve" : "reject"}`,
      async (c) => {
        const me = requireMember(c);
        const deps = c.get("deps");
        const { db, runtime } = deps;
        const { reason, payloadHash, remember } = await readJson(c, decideBody);
        const row = await approvalInWorkspace(db, me.workspaceId, param(c, "approvalId"));
        const owner = (await ownersOf(db, me.workspaceId, [row.agentId])).get(row.agentId);
        if (!canDecideFor(me, owner, row)) throw forbidden(notDecider(owner));
        if (row.status !== "pending") throw alreadyResolved();
        // Rejecting runs nothing: it doesn't need the hash. Approving only counts for the effect the person saw.
        if (decision === "approved") sameEffect(row, payloadHash);
        const remembers = decision === "approved" && remember === true;
        if (remembers) rememberCheck(row, owner);
        const at = deps.now();
        const name = await actorName(db, me.workspaceId, { type: "person", id: me.userId });
        if (!runtime.awaitsApproval(row.id)) {
          // The run that asked already ended (it shouldn't happen: the end of a run cancels its pending ones).
          const entry = trailEntry(at, "canceled", "The work stopped before a decision");
          const ended = await db.transaction(async (tx) => {
            const [ended] = await tx
              .update(approvals)
              .set({
                status: "canceled",
                decidedAt: at,
                trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
              })
              .where(and(eq(approvals.id, row.id), eq(approvals.status, "pending")))
              .returning();
            // Its item in the decision queue closes with it.
            if (ended) await settleApprovalItem(tx, ended, at);
            return ended;
          });
          if (ended) await publishApproval(deps, ended, "approval.resolved");
          throw conflict("approval.gone", "The agent is no longer waiting for this");
        }
        const entries =
          decision === "approved"
            ? [
                trailEntry(at, "approved", `Approved by ${name}`, { name }),
                ...(remembers ? [rememberedEntry(at, name, row.ruleLabel ?? "")] : []),
              ]
            : [trailEntry(at, "rejected", `Rejected by ${name}`, { name, reason: reason ?? "" })];
        const next = await db.transaction(async (tx) => {
          await lockDecider(tx, me, row, decision === "approved");
          const next = await recordDecision(tx, row, {
            status: decision,
            deciderUserId: me.userId,
            at,
            reason: reason ?? null,
            entries,
          });
          if (!next) throw alreadyResolved();
          // The approval's item in the decision queue closes in the same transaction.
          await settleApprovalItem(tx, next, at, reason ?? null);
          if (remembers && next.ruleKey && next.ruleLabel)
            await rememberRule(tx, {
              workspaceId: me.workspaceId,
              agentId: next.agentId,
              tool: next.tool,
              key: next.ruleKey,
              label: next.ruleLabel,
              approvalId: next.id,
              actorUserId: me.userId,
              at,
            });
          return next;
        });
        // The run gets the decision first: the event is a side effect and must not keep it waiting.
        runtime.resolveApproval(row.id, {
          id: row.id,
          decision,
          reason: reason ?? null,
          byName: name,
          ...(decision === "approved" && row.payloadHash ? { payloadHash: row.payloadHash } : {}),
        });
        await publishApproval(deps, next, "approval.resolved");
        const [view] = await approvalsView(db, me, [next]);
        if (!view) throw notFound("Approval not found");
        return c.json(view satisfies Approval);
      },
    );
  decide("approved");
  decide("rejected");

  // Edit and approve: only the editable fields; the run validates with the tool's schema, plans again and returns
  // the preview and the hash of the new effect, which is the only one that runs.
  app.post(`${WORKSPACE}/approvals/:approvalId/edit`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db, runtime } = deps;
    const body = await readJson(c, editBody);
    const row = await approvalInWorkspace(db, me.workspaceId, param(c, "approvalId"));
    const owner = (await ownersOf(db, me.workspaceId, [row.agentId])).get(row.agentId);
    if (!canDecideFor(me, owner, row)) throw forbidden(notDecider(owner));
    if (row.status !== "pending") throw alreadyResolved();
    sameEffect(row, body.payloadHash);
    if (row.editable.length === 0)
      throw new HttpError(400, "invalid_request", "This request can't be edited", { field: "input" });
    const revised = await runtime.reviseApproval(row.id, body.input);
    if (!revised) throw conflict("approval.gone", "The agent is no longer waiting for this");
    if ("error" in revised)
      throw new HttpError(400, revised.code ?? "invalid_request", revised.error, { field: "input" });
    // The edit may change the predicate (or the class): the edited effect's one counts. The Principal Agent's never
    // carries one (`rememberCheck`).
    const rule = owner?.isPrimary === false ? revised.rule : null;
    if (body.remember) rememberCheck({ ruleKey: rule?.key ?? null, effect: revised.effect }, owner);
    const at = deps.now();
    const name = await actorName(db, me.workspaceId, { type: "person", id: me.userId });
    const entries = [
      trailEntry(at, "edited", `Edited by ${name}`, { name }),
      trailEntry(at, "approved", `Approved by ${name}`, { name }),
      ...(body.remember && rule ? [rememberedEntry(at, name, rule.label)] : []),
    ];
    const next = await db.transaction(async (tx) => {
      await lockDecider(tx, me, row, true);
      const next = await recordDecision(tx, row, {
        status: "approved",
        deciderUserId: me.userId,
        at,
        reason: body.reason ?? null,
        entries,
        edit: {
          seenHash: body.payloadHash,
          set: {
            originalInput: row.edited ? row.originalInput : row.input,
            input: revised.input,
            preview: revised.preview,
            detail: revised.preview.body ?? "",
            payloadHash: revised.payloadHash,
            effect: revised.effect,
            ruleKey: rule?.key ?? null,
            ruleLabel: rule?.label ?? null,
            edited: true,
          },
        },
      });
      if (!next) throw alreadyResolved();
      await settleApprovalItem(tx, next, at, body.reason ?? null);
      if (body.remember && rule)
        await rememberRule(tx, {
          workspaceId: me.workspaceId,
          agentId: next.agentId,
          tool: next.tool,
          key: rule.key,
          label: rule.label,
          approvalId: next.id,
          actorUserId: me.userId,
          at,
        });
      return next;
    });
    runtime.resolveApproval(row.id, {
      id: row.id,
      decision: "approved",
      reason: body.reason ?? null,
      byName: name,
      input: revised.input,
      payloadHash: revised.payloadHash,
      edited: true,
    });
    await publishApproval(deps, next, "approval.resolved");
    const [view] = await approvalsView(db, me, [next]);
    if (!view) throw notFound("Approval not found");
    return c.json(view satisfies Approval);
  });

  // ---- always allow ----

  app.get(`${WORKSPACE}/approval-rules`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { agentId } = readQuery(c, z.object({ agentId: z.string().max(64).optional() }));
    return c.json({ rules: await rulesView(deps.db, me, deps.now(), agentId) } satisfies ApprovalRuleList);
  });

  app.delete(`${WORKSPACE}/approval-rules/:approvalRuleId`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const out = await revokeRule(deps.db, me, param(c, "approvalRuleId"), deps.now());
    if (out === "not_found") throw notFound("Rule not found");
    if (out === "forbidden") throw forbidden("Only who answers for the agent revokes its rules");
    return c.body(null, 204);
  });

  // ---- proposals ----

  app.get(`${WORKSPACE}/proposals`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const at = deps.now();
    const rows = await deps.db
      .select()
      .from(proposals)
      .where(and(eq(proposals.workspaceId, me.workspaceId), visibleProposalsSql(me, at)))
      .orderBy(desc(proposals.createdAt))
      .limit(300);
    return c.json({
      proposals: await visibleProposals(deps.db, me, rows, at),
    } satisfies ProposalList);
  });

  /**
   * The proposal, locked for the decision's transaction: two decisions at once (accept twice, accept and reject)
   * apply one; the other finds it decided.
   */
  const lockedProposal = async (db: Db, me: WorkspaceMember, id: string, at: Date) => {
    const [row] = await db
      .select()
      .from(proposals)
      .where(and(eq(proposals.id, id), eq(proposals.workspaceId, me.workspaceId)))
      .for("update");
    if (!row) throw notFound("Proposal not found");
    const [view] = await proposalsView(db, me, [row], at);
    if (!view) throw notFound("Proposal not found");
    if (row.status !== "pending") {
      // Only whoever decides the target learns it was decided; anyone else gets the same 403 as before.
      if (!(await decidesProposal(db, me, row))) throw forbidden();
      throw conflict("proposal.decided", "Already decided");
    }
    if (!view.decidable) throw forbidden();
    return { row, view };
  };

  app.post(`${WORKSPACE}/proposals/:proposalId/accept`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { text } = await readJson(c, z.object({ text: z.string().trim().min(1).max(20_000).optional() }));
    const id = param(c, "proposalId");
    const at = deps.now();
    const name = await actorName(deps.db, me.workspaceId, { type: "person", id: me.userId });
    const next = await deps.db.transaction(async (tx) => {
      const { row, view } = await lockedProposal(tx, me, id, at);
      if (view.stale) throw conflict("proposal.stale", "The text changed since the proposal");
      const finalText = text ?? row.after;
      // The swap only counts if the text is still `before` (another person may have changed it in the middle).
      // Instructions and the workspace memory get a version with the proposal, who accepted and the title as reason.
      const applied = await applyProposalText(
        { ...deps, db: tx },
        row,
        row.before,
        finalText,
        { type: "person", id: me.userId },
        "proposal",
      );
      if (!applied) throw conflict("proposal.stale", "The text changed since the proposal");
      const edited = text !== undefined && text !== row.after;
      const entry = proposalTrail(
        at,
        "accepted",
        `${edited ? "Edited and accepted" : "Accepted"} by ${name}`,
        {
          name,
          ...(edited ? { edited: "true" } : {}),
        },
      );
      const [next] = await tx
        .update(proposals)
        .set({
          status: "accepted",
          after: finalText,
          decidedAt: at,
          decidedBy: me.userId,
          trail: sql`${proposals.trail} || ${JSON.stringify([entry])}::jsonb`,
        })
        .where(and(eq(proposals.id, row.id), eq(proposals.status, "pending")))
        .returning();
      if (!next) throw conflict("proposal.decided", "Already decided");
      // Accepting gets an undo: the text from before comes back as long as nobody touches it after.
      await tx.insert(reversibleActions).values({
        id: newId("act"),
        workspaceId: me.workspaceId,
        agentId: row.agentId,
        runId: row.runId,
        requesterUserId: me.userId,
        kind: "proposal_applied",
        target: { type: "proposal", id: row.id, title: row.title },
        params: { targetKind: row.targetKind },
        createdAt: at,
        revertibleUntil: new Date(at.getTime() + UNDO_WINDOW_MS),
      });
      return next;
    });
    await publishProposal(deps, next, "proposal.decided");
    const [out] = await proposalsView(deps.db, me, [next], deps.now());
    if (!out) throw notFound("Proposal not found");
    return c.json(out satisfies Proposal);
  });

  app.post(`${WORKSPACE}/proposals/:proposalId/reject`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const id = param(c, "proposalId");
    const at = deps.now();
    const name = await actorName(deps.db, me.workspaceId, { type: "person", id: me.userId });
    const next = await deps.db.transaction(async (tx) => {
      const { row } = await lockedProposal(tx, me, id, at);
      const entry = proposalTrail(at, "rejected", `Rejected by ${name}`, { name });
      const [next] = await tx
        .update(proposals)
        .set({
          status: "rejected",
          decidedAt: at,
          decidedBy: me.userId,
          trail: sql`${proposals.trail} || ${JSON.stringify([entry])}::jsonb`,
        })
        .where(and(eq(proposals.id, row.id), eq(proposals.status, "pending")))
        .returning();
      if (!next) throw conflict("proposal.decided", "Already decided");
      // The rejection becomes a lesson: the agent doesn't propose the same thing again.
      await createMemory(
        tx,
        at,
        {
          workspaceId: me.workspaceId,
          agentId: row.agentId,
          scope: "agent",
          text: `${name} rejected the proposal "${row.title}". Don't propose it again unless asked.`,
          kind: "lesson",
          source: "proposal",
          origin: { by: { type: "person", id: me.userId }, name, channel: null, at: at.toISOString() },
        },
        { author: { type: "person", id: me.userId }, reason: "proposal rejected" },
      );
      return next;
    });
    await publishProposal(deps, next, "proposal.decided");
    const [out] = await proposalsView(deps.db, me, [next], deps.now());
    if (!out) throw notFound("Proposal not found");
    return c.json(out satisfies Proposal);
  });

  // ---- questions ----

  app.post(`${WORKSPACE}/questions/:questionId/answer`, async (c) => {
    const me = requireMember(c);
    const { db, runtime } = c.get("deps");
    const input = await readJson(
      c,
      z.union([
        // As sent: an option is matched exactly against the stored ones (`"standard "` is not `"standard"`).
        z.object({ choice: z.string().min(1).max(200) }),
        z.object({ text: z.string().trim().min(1).max(4000) }),
      ]),
    );
    const [row] = await db
      .select()
      .from(questions)
      .where(and(eq(questions.id, param(c, "questionId")), eq(questions.workspaceId, me.workspaceId)));
    if (!row) throw notFound("Question not found");
    await readableChannel(db, { workspaceId: me.workspaceId, userId: me.userId, channelId: row.channelId });
    if (row.status !== "open") throw conflict("question.closed", "The question is no longer open");
    let answer: string;
    if ("choice" in input) {
      if (!row.choices.includes(input.choice)) {
        throw new HttpError(400, "invalid_request", "Not one of the choices", { field: "choice" });
      }
      answer = input.choice;
    } else answer = input.text;
    // The runtime closes the question and wakes the run that waits on it, if one still does. Only whoever was asked
    // answers (the answer becomes a decision in another person's run): it checks who that is now (rule A3).
    const next = await runtime.answerQuestion(row.id, answer, me.userId);
    if (next === "not_asked") throw forbidden("Only the person who was asked can answer");
    if (!next) throw conflict("question.closed", "The question is no longer open");
    return c.json(toQuestion(next) satisfies AgentQuestion);
  });

  // ---- undo ----

  const undoRoute = (direction: "undo" | "redo") =>
    app.post(`${WORKSPACE}/actions/:actionId/${direction}`, async (c) => {
      const me = requireMember(c);
      const deps = c.get("deps");
      const row = await actionInWorkspace(deps.db, me.workspaceId, param(c, "actionId"));
      const next = await applyUndo(deps, me, row, direction);
      // Committed: the receipt's refresh is a side event, and a failure there doesn't make the undo fail.
      if (next.messageId)
        await publishActions(deps, next.messageId).catch((err) =>
          log.error("undo.publish_failed", { actionId: next.id, direction, err }),
        );
      return c.json(actionOut(next) satisfies AgentAction);
    });
  undoRoute("undo");
  undoRoute("redo");

  app.post(`${WORKSPACE}/messages/:messageId/actions/undo`, async (c) => {
    const me = requireMember(c);
    const deps = c.get("deps");
    const { db } = deps;
    const messageId = param(c, "messageId");
    const none = () => notFound("No actions on this message");
    const [message] = await db
      .select({ channelId: messages.channelId })
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.workspaceId, me.workspaceId)));
    // A message in a channel the person can't read has nothing for them, like one that doesn't exist.
    if (
      !message ||
      !(await canReadChannel(db, {
        workspaceId: me.workspaceId,
        userId: me.userId,
        channelId: message.channelId,
      }))
    )
      throw none();
    const rows = await db
      .select()
      .from(reversibleActions)
      .where(
        and(eq(reversibleActions.workspaceId, me.workspaceId), eq(reversibleActions.messageId, messageId)),
      );
    // Only the actions the person may undo are listed or touched; the others don't show at all.
    const mine = new Set<string>();
    for (const row of rows) if (await canUndo(db, me, row)) mine.add(row.id);
    if (mine.size === 0) throw none();
    const now = deps.now().getTime();
    const failed: UndoAllResult["failed"] = [];
    for (const row of rows) {
      // "Undo all" only takes what is still open; the rest stays as it is.
      if (!mine.has(row.id)) continue;
      if (row.revertedAt || !row.revertibleUntil || row.revertibleUntil.getTime() <= now) continue;
      try {
        await applyUndo(deps, me, row, "undo");
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        failed.push({ actionId: row.id, code: err.code });
      }
    }
    // Committed: a failed refresh of the receipt is logged, and the result still says what was undone.
    await publishActions(deps, messageId).catch((err) =>
      log.error("undo.publish_failed", { messageId, direction: "undo", err }),
    );
    const after = await db
      .select()
      .from(reversibleActions)
      .where(
        and(eq(reversibleActions.workspaceId, me.workspaceId), eq(reversibleActions.messageId, messageId)),
      );
    return c.json({
      actions: after.flatMap((r) => (mine.has(r.id) ? (toAction(r) ?? []) : [])),
      failed,
    } satisfies UndoAllResult);
  });
}
