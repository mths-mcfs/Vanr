import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { newServer, renderApp } from "../../../test/app.tsx";
import { FakeSectors, WORKSPACE } from "./fake-sectors.test.ts";
import { filterSectors, parseBudget, sectorChannels, sectorPages, toneOf } from "./shared.ts";

const LIST = `/workspace/${WORKSPACE}/sectors`;

function setup() {
  const server = newServer();
  const sectors = new FakeSectors(server);
  return { server, sectors };
}

describe("the sectors hub", () => {
  test("each active sector shows whether it runs, its kill switch and its cap", async () => {
    const { server } = setup();
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await screen.findByRole("heading", { level: 1, name: "Sectors" });
    const print = within(await screen.findByRole("article", { name: "Print" }));
    expect(print.getByText("Running")).toBeDefined();
    expect(print.getByText("$200.00 a month")).toBeDefined();
    expect(print.getByRole("link").getAttribute("href")).toBe(`${LIST}/sec_print`);
    const support = within(screen.getByRole("article", { name: "Support" }));
    expect(support.getAllByText("Paused").length).toBeGreaterThan(0);
    expect(support.getByText("Refund storm")).toBeDefined();
    expect(support.getByText("No monthly cap")).toBeDefined();
    // An archived sector waits in its own view.
    expect(screen.queryByRole("article", { name: "Wholesale" })).toBeNull();
  });

  test("a member sees no spend and cannot create a sector", async () => {
    const { server } = setup();
    await renderApp({ path: LIST, signedInAs: "usr_tomas", server });
    const print = within(await screen.findByRole("article", { name: "Print" }));
    expect(print.queryByText(/a month/)).toBeNull();
    expect(screen.queryByRole("button", { name: "New sector" })).toBeNull();
  });

  test("the search and the archived view narrow the list", async () => {
    const { server } = setup();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await screen.findByRole("article", { name: "Print" });
    await app.user.type(screen.getByRole("searchbox", { name: "Find a sector" }), "shops");
    await waitFor(() => expect(screen.queryByRole("article", { name: "Shipping" })).toBeNull());
    expect(screen.getByRole("article", { name: "Print" })).toBeDefined();
    expect(screen.getByRole("article", { name: "Support" })).toBeDefined();
    await app.user.type(screen.getByRole("searchbox", { name: "Find a sector" }), "zzz");
    expect(
      await screen.findByText("No sector matches. Clear the search or pick another view."),
    ).toBeDefined();

    await app.user.clear(screen.getByRole("searchbox", { name: "Find a sector" }));
    await app.user.click(screen.getByRole("tab", { name: "Archived" }));
    const wholesale = within(await screen.findByRole("article", { name: "Wholesale" }));
    expect(wholesale.getByText("Archived")).toBeDefined();
    // The server's archived list holds the live sectors too: the view keeps only the archived.
    expect(screen.queryByRole("article", { name: "Print" })).toBeNull();
  });

  test("with no sectors, an admin is offered to create the first", async () => {
    const { server, sectors } = setup();
    sectors.sectors = [];
    await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("No sectors yet")).toBeDefined();
    expect(screen.getAllByRole("button", { name: "New sector" }).length).toBe(2);
  });

  test("a list that fails says so and tries again", async () => {
    const { server } = setup();
    // The first call and its three retries fail, for the hub and for the frame's column (which asks for
    // the archived ones too); the person's retry gets through.
    server.force("listSectors", { kind: "error", status: 500, code: "internal" }, 8);
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    expect(await screen.findByText("The sectors could not be loaded")).toBeDefined();
    await app.user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("article", { name: "Print" })).toBeDefined();
  });

  test("creating a sector opens it", async () => {
    const { server, sectors } = setup();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New sector" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New sector" }));
    const create = dialog.getByRole("button", { name: "Create sector" });
    expect(create.hasAttribute("disabled")).toBe(true);
    await app.user.type(dialog.getByRole("textbox", { name: /Name/ }), "Finance");
    await app.user.type(dialog.getByRole("textbox", { name: "What it is for" }), "Invoices and payments");
    await app.user.type(dialog.getByRole("textbox", { name: "Monthly cap (USD)" }), "abc");
    expect(dialog.getByText("Write an amount in dollars, such as 250, or leave it blank.")).toBeDefined();
    expect(create.hasAttribute("disabled")).toBe(true);
    await app.user.clear(dialog.getByRole("textbox", { name: "Monthly cap (USD)" }));
    await app.user.type(dialog.getByRole("textbox", { name: "Monthly cap (USD)" }), "150");
    await app.user.click(create);
    expect(await screen.findByRole("heading", { level: 1, name: "Finance" })).toBeDefined();
    expect(app.address()).toBe(`${LIST}/sec_finance`);
    expect(sectors.sectors.find((row) => row.id === "sec_finance")).toMatchObject({
      description: "Invoices and payments",
      budgetPerMonthUsd: 150,
    });
  });

  test("closing the new sector dialog puts the focus back on its button", async () => {
    const { server } = setup();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    const open = await screen.findByRole("button", { name: "New sector" });
    await app.user.click(open);
    await screen.findByRole("dialog", { name: "New sector" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(open));
  });

  test("a name another sector uses is refused in the dialog", async () => {
    const { server } = setup();
    const app = await renderApp({ path: LIST, signedInAs: "usr_ana", server });
    await app.user.click(await screen.findByRole("button", { name: "New sector" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New sector" }));
    await app.user.type(dialog.getByRole("textbox", { name: /Name/ }), "Print");
    await app.user.click(dialog.getByRole("button", { name: "Create sector" }));
    expect(await dialog.findByText("Another sector already uses this name. Pick another.")).toBeDefined();
  });
});

describe("what the sector screens work out", () => {
  const { sectors } = new FakeSectors(newServer());

  test("the search looks in the name, the slug and the description, in name order", () => {
    expect(filterSectors(sectors, "").map((row) => row.name)).toEqual([
      "Print",
      "Shipping",
      "Support",
      "Wholesale",
    ]);
    expect(filterSectors(sectors, " SHOPS ").map((row) => row.id)).toEqual(["sec_print", "sec_support"]);
    expect(filterSectors(sectors, "wholesale").map((row) => row.id)).toEqual(["sec_wholesale"]);
  });

  test("a sector always wears the same tone", () => {
    expect(toneOf("sec_print")).toBe(toneOf("sec_print"));
  });

  test("a cap is blank, or dollars from zero up to the server's ceiling", () => {
    expect(parseBudget("")).toEqual({ ok: true, value: null });
    expect(parseBudget(" 12,5 ")).toEqual({ ok: true, value: 12.5 });
    expect(parseBudget("-1")).toEqual({ ok: false });
    expect(parseBudget("2000000")).toEqual({ ok: false });
    expect(parseBudget("ten")).toEqual({ ok: false });
  });

  test("a sector's channels are the ones the server ties to it, by name", () => {
    const channel = (name: string, sectorId: string | null) => ({
      id: name,
      name,
      topic: "",
      isGeneral: false,
      isMember: true,
      unreadCount: 0,
      visibility: "public" as const,
      budgetPerMonthUsd: null,
      createdAt: "",
      sectorId,
    });
    const all = [
      channel("print-queue", null),
      channel("urgent", "sec_print"),
      channel("escalations", "sec_print"),
      channel("print", "sec_support"),
    ];
    expect(sectorChannels(all, "sec_print").map((each) => each.name)).toEqual(["escalations", "urgent"]);
  });

  test("a sector's pages are its own, policies first", () => {
    const { pages } = new FakeSectors(newServer());
    expect(sectorPages(pages, "sec_print").map((each) => each.title)).toEqual([
      "Discount policy",
      "Paper suppliers",
    ]);
  });
});
