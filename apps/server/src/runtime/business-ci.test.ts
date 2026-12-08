// The evidence lookup an agent's call gets before a missing fact goes to a person: what it names, and that it is
// bounded per run and tool.
import { describe, expect, test } from "bun:test";
import { evidenceDirective, MAX_EVIDENCE_RETRIES, missingEvidence, takeEvidenceLookup } from "./business-ci";

describe("evidence lookups", () => {
  test("only a rule's missing fact can be looked up", () => {
    expect(
      missingEvidence([
        { outcome: "gap_evidence", policyId: "pg", ruleId: "cap", message: "Missing amount" },
        { outcome: "gap_evidence", policyId: "pg", ruleId: "cap2", message: "Missing amount" },
        { outcome: "gap_evidence", policyId: null, ruleId: null, message: "The material is too long" },
        { outcome: "gap_criterion", policyId: null, ruleId: "x", message: "No policy" },
        { outcome: "blocked", policyId: "pg", ruleId: "y", message: "Over the cap" },
        "junk",
        null,
      ]),
    ).toEqual(["Missing amount"]);
  });

  test("a run gets MAX_EVIDENCE_RETRIES lookups per tool, then none", () => {
    const run = {};
    const taken = Array.from({ length: MAX_EVIDENCE_RETRIES + 1 }, () =>
      takeEvidenceLookup(run, "issue_refund"),
    );
    expect(taken).toEqual([...Array.from({ length: MAX_EVIDENCE_RETRIES }, (_, i) => i + 1), null]);
    // Another tool, or another run, has its own.
    expect(takeEvidenceLookup(run, "post_message")).toBe(1);
    expect(takeEvidenceLookup({}, "issue_refund")).toBe(1);
  });

  test("the directive names the tool, the missing facts and the bound", () => {
    const text = evidenceDirective("issue_refund", ["Missing amount", "Missing margin_pct"], 1);
    expect(text).toContain("issue_refund");
    expect(text).toContain("Missing amount; Missing margin_pct");
    expect(text).toContain(`evidence lookup 1 of ${MAX_EVIDENCE_RETRIES}`);
  });
});
