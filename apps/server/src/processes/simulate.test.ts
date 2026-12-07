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
    expect(rejected.status).toBe("failed");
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
    // Untrusted content to a destination the sector holds no grant for is denied; a trusted run asks.
    expect(simulateProcess({ spec: desk, input: {}, trigger: "desk" }).wouldDo[0]?.decision).toBe("deny");
    expect(simulateProcess({ spec: desk, input: {} }).wouldDo[0]?.decision).toBe("ask");
    expect(simulateProcess({ spec: desk, input: {}, allowedServices: ["slack"] }).wouldDo[0]).toMatchObject({
      effect: "K2",
      decision: "allow",
    });
  });

  test("an untrusted run that read a Base asks before acting outside (rule of two)", () => {
    const spec = valid({
      version: 1,
      name: "Lead",
      triggers: [{ kind: "manual" }],
      entry: "read",
      steps: [
        { id: "read", title: "Read", kind: "query_base", config: { baseId: "b" } },
        {
          id: "post",
          title: "Post",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
      ],
      edges: [{ from: "read", to: "post" }],
    });
    const run = (untrusted: boolean) =>
      simulateProcess({ spec, input: {}, allowedServices: ["slack"], trigger: "event", untrusted }).wouldDo[0]
        ?.decision;
    expect(run(true)).toBe("ask");
    expect(run(false)).toBe("allow");
  });
});

describe("checks, decisions and facts (A1, A2, A3, A7, A10, G3)", () => {
  const gated = (when?: string) =>
    valid({
      version: 1,
      name: "Gate",
      triggers: [{ kind: "manual" }],
      entry: "calc",
      steps: [
        {
          id: "calc",
          title: "Calc",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ amount: 5000 }) },
        },
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Pay", policyPageIds: ["pg_cap"] },
          context: { steps: ["calc"] },
        },
        {
          id: "send",
          title: "Send",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
        {
          id: "alt",
          title: "Alt",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ alt: true }) },
        },
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "send" },
        ...(when ? [{ from: "ci", to: "alt", when }] : [{ from: "calc", to: "alt" }]),
      ],
    });

  test("a blocked check fails, or takes only its labeled branch; input never beats a step's output", () => {
    const failed = simulateProcess({
      spec: gated(),
      input: { amount: 1 },
      policies: [policy],
      allowedServices: ["slack"],
    });
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((s) => s.stepId === "ci")?.error).toBe("Blocked: blocked");
    expect(failed.wouldDo).toEqual([]);
    const routed = simulateProcess({
      spec: gated("blocked"),
      input: {},
      policies: [policy],
      allowedServices: ["slack"],
    });
    expect(routed.status).toBe("succeeded");
    expect(routed.steps.find((s) => s.stepId === "send")?.status).toBe("skipped");
    expect(routed.wouldDo).toEqual([]);
  });

  test("a no to a decision fails unless an edge is labeled for it", () => {
    const spec = valid({
      version: 1,
      name: "Ask",
      triggers: [{ kind: "manual" }],
      entry: "ask",
      steps: [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Send?", timeoutMs: 1000 } },
        {
          id: "send",
          title: "Send",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
      ],
      edges: [{ from: "ask", to: "send" }],
    });
    const yes = simulateProcess({ spec, input: {}, allowedServices: ["slack"] });
    expect(yes.wouldDo).toHaveLength(1);
    const no = simulateProcess({ spec, input: {}, allowedServices: ["slack"], answers: { ask: "reject" } });
    expect(no.status).toBe("failed");
    expect(no.steps[0]?.error).toBe("Not approved: reject");
    expect(no.wouldDo).toEqual([]);
  });

  test("a K1 cap is checked against the effect the check gates, and a missing page is a gap", () => {
    const cap = {
      id: "pg_cap",
      spec: { version: 1, rules: [{ kind: "max_effect", id: "k1", max: "K1", message: "No outside" }] },
    };
    const sim = simulateProcess({
      spec: gated("blocked"),
      input: {},
      policies: [cap],
      allowedServices: ["slack"],
    });
    expect(sim.steps.find((s) => s.stepId === "ci")?.outcome).toBe("blocked");
    const missing = simulateProcess({ spec: gated(), input: {}, policies: [], allowedServices: ["slack"] });
    expect(missing.steps.find((s) => s.stepId === "ci")?.output).toMatchObject({
      outcome: "gap_criterion",
      findings: [{ outcome: "gap_criterion", policyId: "pg_cap" }],
    });
  });

  test("a restricted page isn't evaluated in a dry run, so its threshold can't be probed", () => {
    const hidden = { ...policy, restricted: true };
    // The refund's amount comes from the input: below and above the hidden cap look the same.
    const outs = [100, 9_900, 10_100, 500_000].map(
      (cents) =>
        simulateProcess({ spec: refund, input: { cents }, policies: [hidden] }).steps.find(
          (s) => s.stepId === "ci",
        )?.output,
    );
    expect(new Set(outs.map((o) => JSON.stringify(o))).size).toBe(1);
    expect(JSON.stringify(outs[0])).not.toContain("Up to 100");
  });

  test("a template can't grow its output past 64 KB", () => {
    expect(() =>
      evaluateTemplate(JSON.stringify({ xs: Array.from({ length: 50 }, () => "$.input.s") }), {
        input: { s: "x".repeat(2_000) },
      }),
    ).toThrow("bytes");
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
