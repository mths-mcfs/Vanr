// The dry run and the pieces the motor shares with it: the walk over labeled edges, the template evaluator's
// bounds, and `wouldDo` with the effect gate's decision for each write.
import { describe, expect, test } from "bun:test";
import { type ProcessSpec, validateProcessSpec } from "@vanr/engine/process-spec";
import { evaluateTemplate, simulateProcess, TemplateError, walk } from "./simulate";

function valid(spec: unknown): ProcessSpec {
  const r = validateProcessSpec(spec);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.spec;
}

const policy = {
  id: "pg_cap",
  spec: {
    version: 1,
    rules: [
      {
        kind: "compare",
        id: "cap",
        left: { fact: "amount" },
        op: "<=",
        right: { value: 100 },
        message: "Up to 100",
      },
    ],
  },
};

const refund = valid({
  version: 1,
  name: "Refund",
  triggers: [{ kind: "manual" }],
  entry: "calc",
  steps: [
    {
      id: "calc",
      title: "Calc",
      kind: "deterministic_code",
      config: { source: JSON.stringify({ amount: { $mul: ["$.input.cents", 0.01] } }) },
    },
    {
      id: "ci",
      title: "CI",
      kind: "business_ci",
      config: { action: "Refund", policyPageIds: ["pg_cap"] },
      context: { steps: ["calc"] },
    },
    {
      id: "pay",
      title: "Refund the card",
      kind: "connector_action",
      config: { service: "stripe", action: "refund", effect: "K3" },
    },
    {
      id: "ask",
      title: "Ask a lead",
      kind: "wait_decision",
      config: { question: "Refund?", timeoutMs: 60_000 },
    },
    {
      id: "note",
      title: "Note it",
      kind: "mutate_workspace",
      config: { target: "memory", operation: "create" },
    },
  ],
  edges: [
    { from: "calc", to: "ci" },
    { from: "ci", to: "pay", when: "approved" },
    { from: "ci", to: "ask", when: "blocked" },
    { from: "ask", to: "note", when: "approve" },
  ],
});

describe("simulateProcess", () => {
  test("an amount within the policy refunds: the K3 call would ask a person", () => {
    const sim = simulateProcess({ spec: refund, input: { cents: 5000 }, policies: [policy] });
    expect(sim.status).toBe("succeeded");
    expect(sim.steps.map((s) => [s.stepId, s.status])).toEqual([
      ["calc", "succeeded"],
      ["ci", "succeeded"],
      ["ask", "skipped"],
      ["note", "skipped"],
      ["pay", "succeeded"],
    ]);
    expect(sim.wouldDo).toEqual([
      { tool: "stripe.refund", title: "Refund the card", effect: "K3", decision: "ask" },
    ]);
  });

  test("an amount over the policy takes the blocked branch and the person's assumed answer", () => {
    const sim = simulateProcess({ spec: refund, input: { cents: 50_000 }, policies: [policy] });
    expect(sim.steps.find((s) => s.stepId === "ci")?.outcome).toBe("blocked");
    expect(sim.wouldDo).toEqual([
      { tool: "workspace.memory.create", title: "Note it", effect: "K1", decision: "allow" },
    ]);
    const rejected = simulateProcess({
      spec: refund,
      input: { cents: 50_000 },
      policies: [policy],
      answers: { ask: "reject" },
    });
    expect(rejected.wouldDo).toEqual([]);
  });

  test("no policy rules (text only) fail closed, and a desk run's outside write asks", () => {
    const sim = simulateProcess({
      spec: refund,
      input: { cents: 10 },
      policies: [{ id: "pg_cap", spec: null }],
    });
    expect(sim.status).toBe("failed");
    expect(sim.steps.find((s) => s.stepId === "ci")?.error).toBe("Blocked: gap_criterion");
    const desk = valid({
      version: 1,
      name: "Reply",
      triggers: [{ kind: "manual" }],
      entry: "reply",
      steps: [
        {
          id: "reply",
          title: "Reply",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K1" },
        },
      ],
      edges: [],
    });
    expect(simulateProcess({ spec: desk, input: {}, trigger: "desk" }).wouldDo[0]?.decision).toBe("ask");
    expect(simulateProcess({ spec: desk, input: {} }).wouldDo[0]?.decision).toBe("allow");
  });
});

describe("the walk and the evaluator", () => {
  test("a step whose only way in was not taken is skipped with everything after it", () => {
    const states = new Map([
      ["calc", { status: "succeeded" as const, outcome: null }],
      ["ci", { status: "succeeded" as const, outcome: "approved" }],
    ]);
    const next = walk(refund, states);
    expect(next.ready?.id).toBe("pay");
    expect(next.skipped).toEqual(["ask", "note"]);
  });

  test("templates read the context and compute, but never run code or loop", () => {
    expect(
      evaluateTemplate(
        JSON.stringify({
          big: { $gt: ["$.input.n", 3] },
          label: { $if: [{ $eq: ["$.input.n", 5] }, "five", "other"] },
        }),
        { input: { n: 5 } },
      ),
    ).toEqual({ big: true, label: "five" });
    expect(evaluateTemplate(JSON.stringify({ x: "$.input.__proto__" }), { input: {} })).toEqual({ x: null });
    expect(() => evaluateTemplate("return process.exit(1)", {})).toThrow(TemplateError);
    const wide = JSON.stringify({ xs: Array.from({ length: 20_000 }, () => 1) });
    expect(() => evaluateTemplate(wide, {})).toThrow("computes too much");
  });
});
