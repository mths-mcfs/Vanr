// The base screens' own reckoning: a cell's text, the columns of a view, a new condition per type, the
// group a row falls in and the value that moves it there, and a number typed with a comma.
import { describe, expect, test } from "bun:test";
import type { BaseFilter, BasePropDef, BaseRow, BaseTable } from "@vanr/contract";
import { checkFilter, type Filter } from "@vanr/engine/bases/view";
import type { PropDef } from "@vanr/engine/props";
import { formatEditable, localInstant, parseNumber } from "./cells.tsx";
import {
  actorsOf,
  calendarSpan,
  calendarWindow,
  cellText,
  flatFilter,
  groupKeyOf,
  groupRows,
  newCondition,
  toFilter,
  toggleColumn,
  valueForGroup,
  viewColumns,
} from "./model.ts";

const SCOUT = { type: "agent", id: "agt_scout" } as const;
const row = (props: Record<string, unknown>, computed: Record<string, unknown> = {}): BaseRow => ({
  id: "dbr_1",
  databaseId: "db_1",
  tableId: "dbt_1",
  position: "a",
  props,
  computed,
  createdAt: "2026-11-01T10:00:00.000Z",
  createdBy: { type: "person", id: "usr_ana" },
  editedAt: "2026-11-02T10:00:00.000Z",
  editedBy: { type: "agent", id: "agt_scout" },
  hasBody: false,
  version: 1,
});
const context = { names: (actor: { id: string }) => actor.id, locale: "en" };
const def = (type: BasePropDef["type"], extra: Partial<BasePropDef> = {}): BasePropDef => ({
  id: "p",
  name: "P",
  type,
  ...extra,
});
const table: BaseTable = {
  id: "dbt_1",
  databaseId: "db_1",
  name: "T",
  titlePropId: "title",
  schemaVersion: 1,
  defs: [
    def("text", { id: "title", name: "Name" }),
    def("number", { id: "n", name: "N" }),
    def("date", { id: "d", name: "D" }),
  ],
  formulaErrors: {},
  recalc: { done: 0, pending: false, version: 0 },
};

describe("a cell's text", () => {
  test("by type, in the interface language", () => {
    expect(
      cellText(def("number", { numberFormat: "currency_brl" }), row({ p: 12.5 }), {
        ...context,
        locale: "pt-BR",
      }),
    ).toMatch(/^R\$\s12,50$/);
    expect(cellText(def("date"), row({ p: { start: "2026-11-01", end: "2026-11-03" } }), context)).toBe(
      "Nov 1, 2026 → Nov 3, 2026",
    );
    expect(cellText(def("checkbox"), row({ p: true }), context)).toBe("✓");
    const status = def("status", { options: [{ id: "o1", name: "Doing" }] });
    expect(cellText(status, row({ p: "o1" }), context)).toBe("Doing");
    expect(cellText(def("editor"), row({}), context)).toBe("agt_scout");
  });

  test("a relation by the linked rows' titles, a rollup by its computed value, an error as empty", () => {
    const linked = {
      r1: { databaseId: "db_2", tableId: "dbt_2", title: "Wash" },
      r2: { databaseId: "db_2", tableId: "dbt_2", title: "Dry" },
    };
    expect(cellText(def("relation"), row({ p: ["r1", "r2", "gone"] }), { ...context, linked })).toBe(
      "Wash, Dry",
    );
    expect(cellText(def("rollup"), row({}, { p: 5 }), context)).toBe("5");
    expect(cellText(def("formula"), row({}, { p: { err: "division_by_zero" } }), context)).toBe("");
  });
});

describe("a view's columns", () => {
  test("the title first, then the saved order, then the new ones; hidden ones out, the title never", () => {
    const config = { columns: [{ prop: "d" }, { prop: "n", hidden: true }] };
    expect(viewColumns(table, config).map((each) => each.id)).toEqual(["title", "d"]);
    expect(viewColumns(table, toggleColumn(table, config, "n")).map((each) => each.id)).toEqual([
      "title",
      "d",
      "n",
    ]);
    expect(toggleColumn(table, config, "title")).toBe(config);
  });
});

describe("filters and groups", () => {
  test("a new condition fits its type, and the flat filter round-trips", () => {
    expect(newCondition(def("checkbox"))).toEqual({ prop: "p", op: "eq", value: true });
    expect(newCondition(def("person"))).toEqual({ prop: "p", op: "has", value: "me" });
    expect(newCondition(def("relation"))).toEqual({ prop: "p", op: "not_empty" });
    const conditions = [newCondition(def("number")), newCondition(def("text"))];
    expect(flatFilter(toFilter("or", conditions))).toEqual({ mode: "or", conditions, nested: false });
    // A group inside a group is flagged, so the panel never rewrites it flat.
    expect(flatFilter({ and: [conditions[0] ?? newCondition(def("text")), { or: conditions }] }).nested).toBe(
      true,
    );
    expect(toFilter("and", [])).toBeNull();
  });

  test("the first person decides the group; a date groups by its start day; dragging sets the value back", () => {
    const people = def("person");
    expect(
      groupKeyOf(
        people,
        row({
          p: [
            { type: "agent", id: "agt_1" },
            { type: "person", id: "usr_2" },
          ],
        }),
      ),
    ).toBe("agent:agt_1");
    expect(groupKeyOf(def("date"), row({ p: { start: "2026-11-01T10:00:00Z" } }))).toBe("2026-11-01");
    expect(valueForGroup(people, "person:usr_2")).toEqual([{ type: "person", id: "usr_2" }]);
    const [a, b, c] = ["a", "b", "c"].map((id) => ({ type: "person", id }));
    expect(valueForGroup(people, "person:c", [a, b])).toEqual([c, b]);
    expect(valueForGroup(people, "person:b", [a, b, c])).toEqual([b, c]);
    expect(valueForGroup(people, null, [a, b])).toBeNull();
    expect(valueForGroup(def("checkbox"), "true")).toBe(true);
    expect(valueForGroup(def("multi_select"), "x")).toBeUndefined();
  });

  test("groups keep their order, take the server's counts, and cost one pass over the rows", () => {
    const status = def("status", { options: ["a", "b"].map((id) => ({ id, name: id })) });
    const shape = (...args: Parameters<typeof groupRows>) =>
      groupRows(...args).map(({ key, rows, total }) => `${key}: ${rows.length} of ${total}`);
    // "gone" is an option that was removed: its rows are under none.
    const rows = ["b", "gone", "b"].map((p) => row({ p }));
    expect(shape(status, rows)).toEqual(["a: 0 of 0", "b: 2 of 2", "null: 1 of 1"]);
    const counts = Object.entries({ gone: 4, b: 1 }).map(([key, count]) => ({ key, count }));
    expect(shape(status, rows, counts)).toEqual(["a: 0 of 0", "b: 2 of 2", "null: 1 of 4"]);
    expect(shape(def("number"), [row({ p: 1.5 })], [{ key: "1.50", count: 9 }])).toEqual(["1.5: 1 of 9"]);
    // A free value with no row among the first ones the server sent is still a group, after the others.
    const free = { key: "late", count: 3 };
    expect(shape(def("text"), [row({ p: "early" })], [{ key: "early", count: 5 }, free])).toEqual([
      "early: 1 of 5",
      "late: 0 of 3",
    ]);
    expect(
      shape(
        def("number"),
        [row({ p: 1 })],
        [
          { key: "1", count: 2 },
          { key: "2.50", count: 4 },
        ],
      ),
    ).toEqual(["1: 1 of 2", "2.5: 0 of 4"]);
    const people = [{ key: "person:usr_ana", count: 2 }];
    expect(shape(def("person"), [], people)).toEqual(["person:usr_ana: 0 of 2"]);
    const days = [
      { key: "2026-11-01", count: 1 },
      { key: "2026-12-01", count: 7 },
      { key: null, count: 2 },
    ];
    expect(shape(def("date"), [row({ p: { start: "2026-11-01T10:00:00Z" } })], days)).toEqual([
      "2026-11-01: 1 of 1",
      "2026-12-01: 0 of 7",
      "null: 0 of 2",
    ]);
    // A time with an offset is on the server's UTC day: its rows join that count, with no heading of their own.
    const late = row({ p: { start: "2026-11-01T00:30:00+02:00" } });
    expect(shape(def("date"), [late], [{ key: "2026-10-31", count: 100 }])).toEqual(["2026-10-31: 1 of 100"]);
    // The database rounds to microseconds: this instant is November 1st's first, in UTC.
    const rounded = row({ p: { start: "2026-11-01T01:59:59.9999999+02:00" } });
    expect(shape(def("date"), [rounded], [{ key: "2026-11-01", count: 1 }])).toEqual(["2026-11-01: 1 of 1"]);
    const kept = row({ p: { start: "2026-11-01T01:59:59.9999994+02:00" } });
    expect(groupKeyOf(def("date"), kept)).toBe("2026-10-31");
    // It reads the fraction as a double first, and a second's last instant can be another year's first.
    const close = row({ p: { start: "2026-11-01T01:59:59.99999949999999999+02:00" } });
    expect(groupKeyOf(def("date"), close)).toBe("2026-11-01");
    const short = row({ p: { start: "2026-11-01T01:59:59.9999994999+02:00" } });
    expect(groupKeyOf(def("date"), short)).toBe("2026-10-31");
    expect(groupKeyOf(def("date"), row({ p: { start: "9999-12-31T23:59:59.9999995Z" } }))).toBe(
      "10000-01-01",
    );
    // Its year has no zero: the UTC day before 0001-01-01 is in 1 BC, written 0001.
    expect(groupKeyOf(def("date"), row({ p: { start: "0001-01-01T00:30:00+01:00" } }))).toBe("0001-12-31");
    const bc = row({ p: { start: "0001-01-01T00:30:59.9999995+01:00" } });
    expect(shape(def("date"), [bc], [{ key: "0001-12-31", count: 1 }])).toEqual(["0001-12-31: 1 of 1"]);
    // A yes-or-no formula that failed is no, as the server groups it.
    const boolean = def("formula", {
      formula: { expression: '1 / prop("Divisor") > 0', resultType: "boolean" },
    });
    const failed = row({}, { p: { err: "division_by_zero" } });
    expect(shape(boolean, [failed], [{ key: "false", count: 1 }])).toEqual(["false: 1 of 1"]);
    // A formula that gives one person groups by that person.
    const formula = def("formula", { formula: { expression: 'prop("Creator")', resultType: "person" } });
    const own = row({}, { p: { type: "person", id: "usr_ana" } });
    expect(shape(formula, [own], [{ key: "person:usr_ana", count: 1 }])).toEqual(["person:usr_ana: 1 of 1"]);
    // A group the server counted none of is not made up, and a checkbox keeps its two.
    expect(shape(def("text"), [], [{ key: "gone", count: 0 }])).toEqual([]);
    expect(shape(def("checkbox"), [], [{ key: "true", count: 3 }])).toEqual([
      "true: 0 of 3",
      "false: 0 of 0",
    ]);
    let reads = 0;
    const read = { get: (_: object, key: string) => (key === "p" ? ++reads : undefined) };
    const many = Array.from({ length: 1800 }, () => row(new Proxy({}, read)));
    expect(groupRows(def("number"), many)).toHaveLength(1800);
    expect(reads).toBe(1800);
  });
});

describe("a number typed in a cell", () => {
  test("takes a comma or a dot, empties to null and refuses the rest", () => {
    expect(parseNumber("4,5")).toBe(4.5);
    expect(parseNumber(" 1 200.25 ")).toBe(1200.25);
    expect(parseNumber("")).toBeNull();
    expect(parseNumber("lots")).toBeUndefined();
    expect(parseNumber("1e999")).toBeUndefined();
  });
});

describe("numbers and instants in their editing fields", () => {
  test("a number is edited the way the interface language writes it, without grouping", () => {
    expect(formatEditable(3.5, "pt-BR")).toBe("3,5");
    expect(formatEditable(1200.25, "en")).toBe("1200.25");
    expect(parseNumber(formatEditable(3.5, "pt-BR"))).toBe(3.5);
  });

  test("an instant shows in local time, and going back gives the same instant", () => {
    const iso = "2026-11-01T10:00:00.000Z";
    const local = localInstant(iso);
    expect(new Date(local).toISOString()).toBe(iso);
  });
});

test("actorsOf: who a person, an editor or a rollup of people names, and no one for anything else", () => {
  const def = (type: BasePropDef["type"]): BasePropDef => ({ id: "p", name: "P", type });
  expect(actorsOf(def("person"), row({ p: [SCOUT, { type: "person", id: "usr_ana" }] }))).toHaveLength(2);
  expect(actorsOf(def("editor"), row({}))).toEqual([SCOUT]);
  expect(actorsOf(def("rollup"), row({}, { p: [SCOUT, SCOUT] }))).toEqual([SCOUT, SCOUT]);
  expect(actorsOf(def("person"), row({}))).toEqual([]);
  expect(actorsOf(def("person"), row({ p: [] }))).toEqual([]);
  // A linked row also has an id and a name, but it is no one.
  expect(actorsOf(def("rollup"), row({}, { p: [{ type: "row", id: "dbr_2" }] }))).toEqual([]);
  expect(actorsOf(def("formula"), row({}, { p: 3 }))).toEqual([]);
});

describe("the days of a calendar", () => {
  const start: BasePropDef = { id: "start", name: "Start", type: "date" };
  const end: BasePropDef = { id: "end", name: "End", type: "date" };
  const span = (props: Record<string, unknown>, until?: BasePropDef) =>
    calendarSpan({ start, end: until }, row(props));

  test("a range's last day is included, so it ends when the next day starts", () => {
    expect(span({ start: { start: "2026-12-10" } })).toEqual({
      start: "2026-12-10",
      end: "2026-12-11",
      allDay: true,
    });
    expect(span({ start: { start: "2026-12-30", end: "2026-12-31" } })?.end).toBe("2027-01-01");
    expect(span({ start: { start: "2026-12-10" }, end: { start: "2026-12-12" } }, end)?.end).toBe(
      "2026-12-13",
    );
    // An end before the start leaves the row on the day it starts.
    expect(span({ start: { start: "2026-12-10" }, end: { start: "2026-12-01" } }, end)?.end).toBe(
      "2026-12-11",
    );
  });

  test("a time keeps its instant, and a day it lasts until is included", () => {
    const at = "2026-12-10T15:00:00.000Z";
    expect(span({ start: { start: at } })).toEqual({ start: at, end: undefined, allDay: false });
    expect(span({ start: { start: at, end: "2026-12-10T16:00:00.000Z" } })?.end).toBe(
      "2026-12-10T16:00:00.000Z",
    );
    expect(span({ start: { start: at }, end: { start: "2026-12-12" } }, end)?.end).toBe(
      new Date(2026, 11, 13).toISOString(),
    );
  });

  test("a row with no date is not on it", () => {
    expect(span({})).toBeNull();
    expect(span({ start: null })).toBeNull();
    expect(span({ end: { start: "2026-12-12" } }, end)).toBeNull();
  });

  test("the window asks the server for a day more on each side", () => {
    const from = new Date(2026, 10, 30);
    const to = new Date(2027, 0, 4);
    const own = { prop: "start", op: "overlaps", value: ["2026-11-29", "2027-01-04"] };
    expect(calendarWindow({ start, end: undefined }, from, to)).toEqual(own as BaseFilter);
    const both = calendarWindow({ start, end }, from, to);
    expect(both).toEqual({
      or: [
        own,
        {
          and: [
            { prop: "start", op: "on_or_before", value: "2027-01-04" },
            { prop: "end", op: "on_or_after", value: "2026-11-29" },
          ],
        },
      ],
    } as BaseFilter);
    expect(checkFilter(both as Filter, [start, end] as PropDef[])).toEqual([]);
  });
});
