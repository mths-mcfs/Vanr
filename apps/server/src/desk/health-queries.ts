import { createHash } from "node:crypto";
import { type Db, insertDomainEvent, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { ModelError } from "@vanr/engine/models/types";
import { and, eq, gt, ne, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { WORKSPACE_PRIMARY_CREDENTIAL_KEY } from "../models";
import { DESK_PROVIDER_INCIDENT, DESK_PROVIDER_RECOVERED, notifyDeskProviderRecovered } from "./notify";
import { afterClock } from "./turns";

const { credentials, deskCredentialHealth, deskTurns, externalBridges, sectors, workspaces } = schema;

type CredentialRow = typeof credentials.$inferSelect;
export type HealthKey = { workspaceId: string; credentialKey: string };
export interface HealthIdentity extends HealthKey {
  credentialId: string | null;
  credentialFingerprint: string;
}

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

let testLimitsOverride: DeskCredentialHealthLimits | null = null;

export function resolveDeskCredentialHealthLimits(
  config?: Pick<AppDeps["config"], "desk">,
): Readonly<DeskCredentialHealthLimits> {
  if (testLimitsOverride) return testLimitsOverride;
  return config?.desk?.credentialHealth ?? DEFAULT_LIMITS;
}

export function getDeskCredentialHealthLimits(): Readonly<DeskCredentialHealthLimits> {
  return resolveDeskCredentialHealthLimits();
}

export function configureDeskCredentialHealthForTest(override?: Partial<DeskCredentialHealthLimits>): void {
  testLimitsOverride = override ? { ...DEFAULT_LIMITS, ...override } : null;
}

export const clockNow = sql`clock_timestamp()`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const PLATFORM_LABEL = "Platform AI key";
export const WORKSPACE_PRIMARY_LABEL = "Workspace primary credential";

export const healthyState = () => ({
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

export async function wakeWaitingProviderTurnsInTx(
  tx: Db,
  workspaceId: string,
  credentialKey?: string,
): Promise<number> {
  const scopeSql = !credentialKey
    ? undefined
    : credentialKey.startsWith("cred:")
      ? (() => {
          const id = credentialKey.slice(5);
          return sql`(
            exists (
              select 1 from ${sectors}
              where ${sectors.workspaceId} = ${deskTurns.workspaceId}
                and ${sectors.id} = ${deskTurns.sectorId}
                and (
                  ${sectors.executionProfile}->>'credentialId' = ${id}
                  or (
                    ${sectors.executionProfile}->>'credentialId' is null
                    and exists (
                      select 1 from ${workspaces}
                      where ${workspaces.id} = ${deskTurns.workspaceId}
                        and ${workspaces.primaryCredentialId} = ${id}
                    )
                  )
                )
            )
            or exists (
              select 1 from ${externalBridges}
              where ${externalBridges.workspaceId} = ${deskTurns.workspaceId}
                and ${externalBridges.id} = ${deskTurns.bridgeId}
                and jsonb_typeof(${externalBridges.deskConfig}->'fallbackModels') = 'array'
                and exists (
                  select 1 from jsonb_array_elements(${externalBridges.deskConfig}->'fallbackModels') fb
                  where fb->>'credentialId' = ${id}
                )
            )
          )`;
        })()
      : credentialKey === WORKSPACE_PRIMARY_CREDENTIAL_KEY || credentialKey.startsWith("platform:")
        ? sql`exists (
            select 1 from ${sectors}
            where ${sectors.workspaceId} = ${deskTurns.workspaceId}
              and ${sectors.id} = ${deskTurns.sectorId}
              and ${sectors.executionProfile}->>'credentialId' is null
          )`
        : undefined;

  const woken = await tx
    .update(deskTurns)
    .set({ availableAt: sql`clock_timestamp()`, updatedAt: clockNow })
    .where(
      and(
        eq(deskTurns.workspaceId, workspaceId),
        eq(deskTurns.status, "waiting_provider"),
        gt(deskTurns.availableAt, sql`clock_timestamp()`),
        scopeSql,
      ),
    )
    .returning({ id: deskTurns.id });
  return woken.length;
}

export async function resolveCredentialLabelInTx(
  tx: Db,
  workspaceId: string,
  credentialKey: string,
  credentialId: string | null,
): Promise<string> {
  if (credentialKey === WORKSPACE_PRIMARY_CREDENTIAL_KEY) return WORKSPACE_PRIMARY_LABEL;
  if (credentialKey.startsWith("platform:")) return PLATFORM_LABEL;
  if (credentialId) {
    const [row] = await tx
      .select({ label: credentials.label })
      .from(credentials)
      .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, credentialId)));
    if (row) return row.label;
  }
  return credentialKey.startsWith("cred:") ? credentialKey.slice(5) : credentialKey;
}

export async function insertIncidentEventInTx(
  tx: Db,
  input: {
    workspaceId: string;
    credentialKey: string;
    credentialId?: string | null;
    incidentId: string;
    label: string;
    sectorId?: string | null;
    summary?: string | null;
    errorCode?: string | null;
    errorStatus?: number | null;
  },
): Promise<void> {
  await insertDomainEvent(tx, {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId ?? null,
    type: DESK_PROVIDER_INCIDENT,
    subjectKind: "desk_credential",
    subjectId: input.credentialKey,
    actor: null,
    untrusted: false,
    source: "desk:health",
    dedupeKey: `desk_provider_incident:${input.credentialKey}:${input.incidentId}`,
    payload: {
      credentialKey: input.credentialKey,
      credentialId: input.credentialId ?? null,
      incidentId: input.incidentId,
      label: input.label,
      sectorId: input.sectorId ?? null,
      summary: input.summary ?? null,
      errorCode: input.errorCode ?? null,
      errorStatus: input.errorStatus ?? null,
    },
  });
}

export async function insertRecoveredEventInTx(
  tx: Db,
  input: {
    workspaceId: string;
    credentialKey: string;
    credentialId: string | null;
    incidentId: string;
    label: string;
    sectorId?: string | null;
    summary?: string | null;
  },
): Promise<void> {
  await insertDomainEvent(tx, {
    workspaceId: input.workspaceId,
    sectorId: input.sectorId ?? null,
    type: DESK_PROVIDER_RECOVERED,
    subjectKind: "desk_credential",
    subjectId: input.credentialKey,
    actor: null,
    untrusted: false,
    source: "desk:health",
    dedupeKey: `desk_provider_recovered:${input.credentialKey}:${input.incidentId}`,
    payload: {
      credentialKey: input.credentialKey,
      credentialId: input.credentialId,
      incidentId: input.incidentId,
      label: input.label,
      sectorId: input.sectorId ?? null,
      summary: input.summary ?? null,
    },
  });
}

export async function revalidateAuthoritativeCredentialInTx(
  tx: Db,
  input: HealthIdentity & { configModel?: AppDeps["config"]["model"]; label?: string },
): Promise<{ usable: boolean; credentialId: string | null; credentialFingerprint: string; label: string }> {
  const { workspaceId, credentialKey } = input;
  if (credentialKey.startsWith("cred:")) {
    const id = credentialKey.slice(5);
    const [row] = await tx
      .select()
      .from(credentials)
      .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, id)));
    return {
      usable: row !== undefined && row.revokedAt === null,
      credentialId: row?.id ?? null,
      credentialFingerprint: computeCredentialFingerprint(
        row ? { kind: "credential", row } : { kind: "missing", credentialId: id },
      ),
      label: row?.label ?? input.label ?? id,
    };
  }
  if (credentialKey === WORKSPACE_PRIMARY_CREDENTIAL_KEY) {
    const [row] = await tx
      .select({ primaryCredentialId: workspaces.primaryCredentialId, credential: credentials })
      .from(workspaces)
      .leftJoin(
        credentials,
        and(eq(credentials.workspaceId, workspaces.id), eq(credentials.id, workspaces.primaryCredentialId)),
      )
      .where(eq(workspaces.id, workspaceId));
    if (row?.primaryCredentialId && row.credential && row.credential.revokedAt === null) {
      return {
        usable: true,
        credentialId: row.credential.id,
        credentialFingerprint: computeCredentialFingerprint({ kind: "credential", row: row.credential }),
        label: row.credential.label,
      };
    }
    return {
      usable: false,
      credentialId: null,
      credentialFingerprint: input.credentialFingerprint,
      label: WORKSPACE_PRIMARY_LABEL,
    };
  }
  if (credentialKey.startsWith("platform:") && input.configModel) {
    return {
      usable: input.configModel.provider !== "workspace_only",
      credentialId: null,
      credentialFingerprint: computeCredentialFingerprint({
        kind: "platform",
        config: { model: input.configModel },
      }),
      label: PLATFORM_LABEL,
    };
  }
  return {
    usable: true,
    credentialId: input.credentialId,
    credentialFingerprint: input.credentialFingerprint,
    label: input.label ?? PLATFORM_LABEL,
  };
}

export async function markWorkspacePrimaryRevokedInTx(
  tx: Db,
  workspaceId: string,
  credentialId: string,
  config?: Pick<AppDeps["config"], "desk">,
): Promise<void> {
  const limits = resolveDeskCredentialHealthLimits(config);
  const next = {
    credentialId: null,
    credentialFingerprint: sha256(`workspace-primary-revoked:${credentialId}`),
    state: "open" as const,
    openedAt: sql`clock_timestamp()`,
    cooldownUntil: afterClock(limits.authCooldownMs),
    incidentId: newId("dci"),
    incidentNotifiedAt: null,
    lastErrorCode: "no_credential",
    lastErrorStatus: 401,
    consecutiveFailures: 1,
    probeToken: null,
    probeLeaseUntil: null,
    recoveredAt: null,
    updatedAt: clockNow,
  };
  await tx
    .insert(deskCredentialHealth)
    .values({ id: newId("dch"), workspaceId, credentialKey: WORKSPACE_PRIMARY_CREDENTIAL_KEY, ...next })
    .onConflictDoUpdate({
      target: [deskCredentialHealth.workspaceId, deskCredentialHealth.credentialKey],
      set: next,
    });
}

export async function readGateClockInTx(
  tx: Db,
  id: string,
  gate: typeof deskCredentialHealth.cooldownUntil | typeof deskCredentialHealth.probeLeaseUntil,
): Promise<{ elapsed: boolean; remainingMs: number }> {
  const [clock] = await tx
    .select({
      elapsed: sql<boolean>`(${gate} is null or ${gate} <= clock_timestamp())`,
      remainingMs: sql<number>`coalesce(greatest(0, ceil(extract(epoch from (${gate} - clock_timestamp())) * 1000)), 0)::int`,
    })
    .from(deskCredentialHealth)
    .where(eq(deskCredentialHealth.id, id));
  return { elapsed: Boolean(clock?.elapsed), remainingMs: Number(clock?.remainingMs ?? 0) };
}

export interface CredentialAlertInput extends HealthKey {
  credentialId?: string | null;
  incidentId: string;
  label: string;
  sectorId?: string | null;
  summary?: string | null;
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

export type CredentialAcquisition =
  | {
      kind: "proceed";
      mode: "healthy";
      probeToken: null;
      rotatedRecovery: { incidentId: string } | null;
      credentialId: string | null;
      credentialFingerprint: string;
    }
  | {
      kind: "proceed";
      mode: "half_open_probe";
      probeToken: string;
      incidentId: string | null;
      rotatedRecovery: null;
      credentialId: string | null;
      credentialFingerprint: string;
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

export type CredentialSuccessResult = { recovered: boolean; incidentId: string | null };

export interface CredentialFailureResult {
  opened: boolean;
  shouldNotifyIncident: boolean;
  incidentEventQueued: boolean;
  incidentId: string | null;
  retryAfterMs: number;
}

export async function clearWorkspacePrimaryRevokedInTx(
  tx: Db,
  workspaceId: string,
): Promise<{ incidentId: string } | null> {
  const [existing] = await tx
    .select({
      id: deskCredentialHealth.id,
      state: deskCredentialHealth.state,
      incidentId: deskCredentialHealth.incidentId,
    })
    .from(deskCredentialHealth)
    .where(
      and(
        eq(deskCredentialHealth.workspaceId, workspaceId),
        eq(deskCredentialHealth.credentialKey, WORKSPACE_PRIMARY_CREDENTIAL_KEY),
      ),
    );
  if (!existing || existing.state === "healthy") return null;
  const [cleared] = await tx
    .update(deskCredentialHealth)
    .set(healthyState())
    .where(and(eq(deskCredentialHealth.id, existing.id), ne(deskCredentialHealth.state, "healthy")))
    .returning({ id: deskCredentialHealth.id });
  if (!cleared) return null;
  await wakeWaitingProviderTurnsInTx(tx, workspaceId, WORKSPACE_PRIMARY_CREDENTIAL_KEY);
  if (!existing.incidentId) return null;
  await insertRecoveredEventInTx(tx, {
    workspaceId,
    credentialKey: WORKSPACE_PRIMARY_CREDENTIAL_KEY,
    credentialId: null,
    incidentId: existing.incidentId,
    label: WORKSPACE_PRIMARY_LABEL,
  });
  return { incidentId: existing.incidentId };
}
