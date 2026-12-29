import { describe, expect, test } from "bun:test";
import type { PlanItemStatus } from "@vanr/contract";
import {
  assignmentWorkState,
  debateWorkState,
  ISSUE_SESSION_STATES,
  issueSessionWorkState,
  jobWorkState,
  planItemWorkState,
  routineRunWorkState,
  runWorkState,
  WORK_STATES,
} from "@vanr/core/work-state";
import { schema } from "./db";

const { runs, assignments, debates, runnerJobs, issueSessions, routineExecutions } = schema;
type PlanItemStatusRow = NonNullable<(typeof assignments.$inferInsert)["plan"]>["items"][number]["status"];

describe("work states database schema alignment", () => {
  test("every status stored in the database has a state (the type's list is the schema's)", () => {
    for (const s of runs.status.enumValues) expect(WORK_STATES).toContain(runWorkState(s));
    for (const s of assignments.status.enumValues)
      expect(WORK_STATES).toContain(assignmentWorkState(s, { waitingOnPerson: false }));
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
    expect([...issueSessions.state.enumValues, "stale"].sort()).toEqual([...ISSUE_SESSION_STATES].sort());
    for (const s of ISSUE_SESSION_STATES) expect(WORK_STATES).toContain(issueSessionWorkState(s));
  });
});
