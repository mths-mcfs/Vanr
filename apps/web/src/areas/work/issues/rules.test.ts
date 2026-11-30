import { describe, expect, test } from "bun:test";
import type { Issue, IssueTriage } from "@vanr/contract";
import { cleanDelegation, SESSION_STATUS, sessionOpen, step, suggestionKeys, triagePatch } from "./rules.ts";

describe("the keyboard's selection", () => {
  test("j/k move and stop at the ends; with none it starts from the end it moves from", () => {
    const ids = ["a", "b", "c"];
    expect(step(ids, null, 1)).toBe("a");
    expect(step(ids, null, -1)).toBe("c");
    expect(step(ids, "a", -1)).toBe("a");
    expect(step(ids, "b", 1)).toBe("c");
    expect(step(ids, "c", 1)).toBe("c");
    expect(step(ids, "gone", 1)).toBe("a");
    expect(step([], "a", 1) === null).toBe(true);
  });
});

describe("an agent's session", () => {
  test("waiting on you reads as awaiting a reply; one gone quiet is paused, never running", () => {
    expect(SESSION_STATUS.awaiting_input).toBe("awaiting-reply");
    expect(SESSION_STATUS.stale).toBe("paused");
    expect(SESSION_STATUS.error).toBe("failed");
    expect(SESSION_STATUS.complete).toBe("done");
    expect([sessionOpen("stale"), sessionOpen("complete"), sessionOpen("canceled")]).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("a delegation limit keeps only the fields filled in, and none is null", () => {
    expect(cleanDelegation({ objective: "  Ship it ", scope: " ", escalate: "" })).toEqual({
      objective: "Ship it",
    });
    expect(cleanDelegation({ scope: "   " }) === null).toBe(true);
  });
});

describe("accepting a triage", () => {
  const triage: IssueTriage = {
    state: "pending",
    agentId: "agt_l",
    at: "2026-10-22T00:00:00Z",
    reason: "",
    suggestion: {
      priority: "high",
      labels: ["site", "finance"],
      assignee: "usr_b",
      delegate: "agt_f",
      columnId: "col_2",
    },
  };
  const issue = { labels: ["site"], triage } as unknown as Issue;

  test("everything picked: it applies and closes as accepted; a label it has isn't added twice", () => {
    expect(triagePatch(issue, new Set(suggestionKeys(triage)))).toEqual({
      triage: "accepted",
      priority: "high",
      labels: ["site", "finance"],
      assignee: { type: "person", id: "usr_b" },
      delegate: { type: "agent", id: "agt_f" },
      columnId: "col_2",
    });
  });

  test("what was unpicked doesn't go, and a part that says nothing isn't offered", () => {
    expect(triagePatch(issue, new Set(["priority"]))).toEqual({ triage: "accepted", priority: "high" });
    expect(suggestionKeys({ ...triage, suggestion: { labels: [], priority: "low" } })).toEqual(["priority"]);
  });
});
