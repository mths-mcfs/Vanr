import { schema } from "@vanr/engine/db";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { toDraft } from "../drafts";
import { settleSessionsOfEndedRuns, syncSessions } from "../issue-sessions";
import { log } from "../logger";
import { type MessageRow, resumePost } from "../messages";
import { budgetNotices } from "./budget";
import { closeWaits } from "./control-waits";
import {
  ACK_REACTION,
  ACTIVE_STATUSES,
  emit,
  type FinishEnd,
  isTerminalStatus,
  type Live,
  liveOf,
  markHandled,
  personOf,
  progressOf,
  type RunEnd,
  type RuntimeHost,
  RuntimeStopping,
  TriggerGone,
} from "./state";

const { agentDrafts, agents, emojiReactions, messageDispatches, messages, runs } = schema;

export async function cleanupInterruptedRuns(host: RuntimeHost): Promise<void> {
  const at = host.deps.now();
  const { db } = host.deps;
  const dead = await db
    .select({ id: runs.id, workspaceId: runs.workspaceId })
    .from(runs)
    .where(inArray(runs.status, [...ACTIVE_STATUSES]));
  await closeWaits(host, null);
  for (const run of dead) {
    const claimed = await db
      .select({ messageId: messageDispatches.messageId })
      .from(messageDispatches)
      .where(and(eq(messageDispatches.runId, run.id), eq(messageDispatches.state, "claimed")));
    await syncSessions(host.deps, {
      workspaceId: run.workspaceId,
      runId: run.id,
      messageIds: claimed.map((r) => r.messageId),
      phase: "failed",
      reason: "interrupted",
    });
  }
  await db
    .delete(emojiReactions)
    .where(
      and(
        eq(emojiReactions.reaction, ACK_REACTION),
        eq(emojiReactions.actorType, "agent"),
        sql`exists (select 1 from ${messageDispatches} where ${messageDispatches.messageId} = ${emojiReactions.messageId} and ${messageDispatches.agentId} = ${emojiReactions.actorId} and ${messageDispatches.state} in ('claimed', 'queued'))`,
      ),
    );
  await db
    .update(messageDispatches)
    .set({ state: "handled", status: "failed" })
    .where(eq(messageDispatches.state, "queued"));
  await db.execute(sql`
    update ${messageDispatches}
    set
      state = 'handled',
      status = case ${runs.status}
        when 'done' then
          case
            when ${runs.finalMessageId} is not null
              or exists (select 1 from ${agentDrafts} where ${agentDrafts.runId} = ${runs.id})
              or exists (select 1 from ${messages} where ${messages.runId} = ${runs.id})
            then 'answered'
            else 'silent'
          end
        when 'canceled' then 'canceled'
        else 'failed'
      end
    from ${runs}
    where ${messageDispatches.runId} = ${runs.id}
      and ${messageDispatches.state} = 'claimed'
      and ${runs.status} not in (${sql.join(
        ACTIVE_STATUSES.map((s) => sql`${s}`),
        sql`, `,
      )})
      and not (${runs.status} is not distinct from 'failed' and ${runs.errorCode} is not distinct from 'interrupted')
  `);
  await settleSessionsOfEndedRuns(host.deps, ACTIVE_STATUSES);
  if (dead.length)
    await db
      .update(runs)
      .set({ status: "failed", errorCode: "interrupted", error: "Server restarted", finishedAt: at })
      .where(
        and(
          inArray(
            runs.id,
            dead.map((r) => r.id),
          ),
          inArray(runs.status, [...ACTIVE_STATUSES]),
        ),
      );
}

export async function agentActive(host: RuntimeHost, agentId: string): Promise<boolean> {
  const [row] = await host.deps.db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, agentId));
  return !!row && row.archivedAt === null;
}

function notifyRunEnd(host: RuntimeHost, live: Live): void {
  if (live.runEndNotified) return;
  live.runEndNotified = true;
  const end: RunEnd = {
    runId: live.runId,
    workspaceId: live.workspaceId,
    agentId: live.agent.id,
    channelId: live.channel.id,
    threadId: live.threadId,
    status: live.status === "done" || live.status === "canceled" ? live.status : "failed",
    errorCode: live.errorCode ?? null,
  };
  for (const listener of host.runEndListeners) {
    try {
      listener(end);
    } catch (err) {
      log.error("runtime.run_end_listener_failed", { runId: live.runId, err });
    }
  }
}

export function ended(host: RuntimeHost, live: Live): Promise<void> {
  const { runId } = live;
  return host.admit(live.key, async () => {
    host.live.delete(runId);
    if (host.byKey.get(live.key) === runId) host.byKey.delete(live.key);
    if (live.finishCompleted && !live.outcomeUnresolved) {
      notifyRunEnd(host, live);
    } else if (
      !live.finishCompleted &&
      !live.outcomeUnresolved &&
      !host.unresolvedFinishes.some((item) => item.live.runId === runId)
    ) {
      live.outcomeUnresolved = true;
      enqueueUnresolvedFinish(host, live, false, {
        status: "failed",
        handled: "failed",
        messageId: null,
        error: "Run ended before finalization",
        errorCode: "internal",
        generic: true,
      });
    }
    let queued: MessageRow[] | null = null;
    let taken = 0;
    try {
      queued = await host.current(live.after);
      const kept = new Set(queued.map((q) => q.id));
      const dropped = live.after.filter((m) => !kept.has(m.id)).map((m) => m.id);
      if (dropped.length > 0) await markHandled(host, live, dropped, "canceled");
      for (;;) {
        const next = queued[taken];
        if (!next) return;
        try {
          await host.startRun({
            ...live,
            trigger: next,
            replyMeta: undefined,
            limits: undefined,
            deadlineAt: undefined,
          });
          taken++;
          break;
        } catch (err) {
          if (!(err instanceof TriggerGone)) throw err;
          await markHandled(host, live, [next.id], "canceled");
          taken++;
        }
      }
      const rest = queued.slice(taken);
      const nextLive = liveOf(host, live.key);
      if (!nextLive) return;
      for (const row of rest) {
        const [now] = await host.current([row]);
        if (now) await host.steer(nextLive, now);
        else await markHandled(host, live, [row.id], "canceled");
        taken++;
      }
    } catch (err) {
      if (!(err instanceof RuntimeStopping)) log.error("runtime.followup_failed", { runId, err });
      const left = (queued ?? live.after).slice(taken).map((m) => m.id);
      await failLeft(host, live, left).catch((failed) => {
        log.error("runtime.followup_unfailed", { runId, err: failed });
        host.unfailed.push({ live, messageIds: left });
      });
    }
  });
}

export async function failLeft(host: RuntimeHost, live: Live, messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;
  const waiting = await host.deps.db
    .select({ messageId: messageDispatches.messageId })
    .from(messageDispatches)
    .where(
      and(
        inArray(messageDispatches.messageId, messageIds),
        eq(messageDispatches.agentId, live.agent.id),
        ne(messageDispatches.state, "handled"),
      ),
    );
  const still = new Set(waiting.map((d) => d.messageId));
  await markHandled(
    host,
    live,
    messageIds.filter((id) => still.has(id)),
    "failed",
  );
  await syncSessions(host.deps, {
    workspaceId: live.workspaceId,
    runId: live.runId,
    messageIds,
    wholeRun: false,
    phase: "failed",
    reason: "interrupted",
  });
}

async function resolveStoredFinish(
  host: RuntimeHost,
  live: Live,
  stored: {
    status: "done" | "failed" | "canceled";
    finalMessageId: string | null;
    errorCode: string | null;
  },
  fallback: FinishEnd,
  fallbackErrorCode: string | null,
  swallowLookupErrors: boolean,
): Promise<{
  status: "done" | "failed" | "canceled";
  handled: FinishEnd["handled"];
  messageId: string | null;
  errorCode: string | null;
}> {
  if (stored.status === "done") {
    let answered = Boolean(stored.finalMessageId);
    if (!answered) {
      const lookup = async () => {
        if (live.draftFor) {
          const drafts = await host.deps.db
            .select({ id: agentDrafts.id })
            .from(agentDrafts)
            .where(eq(agentDrafts.runId, live.runId))
            .limit(1);
          if (drafts.length > 0) return true;
        }
        const msgs = await host.deps.db
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.runId, live.runId))
          .limit(1);
        return msgs.length > 0;
      };
      answered = swallowLookupErrors ? await lookup().catch(() => Boolean(live.draftFor)) : await lookup();
    }
    return {
      status: "done",
      handled: answered ? "answered" : "silent",
      messageId: stored.finalMessageId ?? null,
      errorCode: null,
    };
  }
  if (stored.status === "canceled") {
    return {
      status: "canceled",
      handled: "canceled",
      messageId: null,
      errorCode: stored.errorCode ?? null,
    };
  }
  return {
    status: "failed",
    handled: "failed",
    messageId: fallback.status === "failed" ? fallback.messageId : null,
    errorCode: stored.errorCode ?? fallbackErrorCode,
  };
}

export function enqueueUnresolvedFinish(
  host: RuntimeHost,
  live: Live,
  interrupted: boolean,
  fallback: FinishEnd,
): void {
  const existing = host.unresolvedFinishes.find((item) => item.live.runId === live.runId);
  if (!existing) {
    host.unresolvedFinishes.push({ live, interrupted, fallback });
    return;
  }
  if (!fallback.generic && existing.fallback.generic) {
    existing.interrupted = interrupted;
    existing.fallback = fallback;
  }
}

function removeUnresolvedFinish(host: RuntimeHost, runId: string): void {
  const idx = host.unresolvedFinishes.findIndex((item) => item.live.runId === runId);
  if (idx !== -1) host.unresolvedFinishes.splice(idx, 1);
}

async function completeFinishSteps(
  host: RuntimeHost,
  live: Live,
  resolved: {
    status: "done" | "failed" | "canceled";
    handled: FinishEnd["handled"];
    messageId: string | null;
    errorCode: string | null;
  },
  interrupted: boolean,
): Promise<void> {
  const { db } = host.deps;
  const progress = progressOf(live);
  const effectiveInterrupted =
    resolved.status === "canceled" && (interrupted || resolved.errorCode === "interrupted");

  let effectiveMessageId = resolved.messageId ?? progress.recoveredMessageId ?? null;
  if (!live.draftFor && !progress.replySettled) {
    if (resolved.status === "done") {
      if (effectiveMessageId) {
        const [replyRow] = await db.select().from(messages).where(eq(messages.id, effectiveMessageId));
        if (replyRow?.effectsPending && !replyRow.deletedAt) {
          await resumePost(host.deps, replyRow, live.channel);
        }
      }
    } else if (progress.terminalPostClientIds.size > 0) {
      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, live.channel.id),
            eq(messages.authorId, live.agent.id),
            inArray(messages.clientId, [...progress.terminalPostClientIds]),
          ),
        )
        .orderBy(asc(messages.createdAt), asc(messages.id));
      for (const row of rows) {
        if (row.effectsPending && !row.deletedAt) {
          await resumePost(host.deps, row, live.channel);
        }
        if (
          !row.deletedAt &&
          !effectiveMessageId &&
          resolved.status === "failed" &&
          resolved.errorCode?.startsWith("harness.") &&
          progress.terminalHarnessNoticeClientId &&
          row.clientId === progress.terminalHarnessNoticeClientId
        ) {
          effectiveMessageId = row.id;
          progress.recoveredMessageId = row.id;
        }
      }
    }
    progress.replySettled = true;
  }
  if (live.draftFor && progress.terminalDraftIds.size > 0) {
    const pendingIds = [...progress.terminalDraftIds].filter((id) => !progress.publishedDraftIds.has(id));
    if (pendingIds.length > 0) {
      const rows = await db
        .select()
        .from(agentDrafts)
        .where(inArray(agentDrafts.id, pendingIds))
        .orderBy(asc(agentDrafts.createdAt), asc(agentDrafts.id));
      for (const draftRow of rows) {
        progress.publishedDraftIds.add(draftRow.id);
        host.deps.hub.toUser(
          live.workspaceId,
          live.draftFor,
          { type: "draft.created", draft: toDraft(draftRow) },
          { channelId: live.channel.id },
        );
      }
      for (const id of pendingIds) progress.publishedDraftIds.add(id);
    }
  }
  if (!progress.waitsClosed) {
    await closeWaits(host, live.runId);
    progress.waitsClosed = true;
  }
  await markHandled(host, live, live.handles, resolved.handled, { strictAck: true, progress });
  if (!progress.sessionSynced) {
    await syncSessions(host.deps, {
      workspaceId: live.workspaceId,
      runId: live.runId,
      messageIds: live.handles,
      phase: resolved.status === "failed" || effectiveInterrupted ? "failed" : resolved.status,
      reason: effectiveInterrupted
        ? "interrupted"
        : resolved.status === "failed"
          ? (resolved.errorCode ?? "failed")
          : null,
    });
    progress.sessionSynced = true;
  }
  live.status = resolved.status;
  live.errorCode = resolved.errorCode;
  if (!progress.terminalEmitted) {
    if (resolved.status === "canceled") {
      emit(host, live, { type: "run.stopped", actorUserId: live.canceledBy });
    } else {
      emit(host, live, {
        type: "run.completed",
        status: resolved.status,
        messageId: effectiveMessageId,
        ...(resolved.errorCode ? { errorCode: resolved.errorCode } : {}),
      });
    }
    progress.terminalEmitted = true;
  }
  live.finishCompleted = true;
  live.outcomeUnresolved = false;
  removeUnresolvedFinish(host, live.runId);
  emit(host, live, { type: "run.idle" });
}

export async function retryUnresolvedFinishes(host: RuntimeHost): Promise<void> {
  if (host.unresolvedFinishes.length === 0) return;
  const { db } = host.deps;
  for (const item of [...host.unresolvedFinishes]) {
    if (item.retrying) continue;
    const { live } = item;
    if (live.finishCompleted) {
      removeUnresolvedFinish(host, live.runId);
      continue;
    }
    item.retrying = true;
    try {
      let stored: { status: string; finalMessageId: string | null; errorCode: string | null } | null;
      try {
        const rows = await db
          .select({ status: runs.status, finalMessageId: runs.finalMessageId, errorCode: runs.errorCode })
          .from(runs)
          .where(eq(runs.id, live.runId));
        stored = rows[0] ?? null;
      } catch (err) {
        log.warn("runtime.finish_retry_read_failed", { runId: live.runId, err });
        continue;
      }
      if (!stored) {
        removeUnresolvedFinish(host, live.runId);
        continue;
      }
      if (!isTerminalStatus(stored.status)) {
        try {
          await finishRun(host, live, item.fallback);
          if (live.finishCompleted) {
            removeUnresolvedFinish(host, live.runId);
            notifyRunEnd(host, live);
            if (live.status === "done" && !progressOf(live).budgetNoticed) {
              progressOf(live).budgetNoticed = true;
              await budgetNotices(host, live.agent, live.channel.id, personOf(live.trigger)).catch(() => {});
            }
          }
        } catch (err) {
          log.warn("runtime.finish_retry_failed", { runId: live.runId, err });
          live.outcomeUnresolved = true;
        }
        continue;
      }
      try {
        const fallbackErrorCode = item.fallback.errorCode ?? (item.interrupted ? "interrupted" : null);
        const resolved = await resolveStoredFinish(
          host,
          live,
          { ...stored, status: stored.status },
          item.fallback,
          fallbackErrorCode,
          false,
        );
        await completeFinishSteps(host, live, resolved, item.interrupted);
        notifyRunEnd(host, live);
        if (resolved.status === "done" && !progressOf(live).budgetNoticed) {
          progressOf(live).budgetNoticed = true;
          await budgetNotices(host, live.agent, live.channel.id, personOf(live.trigger)).catch(() => {});
        }
      } catch (err) {
        log.warn("runtime.finish_retry_failed", { runId: live.runId, err });
        live.outcomeUnresolved = true;
      }
    } finally {
      item.retrying = false;
    }
  }
}

export async function finishRun(host: RuntimeHost, live: Live, end: FinishEnd): Promise<void> {
  const { db } = host.deps;
  const interrupted = end.status === "canceled" && host.stopped && !live.canceledBy;
  const errorCode = end.errorCode ?? (interrupted ? "interrupted" : null);
  let effectiveStatus = end.status;
  let effectiveHandled = end.handled;
  let effectiveMessageId = end.messageId;
  let effectiveErrorCode = errorCode;
  let updated: { id: string }[];
  try {
    updated = await db
      .update(runs)
      .set({
        status: end.status,
        finishedAt: host.deps.now(),
        error: end.error ?? null,
        errorCode,
        finalMessageId: end.status === "done" ? (end.finalMessageId ?? null) : null,
        ...(end.wouldDo !== undefined ? { wouldDo: end.wouldDo } : {}),
      })
      .where(and(eq(runs.id, live.runId), inArray(runs.status, [...ACTIVE_STATUSES])))
      .returning({ id: runs.id });
  } catch (err) {
    live.outcomeUnresolved = true;
    enqueueUnresolvedFinish(host, live, interrupted, end);
    log.error("runtime.finish_update_failed", { runId: live.runId, err });
    await closeWaits(host, live.runId).catch(() => {});
    emit(host, live, { type: "run.idle" });
    return;
  }
  if (updated.length === 0 && !end.committed) {
    let stored: { status: string; finalMessageId: string | null; errorCode: string | null } | null;
    try {
      const rows = await db
        .select({ status: runs.status, finalMessageId: runs.finalMessageId, errorCode: runs.errorCode })
        .from(runs)
        .where(eq(runs.id, live.runId));
      stored = rows[0] ?? null;
    } catch (err) {
      live.outcomeUnresolved = true;
      enqueueUnresolvedFinish(host, live, interrupted, end);
      log.warn("runtime.finish_outcome_unresolved", { runId: live.runId, err });
      await closeWaits(host, live.runId).catch(() => {});
      emit(host, live, { type: "run.idle" });
      return;
    }
    if (!stored || !isTerminalStatus(stored.status)) {
      live.outcomeUnresolved = true;
      if (stored) enqueueUnresolvedFinish(host, live, interrupted, end);
      else removeUnresolvedFinish(host, live.runId);
      log.warn("runtime.finish_outcome_unresolved", {
        runId: live.runId,
        status: stored?.status ?? "missing",
      });
      await closeWaits(host, live.runId).catch(() => {});
      emit(host, live, { type: "run.idle" });
      return;
    }
    const resolved = await resolveStoredFinish(
      host,
      live,
      { ...stored, status: stored.status },
      end,
      effectiveErrorCode,
      true,
    );
    effectiveStatus = resolved.status;
    effectiveHandled = resolved.handled;
    effectiveMessageId = resolved.messageId;
    effectiveErrorCode = resolved.errorCode;
  }
  live.status = effectiveStatus;
  try {
    await completeFinishSteps(
      host,
      live,
      {
        status: effectiveStatus,
        handled: effectiveHandled,
        messageId: effectiveMessageId,
        errorCode: effectiveErrorCode,
      },
      interrupted,
    );
  } catch (err) {
    live.outcomeUnresolved = true;
    enqueueUnresolvedFinish(host, live, interrupted, {
      ...end,
      status: effectiveStatus,
      handled: effectiveHandled,
      messageId: effectiveMessageId,
      errorCode: effectiveErrorCode ?? undefined,
      committed: true,
      generic: false,
    });
    log.error("runtime.post_commit_cleanup_failed", { runId: live.runId, err });
    emit(host, live, { type: "run.idle" });
  }
}
