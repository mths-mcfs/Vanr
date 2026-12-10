import { describe, expect, test } from "bun:test";
import {
  applyCodeEditToSpec,
  applyDocEditToSpec,
  applyFlowEditToSpec,
  type FlowGraph,
  MAX_CHECK_ENV,
  MAX_RUNNER_WRITE_FILES,
  type ProcessSpec,
  type ProcessSpecIssueCode,
  RUNNER_WRITE_ACTION,
  runnerOfService,
  SECTOR_WORKER_TOOLS,
  specToCodeStub,
  specToDocOutline,
  specToFlowGraph,
  validateProcessSpec,
} from "./process-spec";
import { opArgs, VALIDATE_RUN_MAX_SECONDS } from "./runner-protocol";

const video: ProcessSpec = {
  version: 1,
  name: "Edit and publish a class video",
  description: "From raw footage to the published lesson",
  triggers: [{ kind: "event", event: "drive.file_uploaded", match: { folder: "raw" } }, { kind: "manual" }],
  entry: "footage",
  steps: [
    {
      id: "footage",
      kind: "wait_event",
      title: "Raw footage arrives",
      config: { event: "drive.file_uploaded", timeoutMs: 7 * 24 * 3600_000 },
      ui: { x: 0, y: 0 },
    },
    {
      id: "rough_cut",
      kind: "agent_task",
      title: "Rough cut",
      config: { instructions: "Cut pauses and retakes" },
      context: { steps: ["footage"], wikiPages: ["style-guide"] },
      model: { model: "claude-sonnet-5-5", effort: "medium" },
      caps: { maxCostCents: 300, timeoutMs: 3600_000 },
      ui: { x: 240, y: 0 },
    },
    {
      id: "teacher_review",
      kind: "wait_decision",
      title: "Teacher approves the cut",
      config: { question: "Is the cut ready?", timeoutMs: 3 * 24 * 3600_000 },
      ui: { x: 480, y: 0 },
    },
    {
      id: "render",
      kind: "deterministic_code",
      title: "Render HLS",
      config: { source: "return render(input.rough_cut)" },
      context: { steps: ["rough_cut"] },
    },
    {
      id: "publish",
      kind: "connector_action",
      title: "Publish the lesson",
      config: { service: "r2", action: "upload", effect: "K2", input: { bucket: "lessons" } },
      ui: { x: 960, y: 0 },
    },
  ],
  edges: [
    { from: "footage", to: "rough_cut" },
    { from: "rough_cut", to: "teacher_review" },
    { from: "teacher_review", to: "render", when: "approved" },
    { from: "render", to: "publish" },
  ],
  caps: { maxCostCents: 1000, timeoutMs: 30 * 24 * 3600_000 },
};

const discount: ProcessSpec = {
  version: 1,
  name: "Commercial discount",
  triggers: [{ kind: "routine" }],
  entry: "load_order",
  steps: [
    { id: "load_order", kind: "query_base", title: "Load the order", config: { baseId: "orders", limit: 1 } },
    {
      id: "margin",
      kind: "deterministic_code",
      title: "Margin after discount",
      config: { source: "return { margin_pct: 1 - cost / (price * (1 - discount)) }" },
      context: { steps: ["load_order"] },
    },
    {
      id: "ci",
      kind: "business_ci",
      title: "Check the discount policy",
      config: { action: "Grant the discount", policyPageIds: ["discount-policy"] },
      context: { steps: ["margin"], bases: ["orders"] },
    },
    {
      id: "apply",
      kind: "mutate_workspace",
      title: "Apply the discount",
      config: { target: "base_row", operation: "update", input: { field: "discount" } },
    },
    {
      id: "escalate",
      kind: "debate_check",
      title: "Sales and finance weigh in",
      config: { question: "Should we grant it anyway?", sectorIds: ["sales", "finance"] },
    },
  ],
  edges: [
    { from: "load_order", to: "margin" },
    { from: "margin", to: "ci" },
    { from: "ci", to: "apply", when: "approved" },
    { from: "ci", to: "escalate", when: "blocked" },
  ],
};

const codes = (input: unknown): ProcessSpecIssueCode[] => {
  const r = validateProcessSpec(input);
  return r.ok ? [] : r.issues.map((i) => i.code);
};

describe("process spec validation", () => {
  test("the video and discount processes are valid as written", () => {
    for (const spec of [video, discount]) expect(validateProcessSpec(spec)).toEqual({ ok: true, spec });
  });

  test("a cycle is rejected with its path", () => {
    const r = validateProcessSpec({ ...video, edges: [...video.edges, { from: "render", to: "rough_cut" }] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({
      code: "cycle",
      stepIds: ["rough_cut", "teacher_review", "render", "rough_cut"],
    });
  });

  test("a step off the entry's paths is unreachable, and an entry with an incoming edge is refused", () => {
    const orphan = { id: "orphan", kind: "wait_duration", title: "Wait", config: { durationMs: 1000 } };
    const r = validateProcessSpec({ ...discount, steps: [...discount.steps, orphan] });
    expect(r.ok ? [] : r.issues).toEqual([
      { code: "unreachable", message: "Steps not reachable from the entry: orphan", stepIds: ["orphan"] },
    ]);
    expect(codes({ ...discount, entry: "margin" })).toEqual(["entry_has_incoming", "unreachable"]);
    expect(codes({ ...discount, entry: undefined })).toEqual(["entry_missing"]);
    expect(codes({ ...discount, entry: "gone" })).toEqual(["entry_missing"]);
  });

  test("ids and edges must be unique, known and not self-referencing", () => {
    const first = discount.steps[0];
    expect(codes({ ...discount, steps: [...discount.steps, first] })).toContain("duplicate_step_id");
    expect(
      codes({ ...discount, edges: [...discount.edges, { from: "ci", to: "apply", when: "approved" }] }),
    ).toEqual(["duplicate_edge"]);
    expect(codes({ ...discount, edges: [...discount.edges, { from: "ci", to: "ci" }] })).toEqual([
      "self_loop",
    ]);
    expect(codes({ ...discount, edges: [...discount.edges, { from: "ci", to: "ghost" }] })).toEqual([
      "unknown_step",
    ]);
    expect(codes({ ...discount, steps: [], edges: [], entry: undefined })).toEqual(["empty"]);
  });

  test("a step reads context only from steps upstream of it, within the process caps", () => {
    const steps = discount.steps.map((s) =>
      s.id === "margin" ? { ...s, context: { steps: ["apply"] } } : s,
    );
    expect(codes({ ...discount, steps })).toEqual(["context_not_upstream"]);
    const greedy = video.steps.map((s) =>
      s.id === "rough_cut" ? { ...s, caps: { maxCostCents: 5000 } } : s,
    );
    expect(codes({ ...video, steps: greedy })).toEqual(["cap_exceeds_process"]);
    const retries = video.steps.map((s) => (s.id === "render" ? { ...s, caps: { maxAttempts: 5 } } : s));
    expect(codes({ ...video, steps: retries, caps: { maxAttempts: 3 } })).toEqual(["cap_exceeds_process"]);
    expect(codes({ ...video, steps: retries, caps: { maxAttempts: 5 } })).toEqual([]);
  });

  test("the shape is strict: unknown keys, step kinds and wait timeouts are refused", () => {
    expect(codes({ ...discount, owner: "me" })).toEqual(["schema"]);
    const bad = { id: "x", kind: "teleport", title: "X", config: {} };
    expect(codes({ ...discount, steps: [...discount.steps, bad] })).toEqual(["schema"]);
    const noTimeout = { id: "w", kind: "wait_event", title: "W", config: { event: "issue.created" } };
    expect(codes({ ...discount, steps: [...discount.steps, noTimeout] })).toEqual(["schema"]);
    expect(codes({ ...discount, version: 2 })).toEqual(["schema"]);
  });

  test("connector and workspace payloads hold only JSON values", () => {
    const withInput = (input: unknown) =>
      discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s));
    for (const bad of [{ at: new Date(0) }, { n: 1n }, { n: Number.NaN }, { n: [Infinity] }, { f: () => 1 }])
      expect(codes({ ...discount, steps: withInput(bad) })).toContain("schema");
    expect(codes({ ...discount, steps: withInput({ a: [1, "b", null, { c: true }] }) })).toEqual([]);
  });

  test("a payload with a cycle or too deep is a schema issue; a shared object is fine", () => {
    const withInput = (input: unknown) => ({
      ...discount,
      steps: discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
    });
    const loop: Record<string, unknown> = {};
    loop.next = loop;
    expect(codes(withInput({ loop }))).toEqual(["schema"]);
    expect(codes(withInput(loop))).toEqual(["schema"]);
    const shared = { a: 1 };
    expect(codes(withInput({ x: shared, y: [shared, { z: shared }] }))).toEqual([]);
    const nested = `${"[".repeat(7500)}0${"]".repeat(7500)}`;
    const deep = JSON.parse(nested);
    expect(codes(withInput({ deep }))).toEqual(["schema"]);
    const stub = specToCodeStub(discount).replace('"field": "discount"', `"field": ${nested}`);
    expect(applyCodeEditToSpec(discount, stub)).toEqual({
      spec: discount,
      issues: [expect.objectContaining({ code: "schema" })],
    });
    const bare = specToCodeStub(discount).replace(
      /export default [\s\S]* satisfies/,
      `export default ${nested} satisfies`,
    );
    expect(applyCodeEditToSpec(discount, bare)).toEqual({
      spec: discount,
      issues: [expect.objectContaining({ code: "schema" })],
    });
  });

  test("a payload array with a hole is a schema issue, at any depth", () => {
    const withInput = (input: unknown) => ({
      ...discount,
      steps: discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
    });
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test.
    for (const holey of [Array(1), [, 1], { a: [{ b: [1, , 2] }] }])
      expect(codes(withInput({ holey }))).toEqual(["schema"]);
  });

  test("an accepted spec owns its payloads: editing the source afterwards does not change it", () => {
    const shared = { status: "ready" };
    const input = { left: shared, right: [shared] };
    const apply = discount.steps.find((s) => s.id === "apply");
    if (apply?.kind !== "mutate_workspace") throw new Error("missing apply step");
    const step = { ...apply, config: { ...apply.config, input } };
    const validated = validateProcessSpec({ ...discount, entry: "apply", steps: [step], edges: [] });
    const flowed = applyFlowEditToSpec(discount, { nodes: [{ id: "apply", entry: true, step }], edges: [] });
    expect(flowed.issues).toEqual([]);
    if (!validated.ok) throw new Error("expected a valid spec");
    shared.status = "changed";
    input.right.push({ status: "extra" });
    for (const spec of [validated.spec, flowed.spec])
      expect(spec.steps[0]?.config).toMatchObject({
        input: { left: { status: "ready" }, right: [{ status: "ready" }] },
      });
  });

  /** `input` as the payload of the discount's apply step alone: the payload a validation and a Flow edit accept. */
  const acceptedPayloads = (input: unknown) => {
    const apply = discount.steps.find((s) => s.id === "apply");
    if (apply?.kind !== "mutate_workspace") throw new Error("missing apply step");
    const step = { ...apply, config: { ...apply.config, input } } as FlowGraph["nodes"][number]["step"];
    const validated = validateProcessSpec({ ...discount, entry: "apply", steps: [step], edges: [] });
    const flowed = applyFlowEditToSpec(discount, { nodes: [{ id: "apply", entry: true, step }], edges: [] });
    if (!validated.ok || flowed.issues.length > 0) throw new Error("expected the payload to be accepted");
    return [validated.spec, flowed.spec].map((spec) => {
      const config = spec.steps[0]?.config;
      return config && "input" in config ? config.input : undefined;
    });
  };

  test("a payload array is read by index: a shadowed `keys` is fine, and a hole stops the walk at once", () => {
    const array = Object.defineProperty([1, 2], "keys", { value: null });
    expect(acceptedPayloads({ array })).toEqual([{ array: [1, 2] }, { array: [1, 2] }]);
    let reads = 0;
    const huge = new Proxy(Array(2_000_000), {
      get: (target, key) => {
        reads++;
        return Reflect.get(target, key);
      },
    });
    const withInput = (input: unknown) => ({
      ...discount,
      steps: discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
    });
    expect(codes(withInput({ huge }))).toEqual(["schema"]);
    expect(reads).toBeLessThan(10);
  });

  test("a payload object shared many times is copied once, and rejects DAGs whose expanded JSON exceeds the cap", () => {
    const leaf = { amount: 10 };
    let value: object = leaf;
    for (let i = 0; i < 6; i++) value = { left: value, right: value };
    for (const payload of acceptedPayloads({ value })) {
      const seen = new Set<object>();
      const pending: unknown[] = [payload];
      for (let next = pending.pop(); next !== undefined; next = pending.pop())
        if (typeof next === "object" && next !== null && !seen.has(next)) {
          seen.add(next);
          pending.push(...Object.values(next));
        }
      expect(seen.size).toBe(8);
      leaf.amount = 11;
      expect(JSON.stringify(payload)).not.toContain("11");
    }
    const withInput = (input: unknown) => ({
      ...discount,
      steps: discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
    });
    let huge: object = { amount: 10 };
    for (let i = 0; i < 18; i++) huge = { left: huge, right: huge };
    expect(codes(withInput({ value: huge }))).toEqual(["schema"]);
    const deep = JSON.parse(`${"[".repeat(30)}0${"]".repeat(30)}`);
    expect(acceptedPayloads({ a: deep, b: [[deep]] })).toHaveLength(2);
    expect(codes(withInput({ a: deep, b: [[[deep]]] }))).toEqual(["schema"]);
  });

  test("rejects enumerable symbol keys and invalid top-level key lengths before reading values", () => {
    const withInput = (input: unknown) => ({
      ...discount,
      steps: discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
    });
    const withSymbol = { valid: 1, [Symbol("metadata")]: 2 };
    expect(codes(withInput(withSymbol))).toEqual(["schema"]);
    const flow = specToFlowGraph(discount);
    const flowWithSymbol = applyFlowEditToSpec(discount, {
      ...flow,
      nodes: flow.nodes.map((n) =>
        n.id === "apply" && n.step.kind === "mutate_workspace"
          ? { ...n, step: { ...n.step, config: { ...n.step.config, input: withSymbol } } }
          : n,
      ),
    });
    expect(flowWithSymbol.issues.map((i) => i.code)).toEqual(["schema"]);

    let getterRan = false;
    const badKey = {
      get ""() {
        getterRan = true;
        return 1;
      },
    };
    expect(codes(withInput(badKey))).toEqual(["schema"]);
    expect(getterRan).toBe(false);
  });

  test("a payload keeps a `__proto__` key as a field at every level, through every view", () => {
    const text = '{"__proto__":{"tag":"keep"},"nested":{"__proto__":{"tag":"keep"}}}';
    const input = JSON.parse(text);
    for (const payload of acceptedPayloads(input)) {
      expect(JSON.stringify(payload)).toBe(text);
      expect(Object.getPrototypeOf(payload)).toBe(Object.prototype);
    }
    const match = JSON.parse('{"__proto__":"only-this"}');
    const waitStep = {
      id: "await_hook",
      kind: "wait_event",
      title: "Wait for event",
      config: { event: "order.paid", match, timeoutMs: 3600_000 },
    } as const;
    const spec = {
      ...discount,
      triggers: [{ kind: "event" as const, event: "order.created", match }],
      steps: [
        ...discount.steps.map((s) => (s.id === "apply" ? { ...s, config: { ...s.config, input } } : s)),
        waitStep,
      ],
      edges: [...discount.edges, { from: "apply", to: "await_hook" }],
    };
    const validated = validateProcessSpec(spec);
    if (!validated.ok) throw new Error("expected a valid spec");
    const coded = applyCodeEditToSpec(discount, specToCodeStub(validated.spec));
    expect(coded.issues).toEqual([]);
    expect(specToCodeStub(coded.spec)).toBe(specToCodeStub(validated.spec));
    const apply = coded.spec.steps.find((s) => s.id === "apply");
    expect(JSON.stringify(apply?.config && "input" in apply.config ? apply.config.input : null)).toBe(text);
    const trigger = coded.spec.triggers[0];
    expect(JSON.stringify(trigger && "match" in trigger ? trigger.match : null)).toBe(
      '{"__proto__":"only-this"}',
    );
    const waited = coded.spec.steps.find((s) => s.id === "await_hook");
    expect(JSON.stringify(waited?.config && "match" in waited.config ? waited.config.match : null)).toBe(
      '{"__proto__":"only-this"}',
    );
    expect(({} as { tag?: string }).tag).toBeUndefined();
  });

  test("two branches with different labels may join the same step; the same labelled edge twice may not", () => {
    const review = {
      id: "review",
      kind: "wait_decision",
      title: "Ask a person",
      config: { question: "Proceed?", timeoutMs: 3600_000 },
    } as const;
    const edges = [
      ...discount.edges,
      { from: "ci", to: "review", when: "gap_evidence" },
      { from: "ci", to: "review", when: "gap_criterion" },
    ];
    const spec = { ...discount, steps: [...discount.steps, review], edges };
    const r = validateProcessSpec(spec);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(
      specToFlowGraph(r.spec)
        .edges.filter((e) => e.target === "review")
        .map((e) => e.id),
    ).toEqual(["ci->review:gap_criterion", "ci->review:gap_evidence"]);
    expect(specToDocOutline(r.spec).sections.find((s) => s.step.id === "review")?.after).toEqual(["ci"]);
    expect(applyFlowEditToSpec(r.spec, specToFlowGraph(r.spec))).toEqual({ spec: r.spec, issues: [] });
    expect(codes({ ...spec, edges: [...edges, { from: "ci", to: "review", when: "gap_evidence" }] })).toEqual(
      ["duplicate_edge"],
    );
  });

  test("edges come back ordered by their source, then target step", () => {
    const shuffled = { ...discount, edges: [...discount.edges].reverse() };
    const r = validateProcessSpec(shuffled);
    expect(r.ok && r.spec.edges).toEqual(discount.edges);
  });
});

describe("process spec views", () => {
  test("spec -> flow -> spec, spec -> document -> spec and spec -> code -> spec give the same spec", () => {
    for (const spec of [video, discount]) {
      expect(applyFlowEditToSpec(spec, specToFlowGraph(spec))).toEqual({ spec, issues: [] });
      expect(applyDocEditToSpec(spec, specToDocOutline(spec))).toEqual({ spec, issues: [] });
      expect(applyCodeEditToSpec(spec, specToCodeStub(spec))).toEqual({ spec, issues: [] });
    }
  });

  test("moving a node on the canvas updates only its position, which survives the document and the code", () => {
    const graph = specToFlowGraph(video);
    const moved: FlowGraph = {
      ...graph,
      nodes: graph.nodes.map((n) => (n.id === "render" ? { ...n, position: { x: 720, y: 80 } } : n)),
    };
    const { spec, issues } = applyFlowEditToSpec(video, moved);
    expect(issues).toEqual([]);
    const render = spec.steps.find((s) => s.id === "render");
    expect(render).toEqual({ ...video.steps[3], ui: { x: 720, y: 80 } } as typeof render);
    expect(spec.steps.find((s) => s.id === "rough_cut")).toEqual(video.steps[1]);
    const viaDoc = applyDocEditToSpec(spec, specToDocOutline(spec)).spec;
    expect(applyCodeEditToSpec(viaDoc, specToCodeStub(viaDoc))).toEqual({ spec, issues: [] });
  });

  test("the flow graph marks the entry, carries positions and labels branches", () => {
    const graph = specToFlowGraph(discount);
    expect(graph.nodes.filter((n) => n.entry).map((n) => n.id)).toEqual(["load_order"]);
    expect(graph.nodes.every((n) => n.position === undefined)).toBe(true);
    expect(graph.edges.find((e) => e.source === "ci" && e.target === "escalate")).toEqual({
      id: "ci->escalate:blocked",
      source: "ci",
      target: "escalate",
      label: "blocked",
    });
  });

  test("an empty draft takes its first step from the canvas, which becomes the entry", () => {
    const draft: ProcessSpec = {
      version: 1,
      name: "New",
      triggers: [{ kind: "manual" }],
      steps: [],
      edges: [],
    };
    const empty = { spec: draft, issues: [expect.objectContaining({ code: "empty" })] };
    expect(applyFlowEditToSpec(draft, specToFlowGraph(draft))).toEqual(empty);
    expect(applyDocEditToSpec(draft, specToDocOutline(draft))).toEqual(empty);
    expect(applyCodeEditToSpec(draft, specToCodeStub(draft))).toEqual(empty);
    const first = {
      id: "start",
      kind: "agent_task",
      title: "Start",
      config: { instructions: "Begin" },
    } as const;
    const { spec, issues } = applyFlowEditToSpec(draft, {
      nodes: [{ id: "start", position: { x: 10, y: 20 }, entry: false, step: first }],
      edges: [],
    });
    expect(issues).toEqual([]);
    expect(spec).toEqual({ ...draft, entry: "start", steps: [{ ...first, ui: { x: 10, y: 20 } }] });
  });

  test("deleting the entry step moves the entry to the only remaining root and flags reads of it", () => {
    const graph = specToFlowGraph(discount);
    const { spec, issues } = applyFlowEditToSpec(discount, {
      nodes: graph.nodes.filter((n) => n.id !== "load_order"),
      edges: graph.edges.filter((e) => e.source !== "load_order"),
    });
    expect(spec.entry).toBe("margin");
    expect(issues.map((i) => [i.code, i.stepIds])).toEqual([["context_not_upstream", ["margin"]]]);
  });

  test("a flow edit that closes a cycle comes back as a draft with the issue", () => {
    const graph = specToFlowGraph(discount);
    const { spec, issues } = applyFlowEditToSpec(discount, {
      ...graph,
      edges: [...graph.edges, { id: "apply->margin", source: "apply", target: "margin" }],
    });
    expect(issues.map((i) => i.code)).toEqual(["cycle"]);
    expect(spec.edges).toHaveLength(discount.edges.length + 1);
  });

  test("the document lists each step with its level and neighbours", () => {
    const doc = specToDocOutline(discount);
    expect(doc.sections.map((s) => [s.step.id, s.level, s.after, s.next])).toEqual([
      ["load_order", 0, [], [{ to: "margin" }]],
      ["margin", 1, ["load_order"], [{ to: "ci" }]],
      [
        "ci",
        2,
        ["margin"],
        [
          { to: "apply", when: "approved" },
          { to: "escalate", when: "blocked" },
        ],
      ],
      ["apply", 3, ["ci"], []],
      ["escalate", 3, ["ci"], []],
    ]);
  });

  test("a code stub is read as data: a changed frame or a non-JSON body keeps the base spec", () => {
    const code = specToCodeStub(discount);
    const refused = { spec: discount, issues: [expect.objectContaining({ code: "schema" })] };
    const edit = (text: string) => applyCodeEditToSpec(discount, text);
    expect(edit(code.replace("export default ", "export default (globalThis.x = 1), "))).toEqual(refused);
    expect(edit(`${code}\nconsole.log(1);`)).toEqual(refused);
    expect(edit(code.replace('"version": 1', "version: 1"))).toEqual(refused);
  });

  test("a code edit with graph issues comes back as the edited draft", () => {
    const cyclic = { ...discount, edges: [...discount.edges, { from: "apply", to: "margin" }] };
    const { spec, issues } = applyCodeEditToSpec(discount, specToCodeStub(cyclic));
    expect(spec).toEqual(cyclic);
    expect(issues.map((i) => i.code)).toEqual(["cycle"]);
  });
});

describe("runner checks and staged writes", () => {
  const check = {
    name: "lint",
    runnerId: "rnr_1",
    folder: "/srv/app",
    argv: ["bun", "run", "lint"],
    assertions: [{ kind: "exit_code", equals: 0 }],
    timeoutSeconds: 120,
  };
  const withCi = (config: Record<string, unknown>) =>
    discount.steps.map((s) => (s.id === "ci" ? { ...s, config: { ...s.config, ...config } } : s));
  const write = (config: Record<string, unknown>) => ({
    ...discount,
    steps: [
      ...discount.steps,
      {
        id: "edit",
        kind: "connector_action",
        title: "Edit the price file",
        config: { effect: "K2", ...config },
      },
    ],
    edges: [...discount.edges, { from: "apply", to: "edit" }],
  });
  const files = [{ path: "prices.json", content: "{}" }];

  test("a business_ci step takes up to ten checks shaped like validate.run's arguments", () => {
    expect(codes({ ...discount, steps: withCi({ checks: [check] }) })).toEqual([]);
    expect(codes({ ...discount, steps: withCi({ checks: [] }) })).toEqual([]);
    // Every accepted check is a valid validate.run request for its folder.
    const parsed = validateProcessSpec({ ...discount, steps: withCi({ checks: [check] }) });
    const ci = parsed.ok ? parsed.spec.steps.find((s) => s.kind === "business_ci") : null;
    const c = ci?.kind === "business_ci" ? ci.config.checks?.[0] : undefined;
    if (!c) throw new Error("no check");
    const args = { argv: c.argv, path: c.folder, assertions: c.assertions, timeoutSeconds: c.timeoutSeconds };
    expect(opArgs["validate.run"].safeParse(args).success).toBe(true);
    const env = Object.fromEntries(Array.from({ length: MAX_CHECK_ENV }, (_, i) => [`_V${i}`, "x"]));
    expect(codes({ ...discount, steps: withCi({ checks: [{ ...check, env }] }) })).toEqual([]);
    expect(opArgs["validate.run"].safeParse({ ...args, env }).success).toBe(true);
  });

  test("a check out of validate.run's bounds or shape is a schema issue", () => {
    for (const bad of [
      { ...check, argv: [] },
      { ...check, argv: [""] },
      { ...check, timeoutSeconds: VALIDATE_RUN_MAX_SECONDS + 1 },
      { ...check, timeoutSeconds: 0 },
      { ...check, folder: "" },
      { ...check, name: " " },
      { ...check, runnerId: "" },
      { ...check, assertions: [{ kind: "exit_code", equals: 1.5 }] },
      { ...check, assertions: [{ kind: "network_used" }] },
      { ...check, shell: "bash" },
      { argv: ["true"] },
      { ...check, env: { "": "x" } },
      { ...check, env: { "1ST": "x" } },
      { ...check, env: { "A-B": "x" } },
      {
        ...check,
        env: Object.fromEntries(Array.from({ length: MAX_CHECK_ENV + 1 }, (_, i) => [`V${i}`, "x"])),
      },
    ])
      expect([...new Set(codes({ ...discount, steps: withCi({ checks: [bad] }) }))]).toEqual(["schema"]);
    const many = Array.from({ length: 11 }, (_, i) => ({ ...check, name: `c${i}` }));
    expect(codes({ ...discount, steps: withCi({ checks: many }) })).toEqual(["schema"]);
  });

  test("a runner service names its runner; any other service is none", () => {
    expect(runnerOfService("runner:rnr_1")).toBe("rnr_1");
    for (const service of ["runner:", "runner:a/b", "runners:rnr_1", "gmail", "mail:mc_1", "runner:rnr 1"])
      expect(runnerOfService(service)).toBeNull();
  });

  test("a runner step writes files in one folder with `write_files`, nothing else", () => {
    const ok = { service: "runner:rnr_1", action: RUNNER_WRITE_ACTION, input: { folder: "/srv/app", files } };
    expect(codes(write(ok))).toEqual([]);
    expect(
      codes(write({ ...ok, input: { folder: "/srv/app", files: [{ path: "old.txt", content: null }] } })),
    ).toEqual([]);
    for (const bad of [
      { ...ok, action: "exec" },
      { ...ok, input: undefined },
      { ...ok, input: { files } },
      { ...ok, input: { folder: "/srv/app", files: [] } },
      { ...ok, input: { folder: "/srv/app", files: [{ path: "", content: "x" }] } },
      { ...ok, input: { folder: "/srv/app", files: [{ path: "a", content: 1 }] } },
      { ...ok, input: { folder: "/srv/app", files: [...files, ...files] } },
      ...["sub/./a.txt", "./prices.json", "sub//a", "/etc/passwd", "sub/", "../up", "a/../b", "a\0b"].map(
        (path) => ({
          ...ok,
          input: { folder: "/srv/app", files: [{ path, content: "x" }] },
        }),
      ),
      { ...ok, input: { folder: "/srv/app", files, command: "rm -rf /" } },
      {
        ...ok,
        input: {
          folder: "/srv/app",
          files: Array.from({ length: MAX_RUNNER_WRITE_FILES + 1 }, (_, i) => ({
            path: `f${i}`,
            content: "",
          })),
        },
      },
    ])
      expect([...new Set(codes(write(bad)))]).toEqual(["schema"]);
    // Another service keeps its free-form input.
    expect(codes(write({ service: "shop", action: "exec", input: { anything: 1 } }))).toEqual([]);
  });
});

describe("sector worker agent_task and fan_out", () => {
  const orchestrationSpec: ProcessSpec = {
    version: 1,
    name: "Parallel invoice review",
    triggers: [{ kind: "manual" }],
    entry: "fetch",
    steps: [
      { id: "fetch", kind: "query_base", title: "Load invoices", config: { baseId: "inv_base" } },
      {
        id: "triage",
        kind: "agent_task",
        title: "Triage batch",
        config: {
          instructions: "Inspect invoices and policies",
          tools: ["search_wiki", "query_base", "search_precedents"],
          skills: ["invoice-policy"],
          maxTurns: 4,
        },
        context: { steps: ["fetch"] },
      },
      {
        id: "review_each",
        kind: "fan_out",
        title: "Review each invoice",
        config: {
          mode: "map",
          itemsPath: "$.steps.fetch.rows",
          instructions: "Check compliance for this invoice",
          tools: ["read_wiki_page", "connector_read"],
          skills: ["invoice-policy"],
          maxTurns: 3,
          maxConcurrency: 6,
          maxItems: 50,
          onItemError: "continue",
          reduceInstructions: "Summarize findings across all invoices",
        },
        context: { steps: ["fetch", "triage"] },
        ui: { x: 240, y: 120 },
      },
      {
        id: "plan_followups",
        kind: "fan_out",
        title: "Plan follow-up tasks",
        config: {
          mode: "orchestrate",
          instructions: "Decompose follow-up investigations",
          tools: ["search_wiki", "use_skill"],
          maxTurns: 2,
          maxConcurrency: 4,
          maxItems: 10,
          onItemError: "fail_fast",
        },
        context: { steps: ["review_each"] },
      },
    ],
    edges: [
      { from: "fetch", to: "triage" },
      { from: "triage", to: "review_each" },
      { from: "review_each", to: "plan_followups" },
    ],
  };

  test("exports the 6 read-only sector worker tools", () => {
    expect(SECTOR_WORKER_TOOLS).toEqual([
      "search_wiki",
      "read_wiki_page",
      "query_base",
      "search_precedents",
      "use_skill",
      "connector_read",
    ]);
  });

  test("round-trips agent_task worker fields and fan_out (map & orchestrate) through all three views", () => {
    const validated = validateProcessSpec(orchestrationSpec);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(applyFlowEditToSpec(validated.spec, specToFlowGraph(validated.spec))).toEqual({
      spec: validated.spec,
      issues: [],
    });
    expect(applyDocEditToSpec(validated.spec, specToDocOutline(validated.spec))).toEqual({
      spec: validated.spec,
      issues: [],
    });
    expect(applyCodeEditToSpec(validated.spec, specToCodeStub(validated.spec))).toEqual({
      spec: validated.spec,
      issues: [],
    });
  });

  test("validates fan_out mode/itemsPath and bounds, and defaults omitted mode to map", () => {
    const baseSpec = (config: Record<string, unknown>) => ({
      version: 1,
      name: "Fan-out check",
      triggers: [{ kind: "manual" }],
      entry: "f1",
      steps: [{ id: "f1", kind: "fan_out", title: "Fan out", config }],
      edges: [],
    });
    // Default mode is "map", so omitting mode with itemsPath succeeds and parses mode: "map".
    const defaulted = validateProcessSpec(baseSpec({ itemsPath: "$.input.items", instructions: "Do it" }));
    expect(defaulted.ok).toBe(true);
    if (defaulted.ok && defaulted.spec.steps[0]?.kind === "fan_out") {
      expect(defaulted.spec.steps[0].config.mode).toBe("map");
    }
    // Map mode without itemsPath fails validation.
    expect(codes(baseSpec({ mode: "map", instructions: "Do it" }))).toEqual(["schema"]);
    // Orchestrate mode without itemsPath is valid.
    expect(codes(baseSpec({ mode: "orchestrate", instructions: "Split work" }))).toEqual([]);
    // Out-of-bounds configs fail validation.
    for (const bad of [
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxTurns: 0 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxTurns: 9 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxConcurrency: 0 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxConcurrency: 51 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxItems: 0 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", maxItems: 101 },
      { mode: "map", itemsPath: "$.input.items", instructions: "x", tools: ["mutate_workspace"] },
      {
        mode: "map",
        itemsPath: "$.input.items",
        instructions: "x",
        skills: Array.from({ length: 11 }, (_, i) => `s${i}`),
      },
    ]) {
      expect(codes(baseSpec(bad))).toEqual(["schema"]);
    }
  });

  test("validates agent_task worker fields while keeping legacy specs valid", () => {
    const taskSpec = (config: Record<string, unknown>) => ({
      version: 1,
      name: "Agent task check",
      triggers: [{ kind: "manual" }],
      entry: "a1",
      steps: [{ id: "a1", kind: "agent_task", title: "Task", config }],
      edges: [],
    });
    expect(codes(taskSpec({ instructions: "Legacy single-shot" }))).toEqual([]);
    expect(
      codes(taskSpec({ instructions: "With tools", tools: ["search_wiki", "query_base"], maxTurns: 8 })),
    ).toEqual([]);
    expect(codes(taskSpec({ instructions: "Too many turns", maxTurns: 9 }))).toEqual(["schema"]);
    expect(codes(taskSpec({ instructions: "Bad tool", tools: ["connector_action"] }))).toEqual(["schema"]);
    expect(
      codes(
        taskSpec({ instructions: "Too many skills", skills: Array.from({ length: 11 }, (_, i) => `k${i}`) }),
      ),
    ).toEqual(["schema"]);
  });
});
