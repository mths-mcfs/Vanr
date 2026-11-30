// The live runs of a conversation from their events, and against the server's list of active runs.
import { describe, expect, test } from "bun:test";
import type { ActiveRun } from "@vanr/contract";
import {
  applyRunEvent,
  isQuiet,
  LANDING_MS,
  type LiveRun,
  QUIET_AFTER_MS,
  reconcile,
  showing,
} from "./live.ts";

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
      },
    ]);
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
});
