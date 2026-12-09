// Who the tab bar shows at work, and which run its button opens: the Principal Agent's, any agent's, or none
// when only sectors' own runs are going.
import { describe, expect, test } from "bun:test";
import type { Agent } from "@vanr/contract";
import { principalAtWork } from "./at-work.ts";

const agent = (id: string, isPrimary: boolean, archivedAt: string | null = null) =>
  ({ id, name: id, isPrimary, archivedAt }) as Agent;
const run = (runId: string, agentId: string | null) => ({ runId, agentId });

const principal = agent("agt_principal", true);
const legacy = agent("agt_legacy", false);

describe("principalAtWork", () => {
  test("the Principal's own run is the face and the run the panel opens, the others only count", () => {
    expect(
      principalAtWork(
        [legacy, principal],
        [run("run_sector", null), run("run_legacy", "agt_legacy"), run("run_own", "agt_principal")],
      ),
    ).toEqual({ principal, runs: 3, open: "run_own" });
  });

  test("with the Principal idle there is no face, and the panel opens another agent's run", () => {
    expect(
      principalAtWork([legacy, principal], [run("run_sector", null), run("run_legacy", "agt_legacy")]),
    ).toEqual({
      principal: null,
      runs: 2,
      open: "run_legacy",
    });
  });

  test("only sectors' own runs: they count, and there is nothing for the panel to open", () => {
    expect(principalAtWork([principal], [run("run_a", null), run("run_b", null)])).toEqual({
      principal: null,
      runs: 2,
      open: null,
    });
  });

  test("an archived Principal has no face", () => {
    const gone = agent("agt_principal", true, "2026-12-01T00:00:00.000Z");
    expect(principalAtWork([gone], [run("run_own", "agt_principal")]).principal).toBeNull();
  });
});
