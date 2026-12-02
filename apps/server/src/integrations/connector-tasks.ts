// Long tasks of MCP servers (the 2026-07-28 Tasks extension). A `tools/call` may come back with a handle instead
// of the result. The call waits a little (CONNECTOR_TASK_INLINE_MS), polling `tasks/get` at the interval the
// server asks for and answering its questions through the conversation; if it ends, the model gets the result as
// from an ordinary call. Otherwise the handle stays in `connector_tasks`, a card goes to the conversation and the
// runtime's tick keeps polling: each due task is taken with `FOR UPDATE SKIP LOCKED` and a lease (`lease_until`),
// so two instances (or the tick and the call still waiting) never poll the same one. When it ends, the result
// becomes the agent's message in the conversation and the card changes. Questions on the way become a form on the
// card, which the person who asked answers (`tasks/update`), or the agent's owner when no person started the run;
// that person, or whoever configures or manages agents, cancels.

import { type ConnectorTaskCard, type ConnectorTaskInput, can } from "@vanr/contract";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, asc, eq, inArray, isNull, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import { lockActiveAgent } from "../agent-memory";
import { canReadChannel } from "../channels";
import type { AppDeps, WorkspaceMember } from "../context";
import { type Asked, answererNow, mayAnswer, publishQuestion } from "../control";
import { forbidden, HttpError, notFound } from "../http";
import { log } from "../logger";
import { byClientId, postMessage } from "../messages";
import { DRAFT_REFUSAL, type ToolContext } from "../runtime/tools";
import type { ConnectionRow } from "./access";
import { markNeedsReconnect, mcpFor } from "./connectors";
import { askForms, contentOf, declinedResponses, formsOf } from "./elicit";
import {
  McpAuthRequired,
  type McpClient,
  McpError,
  type McpInputRequests,
  type McpInputResponses,
  McpInsufficientScope,
  type McpTask,
  McpTimeout,
} from "./mcp";
import { type ToolAccess, type ToolUse, toolAccess } from "./tools";

const { connectorTasks, connections, messages, channels, runs, agents, questions } = schema;
/** A run that may still be waiting for the answer to a question. */
const LIVE_RUN = ["queued", "running", "paused_for_input", "paused_for_approval"] as const;
type ConnectorTaskRow = typeof connectorTasks.$inferSelect;
type Status = schema.ConnectorTaskStatus;

const BATCH = 10;
/** Each request of a poll: the tick's polls run side by side, so one slow server holds it this long at most. */
const POLL_TIMEOUT_MS = 5_000;
const LEASE_MS = 60_000;
const MAX_FAILURES = 8;
/** Rounds of questions (MRTR) per call: a server that asks without end doesn't hold the run. */
export const MAX_INPUT_ROUNDS = 3;
const RESULT_MAX = 2000;
const NO_TOOL = "the agent no longer has this tool";
const CHANGED = "the tool's access changed";

/** Why a task the access check stopped ends. */
const stopped = (access: Exclude<ToolAccess, { ok: true }>) =>
  access.why === "archived" ? "the agent was archived" : access.why === "changed" ? CHANGED : NO_TOOL;
const OPEN: Status[] = ["working", "input_required"];

/** Ended without a card yet (inline): nothing for the tick to publish. */
const DONE = { nextPollAt: null, leaseUntil: null };

/** The server's requests not yet answered: a poll that only repeats an answered key asks nothing new. */
const fresh = (task: McpTask, answered: readonly string[]): McpInputRequests =>
  Object.fromEntries(Object.entries(task.inputRequests ?? {}).filter(([key]) => !answered.includes(key)));

const pollDelay = (ms: number | null) => Math.min(Math.max(ms ?? 1000, 10), 60_000);
const after = (now: Date, ms: number) => new Date(now.getTime() + ms);

/** Who the task's questions wait on: the person who asked, or (rule A3) the agent's owner when no person did. */
const askedOf = (row: ConnectorTaskRow): Asked => ({
  agentId: row.agentId,
  askedOwner: row.requestedBy === null,
  askedUserId: row.requestedBy,
});
const answererOf = (deps: AppDeps, row: ConnectorTaskRow) => answererNow(deps.db, askedOf(row));

/**
 * Rule A3 when the agent changes hands: the open questions asked of its owner, and the cards of its open tasks no
 * person asked for, go to the new owner.
 */
export async function followOwner(deps: AppDeps, agentId: string): Promise<void> {
  const [agent] = await deps.db
    .select({ ownerUserId: agents.ownerUserId })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!agent) return;
  const moved = await deps.db
    .update(questions)
    .set({ askedUserId: agent.ownerUserId })
    .where(and(eq(questions.agentId, agentId), eq(questions.askedOwner, true), eq(questions.status, "open")))
    .returning();
  for (const q of moved) await publishQuestion(deps, q, "question.raised");
  const open = await deps.db
    .select()
    .from(connectorTasks)
    .where(
      and(
        eq(connectorTasks.agentId, agentId),
        isNull(connectorTasks.requestedBy),
        inArray(connectorTasks.status, OPEN),
      ),
    );
  for (const row of open) await refreshCard(deps, row);
}

function cardOf(row: ConnectorTaskRow, answerer: string | null): ConnectorTaskCard {
  return {
    taskId: row.id,
    connectionId: row.connectionId,
    label: row.label,
    tool: row.toolLabel,
    answerer,
    status: row.status,
    statusMessage: row.statusMessage,
    forms: row.status === "input_required" ? (row.forms ?? []) : [],
    result: row.result,
    isError: row.isError,
  };
}

async function refreshCard(deps: AppDeps, row: ConnectorTaskRow): Promise<void> {
  if (!row.messageId) return;
  const connectorTask = cardOf(row, await answererOf(deps, row));
  // Only the `connectorTask` key: a copy of the whole meta read earlier would drop a later `retracted`.
  const [m] = await deps.db
    .update(messages)
    .set({
      meta: sql`jsonb_set(coalesce(${messages.meta}, '{}'::jsonb), '{connectorTask}', ${JSON.stringify(connectorTask)}::jsonb)`,
    })
    .where(eq(messages.id, row.messageId))
    .returning({ id: messages.id, channelId: messages.channelId });
  if (m) deps.hub.toChannel(m.channelId, { type: "connector.task", messageId: m.id, taskId: row.id });
}

/**
 * Writes only while the task is still in one of the `from` states (by default, open). Whoever cancels during a
 * poll wins: the answer that arrives later doesn't reopen the task. `null` = it changed before.
 */
async function update(
  deps: AppDeps,
  id: string,
  set: Partial<typeof connectorTasks.$inferInsert>,
  from: readonly Status[] | null = OPEN,
): Promise<ConnectorTaskRow | null> {
  const [row] = await deps.db
    .update(connectorTasks)
    .set({ ...set, updatedAt: deps.now() })
    .where(
      from
        ? and(eq(connectorTasks.id, id), inArray(connectorTasks.status, [...from]))
        : eq(connectorTasks.id, id),
    )
    .returning();
  return row ?? null;
}

const gone = (title: string) => ({
  content: `${title}: the task was cancelled or expired while it ran. Nothing more will come from it.`,
  isError: true,
});

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

const resultText = (t: McpTask) =>
  (
    t.result?.text || (t.status === "completed" ? "(empty result)" : (t.error ?? t.statusMessage ?? t.status))
  ).slice(0, RESULT_MAX);

/**
 * The call came back with a task. Records the handle at once (if the server falls midway, the tick goes on) and
 * waits a little; the model gets the result, or the notice that it will come in the conversation later.
 */
export async function followTask(
  ctx: ToolContext,
  conn: ConnectionRow,
  client: McpClient,
  tool: ToolUse & { label: string },
  first: McpTask,
): Promise<{ content: string; isError: boolean }> {
  // A private draft follows no task: its card and its result would go to the channel. The service already started
  // it, and the model is told so.
  if (ctx.draftFor)
    return {
      content: `${conn.label} started a long task for "${tool.label}", and it may go on there; this private draft doesn't follow it or post its result. ${DRAFT_REFUSAL}`,
      isError: true,
    };
  const { deps } = ctx;
  const inlineMs = deps.config.connectorTaskInlineMs;
  const now = deps.now();
  const title = `${conn.label}: ${tool.label}`;
  const requestedBy = ctx.personId ?? ctx.testerId ?? null;
  // The person who asked, or (rule A3) whoever owns the agent when each question is asked.
  const to = requestedBy ? { to: requestedBy } : { toOwner: true as const };
  const [created] = await deps.db
    .insert(connectorTasks)
    .values({
      id: newId("ctk"),
      workspaceId: ctx.workspaceId,
      agentId: ctx.agent.id,
      connectionId: conn.id,
      channelId: ctx.channel.id,
      threadId: ctx.threadId,
      runId: ctx.runId,
      requestedBy,
      tool: tool.tool,
      toolLabel: tool.label,
      label: conn.label,
      remoteTaskId: first.taskId,
      access: tool.access,
      asks: tool.asks,
      // Open until the loop below applies what the server said, even a task that came back already done.
      status: "working",
      statusMessage: first.statusMessage,
      pollIntervalMs: pollDelay(first.pollIntervalMs),
      nextPollAt: after(now, inlineMs + LEASE_MS),
      expiresAt: first.ttlMs !== null ? after(now, first.ttlMs) : null,
      // The call looks after it while it waits; the tick only takes it after this lease.
      leaseUntil: after(now, inlineMs + LEASE_MS),
    })
    .onConflictDoNothing()
    .returning();
  if (!created) return { content: `${title}: the server reused a task id. Nothing was done.`, isError: true };
  let task = first;
  const deadline = Date.now() + inlineMs;
  let rounds = 0;
  let answered: string[] = [];
  try {
    for (;;) {
      if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
        const row = await update(deps, created.id, {
          status: task.status,
          statusMessage: task.statusMessage,
          result: resultText(task),
          isError: task.status !== "completed" || task.result?.isError === true,
          ...DONE,
        });
        if (!row) return gone(title);
        if (task.status === "completed")
          return { content: task.result?.text || "(empty result)", isError: row.isError };
        return { content: `${title} ${task.status}: ${resultText(task)}`, isError: true };
      }
      const asked = fresh(task, answered);
      if (task.status === "input_required" && Object.keys(asked).length > 0) {
        const forms = formsOf(asked);
        if (forms.unsupported.length > 0 || ++rounds > MAX_INPUT_ROUNDS) {
          await client.cancelTask(task.taskId).catch(() => {});
          await update(deps, created.id, {
            status: "cancelled",
            statusMessage: forms.unsupported.length
              ? `unsupported: ${forms.unsupported.join(", ")}`
              : "too many questions",
            isError: true,
            ...DONE,
          });
          return {
            content: `${title} asked for input this workspace can't give (${forms.unsupported.join(", ") || "too many rounds"}). The task was cancelled.`,
            isError: true,
          };
        }
        // The question goes through the conversation and the call waits without a deadline: `input_required`
        // without a form holds the task (the tick only takes `working`), and the card doesn't ask the same again.
        if (
          !(await update(deps, created.id, {
            status: "input_required",
            forms: null,
            rounds,
            leaseUntil: null,
          }))
        )
          return gone(title);
        const responses = await askForms(
          (text, choices) => ctx.ask(text, choices, { ...to, untrusted: `connector ${conn.label}` }),
          conn.label,
          forms,
        );
        const unanswered = Object.values(responses).some((r) => r.action === "cancel");
        // The answer goes out only under the access the call was planned with (the same check as the card's).
        const access = unanswered ? null : await toolAccess(deps, created);
        if (unanswered || (access && !access.ok)) {
          const why = access && !access.ok ? stopped(access) : "no answer";
          await client.cancelTask(task.taskId).catch(() => {});
          await update(deps, created.id, { status: "cancelled", statusMessage: why, ...DONE });
          return {
            content: unanswered
              ? `Nobody answered ${title} in time. The task was cancelled.`
              : `${title}: ${why}. The task was cancelled.`,
            isError: true,
          };
        }
        const back = await update(
          deps,
          created.id,
          { status: "working", leaseUntil: after(deps.now(), LEASE_MS) },
          ["input_required"],
        );
        if (!back) return gone(title);
        await client.updateTask(task.taskId, responses);
        answered = [...answered, ...Object.keys(responses)];
        await update(deps, created.id, { answered });
      }
      if (Date.now() >= deadline || ctx.signal.aborted) break;
      await sleep(Math.min(pollDelay(task.pollIntervalMs), deadline - Date.now()), ctx.signal);
      if (Date.now() >= deadline || ctx.signal.aborted) break;
      task = await client.getTask(task.taskId);
    }
  } catch (err) {
    // Network or server down midway: the task goes on at the server; the tick tries again.
    log.warn("connector.task_inline_failed", { taskId: created.id, err });
  }
  // Open, whatever the call saw last: an end it couldn't write is read again by the tick, with its result.
  const row = await update(deps, created.id, {
    status: "working",
    answered,
    statusMessage: task.statusMessage,
    pollIntervalMs: pollDelay(task.pollIntervalMs),
    nextPollAt: deps.now(),
    leaseUntil: after(deps.now(), LEASE_MS),
  });
  if (!row) return gone(title);
  // The lease holds until the card is linked: a tick in between would post a second card.
  // The same client id as the tick's `ensureCard`: a crash before `messageId` is saved can't leave two cards.
  const card = await ctx.postCard(
    title,
    { connectorTask: cardOf(row, await answererOf(deps, row)) },
    {
      clientId: `connector-task:${row.id}`,
    },
  );
  await update(deps, row.id, { messageId: card.id, leaseUntil: null }, null);
  return {
    content: `${title} is still running (task ${created.id}). Its result will be posted in this conversation when it finishes. Do not call the tool again for this.`,
    isError: false,
  };
}

/** Takes the due tasks (open ones to poll, ended ones to publish), without the ones another tick or the call holds. */
async function claimDue(deps: AppDeps): Promise<ConnectorTaskRow[]> {
  const now = deps.now();
  return deps.db.transaction(async (tx) => {
    const due = await tx
      .select({ id: connectorTasks.id })
      .from(connectorTasks)
      .where(
        and(
          ne(connectorTasks.status, "input_required"),
          lte(connectorTasks.nextPollAt, now),
          or(isNull(connectorTasks.leaseUntil), lt(connectorTasks.leaseUntil, now)),
        ),
      )
      .orderBy(asc(connectorTasks.nextPollAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(connectorTasks)
      .set({ leaseUntil: after(now, LEASE_MS) })
      .where(
        inArray(
          connectorTasks.id,
          due.map((d) => d.id),
        ),
      )
      .returning();
  });
}

/** A card not yet in the conversation (the call fell before posting it): posted now. */
async function ensureCard(deps: AppDeps, row: ConnectorTaskRow): Promise<ConnectorTaskRow> {
  if (row.messageId) return row;
  const [channel] = await deps.db.select().from(channels).where(eq(channels.id, row.channelId));
  if (!channel) return row;
  const { message } = await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel,
    author: { type: "agent", id: row.agentId },
    body: `${row.label}: ${row.toolLabel}`,
    clientId: `connector-task:${row.id}`,
    threadId: row.threadId,
    meta: { connectorTask: cardOf(row, await answererOf(deps, row)) },
    mentions: false,
  });
  return (await update(deps, row.id, { messageId: message.id }, null)) ?? row;
}

/**
 * The result becomes the agent's message: it stays in the history the model reads on the next run. The text is
 * the outside server's, so it goes marked (`untrusted` raises flag A in the run that reads it, and the model gets
 * it as data, not as its own speech) and an `@name` in it is no mention.
 */
async function postResult(deps: AppDeps, row: ConnectorTaskRow): Promise<void> {
  const [channel] = await deps.db.select().from(channels).where(eq(channels.id, row.channelId));
  if (!channel || channel.archivedAt) return;
  await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel,
    author: { type: "agent", id: row.agentId },
    body: `${row.label}: ${row.toolLabel}\n${row.result ?? ""}`,
    clientId: `connector-task-result:${row.id}`,
    threadId: row.threadId,
    meta: { untrusted: `connector ${row.label}: ${row.toolLabel}` },
    mentions: false,
  });
}

/** The result message, when it went out: its client id is the proof, and after it the task's end never changes. */
async function resultPosted(deps: AppDeps, row: ConnectorTaskRow): Promise<boolean> {
  return (await byClientId(deps.db, row.channelId, row.agentId, `connector-task-result:${row.id}`)) !== null;
}

/**
 * The end reaches the conversation: the result, then the card. One step, under the task's lease (the claim of the
 * tick, or the write that ended it) and on the row as it is now. Until it is done the row stays due and the tick
 * repeats it, backing off like a failed poll.
 */
async function publish(deps: AppDeps, id: string): Promise<void> {
  const [row] = await deps.db.select().from(connectorTasks).where(eq(connectorTasks.id, id));
  if (!row || OPEN.includes(row.status) || row.nextPollAt === null) return;
  let ended = row;
  try {
    // A result goes out only under the access the call was planned with: a retry, or a publish after a crash, may
    // come after the agent lost the tool or was archived. Then the task ends cancelled, without its result.
    const posted = row.status === "completed" && (await resultPosted(deps, row));
    const access = posted || row.result === null ? null : await toolAccess(deps, row);
    if (access && !access.ok) {
      const stop = {
        status: "cancelled" as const,
        statusMessage: stopped(access),
        result: null,
        isError: true,
      };
      const next = await update(deps, row.id, stop, [row.status]);
      if (!next) throw new Error("the task changed while it was published");
      ended = next;
    }
    if (ended.status === "completed") await postResult(deps, ended);
    await refreshCard(deps, ended);
    await update(deps, row.id, { nextPollAt: null, leaseUntil: null }, [ended.status]);
  } catch (err) {
    log.warn("connector.task_publish_failed", { taskId: row.id, err });
    const failures = row.failures + 1;
    const nextPollAt = after(deps.now(), Math.min(row.pollIntervalMs * 2 ** failures, 600_000));
    await update(deps, row.id, { failures, nextPollAt, leaseUntil: null }, [ended.status]).catch(() => {});
  }
}

/** Ends a task still in one of the `from` states and publishes the end, holding the lease until it is out. */
async function end(
  deps: AppDeps,
  id: string,
  set: Partial<typeof connectorTasks.$inferInsert> & { status: Status },
  from: readonly Status[] = OPEN,
): Promise<ConnectorTaskRow | null> {
  const now = deps.now();
  const row = await update(
    deps,
    id,
    { ...set, forms: null, failures: 0, nextPollAt: now, leaseUntil: after(now, LEASE_MS) },
    from,
  );
  if (row) await publish(deps, row.id);
  return row;
}

async function apply(deps: AppDeps, row: ConnectorTaskRow, task: McpTask, client: McpClient): Promise<void> {
  const now = deps.now();
  const asked = fresh(task, row.answered);
  if (task.status === "working" || (task.status === "input_required" && Object.keys(asked).length === 0)) {
    const next = await update(deps, row.id, {
      statusMessage: task.statusMessage,
      pollIntervalMs: pollDelay(task.pollIntervalMs),
      nextPollAt: after(now, pollDelay(task.pollIntervalMs)),
      failures: 0,
      leaseUntil: null,
    });
    if (next && next.statusMessage !== row.statusMessage) await refreshCard(deps, next);
    return;
  }
  if (task.status === "input_required") {
    const forms = formsOf(asked);
    // The same cap as the call's: a server that keeps asking on the card is stopped too, even when each round is
    // one this workspace declines without asking.
    if (forms.unsupported.length > 0 || row.rounds >= MAX_INPUT_ROUNDS) {
      await client.cancelTask(task.taskId).catch(() => {});
      await end(deps, row.id, {
        status: "cancelled",
        statusMessage: forms.unsupported.length
          ? `unsupported: ${forms.unsupported.join(", ")}`
          : "too many questions",
        isError: true,
      });
      return;
    }
    if (forms.forms.length === 0) {
      await client.updateTask(task.taskId, declinedResponses(forms.declined));
      await update(deps, row.id, {
        rounds: row.rounds + 1,
        answered: [...row.answered, ...forms.declined],
        nextPollAt: after(now, pollDelay(task.pollIntervalMs)),
        leaseUntil: null,
      });
      return;
    }
    const next = await update(deps, row.id, {
      status: "input_required",
      statusMessage: task.statusMessage,
      forms: forms.forms,
      declined: forms.declined,
      rounds: row.rounds + 1,
      failures: 0,
      leaseUntil: null,
    });
    if (next) await refreshCard(deps, next);
    return;
  }
  await end(deps, row.id, {
    status: task.status,
    statusMessage: task.statusMessage,
    result: resultText(task),
    isError: task.status !== "completed" || task.result?.isError === true,
  });
}

async function pollOne(deps: AppDeps, claimed: ConnectorTaskRow): Promise<void> {
  const row = await ensureCard(deps, claimed);
  if (!OPEN.includes(row.status)) {
    await publish(deps, row.id);
    return;
  }
  const now = deps.now();
  const [conn] = await deps.db.select().from(connections).where(eq(connections.id, row.connectionId));
  // Only the ones still open (`update` checks): one cancelled midway stays cancelled.
  const finish = async (status: Status, message: string) => {
    await end(deps, row.id, { status, statusMessage: message, isError: true });
  };
  if (!conn || conn.revokedAt) return finish("failed", "connection removed");
  try {
    const client = await mcpFor(deps, conn, { timeoutMs: POLL_TIMEOUT_MS });
    // The call's own check, again: an archived agent, a tool the agent no longer has or whose access changed,
    // stops the task here.
    const access = await toolAccess(deps, row);
    if (!access.ok) {
      await client.cancelTask(row.remoteTaskId).catch(() => {});
      return finish("cancelled", stopped(access));
    }
    await apply(deps, row, await client.getTask(row.remoteTaskId), client);
  } catch (err) {
    if (err instanceof McpAuthRequired) await markNeedsReconnect(deps, conn.id);
    log.warn("connector.task_poll_failed", { taskId: row.id, err });
    if (row.expiresAt && row.expiresAt < now) return finish("expired", "the task expired on the server");
    // A poll past the tick's short timeout is a missed poll, not a failure: a slow server that still answers runs
    // until the task's own deadline.
    if (err instanceof McpTimeout) {
      await update(deps, row.id, { nextPollAt: after(now, row.pollIntervalMs), leaseUntil: null });
      return;
    }
    const failures = row.failures + 1;
    // The service's own words stay in the log: they may echo the credential the request carried.
    if (failures >= MAX_FAILURES) return finish("failed", `could not reach ${conn.label}`);
    const backoff = Math.min(row.pollIntervalMs * 2 ** failures, 600_000);
    await update(deps, row.id, { failures, nextPollAt: after(now, backoff), leaseUntil: null });
  }
}

/**
 * The runtime's tick: polls the due tasks, publishes the ended ones and expires the ones past their deadline
 * waiting for an answer. A
 * question the call was asking through the conversation (`input_required` without a form) whose run ended
 * (server restart, run canceled) goes back to `working`: the tick polls and asks on the card.
 */
export async function pollConnectorTasks(deps: AppDeps): Promise<number> {
  const now = deps.now();
  await deps.db
    .update(connectorTasks)
    .set({ status: "working", nextPollAt: now, leaseUntil: null, updatedAt: now })
    .where(
      and(
        eq(connectorTasks.status, "input_required"),
        isNull(connectorTasks.forms),
        notExists(
          deps.db
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.id, connectorTasks.runId), inArray(runs.status, [...LIVE_RUN]))),
        ),
      ),
    );
  // Published by the claim below, like every end.
  await deps.db
    .update(connectorTasks)
    .set({
      status: "expired",
      statusMessage: "nobody answered in time",
      isError: true,
      forms: null,
      nextPollAt: now,
      leaseUntil: null,
      updatedAt: now,
    })
    .where(and(eq(connectorTasks.status, "input_required"), lt(connectorTasks.expiresAt, now)));
  const due = await claimDue(deps);
  // Side by side, each request under POLL_TIMEOUT_MS: a slow server doesn't hold the tick the routines share.
  await Promise.all(
    due.map((row) =>
      pollOne(deps, row).catch((err) => log.warn("connector.task_poll_failed", { taskId: row.id, err })),
    ),
  );
  return due.length;
}

async function taskFor(deps: AppDeps, me: WorkspaceMember, id: string): Promise<ConnectorTaskRow> {
  const [row] = await deps.db
    .select()
    .from(connectorTasks)
    .where(and(eq(connectorTasks.id, id), eq(connectorTasks.workspaceId, me.workspaceId)));
  // Whoever doesn't read the channel doesn't know the task exists.
  if (
    !row ||
    !(await canReadChannel(deps.db, {
      workspaceId: me.workspaceId,
      userId: me.userId,
      channelId: row.channelId,
    }))
  )
    throw notFound("Task not found");
  return row;
}

async function clientOf(deps: AppDeps, row: ConnectorTaskRow): Promise<McpClient> {
  const [conn] = await deps.db.select().from(connections).where(eq(connections.id, row.connectionId));
  if (!conn || conn.revokedAt)
    throw new HttpError(409, "connector_task.connection_gone", "The connection was removed");
  return mcpFor(deps, conn);
}

/**
 * Answers the task's questions. Checks each value against the stored form (not against what the browser sent) and
 * takes the task with a conditional update: of two answers at once, only one goes to the server.
 */
export async function answerConnectorTask(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
  input: ConnectorTaskInput,
): Promise<ConnectorTaskCard> {
  const row = await taskFor(deps, me, id);
  // As with ask_user: only the person asked answers (the answer goes to the service in their name).
  if (!(await mayAnswer(deps.db, askedOf(row), me.userId)))
    throw forbidden("Only the person who was asked can answer");
  const answerer = me.userId;
  if (row.status !== "input_required" || !row.forms)
    throw new HttpError(409, "connector_task.not_waiting", "This task is not waiting for an answer");
  // The call's own check, again: a tool the agent no longer has, or whose access changed (one that now asks for
  // approval), takes no answer, and the task ends. An archived agent's task is refused at the claim below.
  const access = await toolAccess(deps, row);
  if (!access.ok && access.why !== "archived") {
    const ended = await end(
      deps,
      row.id,
      { status: "cancelled", statusMessage: stopped(access), isError: true },
      ["input_required"],
    );
    if (!ended)
      throw new HttpError(409, "connector_task.not_waiting", "This task is not waiting for an answer");
    await clientOf(deps, row)
      .then((client) => client.cancelTask(row.remoteTaskId))
      .catch(() => {});
    return cardOf(ended, answerer);
  }
  const responses: McpInputResponses = declinedResponses(row.declined ?? []);
  for (const form of row.forms) {
    const answer = input.responses[form.key];
    if (!answer) throw new HttpError(400, "connector_task.missing_answer", `Missing answer for ${form.key}`);
    if (answer.action === "decline") {
      responses[form.key] = { action: "decline" };
      continue;
    }
    const content = contentOf(form, answer.values);
    if (!content) throw new HttpError(400, "connector_task.invalid_answer", `Invalid answer for ${form.key}`);
    responses[form.key] = { action: "accept", content };
  }
  // Opened before the claim: a connection gone, or a session that doesn't open, sent nothing.
  const client = await clientOf(deps, row);
  await client.init();
  // An archived agent's task takes no answer (it would carry on its work): the claim holds the agent's row, so an
  // archive or a change of owner either waits for it or is seen by it. Cancelling stays open.
  const [claimed] = await deps.db.transaction(async (tx) => {
    await lockActiveAgent(tx, row.agentId);
    if (!(await mayAnswer(tx, askedOf(row), me.userId)))
      throw forbidden("Only the person who was asked can answer");
    return tx
      .update(connectorTasks)
      .set({ status: "working", forms: null, leaseUntil: after(deps.now(), LEASE_MS), updatedAt: deps.now() })
      .where(and(eq(connectorTasks.id, row.id), eq(connectorTasks.status, "input_required")))
      .returning();
  });
  if (!claimed)
    throw new HttpError(409, "connector_task.not_waiting", "This task is not waiting for an answer");
  let acked = true;
  try {
    await client.updateTask(row.remoteTaskId, responses);
  } catch (err) {
    log.warn("connector.task_answer_failed", { taskId: row.id, err });
    // The server refused it (its own error, or the credential): the question goes back to the card.
    const refused =
      (err instanceof McpError && err.code !== null) ||
      err instanceof McpAuthRequired ||
      err instanceof McpInsufficientScope ||
      err instanceof HttpError;
    if (refused) {
      await update(deps, row.id, { status: "input_required", forms: row.forms, leaseUntil: null }, [
        "working",
      ]);
      throw new HttpError(502, "connector_task.update_failed", `${row.label} did not take the answer`);
    }
    // The reply was lost (a timeout, a proxy's 502) and the server may have acted: asking again could answer
    // twice. The tick polls now and the card shows what the server says (the question again, if it never got it).
    acked = false;
  }
  // Only a taken answer marks its keys: a later poll that still shows them (the server not caught up) asks nothing.
  const next = await update(deps, row.id, {
    nextPollAt: deps.now(),
    leaseUntil: null,
    ...(acked ? { answered: [...row.answered, ...Object.keys(responses)] } : {}),
  });
  if (next) await refreshCard(deps, next);
  return cardOf(next ?? claimed, answerer);
}

/** Cancels at the server and here. The person asked, whoever configures the workspace or manages agents. */
export async function cancelConnectorTask(
  deps: AppDeps,
  me: WorkspaceMember,
  id: string,
): Promise<ConnectorTaskCard> {
  const row = await taskFor(deps, me, id);
  const answerer = await answererOf(deps, row);
  const allowed = answerer === me.userId || can(me.role, "configure") || can(me.role, "manage_agents");
  if (!allowed) throw forbidden("Only the person who was asked or an admin can cancel");
  const claimed = await end(deps, row.id, { status: "cancelled", statusMessage: "cancelled" });
  // Already ended: the answer is its card as the conversation shows it. Publishing stays with the tick.
  if (!claimed) {
    const [card] = await deps.db
      .select({ meta: messages.meta })
      .from(connectorTasks)
      .innerJoin(messages, eq(messages.id, connectorTasks.messageId))
      .where(eq(connectorTasks.id, row.id));
    // Written only by this module, from `cardOf`.
    if (card?.meta.connectorTask) return card.meta.connectorTask as ConnectorTaskCard;
    throw new HttpError(409, "connector_task.finished", "This task already finished");
  }
  try {
    await (await clientOf(deps, row)).cancelTask(row.remoteTaskId);
  } catch (err) {
    log.warn("connector.task_cancel_failed", { taskId: row.id, err });
  }
  return cardOf(claimed, answerer);
}
