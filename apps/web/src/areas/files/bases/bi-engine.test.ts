// Unit tests for the bounded pure-TypeScript client-side cross-Base BI analytics engine.
import { describe, expect, test } from "bun:test";
import type { BasePropDef, BaseRow } from "@vanr/contract";
import {
  type BiDataset,
  biExportFileName,
  biResultToCsv,
  biResultToXlsx,
  leftKeyOf,
  pickDefaultJoinKeys,
  rightKeyOf,
  runBiQuery,
} from "./bi-engine.ts";

const row = (id: string, tableId: string, databaseId: string, props: Record<string, unknown>): BaseRow => ({
  id,
  tableId,
  databaseId,
  position: id,
  props,
  computed: {},
  version: 1,
  hasBody: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: { type: "person", id: "u1" },
  editedAt: "2026-01-01T00:00:00.000Z",
  editedBy: { type: "person", id: "u1" },
});

const ordersDefs: BasePropDef[] = [
  { id: "p_id", name: "Order", type: "text" },
  { id: "p_cust", name: "Customer", type: "text" },
  { id: "p_amt", name: "Amount", type: "number" },
  {
    id: "p_status",
    name: "Status",
    type: "select",
    options: [
      { id: "s_paid", name: "Paid" },
      { id: "s_open", name: "Open" },
    ],
  },
];

const customersDefs: BasePropDef[] = [
  { id: "c_name", name: "Customer", type: "text" },
  { id: "c_region", name: "Region", type: "text" },
];

const ordersDataset: BiDataset = {
  baseId: "base_orders",
  tableId: "tbl_orders",
  title: "Orders",
  defs: ordersDefs,
  rows: [
    row("r1", "tbl_orders", "base_orders", { p_id: "ORD-1", p_cust: "Acme", p_amt: 100, p_status: "s_paid" }),
    row("r2", "tbl_orders", "base_orders", {
      p_id: "ORD-2",
      p_cust: "acme ",
      p_amt: 250,
      p_status: "s_paid",
    }),
    row("r3", "tbl_orders", "base_orders", { p_id: "ORD-3", p_cust: "Beta", p_amt: 50, p_status: "s_open" }),
    row("r4", "tbl_orders", "base_orders", {
      p_id: "ORD-4",
      p_cust: "Gamma",
      p_amt: 400,
      p_status: "s_paid",
    }),
  ],
  linked: {},
  total: 4,
  loaded: 4,
  truncated: false,
};

const customersDataset: BiDataset = {
  baseId: "base_customers",
  tableId: "tbl_customers",
  title: "Customers",
  defs: customersDefs,
  rows: [
    row("c1", "tbl_customers", "base_customers", { c_name: "Acme", c_region: "South" }),
    row("c2", "tbl_customers", "base_customers", { c_name: "Beta", c_region: "North" }),
  ],
  linked: {},
  total: 2,
  loaded: 2,
  truncated: false,
};

describe("bi-engine", () => {
  test("inner and left joins match normalized keys and preserve unmatched rows on left join", () => {
    const inner = runBiQuery({
      primary: ordersDataset,
      join: {
        dataset: customersDataset,
        type: "inner",
        leftKey: leftKeyOf("p_cust"),
        rightKey: rightKeyOf("c_name"),
      },
    });
    expect(inner.rows).toHaveLength(3); // Gamma dropped on inner join
    expect(inner.rows.map((r) => r[leftKeyOf("p_id")])).toEqual(["ORD-1", "ORD-2", "ORD-3"]);
    expect(inner.rows.map((r) => r[rightKeyOf("c_region")])).toEqual(["South", "South", "North"]);

    const left = runBiQuery({
      primary: ordersDataset,
      join: {
        dataset: customersDataset,
        type: "left",
        leftKey: leftKeyOf("p_cust"),
        rightKey: rightKeyOf("c_name"),
      },
    });
    expect(left.rows).toHaveLength(4);
    expect(left.rows[3]?.[leftKeyOf("p_id")]).toBe("ORD-4");
    expect(left.rows[3]?.[rightKeyOf("c_region")]).toBeNull();
  });

  test("supports multi-condition filters, GROUP BY, count/sum/avg/min/max aggregations, and sorting", () => {
    const result = runBiQuery({
      primary: ordersDataset,
      join: {
        dataset: customersDataset,
        type: "left",
        leftKey: leftKeyOf("p_cust"),
        rightKey: rightKeyOf("c_name"),
      },
      filters: [
        { column: leftKeyOf("p_status"), op: "=", value: "Paid" },
        { column: leftKeyOf("p_amt"), op: ">=", value: "100" },
      ],
      groupBy: rightKeyOf("c_region"),
      aggregations: [
        { fn: "count", alias: "Orders" },
        { fn: "sum", column: leftKeyOf("p_amt"), alias: "Total" },
        { fn: "avg", column: leftKeyOf("p_amt"), alias: "Avg" },
        { fn: "min", column: leftKeyOf("p_amt"), alias: "Min" },
        { fn: "max", column: leftKeyOf("p_amt"), alias: "Max" },
      ],
      sort: { column: "agg:1:sum:left:p_amt", dir: "desc" },
    });

    expect(result.columns.map((c) => c.label)).toEqual([
      "Customers.Region",
      "Orders",
      "Total",
      "Avg",
      "Min",
      "Max",
    ]);
    expect(result.rows).toHaveLength(2);
    // Unmatched Gamma (null region, Total 400) sorts first on desc Total, then South (Acme 100+250=350)
    expect(result.rows[0]?.[rightKeyOf("c_region")]).toBeNull();
    expect(result.rows[0]?.["agg:1:sum:left:p_amt"]).toBe(400);
    expect(result.rows[1]?.[rightKeyOf("c_region")]).toBe("South");
    expect(result.rows[1]?.["agg:0:count:*"]).toBe(2);
    expect(result.rows[1]?.["agg:1:sum:left:p_amt"]).toBe(350);
    expect(result.rows[1]?.["agg:2:avg:left:p_amt"]).toBe(175);
    expect(result.rows[1]?.["agg:3:min:left:p_amt"]).toBe(100);
    expect(result.rows[1]?.["agg:4:max:left:p_amt"]).toBe(250);
  });

  test("supports contains, !=, <, <=, > filter operators", () => {
    const filtered = runBiQuery({
      primary: ordersDataset,
      filters: [
        { column: leftKeyOf("p_id"), op: "contains", value: "ord-" },
        { column: leftKeyOf("p_amt"), op: ">", value: "50" },
        { column: leftKeyOf("p_amt"), op: "<", value: "400" },
        { column: leftKeyOf("p_cust"), op: "!=", value: "Beta" },
      ],
    });
    expect(filtered.rows.map((r) => r[leftKeyOf("p_id")])).toEqual(["ORD-1", "ORD-2"]);
  });

  test("propagates explicit partial-result metadata when any Base hits the row cap", () => {
    const partialOrders: BiDataset = {
      ...ordersDataset,
      total: 3_450,
      loaded: 2_000,
      truncated: true,
    };
    const result = runBiQuery({ primary: partialOrders });
    expect(result.truncated).toBe(true);
    expect(result.partialSources).toEqual([
      { baseId: "base_orders", title: "Orders", loaded: 2_000, total: 3_450 },
    ]);
  });

  test("exports BI query results to formula-safe CSV and valid OOXML XLSX", () => {
    const injectionDataset: BiDataset = {
      ...ordersDataset,
      rows: [
        row("rx", "tbl_orders", "base_orders", {
          p_id: '=HYPERLINK("http://evil")',
          p_cust: "Acme",
          p_amt: 99.5,
          p_status: "s_paid",
        }),
      ],
      total: 1,
      loaded: 1,
    };
    const res = runBiQuery({ primary: injectionDataset });
    const csv = biResultToCsv(res);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain("99.5");

    const xlsx = biResultToXlsx(res, "Orders BI");
    // Valid PKZIP local header + end-of-central-directory signature
    expect(xlsx[0]).toBe(0x50);
    expect(xlsx[1]).toBe(0x4b);
    expect(xlsx[2]).toBe(0x03);
    expect(xlsx[3]).toBe(0x04);
    const rawText = new TextDecoder().decode(xlsx);
    expect(rawText).toContain("[Content_Types].xml");
    expect(rawText).toContain("xl/worksheets/sheet1.xml");
    expect(rawText).toContain("&apos;=HYPERLINK(&quot;http://evil&quot;)");
    expect(rawText).toContain("<v>99.5</v>");
  });

  test("relation columns join by row ID (never display title) so identically named rows never cross-join", () => {
    const projectsDefs: BasePropDef[] = [
      { id: "pr_name", name: "Name", type: "text" },
      { id: "pr_budget", name: "Budget", type: "number" },
    ];
    const projects: BiDataset = {
      baseId: "base_projects",
      tableId: "tbl_projects",
      title: "Projects",
      titlePropId: "pr_name",
      defs: projectsDefs,
      rows: [
        row("dbr_p1", "tbl_projects", "base_projects", { pr_name: "Alpha", pr_budget: 100 }),
        row("dbr_p2", "tbl_projects", "base_projects", { pr_name: "Alpha", pr_budget: 500 }),
      ],
      linked: {},
      total: 2,
      loaded: 2,
      truncated: false,
    };
    const tasksDefs: BasePropDef[] = [
      { id: "t_name", name: "Task", type: "text" },
      { id: "t_proj", name: "Project", type: "relation", relation: { tableId: "tbl_projects" } },
    ];
    const tasks: BiDataset = {
      baseId: "base_tasks",
      tableId: "tbl_tasks",
      title: "Tasks",
      titlePropId: "t_name",
      defs: tasksDefs,
      rows: [
        row("dbr_t1", "tbl_tasks", "base_tasks", { t_name: "Design", t_proj: ["dbr_p1"] }),
        row("dbr_t2", "tbl_tasks", "base_tasks", { t_name: "Deploy", t_proj: ["dbr_p2"] }),
      ],
      linked: {
        dbr_p1: { title: "Alpha", tableId: "tbl_projects", databaseId: "base_projects" },
        dbr_p2: { title: "Alpha", tableId: "tbl_projects", databaseId: "base_projects" },
      },
      total: 2,
      loaded: 2,
      truncated: false,
    };

    // Default join pair prefers the relation -> target table title pair.
    const defaultKeys = pickDefaultJoinKeys(tasks, projects, "", "");
    expect(defaultKeys).toEqual({ leftKey: leftKeyOf("t_proj"), rightKey: rightKeyOf("pr_name") });

    // Joining Tasks.Project -> Projects.Name matches strictly by row ID (2 rows, NOT 4 cross-joined rows)
    // while keeping "Alpha" as the displayed/exported value.
    const joined = runBiQuery({
      primary: tasks,
      join: {
        dataset: projects,
        type: "inner",
        leftKey: leftKeyOf("t_proj"),
        rightKey: rightKeyOf("pr_name"),
      },
    });
    expect(joined.rows).toHaveLength(2);
    expect(joined.rows[0]?.[leftKeyOf("t_name")]).toBe("Design");
    expect(joined.rows[0]?.[leftKeyOf("t_proj")]).toBe("Alpha");
    expect(joined.rows[0]?.[rightKeyOf("pr_budget")]).toBe(100);
    expect(joined.rows[1]?.[leftKeyOf("t_name")]).toBe("Deploy");
    expect(joined.rows[1]?.[rightKeyOf("pr_budget")]).toBe(500);
  });

  test("filter comparisons respect declared column type so text code '00123' does not match '123'", () => {
    const codesDataset: BiDataset = {
      baseId: "base_codes",
      tableId: "tbl_codes",
      title: "Codes",
      defs: [
        { id: "p_code", name: "Code", type: "text" },
        { id: "p_amt", name: "Amount", type: "number" },
      ],
      rows: [
        row("r1", "tbl_codes", "base_codes", { p_code: "00123", p_amt: 20 }),
        row("r2", "tbl_codes", "base_codes", { p_code: "123", p_amt: 150 }),
      ],
      linked: {},
      total: 2,
      loaded: 2,
      truncated: false,
    };

    // Text column uses string comparison: "00123" != "123"
    const eq123 = runBiQuery({
      primary: codesDataset,
      filters: [{ column: leftKeyOf("p_code"), op: "=", value: "123" }],
    });
    expect(eq123.rows.map((r) => r[leftKeyOf("p_code")])).toEqual(["123"]);

    const eq00123 = runBiQuery({
      primary: codesDataset,
      filters: [{ column: leftKeyOf("p_code"), op: "=", value: "00123" }],
    });
    expect(eq00123.rows.map((r) => r[leftKeyOf("p_code")])).toEqual(["00123"]);

    // Numeric column stays numeric: 20 is NOT >= 100 (unlike lexicographic "20" >= "100")
    const numGte100 = runBiQuery({
      primary: codesDataset,
      filters: [{ column: leftKeyOf("p_amt"), op: ">=", value: "100" }],
    });
    expect(numGte100.rows.map((r) => r[leftKeyOf("p_amt")])).toEqual([150]);
  });

  test("pickDefaultJoinKeys matches pairs coherently and respects a single valid existing key", () => {
    const left = {
      tableId: "tbl_a",
      titlePropId: "a_id",
      defs: [
        { id: "a_id", name: "Title", type: "text" as const },
        { id: "a_sku", name: "SKU", type: "text" as const },
      ],
    };
    const right = {
      tableId: "tbl_b",
      titlePropId: "b_id",
      defs: [
        { id: "b_id", name: "Label", type: "text" as const },
        { id: "b_sku", name: "sku", type: "text" as const },
      ],
    };
    // Fresh pair matches SKU <-> sku together
    expect(pickDefaultJoinKeys(left, right, "", "")).toEqual({
      leftKey: leftKeyOf("a_sku"),
      rightKey: rightKeyOf("b_sku"),
    });
    // Existing valid left key matches its counterpart on the right
    expect(pickDefaultJoinKeys(left, right, leftKeyOf("a_sku"), rightKeyOf("stale"))).toEqual({
      leftKey: leftKeyOf("a_sku"),
      rightKey: rightKeyOf("b_sku"),
    });
  });

  test("biExportFileName marks capped exports with partial loaded-of-total suffix", () => {
    const complete = runBiQuery({ primary: ordersDataset });
    expect(biExportFileName("orders-bi", complete, "csv")).toBe("orders-bi.csv");
    expect(biExportFileName("orders-bi", complete, "xlsx")).toBe("orders-bi.xlsx");

    const partial = runBiQuery({
      primary: { ...ordersDataset, loaded: 2000, total: 3450, truncated: true },
    });
    expect(biExportFileName("orders-bi", partial, "csv")).toBe("orders-bi-partial-2000-of-3450.csv");
    expect(biExportFileName("orders-bi", partial, "xlsx")).toBe("orders-bi-partial-2000-of-3450.xlsx");
  });

  test("evaluates filters before BI_MAX_JOIN_OUTPUT so filtered rows beyond 20,000 unfiltered pairs are never dropped", () => {
    // 250 primary rows × 100 secondary rows all sharing join key "shared" (25,000 unfiltered pairs > 20,000 cap).
    const primary: BiDataset = {
      baseId: "base_p",
      tableId: "tbl_p",
      title: "Primary",
      defs: [
        { id: "p_id", name: "Row", type: "text" },
        { id: "p_key", name: "Key", type: "text" },
      ],
      rows: Array.from({ length: 250 }, (_, i) =>
        row(`p_${i + 1}`, "tbl_p", "base_p", { p_id: `ROW-${i + 1}`, p_key: "shared" }),
      ),
      linked: {},
      total: 250,
      loaded: 250,
      truncated: false,
    };
    const secondary: BiDataset = {
      baseId: "base_s",
      tableId: "tbl_s",
      title: "Secondary",
      defs: [
        { id: "s_id", name: "Item", type: "text" },
        { id: "s_key", name: "Key", type: "text" },
      ],
      rows: Array.from({ length: 100 }, (_, i) =>
        row(`s_${i + 1}`, "tbl_s", "base_s", { s_id: `SEC-${i + 1}`, s_key: "shared" }),
      ),
      linked: {},
      total: 100,
      loaded: 100,
      truncated: false,
    };

    // Filtering for the 250th primary row returns all 100 matching joined rows (both INNER and LEFT join)
    for (const joinType of ["inner", "left"] as const) {
      const filteredLast = runBiQuery({
        primary,
        join: {
          dataset: secondary,
          type: joinType,
          leftKey: leftKeyOf("p_key"),
          rightKey: rightKeyOf("s_key"),
        },
        filters: [{ column: leftKeyOf("p_id"), op: "=", value: "ROW-250" }],
      });
      expect(filteredLast.rows).toHaveLength(100);
      expect(filteredLast.joinTruncated).toBe(false);
      expect(filteredLast.truncated).toBe(false);
      expect(filteredLast.rows.every((r) => r[leftKeyOf("p_id")] === "ROW-250")).toBe(true);
    }

    // LEFT JOIN with a right-side filter matching only the 100th secondary row returns all 250 qualifying rows
    const leftRightFiltered = runBiQuery({
      primary,
      join: {
        dataset: secondary,
        type: "left",
        leftKey: leftKeyOf("p_key"),
        rightKey: rightKeyOf("s_key"),
      },
      filters: [{ column: rightKeyOf("s_id"), op: "=", value: "SEC-100" }],
    });
    expect(leftRightFiltered.rows).toHaveLength(250);
    expect(leftRightFiltered.joinTruncated).toBe(false);
    expect(leftRightFiltered.truncated).toBe(false);

    // Unfiltered 250 × 100 = 25,000 qualifying rows still stops at BI_MAX_JOIN_OUTPUT (20,000) with truncation flagged
    const unfiltered = runBiQuery({
      primary,
      join: {
        dataset: secondary,
        type: "inner",
        leftKey: leftKeyOf("p_key"),
        rightKey: rightKeyOf("s_key"),
      },
    });
    expect(unfiltered.rows).toHaveLength(20_000);
    expect(unfiltered.joinTruncated).toBe(true);
    expect(unfiltered.truncated).toBe(true);
  });

  test("preserves LEFT JOIN semantics for right-side != filters (matched excluded rows do not become NULL-padded)", () => {
    // Orders: ORD-1/ORD-2 match Acme (South), ORD-3 matches Beta (North), ORD-4 (Gamma) has no customer match.
    // Filtering Customers.Region != "South" must keep ORD-3 (North) and ORD-4 (unmatched null),
    // and MUST drop ORD-1 and ORD-2 (they matched South, so they must NOT turn into synthetic NULL rows).
    const res = runBiQuery({
      primary: ordersDataset,
      join: {
        dataset: customersDataset,
        type: "left",
        leftKey: leftKeyOf("p_cust"),
        rightKey: rightKeyOf("c_name"),
      },
      filters: [{ column: rightKeyOf("c_region"), op: "!=", value: "South" }],
    });
    expect(res.rows.map((r) => r[leftKeyOf("p_id")])).toEqual(["ORD-3", "ORD-4"]);
    expect(res.rows.map((r) => r[rightKeyOf("c_region")])).toEqual(["North", null]);
  });

  test("biResultToXlsx normalizes reserved Excel worksheet name History and strips edge apostrophes/spaces in one pass", () => {
    const res = runBiQuery({ primary: ordersDataset });
    const historyXml = new TextDecoder().decode(biResultToXlsx(res, "History"));
    expect(historyXml).toContain('name="History (1)"');

    const nestedQuotesXml = new TextDecoder().decode(biResultToXlsx(res, "' 'Resumo' '"));
    expect(nestedQuotesXml).toContain('name="Resumo"');

    const internalQuoteXml = new TextDecoder().decode(biResultToXlsx(res, "O'Brien"));
    expect(internalQuoteXml).toContain('name="O&apos;Brien"');

    const quotedHistoryXml = new TextDecoder().decode(biResultToXlsx(res, "' 'History' '"));
    expect(quotedHistoryXml).toContain('name="History (1)"');

    // Whole-code-point UTF-16 truncation within 31 code units never splits astral surrogate pairs
    const astral30Raw = new TextDecoder().decode(biResultToXlsx(res, `${"a".repeat(30)}𠀀`));
    const astral30SheetTag = /<sheet\s+name="([^"]*)"/.exec(astral30Raw)?.[1];
    expect(astral30SheetTag).toBe("a".repeat(30));
    expect(astral30SheetTag?.includes("\uFFFD")).toBe(false);

    const astral29Raw = new TextDecoder().decode(biResultToXlsx(res, `${"a".repeat(29)}𠀀`));
    const astral29SheetTag = /<sheet\s+name="([^"]*)"/.exec(astral29Raw)?.[1];
    expect(astral29SheetTag).toBe(`${"a".repeat(29)}𠀀`);
    expect(astral29SheetTag?.includes("\uFFFD")).toBe(false);
  });

  test("sort preserves exact localeCompare parity across empty, numeric, boolean, accented, and natural-order text values", () => {
    const defs: BasePropDef[] = [
      { id: "c_text", name: "Text", type: "text" },
      { id: "c_num", name: "Num", type: "number" },
      { id: "c_bool", name: "Bool", type: "checkbox" },
      { id: "c_mix", name: "Mixed", type: "formula" },
    ];
    const samples: Array<{
      text: unknown;
      num: unknown;
      bool: unknown;
      mix: unknown;
    }> = [
      { text: "item 10", num: 10, bool: true, mix: "item 10" },
      { text: null, num: null, bool: null, mix: null },
      { text: "item 2", num: -5, bool: false, mix: 2 },
      { text: "", num: 0, bool: true, mix: "" },
      { text: "Alpha", num: 100.5, bool: false, mix: false },
      { text: "alpha", num: 2, bool: null, mix: true },
      { text: "élan", num: 2, bool: true, mix: "item 2" },
      { text: "elan", num: -5, bool: false, mix: 10 },
      { text: "Élan", num: 50, bool: true, mix: "Alpha" },
      { text: "item 1", num: 1, bool: false, mix: "2" },
      { text: "20", num: null, bool: null, mix: "100" },
      { text: "100", num: 100, bool: true, mix: "élan" },
    ];
    const dataset: BiDataset = {
      baseId: "base_sort",
      tableId: "tbl_sort",
      title: "SortParity",
      defs,
      rows: samples.map((sample, index) => ({
        ...row(`s_${index}`, "tbl_sort", "base_sort", {
          c_text: sample.text,
          c_num: sample.num,
          c_bool: sample.bool,
        }),
        computed: { c_mix: sample.mix },
      })),
      linked: {},
      total: samples.length,
      loaded: samples.length,
      truncated: false,
    };

    const referenceCompare = (a: unknown, b: unknown): number => {
      const aNull = a === null || a === undefined || a === "";
      const bNull = b === null || b === undefined || b === "";
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      if (typeof a === "number" && typeof b === "number") return a - b;
      if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
      return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
    };

    const unsorted = runBiQuery({ primary: dataset });
    for (const propId of ["c_text", "c_num", "c_bool", "c_mix"] as const) {
      const column = leftKeyOf(propId);
      for (const dir of ["asc", "desc"] as const) {
        const mult = dir === "desc" ? -1 : 1;
        const actual = runBiQuery({ primary: dataset, sort: { column, dir } }).rows.map((r) => r[column]);
        const expected = [...unsorted.rows]
          .sort((a, b) => referenceCompare(a[column], b[column]) * mult)
          .map((r) => r[column]);
        expect(actual).toEqual(expected);
      }
    }
  });
});
