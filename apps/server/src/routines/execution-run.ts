import type { RoutinePolicy, RoutineWouldDo } from "@vanr/contract";
import { type Db, schema } from "@vanr/engine/db";
import { PRODUCT } from "@vanr/product";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { AgentRow } from "../agents";
import { channelInWorkspace, openDm } from "../channels";
import { claim as claimEffect } from "../claims";
import type { AppDeps } from "../context";
import { openDebate } from "../debates";
import { createFile } from "../drive/drive";
import { ensureThread, postMessage } from "../messages";
import { PERSONAL_PLAN_TEXT, withPlanOwner } from "../runners/plans";
import type { RunLimits } from "../runtime/runtime";
import {
  CONTEXT_SEPARATOR,
  type Executed,
  fail,
  ROUTINE_CONTEXT_CHARS,
  type RoutineContext,
  STALE_GRACE_MS,
  testerOf,
} from "./common";
import { authorityFailure, launchAuthority, prepareLaunch } from "./process-target";
import type { ExecutionRow, RoutineRow } from "./schemas";
import { storedTargetOf } from "./schemas";
import { readsSector, sectorStop } from "./sectors";
import { contextIssueRef, contextReaches, issueReachesRoutine, issueScopeOf } from "./visibility";

const { agents, runs, messages, routineExecutions } = schema;
const recordedFileSchema = z.object({ fileId: z.string(), title: z.string(), runId: z.string() });
export function fileRoutineSystem(agent: Pick<AgentRow, "name" | "handle" | "instructions">): string {
  return (
    `You are ${agent.name} (@${agent.handle}), an AI agent on ${PRODUCT.name}. A routine asks you to ` +
    `write a document. Answer only with the document, in markdown.\n\n# Your instructions\n${agent.instructions.trim() || "-"}`
  );
}

export async function execute(
  deps: AppDeps,
  row: RoutineRow,
  run: ExecutionRow,
  policy: RoutinePolicy,
  opts?: { deferDebateAdvance?: boolean },
): Promise<Executed> {
  const { db } = deps;
  const context = (run.payload as RoutineContext | null) ?? undefined;
  const target = storedTargetOf(row);
  let agent: AgentRow | undefined;
  if (row.agentId !== null) {
    [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, row.agentId), isNull(agents.archivedAt)));
    if (!agent) return fail("routines.run.agent_gone", "The agent was archived", "agent_gone");
    const planOwner = (await withPlanOwner(db, agent)).planOwnerUserId;
    if (planOwner !== null && planOwner !== row.createdBy)
      return fail("routines.run.personal_plan", `${agent.name} ${PERSONAL_PLAN_TEXT}`, "personal_plan");
  }
  if (context?.channelId && !(await contextReaches(db, row, context.channelId)))
    return fail(
      "routines.run.private_context",
      "The routine now answers where the event's channel can't be read",
      "private_context",
    );
  const issueRef = contextIssueRef(context, run);
  if (issueRef) {
    const issue = await issueScopeOf(db, row.workspaceId, issueRef.id);
    if (issue ? !(await issueReachesRoutine(db, row, issue)) : issueRef.explicit)
      return fail(
        "routines.run.private_context",
        "The routine now answers where the event's issue can't be read",
        "private_context",
      );
  }
  if (
    context?.sectorId &&
    ((row.sectorId && row.sectorId !== context.sectorId) ||
      !(await readsSector(db, row.workspaceId, row.createdBy, context.sectorId)))
  )
    return fail(
      "routines.run.sector_context",
      "Who created the routine no longer reads the event's sector",
      "sector_context",
    );
  if (target.kind === "process") return prepareLaunch(deps, row, run, target, context);
  if (!agent) return fail("routines.run.agent_gone", "The agent was archived", "agent_gone");
  if (row.sectorId) {
    const authority = await launchAuthority(db, row, row.createdBy);
    if (authority) return authorityFailure(authority);
  }
  const prompt = context
    ? `${row.prompt}${CONTEXT_SEPARATOR}${context.text.slice(0, ROUTINE_CONTEXT_CHARS)}`
    : row.prompt;
  const stamp = deps.now().toISOString().slice(0, 16).replace("T", " ");
  const root = run.retryOf ?? run.id;
  const fullTimeoutMs =
    run.deadlineAt && run.startedAt
      ? run.deadlineAt.getTime() - run.startedAt.getTime()
      : policy.maxMinutes * 60_000;
  const remainingTimeoutMs = (): number => {
    if (!run.deadlineAt) return fullTimeoutMs;
    const remaining = run.deadlineAt.getTime() - deps.now().getTime();
    return Math.min(fullTimeoutMs, remaining);
  };
  const runDeadlineAt = run.deadlineAt ?? new Date(deps.now().getTime() + fullTimeoutMs);
  const limits: RunLimits = {
    scopes: [{ kind: "routine_run", id: root, limitUsd: policy.maxCostUsd, period: "total" }],
    maxTurns: policy.maxSteps,
    timeoutMs: fullTimeoutMs,
    deadlineAt: runDeadlineAt,
    effectKey: `rrun:${root}`,
  };
  const test = run.trigger === "test";
  const wouldDo: RoutineWouldDo[] = [];
  if (test) limits.mode = { simulate: (e) => wouldDo.push(e) };
  else if (policy.review) limits.mode = { review: true };

  if (target.kind === "file") {
    if (test && !run.channelId)
      return fail(
        "routines.run.channel_gone",
        "The tester has no conversation with the agent",
        "channel_gone",
      );
    const fileEffectKey = `routine-file:${root}`;
    let fileClaimToken: string | null = null;
    if (!test) {
      const got = await claimEffect(db, {
        key: fileEffectKey,
        workspaceId: row.workspaceId,
        tool: "routine.file",
        leaseMs: Math.max(limits.timeoutMs ?? 30 * 60_000, 60_000) + STALE_GRACE_MS,
        now: deps.now(),
      });
      if (got === "held") {
        return fail("routines.run.busy", "Routine file generation is already in progress", "busy");
      }
      if ("done" in got) {
        const parsed = recordedFileSchema.safeParse(got.done ? JSON.parse(got.done.content) : null);
        if (parsed.success) {
          return {
            status: "ok",
            summary: parsed.data.title,
            summaryKey: "routines.run.file",
            summaryVars: { fileId: parsed.data.fileId, title: parsed.data.title },
            runId: parsed.data.runId,
          };
        }
      } else {
        fileClaimToken = got.token;
      }
    }
    const releaseFileClaim = async () => {
      if (!fileClaimToken) return;
      const token = fileClaimToken;
      fileClaimToken = null;
      await db
        .delete(schema.effectKeys)
        .where(
          and(
            eq(schema.effectKeys.key, fileEffectKey),
            eq(schema.effectKeys.runId, token),
            eq(schema.effectKeys.status, "pending"),
          ),
        )
        .catch(() => {});
    };
    try {
      const fileTimeoutMs = remainingTimeoutMs();
      if (fileTimeoutMs <= 0) {
        await releaseFileClaim();
        return fail("routines.run.time_limit", "The routine reached its time limit", "time_limit");
      }
      const result = await deps.runtime.complete({
        agent,
        initiatedBy: row.createdBy,
        source: "routine",
        what: `Routine: ${row.name}`,
        ...(test && run.channelId ? { sourceChannelId: run.channelId } : {}),
        system: fileRoutineSystem(agent),
        prompt,
        scopes: limits.scopes,
        timeoutMs: fileTimeoutMs,
      });
      if (!result.ok) {
        await releaseFileClaim();
        return result.code === "budget"
          ? { status: "skipped", reason: "budget", summary: result.error, summaryKey: "routines.run.budget" }
          : result.code === "routine_budget"
            ? {
                status: "failed",
                reason: "routine_budget",
                summary: result.error,
                summaryKey: "routines.run.routine_budget",
              }
            : result.code === "personal_plan"
              ? fail("routines.run.personal_plan", result.error, "personal_plan")
              : fail("routines.run.model", result.error, "model");
      }
      if (!result.text) {
        await releaseFileClaim();
        return { status: "silent", summary: null, summaryKey: "routines.run.silent", runId: result.runId };
      }
      if (test) {
        const title = `${row.name} · ${stamp}`;
        return {
          status: "ok",
          summary: result.text.slice(0, 200),
          summaryKey: "routines.run.wouldFile",
          summaryVars: { title },
          runId: result.runId,
          wouldDo: [
            { tool: "create_file", title: `Create the file "${title}"`, effect: "K1", decision: "allow" },
          ],
        };
      }
      const [still] = await db
        .select({ archivedAt: agents.archivedAt })
        .from(agents)
        .where(eq(agents.id, agent.id));
      if (!still || still.archivedAt) {
        await releaseFileClaim();
        return {
          ...fail("routines.run.agent_gone", "The agent was archived", "agent_gone"),
          runId: result.runId,
        };
      }
      const claimToken = fileClaimToken;
      const { row: file } = await createFile(deps, {
        workspaceId: row.workspaceId,
        title: `${row.name} · ${stamp}`,
        author: { type: "agent", id: agent.id },
        content: { kind: "document", markdown: result.text },
        ...(claimToken
          ? {
              inTx: async (tx, created) => {
                const settled = await tx
                  .update(schema.effectKeys)
                  .set({
                    status: "done",
                    output: {
                      content: JSON.stringify({
                        fileId: created.id,
                        title: created.title,
                        runId: result.runId,
                      }),
                      isError: false,
                    },
                  })
                  .where(
                    and(
                      eq(schema.effectKeys.key, fileEffectKey),
                      eq(schema.effectKeys.runId, claimToken),
                      eq(schema.effectKeys.status, "pending"),
                    ),
                  )
                  .returning({ key: schema.effectKeys.key });
                if (settled.length === 0) {
                  throw new Error(`routine file claim ${fileEffectKey} lost or expired before commit`);
                }
              },
            }
          : {}),
      });
      fileClaimToken = null;
      return {
        status: "ok",
        summary: file.title,
        summaryKey: "routines.run.file",
        summaryVars: { fileId: file.id, title: file.title },
        runId: result.runId,
      };
    } catch (err) {
      await releaseFileClaim();
      throw err;
    }
  }

  if (target.kind === "debate" && test)
    return {
      status: "ok",
      summary: row.name,
      summaryKey: "routines.run.wouldDebate",
      summaryVars: { title: row.name },
      wouldDo: [
        { tool: "open_debate", title: `Open the debate "${row.name}"`, effect: "K1", decision: "allow" },
      ],
    };
  if (target.kind === "debate") {
    const debateId = `deb_${root}`;
    const [existingDebate] = await db
      .select({ id: schema.debates.id })
      .from(schema.debates)
      .where(and(eq(schema.debates.workspaceId, row.workspaceId), eq(schema.debates.id, debateId)));
    if (!existingDebate && remainingTimeoutMs() <= 0) {
      return fail("routines.run.time_limit", "The routine reached its time limit", "time_limit");
    }
    const sectorIds = target.sectorIds ?? [];
    if (!existingDebate)
      for (const sectorId of sectorIds)
        if (
          (await sectorStop(db, row.workspaceId, sectorId)) === "sector_archived" ||
          !(await readsSector(db, row.workspaceId, row.createdBy, sectorId))
        )
          return fail(
            "routines.run.debate_sector",
            "Who created the routine no longer reads a sector seated at its debate",
            "sector_context",
          );
    const debate = await openDebate(deps, {
      id: debateId,
      workspaceId: row.workspaceId,
      title: row.name,
      goal: prompt,
      agentIds: target.agentIds,
      sectorIds,
      ...(sectorIds.length > 0 ? { leadAgentId: agent.id } : {}),
      roundLimit: target.roundLimit,
      createdBy: { type: "agent", id: agent.id },
      requesterUserId: row.createdBy,
      deferAdvance: opts?.deferDebateAdvance === true,
      origin: {
        kind: "routine",
        agentId: agent.id,
        routineId: row.id,
        ...(context?.untrusted ? { untrusted: context.untrusted } : {}),
      },
    });
    return {
      status: "ok",
      summary: debate.title,
      summaryKey: "routines.run.debate",
      summaryVars: { debateId: debate.id, title: debate.title },
    };
  }

  const tester = test ? testerOf(row, run.summaryVars) : row.createdBy;
  const dm = (userId: string) =>
    openDm(db, {
      workspaceId: row.workspaceId,
      userId,
      other: { type: "agent", id: agent.id },
    });
  const channelId = target.kind === "channel" ? target.channelId : await dm(row.createdBy);
  const channel = await channelInWorkspace(db, row.workspaceId, channelId);
  if (!channel || channel.archivedAt)
    return fail("routines.run.channel_gone", "The channel no longer exists", "channel_gone");
  const room = test ? await channelInWorkspace(db, row.workspaceId, await dm(tester)) : channel;
  if (!room) return fail("routines.run.channel_gone", "The channel no longer exists", "channel_gone");
  await db.update(routineExecutions).set({ channelId: room.id }).where(eq(routineExecutions.id, run.id));
  const [inChannel] = await db
    .select({ id: schema.channelMemberships.memberId })
    .from(schema.channelMemberships)
    .where(
      and(
        eq(schema.channelMemberships.channelId, channel.id),
        eq(schema.channelMemberships.memberType, "agent"),
        eq(schema.channelMemberships.memberId, agent.id),
      ),
    );
  if (!inChannel)
    return fail(
      "routines.run.agent_not_in_channel",
      `${agent.name} is not in this channel`,
      "agent_not_in_channel",
    );
  const routineRef = { routineId: row.id, name: row.name };
  const principalDm = target.kind === "dm" && agent.isPrimary;
  const ownThread = test || target.kind === "conversation" || principalDm;
  const { message } = await postMessage(deps, {
    workspaceId: row.workspaceId,
    channel: room,
    author: { type: "person", id: tester },
    body: prompt,
    clientId: `routine:${run.id}`,
    meta: {
      routine: { ...routineRef, ...(test ? { test: true } : {}) },
      ...(ownThread ? { spawnsThread: true } : {}),
      ...(context?.untrusted ? { untrusted: context.untrusted } : {}),
    },
  });
  const session = {
    channelId: room.id,
    threadId: message.threadId ?? (ownThread ? message.id : null),
    messageId: message.id,
  };
  const [trigger] = await db.select().from(messages).where(eq(messages.id, message.id));
  if (!trigger) return { ...fail("routines.run.error", "Message not saved", "error"), ...session };
  if (test || principalDm)
    await ensureThread(db, { root: trigger, by: { type: "person", id: tester }, at: deps.now() });
  const [priorRun] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.sourceMessageId, trigger.id), eq(runs.agentId, agent.id)))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(1);
  if (
    priorRun &&
    (priorRun.status === "failed" || priorRun.status === "canceled") &&
    priorRun.errorCode !== "interrupted"
  ) {
    const code = priorRun.errorCode ?? "";
    const reason = LIMIT_REASONS[code] ?? (priorRun.status === "canceled" ? "canceled" : "model");
    const restoredWouldDo: RoutineWouldDo[] = [...((priorRun.wouldDo as RoutineWouldDo[] | null) ?? [])];
    return {
      ...fail(`routines.run.${reason}`, priorRun.error ?? "The agent failed", reason),
      ...session,
      runId: priorRun.id,
      ...(test ? { wouldDo: restoredWouldDo } : {}),
    };
  }
  if (priorRun?.status === "done") {
    const completedReply = await loadFinalReply(db, priorRun);
    const withRun = { ...session, runId: priorRun.id };
    const restoredWouldDo: RoutineWouldDo[] = [...((priorRun.wouldDo as RoutineWouldDo[] | null) ?? [])];
    if (!completedReply) {
      return {
        status: "silent",
        summary: null,
        summaryKey: "routines.run.silent",
        ...withRun,
        ...(test ? { wouldDo: restoredWouldDo } : {}),
      };
    }
    if (test && room.id !== channel.id) {
      restoredWouldDo.push({
        tool: "reply",
        title: `Reply in #${channel.name}`,
        effect: "K1",
        decision: "allow",
      });
    }
    return {
      status: "ok",
      summary: completedReply.body.slice(0, 200),
      summaryKey: null,
      ...withRun,
      messageId: completedReply.id,
      ...(test ? { wouldDo: restoredWouldDo } : {}),
    };
  }
  const runTimeoutMs = remainingTimeoutMs();
  if (runTimeoutMs <= 0) {
    return {
      ...fail("routines.run.time_limit", "The routine reached its time limit", "time_limit"),
      ...session,
    };
  }
  limits.timeoutMs = fullTimeoutMs;
  limits.deadlineAt = runDeadlineAt;
  const started = await deps.runtime.runFor({
    agent,
    channel: room,
    trigger,
    replyMeta: { fromRoutine: routineRef },
    limits,
  });
  if (!started.ok && started.code === "archived")
    return { ...fail("routines.run.agent_gone", "The agent was archived", "agent_gone"), ...session };
  if (!started.ok && started.code === "personal_plan")
    return {
      ...fail("routines.run.personal_plan", `${agent.name} ${PERSONAL_PLAN_TEXT}`, "personal_plan"),
      ...session,
    };
  if (!started.ok && started.code === "busy")
    return {
      ...fail("routines.run.agent_busy", `${agent.name} was busy in this conversation`, "busy"),
      ...session,
    };
  if (!started.ok)
    return {
      status: "skipped",
      reason: "budget",
      summary: `${agent.name} is out of budget`,
      summaryKey: "routines.run.budget",
      ...session,
    };
  await started.done;
  const withRun = { ...session, runId: started.runId };
  const [agentRun] = await db.select().from(runs).where(eq(runs.id, started.runId));
  const recordedWouldDo: RoutineWouldDo[] = [...((agentRun?.wouldDo as RoutineWouldDo[] | null) ?? wouldDo)];
  if (agentRun?.status === "failed" || agentRun?.status === "canceled") {
    const code = agentRun.errorCode ?? "";
    const reason =
      code === "interrupted"
        ? "interrupted"
        : (LIMIT_REASONS[code] ?? (agentRun.status === "canceled" ? "canceled" : "model"));
    return {
      ...fail(`routines.run.${reason}`, agentRun.error ?? "The agent failed", reason),
      ...withRun,
      ...(test ? { wouldDo: recordedWouldDo } : {}),
    };
  }
  const reply = agentRun ? await loadFinalReply(db, agentRun) : null;
  if (!reply)
    return {
      status: "silent",
      summary: null,
      summaryKey: "routines.run.silent",
      ...withRun,
      ...(test ? { wouldDo: recordedWouldDo } : {}),
    };
  if (test && room.id !== channel.id)
    recordedWouldDo.push({
      tool: "reply",
      title: `Reply in #${channel.name}`,
      effect: "K1",
      decision: "allow",
    });
  return {
    status: "ok",
    summary: reply.body.slice(0, 200),
    summaryKey: null,
    ...withRun,
    messageId: reply.id,
    ...(test ? { wouldDo: recordedWouldDo } : {}),
  };
}

function isErrorOrCanceledReply(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  if (meta.canceled === true || meta.harnessUnavailable !== undefined) return true;
  const template = meta.bodyTemplate;
  return typeof template === "string" && (template.startsWith("run.") || template.startsWith("harness."));
}

async function loadFinalReply(
  db: Db,
  run: Pick<typeof runs.$inferSelect, "id" | "status" | "finalMessageId">,
): Promise<{ id: string; body: string } | null> {
  if (run.status !== "done") return null;
  if (run.finalMessageId) {
    const [row] = await db
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(eq(messages.id, run.finalMessageId))
      .limit(1);
    return row ?? null;
  }
  const rows = await db
    .select({ id: messages.id, body: messages.body, meta: messages.meta })
    .from(messages)
    .where(eq(messages.runId, run.id))
    .orderBy(desc(messages.createdAt), desc(messages.id));
  const reply = rows.find((r) => !isErrorOrCanceledReply(r.meta));
  return reply ? { id: reply.id, body: reply.body } : null;
}

const LIMIT_REASONS: Record<string, string> = {
  budget_exhausted: "budget",
  routine_budget: "routine_budget",
  step_limit: "step_limit",
  time_limit: "time_limit",
};
