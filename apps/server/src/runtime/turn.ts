import type { AiLane, Message, MessageMeta } from "@vanr/contract";
import { untrustedSources } from "@vanr/core/memory";
import { storableText } from "@vanr/core/props";
import { TERMINAL_MAX } from "@vanr/core/terminal";
import { type UsageSource, utf8Bytes } from "@vanr/core/usage";
import { toolDetail } from "@vanr/core/work-state";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { contextWindowOf } from "@vanr/engine/models/catalog";
import { COMPUTER_HALTED, COMPUTER_TOOL } from "@vanr/engine/models/computer";
import { estimateTokens } from "@vanr/engine/models/tool-tokens";
import {
  addUsage,
  billedUsage,
  ModelError,
  type ModelMessage,
  type ModelProvider,
  type ToolSpec,
  type Usage,
} from "@vanr/engine/models/types";
import { UNDO_WINDOW_MS } from "../control";
import { syncSessions } from "../issue-sessions";
import { log } from "../logger";
import { metrics } from "../metrics";
import { RunnerCallError } from "../runners/hub";
import { matchRule } from "../standing-rules";
import { channelBudgetCheck, checkSectorPlanBudget, recordPlanCall, scopesOf, settleCall } from "./budget";
import {
  type ArchivedToolScope,
  archiveCompactedSpanWithRetry,
  type CompactionEntry,
  type CompactResult,
  compactMessages,
  computeHistoryBudget,
  hasRequesterScopedBlocks,
} from "./compaction";
import {
  createApprovalRequester,
  createApprovalSettler,
  createAskHandler,
  createReviewHandler,
  recordDecision,
} from "./control-waits";
import {
  classifyInferenceError,
  isFailureRetryable,
  type RemoteRunHarness,
  type RunInferenceSession,
} from "./inference-service";
import { asModelMessage, personName } from "./prompt";
import { HarnessError, remoteProvider, type ToolInvoker } from "./remote-harness";
import {
  advisorOf,
  BudgetExhausted,
  emit,
  type Live,
  markHandled,
  personOf,
  RunCanceled,
  type RuntimeHost,
  requesterOf,
  TimeLimit,
  turnMaxTokensFor,
} from "./state";
import { withLoading } from "./tool-loading";
import { type CardOptions, cut, type RoutineMode, runTool, type ToolContext } from "./tools";

const { reversibleActions } = schema;

const openAiTool = (s: ToolSpec) => ({
  type: "function",
  function: { name: s.name, description: s.description, parameters: s.inputSchema },
});

async function fitSpecsToBudget(
  specs: readonly ToolSpec[],
  budget: number,
  pinned: readonly string[],
): Promise<{ specs: ToolSpec[]; tokens: number }> {
  if (!specs.length || budget <= 0) return { specs: [], tokens: 0 };
  const allTokens = await estimateTokens(JSON.stringify(specs.map(openAiTool)));
  if (allTokens <= budget) return { specs: [...specs], tokens: allTokens };
  const rank = new Map(pinned.map((name, i) => [name, i]));
  const ordered = [...specs].sort((a, b) => (rank.get(a.name) ?? Infinity) - (rank.get(b.name) ?? Infinity));
  const kept: ToolSpec[] = [];
  for (let used = 2, i = 0; i < ordered.length; i++) {
    const spec = ordered[i] as ToolSpec;
    const cost = (await estimateTokens(JSON.stringify(openAiTool(spec)))) + 1;
    if (used + cost <= budget) {
      kept.push(spec);
      used += cost;
    }
  }
  let tokens = kept.length ? await estimateTokens(JSON.stringify(kept.map(openAiTool))) : 0;
  while (kept.length && tokens > budget) {
    kept.pop();
    tokens = kept.length ? await estimateTokens(JSON.stringify(kept.map(openAiTool))) : 0;
  }
  return { specs: kept, tokens };
}

function dedupeToolScopes(scopes: readonly ArchivedToolScope[]): ArchivedToolScope[] {
  const seen = new Map<string, ArchivedToolScope>();
  for (const s of scopes) seen.set(`${s.agentId}|${s.toolName}|${s.mailAccount ?? ""}`, s);
  return [...seen.values()];
}

function mailAccountOf(toolName: string, input: unknown): string | undefined {
  if (!toolName.startsWith("mail_") || typeof input !== "object" || input === null) return undefined;
  const acc = (input as Record<string, unknown>).account;
  return typeof acc === "string" && acc.trim() ? acc.trim() : undefined;
}

export async function budgetTurnFor(
  host: RuntimeHost,
  live: Live,
  system: string,
  systemTokens: number,
  baseSpecs: ToolSpec[],
  pinned: string[],
  p: ModelProvider | null,
  model = live.agent.model,
) {
  const w = p?.contextWindowOf?.(model) ?? contextWindowOf(model);
  const turnMaxTokens = turnMaxTokensFor(w);
  const useClaude = p?.kind === "anthropic" || p?.kind === "fake";
  const usable = Math.floor(w * 0.85);
  const toolBudget = Math.max(
    0,
    usable - turnMaxTokens - systemTokens - Math.min(2048, Math.max(512, Math.floor(usable * 0.25))),
  );
  const turnSpecs =
    useClaude && host.deps.config.toolSearch === "auto"
      ? await withLoading(baseSpecs, pinned)
      : p?.kind === "custom"
        ? (await fitSpecsToBudget(baseSpecs, toolBudget, pinned)).specs
        : baseSpecs;
  return {
    effectiveWindow: w,
    turnMaxTokens,
    specs: turnSpecs,
    historyBudget: await computeHistoryBudget({
      model,
      contextWindow: w,
      maxOutputTokens: turnMaxTokens,
      system,
      tools: turnSpecs,
    }),
  };
}

export function createCompactionArchiver(host: RuntimeHost, live: Live) {
  return (compacted: CompactResult) => {
    const baseAudience = live.draftFor ?? (live.person.pinned ? live.person.id : null);
    const audienceUserId =
      baseAudience ??
      (hasRequesterScopedBlocks(compacted.archivedEntries)
        ? (requesterOf(live.trigger) ?? live.person.id ?? `run:${live.runId}`)
        : null);
    const runUntrustedSources = untrustedSources(live.risk);
    const runUntrusted = live.risk.flags.has("A") || runUntrustedSources.length > 0;
    return archiveCompactedSpanWithRetry(
      host.deps.db,
      {
        workspaceId: live.workspaceId,
        channelId: live.channel.id,
        threadId: live.threadId,
        runId: live.runId,
        audienceUserId,
        sourceChannelId: live.sourceChannelId ?? null,
        agentId: live.agent.id,
        ...(runUntrusted ? { untrusted: true, untrustedSources: runUntrustedSources } : {}),
      },
      compacted,
      host.deps.now(),
      {
        signal: live.controller.signal,
        onError: (err, attempt) =>
          log.warn("runtime.compaction_archive_failed", {
            runId: live.runId,
            channelId: live.channel.id,
            attempt,
            err,
          }),
      },
    );
  };
}

interface RunTurnParams {
  host: RuntimeHost;
  live: Live;
  system: string;
  systemTokens: number;
  tools: Parameters<typeof runTool>[1];
  baseSpecs: ToolSpec[];
  pinned: string[];
  remote: RemoteRunHarness | null;
  provider: ModelProvider | null;
  modelProvider: (lane?: AiLane) => Promise<ModelProvider>;
  inferenceSession?: RunInferenceSession | null;
  initialBudget: Awaited<ReturnType<typeof budgetTurnFor>>;
  historyEntries: CompactionEntry[];
  persistCompactionArchive: (compacted: CompactResult) => Promise<unknown>;
  routineMode?: RoutineMode;
  runDeadlineMs?: number;
  deadlineEpochMs?: number;
  displayTimeoutMs: number;
  maxTurns: number;
  usageModel: string;
  usage: Usage;
  cost: number;
  partial: string;
  step: (kind: "text" | "tool_call" | "tool_result", data: Record<string, unknown>) => Promise<void>;
  persistUsage: () => Promise<void>;
  post: (body: string, meta?: MessageMeta) => Promise<Message | null>;
  postCard: (body: string, meta: MessageMeta, opts?: CardOptions) => Promise<Message>;
  onUsageUpdate: (usage: Usage, cost: number) => void;
  onPartialUpdate: (partial: string) => void;
  onMetaUpdate: (usageModel: string, testModel?: boolean) => void;
  onLastReply: (messageId: string) => void;
}

export async function runTurns(params: RunTurnParams): Promise<{ finished: boolean; finalText: string }> {
  const { host, live, system, systemTokens, tools, baseSpecs, pinned, persistCompactionArchive } = params;
  const { db } = host.deps;
  let remote = params.remote;
  let provider = params.provider;
  let usageModel = params.usageModel;
  let activeModel = remote
    ? (remote.model ?? live.agent.model)
    : (params.inferenceSession?.current.lane.model ?? live.agent.model);
  let usage = params.usage;
  let cost = params.cost;
  let partial = params.partial;
  let { effectiveWindow, turnMaxTokens, specs, historyBudget } = params.initialBudget;
  let historyEntries = params.historyEntries;
  let deltaSeq = 0;
  let turnNow = 0;
  let turnText = "";
  let typing = false;
  let currentCall: {
    toolUseId: string;
    tool: string;
    turn: number;
    terminal: string;
    streamed: number;
  } | null = null;
  const seenToolScopes = new Map<string, ArchivedToolScope>();
  let seenRequesterScoped = false;
  const addSeenToolScopes = (scopes: readonly ArchivedToolScope[]) => {
    for (const s of scopes) {
      seenToolScopes.set(`${s.agentId}|${s.toolName}|${s.mailAccount ?? ""}`, s);
    }
  };

  const toolCtx: ToolContext = {
    deps: host.deps,
    draftFor: live.draftFor,
    sourceChannelId: live.sourceChannelId ?? null,
    workspaceId: live.workspaceId,
    agent: live.agent,
    channel: live.channel,
    runId: live.runId,
    threadId: live.threadId,
    trigger: {
      id: live.trigger.id,
      authorId: live.trigger.authorId,
      authorName: await personName(host, live),
    },
    personId: requesterOf(live.trigger),
    testerId: (live.trigger.meta as MessageMeta).routine?.test ? personOf(live.trigger) : null,
    runRunnerId: live.runner?.id ?? null,
    personStore: () => {
      if (live.person.id) live.person.pinned = true;
      return live.person.id;
    },
    signal: live.controller.signal,
    risk: live.risk,
    ...(params.runDeadlineMs !== undefined ? { runDeadlineMs: params.runDeadlineMs } : {}),
    ...(live.limits?.effectKey ? { effectKey: live.limits.effectKey } : {}),
    ...(params.routineMode ? { routineMode: params.routineMode } : {}),
    postCard: params.postCard,
    toolTerminal: (chunk) => {
      const call = currentCall;
      const clean = storableText(chunk);
      if (!call || !clean) return;
      const offset = call.streamed;
      call.streamed += clean.length;
      call.terminal = storableText((call.terminal + clean).slice(-TERMINAL_MAX));
      emit(host, live, {
        type: "run.tool_terminal",
        toolUseId: call.toolUseId,
        tool: call.tool,
        offset,
        chunk: clean,
        turn: call.turn,
      });
    },
    requestApproval: createApprovalRequester(host, live, params.postCard),
    recordDecision: (d) => recordDecision(host, live, d),
    standingRule: async (tool, key) =>
      live.agent.isPrimary
        ? null
        : matchRule(db, {
            workspaceId: live.workspaceId,
            agentId: live.agent.id,
            tool,
            key,
            at: host.deps.now(),
          }),
    review: createReviewHandler(host, live),
    settleApproval: createApprovalSettler(host),
    ask: createAskHandler(host, live, params.postCard),
    recordAction: async (action, tx) => {
      const created = host.deps.now();
      await (tx ?? db).insert(reversibleActions).values({
        id: action.id ?? newId("act"),
        workspaceId: live.workspaceId,
        agentId: live.agent.id,
        runId: live.runId,
        requesterUserId: live.trigger.authorId,
        kind: action.kind,
        target: action.target,
        params: action.params ?? {},
        createdAt: created,
        revertibleUntil: action.revertibleUntil ?? new Date(created.getTime() + UNDO_WINDOW_MS),
      });
    },
  };

  const callTool = async (
    call: { id: string; name: string; input: unknown },
    turn: number,
    commentary: string | null,
    skip?: string,
  ) => {
    await params.step("tool_call", {
      toolUseId: call.id,
      name: call.name,
      input: call.input,
      turn,
      ...(commentary ? { commentary } : {}),
    });
    emit(host, live, {
      type: "run.tool_call",
      toolUseId: call.id,
      tool: call.name,
      input: call.input,
      detail: toolDetail(call.input),
      turn,
    });
    if (call.name.startsWith("browser_") && call.name !== "browser_close") live.browser = true;
    const running = { toolUseId: call.id, tool: call.name, turn, terminal: "", streamed: 0 };
    currentCall = running;
    const out: Awaited<ReturnType<typeof runTool>> =
      skip !== undefined
        ? { content: skip, isError: true }
        : await runTool(toolCtx, tools, call.name, call.input).finally(() => {
            currentCall = null;
          });
    currentCall = null;
    live.controller.signal.throwIfAborted();
    out.content = storableText(out.content);
    await params.step("tool_result", {
      toolUseId: call.id,
      content: out.content,
      isError: out.isError,
      turn,
      ...(running.streamed
        ? { terminal: running.terminal, terminalCut: running.streamed > running.terminal.length }
        : {}),
    });
    emit(host, live, {
      type: "run.tool_result",
      toolUseId: call.id,
      tool: call.name,
      stream: out.isError ? "error" : "result",
      text: cut(out.content),
      isError: out.isError,
      turn,
    });
    if (call.name === "browser_close" && !out.isError) live.browser = false;
    const callMailAccount = mailAccountOf(call.name, call.input);
    addSeenToolScopes([
      {
        agentId: live.agent.id,
        toolName: call.name,
        ...(callMailAccount ? { mailAccount: callMailAccount } : {}),
      },
      ...(out.toolScopes ?? []),
    ]);
    if (out.requesterScoped || (out.searchResults?.length ?? 0) > 0) {
      seenRequesterScoped = true;
    }
    emit(host, live, { type: "run.tool_call", toolUseId: call.id, tool: null, turn });
    return out;
  };

  let toolQueue: Promise<unknown> = Promise.resolve();
  const invoke: ToolInvoker = (name, input) => {
    const next = toolQueue.then(async () => {
      live.controller.signal.throwIfAborted();
      const commentary = turnText.trim() || null;
      if (commentary) emit(host, live, { type: "run.commentary", turn: turnNow, text: commentary });
      turnText = "";
      partial = "";
      params.onPartialUpdate(partial);
      typing = false;
      const out = await callTool({ id: newId("tu"), name, input }, turnNow, commentary);
      return { content: out.content, isError: out.isError };
    });
    toolQueue = next.catch(() => {});
    return next;
  };
  const makeRemote = (h: RemoteRunHarness) =>
    remoteProvider(host.deps, {
      runId: live.runId,
      agent: { id: live.agent.id, handle: live.agent.handle },
      sectorId: live.channel.sectorId ?? null,
      harness: h,
      inferenceOnly: live.agent.isPrimary,
      invoke,
      beforeSend: () => params.inferenceSession?.revalidateCurrent() ?? Promise.resolve(),
    });
  if (remote) provider = makeRemote(remote);
  const isCancelErr = (e: unknown) =>
    live.controller.signal.aborted ||
    e instanceof RunCanceled ||
    (e instanceof RunnerCallError && e.code === "canceled");
  const aiOutcome = (e: unknown) =>
    !(live.controller.signal.reason instanceof TimeLimit) && isCancelErr(e) ? "canceled" : "error";
  const advisorFor = (p: ModelProvider | null) =>
    !remote && p?.kind === "anthropic" ? advisorOf(live.agent) : undefined;
  let advisor = advisorFor(provider);
  let finished = false;
  let finalText = "";
  for (let turn = 0; turn < params.maxTurns; turn++) {
    turnNow = turn;
    for (const m of live.inbox.splice(0)) {
      const untrustedSource =
        typeof m.meta.untrusted === "string" && m.meta.untrusted ? m.meta.untrusted : null;
      historyEntries.push({
        message: await asModelMessage(host, live, m),
        createdAt: m.createdAt,
        sourceMessageId: m.id,
        ...(untrustedSource ? { untrusted: true, untrustedSources: [untrustedSource] } : {}),
      });
    }
    const compacted = await compactMessages({ entries: historyEntries, budgetTokens: historyBudget });
    if (compacted.compacted) {
      historyEntries = compacted.entries;
      await persistCompactionArchive(compacted);
    }
    const history = compacted.messages;
    let callSpecs = specs;
    let callMaxTokens = turnMaxTokens;
    if (!remote && provider?.kind === "custom") {
      const safety = Math.max(16, Math.ceil(effectiveWindow * 0.02));
      const remaining = effectiveWindow - (systemTokens + compacted.tokensAfter + safety);
      const desiredOut = Math.min(turnMaxTokens, Math.max(16, remaining));
      const fitted = await fitSpecsToBudget(specs, Math.max(0, remaining - desiredOut), pinned);
      callSpecs = fitted.specs;
      callMaxTokens = Math.min(turnMaxTokens, Math.max(16, remaining - fitted.tokens));
    }
    emit(host, live, { type: "run.thinking", turn });
    turnText = "";
    typing = false;
    let result: { content: ModelMessage["content"]; raw: unknown; stop: string; usage: Usage } | null = null;
    partial = "";
    params.onPartialUpdate(partial);
    let failed: unknown = null;
    if (params.deadlineEpochMs !== undefined && host.deps.now().getTime() >= params.deadlineEpochMs) {
      const expired = new TimeLimit(params.displayTimeoutMs);
      live.controller.abort(expired);
      throw expired;
    }
    const runScopes = await scopesOf(host, live);
    if (remote) {
      const sectorBudget = await checkSectorPlanBudget(host, {
        workspaceId: live.workspaceId,
        sectorId: live.channel.sectorId ?? null,
        channelId: live.channel.id,
        scopes: runScopes,
      });
      if (!sectorBudget.ok) {
        await params.inferenceSession?.closeFailed("unknown", "budget_exhausted", "Sector stopped");
        metrics.recordAiCall({ outcome: "budget" });
        throw new BudgetExhausted("sector");
      }
    }
    const held = remote
      ? null
      : await host.reserveCall({
          agent: live.agent,
          model: activeModel,
          priceBook: provider?.priceBook,
          channelId: live.channel.id,
          scopes: runScopes,
          promptBytes:
            utf8Bytes(system) + utf8Bytes(JSON.stringify(history)) + utf8Bytes(JSON.stringify(callSpecs)),
          maxTokens: callMaxTokens,
          advisor,
        });
    if (held && !held.ok) {
      metrics.recordAiCall({ outcome: "budget" });
      if (held.scope.kind === "channel") {
        await channelBudgetCheck(host, live.channel.id, personOf(live.trigger), true);
        throw new BudgetExhausted("channel");
      }
      if (held.scope.kind === "agent") await host.budgetCheck(live.agent, true, provider?.priceBook);
      throw new BudgetExhausted(held.scope.kind);
    }
    const session = params.inferenceSession;
    const reservation = held?.reservation ?? null;
    let canceledWithBilled = false;
    try {
      if (turn > 0) await session?.beginNextAttempt();
      await session?.revalidateCurrent();
      if (!provider) throw new ModelError("network", "No provider for the turn");
      for await (const ev of provider.stream({
        model: activeModel,
        system,
        messages: history,
        tools: callSpecs,
        maxTokens: callMaxTokens,
        signal: live.controller.signal,
        ...(advisor ? { advisor } : {}),
      })) {
        if (ev.type === "text") {
          if (!typing) {
            typing = true;
            emit(host, live, { type: "agent.typing", turn });
          }
          turnText += ev.text;
          partial = turnText;
          params.onPartialUpdate(partial);
          emit(host, live, { type: "run.text_delta", seq: deltaSeq++, text: ev.text, turn });
        } else if (ev.type === "turn") {
          result = ev;
        }
      }
    } catch (err) {
      failed = err;
      const hasBilled = Boolean(reservation && billedUsage(err));
      if (reservation && !hasBilled) await host.deps.ledger.release(reservation);
      if (isCancelErr(err)) {
        if (!hasBilled) {
          await session?.cancelCurrent();
          metrics.recordAiCall({ outcome: aiOutcome(err) });
          throw err;
        }
        canceledWithBilled = true;
      } else if (
        err instanceof HarnessError &&
        remote &&
        !err.reached &&
        isFailureRetryable(err.failureClass) &&
        session
      ) {
        const next = await session.failover(err, live.controller.signal);
        if (next) {
          metrics.recordAiCall({ outcome: "error" });
          remote = next.remote;
          live.plan = next.remote && !next.isSharedAccount ? next.remote.runner : null;
          if (live.agent.isPrimary && next.remote) live.runner = null;
          activeModel = next.remote
            ? (next.remote.model ?? live.agent.model)
            : (next.lane.model ?? live.agent.model);
          usageModel = next.remote
            ? next.remote.model
              ? `${next.remote.executor}:${next.remote.model}`
              : next.remote.executor
            : activeModel;
          params.onMetaUpdate(usageModel);
          provider = next.remote ? makeRemote(next.remote) : await params.modelProvider(next.lane);
          if (!next.remote) params.onMetaUpdate(usageModel, provider.kind === "fake");
          advisor = advisorFor(provider);
          ({ effectiveWindow, turnMaxTokens, specs, historyBudget } = await budgetTurnFor(
            host,
            live,
            system,
            systemTokens,
            baseSpecs,
            pinned,
            provider,
            activeModel,
          ));
          turn--;
          continue;
        }
      }
      if (!hasBilled) {
        const info = classifyInferenceError(err);
        await session?.closeFailed(info.failureClass, info.errorCode, info.errorMessage);
        metrics.recordAiCall({ outcome: aiOutcome(err) });
        throw err;
      }
    }
    const spent = result?.usage ?? billedUsage(failed);
    if (!spent) {
      if (reservation) await host.deps.ledger.release(reservation);
      metrics.recordAiCall({ outcome: "error" });
      throw new ModelError("network", "Stream ended without a turn");
    }
    usage = addUsage(usage, spent);
    params.onUsageUpdate(usage, cost);
    const source: UsageSource = live.replyMeta?.fromRoutine
      ? "routine"
      : live.assignment
        ? "assignment"
        : "chat";
    const call = {
      agent: live.agent,
      model: remote ? usageModel : activeModel,
      userId: personOf(live.trigger),
      runId: live.runId,
      channelId: live.channel.id,
      sectorId: live.channel.sectorId ?? null,
      scopes: runScopes,
      source,
      usage: spent,
      keySource: provider?.keySource,
      priceBook: provider?.priceBook,
      assignmentId: live.assignment?.assignmentId ?? null,
    };
    const callCost = reservation
      ? await settleCall(host, reservation, call)
      : await recordPlanCall(host, call, usageModel);
    metrics.recordAiCall({
      outcome: result ? "ok" : canceledWithBilled ? "canceled" : aiOutcome(failed),
      costUsd: callCost,
    });
    cost += callCost;
    params.onUsageUpdate(usage, cost);
    await params.persistUsage();
    if (!result) {
      if (canceledWithBilled) await session?.cancelCurrent();
      throw failed;
    }
    await params.inferenceSession?.completeCurrent();
    const text = result.content
      .flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("")
      .trim();
    const calls = result.content.filter((c) => c.type === "tool_use");

    if (result.stop === "tool_use" && calls.length > 0) {
      if (text) emit(host, live, { type: "run.commentary", turn, text });
      const callToolScopes: ArchivedToolScope[] = calls.flatMap((c) => {
        if (c.type !== "tool_use") return [];
        const toolName = c.toolset === COMPUTER_TOOL ? COMPUTER_TOOL : c.name;
        const mailAccount = mailAccountOf(toolName, c.input);
        return [{ agentId: live.agent.id, toolName, ...(mailAccount ? { mailAccount } : {}) }];
      });
      const assistantToolScopes = dedupeToolScopes([...seenToolScopes.values(), ...callToolScopes]);
      historyEntries.push({
        message: { role: "assistant", content: result.content, raw: result.raw },
        createdAt: host.deps.now(),
        agentId: live.agent.id,
        ...(assistantToolScopes.length > 0 ? { toolScopes: assistantToolScopes } : {}),
        ...(seenRequesterScoped ? { requesterScoped: true } : {}),
      });
      const outputs: ModelMessage["content"] = [];
      const resultToolScopes: ArchivedToolScope[] = [];
      const resultSourceMessageIds = new Set<string>();
      const riskBeforeTools = live.risk.reasons.length;
      let first = true;
      let screenFailed = false;
      for (const callItem of calls) {
        if (callItem.type !== "tool_use") continue;
        const screen = callItem.toolset === COMPUTER_TOOL;
        const named = screen
          ? {
              id: callItem.id,
              name: COMPUTER_TOOL,
              input: {
                ...(callItem.input && typeof callItem.input === "object" ? callItem.input : {}),
                action: callItem.name,
              },
            }
          : callItem;
        const out = await callTool(
          named,
          turn,
          first && text ? text : null,
          screen && screenFailed ? COMPUTER_HALTED : undefined,
        );
        if (screen && out.isError) screenFailed = true;
        first = false;
        const mailAccount = mailAccountOf(named.name, named.input);
        const blockToolScopes = dedupeToolScopes([
          { agentId: live.agent.id, toolName: named.name, ...(mailAccount ? { mailAccount } : {}) },
          ...(out.toolScopes ?? []),
        ]);
        resultToolScopes.push(...blockToolScopes);
        addSeenToolScopes(blockToolScopes);
        if (out.requesterScoped || (out.searchResults?.length ?? 0) > 0) {
          seenRequesterScoped = true;
        }
        const blockSourceIds = out.sourceMessageIds?.length ? [...new Set(out.sourceMessageIds)] : [];
        for (const sid of blockSourceIds) resultSourceMessageIds.add(sid);
        const toolResultBlock: Extract<ModelMessage["content"][number], { type: "tool_result" }> & {
          requesterScoped?: true;
          agentId?: string;
          toolName?: string;
          mailAccount?: string;
          toolScopes?: ArchivedToolScope[];
          sourceMessageIds?: string[];
        } = {
          type: "tool_result",
          toolUseId: callItem.id,
          content: out.content,
          isError: out.isError,
          ...(out.searchResults ? { searchResults: out.searchResults } : {}),
          ...(callItem.toolset ? { toolset: callItem.toolset } : {}),
          ...(out.images?.length ? { images: out.images } : {}),
          ...(out.requesterScoped ? { requesterScoped: true } : {}),
          agentId: live.agent.id,
          toolName: named.name,
          ...(mailAccount ? { mailAccount } : {}),
          toolScopes: blockToolScopes,
          ...(blockSourceIds.length > 0 ? { sourceMessageIds: blockSourceIds } : {}),
        };
        outputs.push(toolResultBlock);
      }
      const newReasons = live.risk.reasons.slice(riskBeforeTools).filter((r) => r.flag === "A");
      const newToolUntrustedSources = [...new Set(newReasons.map((r) => r.source))];
      const dedupedResultScopes = dedupeToolScopes(resultToolScopes);
      const uniqueResultSourceIds = [...resultSourceMessageIds];
      historyEntries.push({
        message: { role: "user", content: outputs },
        createdAt: host.deps.now(),
        agentId: live.agent.id,
        ...(dedupedResultScopes.length > 0 ? { toolScopes: dedupedResultScopes } : {}),
        ...(seenRequesterScoped ? { requesterScoped: true } : {}),
        ...(uniqueResultSourceIds.length > 0 ? { sourceMessageIds: uniqueResultSourceIds } : {}),
        ...(newToolUntrustedSources.length > 0
          ? { untrusted: true, untrustedSources: newToolUntrustedSources }
          : {}),
      });
      continue;
    }

    if (result.stop === "pause") {
      const pauseScopes = [...seenToolScopes.values()];
      historyEntries.push({
        message: { role: "assistant", content: result.content, raw: result.raw },
        createdAt: host.deps.now(),
        incompleteTurn: true,
        agentId: live.agent.id,
        ...(pauseScopes.length > 0 ? { toolScopes: pauseScopes } : {}),
        ...(seenRequesterScoped ? { requesterScoped: true } : {}),
      });
      continue;
    }

    if (text) await params.step("text", { text, turn });
    if (live.inbox.length > 0) {
      const fresh = new Set(live.inbox.map((m) => m.id));
      const answered = live.handles.filter((id) => !fresh.has(id));
      const postedMsg = text ? await params.post(text) : null;
      if (postedMsg) params.onLastReply(postedMsg.id);
      const done = new Set(answered);
      live.handles = live.handles.filter((id) => !done.has(id));
      await markHandled(host, live, answered, text ? "answered" : "silent");
      await syncSessions(host.deps, {
        workspaceId: live.workspaceId,
        runId: live.runId,
        messageIds: answered,
        wholeRun: false,
        phase: "done",
      });
      const privateScopes = [...seenToolScopes.values()];
      historyEntries.push({
        message: { role: "assistant", content: result.content, raw: result.raw },
        createdAt: host.deps.now(),
        ...(postedMsg
          ? { sourceMessageId: postedMsg.id }
          : {
              agentId: live.agent.id,
              ...(privateScopes.length > 0 ? { toolScopes: privateScopes } : {}),
              ...(seenRequesterScoped ? { requesterScoped: true } : {}),
            }),
      });
      if (turn + 1 >= params.maxTurns) {
        finished = true;
        break;
      }
      continue;
    }
    finalText = text;
    finished = true;
    break;
  }
  return { finished, finalText };
}
