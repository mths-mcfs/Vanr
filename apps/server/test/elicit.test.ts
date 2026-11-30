import { describe, expect, test } from "bun:test";
import { askForms, formsOf } from "../src/integrations/elicit";

const form = (key: string, properties: Record<string, unknown>) => ({
  [key]: {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `Question ${key}`,
      requestedSchema: { type: "object", properties, required: Object.keys(properties) },
    },
  },
});

describe("server questions", () => {
  test("a choice goes back as the server wrote it, spaces and all", async () => {
    const forms = formsOf(form("where", { where: { type: "string", enum: [" North ", "South"] } }));
    const out = await askForms(async () => ({ answer: " North " }), "Stock", forms);
    expect(out.where).toEqual({ action: "accept", content: { where: " North " } });
    // Its trimmed twin earlier in the list doesn't take its place.
    const twins = formsOf(form("c", { c: { type: "string", enum: ["a", " a"] } }));
    expect((await askForms(async () => ({ answer: " a" }), "Stock", twins)).c).toEqual({
      action: "accept",
      content: { c: " a" },
    });
  });

  test("no answer in time ends the call before the next form is asked", async () => {
    const forms = formsOf({
      ...form("first", { a: { type: "string" } }),
      ...form("second", { b: { type: "string" } }),
    });
    const asked: string[] = [];
    const out = await askForms(
      async (text) => {
        asked.push(text);
        return null;
      },
      "Stock",
      forms,
    );
    expect(asked.length).toBe(1);
    expect(out.first).toEqual({ action: "cancel" });
  });
});
