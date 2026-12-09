// The drafter: the deterministic reader of Portuguese and English descriptions, the sector's context it fills in,
// and the model's answer taken only when it is a spec.
import { describe, expect, test } from "bun:test";
import { validateProcessSpec } from "@vanr/engine/process-spec";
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
    // Sending is K3 on the server, whatever the draft wrote.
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
      context: { bases: [{ id: "db_ok", name: "Ok" }], policies: [], agents: [], connectors: ["slack"] },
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
              config: { instructions: "x", agentId: "agt_x" },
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
    expect(out.issues.map((i) => i.stepIds[0])).toEqual(["read", "think", "pay"]);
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
