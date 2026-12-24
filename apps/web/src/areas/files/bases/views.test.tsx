// The chart, the form and the calendar of a base, as a person uses them: the server's totals, a row sent
// from a form, and a month with more rows than one answer holds.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import type { BasePropDef, BaseViewConfig, BaseViewType } from "@vanr/contract";
import { EXAMPLE_PASSWORD } from "../../../../dev/fake-server.ts";
import { type App, newServer, renderApp } from "../../../../test/app.tsx";
import { writeFormula } from "../../../../test/formula.ts";
import { type KeyValueStore, memoryStore } from "../../../platform/storage.ts";
import { shiftDay } from "./model.ts";
import { fromMore, newView, openDrawer, switchView } from "./testing.ts";

const W = "/workspace/workspace_birchwood";
const ana = { type: "person", id: "usr_ana" } as const;

/** The seeded Tasks base opened on a view of its own. */
async function openView(
  type: BaseViewType,
  config: BaseViewConfig,
  {
    defs = [],
    rows = [],
    languages,
    server = newServer(),
    tabStore = memoryStore(),
  }: {
    defs?: BasePropDef[];
    rows?: Record<string, unknown>[];
    languages?: string[];
    server?: ReturnType<typeof newServer>;
    tabStore?: KeyValueStore;
  } = {},
) {
  const tasks = server.bases.bases[0];
  const first = tasks?.views[0];
  if (tasks === undefined || first === undefined) throw new Error("no seeded base");
  tasks.table.defs.push(...defs);
  for (const { name, ...props } of rows)
    server.bases.row(tasks, { [tasks.table.titlePropId]: name, ...props }, ana);
  const view = { ...first, id: "dbv_mine", name: "Mine", type, config };
  tasks.views.push(view);
  const app = await renderApp({
    path: `${W}/bases/${tasks.id}?view=${view.id}`,
    signedInAs: "usr_ana",
    server,
    tabStore,
    ...(languages !== undefined && { languages }),
  });
  const bodies = (method: string) =>
    server.calls
      .filter((call) => call.method === method)
      .map((call) => call.params as Record<string, unknown>);
  return { app, server, tasks, view, bodies };
}

const values = async (name = "Chart values") =>
  within(await screen.findByRole("list", { name }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

describe("a chart", () => {
  test("a new one counts the rows by status, and its options change what it adds up", async () => {
    const server = newServer();
    const tasks = server.bases.bases[0];
    const app = await renderApp({ path: `${W}/bases/${tasks?.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await newView(app, "Chart");
    expect(await values()).toEqual(["To do: 1", "Done: 1"]);
    const dialog = await openDrawer(app, "Chart options", "Chart options");
    await app.user.selectOptions(within(dialog).getByRole("combobox", { name: "Show" }), "Sum");
    await app.user.selectOptions(within(dialog).getByRole("combobox", { name: "Draw as" }), "Donut");
    await app.user.keyboard("{Escape}");
    await waitFor(async () => expect(await values()).toEqual(["To do: 2", "Done: 3"]));
    expect(screen.getByText("Sum of Hours by Status")).toBeDefined();
    expect(screen.queryByText("Only groups above zero have a slice.") === null).toBe(true);
    await waitFor(() =>
      expect(tasks?.views.at(-1)?.config.chart).toEqual({
        kind: "donut",
        x: "status",
        y: "hours",
        agg: "sum",
      }),
    );
  });

  test("its totals come from the server, over more rows than a page holds", async () => {
    const { bodies } = await openView(
      "chart",
      { chart: { kind: "column", x: "status", y: "hours", agg: "sum" } },
      { rows: Array.from({ length: 450 }, (_, n) => ({ name: `T${n}`, status: "doing", hours: 2 })) },
    );
    expect(await values()).toEqual(["To do: 2", "Done: 3", "Doing: 900"]);
    expect(bodies("createBaseTableAggregate")[0]).toMatchObject({ x: "status", y: "hours", agg: "sum" });
    expect(bodies("createBaseTableQuery")).toEqual([]);
  });

  test.each([
    ["column", ".recharts-bar-rectangle", 2],
    ["bar", ".recharts-bar-rectangle", 2],
    ["line", ".recharts-line-curve", 1],
    ["donut", ".recharts-pie-sector", 2],
  ] as const)("%s draws its marks", async (kind, mark, count) => {
    // Nothing has a size without a browser, and a chart draws only inside one.
    const size = { clientWidth: 640, clientHeight: 320 };
    for (const [side, value] of Object.entries(size))
      Object.defineProperty(HTMLElement.prototype, side, { configurable: true, value });
    try {
      await openView("chart", { chart: { kind, x: "status", y: "hours", agg: "max" } });
      expect(await values()).toEqual(["To do: 2", "Done: 3"]);
      const chart = screen.getByRole("region", { name: "Mine" });
      await waitFor(() => expect(chart.querySelectorAll(mark)).toHaveLength(count));
      if (kind !== "line") return;
      fireEvent.focus(chart.querySelector(".recharts-surface") as Element);
      const active = () => chart.querySelector(".recharts-active-dot circle");
      await waitFor(() => expect(active()?.getAttribute("stroke")).toBe("var(--vr-bg-canvas)"));
    } finally {
      for (const side of Object.keys(size)) Reflect.deleteProperty(HTMLElement.prototype, side);
    }
  });

  test.each([
    ["count", "2", "Number of rows"],
    ["sum", "5", "Sum of Hours"],
    ["avg", "2.5", "Average of Hours"],
    ["min", "2", "Smallest of Hours"],
    ["max", "3", "Largest of Hours"],
  ] as const)("one number shows the %s of every row", async (agg, value, measure) => {
    const { bodies } = await openView("chart", { chart: { kind: "number", x: "status", y: "hours", agg } });
    const chart = await screen.findByRole("region", { name: "Mine" });
    expect(chart.textContent).toBe(`${value}${measure}`);
    expect(bodies("createBaseTableAggregate")[0]).toMatchObject({ x: null, agg });
  });

  test("a group with no number says so, and one past what a number holds too", async () => {
    const huge = { status: "doing", hours: Number.MAX_VALUE };
    const rows = [{ name: "Vast" }, { name: "Big", ...huge }, { name: "Bigger", ...huge }];
    const first = await openView(
      "chart",
      { chart: { kind: "column", x: "status", y: "hours", agg: "sum" } },
      { rows },
    );
    expect(await values()).toContain("Doing: Too large to show");
    first.app.unmount();
    await openView("chart", { chart: { kind: "donut", x: "status", y: "hours", agg: "max" } }, { rows });
    expect(await values()).toContain("No Status: No value");
    expect(screen.getByText("Only groups above zero have a slice.")).toBeDefined();
  });

  test.each([
    [1e307, /^Doing: 10(,000)+$/],
    [0.0012345, /^Doing: 0\.00123$/],
  ])("an average of %p shows as a number", async (hours, shown) => {
    const chart = { kind: "column", x: "status", y: "hours", agg: "avg" } as const;
    await openView("chart", { chart }, { rows: [{ status: "doing", hours }] });
    expect((await values()).at(-1)).toMatch(shown);
  });

  test("over a linked base, the count is the view's, or none", async () => {
    const server = newServer();
    Object.assign(server.bases.bases[0] ?? {}, { linked: true });
    const { app, tasks, view } = await openView("chart", { chart: { kind: "number" } }, { server });
    expect(await screen.findByText(/^2 rows Linked view/)).toBeDefined();
    app.unmount();
    view.type = "form";
    await renderApp({ path: `${W}/bases/${tasks.id}?view=${view.id}`, signedInAs: "usr_ana", server });
    expect((await screen.findByText(/Linked view: edits/)).textContent).not.toMatch(/\d/);
  });

  test.each(["chart", "form", "calendar"] as const)("a %s: a formula is tried on a row", async (type) => {
    const { app, bodies } = await openView(type, {});
    await screen.findByRole("button", { name: "More actions" });
    const drawer = await openDrawer(app, "Properties", "Properties");
    await app.user.click(within(drawer).getByRole("button", { name: "New property" }));
    expect(bodies("createBaseTableQuery")).toMatchObject([{ limit: 1 }]);
    const dialog = within(await screen.findByRole("dialog"));
    await app.user.selectOptions(dialog.getByRole("combobox", { name: "Type" }), "Formula");
    await writeFormula(await dialog.findByRole("textbox", { name: "Formula" }), "1+2");
    expect(await dialog.findByText("On the first row: 3")).toBeDefined();
  });

  test("an average of percentages keeps the decimals of its format", async () => {
    await openView(
      "chart",
      { chart: { kind: "number", y: "share", agg: "avg" } },
      {
        defs: [{ id: "share", name: "Share", type: "number", numberFormat: "percent" }],
        rows: [{ name: "One", share: 0.1234 }],
      },
    );
    expect((await screen.findByRole("region", { name: "Mine" })).textContent).toBe("12.34%Average of Share");
  });

  test("groups people by who they are, and adds up a rollup", async () => {
    const jonas = { type: "person", id: "usr_jonas" };
    const people = await openView(
      "chart",
      { chart: { kind: "bar", x: "owner" } },
      {
        defs: [{ id: "owner", name: "Owner", type: "person" }],
        rows: [
          { name: "One", owner: [ana] },
          { name: "Two", owner: [jonas] },
          { name: "Three", owner: [jonas] },
        ],
      },
    );
    await waitFor(async () =>
      expect(await values()).toEqual([
        "No Owner: 2",
        "Ana Beatriz Souza: 1",
        expect.stringMatching(/^Jonas.*: 2$/),
      ]),
    );
    people.app.unmount();
    const server = newServer();
    const projects = server.bases.bases[1];
    const first = projects?.views[0];
    if (projects === undefined || first === undefined) throw new Error("no seeded base");
    const config: BaseViewConfig = { chart: { kind: "number", y: "total", agg: "sum" } };
    projects.views.push({ ...first, id: "dbv_total", name: "Total", type: "chart", config });
    await renderApp({ path: `${W}/bases/${projects.id}?view=dbv_total`, signedInAs: "usr_ana", server });
    expect((await screen.findByRole("region", { name: "Total" })).textContent).toBe("5Sum of Total hours");
  });

  test("without the number it adds up, it asks for one and sends nothing", async () => {
    const { bodies } = await openView("chart", {
      chart: { kind: "column", x: "status", y: null, agg: "sum" },
    });
    await screen.findByText("This chart needs a number property. Choose one under Chart options.");
    expect(bodies("createBaseTableAggregate")).toEqual([]);
  });

  test("a row someone else adds changes it without a reload", async () => {
    const { app, server, tasks } = await openView("chart", { chart: { kind: "column", x: "status" } });
    expect(await values()).toEqual(["To do: 1", "Done: 1"]);
    await waitFor(() => expect(app.server.openSockets().length).toBe(1));
    await act(async () => {
      server.bases.row(tasks, { status: "todo" }, { type: "person", id: "usr_jonas" });
      server.emit("workspace_birchwood", { type: "base.rows", baseId: tasks.id, tableId: tasks.table.id });
    });
    await waitFor(async () => expect(await values()).toEqual(["To do: 2", "Done: 1"]));
  });

  test("failed: says so, with a retry that works", async () => {
    const server = newServer();
    server.force(
      "createBaseTableAggregate",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
    );
    const { app } = await openView("chart", { chart: { kind: "bar", x: "status" } }, { server });
    expect(await screen.findByText("The chart could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await values()).toEqual(["To do: 1", "Done: 1"]);
  });
});

describe("a group's properties", () => {
  test("the group panel leaves out list formulas and rollups, but keeps the rest", async () => {
    const defs: BasePropDef[] = [
      { id: "tags", name: "Tags", type: "multi_select" },
      { id: "doc", name: "Doc", type: "file" },
      { id: "owner", name: "Owner", type: "person" },
      { id: "choice", name: "Choice", type: "select" },
      {
        id: "list_formula",
        name: "List formula",
        type: "formula",
        formula: { expression: "[]", resultType: "list" },
      },
      {
        id: "list_rollup",
        name: "List rollup",
        type: "rollup",
        rollup: {
          relationPropId: "tasks",
          targetPropId: "name",
          fn: "show_original",
          resultType: "list",
        },
      },
      {
        id: "text_formula",
        name: "Text formula",
        type: "formula",
        formula: { expression: 'prop("Name")', resultType: "text" },
      },
      {
        id: "number_formula",
        name: "Number formula",
        type: "formula",
        formula: { expression: "1 + 1", resultType: "number" },
      },
    ];
    const { app } = await openView("table", {}, { defs });
    await screen.findByRole("table", { name: "Mine" });
    const drawer = await openDrawer(app, "Group", "Group");
    const select = within(drawer).getByRole("combobox", { name: "Group rows by" });
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["No group", "Name", "Status", "Hours", "Owner", "Choice", "Text formula", "Number formula"]);
  });
});

describe("a form", () => {
  test("asks for the fields it was given, in order, and sends them as a new row", async () => {
    const { app, tasks } = await openView(
      "form",
      { formProps: ["hours", "db_0001_title", "gone", "due", "status"] },
      {
        defs: [
          { id: "due", name: "Due", type: "date" },
          { id: "link", name: "Link", type: "url" },
        ],
      },
    );
    const form = await screen.findByRole("form", { name: "Mine" });
    expect([...form.querySelectorAll("label")].map((label) => label.textContent)).toEqual([
      "Hours",
      "Name",
      "Due",
      "Status",
    ]);
    await app.user.type(within(form).getByRole("textbox", { name: "Hours" }), "1,5");
    await app.user.type(within(form).getByRole("textbox", { name: "Name" }), "Fold");
    await app.user.selectOptions(within(form).getByRole("combobox", { name: "Status" }), "Doing");
    await app.user.click(within(form).getByRole("button", { name: "Add row" }));
    expect((await within(form).findByRole("status")).textContent).toBe("Row added.");
    expect(tasks.rows[2]?.props).toEqual({ hours: 1.5, [tasks.table.titlePropId]: "Fold", status: "doing" });
    // Ready for the next one.
    expect((within(form).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("");
    await app.user.click(within(form).getByRole("button", { name: "Open the row" }));
    await screen.findByRole("dialog", { name: "Row" });
    expect(app.address()).toContain(`row=${tasks.rows[2]?.id}`);
  });

  test("a value that does not fit is named and not sent, then sent once it fits", async () => {
    const { app, tasks } = await openView("form", {}, { defs: [{ id: "link", name: "Link", type: "url" }] });
    const form = await screen.findByRole("form", { name: "Mine" });
    const send = within(form).getByRole("button", { name: "Add row" });
    await app.user.click(send);
    expect((await within(form).findByRole("alert")).textContent).toBe("Fill in at least one field.");
    const hours = within(form).getByRole("textbox", { name: "Hours" });
    await app.user.type(hours, "lots");
    await app.user.type(within(form).getByRole("textbox", { name: "Link" }), "javascript:alert(1){Enter}");
    expect(await within(form).findByText("Type a number.")).toBeDefined();
    expect(within(form).getByText(/Type a web address/)).toBeDefined();
    expect(hours.getAttribute("aria-invalid")).toBe("true");
    expect(tasks.rows).toHaveLength(2);
    await app.user.clear(hours);
    await app.user.type(hours, "4");
    expect(hours.getAttribute("aria-invalid")).not.toBe("true");
    const link = within(form).getByRole("textbox", { name: "Link" });
    await app.user.clear(link);
    await app.user.type(link, "https://vanr.test/");
    await app.user.click(send);
    await within(form).findByText("Row added.");
    expect(tasks.rows[2]?.props).toEqual({ hours: 4, link: "https://vanr.test/" });
    await app.user.click(send);
    await within(form).findByText("Fill in at least one field.");
    expect(within(form).queryByText("Row added.") === null).toBe(true);
  });

  test("a refused row keeps what was typed, and sending twice adds one row", async () => {
    const { app, server, tasks } = await openView("form", {});
    const form = await screen.findByRole("form", { name: "Mine" });
    const name = within(form).getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    const send = within(form).getByRole("button", { name: "Add row" });
    server.force("createBaseTableRow", { kind: "error", status: 409, code: "base.too_many_rows" });
    await app.user.type(name, "Fold");
    await app.user.click(send);
    expect((await within(form).findByRole("alert")).textContent).toBe(
      "This base has as many rows as it can hold.",
    );
    expect(name.value).toBe("Fold");
    const held = server.hold("createBaseTableRow");
    await app.user.dblClick(send);
    await app.user.type(name, "{Enter}");
    held.release();
    await within(form).findByText("Row added.");
    expect(tasks.rows).toHaveLength(3);
  });

  const box = (name: string) => screen.findByRole<HTMLInputElement>("textbox", { name });
  const send = (app: App) => app.user.click(screen.getByRole("button", { name: "Add row" }));
  test("a checkbox ticked and unticked is a no; one never touched is no answer", async () => {
    const defs: BasePropDef[] = [{ id: "ready", name: "Ready", type: "checkbox" }];
    const { app, tasks } = await openView("form", {}, { defs });
    const check = await screen.findByRole("checkbox", { name: "Ready" });
    const sent = [{ ready: false }, { hours: 2, ready: false }, { hours: 3 }];
    for (const [index, props] of sent.entries()) {
      if (props.hours !== undefined) await app.user.type(await box("Hours"), String(props.hours));
      if (props.ready !== undefined) await app.user.dblClick(check);
      await send(app);
      await waitFor(() => expect(tasks.rows[2 + index]?.props).toEqual(props));
    }
  });

  test("with no answer from the server, it asks to look for the row before it sends another", async () => {
    const server = newServer();
    // The only list hides the row, and the form's own filter would too.
    const [grid] = server.bases.bases[0]?.views ?? [];
    const config: BaseViewConfig = {
      filter: { and: [{ prop: "status", op: "eq", value: "done" }] },
      quickFilters: [{ prop: "hours", op: "gt", value: 100 }],
    };
    if (grid) grid.config = structuredClone(config);
    const asks = { ...structuredClone(config), formProps: ["db_0001_title"] };
    const { app, tasks, view, bodies } = await openView("form", asks, { server });
    await app.user.type(await box("Name"), "Fold");
    server.force("createBaseTableRow", { kind: "offline" });
    await send(app);
    await screen.findByText("This row may already be saved");
    server.bases.row(tasks, { [tasks.table.titlePropId]: "Fold" }, ana);
    await app.user.type(await box("Name"), "{Enter}");
    expect(server.calls.filter((call) => call.method === "createBaseTableRow")).toHaveLength(1);
    expect(screen.queryAllByRole("button", { name: "Add row" }).length).toBe(0);
    await app.user.click(screen.getByRole("button", { name: "See the rows" }));
    const every = within(await screen.findByRole("table", { name: "Mine" }));
    expect(await every.findByDisplayValue("Fold")).toBeDefined();
    // Nothing here can change what the views keep.
    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    await screen.findByRole("menuitem", { name: "Export CSV" });
    for (const name of [/^Filter/, "Sort", "Group"])
      expect(screen.queryAllByRole("menuitem", { name }).length).toBe(0);
    await app.user.keyboard("{Escape}");
    const search = screen.getByRole("searchbox", { name: "Search rows by title" });
    await app.user.type(search, "no such row");
    await app.user.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(await screen.findByDisplayValue("Fold")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Back to the form" }));
    expect((await box("Name")).value).toBe("Fold");
    // The form's own tab ends it too, and so does any other way to another view.
    await app.user.click(screen.getByRole("button", { name: "See the rows" }));
    await switchView(app, view.name);
    expect((await box("Name")).value).toBe("Fold");
    await app.user.click(screen.getByRole("button", { name: "See the rows" }));
    // The file has the rows on screen, not the ones the form's filter keeps.
    await fromMore(app, "Export CSV");
    await waitFor(() => expect(bodies("exportBaseTable").map((each) => each.viewId)).toEqual([undefined]));
    const to = `${W}/bases/${tasks.id}`;
    await act(() => app.runtime.router.navigate({ to, search: { view: grid?.id } }));
    await screen.findByText(/No row matches/);
    await act(() => app.runtime.router.navigate({ to, search: { view: view.id } }));
    expect((await box("Name")).value).toBe("Fold");
    expect(tasks.views.map((each) => each.config)).toEqual([config, asks]);
    expect(server.calls.filter((call) => call.method === "updateBaseView")).toEqual([]);
    await app.user.click(screen.getByRole("button", { name: "It is not there: send again" }));
    await waitFor(() => expect(tasks.rows).toHaveLength(4));
    await screen.findByText("Row added.");
    server.force("createBaseTableRow", { kind: "error", status: 502, code: "bad_gateway" });
    await app.user.type(await box("Name"), "Iron");
    await send(app);
    await app.user.click(await screen.findByRole("button", { name: "It is there: clear the form" }));
    expect([(await box("Name")).value, screen.queryAllByRole("alert").length]).toEqual(["", 0]);
    expect(app.runtime.drafts.read(`bases.form.workspace_birchwood.${tasks.id}.${view.id}`)).toBeUndefined();
  });

  test.each(["switch", "address"])(
    "a search among its rows ends with them, left by the view %s",
    async (by) => {
      const { app, server, tasks } = await openView("form", {});
      await app.user.type(await box("Name"), "Fold");
      server.force("createBaseTableRow", { kind: "offline" });
      await send(app);
      await app.user.click(await screen.findByRole("button", { name: "See the rows" }));
      const search = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Search rows by title" });
      await app.user.type(search(), "no such row");
      await screen.findByText(/No row matches/);
      if (by === "switch") await switchView(app, "Grid");
      else {
        const to = `${W}/bases/${tasks.id}`;
        await act(() => app.runtime.router.navigate({ to, search: { view: tasks.views[0]?.id } }));
      }
      const grid = within(await screen.findByRole("table", { name: "Grid" }));
      expect(search().value).toBe("");
      await waitFor(() => expect(grid.getAllByRole("textbox", { name: /Name/ })).toHaveLength(2));
    },
  );

  test.each([
    ["saved", undefined],
    ["refused", { kind: "error", status: 409, code: "base.too_many_rows" }],
    ["lost", { kind: "offline" }],
  ] as const)(
    "a row %s after its form was left and opened again leaves the new draft",
    async (end, forced) => {
      const { app, server, tasks, view } = await openView("form", {});
      const leave = async () => {
        await switchView(app, "Grid");
        await screen.findByRole("table", { name: "Grid" });
        await switchView(app, view.name);
      };
      await app.user.type(await box("Name"), "First");
      await app.user.type(await box("Hours"), "2");
      const held = server.hold("createBaseTableRow");
      if (forced !== undefined) server.force("createBaseTableRow", forced);
      await send(app);
      await leave();
      // The row is still on its way: nothing is sent twice, and nothing is called lost.
      await app.user.clear(await box("Name"));
      await app.user.type(await box("Name"), "Second unsent{Enter}");
      expect(screen.queryAllByText("This row may already be saved").length).toBe(0);
      expect(server.calls.filter((call) => call.method === "createBaseTableRow")).toHaveLength(1);
      held.release();
      const hours = end === "saved" ? "" : "2";
      if (end === "lost") await screen.findByText("This row may already be saved");
      if (end === "refused") await screen.findByText("The row was not added");
      await waitFor(async () => expect((await box("Hours")).value).toBe(hours));
      expect((await box("Name")).value).toBe("Second unsent");
      app.unmount();
      await renderApp({ path: app.address(), signedInAs: "usr_ana", server, tabStore: app.tabStore });
      expect([(await box("Name")).value, (await box("Hours")).value]).toEqual(["Second unsent", hours]);
      expect(screen.queryAllByText("This row may already be saved").length).toBe(end === "lost" ? 1 : 0);
      expect(tasks.rows).toHaveLength(end === "saved" ? 3 : 2);
    },
  );

  test.each(["First", "Second"])(
    "a tab with no room from the %s draft on keeps the new one",
    async (full) => {
      const tabStore = memoryStore();
      const { setItem } = tabStore;
      let room = true;
      tabStore.setItem = (key, value) => {
        if (!room) throw new DOMException("full", "QuotaExceededError");
        setItem(key, value);
      };
      const { app, server, tasks, view } = await openView("form", {}, { tabStore });
      room = full !== "First";
      await app.user.type(await box("Name"), "First");
      const held = server.hold("createBaseTableRow");
      await send(app);
      room = false;
      await switchView(app, "Grid");
      await screen.findByRole("table", { name: "Grid" });
      await switchView(app, view.name);
      await app.user.clear(await box("Name"));
      await app.user.type(await box("Name"), "Second unsent");
      held.release();
      await waitFor(() => expect(tasks.rows).toHaveLength(3));
      await waitFor(() => expect(screen.getByRole("button", { name: "Add row" }).ariaBusy).not.toBe("true"));
      expect((await box("Name")).value).toBe("Second unsent");
      // Nothing of it is left for the next person.
      act(() => app.runtime.drafts.claim("usr_jonas"));
      expect(
        app.runtime.drafts.read(`bases.form.workspace_birchwood.${tasks.id}.${view.id}`),
      ).toBeUndefined();
    },
  );

  test("a row saved after its form was left leaves nothing to send again", async () => {
    const { app, server, tasks, view } = await openView("form", {});
    await app.user.type(await box("Name"), "First");
    const held = server.hold("createBaseTableRow");
    await send(app);
    await switchView(app, "Grid");
    held.release();
    await waitFor(() => expect(tasks.rows).toHaveLength(3));
    await switchView(app, view.name);
    await waitFor(async () => expect((await box("Name")).value).toBe(""));
  });

  test.each(["answer", "socket"])("the session's end, told by the %s, keeps what was typed", async (by) => {
    const server = newServer();
    server.blockConnections(by === "answer");
    const { app } = await openView("form", {}, { server });
    await app.user.type(await box("Name"), "Fold");
    const held = server.hold("createBaseTableRow");
    await send(app);
    await act(async () => server.expireSessions());
    held.release();
    await app.user.type(await screen.findByLabelText("Email"), "ana@birchwood.example");
    await app.user.type(screen.getByLabelText("Password"), EXAMPLE_PASSWORD);
    await app.user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await box("Name")).value).toBe("Fold");
    expect(screen.queryAllByText("This row may already be saved").length).toBe(by === "answer" ? 0 : 1);
    await app.user.click(screen.getByRole("button", { name: by === "answer" ? "Add row" : /send again/ }));
    await screen.findByText("Row added.");
    app.unmount();
    await renderApp({ path: app.address(), signedInAs: "usr_ana", server, tabStore: app.tabStore });
    expect((await box("Name")).value).toBe("");
  });

  test("what is typed while a row is sent stays for the next one", async () => {
    const { app, server, tasks } = await openView("form", {});
    const form = await screen.findByRole("form", { name: "Mine" });
    const box = (name: string) => within(form).getByRole("textbox", { name }) as HTMLInputElement;
    const held = server.hold("createBaseTableRow");
    await app.user.type(box("Name"), "Fold");
    await app.user.type(box("Hours"), "2{Enter}");
    await app.user.clear(box("Name"));
    await app.user.type(box("Name"), "Iron");
    held.release();
    await within(form).findByText("Row added.");
    expect(tasks.rows[2]?.props).toEqual({ [tasks.table.titlePropId]: "Fold", hours: 2 });
    expect([box("Name").value, box("Hours").value]).toEqual(["Iron", ""]);
  });

  test("linked rows picked in it show by name before the row exists", async () => {
    const server = newServer();
    const projects = server.bases.bases[1];
    const first = projects?.views[0];
    if (projects === undefined || first === undefined) throw new Error("no seeded base");
    projects.views.push({ ...first, id: "dbv_form", name: "Ask", type: "form", config: {} });
    const app = await renderApp({
      path: `${W}/bases/${projects.id}?view=dbv_form`,
      signedInAs: "usr_ana",
      server,
    });
    const form = await screen.findByRole("form", { name: "Ask" });
    // The rollup is worked out, never asked for.
    expect(within(form).queryByText("Total hours") === null).toBe(true);
    const tasks = within(form).getByRole("button", { name: "Tasks" });
    await app.user.click(tasks);
    const dialog = await screen.findByRole("dialog", { name: "Tasks" });
    await app.user.click(await within(dialog).findByRole("checkbox", { name: "Wash" }));
    await app.user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(tasks.textContent).toBe("Wash"));
    app.unmount();
    await renderApp({ path: app.address(), signedInAs: "usr_ana", server, tabStore: app.tabStore });
    expect((await screen.findByRole("button", { name: "Tasks" })).textContent).toBe("Wash");
  });

  test("its fields are chosen for everyone, and with none it says so", async () => {
    const { app, view, server } = await openView("form", { formProps: ["hours"] });
    await screen.findByRole("textbox", { name: "Hours" });
    expect(screen.queryByRole("searchbox", { name: "Search rows by title" }) === null).toBe(true);
    const fields = within(await openDrawer(app, "Form fields", "Form fields"));
    await app.user.click(fields.getByRole("switch", { name: "Status" }));
    await app.user.click(fields.getByRole("switch", { name: "Hours" }));
    await app.user.click(fields.getByRole("switch", { name: "Status" }));
    await waitFor(() =>
      expect(server.bases.bases[0]?.views.find((each) => each.id === view.id)?.config.formProps).toEqual([]),
    );
    expect(await screen.findByText(/This form asks for nothing yet/)).toBeDefined();
  });
});

describe("a calendar", () => {
  const due: BasePropDef = { id: "due", name: "Due", type: "date" };
  const until: BasePropDef = { id: "until", name: "Until", type: "date" };
  /** A day of the month the calendar opens on. */
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const event = (name: string | RegExp) => screen.findByRole("button", { name });
  /** The days a row's bar covers on screen. */
  const daysOf = (name: string) =>
    [...document.querySelectorAll<HTMLElement>("td[data-date]")]
      .filter((day) => [...day.querySelectorAll(".fc-event-title")].some((each) => each.textContent === name))
      .map((day) => day.dataset.date);

  test("a busy month comes whole: a row past the first answer shows, and opens beside the calendar", async () => {
    const { app, bodies, tasks } = await openView(
      "calendar",
      { dateProp: "due", groupBy: { prop: "status" } },
      {
        defs: [due],
        rows: [
          ...Array.from({ length: 430 }, (_, n) => ({ name: `T${n}`, due: { start: `${month}-12` } })),
          { name: "Last one", due: { start: `${month}-20` } },
          { name: "Long ago", due: { start: "2001-02-03" } },
        ],
      },
    );
    await app.user.click(await event("Last one"));
    await screen.findByRole("dialog", { name: "Row" });
    expect(app.address()).toContain(
      `row=${tasks.rows.find((row) => Object.values(row.props).includes("Last one"))?.id}`,
    );
    const asked = bodies("createBaseTableQuery");
    expect(asked.map((body) => body.cursor)).toEqual([null, "200", "400"]);
    // A grouped answer is cut per group, so the window is never grouped.
    expect(asked[0]).toMatchObject({ groupBy: null, within: { prop: "due", op: "overlaps" } });
    expect(screen.queryByText("Long ago") === null).toBe(true);
  });

  test("a range covers its last day, whether it ends in its own date or in another property", async () => {
    // From a Sunday to the Monday that starts the next week: the last day is a bar of its own.
    const monday = new Date(now.getFullYear(), now.getMonth(), 8);
    monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7));
    const last = `${month}-${String(monday.getDate()).padStart(2, "0")}`;
    const sunday = shiftDay(last, -1);
    await openView(
      "calendar",
      { dateProp: "due", endProp: "until" },
      {
        defs: [due, until],
        rows: [
          { name: "Own", due: { start: sunday, end: last } },
          { name: "Other", due: { start: sunday }, until: { start: last } },
          { name: "Day", due: { start: sunday } },
        ],
      },
    );
    await waitFor(() => expect(daysOf("Own")).toEqual([sunday, last]));
    expect(daysOf("Other")).toEqual([sunday, last]);
    expect(daysOf("Day")).toEqual([sunday]);
  });

  test("another month asks for its own days", async () => {
    const before = new Date(now.getFullYear(), now.getMonth() - 2, 15);
    const day = `${before.getFullYear()}-${String(before.getMonth() + 1).padStart(2, "0")}-15`;
    const { app } = await openView(
      "calendar",
      { dateProp: "due" },
      { defs: [due], rows: [{ name: "Earlier", due: { start: day } }] },
    );
    const calendar = await screen.findByRole("region", { name: "Mine" });
    expect(screen.queryByText("Earlier") === null).toBe(true);
    await app.user.click(within(calendar).getByRole("button", { name: "Previous month" }));
    await app.user.click(within(calendar).getByRole("button", { name: "Previous month" }));
    expect(await event("Earlier")).toBeDefined();
    expect(daysOf("Earlier")).toEqual([day]);
    await app.user.click(within(calendar).getByRole("button", { name: "Today" }));
    await waitFor(() => expect(screen.queryByText("Earlier") === null).toBe(true));
  });

  test("a page that fails keeps what came, says so and goes on from there", async () => {
    const server = newServer();
    server.force(
      "createBaseTableQuery",
      { kind: "error", status: 500, code: "internal" },
      1 + QUERY_RETRIES,
      (body) => body.cursor === "200",
    );
    const { app } = await openView(
      "calendar",
      { dateProp: "due" },
      {
        server,
        defs: [due],
        rows: Array.from({ length: 201 }, (_, n) => ({
          name: `T${n}`,
          due: { start: `${month}-${n === 200 ? "20" : "12"}` },
        })),
      },
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The rows could not be loaded");
    expect(await event("T0")).toBeDefined();
    expect(screen.queryByText("T200") === null).toBe(true);
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await event("T200")).toBeDefined();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("it can place rows by when they were made", async () => {
    const server = newServer();
    const wash = server.bases.bases[0]?.rows[0];
    if (wash) wash.createdAt = now.toISOString();
    await openView(
      "calendar",
      { dateProp: "made" },
      { server, defs: [{ id: "made", name: "Made", type: "created_time" }] },
    );
    expect(await event(/Wash/)).toBeDefined();
  });

  test("a new one takes the base's date; without one it says what to add", async () => {
    const { app, tasks } = await openView("table", {}, { defs: [due] });
    await newView(app, "Calendar");
    await waitFor(() => expect(tasks.views.at(-1)?.config).toEqual({ dateProp: "due" }));
    expect(await screen.findByRole("button", { name: "Previous month" })).toBeDefined();
    app.unmount();
    await openView("calendar", {});
    expect(await screen.findByText(/A calendar needs a date property/)).toBeDefined();
  });

  test("shiftDay crosses months and leap days", () => {
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDay("2028-03-01", -1)).toBe("2028-02-29");
  });
});

describe("as visões em português", () => {
  test("gráfico, formulário e calendário falam a língua da pessoa", async () => {
    const pt = { languages: ["pt-BR"] };
    const chart = await openView(
      "chart",
      { chart: { kind: "donut", x: "status", y: "hours", agg: "avg" } },
      pt,
    );
    expect(await values("Valores do gráfico")).toEqual(["To do: 2", "Done: 3"]);
    expect(screen.getByText("Média de Hours por Status")).toBeDefined();
    chart.app.unmount();
    const form = await openView("form", {}, pt);
    expect(await screen.findByRole("button", { name: "Adicionar linha" })).toBeDefined();
    form.app.unmount();
    await openView(
      "calendar",
      { dateProp: "due" },
      { ...pt, defs: [{ id: "due", name: "Due", type: "date" }] },
    );
    expect(await screen.findByRole("button", { name: "Mês anterior" })).toBeDefined();
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(new Date()),
      }),
    ).toBeDefined();
  });
});

describe("virtualized list and gallery", () => {
  function mockLayout({ height, width }: { height: number; width: number }) {
    const props = ["clientHeight", "offsetHeight", "clientWidth"] as const;
    const saved = props.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    const current = { height, width };
    for (const name of ["clientHeight", "offsetHeight"] as const) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          if (this.id === "content") return current.height;
          if (this.classList.contains("bases__item")) return 56;
          if (this.classList.contains("bases__card")) return 108;
          if (this.classList.contains("bases__group-head")) return 36;
          return 0;
        },
      });
    }
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.id === "content" || this.classList.contains("bases__gallery")) return current.width;
        return 0;
      },
    });
    return {
      setWidth(next: number) {
        current.width = next;
      },
      restore() {
        for (const [index, name] of props.entries()) {
          const prev = saved[index];
          if (prev === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
          else Object.defineProperty(HTMLElement.prototype, name, prev);
        }
      },
    };
  }

  const scrollContent = async (top: number) => {
    const page = document.getElementById("content") as HTMLElement;
    await act(async () => {
      page.scrollTop = top;
      page.dispatchEvent(new Event("scroll"));
    });
  };

  test("falls back to full DOM mount in ListView and GalleryView when scroller clientHeight is 0", async () => {
    const rows = Array.from({ length: 38 }, (_, n) => ({
      name: `Item ${n}`,
      status: n % 2 === 0 ? "todo" : "done",
      hours: n + 1,
    }));
    const listView = await openView("list", {}, { rows });
    const list = await screen.findByRole("list", { name: "Mine" });
    expect(list.querySelectorAll("li.bases__item")).toHaveLength(40);
    expect(within(list).getByRole("button", { name: "Item 37" })).toBeDefined();
    listView.app.unmount();

    await openView("gallery", { groupBy: { prop: "status" } }, { rows });
    await screen.findByRole("heading", { name: "To do 20" });
    expect(document.querySelectorAll("li.bases__card")).toHaveLength(40);
    expect(screen.getByRole("heading", { name: "Done 20" })).toBeDefined();
  });

  test("ListView virtualizes ungrouped and grouped rows when scroller has height and mounts bottom items on scroll", async () => {
    const layout = mockLayout({ height: 600, width: 1000 });
    try {
      const rows = Array.from({ length: 178 }, (_, n) => ({
        name: `Row ${n}`,
        status: n < 89 ? "todo" : "done",
        hours: n + 1,
      }));
      const ungrouped = await openView("list", {}, { rows });
      const list = await screen.findByRole("list", { name: "Mine" });
      const mountedCount = () => list.querySelectorAll("li.bases__item").length;
      expect(mountedCount()).toBeLessThan(40);
      expect(within(list).queryByRole("button", { name: "Row 177" }) === null).toBe(true);
      expect(Number.parseInt(list.style.paddingBottom, 10)).toBeGreaterThan(0);

      await scrollContent(180 * 56);
      await waitFor(() => expect(within(list).queryByRole("button", { name: "Row 177" })).not.toBeNull());
      expect(within(list).queryByRole("button", { name: "Wash" }) === null).toBe(true);
      expect(Number.parseInt(list.style.paddingTop, 10)).toBeGreaterThan(0);
      expect(mountedCount()).toBeLessThan(40);
      ungrouped.app.unmount();

      await openView("list", { groupBy: { prop: "status" } }, { rows });
      await screen.findByRole("heading", { name: "To do 90" });
      expect(document.querySelectorAll("li.bases__item").length).toBeLessThan(40);
      expect(screen.queryByRole("heading", { name: "Done 90" }) === null).toBe(true);

      await scrollContent(95 * 56);
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Done 90" })).not.toBeNull());
      expect(document.querySelectorAll("li.bases__item").length).toBeLessThan(40);
    } finally {
      layout.restore();
    }
  });

  test("GalleryView virtualizes grouped cards using responsive column count and adapts on resize", async () => {
    const layout = mockLayout({ height: 600, width: 1000 });
    try {
      const rows = Array.from({ length: 178 }, (_, n) => ({
        name: `Card ${n}`,
        status: n < 89 ? "todo" : "done",
        hours: n + 1,
      }));
      await openView("gallery", { groupBy: { prop: "status" } }, { rows });
      await screen.findByRole("heading", { name: "To do 90" });
      const gallery = () => document.querySelector<HTMLElement>(".bases__gallery");
      // 1000px width with 14rem (224px) cards and 0.75rem (12px) gap fits 4 columns.
      expect(gallery()?.style.gridTemplateColumns).toBe("repeat(4, minmax(0, 1fr))");
      expect(document.querySelectorAll("li.bases__card").length).toBeLessThan(80);
      expect(screen.queryByRole("heading", { name: "Done 90" }) === null).toBe(true);

      // Narrowing to 500px changes grid to 2 columns and shifts rows further down.
      layout.setWidth(500);
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
      });
      await waitFor(() => expect(gallery()?.style.gridTemplateColumns).toBe("repeat(2, minmax(0, 1fr))"));

      await scrollContent(50 * 120);
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Done 90" })).not.toBeNull());
      expect(document.querySelectorAll("li.bases__card").length).toBeLessThan(60);
    } finally {
      layout.restore();
    }
  });
});
