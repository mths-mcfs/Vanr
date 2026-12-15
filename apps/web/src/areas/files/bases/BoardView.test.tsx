// A board whose cards are moved from the keyboard: within a column, to the one beside it (also an empty
// one), put back, refused by the server, two at once of which one is refused, and on boards where only
// one of the two can change.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
    cells = {},
    languages,
  }: { defs?: BasePropDef[]; cells?: Record<string, Record<string, unknown>>; languages?: string[] } = {},
) {
  const server = newServer();
  const tasks = server.bases.bases[0];
  const first = tasks?.views[0];
  if (tasks === undefined || first === undefined) throw new Error("no seeded base");
  tasks.table.defs.push(...defs);
  for (const name of ["Fold", "Iron"])
    server.bases.row(tasks, { [tasks.table.titlePropId]: name, status: "todo", hours: 1 }, ana);
  for (const { props } of tasks.rows) Object.assign(props, cells[String(props[tasks.table.titlePropId])]);
  tasks.views.push({ ...first, id: "dbv_board", name: "Mine", type: "board", config });
  const path = `${W}/bases/${tasks.id}?view=dbv_board`;
  const open = () =>
    renderApp({ path, signedInAs: "usr_ana", server, ...(languages !== undefined && { languages }) });
  const app = await open();
  await screen.findByRole("region", { name: "Mine" });
  const cards = (region: HTMLElement, hidden = false) =>
    within(region)
      .queryAllByRole("listitem", { hidden })
      .map((item) => item.querySelector(".bases__card-title")?.textContent);
  const column = (name: string) => cards(screen.getByRole("region", { name }));
  /** A column behind a row opened beside the board. */
  const behind = (name: string) => cards(screen.getByRole("region", { name, hidden: true }), true);
  const columns = () =>
    [...screen.getByRole("region", { name: "Mine" }).querySelectorAll<HTMLElement>(".bases__column")].map(
      (each) => cards(each),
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
  return { app, open, server, tasks, column, behind, columns, updates, id, grip, keys };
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

describe("two moves on their way at once", () => {
  const failed = { kind: "error", status: 500, code: "internal" } as const;
  /** Fold to Doing, then on to Done before the first move is answered. */
  const foldTwice: [[string, string], [string, string]] = [
    ["Fold", " {ArrowRight} "],
    ["Fold", " {ArrowRight} "],
  ];
  /** The column the server has a card in. */
  const stored = (board: Awaited<ReturnType<typeof openBoard>>, name: string) => {
    const title = board.tasks.table.titlePropId;
    const row = board.tasks.rows.find((each) => each.props[title] === name);
    return row?.props.status;
  };
  /** Moves of one card, or two, go out held: each answer comes when the test lets it. */
  async function twoMoves(first: [string, string], second: [string, string]) {
    const board = await openBoard();
    // The rows are not asked again in time: what shows comes from the saves alone.
    const reads = board.server.hold("createBaseTableQuery");
    let sending = board.server.hold("updateBaseRow");
    await board.keys(...first);
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    await board.keys(...second);
    // The second waits for the first, so it finds its neighbors in place.
    expect(board.updates()).toHaveLength(1);
    const asked = () => board.server.calls.filter((call) => call.method === "createBaseTableQuery").length;
    const answer = async () => {
      const sent = board.updates().length;
      sending.release();
      sending = board.server.hold("updateBaseRow");
      await waitFor(() => expect(board.updates().length).toBeGreaterThan(sent));
    };
    const answerLast = () => sending.release();
    return { board, reads, asked, answer, answerLast };
  }

  test("of one card, the first refused and the second saved: the card stays where the second put it", async () => {
    const { board, reads, answer, answerLast } = await twoMoves(...foldTwice);
    board.server.force("updateBaseRow", failed, 1);
    expect(board.column("Done")).toContain("Fold");
    await answer();
    expect(await screen.findByText("The change was not saved")).toBeDefined();
    // Not back in To do while the second is on its way.
    expect(board.column("Done")).toContain("Fold");
    expect(board.column("To do")).toEqual(["Wash", "Iron"]);
    answerLast();
    await waitFor(() => expect(stored(board, "Fold")).toBe("done"));
    expect(board.column("Done")).toContain("Fold");
    expect(board.column("Doing")).toEqual([]);
    reads.release();
    await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Iron"]));
    expect(board.column("Done")).toContain("Fold");
  });

  test("of one card, both refused: it is back where the server has it, not where the first put it", async () => {
    const { board, reads, answer, answerLast } = await twoMoves(...foldTwice);
    board.server.force("updateBaseRow", failed, 2);
    await answer();
    expect(board.column("Done")).toContain("Fold");
    answerLast();
    await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]));
    expect(board.column("Doing")).toEqual([]);
    expect(board.column("Done")).toEqual(["Dry"]);
    expect(stored(board, "Fold")).toBe("todo");
    reads.release();
  });

  test("of one card, the first saved and the second refused: it is where the first put it", async () => {
    const { board, reads, answer, answerLast } = await twoMoves(...foldTwice);
    // Only the second, the one to Done, is refused.
    board.server.force(
      "updateBaseRow",
      failed,
      1,
      (params) => (params.props as { status?: string } | undefined)?.status === "done",
    );
    await answer();
    expect(board.column("Done")).toContain("Fold");
    answerLast();
    expect(await screen.findByText("The change was not saved")).toBeDefined();
    await waitFor(() => expect(board.column("Doing")).toEqual(["Fold"]));
    expect(board.column("Done")).toEqual(["Dry"]);
    expect(stored(board, "Fold")).toBe("doing");
    reads.release();
  });

  test("of two cards, the first refused and the second saved: only the first goes back", async () => {
    const { board, reads, asked, answer, answerLast } = await twoMoves(
      ["Fold", " {ArrowRight}{ArrowRight} "],
      ["Iron", " {ArrowRight}{ArrowRight} "],
    );
    reads.release();
    board.server.force("updateBaseRow", failed, 1);
    expect(board.column("Done")).toContain("Iron");
    const before = asked();
    await answer();
    expect(await screen.findByText("The change was not saved")).toBeDefined();
    expect(board.column("To do")).toEqual(["Wash", "Fold"]);
    expect(board.column("Done")).toEqual(["Iron", "Dry"]);
    // The rows are not asked again while Iron's move is on its way: their answer would take it back.
    expect(asked()).toBe(before);
    answerLast();
    await waitFor(() => expect(stored(board, "Iron")).toBe("done"));
    await waitFor(() => expect(asked()).toBeGreaterThan(before));
    await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Fold"]));
    expect(board.column("Done")).toContain("Iron");
    expect(stored(board, "Fold")).toBe("todo");
  });

  test("of one card, to another column refused, then on within it: the second takes the column with it", async () => {
    const { board, reads, answer, answerLast } = await twoMoves(
      ["Fold", " {ArrowRight}{ArrowRight} "],
      ["Fold", " {ArrowDown} "],
    );
    expect(board.column("Done")).toEqual(["Dry", "Fold"]);
    board.server.force("updateBaseRow", failed, 1);
    await answer();
    expect(await screen.findByText("The change was not saved")).toBeDefined();
    // Moved below Dry, it only names its neighbor: the column the first one was taking goes with it.
    expect(board.updates()[1]).toEqual({
      rowId: board.id("Fold"),
      props: { status: "done" },
      afterId: board.id("Dry"),
      beforeId: undefined,
    });
    answerLast();
    await waitFor(() => expect(stored(board, "Fold")).toBe("done"));
    expect(board.column("Done")).toEqual(["Dry", "Fold"]);
    expect(board.column("To do")).toEqual(["Wash", "Iron"]);
    reads.release();
  });

  test("of one card that someone else moved meanwhile, both refused: it is back where they put it", async () => {
    const board = await openBoard();
    const sending = board.server.hold("updateBaseRow");
    await board.keys("Fold", " {ArrowRight} ");
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    // Someone else puts Fold in Done before the first move gets there, and the board hears of it.
    const fold = board.tasks.rows.find((row) => row.id === board.id("Fold"));
    if (fold === undefined) throw new Error("no Fold");
    fold.props.status = "done";
    fold.version += 1;
    act(() =>
      board.server.emit("workspace_birchwood", {
        type: "base.rows",
        baseId: board.tasks.id,
        tableId: board.tasks.table.id,
      }),
    );
    await waitFor(() => expect(board.column("Done")).toContain("Fold"));
    // From there the person moves it back to Doing; then the rows are not asked again in time.
    await board.keys("Fold", " {ArrowLeft} ");
    expect(board.column("Doing")).toEqual(["Fold"]);
    const reads = board.server.hold("createBaseTableQuery");
    board.server.force("updateBaseRow", failed, 2);
    sending.release();
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    await waitFor(() => expect(board.column("Done")).toContain("Fold"));
    expect(board.column("Doing")).toEqual([]);
    expect(board.column("To do")).toEqual(["Wash", "Iron"]);
    expect(stored(board, "Fold")).toBe("done");
    reads.release();
  });

  /** Someone else changes cards on the server, and the board hears of it. */
  const elsewhere = (board: Awaited<ReturnType<typeof openBoard>>, changes: Record<string, string>) => {
    for (const [name, status] of Object.entries(changes)) {
      const row = board.tasks.rows.find((each) => each.id === board.id(name));
      if (row === undefined) throw new Error(`no ${name}`);
      row.props.status = status;
      row.version += 1;
    }
    act(() =>
      board.server.emit("workspace_birchwood", {
        type: "base.rows",
        baseId: board.tasks.id,
        tableId: board.tasks.table.id,
      }),
    );
  };
  /** Opens a card's row beside the board and gives it a number of hours, held on its way. */
  async function editHours(board: Awaited<ReturnType<typeof openBoard>>, name: string, hours: string) {
    const panel = await screen.findByRole("dialog", { name: "Row" });
    const field = await within(panel).findByRole("textbox", { name: `Hours of ${name}` });
    await board.app.user.clear(field);
    await board.app.user.type(field, `${hours}{Enter}`);
  }

  test("of one card, an edit refused and then a move within its column: the move sends no edit", async () => {
    const board = await openBoard();
    await board.app.user.click(screen.getByRole("button", { name: "Fold" }));
    const sending = board.server.hold("updateBaseRow");
    await editHours(board, "Fold", "9");
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    await board.app.user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Row" }) === null).toBe(true));
    await board.keys("Fold", " {ArrowDown} ");
    expect(board.column("To do")).toEqual(["Wash", "Iron", "Fold"]);
    board.server.force("updateBaseRow", failed, 1);
    sending.release();
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    expect(board.updates()[1]).toEqual({
      rowId: board.id("Fold"),
      props: undefined,
      afterId: board.id("Iron"),
      beforeId: undefined,
    });
    await waitFor(() => expect(board.column("To do")).toEqual(["Wash", "Iron", "Fold"]));
    const fold = board.tasks.rows.find((row) => row.id === board.id("Fold"));
    expect(fold?.props.hours).toBe(1);
  });

  test("of one card that someone else moved meanwhile, then moved on there: the refused column stays out", async () => {
    const board = await openBoard();
    const sending = board.server.hold("updateBaseRow");
    await board.keys("Fold", " {ArrowRight}{ArrowRight} ");
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    elsewhere(board, { Fold: "doing", Iron: "doing" });
    await waitFor(() => expect(board.column("Doing")).toEqual(["Fold", "Iron"]));
    await board.keys("Fold", " {ArrowDown} ");
    expect(board.column("Doing")).toEqual(["Iron", "Fold"]);
    // The first one finds Fold changed (version 2) and is refused; the second goes from what showed.
    sending.release();
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    expect(board.updates()[1]).toEqual({
      rowId: board.id("Fold"),
      props: undefined,
      afterId: board.id("Iron"),
      beforeId: undefined,
    });
    await waitFor(() => expect(stored(board, "Fold")).toBe("doing"));
    await waitFor(() => expect(board.column("Doing")).toEqual(["Iron", "Fold"]));
    expect(board.column("Done")).toEqual(["Dry"]);
  });

  test("of one card that someone else moved meanwhile, and an edit from its older row: both refused, it is where they put it", async () => {
    const board = await openBoard();
    const sending = board.server.hold("updateBaseRow");
    await board.keys("Fold", " {ArrowRight} ");
    await waitFor(() => expect(board.updates()).toHaveLength(1));
    await board.app.user.click(screen.getByRole("button", { name: "Fold" }));
    await within(await screen.findByRole("dialog", { name: "Row" })).findByRole("textbox", {
      name: "Hours of Fold",
    });
    // The row beside the board keeps the version it had; the board hears that Fold is in Done.
    const panelRow = board.server.hold("getBaseRow");
    elsewhere(board, { Fold: "done" });
    await waitFor(() => expect(board.behind("Done")).toContain("Fold"));
    await editHours(board, "Fold", "9");
    await waitFor(() => expect(board.behind("Done")).toContain("Fold"));
    const reads = board.server.hold("createBaseTableQuery");
    // Both were made on version 1, which the server no longer has.
    sending.release();
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    expect(await screen.findAllByText("The change was not saved")).toHaveLength(2);
    await waitFor(() => expect(board.behind("Done")).toContain("Fold"));
    expect(board.behind("To do")).toEqual(["Wash", "Iron"]);
    expect(board.behind("Doing")).toEqual([]);
    expect(stored(board, "Fold")).toBe("done");
    reads.release();
    panelRow.release();
  });

  test("of one card saved once, then moved to another column (refused) and on within it: the column goes along", async () => {
    const board = await openBoard();
    await board.keys("Fold", " {ArrowRight} ");
    await waitFor(() => expect(stored(board, "Fold")).toBe("doing"));
    await waitFor(() => expect(board.column("Doing")).toEqual(["Fold"]));
    const sending = board.server.hold("updateBaseRow");
    await board.keys("Fold", " {ArrowRight} ");
    await waitFor(() => expect(board.updates()).toHaveLength(2));
    await board.keys("Fold", " {ArrowDown} ");
    // Made on the Done the board showed, not on the Doing the server last gave back.
    expect(board.column("Done")).toEqual(["Dry", "Fold"]);
    board.server.force("updateBaseRow", failed, 1);
    sending.release();
    await waitFor(() => expect(board.updates()).toHaveLength(3));
    expect(board.updates()[2]).toEqual({
      rowId: board.id("Fold"),
      props: { status: "done" },
      afterId: board.id("Dry"),
      beforeId: undefined,
    });
    await waitFor(() => expect(stored(board, "Fold")).toBe("done"));
    await waitFor(() => expect(board.column("Done")).toEqual(["Dry", "Fold"]));
    expect(board.column("Doing")).toEqual([]);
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

  test("an empty text is no value, as the server groups it: one column", async () => {
    const board = await openBoard(
      { groupBy: { prop: "notes" } },
      { defs: [{ id: "notes", name: "Notes", type: "text" }], cells: { Fold: { notes: "" } } },
    );
    expect(board.columns()).toEqual([["Wash", "Dry", "Fold", "Iron"]]);
  });

  test("grouped so and sorted, cards stay where they are: nothing to pick them up by", async () => {
    await openBoard({ groupBy: { prop: "hours" }, sorts: [{ prop: "hours", dir: "asc" }] });
    expect(screen.queryByRole("button", { name: /^Reorder/ }) === null).toBe(true);
  });
});

test.each(["keyboard", "list"])("moved to a person from the %s, a card keeps its others", async (from) => {
  const [bruno, scribe] = ["usr_bruno", "usr_scribe"].map((id) => ({ type: "person", id }));
  const board = await openBoard(
    { groupBy: { prop: "people" } },
    {
      defs: [{ id: "people", name: "People", type: "person" }],
      cells: { Wash: { people: [ana, scribe] }, Dry: { people: [bruno] } },
    },
  );
  if (from === "keyboard") await board.keys("Wash", " {ArrowRight} ");
  else await board.app.user.selectOptions(screen.getByLabelText("Move Wash to"), "person:usr_bruno");
  await waitFor(() => expect(board.updates()).toMatchObject([{ props: { people: [bruno, scribe] } }]));
});

describe("a card dragged by the pointer", () => {
  // What a browser's layout answers, and the test's document doesn't.
  const { elementsFromPoint, getAnimations } = document;
  beforeEach(() => void Object.assign(document, { getAnimations: () => [] }));
  afterEach(() => void Object.assign(document, { elementsFromPoint, getAnimations }));

  /** Drags a card to a point over `onto`, a column's name, or over nothing of the board. */
  async function drag(board: Awaited<ReturnType<typeof openBoard>>, name: string, onto: string | null) {
    const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
    const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
    document.elementsFromPoint = () => (onto === null ? [] : [screen.getByRole("region", { name: onto })]);
    const card = screen.getByRole("button", { name }).closest("li") as HTMLElement;
    await act(async () => void fireEvent.pointerDown(card, at(5, 5)));
    for (const y of [20, 60]) await act(async () => void fireEvent.pointerMove(document, at(50, y)));
    await act(() => Bun.sleep(50));
    const during = board.columns();
    await act(async () => void fireEvent.pointerUp(document, at(50, 60)));
    await act(() => Bun.sleep(50));
    return during;
  }

  test("let go over a column, it goes there; anywhere else, it is back and nothing is saved", async () => {
    const board = await openBoard();
    const before = board.columns();
    expect(await drag(board, "Iron", null)).toEqual(before);
    expect(board.columns()).toEqual(before);
    expect(board.updates()).toEqual([]);
    expect((await drag(board, "Iron", "Doing"))[1]).toEqual(["Iron"]);
    await waitFor(() => expect(board.updates()).toMatchObject([{ props: { status: "doing" } }]));
  });

  test("caches card midpoints across pointermoves and invalidates on places change, scroll, resize, and drag end", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    try {
      const board = await openBoard();
      const todo = screen.getByRole("region", { name: "To do" });
      const washId = board.id("Wash");
      const foldId = board.id("Fold");
      const ironId = board.id("Iron");

      let compact = false;
      const nonDraggedRectCalls = new Map<string, number>();
      HTMLElement.prototype.getBoundingClientRect = function () {
        const cardId = this.getAttribute("data-card");
        if (cardId === washId || cardId === foldId || cardId === ironId) {
          if (cardId !== washId) {
            nonDraggedRectCalls.set(cardId, (nonDraggedRectCalls.get(cardId) ?? 0) + 1);
          }
          const order = compact
            ? { [washId]: 0, [foldId]: 40, [ironId]: 100 }
            : { [washId]: 0, [foldId]: 100, [ironId]: 200 };
          const height = compact ? 40 : 80;
          return new DOMRect(0, order[cardId] ?? 0, 240, height);
        }
        return origRect.call(this);
      };
      document.elementsFromPoint = () => [todo];

      const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
      const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
      const cardEl = (name: string) => screen.getByRole("button", { name }).closest("li") as HTMLElement;

      // 1. Repeated pointermoves in the same slot reuse cached midpoints with 0 extra DOM rect reads.
      await act(async () => void fireEvent.pointerDown(cardEl("Wash"), at(50, 5)));
      await act(async () => void fireEvent.pointerMove(document, at(50, 20)));
      await act(() => Bun.sleep(20));
      const callsAfterFirstScan =
        (nonDraggedRectCalls.get(foldId) ?? 0) + (nonDraggedRectCalls.get(ironId) ?? 0);
      expect(callsAfterFirstScan).toBeGreaterThan(0);
      for (const y of [22, 24, 26, 28, 30]) {
        await act(async () => void fireEvent.pointerMove(document, at(50, y)));
      }
      expect((nonDraggedRectCalls.get(foldId) ?? 0) + (nonDraggedRectCalls.get(ironId) ?? 0)).toBe(
        callsAfterFirstScan,
      );

      // 2. Moving past Fold's midpoint (140) changes places and invalidates the midpoint cache.
      await act(async () => void fireEvent.pointerMove(document, at(50, 160)));
      await act(() => Bun.sleep(20));
      expect(board.column("To do")).toEqual(["Fold", "Wash", "Iron"]);
      const callsBeforeRescan =
        (nonDraggedRectCalls.get(foldId) ?? 0) + (nonDraggedRectCalls.get(ironId) ?? 0);
      await act(async () => void fireEvent.pointerMove(document, at(50, 165)));
      expect((nonDraggedRectCalls.get(foldId) ?? 0) + (nonDraggedRectCalls.get(ironId) ?? 0)).toBeGreaterThan(
        callsBeforeRescan,
      );

      // 3. Resize shifts card midpoints before drop without an extra pointermove: drop uses fresh midpoints.
      // With compact=true, Fold mid=60 and Iron mid=120 -> y=165 is below both -> Wash lands after Iron.
      compact = true;
      await act(async () => void window.dispatchEvent(new Event("resize")));
      await act(async () => void fireEvent.pointerUp(document, at(50, 165)));
      await act(() => Bun.sleep(50));
      await waitFor(() =>
        expect(board.updates()).toEqual([
          { rowId: washId, props: undefined, afterId: ironId, beforeId: undefined },
        ]),
      );
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  test("invalidates midpoint cache on scroll before drop so viewport shifts compute the right drop slot", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    try {
      const board = await openBoard();
      const todo = screen.getByRole("region", { name: "To do" });
      const washId = board.id("Wash");
      const foldId = board.id("Fold");
      const ironId = board.id("Iron");

      let scrollOffset = 0;
      HTMLElement.prototype.getBoundingClientRect = function () {
        const cardId = this.getAttribute("data-card");
        if (cardId === washId || cardId === foldId || cardId === ironId) {
          const topById = { [washId]: 0, [foldId]: 100, [ironId]: 200 };
          return new DOMRect(0, (topById[cardId] ?? 0) - scrollOffset, 240, 80);
        }
        return origRect.call(this);
      };
      document.elementsFromPoint = () => [todo];

      const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
      const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
      const wash = screen.getByRole("button", { name: "Wash" }).closest("li") as HTMLElement;

      // Populate cache at scrollOffset=0: Fold mid=140, Iron mid=240 -> y=110 keeps Wash at index 0.
      await act(async () => void fireEvent.pointerDown(wash, at(50, 5)));
      await act(async () => void fireEvent.pointerMove(document, at(50, 110)));
      await act(() => Bun.sleep(20));
      expect(board.column("To do")).toEqual(["Wash", "Fold", "Iron"]);

      // Scroll #content down by 160px with no intermediate pointermove: Fold mid=-20, Iron mid=80 -> y=110 is after Iron.
      scrollOffset = 160;
      const content = document.getElementById("content") ?? window;
      await act(async () => void content.dispatchEvent(new Event("scroll")));
      await act(async () => void fireEvent.pointerUp(document, at(50, 110)));
      await act(() => Bun.sleep(50));
      await waitFor(() =>
        expect(board.updates()).toEqual([
          { rowId: washId, props: undefined, afterId: ironId, beforeId: undefined },
        ]),
      );
      expect(board.column("To do")).toEqual(["Fold", "Iron", "Wash"]);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  test("invalidates midpoint cache when a concurrent base.rows update shifts card heights before drop", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    try {
      const board = await openBoard();
      const todo = screen.getByRole("region", { name: "To do" });
      const washId = board.id("Wash");
      const foldId = board.id("Fold");
      const ironId = board.id("Iron");

      let foldExpanded = false;
      HTMLElement.prototype.getBoundingClientRect = function () {
        const cardId = this.getAttribute("data-card");
        if (cardId === washId) return new DOMRect(0, 0, 240, 80);
        if (cardId === foldId) {
          // Before edit: mid = 40; after edit: mid = 105.
          return foldExpanded ? new DOMRect(0, 0, 240, 210) : new DOMRect(0, 0, 240, 80);
        }
        if (cardId === ironId) {
          // Before edit: mid = 140; after edit: mid = 270.
          return foldExpanded ? new DOMRect(0, 230, 240, 80) : new DOMRect(0, 100, 240, 80);
        }
        return origRect.call(this);
      };
      document.elementsFromPoint = () => [todo];

      const pointer = { button: 0, buttons: 1, isPrimary: true, pointerId: 1, pointerType: "mouse" };
      const at = (x: number, y: number) => ({ ...pointer, clientX: x, clientY: y });
      const wash = screen.getByRole("button", { name: "Wash" }).closest("li") as HTMLElement;

      // Start dragging Wash to y=246 and populate cache with pre-edit midpoints (Fold=40, Iron=140 -> index 2).
      await act(async () => void fireEvent.pointerDown(wash, at(50, 5)));
      await act(async () => void fireEvent.pointerMove(document, at(50, 246)));
      await act(() => Bun.sleep(20));
      expect(board.column("To do")).toEqual(["Fold", "Iron", "Wash"]);

      // Concurrent base.rows update edits Fold without changing places or board height.
      const fold = board.tasks.rows.find((row) => row.id === foldId);
      if (fold === undefined) throw new Error("no Fold");
      fold.props.hours = 99;
      fold.version += 1;
      foldExpanded = true;
      act(() =>
        board.server.emit("workspace_birchwood", {
          type: "base.rows",
          baseId: board.tasks.id,
          tableId: board.tasks.table.id,
        }),
      );
      await waitFor(() => expect(within(todo).getByText("99")).toBeDefined());

      // Drop directly at y=246 with no further pointermove: fresh midpoints (105, 270) place Wash after Fold, not Iron.
      await act(async () => void fireEvent.pointerUp(document, at(50, 246)));
      await act(() => Bun.sleep(50));
      await waitFor(() =>
        expect(board.updates()).toEqual([
          { rowId: washId, props: undefined, afterId: foldId, beforeId: undefined },
        ]),
      );
      expect(board.column("To do")).toEqual(["Fold", "Wash", "Iron"]);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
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
