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

const MAX_PENDING_PROFILES = 500;
const MAX_PENDING_PER_PROFILE = 16;
const DB_RECOVERY_BATCH = 50;
const DB_RECOVERY_MAX = 1000;

type PendingProfileKey = Omit<PendingClose, "leaseId">;

const pendingClosesByDb = new WeakMap<object, Map<string, Map<string, PendingClose>>>();

const profileSlotKey = (target: PendingProfileKey): string =>
  `${target.workspaceId}\0${target.sectorId}\0${target.runnerId}\0${target.profileKey}`;

function pendingProfileMap(db: Db): Map<string, Map<string, PendingClose>> {
  const key = db as unknown as object;
  let map = pendingClosesByDb.get(key);
  if (!map) {
    map = new Map<string, Map<string, PendingClose>>();
    pendingClosesByDb.set(key, map);
  }
  return map;
}

function queuePendingClose(db: Db, target: PendingClose): void {
  const profiles = pendingProfileMap(db);
  const slotKey = profileSlotKey(target);
  let bucket = profiles.get(slotKey);
  if (!bucket) {
    if (profiles.size >= MAX_PENDING_PROFILES) {
      const oldestProfile = profiles.keys().next().value;
      if (oldestProfile !== undefined) profiles.delete(oldestProfile);
    }
    bucket = new Map<string, PendingClose>();
    profiles.set(slotKey, bucket);
  }
  if (bucket.has(target.leaseId)) return;
  if (bucket.size >= MAX_PENDING_PER_PROFILE) {
    const iter = bucket.keys();
    iter.next();
    const second = iter.next().value;
    if (second !== undefined) bucket.delete(second);
  }
  bucket.set(target.leaseId, target);
}

function deletePendingClose(db: Db, target: PendingClose): void {
  const profiles = pendingProfileMap(db);
  const slotKey = profileSlotKey(target);
  const bucket = profiles.get(slotKey);
  if (!bucket) return;
  bucket.delete(target.leaseId);
  if (bucket.size === 0) profiles.delete(slotKey);
}

export function clearProfilePendingCloses(db: Db, target: PendingProfileKey): void {
  pendingProfileMap(db).delete(profileSlotKey(target));
}

export interface BrowserRunnerCallOptions {
  agent?: null;
  sector?: AuthorizedSectorScope;
  timeoutMs?: number;
  signal?: AbortSignal;
  idempotencyKey?: string;
  beforeSend?: () => Promise<void>;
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
    deletePendingClose(deps.db, target);
    return "closed";
  } catch (err) {
    if (isLeaseOwnerSuperseded(err)) {
      deletePendingClose(deps.db, target);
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
  const tried = new Set<string>();
  const bucket = pendingProfileMap(deps.db).get(profileSlotKey(input));
  if (bucket) {
    for (const entry of [...bucket.values()]) {
      if (entry.leaseId === input.currentLeaseId) continue;
      tried.add(entry.leaseId);
      const outcome = await closeRunnerLeaseSession(deps, entry);
      if (outcome === "closed") return true;
      if (outcome === "failed") return false;
    }
  }
  for (let offset = 0; offset < DB_RECOVERY_MAX; offset += DB_RECOVERY_BATCH) {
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
      .limit(DB_RECOVERY_BATCH)
      .offset(offset);
    if (prior.length === 0) break;
    for (const row of prior) {
      if (tried.has(row.id)) continue;
      tried.add(row.id);
      const outcome = await closeRunnerLeaseSession(deps, {
        workspaceId: input.workspaceId,
        sectorId: input.sectorId,
        runnerId: input.runnerId,
        profileKey: input.profileKey,
        leaseId: row.id,
      });
      if (outcome === "closed") return true;
      if (outcome === "failed") return false;
    }
    if (prior.length < DB_RECOVERY_BATCH) break;
  }
  return false;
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
  for (const bucket of [...pendingProfileMap(deps.db).values()]) {
    for (const target of [...bucket.values()]) {
      if (
        (input.workspaceId && target.workspaceId !== input.workspaceId) ||
        (input.sectorId && target.sectorId !== input.sectorId) ||
        (input.runnerId && target.runnerId !== input.runnerId)
      ) {
        continue;
      }
      const outcome = await closeRunnerLeaseSession(deps, target, input.closeTimeoutMs);
      if (outcome === "failed") break;
    }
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
    const pendingTarget: PendingClose = {
      workspaceId: w,
      sectorId: s,
      runnerId: r,
      profileKey: pk,
      leaseId: lId,
    };
    attempted = true;
    await hub.call(
      r,
      "browser.close",
      { profileId: pk, leaseOwner: lId },
      { agent: null, sector: scope, timeoutMs },
    );
    deletePendingClose(deps.db, pendingTarget);
    return { attempted: true, closed: true };
  } catch (err) {
    const pendingTarget: PendingClose = {
      workspaceId: w,
      sectorId: s,
      runnerId: r,
      profileKey: pk,
      leaseId: lId,
    };
    if (isLeaseOwnerSuperseded(err)) {
      deletePendingClose(deps.db, pendingTarget);
      return { attempted, closed: false };
    }
    queuePendingClose(deps.db, pendingTarget);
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
    if (
      p.pageFingerprint === null &&
      p.url !== null &&
      err instanceof RunnerCallError &&
      (err.code === "not_found" || err.code === "browser_not_running")
    ) {
      return { currentUrl: p.url, currentPageFingerprint: null };
    }
    log.warn("browser_intervention.resume_inspect_failed", {
      interventionId: sc.interventionId,
      runnerId: p.runnerId,
      profileKey: key,
      err,
    });
    return empty;
  }
}
