import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { InferenceDoneFrame, ServerFrame } from "@vanr/core/runner-protocol";
import { type OpenDb, openDb, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import "../server";
import type { AppDeps } from "../context";
import { createWorkspace } from "../members";
import type { RunnerSocket } from "./hub";
import { type InferenceDoneEvent, onInferenceDone, reconcileInferenceDone } from "./inference-journal";
import { runnerMessage, runnerSocketData } from "./socket";

let opened: OpenDb;
let wsA = "";
let wsB = "";
let runnerA = "";
let runnerA2 = "";
let runnerB = "";
let seq = 0;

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

function connection(runnerId: string, workspaceId: string, db: AppDeps["db"] = opened.db) {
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
    },
  } as unknown as AppDeps;
  const ws = { data: { ...runnerSocketData(), runnerId, workspaceId } } as unknown as RunnerSocket;
  return {
    deps,
    sent,
    done: (frame: Omit<InferenceDoneFrame, "type">) =>
      runnerMessage(deps, ws, JSON.stringify({ type: "inference.done", ...frame })),
  };
}

const ackTo = (runnerId: string, requestId: string) => ({
  runnerId,
  frame: { type: "inference.ack" as const, requestId },
});
const result = {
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
  test("completed updates the attempt and the request, then acks", async () => {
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
  });

  test("a request that already ended is not reopened by its latest attempt", async () => {
    const requestId = await seedRequest({ status: "canceled" });
    await seedAttempt(requestId);
    const before = await rows(requestId);
    const runner = connection(runnerA, wsA);
    await runner.done({ requestId, status: "completed", result });
    const after = await rows(requestId);
    expect(after.request).toEqual(before.request);
    expect(after.attempts[0]?.status).toBe("completed");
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
    expect(runner.sent).toEqual([]);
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
