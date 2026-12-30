import {
  DEFAULT_STEPS,
  type DeskHistoryEntry,
  type DeskToolCallSummary,
  type DeskTurnResult,
  deskTurnErrorTelemetry,
  type FunnelStage,
  PrefixTooLargeError,
  runDeskTurn,
} from "@vanr/desk-runtime";
import { schema } from "@vanr/engine/db";
import { addUsage, billedUsage, emptyUsage, type Usage } from "@vanr/engine/models/types";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { AppDeps } from "../context";
import {
  compileDeskPrefix,
  type DeskModel,
  deskModelOf,
  deskReserveStep,
  deskRuntimePortsOf,
  deskToolsetFor,
  isGrantRevokedError,
  type Snapshot,
} from "../integrations/desk-compiler";
import { buildDeskTurnBatch, modelSupportsVision } from "../integrations/desk-inbound-media";
import { log } from "../logger";
import {
  buildDeskTurnContext,
  prefixTooLargeOutcome,
  resolveDeskPrefixLimit,
  withDeskIntentsInKnown,
} from "./context";
import { detectRepeatedQuestion, formatDeskFactsContext, loadConversationDeskFacts } from "./facts";
import {
  acquireCredentialExecution,
  type CredentialHealthClassification,
  classifyCredentialHealthError,
  computeCredentialFingerprint,
  deliverCredentialIncidentAlert,
  emitCredentialIncidentAlertOnce,
  emitCredentialRecoveredAlert,
  PLATFORM_LABEL,
  recordCredentialFailure,
  recordCredentialSuccess,
  releaseCredentialProbe,
  WORKSPACE_PRIMARY_CREDENTIAL_KEY,
  WORKSPACE_PRIMARY_LABEL,
} from "./health";
import { loadActiveDeskIntentProcessIds, loadConversationDeskIntents } from "./intents";
import { usageCostUsd } from "./turn-errors";
import { raceWithTimeout } from "./turn-lifecycle";
import { nudgeDeskBridgeTurns } from "./turn-worker";
import { computeTransientBackoffMs, getDeskTurnLimits } from "./turns";

const { credentials, deskCredentialHealth, workspaces } = schema;

type BridgeRow = typeof schema.externalBridges.$inferSelect;
type SectorRow = typeof schema.sectors.$inferSelect;
type CredentialRow = typeof credentials.$inferSelect;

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
  const revokedPrimary =
    primaryId === null
      ? (
          await deps.db
            .select({ credentialFingerprint: deskCredentialHealth.credentialFingerprint })
            .from(deskCredentialHealth)
            .where(
              and(
                eq(deskCredentialHealth.workspaceId, bridge.workspaceId),
                eq(deskCredentialHealth.credentialKey, WORKSPACE_PRIMARY_CREDENTIAL_KEY),
                ne(deskCredentialHealth.state, "healthy"),
                eq(deskCredentialHealth.lastErrorCode, "no_credential"),
              ),
            )
            .limit(1)
        )[0]
      : undefined;

  const binding = (id: string | null) => {
    if (!id) {
      if (revokedPrimary) {
        return {
          credentialId: null,
          credentialKey: WORKSPACE_PRIMARY_CREDENTIAL_KEY,
          credentialFingerprint: revokedPrimary.credentialFingerprint,
          label: WORKSPACE_PRIMARY_LABEL,
          usable: false,
        };
      }
      return {
        credentialId: null,
        credentialKey: `platform:${deps.config.model.provider}`,
        credentialFingerprint: computeCredentialFingerprint({ kind: "platform", config: deps.config }),
        label: PLATFORM_LABEL,
        usable: true,
      };
    }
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

type RunInput = Parameters<typeof runDeskTurn>[0];
type BatchMessages = Parameters<typeof buildDeskTurnBatch>[2];
type BatchReplies = Parameters<typeof buildDeskTurnBatch>[3];

export type DeskRunResult = Pick<
  DeskTurnResult,
  "outcome" | "leadFields" | "stopReason" | "toolCalls" | "consult" | "repeatedQuestion" | "rewriteError"
> & {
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
  turnDeadlineAtMs?: number;
  onCandidate?: (model: DeskModel | null, credentialId: string | null) => void;
}

export interface DeskFallbackTelemetry {
  usage?: Usage;
  toolCalls: readonly DeskToolCallSummary[];
  costUsd: number;
}

const fallbackTelemetryMap = new WeakMap<object, DeskFallbackTelemetry>();

export function deskFallbackTelemetry(err: unknown): DeskFallbackTelemetry | null {
  return err !== null && typeof err === "object" ? (fallbackTelemetryMap.get(err) ?? null) : null;
}

export type DeskTurnExecution =
  | {
      kind: "ok";
      result: DeskRunResult;
      model: DeskModel;
      credentialId: string | null;
      processIds: ReadonlyMap<string, string>;
      costUsd: number;
    }
  | {
      kind: "provider_blocked";
      errorCode: string;
      retryAfterMs: number;
      credentialId: string | null;
      model: DeskModel | null;
      err: unknown;
      blockedKeys: string[];
      usage?: Usage;
      toolCalls: DeskToolCallSummary[];
      costUsd: number;
    }
  | { kind: "model_unavailable"; error: string; credentialId: string | null };

async function loadRunInputs(deps: AppDeps, input: DeskTurnExecutionInput) {
  const { bridge, snap } = input;
  const [ws] = await deps.db
    .select({ timezone: workspaces.timezone })
    .from(workspaces)
    .where(eq(workspaces.id, snap.workspaceId));
  const [recentIntents, activeProcessIds, facts] = await Promise.all([
    loadConversationDeskIntents(deps.db, snap.workspaceId, snap.conversationId, 5, snap.sectorId),
    loadActiveDeskIntentProcessIds(deps.db, snap.workspaceId, snap.conversationId, snap.sectorId),
    loadConversationDeskFacts(deps.db, snap.workspaceId, snap.conversationId),
  ]);
  const lastOutboundText =
    [...input.history].reverse().find((entry) => entry.from === "support")?.text ?? null;
  const factsContext = formatDeskFactsContext(facts);
  const tools = await deskToolsetFor(deps, bridge, snap, { activeProcessIds });
  const run: Pick<
    RunInput,
    | "tools"
    | "history"
    | "batch"
    | "stage"
    | "known"
    | "factsContext"
    | "checkReply"
    | "turnContext"
    | "signal"
  > = {
    tools: tools.toolset,
    history: input.history,
    batch: await buildDeskTurnBatch(deps, snap.workspaceId, input.batch, input.replyToByMessage),
    stage: input.stage,
    known: withDeskIntentsInKnown(facts.leadFields, recentIntents),
    ...(factsContext ? { factsContext } : {}),
    checkReply: (replyText, ctx) =>
      detectRepeatedQuestion({
        replyText,
        facts,
        newlySavedLeadFields: ctx.newlySavedLeadFields,
        lastOutboundText,
      }),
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
  maxSteps: number,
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
  const turnTimeoutMs = Math.max(10, Math.trunc(getDeskTurnLimits().turnTimeoutMs));
  const rewriteReserveMs = Math.min(2_000, Math.max(150, Math.floor(turnTimeoutMs * 0.25)));
  const result = await runDeskTurn({
    ...run,
    provider: model.provider,
    model: model.model,
    prefix,
    reserve: deskReserveStep(deps, snap, model),
    supportsVision: modelSupportsVision(model.model, model.provider.kind),
    rewriteTimeoutMs: Math.min(15_000, Math.max(1, Math.floor(turnTimeoutMs / 4))),
    rewriteDeadlineAtMs: input.turnDeadlineAtMs,
    rewriteReserveMs,
    maxSteps,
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
    blocked?: { errorCode: string; retryAfterMs: number; keys: Set<string> };
    transient?: { err: unknown; model: DeskModel; credentialId: string | null };
  } = {};
  let lastResolveError: string | null = null;
  let lastModel: DeskModel | null = null;
  let lastErr: unknown = null;
  let lastAttemptedCredentialId: string | null = primaryCredentialId;
  let hasAttempted = false;
  let remainingSteps = DEFAULT_STEPS;
  let cumulativeUsage: Usage | undefined;
  let cumulativeCostUsd = 0;
  const cumulativeToolCalls: DeskToolCallSummary[] = [];

  const recordTelemetry = (
    candidateModel: DeskModel,
    usage?: Usage,
    calls?: readonly DeskToolCallSummary[],
  ) => {
    if (usage) {
      cumulativeUsage = addUsage(cumulativeUsage ?? emptyUsage(), usage);
      cumulativeCostUsd += usageCostUsd(candidateModel, usage, deps.now());
    }
    if (calls?.length) cumulativeToolCalls.push(...calls);
  };
  const attachFallbackTelemetry = (err: unknown) => {
    if (
      err !== null &&
      typeof err === "object" &&
      (cumulativeUsage || cumulativeToolCalls.length > 0 || cumulativeCostUsd > 0)
    ) {
      fallbackTelemetryMap.set(err, {
        ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
        toolCalls: [...cumulativeToolCalls],
        costUsd: cumulativeCostUsd,
      });
    }
  };
  const trackBlocked = (credentialKey: string, errorCode: string, retryAfterMs: number) => {
    const soonest = Math.min(state.blocked?.retryAfterMs ?? retryAfterMs, retryAfterMs);
    const keys = state.blocked?.keys ?? new Set<string>();
    keys.add(credentialKey);
    state.blocked = { errorCode, retryAfterMs: soonest, keys };
  };

  for (const [index, cand] of candidates.entries()) {
    if (timeoutSignal.aborted && !localSignal.aborted) throw new Error("Desk turn timed out");
    turnSignal.throwIfAborted();
    if (remainingSteps <= 0) break;
    const identity = { ...cand, workspaceId: snap.workspaceId, sectorId: sector.id };
    const gate = await acquireCredentialExecution(deps.db, { ...identity, config: deps.config });
    if (gate.kind === "blocked") {
      if (!hasAttempted) lastAttemptedCredentialId = cand.credentialId;
      if (gate.needsIncidentNotification && gate.incidentId)
        await emitCredentialIncidentAlertOnce(deps, {
          ...identity,
          incidentId: gate.incidentId,
          errorCode: gate.lastErrorCode,
          errorStatus: gate.lastErrorStatus,
        });
      trackBlocked(cand.credentialKey, gate.lastErrorCode ?? "provider_unavailable", gate.retryAfterMs);
      continue;
    }
    const activeIdentity = {
      ...identity,
      credentialId: gate.credentialId,
      credentialFingerprint: gate.credentialFingerprint,
    };
    if (gate.rotatedRecovery && cand.usable) {
      await emitCredentialRecoveredAlert(deps, {
        ...activeIdentity,
        incidentId: gate.rotatedRecovery.incidentId,
      });
      nudgeDeskBridgeTurns(deps);
    }
    const { probeToken } = gate;
    const warn = (err: unknown) => log.warn("desk.provider_health_failed", { key: cand.credentialKey, err });
    const releaseProbe = async () => {
      if (probeToken) await releaseCredentialProbe(deps.db, { ...activeIdentity, probeToken }).catch(warn);
    };
    const recordFailure = async (failure: Omit<CredentialHealthClassification, "affectsHealth">) => {
      const res = await recordCredentialFailure(deps.db, {
        ...activeIdentity,
        ...failure,
        probeToken,
        config: deps.config,
      });
      if (res.incidentEventQueued && res.incidentId) {
        await deliverCredentialIncidentAlert(deps, {
          ...activeIdentity,
          ...failure,
          incidentId: res.incidentId,
        });
      } else if (res.shouldNotifyIncident && res.incidentId) {
        await emitCredentialIncidentAlertOnce(deps, {
          ...activeIdentity,
          ...failure,
          incidentId: res.incidentId,
        });
      }
      return res;
    };

    let model: DeskModel | null = null;
    let ran: Awaited<ReturnType<typeof runCandidate>>;
    let processIds: ReadonlyMap<string, string>;
    let started = false;
    input.onCandidate?.(null, cand.credentialId);
    try {
      const inheritsWorkspacePrimary =
        cand.explicitCredentialId === undefined && (sector.executionProfile.credentialId ?? null) === null;
      const expectedWorkspacePrimaryId = cand.credentialKey.startsWith("cred:")
        ? cand.credentialKey.slice(5)
        : null;
      const resolved = await deskRuntimePortsOf(deps).model.resolve({
        workspaceId: snap.workspaceId,
        sectorId: snap.sectorId,
        model: cand.model,
        ...(cand.explicitCredentialId !== undefined ? { credentialId: cand.explicitCredentialId } : {}),
        ...(inheritsWorkspacePrimary ? { expectedWorkspacePrimaryId } : {}),
      });
      if ("error" in resolved) {
        lastResolveError = resolved.error;
        if (resolved.error === "credential_changed") {
          await releaseProbe();
          return {
            kind: "provider_blocked",
            errorCode: "credential_changed",
            retryAfterMs: 0,
            credentialId: lastAttemptedCredentialId,
            model: lastModel,
            err: lastErr,
            blockedKeys: [],
            ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
            toolCalls: [...cumulativeToolCalls],
            costUsd: cumulativeCostUsd,
          };
        }
        if (resolved.error !== "no_credential" && cand.usable) {
          await releaseProbe();
          continue;
        }
        hasAttempted = true;
        lastAttemptedCredentialId = cand.credentialId;
        const errorCode = "no_credential";
        const res = await recordFailure({ errorCode, errorStatus: 401, immediateOpen: true });
        if (res.opened) trackBlocked(cand.credentialKey, errorCode, res.retryAfterMs);
        continue;
      }
      model = resolved;
      lastModel = resolved;
      hasAttempted = true;
      lastAttemptedCredentialId = cand.credentialId;
      input.onCandidate?.(resolved, cand.credentialId);
      runInputs ??= await raceWithTimeout(loadRunInputs(deps, input), timeoutSignal);
      processIds = runInputs.processIds;
      started = true;
      ran = await raceWithTimeout(
        runCandidate(deps, input, resolved, runInputs.run, remainingSteps),
        timeoutSignal,
      );
    } catch (err) {
      const classified = classifyCredentialHealthError(err, timeoutSignal.aborted && !localSignal.aborted);
      const neutral = isGrantRevokedError(err) || localSignal.aborted || !classified.affectsHealth;
      if (!model || !started || neutral) {
        if (model && started) {
          const telemetry = deskTurnErrorTelemetry(err);
          recordTelemetry(model, telemetry?.usage ?? billedUsage(err), telemetry?.toolCalls);
        }
        await releaseProbe();
        attachFallbackTelemetry(err);
        throw err;
      }
      const telemetry = deskTurnErrorTelemetry(err);
      recordTelemetry(model, telemetry?.usage ?? billedUsage(err), telemetry?.toolCalls);
      const toolCount = telemetry?.toolCalls.length ?? 0;
      remainingSteps -= toolCount > 0 ? toolCount + 1 : 1;
      lastErr = err;
      const { affectsHealth: _, ...failure } = classified;
      const res = await recordFailure(failure);
      const hasNext = index < candidates.length - 1 && !turnSignal.aborted && remainingSteps > 0;
      if (res.opened) trackBlocked(cand.credentialKey, failure.errorCode, res.retryAfterMs);
      else if (hasNext) state.transient = { err, model, credentialId: cand.credentialId };
      else {
        attachFallbackTelemetry(err);
        throw err;
      }
      if (!hasNext) break;
      log.warn("desk.model_fallback", { bridgeId: bridge.id, errorCode: failure.errorCode });
      continue;
    }

    const recordSuccess = async () => {
      const success = await recordCredentialSuccess(deps.db, {
        ...activeIdentity,
        probeToken,
        config: deps.config,
      }).catch((err) => {
        warn(err);
        return { recovered: false, incidentId: null };
      });
      if (success.recovered) {
        if (success.incidentId)
          await emitCredentialRecoveredAlert(deps, { ...activeIdentity, incidentId: success.incidentId });
        nudgeDeskBridgeTurns(deps);
      }
    };
    if (ran.result.rewriteError !== undefined) {
      const classified = classifyCredentialHealthError(ran.result.rewriteError, false);
      if (classified.affectsHealth) {
        const { affectsHealth: _, ...failure } = classified;
        await recordFailure(failure).catch(warn);
      } else await recordSuccess();
    } else if (!ran.providerAnswered) await releaseProbe();
    else await recordSuccess();
    recordTelemetry(model, ran.result.usage, ran.result.toolCalls);
    return {
      kind: "ok",
      result: {
        ...ran.result,
        ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
        toolCalls: [...cumulativeToolCalls],
      },
      model,
      credentialId: cand.credentialId,
      processIds,
      costUsd: cumulativeCostUsd,
    };
  }

  const { blocked, transient } = state;
  if (blocked)
    return {
      kind: "provider_blocked",
      errorCode: blocked.errorCode,
      retryAfterMs: Math.min(blocked.retryAfterMs, transient ? computeTransientBackoffMs(1) : Infinity),
      credentialId: lastAttemptedCredentialId,
      model: lastModel,
      err: lastErr,
      blockedKeys: [...blocked.keys],
      ...(cumulativeUsage ? { usage: cumulativeUsage } : {}),
      toolCalls: [...cumulativeToolCalls],
      costUsd: cumulativeCostUsd,
    };
  if (transient) {
    input.onCandidate?.(transient.model, transient.credentialId);
    attachFallbackTelemetry(transient.err);
    throw transient.err;
  }
  return {
    kind: "model_unavailable",
    error: lastResolveError ?? "no_credential",
    credentialId: lastAttemptedCredentialId,
  };
}
