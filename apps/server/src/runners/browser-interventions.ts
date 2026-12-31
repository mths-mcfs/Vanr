import type { BrowserInterventionDecisionPayload, BrowserProfile, BrowserSessionLease } from "@vanr/contract";
import type { BrowserInspectResult, OpArgs } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { enqueueDecision } from "../decisions/service";
import { badRequest } from "../http";
import { log } from "../logger";
import { resolveSectorProcessBrowserPolicy, verifyBrowserResumeState } from "../processes/browser-step";
import { DEFAULT_HUMAN_WAIT_TTL_MS, DEFAULT_LEASE_TTL_MS, getBrowserProfile } from "./browser-profiles";
import type { RunnerHub } from "./hub";
import {
  type AuthorizedSectorScope,
  authorizeSectorPrincipal,
  removalSectorScope,
  sectorPolicyOf,
} from "./sector-scope";

const { browserInterventions: bi, browserProfiles: bp, browserSessions: bs, decisionItems: di } = schema;
const { runners: rnr, sectorGrants: sg, sectors: sec, workspaces: wsTbl } = schema;
const KINDS = ["captcha", "confirm", "intervention", "login", "other"] as const;
const EFFECTS = ["K0", "K1", "K2", "K3"] as const;
const INSPECT = ["click", "fill", "press", "upload", "check", "select"] as const;
const OPEN = ["pending", "active"] as const;
const RECONCILE = ["expired", "canceled"] as const;
const MODES = ["use", "write"] as const;

const idS = z.string().trim().min(1);
const optId = idS.nullable().optional();
const dtS = z.date().refine((v) => Number.isFinite(v.getTime()));
const msS = z.number().int().min(1);
const scopeS = z.object({ workspaceId: idS, sectorId: idS });
const openSchema = scopeS.extend({
  runnerId: idS,
  profileId: idS,
  leaseId: idS,
  expectedGeneration: z.number().int(),
  processRunId: optId,
  stepId: optId,
  kind: z.enum(KINDS),
  effectClass: z.enum(EFFECTS).optional(),
  instructions: z.string().trim().min(1).max(4000),
  actionLabel: z.string().trim().min(1).max(200).nullable().optional(),
  url: z.string().trim().min(1).max(4000).nullable().optional(),
  pageFingerprint: z.string().nullable().optional(),
  humanWaitMs: msS.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().max(4000).optional(),
  now: dtS.optional(),
});
const expireSchema = z.object({
  workspaceId: idS.optional(),
  sectorId: idS.optional(),
  runnerId: idS.optional(),
  batchSize: z.number().int().min(1).max(500).optional(),
  closeTimeoutMs: msS.optional(),
  now: dtS.optional(),
});
const resumeSchema = scopeS.extend({
  interventionId: idS,
  decisionItemId: idS.optional(),
  currentUrl: z.string().nullable().optional(),
  currentPageFingerprint: z.string().nullable().optional(),
  inspectAction: z.enum(INSPECT).optional(),
  inspectSelector: z.string().max(2000).optional(),
  ttlMs: msS.optional(),
  now: dtS.optional(),
});
const payloadSchema = z.object({
  actionLabel: z.string().nullable().optional(),
  effectClass: z.enum(EFFECTS).nullable().optional(),
  generation: z.number().int().min(1),
  instructions: z.string(),
  interventionId: idS,
  kind: z.enum(KINDS),
  leaseId: idS,
  pageFingerprint: z.string().nullable(),
  processRunId: idS.nullable(),
  profileId: idS,
  runnerId: idS,
  stepId: idS.nullable(),
  url: z.string().nullable(),
});

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type BrowserOp = "browser.open" | "browser.act" | "browser.inspect" | "browser.close";
type HubLike = Pick<RunnerHub, "isOnline" | "has" | "call">;
type InspectAction = (typeof INSPECT)[number];
type OpenFail = "not_found" | "lease_expired" | "stale_generation" | "invalid_state";
type LeaseRow = typeof bs.$inferSelect;
type ProfileRow = typeof bp.$inferSelect;
export type BrowserInterventionRow = typeof bi.$inferSelect;
export type DecisionRow = typeof di.$inferSelect;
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
export interface ProcessBrowserInterventionDeps {
  db: Db;
  now?: () => Date;
  runners?: BrowserRunnerHub | HubLike;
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
  | { ok: false; reason: OpenFail; message: string; lease?: BrowserSessionLease };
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

const M = {
  noLease: "Browser session lease was not found",
  leaseMiss: "Browser session lease is missing",
  expired: "Browser session lease has expired",
  staleGen: "Browser session lease generation does not match",
  notActive: "Browser session lease is not active",
  notWait: "Browser session lease is not waiting for human input",
  noInt: "Browser intervention was not found",
  intExp: "Browser intervention has expired",
  noDec: "Linked decision item was not found",
  decPend: "Browser intervention decision is still pending",
  decRej: "Browser intervention decision was not approved",
  badPay: "Browser intervention decision does not match the intervention",
  leaseMis: "Browser session lease does not match the intervention payload",
  noProf: "Browser profile is unavailable",
  noRnr: "Assigned runner is unavailable",
  noSec: "Sector is unavailable",
  noGrant: "Runner is not granted to this sector",
} as const;

const parse = <T extends z.ZodType>(v: T, input: unknown): z.infer<T> => {
  const r = v.safeParse(input);
  if (!r.success) throw badRequest("Invalid browser intervention input", { issues: z.treeifyError(r.error) });
  return r.data;
};
const one = async <T>(q: Promise<T[]>): Promise<T | null> => (await q)[0] ?? null;
const must = <T>(r: T | undefined, msg: string): T => {
  if (!r) throw new Error(msg);
  return r;
};
const nowOf = (deps: ProcessBrowserInterventionDeps, exp?: Date) => exp ?? deps.now?.() ?? new Date();
const isOpen = (s: BrowserInterventionRow["status"]) => s === "pending" || s === "active";
const isApp = (d: DecisionRow) => d.status === "resolved" && d.resolution?.choice === "approve";
const isLive = (r: { revokedAt: Date | null; removedAt: Date | null } | null) =>
  !!r && !r.revokedAt && !r.removedAt;
const isStale = (l: LeaseRow, now: Date) =>
  l.expiresAt <= now || (l.state === "waiting_human" && (!l.humanWaitUntil || l.humanWaitUntil <= now));
const addMs = (base: Date, ms: number) => {
  const next = new Date(base.getTime() + ms);
  if (!Number.isFinite(next.getTime())) throw badRequest("Duration overflows valid timestamp");
  return next;
};
const fO = (reason: OpenFail, message: string, lease?: BrowserSessionLease) =>
  ({ ok: false, reason, message, ...(lease ? { lease } : {}) }) as const;
const fR = (
  reason: ResumeProcessBrowserInterventionFailureReason,
  message: string,
  requireReapproval = true,
) => ({ ok: false, reason, requireReapproval, message }) as const;
const iso = (d: Date | null) => d?.toISOString() ?? null;
const toLease = ({ workspaceId: _, ...r }: LeaseRow): BrowserSessionLease => ({
  ...r,
  acquiredAt: r.acquiredAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
  humanWaitUntil: iso(r.humanWaitUntil),
  releasedAt: iso(r.releasedAt),
});
const toProf = ({ workspaceId: _, ...r }: ProfileRow): BrowserProfile => ({
  ...r,
  portalDomains: [...r.portalDomains],
  lastUsedAt: iso(r.lastUsedAt),
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});
const intW = (w: string, s: string, id: string) =>
  and(eq(bi.workspaceId, w), eq(bi.sectorId, s), eq(bi.id, id), isNull(bi.agentId));
const profW = (w: string, s: string, r: string, id: string) =>
  and(eq(bp.workspaceId, w), eq(bp.sectorId, s), eq(bp.runnerId, r), eq(bp.id, id));
const leaseW = (w: string, s: string, id: string) =>
  and(eq(bs.workspaceId, w), eq(bs.sectorId, s), eq(bs.id, id));
const decW = (w: string, s: string, id: string) =>
  and(eq(di.workspaceId, w), eq(di.sectorId, s), eq(di.id, id));
const decOk = (d: DecisionRow, r: BrowserInterventionRow) =>
  d.kind === "process_ask" && d.processRunId === r.processRunId;
const payOk = (p: BrowserInterventionDecisionPayload, r: BrowserInterventionRow, d: DecisionRow) =>
  p.interventionId === r.id &&
  p.runnerId === r.runnerId &&
  p.profileId === r.profileId &&
  p.leaseId === r.leaseId &&
  p.processRunId === r.processRunId &&
  p.stepId === r.stepId &&
  p.url === r.url &&
  (d.effect ?? null) === (p.effectClass ?? null);
const samePayload = (a: BrowserInterventionDecisionPayload, b: BrowserInterventionDecisionPayload) =>
  (["interventionId", "runnerId", "profileId", "leaseId", "processRunId", "stepId"] as const).every(
    (k) => a[k] === b[k],
  ) &&
  (["kind", "instructions", "url", "pageFingerprint", "generation"] as const).every((k) => a[k] === b[k]) &&
  (a.actionLabel ?? null) === (b.actionLabel ?? null) &&
  (a.effectClass ?? null) === (b.effectClass ?? null);
type ExpireCand = Pick<
  BrowserInterventionRow,
  "id" | "workspaceId" | "sectorId" | "runnerId" | "profileId" | "leaseId"
>;
type InspectScope = Pick<
  z.infer<typeof resumeSchema>,
  "workspaceId" | "sectorId" | "interventionId" | "inspectAction" | "inspectSelector"
>;
const sameLease = (l: LeaseRow, p: BrowserInterventionDecisionPayload, s: string) =>
  l.profileId === p.profileId &&
  l.runnerId === p.runnerId &&
  l.sectorId === s &&
  l.pageFingerprint === p.pageFingerprint;
const leaseErr = (kind: "expired" | "stale" | "inactive") =>
  kind === "expired"
    ? (["lease_expired", M.expired] as const)
    : kind === "stale"
      ? (["stale_generation", M.staleGen] as const)
      : (["lease_inactive", M.notWait] as const);

async function lockAll(
  tx: Tx,
  w: string,
  rId: string,
  sId: string,
  wg: boolean,
  pId: string | null,
  lId: string | null,
  strict = false,
) {
  const ws = await one(tx.select({ id: wsTbl.id }).from(wsTbl).where(eq(wsTbl.id, w)).for("key share"));
  if (!ws)
    return { wsOk: false as const, runner: null, sector: null, grant: null, profile: null, lease: null };
  const rW = and(eq(rnr.workspaceId, w), eq(rnr.id, rId));
  const sW = and(eq(sec.workspaceId, w), eq(sec.id, sId));
  const gW = and(
    eq(sg.workspaceId, w),
    eq(sg.sectorId, sId),
    eq(sg.resourceKind, "runner"),
    eq(sg.resourceId, rId),
    inArray(sg.mode, MODES),
    isNull(sg.revokedAt),
  );
  const pW = strict && pId ? profW(w, sId, rId, pId) : and(eq(bp.workspaceId, w), eq(bp.id, pId ?? ""));
  const lW = strict && lId ? leaseW(w, sId, lId) : and(eq(bs.workspaceId, w), eq(bs.id, lId ?? ""));
  const runner = await one(tx.select().from(rnr).where(rW).for("share"));
  const sector = await one(tx.select().from(sec).where(sW).for("share"));
  const grant = wg ? await one(tx.select({ id: sg.id }).from(sg).where(gW).for("share")) : null;
  const profile = pId ? await one(tx.select().from(bp).where(pW).for("update")) : null;
  const lease = lId ? await one(tx.select().from(bs).where(lW).for("update")) : null;
  return { wsOk: true as const, runner, sector, grant, profile, lease };
}

const intRow = (db: Db | Tx, where: ReturnType<typeof and>) => db.select().from(bi).where(where);
const decRow = (db: Db | Tx, where: ReturnType<typeof and>) => db.select().from(di).where(where);
const closeLease = (tx: Tx, id: string, state: "released" | "expired", now: Date) =>
  tx.update(bs).set({ state, releasedAt: now }).where(eq(bs.id, id)).returning();
async function checkLease(tx: Tx, l: LeaseRow, gen: number, req: "active" | "waiting_human", now: Date) {
  if (l.state === "released") return { kind: "inactive" as const, lease: l };
  if (l.state === "expired") return { kind: "expired" as const, lease: l };
  if (isStale(l, now)) {
    const [exp] = await closeLease(tx, l.id, "expired", now);
    return { kind: "expired" as const, lease: must(exp, "lease expire failed") };
  }
  if (l.generation !== gen) return { kind: "stale" as const, lease: l };
  return l.state !== req ? { kind: "inactive" as const, lease: l } : null;
}
function decErr(r: BrowserInterventionRow | null, d: DecisionRow | null, now: Date) {
  if (!r) return fR("intervention_not_found", M.noInt);
  if (!isOpen(r.status))
    return fR("intervention_closed", `Browser intervention is already closed (${r.status})`);
  if (r.expiresAt <= now) return fR("intervention_expired", M.intExp);
  if (!d) return fR("decision_missing", M.noDec);
  if (d.subjectKind !== "browser_intervention" || d.subjectId !== r.id || !decOk(d, r))
    return fR("invalid_payload", M.badPay);
  if (d.status === "pending") return fR("decision_pending", M.decPend, false);
  return isApp(d) ? null : fR("decision_rejected", M.decRej);
}

export async function openProcessBrowserIntervention(
  deps: ProcessBrowserInterventionDeps,
  input: OpenProcessBrowserInterventionInput,
): Promise<OpenProcessBrowserInterventionResult> {
  const d = parse(openSchema, input);
  const { workspaceId: w, sectorId: s, runnerId: r, profileId: pId, leaseId: lId, kind, instructions } = d;
  const effect = d.effectClass ?? "K3";
  return deps.db.transaction<OpenProcessBrowserInterventionResult>(async (tx) => {
    const lk = await lockAll(tx, w, r, s, true, pId, lId, true);
    if (!lk.wsOk || !isLive(lk.runner)) return fO("not_found", "Workspace or runner is unavailable");
    if (!lk.sector || lk.sector.archivedAt) return fO("not_found", M.noSec);
    if (lk.sector.status !== "active") return fO("invalid_state", "Sector is not active");
    if (!lk.grant) return fO("invalid_state", M.noGrant);
    if (!lk.profile) return fO("not_found", "Browser profile was not found");
    if (lk.profile.status !== "active")
      return fO("invalid_state", `Browser profile is not active (${lk.profile.status})`);
    if (!lk.lease) return fO("not_found", M.noLease);
    if (lk.lease.profileId !== pId || lk.lease.runnerId !== r)
      return fO("invalid_state", "Browser session lease does not match profile or runner");
    const now = nowOf(deps, d.now);
    const due = addMs(now, d.humanWaitMs ?? DEFAULT_HUMAN_WAIT_TTL_MS);
    const bad = await checkLease(tx, lk.lease, d.expectedGeneration, "active", now);
    if (bad) {
      const [reason, msg] = leaseErr(bad.kind);
      return fO(
        reason === "lease_inactive" ? "invalid_state" : reason,
        reason === "lease_inactive" ? M.notActive : msg,
        toLease(bad.lease),
      );
    }
    const expiresAt = new Date(Math.max(lk.lease.expiresAt.getTime(), due.getTime()));
    const fp = d.pageFingerprint !== undefined ? { pageFingerprint: d.pageFingerprint } : {};
    const lPatch = { state: "waiting_human" as const, humanWaitUntil: due, expiresAt, ...fp };
    const base = {
      runnerId: r,
      processRunId: d.processRunId ?? null,
      stepId: d.stepId ?? null,
      profileId: pId,
      leaseId: lId,
      kind,
      instructions,
      url: d.url ?? null,
    };
    const [uLease] = await tx.update(bs).set(lPatch).where(eq(bs.id, lk.lease.id)).returning();
    const lease = must(uLease, "lease wait update failed");
    const id = newId("bi");
    const label = d.actionLabel ?? null;
    const payload: BrowserInterventionDecisionPayload = {
      ...base,
      actionLabel: label,
      effectClass: effect,
      generation: lease.generation,
      interventionId: id,
      pageFingerprint: lease.pageFingerprint,
    };
    const values = {
      ...base,
      id,
      workspaceId: w,
      agentId: null,
      sectorId: s,
      status: "pending" as const,
      createdAt: now,
      expiresAt: due,
    };
    const [intervention] = await tx.insert(bi).values(values).returning();
    const title =
      d.title ??
      (label
        ? `Browser intervention required: ${label}`.slice(0, 200)
        : `Browser intervention required (${kind})`);
    const decIn = {
      workspaceId: w,
      sectorId: s,
      processRunId: base.processRunId,
      kind: "process_ask" as const,
      title,
      summary: d.summary ?? instructions,
      effect,
      subjectKind: "browser_intervention",
      subjectId: id,
      payload: { ...payload, options: ["approve", "reject"], allowFreeText: false },
      dedupeKey: `browser_intervention:${lId}:${lease.generation}`,
      dueAt: due,
      createdBy: null,
    };
    const { row: decision } = await enqueueDecision(tx, decIn);
    return {
      ok: true,
      intervention: must(intervention, "intervention insert failed"),
      decision,
      lease: toLease(lease),
      payload,
    };
  });
}

async function expireOne(
  deps: ProcessBrowserInterventionDeps,
  c: ExpireCand,
  expNow?: Date,
): Promise<ExpiredBrowserIntervention | null> {
  if (!c.sectorId) return null;
  const { workspaceId: w, sectorId: s } = c;
  return deps.db.transaction(async (tx) => {
    const lk = await lockAll(tx, w, c.runnerId, s, false, c.profileId, c.leaseId);
    if (!lk.wsOk) return null;
    const iW = and(eq(bi.workspaceId, w), eq(bi.id, c.id), isNull(bi.agentId));
    const row = await one(tx.select().from(bi).where(iW).for("update", { skipLocked: true }));
    if (
      !row ||
      row.agentId !== null ||
      row.sectorId !== s ||
      row.runnerId !== c.runnerId ||
      (row.profileId && row.profileId !== lk.profile?.id) ||
      (row.leaseId && row.leaseId !== lk.lease?.id)
    )
      return null;
    const pW = and(
      eq(di.workspaceId, w),
      eq(di.sectorId, s),
      eq(di.subjectKind, "browser_intervention"),
      eq(di.subjectId, row.id),
      eq(di.status, "pending"),
    );
    const pend = await tx.select({ id: di.id }).from(di).where(pW).orderBy(asc(di.id)).for("update");
    const now = nowOf(deps, expNow);
    const hasL = row.leaseId !== null && lk.lease?.id === row.leaseId;
    if (hasL && lk.lease?.state === "active") return null;
    const waitL = hasL && lk.lease?.state === "waiting_human";
    const closed = row.status === "expired" || row.status === "canceled";
    if (isOpen(row.status)) {
      if (row.expiresAt > now) return null;
      await tx
        .update(bi)
        .set({ status: "expired", handledAt: now })
        .where(and(eq(bi.workspaceId, w), eq(bi.id, row.id)));
    } else if (!closed || (!waitL && !pend.length)) return null;
    const cancel = closed && row.status === "canceled";
    if (waitL && lk.lease) await closeLease(tx, lk.lease.id, cancel ? "released" : "expired", now);
    const decSet = { status: (cancel ? "canceled" : "expired") as "canceled" | "expired", updatedAt: now };
    if (pend.length) {
      const pIds = pend.map((x) => x.id);
      await tx
        .update(di)
        .set(decSet)
        .where(and(eq(di.workspaceId, w), inArray(di.id, pIds)));
    }
    return {
      interventionId: row.id,
      workspaceId: w,
      sectorId: s,
      runnerId: row.runnerId,
      profileId: row.profileId,
      profileKey: row.profileId ? (lk.profile?.profileKey ?? null) : null,
      leaseId: row.leaseId,
      decisionItemId: pend.at(-1)?.id ?? null,
      leaseExpired: waitL,
      runnerCloseAttempted: false,
      runnerClosed: false,
    };
  });
}

export async function expireProcessBrowserInterventions(
  deps: ProcessBrowserInterventionDeps,
  input: ExpireProcessBrowserInterventionsInput = {},
): Promise<ExpiredBrowserIntervention[]> {
  const d = parse(expireSchema, input);
  const now = nowOf(deps, d.now);
  const sL = sql`exists (select 1 from ${bs} where ${bs.workspaceId} = ${bi.workspaceId} and ${bs.id} = ${bi.leaseId} and ${bs.state} = 'waiting_human')`;
  const pD = sql`exists (select 1 from ${di} where ${di.workspaceId} = ${bi.workspaceId} and ${di.sectorId} = ${bi.sectorId} and ${di.subjectKind} = 'browser_intervention' and ${di.subjectId} = ${bi.id} and ${di.status} = 'pending')`;
  const cond = and(
    isNull(bi.agentId),
    or(and(inArray(bi.status, OPEN), lte(bi.expiresAt, now)), and(inArray(bi.status, RECONCILE), or(sL, pD))),
    d.workspaceId ? eq(bi.workspaceId, d.workspaceId) : undefined,
    d.sectorId ? eq(bi.sectorId, d.sectorId) : undefined,
    d.runnerId ? eq(bi.runnerId, d.runnerId) : undefined,
  );
  const cols = {
    id: bi.id,
    workspaceId: bi.workspaceId,
    sectorId: bi.sectorId,
    runnerId: bi.runnerId,
    profileId: bi.profileId,
    leaseId: bi.leaseId,
  };
  const rows = await deps.db
    .select(cols)
    .from(bi)
    .where(cond)
    .orderBy(asc(bi.expiresAt), asc(bi.id))
    .limit(d.batchSize ?? 100);
  const out: ExpiredBrowserIntervention[] = [];
  for (const c of rows) {
    const item = await expireOne(deps, c, d.now);
    if (item) out.push(item);
  }
  if (!deps.runners) return out;
  const hub = adaptBrowserRunnerHub(deps.runners as HubLike);
  const timeoutMs = d.closeTimeoutMs ?? 10_000;
  for (const it of out) {
    const { workspaceId: w, sectorId: s, runnerId: r, profileId: pId, profileKey: pk, leaseId: lId } = it;
    if (!lId || !pId || !pk || !hub.isOnline(r)) continue;
    try {
      const scope = await removalSectorScope(deps.db, {
        workspaceId: w,
        sectorId: s,
        agentId: null,
        runnerId: r,
      });
      if (!scope) continue;
      const openW = and(
        eq(bs.workspaceId, w),
        eq(bs.profileId, pId),
        inArray(bs.state, ["active", "waiting_human"]),
      );
      if (await one(deps.db.select({ id: bs.id }).from(bs).where(openW).limit(1))) continue;
      it.runnerCloseAttempted = true;
      await hub.call(
        r,
        "browser.close",
        { profileId: pk, leaseOwner: lId },
        { agent: null, sector: scope, timeoutMs },
      );
      it.runnerClosed = true;
    } catch (err) {
      log.warn("browser_intervention.expire_close_failed", {
        interventionId: it.interventionId,
        runnerId: r,
        profileKey: pk,
        err,
      });
    }
  }
  return out;
}

async function inspectLive(
  deps: ProcessBrowserInterventionDeps,
  sc: InspectScope,
  p: BrowserInterventionDecisionPayload,
  key: string,
) {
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
      ((INSPECT as readonly string[]).includes(p.actionLabel ?? "")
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

async function closeRejected(
  deps: ProcessBrowserInterventionDeps,
  r: BrowserInterventionRow,
  decId: string,
  s: string,
  expNow?: Date,
) {
  const { workspaceId: w, runnerId: rId, profileId: pId, leaseId: lId, id } = r;
  await deps.db.transaction(async (tx) => {
    const lk = await lockAll(tx, w, rId, s, false, pId, lId);
    if (!lk.wsOk) return;
    const li = await one(intRow(tx, intW(w, s, id)).for("update"));
    const ld = await one(decRow(tx, decW(w, s, decId)).for("share"));
    if (
      !li ||
      !isOpen(li.status) ||
      li.runnerId !== rId ||
      li.leaseId !== lId ||
      !ld ||
      !decOk(ld, li) ||
      ld.status === "pending" ||
      isApp(ld)
    )
      return;
    const now = nowOf(deps, expNow);
    await tx
      .update(bi)
      .set({ status: ld.status === "expired" ? "expired" : "canceled", handledAt: now })
      .where(eq(bi.id, li.id));
    if (li.leaseId && lk.lease?.id === li.leaseId && lk.lease.state === "waiting_human")
      await closeLease(tx, lk.lease.id, "released", now);
  });
}

export async function resumeProcessBrowserIntervention(
  deps: ProcessBrowserInterventionDeps,
  input: ResumeProcessBrowserInterventionInput,
): Promise<ResumeProcessBrowserInterventionResult> {
  const d = parse(resumeSchema, input);
  const { workspaceId: w, sectorId: s, interventionId: id, decisionItemId } = d;
  const row = await one(intRow(deps.db, intW(w, s, id)));
  const dW =
    row &&
    and(
      eq(di.workspaceId, w),
      eq(di.sectorId, s),
      eq(di.subjectKind, "browser_intervention"),
      eq(di.subjectId, row.id),
      decisionItemId !== undefined ? eq(di.id, decisionItemId) : undefined,
    );
  const dec = dW
    ? await one(deps.db.select().from(di).where(dW).orderBy(desc(di.createdAt), desc(di.id)).limit(1))
    : null;
  const preErr = decErr(row, dec, nowOf(deps, d.now));
  if (preErr) {
    if (preErr.reason === "decision_rejected" && row && dec) await closeRejected(deps, row, dec.id, s, d.now);
    return preErr;
  }
  const activeRow = row as BrowserInterventionRow;
  const activeDec = dec as DecisionRow;
  const parsed = payloadSchema.safeParse(activeDec.payload);
  if (!parsed.success) return fR("invalid_payload", "Browser intervention decision payload is invalid");
  const p: BrowserInterventionDecisionPayload = parsed.data;
  if (!payOk(p, activeRow, activeDec)) return fR("invalid_payload", M.badPay);
  const profile = await getBrowserProfile(deps.db, { workspaceId: w, sectorId: s, profileId: p.profileId });
  if (profile?.status !== "active") return fR("profile_unavailable", M.noProf);
  const lRow = await one(
    deps.db
      .select({ fp: bs.pageFingerprint })
      .from(bs)
      .where(leaseW(w, s, p.leaseId)),
  );
  if (lRow && lRow.fp !== p.pageFingerprint) return fR("invalid_payload", M.leaseMis);
  const expPage = d.currentUrl !== undefined || d.currentPageFingerprint !== undefined;
  const { currentUrl, currentPageFingerprint } = expPage
    ? { currentUrl: d.currentUrl ?? null, currentPageFingerprint: d.currentPageFingerprint ?? null }
    : await inspectLive(deps, d, p, profile.profileKey);
  return deps.db.transaction<ResumeProcessBrowserInterventionResult>(async (tx) => {
    const lk = await lockAll(tx, w, p.runnerId, s, true, p.profileId, p.leaseId, true);
    const li = await one(intRow(tx, intW(w, s, id)).for("update"));
    const ld = await one(decRow(tx, decW(w, s, activeDec.id)).for("share"));
    const now = nowOf(deps, d.now);
    if (!lk.wsOk) return fR("intervention_not_found", M.noInt);
    const txErr = decErr(li, ld, now);
    if (txErr) return txErr;
    const lockedParsed = payloadSchema.safeParse((ld as DecisionRow).payload);
    if (!lockedParsed.success) return fR("invalid_payload", M.badPay);
    const lp: BrowserInterventionDecisionPayload = lockedParsed.data;
    if (!payOk(lp, li as BrowserInterventionRow, ld as DecisionRow) || !samePayload(lp, p))
      return fR("invalid_payload", M.badPay);
    const l = lk.lease;
    if (!l) return fR("lease_missing", M.leaseMiss);
    if (!sameLease(l, lp, s)) return fR("lease_mismatch", M.leaseMis);
    const bad = await checkLease(tx, l, lp.generation, "waiting_human", now);
    if (bad) {
      const [reason, msg] = leaseErr(bad.kind);
      return fR(reason, msg);
    }
    const v = verifyBrowserResumeState({
      lease: toLease(l),
      payload: lp,
      expectedSectorId: s,
      currentUrl,
      currentPageFingerprint,
      now: now.getTime(),
    });
    if (!v.ok) return fR(v.reason, v.message, v.requireReapproval);
    if (!isLive(lk.runner)) return fR("runner_unavailable", M.noRnr);
    if (!lk.sector || lk.sector.archivedAt || lk.sector.status !== "active")
      return fR("sector_unavailable", M.noSec);
    if (!lk.grant) return fR("no_runner_grant", M.noGrant);
    if (lk.profile?.status !== "active") return fR("profile_unavailable", M.noProf);
    const expiresAt = new Date(
      Math.max(addMs(now, d.ttlMs ?? DEFAULT_LEASE_TTL_MS).getTime(), l.acquiredAt.getTime() + 1),
    );
    const lPatch = {
      state: "active" as const,
      humanWaitUntil: null,
      expiresAt,
      generation: l.generation + 1,
      pageFingerprint: currentPageFingerprint ?? lp.pageFingerprint,
    };
    const [uLease] = await tx.update(bs).set(lPatch).where(eq(bs.id, l.id)).returning();
    const [uProf] = await tx
      .update(bp)
      .set({ lastUsedAt: now, updatedAt: now })
      .where(profW(w, s, lp.runnerId, lp.profileId))
      .returning();
    const [uInt] = await tx
      .update(bi)
      .set({ status: "done", handledAt: now })
      .where(eq(bi.id, (li as BrowserInterventionRow).id))
      .returning();
    return {
      ok: true,
      intervention: must(uInt, "intervention resume failed"),
      lease: toLease(must(uLease, "lease resume failed")),
      profile: toProf(must(uProf, "profile update failed")),
      payload: lp,
    };
  });
}
