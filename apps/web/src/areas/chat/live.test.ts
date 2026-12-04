// The live runs of a conversation from their events, and against the server's list of active runs.
import { describe, expect, test } from "bun:test";
import { ApiError, RealtimeClient } from "@vanr/client";
import { fakeSockets, ManualClock } from "@vanr/client/testing";
import type { ActiveRun } from "@vanr/contract";
import { TERMINAL_MAX } from "@vanr/engine/terminal";
import { stepsOf } from "../../frame/RunStepsView.tsx";
import {
  applyRunEvent,
  isQuiet,
  LANDING_MS,
  type LiveRun,
  QUIET_AFTER_MS,
  reconcile,
  resetStreamForResync,
  showing,
} from "./live.ts";
import { channelRuns, forgetChannelRuns, RESYNC_RETRY_DELAYS_MS } from "./runs-store.ts";

const base = { runId: "run_1", agentId: "agt_scout", threadId: null };
const play = (events: Parameters<typeof applyRunEvent>[2][], start: readonly LiveRun[] = [], now = 1000) =>
  events.reduce<readonly LiveRun[]>((runs, event) => applyRunEvent(runs, base, event, now), start);

const row = (fields: Partial<ActiveRun> = {}): ActiveRun => ({
  agentId: "agt_scout",
  browser: false,
  channelId: "ch_general",
  initiatedBy: "usr_ana",
  lastPingAt: "2026-11-14T12:00:00.000Z",
  runId: "run_1",
  sourceMessageId: null,
  startedAt: "2026-11-14T12:00:00.000Z",
  status: "running",
  threadId: null,
  ...fields,
});

describe("a live run", () => {
  test("text streams in order; a repeated or older delta is dropped", () => {
    const [run] = play([
      { type: "run.text_delta", seq: 0, text: "a" },
      { type: "run.text_delta", seq: 1, text: "b" },
      { type: "run.text_delta", seq: 1, text: "b" },
      { type: "run.text_delta", seq: 0, text: "a" },
    ]);
    expect(run?.text).toBe("ab");
  });

  test("a note takes the turn's text; a tool call, its result and its close land on one step", () => {
    const [run] = play([
      { type: "run.text_delta", seq: 0, text: "Looking" },
      { type: "run.commentary", text: "Looking" },
      { type: "run.tool_call", toolUseId: "tu_1", tool: "search", detail: "kiln" },
      { type: "run.tool_call", toolUseId: "tu_1", tool: "search", detail: "kiln" },
      { type: "run.tool_result", toolUseId: "tu_1", text: "boom", isError: true },
      { type: "run.tool_call", toolUseId: "tu_1", tool: null },
    ]);
    expect(run?.text).toBe("");
    expect(run?.steps).toEqual([
      { kind: "note", key: "note-0", text: "Looking" },
      {
        kind: "tool",
        key: "tu_1",
        tool: "search",
        detail: "kiln",
        input: null,
        output: "boom",
        isError: true,
        running: false,
        terminal: null,
      },
    ]);
  });

  test("the terminal: pieces in order, a repeat doesn't go in, and a tab that joins midway knows it lost the start", () => {
    const call = {
      type: "run.tool_call",
      toolUseId: "tu_1",
      tool: "execute_code",
      detail: "npm test",
    } as const;
    const piece = (offset: number, chunk: string) =>
      ({ type: "run.tool_terminal", toolUseId: "tu_1", offset, chunk }) as const;
    const [run] = play([
      call,
      piece(0, "\x1b[32mone\x1b[0m\r\n"),
      piece(14, "two\r\n"),
      piece(14, "two\r\n"),
    ]);
    const step = run?.steps[0];
    expect(step?.kind === "tool" && step.terminal).toEqual({
      text: "\x1b[32mone\x1b[0m\r\ntwo\r\n",
      end: 19,
      from: 0,
      cut: false,
    });
    const [late] = play([call, piece(500, "end\r\n")]);
    const joined = late?.steps[0];
    expect(joined?.kind === "tool" && joined.terminal).toEqual({
      text: "end\r\n",
      end: 505,
      from: 500,
      cut: false,
    });
  });

  test("a gap in the terminal starts the screen over, and passing the cap says the start was cut", () => {
    const call = { type: "run.tool_call", toolUseId: "tu_1", tool: "execute_code", detail: "x" } as const;
    const piece = (offset: number, chunk: string) =>
      ({ type: "run.tool_terminal", toolUseId: "tu_1", offset, chunk }) as const;
    const [gap] = play([call, piece(0, "one\r\n"), piece(50, "later\r\n")]);
    const step = gap?.steps[0];
    expect(step?.kind === "tool" && step.terminal).toEqual({
      text: "later\r\n",
      end: 57,
      from: 50,
      cut: false,
    });
    const big = "x".repeat(TERMINAL_MAX);
    const [long] = play([call, piece(0, big), piece(TERMINAL_MAX, "y")]);
    const kept = long?.steps[0];
    expect(
      kept?.kind === "tool" && kept.terminal && { from: kept.terminal.from, cut: kept.terminal.cut },
    ).toEqual({
      from: 0,
      cut: true,
    });
  });

  test("the saved terminal comes back with the result, with the note that its start was cut", () => {
    const steps = stepsOf([
      {
        seq: 1,
        kind: "tool_call",
        createdAt: "2026-11-14T12:00:00.000Z",
        data: { toolUseId: "tu_1", name: "execute_code", input: { command: "npm test" } },
      },
      {
        seq: 2,
        kind: "tool_result",
        createdAt: "2026-11-14T12:00:05.000Z",
        data: {
          toolUseId: "tu_1",
          content: "exit code: 0",
          terminal: "\x1b[32mok\x1b[0m\r\n",
          terminalCut: true,
        },
      },
    ]);
    expect(steps[0]?.kind === "tool" && steps[0].terminal).toEqual({
      text: "\x1b[32mok\x1b[0m\r\n",
      end: 13,
      from: 0,
      cut: true,
    });
  });

  test("a stop removes it; an answer keeps it until the answer shows or a while passes", () => {
    expect(play([{ type: "run.status_changed", status: "running" }, { type: "run.stopped" }])).toEqual([]);
    const ended = play([
      { type: "run.status_changed", status: "running" },
      { type: "run.completed", messageId: "msg_9" },
    ]);
    expect(ended[0]?.answerId).toBe("msg_9");
    // Late events of an ended run change nothing.
    expect(play([{ type: "run.text_delta", seq: 5, text: "late" }], ended)).toEqual(ended);
    expect(showing(ended, new Set(), 1000)).toHaveLength(1);
    expect(showing(ended, new Set(["msg_9"]), 1000)).toHaveLength(0);
    expect(showing(ended, new Set(), 1000 + LANDING_MS)).toHaveLength(0);
  });

  test("an event without a run id changes nothing", () => {
    expect(applyRunEvent([], { agentId: "agt_scout" }, { type: "run.text_delta", text: "x" }, 0)).toEqual([]);
  });

  test("quiet after a few minutes without an event", () => {
    const [run] = play([{ type: "run.status_changed", status: "running" }]);
    if (run === undefined) throw new Error("no run");
    expect(isQuiet(run, 1000 + QUIET_AFTER_MS - 1)).toBe(false);
    expect(isQuiet(run, 1000 + QUIET_AFTER_MS)).toBe(true);
  });
});

describe("the server's list of active runs", () => {
  test("adds the runs it lists, and drops the ones it lacks unless they are newer than it", () => {
    const heard = play([{ type: "run.text_delta", seq: 0, text: "hi" }], [], 5000);
    expect(reconcile(heard, [], 4000)).toHaveLength(1);
    expect(reconcile(heard, [], 6000)).toEqual([]);
    const listed = reconcile([], [row({ status: "paused_for_approval" })], 0);
    expect(listed[0]).toMatchObject({
      runId: "run_1",
      status: "paused_for_approval",
      initiatedBy: "usr_ana",
    });
    // A run already streaming keeps its text when the list names it.
    expect(reconcile(heard, [row()], 6000)[0]?.text).toBe("hi");
  });

  test("a run that ended is never brought back by a list read before the end", () => {
    const stopped = play([{ type: "run.status_changed", status: "running" }, { type: "run.stopped" }]);
    expect(reconcile(stopped, [row()], 0, new Set(["run_1"]))).toEqual([]);
  });

  test("the list says where a run is: a run first heard without its thread moves to it", () => {
    const heard = play([{ type: "run.text_delta", seq: 0, text: "hi" }]);
    expect(reconcile(heard, [row({ threadId: "msg_root" })], 0)[0]?.threadId).toBe("msg_root");
  });
});

describe("whoever opens the conversation mid-run", () => {
  const activities: NonNullable<ActiveRun["activities"]> = [
    {
      kind: "thought",
      runId: "run_1",
      seq: 1,
      at: "2026-11-14T12:00:01.000Z",
      text: "Looking at the kiln log",
    },
    {
      kind: "action",
      runId: "run_1",
      seq: 2,
      at: "2026-11-14T12:00:02.000Z",
      tool: "search",
      toolUseId: "tu_1",
      detail: "kiln B",
      ok: true,
      output: "3 readings",
      terminal: "\u001b[32m3 readings\u001b[0m\r\n",
      terminalCut: true,
    },
    {
      kind: "action",
      runId: "run_1",
      seq: 3,
      at: "2026-11-14T12:00:03.000Z",
      tool: "remember",
      toolUseId: "tu_2",
    },
    { kind: "response", runId: "run_1", seq: 4, at: "2026-11-14T12:00:04.000Z", text: "posted already" },
  ];
  const plan = [
    { text: "Read the log", status: "done" as const },
    { text: "Write the answer", status: "in_progress" as const },
  ];

  test("starts the line from the saved activities and the plan", () => {
    const [run] = reconcile([], [row({ activities, plan })], 0);
    expect(run?.plan).toEqual(plan);
    expect(run?.steps).toEqual([
      { kind: "note", key: "note-1", text: "Looking at the kiln log" },
      {
        kind: "tool",
        key: "tu_1",
        tool: "search",
        detail: "kiln B",
        input: null,
        output: "3 readings",
        isError: false,
        running: false,
        terminal: { text: "\u001b[32m3 readings\u001b[0m\r\n", end: 21, from: 0, cut: true },
      },
      {
        kind: "tool",
        key: "tu_2",
        tool: "remember",
        detail: null,
        input: null,
        output: null,
        isError: false,
        running: true,
        terminal: null,
      },
    ]);
  });

  test("a line made from events heard before the list takes the saved past; one with steps keeps its own", () => {
    const heard = play([{ type: "run.text_delta", seq: 0, text: "Check" }]);
    const [joined] = reconcile(heard, [row({ activities, plan })], 0);
    expect(joined?.steps).toHaveLength(3);
    expect(joined?.text).toBe("Check");
    const busy = play([{ type: "run.tool_call", toolUseId: "tu_9", tool: "fetch", detail: null }]);
    const [kept] = reconcile(busy, [row({ activities })], 0);
    expect(kept?.steps.map((step) => step.key)).toEqual(["tu_9"]);
  });

  test("a list read after the last event heard brings what was missed: a tool's result and a new plan", () => {
    const heard = play([
      { type: "run.tool_call", toolUseId: "tu_2", tool: "remember", detail: null },
      {
        type: "run.tool_call",
        toolUseId: "tu_p",
        tool: "update_plan",
        input: { steps: [{ text: "Read the log", status: "in_progress" }] },
      },
    ]);
    const [caught] = reconcile(heard, [row({ activities, plan })], 2000);
    expect(caught?.plan).toEqual(plan);
    expect(caught?.steps.map((step) => step.key)).toEqual(["note-1", "tu_1", "tu_2"]);
    // Read before those events: the events are newer and stay.
    const [kept] = reconcile(heard, [row({ activities, plan })], 500);
    expect(kept?.plan).toEqual([{ text: "Read the log", status: "in_progress" }]);
    expect(kept?.steps.map((step) => step.key)).toEqual(["tu_2"]);
  });

  test("a plan update replaces the plan and is not a tool line", () => {
    const runs = play([
      {
        type: "run.tool_call",
        toolUseId: "tu_p",
        tool: "update_plan",
        input: { steps: [{ text: "Read the log", status: "in_progress" }] },
      },
      { type: "run.tool_call", toolUseId: "tu_p", tool: null },
      { type: "run.tool_result", toolUseId: "tu_p", text: "Plan updated." },
      { type: "run.tool_call", toolUseId: "tu_p2", tool: "update_plan", input: { nonsense: true } },
    ]);
    expect(runs[0]?.steps).toEqual([]);
    // An input that isn't a plan leaves the last plan as it was.
    expect(runs[0]?.plan).toEqual([{ text: "Read the log", status: "in_progress" }]);
  });

  test("two concurrent runs interleave cleanly and resync resets stale partial text before refetch", () => {
    let runs: readonly LiveRun[] = [];
    runs = applyRunEvent(
      runs,
      { runId: "run_1", agentId: "agt_a" },
      { type: "run.text_delta", seq: 0, text: "A1 " },
      1000,
    );
    runs = applyRunEvent(
      runs,
      { runId: "run_2", agentId: "agt_b" },
      { type: "run.text_delta", seq: 0, text: "B1 " },
      1001,
    );
    runs = applyRunEvent(
      runs,
      { runId: "run_1", agentId: "agt_a" },
      { type: "run.text_delta", seq: 1, text: "A2" },
      1002,
    );
    runs = applyRunEvent(
      runs,
      { runId: "run_2", agentId: "agt_b" },
      { type: "run.text_delta", seq: 1, text: "B2" },
      1003,
    );
    expect(runs.map((r) => [r.runId, r.text])).toEqual([
      ["run_1", "A1 A2"],
      ["run_2", "B1 B2"],
    ]);

    // On buffer eviction, resetStreamForResync clears partial text and reconcile(resync: true) drops runs no longer active
    const cleared = resetStreamForResync(runs);
    expect(cleared.map((r) => [r.runId, r.text, r.lastSeq])).toEqual([
      ["run_1", "", -1],
      ["run_2", "", -1],
    ]);
    // A brand-new run started AFTER `readAt` (while resync HTTP read was in-flight) MUST survive `resync: true`
    const withNewer = applyRunEvent(
      cleared,
      { runId: "run_3", agentId: "agt_c" },
      { type: "run.text_delta", seq: 0, text: "fresh" },
      2000,
    );
    const synced = reconcile(withNewer, [row({ runId: "run_1", activities, plan })], 1500, new Set(), {
      resync: true,
    });
    expect(synced.map((r) => r.runId)).toEqual(["run_1", "run_3"]);
    expect(synced[0]?.steps).toHaveLength(3);
    expect(synced[0]?.plan).toEqual(plan);
    expect(synced[1]?.text).toBe("fresh");
  });

  test("runs-store refetches active runs and drops stale runs on buffer-evicted resync", async () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    let refetches = 0;
    const store = channelRuns(rt, "ch_evict", clock, async () => {
      refetches++;
      return [row({ runId: "run_alive", channelId: "ch_evict", activities, plan })];
    });
    rt.start();
    sockets.last.open();
    sockets.last.push({ type: "subscribed", channelId: "ch_evict", seq: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_evict",
      seq: 2,
      event: { type: "run.text_delta", runId: "run_gone", agentId: "agt_scout", text: "partial", seq: 0 },
    });
    expect(store.runs.map((r) => r.runId)).toEqual(["run_gone"]);

    // Server signals eviction on reconnect
    sockets.last.push({
      type: "subscribed",
      channelId: "ch_evict",
      seq: 600,
      resync: true,
      reason: "evicted",
    });
    await Bun.sleep(10);
    expect(refetches).toBe(1);
    expect(store.runs.map((r) => r.runId)).toEqual(["run_alive"]);
    expect(store.runs[0]?.steps).toHaveLength(3);
    rt.stop();
  });

  test("runs-store keeps active runs and retries on transient resync/reconnect errors; forgets only on 403/404", async () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    let attempt = 0;
    let mode: "transient" | "ok" | "lost" = "transient";
    const store = channelRuns(rt, "ch_retry", clock, async () => {
      attempt++;
      if (mode === "transient") throw new Error("temporary 503");
      if (mode === "lost") throw new ApiError({ status: 403, code: "forbidden", message: "Forbidden" });
      return [row({ runId: "run_kept", channelId: "ch_retry", activities, plan })];
    });
    rt.start();
    sockets.last.open();
    sockets.last.push({ type: "subscribed", channelId: "ch_retry", epoch: "g1", seq: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_retry",
      seq: 2,
      event: { type: "run.text_delta", runId: "run_kept", agentId: "agt_scout", text: "working", seq: 0 },
    });
    expect(store.held).toBe(true);
    expect(store.runs).toHaveLength(1);

    // Resync fails transiently -> run MUST remain held and tracked (NOT forgotten!)
    sockets.last.push({
      type: "subscribed",
      channelId: "ch_retry",
      epoch: "g2",
      seq: 10,
      resync: true,
      reason: "epoch_mismatch",
    });
    await Bun.sleep(10);
    expect(attempt).toBe(1);
    expect(store.held).toBe(true);
    expect(store.runs.map((r) => r.runId)).toEqual(["run_kept"]);

    // Transient error resolves before retry timer fires -> retry recovers authoritative steps
    mode = "ok";
    clock.advance(RESYNC_RETRY_DELAYS_MS[0]);
    await Bun.sleep(10);
    expect(attempt).toBe(2);
    expect(store.runs[0]?.steps).toHaveLength(3);

    // Real 403 access loss on reconnect DOES forget tracked runs immediately
    mode = "lost";
    const beforeDrop = sockets.last;
    beforeDrop.drop();
    clock.advance(5000);
    expect(sockets.last).not.toBe(beforeDrop);
    sockets.last.open();
    await Bun.sleep(10);
    expect(store.runs).toEqual([]);
    expect(store.held).toBe(false);
    rt.stop();
  });

  test("runs-store ignores stale in-flight read generations after newer resync or forgetChannelRuns", async () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    const pending: Array<{ resolve: (rows: readonly ActiveRun[]) => void; reject: (err: unknown) => void }> =
      [];
    const store = channelRuns(rt, "ch_gen", clock, () => {
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    });
    rt.start();
    sockets.last.open();
    sockets.last.push({ type: "subscribed", channelId: "ch_gen", epoch: "g1", seq: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_gen",
      seq: 2,
      event: { type: "run.text_delta", runId: "run_a", agentId: "agt_scout", text: "a", seq: 0 },
    });

    // Trigger resync #1 (generation 1) -> stays in-flight
    sockets.last.push({ type: "subscribed", channelId: "ch_gen", epoch: "g2", seq: 10, resync: true });
    expect(pending).toHaveLength(1);
    // Trigger resync #2 (generation 2) -> fails transiently and schedules retry timer
    sockets.last.push({ type: "subscribed", channelId: "ch_gen", epoch: "g3", seq: 20, resync: true });
    expect(pending).toHaveLength(2);
    pending[1]?.reject(new Error("temporary 503"));
    await Bun.sleep(10);

    // Stale generation 1 now resolves -> MUST be ignored and MUST NOT cancel generation 2's retry timer!
    pending[0]?.resolve([row({ runId: "run_stale", channelId: "ch_gen" })]);
    await Bun.sleep(10);
    expect(store.runs.map((r) => r.runId)).toEqual(["run_a"]);

    // Generation 2 retry timer still fires (attempt 1 -> creates pending[2])!
    clock.advance(RESYNC_RETRY_DELAYS_MS[0]);
    expect(pending).toHaveLength(3);

    // Channel is forgotten while pending[2] is in-flight -> late resolution MUST NOT re-insert runs!
    forgetChannelRuns(rt, "ch_gen");
    expect(store.runs).toEqual([]);
    pending[2]?.resolve([row({ runId: "run_ghost", channelId: "ch_gen" })]);
    await Bun.sleep(10);
    expect(store.runs).toEqual([]);
    expect(store.held).toBe(false);
    rt.stop();
  });

  test("same-run deltas straddling reconnect (early seq 3 + replayed seq 2) assemble complete text AB", () => {
    const clock = new ManualClock();
    const sockets = fakeSockets();
    const rt = new RealtimeClient({
      baseUrl: "https://vanr.test",
      workspaceId: "ws_1",
      clock,
      random: () => 1,
      createSocket: sockets.create,
    });
    const store = channelRuns(rt, "ch_ord", clock, async () => []);
    rt.start();
    sockets.last.open();
    rt.subscribe("ch_ord");
    sockets.last.push({ type: "subscribed", channelId: "ch_ord", epoch: "g1", seq: 1 });
    sockets.last.drop();
    clock.advance(500);
    sockets.last.open();
    // Early live seq 3 ("B", textSeq 1) arrives before subscribed ack; replayed seq 2 ("A", textSeq 0) follows
    sockets.last.push({
      type: "event",
      scope: "user",
      channelId: "ch_ord",
      seq: 3,
      event: {
        type: "run.text_delta",
        runId: "run_same",
        agentId: "agt_scout",
        channelId: "ch_ord",
        text: "B",
        seq: 1,
      },
    });
    sockets.last.push({ type: "subscribed", channelId: "ch_ord", epoch: "g1", seq: 3, replayed: 1 });
    sockets.last.push({
      type: "event",
      channelId: "ch_ord",
      seq: 2,
      replay: true,
      event: { type: "run.text_delta", runId: "run_same", agentId: "agt_scout", text: "A", seq: 0 },
    });
    expect(store.runs.map((r) => [r.runId, r.text, r.lastSeq])).toEqual([["run_same", "AB", 1]]);
    rt.stop();
  });

  test("reconcile with resync: true preserves newer WS tool step that arrived while HTTP read was in flight", () => {
    // Run starts before readAt=1000, gets resync reset, then receives a fresh WS tool step at t=1500
    let runs = play([{ type: "run.text_delta", seq: 0, text: "old" }], [], 900);
    runs = resetStreamForResync(runs);
    runs = applyRunEvent(
      runs,
      { runId: "run_1", agentId: "agt_scout" },
      { type: "run.tool_call", toolUseId: "tu_live", tool: "search", detail: "fresh query" },
      1500,
    );
    runs = applyRunEvent(
      runs,
      { runId: "run_1", agentId: "agt_scout" },
      { type: "run.text_delta", seq: 0, text: "live-after-resync" },
      1501,
    );
    // Older HTTP snapshot read at t=1000 arrives late (only knows about older `activities`, not `tu_live`)
    const merged = reconcile(runs, [row({ runId: "run_1", activities, plan })], 1000, new Set(), {
      resync: true,
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.steps.map((s) => s.key)).toEqual(["tu_live"]);
    expect(merged[0]?.text).toBe("live-after-resync");
    expect(merged[0]?.lastSeq).toBe(0);
    expect(merged[0]?.lastEventAt).toBe(1501);
  });
});
