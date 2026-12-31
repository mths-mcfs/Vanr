import type { InferenceDoneFrame } from "@vanr/core/runner-protocol";
import { schema } from "@vanr/engine/db";
import { and, desc, eq } from "drizzle-orm";
import type { AppDeps } from "../context";
import { log } from "../logger";

const { inferenceRequests, inferenceAttempts } = schema;
const ERROR_MESSAGE_MAX = 2000;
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

export type ReconcileInferenceResult =
  | { accepted: false; shouldAck: false; reason: "not_owned" }
  | { accepted: true; shouldAck: true; updated: false }
  | { accepted: true; shouldAck: true; updated: true; requestId: string; attemptId: string };

const doneListeners = new Set<InferenceDoneListener>();

export function onInferenceDone(listener: InferenceDoneListener): () => void {
  doneListeners.add(listener);
  return () => {
    doneListeners.delete(listener);
  };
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
): Promise<ReconcileInferenceResult> {
  const { workspaceId, runnerId } = input;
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
    const owned = attempts.find(
      (row) =>
        row.laneKind === "harness" &&
        row.runnerId === runnerId &&
        (frame.attemptId === undefined || row.id === frame.attemptId),
    );
    if (!owned) return "not_owned" as const;
    if (TERMINAL.has(owned.status)) return "already_terminal" as const;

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

    if (TERMINAL.has(request.status) || attempts[0]?.id !== owned.id)
      return { request, attempt, requestUpdated: false };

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
    return { request: updatedRequest, attempt, requestUpdated: true };
  });

  if (settled === "not_owned") {
    log.warn("inference.done_not_owned", { workspaceId, runnerId, requestId: frame.requestId });
    return { accepted: false, shouldAck: false, reason: "not_owned" };
  }
  if (settled === "already_terminal") return { accepted: true, shouldAck: true, updated: false };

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
