import type { ExecutionPurpose } from "@vanr/contract";
import { type BudgetScope, type UsageSource, utf8Bytes } from "@vanr/core/usage";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { DEFAULT_MODEL, utilityModelFor } from "@vanr/engine/models/catalog";
import type { ModelMessage, ModelProvider, ToolSpec, Usage } from "@vanr/engine/models/types";
import { eq } from "drizzle-orm";
import { workspaceBudgetScope } from "../agents";
import type {
  AgentModelTurnInput,
  CompleteInput,
  CompleteResult,
  ModelTurnInput,
  ModelTurnResult,
  SectorCompleteInput,
  SectorModelTurnInput,
} from "../context";
import { runWithLogContext } from "../log-context";
import { metrics } from "../metrics";
import { utilityPayer } from "../models";
import { isPrivateOwnerDm, PERSONAL_PLAN_TEXT, withPlanOwner } from "../runners/plans";
import { sectorIn, sectorStopped, sectorUses } from "../sectors";
import {
  budgetNotices,
  channelBudgetCheck,
  checkSectorPlanBudget,
  recordPlanCall,
  releasing,
  settleCall,
} from "./budget";
import {
  createInferenceService,
  type InferenceExecutionResult,
  type RemoteRunHarness,
} from "./inference-service";
import { remoteProvider } from "./remote-harness";
import {
  ask,
  BudgetExhausted,
  type CallPayer,
  type ProviderUnavailable,
  RunCanceled,
  type RuntimeHost,
  whatOf,
  workspaceOf,
} from "./state";

const { agents, channels, runs, workspaces } = schema;
const CONSULT_TIMEOUT_MS = 15 * 60_000;
const IMAGE_PROMPT_TOKENS = 5000;

const runCost = ({ inputTokens, cacheWriteTokens, cachedTokens, outputTokens }: Usage, costUsd: number) => ({
  inputTokens: inputTokens + cacheWriteTokens,
  cachedTokens,
  outputTokens,
  costUsd,
});

class BoundedResultError extends Error {
  constructor(readonly result: Extract<ModelTurnResult, { ok: false }>) {
    super(result.error);
  }
}

function unwrapCompletionResult(
  res: InferenceExecutionResult<ModelTurnResult>,
  signal?: AbortSignal,
  mapPersonalPlan = false,
): ModelTurnResult {
  if (res.ok) return res.value;
  if (res.error instanceof BoundedResultError) return res.error.result;
  if (res.canceled || signal?.aborted) return { ok: false, code: "canceled", error: "Canceled", costUsd: 0 };
  if (res.error instanceof BudgetExhausted) {
    return {
      ok: false,
      code: res.error.scope === "routine_run" ? "routine_budget" : "budget",
      scope: res.error.scope,
      error: res.error.message,
      costUsd: 0,
    };
  }
  if (mapPersonalPlan && res.errorCode === "harness.personal_plan") {
    return { ok: false, code: "personal_plan", error: res.errorMessage, costUsd: 0 };
  }
  return { ok: false, code: "failed", error: res.errorMessage, costUsd: 0 };
}

function toCompleteResult(res: ModelTurnResult): CompleteResult {
  if (res.ok) return { ok: true, text: res.text, runId: res.runId, costUsd: res.costUsd };
  return {
    ok: false,
    code: res.code === "canceled" ? "failed" : res.code,
    error: res.error,
    costUsd: res.costUsd,
    ...(res.scope ? { scope: res.scope } : {}),
  };
}

function promptBytesOf(system: string, prompt: string, images?: readonly unknown[]): number {
  return utf8Bytes(system) + utf8Bytes(prompt) + (images?.length ?? 0) * IMAGE_PROMPT_TOKENS;
}

const userMessages = (prompt: string, images?: CompleteInput["images"]): ModelMessage[] => [
  {
    role: "user",
    content: [
      ...(images ?? []).map((i) => ({ type: "image" as const, ...i })),
      { type: "text", text: prompt },
    ],
  },
];

export async function complete(host: RuntimeHost, input: CompleteInput): Promise<CompleteResult> {
  const promptBytes = promptBytesOf(input.system, input.prompt, input.images);
  const res = await runAgentTurn(
    host,
    { ...input, messages: userMessages(input.prompt, input.images), tools: [] },
    promptBytes,
  );
  return toCompleteResult(res);
}

export async function modelTurn(host: RuntimeHost, input: ModelTurnInput): Promise<ModelTurnResult> {
  return input.agent ? runAgentTurn(host, input) : runSectorTurn(host, input);
}

async function runAgentTurn(
  host: RuntimeHost,
  input: AgentModelTurnInput,
  promptBytesOverride?: number,
): Promise<ModelTurnResult> {
  return runWithLogContext(
    { workspaceId: input.agent.workspaceId, processRunId: input.processRunId },
    async () => {
      if (input.signal?.aborted) {
        return { ok: false, code: "canceled", error: "Canceled", costUsd: 0 };
      }
      const { db } = host.deps;
      const { agent } = input;
      const [current] = await db
        .select({ archivedAt: agents.archivedAt })
        .from(agents)
        .where(eq(agents.id, agent.id));
      if (!current || current.archivedAt)
        return { ok: false, code: "failed", error: `${agent.name} was archived`, costUsd: 0 };
      const planOwner = (await withPlanOwner(db, agent)).planOwnerUserId;
      if (planOwner !== null && planOwner !== input.initiatedBy)
        return {
          ok: false,
          code: "personal_plan",
          error: `${agent.name} ${PERSONAL_PLAN_TEXT}`,
          costUsd: 0,
        };
      const maxTokens = input.maxTokens ?? 4000;
      const channelId = input.channelId ?? null;
      const sectorChannel = channelId ?? input.sourceChannelId ?? null;
      const sectorRow = sectorChannel
        ? (
            await db
              .select({
                sectorId: channels.sectorId,
                kind: channels.kind,
                visibility: channels.visibility,
                dmKey: channels.dmKey,
              })
              .from(channels)
              .where(eq(channels.id, sectorChannel))
          )[0]
        : undefined;
      const sectorId =
        input.sectorId ??
        (!input.scopes?.some((s) => s.kind === "sector") ? (sectorRow?.sectorId ?? null) : null);
      const isPrivateDm =
        channelId !== null && sectorRow !== undefined
          ? isPrivateOwnerDm(sectorRow, agent.id, input.initiatedBy)
          : false;
      const purpose: ExecutionPurpose = agent.isPrimary
        ? "principal"
        : input.debateId
          ? "debate"
          : input.processRunId
            ? "process"
            : "utility";
      const inference = createInferenceService(host);
      const route = await inference.resolveRoute({
        workspaceId: agent.workspaceId,
        purpose,
        sectorId,
        actorUserId: input.initiatedBy,
        mode: "completion",
        isPrivateDm,
        agent,
        preferredModel: input.model ?? null,
        allowPaidFallback: agent.harnessKind !== "model" ? agent.harnessFallback : false,
      });
      const common = {
        system: input.system,
        messages: input.messages,
        maxTokens,
        scopes: input.scopes,
        channelId,
        sectorId,
        sourceChannelId: input.sourceChannelId ?? null,
        debateId: input.debateId ?? null,
        processRunId: input.processRunId ?? null,
        assignmentId: input.assignmentId ?? null,
        initiatedBy: input.initiatedBy,
        source: input.source,
        what: input.what,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      };
      const res = await inference.complete<ModelTurnResult>({
        workspaceId: agent.workspaceId,
        route,
        actorUserId: input.initiatedBy,
        agent,
        processRunId: input.processRunId ?? null,
        isPrivateDm,
        signal: input.signal,
        runLane: async (resolved) => {
          if (resolved.remote) {
            return executeHarnessCompletion(host, {
              ...common,
              payer: { agent },
              remote: resolved.remote,
              handle: agent.handle,
              inferenceOnly: agent.isPrimary,
            });
          }
          const effort = resolved.lane.effort ?? undefined;
          const provider = resolved.credentialId
            ? await host.opts.providerFor({
                workspaceId: agent.workspaceId,
                credentialId: resolved.credentialId,
                model: input.model ?? agent.model,
                ...(effort ? { effort } : {}),
              })
            : await host.opts.providerFor({
                ...(input.model ? await utilityPayer(db, agent) : agent),
                ...(effort ? { effort } : {}),
              });
          if ("error" in provider) {
            throw new BoundedResultError({ ok: false, code: "failed", error: provider.error, costUsd: 0 });
          }
          const model = input.model ? utilityModelFor(provider, input.model) : agent.model;
          const out = await executeBoundedTurn(host, {
            ...common,
            payer: { agent },
            label: agent.name,
            provider,
            model,
            tools: input.tools ?? [],
            promptBytes: promptBytesOverride,
          });
          if (!out.ok) throw new BoundedResultError(out);
          return out;
        },
      });
      return unwrapCompletionResult(res, input.signal, true);
    },
  );
}

export async function completeForSector(
  host: RuntimeHost,
  input: SectorCompleteInput,
): Promise<CompleteResult> {
  const promptBytes = promptBytesOf(input.system, input.prompt, input.images);
  const res = await runSectorTurn(
    host,
    {
      agent: null,
      workspaceId: input.workspaceId,
      sectorId: input.sectorId,
      initiatedBy: input.initiatedBy,
      system: input.system,
      messages: userMessages(input.prompt, input.images),
      tools: [],
      what: input.what,
      model: input.model,
      maxTokens: input.maxTokens,
      source: input.source,
      scopes: input.scopes,
      sourceChannelId: input.sourceChannelId,
      debateId: input.debateId,
      processRunId: input.processRunId,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    },
    promptBytes,
  );
  return toCompleteResult(res);
}

async function runSectorTurn(
  host: RuntimeHost,
  input: SectorModelTurnInput,
  promptBytesOverride?: number,
): Promise<ModelTurnResult> {
  return runWithLogContext({ workspaceId: input.workspaceId, processRunId: input.processRunId }, async () => {
    if (input.signal?.aborted) {
      return { ok: false, code: "canceled", error: "Canceled", costUsd: 0 };
    }
    const { db } = host.deps;
    const sector = await sectorIn(db, input.workspaceId, input.sectorId);
    if (!sector || sector.archivedAt)
      return { ok: false, code: "failed", error: "This sector is gone or archived", costUsd: 0 };
    if (sectorStopped(sector))
      return {
        ok: false,
        code: "budget",
        scope: "sector",
        error: "This sector is paused or out of budget this month",
        costUsd: 0,
      };
    const profile = sector.executionProfile;
    const maxTokens = input.maxTokens ?? profile.maxTokens ?? 4000;
    const scopes = [await workspaceBudgetScope(db, sector.workspaceId), ...(input.scopes ?? [])];
    const purpose: ExecutionPurpose =
      input.source === "debate" || input.debateId ? "debate" : input.processRunId ? "process" : "sector";
    const inference = createInferenceService(host);
    const route = await inference.resolveRoute({
      workspaceId: sector.workspaceId,
      purpose,
      sectorId: sector.id,
      actorUserId: input.initiatedBy,
      mode: "completion",
      sectorProfile: profile,
      preferredModel: input.model ?? null,
    });
    const common = {
      system: input.system,
      messages: input.messages,
      tools: input.tools ?? [],
      maxTokens,
      scopes,
      channelId: null,
      sectorId: sector.id,
      sourceChannelId: input.sourceChannelId ?? null,
      debateId: input.debateId ?? null,
      processRunId: input.processRunId ?? null,
      assignmentId: null,
      initiatedBy: input.initiatedBy,
      source: input.source,
      what: input.what,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    };
    const res = await inference.complete<ModelTurnResult>({
      workspaceId: sector.workspaceId,
      route,
      actorUserId: input.initiatedBy,
      processRunId: input.processRunId ?? null,
      signal: input.signal,
      runLane: async (resolved) => {
        if (resolved.remote) {
          return executeHarnessCompletion(host, {
            ...common,
            payer: {
              agent: null,
              workspaceId: sector.workspaceId,
              model: resolved.remote.model ?? DEFAULT_MODEL,
            },
            remote: resolved.remote,
            handle: sector.slug,
          });
        }
        const requested = input.model ?? resolved.lane.model ?? profile.model ?? null;
        const provider = await sectorProvider(
          host,
          sector,
          requested,
          resolved.credentialId ?? undefined,
          undefined,
          resolved.lane.effort ?? profile.effort ?? undefined,
          resolved.accountId !== null,
        );
        if ("error" in provider) {
          throw new BoundedResultError({ ok: false, code: "failed", error: provider.error, costUsd: 0 });
        }
        const model = requested ?? utilityModelFor(provider, DEFAULT_MODEL);
        const out = await executeBoundedTurn(host, {
          ...common,
          payer: { agent: null, workspaceId: sector.workspaceId, model },
          label: sector.name,
          provider,
          model,
          promptBytes: promptBytesOverride,
        });
        if (!out.ok) throw new BoundedResultError(out);
        return out;
      },
    });
    return unwrapCompletionResult(res, input.signal);
  });
}

interface BaseTurnReq {
  payer: CallPayer;
  system: string;
  messages: ModelMessage[];
  maxTokens: number;
  scopes?: readonly BudgetScope[];
  channelId: string | null;
  sectorId: string | null;
  sourceChannelId: string | null;
  debateId: string | null;
  processRunId: string | null;
  assignmentId: string | null;
  initiatedBy: string | null;
  source: UsageSource;
  what: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const insertRunningRun = (
  db: RuntimeHost["deps"]["db"],
  runId: string,
  req: Pick<BaseTurnReq, "payer" | "sourceChannelId" | "debateId" | "processRunId" | "sectorId" | "what">,
  model: string,
  at: Date,
) =>
  db.insert(runs).values({
    id: runId,
    workspaceId: workspaceOf(req.payer),
    agentId: req.payer.agent?.id ?? null,
    sourceChannelId: req.sourceChannelId,
    debateId: req.debateId,
    processRunId: req.processRunId,
    sectorId: req.sectorId,
    status: "running",
    what: whatOf(req.what),
    model,
    createdAt: at,
    startedAt: at,
  });

async function executeHarnessCompletion(
  host: RuntimeHost,
  req: BaseTurnReq & { remote: RemoteRunHarness; handle: string; inferenceOnly?: boolean },
): Promise<ModelTurnResult> {
  if (req.signal?.aborted) throw new RunCanceled();
  const budget = await checkSectorPlanBudget(host, {
    workspaceId: workspaceOf(req.payer),
    sectorId: req.sectorId,
    channelId: req.channelId,
    scopes: req.scopes,
  });
  if (!budget.ok) {
    metrics.recordAiCall({ outcome: "budget" });
    throw new BudgetExhausted("sector");
  }
  const usageModel = req.remote.model ? `${req.remote.executor}:${req.remote.model}` : req.remote.executor;
  const runId = newId("run");
  const at = host.deps.now();
  const { db } = host.deps;
  return runWithLogContext({ runId }, async () => {
    await insertRunningRun(db, runId, req, usageModel, at);
    try {
      const timeout = AbortSignal.timeout(req.timeoutMs ?? CONSULT_TIMEOUT_MS);
      const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
      const provider = remoteProvider(host.deps, {
        runId,
        agent: { id: req.payer.agent?.id ?? req.sectorId ?? workspaceOf(req.payer), handle: req.handle },
        sectorId: req.sectorId,
        harness: req.remote,
        inferenceOnly: req.inferenceOnly,
        invoke: async () => ({ content: "Tools are disabled in completion mode", isError: true }),
      });
      const turn = await ask(provider, {
        model: req.remote.model ?? DEFAULT_MODEL,
        system: req.system,
        messages: req.messages,
        tools: [],
        maxTokens: req.maxTokens,
        signal,
      });
      const costUsd = await recordPlanCall(
        host,
        {
          ...req.payer,
          model: usageModel,
          userId: req.initiatedBy,
          runId,
          channelId: req.channelId,
          sectorId: req.sectorId,
          scopes: req.scopes,
          source: req.source,
          usage: turn.usage,
          keySource: "workspace",
          assignmentId: req.assignmentId,
        },
        usageModel,
      );
      metrics.recordAiCall({
        outcome: turn.failed ? (req.signal?.aborted ? "canceled" : "error") : "ok",
        costUsd,
      });
      await db
        .update(runs)
        .set({
          ...runCost(turn.usage, costUsd),
          ...(turn.failed ? {} : { status: "done" as const, finishedAt: host.deps.now() }),
        })
        .where(eq(runs.id, runId));
      if (turn.failed) throw turn.failed;
      return {
        ok: true,
        runId,
        content: turn.content,
        raw: turn.raw,
        text: turn.text.trim(),
        toolUses: turn.toolUses,
        stop: turn.stop,
        usage: turn.usage,
        costUsd,
      };
    } catch (err) {
      const canceled = Boolean(req.signal?.aborted) || err instanceof RunCanceled;
      const code = canceled ? "canceled" : "failed";
      await db
        .update(runs)
        .set({
          status: code,
          finishedAt: host.deps.now(),
          errorCode: code,
          error: err instanceof Error ? err.message : String(err),
        })
        .where(eq(runs.id, runId));
      metrics.recordAiCall({ outcome: canceled ? "canceled" : "error" });
      throw err;
    }
  });
}

async function executeBoundedTurn(
  host: RuntimeHost,
  req: BaseTurnReq & {
    label: string;
    provider: ModelProvider;
    model: string;
    tools: ToolSpec[];
    promptBytes?: number;
  },
): Promise<ModelTurnResult> {
  if (req.signal?.aborted) {
    return { ok: false, code: "canceled", error: "Canceled", costUsd: 0 };
  }
  const { db } = host.deps;
  const promptBytes =
    req.promptBytes ??
    utf8Bytes(req.system) + utf8Bytes(JSON.stringify(req.messages)) + utf8Bytes(JSON.stringify(req.tools));
  const held = await host.reserveCall({
    ...req.payer,
    model: req.model,
    priceBook: req.provider.priceBook,
    channelId: req.channelId,
    sectorId: req.sectorId,
    scopes: req.scopes,
    promptBytes,
    maxTokens: req.maxTokens,
  });
  if (!held.ok) {
    metrics.recordAiCall({ outcome: "budget" });
    const scope = held.scope.kind;
    if (scope === "channel" && req.channelId) {
      await channelBudgetCheck(host, req.channelId, req.initiatedBy, true);
      return {
        ok: false,
        code: "budget",
        scope,
        error: "This channel is out of budget this month",
        costUsd: 0,
      };
    }
    if (scope === "sector")
      return {
        ok: false,
        code: "budget",
        scope,
        error: "This sector is paused or out of budget this month",
        costUsd: 0,
      };
    if (scope === "routine_run")
      return {
        ok: false,
        code: "routine_budget",
        scope,
        error: "The routine run spending cap does not fit this call",
        costUsd: 0,
      };
    if (scope === "agent" && req.payer.agent) {
      await host.budgetCheck(req.payer.agent, true, req.provider.priceBook);
      return {
        ok: false,
        code: "budget",
        scope,
        error: `${req.payer.agent.name} is out of budget this month`,
        costUsd: 0,
      };
    }
    return {
      ok: false,
      code: "budget",
      scope,
      error: `${req.label} hit the ${scope} budget cap`,
      costUsd: 0,
    };
  }
  const reservation = held.reservation;
  const at = host.deps.now();
  const runId = newId("run");
  return runWithLogContext({ runId }, async () => {
    await releasing(host, reservation, () => insertRunningRun(db, runId, req, req.model, at));
    let settledCost = 0;
    let settledUsage: Usage | undefined;
    let recordedMetric = false;
    try {
      if (req.signal?.aborted) {
        await host.deps.ledger.release(reservation);
        await db
          .update(runs)
          .set({ status: "canceled", finishedAt: host.deps.now(), errorCode: "canceled", error: "Canceled" })
          .where(eq(runs.id, runId));
        metrics.recordAiCall({ outcome: "canceled" });
        recordedMetric = true;
        return { ok: false, code: "canceled", error: "Canceled", costUsd: 0, runId };
      }
      const timeout = AbortSignal.timeout(req.timeoutMs ?? CONSULT_TIMEOUT_MS);
      const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
      const turn = await ask(req.provider, {
        model: req.model,
        system: req.system,
        messages: req.messages,
        tools: req.tools,
        maxTokens: req.maxTokens,
        signal,
      });
      settledUsage = turn.usage;
      settledCost = await settleCall(host, reservation, {
        ...req.payer,
        model: req.model,
        userId: req.initiatedBy,
        runId,
        channelId: req.channelId,
        sectorId: req.sectorId,
        source: req.source,
        usage: turn.usage,
        keySource: req.provider.keySource,
        priceBook: req.provider.priceBook,
        assignmentId: req.assignmentId,
      });
      metrics.recordAiCall({
        outcome: turn.failed ? (req.signal?.aborted ? "canceled" : "error") : "ok",
        costUsd: settledCost,
      });
      recordedMetric = true;
      const end = turn.failed ? {} : { status: "done" as const, finishedAt: host.deps.now() };
      await db
        .update(runs)
        .set({ ...runCost(turn.usage, settledCost), ...end })
        .where(eq(runs.id, runId));
      if (turn.failed) throw turn.failed;
      if (req.payer.agent) await budgetNotices(host, req.payer.agent, req.channelId, req.initiatedBy);
      return {
        ok: true,
        runId,
        content: turn.content,
        raw: turn.raw,
        text: turn.text.trim(),
        toolUses: turn.toolUses,
        stop: turn.stop,
        usage: turn.usage,
        costUsd: settledCost,
      };
    } catch (err) {
      await host.deps.ledger.release(reservation);
      const canceled = Boolean(req.signal?.aborted);
      const code = canceled ? ("canceled" as const) : ("failed" as const);
      const error = err instanceof Error ? err.message : String(err);
      await db
        .update(runs)
        .set({ status: code, finishedAt: host.deps.now(), errorCode: code, error })
        .where(eq(runs.id, runId));
      if (!recordedMetric) {
        metrics.recordAiCall({ outcome: canceled ? "canceled" : "error", costUsd: settledCost });
      }
      return {
        ok: false,
        code,
        error,
        costUsd: settledCost,
        ...(settledUsage ? { usage: settledUsage } : {}),
        runId,
      };
    }
  });
}

export function providerForWorkspace(
  host: RuntimeHost,
  workspaceId: string,
): Promise<ModelProvider | ProviderUnavailable> {
  return host.opts.providerFor({ workspaceId, credentialId: null });
}

export async function providerForSector(
  host: RuntimeHost,
  workspaceId: string,
  sectorId: string,
  model: string | null,
  credentialIdOverride?: string | null,
  expectedWorkspacePrimaryId?: string | null,
): Promise<ModelProvider | { error: string }> {
  const sector = await sectorIn(host.deps.db, workspaceId, sectorId);
  if (!sector || sector.archivedAt) return { error: "This sector is gone or archived" };
  return sectorProvider(host, sector, model, credentialIdOverride, expectedWorkspacePrimaryId);
}

async function sectorProvider(
  host: RuntimeHost,
  sector: NonNullable<Awaited<ReturnType<typeof sectorIn>>>,
  model: string | null,
  credentialIdOverride?: string | null,
  expectedWorkspacePrimaryId?: string | null,
  effort?: "low" | "medium" | "high" | null,
  authorizedAccount = false,
): Promise<ModelProvider | { error: string }> {
  const credentialId =
    credentialIdOverride !== undefined && credentialIdOverride !== null
      ? credentialIdOverride
      : (sector.executionProfile.credentialId ?? null);
  if (
    !authorizedAccount &&
    credentialId !== null &&
    !(await sectorUses(host.deps.db, sector, "credential", credentialId))
  )
    return { error: `${sector.name} is not granted the credential its execution profile names` };
  if (credentialId === null && expectedWorkspacePrimaryId !== undefined) {
    const [ws] = await host.deps.db
      .select({ primaryCredentialId: workspaces.primaryCredentialId })
      .from(workspaces)
      .where(eq(workspaces.id, sector.workspaceId));
    const livePrimary = ws?.primaryCredentialId ?? null;
    if (livePrimary !== expectedWorkspacePrimaryId) return { error: "credential_changed" };
    if (livePrimary !== null) {
      return host.opts.providerFor({
        workspaceId: sector.workspaceId,
        credentialId: livePrimary,
        ...(model === null ? {} : { model }),
        ...(effort ? { effort } : {}),
      });
    }
    return host.opts.providerFor({
      workspaceId: sector.workspaceId,
      credentialId: null,
      expectNoWorkspacePrimary: true,
      ...(model === null ? {} : { model }),
      ...(effort ? { effort } : {}),
    });
  }
  return host.opts.providerFor({
    workspaceId: sector.workspaceId,
    credentialId,
    ...(model === null ? {} : { model }),
    ...(effort ? { effort } : {}),
  });
}
