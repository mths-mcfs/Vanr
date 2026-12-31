import { type CredentialProvider, can } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { advisorPairOk, DEFAULT_MODEL, findModel, utilityModel } from "@vanr/engine/models/catalog";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { lockPrincipal, principalOf } from "./agents";
import type { AppDeps, WorkspaceMember } from "./context";
import {
  clearWorkspacePrimaryRevokedInTx,
  emitCredentialRecoveredAlert,
  WORKSPACE_PRIMARY_CREDENTIAL_KEY,
  WORKSPACE_PRIMARY_LABEL,
} from "./desk/health";
import { nudgeDeskBridgeTurns } from "./desk/turn-worker";
import {
  type AnsweringTarget,
  answeringTarget,
  credentialResolutionOf,
  holdWorkspaceKeys,
  platformKeyAvailable,
} from "./models";
import { listEligibleAccountsForPurpose } from "./runners/ai-accounts";
import { executorProblem } from "./runners/plans";

const { agents, credentials, workspaces } = schema;

export type WorkspaceReadinessIssue =
  | "no_credential"
  | "no_primary_credential"
  | "incompatible_principal_model";

export type WorkspaceAiRouteKind = "api_key" | "platform" | "harness" | "test" | "none";

export interface WorkspaceAiRouteCheck {
  hasHarnessRoute?: (workspaceId: string) => Promise<boolean> | boolean;
}

export interface WorkspaceReadiness {
  mailProvider: "file" | "resend" | null;
  aiReady: boolean;
  hasActiveCredential: boolean | null;
  hasPrimaryCredential: boolean | null;
  principalModelCompatible: boolean;
  issue: WorkspaceReadinessIssue | null;
}

export interface WorkspaceReadinessDetail extends WorkspaceReadiness {
  aiRouteKind: WorkspaceAiRouteKind;
}

export function defaultModelForTarget(target: AnsweringTarget): string {
  if (target.kind === "custom") return target.models[0]?.id ?? DEFAULT_MODEL;
  if (target.kind === "native") return utilityModel(target.provider, DEFAULT_MODEL);
  return DEFAULT_MODEL;
}

export function modelRunsOnTarget(target: AnsweringTarget, model: string): boolean {
  if (target.kind === "any") return findModel(model) !== null;
  if (target.kind === "custom") return target.models.some((m) => m.id === model);
  if (target.kind === "native") return findModel(model)?.provider === target.provider;
  return false;
}

function targetForCredential(cred: typeof credentials.$inferSelect): AnsweringTarget | null {
  if (cred.revokedAt) return null;
  if (cred.provider === "custom") {
    const models = cred.extra.customModels ?? [];
    if (!cred.extra.baseUrl?.trim() || models.length === 0) return null;
    return { kind: "custom", credential: cred, models };
  }
  return { kind: "native", provider: cred.provider };
}

export async function alignPrincipalModelInTx(
  tx: Db,
  workspaceId: string,
  cred: typeof credentials.$inferSelect,
  now: Date,
): Promise<boolean> {
  const target = targetForCredential(cred);
  if (!target) return false;
  const [principal] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isPrimary, true), isNull(agents.archivedAt)))
    .for("update");
  if (!principal || principal.credentialId !== null || principal.harnessKind !== "model") return false;
  const nextModel = modelRunsOnTarget(target, principal.model)
    ? principal.model
    : defaultModelForTarget(target);
  const supportsAdvisor = target.kind === "native" && target.provider === "anthropic";
  const nextAdvisorModel =
    principal.advisorModel && (!supportsAdvisor || !advisorPairOk(nextModel, principal.advisorModel))
      ? null
      : principal.advisorModel;
  if (nextModel === principal.model && nextAdvisorModel === principal.advisorModel) return false;
  await tx
    .update(agents)
    .set({ model: nextModel, advisorModel: nextAdvisorModel, updatedAt: now })
    .where(and(eq(agents.id, principal.id), isNull(agents.archivedAt)));
  return true;
}

export async function createCredentialAndPromote(
  deps: AppDeps,
  input: {
    workspaceId: string;
    userId: string;
    label: string;
    provider: CredentialProvider;
    secret: string;
    keyPreview: string;
    extra: schema.CredentialExtra;
  },
): Promise<typeof credentials.$inferSelect> {
  const { created, recoveredPrimary } = await deps.db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    await holdWorkspaceKeys(tx, input.workspaceId, "no key update");
    await lockPrincipal(tx, input.workspaceId);
    const [row] = await tx
      .insert(credentials)
      .values({
        id: newId("cred"),
        workspaceId: input.workspaceId,
        label: input.label,
        provider: input.provider,
        secret: input.secret,
        keyPreview: input.keyPreview,
        extra: input.extra,
        createdBy: input.userId,
      })
      .returning();
    if (!row) throw new Error("credential insert returned nothing");
    const [ws] = await tx
      .select({ primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, input.workspaceId));
    const active = await tx
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.workspaceId, input.workspaceId), isNull(credentials.revokedAt)));
    const hasActivePrimary =
      ws?.primaryCredentialId != null && active.some((item) => item.id === ws.primaryCredentialId);
    const isFirstActive = active.length === 1 && active[0]?.id === row.id;
    let recovered: { incidentId: string } | null = null;
    if (!hasActivePrimary && isFirstActive) {
      await tx
        .update(workspaces)
        .set({ primaryCredentialId: row.id })
        .where(eq(workspaces.id, input.workspaceId));
      await alignPrincipalModelInTx(tx, input.workspaceId, row, deps.now());
      recovered = await clearWorkspacePrimaryRevokedInTx(tx, input.workspaceId);
    }
    return { created: row, recoveredPrimary: recovered };
  });
  if (recoveredPrimary) {
    await emitCredentialRecoveredAlert(deps, {
      workspaceId: input.workspaceId,
      credentialKey: WORKSPACE_PRIMARY_CREDENTIAL_KEY,
      credentialId: null,
      incidentId: recoveredPrimary.incidentId,
      label: WORKSPACE_PRIMARY_LABEL,
    });
    nudgeDeskBridgeTurns(deps);
  }
  return created;
}

export async function hasWorkspaceHarnessRoute(deps: AppDeps, workspaceId: string): Promise<boolean> {
  const eligible = await listEligibleAccountsForPurpose(deps.db, {
    workspaceId,
    purpose: "principal",
  });
  const candidates = eligible.filter(
    ({ account, grant }) =>
      account.kind === "runner_harness" &&
      account.sharing === "workspace" &&
      grant !== null &&
      account.runnerId !== null &&
      account.executor !== null &&
      deps.runners?.isOnline(account.runnerId) === true,
  );
  if (candidates.length === 0) return false;
  const runnerIds = [...new Set(candidates.map(({ account }) => account.runnerId as string))];
  const runnerRows = await deps.db
    .select()
    .from(schema.runners)
    .where(
      and(
        eq(schema.runners.workspaceId, workspaceId),
        inArray(schema.runners.id, runnerIds),
        isNull(schema.runners.revokedAt),
        isNull(schema.runners.removedAt),
      ),
    );
  const byId = new Map(runnerRows.map((row) => [row.id, row]));
  return candidates.some(({ account }) => {
    const runner = account.runnerId ? (byId.get(account.runnerId) ?? null) : null;
    if (!runner || runner.paused || !account.executor) return false;
    return (
      executorProblem(runner, account.executor, (feature) => deps.runners.has(runner.id, feature)) === null
    );
  });
}

export async function resolveWorkspaceReadiness(
  deps: AppDeps,
  me: WorkspaceMember,
  opts?: WorkspaceAiRouteCheck,
): Promise<WorkspaceReadinessDetail> {
  const { workspaceId } = me;
  const principal = await principalOf(deps.db, workspaceId);
  const [ws] = await deps.db
    .select({ primaryCredentialId: workspaces.primaryCredentialId })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const active = await deps.db
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.workspaceId, workspaceId), isNull(credentials.revokedAt)));
  const activeCredentialExists = active.length > 0;
  const primaryCredentialActive =
    ws?.primaryCredentialId != null && active.some((item) => item.id === ws.primaryCredentialId);
  const payer = { workspaceId, credentialId: principal?.credentialId ?? null };
  const resolution = await credentialResolutionOf(deps.db, payer);
  const forcedFake = deps.config.model.provider === "fake" && deps.config.model.forced;
  const blocked =
    !forcedFake &&
    ((resolution.effectiveId !== null && (!resolution.cred || resolution.cred.revokedAt !== null)) ||
      (!resolution.effectiveId && resolution.primaryRevoked && platformKeyAvailable(deps)));
  const target: AnsweringTarget = blocked ? { kind: "none" } : await answeringTarget(deps, payer);
  const principalOnModel = !principal || principal.harnessKind === "model";
  const checkHarnessRoute = opts?.hasHarnessRoute ?? ((wsId: string) => hasWorkspaceHarnessRoute(deps, wsId));
  const harnessRouteReady =
    principalOnModel &&
    target.kind === "none" &&
    payer.credentialId === null &&
    Boolean(await checkHarnessRoute(workspaceId));
  const customMatchesUnderAny =
    target.kind === "any" &&
    principal !== null &&
    resolution.cred !== undefined &&
    resolution.cred.revokedAt === null &&
    resolution.cred.provider === "custom" &&
    (resolution.cred.extra.customModels ?? []).some((item) => item.id === principal.model);
  const principalModelCompatible =
    !principalOnModel || !principal || harnessRouteReady
      ? true
      : target.kind !== "none" && (modelRunsOnTarget(target, principal.model) || customMatchesUnderAny);
  const canManageCredentials = can(me.role, "manage_credentials");
  let rawIssue: WorkspaceReadinessIssue | null = null;
  if (principalOnModel && !harnessRouteReady) {
    if (target.kind === "none") {
      rawIssue =
        !payer.credentialId && activeCredentialExists && !primaryCredentialActive
          ? "no_primary_credential"
          : "no_credential";
    } else if (!principalModelCompatible) {
      rawIssue = "incompatible_principal_model";
    }
  }
  const issue: WorkspaceReadinessIssue | null =
    rawIssue === "no_primary_credential" && !canManageCredentials ? "no_credential" : rawIssue;
  const aiRouteKind: WorkspaceAiRouteKind = !principalOnModel
    ? "harness"
    : forcedFake || target.kind === "any"
      ? "test"
      : target.kind !== "none"
        ? resolution.cred && resolution.cred.revokedAt === null
          ? "api_key"
          : platformKeyAvailable(deps)
            ? "platform"
            : "test"
        : harnessRouteReady
          ? "harness"
          : "none";
  return {
    mailProvider: can(me.role, "configure") ? deps.config.mail.provider : null,
    aiReady: issue === null,
    hasActiveCredential: canManageCredentials ? activeCredentialExists : null,
    hasPrimaryCredential: canManageCredentials ? primaryCredentialActive : null,
    principalModelCompatible,
    issue,
    aiRouteKind,
  };
}

export async function workspaceReadiness(
  deps: AppDeps,
  me: WorkspaceMember,
  opts?: WorkspaceAiRouteCheck,
): Promise<WorkspaceReadiness> {
  const { aiRouteKind: _aiRouteKind, ...readiness } = await resolveWorkspaceReadiness(deps, me, opts);
  return readiness;
}
