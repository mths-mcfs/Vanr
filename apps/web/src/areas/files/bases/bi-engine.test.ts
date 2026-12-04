// Unit tests for the bounded pure-TypeScript client-side cross-Base BI analytics engine.
import { describe, expect, test } from "bun:test";
import type { BasePropDef, BaseRow } from "@vanr/contract";
import {
  type BiDataset,
  biResultToCsv,
  biResultToXlsx,
  leftKeyOf,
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
});
