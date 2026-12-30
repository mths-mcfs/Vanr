import { createHash } from "node:crypto";
import {
  type DeskHistoryEntry,
  type DeskTurnResult,
  type FunnelStage,
  PrefixTooLargeError,
  runDeskTurn,
} from "@vanr/desk-runtime";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { ModelError } from "@vanr/engine/models/types";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  compileDeskPrefix,
  type DeskModel,
  deskKnownLeadFields,
  deskModelOf,
  deskReserveStep,
  deskRuntimePortsOf,
  deskToolsetFor,
  isGrantRevokedError,
  type Snapshot,
} from "../integrations/desk-compiler";
import { buildDeskTurnBatch, modelSupportsVision } from "../integrations/desk-inbound-media";
import { log } from "../logger";
import { closeNotifications } from "../notify/notifications";
import { buildDeskTurnContext, prefixTooLargeOutcome, resolveDeskPrefixLimit } from "./context";
import { notifyDeskProviderIncident, notifyDeskProviderRecovered } from "./notify";
import { raceWithTimeout } from "./turn-lifecycle";
import { nudgeDeskBridgeTurns } from "./turn-worker";
import { afterClock, computeTransientBackoffMs } from "./turns";

const { credentials, deskCredentialHealth, deskTurns, workspaces } = schema;

type BridgeRow = typeof schema.externalBridges.$inferSelect;
type SectorRow = typeof schema.sectors.$inferSelect;
type HealthRow = typeof deskCredentialHealth.$inferSelect;
type CredentialRow = typeof credentials.$inferSelect;

export interface DeskCredentialHealthLimits {
  failureThreshold: number;
  authCooldownMs: number;
  providerCooldownMs: number;
  probeLeaseMs: number;
}

const DEFAULT_LIMITS: DeskCredentialHealthLimits = {
  failureThreshold: 3,
  authCooldownMs: 60_000,
  providerCooldownMs: 30_000,
  probeLeaseMs: 30_000,
};

let activeLimits: DeskCredentialHealthLimits = { ...DEFAULT_LIMITS };

export function getDeskCredentialHealthLimits(): Readonly<DeskCredentialHealthLimits> {
  return activeLimits;
}

export function configureDeskCredentialHealthForTest(override?: Partial<DeskCredentialHealthLimits>): void {
  activeLimits = { ...DEFAULT_LIMITS, ...override };
}

const clockNow = sql`clock_timestamp()`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export type CredentialFingerprintSource =
  | { kind: "credential"; row: Pick<CredentialRow, "id" | "secret" | "extra" | "revokedAt"> }
  | { kind: "platform"; config: Pick<AppDeps["config"], "model"> }
  | { kind: "missing"; credentialId: string };

export function computeCredentialFingerprint(source: CredentialFingerprintSource): string {
  if (source.kind === "missing") return sha256(`missing:${source.credentialId}`);
  if (source.kind === "platform") {
    const { model } = source.config;
    return sha256(`platform:${model.provider}:${model.provider === "anthropic" ? model.apiKey : ""}`);
  }
  const { id, secret, extra, revokedAt } = source.row;
  const status = revokedAt ? `revoked:${revokedAt.toISOString()}` : "active";
  return sha256(`cred:${id}:${secret}:${JSON.stringify(extra)}:${status}`);
}

export interface DeskModelCandidate {
  role: "primary" | "fallback";
  model: string | null;
  credentialId: string | null;
  explicitCredentialId?: string | null;
  credentialKey: string;
  credentialFingerprint: string;
  label: string;
  usable: boolean;
}

const PLATFORM_LABEL = "Platform AI key";

export async function resolveDeskModelCandidates(
  deps: Pick<AppDeps, "db" | "config">,
  bridge: Pick<BridgeRow, "workspaceId" | "deskConfig">,
  sector: Pick<SectorRow, "executionProfile">,
): Promise<DeskModelCandidate[]> {
  const fallbacks = bridge.deskConfig.fallbackModels ?? [];
  const sectorCredentialId = sector.executionProfile.credentialId ?? null;
  const explicitIds = [sectorCredentialId, ...fallbacks.map((fb) => fb.credentialId)].filter(
    (id): id is string => Boolean(id),
  );
  const rows = await deps.db
    .select({
      primaryCredentialId: workspaces.primaryCredentialId,
      credential: credentials,
    })
    .from(workspaces)
    .leftJoin(
      credentials,
      and(
        eq(credentials.workspaceId, workspaces.id),
        explicitIds.length > 0
          ? sql`(${credentials.id} = ${workspaces.primaryCredentialId} or ${inArray(credentials.id, explicitIds)})`
          : sql`${credentials.id} = ${workspaces.primaryCredentialId}`,
      ),
    )
    .where(eq(workspaces.id, bridge.workspaceId));
  const byId = new Map<string, CredentialRow>();
  for (const { credential } of rows) if (credential) byId.set(credential.id, credential);
  const primaryId = sectorCredentialId ?? rows[0]?.primaryCredentialId ?? null;

  const binding = (id: string | null) => {
    if (!id)
      return {
        credentialId: null,
        credentialKey: `platform:${deps.config.model.provider}`,
        credentialFingerprint: computeCredentialFingerprint({ kind: "platform", config: deps.config }),
        label: PLATFORM_LABEL,
        usable: true,
      };
    const row = byId.get(id);
    return {
      credentialId: row?.id ?? null,
      credentialKey: `cred:${id}`,
      credentialFingerprint: computeCredentialFingerprint(
        row ? { kind: "credential", row } : { kind: "missing", credentialId: id },
      ),
      label: row?.label ?? id,
      usable: row !== undefined && row.revokedAt === null,
    };
  };

  return [
    { role: "primary", model: deskModelOf(bridge, sector), ...binding(primaryId) },
    ...fallbacks.map((fb): DeskModelCandidate => {
      const explicit = fb.credentialId || undefined;
      return {
        role: "fallback",
        model: fb.model,
        ...(explicit ? { explicitCredentialId: explicit } : {}),
        ...binding(explicit ?? primaryId),
      };
    }),
  ];
}

export interface CredentialHealthClassification {
  affectsHealth: boolean;
  immediateOpen: boolean;
  errorCode: string;
  errorStatus: number | null;
}

function inferStatusFromMessage(message: string): number | null {
  const match = /^\s*(\d{3})\b/.exec(message) ?? /\b(?:status(?: code)?|http)[\s:=]*(\d{3})\b/i.exec(message);
  const status = match ? Number(match[1]) : 0;
  return status === 401 || status === 403 || (status >= 500 && status <= 599) ? status : null;
}

export function classifyCredentialHealthError(
  err: unknown,
  timedOut: boolean,
): CredentialHealthClassification {
  if (timedOut) return { affectsHealth: true, immediateOpen: false, errorCode: "timeout", errorStatus: null };
  if (!(err instanceof ModelError))
    return { affectsHealth: false, immediateOpen: false, errorCode: "unexpected_error", errorStatus: null };
  const status = err.status ?? inferStatusFromMessage(err.message);
  if (err.code === "auth" || status === 401 || status === 403)
    return { affectsHealth: true, immediateOpen: true, errorCode: "auth", errorStatus: status ?? 401 };
  const affectsHealth =
    err.code === "overloaded" || err.code === "network" || (status !== null && status >= 500);
  return { affectsHealth, immediateOpen: false, errorCode: err.code, errorStatus: status };
}

export async function wakeWaitingProviderTurnsInTx(tx: Db, workspaceId: string): Promise<number> {
  const woken = await tx
    .update(deskTurns)
    .set({ availableAt: sql`clock_timestamp()`, updatedAt: clockNow })
    .where(
      and(
        eq(deskTurns.workspaceId, workspaceId),
        eq(deskTurns.status, "waiting_provider"),
        gt(deskTurns.availableAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: deskTurns.id });
  return woken.length;
}

type HealthKey = { workspaceId: string; credentialKey: string };

interface HealthIdentity extends HealthKey {
  credentialId: string | null;
  credentialFingerprint: string;
}

const healthKeyWhere = (key: HealthKey) =>
  and(
    eq(deskCredentialHealth.workspaceId, key.workspaceId),
    eq(deskCredentialHealth.credentialKey, key.credentialKey),
  );

async function lockHealthRow(tx: Db, key: HealthKey): Promise<HealthRow | null> {
  const [row] = await tx.select().from(deskCredentialHealth).where(healthKeyWhere(key)).for("update");
  return row ?? null;
}

async function ensureLockedHealthRow(tx: Db, input: HealthIdentity): Promise<HealthRow> {
  await tx
    .insert(deskCredentialHealth)
    .values({
      id: newId("dch"),
      workspaceId: input.workspaceId,
      credentialKey: input.credentialKey,
      credentialId: input.credentialId,
      credentialFingerprint: input.credentialFingerprint,
    })
    .onConflictDoNothing({ target: [deskCredentialHealth.workspaceId, deskCredentialHealth.credentialKey] });
  const locked = await lockHealthRow(tx, input);
  if (!locked) throw new Error("Failed to lock desk credential health");
  return locked;
}

const healthyState = () => ({
  state: "healthy" as const,
  openedAt: null,
  cooldownUntil: null,
  probeToken: null,
  probeLeaseUntil: null,
  consecutiveFailures: 0,
  lastErrorCode: null,
  lastErrorStatus: null,
  incidentId: null,
  incidentNotifiedAt: null,
  recoveredAt: sql`clock_timestamp()`,
  updatedAt: clockNow,
});

const notifiedIncidentOf = (row: HealthRow): string | null =>
  row.state !== "healthy" && row.incidentNotifiedAt !== null ? row.incidentId : null;

async function resetForRotationInTx(
  tx: Db,
  locked: HealthRow,
  identity: Pick<HealthIdentity, "credentialId" | "credentialFingerprint">,
): Promise<{ incidentId: string } | null> {
  const incidentId = notifiedIncidentOf(locked);
  await tx
    .update(deskCredentialHealth)
    .set({
      ...healthyState(),
      credentialId: identity.credentialId,
      credentialFingerprint: identity.credentialFingerprint,
    })
    .where(eq(deskCredentialHealth.id, locked.id));
  await wakeWaitingProviderTurnsInTx(tx, locked.workspaceId);
  return incidentId ? { incidentId } : null;
}

export type CredentialAcquisition =
  | {
      kind: "proceed";
      mode: "healthy";
      probeToken: null;
      rotatedRecovery: { incidentId: string } | null;
    }
  | {
      kind: "proceed";
      mode: "half_open_probe";
      probeToken: string;
      incidentId: string | null;
      rotatedRecovery: null;
    }
  | {
      kind: "blocked";
      state: "open" | "half_open";
      retryAfterMs: number;
      incidentId: string | null;
      needsIncidentNotification: boolean;
      lastErrorCode: string | null;
      lastErrorStatus: number | null;
    };

export async function acquireCredentialExecution(
  db: Db,
  input: HealthIdentity,
): Promise<CredentialAcquisition> {
  return db.transaction(async (rawTx): Promise<CredentialAcquisition> => {
    const tx = rawTx as unknown as Db;
    const locked = await ensureLockedHealthRow(tx, input);
    if (locked.credentialFingerprint !== input.credentialFingerprint) {
      const rotatedRecovery = await resetForRotationInTx(tx, locked, input);
      return { kind: "proceed", mode: "healthy", probeToken: null, rotatedRecovery };
    }
    if (locked.state === "healthy")
      return { kind: "proceed", mode: "healthy", probeToken: null, rotatedRecovery: null };

    const gate =
      locked.state === "open" ? deskCredentialHealth.cooldownUntil : deskCredentialHealth.probeLeaseUntil;
    const [clock] = await tx
      .select({
        elapsed: sql<boolean>`(${gate} is null or ${gate} <= clock_timestamp())`,
        remainingMs: sql<number>`coalesce(greatest(0, ceil(extract(epoch from (${gate} - clock_timestamp())) * 1000)), 0)::int`,
      })
      .from(deskCredentialHealth)
      .where(eq(deskCredentialHealth.id, locked.id));
    if (!clock?.elapsed)
      return {
        kind: "blocked",
        state: locked.state,
        retryAfterMs: Number(clock?.remainingMs ?? 0),
        incidentId: locked.incidentId,
        needsIncidentNotification: locked.incidentNotifiedAt === null,
        lastErrorCode: locked.lastErrorCode,
        lastErrorStatus: locked.lastErrorStatus,
      };

    const probeToken = newId("dcp");
    await tx
      .update(deskCredentialHealth)
      .set({
        state: "half_open",
        probeToken,
        probeLeaseUntil: afterClock(activeLimits.probeLeaseMs),
        updatedAt: clockNow,
      })
      .where(eq(deskCredentialHealth.id, locked.id));
    return {
      kind: "proceed",
      mode: "half_open_probe",
      probeToken,
      incidentId: locked.incidentId,
      rotatedRecovery: null,
    };
  });
}

export async function releaseCredentialProbe(
  db: Db,
  input: HealthKey & { probeToken: string },
): Promise<void> {
  await db
    .update(deskCredentialHealth)
    .set({
      state: "open",
      probeToken: null,
      probeLeaseUntil: null,
      cooldownUntil: sql`clock_timestamp()`,
      updatedAt: clockNow,
    })
    .where(
      and(
        healthKeyWhere(input),
        eq(deskCredentialHealth.state, "half_open"),
        eq(deskCredentialHealth.probeToken, input.probeToken),
      ),
    );
}

export type CredentialSuccessResult = { recovered: boolean; incidentId: string | null };

export async function recordCredentialSuccess(
  db: Db,
  input: HealthKey & { credentialFingerprint: string; probeToken: string | null },
): Promise<CredentialSuccessResult> {
  const { probeToken, credentialFingerprint } = input;
  if (probeToken !== null) {
    const recovered = await db.transaction(async (rawTx): Promise<CredentialSuccessResult | null> => {
      const tx = rawTx as unknown as Db;
      const locked = await lockHealthRow(tx, input);
      if (locked?.state !== "half_open" || locked.probeToken !== probeToken) return null;
      if (locked.credentialFingerprint !== credentialFingerprint) return null;
      await tx.update(deskCredentialHealth).set(healthyState()).where(eq(deskCredentialHealth.id, locked.id));
      await wakeWaitingProviderTurnsInTx(tx, input.workspaceId);
      return { recovered: true, incidentId: notifiedIncidentOf(locked) };
    });
    if (recovered) return recovered;
  }
  await db
    .update(deskCredentialHealth)
    .set({ consecutiveFailures: 0, lastErrorCode: null, lastErrorStatus: null, updatedAt: clockNow })
    .where(
      and(
        healthKeyWhere(input),
        eq(deskCredentialHealth.credentialFingerprint, credentialFingerprint),
        eq(deskCredentialHealth.state, "healthy"),
        gt(deskCredentialHealth.consecutiveFailures, 0),
      ),
    );
  return { recovered: false, incidentId: null };
}

export interface CredentialFailureResult {
  opened: boolean;
  shouldNotifyIncident: boolean;
  incidentId: string | null;
  retryAfterMs: number;
}

export async function recordCredentialFailure(
  db: Db,
  input: HealthIdentity & {
    errorCode: string;
    errorStatus: number | null;
    immediateOpen: boolean;
    probeToken: string | null;
  },
): Promise<CredentialFailureResult> {
  return db.transaction(async (rawTx): Promise<CredentialFailureResult> => {
    const tx = rawTx as unknown as Db;
    const locked = await ensureLockedHealthRow(tx, input);
    const notOpened = { opened: false, shouldNotifyIncident: false, incidentId: null, retryAfterMs: 0 };
    if (locked.credentialFingerprint !== input.credentialFingerprint) return notOpened;
    const cooldownMs = input.immediateOpen ? activeLimits.authCooldownMs : activeLimits.providerCooldownMs;
    const failure = {
      consecutiveFailures: locked.consecutiveFailures + 1,
      lastErrorCode: input.errorCode,
      lastErrorStatus: input.errorStatus,
      updatedAt: clockNow,
    };
    const where = eq(deskCredentialHealth.id, locked.id);

    if (locked.state === "healthy") {
      if (!input.immediateOpen && failure.consecutiveFailures < activeLimits.failureThreshold) {
        await tx.update(deskCredentialHealth).set(failure).where(where);
        return notOpened;
      }
      const incidentId = newId("dci");
      await tx
        .update(deskCredentialHealth)
        .set({
          ...failure,
          state: "open",
          credentialId: input.credentialId,
          openedAt: sql`clock_timestamp()`,
          cooldownUntil: afterClock(cooldownMs),
          incidentId,
          incidentNotifiedAt: null,
        })
        .where(where);
      return { opened: true, shouldNotifyIncident: true, incidentId, retryAfterMs: cooldownMs };
    }

    const opened = { opened: true, incidentId: locked.incidentId, retryAfterMs: cooldownMs };
    const halfOpen = locked.state === "half_open";
    if (halfOpen && input.probeToken && locked.probeToken !== input.probeToken)
      return { ...opened, shouldNotifyIncident: false };
    const cooldownUntil = halfOpen
      ? afterClock(cooldownMs)
      : sql`greatest(coalesce(${deskCredentialHealth.cooldownUntil}, clock_timestamp()), ${afterClock(cooldownMs)})`;
    await tx
      .update(deskCredentialHealth)
      .set({ ...failure, state: "open", probeToken: null, probeLeaseUntil: null, cooldownUntil })
      .where(where);
    return { ...opened, shouldNotifyIncident: locked.incidentNotifiedAt === null };
  });
}

interface CredentialAlertInput extends HealthKey {
  credentialId?: string | null;
  incidentId: string;
  label: string;
  sectorId?: string | null;
  summary?: string | null;
}

export async function emitCredentialIncidentAlertOnce(
  deps: AppDeps,
  input: CredentialAlertInput & { errorCode?: string | null; errorStatus?: number | null },
): Promise<boolean> {
  const sameIncident = and(healthKeyWhere(input), eq(deskCredentialHealth.incidentId, input.incidentId));
  const [claimed] = await deps.db
    .update(deskCredentialHealth)
    .set({ incidentNotifiedAt: sql`clock_timestamp()`, updatedAt: clockNow })
    .where(and(sameIncident, isNull(deskCredentialHealth.incidentNotifiedAt)))
    .returning({ incidentId: deskCredentialHealth.incidentId });
  if (!claimed) return false;
  try {
    await notifyDeskProviderIncident(deps, input);
    const [live] = await deps.db
      .select({ state: deskCredentialHealth.state })
      .from(deskCredentialHealth)
      .where(healthKeyWhere(input));
    if (live?.state === "healthy")
      await closeNotifications(deps, input.workspaceId, `desk_provider_incident:${input.credentialKey}`);
    return true;
  } catch (err) {
    log.warn("desk.provider_incident_notify_failed", { incidentId: input.incidentId, err });
    await deps.db
      .update(deskCredentialHealth)
      .set({ incidentNotifiedAt: null, updatedAt: clockNow })
      .where(sameIncident)
      .catch((resetErr) =>
        log.warn("desk.provider_incident_reset_failed", { incidentId: input.incidentId, err: resetErr }),
      );
    return false;
  }
}

export async function emitCredentialRecoveredAlert(
  deps: AppDeps,
  input: CredentialAlertInput,
): Promise<void> {
  try {
    await notifyDeskProviderRecovered(deps, input);
  } catch (err) {
    log.warn("desk.provider_recovered_notify_failed", { incidentId: input.incidentId, err });
  }
}

export async function invalidateCredentialHealthOnRotation(
  deps: AppDeps,
  workspaceId: string,
  credentialId: string,
): Promise<boolean> {
  const credentialKey = `cred:${credentialId}`;
  const reset = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const locked = await lockHealthRow(tx, { workspaceId, credentialKey });
    if (!locked) return null;
    const [row] = await tx
      .select()
      .from(credentials)
      .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, credentialId)));
    if (!row || row.revokedAt !== null) return null;
    const credentialFingerprint = computeCredentialFingerprint({ kind: "credential", row });
    if (locked.credentialFingerprint === credentialFingerprint) return null;
    const recovery = await resetForRotationInTx(tx, locked, { credentialId, credentialFingerprint });
    return { label: row.label, recovery };
  });
  if (!reset) return false;
  if (reset.recovery)
    await emitCredentialRecoveredAlert(deps, {
      workspaceId,
      credentialKey,
      credentialId,
      incidentId: reset.recovery.incidentId,
      label: reset.label,
    });
  nudgeDeskBridgeTurns(deps);
  return true;
}

export async function onCredentialRotatedOrRevoked(deps: AppDeps, credentialId: string): Promise<void> {
  const [row] = await deps.db
    .select({ workspaceId: credentials.workspaceId, revokedAt: credentials.revokedAt })
    .from(credentials)
    .where(eq(credentials.id, credentialId));
  if (!row || row.revokedAt !== null) return;
  await invalidateCredentialHealthOnRotation(deps, row.workspaceId, credentialId);
}

type RunInput = Parameters<typeof runDeskTurn>[0];
type BatchMessages = Parameters<typeof buildDeskTurnBatch>[2];
type BatchReplies = Parameters<typeof buildDeskTurnBatch>[3];

export type DeskRunResult = Pick<DeskTurnResult, "outcome" | "leadFields" | "stopReason" | "toolCalls"> & {
  usage?: DeskTurnResult["usage"];
};

export interface DeskTurnExecutionInput {
  bridge: BridgeRow;
  sector: SectorRow;
  snap: Snapshot;
  batch: BatchMessages;
  replyToByMessage: BatchReplies;
  history: readonly DeskHistoryEntry[];
  stage: FunnelStage;
  localSignal: AbortSignal;
  timeoutSignal: AbortSignal;
  turnSignal: AbortSignal;
  onCandidate?: (model: DeskModel | null, credentialId: string | null) => void;
}

export type DeskTurnExecution =
  | {
      kind: "ok";
      result: DeskRunResult;
      model: DeskModel;
      credentialId: string | null;
      processIds: ReadonlyMap<string, string>;
    }
  | {
      kind: "provider_blocked";
      errorCode: string;
      retryAfterMs: number;
      credentialId: string | null;
      model: DeskModel | null;
      err: unknown;
    }
  | { kind: "model_unavailable"; error: string; credentialId: string | null };

async function loadRunInputs(deps: AppDeps, input: DeskTurnExecutionInput) {
  const { bridge, snap } = input;
  const [ws] = await deps.db
    .select({ timezone: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.id, snap.workspaceId));
  const tools = await deskToolsetFor(deps, bridge, snap);
  const run: Pick<RunInput, "tools" | "history" | "batch" | "stage" | "known" | "turnContext" | "signal"> = {
    tools: tools.toolset,
    history: input.history,
    batch: await buildDeskTurnBatch(deps, snap.workspaceId, input.batch, input.replyToByMessage),
    stage: input.stage,
    known: await deskKnownLeadFields(deps.db, snap),
    turnContext: buildDeskTurnContext(deps.now(), bridge.deskConfig, ws?.timezone),
    signal: input.turnSignal,
  };
  return { run, processIds: tools.processIds };
}

async function runCandidate(
  deps: AppDeps,
  input: DeskTurnExecutionInput,
  model: DeskModel,
  run: Awaited<ReturnType<typeof loadRunInputs>>["run"],
): Promise<{ result: DeskRunResult; providerAnswered: boolean }> {
  const { bridge, sector, snap } = input;
  let prefix: RunInput["prefix"];
  try {
    prefix = await compileDeskPrefix(deps, {
      workspaceId: snap.workspaceId,
      sector,
      persona: bridge.outboundPersona ?? null,
      limit: resolveDeskPrefixLimit(model, bridge.deskConfig),
    });
  } catch (err) {
    if (!(err instanceof PrefixTooLargeError)) throw err;
    const outcome = prefixTooLargeOutcome(err, {
      bridgeId: bridge.id,
      sectorId: sector.id,
      conversationId: snap.conversationId,
      model: model.model,
    });
    return { result: { outcome, leadFields: {} } as DeskRunResult, providerAnswered: false };
  }
  const result = await runDeskTurn({
    ...run,
    provider: model.provider,
    model: model.model,
    prefix,
    reserve: deskReserveStep(deps, snap, model),
    supportsVision: modelSupportsVision(model.model, model.provider.kind),
  });
  return { result, providerAnswered: result.steps > 0 };
}

export async function executeDeskTurnWithHealthAndFallback(
  deps: AppDeps,
  input: DeskTurnExecutionInput,
): Promise<DeskTurnExecution> {
  const { bridge, sector, snap, localSignal, timeoutSignal, turnSignal } = input;
  const candidates = await resolveDeskModelCandidates(deps, bridge, sector);
  const primaryCredentialId = candidates[0]?.credentialId ?? null;
  let runInputs: Awaited<ReturnType<typeof loadRunInputs>> | null = null;
  const state: {
    blocked?: { errorCode: string; retryAfterMs: number };
    transient?: { err: unknown; model: DeskModel; credentialId: string | null };
  } = {};
  let lastResolveError: string | null = null;
  let lastModel: DeskModel | null = null;
  let lastErr: unknown = null;

  const trackBlocked = (errorCode: string, retryAfterMs: number) => {
    const soonest = Math.min(state.blocked?.retryAfterMs ?? retryAfterMs, retryAfterMs);
    state.blocked = { errorCode, retryAfterMs: soonest };
  };

  for (const [index, cand] of candidates.entries()) {
    if (timeoutSignal.aborted && !localSignal.aborted) throw new Error("Desk turn timed out");
    turnSignal.throwIfAborted();
    const identity = { ...cand, workspaceId: snap.workspaceId, sectorId: sector.id };
    const gate = await acquireCredentialExecution(deps.db, identity);
    if (gate.kind === "blocked") {
      if (gate.needsIncidentNotification && gate.incidentId)
        await emitCredentialIncidentAlertOnce(deps, {
          ...identity,
          incidentId: gate.incidentId,
          errorCode: gate.lastErrorCode,
          errorStatus: gate.lastErrorStatus,
        });
      trackBlocked(gate.lastErrorCode ?? "provider_unavailable", gate.retryAfterMs);
      continue;
    }
    if (gate.rotatedRecovery && cand.usable) {
      await emitCredentialRecoveredAlert(deps, { ...identity, incidentId: gate.rotatedRecovery.incidentId });
      nudgeDeskBridgeTurns(deps);
    }
    const { probeToken } = gate;
    const warn = (err: unknown) => log.warn("desk.provider_health_failed", { key: cand.credentialKey, err });
    const releaseProbe = async () => {
      if (probeToken) await releaseCredentialProbe(deps.db, { ...identity, probeToken }).catch(warn);
    };
    const recordFailure = async (failure: Omit<CredentialHealthClassification, "affectsHealth">) => {
      const res = await recordCredentialFailure(deps.db, { ...identity, ...failure, probeToken });
      if (res.shouldNotifyIncident && res.incidentId)
        await emitCredentialIncidentAlertOnce(deps, { ...identity, ...failure, incidentId: res.incidentId });
      return res;
    };

    let model: DeskModel | null = null;
    let ran: Awaited<ReturnType<typeof runCandidate>>;
    let processIds: ReadonlyMap<string, string>;
    let started = false;
    input.onCandidate?.(null, cand.credentialId);
    try {
      const resolved = await deskRuntimePortsOf(deps).model.resolve({
        workspaceId: snap.workspaceId,
        sectorId: snap.sectorId,
        model: cand.model,
        ...(cand.explicitCredentialId !== undefined ? { credentialId: cand.explicitCredentialId } : {}),
      });
      if ("error" in resolved) {
        lastResolveError = resolved.error;
        if (resolved.error !== "no_credential" && cand.usable) {
          await releaseProbe();
          continue;
        }
        const errorCode = "no_credential";
        const res = await recordFailure({ errorCode, errorStatus: 401, immediateOpen: true });
        if (res.opened) trackBlocked(errorCode, res.retryAfterMs);
        continue;
      }
      model = resolved;
      lastModel = resolved;
      input.onCandidate?.(resolved, cand.credentialId);
      runInputs ??= await raceWithTimeout(loadRunInputs(deps, input), timeoutSignal);
      processIds = runInputs.processIds;
      started = true;
      ran = await raceWithTimeout(runCandidate(deps, input, resolved, runInputs.run), timeoutSignal);
    } catch (err) {
      const classified = classifyCredentialHealthError(err, timeoutSignal.aborted && !localSignal.aborted);
      const neutral = isGrantRevokedError(err) || localSignal.aborted || !classified.affectsHealth;
      if (!model || !started || neutral) {
        await releaseProbe();
        throw err;
      }
      lastErr = err;
      const { affectsHealth: _, ...failure } = classified;
      const res = await recordFailure(failure);
      const hasNext = index < candidates.length - 1 && !turnSignal.aborted;
      if (res.opened) trackBlocked(failure.errorCode, res.retryAfterMs);
      else if (hasNext) state.transient = { err, model, credentialId: cand.credentialId };
      else throw err;
      if (!hasNext) break;
      log.warn("desk.model_fallback", { bridgeId: bridge.id, errorCode: failure.errorCode });
      continue;
    }

    if (!ran.providerAnswered) await releaseProbe();
    else {
      const success = await recordCredentialSuccess(deps.db, { ...identity, probeToken }).catch((err) => {
        warn(err);
        return { recovered: false, incidentId: null };
      });
      if (success.recovered) {
        if (success.incidentId)
          await emitCredentialRecoveredAlert(deps, { ...identity, incidentId: success.incidentId });
        nudgeDeskBridgeTurns(deps);
      }
    }
    return { kind: "ok", result: ran.result, model, credentialId: cand.credentialId, processIds };
  }

  const { blocked, transient } = state;
  if (blocked)
    return {
      kind: "provider_blocked",
      errorCode: blocked.errorCode,
      retryAfterMs: Math.min(blocked.retryAfterMs, transient ? computeTransientBackoffMs(1) : Infinity),
      credentialId: primaryCredentialId,
      model: lastModel,
      err: lastErr,
    };
  if (transient) {
    input.onCandidate?.(transient.model, transient.credentialId);
    throw transient.err;
  }
  return {
    kind: "model_unavailable",
    error: lastResolveError ?? "no_credential",
    credentialId: primaryCredentialId,
  };
}
