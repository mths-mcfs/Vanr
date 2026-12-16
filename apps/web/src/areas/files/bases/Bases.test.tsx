// Bases as a person uses them: the list and a new base, the grid with cells edited in place, a property
// added (with a relation and a rollup shown from another base), a board grouped by status, a row's
// panel and page, and a change made elsewhere showing up without a reload.
import { describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QUERY_RETRIES } from "@vanr/client/react";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { writeFormula } from "../../../../test/formula.ts";
import { fromMore, newView, openDrawer, switchView } from "./testing.ts";

const W = "/workspace/workspace_birchwood";
const ids = (server: ReturnType<typeof newServer>) => {
  const [tasks, projects] = server.bases.bases;
  if (tasks === undefined || projects === undefined) throw new Error("no seeded bases");
  return { tasks, projects };
};

describe("the list of bases", () => {
  test("shows each base with its rows and opens it", async () => {
    const server = newServer();
    const app = await renderApp({ path: `${W}/bases`, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Bases" });
    const list = await screen.findByRole("list", { name: "Bases" });
    const [tasksRow, projectsRow] = within(list)
      .getAllByRole("listitem")
      .map((item) => item.textContent ?? "");
    expect(tasksRow).toStartWith("TasksLast changed");
    expect(tasksRow).toEndWith("2 rows");
    expect(projectsRow).toStartWith("Projects");
    expect(projectsRow).toEndWith("1 row");
    await app.user.click(within(list).getByRole("link", { name: /^Tasks/ }));
    await screen.findByRole("button", { name: "Rename Tasks" });
    const { tasks } = ids(server);
    await waitFor(() => expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`));
    expect(document.title).toBe("Tasks | Birchwood Labs | Vanr");
  });

  test("empty: says what a base is, and a new one opens once it has a name", async () => {
    const server = newServer();
    server.bases.bases = [];
    const app = await renderApp({ path: `${W}/bases`, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No bases yet")).toBeDefined();
    await app.user.click(screen.getAllByRole("button", { name: "New base" })[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog", { name: "New base" });
    const create = within(dialog).getByRole("button", { name: "Create base" });
    expect(create.hasAttribute("disabled")).toBe(true);
    await app.user.type(within(dialog).getByRole("textbox", { name: /Name/ }), "Suppliers");
    await app.user.click(create);
    await screen.findByRole("button", { name: "Rename Suppliers" });
    expect(await screen.findByText("No rows yet")).toBeDefined();
  });

  test("failed: says so, with a retry that works", async () => {
    const server = newServer();
    server.force("listBases", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    const app = await renderApp({ path: `${W}/bases`, signedInAs: "usr_ana", server });
    const alert = await within(screen.getByRole("main")).findByRole("alert");
    expect(alert.textContent).toContain("The bases could not be loaded");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("list", { name: "Bases" });
  });
});

describe("a base", () => {
  test("the grid edits a cell in place and keeps the server's answer", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(
      within(grid)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Name", "Status", "Hours", ""]);
    expect(within(grid).getByRole("button", { name: "New property" })).toBeDefined();
    const hours = within(grid).getByRole("textbox", { name: "Hours of Wash" }) as HTMLInputElement;
    await app.user.clear(hours);
    await app.user.type(hours, "4,5{Enter}");
    await waitFor(() => expect(tasks.rows[0]?.props.hours).toBe(4.5));
    const calls = server.calls.filter((call) => call.method === "updateBaseRow").length;
    await app.user.clear(hours);
    await app.user.type(hours, "lots{Enter}");
    expect(hours.value).toBe("4.5");
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(calls);
    await app.user.selectOptions(within(grid).getByRole("combobox", { name: "Status of Wash" }), "Doing");
    await waitFor(() => expect(tasks.rows[0]?.props.status).toBe("doing"));
  });

  test("a relation shows the linked rows' titles and a rollup sums their hours", async () => {
    const server = newServer();
    const { projects } = ids(server);
    await renderApp({ path: `${W}/bases/${projects.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(within(grid).getByRole("button", { name: "Tasks of Home" }).textContent).toBe("Wash, Dry");
    const row = within(grid).getAllByRole("row")[1];
    expect(row?.textContent).toContain("5");
  });

  test("a new property: a name already taken is refused, then the column shows", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await app.user.click(screen.getByRole("button", { name: "New property" }));
    const dialog = await screen.findByRole("dialog", { name: "New property" });
    const name = within(dialog).getByRole("textbox", { name: /Name/ });
    await app.user.type(name, "hours");
    expect(within(dialog).getByText("Another property already has this name.")).toBeDefined();
    expect(within(dialog).getByRole("button", { name: "Save property" }).hasAttribute("disabled")).toBe(true);
    await app.user.clear(name);
    await app.user.type(name, "Due");
    await app.user.selectOptions(within(dialog).getByRole("combobox", { name: "Type" }), "Date");
    await app.user.click(within(dialog).getByRole("button", { name: "Save property" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    const grid = screen.getByRole("table", { name: "Grid" });
    await waitFor(() =>
      expect(
        within(grid)
          .getAllByRole("columnheader")
          .map((cell) => cell.textContent),
      ).toEqual(["Name", "Status", "Hours", "Due", ""]),
    );
  });

  test("a formula's result is previewed on the first row while it is typed", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await app.user.click(screen.getByRole("button", { name: "New property" }));
    const dialog = await screen.findByRole("dialog", { name: "New property" });
    await app.user.selectOptions(within(dialog).getByRole("combobox", { name: "Type" }), "Formula");
    const formula = await within(dialog).findByRole("textbox", { name: "Formula" });
    await writeFormula(formula, 'prop("Hours") * 2');
    expect(await within(dialog).findByText("On the first row: 4")).toBeDefined();
    expect(within(dialog).getByText("Result: number")).toBeDefined();
    await writeFormula(formula, 'prop("Nope")');
    expect(await within(dialog).findByText("There is no property named Nope.")).toBeDefined();
  });

  test("a board groups by status, and a card moves to another column", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await newView(app, "Board");
    const board = await screen.findByRole("region", { name: "Board" });
    expect(within(within(board).getByRole("region", { name: "To do" })).getByText("Wash")).toBeDefined();
    expect(within(within(board).getByRole("region", { name: "Done" })).getByText("Dry")).toBeDefined();
    await app.user.selectOptions(within(board).getByRole("combobox", { name: "Move Wash to" }), "Doing");
    await waitFor(() =>
      expect(within(within(board).getByRole("region", { name: "Doing" })).getByText("Wash")).toBeDefined(),
    );
    expect(tasks.rows[0]?.props.status).toBe("doing");
  });

  test("a row opens beside the base, its text saves, and it opens as a page with the text kept", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Open Wash" }));
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = await within(panel).findByRole("textbox", { name: "Page text" });
    const save = within(panel).getByRole("button", { name: "Save text" });
    expect(save.hasAttribute("disabled")).toBe(true);
    await app.user.type(body, "Use cold water.");
    await app.user.click(save);
    await waitFor(() => expect(tasks.rows[0]?.body).toBe("Use cold water."));
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(((await screen.findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement).value).toBe(
      "Use cold water.",
    );
    expect(app.address()).toBe(`${W}/bases/${tasks.id}/rows/${tasks.rows[0]?.id}`);
  });

  test("a row someone else adds shows up without a reload", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    await waitFor(() => expect(app.server.openSockets().length).toBe(1));
    await act(async () => {
      server.bases.row(tasks, { [tasks.table.titlePropId]: "Fold" }, { type: "person", id: "usr_jonas" });
      server.emit("workspace_birchwood", { type: "base.rows", baseId: tasks.id, tableId: tasks.table.id });
    });
    await waitFor(() => expect(within(grid).getByRole("textbox", { name: "Name of Fold" })).toBeDefined());
  });

  test("renaming takes Enter and gives up on Escape", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "Rename Tasks" }));
    await app.user.type(screen.getByRole("textbox", { name: "Base name" }), " list{Escape}");
    expect(await screen.findByRole("button", { name: "Rename Tasks" })).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Rename Tasks" }));
    await app.user.type(screen.getByRole("textbox", { name: "Base name" }), " list{Enter}");
    expect(await screen.findByRole("button", { name: "Rename Tasks list" })).toBeDefined();
  });
});

describe("saving rows", () => {
  test("two quick edits of one row both land: the second waits for the first and takes its version", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    const held = server.hold("updateBaseRow");
    const title = within(grid).getByRole("textbox", { name: "Name of Wash" });
    await app.user.clear(title);
    await app.user.type(title, "Rinse{Enter}");
    const hours = within(grid).getByRole("textbox", { name: "Hours of Rinse" });
    await app.user.clear(hours);
    await app.user.type(hours, "6{Enter}");
    held.release();
    await waitFor(() => expect(tasks.rows[0]?.props).toMatchObject({ hours: 6 }));
    expect(tasks.rows[0]?.props[tasks.table.titlePropId]).toBe("Rinse");
    expect(screen.queryByText("The change was not saved") === null).toBe(true);
  });
});

describe("a base, past the happy path", () => {
  test("a File property shows the file's title in the row's panel and on its page", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    tasks.table.defs.push({ id: "doc", name: "Doc", type: "file" });
    const wash = tasks.rows[0];
    if (wash) wash.props.doc = ["fil_plan"];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    expect(await within(panel).findByRole("button", { name: "Doc of Wash" })).toBeDefined();
    await waitFor(() =>
      expect(within(panel).getByRole("button", { name: "Doc of Wash" }).textContent).toBe("Release plan"),
    );
    app.unmount();
    await renderApp({ path: `${W}/bases/${tasks.id}/rows/${wash?.id}`, signedInAs: "usr_ana", server });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Doc of Wash" }).textContent).toBe("Release plan"),
    );
  });

  test("Expand table gives the list's room to the base, keeps its view, and gives the room back", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const list = screen.getByRole("button", { name: "Hide navigation" });
    await fromMore(app, "Expand table");
    expect(list.getAttribute("aria-expanded")).toBe("false");
    expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`);
    await fromMore(app, "Show list");
    expect(list.getAttribute("aria-expanded")).toBe("true");
    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Expand table" })).toBeDefined();
  });

  test("an agent in a cell shows its face beside its name, in the grid and on a card", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    tasks.table.defs.splice(1, 0, { id: "owner", name: "Owner", type: "person" });
    const wash = tasks.rows[0];
    if (wash) wash.props.owner = [{ type: "agent", id: "agt_scout" }];
    tasks.views.push({
      ...(tasks.views[0] as (typeof tasks.views)[0]),
      id: "dbv_cards",
      name: "Cards",
      type: "gallery",
    });
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    const cell = within(grid).getByRole("button", { name: "Owner of Wash" });
    await within(cell).findByText("Scout");
    expect(cell.querySelectorAll("[data-body]")).toHaveLength(1);
    await switchView(app, "Cards");
    const cards = await screen.findByRole("list", { name: "Cards" });
    expect(within(cards).getByText("Scout")).toBeDefined();
    expect(cards.querySelectorAll("[data-body]")).toHaveLength(1);
  });

  test("Delete on a focused choice empties it; in a text field it only edits the text", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    within(grid).getByRole("combobox", { name: "Status of Wash" }).focus();
    await app.user.keyboard("{Delete}");
    await waitFor(() => expect(tasks.rows[0]?.props.status).toBeNull());
    within(grid).getByRole("textbox", { name: "Name of Dry" }).focus();
    await app.user.keyboard("{Backspace}");
    expect(tasks.rows[1]?.props[tasks.table.titlePropId]).toBe("Dry");
  });

  test("a quick filter is switched on from a choice, narrows the rows, and is cleared from the sheet", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const grid = () => screen.getByRole("table", { name: "Grid" });
    const drawer = await openDrawer(app, "Filter", "Filter");
    await app.user.click(within(drawer).getByRole("switch", { name: "Status: Done" }));
    await app.user.click(within(drawer).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(within(grid()).queryByRole("textbox", { name: "Name of Wash" }) === null).toBe(true),
    );
    expect(within(grid()).getByRole("textbox", { name: "Name of Dry" })).toBeDefined();
    expect(screen.getByText("Filtered by Status: Done")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Filter (1)" })).toBeDefined();
    await app.user.keyboard("{Escape}");
    await app.user.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(within(grid()).getByRole("textbox", { name: "Name of Wash" })).toBeDefined());
  });

  test("a grouped grid shows each group with its count, and a group's new row starts in it", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const view = tasks.views[0];
    if (view) view.config = { groupBy: { prop: "status", hideEmpty: true } };
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    expect(
      within(grid)
        .getAllByRole("rowgroup")
        .map((group) => group.getAttribute("aria-label")),
    ).toEqual([null, "To do", "Done"]);
    await app.user.click(within(grid).getByRole("button", { name: "New row in Done" }));
    await waitFor(() => expect(tasks.rows).toHaveLength(3));
    expect(tasks.rows[2]?.props.status).toBe("done");
  });

  test("a view change the server refuses says so and comes back to what is saved", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    server.force("updateBaseView", { kind: "error", status: 409, code: "base.bad_view" });
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const drawer = await openDrawer(app, "Filter", "Filter");
    const done = within(drawer).getByRole("switch", { name: "Status: Done" });
    await app.user.click(done);
    expect(await screen.findByText("The view's change was not saved")).toBeDefined();
    await waitFor(() => expect(done.getAttribute("aria-checked")).toBe("false"));
  });

  test("a relation picker whose rows could not be loaded says so, with a retry", async () => {
    const server = newServer();
    const { projects } = ids(server);
    server.force("createBaseTableQuery", { kind: "error", status: 400, code: "base.bad_filter" });
    const app = await renderApp({ path: `${W}/bases/${projects.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    server.force("createBaseTableQuery", { kind: "error", status: 400, code: "base.bad_filter" });
    await app.user.click(within(grid).getByRole("button", { name: "Tasks of Home" }));
    const picker = await screen.findByRole("dialog", { name: "Tasks of Home" });
    const alert = await within(picker).findByRole("alert");
    expect(alert.textContent).toContain("The choices could not be loaded.");
    await app.user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(picker).findByRole("checkbox", { name: "Wash" })).toBeDefined();
  });

  test("a rollup whose linked base could not be read says so", async () => {
    const server = newServer();
    const { projects } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${projects.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    server.force("getBase", { kind: "error", status: 403, code: "forbidden" }, 1 + QUERY_RETRIES);
    await app.user.click(screen.getByRole("button", { name: "Edit property Total hours" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Total hours" });
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "The linked base's properties could not be loaded.",
    );
  });

  test("a property someone changed while it was open is shown again instead of written over", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await app.user.click(screen.getByRole("button", { name: "Edit property Hours" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Hours" });
    // Jonas gives Hours a currency format meanwhile, and the screen hears of it.
    const hours = tasks.table.defs.find((def) => def.id === "hours");
    if (hours) hours.numberFormat = "currency_usd";
    tasks.table = { ...tasks.table, schemaVersion: tasks.table.schemaVersion + 1 };
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("getBase"),
      });
    });
    await app.user.click(within(dialog).getByRole("button", { name: "Save property" }));
    const again = await screen.findByRole("dialog", { name: "Edit Hours" });
    expect(await within(again).findByRole("alert")).toBeDefined();
    expect((within(again).getByRole("combobox", { name: "Number format" }) as HTMLSelectElement).value).toBe(
      "currency_usd",
    );
    expect(server.calls.some((call) => call.method === "setBaseTableSchema")).toBe(false);
  });

  test("a filter with groups inside groups is not rewritten by the panel", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const view = tasks.views[0];
    const nested = {
      and: [{ prop: "hours", op: "gt", value: 0 }, { or: [{ prop: "status", op: "eq", value: "todo" }] }],
    };
    if (view) view.config = { filter: nested };
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const panel = await openDrawer(app, /^Filters? /, "Filter");
    expect(within(panel).getByText(/groups inside groups/)).toBeDefined();
    expect(within(panel).queryByRole("button", { name: "Add a condition" }) === null).toBe(true);
    expect(server.calls.some((call) => call.method === "updateBaseView")).toBe(false);
  });

  test("text typed while the row's text is being saved stays", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${tasks.rows[0]?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "B");
    const held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await app.user.type(body, "C");
    held.release();
    await waitFor(() => expect(tasks.rows[0]?.body).toBe("B"));
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("getBaseRow"),
      });
    });
    expect(body.value).toBe("BC");
  });
});

describe("a base, at the edges", () => {
  test("Delete on the button that opens a row leaves its title alone", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    within(grid).getByRole("button", { name: "Open Wash" }).focus();
    await app.user.keyboard("{Delete}");
    expect(server.calls.some((call) => call.method === "updateBaseRow")).toBe(false);
    expect(tasks.rows[0]?.props[tasks.table.titlePropId]).toBe("Wash");
  });

  test("a board with empty groups hidden still offers them as places to move a card to", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const view = tasks.views[0];
    if (view) view.type = "board";
    if (view) view.config = { groupBy: { prop: "status", hideEmpty: true } };
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const board = await screen.findByRole("region", { name: "Grid" });
    expect(within(board).queryByRole("region", { name: "Doing" }) === null).toBe(true);
    await app.user.selectOptions(within(board).getByRole("combobox", { name: "Move Wash to" }), "Doing");
    await waitFor(() => expect(tasks.rows[0]?.props.status).toBe("doing"));
  });

  test("a row whose option was removed shows under no group, not nowhere", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const status = tasks.table.defs.find((def) => def.id === "status");
    if (status) status.options = status.options?.filter((option) => option.id !== "done");
    const view = tasks.views[0];
    if (view) view.config = { groupBy: { prop: "status" } };
    await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    const none = within(grid).getByRole("rowgroup", { name: "No Status" });
    expect(within(none).getByRole("textbox", { name: "Name of Dry" })).toBeDefined();
  });

  test("leaving a number cell without changing it writes nothing", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    if (wash) wash.props.hours = 1e-21;
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    await app.user.click(within(grid).getByRole("textbox", { name: "Hours of Wash" }));
    await app.user.tab();
    expect(server.calls.some((call) => call.method === "updateBaseRow")).toBe(false);
    expect(tasks.rows[0]?.props.hours).toBe(1e-21);
  });

  test("text typed back to the old value while a save is on its way still stays", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    if (wash) wash.body = "A";
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await waitFor(() => expect(body.value).toBe("A"));
    await app.user.clear(body);
    await app.user.type(body, "B");
    const held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await app.user.clear(body);
    await app.user.type(body, "A");
    held.release();
    await waitFor(() => expect(tasks.rows[0]?.body).toBe("B"));
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("getBaseRow"),
      });
    });
    expect(body.value).toBe("A");
    expect(within(panel).getByRole("button", { name: "Save text" }).hasAttribute("disabled")).toBe(false);
  });

  test("a property save that answers after its dialog closed leaves the next dialog open", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    await app.user.click(screen.getByRole("button", { name: "Edit property Hours" }));
    const first = await screen.findByRole("dialog", { name: "Edit Hours" });
    const held = server.hold("setBaseTableSchema");
    await app.user.click(within(first).getByRole("button", { name: "Save property" }));
    await app.user.click(within(first).getByRole("button", { name: "Cancel" }));
    await app.user.click(screen.getByRole("button", { name: "Edit property Status" }));
    await screen.findByRole("dialog", { name: "Edit Status" });
    held.release();
    await waitFor(() => expect(server.calls.some((call) => call.method === "setBaseTableSchema")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole("dialog", { name: "Edit Status" })).toBeDefined();
  });

  test("deleting a property someone changed meanwhile shows theirs first; one deleted meanwhile says so", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const refresh = () =>
      act(async () => {
        await app.runtime.queryClient.refetchQueries({
          predicate: (query) => query.queryKey.includes("getBase"),
        });
      });
    await app.user.click(screen.getByRole("button", { name: "Edit property Hours" }));
    let dialog = await screen.findByRole("dialog", { name: "Edit Hours" });
    const hours = tasks.table.defs.find((def) => def.id === "hours");
    if (hours) hours.numberFormat = "percent";
    tasks.table = { ...tasks.table, schemaVersion: tasks.table.schemaVersion + 1 };
    await refresh();
    await app.user.click(within(dialog).getByRole("button", { name: "Delete property" }));
    dialog = await screen.findByRole("dialog", { name: "Edit Hours" });
    expect((within(dialog).getByRole("combobox", { name: "Number format" }) as HTMLSelectElement).value).toBe(
      "percent",
    );
    expect(server.calls.some((call) => call.method === "setBaseTableSchema")).toBe(false);
    tasks.table = {
      ...tasks.table,
      defs: tasks.table.defs.filter((def) => def.id !== "hours"),
      schemaVersion: tasks.table.schemaVersion + 1,
    };
    await refresh();
    await app.user.click(within(dialog).getByRole("button", { name: "Save property" }));
    expect(await screen.findByText("Someone deleted this property while it was open.")).toBeDefined();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit Hours" }) === null).toBe(true));
  });

  test("an operator that takes several options lets several be chosen", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const view = tasks.views[0];
    if (view) view.config = { filter: { and: [{ prop: "status", op: "eq", value: "todo" }] } };
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const panel = await openDrawer(app, /^Filters? /, "Filter");
    await app.user.selectOptions(
      within(panel).getByRole("combobox", { name: "Operator of condition 1" }),
      "is one of",
    );
    await app.user.click(within(panel).getByRole("checkbox", { name: "Done" }));
    await waitFor(() =>
      expect(tasks.views[0]?.config.filter).toEqual({
        and: [{ prop: "status", op: "in", value: ["todo", "done"] }],
      }),
    );
  });

  test("an empty base grouped by status shows its groups, and a row starts in the one chosen", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    tasks.rows = [];
    const view = tasks.views[0];
    if (view) view.config = { groupBy: { prop: "status" } };
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    const grid = await screen.findByRole("table", { name: "Grid" });
    await app.user.click(within(grid).getByRole("button", { name: "New row in Doing" }));
    await waitFor(() => expect(tasks.rows[0]?.props.status).toBe("doing"));
  });

  test("two quick changes to a view reach the server one after the other, the newest last", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const app = await renderApp({ path: `${W}/bases/${tasks.id}`, signedInAs: "usr_ana", server });
    await screen.findByRole("table", { name: "Grid" });
    const drawer = await openDrawer(app, "Filter", "Filter");
    const held = server.hold("updateBaseView");
    await app.user.click(within(drawer).getByRole("switch", { name: "Status: Done" }));
    await app.user.click(within(drawer).getByRole("switch", { name: "Status: Doing" }));
    held.release();
    await waitFor(() => expect(tasks.views[0]?.config.quickFilters).toHaveLength(2));
  });
});

describe("row dirty state and exit guards", () => {
  test("Open as a page auto-saves unsaved text before navigating", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = await within(panel).findByRole("textbox", { name: "Page text" });
    await app.user.type(body, "Unsaved note");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(app.address()).toBe(`${W}/bases/${tasks.id}/rows/${wash?.id}`);
    expect(tasks.rows[0]?.body).toBe("Unsaved note");
    expect(((await screen.findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement).value).toBe(
      "Unsaved note",
    );
  });

  test("Open as a page aborts navigation on server error, keeps text and error visible, and retries cleanly", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Keep me on error");
    server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    expect(await within(panel).findByRole("alert")).toBeDefined();
    expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`);
    expect(body.value).toBe("Keep me on error");
    expect(tasks.rows[0]?.body).toBe("");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(app.address()).toBe(`${W}/bases/${tasks.id}/rows/${wash?.id}`);
    expect(tasks.rows[0]?.body).toBe("Keep me on error");
  });

  test("409 conflict on Open as a page aborts navigation, preserves draft across refetch, and keeps origin version", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Ana draft");
    // Jonas saves a newer version on the server while Ana's draft is based on version 1.
    if (wash) {
      wash.body = "Jonas version";
      wash.version += 1;
    }
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    const alert = await within(panel).findByRole("alert");
    expect(alert.textContent).toContain("Someone changed this row first.");
    expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`);
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("getBaseRow"),
      });
    });
    expect(body.value).toBe("Ana draft");
    expect(wash?.body).toBe("Jonas version");
    // Retrying blindly still sends origin version 1 and refuses to silently overwrite Jonas's version 2.
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(2),
    );
    expect(wash?.body).toBe("Jonas version");
    expect(body.value).toBe("Ana draft");
    // S1: editing another property after 409 updates the server to v3, yet the draft keeps origin v1.
    await app.user.selectOptions(within(panel).getByRole("combobox", { name: "Status of Wash" }), "Doing");
    await waitFor(() => expect(wash?.version).toBe(3));
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(4),
    );
    expect(wash?.body).toBe("Jonas version");
    expect(body.value).toBe("Ana draft");
    expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`);
  });

  test("failed title blur followed by body save preserves unsaved title and consolidates on flush", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const title = (await within(panel).findByRole("textbox", { name: "Title" })) as HTMLInputElement;
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.clear(title);
    await app.user.type(title, "Wash soon");
    await app.user.click(body);
    expect(await within(panel).findByRole("alert")).toBeDefined();
    expect(title.value).toBe("Wash soon");
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash");

    await app.user.type(body, "Cold cycle");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    await waitFor(() => expect(wash?.body).toBe("Cold cycle"));
    // Refetch after body save must not overwrite the failed title draft.
    expect(title.value).toBe("Wash soon");
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash");

    // Closing still guards because the title is unsaved; Save and continue flushes it.
    await app.user.click(within(panel).getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(dialog).getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true));
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash soon");
    expect(wash?.body).toBe("Cold cycle");
  });

  test("failed title blur plus unsaved body consolidates into one save on Open as a page", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const title = (await within(panel).findByRole("textbox", { name: "Title" })) as HTMLInputElement;
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.clear(title);
    await app.user.type(title, "Wash gently");
    await app.user.click(body);
    expect(await within(panel).findByRole("alert")).toBeDefined();
    await app.user.type(body, "Delicate soap");
    const callsBefore = server.calls.filter((call) => call.method === "updateBaseRow").length;
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(callsBefore + 1);
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash gently");
    expect(wash?.body).toBe("Delicate soap");
  });

  test("double-clicking Open as a page and typing during flush sends no duplicate save and keeps late edits", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "First");
    const held = server.hold("updateBaseRow");
    const fullLink = within(panel).getByRole("link", { name: /Open as a page/ });
    await app.user.click(fullLink);
    await app.user.click(fullLink);
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(1);
    // Typing while the flush request is in flight is flushed too before navigating.
    await app.user.type(body, " + second");
    held.release();
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(wash?.body).toBe("First + second");
    expect(((await screen.findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement).value).toBe(
      "First + second",
    );
  });

  test("Close, Escape, backdrop click, and switching ?row= show the 3-action dialog and preserve state on cancel", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const [wash, dry] = tasks.rows;
    const rowUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`;
    const app = await renderApp({ path: rowUrl, signedInAs: "usr_ana", server });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Draft note");

    // 1. Close button -> Continue editing keeps URL, row, and text intact.
    await app.user.click(within(panel).getByRole("button", { name: "Close" }));
    let guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    expect(within(guard).getByRole("button", { name: "Save and continue" })).toBeDefined();
    expect(within(guard).getByRole("button", { name: "Discard changes" })).toBeDefined();
    expect(within(guard).getByRole("button", { name: "Continue editing" })).toBeDefined();
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save your changes?" }) === null).toBe(true),
    );
    expect(app.address()).toBe(rowUrl);
    expect(body.value).toBe("Draft note");

    // 2. Escape key -> Continue editing keeps URL, row, and text intact.
    body.focus();
    await app.user.keyboard("{Escape}");
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save your changes?" }) === null).toBe(true),
    );
    expect(app.address()).toBe(rowUrl);
    expect(body.value).toBe("Draft note");

    // 3. Backdrop click (outside Drawer) -> Continue editing keeps URL, row, and text intact.
    const overlay = document.querySelector(".vr-dialog__overlay") as HTMLElement | null;
    expect(overlay).not.toBeNull();
    if (overlay) {
      await act(async () => {
        fireEvent.pointerDown(overlay, { button: 0, ctrlKey: false });
        fireEvent.click(overlay);
      });
    }
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save your changes?" }) === null).toBe(true),
    );
    expect(app.address()).toBe(rowUrl);
    expect(body.value).toBe("Draft note");

    // 4. Switching ?row= with drawer open -> Continue editing stays on Wash; Discard switches to Dry.
    void app.runtime.router.navigate({
      to: `${W}/bases/${tasks.id}`,
      search: { view: tasks.views[0]?.id, row: dry?.id },
    });
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save your changes?" }) === null).toBe(true),
    );
    expect(app.address()).toBe(rowUrl);
    expect(body.value).toBe("Draft note");

    void app.runtime.router.navigate({
      to: `${W}/bases/${tasks.id}`,
      search: { view: tasks.views[0]?.id, row: dry?.id },
    });
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() =>
      expect(app.address()).toBe(`${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${dry?.id}`),
    );
    expect(wash?.body).toBe("");
  });

  test("RowScreen guards Back to base, browser Back/Forward blocker, and beforeunload", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const pageUrl = `${W}/bases/${tasks.id}/rows/${wash?.id}`;
    const app = await renderApp({ path: pageUrl, signedInAs: "usr_ana", server });
    const body = (await screen.findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;

    // Clean state does not block beforeunload.
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanUnload);
    expect(cleanUnload.defaultPrevented).toBe(false);

    await app.user.type(body, "Full page draft");

    // Dirty state blocks beforeunload.
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyUnload);
    expect(dirtyUnload.defaultPrevented).toBe(true);

    // Registered router blocker blocks browser BACK transitions and resolves cleanly on cancel.
    const blockers = app.runtime.router.history._getBlockers();
    expect(blockers.length).toBeGreaterThan(0);
    const backBlocked = blockers[0]?.blockerFn({
      currentLocation: app.runtime.router.history.location,
      nextLocation: {
        href: `${W}/bases/${tasks.id}`,
        pathname: `${W}/bases/${tasks.id}`,
        search: "",
        hash: "",
        state: app.runtime.router.history.location.state,
      },
      action: "BACK",
    });
    let guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    expect(await backBlocked).toBe(true);
    expect(app.address()).toBe(pageUrl);
    expect(body.value).toBe("Full page draft");

    // Link back to base -> Save and continue aborts on failure, keeping draft and error visible.
    server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
    await app.user.click(screen.getByRole("link", { name: /Back to Tasks/ }));
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Save and continue" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save your changes?" }) === null).toBe(true),
    );
    expect(await within(screen.getByRole("main")).findByRole("alert")).toBeDefined();
    expect(app.address()).toBe(pageUrl);
    expect(body.value).toBe("Full page draft");

    // Retry Back to base -> Save and continue persists and navigates.
    await app.user.click(screen.getByRole("link", { name: /Back to Tasks/ }));
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Save and continue" }));
    await screen.findByRole("table", { name: "Grid" });
    expect(wash?.body).toBe("Full page draft");
    expect(app.address()).toStartWith(`${W}/bases/${tasks.id}`);
  });

  test("S2: focused title does not save on exit blur or Escape before dialog choice, still saves on Enter", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const rowUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`;
    const app = await renderApp({ path: rowUrl, signedInAs: "usr_ana", server });
    let panel = await screen.findByRole("dialog", { name: "Row" });
    let title = (await within(panel).findByRole("textbox", { name: "Title" })) as HTMLInputElement;
    // Escape while title is focused opens the dialog without saving; Discard leaves server title untouched.
    await app.user.clear(title);
    await app.user.type(title, "Discard me");
    await app.user.keyboard("{Escape}");
    const guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(0);
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true));
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(0);
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash");

    // Enter still saves title; editing body then title and clicking Open as a page sends one atomic PATCH.
    await app.user.click(await screen.findByRole("button", { name: "Open Wash" }));
    panel = await screen.findByRole("dialog", { name: "Row" });
    title = (await within(panel).findByRole("textbox", { name: "Title" })) as HTMLInputElement;
    await app.user.clear(title);
    await app.user.type(title, "Wash enter{Enter}");
    await waitFor(() => expect(wash?.props[tasks.table.titlePropId]).toBe("Wash enter"));

    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Atomic body");
    await app.user.clear(title);
    await app.user.type(title, "Wash atomic");
    const callsBefore = server.calls.filter((call) => call.method === "updateBaseRow").length;
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(callsBefore + 1);
    expect(wash?.props[tasks.table.titlePropId]).toBe("Wash atomic");
    expect(wash?.body).toBe("Atomic body");
  });

  test("S3 & S4: transient getBase/getBaseRow 500 keeps editor, draft, and exit dialog mounted", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const rowUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`;
    const app = await renderApp({ path: rowUrl, signedInAs: "usr_ana", server });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Survive refetch");

    // S3: transient getBase 500 during background refetch keeps drawer and draft mounted.
    server.force("getBase", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    await act(async () => {
      await app.runtime.queryClient.refetchQueries({
        predicate: (query) => query.queryKey.includes("getBase"),
      });
    });
    expect(body.value).toBe("Survive refetch");

    // S4: updateBaseRow 500 + getBaseRow 500 keeps draft, shows alert, and Close still opens the dialog.
    server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
    server.force("getBaseRow", { kind: "error", status: 500, code: "internal" }, 1 + QUERY_RETRIES);
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    expect(await within(panel).findByRole("alert")).toBeDefined();
    expect(body.value).toBe("Survive refetch");
    await app.user.click(within(panel).getByRole("button", { name: "Close" }));
    const guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true));
  });

  test("S5 & S8: blocking or cancelling suspends extra flush writes while Save and continue resumes them", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const gridUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`;
    const rowUrl = `${gridUrl}&row=${wash?.id}`;
    const app = await renderApp({ path: rowUrl, signedInAs: "usr_ana", server });
    let panel = await screen.findByRole("dialog", { name: "Row" });
    let body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;

    // S8b: Continue editing cancels follow-up writes; typing C before A resolves leaves C unsaved and guarded.
    await app.user.type(body, "A");
    let held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    let guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));
    await app.user.type(body, "C");
    held.release();
    await waitFor(() => expect(wash?.body).toBe("A"));
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(1);
    expect(body.value).toBe("AC");
    expect(app.address()).toBe(rowUrl);
    await app.user.click(within(panel).getByRole("button", { name: "Close" }));
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Continue editing" }));

    // S8a: releasing A while dialog is open does not send B; Discard exits leaving only the in-flight write.
    held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await app.user.type(body, "B");
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    held.release();
    await waitFor(() => expect(wash?.body).toBe("AC"));
    expect(server.calls.filter((call) => call.method === "updateBaseRow")).toHaveLength(2);
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(app.address()).toBe(gridUrl));
    expect(wash?.body).toBe("AC");

    // S5: Save and continue during in-flight Open as a page awaits A, sends D, and lands on the grid.
    await app.user.click(await screen.findByRole("button", { name: "Open Wash" }));
    panel = await screen.findByRole("dialog", { name: "Row" });
    body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "!");
    held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await app.user.type(body, "D");
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Save and continue" }));
    held.release();
    await waitFor(() => expect(app.address()).toBe(gridUrl));
    expect(wash?.body).toBe("AC!D");
    expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true);
  });

  test("S7: chained local property/title edits advance draft origin version cleanly without self-409", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const [wash, dry] = tasks.rows;
    const baseUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`;

    // S7a: Hours blur queued right before Open as a page (1 -> 2 -> 3).
    const app = await renderApp({ path: `${baseUrl}&row=${wash?.id}`, signedInAs: "usr_ana", server });
    let panel = await screen.findByRole("dialog", { name: "Row" });
    let body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Hours note");
    const hours = within(panel).getByRole("textbox", { name: "Hours of Wash" });
    await app.user.clear(hours);
    await app.user.type(hours, "5");
    let held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    held.release();
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(wash?.props.hours).toBe(5);
    expect(wash?.body).toBe("Hours note");

    // S7b + S7c on Dry: queued Doing + To do (1 -> 2 -> 3), then Title Enter + Save text (3 -> 4 -> 5).
    await app.user.click(screen.getByRole("link", { name: /Back to Tasks/ }));
    await app.user.click(await screen.findByRole("button", { name: "Open Dry" }));
    panel = await screen.findByRole("dialog", { name: "Row" });
    body = (await within(panel).findByRole("textbox", { name: "Page text" })) as HTMLTextAreaElement;
    await app.user.type(body, "Dry note");
    const status = within(panel).getByRole("combobox", { name: "Status of Dry" });
    held = server.hold("updateBaseRow");
    await app.user.selectOptions(status, "Doing");
    await app.user.selectOptions(status, "To do");
    held.release();
    await waitFor(() => expect(dry?.version).toBe(3));
    const title = within(panel).getByRole("textbox", { name: "Title" });
    await app.user.clear(title);
    held = server.hold("updateBaseRow");
    await app.user.type(title, "Dry soon{Enter}");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    held.release();
    await waitFor(() => expect(dry?.body).toBe("Dry note"));
    expect(dry?.props[tasks.table.titlePropId]).toBe("Dry soon");
    expect(dry?.version).toBe(5);
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect(dry?.props.status).toBe("todo");
    expect(dry?.body).toBe("Dry note");
  });

  test("S7 (grid -> drawer): held grid Status save chains into Save text and Open as a page with parentVersion 2", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const [wash, dry] = tasks.rows;
    const versions = (rowId?: string) =>
      server.calls
        .filter((c) => c.method === "updateBaseRow" && c.params.rowId === rowId)
        .map((c) => c.params.parentVersion);
    const app = await renderApp({
      path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`,
      signedInAs: "usr_ana",
      server,
    });
    const grid = await screen.findByRole("table", { name: "Grid" });

    let held = server.hold("updateBaseRow");
    await app.user.selectOptions(within(grid).getByRole("combobox", { name: "Status of Wash" }), "Doing");
    await app.user.click(within(grid).getByRole("button", { name: "Open Wash" }));
    let panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), "Grid note");
    await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
    held.release();
    await waitFor(() => expect(wash?.body).toBe("Grid note"));
    expect([wash?.props.status, wash?.version, within(panel).queryByRole("alert")]).toEqual([
      "doing",
      3,
      null,
    ]);
    expect(versions(wash?.id)).toEqual([1, 2]);

    await app.user.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true));
    held = server.hold("updateBaseRow");
    await app.user.selectOptions(within(grid).getByRole("combobox", { name: "Status of Dry" }), "Doing");
    await app.user.click(within(grid).getByRole("button", { name: "Open Dry" }));
    panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), "Grid open");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    held.release();
    await screen.findByRole("link", { name: /Back to Tasks/ });
    expect([dry?.props.status, dry?.body, dry?.version]).toEqual(["doing", "Grid open", 3]);
    expect(versions(dry?.id)).toEqual([1, 2]);
  });

  test("S9a: 409 + held Status + Open as a page + Back + Discard cancels queued note and keeps Jonas v2", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const wash = tasks.rows[0];
    const gridUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`;
    const app = await renderApp({ path: `${gridUrl}&row=${wash?.id}`, signedInAs: "usr_ana", server });
    const panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), "Ana v1");
    if (wash) {
      wash.body = "Jonas v2";
      wash.version += 1;
    }
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    expect(await within(panel).findByRole("alert")).toBeDefined();
    await act(() =>
      app.runtime.queryClient.refetchQueries({ predicate: (q) => q.queryKey.includes("getBaseRow") }),
    );
    const held = server.hold("updateBaseRow");
    await app.user.selectOptions(within(panel).getByRole("combobox", { name: "Status of Wash" }), "Doing");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    const guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(app.address()).toBe(gridUrl));
    held.release();
    await waitFor(() => expect(wash?.version).toBe(3));
    expect([wash?.props.status, wash?.body]).toEqual(["doing", "Jonas v2"]);
    expect(server.calls.filter((c) => c.method === "updateBaseRow")).toHaveLength(2);
  });

  test("S9b: held Hours + Open as a page + Back holds queued note until Discard or Save and continue", async () => {
    const server = newServer();
    const { tasks } = ids(server);
    const [wash, dry] = tasks.rows;
    const gridUrl = `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}`;
    const app = await renderApp({ path: `${gridUrl}&row=${wash?.id}`, signedInAs: "usr_ana", server });

    let panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), "A");
    const washHours = within(panel).getByRole("textbox", { name: "Hours of Wash" });
    await app.user.clear(washHours);
    await app.user.type(washHours, "5");
    let held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    let guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    held.release();
    await waitFor(() => expect(wash?.version).toBe(2));
    expect([wash?.props.hours, wash?.body]).toEqual([5, ""]);
    expect(server.calls.filter((c) => c.method === "updateBaseRow")).toHaveLength(1);
    await app.user.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(app.address()).toBe(gridUrl));
    expect(wash?.body).toBe("");
    expect(server.calls.filter((c) => c.method === "updateBaseRow")).toHaveLength(1);

    await app.user.click(await screen.findByRole("button", { name: "Open Dry" }));
    panel = await screen.findByRole("dialog", { name: "Row" });
    await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), "B");
    const dryHours = within(panel).getByRole("textbox", { name: "Hours of Dry" });
    await app.user.clear(dryHours);
    await app.user.type(dryHours, "7");
    held = server.hold("updateBaseRow");
    await app.user.click(within(panel).getByRole("link", { name: /Open as a page/ }));
    void app.runtime.router.navigate({ to: `${W}/bases/${tasks.id}`, search: { view: tasks.views[0]?.id } });
    guard = await screen.findByRole("dialog", { name: "Save your changes?" });
    held.release();
    await waitFor(() => expect(dry?.version).toBe(2));
    expect(dry?.body).toBe("");
    await app.user.click(within(guard).getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(app.address()).toBe(gridUrl));
    expect([dry?.props.hours, dry?.body, dry?.version]).toEqual([7, "B", 3]);
    expect(
      server.calls
        .filter((c) => c.method === "updateBaseRow" && c.params.rowId === dry?.id)
        .map((c) => c.params.parentVersion),
    ).toEqual([1, 2]);
  });

  test("S11: 64 and 65 consecutive local property edits still allow saving an open v1 note", async () => {
    for (const edits of [64, 65]) {
      const server = newServer();
      const { tasks } = ids(server);
      const wash = tasks.rows[0];
      const app = await renderApp({
        path: `${W}/bases/${tasks.id}?view=${tasks.views[0]?.id}&row=${wash?.id}`,
        signedInAs: "usr_ana",
        server,
      });
      const panel = await screen.findByRole("dialog", { name: "Row" });
      await app.user.type(await within(panel).findByRole("textbox", { name: "Page text" }), `Note ${edits}`);
      const status = within(panel).getByRole("combobox", { name: "Status of Wash" });
      for (let i = 0; i < edits; i++) {
        fireEvent.change(status, { target: { value: i % 2 === 0 ? "doing" : "todo" } });
      }
      await waitFor(() => expect(wash?.version).toBe(edits + 1));
      await app.user.click(within(panel).getByRole("button", { name: "Save text" }));
      await waitFor(() => expect(wash?.body).toBe(`Note ${edits}`));
      expect(wash?.version).toBe(edits + 2);
      expect(within(panel).queryByRole("alert") === null).toBe(true);
      const bodyCall = server.calls.filter((c) => c.method === "updateBaseRow").at(-1);
      expect(bodyCall?.params.parentVersion).toBe(edits + 1);
      app.unmount();
    }
  });
});
