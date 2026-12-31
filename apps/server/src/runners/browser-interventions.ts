import type {
  BrowserInterventionDecisionPayload,
  BrowserProfile,
  BrowserSessionLease,
  EffectClass,
} from "@vanr/contract";
import type { BrowserInspectResult, OpArgs } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, inArray, isNull, lte } from "drizzle-orm";
import { z } from "zod";
import { enqueueDecision } from "../decisions/service";
import { badRequest } from "../http";
import { log } from "../logger";
import { resolveSectorProcessBrowserPolicy, verifyBrowserResumeState } from "../processes/browser-step";
import {
  enterBrowserHumanWait,
  getBrowserProfile,
  releaseBrowserSessionLease,
  resumeBrowserSessionLease,
} from "./browser-profiles";
import type { RunnerHub } from "./hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  removalSectorScope,
  sectorPolicyOf,
} from "./sector-scope";

const {
  browserInterventions: bi,
  browserProfiles: bp,
  browserSessions: bs,
  decisionItems: di,
  runners,
  workspaces,
} = schema;

const KINDS = ["captcha", "confirm", "intervention", "login", "other"] as const;
const EFFECTS = ["K0", "K1", "K2", "K3"] as const;
const INSPECT_ACTIONS = ["click", "fill", "press", "upload", "check", "select"] as const;
const OPEN_STATUSES = ["pending", "active"] as const;
const DEFAULT_EXPIRE_BATCH_SIZE = 100;
const DEFAULT_CLOSE_TIMEOUT_MS = 10_000;

const idSchema = z.string().trim().min(1);
const optId = idSchema.nullable().optional();
const dateSchema = z.date().refine((value) => Number.isFinite(value.getTime()));
const msSchema = z.number().int().min(1);
const scopeSchema = z.object({ workspaceId: idSchema, sectorId: idSchema });

const openSchema = scopeSchema.extend({
  runnerId: idSchema,
  profileId: idSchema,
  leaseId: idSchema,
  expectedGeneration: z.number().int(),
  processRunId: optId,
  stepId: optId,
  kind: z.enum(KINDS),
  effectClass: z.enum(EFFECTS).optional(),
  instructions: z.string().trim().min(1).max(4000),
  actionLabel: z.string().trim().min(1).max(200).nullable().optional(),
  url: z.string().trim().min(1).max(4000).nullable().optional(),
  pageFingerprint: z.string().nullable().optional(),
  humanWaitMs: msSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().max(4000).optional(),
  now: dateSchema.optional(),
});
const expireSchema = z.object({
  workspaceId: idSchema.optional(),
  sectorId: idSchema.optional(),
  runnerId: idSchema.optional(),
  batchSize: z.number().int().min(1).max(500).optional(),
  closeTimeoutMs: msSchema.optional(),
  now: dateSchema.optional(),
});
const resumeSchema = scopeSchema.extend({
  interventionId: idSchema,
  decisionItemId: idSchema.optional(),
  currentUrl: z.string().nullable().optional(),
  currentPageFingerprint: z.string().nullable().optional(),
  inspectAction: z.enum(INSPECT_ACTIONS).optional(),
  inspectSelector: z.string().max(2000).optional(),
  ttlMs: msSchema.optional(),
  now: dateSchema.optional(),
});
const payloadSchema = z.object({
  actionLabel: z.string().nullable().optional(),
  effectClass: z.enum(EFFECTS).nullable().optional(),
  generation: z.number().int().min(1),
  instructions: z.string(),
  interventionId: idSchema,
  kind: z.enum(KINDS),
  leaseId: idSchema,
  pageFingerprint: z.string().nullable(),
  processRunId: idSchema.nullable(),
  profileId: idSchema,
  runnerId: idSchema,
  stepId: idSchema.nullable(),
  url: z.string().nullable(),
});

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type BrowserOp = "browser.open" | "browser.act" | "browser.inspect" | "browser.close";
type RunnerHubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;

export type BrowserInterventionRow = typeof schema.browserInterventions.$inferSelect;
export type DecisionRow = typeof schema.decisionItems.$inferSelect;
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
export function adaptBrowserRunnerHub(runnersHub: RunnerHubLike): BrowserRunnerHub {
  return {
    isOnline: (runnerId) => runnersHub.isOnline(runnerId),
    has: (runnerId, feature) => runnersHub.has(runnerId, feature),
    call: <T = unknown>(
      runnerId: string,
      op: BrowserOp,
      args: Record<string, unknown>,
      opts?: BrowserRunnerCallOptions,
    ): Promise<T> => runnersHub.call<typeof op, T>(runnerId, op, args as OpArgs<typeof op>, opts),
  };
}
export interface ProcessBrowserInterventionDeps {
  db: Db;
  now?: () => Date;
  runners?: BrowserRunnerHub | RunnerHubLike;
}
export type OpenProcessBrowserInterventionInput = z.input<typeof openSchema>;
export type OpenProcessBrowserInterventionResult =
  | {
      ok: true;
      intervention: BrowserInterventionRow;
      decision: DecisionRow;
      lease: BrowserSessionLease;
      payload: BrowserInterventionDecisionPayload;
    }
  | {
      ok: false;
      reason: "not_found" | "lease_expired" | "stale_generation" | "invalid_state";
      message: string;
      lease?: BrowserSessionLease;
    };
export type ExpireProcessBrowserInterventionsInput = z.input<typeof expireSchema>;
export interface ExpiredBrowserIntervention {
  interventionId: string;
  workspaceId: string;
  sectorId: string;
  runnerId: string;
  profileId: string | null;
  profileKey: string | null;
  leaseId: string | null;
  decisionItemId: string | null;
  leaseExpired: boolean;
  runnerCloseAttempted: boolean;
  runnerClosed: boolean;
}
export type ResumeProcessBrowserInterventionInput = z.input<typeof resumeSchema>;
export type ResumeProcessBrowserInterventionFailureReason =
  | "intervention_not_found"
  | "intervention_closed"
  | "intervention_expired"
  | "decision_missing"
  | "decision_pending"
  | "decision_rejected"
  | "invalid_payload"
  | "profile_unavailable"
  | "runner_unavailable"
  | "sector_unavailable"
  | "no_runner_grant"
  | "lease_missing"
  | "lease_mismatch"
  | "stale_generation"
  | "lease_inactive"
  | "lease_expired"
  | "page_changed";
export type ResumeProcessBrowserInterventionResult =
  | {
      ok: true;
      intervention: BrowserInterventionRow;
      lease: BrowserSessionLease;
      profile: BrowserProfile;
      payload: BrowserInterventionDecisionPayload;
    }
  | {
      ok: false;
      reason: ResumeProcessBrowserInterventionFailureReason;
      requireReapproval: boolean;
      message: string;
    };

const ENTER_MESSAGES = {
  not_found: "Browser session lease was not found",
  lease_expired: "Browser session lease has expired",
  stale_generation: "Browser session lease generation does not match",
  invalid_state: "Browser session lease is not active",
} as const;
const LEASE_RESUME_MAP = {
  not_found: ["lease_missing", "Browser session lease is missing"],
  invalid_state: ["lease_inactive", "Browser session lease is not waiting for human input"],
  profile_inactive: ["profile_unavailable", "Browser profile is unavailable"],
  runner_unavailable: ["runner_unavailable", "Assigned runner is unavailable"],
  sector_unavailable: ["sector_unavailable", "Sector is unavailable"],
  no_runner_grant: ["no_runner_grant", "Runner is not granted to this sector"],
  lease_expired: ["lease_expired", "Browser session lease has expired"],
  stale_generation: ["stale_generation", "Browser session lease generation does not match"],
} as const satisfies Record<string, readonly [ResumeProcessBrowserInterventionFailureReason, string]>;

function parseInput<T extends z.ZodType>(validator: T, input: unknown): z.infer<T> {
  const result = validator.safeParse(input);
  if (!result.success) {
    throw badRequest("Invalid browser intervention input", { issues: z.treeifyError(result.error) });
  }
  return result.data;
}

const resolveNow = (deps: ProcessBrowserInterventionDeps, explicit?: Date) =>
  explicit ?? deps.now?.() ?? new Date();
const toHub = (h: BrowserRunnerHub | RunnerHubLike) => adaptBrowserRunnerHub(h as RunnerHubLike);
const isOpen = (s: BrowserInterventionRow["status"]) => s === "pending" || s === "active";
const leaseWhere = (ws: string, sec: string, id: string) =>
  and(eq(bs.workspaceId, ws), eq(bs.sectorId, sec), eq(bs.id, id));
const profileWhere = (ws: string, sec: string, rnr: string, id: string) =>
  and(eq(bp.workspaceId, ws), eq(bp.sectorId, sec), eq(bp.runnerId, rnr), eq(bp.id, id));
const failOpen = (
  reason: "not_found" | "lease_expired" | "stale_generation" | "invalid_state",
  message: string,
  lease?: BrowserSessionLease,
): Extract<OpenProcessBrowserInterventionResult, { ok: false }> =>
  lease ? { ok: false, reason, message, lease } : { ok: false, reason, message };
const failResume = (
  reason: ResumeProcessBrowserInterventionFailureReason,
  message: string,
  requireReapproval = true,
): Extract<ResumeProcessBrowserInterventionResult, { ok: false }> => ({
  ok: false,
  reason,
  requireReapproval,
  message,
});

function toLease(row: typeof bs.$inferSelect): BrowserSessionLease {
  const { workspaceId: _, acquiredAt, expiresAt, humanWaitUntil, releasedAt, ...rest } = row;
  return {
    ...rest,
    acquiredAt: acquiredAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    humanWaitUntil: humanWaitUntil?.toISOString() ?? null,
    releasedAt: releasedAt?.toISOString() ?? null,
  };
}

async function lockTenantAndRunner(tx: Tx, workspaceId: string, runnerId: string) {
  const [ws] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("key share");
  if (!ws) return { wsOk: false, runner: null };
  const [runner] = await tx
    .select({ id: runners.id, revokedAt: runners.revokedAt, removedAt: runners.removedAt })
    .from(runners)
    .where(and(eq(runners.workspaceId, workspaceId), eq(runners.id, runnerId)))
    .for("share");
  return { wsOk: true, runner: runner ?? null };
}

async function bestEffortRelease(
  db: Db,
  scope: { workspaceId: string; sectorId: string; leaseId: string; expectedGeneration: number; now: Date },
) {
  try {
    await releaseBrowserSessionLease(db, scope);
  } catch (err) {
    log.warn("browser_intervention.cleanup_release_failed", { leaseId: scope.leaseId, err });
  }
}

export async function openProcessBrowserIntervention(
  deps: ProcessBrowserInterventionDeps,
  input: OpenProcessBrowserInterventionInput,
): Promise<OpenProcessBrowserInterventionResult> {
  const data = parseInput(openSchema, input);
  const now = resolveNow(deps, data.now);
  const effectClass: EffectClass = data.effectClass ?? "K3";
  const lWhere = leaseWhere(data.workspaceId, data.sectorId, data.leaseId);
  const pWhere = profileWhere(data.workspaceId, data.sectorId, data.runnerId, data.profileId);
  const [pre] = await deps.db
    .select({ profileId: bs.profileId, runnerId: bs.runnerId, profileStatus: bp.status })
    .from(bs)
    .leftJoin(
      bp,
      and(
        eq(bp.workspaceId, bs.workspaceId),
        eq(bp.sectorId, bs.sectorId),
        eq(bp.runnerId, data.runnerId),
        eq(bp.id, data.profileId),
      ),
    )
    .where(lWhere);
  if (!pre) return failOpen("not_found", ENTER_MESSAGES.not_found);
  if (pre.profileId !== data.profileId || pre.runnerId !== data.runnerId)
    return failOpen("invalid_state", "Browser session lease does not match profile or runner");
  if (!pre.profileStatus) return failOpen("not_found", "Browser profile was not found");
  if (pre.profileStatus !== "active")
    return failOpen("invalid_state", `Browser profile is not active (${pre.profileStatus})`);

  const entered = await enterBrowserHumanWait(deps.db, {
    workspaceId: data.workspaceId,
    sectorId: data.sectorId,
    leaseId: data.leaseId,
    expectedGeneration: data.expectedGeneration,
    ...(data.pageFingerprint !== undefined ? { pageFingerprint: data.pageFingerprint } : {}),
    ...(data.humanWaitMs !== undefined ? { humanWaitMs: data.humanWaitMs } : {}),
    now,
  });
  if (!entered.ok)
    return failOpen(
      entered.reason,
      ENTER_MESSAGES[entered.reason],
      "lease" in entered ? entered.lease : undefined,
    );
  const release = () =>
    bestEffortRelease(deps.db, {
      workspaceId: data.workspaceId,
      sectorId: data.sectorId,
      leaseId: entered.lease.id,
      expectedGeneration: entered.lease.generation,
      now,
    });
  try {
    const expiresAt = entered.lease.humanWaitUntil ? new Date(entered.lease.humanWaitUntil) : null;
    if (!expiresAt || !Number.isFinite(expiresAt.getTime()))
      throw new Error("Browser session human wait deadline is invalid");
    const result = await deps.db.transaction<OpenProcessBrowserInterventionResult>(async (tx) => {
      const { wsOk, runner } = await lockTenantAndRunner(tx, data.workspaceId, data.runnerId);
      const [profile] = await tx.select({ status: bp.status }).from(bp).where(pWhere).for("update");
      const [lease] = await tx.select().from(bs).where(lWhere).for("update");
      const leaseView = lease ? toLease(lease) : undefined;
      if (!wsOk || !runner || runner.revokedAt !== null || runner.removedAt !== null)
        return failOpen("not_found", "Workspace or runner is unavailable", leaseView);
      if (!profile) return failOpen("not_found", "Browser profile was not found", leaseView);
      if (profile.status !== "active")
        return failOpen("invalid_state", `Browser profile is not active (${profile.status})`, leaseView);
      if (!lease) return failOpen("not_found", ENTER_MESSAGES.not_found);
      if (lease.profileId !== data.profileId || lease.runnerId !== data.runnerId)
        return failOpen("invalid_state", "Browser session lease does not match profile or runner", leaseView);
      if (lease.generation !== entered.lease.generation)
        return failOpen("stale_generation", "Browser session lease generation changed", leaseView);
      if (lease.state !== "waiting_human" || lease.releasedAt !== null) {
        return failOpen(
          lease.state === "expired" ? "lease_expired" : "invalid_state",
          lease.state === "expired"
            ? ENTER_MESSAGES.lease_expired
            : "Browser session lease is not waiting for human input",
          leaseView,
        );
      }
      const interventionId = newId("bi");
      const { workspaceId, sectorId, runnerId, profileId, kind, instructions } = data;
      const processRunId = data.processRunId ?? null;
      const stepId = data.stepId ?? null;
      const url = data.url ?? null;
      const actionLabel = data.actionLabel ?? null;
      const leaseId = entered.lease.id;
      const generation = entered.lease.generation;
      const shared = { runnerId, processRunId, stepId, profileId, leaseId, kind, instructions, url };
      const payload: BrowserInterventionDecisionPayload = {
        ...shared,
        actionLabel,
        effectClass,
        generation,
        interventionId,
        pageFingerprint: entered.lease.pageFingerprint,
      };
      const [intervention] = await tx
        .insert(bi)
        .values({
          ...shared,
          id: interventionId,
          workspaceId,
          agentId: null,
          sectorId,
          status: "pending",
          createdAt: now,
          expiresAt,
        })
        .returning();
      if (!intervention) throw new Error("Browser intervention insert returned nothing");
      const title =
        data.title ??
        (actionLabel
          ? `Browser intervention required: ${actionLabel}`.slice(0, 200)
          : `Browser intervention required (${kind})`);
      const { row: decision } = await enqueueDecision(tx, {
        workspaceId,
        sectorId,
        processRunId,
        kind: "process_ask",
        title,
        summary: data.summary ?? instructions,
        effect: effectClass,
        subjectKind: "browser_intervention",
        subjectId: interventionId,
        payload: { ...payload, options: ["approve", "reject"], allowFreeText: false },
        dedupeKey: `browser_intervention:${leaseId}:${generation}`,
        dueAt: expiresAt,
        createdBy: null,
      });
      return { ok: true, intervention, decision, lease: entered.lease, payload };
    });
    if (!result.ok) await release();
    return result;
  } catch (err) {
    await release();
    throw err;
  }
}

async function expireCandidate(
  db: Db,
  candidate: {
    id: string;
    workspaceId: string;
    sectorId: string | null;
    runnerId: string;
    profileId: string | null;
    leaseId: string | null;
  },
  now: Date,
): Promise<ExpiredBrowserIntervention | null> {
  if (!candidate.sectorId) return null;
  const ws = candidate.workspaceId;
  return db.transaction(async (tx) => {
    const { wsOk } = await lockTenantAndRunner(tx, ws, candidate.runnerId);
    if (!wsOk) return null;
    const [lockedProfile] = candidate.profileId
      ? await tx
          .select({ profileKey: bp.profileKey })
          .from(bp)
          .where(and(eq(bp.workspaceId, ws), eq(bp.id, candidate.profileId)))
          .for("update")
      : [];
    const [lockedLease] = candidate.leaseId
      ? await tx
          .select({ id: bs.id, state: bs.state })
          .from(bs)
          .where(and(eq(bs.workspaceId, ws), eq(bs.id, candidate.leaseId)))
          .for("update")
      : [];
    const [row] = await tx
      .select()
      .from(bi)
      .where(and(eq(bi.workspaceId, ws), eq(bi.id, candidate.id), isNull(bi.agentId)))
      .for("update", { skipLocked: true });
    if (
      !row ||
      row.agentId !== null ||
      row.sectorId === null ||
      !isOpen(row.status) ||
      row.expiresAt.getTime() > now.getTime() ||
      lockedLease?.state === "active"
    ) {
      return null;
    }
    const pending = await tx
      .select({ id: di.id })
      .from(di)
      .where(
        and(
          eq(di.workspaceId, ws),
          eq(di.sectorId, row.sectorId),
          eq(di.subjectKind, "browser_intervention"),
          eq(di.subjectId, row.id),
          eq(di.status, "pending"),
        ),
      )
      .orderBy(asc(di.id))
      .for("update");
    await tx
      .update(bi)
      .set({ status: "expired", handledAt: now })
      .where(and(eq(bi.workspaceId, ws), eq(bi.id, row.id)));
    const leaseExpired = lockedLease?.state === "waiting_human";
    if (leaseExpired && lockedLease) {
      await tx
        .update(bs)
        .set({ state: "expired", releasedAt: now })
        .where(and(eq(bs.workspaceId, ws), eq(bs.id, lockedLease.id)));
    }
    if (pending.length > 0) {
      await tx
        .update(di)
        .set({ status: "expired", updatedAt: now })
        .where(
          and(
            eq(di.workspaceId, ws),
            inArray(
              di.id,
              pending.map((d) => d.id),
            ),
          ),
        );
    }
    return {
      interventionId: row.id,
      workspaceId: ws,
      sectorId: row.sectorId,
      runnerId: row.runnerId,
      profileId: row.profileId,
      profileKey: lockedProfile?.profileKey ?? null,
      leaseId: row.leaseId,
      decisionItemId: pending[pending.length - 1]?.id ?? null,
      leaseExpired,
      runnerCloseAttempted: false,
      runnerClosed: false,
    };
  });
}

export async function expireProcessBrowserInterventions(
  deps: ProcessBrowserInterventionDeps,
  input: ExpireProcessBrowserInterventionsInput = {},
): Promise<ExpiredBrowserIntervention[]> {
  const data = parseInput(expireSchema, input);
  const now = resolveNow(deps, data.now);
  const { workspaceId, sectorId, runnerId } = data;
  const candidates = await deps.db
    .select({
      id: bi.id,
      workspaceId: bi.workspaceId,
      sectorId: bi.sectorId,
      runnerId: bi.runnerId,
      profileId: bi.profileId,
      leaseId: bi.leaseId,
    })
    .from(bi)
    .where(
      and(
        isNull(bi.agentId),
        inArray(bi.status, OPEN_STATUSES),
        lte(bi.expiresAt, now),
        workspaceId ? eq(bi.workspaceId, workspaceId) : undefined,
        sectorId ? eq(bi.sectorId, sectorId) : undefined,
        runnerId ? eq(bi.runnerId, runnerId) : undefined,
      ),
    )
    .orderBy(asc(bi.expiresAt), asc(bi.id))
    .limit(data.batchSize ?? DEFAULT_EXPIRE_BATCH_SIZE);

  const expired: ExpiredBrowserIntervention[] = [];
  for (const candidate of candidates) {
    const item = await expireCandidate(deps.db, candidate, now);
    if (item) expired.push(item);
  }
  if (!deps.runners) return expired;
  const hub = toHub(deps.runners);
  const timeoutMs = data.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  for (const item of expired) {
    const { workspaceId: ws, sectorId: sec, runnerId: rnr, profileKey, interventionId } = item;
    if (!profileKey || !hub.isOnline(rnr)) continue;
    try {
      const scope = await removalSectorScope(deps.db, {
        workspaceId: ws,
        sectorId: sec,
        agentId: null,
        runnerId: rnr,
      });
      if (!scope) continue;
      item.runnerCloseAttempted = true;
      await hub.call(
        rnr,
        "browser.close",
        { profileId: profileKey },
        { agent: null, sector: scope, timeoutMs },
      );
      item.runnerClosed = true;
    } catch (err) {
      log.warn("browser_intervention.expire_close_failed", {
        interventionId,
        runnerId: rnr,
        profileKey,
        err,
      });
    }
  }
  return expired;
}

type InspectAction = (typeof INSPECT_ACTIONS)[number];

const resolveInspectAction = (
  explicit: InspectAction | undefined,
  actionLabel: string | null | undefined,
): InspectAction => {
  if (explicit) return explicit;
  return (INSPECT_ACTIONS as readonly string[]).includes(actionLabel ?? "")
    ? (actionLabel as InspectAction)
    : "click";
};

async function inspectLivePage(
  deps: ProcessBrowserInterventionDeps,
  scope: {
    workspaceId: string;
    sectorId: string;
    interventionId: string;
    inspectAction?: InspectAction;
    inspectSelector?: string;
  },
  payload: BrowserInterventionDecisionPayload,
  profileKey: string,
): Promise<{ currentUrl: string | null; currentPageFingerprint: string | null }> {
  const empty = { currentUrl: null, currentPageFingerprint: null };
  if (!deps.runners) return empty;
  const hub = toHub(deps.runners);
  if (!hub.isOnline(payload.runnerId)) return empty;
  const { workspaceId, sectorId, interventionId } = scope;
  const { runnerId, leaseId } = payload;
  try {
    const auth = await authorizeSectorPrincipal(deps.db, { workspaceId, sectorId, runnerId });
    if (!auth.ok) return empty;
    const rawPolicy = await sectorPolicyOf(deps.db, workspaceId, sectorId);
    const policy = resolveSectorProcessBrowserPolicy(rawPolicy, "agent");
    const args = {
      action: resolveInspectAction(scope.inspectAction, payload.actionLabel),
      ...(scope.inspectSelector ? { selector: scope.inspectSelector } : {}),
      policy,
      profileId: profileKey,
      leaseOwner: leaseId,
    };
    const res = await hub.call<BrowserInspectResult>(runnerId, "browser.inspect", args, {
      agent: null,
      sector: auth.scope,
    });
    return {
      currentUrl: typeof res?.url === "string" ? res.url : null,
      currentPageFingerprint: typeof res?.fingerprint === "string" ? res.fingerprint : null,
    };
  } catch (err) {
    log.warn("browser_intervention.resume_inspect_failed", { interventionId, runnerId, profileKey, err });
    return empty;
  }
}

export async function resumeProcessBrowserIntervention(
  deps: ProcessBrowserInterventionDeps,
  input: ResumeProcessBrowserInterventionInput,
): Promise<ResumeProcessBrowserInterventionResult> {
  const data = parseInput(resumeSchema, input);
  const now = resolveNow(deps, data.now);
  const { workspaceId, sectorId, interventionId, decisionItemId } = data;
  const [intervention] = await deps.db
    .select()
    .from(bi)
    .where(
      and(
        eq(bi.workspaceId, workspaceId),
        eq(bi.sectorId, sectorId),
        eq(bi.id, interventionId),
        isNull(bi.agentId),
      ),
    );
  if (!intervention) return failResume("intervention_not_found", "Browser intervention was not found");
  if (!isOpen(intervention.status)) {
    return failResume(
      "intervention_closed",
      `Browser intervention is already closed (${intervention.status})`,
    );
  }
  if (intervention.expiresAt.getTime() <= now.getTime())
    return failResume("intervention_expired", "Browser intervention has expired");
  const [decision] = await deps.db
    .select()
    .from(di)
    .where(
      and(
        eq(di.workspaceId, workspaceId),
        eq(di.sectorId, sectorId),
        eq(di.subjectKind, "browser_intervention"),
        eq(di.subjectId, intervention.id),
        decisionItemId !== undefined ? eq(di.id, decisionItemId) : undefined,
      ),
    )
    .orderBy(desc(di.createdAt), desc(di.id))
    .limit(1);
  if (!decision) return failResume("decision_missing", "Linked decision item was not found");
  if (decision.status === "pending")
    return failResume("decision_pending", "Browser intervention decision is still pending", false);
  if (decision.status !== "resolved" || decision.resolution?.choice !== "approve") {
    return failResume("decision_rejected", "Browser intervention decision was not approved");
  }
  const parsedPayload = payloadSchema.safeParse(decision.payload);
  if (!parsedPayload.success)
    return failResume("invalid_payload", "Browser intervention decision payload is invalid");
  const payload: BrowserInterventionDecisionPayload = parsedPayload.data;
  if (
    payload.interventionId !== intervention.id ||
    payload.runnerId !== intervention.runnerId ||
    payload.profileId !== intervention.profileId ||
    payload.leaseId !== intervention.leaseId ||
    payload.processRunId !== intervention.processRunId ||
    payload.stepId !== intervention.stepId
  ) {
    return failResume(
      "invalid_payload",
      "Browser intervention decision payload does not match the intervention",
    );
  }
  const profile = await getBrowserProfile(deps.db, { workspaceId, sectorId, profileId: payload.profileId });
  if (profile?.status !== "active")
    return failResume("profile_unavailable", "Browser profile is unavailable");
  const [leaseRow] = await deps.db
    .select()
    .from(bs)
    .where(leaseWhere(workspaceId, sectorId, payload.leaseId));
  const { currentUrl, currentPageFingerprint } =
    data.currentUrl !== undefined || data.currentPageFingerprint !== undefined
      ? { currentUrl: data.currentUrl ?? null, currentPageFingerprint: data.currentPageFingerprint ?? null }
      : await inspectLivePage(deps, data, payload, profile.profileKey);
  const verified = verifyBrowserResumeState({
    lease: leaseRow ? toLease(leaseRow) : null,
    payload,
    expectedSectorId: sectorId,
    currentUrl,
    currentPageFingerprint,
    now: now.getTime(),
  });
  if (!verified.ok) return failResume(verified.reason, verified.message, verified.requireReapproval);
  const resumed = await resumeBrowserSessionLease(deps.db, {
    workspaceId,
    sectorId,
    leaseId: payload.leaseId,
    expectedGeneration: payload.generation,
    pageFingerprint: currentPageFingerprint ?? payload.pageFingerprint,
    ...(data.ttlMs !== undefined ? { ttlMs: data.ttlMs } : {}),
    now,
  });
  if (!resumed.ok) {
    const [reason, message] = LEASE_RESUME_MAP[resumed.reason];
    return failResume(reason, message);
  }
  const release = () =>
    bestEffortRelease(deps.db, {
      workspaceId,
      sectorId,
      leaseId: resumed.lease.id,
      expectedGeneration: resumed.lease.generation,
      now,
    });
  let updated: BrowserInterventionRow | undefined;
  try {
    [updated] = await deps.db
      .update(bi)
      .set({ status: "done", handledAt: now })
      .where(
        and(
          eq(bi.id, intervention.id),
          eq(bi.workspaceId, workspaceId),
          eq(bi.sectorId, sectorId),
          isNull(bi.agentId),
          inArray(bi.status, OPEN_STATUSES),
        ),
      )
      .returning();
  } catch (err) {
    await release();
    throw err;
  }
  if (!updated) {
    await release();
    return failResume("intervention_closed", "Browser intervention closed before resume completed");
  }
  return { ok: true, intervention: updated, lease: resumed.lease, profile, payload };
}
