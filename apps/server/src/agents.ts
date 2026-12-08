// Agents: the API shape, the lookup in the workspace, the month's budget and who may edit.
import {
  AGENT_BODIES,
  AGENT_EXTRAS,
  AGENT_INKS,
  AGENT_MOUTHS,
  type Agent,
  type AgentAppearance,
  type AgentDetail,
  type AgentRole,
  can,
} from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { findModel } from "@vanr/engine/models/catalog";
import type { BudgetScope } from "@vanr/engine/usage";
import { and, count, eq, gte, inArray, isNotNull, isNull, ne, notInArray, or, sql, sum } from "drizzle-orm";
import type { Hono } from "hono";
import { readableChannelsSql } from "./channels";
import type { AppEnv, WorkspaceMember } from "./context";
import { badRequest, conflict, forbidden, notFound } from "./http";
import { EXECUTOR_MODELS, requireCanTalk, type Talker, withPlanOwner } from "./runners/plans";
import { canTalkTo } from "./runtime/route";

const { agents, runs, workspaces, channelMemberships, channels, credentials, debates, usageLines } = schema;

/**
 * Runs that count in the per-agent numbers (the month's usage, the report). The ones of a debate that is still
 * anonymous stay out until it ends: the size of each turn, crossed with each agent's token growth, would tell
 * who each participant is. The cap stays in the ledger, which counts everything.
 */
export const outsideAnonymousDebate = () =>
  or(
    isNull(runs.debateId),
    notInArray(
      runs.debateId,
      sql`(select ${debates.id} from ${debates} where ${debates.status} in ('open', 'stalled'))`,
    ),
  );

export type AgentRow = typeof agents.$inferSelect;
export type MemoryRow = typeof schema.memories.$inferSelect;

export const AGENT_ROLES = [
  "dev",
  "ops",
  "qa",
  "pm",
  "support",
  "sales",
  "marketing",
  "content",
  "data",
  "finance",
  "people",
  "research",
  "assistant",
  "custom",
] as const satisfies readonly AgentRole[];

export function isAgentRole(v: string): v is AgentRole {
  return AGENT_ROLES.some((r) => r === v);
}

const listed = <T extends string>(list: readonly T[], value: unknown): T | undefined =>
  list.find((v) => v === value);

/**
 * The appearance as the API gives it. The routes write the body, the ink, the mouth and the extra only from the
 * contract's lists; a stored value outside them (or null) is left out on the way out, as if the agent had no such part.
 */
export function toAppearance(stored: AgentAppearance): AgentAppearance {
  const body = listed(AGENT_BODIES, stored.body);
  const ink = listed(AGENT_INKS, stored.ink);
  const mouth = listed(AGENT_MOUTHS, stored.mouth);
  const extra = listed(AGENT_EXTRAS, stored.extra);
  return {
    color: stored.color,
    eyes: stored.eyes,
    adornment: stored.adornment,
    ...(body ? { body } : {}),
    ...(ink ? { ink } : {}),
    ...(mouth ? { mouth } : {}),
    ...(extra ? { extra } : {}),
  };
}

/** The model that answers now: each harness keeps its own, and "" leaves the choice to the runner's CLI. */
function answeringModel({ harnessKind, harnessModel, model }: AgentRow) {
  if (harnessKind === "model") return { model, label: findModel(model)?.label ?? null };
  const picked = EXECUTOR_MODELS[harnessKind].find((m) => m.value !== "" && m.value === harnessModel);
  return { model: harnessModel ?? "", label: picked?.label ?? null };
}

export function toAgent(row: Talker, viewerId: string, busy: boolean, testModel: boolean): Agent {
  const { model, label } = answeringModel(row);
  return {
    id: row.id,
    name: row.name,
    handle: row.handle,
    role: isAgentRole(row.role) ? row.role : "custom",
    instructions: row.instructions,
    isPrimary: row.isPrimary,
    model: row.model,
    ownerUserId: row.ownerUserId,
    audience: { mode: row.visibilityMode, userIds: row.audienceUserIds },
    reachable: canTalkTo(row, viewerId),
    appearance: toAppearance(row.appearance),
    harness: {
      kind: row.harnessKind,
      model,
      modelLabel: label,
      environment: row.environmentId,
    },
    advisor: row.advisorModel ? { model: row.advisorModel, maxUses: row.advisorMaxUses } : null,
    busy,
    testModel,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function agentInWorkspace(db: Db, workspaceId: string, agentId: string): Promise<AgentRow> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId)));
  if (!row) throw notFound("Agent not found");
  return row;
}

/** An archived agent is read-only: every write to it answers 409 agent.archived. */
export function requireActiveAgent(agent: { archivedAt: Date | null }) {
  if (agent.archivedAt) throw conflict("agent.archived", "This agent was archived");
}

/**
 * The writes under `/agents/:agentId` that stay open on an archived agent: each one only takes something away or
 * ends what is running (the archive itself, revoking its accounts, detaching or stopping its environment, closing
 * its browser, deleting a secret). Clearing the runner (`runnerId: null`) also stays open; that route decides by
 * its body, so it checks the archive itself.
 */
export const ARCHIVED_AGENT_WRITES_OPEN: readonly { method: string; path: RegExp }[] = [
  { method: "DELETE", path: /^$/ },
  { method: "POST", path: /^\/identity\/revoke$/ },
  { method: "DELETE", path: /^\/environment$/ },
  { method: "POST", path: /^\/environment\/stop$/ },
  { method: "PUT", path: /^\/environment\/target$/ },
  { method: "POST", path: /^\/browser\/stop$/ },
  { method: "DELETE", path: /^\/secrets\/[^/]+$/ },
];

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * An archived agent is read-only: every write under `/agents/:agentId` answers 409 agent.archived here, before the
 * route runs, except the ones listed above. A write that reaches an agent another way (a review, a proposal, a
 * request) checks it where it writes. The routes that recheck under a lock keep doing so.
 */
export function registerArchivedAgentGuard(app: Hono<AppEnv>) {
  app.use("/api/v1/workspaces/:workspaceId/agents/:agentId/*", async (c, next) => {
    if (!WRITES.has(c.req.method)) return next();
    const agentId = c.req.param("agentId");
    const rest = c.req.path.slice(c.req.path.indexOf(`/agents/${agentId}`) + `/agents/${agentId}`.length);
    if (ARCHIVED_AGENT_WRITES_OPEN.some((w) => w.method === c.req.method && w.path.test(rest))) return next();
    const member = c.get("member");
    if (!member || !agentId) return next();
    const [row] = await c
      .get("deps")
      .db.select({ archivedAt: agents.archivedAt })
      .from(agents)
      .where(and(eq(agents.workspaceId, member.workspaceId), eq(agents.id, agentId)));
    if (row) requireActiveAgent(row);
    return next();
  });
}

/** Who edits an agent: who manages agents or the agent's owner. */
export const isAgentEditor = (me: WorkspaceMember, agent: AgentRow) =>
  can(me.role, "manage_agents") || agent.ownerUserId === me.userId;

export function requireAgentEditor(me: WorkspaceMember, agent: AgentRow) {
  if (!isAgentEditor(me, agent)) throw forbidden();
}

/**
 * Who names the workspace's Principal Agent or takes the role away: whoever configures the workspace and manages its
 * agents. The Principal Agent reads every sector its requester may see and starts their processes, so the role is a
 * workspace setting, not an agent edit its owner may make.
 */
export const namesPrincipal = (me: Pick<WorkspaceMember, "role">) =>
  can(me.role, "configure") && can(me.role, "manage_agents");

/**
 * Serializes the moves of the workspace's Principal Agent role. Taken first in the transaction, before any agent row
 * is written: a move that locked a row first and then waited here could deadlock with one clearing that row.
 */
export async function lockPrincipal(tx: Db, workspaceId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agents-primary:${workspaceId}`}))`);
}

/**
 * Hands the Principal Agent role to `agentId`, inside a transaction that holds `lockPrincipal`. The flag comes off
 * every other agent first, archived ones too: the unique index covers archived rows, so a stale flag on one would
 * fail the hand-over. An agent archived in the meantime doesn't take the role (409 agent.archived).
 */
export async function takePrincipal(tx: Db, workspaceId: string, agentId: string) {
  await tx
    .update(agents)
    .set({ isPrimary: false })
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true), ne(agents.id, agentId)));
  const [taken] = await tx
    .update(agents)
    .set({ isPrimary: true })
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId), isNull(agents.archivedAt)))
    .returning({ id: agents.id });
  if (!taken) throw conflict("agent.archived", "This agent was archived");
}

/** The workspace's Principal Agent, or null while it has none (a workspace made before every one had it). */
export async function principalOf(db: Db, workspaceId: string): Promise<AgentRow | null> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true), isNull(agents.archivedAt)));
  return row ?? null;
}

/**
 * Who puts an agent where it answers (a channel's members, a debate's table): who edits it, or who talks to it.
 * Someone else's owner-only (or personal-plan) agent stays out. `PUT /agents/:id/channels` asks for the editor,
 * which this also lets through.
 */
export async function requirePlacesAgent(db: Db, me: WorkspaceMember, agent: AgentRow): Promise<void> {
  if (isAgentEditor(me, agent)) return;
  await requireCanTalk(db, agent, me.userId);
}

export const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
export const monthKey = (now: Date) => now.toISOString().slice(0, 7);

export interface MonthUsage {
  runs: number;
  tokens: number;
  costUsd: number;
}

export async function monthUsage(db: Db, agentIds: string[], now: Date): Promise<Map<string, MonthUsage>> {
  const out = new Map<string, MonthUsage>();
  if (agentIds.length === 0) return out;
  const rows = await db
    .select({
      agentId: runs.agentId,
      runs: count(),
      tokens: sum(sql`${runs.inputTokens} + ${runs.cachedTokens} + ${runs.outputTokens}`),
      cost: sum(runs.costUsd),
    })
    .from(runs)
    .where(
      and(inArray(runs.agentId, agentIds), gte(runs.createdAt, monthStart(now)), outsideAnonymousDebate()),
    )
    .groupBy(runs.agentId);
  for (const r of rows) {
    if (r.agentId === null) continue;
    out.set(r.agentId, { runs: r.runs, tokens: Number(r.tokens ?? 0), costUsd: Number(r.cost ?? 0) });
  }
  return out;
}

export async function workspaceBudgetDefaults(db: Db, workspaceId: string) {
  const [workspace] = await db
    .select({
      defaultBudget: workspaces.agentBudgetDefaultUsd,
      primaryCredentialId: workspaces.primaryCredentialId,
      name: workspaces.name,
      context: workspaces.context,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!workspace) throw notFound("Workspace not found");
  return workspace;
}

export const budgetOf = (agent: AgentRow, defaultBudget: number) => agent.budgetPerMonthUsd ?? defaultBudget;

/** The agent's cap for the month, as a ledger scope. */
export async function agentBudgetScope(db: Db, agent: AgentRow): Promise<BudgetScope> {
  const workspace = await workspaceBudgetDefaults(db, agent.workspaceId);
  return { kind: "agent", id: agent.id, limitUsd: budgetOf(agent, workspace.defaultBudget), period: "month" };
}

/**
 * The workspace's budget for the month: what its active agents may spend together, the one the overview measures
 * the month's spend against. With no active agent yet, a new agent's budget, so the first agent can be drafted.
 */
export async function workspaceMonthBudget(db: Db, workspaceId: string): Promise<number> {
  const { defaultBudget } = await workspaceBudgetDefaults(db, workspaceId);
  const active = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.archivedAt)));
  if (active.length === 0) return defaultBudget;
  return active.reduce((total, a) => total + budgetOf(a, defaultBudget), 0);
}

/** The workspace's month as a ledger scope: it counts all of the workspace's spend against its budget. */
export async function workspaceBudgetScope(db: Db, workspaceId: string): Promise<BudgetScope> {
  return {
    kind: "workspace",
    id: workspaceId,
    limitUsd: await workspaceMonthBudget(db, workspaceId),
    period: "month",
  };
}

/** A workspace key that still holds (not revoked). */
export async function requireCredential(db: Db, workspaceId: string, id: string | null | undefined) {
  if (!id) return;
  const [row] = await db
    .select({ id: credentials.id })
    .from(credentials)
    .where(
      and(eq(credentials.id, id), eq(credentials.workspaceId, workspaceId), isNull(credentials.revokedAt)),
    );
  if (!row) throw badRequest("Unknown credential", { field: "credentialId" });
}

/** Cost per agent since a date, for the usage report and the overview. */
export async function usageSince(db: Db, workspaceId: string, since: Date) {
  const rows = await db
    .select({ agentId: runs.agentId, calls: count(), cost: sum(runs.costUsd) })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        // A sector's own run (no agent) is in the ledger already (`workspaceCallsSince`): counting it here too
        // would count it twice.
        isNotNull(runs.agentId),
        gte(runs.createdAt, since),
        outsideAnonymousDebate(),
      ),
    )
    .groupBy(runs.agentId);
  const out = new Map<string, { calls: number; costUsd: number }>();
  for (const r of rows)
    if (r.agentId !== null) out.set(r.agentId, { calls: r.calls, costUsd: Number(r.cost ?? 0) });
  return out;
}

/**
 * The calls no agent paid since `since` (search answers and embeddings, wiki checks, agent drafts), by source: the
 * runs leave them out, so the usage report adds them from the ledger.
 */
export async function workspaceCallsSince(db: Db, workspaceId: string, since: Date) {
  const rows = await db
    .select({ source: usageLines.source, calls: count(), micros: sum(usageLines.costMicros) })
    .from(usageLines)
    .where(
      and(eq(usageLines.workspaceId, workspaceId), isNull(usageLines.agentId), gte(usageLines.at, since)),
    )
    .groupBy(usageLines.source)
    .orderBy(usageLines.source);
  return rows.map((r) => ({ kind: r.source, calls: r.calls, costUsd: Number(r.micros ?? 0) / 1_000_000 }));
}

/** Who looks at an agent's channels: whoever manages agents sees every one, anyone else only those they read. */
export interface ChannelViewer {
  userId: string;
  seesAll: boolean;
}

export const channelViewer = (me: WorkspaceMember): ChannelViewer => ({
  userId: me.userId,
  seesAll: can(me.role, "manage_agents"),
});

/**
 * The condition on `channels` for the channels a viewer may see of an agent's: channels only (DMs stay out), and,
 * for a viewer who doesn't manage agents, the public ones and the private ones they belong to. A private channel
 * they are not a member of stays out: its id would name a channel whose runs answer them 404. Every route that
 * shows or changes an agent's channels (its memberships and its channel rules) uses this one rule.
 */
export function visibleAgentChannel(db: Db, viewer?: ChannelViewer) {
  return and(
    eq(channels.kind, "channel"),
    viewer && !viewer.seesAll
      ? or(
          eq(channels.visibility, "public"),
          inArray(
            channels.id,
            db
              .select({ id: channelMemberships.channelId })
              .from(channelMemberships)
              .where(
                and(
                  eq(channelMemberships.memberType, "person"),
                  eq(channelMemberships.memberId, viewer.userId),
                ),
              ),
          ),
        )
      : undefined,
  );
}

/** The agent's channels, as `visibleAgentChannel` lets the viewer see them (archived ones stay out). */
export async function agentChannels(db: Db, agentId: string, viewer?: ChannelViewer) {
  return db
    .select({
      id: channelMemberships.channelId,
      replyMode: channelMemberships.replyMode,
      draftFirst: channelMemberships.draftFirst,
    })
    .from(channelMemberships)
    .innerJoin(channels, eq(channels.id, channelMemberships.channelId))
    .where(
      and(
        eq(channelMemberships.memberType, "agent"),
        eq(channelMemberships.memberId, agentId),
        isNull(channels.archivedAt),
        visibleAgentChannel(db, viewer),
      ),
    );
}

export async function toAgentDetail(
  db: Db,
  row: AgentRow,
  input: { viewer: ChannelViewer; seesUsage: boolean; busy: boolean; testModel: boolean; now: Date },
): Promise<AgentDetail> {
  return {
    ...toAgent(await withPlanOwner(db, row), input.viewer.userId, input.busy, input.testModel),
    ...(input.seesUsage ? await spendOf(db, row, input.now) : NO_SPEND),
    budgetInherited: row.budgetPerMonthUsd === null,
    credentialId: row.credentialId,
    channels: await agentChannels(db, row.id, input.viewer),
    // Pending requests the viewer may see, as the approvals list shows them: whoever decides them (the agent's
    // owner, or someone who manages agents once the owner left) sees all of them, anyone else only those of
    // conversations they read (and the ones asked outside any conversation). The Principal Agent's are each decided
    // by whoever asked: nobody decides all of them.
    queuedApprovals: (
      await db
        .select({ id: schema.approvals.id })
        .from(schema.approvals)
        .where(
          and(
            eq(schema.approvals.agentId, row.id),
            eq(schema.approvals.status, "pending"),
            (await decidesFor(db, row, input.viewer))
              ? undefined
              : sql`(${row.isPrimary ? sql`${schema.approvals.requesterUserId} is not distinct from ${input.viewer.userId} or ` : sql``}(${schema.approvals.channelId} is null and ${input.viewer.seesAll ? sql`true` : sql`(${schema.approvals.sectorId} is null or ${schema.approvals.sectorId} in (select ${schema.sectorMembers.sectorId} from ${schema.sectorMembers} where ${schema.sectorMembers.userId} = ${input.viewer.userId}))`}) or ${schema.approvals.channelId} in ${readableChannelsSql({ workspaceId: row.workspaceId, userId: input.viewer.userId })})`,
          ),
        )
    ).length,
  };
}

type Spend = Pick<
  AgentDetail,
  | "budgetSpentPct"
  | "budgetPerMonthUsd"
  | "inheritedBudgetUsd"
  | "monthRuns"
  | "monthTokens"
  | "costThisMonthUsd"
>;

/**
 * Who sees spend: amounts, tokens and a budget's share follow `view_usage`, as GET /usage. Every place that sends
 * spend out asks this one rule; whoever doesn't have it gets nulls.
 */
export const seesSpend = (me: Pick<WorkspaceMember, "role">) => can(me.role, "view_usage");

/** Spend and budget are shown under `view_usage`, as GET /usage: whoever doesn't have it gets nulls. */
const NO_SPEND: Spend = {
  budgetSpentPct: null,
  budgetPerMonthUsd: null,
  inheritedBudgetUsd: null,
  monthRuns: null,
  monthTokens: null,
  costThisMonthUsd: null,
};

async function spendOf(db: Db, row: AgentRow, now: Date): Promise<Spend> {
  const workspace = await workspaceBudgetDefaults(db, row.workspaceId);
  const usage = (await monthUsage(db, [row.id], now)).get(row.id) ?? { runs: 0, tokens: 0, costUsd: 0 };
  const budget = budgetOf(row, workspace.defaultBudget);
  return {
    budgetSpentPct: budget > 0 ? Math.min(999, Math.round((usage.costUsd / budget) * 100)) : 100,
    budgetPerMonthUsd: budget,
    inheritedBudgetUsd: workspace.defaultBudget,
    monthRuns: usage.runs,
    monthTokens: usage.tokens,
    costThisMonthUsd: usage.costUsd,
  };
}

/** The viewer decides the agent's approvals: its owner, or someone who manages agents once the owner left. */
async function decidesFor(db: Db, row: AgentRow, viewer: ChannelViewer): Promise<boolean> {
  if (row.isPrimary) return false;
  if (row.ownerUserId === viewer.userId) return true;
  if (!viewer.seesAll) return false;
  const [owner] = await db
    .select({ userId: schema.members.userId })
    .from(schema.members)
    .where(and(eq(schema.members.workspaceId, row.workspaceId), eq(schema.members.userId, row.ownerUserId)));
  return owner === undefined;
}

/** The agents' names and handles, for message authorship and the directory. */
export async function agentNames(
  db: Db,
  ids: string[],
): Promise<Map<string, { name: string; handle: string }>> {
  const out = new Map<string, { name: string; handle: string }>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ id: agents.id, name: agents.name, handle: agents.handle })
    .from(agents)
    .where(inArray(agents.id, ids));
  for (const r of rows) out.set(r.id, { name: r.name, handle: r.handle });
  return out;
}
