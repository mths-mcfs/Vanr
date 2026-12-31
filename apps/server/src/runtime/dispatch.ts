import type { Message, MessageMeta } from "@vanr/contract";
import { RiskTracker } from "@vanr/core/effects";
import { parseMentions } from "@vanr/core/text";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { type AgentRow, agentNames } from "../agents";
import { assignmentRouting } from "../assignments/tools";
import type { ChannelRow } from "../channels";
import type { AppDeps } from "../context";
import { admitIssueWork, releaseSessions, syncSessions } from "../issue-sessions";
import { log } from "../logger";
import type { MessageRow } from "../messages";
import { mayStopRun } from "../run-access";
import { canUsePlan, withPlanOwner, withPlanOwners } from "../runners/plans";
import { cloudComputer, personMayUseRunner } from "../runners/runners";
import { draftTarget } from "./intake";
import { type BlockReason, isStopRequest, type RouteAgent, route } from "./route";
import {
  apiBudgetGates,
  emit,
  ending,
  type Live,
  liveOf,
  markHandled,
  personOf,
  RunCanceled,
  type RunFence,
  type RunLimits,
  type RuntimeHost,
  RuntimeStopping,
  requesterOf,
  resolveDeadlineMs,
  type StartRunInput,
  stopInfo,
  TriggerGone,
  whatOf,
} from "./state";

const {
  agentEnvironments,
  agents,
  channelMemberships,
  members,
  messageDispatches,
  messages,
  runners,
  runs,
  threads,
} = schema;

export async function routeMessage(
  deps: AppDeps,
  channel: ChannelRow,
  post: Pick<MessageRow, "authorId" | "body" | "threadId" | "meta">,
) {
  const { db } = deps;
  if (!(await assignmentRouting(deps, post))) return null;

  const handles = post.meta.workedIssue ? [] : parseMentions(post.body);
  const mentioned = handles.length
    ? await db
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, channel.workspaceId),
            inArray(agents.handle, handles),
            isNull(agents.archivedAt),
          ),
        )
    : [];
  mentioned.sort((a, b) => handles.indexOf(a.handle) - handles.indexOf(b.handle));
  const inChannel = await db
    .select({ agent: agents, mode: channelMemberships.replyMode })
    .from(channelMemberships)
    .innerJoin(agents, eq(agents.id, channelMemberships.memberId))
    .where(
      and(
        eq(channelMemberships.channelId, channel.id),
        eq(channelMemberships.memberType, "agent"),
        isNull(agents.archivedAt),
      ),
    );
  let threadAgentIds: string[] = [];
  let mutedAgentIds: string[] = [];
  if (post.threadId) {
    const [thread] = await db
      .select({ muted: threads.mutedAgentIds })
      .from(threads)
      .where(eq(threads.id, post.threadId));
    mutedAgentIds = thread?.muted ?? [];
    const spoke = await db
      .selectDistinct({ id: messages.authorId })
      .from(messages)
      .where(
        and(
          eq(messages.authorKind, "agent"),
          or(eq(messages.threadId, post.threadId), eq(messages.id, post.threadId)),
        ),
      );
    threadAgentIds = spoke.map((s) => s.id);
  }
  const byId = new Map<string, AgentRow>(
    [...mentioned, ...inChannel.map((m) => m.agent)].map((a) => [a.id, a]),
  );
  const talkers = new Map(
    (await withPlanOwners(db, [...byId.values()], { sectorId: channel.sectorId })).map((a) => [a.id, a]),
  );
  const talker = (a: AgentRow) => talkers.get(a.id) ?? { ...a, planOwnerUserId: null };
  const routed = route({
    authorUserId: post.authorId,
    mentioned: mentioned.map(talker),
    inChannel: inChannel.map((m) => ({ agent: talker(m.agent), mode: m.mode })),
    isDm: channel.kind === "dm",
    threadAgentIds,
    mutedAgentIds,
  });
  return { mentioned, threadAgentIds, byId, talker, routed };
}

export async function onPersonMessage(
  host: RuntimeHost,
  input: {
    workspaceId: string;
    channel: ChannelRow;
    message: Message;
    delivery?: "now" | "queue";
  },
): Promise<void> {
  const { db, hub } = host.deps;
  const { workspaceId, channel, message } = input;
  if (message.author.type !== "person" || message.meta.feedback) return;
  const [row] = await db.select().from(messages).where(eq(messages.id, message.id));
  if (!row || row.channelId !== channel.id || row.workspaceId !== workspaceId) return;
  const routing = await routeMessage(host.deps, channel, row);
  if (!routing) return;
  const { mentioned, threadAgentIds, byId, talker, routed } = routing;
  const reached = new Set(
    (
      await db
        .select({ agentId: messageDispatches.agentId })
        .from(messageDispatches)
        .leftJoin(runs, eq(runs.id, messageDispatches.runId))
        .where(
          and(
            eq(messageDispatches.messageId, row.id),
            sql`(${messageDispatches.state} = 'handled' or (${messageDispatches.state} = 'claimed' and not (${runs.status} is not distinct from 'failed' and ${runs.errorCode} is not distinct from 'interrupted')))`,
          ),
        )
    ).map((d) => d.agentId),
  );

  const threadId = row.threadId ?? (row.meta.spawnsThread ? row.id : null);
  const blocked: { agent: RouteAgent; reason: BlockReason | "budget" }[] = [...routed.blocked];
  const plan: { agent: AgentRow; key: string; live: Live | undefined }[] = [];
  const candidates: typeof plan = [];
  for (const target of routed.targets) {
    const agent = byId.get(target.id);
    if (!agent || reached.has(agent.id)) continue;
    const key = `${agent.id}:${channel.id}:${threadId ?? "-"}`;
    const running = host.byKey.get(key);
    const live = running ? host.live.get(running) : undefined;
    if (!live && apiBudgetGates(agent) && (await host.budgetCheck(agent)) === "exhausted") {
      blocked.push({ agent: talker(agent), reason: "budget" });
      continue;
    }
    candidates.push({ agent, key, live });
  }
  const verdicts = await Promise.all(
    candidates.map((c) =>
      routed.reason === "auto" && !c.live
        ? host.triage(c.agent, row, channel).catch((err: unknown) => {
            log.warn("runtime.triage_failed", { agentId: c.agent.id, messageId: row.id, err: String(err) });
            return "reply" as const;
          })
        : Promise.resolve("reply" as const),
    ),
  );
  candidates.forEach((c, i) => {
    if (verdicts[i] === "reply") plan.push(c);
    else if (verdicts[i] === "skip") blocked.push({ agent: talker(c.agent), reason: "triage" });
  });
  if (plan.length === 0 && blocked.length === 0) return;
  for (const b of blocked) await blockMessage(host, row, channel, b.agent, b.reason);
  if (plan.length) {
    await db
      .insert(messageDispatches)
      .values(plan.map((p) => ({ messageId: row.id, agentId: p.agent.id, state: "routed" as const })))
      .onConflictDoNothing();
  }
  hub.toChannel(channel.id, {
    type: "message.routed",
    messageId: row.id,
    viewedBy: [...plan.map((p) => p.agent.id), ...blocked.map((b) => b.agent.id)],
    claimedBy: plan.map((p) => p.agent.id),
    blocked: blocked.map((b) => ({ agentId: b.agent.id, reason: b.reason })),
  });
  const volunteered = mentioned.length === 0 && channel.kind !== "dm" && threadAgentIds.length === 0;
  for (const p of plan)
    await host.admit(p.key, async () => {
      const [current] = await host.current([row]);
      if (!current) return;
      const live = liveOf(host, p.key);
      if (live?.after.some((m) => m.id === current.id)) return;
      if (live && input.delivery === "queue" && !isStopRequest(current.body))
        await enqueueMessage(host, live, current);
      else if (live) await steer(host, live, current);
      else
        await host
          .startRun({
            agent: p.agent,
            channel,
            threadId,
            key: p.key,
            trigger: current,
            replyMeta: volunteered ? { joined: true } : undefined,
          })
          .catch((err: unknown) => {
            if (!(err instanceof TriggerGone)) throw err;
          });
    });
}

export async function runFor(
  host: RuntimeHost,
  input: {
    agent: AgentRow;
    channel: ChannelRow;
    trigger: MessageRow;
    replyMeta?: MessageMeta;
    limits?: RunLimits;
    deadlineAt?: Date | number;
    fence?: RunFence;
    admit?: () => Promise<boolean>;
  },
): Promise<
  | { ok: true; runId: string; done: Promise<void> }
  | { ok: false; code: "budget" | "personal_plan" | "busy" | "fenced" | "archived" }
> {
  const { agent, channel, trigger } = input;
  if (trigger.channelId !== channel.id || trigger.workspaceId !== channel.workspaceId)
    throw new Error(`runFor: message ${trigger.id} is not of channel ${channel.id}`);
  const { fence } = input;
  const stale = () => fence !== undefined && fence.token < (host.fences.get(fence.key) ?? fence.token);
  if (fence) {
    if (stale()) return { ok: false, code: "fenced" };
    host.fences.set(fence.key, fence.token);
  }
  const [current] = await host.deps.db
    .select({ archivedAt: agents.archivedAt })
    .from(agents)
    .where(eq(agents.id, agent.id));
  if (!current || current.archivedAt) return { ok: false, code: "archived" };
  const planOwner = (await withPlanOwner(host.deps.db, agent, { sectorId: channel.sectorId }))
    .planOwnerUserId;
  if (planOwner !== null && planOwner !== personOf(trigger)) return { ok: false, code: "personal_plan" };
  if (stale()) return { ok: false, code: "fenced" };
  const threadId = trigger.threadId ?? (trigger.meta.spawnsThread ? trigger.id : null);
  const key = `${agent.id}:${channel.id}:${threadId ?? "-"}`;
  for (;;) {
    const entry = await host.admit(key, async () => {
      if (stale()) return { kind: "fenced" as const };
      const running = liveOf(host, key);
      const deadlineAt = resolveDeadlineMs(input.limits, input.deadlineAt);
      if (!running) {
        if (apiBudgetGates(agent) && (await host.budgetCheck(agent)) === "exhausted")
          return { kind: "budget" as const };
        const runId = await host.startRun({
          agent,
          channel,
          threadId,
          key,
          trigger,
          replyMeta: input.replyMeta,
          limits: input.limits,
          deadlineAt,
        });
        return { kind: "started" as const, runId };
      }
      if (input.limits || deadlineAt !== undefined) return { kind: "busy" as const };
      if (fence && (await defers(host, running, trigger)))
        return { kind: "wait" as const, done: running.done };
      if (fence) running.fence = fence;
      const steered = await steer(host, running, trigger, !fence);
      if (steered === null && fence) return { kind: "wait" as const, done: running.done };
      const took = steered ?? running.runId;
      const intoRun = host.live.get(took);
      if (fence && intoRun) intoRun.fence = fence;
      return { kind: "joined" as const, took, done: intoRun?.done ?? running.done };
    });
    if (entry.kind === "budget" || entry.kind === "busy" || entry.kind === "fenced")
      return { ok: false, code: entry.kind };
    if (entry.kind === "wait") {
      await entry.done;
      if (stale()) return { ok: false, code: "fenced" };
      continue;
    }
    if (entry.kind === "joined") {
      if (!(await admitted(host, input.admit, entry.took, fence))) {
        host.cancel(entry.took, null, fence);
        return { ok: false, code: "fenced" };
      }
      return { ok: true, runId: entry.took, done: entry.done };
    }
    return finalizeStarted(host, entry.runId, input.admit, fence, stale);
  }
}

async function finalizeStarted(
  host: RuntimeHost,
  runId: string,
  admit: (() => Promise<boolean>) | undefined,
  fence: RunFence | undefined,
  stale: () => boolean,
): Promise<{ ok: true; runId: string; done: Promise<void> } | { ok: false; code: "fenced" }> {
  const started = host.live.get(runId);
  if (started && fence) {
    if (stale()) {
      if (!started.fence) host.cancel(runId, null);
      return { ok: false, code: "fenced" };
    }
    started.fence = fence;
  }
  if (!(await admitted(host, admit, runId, fence))) {
    host.cancel(runId, null, fence);
    return { ok: false, code: "fenced" };
  }
  return { ok: true, runId, done: started?.done ?? Promise.resolve() };
}

async function blockMessage(
  host: RuntimeHost,
  row: MessageRow,
  channel: ChannelRow,
  agent: RouteAgent,
  reason: BlockReason | "budget",
): Promise<void> {
  const { db, hub } = host.deps;
  await syncSessions(host.deps, {
    workspaceId: channel.workspaceId,
    runId: null,
    messageIds: [row.id],
    agentId: agent.id,
    phase: "failed",
    reason,
  });
  await db
    .insert(messageDispatches)
    .values({ messageId: row.id, agentId: agent.id, state: "blocked", status: "blocked", reason })
    .onConflictDoUpdate({
      target: [messageDispatches.messageId, messageDispatches.agentId],
      set: { state: "blocked", status: "blocked", reason },
    });
  if (reason === "triage") return;
  const names = await agentNames(db, [agent.id]);
  const name = names.get(agent.id)?.name ?? "";
  const text =
    reason === "audience"
      ? `${name} doesn't answer you here.`
      : reason === "personal_plan"
        ? `${name} thinks with the personal plan of whoever paired its runner and only answers that person.`
        : reason === "budget"
          ? `${name} is out of budget this month.`
          : reason === "silent"
            ? `${name} is set to stay silent in this channel.`
            : `${name} isn't in this conversation.`;
  hub.toUser(channel.workspaceId, row.authorId, {
    type: "run.agent_unavailable",
    agentId: agent.id,
    channelId: channel.id,
    threadId: row.threadId,
    messageId: row.id,
    reason,
    text,
  });
}

export function messageChanged(host: RuntimeHost, row: MessageRow): void {
  const swap = (list: MessageRow[]) =>
    row.deletedAt ? list.filter((m) => m.id !== row.id) : list.map((m) => (m.id === row.id ? row : m));
  for (const live of host.live.values()) {
    live.inbox = swap(live.inbox);
    live.after = swap(live.after);
  }
  for (const attempt of host.steering.get(row.id) ?? []) attempt.row = row;
}

async function enqueueMessage(host: RuntimeHost, live: Live, row: MessageRow): Promise<void> {
  live.after.push(row);
  try {
    await host.deps.db
      .insert(messageDispatches)
      .values({ messageId: row.id, agentId: live.agent.id, state: "queued", runId: live.runId })
      .onConflictDoUpdate({
        target: [messageDispatches.messageId, messageDispatches.agentId],
        set: { state: "queued", runId: live.runId },
      });
  } catch (err) {
    live.after = live.after.filter((m) => m.id !== row.id);
    throw err;
  }
  host.deps.hub.toChannel(live.channel.id, {
    type: "message.queued",
    messageId: row.id,
    agentId: live.agent.id,
    ...(live.draftFor ? {} : { runId: live.runId }),
  });
}

export async function steerNow(host: RuntimeHost, messageId: string): Promise<boolean> {
  let steered = false;
  for (const live of [...host.live.values()]) {
    if (ending(live) || !live.after.some((m) => m.id === messageId)) continue;
    steered =
      (await host.admit(live.key, async () => {
        const at = live.after.findIndex((m) => m.id === messageId);
        const row = live.after[at];
        if (!row || ending(live) || host.live.get(live.runId) !== live) return false;
        live.after = live.after.filter((m) => m.id !== messageId);
        try {
          return (await steer(host, live, row)) !== null;
        } catch (err) {
          const [now] = await host.current([row]).catch(() => [row]);
          if (now && !live.after.some((m) => m.id === messageId)) live.after.splice(at, 0, now);
          throw err;
        }
      })) || steered;
  }
  return steered;
}

async function admitted(
  host: RuntimeHost,
  admit: (() => Promise<boolean>) | undefined,
  runId: string,
  fence?: RunFence,
): Promise<boolean> {
  if (!admit) return true;
  try {
    return await admit();
  } catch (err) {
    host.cancel(runId, null, fence);
    throw err;
  }
}

async function defers(host: RuntimeHost, live: Live, row: MessageRow, stop?: boolean): Promise<boolean> {
  const who = personOf(row);
  const stops = stop ?? (await stopsRun(host, live, row));
  let barred = false;
  if (who !== null && who !== requesterOf(live.trigger) && !stops) {
    const machine = live.runner ?? (live.cloud ? cloudComputer(live.agent) : null);
    barred =
      machine !== null &&
      !(await personMayUseRunner(host.deps.db, { workspaceId: live.workspaceId, userId: who }, machine));
  }
  if (ending(live)) return true;
  if (live.plan && !canUsePlan(who, live.plan)) return true;
  if (live.draftFor && who !== live.draftFor && !stops) return true;
  if (!stops && who !== null && who !== live.person.id && live.person.pinned) return true;
  return barred;
}

async function stopsRun(host: RuntimeHost, live: Live, row: MessageRow): Promise<boolean> {
  const who = personOf(row);
  if (who === null || !isStopRequest(row.body)) return false;
  const [member] = await host.deps.db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.workspaceId, live.workspaceId), eq(members.userId, who)));
  return !!member && mayStopRun({ userId: who, role: member.role }, stopInfo(live));
}

export async function steer(
  host: RuntimeHost,
  live: Live,
  row: MessageRow,
  keep = true,
): Promise<string | null> {
  const attempt = { row };
  const attempts = host.steering.get(row.id) ?? new Set();
  attempts.add(attempt);
  host.steering.set(row.id, attempts);
  try {
    return await steerAs(host, live, row, keep, attempt);
  } finally {
    attempts.delete(attempt);
    if (attempts.size === 0 && host.steering.get(row.id) === attempts) host.steering.delete(row.id);
  }
}

async function steerAs(
  host: RuntimeHost,
  live: Live,
  row: MessageRow,
  keep: boolean,
  attempt: { row: MessageRow },
): Promise<string | null> {
  const { db } = host.deps;
  const stop = await stopsRun(host, live, row);
  if (!(await defers(host, live, row, stop))) {
    await db
      .insert(messageDispatches)
      .values({ messageId: row.id, agentId: live.agent.id, state: "claimed", runId: live.runId })
      .onConflictDoUpdate({
        target: [messageDispatches.messageId, messageDispatches.agentId],
        set: { state: "claimed", runId: live.runId },
      });
    if (!ending(live)) {
      const took = await into(host, live, row, stop, attempt);
      if (took !== null) return took;
    } else if (stop) await markHandled(host, live, [row.id], "canceled");
  }
  if (keep && !(ending(live) && stop)) live.after.push(row);
  return null;
}

async function into(
  host: RuntimeHost,
  live: Live,
  row: MessageRow,
  stop: boolean,
  attempt: { row: MessageRow },
): Promise<string | null> {
  const who = personOf(row);
  if (who !== null && who !== live.person.id) live.person.id = null;
  emit(host, live, { type: "run.steered", messageId: row.id, ...(stop ? { stop: true } : {}) });
  if (who !== null && !stop) await host.ack(live.channel.id, live.agent.id, row.id, true);
  if (stop) {
    live.handles.push(row.id);
    live.canceledBy = row.authorId;
    live.controller.abort(new RunCanceled());
    return live.runId;
  }
  const q = live.waitingQuestion;
  if (q && !row.meta.workedIssue) {
    const now = attempt.row;
    if (now.deletedAt) {
      await markHandled(host, live, [row.id], "canceled");
      return live.runId;
    }
    const text = now.body.replace(/@[a-z0-9][a-z0-9_-]{1,31}/gi, "").trim() || now.body;
    const answered = await host.answerQuestion(q.id, text, row.authorId, () => live.handles.push(row.id));
    if (answered && answered !== "not_asked") return live.runId;
  }
  const waiting = live.status === "paused_for_input" || live.status === "paused_for_approval";
  const admittedWork = await admitIssueWork(
    host.deps,
    row,
    live.runId,
    waiting ? "waiting" : "running",
  ).catch(async (err) => {
    await markHandled(host, live, [row.id], "failed");
    await syncSessions(host.deps, {
      workspaceId: live.workspaceId,
      runId: live.runId,
      messageIds: [row.id],
      wholeRun: false,
      phase: "failed",
      reason: "interrupted",
    });
    throw err;
  });
  if (!admittedWork) {
    await markHandled(host, live, [row.id], "canceled");
    return live.runId;
  }
  if (ending(live)) {
    await releaseSessions(host.deps, live.runId, [row.id]);
    return null;
  }
  const now = attempt.row;
  if (now.deletedAt) {
    await markHandled(host, live, [row.id], "canceled");
    return live.runId;
  }
  live.handles.push(row.id);
  live.inbox.push(now);
  return live.runId;
}

export async function startRun(host: RuntimeHost, input: StartRunInput): Promise<string> {
  const { db, hub } = host.deps;
  const { agent, channel } = input;
  if (host.stopped) throw new RuntimeStopping();
  const runId = newId("run");
  const at = host.deps.now();
  const [runner] = agent.environmentId
    ? await db.select().from(runners).where(eq(runners.id, agent.environmentId))
    : [];
  const [env] =
    runner || !host.deps.cloud
      ? []
      : await db
          .select({ cloud: agentEnvironments.cloud })
          .from(agentEnvironments)
          .where(eq(agentEnvironments.agentId, agent.id));
  const draftFor = await draftTarget(host, agent, channel, input.trigger, input.threadId);
  const trigger = await db.transaction(async (tx) => {
    const [locked] = await tx.select().from(messages).where(eq(messages.id, input.trigger.id)).for("update");
    if (locked?.deletedAt) return null;
    const row = locked ?? input.trigger;
    await tx.insert(runs).values({
      id: runId,
      draftForUserId: draftFor,
      workspaceId: channel.workspaceId,
      agentId: agent.id,
      channelId: channel.id,
      sectorId: channel.sectorId ?? null,
      threadId: input.threadId,
      sourceMessageId: row.id,
      status: "queued",
      what: whatOf(row.body),
      model: agent.model,
      createdAt: at,
    });
    return row;
  });
  if (!trigger) throw new TriggerGone();
  await db
    .insert(messageDispatches)
    .values({ messageId: trigger.id, agentId: agent.id, state: "claimed", runId })
    .onConflictDoUpdate({
      target: [messageDispatches.messageId, messageDispatches.agentId],
      set: { state: "claimed", runId },
    });
  hub.toChannel(channel.id, {
    type: "message.claimed",
    messageId: trigger.id,
    agentId: agent.id,
    ...(draftFor ? {} : { runId }),
  });
  if (personOf(trigger) !== null) await host.ack(channel.id, agent.id, trigger.id, true);
  const live: Live = {
    runId,
    workspaceId: channel.workspaceId,
    agent,
    channel,
    threadId: input.threadId,
    key: input.key,
    trigger,
    person: { id: requesterOf(trigger), pinned: false },
    inbox: [],
    handles: [trigger.id],
    closing: false,
    after: [],
    controller: new AbortController(),
    canceledBy: null,
    status: "queued",
    startedAt: at,
    lastPingAt: at,
    done: Promise.resolve(),
    waitingQuestion: null,
    risk: new RiskTracker(),
    replyMeta: input.replyMeta,
    plan: null,
    runner: runner ?? null,
    cloud: !!env?.cloud,
    browser: false,
    draftFor,
    assignment: null,
    errorCode: null,
    limits: input.limits,
    deadlineAt: input.deadlineAt,
  };
  if (host.stopped) throw new RuntimeStopping();
  host.live.set(runId, live);
  host.byKey.set(input.key, runId);
  live.done = host
    .execute(live)
    .catch((err) => log.error("runtime.run_crashed", { runId, err }))
    .finally(() => host.ended(live));
  return runId;
}
