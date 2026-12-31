import {
  type BudgetScope,
  estimateUsd,
  type PriceBook,
  type Reservation,
  type UsageSource,
} from "@vanr/core/usage";
import { schema } from "@vanr/engine/db";
import { contextWindowOf } from "@vanr/engine/models/catalog";
import { PRICES } from "@vanr/engine/models/prices";
import type { AdvisorSpec, ModelProvider, Usage } from "@vanr/engine/models/types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { type AgentRow, agentBudgetScope, monthKey, seesSpend } from "../agents";
import { canReadChannel, channelBudgetScope, channelSpendScope } from "../channels";
import { sessionScopesOfRun } from "../issue-sessions";
import { log } from "../logger";
import { sectorIn, sectorScope, sectorStopped } from "../sectors";
import { sectorMonth } from "../usage-ledger";
import {
  type CallPayer,
  capsOf,
  type Live,
  modelOf,
  type RuntimeHost,
  turnMaxTokensFor,
  workspaceOf,
} from "./state";

const BUDGET_WARNING_RATIO = 0.8;
const CHANNEL_WARNINGS = [0.75, 0.9] as const;

const { agents, channels, members } = schema;

export async function scopesOf(host: RuntimeHost, live: Live): Promise<BudgetScope[]> {
  return [...capsOf(live), ...(await sessionScopesOfRun(host.deps, live.runId))];
}

export async function releasing<T>(
  host: RuntimeHost,
  reservation: Reservation,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    await host.deps.ledger.release(reservation);
    throw err;
  }
}

async function resolveSectorId(
  host: RuntimeHost,
  req: { sectorId?: string | null; channelId?: string | null; scopes?: readonly BudgetScope[] },
): Promise<string | null> {
  if (req.sectorId) return req.sectorId;
  const fromScope = req.scopes?.find((s) => s.kind === "sector")?.id;
  if (fromScope) return fromScope;
  if (!req.channelId) return null;
  const [row] = await host.deps.db
    .select({ sectorId: channels.sectorId })
    .from(channels)
    .where(eq(channels.id, req.channelId));
  return row?.sectorId ?? null;
}

export async function checkSectorPlanBudget(
  host: RuntimeHost,
  req: {
    workspaceId: string;
    sectorId?: string | null;
    channelId?: string | null;
    scopes?: readonly BudgetScope[];
  },
): Promise<{ ok: true; sectorId: string | null } | { ok: false; scope: BudgetScope }> {
  const sectorId = await resolveSectorId(host, req);
  if (!sectorId) return { ok: true, sectorId: null };
  const sector = await sectorIn(host.deps.db, req.workspaceId, sectorId);
  if (!sector || sectorStopped(sector)) {
    return {
      ok: false,
      scope: { kind: "sector", id: sectorId, limitUsd: sector?.budgetPerMonthUsd ?? 0, period: "month" },
    };
  }
  if (sector.budgetPerMonthUsd !== null) {
    const { spent, reserved } = await sectorMonth(host.deps.db, sectorId, host.deps.now());
    if (spent + reserved >= Math.round(sector.budgetPerMonthUsd * 1_000_000)) {
      return {
        ok: false,
        scope: { kind: "sector", id: sectorId, limitUsd: sector.budgetPerMonthUsd, period: "month" },
      };
    }
  }
  return { ok: true, sectorId };
}

export async function reserveCall(
  host: RuntimeHost,
  req: CallPayer & {
    model?: string;
    priceBook?: PriceBook;
    channelId?: string | null;
    sectorId?: string | null;
    scopes?: readonly BudgetScope[];
    promptBytes: number;
    maxTokens: number;
    advisor?: AdvisorSpec;
  },
): Promise<{ ok: true; reservation: Reservation } | { ok: false; scope: BudgetScope }> {
  const at = host.deps.now();
  const channel = req.channelId ? await channelSpendScope(host.deps.db, req.channelId) : null;
  const scopes = [
    ...(req.agent ? [await agentBudgetScope(host.deps.db, req.agent)] : []),
    ...(channel ? [channel] : []),
    ...(req.scopes ?? []),
  ];
  const book = req.priceBook ?? PRICES;
  let estimate = estimateUsd(book, {
    model: modelOf(req),
    promptBytes: req.promptBytes,
    maxTokens: req.maxTokens,
    at,
  });
  if (req.advisor)
    estimate +=
      req.advisor.maxUses *
      estimateUsd(book, {
        model: req.advisor.model,
        promptBytes: req.promptBytes + req.maxTokens,
        maxTokens: req.advisor.maxTokens,
        at,
      });
  const sectorId = await resolveSectorId(host, req);
  const res = await host.deps.ledger.reserve({
    workspaceId: workspaceOf(req),
    scopes,
    estimateUsd: estimate,
    at,
    sectorId,
  });
  return res.ok ? { ok: true, reservation: res.reservation } : { ok: false, scope: res.scope };
}

export async function settleCall(
  host: RuntimeHost,
  reservation: Reservation,
  call: CallPayer & {
    model?: string;
    userId: string | null;
    runId: string;
    channelId: string | null;
    sectorId?: string | null;
    source: UsageSource;
    usage: Usage;
    keySource: ModelProvider["keySource"];
    priceBook?: PriceBook;
    assignmentId?: string | null;
  },
): Promise<number> {
  const at = host.deps.now();
  const { costUsd } = await host.deps.ledger.settle(reservation, {
    workspaceId: workspaceOf(call),
    agentId: call.agent?.id ?? null,
    userId: call.userId,
    runId: call.runId,
    channelId: call.channelId,
    assignmentId: call.assignmentId ?? null,
    sectorId: call.sectorId ?? null,
    source: call.source,
    model: modelOf(call),
    usage: call.usage,
    keySource: call.keySource,
    priceBook: call.priceBook,
    at,
  });
  return costUsd;
}

export async function recordPlanCall(
  host: RuntimeHost,
  call: Parameters<typeof settleCall>[2] & { scopes?: readonly BudgetScope[] },
  model: string,
): Promise<number> {
  const sectorId = await resolveSectorId(host, call);
  const capScopes: BudgetScope[] = [...(call.scopes ?? [])];
  if (sectorId && !capScopes.some((s) => s.kind === "sector")) {
    const sector = await sectorIn(host.deps.db, workspaceOf(call), sectorId);
    const scope = sector ? sectorScope(sector) : null;
    if (scope) capScopes.push(scope);
  }
  const { costUsd } = await host.deps.ledger.record(
    {
      workspaceId: workspaceOf(call),
      agentId: call.agent?.id ?? null,
      userId: call.userId,
      runId: call.runId,
      channelId: call.channelId,
      assignmentId: call.assignmentId ?? null,
      sectorId,
      source: call.source,
      model,
      usage: call.usage,
      keySource: "plan",
      at: host.deps.now(),
    },
    capScopes,
  );
  return costUsd;
}

export async function budgetNotices(
  host: RuntimeHost,
  agent: AgentRow,
  channelId: string | null,
  initiatedBy: string | null,
): Promise<void> {
  try {
    await host.budgetCheck(agent);
    if (channelId) await channelBudgetCheck(host, channelId, initiatedBy);
  } catch (err) {
    log.error("runtime.budget_notice_failed", { agentId: agent.id, err });
  }
}

export async function budgetCheck(
  host: RuntimeHost,
  agent: AgentRow,
  rejected = false,
  priceBook?: PriceBook,
): Promise<"ok" | "warning" | "exhausted"> {
  const at = host.deps.now();
  const scope = await agentBudgetScope(host.deps.db, agent);
  const spent = await host.deps.ledger.spent(scope, at);
  const resolved = priceBook ? null : await host.opts.providerFor(agent);
  const provider = resolved && !("error" in resolved) ? resolved : null;
  const book = priceBook ?? provider?.priceBook ?? PRICES;
  const maxTokens = turnMaxTokensFor(
    provider?.contextWindowOf?.(agent.model) ?? contextWindowOf(agent.model),
  );
  const floor = book.at(agent.model, at)
    ? estimateUsd(book, { model: agent.model, promptBytes: 0, maxTokens, at })
    : 0;
  if (rejected || spent + floor > scope.limitUsd) {
    await notifyBudget(host, agent, "exhausted", spent, scope.limitUsd);
    return "exhausted";
  }
  if (spent >= scope.limitUsd * BUDGET_WARNING_RATIO) {
    await notifyBudget(host, agent, "warning", spent, scope.limitUsd);
    return "warning";
  }
  return "ok";
}

export async function notifyBudget(
  host: RuntimeHost,
  agent: AgentRow,
  kind: "warning" | "exhausted",
  spent: number,
  budget: number,
): Promise<void> {
  const { db, hub } = host.deps;
  const month = monthKey(host.deps.now());
  const sees = await host.seesUsage(agent.workspaceId, agent.ownerUserId);
  const [row] = await db.select({ notice: agents.budgetNotice }).from(agents).where(eq(agents.id, agent.id));
  const notice = row?.notice ?? "";
  if (notice === `${kind}:${month}` || (kind === "warning" && notice === `exhausted:${month}`)) return;
  await db
    .update(agents)
    .set({ budgetNotice: `${kind}:${month}` })
    .where(eq(agents.id, agent.id));
  if (kind === "warning" && !sees) return;
  hub.toUser(agent.workspaceId, agent.ownerUserId, {
    type: kind === "exhausted" ? "budget.cap_reached" : "budget.threshold_reached",
    agentId: agent.id,
    spentUsd: sees ? spent : null,
    budgetUsd: sees ? budget : null,
  });
}

export async function channelBudgetCheck(
  host: RuntimeHost,
  channelId: string,
  requesterId: string | null,
  rejected = false,
): Promise<void> {
  const { db, hub } = host.deps;
  const scope = await channelBudgetScope(db, channelId);
  if (!scope) return;
  const at = host.deps.now();
  const spent = await host.deps.ledger.spent(scope, at);
  const crossed = CHANNEL_WARNINGS.filter((r) => spent >= scope.limitUsd * r);
  const level =
    rejected || spent >= scope.limitUsd
      ? "exhausted"
      : crossed.length
        ? String(Math.round((crossed.at(-1) as number) * 100))
        : null;
  if (!level) return;
  const rank = (l: string) => (l === "exhausted" ? 3 : l === "90" ? 2 : l === "75" ? 1 : 0);
  const month = monthKey(at);
  const [row] = await db
    .select({ workspaceId: channels.workspaceId, name: channels.name, notice: channels.budgetNotice })
    .from(channels)
    .where(eq(channels.id, channelId));
  if (!row) return;
  const [lastLevel, lastMonth] = (row.notice ?? "").split(":");
  if (lastMonth === month && rank(lastLevel ?? "") >= rank(level)) return;
  const admins = await db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, row.workspaceId), inArray(members.role, ["owner", "admin"])));
  const to = new Set([...admins.map((a) => a.userId), ...(requesterId ? [requesterId] : [])]);
  const recipients: { userId: string; sees: boolean; reads: boolean }[] = [];
  for (const userId of to) {
    const sees = await host.seesUsage(row.workspaceId, userId);
    if (!sees && level !== "exhausted") continue;
    const reads = await canReadChannel(db, { workspaceId: row.workspaceId, userId, channelId });
    recipients.push({ userId, sees, reads });
  }
  const claimed = await db
    .update(channels)
    .set({ budgetNotice: `${level}:${month}` })
    .where(
      and(
        eq(channels.id, channelId),
        row.notice === null ? isNull(channels.budgetNotice) : eq(channels.budgetNotice, row.notice),
      ),
    )
    .returning({ id: channels.id });
  if (claimed.length === 0) return;
  for (const { userId, sees, reads } of recipients)
    hub.toUser(row.workspaceId, userId, {
      type: "channel.budget",
      channelId,
      channelName: reads ? row.name : null,
      level,
      spentUsd: sees ? spent : null,
      budgetUsd: sees ? scope.limitUsd : null,
    });
}

export async function seesUsage(host: RuntimeHost, workspaceId: string, userId: string): Promise<boolean> {
  const [member] = await host.deps.db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, workspaceId), eq(members.userId, userId)));
  return !!member && seesSpend(member);
}
