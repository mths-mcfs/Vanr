import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";
import { WORKSPACE_PRIMARY_CREDENTIAL_KEY } from "../models";
import {
  type CredentialAcquisition,
  type CredentialFailureResult,
  type CredentialSuccessResult,
  clockNow,
  computeCredentialFingerprint,
  emitCredentialRecoveredAlert,
  type HealthIdentity,
  type HealthKey,
  healthyState,
  insertIncidentEventInTx,
  insertRecoveredEventInTx,
  readGateClockInTx,
  resolveCredentialLabelInTx,
  resolveDeskCredentialHealthLimits,
  revalidateAuthoritativeCredentialInTx,
  wakeWaitingProviderTurnsInTx,
} from "./health-queries";
import {
  closeDeskProviderIncidentNotifications,
  DESK_PROVIDER_INCIDENT,
  DESK_PROVIDER_RECOVERED,
  notifyDeskProviderIncident,
} from "./notify";
import { nudgeDeskBridgeTurns } from "./turn-worker";
import { afterClock } from "./turns";

export * from "./health-exec";
export * from "./health-queries";
export { DESK_PROVIDER_INCIDENT, DESK_PROVIDER_RECOVERED, WORKSPACE_PRIMARY_CREDENTIAL_KEY };

const { credentials, deskCredentialHealth } = schema;
type HealthRow = typeof deskCredentialHealth.$inferSelect;

const healthKeyWhere = (key: HealthKey) =>
  and(
    eq(deskCredentialHealth.workspaceId, key.workspaceId),
    eq(deskCredentialHealth.credentialKey, key.credentialKey),
  );

async function lockHealthRow(tx: Db, key: HealthKey): Promise<HealthRow | null> {
  const [row] = await tx.select().from(deskCredentialHealth).where(healthKeyWhere(key)).for("update");
  return row ?? null;
}

async function existingCredentialIdInTx(
  tx: Db,
  workspaceId: string,
  credentialId: string | null,
): Promise<string | null> {
  if (!credentialId) return null;
  const [row] = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, credentialId)))
    .for("key share");
  return row?.id ?? null;
}

async function ensureLockedHealthRow(
  tx: Db,
  input: HealthIdentity,
  checkedCredentialId?: string | null,
): Promise<HealthRow> {
  const safeCredentialId =
    checkedCredentialId !== undefined
      ? checkedCredentialId
      : await existingCredentialIdInTx(tx, input.workspaceId, input.credentialId);
  await tx
    .insert(deskCredentialHealth)
    .values({
      id: newId("dch"),
      workspaceId: input.workspaceId,
      credentialKey: input.credentialKey,
      credentialId: safeCredentialId,
      credentialFingerprint: input.credentialFingerprint,
    })
    .onConflictDoNothing({ target: [deskCredentialHealth.workspaceId, deskCredentialHealth.credentialKey] });
  const locked = await lockHealthRow(tx, input);
  if (!locked) throw new Error("Failed to lock desk credential health");
  return locked;
}

const notifiedIncidentOf = (row: HealthRow): string | null =>
  row.state !== "healthy" && row.incidentNotifiedAt !== null ? row.incidentId : null;

async function resetForRotationInTx(
  tx: Db,
  locked: HealthRow,
  identity: Pick<HealthIdentity, "credentialId" | "credentialFingerprint"> & { label?: string },
  sectorId?: string | null,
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
  await wakeWaitingProviderTurnsInTx(tx, locked.workspaceId, locked.credentialKey);
  if (!incidentId) return null;
  await insertRecoveredEventInTx(tx, {
    workspaceId: locked.workspaceId,
    credentialKey: locked.credentialKey,
    credentialId: identity.credentialId,
    incidentId,
    label:
      identity.label ??
      (await resolveCredentialLabelInTx(tx, locked.workspaceId, locked.credentialKey, identity.credentialId)),
    sectorId: sectorId ?? null,
  });
  return { incidentId };
}

export async function acquireCredentialExecution(
  db: Db,
  input: HealthIdentity & {
    label?: string;
    sectorId?: string | null;
    config?: Pick<AppDeps["config"], "desk" | "model">;
  },
): Promise<CredentialAcquisition> {
  const limits = resolveDeskCredentialHealthLimits(input.config);
  return db.transaction(async (rawTx): Promise<CredentialAcquisition> => {
    const tx = rawTx as unknown as Db;
    const locked = await ensureLockedHealthRow(tx, input);
    const auth = await revalidateAuthoritativeCredentialInTx(tx, {
      ...input,
      configModel: input.config?.model,
    });
    if (auth.usable && locked.credentialFingerprint !== auth.credentialFingerprint) {
      const rotatedRecovery = await resetForRotationInTx(tx, locked, auth, input.sectorId ?? null);
      return {
        kind: "proceed",
        mode: "healthy",
        probeToken: null,
        rotatedRecovery,
        credentialId: auth.credentialId,
        credentialFingerprint: auth.credentialFingerprint,
      };
    }
    const blockedOf = (state: "open" | "half_open", retryAfterMs: number): CredentialAcquisition => ({
      kind: "blocked",
      state,
      retryAfterMs,
      incidentId: locked.incidentId,
      needsIncidentNotification: locked.incidentNotifiedAt === null,
      lastErrorCode: locked.lastErrorCode,
      lastErrorStatus: locked.lastErrorStatus,
    });
    if (!auth.usable) {
      if (
        locked.credentialFingerprint !== auth.credentialFingerprint ||
        locked.credentialId !== auth.credentialId
      ) {
        await tx
          .update(deskCredentialHealth)
          .set({
            credentialId: auth.credentialId,
            credentialFingerprint: auth.credentialFingerprint,
            updatedAt: clockNow,
          })
          .where(eq(deskCredentialHealth.id, locked.id));
      }
      if (locked.state === "healthy")
        return {
          kind: "proceed",
          mode: "healthy",
          probeToken: null,
          rotatedRecovery: null,
          credentialId: auth.credentialId,
          credentialFingerprint: auth.credentialFingerprint,
        };
      const gate =
        locked.state === "open" ? deskCredentialHealth.cooldownUntil : deskCredentialHealth.probeLeaseUntil;
      const clock = await readGateClockInTx(tx, locked.id, gate);
      return blockedOf(locked.state, clock.remainingMs > 0 ? clock.remainingMs : limits.authCooldownMs);
    }
    if (locked.state === "healthy")
      return {
        kind: "proceed",
        mode: "healthy",
        probeToken: null,
        rotatedRecovery: null,
        credentialId: auth.credentialId,
        credentialFingerprint: auth.credentialFingerprint,
      };
    const gate =
      locked.state === "open" ? deskCredentialHealth.cooldownUntil : deskCredentialHealth.probeLeaseUntil;
    const clock = await readGateClockInTx(tx, locked.id, gate);
    if (!clock.elapsed) return blockedOf(locked.state, clock.remainingMs);
    const probeToken = newId("dcp");
    await tx
      .update(deskCredentialHealth)
      .set({
        state: "half_open",
        probeToken,
        probeLeaseUntil: afterClock(limits.probeLeaseMs),
        updatedAt: clockNow,
      })
      .where(eq(deskCredentialHealth.id, locked.id));
    return {
      kind: "proceed",
      mode: "half_open_probe",
      probeToken,
      incidentId: locked.incidentId,
      rotatedRecovery: null,
      credentialId: auth.credentialId,
      credentialFingerprint: auth.credentialFingerprint,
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

export async function recordCredentialSuccess(
  db: Db,
  input: HealthKey & {
    credentialFingerprint: string;
    probeToken: string | null;
    label?: string;
    sectorId?: string | null;
    summary?: string | null;
    config?: Pick<AppDeps["config"], "desk" | "model">;
  },
): Promise<CredentialSuccessResult> {
  const { probeToken, credentialFingerprint } = input;
  if (probeToken !== null) {
    return db.transaction(async (rawTx): Promise<CredentialSuccessResult> => {
      const tx = rawTx as unknown as Db;
      const locked = await lockHealthRow(tx, input);
      if (!locked) return { recovered: false, incidentId: null };
      const lease = await readGateClockInTx(tx, locked.id, deskCredentialHealth.probeLeaseUntil);
      if (
        locked.state !== "half_open" ||
        locked.probeToken !== probeToken ||
        locked.credentialFingerprint !== credentialFingerprint ||
        lease.elapsed
      )
        return { recovered: false, incidentId: null };
      const auth = await revalidateAuthoritativeCredentialInTx(tx, {
        workspaceId: input.workspaceId,
        credentialKey: input.credentialKey,
        credentialId: locked.credentialId,
        credentialFingerprint: locked.credentialFingerprint,
        configModel: input.config?.model,
        label: input.label,
      });
      if (!auth.usable) {
        await tx
          .update(deskCredentialHealth)
          .set({
            state: "open",
            probeToken: null,
            probeLeaseUntil: null,
            credentialId: auth.credentialId,
            credentialFingerprint: auth.credentialFingerprint,
            lastErrorCode: "no_credential",
            lastErrorStatus: 401,
            updatedAt: clockNow,
          })
          .where(eq(deskCredentialHealth.id, locked.id));
        return { recovered: false, incidentId: null };
      }
      await tx.update(deskCredentialHealth).set(healthyState()).where(eq(deskCredentialHealth.id, locked.id));
      await wakeWaitingProviderTurnsInTx(tx, input.workspaceId, input.credentialKey);
      const incidentId = notifiedIncidentOf(locked);
      if (incidentId) {
        await insertRecoveredEventInTx(tx, {
          workspaceId: input.workspaceId,
          credentialKey: input.credentialKey,
          credentialId: locked.credentialId,
          incidentId,
          label:
            input.label ??
            (await resolveCredentialLabelInTx(
              tx,
              input.workspaceId,
              input.credentialKey,
              locked.credentialId,
            )),
          sectorId: input.sectorId ?? null,
          summary: input.summary ?? null,
        });
      }
      return { recovered: true, incidentId };
    });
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

export async function recordCredentialFailure(
  db: Db,
  input: HealthIdentity & {
    errorCode: string;
    errorStatus: number | null;
    immediateOpen: boolean;
    probeToken: string | null;
    label?: string;
    sectorId?: string | null;
    summary?: string | null;
    config?: Pick<AppDeps["config"], "desk">;
  },
): Promise<CredentialFailureResult> {
  const limits = resolveDeskCredentialHealthLimits(input.config);
  return db.transaction(async (rawTx): Promise<CredentialFailureResult> => {
    const tx = rawTx as unknown as Db;
    const safeCredentialId = await existingCredentialIdInTx(tx, input.workspaceId, input.credentialId);
    const locked = await ensureLockedHealthRow(tx, input, safeCredentialId);
    const notOpened: CredentialFailureResult = {
      opened: false,
      shouldNotifyIncident: false,
      incidentEventQueued: false,
      incidentId: null,
      retryAfterMs: 0,
    };
    if (locked.credentialFingerprint !== input.credentialFingerprint) return notOpened;
    const cooldownMs = input.immediateOpen ? limits.authCooldownMs : limits.providerCooldownMs;
    if (input.probeToken !== null) {
      const lease = await readGateClockInTx(tx, locked.id, deskCredentialHealth.probeLeaseUntil);
      if (locked.state !== "half_open" || locked.probeToken !== input.probeToken || lease.elapsed) {
        return {
          opened: locked.state !== "healthy",
          shouldNotifyIncident: false,
          incidentEventQueued: false,
          incidentId: locked.incidentId,
          retryAfterMs: 0,
        };
      }
    } else if (locked.state === "half_open") {
      const lease = await readGateClockInTx(tx, locked.id, deskCredentialHealth.probeLeaseUntil);
      if (!lease.elapsed)
        return {
          opened: true,
          shouldNotifyIncident: false,
          incidentEventQueued: false,
          incidentId: locked.incidentId,
          retryAfterMs: lease.remainingMs,
        };
    }
    const failure = {
      consecutiveFailures: locked.consecutiveFailures + 1,
      lastErrorCode: input.errorCode,
      lastErrorStatus: input.errorStatus,
      updatedAt: clockNow,
    };
    const where = eq(deskCredentialHealth.id, locked.id);
    if (locked.state === "healthy") {
      if (!input.immediateOpen && failure.consecutiveFailures < limits.failureThreshold) {
        await tx.update(deskCredentialHealth).set(failure).where(where);
        return notOpened;
      }
      const incidentId = newId("dci");
      const queueAtomically = Boolean(input.label);
      await tx
        .update(deskCredentialHealth)
        .set({
          ...failure,
          state: "open",
          credentialId: safeCredentialId,
          openedAt: sql`clock_timestamp()`,
          cooldownUntil: afterClock(cooldownMs),
          incidentId,
          incidentNotifiedAt: queueAtomically ? sql`clock_timestamp()` : null,
        })
        .where(where);
      if (queueAtomically && input.label) {
        await insertIncidentEventInTx(tx, {
          workspaceId: input.workspaceId,
          credentialKey: input.credentialKey,
          credentialId: safeCredentialId,
          incidentId,
          label: input.label,
          sectorId: input.sectorId ?? null,
          summary: input.summary ?? null,
          errorCode: input.errorCode,
          errorStatus: input.errorStatus,
        });
      }
      return {
        opened: true,
        shouldNotifyIncident: true,
        incidentEventQueued: queueAtomically,
        incidentId,
        retryAfterMs: cooldownMs,
      };
    }
    const halfOpen = locked.state === "half_open";
    const cooldownUntil = halfOpen
      ? afterClock(cooldownMs)
      : sql`greatest(coalesce(${deskCredentialHealth.cooldownUntil}, clock_timestamp()), ${afterClock(cooldownMs)})`;
    await tx
      .update(deskCredentialHealth)
      .set({ ...failure, state: "open", probeToken: null, probeLeaseUntil: null, cooldownUntil })
      .where(where);
    return {
      opened: true,
      shouldNotifyIncident: locked.incidentNotifiedAt === null,
      incidentEventQueued: false,
      incidentId: locked.incidentId,
      retryAfterMs: cooldownMs,
    };
  });
}

export async function deliverCredentialIncidentAlert(
  deps: AppDeps,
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
  try {
    await notifyDeskProviderIncident(deps, input);
    const [live] = await deps.db
      .select({ state: deskCredentialHealth.state, incidentId: deskCredentialHealth.incidentId })
      .from(deskCredentialHealth)
      .where(healthKeyWhere(input));
    if (!live || live.state === "healthy" || live.incidentId !== input.incidentId)
      await closeDeskProviderIncidentNotifications(
        deps,
        input.workspaceId,
        input.credentialKey,
        input.incidentId,
      );
  } catch (err) {
    log.warn("desk.provider_incident_notify_failed", { incidentId: input.incidentId, err });
  }
}

export async function emitCredentialIncidentAlertOnce(
  deps: AppDeps,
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
): Promise<boolean> {
  const claimedIncident = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [claimed] = await tx
      .update(deskCredentialHealth)
      .set({ incidentNotifiedAt: sql`clock_timestamp()`, updatedAt: clockNow })
      .where(
        and(
          healthKeyWhere(input),
          eq(deskCredentialHealth.incidentId, input.incidentId),
          isNull(deskCredentialHealth.incidentNotifiedAt),
        ),
      )
      .returning({ incidentId: deskCredentialHealth.incidentId });
    if (!claimed) return null;
    await insertIncidentEventInTx(tx, input);
    return claimed.incidentId;
  });
  if (!claimedIncident) return false;
  await deliverCredentialIncidentAlert(deps, input);
  return true;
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
    const recovery = await resetForRotationInTx(
      tx,
      locked,
      { credentialId, credentialFingerprint, label: row.label },
      null,
    );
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
  if (!row || row.revokedAt !== null) {
    const credentialKey = `cred:${credentialId}`;
    const workspaceIds = row
      ? [row.workspaceId]
      : (
          await deps.db
            .select({ workspaceId: deskCredentialHealth.workspaceId })
            .from(deskCredentialHealth)
            .where(eq(deskCredentialHealth.credentialKey, credentialKey))
        ).map((r) => r.workspaceId);
    for (const workspaceId of workspaceIds) {
      await deps.db.transaction(async (rawTx) => {
        const tx = rawTx as unknown as Db;
        const locked = await lockHealthRow(tx, { workspaceId, credentialKey });
        if (!locked || locked.state !== "half_open") return;
        const [credRow] = await tx
          .select()
          .from(credentials)
          .where(and(eq(credentials.workspaceId, workspaceId), eq(credentials.id, credentialId)));
        if (credRow && credRow.revokedAt === null) return;
        await tx
          .update(deskCredentialHealth)
          .set({
            state: "open",
            probeToken: null,
            probeLeaseUntil: null,
            credentialId: credRow?.id ?? null,
            credentialFingerprint: computeCredentialFingerprint(
              credRow ? { kind: "credential", row: credRow } : { kind: "missing", credentialId },
            ),
            updatedAt: clockNow,
          })
          .where(eq(deskCredentialHealth.id, locked.id));
      });
    }
    return;
  }
  await invalidateCredentialHealthOnRotation(deps, row.workspaceId, credentialId);
}
