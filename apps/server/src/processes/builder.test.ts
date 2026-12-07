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
    expect(mail?.kind === "connector_action" && mail.config).toMatchObject({
      service: "gmail",
      effect: "K2",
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
