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
      "consult_team",
      "handoff_human",
      "no_reply",
      "trigger_sector_process",
    ]);
    const bare = new DeskToolset({ ports: {}, leadFields: [], processes: [] });
    expect(bare.names).toEqual(["consult_team", "handoff_human", "no_reply"]);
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
    expect(result.status).toBe("unavailable");
    expect(result.errorCode).toBe("catalog_unavailable");
    expect(result.content).not.toContain("hunter2");
    expect(JSON.parse(result.content)).toMatchObject({
      status: "unavailable",
      items: [],
      reason: "lookup_failed",
    });
  });

  test("lookup preserves typed statuses and fails closed on malformed or unavailable port results", async () => {
    const typed = new DeskToolset({
      ports: {
        catalogSearch: async (q) => {
          if (q.query === "exact") return { status: "exact", items: [{ Name: "AP-104" }], totalMatches: 1 };
          if (q.query === "none") return { status: "not_found", items: [], totalMatches: 0 };
          if (q.query === "many") {
            return {
              status: "truncated",
              items: [{ Name: "A" }],
              totalMatches: 4,
              normalizedQuery: "many",
            };
          }
          if (q.query === "down") {
            return { status: "unavailable", items: [], reason: "filter_invalid" };
          }
          return { unexpected: true } as unknown as readonly [];
        },
        calendarCheck: async (q) => {
          if (q.from === "2026-12-01") {
            return {
              status: "unavailable",
              slots: [],
              timezone: "America/Sao_Paulo",
              reason: "calendar_access_revoked",
            };
          }
          if (q.from === "2026-12-02") {
            return {
              status: "truncated",
              slots: [{ start: "2026-12-02T09:00:00-03:00", end: "2026-12-02T10:00:00-03:00" }],
              timezone: "America/Sao_Paulo",
            };
          }
          if (q.from === "2026-12-03") {
            return { status: "not_found", slots: [], timezone: "America/Sao_Paulo" };
          }
          throw new Error("secret calendar token");
        },
      },
      leadFields: [],
      processes: [],
    });
    const signal = new AbortController().signal;

    const exact = await typed.lookup({ tool: "catalog_search", query: { query: "exact", limit: 5 } }, signal);
    expect(exact.isError).toBe(false);
    expect(exact.status).toBe("exact");
    expect(JSON.parse(exact.content)).toMatchObject({ status: "exact", items: [{ Name: "AP-104" }] });

    const none = await typed.lookup({ tool: "catalog_search", query: { query: "none", limit: 5 } }, signal);
    expect(none.isError).toBe(false);
    expect(none.status).toBe("not_found");
    expect(JSON.parse(none.content)).toMatchObject({ status: "not_found", items: [], totalMatches: 0 });

    const many = await typed.lookup({ tool: "catalog_search", query: { query: "many", limit: 1 } }, signal);
    expect(many.isError).toBe(false);
    expect(many.status).toBe("truncated");
    expect(JSON.parse(many.content)).toMatchObject({
      status: "truncated",
      totalMatches: 4,
      truncated: true,
    });

    const down = await typed.lookup({ tool: "catalog_search", query: { query: "down", limit: 5 } }, signal);
    expect(down.isError).toBe(true);
    expect(down.status).toBe("unavailable");
    expect(down.errorCode).toBe("catalog_unavailable");
    expect(JSON.parse(down.content)).toMatchObject({
      status: "unavailable",
      items: [],
      reason: "filter_invalid",
    });

    const badShape = await typed.lookup(
      { tool: "catalog_search", query: { query: "bad", limit: 5 } },
      signal,
    );
    expect(badShape.isError).toBe(true);
    expect(badShape.errorCode).toBe("catalog_unavailable");
    expect(JSON.parse(badShape.content)).toMatchObject({
      status: "unavailable",
      reason: "invalid_result",
    });

    const calDown = await typed.lookup(
      { tool: "calendar_check", query: { from: "2026-12-01", to: "2026-12-01" } },
      signal,
    );
    expect(calDown.isError).toBe(true);
    expect(calDown.errorCode).toBe("calendar_unavailable");
    expect(JSON.parse(calDown.content)).toMatchObject({
      status: "unavailable",
      slots: [],
      timezone: "America/Sao_Paulo",
      reason: "calendar_access_revoked",
    });

    const calTrunc = await typed.lookup(
      { tool: "calendar_check", query: { from: "2026-12-02", to: "2026-12-02" } },
      signal,
    );
    expect(calTrunc.isError).toBe(false);
    expect(calTrunc.status).toBe("truncated");
    expect(JSON.parse(calTrunc.content)).toMatchObject({
      status: "truncated",
      truncated: true,
      timezone: "America/Sao_Paulo",
    });

    const calEmpty = await typed.lookup(
      { tool: "calendar_check", query: { from: "2026-12-03", to: "2026-12-03" } },
      signal,
    );
    expect(calEmpty.isError).toBe(false);
    expect(calEmpty.status).toBe("not_found");

    const calErr = await typed.lookup(
      { tool: "calendar_check", query: { from: "2026-12-04", to: "2026-12-04" } },
      signal,
    );
    expect(calErr.isError).toBe(true);
    expect(calErr.errorCode).toBe("calendar_unavailable");
    expect(calErr.content).not.toContain("secret calendar token");
  });

  test("validates optional structured catalog filters and rejects inverted ranges", () => {
    expect(
      full.parse("catalog_search", {
        query: "apartamento",
        filters: { location: "Pinheiros", maxPrice: 700_000, minRooms: 2 },
      }),
    ).toEqual({
      tool: "catalog_search",
      query: {
        query: "apartamento",
        limit: 5,
        filters: { location: "Pinheiros", maxPrice: 700_000, minRooms: 2 },
      },
    });
    expect(
      full.parse("catalog_search", {
        query: "apartamento",
        filters: { minPrice: 800_000, maxPrice: 500_000 },
      }).tool,
    ).toBeNull();
    expect(
      full.parse("catalog_search", {
        query: "apartamento",
        filters: { unknown: "x" },
      }).tool,
    ).toBeNull();
  });

  test("validates consult_team and no_reply strictly", () => {
    expect(
      full.parse("consult_team", { question: " Do you have parking? ", summary: " Parking question " }),
    ).toEqual({
      tool: "consult_team",
      question: "Do you have parking?",
      summary: "Parking question",
    });
    expect(full.parse("consult_team", { question: "   ", summary: "x" }).tool).toBeNull();
    expect(full.parse("consult_team", { question: "x", summary: "y", extra: true }).tool).toBeNull();

    for (const reason of [
      "acknowledgment_only",
      "conversation_closed",
      "duplicate_followup",
      "waiting_customer_info",
      "spam_or_noise",
    ] as const) {
      expect(full.parse("no_reply", { reason, summary: " No response needed " })).toEqual({
        tool: "no_reply",
        reason,
        summary: "No response needed",
      });
    }
    expect(full.parse("no_reply", { reason: "lazy", summary: "skip" }).tool).toBeNull();
    expect(full.parse("no_reply", { reason: "spam_or_noise", summary: "  " }).tool).toBeNull();
    expect(full.parse("no_reply", { reason: "spam_or_noise", summary: "spam", extra: 1 }).tool).toBeNull();
  });

  test("enables faq_search only when faqSearch port is provided and fails closed on errors", async () => {
    const withFaq = new DeskToolset({
      ports: {
        faqSearch: async (q) => {
          if (q.query === "exact") {
            return {
              status: "exact",
              items: [
                {
                  id: "pg_1",
                  title: "Horário",
                  snippet: "Atendemos das 8h às 18h.",
                  docKind: "faq_external",
                  sectorId: "sec_1",
                },
              ],
              totalMatches: 1,
            };
          }
          if (q.query === "bad") return { wrong: true } as never;
          if (q.query === "boom") throw new Error("secret db token");
          return { status: "not_found", items: [], totalMatches: 0 };
        },
      },
      leadFields: [],
      processes: [],
    });
    expect(withFaq.names).toEqual(["faq_search", "consult_team", "handoff_human", "no_reply"]);
    expect(full.names).not.toContain("faq_search");

    const parsed = withFaq.parse("faq_search", { query: " exact " });
    expect(parsed).toEqual({ tool: "faq_search", query: { query: "exact", limit: 5 } });
    if (parsed.tool !== "faq_search") throw new Error("expected faq_search");
    const ok = await withFaq.lookup(parsed, new AbortController().signal);
    expect(ok.isError).toBe(false);
    expect(ok.status).toBe("exact");
    expect(JSON.parse(ok.content)).toMatchObject({ status: "exact", totalMatches: 1 });

    const bad = withFaq.parse("faq_search", { query: "bad" });
    if (bad.tool !== "faq_search") throw new Error("expected faq_search");
    const badRes = await withFaq.lookup(bad, new AbortController().signal);
    expect(badRes.isError).toBe(true);
    expect(badRes.status).toBe("unavailable");
    expect(badRes.errorCode).toBe("faq_unavailable");

    const boom = withFaq.parse("faq_search", { query: "boom" });
    if (boom.tool !== "faq_search") throw new Error("expected faq_search");
    const boomRes = await withFaq.lookup(boom, new AbortController().signal);
    expect(boomRes.isError).toBe(true);
    expect(boomRes.status).toBe("unavailable");
    expect(boomRes.content).not.toContain("secret db token");
  });
});
