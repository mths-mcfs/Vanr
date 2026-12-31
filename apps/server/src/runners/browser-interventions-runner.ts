import type { BrowserInterventionDecisionPayload, BrowserProfile, BrowserSessionLease } from "@vanr/contract";
import type { BrowserInspectResult, OpArgs } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq, inArray, lt, ne } from "drizzle-orm";
import { log } from "../logger";
import { resolveSectorProcessBrowserPolicy } from "../processes/browser-step";
import { expireStaleBrowserSessions, releaseBrowserSessionLease } from "./browser-profiles";
import { RunnerCallError, type RunnerHub } from "./hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  removalSectorScope,
  sectorPolicyOf,
} from "./sector-scope";

const { browserProfiles: bp, browserSessions: bs } = schema;
const INSPECT_ACTIONS = ["click", "fill", "press", "upload", "check", "select"] as const;

type BrowserOp = "browser.open" | "browser.act" | "browser.inspect" | "browser.close";
type HubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;
type InspectAction = (typeof INSPECT_ACTIONS)[number];
type PendingClose = {
  workspaceId: string;
  sectorId: string;
  runnerId: string;
  profileKey: string;
  leaseId: string;
};

const pendingClosesByDb = new WeakMap<object, Map<string, PendingClose>>();

function pendingCloseMap(db: Db): Map<string, PendingClose> {
  const key = db as unknown as object;
  let map = pendingClosesByDb.get(key);
  if (!map) {
    map = new Map<string, PendingClose>();
    pendingClosesByDb.set(key, map);
  }
  return map;
}

function queuePendingClose(db: Db, target: PendingClose): void {
  const map = pendingCloseMap(db);
  map.set(target.leaseId, target);
  if (map.size > 500) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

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

const isLeaseOwnerSuperseded = (err: unknown): boolean =>
  err instanceof RunnerCallError &&
  err.code === "no_slot" &&
  /exclusively locked by another owner/i.test(err.message);

export type CloseRunnerLeaseOutcome = "closed" | "superseded" | "failed";

export async function closeRunnerLeaseSession(
  deps: BrowserInterventionRunnerDeps,
  target: PendingClose,
  timeoutMs = 10_000,
): Promise<CloseRunnerLeaseOutcome> {
  if (!deps.runners) return "failed";
  const hub = adaptBrowserRunnerHub(deps.runners as HubLike);
  if (!hub.isOnline(target.runnerId)) return "failed";
  try {
    const scope = await removalSectorScope(deps.db, {
      workspaceId: target.workspaceId,
      sectorId: target.sectorId,
      agentId: null,
      runnerId: target.runnerId,
    });
    if (!scope) return "failed";
    await hub.call(
      target.runnerId,
      "browser.close",
      { profileId: target.profileKey, leaseOwner: target.leaseId },
      { agent: null, sector: scope, timeoutMs },
    );
    pendingCloseMap(deps.db).delete(target.leaseId);
    return "closed";
  } catch (err) {
    if (isLeaseOwnerSuperseded(err)) {
      pendingCloseMap(deps.db).delete(target.leaseId);
      return "superseded";
    }
    log.warn("process_browser.close_session_failed", {
      runnerId: target.runnerId,
      profileKey: target.profileKey,
      leaseId: target.leaseId,
      err,
    });
    return "failed";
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
    const target: PendingClose = {
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      runnerId: input.profile.runnerId,
      profileKey: input.profile.profileKey,
      leaseId: input.lease.id,
    };
    const outcome = await closeRunnerLeaseSession(deps, target);
    if (outcome === "failed") queuePendingClose(deps.db, target);
  }
  await releaseBrowserSessionLease(deps.db, {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId,
    leaseId: input.lease.id,
    expectedGeneration: input.lease.generation,
    now: input.now,
  }).catch((err) => log.warn("process_browser.lease_release_failed", { err, leaseId: input.lease.id }));
}

export async function recoverStrandedRunnerLeases(
  deps: BrowserInterventionRunnerDeps,
  input: {
    workspaceId: string;
    sectorId: string;
    runnerId: string;
    profileId: string;
    profileKey: string;
    currentLeaseId: string;
    currentGeneration: number;
  },
): Promise<boolean> {
  const prior = await deps.db
    .select({ id: bs.id })
    .from(bs)
    .where(
      and(
        eq(bs.workspaceId, input.workspaceId),
        eq(bs.profileId, input.profileId),
        inArray(bs.state, ["released", "expired"]),
        ne(bs.id, input.currentLeaseId),
        lt(bs.generation, input.currentGeneration),
      ),
    )
    .orderBy(desc(bs.generation), desc(bs.acquiredAt))
    .limit(10);
  const candidateIds = new Set<string>();
  for (const entry of pendingCloseMap(deps.db).values()) {
    if (
      entry.workspaceId === input.workspaceId &&
      entry.sectorId === input.sectorId &&
      entry.runnerId === input.runnerId &&
      entry.profileKey === input.profileKey &&
      entry.leaseId !== input.currentLeaseId
    ) {
      candidateIds.add(entry.leaseId);
    }
  }
  for (const row of prior) candidateIds.add(row.id);
  let recovered = false;
  for (const leaseId of candidateIds) {
    const outcome = await closeRunnerLeaseSession(deps, {
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      runnerId: input.runnerId,
      profileKey: input.profileKey,
      leaseId,
    });
    if (outcome === "closed") recovered = true;
  }
  return recovered;
}

export async function reconcileStrandedRunnerLeases(
  deps: BrowserInterventionRunnerDeps,
  input: { workspaceId?: string; sectorId?: string; runnerId?: string; now: Date; closeTimeoutMs?: number },
): Promise<void> {
  const expired =
    input.sectorId === undefined
      ? await expireStaleBrowserSessions(deps.db, {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(input.runnerId ? { runnerId: input.runnerId } : {}),
          now: input.now,
        })
      : [];
  if (expired.length > 0) {
    const profileIds = [...new Set(expired.map((lease) => lease.profileId))];
    const profiles = await deps.db
      .select({ id: bp.id, workspaceId: bp.workspaceId, profileKey: bp.profileKey })
      .from(bp)
      .where(inArray(bp.id, profileIds));
    const byId = new Map(profiles.map((p) => [p.id, p]));
    for (const lease of expired) {
      const prof = byId.get(lease.profileId);
      if (!prof) continue;
      const target: PendingClose = {
        workspaceId: prof.workspaceId,
        sectorId: lease.sectorId,
        runnerId: lease.runnerId,
        profileKey: prof.profileKey,
        leaseId: lease.id,
      };
      const outcome = await closeRunnerLeaseSession(deps, target, input.closeTimeoutMs);
      if (outcome === "failed") queuePendingClose(deps.db, target);
    }
  }
  const pending = [...pendingCloseMap(deps.db).values()].filter(
    (entry) =>
      (!input.workspaceId || entry.workspaceId === input.workspaceId) &&
      (!input.sectorId || entry.sectorId === input.sectorId) &&
      (!input.runnerId || entry.runnerId === input.runnerId),
  );
  for (const target of pending) {
    await closeRunnerLeaseSession(deps, target, input.closeTimeoutMs);
  }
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
    pendingCloseMap(deps.db).delete(lId);
    return { attempted: true, closed: true };
  } catch (err) {
    if (isLeaseOwnerSuperseded(err)) {
      pendingCloseMap(deps.db).delete(lId);
      return { attempted, closed: false };
    }
    queuePendingClose(deps.db, {
      workspaceId: w,
      sectorId: s,
      runnerId: r,
      profileKey: pk,
      leaseId: lId,
    });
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
