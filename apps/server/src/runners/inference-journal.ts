import type { HarnessTurnResult, InferenceDoneFrame, RunnerFrame } from "@vanr/core/runner-protocol";
import { type Db, schema } from "@vanr/engine/db";
import { and, desc, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";

const { inferenceRequests, inferenceAttempts } = schema;
const ERROR_MESSAGE_MAX = 2000;
const TOOL_RESULT_MAX = 400_000;
const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31);

export type InferenceRequestRow = typeof inferenceRequests.$inferSelect;
export type InferenceAttemptRow = typeof inferenceAttempts.$inferSelect;

export interface InferenceDoneEvent {
  request: InferenceRequestRow;
  attempt: InferenceAttemptRow;
  requestUpdated: boolean;
  frame: InferenceDoneFrame;
}

export type InferenceDoneListener = (deps: AppDeps, event: InferenceDoneEvent) => Promise<void> | void;

export type InferenceResultConsumer = (
  tx: Db,
  event: {
    request: InferenceRequestRow;
    attempt: InferenceAttemptRow;
    requestUpdated: boolean;
    result: HarnessTurnResult;
    frame: InferenceDoneFrame;
  },
) => Promise<void>;

export interface DurableToolOutcome {
  content: string;
  isError: boolean;
}

export type DurableToolHandler = (
  name: string,
  input: unknown,
  callId: string,
) => Promise<DurableToolOutcome>;

interface DurableToolCall {
  promise: Promise<DurableToolOutcome>;
  settled: boolean;
  outcome?: DurableToolOutcome;
}

interface DurableToolRegistration {
  workspaceId: string;
  runnerId: string;
  onTool: DurableToolHandler;
  calls: Map<string, DurableToolCall>;
  generation: number;
}

export type ReconcileInferenceResult =
  | {
      accepted: false;
      shouldAck: false;
      reason: "not_owned" | "ambiguous_attempt" | "missing_result" | "no_result_consumer";
    }
  | { accepted: true; shouldAck: true; updated: false }
  | { accepted: true; shouldAck: true; updated: true; requestId: string; attemptId: string };

const doneListeners = new Set<InferenceDoneListener>();
const durableTools = new Map<string, DurableToolRegistration>();
let resultConsumer: InferenceResultConsumer | null = null;

export function onInferenceDone(listener: InferenceDoneListener): () => void {
  doneListeners.add(listener);
  return () => {
    doneListeners.delete(listener);
  };
}

export function setInferenceResultConsumer(consumer: InferenceResultConsumer | null): () => void {
  const previous = resultConsumer;
  resultConsumer = consumer;
  return () => {
    if (resultConsumer === consumer) resultConsumer = previous;
  };
}

export function registerDurableInferenceTools(input: {
  workspaceId: string;
  runnerId: string;
  requestId: string;
  onTool: DurableToolHandler;
}): () => void {
  const existing = durableTools.get(input.requestId);
  let entry: DurableToolRegistration;
  if (existing) {
    if (existing.workspaceId !== input.workspaceId || existing.runnerId !== input.runnerId) {
      throw new Error("Durable inference tool registration conflicts with another owner");
    }
    existing.onTool = input.onTool;
    existing.generation += 1;
    entry = existing;
  } else {
    entry = {
      workspaceId: input.workspaceId,
      runnerId: input.runnerId,
      onTool: input.onTool,
      calls: new Map(),
      generation: 1,
    };
    durableTools.set(input.requestId, entry);
  }
  const generation = entry.generation;
  return () => {
    if (durableTools.get(input.requestId) === entry && entry.generation === generation) {
      durableTools.delete(input.requestId);
    }
  };
}

export function handleDurableInferenceTool(
  deps: AppDeps,
  input: { workspaceId: string; runnerId: string },
  frame: Extract<RunnerFrame, { type: "harness.tool" }>,
): boolean {
  const reg = durableTools.get(frame.id);
  if (!reg) return false;
  const sendResult = (outcome: DurableToolOutcome) => {
    deps.runners.send(input.runnerId, {
      type: "harness.tool_result",
      id: frame.id,
      callId: frame.callId,
      content: outcome.content.slice(0, TOOL_RESULT_MAX),
      isError: outcome.isError,
    });
  };
  if (reg.workspaceId !== input.workspaceId || reg.runnerId !== input.runnerId) {
    sendResult({ content: "This turn is not on this runner", isError: true });
    return true;
  }
  const existing = reg.calls.get(frame.callId);
  if (existing) {
    if (existing.settled && existing.outcome) sendResult(existing.outcome);
    else void existing.promise.then(sendResult);
    return true;
  }
  const promise = Promise.resolve()
    .then(() => reg.onTool(frame.name, frame.input, frame.callId))
    .catch(
      (err): DurableToolOutcome => ({
        content: err instanceof Error ? err.message : String(err),
        isError: true,
      }),
    );
  const call: DurableToolCall = { promise, settled: false };
  reg.calls.set(frame.callId, call);
  void promise.then((outcome) => {
    call.settled = true;
    call.outcome = outcome;
    sendResult(outcome);
  });
  return true;
}

const TERMINAL: ReadonlySet<InferenceRequestRow["status"] | InferenceAttemptRow["status"]> = new Set([
  "completed",
  "failed",
  "canceled",
] as const);

const storedText = (value: string) => value.replaceAll("\0", "");
const storedMessage = (value: string) => storedText(value).slice(0, ERROR_MESSAGE_MAX);

function parseTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  const ms = date.getTime();
  return ms >= 0 && ms <= MAX_TIMESTAMP_MS ? date : null;
}

function outcomeOf(frame: InferenceDoneFrame) {
  const { error } = frame;
  switch (frame.status) {
    case "completed":
      return { status: "completed", failureClass: null, errorCode: null, errorMessage: null } as const;
    case "canceled":
      return {
        status: "canceled",
        failureClass: error?.failureClass ?? null,
        errorCode: error?.code ?? "canceled",
        errorMessage: error ? storedMessage(error.message) : null,
      } as const;
    case "interrupted":
      return {
        status: "failed",
        failureClass: "unknown",
        errorCode: error?.code ?? "offline",
        errorMessage: storedMessage(error?.message ?? "Inference interrupted"),
      } as const;
    case "failed":
      return {
        status: "failed",
        failureClass: error?.failureClass ?? "unknown",
        errorCode: error?.code ?? "harness_failed",
        errorMessage: storedMessage(error?.message ?? "Harness failed"),
      } as const;
  }
}

export async function reconcileInferenceDone(
  deps: AppDeps,
  input: { workspaceId: string; runnerId: string },
  frame: InferenceDoneFrame,
  opts?: { consumeResult?: InferenceResultConsumer },
): Promise<ReconcileInferenceResult> {
  const { workspaceId, runnerId } = input;
  if (frame.status === "completed" && !frame.result) {
    log.warn("inference.done_missing_result", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "missing_result" };
  }

  const consumer = opts?.consumeResult ?? resultConsumer;
  const settled = await deps.db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(inferenceRequests)
      .where(and(eq(inferenceRequests.id, frame.requestId), eq(inferenceRequests.workspaceId, workspaceId)))
      .for("update");
    if (!request) return "not_owned" as const;

    const attempts = await tx
      .select()
      .from(inferenceAttempts)
      .where(and(eq(inferenceAttempts.requestId, request.id), eq(inferenceAttempts.workspaceId, workspaceId)))
      .orderBy(desc(inferenceAttempts.attemptNumber))
      .for("update");
    const runnerAttempts = attempts.filter((row) => row.laneKind === "harness" && row.runnerId === runnerId);
    let owned: InferenceAttemptRow | undefined;
    if (frame.attemptId !== undefined) {
      owned = runnerAttempts.find((row) => row.id === frame.attemptId);
    } else {
      if (runnerAttempts.length > 1) return "ambiguous_attempt" as const;
      owned = runnerAttempts[0];
    }
    if (!owned) return "not_owned" as const;
    if (TERMINAL.has(owned.status)) return "already_terminal" as const;

    if (frame.status === "completed") {
      if (!frame.result) return "missing_result" as const;
      if (!consumer) return "no_result_consumer" as const;
    }

    const now = deps.now();
    const outcome = outcomeOf(frame);
    const startedAt = parseTimestamp(frame.startedAt);
    const finishedAt = parseTimestamp(frame.endedAt) ?? now;
    const model = frame.result?.model;

    const [attempt] = await tx
      .update(inferenceAttempts)
      .set({
        ...outcome,
        model: model ? storedText(model) : owned.model,
        startedAt: owned.startedAt ?? startedAt,
        finishedAt,
      })
      .where(and(eq(inferenceAttempts.id, owned.id), eq(inferenceAttempts.workspaceId, workspaceId)))
      .returning();
    if (!attempt) throw new Error("inference attempt vanished while locked");

    let finalRequest = request;
    let requestUpdated = false;
    if (!TERMINAL.has(request.status) && attempts[0]?.id === owned.id) {
      const [updatedRequest] = await tx
        .update(inferenceRequests)
        .set({
          ...outcome,
          startedAt: request.startedAt ?? attempt.startedAt,
          finishedAt,
          updatedAt: now,
        })
        .where(and(eq(inferenceRequests.id, request.id), eq(inferenceRequests.workspaceId, workspaceId)))
        .returning();
      if (!updatedRequest) throw new Error("inference request vanished while locked");
      finalRequest = updatedRequest;
      requestUpdated = true;
    }

    if (frame.status === "completed" && frame.result && consumer) {
      await consumer(tx, {
        request: finalRequest,
        attempt,
        requestUpdated,
        result: frame.result,
        frame,
      });
    }

    return { request: finalRequest, attempt, requestUpdated };
  });

  if (settled === "not_owned") {
    log.warn("inference.done_not_owned", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "not_owned" };
  }
  if (settled === "ambiguous_attempt") {
    log.warn("inference.done_ambiguous_attempt", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "ambiguous_attempt" };
  }
  if (settled === "missing_result") {
    log.warn("inference.done_missing_result", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "missing_result" };
  }
  if (settled === "no_result_consumer") {
    log.warn("inference.done_no_result_consumer", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "no_result_consumer" };
  }
  if (settled === "already_terminal") return { accepted: true, shouldAck: true, updated: false };

  if (TERMINAL.has(settled.request.status)) {
    const reg = durableTools.get(settled.request.id);
    if (reg && reg.workspaceId === workspaceId && reg.runnerId === runnerId) {
      durableTools.delete(settled.request.id);
    }
  }

  for (const listener of doneListeners) {
    try {
      await listener(deps, { ...settled, frame });
    } catch (err) {
      log.error("inference.listener_failed", { err, requestId: settled.request.id });
    }
  }
  return {
    accepted: true,
    shouldAck: true,
    updated: true,
    requestId: settled.request.id,
    attemptId: settled.attempt.id,
  };
}
