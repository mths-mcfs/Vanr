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
import { PERSONAL_PLAN_TEXT, withPlanOwner } from "../runners/plans";
import { sectorIn, sectorUses } from "../sectors";
import { budgetNotices, channelBudgetCheck, releasing, settleCall } from "./budget";
import {
  ask,
  type CallPayer,
  type ProviderUnavailable,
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

export async function complete(host: RuntimeHost, input: CompleteInput): Promise<CompleteResult> {
  const promptBytes = promptBytesOf(input.system, input.prompt, input.images);
  const res = await runAgentTurn(
    host,
    {
      ...input,
      messages: [
        {
          role: "user",
          content: [
            ...(input.images ?? []).map((i) => ({ type: "image" as const, ...i })),
            { type: "text", text: input.prompt },
          ],
        },
      ],
      tools: [],
    },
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
      const provider = await host.opts.providerFor(input.model ? await utilityPayer(db, agent) : agent);
      if ("error" in provider) return { ok: false, code: "failed", error: provider.error, costUsd: 0 };
      const model = input.model ? utilityModelFor(provider, input.model) : agent.model;
      const channelId = input.channelId ?? null;
      const sectorChannel = channelId ?? input.sourceChannelId ?? null;
      const sectorId =
        input.sectorId ??
        (sectorChannel && !input.scopes?.some((s) => s.kind === "sector")
          ? ((
              await db
                .select({ sectorId: channels.sectorId })
                .from(channels)
                .where(eq(channels.id, sectorChannel))
            )[0]?.sectorId ?? null)
          : null);
      return executeBoundedTurn(host, {
        payer: { agent },
        label: agent.name,
        provider,
        model,
        system: input.system,
        messages: input.messages,
        tools: input.tools ?? [],
        maxTokens,
        promptBytes: promptBytesOverride,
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
      });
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
      messages: [
        {
          role: "user",
          content: [
            ...(input.images ?? []).map((i) => ({ type: "image" as const, ...i })),
            { type: "text", text: input.prompt },
          ],
        },
      ],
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
    const profile = sector.executionProfile;
    const requested = input.model ?? profile.model ?? null;
    const provider = await sectorProvider(host, sector, requested);
    if ("error" in provider) return { ok: false, code: "failed", error: provider.error, costUsd: 0 };
    const model = requested ?? utilityModelFor(provider, DEFAULT_MODEL);
    const maxTokens = input.maxTokens ?? profile.maxTokens ?? 4000;
    return executeBoundedTurn(host, {
      payer: { agent: null, workspaceId: sector.workspaceId, model },
      label: sector.name,
      provider,
      model,
      system: input.system,
      messages: input.messages,
      tools: input.tools ?? [],
      maxTokens,
      promptBytes: promptBytesOverride,
      scopes: [await workspaceBudgetScope(db, sector.workspaceId), ...(input.scopes ?? [])],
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
    });
  });
}

async function executeBoundedTurn(
  host: RuntimeHost,
  req: {
    payer: CallPayer;
    label: string;
    provider: ModelProvider;
    model: string;
    system: string;
    messages: ModelMessage[];
    tools: ToolSpec[];
    maxTokens: number;
    promptBytes?: number;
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
    await releasing(host, reservation, () =>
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
        model: req.model,
        createdAt: at,
        startedAt: at,
      }),
    );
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
): Promise<ModelProvider | { error: string }> {
  const credentialId =
    credentialIdOverride !== undefined && credentialIdOverride !== null
      ? credentialIdOverride
      : (sector.executionProfile.credentialId ?? null);
  if (credentialId !== null && !(await sectorUses(host.deps.db, sector, "credential", credentialId)))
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
      });
    }
    return host.opts.providerFor({
      workspaceId: sector.workspaceId,
      credentialId: null,
      expectNoWorkspacePrimary: true,
      ...(model === null ? {} : { model }),
    });
  }
  return host.opts.providerFor({
    workspaceId: sector.workspaceId,
    credentialId,
    ...(model === null ? {} : { model }),
  });
}
