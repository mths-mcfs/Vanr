import type { Message, MessageMeta } from "@vanr/contract";
import { actionCredential, type CredentialRef } from "@vanr/core/action-credential";
import { breakerOpen, type GateDecision } from "@vanr/core/effects";
import { storableText } from "@vanr/core/props";
import type { BudgetScope } from "@vanr/core/usage";
import { schema } from "@vanr/engine/db";
import { newId } from "@vanr/engine/ids";
import { and, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { AgentRow } from "../agents";
import { publishAssignment } from "../assignments/core";
import {
  DECISION_TTL_MS,
  mayAnswer,
  publishApproval,
  publishQuestion,
  type QuestionRow,
  toQuestion,
  trailEntry,
} from "../control";
import { fromApproval } from "../decisions/projectors";
import { enqueueDecision } from "../decisions/service";
import { closeNotifications } from "../notify/notifications";
import { scopesOf } from "./budget";
import {
  personSaid,
  REVIEWER_MAX_TOKENS,
  REVIEWER_MODEL,
  REVIEWER_SYSTEM,
  recentVerdicts,
  reviewPrompt,
  verdictOf,
} from "./reviewer";
import { type Live, RunCanceled, type RuntimeHost, requesterOf, setStatus } from "./state";
import type {
  ApprovalOutcome,
  ApprovalRequest,
  CardOptions,
  DecisionBy,
  ReviewRequest,
  ToolContext,
} from "./tools";

const { agents, approvals, assignmentCommands, assignments, gateDecisions, members, questions, workspaces } =
  schema;

type PostCard = (body: string, meta: MessageMeta, opts?: CardOptions) => Promise<Message>;

export function awaitsApproval(host: RuntimeHost, approvalId: string): boolean {
  return host.approvalWaiters.has(approvalId);
}

export function resolveApproval(host: RuntimeHost, approvalId: string, outcome: ApprovalOutcome): boolean {
  const wake = host.approvalWaiters.get(approvalId);
  if (!wake) return false;
  wake(outcome);
  return true;
}

export async function reviseApproval(
  host: RuntimeHost,
  approvalId: string,
  edits: Record<string, unknown>,
): Promise<Awaited<ReturnType<ApprovalRequest["revise"]>> | null> {
  const revise = host.approvalRevisers.get(approvalId);
  return revise ? revise(edits) : null;
}

export async function answerQuestion(
  host: RuntimeHost,
  questionId: string,
  answer: string,
  actorUserId: string,
  won?: () => void,
): Promise<QuestionRow | "not_asked" | null> {
  const out = await host.deps.db.transaction(async (tx) => {
    const [open] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, questionId), eq(questions.status, "open")));
    if (!open) return null;
    if (!(await mayAnswer(tx, open, actorUserId))) return "not_asked" as const;
    const [row] = await tx
      .update(questions)
      .set({ status: "answered", answer, responderUserId: actorUserId, answeredAt: host.deps.now() })
      .where(and(eq(questions.id, questionId), eq(questions.status, "open")))
      .returning();
    return row ?? null;
  });
  if (out === null || out === "not_asked") return out;
  won?.();
  host.questionWaiters.get(questionId)?.({ answer, actorUserId });
  await publishQuestion(host.deps, out, "question.closed");
  return out;
}

function waitOnMap<T>(
  map: Map<string, (v: T) => void>,
  id: string,
  signal: AbortSignal,
): { done: Promise<T>; drop: () => void } {
  let drop = () => {};
  const done = new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      map.delete(id);
      reject(signal.reason ?? new RunCanceled());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    const entry = (v: T) => {
      signal.removeEventListener("abort", onAbort);
      map.delete(id);
      resolve(v);
    };
    map.set(id, entry);
    drop = () => {
      signal.removeEventListener("abort", onAbort);
      if (map.get(id) === entry) map.delete(id);
      reject(new RunCanceled());
    };
  });
  done.catch(() => {});
  return { done, drop };
}

export async function closeWaits(host: RuntimeHost, runId: string | null): Promise<void> {
  const { db } = host.deps;
  const at = host.deps.now();
  const entry = trailEntry(at, "canceled", "The work stopped before a decision");
  const canceled = await db
    .update(approvals)
    .set({
      status: "canceled",
      decidedAt: at,
      trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
    })
    .where(and(eq(approvals.status, "pending"), runId ? eq(approvals.runId, runId) : undefined))
    .returning();
  for (const row of canceled) await publishApproval(host.deps, row, "approval.resolved");
  const expired = await db
    .update(questions)
    .set({ status: "expired" })
    .where(and(eq(questions.status, "open"), runId ? eq(questions.runId, runId) : undefined))
    .returning();
  for (const row of expired) await publishQuestion(host.deps, row, "question.closed");
  const commands = await db
    .update(assignmentCommands)
    .set({ state: "expired" })
    .where(
      and(
        eq(assignmentCommands.state, "pending"),
        isNull(assignmentCommands.jobId),
        runId ? eq(assignmentCommands.runId, runId) : isNotNull(assignmentCommands.runId),
      ),
    )
    .returning({ assignmentId: assignmentCommands.assignmentId, messageId: assignmentCommands.messageId });
  const touched = [...new Set(commands.map((c) => c.assignmentId))];
  if (touched.length) {
    for (const row of await db.select().from(assignments).where(inArray(assignments.id, touched))) {
      for (const c of commands)
        if (c.assignmentId === row.id && c.messageId)
          await closeNotifications(
            host.deps,
            row.workspaceId,
            `assignment:${row.id}:approval:${c.messageId}`,
          );
      publishAssignment(host.deps, row, "command");
    }
  }
}

export async function expireWaits(host: RuntimeHost): Promise<void> {
  const { db } = host.deps;
  const at = host.deps.now();
  const due = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(and(eq(approvals.status, "pending"), lte(approvals.expiresAt, at)));
  for (const { id } of due) {
    const entry = trailEntry(at, "expired", "Nobody decided in 24 hours");
    const [row] = await db
      .update(approvals)
      .set({
        status: "expired",
        decidedAt: at,
        trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
      })
      .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
      .returning();
    if (!row) continue;
    await publishApproval(host.deps, row, "approval.resolved");
    resolveApproval(host, id, { id, decision: "expired", reason: null, byName: null });
  }
  const old = new Date(at.getTime() - DECISION_TTL_MS);
  const stale = await db
    .update(questions)
    .set({ status: "expired" })
    .where(and(eq(questions.status, "open"), lte(questions.createdAt, old)))
    .returning();
  for (const row of stale) {
    host.questionWaiters.get(row.id)?.(null);
    await publishQuestion(host.deps, row, "question.closed");
  }
}

async function requesterStays(
  host: RuntimeHost,
  row: { workspaceId: string; requesterUserId: string | null },
): Promise<boolean> {
  if (!row.requesterUserId) return false;
  const [member] = await host.deps.db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.workspaceId, row.workspaceId), eq(members.userId, row.requesterUserId)));
  return member !== undefined;
}

export async function recordDecision(
  host: RuntimeHost,
  live: Live,
  d: {
    tool: string;
    decision: GateDecision;
    approvalId: string | null;
    credential?: CredentialRef | null;
    by?: DecisionBy;
  },
): Promise<void> {
  const { decision, by } = d;
  const who = actionCredential({
    agentId: live.agent.id,
    requesterId: requesterOf(live.trigger),
    credential: d.credential ?? null,
  });
  const outcome = by ? (by.kind === "rule" ? "allow" : by.verdict) : decision.kind;
  await host.deps.db.insert(gateDecisions).values({
    id: newId("tdec"),
    workspaceId: live.workspaceId,
    agentId: live.agent.id,
    runId: live.runId,
    tool: d.tool,
    effect: decision.effect,
    decision: outcome,
    reason: decision.kind === "allow" ? null : decision.reason,
    flags: [...decision.flags].sort(),
    approvalId: d.approvalId,
    initiatedBy: who.actingFor,
    credential: who.credential,
    by: by?.kind ?? null,
    ruleId: by?.kind === "rule" ? by.ruleId : null,
    createdAt: host.deps.now(),
  });
}

export async function reviewCall(
  host: RuntimeHost,
  input: {
    agent: AgentRow;
    channelId: string;
    threadId: string | null;
    requesterId: string | null;
    requestAt: Date;
    req: ReviewRequest;
    scopes?: readonly BudgetScope[];
    assignmentId?: string;
  },
): Promise<"allow" | "ask" | null> {
  const { db } = host.deps;
  const at = host.deps.now();
  const [workspace] = await db
    .select({ on: workspaces.approvalReviewer })
    .from(workspaces)
    .where(eq(workspaces.id, input.agent.workspaceId));
  if (!workspace?.on || !input.requesterId) return null;
  if (breakerOpen(await recentVerdicts(db, input.agent.id, at))) return null;
  const said = await personSaid(db, {
    channelId: input.channelId,
    threadId: input.threadId,
    requesterId: input.requesterId,
    requestAt: input.requestAt,
    upTo: at,
  });
  if (said.length === 0) return null;
  const res = await host.complete({
    agent: input.agent,
    initiatedBy: input.requesterId,
    system: REVIEWER_SYSTEM,
    prompt: reviewPrompt(said, input.req),
    what: `Review ${input.req.tool}`,
    maxTokens: REVIEWER_MAX_TOKENS,
    source: "review",
    model: REVIEWER_MODEL,
    channelId: input.channelId,
    sourceChannelId: input.channelId,
    scopes: input.scopes,
    assignmentId: input.assignmentId,
  });
  return res.ok ? verdictOf(res.text) : null;
}

export function createApprovalRequester(
  host: RuntimeHost,
  live: Live,
  postCard: PostCard,
): ToolContext["requestApproval"] {
  const { db } = host.deps;
  return async (req) => {
    if (live.draftFor)
      return {
        id: "",
        decision: "rejected",
        reason:
          "this reply is a private draft; actions that need approval only run when you are called without draft mode",
        byName: "Draft mode",
      };
    const created = host.deps.now();
    const title = req.card.title ?? req.preview.title;
    const row = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(approvals)
        .values({
          id: newId("apv"),
          workspaceId: live.workspaceId,
          sectorId: live.channel.sectorId ?? null,
          agentId: live.agent.id,
          channelId: live.channel.id,
          threadId: live.threadId,
          runId: live.runId,
          tool: req.tool,
          scope: req.card.scope ?? `tool:${req.tool}`,
          title,
          detail: req.preview.body ?? "",
          params: req.card.params ?? {},
          why: req.card.why ?? "",
          issue: req.card.issue ?? null,
          connector: req.card.connector ?? null,
          linkedAccount: req.card.linkedAccount ?? null,
          effect: req.effect,
          gateReason: req.gateReason,
          flags: req.reasons.map((r) => ({ flag: r.flag, source: r.source })),
          preview: req.preview,
          input: req.input,
          payloadHash: req.payloadHash,
          editable: req.editable,
          ruleKey: live.agent.isPrimary ? null : (req.rule?.key ?? null),
          ruleLabel: live.agent.isPrimary ? null : (req.rule?.label ?? null),
          requesterUserId: live.trigger.authorId,
          expiresAt: new Date(created.getTime() + DECISION_TTL_MS),
          trail: [
            trailEntry(created, "requested", `${live.agent.name} asked`, { name: live.agent.name }),
            ...(req.reviewed
              ? [trailEntry(created, "reviewed", "The reviewer model asked for a person")]
              : []),
          ],
        })
        .returning();
      if (!inserted) throw new Error("approval insert returned nothing");
      await enqueueDecision(tx, fromApproval(inserted));
      return inserted;
    });
    await recordDecision(host, live, {
      tool: req.tool,
      decision: {
        kind: "ask",
        reason: req.gateReason,
        effect: req.effect,
        flags: req.flags,
        preview: req.preview,
        payloadHash: req.payloadHash,
      },
      approvalId: row.id,
      credential: req.credential,
      ...(req.reviewed ? { by: { kind: "reviewer", verdict: "ask" } as const } : {}),
    });
    const waiting = waitOnMap(host.approvalWaiters, row.id, live.controller.signal);
    host.approvalRevisers.set(row.id, req.revise);
    try {
      const card = await postCard(title, { approvalId: row.id });
      const [withCard] = await db
        .update(approvals)
        .set({ messageId: card.id })
        .where(eq(approvals.id, row.id))
        .returning();
      await setStatus(host, live, "paused_for_approval");
      await publishApproval(host.deps, withCard ?? row, "approval.requested");
    } catch (err) {
      waiting.drop();
      host.approvalRevisers.delete(row.id);
      throw err;
    }
    const outcome = await waiting.done.finally(() => host.approvalRevisers.delete(row.id));
    await setStatus(host, live, "running");
    if (live.agent.isPrimary && outcome.decision === "approved" && !(await requesterStays(host, row)))
      return {
        ...outcome,
        decision: "rejected" as const,
        reason: "the person who asked is no longer in the workspace",
      };
    return outcome;
  };
}

export function createReviewHandler(host: RuntimeHost, live: Live): ToolContext["review"] {
  return async (req) =>
    reviewCall(host, {
      agent: live.agent,
      channelId: live.channel.id,
      threadId: live.threadId,
      requesterId: requesterOf(live.trigger),
      requestAt: live.trigger.createdAt,
      req,
      scopes: await scopesOf(host, live),
      assignmentId: live.assignment?.assignmentId,
    });
}

export function createApprovalSettler(host: RuntimeHost): ToolContext["settleApproval"] {
  const { db } = host.deps;
  return async (id, result) => {
    const clean = { ok: result.ok, text: storableText(result.text) };
    const done = host.deps.now();
    const entry = clean.ok
      ? trailEntry(done, "executed", "Done")
      : trailEntry(done, "failed", "Failed", { error: storableText(clean.text.slice(0, 200)) });
    const [row] = await db
      .update(approvals)
      .set({
        appliedAt: done,
        result: clean,
        trail: sql`${approvals.trail} || ${JSON.stringify([entry])}::jsonb`,
      })
      .where(eq(approvals.id, id))
      .returning();
    if (row) await publishApproval(host.deps, row, "approval.resolved");
  };
}

export function createAskHandler(host: RuntimeHost, live: Live, postCard: PostCard): ToolContext["ask"] {
  const { db } = host.deps;
  return async (text, choices, opts) => {
    if (live.draftFor) return null;
    const [owner] = opts?.toOwner
      ? await db.select({ id: agents.ownerUserId }).from(agents).where(eq(agents.id, live.agent.id))
      : [];
    const [row] = await db
      .insert(questions)
      .values({
        id: newId("q"),
        workspaceId: live.workspaceId,
        agentId: live.agent.id,
        channelId: live.channel.id,
        threadId: live.threadId,
        runId: live.runId,
        askedUserId: owner?.id ?? opts?.to ?? live.trigger.authorId,
        askedOwner: opts?.toOwner === true,
        text,
        choices,
      })
      .returning();
    if (!row) throw new Error("question insert returned nothing");
    const waiting = waitOnMap(host.questionWaiters, row.id, live.controller.signal);
    live.waitingQuestion = { id: row.id };
    try {
      const card = await postCard(
        text,
        { question: toQuestion(row), ...(opts?.untrusted ? { untrusted: opts.untrusted } : {}) },
        opts?.untrusted ? { mentions: false } : undefined,
      );
      const [withCard] = await db
        .update(questions)
        .set({ messageId: card.id })
        .where(eq(questions.id, row.id))
        .returning();
      await setStatus(host, live, "paused_for_input");
      await publishQuestion(host.deps, withCard ?? row, "question.raised");
    } catch (err) {
      waiting.drop();
      live.waitingQuestion = null;
      throw err;
    }
    const answer = await waiting.done.finally(() => {
      live.waitingQuestion = null;
    });
    await setStatus(host, live, "running");
    return answer;
  };
}
