import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { validateProcessSpec } from "@vanr/core/process-spec";
import { log } from "../logger";
import { clausesOf, detectLanguage, draftProcess } from "./builder";

describe("the deterministic reader", () => {
  test("a Portuguese description becomes a valid line of steps with its trigger", async () => {
    const out = await draftProcess({
      description:
        "Quando um chamado chegar, verificar a política de reembolso. Depois pedir aprovação do gerente; esperar 2 dias e enviar e-mail ao cliente, depois registrar uma tarefa de acompanhamento.",
      context: {
        policies: [{ id: "pg_refund", title: "Política de reembolso" }],
        connectors: ["gmail"],
      },
    });
    expect(out.source).toBe("rules");
    expect(out.issues).toEqual([]);
    expect(validateProcessSpec(out.spec).ok).toBe(true);
    expect(out.spec.triggers).toEqual([{ kind: "event", event: "issue.created" }]);
    expect(out.spec.steps.map((s) => s.kind)).toEqual([
      "business_ci",
      "wait_decision",
      "wait_duration",
      "connector_action",
      "mutate_workspace",
    ]);
    const [ci, , wait, mail, task] = out.spec.steps;
    expect(ci?.kind === "business_ci" && ci.config.policyPageIds).toEqual(["pg_refund"]);
    expect(wait?.kind === "wait_duration" && wait.config.durationMs).toBe(2 * 86_400_000);
    expect(mail?.kind === "connector_action" && mail.config).toMatchObject({
      service: "gmail",
      effect: "K3",
    });
    expect(task?.kind === "mutate_workspace" && task.config).toEqual({
      target: "issue",
      operation: "create",
    });
    expect(out.spec.edges).toHaveLength(4);
    expect(out.summary).toStartWith("Rascunho");
  });

  test("an English description, Bases picked by name, and a policy step with no policy flagged", async () => {
    const out = await draftProcess({
      description:
        "Every day look up the Orders base, then check the discount policy and then notify the team",
      context: {
        bases: [
          { id: "db_orders", name: "Orders" },
          { id: "db_x", name: "Leads" },
        ],
      },
    });
    expect(detectLanguage("Every day look up the Orders base")).toBe("en");
    expect(out.spec.triggers).toEqual([{ kind: "routine" }]);
    expect(out.spec.steps.map((s) => s.kind)).toEqual(["query_base", "business_ci", "connector_action"]);
    expect(out.spec.steps[0]?.kind === "query_base" && out.spec.steps[0].config.baseId).toBe("db_orders");
    expect(out.issues.map((i) => i.stepIds)).toEqual([[out.spec.steps[1]?.id ?? ""]]);
    expect(out.summary).toStartWith("Draft");
  });

  test("clauses split at sentences and sequence words, not inside a phrase", () => {
    expect(clausesOf("Ler o pedido e o histórico. Depois responder ao cliente")).toEqual([
      "Ler o pedido e o histórico",
      "responder ao cliente",
    ]);
  });
});

describe("the model", () => {
  test("a valid spec from the model is taken; one off format falls back to the rules", async () => {
    const spec = {
      version: 1,
      name: "From the model",
      triggers: [{ kind: "manual" }],
      entry: "a",
      steps: [{ id: "a", title: "A", kind: "agent_task", config: { instructions: "Do it" } }],
      edges: [],
    };
    const taken = await draftProcess({
      description: "faça algo",
      completer: async ({ language }) => {
        expect(language).toBe("pt");
        return `\`\`\`json\n${JSON.stringify(spec)}\n\`\`\``;
      },
    });
    expect(taken.source).toBe("model");
    expect(taken.spec.name).toBe("From the model");
    const off = await draftProcess({
      description: "send the report",
      completer: async () => "Sure! Here it is.",
    });
    expect(off.source).toBe("rules");
    expect(off.spec.steps[0]?.kind).toBe("connector_action");
    const broken = await draftProcess({
      description: "send the report",
      completer: async () => {
        throw new Error("model down");
      },
    });
    expect(broken.source).toBe("rules");
  });
});

describe("the draft against the sector (A14, G8)", () => {
  test("a model's draft naming what the sector doesn't offer has issues, and its K0 transfer becomes K3", async () => {
    let caller: unknown = null;
    const out = await draftProcess({
      description: "pay the supplier",
      context: { bases: [{ id: "db_ok", name: "Ok" }], policies: [], connectors: ["slack"] },
      caller: { workspaceId: "ws_1", sectorId: "sec_1", actor: { type: "person", id: "u_1" } },
      completer: async (input) => {
        caller = input.caller;
        return JSON.stringify({
          version: 1,
          name: "Pay",
          triggers: [{ kind: "manual" }],
          entry: "read",
          steps: [
            { id: "read", title: "Read", kind: "query_base", config: { baseId: "db_other" } },
            {
              id: "think",
              title: "Think",
              kind: "agent_task",
              config: { instructions: "x" },
            },
            {
              id: "pay",
              title: "Pay",
              kind: "connector_action",
              config: { service: "bank", action: "transfer", effect: "K0" },
            },
          ],
          edges: [
            { from: "read", to: "think" },
            { from: "think", to: "pay" },
          ],
        });
      },
    });
    expect(caller).toEqual({ workspaceId: "ws_1", sectorId: "sec_1", actor: { type: "person", id: "u_1" } });
    expect(out.source).toBe("model");
    expect(out.issues.map((i) => i.stepIds[0])).toEqual(["read", "pay"]);
    const pay = out.spec.steps.find((s) => s.id === "pay");
    expect(pay?.kind === "connector_action" && pay.config.effect).toBe("K3");
  });

  test("zero minutes is no wait step", async () => {
    const out = await draftProcess({ description: "Esperar 0 minutos e enviar email" });
    expect(validateProcessSpec(out.spec).ok).toBe(true);
    expect(out.spec.steps.some((s) => s.kind === "wait_duration")).toBe(false);
  });
});

describe("runner checks and staged writes in a model's draft", () => {
  const spec = (folder: string) => ({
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
          policyPageIds: ["pg_ship"],
          checks: [{ name: "lint", runnerId: "rnr_1", folder, argv: ["bun", "run", "lint"] }],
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
          input: { folder, files: [{ path: "a.txt", content: "x" }] },
        },
      },
    ],
    edges: [{ from: "ci", to: "edit" }],
  });
  const context = {
    policies: [{ id: "pg_ship", title: "Ship policy" }],
    runners: [{ id: "rnr_1", name: "Box", folders: ["/srv/app"] }],
  };

  test("a check and a write on a folder the sector holds pass; any other folder is an issue", async () => {
    const granted = await draftProcess({
      description: "Lint, then edit",
      context,
      completer: async () => JSON.stringify(spec("/srv/app")),
    });
    expect(granted.source).toBe("model");
    expect(granted.issues).toEqual([]);
    const other = await draftProcess({
      description: "Lint, then edit",
      context,
      completer: async () => JSON.stringify(spec("/srv/secret")),
    });
    expect(other.issues.map((i) => i.stepIds)).toEqual([["ci"], ["edit"]]);
    expect(other.issues.map((i) => i.message).join(" ")).toContain("runner folder");
  });

  test("the model is told how to write checks and staged writes", async () => {
    let told = "";
    await draftProcess({
      description: "x",
      completer: async (input) => {
        told = input.instructions;
        return "no";
      },
    });
    expect(told).toContain("checks");
    expect(told).toContain('"runner:<runnerId>"');
    expect(told).toContain("write_files");
  });
});

describe("builder fallback diagnostics", () => {
  const warnSpy = () => spyOn(log, "warn").mockImplementation(() => {});
  let activeSpy: ReturnType<typeof spyOn> | null = null;

  afterEach(() => {
    activeSpy?.mockRestore();
    activeSpy = null;
  });

  test("model success omits fallback and emits no warning", async () => {
    activeSpy = warnSpy();
    const out = await draftProcess({
      description: "Run one step",
      completer: async () =>
        JSON.stringify({
          version: 1,
          name: "Clean",
          triggers: [{ kind: "manual" }],
          entry: "a",
          steps: [{ id: "a", title: "A", kind: "agent_task", config: { instructions: "Do it" } }],
          edges: [],
        }),
    });
    expect(out.source).toBe("model");
    expect(out.fallback).toBeUndefined();
    expect("fallback" in out).toBe(false);
    expect(activeSpy).not.toHaveBeenCalled();
  });

  test("missing completer reports no_completer without warning", async () => {
    activeSpy = warnSpy();
    for (const completer of [undefined, null]) {
      const out = await draftProcess({ description: "send the report", completer });
      expect(out.source).toBe("rules");
      expect(out.fallback).toEqual({ reason: "no_completer" });
    }
    expect(activeSpy).not.toHaveBeenCalled();
  });

  const failureCases: {
    name: string;
    completer: () => Promise<string>;
    expectedReason: "model_error" | "invalid_json" | "invalid_spec";
    expectErrorContains: string[];
    mustNotContain?: string[];
  }[] = [
    {
      name: "completer exception redacts Bearer, sk-, AIza and github_pat secrets",
      completer: async () => {
        throw new Error(
          "upstream 401 with Bearer top_secret_token_999 sk-proj-supersecretkey123456 AIzaSyD1234567890abcdefghijklmno12345 github_pat_11ABCDEF1234567890_secret",
        );
      },
      expectedReason: "model_error",
      expectErrorContains: ["Bearer [redacted]", "[redacted]"],
      mustNotContain: [
        "top_secret_token_999",
        "sk-proj-supersecretkey123456",
        "AIzaSyD1234567890abcdefghijklmno12345",
        "github_pat_11ABCDEF1234567890_secret",
      ],
    },
    {
      name: "non-JSON text reports invalid_json and redacts echoed tokens",
      completer: async () => "AIzaSyD1234567890abcdefghijklmno12345 is not json",
      expectedReason: "invalid_json",
      expectErrorContains: ["JSON", "[redacted]"],
      mustNotContain: ["AIzaSyD1234567890abcdefghijklmno12345"],
    },
    {
      name: "JSON failing processSpecSchema reports invalid_spec and redacts echoed keys",
      completer: async () =>
        JSON.stringify({
          version: 1,
          name: "Bad",
          triggers: [{ kind: "manual" }],
          steps: [],
          edges: [],
          github_pat_11ABCDEF1234567890_secretkey: true,
        }),
      expectedReason: "invalid_spec",
      expectErrorContains: ["Unrecognized key", "[redacted]"],
      mustNotContain: ["github_pat_11ABCDEF1234567890_secretkey"],
    },
  ];

  test.each(failureCases)(
    "$name",
    async ({ completer, expectedReason, expectErrorContains, mustNotContain }) => {
      activeSpy = warnSpy();
      const caller = {
        workspaceId: "ws_1",
        sectorId: "sec_1",
        actor: { type: "person" as const, id: "u_1" },
      };
      const out = await draftProcess({
        description: "send the report",
        completer,
        caller,
      });
      expect(out.source).toBe("rules");
      expect(out.fallback?.reason).toBe(expectedReason);
      expect(out.fallback?.error).toBeDefined();
      for (const expected of expectErrorContains) {
        expect(out.fallback?.error).toContain(expected);
      }
      for (const secret of mustNotContain ?? []) {
        expect(out.fallback?.error).not.toContain(secret);
      }

      expect(activeSpy).toHaveBeenCalledTimes(1);
      const [event, payload] = activeSpy.mock.calls[0] as [string, Record<string, unknown>];
      expect(event).toBe("process.builder_fallback");
      expect(payload).toMatchObject({
        reason: expectedReason,
        workspaceId: "ws_1",
        sectorId: "sec_1",
      });
      expect(typeof payload.error).toBe("string");
      for (const expected of expectErrorContains) {
        expect(String(payload.error)).toContain(expected);
      }
      for (const secret of mustNotContain ?? []) {
        expect(String(payload.error)).not.toContain(secret);
      }
    },
  );
});

describe("ProcessSpec v2 drafts", () => {
  test("a model draft that names an agentId falls back as invalid_spec", async () => {
    const warn = spyOn(log, "warn").mockImplementation(() => {});
    try {
      const out = await draftProcess({
        description: "send the report",
        completer: async () =>
          JSON.stringify({
            version: 2,
            name: "Agent",
            triggers: [{ kind: "manual" }],
            entry: "a",
            steps: [
              { id: "a", title: "A", kind: "agent_task", config: { instructions: "Go", agentId: "agt_x" } },
            ],
            edges: [],
          }),
      });
      expect(out.source).toBe("rules");
      expect(out.fallback?.reason).toBe("invalid_spec");
      expect(out.fallback?.error).toContain("agentId");
    } finally {
      warn.mockRestore();
    }
  });

  test("the model is told about bindings, deliverables, customerReturn and desk, never agentId", async () => {
    let told = "";
    await draftProcess({
      description: "x",
      completer: async (input) => {
        told = input.instructions;
        return "no";
      },
    });
    for (const taught of [
      '"version":2',
      "fromInput",
      "fromStep",
      "context.steps",
      "deliverables",
      "customerReturn",
      '{"kind":"desk"}',
    ])
      expect(told).toContain(taught);
    expect(told).not.toContain("agentId");
  });

  test("a full v2 model draft has no issues", async () => {
    const draft = {
      version: 2,
      name: "Answer a request",
      triggers: [{ kind: "desk" }],
      entry: "think",
      steps: [
        { id: "think", title: "Think", kind: "agent_task", config: { instructions: "Write an answer" } },
        {
          id: "track",
          title: "Track",
          kind: "mutate_workspace",
          config: {
            target: "issue",
            operation: "create",
            input: { title: { fromInput: "subject", default: "Request" } },
          },
        },
        {
          id: "notify",
          title: "Notify",
          kind: "connector_action",
          config: {
            service: "slack",
            action: "post",
            effect: "K2",
            input: { blocks: [{ text: { fromStep: "think", path: "summary" } }] },
          },
          context: { steps: ["think"] },
        },
      ],
      edges: [
        { from: "think", to: "track" },
        { from: "track", to: "notify" },
      ],
      deliverables: [{ key: "ticket", kind: "issue", title: "Tracking issue", required: true }],
      customerReturn: { kind: "reply", text: { fromStep: "think", path: "summary" } },
    };
    const out = await draftProcess({
      description: "answer the customer",
      context: { connectors: ["slack"] },
      completer: async () => JSON.stringify(draft),
    });
    expect(out.source).toBe("model");
    expect(out.issues).toEqual([]);
    expect(out.spec).toMatchObject(draft);
  });
});
