// Rules of each agent's browser and the per-step log.
//
// The policy goes to the runner with every browser operation: the agent always operates as "agent", and only
// the input of whoever took control goes as "person". The runner applies it before every load and every
// action (apps/runner/src/cdp.ts); the server only builds the policy from the settings.
//
// The log keeps each step of the agent in the browser: time, tool, what it asked for, URL, result and the
// page thumbnail. The table only grows (a database trigger) and the thumbnail stays in the server's blobs,
// outside the Drive: no agent tool reaches it.
import type {
  AgentBrowserSettings,
  BrowserLevel,
  BrowserLogEntry,
  InjectionSignal,
  SiteRule,
} from "@vanr/contract";
import { type BrowserDriver, type BrowserPolicy, DEFAULT_BROWSER_LEVEL } from "@vanr/engine/browser-policy";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import type { BlockedLoad } from "@vanr/engine/runner-protocol";
import { and, desc, eq, gt, inArray, lt, or } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { readableSteps } from "../run-access";
import { authorizeSectorScope, inScope, sectorPolicyOf } from "./sector-scope";

const { agents, browserPolicies, browserInterventions, browserLogEntries } = schema;

type BrowserSettingsRow = typeof browserPolicies.$inferSelect;
type BrowserLogEntryRow = typeof browserLogEntries.$inferSelect;

export async function browserSettingsOf(db: Db, agentId: string): Promise<BrowserSettingsRow | undefined> {
  const [row] = await db.select().from(browserPolicies).where(eq(browserPolicies.agentId, agentId));
  return row;
}

/** A row without a level is from before it: a filled list meant "only these sites". */
export function levelOf(row: BrowserSettingsRow | undefined): BrowserLevel {
  return row?.level ?? (row && row.permittedDomains.length > 0 ? "strict" : DEFAULT_BROWSER_LEVEL);
}

function sitesOf(row: BrowserSettingsRow | undefined): SiteRule[] {
  return [
    ...(row?.permittedDomains ?? []).map((pattern) => ({ pattern, access: "write" as const })),
    ...(row?.readDomains ?? []).map((pattern) => ({ pattern, access: "read" as const })),
  ];
}

export function toBrowserSettings(row: BrowserSettingsRow | undefined): AgentBrowserSettings {
  return {
    permittedDomains: row?.permittedDomains ?? [],
    level: levelOf(row),
    sites: sitesOf(row),
    privateRanges: row?.privateRanges ?? [],
    privateRangesRunnerId: row?.privateRangesRunnerId ?? null,
  };
}

/**
 * The agent's open browser request in one scope (at most one): a sector's browser on the runner is its own, so a
 * sector's request never stands for the agent's own browser or another sector's.
 */
export async function openIntervention(db: Db, agentId: string, sectorId: string | null, now = new Date()) {
  const [h] = await db
    .select()
    .from(browserInterventions)
    .where(
      and(
        eq(browserInterventions.agentId, agentId),
        inScope(browserInterventions.sectorId, sectorId),
        gt(browserInterventions.expiresAt, now),
        inArray(browserInterventions.status, ["pending", "active"]),
      ),
    );
  return h ?? null;
}

/** Who drives the scope's browser now: the person who took over (active request) or the agent. */
export async function driverOf(
  db: Db,
  agentId: string,
  sectorId: string | null,
  now = new Date(),
): Promise<BrowserDriver> {
  return (await openIntervention(db, agentId, sectorId, now))?.status === "active" ? "person" : "agent";
}

/**
 * The browser policy on runner `runnerId`. In a sector, the sector's own rules (`policy.browser`; missing means the
 * default level and no site), never the agent's lists or private ranges. Outside a sector, the agent's; a private
 * range only holds on the runner where it was allowed.
 */
export async function policyFor(
  deps: Pick<AppDeps, "db">,
  scope: { workspaceId: string; agentId: string; sectorId: string | null },
  runnerId: string,
  driver: BrowserDriver,
): Promise<BrowserPolicy> {
  if (scope.sectorId !== null) {
    const { browser } = await sectorPolicyOf(deps.db, scope.workspaceId, scope.sectorId);
    return {
      driver,
      level: browser?.level ?? DEFAULT_BROWSER_LEVEL,
      sites: browser?.sites ?? [],
      privateRanges: [],
    };
  }
  const row = await browserSettingsOf(deps.db, scope.agentId);
  return {
    driver,
    level: levelOf(row),
    sites: sitesOf(row),
    privateRanges: row && row.privateRangesRunnerId === runnerId ? row.privateRanges : [],
  };
}

/**
 * Sends the current policy to the scope's open Chrome (the agent's own, or a sector's): the driver changed or the
 * lists changed. With no runner online, or a sector the agent may no longer work for there, nothing (the next
 * operation already carries the new policy, or is refused).
 */
export async function pushPolicy(deps: AppDeps, agentId: string, sectorId: string | null = null) {
  const [agent] = await deps.db
    .select({ handle: agents.handle, environmentId: agents.environmentId, workspaceId: agents.workspaceId })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent?.environmentId || !deps.runners.isOnline(agent.environmentId)) return;
  const runnerId = agent.environmentId;
  const sector =
    sectorId === null
      ? null
      : await authorizeSectorScope(deps.db, { workspaceId: agent.workspaceId, sectorId, agentId, runnerId });
  if (sector && !sector.ok) return;
  const policy = await policyFor(
    deps,
    { workspaceId: agent.workspaceId, agentId, sectorId },
    runnerId,
    await driverOf(deps.db, agentId, sectorId, deps.now()),
  );
  await deps.runners
    .call(
      runnerId,
      "browser.policy",
      { policy },
      {
        agent: { id: agentId, handle: agent.handle },
        timeoutMs: 10_000,
        ...(sector?.ok ? { sector: sector.scope } : {}),
      },
    )
    .catch((err) => log.warn("browser.policy_push_failed", { err, agentId, sectorId }));
}

// ---- per-step log ----

const STEP_TEXT_MAX = 500;

const clipValue = (v: unknown): unknown =>
  typeof v === "string" && v.length > STEP_TEXT_MAX ? `${v.slice(0, STEP_TEXT_MAX)}…` : v;

const entryShotKey = (workspaceId: string, agentId: string, entryId: string) =>
  `browser-log/${workspaceId}/${agentId}/${entryId}.jpg`;

interface StepInput {
  workspaceId: string;
  agentId: string;
  /** The sector the step ran for; null for the agent's own browser. */
  sectorId: string | null;
  runnerId: string;
  runId: string | null;
  channelId: string | null;
  tool: string;
  /** What the tool asked for. Never carries a secret's value (the secret goes by name). */
  action: Record<string, unknown>;
  url: string | null;
  outcome: BrowserLogEntryRow["outcome"];
  message: string | null;
  blocked: BlockedLoad[];
  /** What the prompt-injection detector found in what the action returned (`@vanr/engine/injection`). */
  signals?: InjectionSignal[];
  /** JPEG thumbnail in base64, from the runner. */
  shot?: string;
}

/** Records the step. A failure to record doesn't undo the action, which already happened: it stays in the server log. */
/** Writes the step; false when it could not be stored. A thumbnail that fails to upload only loses the image. */
export async function recordStep(deps: AppDeps, input: StepInput): Promise<boolean> {
  const id = newId("bs");
  let shotKey: string | null = null;
  if (input.shot) {
    try {
      const key = entryShotKey(input.workspaceId, input.agentId, id);
      await deps.blobs.put(key, new Uint8Array(Buffer.from(input.shot, "base64")), "image/jpeg");
      shotKey = key;
    } catch (err) {
      log.error("browser.log_entry_shot_failed", { err, agentId: input.agentId, tool: input.tool });
    }
  }
  try {
    await deps.db.insert(browserLogEntries).values({
      id,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      sectorId: input.sectorId,
      runnerId: input.runnerId,
      runId: input.runId,
      channelId: input.channelId,
      tool: input.tool,
      action: Object.fromEntries(Object.entries(input.action).map(([k, v]) => [k, clipValue(v)])),
      url: input.url ? (clipValue(input.url) as string) : null,
      outcome: input.outcome,
      message: input.message ? (clipValue(input.message) as string) : null,
      blocked: input.blocked.slice(0, 10),
      signals: input.signals ?? [],
      shotKey,
      at: deps.now(),
    });
    return true;
  } catch (err) {
    log.error("browser.log_entry_record_failed", { err, agentId: input.agentId, tool: input.tool });
    return false;
  }
}

export function toBrowserLogEntry(row: BrowserLogEntryRow): BrowserLogEntry {
  return {
    id: row.id,
    agentId: row.agentId,
    runId: row.runId,
    channelId: row.channelId,
    tool: row.tool,
    action: row.action,
    url: row.url,
    outcome: row.outcome,
    message: row.message,
    blocked: row.blocked,
    signals: row.signals,
    hasShot: !!row.shotKey,
    at: row.at.toISOString(),
  };
}

export const STEPS_PAGE_MAX = 100;

/**
 * The agent's steps in one scope (a sector's browser, or its own with `sectorId` null), newest to oldest (`before` =
 * id of the last one on the previous page).
 */
export async function listSteps(
  db: Db,
  agentId: string,
  opts: { sectorId: string | null; runId?: string; before?: string; limit: number },
  viewer: { workspaceId: string; userId: string },
): Promise<BrowserLogEntryRow[]> {
  const conds = [
    eq(browserLogEntries.agentId, agentId),
    inScope(browserLogEntries.sectorId, opts.sectorId),
    readableSteps(db, viewer),
  ];
  if (opts.runId) conds.push(eq(browserLogEntries.runId, opts.runId));
  if (opts.before) {
    const [ref] = await db
      .select({ at: browserLogEntries.at })
      .from(browserLogEntries)
      .where(and(eq(browserLogEntries.id, opts.before), eq(browserLogEntries.agentId, agentId)));
    // The same time (ms) with a smaller id also comes: the order is (time, id).
    const after =
      ref &&
      or(
        lt(browserLogEntries.at, ref.at),
        and(eq(browserLogEntries.at, ref.at), lt(browserLogEntries.id, opts.before)),
      );
    if (after) conds.push(after);
  }
  return db
    .select()
    .from(browserLogEntries)
    .where(and(...conds))
    .orderBy(desc(browserLogEntries.at), desc(browserLogEntries.id))
    .limit(Math.min(opts.limit, STEPS_PAGE_MAX));
}
