import type { BrowserInterventionDecisionPayload, BrowserProfile, BrowserSessionLease } from "@vanr/contract";
import type { BrowserInspectResult, OpArgs } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, eq, inArray } from "drizzle-orm";
import { log } from "../logger";
import { resolveSectorProcessBrowserPolicy } from "../processes/browser-step";
import { releaseBrowserSessionLease } from "./browser-profiles";
import type { RunnerHub } from "./hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  removalSectorScope,
  sectorPolicyOf,
} from "./sector-scope";

const { browserSessions: bs } = schema;
const INSPECT_ACTIONS = ["click", "fill", "press", "upload", "check", "select"] as const;

type BrowserOp = "browser.open" | "browser.act" | "browser.inspect" | "browser.close";
type HubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;
type InspectAction = (typeof INSPECT_ACTIONS)[number];

export interface BrowserRunnerCallOptions {
  agent?: null;
  sector?: AuthorizedSectorScope;
  timeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface BrowserRunnerHub {
  isOnline(runnerId: string): boolean;
  has(runnerId: string, feature: string): boolean;
  call<T = unknown>(
    runnerId: string,
    op: BrowserOp,
    args: Record<string, unknown>,
    opts?: BrowserRunnerCallOptions,
  ): Promise<T>;
}

export function adaptBrowserRunnerHub(hub: HubLike): BrowserRunnerHub {
  return {
    isOnline: (id) => hub.isOnline(id),
    has: (id, feature) => hub.has(id, feature),
    call: <T = unknown>(
      id: string,
      op: BrowserOp,
      args: Record<string, unknown>,
      opts?: BrowserRunnerCallOptions,
    ) => hub.call<typeof op, T>(id, op, args as OpArgs<typeof op>, opts),
  };
}

export interface BrowserInterventionRunnerDeps {
  db: Db;
  runners?: BrowserRunnerHub | HubLike;
}

export interface CloseProfileTarget {
  interventionId: string;
  workspaceId: string;
  sectorId: string;
  runnerId: string;
  profileId: string | null;
  profileKey: string | null;
  leaseId: string | null;
}

export interface LiveInspectScope {
  workspaceId: string;
  sectorId: string;
  interventionId: string;
  inspectAction?: InspectAction;
  inspectSelector?: string;
}

export async function closeRunnerLeaseSession(
  deps: BrowserInterventionRunnerDeps,
  target: {
    workspaceId: string;
    sectorId: string;
    runnerId: string;
    profileKey: string;
    leaseId: string;
  },
  timeoutMs = 10_000,
): Promise<boolean> {
  if (!deps.runners) return false;
  const hub = adaptBrowserRunnerHub(deps.runners as HubLike);
  if (!hub.isOnline(target.runnerId)) return false;
  try {
    const scope = await removalSectorScope(deps.db, {
      workspaceId: target.workspaceId,
      sectorId: target.sectorId,
      agentId: null,
      runnerId: target.runnerId,
    });
    if (!scope) return false;
    await hub.call(
      target.runnerId,
      "browser.close",
      { profileId: target.profileKey, leaseOwner: target.leaseId },
      { agent: null, sector: scope, timeoutMs },
    );
    return true;
  } catch (err) {
    log.warn("process_browser.close_session_failed", {
      runnerId: target.runnerId,
      profileKey: target.profileKey,
      leaseId: target.leaseId,
      err,
    });
    return false;
  }
}

export async function finalizeTaskBrowserLease(
  deps: BrowserInterventionRunnerDeps,
  input: {
    workspaceId: string;
    sectorId: string;
    profile: Pick<BrowserProfile, "runnerId" | "profileKey">;
    lease: Pick<BrowserSessionLease, "id" | "generation">;
    runnerUsed: boolean;
    now: Date;
  },
): Promise<void> {
  if (input.runnerUsed) {
    await closeRunnerLeaseSession(deps, {
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      runnerId: input.profile.runnerId,
      profileKey: input.profile.profileKey,
      leaseId: input.lease.id,
    });
  }
  await releaseBrowserSessionLease(deps.db, {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    leaseId: input.lease.id,
    expectedGeneration: input.lease.generation,
    now: input.now,
  }).catch((err) => log.warn("process_browser.lease_release_failed", { err, leaseId: input.lease.id }));
}

export async function closeRunnerProfileIfIdle(
  deps: BrowserInterventionRunnerDeps,
  target: CloseProfileTarget,
  timeoutMs = 10_000,
): Promise<{ attempted: boolean; closed: boolean }> {
  const { workspaceId: w, sectorId: s, runnerId: r, profileId: pId, profileKey: pk, leaseId: lId } = target;
  if (!deps.runners || !lId || !pId || !pk) return { attempted: false, closed: false };
  const hub = adaptBrowserRunnerHub(deps.runners as HubLike);
  if (!hub.isOnline(r)) return { attempted: false, closed: false };
  let attempted = false;
  try {
    const scope = await removalSectorScope(deps.db, {
      workspaceId: w,
      sectorId: s,
      agentId: null,
      runnerId: r,
    });
    const openW = and(
      eq(bs.workspaceId, w),
      eq(bs.profileId, pId),
      inArray(bs.state, ["active", "waiting_human"]),
    );
    const [openLease] = await deps.db.select({ id: bs.id }).from(bs).where(openW).limit(1);
    if (!scope || openLease) return { attempted: false, closed: false };
    attempted = true;
    await hub.call(
      r,
      "browser.close",
      { profileId: pk, leaseOwner: lId },
      { agent: null, sector: scope, timeoutMs },
    );
    return { attempted: true, closed: true };
  } catch (err) {
    log.warn("browser_intervention.expire_close_failed", {
      interventionId: target.interventionId,
      runnerId: r,
      profileKey: pk,
      err,
    });
    return { attempted, closed: false };
  }
}

export async function inspectLiveInterventionPage(
  deps: BrowserInterventionRunnerDeps,
  sc: LiveInspectScope,
  p: BrowserInterventionDecisionPayload,
  key: string,
): Promise<{ currentUrl: string | null; currentPageFingerprint: string | null }> {
  const empty = { currentUrl: null as string | null, currentPageFingerprint: null as string | null };
  if (!deps.runners) return empty;
  const hub = adaptBrowserRunnerHub(deps.runners as HubLike);
  if (!hub.isOnline(p.runnerId)) return empty;
  try {
    const auth = await authorizeSectorPrincipal(deps.db, {
      workspaceId: sc.workspaceId,
      sectorId: sc.sectorId,
      runnerId: p.runnerId,
    });
    if (!auth.ok) return empty;
    const action =
      sc.inspectAction ??
      ((INSPECT_ACTIONS as readonly string[]).includes(p.actionLabel ?? "")
        ? (p.actionLabel as InspectAction)
        : "click");
    const policy = resolveSectorProcessBrowserPolicy(
      await sectorPolicyOf(deps.db, sc.workspaceId, sc.sectorId),
      "agent",
    );
    const args = {
      action,
      ...(sc.inspectSelector ? { selector: sc.inspectSelector } : {}),
      policy,
      profileId: key,
      leaseOwner: p.leaseId,
    };
    const res = await hub.call<BrowserInspectResult>(p.runnerId, "browser.inspect", args, {
      agent: null,
      sector: auth.scope,
    });
    return {
      currentUrl: typeof res?.url === "string" ? res.url : null,
      currentPageFingerprint: typeof res?.fingerprint === "string" ? res.fingerprint : null,
    };
  } catch (err) {
    log.warn("browser_intervention.resume_inspect_failed", {
      interventionId: sc.interventionId,
      runnerId: p.runnerId,
      profileKey: key,
      err,
    });
    return empty;
  }
}
