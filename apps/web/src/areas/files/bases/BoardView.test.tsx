// A board whose cards are moved from the keyboard: within a column, to the one beside it (also an empty
// one), put back, refused by the server, and on boards where only one of the two can change.
import { describe, expect, spyOn, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { BasePropDef, BaseViewConfig } from "@vanr/contract";
import { newServer, renderApp } from "../../../../test/app.tsx";
import { placeCard, stepCard } from "./model.ts";

const W = "/workspace/workspace_birchwood";
const ana = { type: "person", id: "usr_ana" } as const;

/** To do: Wash, Fold, Iron. Doing: none. Done: Dry. */
async function openBoard(
  config: BaseViewConfig = { groupBy: { prop: "status" } },
  {
    defs = [],
    notes = {},
    type = "board",
    languages,
  }: {
    defs?: BasePropDef[];
    notes?: Record<string, string>;
    type?: "board" | "table";
    languages?: string[];
  } = {},
) {
  const server = newServer();
  const tasks = server.bases.bases[0];
  const first = tasks?.views[0];
  if (tasks === undefined || first === undefined) throw new Error("no seeded base");
  tasks.table.defs.push(...defs);
  for (const name of ["Fold", "Iron"])
    server.bases.row(
      tasks,
      {
        [tasks.table.titlePropId]: name,
        status: "todo",
        hours: 1,
        ...(name in notes && { notes: notes[name] }),
      },
      ana,
    );
  tasks.views.push({ ...first, id: "dbv_board", name: "Mine", type, config });
  const path = `${W}/bases/${tasks.id}?view=dbv_board`;
  const open = () =>
    renderApp({ path, signedInAs: "usr_ana", server, ...(languages !== undefined && { languages }) });
  const app = await open();
  await screen.findByRole(type === "board" ? "region" : "table", { name: "Mine" });
  const cards = (region: HTMLElement) =>
    within(region)
      .queryAllByRole("listitem")
      .map((item) => item.querySelector(".bases__card-title")?.textContent);
  const column = (name: string) => cards(screen.getByRole("region", { name }));
  const columns = () =>
    [...screen.getByRole("region", { name: "Mine" }).querySelectorAll<HTMLElement>(".bases__column")].map(
      cards,
    );
  const updates = () =>
    server.calls
      .filter((call) => call.method === "updateBaseRow")
      .map(({ params: { rowId, props, afterId, beforeId } }) => ({ rowId, props, afterId, beforeId }));
  const id = (name: string) =>
    tasks.rows.find((row) => row.props[tasks.table.titlePropId] === name)?.id ?? "none";
  const grip = (name: string) => screen.getByRole("button", { name: `Reorder ${name}` });
  const keys = async (name: string, pressed: string) => {
    act(() => grip(name).focus());
    await app.user.keyboard(pressed);
  };
  return { app, open, server, tasks, column, columns, updates, id, grip, keys };
}

describe("a card moved from the keyboard", () => {
  test("within its column: it goes after the card above, keeps the focus, and is there after a reload", async () => {
    const board = await openBoard();
    expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]);
    await board.keys("Wash", " ");
    expect(board.grip("Wash").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Wash picked up from To do, 1 of 3.")).toBeDefined();
    await board.app.user.keyboard("{ArrowDown}");
    expect(board.column("To do")).toEqual(["Fold", "Wash", "Iron"]);
    expect(screen.getByText("Wash: To do, 2 of 3.")).toBeDefined();
    expect(board.updates()).toEqual([]);
    await board.app.user.keyboard(" ");
    await waitFor(() =>
      expect(board.updates()).toEqual([
        { rowId: board.id("Wash"), props: undefined, afterId: board.id("Fold"), beforeId: undefined },
      ]),
    );
    expect(document.activeElement === board.grip("Wash")).toBe(true);
    board.app.unmount();
    await board.open();
    await screen.findByRole("region", { name: "Mine" });
    expect(board.column("To do")).toEqual(["Fold", "Wash", "Iron"]);
  });

  test("to the top of its column, it goes before the card that was first", async () => {
    const board = await openBoard();
    await board.keys("Iron", "{Enter}{ArrowUp}{ArrowUp}{ArrowUp}{Enter}");
    expect(board.column("To do")).toEqual(["Iron", "Wash", "Fold"]);
    await waitFor(() =>
      expect(board.updates()).toEqual([
        { rowId: board.id("Iron"), props: undefined, afterId: undefined, beforeId: board.id("Wash") },
      ]),
    );
  });

  test("across columns, through an empty one, to its place among the cards there", async () => {
    const board = await openBoard();
    await board.keys("Fold", " {ArrowRight}");
    expect(board.column("Doing")).toEqual(["Fold"]);
    expect(document.activeElement === board.grip("Fold")).toBe(true);
    await board.app.user.keyboard("{ArrowRight}{ArrowDown} ");
    expect(board.column("Done")).toEqual(["Dry", "Fold"]);
    await waitFor(() =>
      expect(board.updates()).toEqual([
        {
          rowId: board.id("Fold"),
          props: { status: "done" },
          afterId: board.id("Dry"),
          beforeId: undefined,
        },
      ]),
    );
  });

  test("Escape, or leaving it, puts the card back and saves nothing", async () => {
    const board = await openBoard();
    await board.keys("Wash", " {ArrowRight}{Escape}");
    expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]);
    expect(screen.getByText("Wash is back where it was.")).toBeDefined();
    await board.keys("Wash", " {ArrowDown}{Tab}");
    await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]));
    expect(board.updates()).toEqual([]);
  });

  test("when the columns change meanwhile, the card is back, and what was shown of it is not saved", async () => {
    const board = await openBoard();
    const status = board.tasks.table.defs.find((def) => def.id === "status");
    if (status?.options === undefined) throw new Error("no status");
    await board.keys("Wash", " {ArrowRight}");
    expect(board.column("Doing")).toEqual(["Wash"]);
    // As many columns as before, in another order.
    status.options = status.options.toReversed();
    act(() =>
      board.server.emit("workspace_birchwood", {
        type: "base.updated",
        baseId: board.tasks.id,
      }),
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole("region", { name: /^(To do|Doing|Done)$/ })[0]?.getAttribute("aria-label"),
      ).toBe("Done"),
    );
    expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]);
    expect(board.column("Doing")).toEqual([]);
    await board.keys("Wash", " ");
    expect(board.updates()).toEqual([]);
  });

  test("put down where it was, it saves nothing", async () => {
    const board = await openBoard();
    await board.keys("Wash", " {ArrowDown}{ArrowUp} ");
    expect(board.updates()).toEqual([]);
    expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]);
  });

  test.each([
    ["in its column", "Iron", " {ArrowUp}{ArrowUp} ", ["Iron", "Wash", "Fold"]],
    ["in another", "Fold", " {ArrowRight}{ArrowRight} ", ["Wash", "Iron"]],
  ])(
    "refused by the server %s, it goes back to its place, and the person is told",
    async (_, name, pressed, shown) => {
      const board = await openBoard();
      board.server.force("updateBaseRow", { kind: "error", status: 500, code: "internal" }, 1);
      // The rows are not asked again in time: the place comes back on its own.
      const held = board.server.hold("createBaseTableQuery");
      const sending = board.server.hold("updateBaseRow");
      await board.keys(name, pressed);
      await waitFor(() => expect(board.updates()).toHaveLength(1));
      expect(board.column("To do")).toEqual(shown);
      sending.release();
      expect(await screen.findByText("The change was not saved")).toBeDefined();
      await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]));
      expect(board.column("Done")).toEqual(["Dry"]);
      held.release();
    },
  );

  test("two quick moves reach the server one after the other, so the second finds its neighbor in place", async () => {
    const board = await openBoard();
    const held = board.server.hold("updateBaseRow");
    await board.keys("Wash", " {ArrowDown}{ArrowDown} ");
    await waitFor(() => expect(board.column("To do")).toEqual(["Fold", "Iron", "Wash"]));
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    await board.keys("Fold", " {ArrowDown}{ArrowDown} ");
    await waitFor(() => expect(board.column("To do")).toEqual(["Iron", "Wash", "Fold"]));
    expect(board.updates()).toHaveLength(1);
    held.release();
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    await waitFor(() =>
      expect(
        board.tasks.rows
          .filter((row) => row.props.status === "todo")
          .toSorted((a, b) => (a.position < b.position ? -1 : 1))
          .map((row) => row.props[board.tasks.table.titlePropId]),
      ).toEqual(["Iron", "Wash", "Fold"]),
    );
  });
});

describe("a board that can't keep both", () => {
  test("with a sort, only the column changes, and the board says why", async () => {
    const board = await openBoard({ groupBy: { prop: "status" }, sorts: [{ prop: "hours", dir: "asc" }] });
    expect(screen.getByText(/^This view is sorted.* only changes its Status\.$/)).toBeDefined();
    await board.keys("Wash", " {ArrowDown} ");
    expect(board.updates()).toEqual([]);
    await board.keys("Wash", " {ArrowRight}{ArrowRight} ");
    await waitFor(() =>
      expect(board.updates()).toEqual([
        { rowId: board.id("Wash"), props: { status: "done" }, afterId: undefined, beforeId: undefined },
      ]),
    );
  });

  test("grouped by a value that isn't set by hand, cards only change place in their column", async () => {
    const board = await openBoard({ groupBy: { prop: "hours" } });
    expect(board.column("1")).toEqual(["Fold", "Iron"]);
    await board.keys("Fold", " {ArrowRight}{ArrowLeft} ");
    expect(board.updates()).toEqual([]);
    await board.keys("Fold", " {ArrowDown} ");
    await waitFor(() => expect(board.updates()).toMatchObject([{ afterId: board.id("Iron") }]));
    expect(board.updates()[0]?.props).toBeUndefined();
  });

  test.each(["board", "table"] as const)("an empty text and no text are two groups of a %s", async (type) => {
    // React names the groups that share an identity, which is also the one a card is dropped on.
    const errors = spyOn(console, "error");
    const board = await openBoard(
      { groupBy: { prop: "notes" } },
      { type, defs: [{ id: "notes", name: "Notes", type: "text" }], notes: { Fold: "", Iron: "" } },
    );
    if (type === "board") {
      await board.keys("Fold", " {ArrowDown} ");
      await waitFor(() => expect(board.updates()).toMatchObject([{ afterId: board.id("Iron") }]));
      expect(board.columns()).toEqual([
        ["Wash", "Dry"],
        ["Iron", "Fold"],
      ]);
    }
    const said = errors.mock.calls.map((call) => String(call[0]));
    errors.mockRestore();
    expect(said.filter((each) => each.includes("same key"))).toEqual([]);
  });

  test("grouped so and sorted, cards stay where they are: nothing to pick them up by", async () => {
    await openBoard({ groupBy: { prop: "hours" }, sorts: [{ prop: "hours", dir: "asc" }] });
    expect(screen.queryByRole("button", { name: /^Reorder/ }) === null).toBe(true);
  });
});

test("the board speaks Portuguese", async () => {
  const board = await openBoard(undefined, { languages: ["pt-BR"] });
  const grip = screen.getByRole("button", { name: "Reordenar Wash" });
  act(() => grip.focus());
  await board.app.user.keyboard(" ");
  expect(screen.getByText("Wash saiu de To do, 1 de 3.")).toBeDefined();
  expect(document.getElementById(grip.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
    "Aperte Espaço",
  );
});

describe("places", () => {
  const places = [["a", "b"], [], ["c"]];
  const both = { across: true, within: true };
  test("a card put where it is changes nothing", () => {
    expect(placeCard(places, "a", 0, 0)).toBe(places);
    expect(placeCard(places, "b", 0, 9)).toBe(places);
    expect(stepCard(places, "a", "up", both)).toBe(places);
    expect(stepCard(places, "a", "left", both)).toBe(places);
    expect(stepCard(places, "c", "right", both)).toBe(places);
  });
  test("a card goes to one place only", () => {
    expect(placeCard(places, "a", 2, 1)).toEqual([["b"], [], ["c", "a"]]);
    expect(placeCard(places, "a", 0, 1)).toEqual([["b", "a"], [], ["c"]]);
    expect(stepCard(places, "b", "right", both)).toEqual([["a"], ["b"], ["c"]]);
  });
});
