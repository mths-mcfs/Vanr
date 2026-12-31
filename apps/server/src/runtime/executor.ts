import type { AiLane, ExecutionPurpose, HandledStatus, Message, MessageMeta } from "@vanr/contract";
import { storableText } from "@vanr/core/props";
import { schema } from "@vanr/engine/db";
import { COMPUTER_TOOLSET } from "@vanr/engine/models/computer";
import { estimateTokens } from "@vanr/engine/models/tool-tokens";
import { emptyUsage, ModelError, type ModelProvider, type Usage } from "@vanr/engine/models/types";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { assignmentOfRun } from "../assignments/budget";
import { publishActions } from "../control";
import { toolsFor } from "../integrations/tools";
import { admitIssueWork, releaseSessions, syncSessions } from "../issue-sessions";
import { runWithLogContext } from "../log-context";
import { log } from "../logger";
import { type MessageRow, postMessage, toMessage } from "../messages";
import { RunnerCallError } from "../runners/hub";
import { canUsePlan, isPrivateOwnerDm } from "../runners/plans";
import { sectorIn, sectorUses } from "../sectors";
import { budgetNotices } from "./budget";
import { compactMessages } from "./compaction";
import { enqueueUnresolvedFinish, finishRun } from "./finish";
import {
  classifyInferenceError,
  createInferenceService,
  type RunInferenceSession,
} from "./inference-service";
import { saveDraft } from "./intake";
import { buildSystemPrompt, loadHistory } from "./prompt";
import { HarnessError, harnessNotice, isPrincipalBlockedRunnerTool } from "./remote-harness";
import {
  ACTIVE_STATUSES,
  BudgetExhausted,
  deferUnheard,
  emit,
  type FinishEnd,
  isTerminalStatus,
  type Live,
  markHandled,
  type PersistedWouldDo,
  personOf,
  progressOf,
  RunAlreadyTerminal,
  RunCanceled,
  type RuntimeHost,
  requesterOf,
  StepLimit,
  type StoredTerminalOutcome,
  type TerminalRunWrite,
  TimeLimit,
  throwIfRunTerminal,
} from "./state";
import { pinnedTools } from "./tool-loading";
import { type CardOptions, DRAFT_REFUSAL, type RoutineMode, ToolInputError, toolSpecs } from "./tools";
import { budgetTurnFor, createCompactionArchiver, runTurns } from "./turn";

const { messages, reversibleActions, runEvents, runs } = schema;
const MAX_TURNS = 12;
const HEARTBEAT_MS = 15_000;

export async function executeRun(host: RuntimeHost, live: Live): Promise<void> {
  return runWithLogContext({ runId: live.runId, workspaceId: live.workspaceId }, async () => {
    const { db } = host.deps;
    const at = host.deps.now();
    live.status = "running";
    live.assignment = await assignmentOfRun(host.deps, live.agent.id, live.threadId);
    await db
      .update(runs)
      .set({ status: "running", startedAt: at, lastPingAt: at })
      .where(eq(runs.id, live.runId));
    emit(host, live, {
      type: "run.status_changed",
      status: "running",
      sourceMessageId: live.trigger.id,
      initiatedBy: requesterOf(live.trigger),
      startedAt: at.toISOString(),
    });
    const beat = setInterval(() => {
      live.lastPingAt = host.deps.now();
      void db.update(runs).set({ lastPingAt: live.lastPingAt }).where(eq(runs.id, live.runId));
    }, HEARTBEAT_MS);
    const deadlineEpochMs = live.deadlineAt;
    const timeoutMs = live.limits?.timeoutMs;
    const deadlineRemainingMs =
      deadlineEpochMs !== undefined ? deadlineEpochMs - host.deps.now().getTime() : undefined;
    const effectiveTimeoutMs =
      deadlineRemainingMs !== undefined && timeoutMs !== undefined
        ? Math.min(timeoutMs, deadlineRemainingMs)
        : (deadlineRemainingMs ?? timeoutMs);
    const displayTimeoutMs =
      timeoutMs ?? (effectiveTimeoutMs !== undefined ? Math.max(0, effectiveTimeoutMs) : 0);
    const runDeadlineMs =
      effectiveTimeoutMs !== undefined ? Date.now() + Math.max(0, effectiveTimeoutMs) : undefined;
    const deadline =
      effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0
        ? setTimeout(
            () => live.controller.abort(new TimeLimit(displayTimeoutMs)),
            Math.min(effectiveTimeoutMs, 2_147_483_647),
          )
        : null;

    let usage = emptyUsage();
    let cost = 0;
    let stepSeq = 0;
    let partial = "";
    let posted = 0;
    let postSeq = 0;
    let usageModel = live.agent.model;
    let toolSteps = 0;
    let testModel = false;
    const simulateCallback = live.limits?.mode?.simulate;
    const simulatedWouldDo: PersistedWouldDo[] = [];
    const routineMode: RoutineMode | undefined = live.limits?.mode
      ? simulateCallback
        ? {
            ...live.limits.mode,
            simulate: (entry) => {
              simulatedWouldDo.push(entry);
              simulateCallback(entry);
            },
          }
        : live.limits.mode
      : undefined;
    let committedOutcome: StoredTerminalOutcome | null = null;
    let finishAttempted = false;
    let lastReplyMessageId: string | null = null;
    let finalText = "";
    const recordCommittedOutcome = (outcome: StoredTerminalOutcome) => {
      committedOutcome = outcome;
      live.status = outcome.status;
      live.errorCode = outcome.errorCode;
    };
    const readStoredTerminalOutcome = async (): Promise<StoredTerminalOutcome | null> => {
      const [storedRun] = await host.deps.db
        .select({
          status: runs.status,
          error: runs.error,
          errorCode: runs.errorCode,
          finalMessageId: runs.finalMessageId,
        })
        .from(runs)
        .where(eq(runs.id, live.runId))
        .catch(() => []);
      if (!storedRun || !isTerminalStatus(storedRun.status)) return null;
      return {
        status: storedRun.status,
        finalMessageId: storedRun.finalMessageId ?? null,
        errorCode: storedRun.errorCode ?? null,
        error: storedRun.error ?? null,
      };
    };
    const step = async (kind: "text" | "tool_call" | "tool_result", data: Record<string, unknown>) => {
      await db.insert(runEvents).values({ runId: live.runId, seq: stepSeq++, kind, data });
      if (kind === "tool_call") toolSteps++;
    };
    const persistUsage = async () => {
      await db
        .update(runs)
        .set({
          inputTokens: usage.inputTokens + usage.cacheWriteTokens,
          cachedTokens: usage.cachedTokens,
          outputTokens: usage.outputTokens,
          costUsd: cost,
        })
        .where(eq(runs.id, live.runId));
    };
    const draftFor = live.draftFor;
    const post = async (
      body: string,
      meta: MessageMeta = {},
      terminalRun?: TerminalRunWrite,
    ): Promise<Message | null> => {
      const fullMeta: MessageMeta = {
        ...live.replyMeta,
        ...meta,
        ...(toolSteps > 0 ? { toolSteps } : {}),
        ...(testModel ? { testModel: true } : {}),
      };
      const persistedTerminal: TerminalRunWrite | undefined = terminalRun
        ? { ...terminalRun, ...(simulateCallback ? { wouldDo: simulatedWouldDo } : {}) }
        : undefined;
      if (draftFor) {
        try {
          await saveDraft(host, live, draftFor, body, fullMeta, persistedTerminal, () => {
            if (persistedTerminal) {
              recordCommittedOutcome({
                status: persistedTerminal.status,
                finalMessageId: null,
                errorCode: persistedTerminal.errorCode ?? null,
                error: persistedTerminal.error ?? null,
              });
            }
          });
          posted++;
          return null;
        } catch (err) {
          if (err instanceof RunAlreadyTerminal) {
            recordCommittedOutcome(err.outcome);
            return null;
          }
          if (persistedTerminal && !committedOutcome) {
            const stored = await readStoredTerminalOutcome();
            if (stored) {
              recordCommittedOutcome(stored);
              if (stored.status === "done") posted++;
              log.warn("runtime.draft_commit_ack_lost", {
                runId: live.runId,
                status: stored.status,
                err,
              });
              return null;
            }
          }
          throw err;
        }
      }
      const clientId = `${live.runId}:${postSeq++}`;
      if (persistedTerminal) {
        const progress = progressOf(live);
        progress.terminalPostClientIds.add(clientId);
        if (persistedTerminal.status === "failed" && persistedTerminal.errorCode?.startsWith("harness.")) {
          progress.terminalHarnessNoticeClientId = clientId;
        }
      }
      let committedRow: MessageRow | null = null;
      let linkedActionsCount = 0;
      try {
        const { message } = await postMessage(host.deps, {
          workspaceId: live.workspaceId,
          channel: live.channel,
          author: { type: "agent", id: live.agent.id },
          body,
          clientId,
          threadId: live.threadId,
          meta: fullMeta,
          runId: live.runId,
          usage: { model: usageModel, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
          guard:
            persistedTerminal && persistedTerminal.status !== "done"
              ? (tx) => throwIfRunTerminal(tx, live.runId, true)
              : undefined,
          linked: async (tx, inserted) => {
            const linkedRows = await tx
              .update(reversibleActions)
              .set({ messageId: inserted.id })
              .where(and(eq(reversibleActions.runId, live.runId), isNull(reversibleActions.messageId)))
              .returning({ id: reversibleActions.id });
            linkedActionsCount = linkedRows.length;
            if (persistedTerminal) {
              const updated = await tx
                .update(runs)
                .set({
                  status: persistedTerminal.status,
                  finishedAt: host.deps.now(),
                  error: persistedTerminal.error ?? null,
                  errorCode: persistedTerminal.errorCode ?? null,
                  finalMessageId: persistedTerminal.status === "done" ? inserted.id : null,
                  ...(persistedTerminal.wouldDo !== undefined ? { wouldDo: persistedTerminal.wouldDo } : {}),
                })
                .where(and(eq(runs.id, live.runId), inArray(runs.status, [...ACTIVE_STATUSES])))
                .returning({ id: runs.id });
              if (updated.length === 0) {
                await throwIfRunTerminal(tx, live.runId);
                throw new Error(`run ${live.runId} was not active during terminal reply commit`);
              }
            }
          },
          onCommitted: (inserted) => {
            committedRow = inserted;
            if (persistedTerminal) {
              recordCommittedOutcome({
                status: persistedTerminal.status,
                finalMessageId: persistedTerminal.status === "done" ? inserted.id : null,
                errorCode: persistedTerminal.errorCode ?? null,
                error: persistedTerminal.error ?? null,
              });
            }
          },
        });
        posted++;
        if (persistedTerminal) progressOf(live).replySettled = true;
        if (linkedActionsCount > 0) await publishActions(host.deps, message.id);
        return message;
      } catch (err) {
        if (err instanceof RunAlreadyTerminal) {
          recordCommittedOutcome(err.outcome);
          return null;
        }
        if (committedRow !== null && persistedTerminal) {
          const row = committedRow as MessageRow;
          posted++;
          log.warn("runtime.reply_settle_failed", { runId: live.runId, messageId: row.id, err });
          if (linkedActionsCount > 0) await publishActions(host.deps, row.id).catch(() => {});
          return toMessage(row);
        }
        if (persistedTerminal) {
          const stored = await readStoredTerminalOutcome();
          if (stored) {
            recordCommittedOutcome(stored);
            const receiptMsgId = stored.finalMessageId;
            const [storedMsg] = receiptMsgId
              ? await host.deps.db
                  .select()
                  .from(messages)
                  .where(eq(messages.id, receiptMsgId))
                  .catch(() => [])
              : await host.deps.db
                  .select()
                  .from(messages)
                  .where(
                    and(
                      eq(messages.channelId, live.channel.id),
                      eq(messages.authorId, live.agent.id),
                      eq(messages.clientId, clientId),
                    ),
                  )
                  .catch(() => []);
            log.warn("runtime.reply_commit_ack_lost", {
              runId: live.runId,
              status: stored.status,
              messageId: storedMsg?.id ?? receiptMsgId ?? null,
              err,
            });
            if (storedMsg) {
              posted++;
              if (linkedActionsCount > 0) await publishActions(host.deps, storedMsg.id).catch(() => {});
              return toMessage(storedMsg);
            }
            if (stored.status === "done" && receiptMsgId) posted++;
            return null;
          }
        }
        throw err;
      }
    };
    let cards = 0;
    const postCard = async (body: string, meta: MessageMeta, opts?: CardOptions) => {
      if (draftFor) throw new ToolInputError(DRAFT_REFUSAL);
      const { message } = await postMessage(host.deps, {
        workspaceId: live.workspaceId,
        channel: live.channel,
        author: { type: "agent", id: live.agent.id },
        body,
        clientId: opts?.clientId ?? `${live.runId}:card:${cards++}`,
        threadId: live.threadId,
        meta,
        ...(opts?.mentions === false ? { mentions: false } : {}),
      });
      return message;
    };

    let archived = false;
    let inferenceSession: RunInferenceSession | null = null;
    const closeInference = async (status: "completed" | "failed" | "canceled", err?: unknown) => {
      if (!inferenceSession) return;
      const f = status === "failed" ? classifyInferenceError(err) : null;
      const code = status === "canceled" ? "canceled" : (f?.errorCode ?? null);
      const msg = status === "canceled" ? "Canceled" : (f?.errorMessage ?? null);
      await inferenceSession.closeIfOpen(status, f?.failureClass ?? null, code, msg).catch(() => {});
    };
    const closeFromOutcome = async () => {
      const session = inferenceSession;
      if (!session) return;
      const stored = await readStoredTerminalOutcome();
      const close = (s: "completed" | "failed" | "canceled", code: string | null, msg: string | null) =>
        session.closeIfOpen(s, s === "failed" ? "unknown" : null, code, msg).catch(() => {});
      if (stored) {
        const s = stored.status === "done" ? "completed" : stored.status;
        return close(
          s,
          s === "completed" ? null : (stored.errorCode ?? s),
          s === "completed" ? null : (stored.error ?? s),
        );
      }
      if (!live.finishCompleted || live.outcomeUnresolved)
        return close("failed", "outcome_unresolved", "Run terminal outcome remained unresolved");
      const s = live.status === "done" ? "completed" : live.status === "canceled" ? "canceled" : "failed";
      await close(s, s === "completed" ? null : (live.errorCode ?? s), null);
    };
    try {
      if (!(await host.agentActive(live.agent.id))) {
        archived = true;
        throw new RunCanceled();
      }
      if (!(await admitIssueWork(host.deps, live.trigger, live.runId))) throw new RunCanceled();
      if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs <= 0) {
        const expired = new TimeLimit(displayTimeoutMs);
        live.controller.abort(expired);
        throw expired;
      }
      const requester = personOf(live.trigger);
      const isPrivateDm = isPrivateOwnerDm(live.channel, live.agent.id, requester);
      const sectorRow = live.channel.sectorId
        ? await sectorIn(db, live.workspaceId, live.channel.sectorId)
        : null;
      const sectorProfile = sectorRow?.executionProfile ?? null;
      const modelProvider = async (lane?: AiLane): Promise<ModelProvider> => {
        const effort = lane?.effort ?? sectorProfile?.effort ?? undefined;
        const credentialId = lane?.credentialId ?? live.agent.credentialId;
        if (
          sectorRow &&
          !lane?.accountId &&
          credentialId !== null &&
          credentialId === sectorProfile?.credentialId &&
          !(await sectorUses(db, sectorRow, "credential", credentialId))
        )
          throw new ModelError("auth", `${sectorRow.name} is not granted its profile credential`);
        const p = await host.opts.providerFor({
          workspaceId: live.workspaceId,
          credentialId,
          model: lane?.model ?? live.agent.model,
          ...(effort ? { effort } : {}),
        });
        if ("error" in p) throw new ModelError("auth", p.error);
        return p;
      };
      const purpose: ExecutionPurpose = live.agent.isPrimary
        ? "principal"
        : live.channel.sectorId
          ? "sector"
          : "utility";
      const inference = createInferenceService(host);
      const route = await inference.resolveRoute({
        workspaceId: live.workspaceId,
        purpose,
        sectorId: live.channel.sectorId ?? null,
        actorUserId: requester,
        mode: "server_managed_loop",
        isPrivateDm,
        agent: live.agent,
        sectorProfile,
      });
      const loopMode = route.lanes[0]?.kind === "harness" ? "harness_managed_loop" : "server_managed_loop";
      inferenceSession = await inference.openRunSession({
        workspaceId: live.workspaceId,
        route,
        mode: loopMode,
        actorUserId: requester,
        agent: live.agent,
        runId: live.runId,
        isPrivateDm,
        signal: live.controller.signal,
      });
      const remote = inferenceSession.current.remote;
      const activeModel = remote
        ? (remote.model ?? live.agent.model)
        : (inferenceSession.current.lane.model ?? live.agent.model);
      const provider = remote ? null : await modelProvider(inferenceSession.current.lane);
      testModel = provider?.kind === "fake";
      if (remote) {
        if (live.agent.isPrimary) live.runner = null;
        const plan = remote.isSharedAccount ? null : remote.runner;
        live.plan = plan;
        if (plan) {
          const isPlanOk = (m: MessageRow) =>
            canUsePlan(personOf(m), plan, {
              isPrimary: live.agent.isPrimary,
              isPrivateDm: isPrivateOwnerDm(live.channel, live.agent.id, personOf(m)),
            });
          const others = live.inbox.filter((m) => !isPlanOk(m));
          if (others.length) {
            const ids = new Set(others.map((m) => m.id));
            live.inbox = live.inbox.filter((m) => !ids.has(m.id));
            live.handles = live.handles.filter((id) => !ids.has(id));
            live.after.push(...others);
            await releaseSessions(host.deps, live.runId, [...ids]);
          }
        }
        usageModel = remote.model ? `${remote.executor}:${remote.model}` : remote.executor;
      } else usageModel = activeModel;
      if (usageModel !== live.agent.model)
        await db.update(runs).set({ model: usageModel }).where(eq(runs.id, live.runId));
      const system = await buildSystemPrompt(host, live);
      const offered = await toolsFor(host.deps, live.agent, {
        channel: live.channel,
        threadId: live.threadId,
        cloud: live.cloud,
      });
      const claudeApi = provider?.kind === "anthropic" || provider?.kind === "fake";
      const tools = offered.filter(
        (t) =>
          (!t.builtin || claudeApi || (remote !== null && t.builtin !== COMPUTER_TOOLSET)) &&
          !(draftFor && t.name === "ask_user") &&
          !(live.agent.isPrimary && remote !== null && isPrincipalBlockedRunnerTool(t.name, t.builtin)),
      );
      const baseSpecs = toolSpecs(tools);
      const pinned = await pinnedTools(db, live.agent.id, host.deps.now(), {
        isPrimary: live.agent.isPrimary,
      });
      const systemTokens = await estimateTokens(system);
      const initialBudget = await budgetTurnFor(
        host,
        live,
        system,
        systemTokens,
        baseSpecs,
        pinned,
        provider,
        activeModel,
      );
      const persistCompactionArchive = createCompactionArchiver(host, live);
      let historyEntries = await loadHistory(host, live);
      const initialCompacted = await compactMessages({
        entries: historyEntries,
        budgetTokens: initialBudget.historyBudget,
      });
      if (initialCompacted.compacted) {
        historyEntries = initialCompacted.entries;
        await persistCompactionArchive(initialCompacted);
      }
      const maxTurns = live.limits?.maxTurns ?? MAX_TURNS;
      const turnResult = await runTurns({
        host,
        live,
        system,
        systemTokens,
        tools,
        baseSpecs,
        pinned,
        remote,
        provider,
        modelProvider,
        inferenceSession,
        initialBudget,
        historyEntries,
        persistCompactionArchive,
        routineMode,
        runDeadlineMs,
        deadlineEpochMs,
        displayTimeoutMs,
        maxTurns,
        usageModel,
        usage,
        cost,
        partial,
        step,
        persistUsage,
        post,
        postCard,
        onUsageUpdate: (nextUsage: Usage, nextCost: number) => {
          usage = nextUsage;
          cost = nextCost;
        },
        onPartialUpdate: (nextPartial: string) => {
          partial = nextPartial;
        },
        onMetaUpdate: (nextModel: string, nextTestModel?: boolean) => {
          usageModel = nextModel;
          if (nextTestModel !== undefined) testModel = nextTestModel;
        },
        onLastReply: (messageId: string) => {
          lastReplyMessageId = messageId;
        },
      });
      const { finished, finalText: nextFinal } = turnResult;
      finalText = nextFinal;
      await releaseSessions(host.deps, live.runId, deferUnheard(live));
      if (!finished && live.limits) throw new StepLimit(maxTurns);

      clearInterval(beat);
      if (deadline) clearTimeout(deadline);
      live.controller.signal.throwIfAborted();
      const message = finalText ? await post(finalText, {}, { status: "done" }) : null;
      const storedOutcome = committedOutcome as StoredTerminalOutcome | null;
      if (storedOutcome !== null && storedOutcome.status !== "done") {
        finishAttempted = true;
        await finishRun(host, live, {
          status: storedOutcome.status,
          handled: storedOutcome.status === "canceled" ? "canceled" : "failed",
          messageId: null,
          finalMessageId: null,
          error: storedOutcome.error ?? undefined,
          errorCode: storedOutcome.errorCode ?? undefined,
          wouldDo: simulateCallback ? simulatedWouldDo : undefined,
          committed: true,
        });
        await closeFromOutcome();
        return;
      }
      const committedMsgId = storedOutcome !== null ? storedOutcome.finalMessageId : null;
      const replyMessageId = message?.id ?? committedMsgId;
      const status = replyMessageId || posted > 0 ? "answered" : "silent";
      const finalMessageId = replyMessageId ?? lastReplyMessageId;
      finishAttempted = true;
      await finishRun(host, live, {
        status: "done",
        handled: status,
        messageId: replyMessageId,
        finalMessageId,
        wouldDo: simulateCallback ? simulatedWouldDo : undefined,
        committed: storedOutcome !== null,
      });
      await closeFromOutcome();
      if (live.finishCompleted && !progressOf(live).budgetNoticed) {
        progressOf(live).budgetNoticed = true;
        await budgetNotices(host, live.agent, live.channel.id, personOf(live.trigger));
      }
    } catch (caught) {
      const finishCommittedIfNeeded = async (noticeMessageId: string | null = null) => {
        if (committedOutcome === null) return false;
        clearInterval(beat);
        if (deadline) clearTimeout(deadline);
        const outcome = committedOutcome as StoredTerminalOutcome;
        const msgId = outcome.status === "done" ? (outcome.finalMessageId ?? lastReplyMessageId) : null;
        const answered = Boolean(msgId || posted > 0 || (draftFor !== null && finalText));
        const handled: HandledStatus =
          outcome.status === "done"
            ? answered
              ? "answered"
              : "silent"
            : outcome.status === "canceled"
              ? "canceled"
              : "failed";
        const finishEnd: FinishEnd = {
          status: outcome.status,
          handled,
          messageId: outcome.status === "done" ? outcome.finalMessageId : noticeMessageId,
          finalMessageId: msgId,
          error: outcome.error ?? undefined,
          errorCode: outcome.errorCode ?? undefined,
          wouldDo: simulateCallback ? simulatedWouldDo : undefined,
          committed: true,
        };
        const deferIfUnfinished = () => {
          if (!live.finishCompleted) {
            live.outcomeUnresolved = true;
            enqueueUnresolvedFinish(
              host,
              live,
              outcome.status === "canceled" && host.stopped && !live.canceledBy,
              finishEnd,
            );
          }
        };
        if (finishAttempted) {
          await closeFromOutcome();
          log.error("runtime.post_commit_cleanup_failed", { runId: live.runId, err: caught });
          deferIfUnfinished();
          return true;
        }
        finishAttempted = true;
        try {
          await finishRun(host, live, finishEnd);
          await closeFromOutcome();
          if (outcome.status === "done" && live.finishCompleted && !progressOf(live).budgetNoticed) {
            progressOf(live).budgetNoticed = true;
            await budgetNotices(host, live.agent, live.channel.id, personOf(live.trigger));
          }
        } catch (cleanupErr) {
          await closeFromOutcome();
          log.error("runtime.post_commit_cleanup_failed", { runId: live.runId, err: cleanupErr });
          deferIfUnfinished();
        }
        return true;
      };
      if (!committedOutcome) {
        const stored = await readStoredTerminalOutcome();
        if (stored) recordCommittedOutcome(stored);
      }
      if (await finishCommittedIfNeeded()) return;
      if (finishAttempted && !live.finishCompleted) {
        live.outcomeUnresolved = true;
        enqueueUnresolvedFinish(host, live, false, {
          status: "done",
          handled: lastReplyMessageId || posted > 0 ? "answered" : "silent",
          messageId: null,
          finalMessageId: lastReplyMessageId,
          wouldDo: simulateCallback ? simulatedWouldDo : undefined,
          committed: false,
        });
        log.error("runtime.post_commit_cleanup_failed", { runId: live.runId, err: caught });
        return;
      }
      live.closing = true;
      const reason: unknown = live.controller.signal.reason;
      const err = reason instanceof TimeLimit ? reason : caught;
      const canceled =
        !(err instanceof TimeLimit) &&
        (err instanceof RunCanceled ||
          live.controller.signal.aborted ||
          (err instanceof RunnerCallError && err.code === "canceled"));
      await closeInference(canceled || archived ? "canceled" : "failed", err);
      clearInterval(beat);
      if (deadline) clearTimeout(deadline);
      if ((canceled || err instanceof TimeLimit) && !archived)
        archived = !(await host.agentActive(live.agent.id).catch(() => true));
      if (!archived && !(canceled && live.canceledBy !== null))
        await releaseSessions(host.deps, live.runId, deferUnheard(live));
      if (archived) {
        const waiting = live.after.splice(0).map((m) => m.id);
        await markHandled(host, live, waiting, "canceled");
        await syncSessions(host.deps, {
          workspaceId: live.workspaceId,
          runId: live.runId,
          messageIds: waiting,
          wholeRun: false,
          phase: "canceled",
        });
      }
      if (canceled || archived) {
        const cancelErrorCode = host.stopped && !live.canceledBy ? "interrupted" : null;
        if (partial.trim() && !archived && !live.draftFor)
          await post(
            partial.trim(),
            { canceled: true },
            { status: "canceled", errorCode: cancelErrorCode },
          ).catch(() => null);
        if (await finishCommittedIfNeeded()) return;
        finishAttempted = true;
        await finishRun(host, live, {
          status: "canceled",
          handled: "canceled",
          messageId: null,
          wouldDo: simulateCallback ? simulatedWouldDo : undefined,
        });
        return;
      }
      if (err instanceof HarnessError) {
        const notice = harnessNotice(live.agent.id, err);
        const errorCode = `harness.${err.code}`;
        const message = await post(notice.body, notice.meta, {
          status: "failed",
          error: err.message,
          errorCode,
        }).catch(() => null);
        if (await finishCommittedIfNeeded(message?.id ?? null)) return;
        finishAttempted = true;
        await finishRun(host, live, {
          status: "failed",
          handled: "failed",
          messageId: message?.id ?? null,
          error: err.message,
          errorCode,
          wouldDo: simulateCallback ? simulatedWouldDo : undefined,
        });
        return;
      }
      const budgetCopy: Record<string, [string, string, string]> = {
        assignment: [
          "assignment_budget_exhausted",
          "I stopped: this assignment's budget ran out.",
          "run.assignmentBudgetExhausted",
        ],
        issue_session: [
          "session_budget",
          "I stopped: this issue's spending cap per session ran out.",
          "run.sessionBudgetExhausted",
        ],
        channel: [
          "channel_budget_exhausted",
          "I stopped: this channel's monthly budget ran out.",
          "run.channelBudgetExhausted",
        ],
        sector: [
          "budget_exhausted",
          "I stopped: this sector is paused or its monthly budget ran out.",
          "run.sectorStopped",
        ],
        routine_run: ["routine_budget", "I couldn't finish this (routine_budget).", "run.failed"],
      };
      const copy =
        err instanceof BudgetExhausted
          ? (budgetCopy[err.scope] ?? [
              "budget_exhausted",
              "I stopped: my monthly budget ran out.",
              "run.budgetExhausted",
            ])
          : null;
      const code = copy
        ? copy[0]
        : err instanceof StepLimit
          ? "step_limit"
          : err instanceof TimeLimit
            ? "time_limit"
            : err instanceof ModelError
              ? err.code
              : "internal";
      if (code === "internal") log.error("runtime.run_failed", { runId: live.runId, err });
      const errorText = storableText(err instanceof Error ? err.message : String(err));
      await post(
        copy?.[1] ?? `I couldn't finish this (${code}).`,
        { bodyTemplate: copy?.[2] ?? "run.failed", templateVars: { code } },
        { status: "failed", error: errorText, errorCode: code },
      ).catch(() => null);
      if (await finishCommittedIfNeeded()) return;
      finishAttempted = true;
      await finishRun(host, live, {
        status: "failed",
        handled: "failed",
        messageId: null,
        error: errorText,
        errorCode: code,
        wouldDo: simulateCallback ? simulatedWouldDo : undefined,
      });
    } finally {
      await closeInference("failed", new Error("Run exited without closing inference session"));
    }
  });
}
