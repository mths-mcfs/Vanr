import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import {
  BROWSER_HEADED_FEATURE,
  INTERACTIVE_TERMINAL_FEATURE,
  MAX_INFLIGHT,
  opArgs,
  type RunnerOp,
  SECTOR_BROWSER_FEATURE,
  SECTOR_PRINCIPAL_FEATURE,
  SECTOR_SCOPE_FEATURE,
  STAGING_OVERLAY_FEATURE,
  VALIDATE_RUN_FEATURE,
} from "@vanr/core/runner-protocol";
import { openDb, schema } from "@vanr/engine/db";
import { eq } from "drizzle-orm";
import { createWorkspace } from "../members";
import {
  defaultDeadlineMs,
  RunnerCallError,
  RunnerHub,
  type RunnerSocket,
  type RunnerSocketData,
  TERMINAL_INPUT_BURST,
  TERMINAL_LEASE_MS,
} from "./hub";
import { type AuthorizedSectorScope, authorizeSectorPrincipal, runnerFolderResource } from "./sector-scope";
import {
  CONTROL_INFLIGHT,
  RunnerSlotPools,
  SLOT_POOL_LIMITS,
  type SlotPool,
  slotPoolFor,
} from "./slot-pools";

let hub = new RunnerHub();
const sockets = new Map<string, RunnerSocket>();
let server: ReturnType<typeof Bun.serve<RunnerSocketData>>;
const runnerFeatures = new Map<string, string[]>();

beforeAll(() => {
  server = Bun.serve<RunnerSocketData>({
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      const runnerId = url.searchParams.get("r");
      const feat = url.searchParams.get("f");
      if (runnerId) runnerFeatures.set(runnerId, feat ? feat.split(",") : []);
      const data: RunnerSocketData = {
        kind: "runner",
        runnerId,
        workspaceId: "w1",
        lastFrameAt: 0,
        helloTimer: null,
        pingTimer: null,
        closed: false,
      };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response("upgrade", { status: 426 });
    },
    websocket: {
      open(ws) {
        if (!ws.data.runnerId) return;
        const previous = hub.register(ws.data.runnerId, ws, runnerFeatures.get(ws.data.runnerId) ?? []);
        previous?.close(4000, "replaced");
        sockets.set(ws.data.runnerId, ws);
      },
      message() {},
      close(ws) {
        hub.unregister(ws);
      },
    },
  });
});
afterAll(() => server.stop(true));

function socketOf(id: string): RunnerSocket {
  const ws = sockets.get(id);
  if (!ws) throw new Error(`no socket for ${id}`);
  return ws;
}

interface Frame {
  type: string;
  id: string;
  [key: string]: unknown;
}

async function runner(id: string, features: string[] = []) {
  const query = features.length ? `&f=${encodeURIComponent(features.join(","))}` : "";
  const ws = new WebSocket(`ws://localhost:${server.port}/?r=${id}${query}`);
  const frames: Frame[] = [];
  ws.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  while (!hub.isOnline(id) || sockets.get(id)?.readyState !== 1) await Bun.sleep(1);
  const until = async (n: number) => {
    const deadline = Date.now() + 2000;
    while (frames.length < n) {
      if (Date.now() > deadline) throw new Error(`expected ${n} frames, got ${frames.length}`);
      await Bun.sleep(2);
    }
    return frames;
  };
  return { ws, frames, closed, until };
}

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof RunnerCallError) return { code: err.code, message: err.message };
    throw err;
  }
  throw new Error("expected RunnerCallError");
};

describe("runner hub", () => {
  test("cancellation before or immediately after call never reaches the runner", async () => {
    const r = await runner("canceled");
    try {
      for (const immediate of [false, true]) {
        const abort = new AbortController();
        if (!immediate) abort.abort();
        const call = failure(
          hub.call("canceled", "write", { path: "x", content: "x" }, { signal: abort.signal, timeoutMs: 20 }),
        );
        abort.abort();
        expect(await call).toMatchObject({ code: "canceled" });
      }
      expect(r.frames).toEqual([]);
    } finally {
      r.ws.close();
    }
  });

  test("a call goes out as a request and resolves with the runner's result; output streams to the caller", async () => {
    const r = await runner("r1");
    const chunks: string[] = [];
    const call = hub.call<"exec", { exitCode: number }>(
      "r1",
      "exec",
      { command: "ls" },
      { agent: { id: "a1", handle: "lia" }, onOutput: (stream, chunk) => chunks.push(`${stream}:${chunk}`) },
    );
    const [request] = await r.until(1);
    expect(request).toMatchObject({
      type: "request",
      op: "exec",
      agent: { id: "a1", handle: "lia" },
      stream: true,
      args: { command: "ls" },
    });
    const id = request?.id ?? "";
    hub.onOutput(socketOf("r1"), { id, stream: "stdout", chunk: "file.txt\n" });
    hub.onResult(socketOf("r1"), { id, ok: true, data: { exitCode: 0 } });
    expect(await call).toEqual({ exitCode: 0 });
    expect(chunks).toEqual(["stdout:file.txt\n"]);
    hub.onResult(socketOf("r1"), { id, ok: false, error: { code: "internal", message: "late" } });
    r.ws.close();
  });

  test("the runner's error comes back with its code", async () => {
    const r = await runner("r2");
    const call = failure(hub.call("r2", "read", { path: "/etc/shadow" }));
    const [request] = await r.until(1);
    hub.onResult(socketOf("r2"), {
      id: request?.id ?? "",
      ok: false,
      error: { code: "outside_work_dir", message: "no" },
    });
    expect(await call).toEqual({ code: "outside_work_dir", message: "no" });
    r.ws.close();
  });

  test("an offline runner fails at once; one that drops fails what was pending", async () => {
    expect(await failure(hub.call("nobody", "list", { path: "." }))).toEqual({
      code: "offline",
      message: "The runner is offline",
    });
    const r = await runner("r3");
    const call = failure(hub.call("r3", "list", { path: "." }));
    await r.until(1);
    r.ws.close();
    expect(await call).toEqual({ code: "offline", message: "The runner went offline" });
    expect(hub.isOnline("r3")).toBe(false);
  });

  test("a runner that reconnects replaces the old connection and fails its pending calls", async () => {
    const old = await runner("r4");
    const call = failure(hub.call("r4", "list", { path: "." }));
    await old.until(1);
    const fresh = await runner("r4");
    expect(await call).toEqual({ code: "offline", message: "The runner reconnected" });
    expect(await old.closed).toBe(4000);
    expect(hub.isOnline("r4")).toBe(true);
    expect(hub.online()).toContain("r4");
    fresh.ws.close();
  });

  test("only a call refused before it went out says it never reached the runner", async () => {
    const reachedOf = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (err) {
        if (err instanceof RunnerCallError) return [err.code, err.reached];
        throw err;
      }
      throw new Error("expected RunnerCallError");
    };
    expect(await reachedOf(hub.call("nobody", "list", { path: "." }))).toEqual(["offline", false]);
    const aborted = new AbortController();
    aborted.abort();
    const r = await runner("r7");
    expect(await reachedOf(hub.call("r7", "list", { path: "." }, { signal: aborted.signal }))).toEqual([
      "canceled",
      false,
    ]);
    expect(await reachedOf(hub.call("r7", "list", { path: "." }, { timeoutMs: 30 }))).toEqual([
      "timeout",
      true,
    ]);
    const answered = reachedOf(hub.call("r7", "read", { path: "x" }));
    const frames = await r.until(3);
    hub.onResult(socketOf("r7"), {
      id: frames[2]?.id ?? "",
      ok: false,
      error: { code: "internal", message: "disk" },
    });
    expect(await answered).toEqual(["internal", true]);
    const dropped = reachedOf(hub.call("r7", "list", { path: "." }));
    await r.until(4);
    r.ws.close();
    expect(await dropped).toEqual(["offline", true]);
  });

  test("without an answer in time the call fails with timeout and the runner gets a cancel", async () => {
    const r = await runner("r5");
    const call = failure(hub.call("r5", "list", { path: "." }, { timeoutMs: 50 }));
    const [request] = await r.until(1);
    expect(await call).toEqual({ code: "timeout", message: "The runner did not answer in time" });
    const frames = await r.until(2);
    expect(frames[1]).toEqual({ type: "cancel", id: request?.id ?? "" });
    r.ws.close();
  });

  test(`at most ${MAX_INFLIGHT} requests at a time per runner; the next waits for a slot`, async () => {
    const r = await runner("r6");
    const calls = Array.from({ length: MAX_INFLIGHT + 1 }, (_, i) =>
      hub.call("r6", "list", { path: String(i) }),
    );
    const first = await r.until(MAX_INFLIGHT);
    await Bun.sleep(30);
    expect(r.frames).toHaveLength(MAX_INFLIGHT);
    hub.onResult(socketOf("r6"), { id: first[0]?.id ?? "", ok: true, data: "done 0" });
    const all = await r.until(MAX_INFLIGHT + 1);
    expect(all[MAX_INFLIGHT]).toMatchObject({ type: "request", args: { path: String(MAX_INFLIGHT) } });
    for (const f of all.slice(1)) hub.onResult(socketOf("r6"), { id: f.id, ok: true, data: `done ${f.id}` });
    expect(await calls[0]).toBe("done 0");
    await Promise.all(calls);
    r.ws.close();
  });

  test("a call waiting for a slot that is aborted fails with canceled and never reaches the runner", async () => {
    const r = await runner("r7");
    const busy = Array.from({ length: MAX_INFLIGHT }, () => hub.call("r7", "list", { path: "." }));
    await r.until(MAX_INFLIGHT);
    const abort = new AbortController();
    const waiting = hub.call("r7", "list", { path: "waiting" }, { signal: abort.signal });
    abort.abort();
    expect(await failure(waiting)).toEqual({ code: "canceled", message: "Canceled" });
    for (const f of r.frames) hub.onResult(socketOf("r7"), { id: f.id, ok: true, data: null });
    await Promise.all(busy);
    await Bun.sleep(30);
    expect(r.frames.filter((f) => (f.args as { path?: string }).path === "waiting")).toEqual([]);
    r.ws.close();
  });

  test("an aborted call never goes out; aborting a pending one cancels it at once, with no deadline or listener left", async () => {
    const r = await runner("r11");
    const before = new AbortController();
    before.abort();
    expect(await failure(hub.call("r11", "list", { path: "never" }, { signal: before.signal }))).toEqual({
      code: "canceled",
      message: "Canceled",
    });
    const hour = 3_600_000;
    const created = new Set<unknown>();
    const cleared = new Set<unknown>();
    const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
    const abort = new AbortController();
    let request: Frame | undefined;
    let ended: unknown;
    Object.assign(globalThis, {
      setTimeout: ((fn: () => void, ms?: number) => {
        const t = realSet(fn, ms);
        if (ms === hour) created.add(t);
        return t;
      }) as typeof setTimeout,
      clearTimeout: ((t: Parameters<typeof clearTimeout>[0]) => {
        cleared.add(t);
        realClear(t);
      }) as typeof clearTimeout,
    });
    try {
      const call = failure(
        hub.call("r11", "list", { path: "pending" }, { signal: abort.signal, timeoutMs: hour }),
      );
      [request] = await r.until(1);
      abort.abort();
      ended = await call;
    } finally {
      Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear });
    }
    expect(request).toMatchObject({ type: "request", args: { path: "pending" } });
    expect(ended).toEqual({ code: "canceled", message: "Canceled" });
    expect((await r.until(2))[1]).toEqual({ type: "cancel", id: request?.id ?? "" });
    expect(created.size).toBe(1);
    expect([...created].every((t) => cleared.has(t))).toBe(true);
    expect(getEventListeners(abort.signal, "abort").length).toBe(0);
    hub.onResult(socketOf("r11"), { id: request?.id ?? "", ok: true, data: "late" });
    expect(r.frames.length).toBe(2);
    r.ws.close();
  });

  test("a harness tool call is answered to the runner serving the turn, and only to it", async () => {
    const r = await runner("r8");
    const other = await runner("r9");
    const events: unknown[] = [];
    const turn = {
      runId: "run_12345678",
      executor: "claude_code" as const,
      system: "",
      prompt: "hi",
      tools: [],
    };
    const call = hub.call("r8", "harness.turn", turn, {
      onHarnessEvent: (e) => events.push(e),
      onHarnessTool: async (name, input) => ({ content: `${name}:${JSON.stringify(input)}`, isError: false }),
    });
    const [request] = await r.until(1);
    const id = request?.id ?? "";
    hub.onHarnessTool(socketOf("r9"), { id, callId: "x", name: "read", input: {} });
    hub.onHarnessEvent(socketOf("r9"), { id, event: { kind: "text", text: "spoofed" } });
    const [spoofed] = await other.until(1);
    expect(spoofed).toEqual({
      type: "harness.tool_result",
      id,
      callId: "x",
      content: "This turn is over",
      isError: true,
    });
    hub.onHarnessTool(socketOf("r8"), { id, callId: "c1", name: "search", input: { q: "a" } });
    const frames = await r.until(2);
    expect(frames[1]).toEqual({
      type: "harness.tool_result",
      id,
      callId: "c1",
      content: 'search:{"q":"a"}',
      isError: false,
    });
    hub.onHarnessEvent(socketOf("r8"), { id, event: { kind: "text", text: "thinking" } });
    expect(events).toEqual([{ kind: "text", text: "thinking" }]);
    hub.onResult(socketOf("r8"), { id, ok: true, data: null });
    await call;
    r.ws.close();
    other.ws.close();
  });

  test("a signal reused across calls keeps no abort listener once each call ends, by any path", async () => {
    const abort = new AbortController();
    const listeners = () => getEventListeners(abort.signal, "abort").length;
    const r = await runner("r10");
    const opts = { signal: abort.signal };
    for (let i = 0; i < 20; i++) {
      const call = hub.call("r10", "list", { path: String(i) }, opts);
      const frames = await r.until(i + 1);
      hub.onResult(socketOf("r10"), { id: frames[i]?.id ?? "", ok: true, data: i });
      await call;
    }
    const failed = failure(hub.call("r10", "list", { path: "e" }, opts));
    const errorFrames = await r.until(21);
    hub.onResult(socketOf("r10"), {
      id: errorFrames[20]?.id ?? "",
      ok: false,
      error: { code: "internal", message: "x" },
    });
    await failed;
    expect(listeners()).toBe(0);
    await failure(hub.call("r10", "list", { path: "t" }, { ...opts, timeoutMs: 20 }));
    expect(listeners()).toBe(0);
    const busy = Array.from({ length: MAX_INFLIGHT }, () => hub.call("r10", "list", { path: "busy" }, opts));
    const queued = hub.call("r10", "list", { path: "queued" }, opts);
    while (
      r.frames.filter((f) => f.type === "request" && (f.args as { path?: string }).path === "busy").length <
      MAX_INFLIGHT
    )
      await Bun.sleep(2);
    for (const f of r.frames.filter((f) => (f.args as { path?: string } | undefined)?.path === "busy"))
      hub.onResult(socketOf("r10"), { id: f.id, ok: true, data: null });
    await Promise.all(busy);
    while (!r.frames.some((f) => (f.args as { path?: string } | undefined)?.path === "queued"))
      await Bun.sleep(2);
    const q = r.frames.find((f) => (f.args as { path?: string } | undefined)?.path === "queued");
    hub.onResult(socketOf("r10"), { id: q?.id ?? "", ok: true, data: null });
    await queued;
    expect(listeners()).toBe(0);
    const dropped = failure(hub.call("r10", "list", { path: "drop" }, opts));
    while (!r.frames.some((f) => (f.args as { path?: string } | undefined)?.path === "drop"))
      await Bun.sleep(2);
    r.ws.close();
    await dropped;
    expect(listeners()).toBe(0);
    const s = await runner("r11");
    const stopping = failure(hub.call("r11", "list", { path: "." }, opts));
    await s.until(1);
    hub.closeAll();
    expect(await stopping).toEqual({ code: "offline", message: "The server is stopping" });
    expect(listeners()).toBe(0);
  });

  test("canceling an agent rejects its queued calls before a released slot can send them", async () => {
    const r = await runner("queue-cancel");
    const opts = { agent: { id: "moved", handle: "lia" }, timeoutMs: 2000 };
    const calls = Array.from({ length: MAX_INFLIGHT + 1 }, () =>
      failure(hub.call("queue-cancel", "list", { path: "." }, opts)),
    );
    await r.until(MAX_INFLIGHT);
    hub.cancelPending("queue-cancel", "moved");
    expect((await Promise.all(calls)).map((e) => e.code)).toEqual(Array(MAX_INFLIGHT + 1).fill("canceled"));
    const fresh = hub.call(
      "queue-cancel",
      "list",
      { path: "new" },
      { agent: { id: "other", handle: "ivy" } },
    );
    await r.until(MAX_INFLIGHT * 2 + 1);
    const requests = r.frames.filter((f) => f.type === "request");
    expect(requests).toHaveLength(MAX_INFLIGHT + 1);
    expect(requests.at(-1)?.args).toEqual({ path: "new" });
    hub.onResult(socketOf("queue-cancel"), { id: requests.at(-1)?.id ?? "", ok: true, data: "ok" });
    expect(await fresh).toBe("ok");
    r.ws.close();
    await r.closed;
  });

  test("access reduction preserves its in-flight result while canceling old calls and the queue", async () => {
    const r = await runner("access-reduce");
    const reduction = hub
      .call("access-reduce", "access.reduce", { disableTool: "commands" })
      .catch((err) => err);
    const controlFillers = Array.from({ length: CONTROL_INFLIGHT - 1 }, (_, i) =>
      failure(hub.call("access-reduce", "job.cancel", { jobId: `job_${i}` })),
    );
    const shortCalls = Array.from({ length: 2 }, () =>
      failure(hub.call("access-reduce", "list", { path: "." })),
    );
    const initialSent = CONTROL_INFLIGHT + shortCalls.length;
    await r.until(initialSent);
    const queuedReduction = failure(hub.call("access-reduce", "access.reduce", { disableTool: "browser" }));
    const calls = [...controlFillers, ...shortCalls, queuedReduction];
    hub.cancelPending("access-reduce", undefined, "access.reduce");
    expect((await Promise.all(calls)).map((err) => err.code)).toEqual(Array(calls.length).fill("canceled"));
    await r.until(initialSent + controlFillers.length + shortCalls.length);
    expect(r.frames.filter((f) => f.type === "request")).toHaveLength(initialSent);
    const management = r.frames.find((f) => f.type === "request" && f.op === "access.reduce");
    expect(management).toBeDefined();
    expect(r.frames.some((f) => f.type === "cancel" && f.id === management?.id)).toBe(false);
    hub.onResult(socketOf("access-reduce"), { id: management?.id ?? "", ok: true, data: { reduced: true } });
    expect(await reduction).toEqual({ reduced: true });
    r.ws.close();
    await r.closed;
  });

  test("onHarnessTool propagates callId to handler and echoes it in harness.tool_result", async () => {
    const r = await runner("r-callid");
    const received: { name: string; input: unknown; callId: string }[] = [];
    const call = hub.call(
      "r-callid",
      "harness.turn",
      {
        runId: "run_callid_01",
        executor: "claude_code",
        system: "",
        prompt: "hi",
        tools: [],
      },
      {
        onHarnessTool: async (name, input, callId) => {
          received.push({ name, input, callId });
          return { content: `ok:${callId}`, isError: false };
        },
      },
    );
    try {
      const [request] = await r.until(1);
      const id = request?.id ?? "";
      hub.onHarnessTool(socketOf("r-callid"), {
        id,
        callId: "tc_unique_99",
        name: "search_docs",
        input: { q: "slots" },
      });
      const frames = await r.until(2);
      expect(received).toEqual([{ name: "search_docs", input: { q: "slots" }, callId: "tc_unique_99" }]);
      expect(frames[1]).toEqual({
        type: "harness.tool_result",
        id,
        callId: "tc_unique_99",
        content: "ok:tc_unique_99",
        isError: false,
      });
      hub.onResult(socketOf("r-callid"), { id, ok: true, data: null });
      await call;
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("8 concurrent harness turns do not block short tools, control ops, or cancellation on the same runner", async () => {
    const r = await runner("pool-isolation");
    const turnArgs = (i: number) => ({
      runId: `run_pool_${String(i).padStart(4, "0")}`,
      executor: "claude_code" as const,
      system: "",
      prompt: `p${i}`,
      tools: [],
    });
    const abortTurn = new AbortController();
    const turns: Promise<unknown>[] = [];
    const nestedToolCallIds: string[] = [];
    try {
      for (let i = 0; i < MAX_INFLIGHT; i++) {
        turns.push(
          hub.call("pool-isolation", "harness.turn", turnArgs(i), {
            signal: i === 0 ? abortTurn.signal : undefined,
            onHarnessTool: async (_name, _input, callId) => {
              nestedToolCallIds.push(callId);
              const listed = await hub.call<"list", string>("pool-isolation", "list", { path: "from-tool" });
              return { content: `${callId}:${listed}`, isError: false };
            },
          }),
        );
      }
      await r.until(MAX_INFLIGHT);
      const queuedTurn = hub.call("pool-isolation", "harness.turn", turnArgs(MAX_INFLIGHT));
      await Bun.sleep(20);
      expect(r.frames.filter((f) => f.type === "request" && f.op === "harness.turn")).toHaveLength(
        MAX_INFLIGHT,
      );

      const firstTurnId = r.frames[0]?.id ?? "";
      const secondTurnId = r.frames[1]?.id ?? "";
      hub.onHarnessTool(socketOf("pool-isolation"), {
        id: secondTurnId,
        callId: "tc_nested_1",
        name: "list_files",
        input: {},
      });
      await r.until(MAX_INFLIGHT + 1);
      const toolReq = r.frames.find(
        (f) => f.type === "request" && f.op === "list" && (f.args as { path?: string }).path === "from-tool",
      );
      expect(toolReq).toBeDefined();

      const shortFillers = Array.from({ length: MAX_INFLIGHT - 1 }, (_, i) =>
        hub.call("pool-isolation", "read", { path: `f${i}` }),
      );
      await r.until(MAX_INFLIGHT * 2);
      const queuedShort = hub.call("pool-isolation", "read", { path: "queued-short" });
      await Bun.sleep(20);
      expect(
        r.frames.filter((f) => f.type === "request" && (f.op === "list" || f.op === "read")),
      ).toHaveLength(MAX_INFLIGHT);

      const controlOps = [
        hub.call("pool-isolation", "access.reduce", { disableTool: "commands" }),
        hub.call("pool-isolation", "browser.policy", {
          policy: { driver: "agent", level: "free", sites: [], privateRanges: [] },
        }),
        hub.call("pool-isolation", "live_view.stop", { view: 1 }),
        hub.call("pool-isolation", "job.cancel", { jobId: "job_ctrl_1" }),
      ];
      expect(controlOps).toHaveLength(CONTROL_INFLIGHT);
      await r.until(MAX_INFLIGHT * 2 + CONTROL_INFLIGHT);

      const controlAbort = new AbortController();
      const queuedControl = failure(
        hub.call(
          "pool-isolation",
          "job.cancel",
          { jobId: "job_ctrl_queued" },
          { signal: controlAbort.signal },
        ),
      );
      await Bun.sleep(20);
      expect(
        r.frames.filter((f) => f.type === "request" && slotPoolFor(f.op as never) === "control"),
      ).toHaveLength(CONTROL_INFLIGHT);
      controlAbort.abort();
      expect(await queuedControl).toEqual({ code: "canceled", message: "Canceled" });

      const [firstTurn] = turns;
      if (!firstTurn) throw new Error("expected first turn");
      abortTurn.abort();
      expect(await failure(firstTurn)).toEqual({ code: "canceled", message: "Canceled" });
      while (!r.frames.some((f) => f.type === "cancel" && f.id === firstTurnId)) {
        await Bun.sleep(2);
      }
      expect(r.frames.some((f) => f.type === "cancel" && f.id === firstTurnId)).toBe(true);

      while (
        r.frames.filter((f) => f.type === "request" && f.op === "harness.turn").length <
        MAX_INFLIGHT + 1
      ) {
        await Bun.sleep(2);
      }

      hub.onResult(socketOf("pool-isolation"), { id: toolReq?.id ?? "", ok: true, data: "entries" });
      while (!r.frames.some((f) => f.type === "harness.tool_result" && f.callId === "tc_nested_1")) {
        await Bun.sleep(2);
      }
      expect(nestedToolCallIds).toEqual(["tc_nested_1"]);
      expect(r.frames.find((f) => f.type === "harness.tool_result")).toEqual({
        type: "harness.tool_result",
        id: secondTurnId,
        callId: "tc_nested_1",
        content: "tc_nested_1:entries",
        isError: false,
      });

      while (
        !r.frames.some(
          (f) =>
            f.type === "request" && f.op === "read" && (f.args as { path?: string }).path === "queued-short",
        )
      ) {
        await Bun.sleep(2);
      }

      for (const f of r.frames) {
        if (f.type !== "request" || f.id === firstTurnId || f.id === toolReq?.id) continue;
        hub.onResult(socketOf("pool-isolation"), { id: f.id, ok: true, data: "ok" });
      }
      await Promise.all([...turns.slice(1), queuedTurn, ...shortFillers, queuedShort, ...controlOps]);
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("every RunnerOp in opArgs maps to its expected hub slot pool", () => {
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

  test("live_view.stop cancels queued live_view.start for matching agent and view without blocking control", async () => {
    const r = await runner("live-view-order");
    const policy = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const a1 = { id: "a1", handle: "lia" };
    const a2 = { id: "a2", handle: "ivy" };
    try {
      const fillers = Array.from({ length: MAX_INFLIGHT }, (_, i) =>
        hub.call("live-view-order", "list", { path: `f${i}` }),
      );
      await r.until(MAX_INFLIGHT);

      const staleStart = hub
        .call("live-view-order", "live_view.start", { fps: 1, policy, view: 10 }, { agent: a1 })
        .catch((err: unknown) => err);
      const newerStart = hub.call(
        "live-view-order",
        "live_view.start",
        { fps: 1, policy, view: 11 },
        { agent: a1 },
      );
      const otherAgentStart = hub.call(
        "live-view-order",
        "live_view.start",
        { fps: 1, policy, view: 10 },
        { agent: a2 },
      );

      const stopCall = hub.call("live-view-order", "live_view.stop", { view: 10 }, { agent: a1 });
      await r.until(MAX_INFLIGHT + 1);
      const stopFrame = r.frames.find((f) => f.type === "request" && f.op === "live_view.stop");
      expect(stopFrame).toBeDefined();

      const staleErr = await staleStart;
      expect(staleErr).toBeInstanceOf(RunnerCallError);
      expect((staleErr as RunnerCallError).code).toBe("canceled");
      expect((staleErr as RunnerCallError).reached).toBe(false);

      hub.onResult(socketOf("live-view-order"), {
        id: stopFrame?.id ?? "",
        ok: true,
        data: { streaming: false },
      });
      await stopCall;

      for (const f of r.frames.filter((x) => x.type === "request" && x.op === "list")) {
        hub.onResult(socketOf("live-view-order"), { id: f.id, ok: true, data: null });
      }
      await Promise.all(fillers);

      while (r.frames.filter((f) => f.type === "request" && f.op === "live_view.start").length < 2) {
        await Bun.sleep(2);
      }
      await Bun.sleep(20);
      const starts = r.frames.filter((f) => f.type === "request" && f.op === "live_view.start");
      expect(starts).toHaveLength(2);
      expect(
        starts.map((f) => [(f.agent as { id?: string } | undefined)?.id, (f.args as { view?: number }).view]),
      ).toEqual([
        ["a1", 11],
        ["a2", 10],
      ]);
      for (const f of starts) hub.onResult(socketOf("live-view-order"), { id: f.id, ok: true, data: {} });
      await Promise.all([newerStart, otherAgentStart]);
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("browser.policy invalidates queued policy-carrying ops for the same agent before short frees", async () => {
    const r = await runner("policy-order");
    const policyA = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const policyB = { driver: "agent" as const, level: "balanced" as const, sites: [], privateRanges: [] };
    const policyPerson = {
      driver: "person" as const,
      level: "balanced" as const,
      sites: [],
      privateRanges: [],
    };
    const a1 = { id: "a1", handle: "lia" };
    const a2 = { id: "a2", handle: "ivy" };
    try {
      const fillers = Array.from({ length: MAX_INFLIGHT }, (_, i) =>
        hub.call("policy-order", "list", { path: `f${i}` }),
      );
      await r.until(MAX_INFLIGHT);

      const staleAct = hub
        .call("policy-order", "browser.act", { action: "read", policy: policyA }, { agent: a1 })
        .catch((err: unknown) => err);
      const staleOpen = hub
        .call("policy-order", "browser.open", { url: "https://example.com", policy: policyA }, { agent: a1 })
        .catch((err: unknown) => err);
      const staleStart = hub
        .call("policy-order", "live_view.start", { fps: 1, policy: policyA, view: 1 }, { agent: a1 })
        .catch((err: unknown) => err);
      const otherAgentAct = hub.call(
        "policy-order",
        "browser.act",
        { action: "read", policy: policyA },
        { agent: a2 },
      );

      const policyUpdate = hub.call("policy-order", "browser.policy", { policy: policyB }, { agent: a1 });
      await r.until(MAX_INFLIGHT + 1);
      const policyFrame = r.frames.find((f) => f.type === "request" && f.op === "browser.policy");
      expect(policyFrame).toBeDefined();

      for (const stale of [staleAct, staleOpen, staleStart]) {
        const err = await stale;
        expect(err).toBeInstanceOf(RunnerCallError);
        expect((err as RunnerCallError).code).toBe("canceled");
        expect((err as RunnerCallError).reached).toBe(false);
      }

      const personBlockedAct = hub
        .call("policy-order", "browser.act", { action: "read", policy: policyB }, { agent: a1 })
        .catch((err: unknown) => err);
      const personPolicy = hub.call(
        "policy-order",
        "browser.policy",
        { policy: policyPerson },
        { agent: a1 },
      );
      const personErr = await personBlockedAct;
      expect(personErr).toBeInstanceOf(RunnerCallError);
      expect((personErr as RunnerCallError).code).toBe("person_driving");
      expect((personErr as RunnerCallError).reached).toBe(false);

      await r.until(MAX_INFLIGHT + 2);
      for (const f of r.frames.filter((x) => x.type === "request" && x.op === "browser.policy")) {
        hub.onResult(socketOf("policy-order"), { id: f.id, ok: true, data: { applied: true } });
      }
      await Promise.all([policyUpdate, personPolicy]);

      for (const f of r.frames.filter((x) => x.type === "request" && x.op === "list")) {
        hub.onResult(socketOf("policy-order"), { id: f.id, ok: true, data: null });
      }
      await Promise.all(fillers);

      while (!r.frames.some((f) => f.type === "request" && f.op === "browser.act")) {
        await Bun.sleep(2);
      }
      await Bun.sleep(20);
      const browserReqs = r.frames.filter(
        (f) =>
          f.type === "request" &&
          (f.op === "browser.act" || f.op === "browser.open" || f.op === "live_view.start"),
      );
      expect(browserReqs).toHaveLength(1);
      expect((browserReqs[0]?.agent as { id?: string } | undefined)?.id).toBe("a2");
      hub.onResult(socketOf("policy-order"), { id: browserReqs[0]?.id ?? "", ok: true, data: {} });
      await otherAgentAct;
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("control ops do not cancel queued browser ops in another sector or without a matching agent", async () => {
    const r = await runner("sector-isolation", [SECTOR_SCOPE_FEATURE]);
    const policyA = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const policyB = { driver: "agent" as const, level: "strict" as const, sites: [], privateRanges: [] };
    const a1 = { id: "a1", handle: "lia" };
    const a2 = { id: "a2", handle: "ivy" };
    const sectorA = {
      runnerId: "sector-isolation",
      agentId: "a1",
      frame: { workspaceId: "w1", sectorId: "sec_a", secretAllowlist: [], folders: [] },
    } as unknown as AuthorizedSectorScope;
    const sectorB = {
      runnerId: "sector-isolation",
      agentId: "a1",
      frame: { workspaceId: "w1", sectorId: "sec_b", secretAllowlist: [], folders: [] },
    } as unknown as AuthorizedSectorScope;
    try {
      const fillers = Array.from({ length: MAX_INFLIGHT }, (_, i) =>
        hub.call("sector-isolation", "list", { path: `f${i}` }),
      );
      await r.until(MAX_INFLIGHT);

      const sectorAct = hub.call(
        "sector-isolation",
        "browser.act",
        { action: "read", policy: policyA },
        { agent: a1, sector: sectorA },
      );
      const plainStart = hub.call(
        "sector-isolation",
        "live_view.start",
        { fps: 1, policy: policyA, view: 1 },
        { agent: a2 },
      );

      const outsidePolicy = hub.call(
        "sector-isolation",
        "browser.policy",
        { policy: policyB },
        { agent: a1 },
      );
      const otherSectorPolicy = hub.call(
        "sector-isolation",
        "browser.policy",
        { policy: policyB },
        { agent: a1, sector: sectorB },
      );
      const agentlessStop = hub.call("sector-isolation", "live_view.stop", { view: 1 });
      await r.until(MAX_INFLIGHT + 3);

      for (const f of r.frames.filter(
        (x) => x.type === "request" && (x.op === "browser.policy" || x.op === "live_view.stop"),
      )) {
        hub.onResult(socketOf("sector-isolation"), { id: f.id, ok: true, data: {} });
      }
      await Promise.all([outsidePolicy, otherSectorPolicy, agentlessStop]);

      for (const f of r.frames.filter((x) => x.type === "request" && x.op === "list")) {
        hub.onResult(socketOf("sector-isolation"), { id: f.id, ok: true, data: null });
      }
      await Promise.all(fillers);

      while (
        !r.frames.some((f) => f.type === "request" && f.op === "browser.act") ||
        !r.frames.some((f) => f.type === "request" && f.op === "live_view.start")
      ) {
        await Bun.sleep(2);
      }
      const actFrame = r.frames.find((f) => f.type === "request" && f.op === "browser.act");
      const startFrame = r.frames.find((f) => f.type === "request" && f.op === "live_view.start");
      expect(actFrame?.scope).toEqual(sectorA.frame);
      expect((startFrame?.agent as { id?: string } | undefined)?.id).toBe("a2");
      hub.onResult(socketOf("sector-isolation"), { id: actFrame?.id ?? "", ok: true, data: { ok: true } });
      hub.onResult(socketOf("sector-isolation"), {
        id: startFrame?.id ?? "",
        ok: true,
        data: { streaming: true },
      });
      expect(await sectorAct).toEqual({ ok: true });
      expect(await plainStart).toEqual({ streaming: true });
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("no_slot refused by runner keeps err.reached false and slot handoff prevents synchronous oversubscription", async () => {
    const r = await runner("no-slot-handoff");
    try {
      const noSlotCall = hub.call("no-slot-handoff", "list", { path: "busy" }).catch((err: unknown) => err);
      const [firstReq] = await r.until(1);
      hub.onResult(socketOf("no-slot-handoff"), {
        id: firstReq?.id ?? "",
        ok: false,
        error: { code: "no_slot", message: "busy" },
      });
      const err = await noSlotCall;
      expect(err).toBeInstanceOf(RunnerCallError);
      expect((err as RunnerCallError).code).toBe("no_slot");
      expect((err as RunnerCallError).reached).toBe(false);

      const pools = new RunnerSlotPools((code, message) => new RunnerCallError(code, message));
      const leases = await Promise.all(
        Array.from({ length: SLOT_POOL_LIMITS.control }, () => pools.acquire("r-sync", "job.cancel", null)),
      );
      let queuedAcquired = false;
      const queuedLease = pools.acquire("r-sync", "job.cancel", null).then((s) => {
        queuedAcquired = true;
        return s;
      });
      leases[0]?.release();
      let racingAcquired = false;
      const racingLease = pools.acquire("r-sync", "job.cancel", null).then((s) => {
        racingAcquired = true;
        return s;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(queuedAcquired).toBe(true);
      expect(racingAcquired).toBe(false);

      for (const s of leases.slice(1)) s.release();
      (await queuedLease).release();
      (await racingLease).release();
      expect(racingAcquired).toBe(true);
    } finally {
      r.ws.close();
      await r.closed;
    }
  });

  test("closeAll closes every runner connection", async () => {
    hub = new RunnerHub();
    const a = await runner("ra");
    const b = await runner("rb");
    hub.closeAll();
    expect([await a.closed, await b.closed]).toEqual([1001, 1001]);
    expect(hub.online()).toEqual([]);
  });

  test("interactive terminal binding enforces runner ack, per-tab lease, attemptId binding, clamping, rate limit, and cleanup", async () => {
    hub = new RunnerHub();
    const r = await runner("term-1", [INTERACTIVE_TERMINAL_FEATURE]);
    const other = await runner("term-foreign", [INTERACTIVE_TERMINAL_FEATURE]);
    const abort = new AbortController();
    let inputNotified = 0;
    const call = hub.call(
      "term-1",
      "exec",
      { command: "read x", pty: { cols: 80, rows: 24 }, interactive: true },
      {
        signal: abort.signal,
        terminal: {
          workspaceId: "w1",
          runId: "run_1",
          attemptId: "ta_1",
          initiatedBy: "u1",
          onInput: () => {
            inputNotified += 1;
          },
        },
      },
    );
    const [req] = await r.until(1);
    const requestId = req?.id ?? "";
    const t0 = 1_700_000_000_000;

    expect(hub.getTerminalStatus("w1", "run_1", t0)).toMatchObject({
      active: true,
      interactive: false,
      reason: "pending",
      leaseId: null,
    });
    expect(hub.takeoverTerminal("w1", "run_1", "u1", "acquire", "ta_1", "lease-a", t0).ok).toBe(false);

    hub.onOutput(socketOf("term-foreign"), {
      id: requestId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    expect(hub.getTerminalStatus("w1", "run_1", t0).interactive).toBe(false);

    hub.onOutput(socketOf("term-1"), {
      id: requestId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    expect(hub.getTerminalStatus("w1", "run_1", t0)).toMatchObject({
      active: true,
      interactive: true,
      reason: "pty",
      controllerUserId: null,
      leaseId: null,
    });

    expect(hub.sendTerminalInput("w1", "run_1", "u1", "ta_1", "lease-a", "a", t0)).toMatchObject({
      ok: false,
      status: 409,
      code: "terminal.not_controller",
    });

    const acquired = hub.takeoverTerminal("w1", "run_1", "u1", "acquire", "ta_1", "lease-a", t0);
    expect(acquired.ok).toBe(true);
    if (acquired.ok) expect(acquired.status.leaseId).toBe("lease-a");
    const retrySameTab = hub.takeoverTerminal("w1", "run_1", "u1", "acquire", "ta_1", "lease-a", t0 + 500);
    expect(retrySameTab.ok).toBe(true);
    expect(hub.takeoverTerminal("w1", "run_1", "u1", "acquire", "ta_1", "lease-b", t0 + 600)).toMatchObject({
      ok: false,
      code: "terminal.held",
    });
    expect(hub.takeoverTerminal("w1", "run_1", "u1", "release", "ta_1", "lease-b", t0 + 600)).toMatchObject({
      ok: false,
      code: "terminal.held",
    });
    expect(hub.sendTerminalInput("w1", "run_1", "u1", "ta_1", "lease-b", "x", t0 + 600)).toMatchObject({
      ok: false,
      status: 409,
      code: "terminal.not_controller",
    });
    expect(hub.resizeTerminal("w1", "run_1", "u1", "ta_1", "lease-b", 80, 24, t0 + 600)).toMatchObject({
      ok: false,
      code: "terminal.not_controller",
    });
    expect(hub.takeoverTerminal("w1", "run_1", "u2", "acquire", "ta_1", "lease-u2", t0 + 1000)).toMatchObject(
      {
        ok: false,
        code: "terminal.held",
      },
    );
    expect(hub.takeoverTerminal("w1", "run_1", "u2", "release", "ta_1", "lease-u2", t0 + 1000)).toMatchObject(
      {
        ok: false,
        code: "terminal.held",
      },
    );

    const resized = hub.resizeTerminal("w1", "run_1", "u1", "ta_1", "lease-a", 999, 1, t0 + 2000);
    expect(resized).toMatchObject({ ok: true, cols: 300, rows: 5 });
    const sentInput = hub.sendTerminalInput("w1", "run_1", "u1", "ta_1", "lease-a", "ok\n", t0 + 3000);
    expect(sentInput.ok).toBe(true);
    expect(inputNotified).toBe(1);
    await r.until(3);
    expect(r.frames[1] as unknown).toEqual({ type: "terminal.resize", requestId, cols: 300, rows: 5 });
    expect(r.frames[2] as unknown).toEqual({ type: "terminal.input", requestId, data: "ok\n" });

    expect(
      hub.takeoverTerminal("w1", "run_1", "u1", "release", "ta_stale", "lease-a", t0 + 3500),
    ).toMatchObject({
      ok: false,
      code: "terminal.not_interactive",
    });
    expect(
      hub.sendTerminalInput("w1", "run_1", "u1", "ta_stale", "lease-a", "x", t0 + 3500, {
        attemptId: "ta_stale",
        runnerId: "term-1",
      }),
    ).toMatchObject({ ok: false, status: 409, code: "terminal.not_interactive" });
    expect(
      hub.resizeTerminal("w1", "run_1", "u1", "ta_1", "lease-a", 80, 24, t0 + 3500, {
        attemptId: "ta_1",
        runnerId: "other-runner",
      }),
    ).toMatchObject({ ok: false, code: "terminal.not_interactive" });

    expect(
      hub.releaseTerminalIfHeldBy("w1", "run_1", "u1", t0 + 3600, {
        attemptId: "ta_1",
        runnerId: "term-1",
        leaseId: "lease-stale",
      }),
    ).toBe(false);
    expect(hub.getTerminalStatus("w1", "run_1", t0 + 3600)).toMatchObject({
      controllerUserId: "u1",
      leaseId: "lease-a",
    });

    const liveReceived: { offset: number; data: string }[] = [];
    let closedCount = 0;
    expect(
      hub.subscribeTerminalLiveOutput(
        "w1",
        "run_1",
        "ta_1",
        "u1",
        "lease-wrong",
        0,
        { onChunk: () => {}, onClose: () => {} },
        t0 + 3650,
      ),
    ).toMatchObject({ ok: false, code: "terminal.not_controller" });

    hub.pushTerminalLiveOutput("w1", "run_1", "ta_1", "Prompt 1: ", t0 + 3650);
    const liveSub = hub.subscribeTerminalLiveOutput(
      "w1",
      "run_1",
      "ta_1",
      "u1",
      "lease-a",
      0,
      {
        onChunk: (c) => liveReceived.push(c),
        onClose: () => {
          closedCount += 1;
        },
      },
      t0 + 3660,
    );
    expect(liveSub.ok).toBe(true);
    if (liveSub.ok) {
      expect(liveSub.initialChunks).toEqual([{ offset: 10, data: "Prompt 1: " }]);
    }
    hub.pushTerminalLiveOutput("w1", "run_1", "ta_1", "Confirm? ", t0 + 3700);
    expect(liveReceived).toEqual([{ offset: 19, data: "Confirm? " }]);

    const expiredAt = t0 + 3000 + TERMINAL_LEASE_MS + 1;
    expect(hub.getTerminalStatus("w1", "run_1", expiredAt).controllerUserId).toBeNull();
    expect(closedCount).toBe(1);
    hub.pushTerminalLiveOutput("w1", "run_1", "ta_1", "between-leases-secret-after-expiry\n", expiredAt + 10);
    expect(hub.takeoverTerminal("w1", "run_1", "u2", "acquire", "ta_1", "lease-u2", expiredAt + 20).ok).toBe(
      true,
    );
    const u2Sub = hub.subscribeTerminalLiveOutput(
      "w1",
      "run_1",
      "ta_1",
      "u2",
      "lease-u2",
      0,
      { onChunk: () => {}, onClose: () => {} },
      expiredAt + 25,
    );
    expect(u2Sub.ok).toBe(true);
    if (u2Sub.ok) {
      expect(u2Sub.initialChunks).toEqual([]);
      u2Sub.unsubscribe();
    }

    hub.pushTerminalLiveOutput("w1", "run_1", "ta_1", "u2-private-prompt\n", expiredAt + 30);
    expect(hub.takeoverTerminal("w1", "run_1", "u2", "release", "ta_1", "lease-u2", expiredAt + 40).ok).toBe(
      true,
    );
    hub.pushTerminalLiveOutput(
      "w1",
      "run_1",
      "ta_1",
      "between-leases-secret-after-release\n",
      expiredAt + 50,
    );
    expect(
      hub.takeoverTerminal("w1", "run_1", "u2", "acquire", "ta_1", "lease-u2-second", expiredAt + 60).ok,
    ).toBe(true);
    const u2SecondSub = hub.subscribeTerminalLiveOutput(
      "w1",
      "run_1",
      "ta_1",
      "u2",
      "lease-u2-second",
      0,
      { onChunk: () => {}, onClose: () => {} },
      expiredAt + 65,
    );
    expect(u2SecondSub.ok).toBe(true);
    if (u2SecondSub.ok) {
      expect(u2SecondSub.initialChunks).toEqual([]);
      u2SecondSub.unsubscribe();
    }

    let limited = false;
    for (let i = 0; i < TERMINAL_INPUT_BURST + 5; i++) {
      const res = hub.sendTerminalInput("w1", "run_1", "u2", "ta_1", "lease-u2-second", "x", expiredAt + 70);
      if (!res.ok && res.status === 429) {
        limited = true;
        break;
      }
    }
    expect(limited).toBe(true);

    abort.abort();
    await expect(call).rejects.toThrow("Canceled");
    expect(hub.getTerminalStatus("w1", "run_1", expiredAt)).toMatchObject({
      active: false,
      interactive: false,
      controllerUserId: null,
      leaseId: null,
    });
    r.ws.close();
    other.ws.close();
    await Promise.all([r.closed, other.closed]);
  });

  test("older runner without interactive feature stays non-interactive and rejects takeover", async () => {
    hub = new RunnerHub();
    const oldRunner = await runner("term-old");
    const call = hub.call(
      "term-old",
      "exec",
      { command: "echo hi", pty: { cols: 80, rows: 24 } },
      { terminal: { workspaceId: "w1", runId: "run_old", attemptId: "ta_old", initiatedBy: "u1" } },
    );
    const [req] = await oldRunner.until(1);
    expect(hub.getTerminalStatus("w1", "run_old")).toMatchObject({
      active: true,
      interactive: false,
      reason: "older_runner",
    });
    expect(hub.takeoverTerminal("w1", "run_old", "u1", "acquire", "ta_old", "lease-1")).toMatchObject({
      ok: false,
      code: "terminal.not_interactive",
    });
    hub.onResult(socketOf("term-old"), { id: req?.id ?? "", ok: true, data: { exitCode: 0 } });
    await call;
    oldRunner.ws.close();
    await oldRunner.closed;
  });

  test("treats terminal closed reason timeout as abnormal lease_ended (immediate close, no drain)", async () => {
    hub = new RunnerHub();
    const r = await runner("term-timeout", [INTERACTIVE_TERMINAL_FEATURE]);
    const call = hub.call(
      "term-timeout",
      "exec",
      { command: "sleep 10", pty: { cols: 80, rows: 24 }, interactive: true },
      { terminal: { workspaceId: "w1", runId: "run_timeout", attemptId: "ta_timeout", initiatedBy: "u1" } },
    );
    const [req] = await r.until(1);
    const reqId = req?.id ?? "";
    const ws = socketOf("term-timeout");
    hub.onOutput(ws, {
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "ready", interactive: true, reason: "pty" },
    });
    expect(hub.takeoverTerminal("w1", "run_timeout", "u1", "acquire", "ta_timeout", "lease-to").ok).toBe(
      true,
    );
    const closeReasons: string[] = [];
    const sub = hub.subscribeTerminalLiveOutput("w1", "run_timeout", "ta_timeout", "u1", "lease-to", 0, {
      onChunk: () => {},
      onClose: (reason) => closeReasons.push(reason),
    });
    expect(sub.ok).toBe(true);
    hub.onOutput(ws, {
      id: reqId,
      stream: "stdout",
      chunk: "",
      terminal: { state: "closed", interactive: false, reason: "timeout" },
    });
    expect(closeReasons).toEqual(["lease_ended"]);
    expect(hub.getTerminalStatus("w1", "run_timeout")).toMatchObject({
      interactive: false,
      reason: "timeout",
      controllerUserId: null,
    });
    hub.onResult(ws, { id: reqId, ok: true, data: { exitCode: 124, timedOut: true } });
    await call;
    r.ws.close();
    await r.closed;
  });
});

describe("sector scope and capabilities over wire v2", () => {
  const frame = { workspaceId: "w1", sectorId: "sec_a", secretAllowlist: ["API"], folders: ["/srv/shared"] };
  const scopeFor = (runnerId: string, agentId = "a1", f: object = frame) =>
    ({ frame: f, agentId, runnerId }) as AuthorizedSectorScope;
  const sector = scopeFor("new-runner");
  const lia = { id: "a1", handle: "lia" };

  test("a runner without the capabilities gets no sector request, no validation and no staging", async () => {
    const r = await runner("old-runner");
    try {
      const refused = [
        failure(
          hub.call("old-runner", "exec", { command: "ls" }, { agent: lia, sector: scopeFor("old-runner") }),
        ),
        failure(hub.call("old-runner", "validate.run", { argv: ["true"] }, { agent: lia })),
        failure(hub.call("old-runner", "staging.promote", { stagingId: "staging-abcdef" }, { agent: lia })),
      ];
      for (const out of await Promise.all(refused)) expect(out.code).toBe("not_allowed");
      await Bun.sleep(20);
      expect(r.frames).toEqual([]);
    } finally {
      r.ws.close();
    }
  });

  test("a sector request goes out with the scope the server authorized and the caller's idempotency key", async () => {
    const r = await runner("new-runner", [
      SECTOR_SCOPE_FEATURE,
      VALIDATE_RUN_FEATURE,
      STAGING_OVERLAY_FEATURE,
    ]);
    try {
      const call = hub.call(
        "new-runner",
        "staging.promote",
        { stagingId: "staging-abcdef" },
        { agent: lia, sector, idempotencyKey: "process_run_1:step_2" },
      );
      const [request] = await r.until(1);
      expect(request).toMatchObject({
        op: "staging.promote",
        agent: lia,
        scope: sector.frame,
        idempotencyKey: "process_run_1:step_2",
        args: { stagingId: "staging-abcdef" },
      });
      hub.onResult(socketOf("new-runner"), {
        id: request?.id as string,
        ok: true,
        data: { status: "promoted" },
      });
      expect(await call).toEqual({ status: "promoted" });
      expect(await failure(hub.call("new-runner", "exec", { command: "ls" }, { sector }))).toMatchObject({
        code: "bad_request",
      });
      const plain = hub.call("new-runner", "exec", { command: "ls" }, { agent: lia });
      const frames = await r.until(2);
      expect(frames[1]).not.toHaveProperty("scope");
      hub.onResult(socketOf("new-runner"), { id: frames[1]?.id as string, ok: true, data: {} });
      await plain;
    } finally {
      r.ws.close();
    }
  });

  test("a request the runner would drop, or a scope checked for another agent or runner, never goes out", async () => {
    const r = await runner("strict-runner", [
      SECTOR_SCOPE_FEATURE,
      VALIDATE_RUN_FEATURE,
      STAGING_OVERLAY_FEATURE,
    ]);
    try {
      const promote = { stagingId: "staging-abcdef" };
      const refused = [
        hub.call("strict-runner", "staging.promote", promote, { agent: lia, idempotencyKey: "fixed" }),
        hub.call("strict-runner", "exec", { command: "ls" }, { agent: lia, idempotencyKey: "step-000001" }),
        hub.call(
          "strict-runner",
          "exec",
          { command: "ls" },
          { agent: lia, sector: scopeFor("other-runner") },
        ),
        hub.call(
          "strict-runner",
          "exec",
          { command: "ls" },
          {
            agent: { id: "a2", handle: "bob" },
            sector: scopeFor("strict-runner"),
          },
        ),
        hub.call(
          "strict-runner",
          "exec",
          { command: "ls" },
          {
            agent: lia,
            sector: scopeFor("strict-runner", "a1", {
              ...frame,
              folders: Array.from({ length: 201 }, (_, i) => `/f${i}`),
            }),
          },
        ),
        hub.call(
          "strict-runner",
          "exec",
          { command: "ls" },
          {
            agent: lia,
            sector: scopeFor("strict-runner", "a1", {
              ...frame,
              secretAllowlist: Array.from({ length: 201 }, (_, i) => `S${i}`),
            }),
          },
        ),
      ];
      for (const out of await Promise.all(refused.map(failure))) expect(out.code).toBe("bad_request");
      await Bun.sleep(20);
      expect(r.frames).toEqual([]);
    } finally {
      r.ws.close();
    }
  });

  test("a validation's deadline is its own time limit plus room for the snapshot and the answer", () => {
    expect(defaultDeadlineMs("exec", {})).toBe(60_000);
    expect(defaultDeadlineMs("validate.run", { argv: ["true"] })).toBe(135_000);
    expect(defaultDeadlineMs("validate.run", { argv: ["true"], timeoutSeconds: 90 })).toBe(105_000);
    expect(defaultDeadlineMs("validate.run", { argv: ["true"], timeoutSeconds: 9_999 })).toBe(615_000);
  });

  test("hub.call arms a validation's deadline from its own time limit", async () => {
    const r = await runner("deadline-runner", [VALIDATE_RUN_FEATURE]);
    const timer = spyOn(globalThis, "setTimeout");
    try {
      const call = hub.call(
        "deadline-runner",
        "validate.run",
        { argv: ["true"], timeoutSeconds: 90 },
        { agent: lia },
      );
      const [request] = await r.until(1);
      expect(timer.mock.calls.some((c) => c[1] === 105_000)).toBe(true);
      hub.onResult(socketOf("deadline-runner"), { id: request?.id as string, ok: true, data: {} });
      await call;
    } finally {
      timer.mockRestore();
      r.ws.close();
    }
  });
});

describe("the sector itself, with no agent", () => {
  const ALL = [SECTOR_SCOPE_FEATURE, SECTOR_PRINCIPAL_FEATURE, VALIDATE_RUN_FEATURE, STAGING_OVERLAY_FEATURE];
  const frame = { workspaceId: "w1", sectorId: "sec_a", secretAllowlist: [], folders: ["/srv/app"] };
  const self = (runnerId: string) => ({ frame, agentId: null, runnerId }) as unknown as AuthorizedSectorScope;
  const lia = { id: "a1", handle: "lia" };
  const promote = { stagingId: "staging-abcdef" };

  test("a runner that doesn't take the sector without an agent gets none of its requests", async () => {
    const r = await runner("scoped-only", [
      SECTOR_SCOPE_FEATURE,
      VALIDATE_RUN_FEATURE,
      STAGING_OVERLAY_FEATURE,
    ]);
    try {
      const out = await failure(
        hub.call("scoped-only", "staging.promote", promote, { sector: self("scoped-only") }),
      );
      expect(out.code).toBe("not_allowed");
      await Bun.sleep(20);
      expect(r.frames).toEqual([]);
    } finally {
      r.ws.close();
    }
  });

  test("it goes out with no agent, the scope and the key; any other op, an agent or another runner never goes", async () => {
    const r = await runner("self-runner", ALL);
    try {
      const call = hub.call("self-runner", "staging.promote", promote, {
        sector: self("self-runner"),
        idempotencyKey: "process:prun_1:write",
      });
      const [request] = await r.until(1);
      expect(request).toMatchObject({
        op: "staging.promote",
        agent: null,
        scope: frame,
        idempotencyKey: "process:prun_1:write",
        args: promote,
      });
      hub.onResult(socketOf("self-runner"), {
        id: request?.id as string,
        ok: true,
        data: { status: "promoted" },
      });
      expect(await call).toEqual({ status: "promoted" });
      const refused = [
        hub.call("self-runner", "exec", { command: "ls" }, { sector: self("self-runner") }),
        hub.call("self-runner", "read", { path: "a.txt" }, { sector: self("self-runner") }),
        hub.call("self-runner", "staging.promote", promote, { agent: lia, sector: self("self-runner") }),
        hub.call("self-runner", "staging.promote", promote, { sector: self("other-runner") }),
      ];
      for (const out of await Promise.all(refused.map(failure))) expect(out.code).toBe("bad_request");
      await Bun.sleep(20);
      expect(r.frames).toHaveLength(1);
    } finally {
      r.ws.close();
    }
  });

  test("a cleanup scope goes only with an op that removes, including browser.close", async () => {
    const r = await runner("cleanup-runner", [...ALL, SECTOR_BROWSER_FEATURE]);
    const policy = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const cleanup = {
      frame: { ...frame, folders: [] },
      agentId: null,
      runnerId: "cleanup-runner",
      removalOnly: true,
    } as unknown as AuthorizedSectorScope;
    try {
      const refused = [
        hub.call("cleanup-runner", "staging.promote", promote, { sector: cleanup }),
        hub.call("cleanup-runner", "validate.run", { argv: ["true"], path: "/srv/app" }, { sector: cleanup }),
        hub.call("cleanup-runner", "staging.create", { path: "/srv/app" }, { sector: cleanup }),
        hub.call(
          "cleanup-runner",
          "browser.open",
          { url: "https://portal.example.com", policy, profileId: "crm" },
          { sector: cleanup },
        ),
        hub.call(
          "cleanup-runner",
          "browser.act",
          { action: "read", policy, profileId: "crm" },
          { sector: cleanup },
        ),
        hub.call(
          "cleanup-runner",
          "browser.inspect",
          { action: "click", policy, profileId: "crm" },
          { sector: cleanup },
        ),
      ];
      for (const out of await Promise.all(refused.map(failure))) expect(out.code).toBe("bad_request");
      const discardCall = hub.call("cleanup-runner", "staging.discard", promote, { sector: cleanup });
      const [discardReq] = await r.until(1);
      expect(discardReq).toMatchObject({ op: "staging.discard", agent: null, args: promote });
      hub.onResult(socketOf("cleanup-runner"), { id: discardReq?.id as string, ok: true, data: {} });
      expect(await discardCall).toEqual({});

      const closeCall = hub.call(
        "cleanup-runner",
        "browser.close",
        { profileId: "crm", leaseOwner: "bsl_1" },
        { sector: cleanup },
      );
      const frames = await r.until(2);
      const closeReq = frames[1];
      expect(closeReq).toMatchObject({
        op: "browser.close",
        agent: null,
        args: { profileId: "crm", leaseOwner: "bsl_1" },
      });
      hub.onResult(socketOf("cleanup-runner"), {
        id: closeReq?.id as string,
        ok: true,
        data: { closed: true },
      });
      expect(await closeCall).toEqual({ closed: true });
      expect(r.frames).toHaveLength(2);
    } finally {
      r.ws.close();
    }
  });

  test("sector principal browser ops enforce sector.browser.1 and browser.headed.1 capabilities", async () => {
    const policy = { driver: "agent" as const, level: "free" as const, sites: [], privateRanges: [] };
    const noBrowser = await runner("sector-no-browser", ALL);
    const headless = await runner("sector-headless-browser", [...ALL, SECTOR_BROWSER_FEATURE]);
    const headed = await runner("sector-headed-browser", [
      ...ALL,
      SECTOR_BROWSER_FEATURE,
      BROWSER_HEADED_FEATURE,
    ]);
    try {
      expect(
        await failure(
          hub.call(
            "sector-no-browser",
            "browser.open",
            { url: "https://portal.example.com", policy, profileId: "crm" },
            { sector: self("sector-no-browser") },
          ),
        ),
      ).toMatchObject({ code: "not_allowed" });

      expect(
        await failure(
          hub.call(
            "sector-headless-browser",
            "browser.open",
            { url: "https://portal.example.com", policy, profileId: "crm", headed: true },
            { sector: self("sector-headless-browser") },
          ),
        ),
      ).toMatchObject({ code: "not_allowed" });

      expect(
        await failure(
          hub.call(
            "sector-headless-browser",
            "browser.open",
            { url: "https://portal.example.com", policy, profileId: "crm", headless: false },
            { sector: self("sector-headless-browser") },
          ),
        ),
      ).toMatchObject({ code: "not_allowed" });

      const headlessOpen = hub.call(
        "sector-headless-browser",
        "browser.open",
        { url: "https://portal.example.com", policy, profileId: "crm", leaseOwner: "bsl_1" },
        { sector: self("sector-headless-browser") },
      );
      const [headlessReq] = await headless.until(1);
      expect(headlessReq).toMatchObject({
        op: "browser.open",
        agent: null,
        scope: frame,
        args: { url: "https://portal.example.com", profileId: "crm", leaseOwner: "bsl_1" },
      });
      hub.onResult(socketOf("sector-headless-browser"), {
        id: headlessReq?.id as string,
        ok: true,
        data: { ok: true, url: "https://portal.example.com", title: "Portal" },
      });
      expect(await headlessOpen).toMatchObject({ ok: true });

      const headedOpen = hub.call(
        "sector-headed-browser",
        "browser.open",
        { url: "https://portal.example.com", policy, profileId: "crm", headed: true },
        { sector: self("sector-headed-browser") },
      );
      const [headedReq] = await headed.until(1);
      expect(headedReq).toMatchObject({ op: "browser.open", agent: null, args: { headed: true } });
      hub.onResult(socketOf("sector-headed-browser"), {
        id: headedReq?.id as string,
        ok: true,
        data: { ok: true, url: "https://portal.example.com", title: "Portal" },
      });
      expect(await headedOpen).toMatchObject({ ok: true });
      expect(noBrowser.frames).toEqual([]);
    } finally {
      noBrowser.ws.close();
      headless.ws.close();
      headed.ws.close();
    }
  });

  test("dispatch follows the live grants: revoked, paused or archived, the next call has no scope to go with", async () => {
    const opened = await openDb({ kind: "pglite", dataDir: null });
    const r = await runner("granted-runner", ALL);
    try {
      const { db } = opened;
      await db.insert(schema.users).values({ id: "u1", name: "Ana", email: "u1@hub.test" });
      const { workspaceId } = await createWorkspace(db, {
        name: "W",
        context: "",
        user: { id: "u1", name: "Ana" },
      });
      await db.insert(schema.runners).values({
        id: "granted-runner",
        workspaceId,
        name: "Box",
        tokenHash: "h",
        storeKey: "k",
        pairedByUserId: "u1",
      });
      const grantOf = async (sectorId: string, kind: "runner" | "runner_folder", resourceId: string) => {
        const id = `sgr_${kind}_${sectorId}`;
        await db
          .insert(schema.sectorGrants)
          .values({ id, workspaceId, sectorId, resourceKind: kind, resourceId, mode: "use" });
        return id;
      };
      const sectorOf = async (id: string) => {
        await db.insert(schema.sectors).values({ id, workspaceId, name: id, slug: id });
        return {
          runner: await grantOf(id, "runner", "granted-runner"),
          folder: await grantOf(id, "runner_folder", runnerFolderResource("granted-runner", "/srv/app")),
        };
      };
      const authorize = (sectorId: string) =>
        authorizeSectorPrincipal(db, {
          workspaceId,
          sectorId,
          runnerId: "granted-runner",
          folder: "/srv/app",
        });
      const validate = async (sectorId: string) => {
        const res = await authorize(sectorId);
        if (!res.ok) return res.reason;
        const call = hub.call(
          "granted-runner",
          "validate.run",
          { argv: ["true"], path: "/srv/app" },
          { sector: res.scope },
        );
        const frames = await r.until(r.frames.length + 1);
        const request = frames.at(-1);
        expect(request).toMatchObject({
          op: "validate.run",
          agent: null,
          scope: { sectorId, folders: ["/srv/app"] },
        });
        hub.onResult(socketOf("granted-runner"), {
          id: request?.id as string,
          ok: true,
          data: { outcome: "passed" },
        });
        return (await call) as unknown;
      };
      const revoke = (id: string) =>
        db.update(schema.sectorGrants).set({ revokedAt: new Date() }).where(eq(schema.sectorGrants.id, id));
      const a = await sectorOf("sec_live_a");
      expect(await validate("sec_live_a")).toEqual({ outcome: "passed" });
      await revoke(a.folder);
      expect(await validate("sec_live_a")).toBe("no_folder_grant");
      const b = await sectorOf("sec_live_b");
      await revoke(b.runner);
      expect(await validate("sec_live_b")).toBe("no_runner_grant");
      await sectorOf("sec_live_c");
      await db.update(schema.sectors).set({ status: "paused" }).where(eq(schema.sectors.id, "sec_live_c"));
      expect(await validate("sec_live_c")).toBe("paused");
      await sectorOf("sec_live_d");
      await db
        .update(schema.sectors)
        .set({ archivedAt: new Date() })
        .where(eq(schema.sectors.id, "sec_live_d"));
      expect(await validate("sec_live_d")).toBe("archived");
      expect(r.frames).toHaveLength(1);
    } finally {
      r.ws.close();
      await opened.close();
    }
  }, 30_000);
});
