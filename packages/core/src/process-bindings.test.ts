import { describe, expect, test } from "bun:test";
import type {
  ProcessArtifactKind,
  ProcessCustomerReturn,
  ProcessDeliverableDecl,
  ValueBinding,
} from "@vanr/contract";
import {
  applyCodeEditToSpec,
  applyDocEditToSpec,
  applyFlowEditToSpec,
  BindingResolutionError,
  collectBindings,
  FORBIDDEN_SEGMENTS,
  isBindingCandidate,
  MAX_JSON_DEPTH,
  MAX_PAYLOAD_JSON_CHARS,
  PROCESS_ARTIFACT_KINDS,
  PROCESS_CUSTOMER_RETURN_KINDS,
  PROCESS_SPEC_V2_VERSION,
  PROCESS_SPEC_VERSION,
  type ProcessSpec,
  type ProcessSpecIssueCode,
  parseBindingPath,
  processCustomerReturnSchema,
  processDeliverableSchema,
  processDeliverablesSchema,
  resolveCustomerReturn,
  resolveInputBindings,
  specToCodeStub,
  specToDocOutline,
  specToFlowGraph,
  validateProcessSpec,
  validateSpecBindings,
  valueBindingSchema,
} from "./process-spec.ts";

const baseV2 = (overrides: Record<string, unknown> = {}) => ({
  version: PROCESS_SPEC_V2_VERSION,
  name: "Refund request",
  description: "Handles customer refunds from Desk",
  triggers: [{ kind: "desk" }],
  entry: "triage",
  steps: [
    {
      id: "triage",
      kind: "agent_task",
      title: "Triage request",
      config: { instructions: "Classify the refund request" },
    },
    {
      id: "record",
      kind: "mutate_workspace",
      title: "Record refund row",
      context: { steps: ["triage"] },
      config: {
        target: "base_row",
        operation: "create",
        input: {
          orderId: { fromInput: "order.id" },
          amount: { fromStep: "triage", path: "quote.amount", default: 0 },
          notes: [{ fromStep: "triage", path: "summary", default: "none" }],
          staticObj: { path: "receipt.txt", content: "ok" },
        },
      },
    },
    {
      id: "notify",
      kind: "connector_action",
      title: "Notify billing",
      context: { steps: ["triage", "record"] },
      config: {
        service: "slack",
        action: "post_message",
        effect: "K1",
        input: {
          channel: { fromInput: "channel", default: "billing" },
          rowId: { fromStep: "record", path: "id" },
        },
      },
    },
  ],
  edges: [
    { from: "triage", to: "record" },
    { from: "record", to: "notify" },
  ],
  deliverables: [
    {
      key: "refund_log",
      kind: "base_row",
      title: "Refund log entry",
      description: "Row tracking the refund",
      destinationId: "base_refunds",
      required: true,
    },
    {
      key: "ticket_note",
      kind: "wiki_page",
      title: "Internal note",
      destinationId: null,
      required: false,
    },
  ],
  customerReturn: {
    kind: "reply",
    text: { fromStep: "triage", path: "replyText", default: "We are reviewing your refund." },
  },
  ...overrides,
});

const issueCodes = (input: unknown): ProcessSpecIssueCode[] => {
  const result = validateProcessSpec(input);
  return result.ok ? [] : result.issues.map((i) => i.code);
};

describe("contract SSOT and version acceptance", () => {
  test("re-exports contract constants and enforces bidirectional type compatibility", () => {
    expect(PROCESS_SPEC_VERSION).toBe(1);
    expect(PROCESS_SPEC_V2_VERSION).toBe(2);
    expect(PROCESS_ARTIFACT_KINDS).toEqual([
      "wiki_page",
      "base_row",
      "file",
      "issue",
      "decision",
      "external",
    ]);
    expect(PROCESS_CUSTOMER_RETURN_KINDS).toEqual(["none", "reply", "handoff"]);
    expect([...FORBIDDEN_SEGMENTS]).toEqual(["__proto__", "constructor", "prototype"]);

    const toContractBinding = (v: typeof valueBindingSchema._output): ValueBinding => v;
    const fromContractBinding = (v: ValueBinding): typeof valueBindingSchema._output => v;
    const toContractDeliv = (v: typeof processDeliverableSchema._output): ProcessDeliverableDecl => v;
    const fromContractDeliv = (v: ProcessDeliverableDecl): typeof processDeliverableSchema._output => v;
    const toContractReturn = (v: typeof processCustomerReturnSchema._output): ProcessCustomerReturn => v;
    const fromContractReturn = (v: ProcessCustomerReturn): typeof processCustomerReturnSchema._output => v;

    expect(toContractBinding(fromContractBinding({ fromInput: "a" }))).toEqual({ fromInput: "a" });
    expect(
      toContractDeliv(fromContractDeliv({ key: "k", kind: "wiki_page" as ProcessArtifactKind, title: "T" })),
    ).toEqual({ key: "k", kind: "wiki_page", title: "T" });
    expect(toContractReturn(fromContractReturn({ kind: "none" }))).toEqual({ kind: "none" });
  });

  test("accepts version 1 and 2 and rejects version 3", () => {
    expect(issueCodes({ ...baseV2(), version: 1 })).toEqual([]);
    expect(issueCodes({ ...baseV2(), version: 2 })).toEqual([]);
    expect(issueCodes({ ...baseV2(), version: 3 })).toEqual(["schema"]);
    expect(issueCodes({ ...baseV2(), version: 0 })).toEqual(["schema"]);
  });
});

describe("parseBindingPath and isBindingCandidate", () => {
  test("accepts valid dot-separated paths and rejects empty, overlong, malformed or forbidden segments", () => {
    expect(parseBindingPath("a")).toEqual(["a"]);
    expect(parseBindingPath("order.items.0.id_1-x")).toEqual(["order", "items", "0", "id_1-x"]);
    expect(parseBindingPath("a".repeat(64))).toEqual(["a".repeat(64)]);
    expect(parseBindingPath(Array.from({ length: 32 }, (_, i) => `s${i}`).join("."))).toHaveLength(32);

    for (const bad of [
      "",
      ".a",
      "a.",
      "a..b",
      "a b",
      "a[0]",
      "$.input.a",
      "a".repeat(65),
      "a".repeat(201),
      Array.from({ length: 33 }, (_, i) => `s${i}`).join("."),
      "__proto__",
      "a.__proto__.b",
      "a.__proto__",
      "constructor",
      "a.constructor.b",
      "a.constructor",
      "prototype",
      "a.prototype.b",
      "a.prototype",
    ]) {
      expect(parseBindingPath(bad)).toBeNull();
    }
  });

  test("detects binding candidates strictly without flagging ordinary objects", () => {
    expect(isBindingCandidate({ fromInput: "a" })).toBe(true);
    expect(isBindingCandidate({ fromStep: "s1", path: "a" })).toBe(true);
    expect(isBindingCandidate({ fromInput: undefined })).toBe(true);
    expect(isBindingCandidate(Object.assign(Object.create(null), { fromStep: "s1" }))).toBe(true);
    expect(isBindingCandidate({ path: "a.txt", content: "hi" })).toBe(false);
    expect(isBindingCandidate({ default: 1 })).toBe(false);
    expect(isBindingCandidate(null)).toBe(false);
    expect(isBindingCandidate([{ fromInput: "a" }])).toBe(false);
    expect(isBindingCandidate({ fromInput: "a", [Symbol("s")]: 1 })).toBe(false);
  });
});

describe("valueBindingSchema", () => {
  test("validates mutual exclusivity, strict keys, forbidden segments and default normalization", () => {
    expect(valueBindingSchema.parse({ fromInput: "order.id" })).toEqual({ fromInput: "order.id" });
    expect(valueBindingSchema.parse({ fromStep: "s1", path: "out.0" })).toEqual({
      fromStep: "s1",
      path: "out.0",
    });

    const omitted = valueBindingSchema.parse({ fromInput: "order.id", default: undefined });
    expect(omitted).toEqual({ fromInput: "order.id" });
    expect(Object.hasOwn(omitted, "default")).toBe(false);

    for (const def of [null, false, 0, "", [], {}]) {
      const parsed = valueBindingSchema.parse({ fromInput: "x", default: def });
      expect(parsed).toEqual({ fromInput: "x", default: def });
      expect(Object.hasOwn(parsed, "default")).toBe(true);
    }

    const protoKeyed = JSON.parse('{"fromInput":"a","__proto__":{"polluted":true}}');
    for (const bad of [
      { fromInput: "a", fromStep: "s1", path: "x" },
      { fromInput: "a", path: "b" },
      { fromStep: "s1" },
      { fromInput: "a", extra: 1 },
      { fromStep: "s1", path: "x", extra: 1 },
      { fromStep: "BAD_ID", path: "x" },
      { fromInput: "__proto__.x" },
      { fromInput: "a.constructor.b" },
      { fromInput: "a.prototype" },
      { fromStep: "s1", path: "__proto__" },
      { fromStep: "s1", path: "a.constructor" },
      { fromStep: "s1", path: "a.prototype.x" },
      { fromInput: "a", default: { fromInput: "nested" } },
      { fromInput: "a", default: { arr: [{ fromStep: "s1", path: "x" }] } },
      { fromInput: "a", default: Number.NaN },
      { path: "a.txt", content: "hi" },
      protoKeyed,
      "plain",
    ]) {
      expect(valueBindingSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("rejects malformed binding candidates inside mutate_workspace and connector_action inputs with exact paths", () => {
    const withStepInput = (input: unknown) =>
      baseV2({
        steps: [
          {
            id: "triage",
            kind: "mutate_workspace",
            title: "Mutate",
            config: { target: "base_row", operation: "create", input },
          },
        ],
        edges: [],
        customerReturn: { kind: "none" },
      });

    const badNested = withStepInput({ items: [{ ok: { fromInput: "a", path: "illegal" } }] });
    const result = validateProcessSpec(badNested);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues[0]?.code).toBe("schema");
      expect(result.issues[0]?.path).toEqual(["steps", 0, "config", "input", "items", 0, "ok", "path"]);
    }

    const withNestedDefault = withStepInput({
      x: { fromInput: "a", default: { fromStep: "triage", path: "b" } },
    });
    expect(issueCodes(withNestedDefault)).toEqual(["schema"]);

    const rootBad = withStepInput({ fromInput: "payload", extra: true });
    expect(issueCodes(rootBad)).toEqual(["schema"]);

    const rootGood = withStepInput({ fromInput: "payload" });
    expect(issueCodes(rootGood)).toEqual([]);

    const runnerWithBinding = baseV2({
      steps: [
        {
          id: "triage",
          kind: "connector_action",
          title: "Write file",
          config: {
            service: "runner:rnr_1",
            action: "write_files",
            effect: "K2",
            input: { folder: { fromInput: "dir" }, files: [{ path: "a.txt", content: "hi" }] },
          },
        },
      ],
      edges: [],
      customerReturn: { kind: "none" },
    });
    expect(issueCodes(runnerWithBinding)).toEqual(["schema"]);
  });

  test("preserves binding default cycle rejection and rejects agent_task.agentId", () => {
    const cyclic: Record<string, unknown> = { fromInput: "a" };
    cyclic.default = cyclic;
    expect(valueBindingSchema.safeParse(cyclic).success).toBe(false);

    const withAgentId = baseV2({
      steps: [
        {
          id: "triage",
          kind: "agent_task",
          title: "Triage",
          config: { instructions: "Run", agentId: "agt_1" },
        },
      ],
      edges: [],
      customerReturn: { kind: "none" },
    });
    expect(issueCodes(withAgentId)).toEqual(["schema"]);
  });
});

describe("deliverables and customerReturn schemas", () => {
  test("validates deliverables with none and all artifact kinds, rejecting duplicates and invalid fields", () => {
    expect(processDeliverablesSchema.parse("none")).toBe("none");
    const allKinds = PROCESS_ARTIFACT_KINDS.map((kind, i) => ({
      key: `item_${i}`,
      kind,
      title: `Deliverable ${kind}`,
    }));
    expect(processDeliverablesSchema.parse(allKinds)).toHaveLength(PROCESS_ARTIFACT_KINDS.length);

    expect(
      processDeliverablesSchema.safeParse([
        { key: "dup", kind: "wiki_page", title: "One" },
        { key: "dup", kind: "file", title: "Two" },
      ]).success,
    ).toBe(false);
    expect(processDeliverableSchema.safeParse({ key: "BAD", kind: "wiki_page", title: "One" }).success).toBe(
      false,
    );
    expect(processDeliverableSchema.safeParse({ key: "ok", kind: "wiki_page", title: "   " }).success).toBe(
      false,
    );
    expect(processDeliverableSchema.safeParse({ key: "ok", kind: "unknown", title: "One" }).success).toBe(
      false,
    );
    expect(
      processDeliverablesSchema.safeParse(
        Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, kind: "file", title: `F${i}` })),
      ).success,
    ).toBe(false);
  });

  test("validates customerReturn variants and preserves non-empty whitespace formatting", () => {
    expect(processCustomerReturnSchema.parse({ kind: "none" })).toEqual({ kind: "none" });
    expect(processCustomerReturnSchema.parse({ kind: "none", reason: "  Line 1\nLine 2  " })).toEqual({
      kind: "none",
      reason: "  Line 1\nLine 2  ",
    });
    expect(processCustomerReturnSchema.parse({ kind: "reply", text: "  Hello\n  world  " })).toEqual({
      kind: "reply",
      text: "  Hello\n  world  ",
    });
    expect(
      processCustomerReturnSchema.parse({
        kind: "handoff",
        reason: { fromInput: "reason" },
        summary: { fromStep: "s1", path: "summary", default: "Pending" },
      }),
    ).toEqual({
      kind: "handoff",
      reason: { fromInput: "reason" },
      summary: { fromStep: "s1", path: "summary", default: "Pending" },
    });

    for (const bad of [
      { kind: "none", reason: "" },
      { kind: "none", reason: "   \n\t " },
      { kind: "reply", text: "" },
      { kind: "reply", text: "   " },
      { kind: "reply", text: { fromInput: "__proto__" } },
      { kind: "handoff", reason: "   " },
      { kind: "handoff", reason: "ok", summary: "  " },
      { kind: "handoff", reason: "ok", extra: 1 },
    ]) {
      expect(processCustomerReturnSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("static binding and desk trigger validation", () => {
  test("desk trigger requires customerReturn and accepts none, reply, or handoff", () => {
    const missing = validateProcessSpec(baseV2({ customerReturn: undefined }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.issues).toEqual([
        {
          code: "desk_missing_customer_return",
          message: 'A process with a "desk" trigger must declare customerReturn',
          stepIds: [],
          path: ["customerReturn"],
        },
      ]);
    }
    expect(issueCodes(baseV2({ customerReturn: { kind: "none" } }))).toEqual([]);
    expect(issueCodes(baseV2({ customerReturn: { kind: "reply", text: "Done" } }))).toEqual([]);
    expect(issueCodes(baseV2({ customerReturn: { kind: "handoff", reason: "Needs review" } }))).toEqual([]);
  });

  test("rejects unknown, self, downstream, parallel sibling, and undeclared context.steps bindings", () => {
    const branchSpec = (
      writeInput: Record<string, unknown>,
      contextSteps?: string[],
      extraEdges: { from: string; to: string }[] = [],
    ) => ({
      version: 2,
      name: "Branching check",
      triggers: [{ kind: "manual" }],
      entry: "start",
      steps: [
        { id: "start", kind: "agent_task", title: "Start", config: { instructions: "Begin" } },
        { id: "left", kind: "agent_task", title: "Left", config: { instructions: "Left" } },
        {
          id: "right",
          kind: "mutate_workspace",
          title: "Right",
          ...(contextSteps === undefined ? {} : { context: { steps: contextSteps } }),
          config: { target: "base_row", operation: "create", input: writeInput },
        },
        { id: "after", kind: "agent_task", title: "After", config: { instructions: "After" } },
      ],
      edges: [
        { from: "start", to: "left" },
        { from: "start", to: "right" },
        { from: "right", to: "after" },
        ...extraEdges,
      ],
    });

    const cases: { name: string; spec: unknown; expected: ProcessSpecIssueCode[] }[] = [
      {
        name: "unknown step",
        spec: branchSpec({ x: { fromStep: "ghost", path: "id" } }),
        expected: ["unknown_step"],
      },
      {
        name: "self reference",
        spec: branchSpec({ x: { fromStep: "right", path: "id" } }),
        expected: ["binding_not_upstream"],
      },
      {
        name: "downstream step",
        spec: branchSpec({ x: { fromStep: "after", path: "id" } }),
        expected: ["binding_not_upstream"],
      },
      {
        name: "parallel sibling",
        spec: branchSpec({ x: { fromStep: "left", path: "id" } }),
        expected: ["binding_not_upstream"],
      },
      {
        name: "upstream missing from context.steps",
        spec: branchSpec({ x: { fromStep: "start", path: "id" } }),
        expected: ["binding_missing_context_step"],
      },
      {
        name: "upstream declared in context.steps",
        spec: branchSpec({ x: { fromStep: "start", path: "id" } }, ["start"]),
        expected: [],
      },
    ];

    for (const c of cases) {
      expect(issueCodes(c.spec), c.name).toEqual(c.expected);
    }

    const badReturn = validateProcessSpec(
      baseV2({ customerReturn: { kind: "reply", text: { fromStep: "missing", path: "msg" } } }),
    );
    expect(badReturn.ok).toBe(false);
    if (!badReturn.ok) {
      expect(badReturn.issues).toEqual([
        expect.objectContaining({
          code: "unknown_step",
          stepIds: ["missing"],
          path: ["customerReturn", "text"],
        }),
      ]);
    }

    const badHandoff = validateProcessSpec(
      baseV2({
        customerReturn: {
          kind: "handoff",
          reason: "Escalated",
          summary: { fromStep: "missing", path: "sum" },
        },
      }),
    );
    expect(badHandoff.ok).toBe(false);
    if (!badHandoff.ok) {
      expect(badHandoff.issues[0]).toMatchObject({
        code: "unknown_step",
        stepIds: ["missing"],
        path: ["customerReturn", "summary"],
      });
    }

    const unreachableReturn = validateSpecBindings(
      {
        version: 2,
        triggers: [{ kind: "desk" }],
        steps: [
          { id: "start", kind: "agent_task", config: { instructions: "Start" } },
          { id: "orphan", kind: "agent_task", config: { instructions: "Orphan" } },
        ],
        customerReturn: { kind: "reply", text: { fromStep: "orphan", path: "text" } },
      },
      new Set(["start", "orphan"]),
      new Set(["start"]),
      new Map(),
    );
    expect(unreachableReturn).toEqual([
      expect.objectContaining({
        code: "unknown_step",
        stepIds: ["orphan"],
        path: ["customerReturn", "text"],
      }),
    ]);
  });

  test("collectBindings finds all nested occurrences without descending into defaults", () => {
    const shared = { fromInput: "a", default: { nested: 1 } };
    const found = collectBindings({ first: shared, list: [{ second: shared }] }, ["input"]);
    expect(found).toEqual([
      { binding: shared, path: ["input", "first"] },
      { binding: shared, path: ["input", "list", 0, "second"] },
    ]);
  });

  test("round-trips a full v2 spec through flow, document, and code views", () => {
    const validated = validateProcessSpec(baseV2());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const spec: ProcessSpec = validated.spec;

    expect(applyFlowEditToSpec(spec, specToFlowGraph(spec))).toEqual({ spec, issues: [] });
    expect(applyDocEditToSpec(spec, specToDocOutline(spec))).toEqual({ spec, issues: [] });
    expect(applyCodeEditToSpec(spec, specToCodeStub(spec))).toEqual({ spec, issues: [] });
  });
});

describe("deterministic binding resolver", () => {
  test("resolves nested objects, arrays, fromInput, fromStep, defaults, and preserves falsy values", () => {
    const scope = {
      input: {
        order: { id: "ord_1", items: [{ sku: "A1" }] },
        zero: 0,
        flag: false,
        empty: "",
        nothing: null,
      },
      steps: {
        triage: { amount: 42, zero: 0, flag: false, empty: "", nothing: null },
      },
    };
    const rawInput = {
      id: { fromInput: "order.id" },
      sku: { fromInput: "order.items.0.sku" },
      amount: { fromStep: "triage", path: "amount" },
      fallback: { fromInput: "missing.path", default: { ok: true } },
      fallbackStep: { fromStep: "absent", path: "x", default: null },
      keepZero: { fromInput: "zero", default: 99 },
      keepFalse: { fromInput: "flag", default: true },
      keepEmpty: { fromInput: "empty", default: "nonempty" },
      keepNull: { fromInput: "nothing", default: "nonnull" },
      keepStepZero: { fromStep: "triage", path: "zero", default: 99 },
      keepStepFalse: { fromStep: "triage", path: "flag", default: true },
      keepStepEmpty: { fromStep: "triage", path: "empty", default: "nonempty" },
      keepStepNull: { fromStep: "triage", path: "nothing", default: "nonnull" },
      arr: [{ fromInput: "order.id" }, 7, { nested: { fromStep: "triage", path: "amount" } }],
      literal: { path: "note.txt", content: "hi" },
    };
    const snapshotInput = JSON.stringify(rawInput);
    const snapshotScope = JSON.stringify(scope);

    const resolved = resolveInputBindings(rawInput, scope);
    expect(resolved).toEqual({
      id: "ord_1",
      sku: "A1",
      amount: 42,
      fallback: { ok: true },
      fallbackStep: null,
      keepZero: 0,
      keepFalse: false,
      keepEmpty: "",
      keepNull: null,
      keepStepZero: 0,
      keepStepFalse: false,
      keepStepEmpty: "",
      keepStepNull: null,
      arr: ["ord_1", 7, { nested: 42 }],
      literal: { path: "note.txt", content: "hi" },
    });
    expect(JSON.stringify(rawInput)).toBe(snapshotInput);
    expect(JSON.stringify(scope)).toBe(snapshotScope);

    (resolved.fallback as { ok: boolean }).ok = false;
    expect(rawInput.fallback.default).toEqual({ ok: true });
    expect(resolveInputBindings(undefined, scope)).toEqual({});
  });

  test("blocks prototype traversal, non-canonical array indices, and throws typed errors", () => {
    const scope = {
      input: { user: { name: "Ana" }, list: ["x", "y"] },
      steps: { s1: { val: 1 } },
    };
    const expectCode = (fn: () => unknown, code: BindingResolutionError["code"]) => {
      try {
        fn();
        throw new Error(`Expected BindingResolutionError(${code})`);
      } catch (error) {
        expect(error).toBeInstanceOf(BindingResolutionError);
        expect((error as BindingResolutionError).code).toBe(code);
      }
    };

    expectCode(() => resolveInputBindings({ x: { fromInput: "user.__proto__" } }, scope), "invalid_path");
    expectCode(() => resolveInputBindings({ x: { fromInput: "user.constructor" } }, scope), "invalid_path");
    expectCode(() => resolveInputBindings({ x: { fromInput: "user.prototype" } }, scope), "invalid_path");
    expectCode(() => resolveInputBindings({ x: { fromInput: "user.toString" } }, scope), "missing_value");
    expectCode(() => resolveInputBindings({ x: { fromInput: "list.01" } }, scope), "missing_value");
    expectCode(() => resolveInputBindings({ x: { fromInput: "list.length" } }, scope), "missing_value");
    expectCode(
      () => resolveInputBindings({ x: { fromStep: "constructor", path: "val" } }, scope),
      "invalid_binding",
    );
    expectCode(
      () => resolveInputBindings({ x: { fromStep: "prototype", path: "val" } }, scope),
      "invalid_binding",
    );
    expectCode(
      () => resolveInputBindings({ x: { fromStep: "absent_step", path: "val" } }, scope),
      "missing_value",
    );
    expectCode(() => resolveInputBindings({ x: { fromInput: "a", path: "b" } }, scope), "invalid_binding");
    expectCode(() => resolveInputBindings({ fromInput: "user.name" }, scope), "invalid_root");
    expectCode(() => resolveInputBindings({ fromInput: "list" }, scope), "invalid_root");
    expectCode(() => resolveInputBindings({ fromInput: "absent", default: 123 }, scope), "invalid_root");
    expect(resolveInputBindings({ fromInput: "user" }, scope)).toEqual({ name: "Ana" });
    const protoText = '{"__proto__":{"tag":"keep"}}';
    const protoResolved = resolveInputBindings(JSON.parse(protoText), scope);
    expect(JSON.stringify(protoResolved)).toBe(protoText);
    expect(Object.getPrototypeOf(protoResolved)).toBe(Object.prototype);
    expect(({} as { tag?: string }).tag).toBeUndefined();
  });

  test("enforces MAX_JSON_DEPTH and MAX_PAYLOAD_JSON_CHARS on resolved output", () => {
    let deep: unknown = 0;
    for (let i = 0; i < MAX_JSON_DEPTH; i++) deep = [deep];
    expect(() =>
      resolveInputBindings({ a: { fromInput: "deep" } }, { input: { deep }, steps: {} }),
    ).not.toThrow();
    expect(() =>
      resolveInputBindings({ a: [{ fromInput: "deep" }] }, { input: { deep }, steps: {} }),
    ).toThrow(expect.objectContaining({ code: "depth_exceeded" }));

    const chunk = "a".repeat(Math.floor(MAX_PAYLOAD_JSON_CHARS * 0.6));
    expect(() =>
      resolveInputBindings(
        { first: { fromInput: "chunk" }, second: { fromInput: "chunk" } },
        { input: { chunk }, steps: {} },
      ),
    ).toThrow(expect.objectContaining({ code: "size_exceeded" }));

    expect(
      resolveInputBindings(
        { payload: { fromInput: "untrusted" } },
        { input: { secret: "leaked", untrusted: { fromInput: "secret" } }, steps: {} },
      ),
    ).toEqual({ payload: { fromInput: "secret" } });
  });

  test("resolveCustomerReturn resolves none, reply, and handoff and rejects empty or non-string values", () => {
    const scope = {
      input: { reason: "Needs manager", empty: "   ", count: 42 },
      steps: { reply: { text: "Refund issued", blank: "", summary: "Full details" } },
    };

    expect(resolveCustomerReturn({ kind: "none" }, scope)).toEqual({ kind: "none" });
    expect(resolveCustomerReturn({ kind: "none", reason: "Spam" }, scope)).toEqual({
      kind: "none",
      reason: "Spam",
    });
    expect(resolveCustomerReturn({ kind: "reply", text: "Static reply" }, scope)).toEqual({
      kind: "reply",
      text: "Static reply",
    });
    expect(
      resolveCustomerReturn({ kind: "reply", text: { fromStep: "reply", path: "text" } }, scope),
    ).toEqual({ kind: "reply", text: "Refund issued" });
    expect(
      resolveCustomerReturn(
        { kind: "reply", text: { fromStep: "reply", path: "missing", default: "Fallback" } },
        scope,
      ),
    ).toEqual({ kind: "reply", text: "Fallback" });
    expect(resolveCustomerReturn({ kind: "handoff", reason: { fromInput: "reason" } }, scope)).toEqual({
      kind: "handoff",
      reason: "Needs manager",
    });
    expect(
      resolveCustomerReturn(
        {
          kind: "handoff",
          reason: { fromInput: "reason" },
          summary: { fromStep: "reply", path: "summary" },
        },
        scope,
      ),
    ).toEqual({ kind: "handoff", reason: "Needs manager", summary: "Full details" });

    for (const bad of [
      { kind: "none", reason: "   " },
      { kind: "none", reason: "a".repeat(2001) },
      { kind: "reply", text: { fromInput: "empty" } },
      { kind: "reply", text: { fromInput: "count" } },
      { kind: "reply", text: { fromStep: "reply", path: "blank" } },
      { kind: "reply", text: { fromInput: "overText" } },
      { kind: "reply", text: { fromInput: "absent", default: "a".repeat(8001) } },
      { kind: "handoff", reason: { fromInput: "count" } },
      { kind: "handoff", reason: { fromInput: "overReason" } },
      { kind: "handoff", reason: { fromInput: "absent", default: "a".repeat(2001) } },
      { kind: "handoff", reason: "ok", summary: { fromInput: "empty" } },
      { kind: "handoff", reason: "ok", summary: { fromInput: "overText" } },
      { kind: "handoff", reason: "ok", summary: { fromInput: "absent", default: "a".repeat(8001) } },
    ] satisfies ProcessCustomerReturn[]) {
      expect(() =>
        resolveCustomerReturn(bad, {
          ...scope,
          input: { ...scope.input, overText: "a".repeat(8001), overReason: "a".repeat(2001) },
        }),
      ).toThrow(expect.objectContaining({ code: "invalid_customer_return_value" }));
    }

    const maxScope = {
      input: { exactText: "a".repeat(8000), exactReason: "a".repeat(2000) },
      steps: {},
    };
    expect(resolveCustomerReturn({ kind: "reply", text: { fromInput: "exactText" } }, maxScope)).toEqual({
      kind: "reply",
      text: "a".repeat(8000),
    });
    expect(
      resolveCustomerReturn(
        { kind: "reply", text: { fromInput: "missing", default: "a".repeat(8000) } },
        maxScope,
      ),
    ).toEqual({ kind: "reply", text: "a".repeat(8000) });
    expect(
      resolveCustomerReturn(
        {
          kind: "handoff",
          reason: { fromInput: "exactReason" },
          summary: { fromInput: "exactText" },
        },
        maxScope,
      ),
    ).toEqual({ kind: "handoff", reason: "a".repeat(2000), summary: "a".repeat(8000) });

    for (const badSchema of [
      { kind: "reply", text: { fromInput: "x", default: "a".repeat(8001) } },
      { kind: "reply", text: { fromInput: "x", default: "   " } },
      { kind: "reply", text: { fromInput: "x", default: 123 } },
      { kind: "handoff", reason: { fromInput: "x", default: "a".repeat(2001) } },
      { kind: "handoff", reason: "ok", summary: { fromInput: "x", default: "a".repeat(8001) } },
    ]) {
      expect(processCustomerReturnSchema.safeParse(badSchema).success).toBe(false);
    }

    expect(() =>
      resolveCustomerReturn({ kind: "reply", text: { fromStep: "absent" } as never }, scope),
    ).toThrow();
    expect(() =>
      resolveCustomerReturn({ kind: "reply", text: { fromStep: "reply", path: "absent" } }, scope),
    ).toThrow(expect.objectContaining({ code: "missing_value" }));
  });

  test("version 1 specs preserve literal payloads containing fromInput or fromStep keys", () => {
    const legacy = {
      version: 1,
      name: "Legacy v1 literal keys",
      triggers: [{ kind: "manual" }],
      entry: "act",
      steps: [
        {
          id: "act",
          kind: "connector_action",
          title: "Send legacy payload",
          config: {
            service: "slack",
            action: "post",
            effect: "K2",
            input: {
              metadata: { fromInput: "region", label: "old" },
              nested: { fromInput: "region" },
              ref: { fromStep: "ghost", path: "x" },
            },
          },
        },
      ],
      edges: [],
    };
    const res = validateProcessSpec(legacy);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.spec.steps[0]?.kind === "connector_action" && res.spec.steps[0].config.input).toEqual({
      metadata: { fromInput: "region", label: "old" },
      nested: { fromInput: "region" },
      ref: { fromStep: "ghost", path: "x" },
    });
  });
});
