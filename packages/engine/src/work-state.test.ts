import { describe, expect, test } from "bun:test";
import type { PlanItemStatus } from "@vanr/contract";
import { runs } from "./db/schema/agents";
import { assignments, type PlanItemStatusRow } from "./db/schema/assignments";
import { debates } from "./db/schema/content";
import { runnerJobs } from "./db/schema/runners";
import { issueSessions, routineExecutions } from "./db/schema/work";
import {
  activitiesFromSteps,
  assignmentWorkState,
  debateWorkState,
  ISSUE_SESSION_STATES,
  issueSessionWorkState,
  jobWorkState,
  PLAN_TOOL,
  planFromSteps,
  planItemWorkState,
  planOf,
  routineRunWorkState,
  runWorkState,
  type StoredStep,
  WORK_STATE_VISUAL,
  WORK_STATES,
} from "./work-state";

describe("work states", () => {
  test("every status stored in the database has a state (the type's list is the schema's)", () => {
    for (const s of runs.status.enumValues) expect(WORK_STATES).toContain(runWorkState(s));
    for (const s of assignments.status.enumValues)
      expect(WORK_STATES).toContain(assignmentWorkState(s, { waitingOnPerson: false }));
    // The plan is jsonb: the list comes from the row type, and the type here has to be the same.
    const plan: readonly PlanItemStatusRow[] = ["todo", "doing", "blocked_on_you", "done", "dropped"];
    const same: PlanItemStatusRow extends PlanItemStatus
      ? PlanItemStatus extends PlanItemStatusRow
        ? true
        : false
      : false = true;
    expect(same).toBe(true);
    for (const s of plan) expect(WORK_STATES).toContain(planItemWorkState(s));
    for (const s of runnerJobs.status.enumValues) expect(WORK_STATES).toContain(jobWorkState(s));
    for (const s of routineExecutions.status.enumValues)
      expect(WORK_STATES).toContain(routineRunWorkState(s));
    for (const s of debates.status.enumValues)
      expect(WORK_STATES).toContain(debateWorkState(s, { waitingPerson: false }));
    // An issue session stores every state but `stale`, which is worked out on read.
    expect([...issueSessions.state.enumValues, "stale"].sort()).toEqual([...ISSUE_SESSION_STATES].sort());
    for (const s of ISSUE_SESSION_STATES) expect(WORK_STATES).toContain(issueSessionWorkState(s));
  });

  test("an issue session: waiting on you is amber, one stopped with no news is neutral", () => {
    expect(issueSessionWorkState("awaiting_input")).toBe("blocked_on_you");
    expect(issueSessionWorkState("pending")).toBe("running");
    expect(issueSessionWorkState("stale")).toBe("stopped");
    expect(issueSessionWorkState("error")).toBe("failed");
    expect(issueSessionWorkState("complete")).toBe("done");
  });

  test("color by role: blue agent, amber waiting on you, green done, red failed", () => {
    expect(WORK_STATE_VISUAL.running.tone).toBe("agent");
    expect(WORK_STATE_VISUAL.blocked_on_you.tone).toBe("waiting");
    expect(WORK_STATE_VISUAL.done.tone).toBe("done");
    expect(WORK_STATE_VISUAL.failed.tone).toBe("danger");
    expect(Object.keys(WORK_STATE_VISUAL).sort()).toEqual([...WORK_STATES].sort());
  });

  test("an assignment waiting on a decision is blocked on you; paused is stopped; a skipped routine is not", () => {
    expect(assignmentWorkState("active", { waitingOnPerson: true })).toBe("blocked_on_you");
    expect(assignmentWorkState("wrapping_up", { waitingOnPerson: false })).toBe("blocked_on_you");
    expect(assignmentWorkState("paused", { waitingOnPerson: false })).toBe("stopped");
    expect(assignmentWorkState("active", { waitingOnPerson: false, stale: true })).toBe("stopped");
    expect(routineRunWorkState("skipped")).toBe("stopped");
    expect(runWorkState("paused_for_approval")).toBe("blocked_on_you");
  });
});

describe("activities from the steps (the activity contract)", () => {
  const at = "2026-10-22T10:00:00Z";
  test("commentary before the tool, tool with result, question and answer, as the runtime stores them", () => {
    const acts = activitiesFromSteps("r1", [
      {
        seq: 1,
        kind: "tool_call",
        at,
        data: {
          name: "open_wiki_page",
          toolUseId: "t1",
          commentary: "vou ver",
          input: { title: " Férias  2026 " },
        },
      },
      {
        seq: 2,
        kind: "tool_result",
        at,
        data: { toolUseId: "t1", isError: false, content: "x".repeat(3000) },
      },
      { seq: 3, kind: "tool_call", at, data: { name: "ask_user", toolUseId: "t2" } },
      { seq: 4, kind: "tool_result", at, data: { toolUseId: "t2" } },
      { seq: 5, kind: "text", at, data: { text: "pronto" } },
    ]);
    expect(acts.map((a) => a.kind)).toEqual(["thought", "action", "elicitation", "response"]);
    expect(acts[0]).toMatchObject({ text: "vou ver" });
    expect(acts[1]).toMatchObject({
      tool: "open_wiki_page",
      ok: true,
      detail: "Férias 2026",
      toolUseId: "t1",
    });
    expect(acts[1]?.output).toHaveLength(2000);
    // A tool with no result yet is still running: no `ok`.
    const running = activitiesFromSteps("r2", [
      { seq: 1, kind: "tool_call", at, data: { name: "x", toolUseId: "a" } },
    ]);
    expect(running[0]?.ok).toBeUndefined();
  });

  test("a command's terminal goes with its action, whole, with whether its start was dropped", () => {
    const terminal = `\u001b[32m${"y".repeat(3000)}\u001b[0m\r\n`;
    const acts = activitiesFromSteps("r1", [
      { seq: 1, kind: "tool_call", at, data: { name: "execute_code", toolUseId: "t1" } },
      {
        seq: 2,
        kind: "tool_result",
        at,
        data: { toolUseId: "t1", content: "ok", terminal, terminalCut: true },
      },
      { seq: 3, kind: "tool_call", at, data: { name: "execute_code", toolUseId: "t2" } },
      {
        seq: 4,
        kind: "tool_result",
        at,
        data: { toolUseId: "t2", content: "ok", terminal: "", terminalCut: false },
      },
      { seq: 5, kind: "tool_call", at, data: { name: "search", toolUseId: "t3" } },
      { seq: 6, kind: "tool_result", at, data: { toolUseId: "t3", content: "ok" } },
    ]);
    expect(acts[0]).toMatchObject({ terminal, terminalCut: true });
    expect(acts[1]).toMatchObject({ terminal: "", terminalCut: false });
    expect("terminal" in (acts[2] ?? {})).toBe(false);
    expect("terminalCut" in (acts[2] ?? {})).toBe(false);
  });

  test("a failed run ends in error", () => {
    const acts = activitiesFromSteps(
      "r1",
      [
        {
          seq: 1,
          kind: "tool_call",
          at,
          data: { name: "browser_navigate", toolUseId: "t1", commentary: "tentando" },
        },
        { seq: 2, kind: "tool_result", at, data: { toolUseId: "t1", isError: true } },
      ],
      true,
    );
    expect(acts.map((a) => a.kind)).toEqual(["thought", "action", "error"]);
    expect(acts[1]?.ok).toBe(false);
  });

  test("plan: the last update_plan holds, out of the activity list; junk in the input doesn't break it", () => {
    const steps: StoredStep[] = [
      {
        seq: 1,
        kind: "tool_call",
        at,
        data: { name: PLAN_TOOL, input: { steps: [{ text: "a", status: "pending" }] } },
      },
      {
        seq: 2,
        kind: "tool_call",
        at,
        data: {
          name: PLAN_TOOL,
          input: {
            steps: [{ text: " ler ", status: "done" }, { text: "escrever", status: "??" }, { text: "" }, 7],
          },
        },
      },
    ];
    expect(activitiesFromSteps("r", steps)).toEqual([]);
    expect(planFromSteps(steps)).toEqual([
      { text: "ler", status: "done" },
      { text: "escrever", status: "pending" },
    ]);
    expect(planFromSteps([])).toBeNull();
    expect(planOf({ steps: "não" })).toBeNull();
  });
});
