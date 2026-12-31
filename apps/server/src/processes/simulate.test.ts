import { describe, expect, test } from "bun:test";
import { type ProcessSpec, validateProcessSpec } from "@vanr/core/process-spec";
import { effectCall, evaluateTemplate, inputSummary, simulateProcess, TemplateError, walk } from "./simulate";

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

const spec = (entry: string, steps: unknown[], edges: unknown[]) =>
  valid({ version: 1, name: "P", triggers: [{ kind: "manual" }], entry, steps, edges });
const code = (id: string, out: unknown) => ({
  id,
  title: id,
  kind: "deterministic_code",
  config: { source: JSON.stringify(out) },
});
const discount = {
  id: "pg_discount",
  spec: {
    version: 1,
    rules: [
      {
        kind: "compare",
        id: "cap",
        left: { fact: "discount_pct" },
        op: "<=",
        right: { value: 10 },
        message: "Discounts up to 10%",
      },
    ],
  },
};
const statuses = (sim: ReturnType<typeof simulateProcess>) =>
  Object.fromEntries(sim.steps.map((s) => [s.stepId, s.status]));

describe("Business CI reads the action it gates (A15)", () => {
  const gated = (pct: number) =>
    spec(
      "ci",
      [
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Discount", policyPageIds: ["pg_discount"] },
        },
        {
          id: "disc",
          title: "Apply",
          kind: "connector_action",
          config: {
            service: "hubspot",
            action: "apply_discount",
            effect: "K2",
            input: { discount_pct: pct },
          },
        },
      ],
      [{ from: "ci", to: "disc" }],
    );

  test("the action's 50 is blocked whatever the input says; its 5 passes with no input", () => {
    const high = simulateProcess({ spec: gated(50), input: { discount_pct: 5 }, policies: [discount] });
    expect(high.status).toBe("failed");
    expect(high.steps.find((s) => s.stepId === "ci")?.outcome).toBe("blocked");
    expect(high.wouldDo).toEqual([]);
    const low = simulateProcess({ spec: gated(5), input: {}, policies: [discount] });
    expect(low.steps.find((s) => s.stepId === "ci")?.outcome).toBe("approved");
    expect(low.wouldDo.map((w) => w.tool)).toEqual(["hubspot.apply_discount"]);
  });

  test("a check that names no step still reads the steps before it over the input", () => {
    const s = spec(
      "calc",
      [
        code("calc", { amount: 5000 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_cap"] },
        },
        code("after", { ok: true }),
      ],
      [
        { from: "calc", to: "ci" },
        { from: "ci", to: "after" },
      ],
    );
    const sim = simulateProcess({ spec: s, input: { amount: 1 }, policies: [policy] });
    expect(sim.status).toBe("failed");
    expect(sim.steps.find((x) => x.stepId === "ci")?.outcome).toBe("blocked");
  });
});

describe("a no closes its yes path, whatever other edge reaches it (A16)", () => {
  const post = (id: string) => ({
    id,
    title: id,
    kind: "connector_action",
    config: { service: "slack", action: "post", effect: "K2" },
  });

  test("a reject never sends through prep → send", () => {
    const s = spec(
      "prep",
      [
        code("prep", { ok: true }),
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Send?", timeoutMs: 60_000 } },
        post("send"),
        code("notify", { sorry: true }),
      ],
      [
        { from: "prep", to: "ask" },
        { from: "prep", to: "send" },
        { from: "ask", to: "send" },
        { from: "ask", to: "notify", when: "reject" },
      ],
    );
    const no = simulateProcess({
      spec: s,
      input: {},
      answers: { ask: "reject" },
      allowedServices: ["slack"],
    });
    expect(statuses(no)).toEqual({
      prep: "succeeded",
      ask: "succeeded",
      notify: "succeeded",
      send: "skipped",
    });
    expect(no.wouldDo).toEqual([]);
    const yes = simulateProcess({ spec: s, input: {}, allowedServices: ["slack"] });
    expect(statuses(yes)).toMatchObject({ send: "succeeded", notify: "skipped" });
  });

  test("a blocked check never sends through ci → mid → send beside prep → send", () => {
    const s = spec(
      "prep",
      [
        code("prep", { amount: 500 }),
        {
          id: "ci",
          title: "CI",
          kind: "business_ci",
          config: { action: "Refund", policyPageIds: ["pg_cap"] },
        },
        code("mid", { ok: true }),
        post("send"),
        code("stop", { held: true }),
      ],
      [
        { from: "prep", to: "ci" },
        { from: "ci", to: "mid" },
        { from: "mid", to: "send" },
        { from: "prep", to: "send" },
        { from: "ci", to: "stop", when: "blocked" },
      ],
    );
    const sim = simulateProcess({ spec: s, input: {}, policies: [policy], allowedServices: ["slack"] });
    expect(statuses(sim)).toEqual({
      prep: "succeeded",
      ci: "succeeded",
      stop: "succeeded",
      mid: "skipped",
      send: "skipped",
    });
    expect(sim.wouldDo).toEqual([]);
  });

  test("a join after the branch the no took still runs", () => {
    const s = spec(
      "ask",
      [
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
        code("yes", { y: 1 }),
        code("no", { n: 1 }),
        code("end", { done: true }),
      ],
      [
        { from: "ask", to: "yes" },
        { from: "ask", to: "no", when: "reject" },
        { from: "yes", to: "end" },
        { from: "no", to: "end" },
      ],
    );
    const sim = simulateProcess({ spec: s, input: {}, answers: { ask: "reject" } });
    expect(statuses(sim)).toEqual({ ask: "succeeded", no: "succeeded", yes: "skipped", end: "succeeded" });
  });

  test("a custom-labeled yes edge still blocks a second bypass path when rejected (A22)", () => {
    const s = spec(
      "prep",
      [
        code("prep", { ok: true }),
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Ship?", timeoutMs: 60_000 } },
        post("send"),
        code("notify", { notified: true }),
      ],
      [
        { from: "prep", to: "ask" },
        { from: "prep", to: "send" },
        { from: "ask", to: "send", when: "send" },
        { from: "ask", to: "notify", when: "reject" },
      ],
    );
    const rejected = simulateProcess({
      spec: s,
      input: {},
      answers: { ask: "reject" },
      allowedServices: ["slack"],
    });
    expect(statuses(rejected)).toEqual({
      prep: "succeeded",
      ask: "succeeded",
      notify: "succeeded",
      send: "skipped",
    });
    expect(rejected.wouldDo).toEqual([]);

    const sent = simulateProcess({
      spec: s,
      input: {},
      answers: { ask: "send" },
      allowedServices: ["slack"],
    });
    expect(statuses(sent)).toEqual({
      prep: "succeeded",
      ask: "succeeded",
      send: "succeeded",
      notify: "skipped",
    });
    expect(sent.wouldDo).toHaveLength(1);
  });

  test("an unexecuted reject-branch escalation cannot let a bypass path send, while an executed escalation can (A22)", () => {
    const s = spec(
      "prep",
      [
        code("prep", { ok: true }),
        { id: "ask", title: "Ask", kind: "wait_decision", config: { question: "Go?", timeoutMs: 60_000 } },
        {
          id: "triage",
          title: "Triage",
          kind: "wait_decision",
          config: { question: "Escalate?", timeoutMs: 60_000 },
        },
        {
          id: "boss",
          title: "Boss",
          kind: "wait_decision",
          config: { question: "Override?", timeoutMs: 60_000 },
        },
        code("drop_log", { dropped: true }),
        post("send"),
      ],
      [
        { from: "prep", to: "ask" },
        { from: "prep", to: "send" },
        { from: "ask", to: "send" },
        { from: "ask", to: "triage", when: "reject" },
        { from: "triage", to: "boss", when: "escalate" },
        { from: "triage", to: "drop_log", when: "drop" },
        { from: "boss", to: "send" },
      ],
    );
    const dropped = simulateProcess({
      spec: s,
      input: {},
      answers: { ask: "reject", triage: "drop" },
      allowedServices: ["slack"],
    });
    expect(statuses(dropped)).toEqual({
      prep: "succeeded",
      ask: "succeeded",
      triage: "succeeded",
      drop_log: "succeeded",
      boss: "skipped",
      send: "skipped",
    });
    expect(dropped.wouldDo).toEqual([]);

    const escalated = simulateProcess({
      spec: s,
      input: {},
      answers: { ask: "reject", triage: "escalate", boss: "approve" },
      allowedServices: ["slack"],
    });
    expect(statuses(escalated)).toEqual({
      prep: "succeeded",
      ask: "succeeded",
      triage: "succeeded",
      drop_log: "skipped",
      boss: "succeeded",
      send: "succeeded",
    });
    expect(escalated.wouldDo).toHaveLength(1);
  });

  test("a non-numeric action field shadows launch input instead of falling back to it (A23)", () => {
    const policy = {
      id: "pg_cap",
      spec: {
        version: 1,
        rules: [
          {
            kind: "compare",
            id: "max-discount",
            left: { fact: "discount_pct" },
            op: "<=",
            right: { value: 10 },
            message: "Max 10%",
          },
        ],
      },
    };
    for (const badValue of ["50", null]) {
      const s = spec(
        "ci",
        [
          {
            id: "ci",
            title: "Check",
            kind: "business_ci",
            config: { action: "Discount", policyPageIds: ["pg_cap"] },
          },
          {
            id: "apply",
            title: "Apply",
            kind: "connector_action",
            config: {
              service: "hubspot",
              action: "apply_discount",
              effect: "K2",
              input: { discount_pct: badValue },
            },
          },
        ],
        [{ from: "ci", to: "apply" }],
      );
      const sim = simulateProcess({
        spec: s,
        input: { discount_pct: 5 },
        policies: [policy],
        allowedServices: ["hubspot"],
      });
      expect(sim.status).toBe("failed");
      expect(sim.steps.find((st) => st.stepId === "ci")?.output).toMatchObject({ outcome: "gap_evidence" });
      expect(sim.wouldDo).toEqual([]);
    }
  });

  test("another check reached by a taken edge still runs and its reject blocks the effect (A25)", () => {
    const s = spec(
      "amount",
      [
        code("amount", { outcome: "$.input.tier" }),
        {
          id: "manager",
          title: "Manager",
          kind: "wait_decision",
          config: { question: "Ship?", timeoutMs: 60_000 },
        },
        {
          id: "finance",
          title: "Finance",
          kind: "wait_decision",
          config: { question: "Budget?", timeoutMs: 60_000 },
        },
        code("dropped", { dropped: true }),
        post("send"),
      ],
      [
        { from: "amount", to: "manager" },
        { from: "amount", to: "finance", when: "high" },
        { from: "manager", to: "send", when: "ship" },
        { from: "manager", to: "finance", when: "escalate" },
        { from: "finance", to: "send" },
        { from: "finance", to: "dropped", when: "reject" },
      ],
    );
    const rejected = simulateProcess({
      spec: s,
      input: { tier: "high" },
      answers: { manager: "ship", finance: "reject" },
      allowedServices: ["slack"],
    });
    expect(statuses(rejected)).toEqual({
      amount: "succeeded",
      manager: "succeeded",
      finance: "succeeded",
      dropped: "succeeded",
      send: "skipped",
    });
    expect(rejected.wouldDo).toEqual([]);

    const approved = simulateProcess({
      spec: s,
      input: { tier: "high" },
      answers: { manager: "ship", finance: "approve" },
      allowedServices: ["slack"],
    });
    expect(statuses(approved)).toEqual({
      amount: "succeeded",
      manager: "succeeded",
      finance: "succeeded",
      dropped: "skipped",
      send: "succeeded",
    });
    expect(approved.wouldDo).toHaveLength(1);

    const low = simulateProcess({
      spec: s,
      input: { tier: "low" },
      answers: { manager: "ship" },
      allowedServices: ["slack"],
    });
    expect(statuses(low)).toEqual({
      amount: "succeeded",
      manager: "succeeded",
      finance: "skipped",
      dropped: "skipped",
      send: "succeeded",
    });
    expect(low.wouldDo).toHaveLength(1);
  });

  test("an effect refused before a downstream check holds effects behind that skipped check too (A25)", () => {
    const s = spec(
      "amount",
      [
        code("amount", { outcome: "$.input.tier" }),
        {
          id: "manager",
          title: "Manager",
          kind: "wait_decision",
          config: { question: "Ship?", timeoutMs: 60_000 },
        },
        post("pre_notify"),
        {
          id: "finance",
          title: "Finance",
          kind: "wait_decision",
          config: { question: "Budget?", timeoutMs: 60_000 },
        },
        code("dropped", { dropped: true }),
        post("send"),
      ],
      [
        { from: "amount", to: "manager" },
        { from: "amount", to: "pre_notify", when: "high" },
        { from: "manager", to: "send", when: "ship" },
        { from: "manager", to: "pre_notify", when: "escalate" },
        { from: "pre_notify", to: "finance" },
        { from: "finance", to: "send" },
        { from: "finance", to: "dropped", when: "reject" },
      ],
    );
    const high = simulateProcess({
      spec: s,
      input: { tier: "high" },
      answers: { manager: "ship" },
      allowedServices: ["slack"],
    });
    expect(statuses(high)).toEqual({
      amount: "succeeded",
      manager: "succeeded",
      pre_notify: "skipped",
      finance: "skipped",
      dropped: "skipped",
      send: "skipped",
    });
    expect(high.wouldDo).toEqual([]);

    const low = simulateProcess({
      spec: s,
      input: { tier: "low" },
      answers: { manager: "ship" },
      allowedServices: ["slack"],
    });
    expect(statuses(low)).toEqual({
      amount: "succeeded",
      manager: "succeeded",
      pre_notify: "skipped",
      finance: "skipped",
      dropped: "skipped",
      send: "succeeded",
    });
    expect(low.wouldDo).toHaveLength(1);
  });
});

describe("the approval card and the server's class (A19, A21)", () => {
  test("a cut list, object or recipient list says how much it left out", () => {
    const many = Array.from({ length: 23 }, (_, i) => `u${i}@x.com`);
    const wide = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    expect(inputSummary({ list: many })).toContain('"+3 more"');
    expect(inputSummary(wide)).toContain('"+3 more"');
    const call = effectCall({
      id: "m",
      title: "Mail",
      kind: "connector_action",
      config: { service: "gmail", action: "send", effect: "K3", input: { to: many } },
    });
    const recipients = (call.preview as { recipients: string[] }).recipients;
    expect(recipients).toHaveLength(21);
    expect(recipients.at(-1)).toBe("+3 more");
  });

  test("a K0 from the server keeps a sensitive name at K3 and never goes under the spec", () => {
    const step = (service: string, action: string, effect: "K0" | "K2") => ({
      id: "s",
      title: "S",
      kind: "connector_action" as const,
      config: { service, action, effect },
    });
    expect(effectCall(step("bank", "transfer", "K0"), { serverEffect: "K0" }).effect).toBe("K3");
    expect(effectCall(step("crm", "update", "K2"), { serverEffect: "K0" }).effect).toBe("K2");
    expect(effectCall(step("gmail", "list", "K0"), { serverEffect: "K0" }).effect).toBe("K0");
  });
});

describe("runner checks and staged writes in a dry run", () => {
  const spec = valid({
    version: 1,
    name: "Ship",
    triggers: [{ kind: "manual" }],
    entry: "ci",
    steps: [
      {
        id: "ci",
        title: "Lint",
        kind: "business_ci",
        config: {
          action: "Ship",
          policyPageIds: ["pg_cap"],
          checks: [{ name: "lint", runnerId: "rnr_1", folder: "/srv/app", argv: ["bun", "run", "lint"] }],
        },
      },
      {
        id: "edit",
        title: "Edit",
        kind: "connector_action",
        config: {
          service: "runner:rnr_1",
          action: "write_files",
          effect: "K2",
          input: { folder: "/srv/app", files: [{ path: "a.txt", content: "x" }] },
        },
      },
    ],
    edges: [{ from: "ci", to: "edit" }],
  });

  test("checks are listed as simulated and the policies decide; a staged write always asks a person", () => {
    const sim = simulateProcess({
      spec,
      input: { amount: 1 },
      policies: [policy],
      allowedServices: ["runner:rnr_1"],
    });
    expect(sim.status).toBe("succeeded");
    expect(sim.steps[0]?.output).toMatchObject({
      outcome: "approved",
      checks: [{ name: "lint", runnerId: "rnr_1", folder: "/srv/app", simulated: true }],
    });
    expect(sim.wouldDo).toEqual([
      { tool: "runner:rnr_1.write_files", title: "Edit", effect: "K2", decision: "ask" },
    ]);
    expect(simulateProcess({ spec, input: { amount: 1 }, policies: [policy] }).wouldDo[0]?.decision).toBe(
      "ask",
    );
    const untrusted = simulateProcess({ spec, input: { amount: 1 }, policies: [policy], untrusted: true });
    expect(untrusted.status).toBe("failed");
    expect(untrusted.wouldDo.filter((w) => w.decision !== "deny")).toEqual([]);
  });
});

describe("fan_out in walk and simulateProcess (S8, S13)", () => {
  test("walk skips a fan_out leaf after a blocked business_ci even with another successful predecessor (S13)", () => {
    const spec = valid({
      version: 1,
      name: "Guarded fan-out",
      triggers: [{ kind: "manual" }],
      entry: "prep",
      steps: [
        code("prep", { ready: true }),
        {
          id: "ci",
          title: "Policy check",
          kind: "business_ci",
          config: { action: "Process batch", policyPageIds: ["pg_cap"] },
        },
        {
          id: "worker",
          title: "Parallel workers",
          kind: "fan_out",
          config: { mode: "map", itemsPath: "$.input.items", instructions: "Handle item" },
        },
      ],
      edges: [
        { from: "prep", to: "ci" },
        { from: "prep", to: "worker" },
        { from: "ci", to: "worker" },
      ],
    });
    const res = walk(
      spec,
      new Map([
        ["prep", { status: "succeeded", outcome: null }],
        ["ci", { status: "succeeded", outcome: "blocked" }],
      ]),
    );
    expect(res.ready).toBeNull();
    expect(res.skipped).toEqual(["worker"]);
    expect(res.complete).toBe(true);
  });

  test("simulateProcess projects fan_out map and orchestrate without LLM calls and raises Flag B", () => {
    const spec = valid({
      version: 1,
      name: "Fan-out dry run",
      triggers: [{ kind: "manual" }],
      entry: "fan_map",
      steps: [
        {
          id: "fan_map",
          title: "Map items",
          kind: "fan_out",
          config: {
            mode: "map",
            itemsPath: "$.input.items",
            instructions: "Inspect item",
            maxItems: 5,
            reduceInstructions: "Combine all",
          },
        },
        {
          id: "fan_orch",
          title: "Orchestrate",
          kind: "fan_out",
          config: { mode: "orchestrate", instructions: "Split work" },
        },
        {
          id: "notify",
          title: "notify",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2" },
        },
      ],
      edges: [
        { from: "fan_map", to: "fan_orch" },
        { from: "fan_orch", to: "notify" },
      ],
    });
    const sim = simulateProcess({
      spec,
      input: { items: ["a", "b", "c"] },
      allowedServices: ["slack"],
      untrusted: true,
    });
    expect(sim.status).toBe("succeeded");
    expect(sim.steps[0]?.output).toMatchObject({
      simulated: true,
      mode: "map",
      itemCount: 3,
      totalFound: 3,
    });
    expect(sim.steps[1]?.output).toMatchObject({
      simulated: true,
      mode: "orchestrate",
    });
    expect(sim.wouldDo).toEqual([{ tool: "slack.post", title: "notify", effect: "K2", decision: "ask" }]);
  });
});

describe("value bindings in a dry run", () => {
  const calc = {
    id: "calc",
    title: "Calc",
    kind: "deterministic_code",
    config: { source: JSON.stringify({ amount: "$.input.cents", contact: { email: "$.input.email" } }) },
  };
  const boundInput = {
    to: { fromStep: "calc", path: "contact.email" },
    amount: { fromStep: "calc", path: "amount" },
    subject: { fromInput: "subject" },
    note: { fromInput: "note", default: "No note" },
    apiKey: { fromInput: "credentials.value" },
  };
  const effects = {
    connector_action: {
      kind: "connector_action",
      config: { service: "slack", action: "post", effect: "K2", input: boundInput },
      tool: "slack.post",
      effect: "K2",
    },
    mutate_workspace: {
      kind: "mutate_workspace",
      config: { target: "issue", operation: "create", input: boundInput },
      tool: "workspace.issue.create",
      effect: "K1",
    },
  } as const;
  const kinds = ["connector_action", "mutate_workspace"] as const;
  const launchInput = {
    cents: 80,
    email: "ana@example.com",
    subject: "Order 7",
    credentials: { value: "hunter2-raw" },
  };
  const bound = (kind: (typeof kinds)[number]) =>
    valid({
      version: 2,
      name: "Bound",
      triggers: [{ kind: "manual" }],
      entry: "calc",
      steps: [
        calc,
        {
          id: "act",
          title: "Act",
          kind: effects[kind].kind,
          config: effects[kind].config,
          context: { steps: ["calc"] },
        },
      ],
      edges: [{ from: "calc", to: "act" }],
    });
  const toolPolicy = (tool: string) => ({
    ...policy,
    spec: { ...policy.spec, appliesTo: { tools: [tool] } },
  });

  test.each(kinds)("%s previews resolved values and recipients with secrets redacted", (kind) => {
    const sim = simulateProcess({ spec: bound(kind), input: launchInput, allowedServices: ["slack"] });
    expect(sim.status).toBe("succeeded");
    expect(sim.output.act).toMatchObject({
      simulated: true,
      outcome: "done",
      preview: { title: "Act", recipients: ["ana@example.com"] },
    });
    const { body } = (sim.output.act as { preview: { body: string } }).preview;
    expect(JSON.parse(body.slice(body.indexOf("Input: ") + "Input: ".length))).toEqual({
      to: "ana@example.com",
      amount: 80,
      subject: "Order 7",
      note: "No note",
      apiKey: "[redacted]",
    });
    expect(JSON.stringify(sim.output.act)).not.toContain("hunter2-raw");
    expect(sim.wouldDo).toEqual([
      { tool: effects[kind].tool, title: "Act", effect: effects[kind].effect, decision: "allow" },
    ]);
  });

  test.each(kinds)("%s missing a required binding fails without reaching wouldDo", (kind) => {
    const { subject: _subject, ...missing } = launchInput;
    const sim = simulateProcess({ spec: bound(kind), input: missing, allowedServices: ["slack"] });
    expect(sim.status).toBe("failed");
    expect(sim.steps.at(-1)).toMatchObject({
      stepId: "act",
      status: "failed",
      error: 'Binding at path "subject" resolved to undefined',
    });
    expect(sim.wouldDo).toEqual([]);
  });

  test.each(kinds)("a tool policy judges the number %s takes from a binding", (kind) => {
    const run = (cents: number) =>
      simulateProcess({
        spec: bound(kind),
        input: { ...launchInput, cents },
        allowedServices: ["slack"],
        toolPolicies: [toolPolicy(effects[kind].tool)],
      });
    expect(run(80).status).toBe("succeeded");
    const over = run(500);
    expect(over.steps.at(-1)?.error).toContain("Up to 100");
    expect(over.wouldDo).toEqual([]);
  });

  const gated = (from: Record<string, unknown>) =>
    valid({
      version: 2,
      name: "Gated",
      triggers: [{ kind: "manual" }],
      entry: "calc",
      steps: [
        calc,
        { id: "ci", title: "CI", kind: "business_ci", config: { action: "Pay", policyPageIds: ["pg_cap"] } },
        {
          id: "late",
          title: "Late",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ amount: "$.input.cents" }) },
        },
        {
          id: "pay",
          title: "Pay",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2", input: { amount: from } },
          context: { steps: ["calc", "late"] },
        },
      ],
      edges: [
        { from: "calc", to: "ci" },
        { from: "ci", to: "late" },
        { from: "late", to: "pay" },
      ],
    });
  const ciOf = (from: Record<string, unknown>, input: Record<string, unknown>) =>
    simulateProcess({ spec: gated(from), input, policies: [policy], allowedServices: ["slack"] }).steps.find(
      (s) => s.stepId === "ci",
    );

  test("business_ci judges numbers the gated effect binds, over a launch input of the same name", () => {
    const from = { fromInput: "invoice.total" };
    expect(ciOf(from, { cents: 1, amount: 500, invoice: { total: 80 } })?.outcome).toBe("approved");
    expect(ciOf(from, { cents: 1, amount: 1, invoice: { total: 500 } })?.outcome).toBe("blocked");
    expect(ciOf({ fromStep: "calc", path: "amount" }, { cents: 500 })?.outcome).toBe("blocked");
  });

  test("business_ci never approves on a binding whose step has not run, even with a default", () => {
    for (const extra of [{}, { default: 1 }])
      expect(ciOf({ fromStep: "late", path: "amount", ...extra }, { cents: 80 })?.outcome).toBe(
        "gap_evidence",
      );
  });

  test("business_ci never approves a pending root binding based on launch input facts", () => {
    const spec = valid({
      version: 2,
      name: "Pending root binding",
      triggers: [{ kind: "manual" }],
      entry: "ci",
      steps: [
        { id: "ci", title: "CI", kind: "business_ci", config: { action: "Pay", policyPageIds: ["pg_cap"] } },
        {
          id: "late",
          title: "Late",
          kind: "deterministic_code",
          config: { source: JSON.stringify({ payload: { amount: 500 } }) },
        },
        {
          id: "pay",
          title: "Pay",
          kind: "connector_action",
          config: {
            service: "slack",
            action: "post",
            effect: "K2",
            input: { fromStep: "late", path: "payload" },
          },
          context: { steps: ["late"] },
        },
      ],
      edges: [
        { from: "ci", to: "late" },
        { from: "late", to: "pay" },
      ],
    });
    const sim = simulateProcess({
      spec,
      input: { amount: 10 },
      policies: [policy],
      allowedServices: ["slack"],
    });
    expect(sim.status).toBe("failed");
    expect(sim.steps.find((s) => s.stepId === "ci")?.outcome).toBe("gap_evidence");
    expect(sim.wouldDo).toEqual([]);
  });

  test("business_ci still blocks a known sibling violation when another field is pending", () => {
    const prep = {
      id: "prep",
      title: "Prep",
      kind: "deterministic_code",
      config: { source: JSON.stringify({ total: 500 }) },
    };
    for (const amountField of [500, { fromStep: "prep", path: "total" }]) {
      const spec = valid({
        version: 2,
        name: "Partial sibling block",
        triggers: [{ kind: "manual" }],
        entry: "prep",
        steps: [
          prep,
          {
            id: "ci",
            title: "CI",
            kind: "business_ci",
            config: { action: "Pay", policyPageIds: ["pg_cap"] },
          },
          {
            id: "late",
            title: "Late",
            kind: "deterministic_code",
            config: { source: JSON.stringify({ text: "hello" }) },
          },
          {
            id: "pay",
            title: "Pay",
            kind: "connector_action",
            config: {
              service: "slack",
              action: "post",
              effect: "K2",
              input: { amount: amountField, body: { fromStep: "late", path: "text" } },
            },
            context: { steps: ["prep", "late"] },
          },
          {
            id: "fallback",
            title: "Fallback",
            kind: "mutate_workspace",
            config: { target: "memory", operation: "create", input: { note: "gap" } },
          },
        ],
        edges: [
          { from: "prep", to: "ci" },
          { from: "ci", to: "late" },
          { from: "late", to: "pay" },
          { from: "ci", to: "fallback", when: "gap_evidence" },
        ],
      });
      const sim = simulateProcess({
        spec,
        input: { amount: 10 },
        policies: [policy],
        allowedServices: ["slack"],
      });
      expect(sim.status).toBe("failed");
      expect(sim.steps.find((s) => s.stepId === "ci")?.outcome).toBe("blocked");
      expect(sim.wouldDo).toEqual([]);
    }
  });

  test("business_ci enforces aggregate resolved payload size while keeping sibling blocks", () => {
    const big = "x".repeat(60_000);
    const makeSpec = (amount: number) =>
      valid({
        version: 2,
        name: "Aggregate size check",
        triggers: [{ kind: "manual" }],
        entry: "ci",
        steps: [
          {
            id: "ci",
            title: "CI",
            kind: "business_ci",
            config: { action: "Pay", policyPageIds: ["pg_cap"] },
          },
          {
            id: "note",
            title: "Note",
            kind: "mutate_workspace",
            config: { target: "memory", operation: "create", input: { note: "before pay" } },
          },
          {
            id: "pay",
            title: "Pay",
            kind: "connector_action",
            config: {
              service: "slack",
              action: "post",
              effect: "K2",
              input: {
                amount,
                f1: { fromInput: "big" },
                f2: { fromInput: "big" },
                f3: { fromInput: "big" },
                f4: { fromInput: "big" },
                f5: { fromInput: "big" },
              },
            },
          },
        ],
        edges: [
          { from: "ci", to: "note" },
          { from: "note", to: "pay" },
        ],
      });
    const oversized = simulateProcess({
      spec: makeSpec(10),
      input: { big },
      policies: [policy],
      allowedServices: ["slack"],
    });
    expect(oversized.status).toBe("failed");
    expect(oversized.steps.find((s) => s.stepId === "ci")?.outcome).toBe("gap_evidence");
    expect(oversized.wouldDo).toEqual([]);

    const blocked = simulateProcess({
      spec: makeSpec(500),
      input: { big },
      policies: [policy],
      allowedServices: ["slack"],
    });
    expect(blocked.status).toBe("failed");
    expect(blocked.steps.find((s) => s.stepId === "ci")?.outcome).toBe("blocked");
    expect(blocked.wouldDo).toEqual([]);
  });

  test("version 1 specs preserve literal payloads with fromInput keys in simulation", () => {
    const legacyInput = {
      metadata: { fromInput: "region", label: "old" },
      exact: { fromInput: "region" },
    };
    const spec = valid({
      version: 1,
      name: "Legacy v1",
      triggers: [{ kind: "manual" }],
      entry: "act",
      steps: [
        {
          id: "act",
          title: "Act",
          kind: "connector_action",
          config: { service: "slack", action: "post", effect: "K2", input: legacyInput },
        },
      ],
      edges: [],
    });
    const sim = simulateProcess({ spec, input: { region: "north" }, allowedServices: ["slack"] });
    expect(sim.status).toBe("succeeded");
    const { body } = (sim.output.act as { preview: { body: string } }).preview;
    expect(JSON.parse(body.slice(body.indexOf("Input: ") + "Input: ".length))).toEqual(legacyInput);
  });
});
