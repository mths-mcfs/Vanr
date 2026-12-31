import { describe, expect, test } from "bun:test";
import { MAX_INFLIGHT, opArgs, type RunnerFrame, type RunnerOp } from "@vanr/core/runner-protocol";
import { RunnerClient } from "./client";
import { CONTROL_INFLIGHT, SLOT_POOL_LIMITS, type SlotPool, slotPoolFor } from "./slot-pools";

const agent = { id: "agt_0000000012345678", handle: "lia" };

interface Deferred<T = unknown> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeClient() {
  const sent: RunnerFrame[] = [];
  const turnGates = new Map<string, Deferred<unknown>>();
  const runGates = new Map<string, Deferred<unknown>>();
  const c = Object.create(RunnerClient.prototype) as Record<string, unknown>;
  Object.assign(c, {
    ws: { readyState: WebSocket.OPEN, send: (s: string) => sent.push(JSON.parse(s)) },
    inflight: new Map<string, AbortController>(),
    terminals: new Map(),
    maskState: { kind: "empty" },
    heldFrames: [],
    reading: null,
    readFailures: 0,
    secrets: { masks: async () => [] },
    opts: { log: () => {} },
    harnesses: {
      turn: (_a: unknown, args: { runId: string }, io: { signal: AbortSignal }) => {
        const gate = deferred<unknown>();
        turnGates.set(args.runId, gate);
        return new Promise((resolve, reject) => {
          io.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void gate.promise.then(resolve, reject);
        });
      },
    },
  });
  Reflect.set(c, "run", (op: string, args: Record<string, unknown>, ctx: { signal: AbortSignal }) => {
    const key = `${op}:${JSON.stringify(args)}`;
    const gate = deferred<unknown>();
    runGates.set(key, gate);
    return new Promise((resolve, reject) => {
      ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      void gate.promise.then(resolve, reject);
    });
  });
  const call = (name: string, ...args: unknown[]) =>
    (Reflect.get(c, name) as (...a: unknown[]) => unknown).call(c, ...args);
  return { c, sent, turnGates, runGates, call };
}

const turnFrame = (i: number) => ({
  type: "request" as const,
  id: `req_turn_${i}`,
  op: "harness.turn" as const,
  agent,
  stream: false,
  args: {
    runId: `run_slot_${String(i).padStart(4, "0")}`,
    executor: "claude_code" as const,
    system: "",
    prompt: `p${i}`,
    tools: [],
  },
});

const listFrame = (i: number) => ({
  type: "request" as const,
  id: `req_list_${i}`,
  op: "list" as const,
  agent,
  stream: false,
  args: { path: `p_${i}` },
});

const controlFrames = [
  {
    type: "request" as const,
    id: "req_ctrl_0",
    op: "access.reduce" as const,
    agent: null,
    stream: false,
    args: { disableTool: "commands" },
  },
  {
    type: "request" as const,
    id: "req_ctrl_1",
    op: "browser.policy" as const,
    agent,
    stream: false,
    args: { policy: { driver: "agent", level: "free", sites: [], privateRanges: [] } },
  },
  {
    type: "request" as const,
    id: "req_ctrl_2",
    op: "live_view.stop" as const,
    agent,
    stream: false,
    args: { view: 1 },
  },
  {
    type: "request" as const,
    id: "req_ctrl_3",
    op: "job.cancel" as const,
    agent,
    stream: false,
    args: { jobId: "job_1" },
  },
];

describe("runner slot pools", () => {
  test("every RunnerOp in opArgs maps to its expected slot pool", () => {
    const ops = Object.keys(opArgs) as RunnerOp[];
    const byPool: Record<SlotPool, RunnerOp[]> = { inference: [], short: [], control: [] };
    for (const op of ops) byPool[slotPoolFor(op)].push(op);
    expect(byPool.inference).toEqual(["harness.turn", "inference.start"]);
    expect(byPool.control.sort()).toEqual([
      "access.reduce",
      "browser.policy",
      "inference.cancel",
      "job.cancel",
      "live_view.stop",
    ]);
    expect(byPool.short.length).toBe(ops.length - 7);
    expect(byPool.short).toContain("inference.status");
    expect(SLOT_POOL_LIMITS).toEqual({
      inference: MAX_INFLIGHT,
      short: MAX_INFLIGHT,
      control: CONTROL_INFLIGHT,
    });
  });

  test("saturating inference (8) does not block short (8) or control (4); overflow returns no_slot and cancel frees slot", async () => {
    const { sent, turnGates, runGates, call } = makeClient();
    const turns = Array.from(
      { length: MAX_INFLIGHT },
      (_, i) => call("onRequest", turnFrame(i)) as Promise<void>,
    );
    while (turnGates.size < MAX_INFLIGHT) await Bun.sleep(1);

    await call("onRequest", turnFrame(MAX_INFLIGHT));
    expect(sent.at(-1)).toEqual({
      type: "result",
      id: `req_turn_${MAX_INFLIGHT}`,
      ok: false,
      error: { code: "no_slot", message: "busy" },
    });

    const shorts = Array.from(
      { length: MAX_INFLIGHT },
      (_, i) => call("onRequest", listFrame(i)) as Promise<void>,
    );
    while (runGates.size < MAX_INFLIGHT) await Bun.sleep(1);

    await call("onRequest", listFrame(MAX_INFLIGHT));
    expect(sent.at(-1)).toEqual({
      type: "result",
      id: `req_list_${MAX_INFLIGHT}`,
      ok: false,
      error: { code: "no_slot", message: "busy" },
    });

    const controls = controlFrames.map((frame) => call("onRequest", frame) as Promise<void>);
    while (runGates.size < MAX_INFLIGHT + CONTROL_INFLIGHT) await Bun.sleep(1);

    await call("onRequest", {
      type: "request",
      id: "req_ctrl_overflow",
      op: "job.cancel",
      agent,
      stream: false,
      args: { jobId: "job_overflow" },
    });
    expect(sent.at(-1)).toEqual({
      type: "result",
      id: "req_ctrl_overflow",
      ok: false,
      error: { code: "no_slot", message: "busy" },
    });
    expect(sent.filter((f) => f.type === "result" && !f.ok && f.error.code === "internal")).toEqual([]);

    await call("onFrame", { type: "cancel", id: "req_turn_0" });
    await turns[0];

    const replacementTurn = call("onRequest", turnFrame(MAX_INFLIGHT + 1)) as Promise<void>;
    const replacementRunId = `run_slot_${String(MAX_INFLIGHT + 1).padStart(4, "0")}`;
    while (!turnGates.has(replacementRunId)) await Bun.sleep(1);

    for (const [runId, gate] of turnGates) {
      if (runId === "run_slot_0000") continue;
      gate.resolve({ text: "ok", usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }, model: null });
    }
    for (const gate of runGates.values()) gate.resolve({ ok: true });
    await Promise.all([...turns.slice(1), replacementTurn, ...shorts, ...controls]);

    const okIds = new Set(sent.flatMap((f) => (f.type === "result" && f.ok ? [f.id] : [])));
    expect(okIds.has(`req_turn_${MAX_INFLIGHT + 1}`)).toBe(true);
    expect(okIds.has("req_list_0")).toBe(true);
    expect(okIds.has("req_ctrl_0")).toBe(true);
    expect(okIds.has("req_ctrl_3")).toBe(true);
  });
});
