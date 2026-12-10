// The grid of a long base: only the rows near the screen are mounted, whatever is being typed stays, and
// the table still says how long it is. The test gives the page a height, as a browser would.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { act, screen, waitFor, within } from "@testing-library/react";
import type { BaseViewConfig } from "@vanr/contract";
import { newServer, renderApp } from "../../../../test/app.tsx";

const ana = { type: "person", id: "usr_ana" } as const;
const SCREEN = 900;
const ROW = 40;

const heights = ["clientHeight", "offsetHeight"] as const;
const rect = HTMLElement.prototype.getBoundingClientRect;
const original = heights.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
beforeAll(() => {
  for (const name of heights)
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.id === "content" ? SCREEN : this.tagName === "TR" ? ROW : 0;
      },
    });
  // The table starts at the top of the page, and goes up as the page scrolls.
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.tagName !== "THEAD") return rect.call(this);
    return new DOMRect(0, -(document.getElementById("content")?.scrollTop ?? 0), 0, 0);
  };
});
afterAll(() => {
  HTMLElement.prototype.getBoundingClientRect = rect;
  for (const [index, name] of heights.entries()) {
    const was = original[index];
    if (was === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
    else Object.defineProperty(HTMLElement.prototype, name, was);
  }
});

/** Tasks with `count` rows ("Row 0"…), opened on its grid. */
async function openGrid(
  count: number,
  config: BaseViewConfig = {},
  stage = (n: number): string => (n % 2 === 0 ? "todo" : "done"),
  options?: string[],
) {
  const server = newServer();
  const tasks = server.bases.bases[0];
  const view = tasks?.views[0];
  if (tasks === undefined || view === undefined) throw new Error("no seeded base");
  view.config = config;
  const status = tasks.table.defs.find((def) => def.id === "status");
  if (status !== undefined && options !== undefined)
    status.options = options.map((name) => ({ id: name, name }));
  tasks.rows = [];
  for (let n = 0; n < count; n++)
    server.bases.row(tasks, { [tasks.table.titlePropId]: `Row ${n}`, status: stage(n), hours: n }, ana);
  const path = `/workspace/workspace_birchwood/bases/${tasks.id}`;
  const app = await renderApp({ path, signedInAs: "usr_ana", server });
  const grid = await screen.findByRole("table", { name: "Grid" });
  const scroll = async (top: number) => {
    const page = document.getElementById("content") as HTMLElement;
    await act(async () => {
      page.scrollTop = top;
      page.dispatchEvent(new Event("scroll"));
    });
  };
  const mounted = () => grid.querySelectorAll("tr").length;
  const title = (n: number) =>
    within(grid).queryByRole("textbox", { name: `Name of Row ${n}` }) as HTMLInputElement | null;
  /** The row in the middle of what is mounted near the screen. */
  const middle = () => {
    const near = [...grid.querySelectorAll("tr[data-index]")].map((row) =>
      Number(row.getAttribute("data-index")),
    );
    return near[Math.floor(near.length / 2)] ?? -1;
  };
  return { app, server, tasks, grid, scroll, mounted, title, middle };
}

describe("a long grid", () => {
  test("500 rows mount fewer than 80 lines, at the top, in the middle and at the end", async () => {
    const { app, grid, scroll, mounted, title, middle } = await openGrid(500);
    // The view's whole length, from the first page on.
    expect(grid.getAttribute("aria-rowcount")).toBe("501");
    // Each page makes the room below longer.
    const below = () =>
      Number.parseInt(
        [...grid.querySelectorAll<HTMLElement>(".bases__gap td")].at(-1)?.style.height ?? "",
        10,
      );
    for (let page = 1; page < 3; page++) {
      const was = below();
      await app.user.click(screen.getByRole("button", { name: "Show more rows" }));
      await waitFor(() => expect(below()).toBeGreaterThan(was));
    }
    expect(grid.getAttribute("aria-rowcount")).toBe("501");
    expect(mounted()).toBeLessThan(80);
    expect(title(0)).not.toBeNull();
    expect(title(250)).toBeNull();

    await scroll(250 * (ROW + 2));
    await waitFor(() => expect(middle()).toBeGreaterThan(200));
    expect(title(0)).toBeNull();
    expect(mounted()).toBeLessThan(80);
    expect(title(middle())?.closest("tr")?.getAttribute("aria-rowindex")).toBe(String(middle() + 2));

    await scroll(500 * (ROW + 2));
    await waitFor(() => expect(title(499)).not.toBeNull());
    expect(mounted()).toBeLessThan(80);
    // The rows that are not mounted keep their room: 2 px between them, and around the empty row.
    const [gap] = grid.querySelectorAll<HTMLElement>(".bases__gap td");
    const first = Number(grid.querySelector("tr[data-index]")?.getAttribute("data-index"));
    expect(gap?.style.height).toMatch(/^\d+px$/);
    expect(Number.parseInt(gap?.style.height ?? "", 10)).toBeGreaterThan(first * 38);
  });

  test("a cell being typed in stays, with its text, however far the person scrolls, and then saves", async () => {
    const { app, tasks, scroll, mounted, title, middle } = await openGrid(200);
    const typing = title(3) as HTMLInputElement;
    await app.user.click(typing);
    await app.user.type(typing, " draft");
    await scroll(150 * (ROW + 2));
    await waitFor(() => expect(middle()).toBeGreaterThan(100));
    expect(typing.isConnected).toBe(true);
    expect(document.activeElement === typing).toBe(true);
    expect(typing.value).toBe("Row 3 draft");
    // Its neighbors stay too, so Tab goes on from it.
    expect(title(4)).not.toBeNull();
    expect(title(8)).toBeNull();
    expect(mounted()).toBeLessThan(80);
    await app.user.keyboard("{Enter}");
    await waitFor(() => expect(tasks.rows[3]?.props[tasks.table.titlePropId]).toBe("Row 3 draft"));
  });

  test("grouped: each group is one body with its name, and a draft stays in its own", async () => {
    const { app, grid, scroll, mounted, title } = await openGrid(200, { groupBy: { prop: "status" } });
    const groups = () =>
      within(grid)
        .getAllByRole("rowgroup")
        .flatMap((body) => body.getAttribute("aria-label") ?? []);
    expect(groups()).toEqual(["To do"]);
    const typing = title(2) as HTMLInputElement;
    await app.user.click(typing);
    await app.user.type(typing, "!");
    await scroll(150 * (ROW + 2));
    await waitFor(() => expect(groups()).toEqual(["To do", "Done"]));
    expect(typing.isConnected && typing.value === "Row 2!").toBe(true);
    expect(mounted()).toBeLessThan(80);
  });

  test("a group the server cut short says its real size, and the lines after it keep their real place", async () => {
    const { grid, scroll, title } = await openGrid(200, { groupBy: { prop: "status" } }, (n) =>
      n < 160 ? "todo" : "done",
    );
    const head = (name: string) => within(grid).queryByRole("heading", { name });
    expect(head("To do 160")).not.toBeNull();
    expect(grid.getAttribute("aria-rowcount")).toBe("205");
    await scroll(100 * (ROW + 2));
    await waitFor(() => expect(head("Done 40")).not.toBeNull());
    // After the header, To do with its 160 rows (100 came) and Doing, which is empty.
    expect(title(99)?.closest("tr")?.getAttribute("aria-rowindex")).toBe("102");
    expect(head("Done 40")?.closest("tr")?.getAttribute("aria-rowindex")).toBe("164");
  });

  test("with empty groups hidden, one that has rows stays, also when none of them came", async () => {
    const stages = Array.from({ length: 22 }, (_, n) => `Stage ${n}`);
    const config = { groupBy: { prop: "status", hideEmpty: true } };
    // 100 rows in each of the first 21: the server sends 2,000, none of them of the 21st.
    const { grid, scroll } = await openGrid(2100, config, (n) => `Stage ${Math.floor(n / 100)}`, stages);
    expect(grid.getAttribute("aria-rowcount")).toBe("2122");
    await scroll(2100 * (ROW + 2));
    const last = await within(grid).findByRole("heading", { name: "Stage 20 100" });
    expect(last.closest("tr")?.getAttribute("aria-rowindex")).toBe("2022");
    expect(within(grid).queryByRole("heading", { name: /^Stage 21/ }) === null).toBe(true);
  });

  test("a free value with none of its rows among the first 2,000 still heads its group, with its count", async () => {
    // Each row has its own number of hours: the server sends the first 2,000 groups' rows and counts all.
    const { grid, scroll } = await openGrid(2005, { groupBy: { prop: "hours" } });
    expect(grid.getAttribute("aria-rowcount")).toBe(String(1 + 2005 * 2));
    await scroll(4010 * (ROW + 2));
    const last = await within(grid).findByRole("heading", { name: "2004 1" });
    // The header, then a heading and a line for each group: the last heading is the line before the end.
    expect(last.closest("tr")?.getAttribute("aria-rowindex")).toBe(String(2005 * 2));
  });

  test("options that were removed are one group, with one line of its own", async () => {
    const { grid } = await openGrid(120, { groupBy: { prop: "status" } }, (n) =>
      n < 110 ? "gone" : `gone${n}`,
    );
    // The header, To do, Doing, Done, none, and the rows.
    expect(grid.getAttribute("aria-rowcount")).toBe("125");
  });
});
