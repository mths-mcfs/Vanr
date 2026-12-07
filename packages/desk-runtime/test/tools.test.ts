import { describe, expect, test } from "bun:test";
import { type DeskToolConfig, DeskToolset } from "../src/tools";

const config: DeskToolConfig = {
  ports: { catalogSearch: async () => [], calendarCheck: async () => [] },
  leadFields: ["name", "email", "name"],
  processes: [
    { key: "quote", description: "Prepares a quote." },
    { key: "discount_exception", description: "Asks Finance for a discount." },
  ],
};
const full = new DeskToolset(config);

describe("the toolset", () => {
  test("a channel gets only the tools its configuration enables, in a fixed order", () => {
    expect(full.names).toEqual([
      "catalog_search",
      "calendar_check",
      "save_lead_field",
      "handoff_human",
      "trigger_sector_process",
    ]);
    const bare = new DeskToolset({ ports: {}, leadFields: [], processes: [] });
    expect(bare.names).toEqual(["handoff_human"]);
    expect(bare.parse("catalog_search", { query: "bread" })).toEqual({
      tool: null,
      error: "The tool catalog_search is not available.",
    });
  });

  test("specs are plain JSON Schema closed to extra fields, with the configured enums sorted", () => {
    const save = full.specs.find((s) => s.name === "save_lead_field");
    expect(save?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: { field: { enum: ["email", "name"] } },
    });
    expect(save?.inputSchema).not.toHaveProperty("$schema");
    const process = full.specs.find((s) => s.name === "trigger_sector_process");
    expect(process?.inputSchema).toMatchObject({
      properties: { process: { enum: ["discount_exception", "quote"] } },
    });
    expect(JSON.stringify(full.specs)).toBe(JSON.stringify(new DeskToolset(config).specs));
  });

  test("unknown tools, internal tools and invalid input never become a call", () => {
    for (const name of ["memory", "run_command", "wiki_write", "send_email"])
      expect(full.parse(name, {}).tool).toBeNull();
    expect(full.parse("save_lead_field", { field: "password", value: "x" }).tool).toBeNull();
    expect(full.parse("trigger_sector_process", { process: "wire_money", summary: "x" }).tool).toBeNull();
    expect(full.parse("calendar_check", { from: "2026-12-10", to: "2026-12-01" }).tool).toBeNull();
    expect(full.parse("calendar_check", { from: "2026-01-01", to: "2026-12-01" }).tool).toBeNull();
    expect(full.parse("catalog_search", { query: "bread", extra: 1 }).tool).toBeNull();
  });

  test("valid input comes back typed, with defaults applied", () => {
    expect(full.parse("catalog_search", { query: " bread " })).toEqual({
      tool: "catalog_search",
      query: { query: "bread", limit: 5 },
    });
    expect(full.parse("handoff_human", { reason: "knowledge_gap", summary: "Gluten?" })).toEqual({
      tool: "handoff_human",
      reason: "knowledge_gap",
      summary: "Gluten?",
      question: null,
    });
  });

  test("a failing port is an error result without its internal message", async () => {
    const leaky = new DeskToolset({
      ports: {
        catalogSearch: async () => {
          throw new Error("relation base_rows: password=hunter2");
        },
      },
      leadFields: [],
      processes: [],
    });
    const call = leaky.parse("catalog_search", { query: "x" });
    if (call.tool !== "catalog_search") throw new Error("expected a catalog call");
    const result = await leaky.lookup(call, new AbortController().signal);
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("hunter2");
  });
});
