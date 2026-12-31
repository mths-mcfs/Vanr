import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { HarnessTurnResult, InferenceDoneFrame, ServerFrame } from "@vanr/core/runner-protocol";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import "../server";
import type { AppDeps } from "../context";
import { createWorkspace } from "../members";
import type { RunnerSocket } from "./hub";
import {
  type InferenceDoneEvent,
  onInferenceDone,
  reconcileInferenceDone,
  registerDurableInferenceTools,
  setInferenceResultConsumer,
} from "./inference-journal";
import { runnerMessage, runnerSocketData } from "./socket";

let opened: OpenDb;
let wsA = "";
let wsB = "";
let runnerA = "";
let runnerA2 = "";
let runnerB = "";
let seq = 0;

interface ConsumedEntry {
  requestId: string;
  attemptId: string;
  requestUpdated: boolean;
  result: HarnessTurnResult;
}

const NOW = new Date("2026-01-10T10:00:00.000Z");
const STARTED = "2026-01-10T09:58:00.000Z";
const ENDED = "2026-01-10T09:59:00.000Z";

async function seedRunner(workspaceId: string, pairedByUserId: string) {
  const id = `rnr_journal_${++seq}`;
  await opened.db.insert(schema.runners).values({
    id,
    workspaceId,
    name: id,
    tokenHash: `tok_${id}`,
    storeKey: `key_${id}`,
    pairedByUserId,
  });
  return id;
}

async function seedRequest(overrides: Partial<typeof schema.inferenceRequests.$inferInsert> = {}) {
  const id = `inf_request_${++seq}`;
  await opened.db.insert(schema.inferenceRequests).values({
    id,
    workspaceId: wsA,
    purpose: "sector",
    mode: "harness_managed_loop",
    status: "running",
    ...overrides,
  });
  return id;
}

async function seedAttempt(
  requestId: string,
  overrides: Partial<typeof schema.inferenceAttempts.$inferInsert> = {},
) {
  const id = `inf_attempt_${++seq}`;
  await opened.db.insert(schema.inferenceAttempts).values({
    id,
    workspaceId: wsA,
    requestId,
    attemptNumber: 1,
    laneKind: "harness",
    runnerId: runnerA,
    executor: "claude_code",
    model: "seed-model",
    status: "running",
    ...overrides,
  });
  return id;
}

async function rows(requestId: string) {
  const [request] = await opened.db
    .select()
    .from(schema.inferenceRequests)
    .where(eq(schema.inferenceRequests.id, requestId));
  const attempts = await opened.db
    .select()
    .from(schema.inferenceAttempts)
    .where(eq(schema.inferenceAttempts.requestId, requestId))
    .orderBy(schema.inferenceAttempts.attemptNumber);
  return { request, attempts };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function connection(
  runnerId: string,
  workspaceId: string,
  db: AppDeps["db"] = opened.db,
  onFallbackTool?: (frame: { id: string; callId: string; name: string; input: unknown }) => void,
) {
  const sent: { runnerId: string; frame: ServerFrame }[] = [];
  const deps = {
    db,
    now: () => NOW,
    runners: {
      isCurrent: () => true,
      send: (to: string, frame: ServerFrame) => {
        sent.push({ runnerId: to, frame });
        return true;
      },
      onHarnessTool: (
        _ws: RunnerSocket,
        frame: { id: string; callId: string; name: string; input: unknown },
      ) => {
        onFallbackTool?.(frame);
      },
    },
  } as unknown as AppDeps;
  const ws = { data: { ...runnerSocketData(), runnerId, workspaceId } } as unknown as RunnerSocket;
  return {
    deps,
    sent,
    done: (frame: Omit<InferenceDoneFrame, "type">) =>
      runnerMessage(deps, ws, JSON.stringify({ type: "inference.done", ...frame })),
    raw: (payload: unknown) => runnerMessage(deps, ws, JSON.stringify(payload)),
    tool: (frame: { id: string; callId: string; name: string; input: unknown }) =>
      runnerMessage(deps, ws, JSON.stringify({ type: "harness.tool", ...frame })),
  };
}

const ackTo = (runnerId: string, requestId: string) => ({
  runnerId,
  frame: { type: "inference.ack" as const, requestId },
});
const result: HarnessTurnResult = {
  text: "ok",
  usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 },
  model: "real-model",
};

beforeAll(async () => {
  opened = await openDb({ kind: "pglite", dataDir: null });
  await opened.db.insert(schema.users).values([
    { id: "u_a", name: "A", email: "a@journal.test" },
    { id: "u_b", name: "B", email: "b@journal.test" },
  ]);
  wsA = (await createWorkspace(opened.db, { name: "A", context: "", user: { id: "u_a", name: "A" } }))
    .workspaceId;
  wsB = (await createWorkspace(opened.db, { name: "B", context: "", user: { id: "u_b", name: "B" } }))
    .workspaceId;
  runnerA = await seedRunner(wsA, "u_a");
  runnerA2 = await seedRunner(wsA, "u_a");
  runnerB = await seedRunner(wsB, "u_b");
});
afterAll(() => opened.close());

describe("inference.done reconciliation", () => {
  let consumed: ConsumedEntry[] = [];
  let offConsumer: (() => void) | null = null;

  beforeEach(() => {
    consumed = [];
    offConsumer = setInferenceResultConsumer(async (_tx, event) => {
      consumed.push({
        requestId: event.request.id,
        attemptId: event.attempt.id,
        requestUpdated: event.requestUpdated,
        result: event.result,
      });
    });
  });

  afterEach(() => {
    offConsumer?.();
    offConsumer = null;
  });

  test("completed updates the attempt and the request, consumes the result in tx, then acks", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({
      requestId,
      attemptId,
      status: "completed",
      result,
      startedAt: STARTED,
      endedAt: ENDED,
    });
    const { request, attempts } = await rows(requestId);
    const settled = {
      status: "completed",
      failureClass: null,
      errorCode: null,
      errorMessage: null,
      startedAt: new Date(STARTED),
      finishedAt: new Date(ENDED),
    };
    expect(request).toMatchObject({ ...settled, updatedAt: NOW });
    expect(attempts[0]).toMatchObject({ ...settled, model: "real-model" });
    expect(consumed).toEqual([
      {
        requestId,
        attemptId,
        requestUpdated: true,
        result,
      },
    ]);
    expect(runner.sent).toEqual([ackTo(runnerA, requestId)]);
  });

  test("interrupted is stored as an unknown failure in both tables, then acks", async () => {
    const startedAt = new Date("2026-01-10T08:00:00.000Z");
    const requestId = await seedRequest({ startedAt });
    await seedAttempt(requestId, { startedAt });
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, status: "interrupted", startedAt: STARTED, endedAt: "not a date" });
    const { request, attempts } = await rows(requestId);
    const settled = {
      status: "failed",
      failureClass: "unknown",
      errorCode: "offline",
      errorMessage: "Inference interrupted",
      startedAt,
      finishedAt: NOW,
    };
    expect(request).toMatchObject(settled);
    expect(attempts[0]).toMatchObject({ ...settled, model: "seed-model" });
    expect(consumed).toEqual([]);
    expect(runner.sent).toEqual([ackTo(runnerA, requestId)]);
  });

  test("failed and canceled keep the runner's error", async () => {
    for (const status of ["failed", "canceled"] as const) {
      const requestId = await seedRequest();
      await seedAttempt(requestId);
      const runner = connection(runnerA, wsA);
      await runner.done({
        requestId,
        status,
        error: { code: "no_slot", message: "bu\0sy", failureClass: "not_started" },
      });
      const { request, attempts } = await rows(requestId);
      const settled = { status, failureClass: "not_started", errorCode: "no_slot", errorMessage: "busy" };
      expect(request).toMatchObject(settled);
      expect(attempts[0]).toMatchObject(settled);
      expect(runner.sent).toHaveLength(1);
    }
    expect(consumed).toEqual([]);
  });

  test("a conflicting duplicate changes nothing and still acks", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, attemptId, status: "completed", result });
    const before = await rows(requestId);
    const duplicate = { type: "inference.done", requestId, attemptId, status: "failed" } as const;
    await runner.done(duplicate);
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toHaveLength(1);
    expect(runner.sent).toEqual([ackTo(runnerA, requestId), ackTo(runnerA, requestId)]);
    expect(
      await reconcileInferenceDone(runner.deps, { workspaceId: wsA, runnerId: runnerA }, duplicate),
    ).toEqual({ accepted: true, shouldAck: true, updated: false });
  });

  test("a stale attempt settles itself without touching the request", async () => {
    const requestId = await seedRequest();
    const first = await seedAttempt(requestId);
    const second = await seedAttempt(requestId, { attemptNumber: 2 });
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, attemptId: first, status: "failed" });
    const stale = await rows(requestId);
    expect(stale.request).toEqual(before.request);
    expect(stale.attempts[0]).toMatchObject({ id: first, status: "failed", errorCode: "harness_failed" });
    expect(stale.attempts[1]).toEqual(before.attempts[1]);
    expect(runner.sent).toEqual([ackTo(runnerA, requestId)]);
    await runner.done({ requestId, attemptId: second, status: "completed", result });
    expect((await rows(requestId)).request?.status).toBe("completed");
    expect(consumed).toEqual([{ requestId, attemptId: second, requestUpdated: true, result }]);
  });

  test("a request that already ended is not reopened by its latest attempt", async () => {
    const requestId = await seedRequest({ status: "canceled" });
    const attemptId = await seedAttempt(requestId);
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, status: "completed", result });
    const after = await rows(requestId);
    expect(after.request).toEqual(before.request);
    expect(after.attempts[0]?.status).toBe("completed");
    expect(consumed).toEqual([{ requestId, attemptId, requestUpdated: false, result }]);
    expect(runner.sent).toHaveLength(1);
  });

  test("another runner of the workspace changes nothing and gets no ack", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const before = await rows(requestId);
    const runner = connection(runnerA2, wsA);
    await runner.done({ requestId, attemptId, status: "completed", result });
    await runner.done({ requestId, status: "completed", result });
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
    expect(runner.sent).toEqual([]);
  });

  test("a runner of another workspace changes nothing and gets no ack", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const before = await rows(requestId);
    for (const runnerId of [runnerB, runnerA]) {
      const runner = connection(runnerId, wsB);
      await runner.done({ requestId, attemptId, status: "completed", result });
      await runner.done({ requestId, status: "completed", result });
      expect(runner.sent).toEqual([]);
    }
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
  });

  test("an API attempt or an unknown attempt id is refused", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId, { laneKind: "api" });
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, attemptId, status: "completed", result });
    const other = await seedRequest();
    await seedAttempt(other);
    const otherBefore = await rows(other);
    await runner.done({ requestId: other, attemptId, status: "completed", result });
    expect(await rows(requestId)).toEqual(before);
    expect(await rows(other)).toEqual(otherBefore);
    expect(consumed).toEqual([]);
    expect(runner.sent).toEqual([]);
  });

  test("ambiguous completion without attemptId is refused when multiple runner attempts exist", async () => {
    const requestId = await seedRequest();
    await seedAttempt(requestId, { attemptNumber: 1 });
    await seedAttempt(requestId, { attemptNumber: 2 });
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, status: "completed", result });
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
    expect(runner.sent).toEqual([]);
    const direct = await reconcileInferenceDone(
      runner.deps,
      { workspaceId: wsA, runnerId: runnerA },
      { type: "inference.done", requestId, status: "completed", result },
    );
    expect(direct).toEqual({ accepted: false, shouldAck: false, reason: "ambiguous_attempt" });
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
  });

  test("completed without a registered result consumer is refused without mutating db or acking", async () => {
    const requestId = await seedRequest();
    await seedAttempt(requestId);
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    const off = setInferenceResultConsumer(null);
    try {
      await runner.done({ requestId, status: "completed", result });
      expect(await rows(requestId)).toEqual(before);
      expect(runner.sent).toEqual([]);
      const direct = await reconcileInferenceDone(
        runner.deps,
        { workspaceId: wsA, runnerId: runnerA },
        { type: "inference.done", requestId, status: "completed", result },
      );
      expect(direct).toEqual({ accepted: false, shouldAck: false, reason: "no_result_consumer" });
      expect(await rows(requestId)).toEqual(before);
      expect(runner.sent).toEqual([]);
    } finally {
      off();
    }
  });

  test("a throwing result consumer rolls back both journal rows and consumer writes with no ack", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const markerId = `inf_marker_${++seq}`;
    const before = await rows(requestId);
    let listenersCalled = 0;
    const offListener = onInferenceDone(() => {
      listenersCalled++;
    });
    const offThrowing = setInferenceResultConsumer(async (tx, event) => {
      expect(event.result).toEqual(result);
      await tx.insert(schema.inferenceRequests).values({
        id: markerId,
        workspaceId: wsA,
        purpose: "sector",
        mode: "harness_managed_loop",
        status: "completed",
      });
      throw new Error("consumer boom");
    });
    try {
      const runner = connection(runnerA, wsA);
      await expect(runner.done({ requestId, attemptId, status: "completed", result })).rejects.toThrow(
        "consumer boom",
      );
      expect(await rows(requestId)).toEqual(before);
      expect((await rows(markerId)).request).toBeUndefined();
      expect(runner.sent).toEqual([]);
      expect(listenersCalled).toBe(0);
    } finally {
      offThrowing();
      offListener();
    }
  });

  test("a succeeding result consumer commits atomically with journal rows and acks", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const markerId = `inf_marker_${++seq}`;
    const offMarker = setInferenceResultConsumer(async (tx, event) => {
      await tx.insert(schema.inferenceRequests).values({
        id: markerId,
        workspaceId: wsA,
        purpose: "sector",
        mode: "harness_managed_loop",
        status: "completed",
        errorMessage: event.result.text,
      });
    });
    try {
      const runner = connection(runnerA, wsA);
      await runner.done({ requestId, attemptId, status: "completed", result });
      expect((await rows(requestId)).request?.status).toBe("completed");
      expect((await rows(requestId)).attempts[0]?.status).toBe("completed");
      expect((await rows(markerId)).request).toMatchObject({
        purpose: "sector",
        status: "completed",
        errorMessage: "ok",
      });
      expect(runner.sent).toEqual([ackTo(runnerA, requestId)]);
    } finally {
      offMarker();
    }
  });

  test("duplicate completed acks idempotently even without a registered consumer", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, attemptId, status: "completed", result });
    const off = setInferenceResultConsumer(null);
    try {
      const replay = await reconcileInferenceDone(
        runner.deps,
        { workspaceId: wsA, runnerId: runnerA },
        { type: "inference.done", requestId, attemptId, status: "completed", result },
      );
      expect(replay).toEqual({ accepted: true, shouldAck: true, updated: false });
    } finally {
      off();
    }
  });

  test("per-call consumeResult works when global consumer is unset", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const runner = connection(runnerA, wsA);
    const seen: HarnessTurnResult[] = [];
    const off = setInferenceResultConsumer(null);
    try {
      const outcome = await reconcileInferenceDone(
        runner.deps,
        { workspaceId: wsA, runnerId: runnerA },
        { type: "inference.done", requestId, attemptId, status: "completed", result },
        {
          consumeResult: async (_tx, event) => {
            seen.push(event.result);
          },
        },
      );
      expect(outcome).toEqual({ accepted: true, shouldAck: true, updated: true, requestId, attemptId });
      expect(seen).toEqual([result]);
      expect((await rows(requestId)).request?.status).toBe("completed");
    } finally {
      off();
    }
  });

  test("malformed completed frame without result is rejected on wire and directly", async () => {
    const requestId = await seedRequest();
    const attemptId = await seedAttempt(requestId);
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.raw({ type: "inference.done", requestId, attemptId, status: "completed", result: null });
    await runner.raw({ type: "inference.done", requestId, attemptId, status: "completed" });
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
    expect(runner.sent).toEqual([]);
    const direct = await reconcileInferenceDone(runner.deps, { workspaceId: wsA, runnerId: runnerA }, {
      type: "inference.done",
      requestId,
      attemptId,
      status: "completed",
      result: null,
    } as InferenceDoneFrame);
    expect(direct).toEqual({ accepted: false, shouldAck: false, reason: "missing_result" });
    expect(await rows(requestId)).toEqual(before);
    expect(consumed).toEqual([]);
  });

  test("a failed transaction rolls back and sends no ack", async () => {
    const requestId = await seedRequest();
    await seedAttempt(requestId);
    const before = await rows(requestId);
    const failing = new Proxy(opened.db, {
      get(target, prop) {
        if (prop === "transaction")
          return (run: Parameters<AppDeps["db"]["transaction"]>[0]) =>
            target.transaction(async (tx) => {
              await run(tx);
              throw new Error("commit failed");
            });
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let calls = 0;
    const off = onInferenceDone(() => {
      calls++;
    });
    try {
      const runner = connection(runnerA, wsA, failing);
      await expect(runner.done({ requestId, status: "completed", result })).rejects.toThrow("commit failed");
      expect(runner.sent).toEqual([]);
      expect(calls).toBe(0);
      expect(await rows(requestId)).toEqual(before);
    } finally {
      off();
    }
  });

  test("listeners run once after the commit, and a throwing one does not stop the ack", async () => {
    const requestId = await seedRequest();
    await seedAttempt(requestId);
    const seen: { event: InferenceDoneEvent; stored: string | undefined }[] = [];
    const offs = [
      onInferenceDone(() => {
        throw new Error("listener broke");
      }),
      onInferenceDone(async (_deps, event) => {
        seen.push({ event, stored: (await rows(event.request.id)).request?.status });
      }),
    ];
    try {
      const runner = connection(runnerA, wsA);
      await runner.done({ requestId, status: "completed", result });
      await runner.done({ requestId, status: "completed", result });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ stored: "completed", event: { requestUpdated: true } });
      expect(runner.sent).toHaveLength(2);
    } finally {
      for (const off of offs) off();
    }
  });
});

describe("durable inference tool dispatch", () => {
  test("routes, coalesces in-flight calls, and replays cached outcome without rerunning handler", async () => {
    const requestId = await seedRequest();
    let invocations = 0;
    let release!: (value: { content: string; isError: boolean }) => void;
    const gate = new Promise<{ content: string; isError: boolean }>((resolve) => {
      release = resolve;
    });
    const unregister = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async (name, input, callId) => {
        invocations += 1;
        expect({ name, input, callId }).toEqual({ name: "search", input: { q: "vanr" }, callId: "c1" });
        return gate;
      },
    });
    try {
      const fallbacks: unknown[] = [];
      const runner = connection(runnerA, wsA, opened.db, (frame) => fallbacks.push(frame));
      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      await waitFor(() => invocations === 1);
      expect(runner.sent).toEqual([]);

      release({ content: "found-it", isError: false });
      await waitFor(() => runner.sent.length === 2);
      const expected = {
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result" as const,
          id: requestId,
          callId: "c1",
          content: "found-it",
          isError: false,
        },
      };
      expect(runner.sent).toEqual([expected, expected]);

      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      expect(invocations).toBe(1);
      expect(runner.sent).toEqual([expected, expected, expected]);
      expect(fallbacks).toEqual([]);
    } finally {
      unregister();
    }
  });

  test("caches error outcomes from throwing handlers across replays", async () => {
    const requestId = await seedRequest();
    let invocations = 0;
    const unregister = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        invocations += 1;
        throw new Error("tool failed");
      },
    });
    try {
      const runner = connection(runnerA, wsA);
      await runner.tool({ id: requestId, callId: "err1", name: "boom", input: {} });
      await waitFor(() => runner.sent.length === 1);
      await runner.tool({ id: requestId, callId: "err1", name: "boom", input: {} });
      const expected = {
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result" as const,
          id: requestId,
          callId: "err1",
          content: "tool failed",
          isError: true,
        },
      };
      expect(invocations).toBe(1);
      expect(runner.sent).toEqual([expected, expected]);
    } finally {
      unregister();
    }
  });

  test("refuses cross-runner and cross-workspace harness.tool frames without invoking handler", async () => {
    const requestId = await seedRequest();
    let invocations = 0;
    const unregister = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        invocations += 1;
        return { content: "secret", isError: false };
      },
    });
    try {
      for (const [wrongRunner, wrongWs] of [
        [runnerA2, wsA],
        [runnerB, wsB],
        [runnerA, wsB],
      ] as const) {
        const fallbacks: unknown[] = [];
        const runner = connection(wrongRunner, wrongWs, opened.db, (frame) => fallbacks.push(frame));
        await runner.tool({ id: requestId, callId: "c-bad", name: "read", input: {} });
        expect(runner.sent).toEqual([
          {
            runnerId: wrongRunner,
            frame: {
              type: "harness.tool_result",
              id: requestId,
              callId: "c-bad",
              content: "This turn is not on this runner",
              isError: true,
            },
          },
        ]);
        expect(fallbacks).toEqual([]);
      }
      expect(invocations).toBe(0);
    } finally {
      unregister();
    }
  });

  test("unregistered requestId falls through to deps.runners.onHarnessTool", async () => {
    const fallbacks: unknown[] = [];
    const runner = connection(runnerA, wsA, opened.db, (frame) => fallbacks.push(frame));
    const frame = { id: "inf_unregistered", callId: "c9", name: "echo", input: { hi: true } };
    await runner.tool(frame);
    expect(fallbacks).toEqual([{ type: "harness.tool", ...frame }]);
    expect(runner.sent).toEqual([]);
  });

  test("clears registration when request reaches terminal status, not on stale attempt completion", async () => {
    const requestId = await seedRequest();
    const first = await seedAttempt(requestId, { attemptNumber: 1 });
    const second = await seedAttempt(requestId, { attemptNumber: 2 });
    let invocations = 0;
    const unregister = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        invocations += 1;
        return { content: "ok", isError: false };
      },
    });
    const offConsumer = setInferenceResultConsumer(async () => {});
    try {
      const fallbacks: unknown[] = [];
      const runner = connection(runnerA, wsA, opened.db, (frame) => fallbacks.push(frame));
      await runner.done({ requestId, attemptId: first, status: "failed" });
      await runner.tool({ id: requestId, callId: "still-live", name: "ping", input: {} });
      await waitFor(() => runner.sent.length === 2);
      expect(invocations).toBe(1);
      expect(fallbacks).toEqual([]);

      await runner.done({ requestId, attemptId: second, status: "completed", result });
      await runner.tool({ id: requestId, callId: "after-done", name: "ping", input: {} });
      expect(fallbacks).toEqual([
        { type: "harness.tool", id: requestId, callId: "after-done", name: "ping", input: {} },
      ]);
      expect(invocations).toBe(1);
    } finally {
      offConsumer();
      unregister();
    }
  });

  test("re-registering the same owner preserves in-flight deduplication and settled outcomes", async () => {
    const requestId = await seedRequest();
    let firstCalls = 0;
    let secondCalls = 0;
    let thirdCalls = 0;
    let release!: (value: { content: string; isError: boolean }) => void;
    const gate = new Promise<{ content: string; isError: boolean }>((resolve) => {
      release = resolve;
    });
    const unregister1 = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        firstCalls += 1;
        return gate;
      },
    });
    let unregister2 = () => {};
    let unregister3 = () => {};
    try {
      const runner = connection(runnerA, wsA);
      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      await waitFor(() => firstCalls === 1);

      unregister2 = registerDurableInferenceTools({
        workspaceId: wsA,
        runnerId: runnerA,
        requestId,
        onTool: async () => {
          secondCalls += 1;
          return { content: "second-result", isError: false };
        },
      });
      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      expect(runner.sent).toEqual([]);

      release({ content: "first-result", isError: false });
      await waitFor(() => runner.sent.length === 2);
      const expectedFirst = {
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result" as const,
          id: requestId,
          callId: "c1",
          content: "first-result",
          isError: false,
        },
      };
      expect(runner.sent).toEqual([expectedFirst, expectedFirst]);
      expect({ firstCalls, secondCalls }).toEqual({ firstCalls: 1, secondCalls: 0 });

      unregister3 = registerDurableInferenceTools({
        workspaceId: wsA,
        runnerId: runnerA,
        requestId,
        onTool: async () => {
          thirdCalls += 1;
          return { content: "third-result", isError: false };
        },
      });
      await runner.tool({ id: requestId, callId: "c1", name: "search", input: { q: "vanr" } });
      expect(runner.sent).toEqual([expectedFirst, expectedFirst, expectedFirst]);
      expect({ firstCalls, secondCalls, thirdCalls }).toEqual({
        firstCalls: 1,
        secondCalls: 0,
        thirdCalls: 0,
      });

      await runner.tool({ id: requestId, callId: "c2", name: "search", input: { q: "next" } });
      await waitFor(() => runner.sent.length === 4);
      expect(runner.sent[3]).toEqual({
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result",
          id: requestId,
          callId: "c2",
          content: "third-result",
          isError: false,
        },
      });
      expect({ firstCalls, secondCalls, thirdCalls }).toEqual({
        firstCalls: 1,
        secondCalls: 0,
        thirdCalls: 1,
      });
    } finally {
      unregister1();
      unregister2();
      unregister3();
    }
  });

  test("stale unregister after re-registration does not remove the active registration", async () => {
    const requestId = await seedRequest();
    let firstCalls = 0;
    let secondCalls = 0;
    const unregister1 = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        firstCalls += 1;
        return { content: "first", isError: false };
      },
    });
    const unregister2 = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        secondCalls += 1;
        return { content: "second", isError: false };
      },
    });
    try {
      const fallbacks: unknown[] = [];
      const runner = connection(runnerA, wsA, opened.db, (frame) => fallbacks.push(frame));

      unregister1();
      await runner.tool({ id: requestId, callId: "c-active", name: "ping", input: {} });
      await waitFor(() => runner.sent.length === 1);
      expect(runner.sent[0]).toEqual({
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result",
          id: requestId,
          callId: "c-active",
          content: "second",
          isError: false,
        },
      });
      expect({ firstCalls, secondCalls }).toEqual({ firstCalls: 0, secondCalls: 1 });
      expect(fallbacks).toEqual([]);

      unregister2();
      await runner.tool({ id: requestId, callId: "c-after", name: "ping", input: {} });
      expect(fallbacks).toEqual([
        { type: "harness.tool", id: requestId, callId: "c-after", name: "ping", input: {} },
      ]);
      expect({ firstCalls, secondCalls }).toEqual({ firstCalls: 0, secondCalls: 1 });
    } finally {
      unregister1();
      unregister2();
    }
  });

  test("conflicting owner registration throws without replacing the active entry or its calls map", async () => {
    const requestId = await seedRequest();
    let ownerCalls = 0;
    let otherCalls = 0;
    const unregister = registerDurableInferenceTools({
      workspaceId: wsA,
      runnerId: runnerA,
      requestId,
      onTool: async () => {
        ownerCalls += 1;
        return { content: "owner-result", isError: false };
      },
    });
    try {
      const runner = connection(runnerA, wsA);
      await runner.tool({ id: requestId, callId: "c-owner", name: "ping", input: {} });
      await waitFor(() => runner.sent.length === 1);

      for (const [conflictWs, conflictRunner] of [
        [wsA, runnerA2],
        [wsB, runnerA],
        [wsB, runnerB],
      ] as const) {
        expect(() =>
          registerDurableInferenceTools({
            workspaceId: conflictWs,
            runnerId: conflictRunner,
            requestId,
            onTool: async () => {
              otherCalls += 1;
              return { content: "hijacked", isError: false };
            },
          }),
        ).toThrow("Durable inference tool registration conflicts with another owner");
      }

      await runner.tool({ id: requestId, callId: "c-owner", name: "ping", input: {} });
      expect({ ownerCalls, otherCalls }).toEqual({ ownerCalls: 1, otherCalls: 0 });
      expect(runner.sent).toEqual([
        {
          runnerId: runnerA,
          frame: {
            type: "harness.tool_result",
            id: requestId,
            callId: "c-owner",
            content: "owner-result",
            isError: false,
          },
        },
        {
          runnerId: runnerA,
          frame: {
            type: "harness.tool_result",
            id: requestId,
            callId: "c-owner",
            content: "owner-result",
            isError: false,
          },
        },
      ]);

      await runner.tool({ id: requestId, callId: "c-next", name: "ping", input: {} });
      await waitFor(() => runner.sent.length === 3);
      expect({ ownerCalls, otherCalls }).toEqual({ ownerCalls: 2, otherCalls: 0 });
      expect(runner.sent[2]).toEqual({
        runnerId: runnerA,
        frame: {
          type: "harness.tool_result",
          id: requestId,
          callId: "c-next",
          content: "owner-result",
          isError: false,
        },
      });
    } finally {
      unregister();
    }
  });
});
